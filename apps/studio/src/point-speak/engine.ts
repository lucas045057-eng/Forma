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
import { INITIAL_SCENE, labelOf } from './scene-model.ts';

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
export type InputMode = 'auto' | 'manual';

export interface TurnRecord {
  turnId: string;
  sealReason: string | null;
  evidenceMode: 'live' | 'synthetic';
  window: { from: number; to: number } | null;
  request: Omit<AlignRequest, 'sessionToken'> | null;
  alignment: AlignmentResponse | null;
  receipt: ExecutionReceipt | null;
  sceneAfter: SceneSnapshot | null; // scene produced by this turn's commit
  finalPlan: EditPlan | null; // executed plan (after clarify), or last plan if nothing ran
  outcome: string;
  terminal: string | null; // cancel / timeout / failure / rejection reason
  timings: Record<string, number | null>;
}

export interface EngineView {
  connection: Connection; inputMode: InputMode; rtc: RtcState | null; error: string | null;
  turn: TurnState; status: string; transcript: string; receipt: string;
  scene: SceneHistory; pending: PendingTurn | null; landing: LandingMarker[]; highlights: string[]; last: TurnRecord | null;
}

const STATUS: Record<TurnState['phase'], string> = { idle: '未开始', listening: '正在听…可以边指边说', capturing: '正在录这一句…', processing: '处理中…', clarify: '需要你确认指代' };
const statusFor = (phase: TurnState['phase'], mode: InputMode): string =>
  mode === 'manual' && phase === 'listening' ? '按键模式：按空格或点「开始说」，边指边说'
    : mode === 'manual' && phase === 'capturing' ? '正在录这一句…说完按空格或 Enter'
      : STATUS[phase];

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
  private tick: ReturnType<typeof setInterval> | null = null;
  private turnConfig: TurnConfig = { ...DEFAULT_TURN_CONFIG, sampleRate: 48_000 };
  private waiting: { toFrame: number; run: () => void } | null = null;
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
      capture = await this.deps.startCapture(rtc.track, b => this.onBlock(b), s => { if (s !== 'running' && this.pipeline) this.onPipeline([this.pipeline.invalidate(`AudioContext ${s}`, this.currentFrame())]); });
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
    this.pipeline.sampleClock(() => capture.context.currentTime, () => this.deps.now());
    this.turnConfig = { ...DEFAULT_TURN_CONFIG, sampleRate: capture.sampleRate };
    this.dispatch({ type: 'session-start', epochId: this.pipeline.epochId });
    this.tick = setInterval(() => this.onTick(), 200);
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
    this.capture = null; this.rtc = null; this.pipeline = null; this.session = null; this.deferredSeal = null;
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
    const manual = this.view.inputMode === 'manual';
    for (const e of events) {
      if (e.type === 'epoch-change') { this.deferredSeal = null; this.dispatch(e); }
      else if (manual) continue;
      else if (e.type === 'speech-start') this.dispatch({ type: 'speech-start', frame: e.frame, timeMs: this.frameTime(e.frame), epochId: e.epochId });
      else this.dispatch({ type: 'seal', frame: e.frame, reason: 'vad', epochId: e.epochId, lastVoicedFrame: e.lastVoicedFrame });
    }
    const d = this.deferredSeal, p = this.pipeline;
    if (!d || !p || p.calibrating || manual) return;
    this.deferredSeal = null;
    const turn = this.view.turn.turn;
    if (d.epochId === p.epochId && this.view.turn.phase === 'capturing' && turn && turn.startFrame <= d.frame) {
      this.dispatch({ type: 'seal', frame: d.frame, reason: 'manual', epochId: d.epochId, lastVoicedFrame: p.lastVoicedFrame });
    }
  }

  private currentFrame(): number {
    const p = this.pipeline, c = this.capture;
    if (!p) return 0;
    return p.ring.availableTo ?? (c ? Math.round(c.context.currentTime * p.sampleRate) : 0);
  }

  private frameTime(frame: number): number {
    const map = this.pipeline?.clock.current();
    return map && map.status !== 'invalid' ? frameToPageTimeMs(map, frame) : this.deps.now();
  }

  private onTick(): void {
    const p = this.pipeline, c = this.capture;
    if (!p || !c) return;
    if (!c.context.state || c.context.state === 'running') {
      const change = p.sampleClock(() => c.context.currentTime, () => this.deps.now());
      if (change) this.dispatch(change);
    }
    const frame = this.currentFrame();
    this.dispatch({ type: 'tick', frame, epochId: p.epochId, lastVoicedFrame: this.view.inputMode === 'manual' ? frame : p.lastVoicedFrame });
  }

  /** Switches between auto-VAD and manual push/tap-to-talk, cancelling any unsealed capture cleanly. */
  setInputMode(mode: InputMode): void {
    if (mode === this.view.inputMode) return;
    this.deferredSeal = null;
    this.pipeline?.endUtterance();
    this.view = { ...this.view, inputMode: mode };
    if (this.view.turn.phase === 'capturing') {
      this.dispatch({ type: 'cancel', message: mode === 'manual' ? '已切换为按键说话' : '已切换为自动收音' });
      this.set({ receipt: '', status: statusFor(this.view.turn.phase, mode) });
      return;
    }
    this.set({ status: statusFor(this.view.turn.phase, mode) });
  }

  toggleInputMode(): void { this.setInputMode(this.view.inputMode === 'auto' ? 'manual' : 'auto'); }

  /** Starts an utterance explicitly in manual mode so ambient noise can never preempt the turn slot. */
  startManualTurn(): void {
    const p = this.pipeline;
    if (!p || this.view.connection !== 'live' || this.view.inputMode !== 'manual' || this.view.turn.phase !== 'listening') return;
    p.finishCalibration();
    const frame = this.currentFrame();
    this.dispatch({ type: 'speech-start', frame, timeMs: this.frameTime(frame), epochId: p.epochId });
  }

  /** The 「说完」 button / shortcut. */
  sealManually(): void {
    const p = this.pipeline;
    if (!p) return;
    const raw = this.currentFrame();
    if (this.view.inputMode === 'manual') {
      const frame = this.view.turn.turn ? Math.max(raw, this.view.turn.turn.startFrame + 1) : raw;
      this.dispatch({ type: 'seal', frame, reason: 'manual', epochId: p.epochId, lastVoicedFrame: frame });
      return;
    }
    // Keep an Enter pressed during initial VAD calibration and apply it once replay confirms speech started before it.
    if (p.calibrating && this.view.turn.phase === 'listening') { this.deferredSeal = { epochId: p.epochId, frame: raw }; return; }
    this.dispatch({ type: 'seal', frame: raw, reason: 'manual', epochId: p.epochId, lastVoicedFrame: p.lastVoicedFrame });
  }

  private dispatch(event: TurnEvent): TurnStep {
    const before = this.view.turn;
    const step = reduceTurn(before, event, this.turnConfig);
    if (step.dropped) return step;
    const patch: Partial<EngineView> = { turn: step.state, status: statusFor(step.state.phase, this.view.inputMode) };
    if (step.state.turn === null && before.turn !== null) {
      if (before.phase === 'capturing' && (event.type === 'tick' || event.type === 'seal')) this.pipeline?.drainUtterance();
      else this.pipeline?.endUtterance();
      this.inflight?.abort(); this.inflight = null; this.waiting = null; this.clearClarify();
      Object.assign(patch, { pending: null, highlights: [] });
      const o = step.state.lastOutcome;
      if (o && o.kind !== 'applied') {
        patch.receipt = o.kind === 'cancelled' ? `已取消：${o.message}` : `未执行：${o.message}`;
        patch.landing = [];
      }
      if (o && this.view.last?.turnId === o.turnId) patch.last = { ...this.view.last, outcome: o.kind, terminal: o.kind === 'applied' ? null : o.message };
    }
    this.set(patch);
    for (const effect of step.effects) {
      const run = () => { void this.submit(effect.turnId, effect.revision, effect.fromFrame, effect.toFrame, effect.epochId, effect.sealReason); };
      if ((this.pipeline?.ring.availableTo ?? 0) >= effect.toFrame) run();
      else this.waiting = { toFrame: effect.toFrame, run };
    }
    return step;
  }

  // ---------------------------------------------------------------- submit → plan
  private async submit(turnId: string, revision: number, fromFrame: number, toFrame: number, epochId: string, sealReason: string): Promise<void> {
    const p = this.pipeline, session = this.session;
    if (!p || !session) return;
    if (p.clock.current().status === 'invalid' && this.capture) p.sampleClock(() => this.capture!.context.currentTime, () => this.deps.now());
    const sealedAt = this.deps.now();
    const clipNoiseP95Db = p.measureRangeP95Db(fromFrame, toFrame);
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
      this.handleResponse(alignment, record, turnId, revision, sealedAt, epochId, clipNoiseP95Db);
    } catch (error) {
      // Defence in depth: an unexpected response must fail this turn, never leave it stuck in processing.
      this.dispatch({ type: 'response', turnId, revision, outcome: 'failed', message: `响应处理失败：${error instanceof Error ? error.message : String(error)}` });
    }
  }

  private handleResponse(alignment: AlignmentResponse, record: TurnRecord, turnId: string, revision: number, sealedAt: number, epochId: string, clipNoiseP95Db: number | null): void {
    const latency = Math.round(this.deps.now() - sealedAt);
    const timings = { ...record.timings, responseLatencyMs: latency, timingRequestMs: alignment.diagnostics.timingRequestMs, intentRequestMs: alignment.diagnostics.intentRequestMs };
    const plan = alignment.plan;
    if (plan.turnId !== turnId || plan.revision !== revision) { this.dispatch({ type: 'response', turnId, revision, outcome: 'failed', message: '响应与当前轮次不匹配' }); return; }
    const active = this.view.turn.turn;
    if (!active || active.turnId !== turnId || active.revision !== revision) return; // late, cancelled or foreign: leave the record as ended
    const noSpeech = alignment.diagnostics.noSpeech;
    if (noSpeech) {
      if (clipNoiseP95Db !== null && this.pipeline?.epochId === epochId) this.pipeline.raiseNoiseFloor(clipNoiseP95Db);
      // VAD triggered by noise: end the turn without a receipt or a (possibly hallucinated) transcript; the exported
      // record keeps the evidence and a 'no speech detected (…)' terminal reason.
      this.set({ last: { ...record, alignment, finalPlan: plan, timings, outcome: plan.status } });
      const ended = this.dispatch({ type: 'response', turnId, revision, outcome: 'unresolved', message: `no speech detected (${noSpeech})` });
      if (!ended.dropped) this.set({ receipt: '', transcript: '' });
      return;
    }
    // Record the evidence before dispatching, so an unresolved outcome's terminal reason is written on top of it.
    this.set({ transcript: alignment.rawTranscript, last: { ...record, alignment, finalPlan: plan, timings, outcome: plan.status } });
    const accepted = this.dispatch({ type: 'response', turnId, revision, outcome: plan.status, message: plan.issues.join('；') || '无法确定要修改的元素或位置' });
    if (accepted.dropped) return;
    // Visible receipt only: the exported terminal reason keeps the plan's own issue text.
    if (plan.status === 'unresolved') this.set({ receipt: `未执行：${unresolvedMessage(plan, alignment.rawTranscript)}` });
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

/** Quotes what was heard when no edit command was recognised, or returns a clear hallucination / issue message. */
export function unresolvedMessage(plan: Pick<EditPlan, 'intent' | 'issues'>, rawTranscript: string): string {
  if (plan.issues.some(i => i.startsWith('transcript has words after the end of the audio'))) return '转写结果不可靠（有词出现在录音结束之后），请重说';
  if (plan.intent.operations.length === 0) {
    const heard = rawTranscript.trim();
    return heard ? `未识别到完整改色或移动指令（听到了：『${heard.length > 24 ? `${heard.slice(0, 24)}…` : heard}』），请完整说完后再停顿或按 Enter` : '没有听清指令，请完整说完后再停顿或按 Enter';
  }
  return plan.issues.join('；') || '无法确定要修改的元素或位置';
}

export function describeReceipt(receipt: ExecutionReceipt): string {
  const COLOR_NAMES: Record<string, string> = { '#d64541': '红色', '#2f6fd6': '蓝色', '#2f9e5b': '绿色', '#f2c230': '黄色', '#ef8a2c': '橙色', '#8e55c9': '紫色', '#e86fa3': '粉色', '#1f1f1f': '黑色', '#ffffff': '白色', '#8a8a8a': '灰色', '#8b5a3c': '棕色', '#2bb3c0': '青色' };
  return '已修改：' + receipt.changes.map(c => (c.kind === 'set_background'
    ? `${labelOf(c.elementId)} 背景 → ${COLOR_NAMES[c.to] ?? c.to}`
    : `${labelOf(c.elementId)} 移到 (${Math.round(c.toCenter.x)}, ${Math.round(c.toCenter.y)})${c.clamped ? '（已限制在画布内）' : ''}`)).join('；');
}
