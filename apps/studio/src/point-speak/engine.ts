// Orchestrates one trial session without React: session → RTC (shared mic track) → capture pipeline → turn
// coordinator → clip upload → plan → applyEditPlan (the single commit gate) or clarification → confirmCandidate.
// UI subscribes to immutable views. All side effects go through injectable deps so the flow is unit-testable.
import { applyEditPlan, commitScene, confirmCandidate, createSceneHistory, resetScene, undoLastTurn, type ExecutionReceipt, type LandingMarker, type PendingTurn, type SceneHistory } from '@spatial/shared/point-speak';
import type { AlignmentResponse, EditPlan, SceneSnapshot, Target } from '@spatial/shared/deixis';
import { CapturePipeline, type PipelineEvent } from './audio/capture-pipeline.ts';
import { frameToPageTimeMs } from './audio/clock-map.ts';
import type { CaptureBlock, CaptureHandle } from './audio/capture-worklet.ts';
import { activeTurnOf, DEFAULT_TURN_CONFIG, initialTurnState, reduceTurn, type TurnConfig, type TurnEvent, type TurnState, type TurnStep } from './turn-coordinator.ts';
import { PointerHistory } from './pointer-tracker.ts';
import { buildClip } from './clip.ts';
import { PointSpeakApiError, type AlignRequest, type SessionInfo } from './api.ts';
import type { RtcHandle, RtcState } from './agora-transport.ts';
import { INITIAL_SCENE } from './scene-model.ts';
import { describeReceipt, unresolvedMessage } from './receipts.ts';

export { describeReceipt, unresolvedMessage } from './receipts.ts';

export interface EngineDeps {
  createSession(): Promise<SessionInfo>;
  alignAndEdit(request: AlignRequest, signal: AbortSignal): Promise<AlignmentResponse>;
  leaveSession(token: string): Promise<unknown>;
  leaveSessionBeacon(token: string): boolean;
  startRtc(session: SessionInfo, onState: (state: RtcState, detail?: string) => void, signal?: AbortSignal): Promise<RtcHandle>;
  startCapture(track: MediaStreamTrack, onBlock: (b: CaptureBlock) => void, onState: (s: AudioContextState) => void): Promise<CaptureHandle>;
  now(): number;
  /** Wall clock (epoch ms) for session expiry; defaults to Date.now. */
  wallNow?: () => number;
  configVersion: string;
  /** How long before speech start pointer history is sent (covers the resolver's lookback). */
  pointerLeadMs?: number;
  clarifyTimeoutMs?: number;
}

class Superseded extends Error {}

export type Connection = 'idle' | 'starting' | 'live' | 'stopping' | 'error';
/** 'auto': the VAD opens and seals turns. 'ptt': only holding Space / 按住说话 does (ambient noise never opens one). */
export type InputMode = 'auto' | 'ptt';
/** A push-to-talk press shorter than this is taken as accidental and dropped silently. */
export const PTT_MIN_HOLD_MS = 200;
/** Which input holds a push-to-talk turn: only its own release (or a blur / hidden page: 'any') ends it. */
export type PttInput = 'key' | 'pointer';
/** A sealed turn whose post-roll audio has not arrived after this long is cancelled (the capture stream stalled). */
const POST_ROLL_WAIT_MS = 1500;

export interface TurnRecord {
  turnId: string;
  sealReason: string | null;
  evidenceMode: 'live' | 'synthetic';
  window: { from: number; to: number } | null;
  request: Omit<AlignRequest, 'sessionToken'> | null;
  alignment: AlignmentResponse | null;
  receipt: ExecutionReceipt | null;
  /** The scene produced by this turn's commit (not whatever is current at export time). */
  sceneAfter: SceneSnapshot | null;
  /** The plan actually executed (after clarification), or the last plan if nothing ran. */
  finalPlan: EditPlan | null;
  outcome: string;
  /** Why the turn ended when it did not apply (cancel, timeout, failure, rejection). */
  terminal: string | null;
  timings: Record<string, number | null>;
}

export interface EngineView {
  connection: Connection;
  inputMode: InputMode;
  rtc: RtcState | null;
  error: string | null;
  turn: TurnState;
  status: string;
  transcript: string;
  receipt: string;
  scene: SceneHistory;
  pending: PendingTurn | null;
  landing: LandingMarker[];
  highlights: string[];
  last: TurnRecord | null;
}

const STATUS: Record<TurnState['phase'], string> = { idle: '未开始', listening: '正在听…可以边指边说', capturing: '正在录这一句…', processing: '处理中…', clarify: '需要你确认指代' };
const PTT_STATUS: Partial<Record<TurnState['phase'], string>> = { listening: '按住空格键说话，同时移动指针；松开自动执行', capturing: '正在录这一句，松开空格提交…' };
const statusFor = (phase: TurnState['phase'], mode: InputMode) => (mode === 'ptt' ? PTT_STATUS[phase] : undefined) ?? STATUS[phase];

export class PointSpeakEngine {
  readonly pointer = new PointerHistory();
  private view: EngineView;
  private listeners = new Set<() => void>();
  private session: SessionInfo | null = null;
  private rtc: RtcHandle | null = null;
  private capture: CaptureHandle | null = null;
  private pipeline: CapturePipeline | null = null;
  /** A 「说完」/Enter pressed while the VAD was still calibrating (see sealManually). */
  private deferredSeal: { epochId: string; frame: number } | null = null;
  /** The push-to-talk press in progress (Space or 按住说话 held). */
  private ptt: { at: number; input: PttInput } | null = null;
  private tick: ReturnType<typeof setInterval> | null = null;
  private turnConfig: TurnConfig = { ...DEFAULT_TURN_CONFIG, sampleRate: 48_000 };
  private waiting: { toFrame: number; run: () => void; since: number } | null = null;
  private inflight: AbortController | null = null;
  private clarifyTimer: ReturnType<typeof setTimeout> | null = null;
  private landingTimer: ReturnType<typeof setTimeout> | null = null;
  private applied = new Map<string, ExecutionReceipt>();
  private generation = 0;
  private startAbort: AbortController | null = null;
  private expiry: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: EngineDeps) {
    this.view = { connection: 'idle', inputMode: 'auto', rtc: null, error: null, turn: initialTurnState, status: STATUS.idle, transcript: '', receipt: '', scene: createSceneHistory(INITIAL_SCENE), pending: null, landing: [], highlights: [], last: null };
  }

  getView = () => this.view;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private set(patch: Partial<EngineView>) { this.view = { ...this.view, ...patch }; for (const l of this.listeners) l(); }

  sceneVersion = () => this.view.scene.current.version;

  async start(): Promise<void> {
    if (this.view.connection === 'starting' || this.view.connection === 'live') return;
    // Every start/stop/pagehide bumps the generation; an older start that resumes after an await tears down what
    // it created instead of going live (e.g. pagehide or 停止 while the session request is still pending).
    const gen = ++this.generation;
    const current = () => gen === this.generation;
    const abort = new AbortController();
    this.startAbort = abort;
    this.set({ connection: 'starting', error: null, status: '正在连接…' });
    let session: SessionInfo | null = null, rtc: RtcHandle | null = null, capture: CaptureHandle | null = null;
    try {
      session = await this.deps.createSession();
      if (!current()) throw new Superseded();
      rtc = await this.deps.startRtc(session, (state, detail) => this.onRtcState(gen, state, detail), abort.signal);
      if (!current()) throw new Superseded();
      capture = await this.deps.startCapture(rtc.track, b => this.onBlock(b), s => { if (s !== 'running' && this.pipeline) this.onPipeline([this.pipeline.invalidate(`AudioContext ${s}`, this.pipeline.ring.availableTo ?? 0)]); });
      if (!current()) throw new Superseded();
    } catch (error) {
      await capture?.stop().catch(() => undefined);
      await rtc?.stop().catch(() => undefined);
      if (session) await this.deps.leaveSession(session.sessionToken).catch(() => undefined);
      if (error instanceof Superseded || abort.signal.aborted) return;
      if (current()) this.set({ connection: 'error', error: `无法开始：${error instanceof Error ? error.message : String(error)}`, status: '未开始' });
      return;
    }
    this.startAbort = null;
    this.session = session; this.rtc = rtc; this.capture = capture;
    this.pipeline = new CapturePipeline(capture.sampleRate);
    this.turnConfig = { ...DEFAULT_TURN_CONFIG, sampleRate: capture.sampleRate };
    this.dispatch({ type: 'session-start', epochId: this.pipeline.epochId });
    this.tick = setInterval(() => this.onTick(), 200);
    // Session/RTC token lifetime: end the session at expiry and ask to start again (FR-08).
    const msLeft = session.expiresAt - (this.deps.wallNow ?? Date.now)();
    this.expiry = setTimeout(() => void this.end('会话已到期，请重新开始'), Math.max(0, msLeft));
    this.set({ connection: 'live' });
  }

  async stop(): Promise<void> {
    if (this.view.connection === 'idle' || this.view.connection === 'stopping') return;
    this.generation++;
    this.startAbort?.abort();
    this.set({ connection: 'stopping' });
    this.dispatch({ type: 'session-stop' });
    await this.teardown();
    this.set({ connection: 'idle', rtc: null, status: STATUS.idle });
  }

  /** Ends a live session for a reason the user must see (expiry, RTC lost, token rejected). */
  private async end(reason: string): Promise<void> {
    if (this.view.connection !== 'live') return;
    this.generation++;
    this.dispatch({ type: 'session-stop' });
    await this.teardown();
    this.set({ connection: 'error', rtc: null, error: reason, status: STATUS.idle });
  }

  private onRtcState(gen: number, state: RtcState, detail?: string): void {
    if (gen !== this.generation) return;
    this.set({ rtc: state });
    if ((state === 'failed' || state === 'disconnected') && this.view.connection === 'starting') {
      // Lost while still starting: cancel the start (it cleans up what it created) and report it.
      this.generation++;
      this.startAbort?.abort();
      this.set({ connection: 'error', error: `RTC 连接失败${detail ? `（${detail}）` : ''}，请重新开始`, status: STATUS.idle });
      return;
    }
    if (state === 'failed' || (state === 'disconnected' && this.view.connection === 'live')) void this.end(`RTC 连接已断开${detail ? `（${detail}）` : ''}，请重新开始`);
  }

  /** pagehide: freeze everything at once, release the remote session with a beacon, and show the stopped state. */
  pageHide(): void {
    this.generation++;
    this.startAbort?.abort();
    if (this.session) this.deps.leaveSessionBeacon(this.session.sessionToken);
    this.session = null;
    this.dispatch({ type: 'session-stop' });
    void this.teardown();
    this.set({ connection: 'idle', rtc: null, status: '页面已离开，会话已结束' });
  }

  private async teardown(): Promise<void> {
    if (this.tick) clearInterval(this.tick);
    if (this.expiry) clearTimeout(this.expiry);
    this.tick = null; this.expiry = null;
    this.inflight?.abort();
    this.inflight = null;
    this.waiting = null;
    this.clearClarify();
    const capture = this.capture, rtc = this.rtc, session = this.session;
    this.capture = null; this.rtc = null; this.pipeline = null; this.session = null; this.deferredSeal = null; this.ptt = null;
    await capture?.stop().catch(() => undefined);
    await rtc?.stop().catch(() => undefined);
    if (session) await this.deps.leaveSession(session.sessionToken).catch(() => undefined);
  }

  // ---------------------------------------------------------------- capture → coordinator
  private onBlock(b: CaptureBlock): void {
    if (!this.pipeline) return;
    this.onPipeline(this.pipeline.push(b.samples, b.startFrame));
    if (this.waiting && (this.pipeline.ring.availableTo ?? 0) >= this.waiting.toFrame) { const run = this.waiting.run; this.waiting = null; run(); }
  }

  private onPipeline(events: PipelineEvent[]): void {
    for (const e of events) {
      if (e.type === 'epoch-change') { this.deferredSeal = null; this.dispatch(e); }
      else if (this.view.inputMode === 'ptt') continue; // push-to-talk: the VAD never opens or seals a turn
      else if (e.type === 'speech-start') this.dispatch({ type: 'speech-start', frame: e.frame, timeMs: this.frameTime(e.frame), epochId: e.epochId });
      else this.dispatch({ type: 'seal', frame: e.frame, reason: 'vad', epochId: e.epochId, lastVoicedFrame: e.lastVoicedFrame });
    }
    const d = this.deferredSeal, p = this.pipeline;
    if (!d || !p || p.calibrating) return;
    this.deferredSeal = null;
    const turn = this.view.turn.turn;
    if (d.epochId === p.epochId && this.view.turn.phase === 'capturing' && turn && turn.startFrame <= d.frame) {
      this.dispatch({ type: 'seal', frame: d.frame, reason: 'manual', epochId: d.epochId, lastVoicedFrame: p.lastVoicedFrame });
    }
  }

  private frameTime(frame: number): number {
    const map = this.pipeline?.clock.current();
    return map && map.status !== 'invalid' ? frameToPageTimeMs(map, frame) : this.deps.now();
  }

  private onTick(): void {
    const p = this.pipeline, c = this.capture;
    if (!p || !c) return;
    const change = p.sampleClock(() => c.context.currentTime, () => this.deps.now());
    if (change) this.dispatch(change);
    this.dispatch({ type: 'tick', frame: p.ring.availableTo ?? 0, epochId: p.epochId, lastVoicedFrame: p.lastVoicedFrame });
    if (this.waiting && this.deps.now() - this.waiting.since > POST_ROLL_WAIT_MS) this.dispatch({ type: 'cancel', message: '音频中断，未能录完这一句，请重说' });
  }

  /** The 「说完」 button / Enter (auto mode only: a push-to-talk turn is sealed by its release). */
  sealManually(): void {
    const p = this.pipeline;
    if (!p || this.view.inputMode === 'ptt') return;
    const frame = p.ring.availableTo ?? 0;
    // While the VAD still seeds its noise floor, speech-start has not been reported yet: keep the keypress and apply it
    // once the replay shows speech started before it (onPipeline), instead of dropping it as "nothing to seal".
    if (p.calibrating && this.view.turn.phase === 'listening') { this.deferredSeal = { epochId: p.epochId, frame }; return; }
    this.dispatch({ type: 'seal', frame, reason: 'manual', epochId: p.epochId, lastVoicedFrame: p.lastVoicedFrame });
  }

  /** Auto ↔ push-to-talk: an unsealed capture is cancelled quietly; a sent request or a clarification goes on. */
  setInputMode(mode: InputMode): void {
    if (mode === this.view.inputMode) return;
    this.ptt = null; this.deferredSeal = null;
    this.pipeline?.resetVad(); // a half-heard VAD utterance must not carry over into the other mode
    this.set({ inputMode: mode, status: statusFor(this.view.turn.phase, mode) });
    if (this.view.turn.phase !== 'capturing') return;
    this.dispatch({ type: 'cancel', message: `已切换为${mode === 'ptt' ? '按住空格说' : '自动听写'}` });
    this.set({ receipt: '' });
  }

  get pttHolding(): boolean { return this.ptt !== null; }

  /** Push-to-talk press (Space down / 按住说话): opens a turn at the current frame; true when this press owns it. */
  pttPress(input: PttInput = 'key'): boolean {
    const p = this.pipeline;
    if (!p || this.ptt || this.view.connection !== 'live' || this.view.inputMode !== 'ptt' || this.view.turn.phase !== 'listening') return false;
    const frame = p.ring.availableTo ?? 0;
    const step = this.dispatch({ type: 'speech-start', frame, timeMs: this.frameTime(frame), epochId: p.epochId, source: 'ptt' });
    if (!step.dropped) this.ptt = { at: this.deps.now(), input };
    return !step.dropped;
  }

  /** Release (Space/button up; 'any' = blur, hidden page): seals at the release frame; < PTT_MIN_HOLD_MS is dropped. */
  pttRelease(input: PttInput | 'any' = 'any'): void {
    const press = this.ptt, p = this.pipeline, turn = this.view.turn.turn;
    if (!press || (input !== 'any' && input !== press.input)) return; // e.g. a Space keyup while the mouse holds
    this.ptt = null;
    if (!p || !turn || turn.source !== 'ptt' || this.view.turn.phase !== 'capturing') return;
    if (this.deps.now() - press.at < PTT_MIN_HOLD_MS) { this.dispatch({ type: 'cancel', message: '按住时间太短，已忽略' }); this.set({ receipt: '' }); return; }
    const frame = p.ring.availableTo ?? 0;
    if (frame <= turn.startFrame) { this.dispatch({ type: 'cancel', message: '没有录到声音，请检查麦克风后重试' }); return; } // stream stalled
    const step = this.dispatch({ type: 'seal', frame, reason: 'ptt', epochId: p.epochId, lastVoicedFrame: frame });
    if (step.dropped) this.dispatch({ type: 'cancel', message: `无法提交：${step.dropped}` }); // never stay capturing
  }

  private dispatch(event: TurnEvent): TurnStep {
    const before = this.view.turn;
    const step = reduceTurn(before, event, this.turnConfig);
    if (step.dropped) return step;
    const patch: Partial<EngineView> = { turn: step.state, status: statusFor(step.state.phase, this.view.inputMode) };
    if (step.state.turn === null && before.turn !== null) {
      // The turn ended (applied, cancelled, failed): drop pending UI and in-flight work for it.
      this.inflight?.abort(); this.inflight = null; this.waiting = null; this.clearClarify();
      Object.assign(patch, { pending: null, highlights: [] });
      const o = step.state.lastOutcome;
      if (o && o.kind !== 'applied') {
        patch.receipt = o.kind === 'cancelled' ? `已取消：${o.message}` : `未执行：${o.message}`;
        patch.landing = []; // clarification location markers must not outlive the turn
      }
      if (o && this.view.last?.turnId === o.turnId) patch.last = { ...this.view.last, outcome: o.kind, terminal: o.kind === 'applied' ? null : o.message };
    }
    this.set(patch);
    for (const effect of step.effects) {
      const run = () => { void this.submit(effect.turnId, effect.revision, effect.fromFrame, effect.toFrame, effect.epochId, effect.sealReason); };
      if ((this.pipeline?.ring.availableTo ?? 0) >= effect.toFrame) run();
      else this.waiting = { toFrame: effect.toFrame, run, since: this.deps.now() };
    }
    return step;
  }

  // ---------------------------------------------------------------- submit → plan
  private async submit(turnId: string, revision: number, fromFrame: number, toFrame: number, epochId: string, sealReason: string): Promise<void> {
    const p = this.pipeline, session = this.session;
    if (!p || !session) return;
    const sealedAt = this.deps.now();
    const clip = buildClip(p, { fromFrame, toFrame, epochId }, `${turnId}-r${revision}`);
    if (!clip.ok) { this.dispatch({ type: 'cancel', message: clip.reason }); return; }
    const start = this.frameTime(fromFrame), end = this.frameTime(toFrame);
    const window = { from: start - (this.deps.pointerLeadMs ?? 4000), to: end };
    const request: Omit<AlignRequest, 'sessionToken'> = {
      turnId, revision, configVersion: this.deps.configVersion, audio: { wavBase64: clip.wavBase64, meta: clip.meta },
      pointer: this.pointer.between(window.from, window.to), scene: this.view.scene.current,
    };
    const record: TurnRecord = { turnId, sealReason, evidenceMode: session.evidenceMode ?? 'live', window, request, alignment: null, receipt: null, sceneAfter: null, finalPlan: null, outcome: 'processing', terminal: null, timings: { resampleMs: Math.round(clip.resampleMs), wavBytes: clip.wavBytes } };
    this.set({ last: record, receipt: '', transcript: '' });
    const controller = new AbortController();
    this.inflight = controller;
    let alignment: AlignmentResponse;
    try {
      alignment = await this.deps.alignAndEdit({ ...request, sessionToken: session.sessionToken }, controller.signal);
    } catch (error) {
      if (controller.signal.aborted) return;
      this.dispatch({ type: 'response', turnId, revision, outcome: 'failed', message: error instanceof Error ? error.message : String(error) });
      if (error instanceof PointSpeakApiError && error.status === 401) void this.end('会话已失效，请重新开始');
      return;
    }
    if (this.inflight === controller) this.inflight = null;
    try {
      this.handleResponse(alignment, record, turnId, revision, sealedAt);
    } catch (error) {
      // Defence in depth: an unexpected response must fail this turn, never leave it stuck in processing.
      this.dispatch({ type: 'response', turnId, revision, outcome: 'failed', message: `响应处理失败：${error instanceof Error ? error.message : String(error)}` });
    }
  }

  private handleResponse(alignment: AlignmentResponse, record: TurnRecord, turnId: string, revision: number, sealedAt: number): void {
    const latency = Math.round(this.deps.now() - sealedAt);
    const timings = { ...record.timings, responseLatencyMs: latency, timingRequestMs: alignment.diagnostics.timingRequestMs, intentRequestMs: alignment.diagnostics.intentRequestMs };
    const plan = alignment.plan;
    if (plan.turnId !== turnId || plan.revision !== revision) { this.dispatch({ type: 'response', turnId, revision, outcome: 'failed', message: '响应与当前轮次不匹配' }); return; }
    const active = this.view.turn.turn;
    if (!active || active.turnId !== turnId || active.revision !== revision) return; // late, cancelled or foreign: leave the record as ended
    // Deepgram's raw transcript separates Chinese words with spaces; show the normalized one (the export keeps both).
    const heard = alignment.normalizedTranscript || alignment.rawTranscript;
    const noSpeech = alignment.diagnostics.noSpeech;
    if (noSpeech) {
      // Nothing usable was said (noise, or a hallucinated transcript): the server parsed nothing, so nothing edits.
      // Auto mode ends quietly (noise can set the VAD off); push-to-talk says so, since the press was deliberate.
      this.set({ last: { ...record, alignment, finalPlan: plan, timings, outcome: plan.status } });
      const ended = this.dispatch({ type: 'response', turnId, revision, outcome: 'unresolved', message: `no speech detected (${noSpeech})` });
      if (!ended.dropped) this.set({ receipt: record.sealReason === 'ptt' ? '未执行：未检测到有效语音，请重试' : '', transcript: '' });
      return;
    }
    // Record the evidence before dispatching, so an unresolved outcome's terminal reason is written on top of it.
    this.set({ transcript: heard, last: { ...record, alignment, finalPlan: plan, timings, outcome: plan.status } });
    const accepted = this.dispatch({ type: 'response', turnId, revision, outcome: plan.status, message: plan.issues.join('；') || '无法确定要修改的元素或位置' });
    if (accepted.dropped) return;
    // Visible receipt only: the exported terminal reason keeps the plan's own issue text.
    if (plan.status === 'unresolved') this.set({ receipt: `未执行：${unresolvedMessage(plan, heard)}` });
    if (plan.status === 'ready') this.applyPlan(plan);
    else if (plan.status === 'clarify') this.openClarify(alignment);
  }

  private applyPlan(plan: EditPlan): void {
    const result = applyEditPlan(this.view.scene.current, plan, activeTurnOf(this.view.turn), this.applied);
    if (result.status === 'rejected') { this.dispatch({ type: 'apply-rejected', turnId: plan.turnId, revision: plan.revision, message: result.reason }); return; }
    if (result.status === 'duplicate') { this.dispatch({ type: 'applied', turnId: plan.turnId, revision: plan.revision }); return; }
    this.applied.set(plan.planId, result.receipt);
    const receipt = describeReceipt(result.receipt);
    this.set({ scene: commitScene(this.view.scene, result.nextScene), receipt, landing: result.landingMarkers, last: this.view.last && this.view.last.turnId === plan.turnId ? { ...this.view.last, receipt: result.receipt, sceneAfter: result.nextScene, finalPlan: plan, outcome: 'applied' } : this.view.last });
    this.flashLanding();
    this.dispatch({ type: 'applied', turnId: plan.turnId, revision: plan.revision, message: receipt });
    this.set({ receipt });
  }

  // ---------------------------------------------------------------- clarification
  private openClarify(alignment: AlignmentResponse): void {
    const plan = alignment.plan;
    const pending: PendingTurn = { turnId: plan.turnId, revision: plan.revision, expectedSceneVersion: plan.expectedSceneVersion, intent: plan.intent, mentions: alignment.mentions, bindings: plan.bindings, expiresAtMs: this.deps.now() + (this.deps.clarifyTimeoutMs ?? 30_000) };
    this.set({ pending, ...candidateVisuals(pending) });
    this.clarifyTimer = setTimeout(() => this.dispatch({ type: 'clarify-timeout', turnId: pending.turnId }), this.deps.clarifyTimeoutMs ?? 30_000);
  }

  confirm(mentionId: string, target: Target): string | null {
    const pending = this.view.pending;
    if (!pending) return '没有待确认的指代';
    const result = confirmCandidate(pending, { turnId: pending.turnId, mentionId, target }, this.view.scene.current, this.deps.now());
    if (!result.ok) return result.reason;
    this.dispatch({ type: 'confirmed', turnId: pending.turnId, revision: result.pending.revision });
    if (result.plan.status === 'ready') { this.clearClarify(); this.set({ pending: null, highlights: [], landing: [] }); this.applyPlan(result.plan); }
    else this.set({ pending: result.pending, ...candidateVisuals(result.pending) });
    return null;
  }

  cancelPending(): void { this.dispatch({ type: 'cancel', message: '已取消本轮' }); }

  private clearClarify(): void { if (this.clarifyTimer) clearTimeout(this.clarifyTimer); this.clarifyTimer = null; }

  private flashLanding(): void {
    if (this.landingTimer) clearTimeout(this.landingTimer);
    this.landingTimer = setTimeout(() => this.set({ landing: [] }), 2500);
  }

  // ---------------------------------------------------------------- undo / reset
  undo(): void {
    if (this.view.turn.turn) this.dispatch({ type: 'cancel', message: '撤销上一轮' });
    const next = undoLastTurn(this.view.scene);
    if (next) this.set({ scene: next, receipt: '已撤销上一轮全部修改', landing: [] });
  }

  reset(): void {
    if (this.view.turn.turn) this.dispatch({ type: 'cancel', message: '重置场景' });
    this.set({ scene: resetScene(this.view.scene), receipt: '已重置为初始商品页', landing: [], pending: null, highlights: [] });
  }
}

function candidateVisuals(pending: PendingTurn): Pick<EngineView, 'highlights' | 'landing'> {
  const open = pending.bindings.filter(b => b.status === 'ambiguous');
  const highlights = open.flatMap(b => b.alternatives.flatMap(a => (a.kind === 'element' ? [a.elementId] : [])));
  const landing = open.flatMap(b => b.alternatives.flatMap(a => (a.kind === 'location' ? [{ elementId: '', requestedPoint: a.point, center: a.point, clamped: false }] : [])));
  return { highlights, landing };
}
