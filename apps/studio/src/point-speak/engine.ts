// Orchestrates one trial session without React: session → RTC (shared mic track) → capture pipeline → turn
// coordinator → clip upload → plan → applyEditPlan (the single commit gate) or clarification → confirmCandidate.
// UI subscribes to immutable views. All side effects go through injectable deps so the flow is unit-testable.
import { applyEditPlan, commitScene, confirmCandidate, createSceneHistory, resetScene, undoLastTurn, type ExecutionReceipt, type LandingMarker, type PendingTurn, type SceneHistory } from '@spatial/shared/point-speak';
import type { AlignmentResponse, EditPlan, Target } from '@spatial/shared/deixis';
import { CapturePipeline, type PipelineEvent } from './audio/capture-pipeline.ts';
import { frameToPageTimeMs } from './audio/clock-map.ts';
import type { CaptureBlock, CaptureHandle } from './audio/capture-worklet.ts';
import { activeTurnOf, DEFAULT_TURN_CONFIG, initialTurnState, reduceTurn, type TurnConfig, type TurnEvent, type TurnState, type TurnStep } from './turn-coordinator.ts';
import { PointerHistory } from './pointer-tracker.ts';
import { buildClip } from './clip.ts';
import type { AlignRequest, SessionInfo } from './api.ts';
import type { RtcHandle, RtcState } from './agora-transport.ts';
import { INITIAL_SCENE, labelOf } from './scene-model.ts';

export interface EngineDeps {
  createSession(): Promise<SessionInfo>;
  alignAndEdit(request: AlignRequest, signal: AbortSignal): Promise<AlignmentResponse>;
  leaveSession(token: string): Promise<unknown>;
  leaveSessionBeacon(token: string): boolean;
  startRtc(session: SessionInfo, onState: (state: RtcState, detail?: string) => void): Promise<RtcHandle>;
  startCapture(track: MediaStreamTrack, onBlock: (b: CaptureBlock) => void, onState: (s: AudioContextState) => void): Promise<CaptureHandle>;
  now(): number;
  configVersion: string;
  /** How long before speech start pointer history is sent (covers the resolver's lookback). */
  pointerLeadMs?: number;
  clarifyTimeoutMs?: number;
}

export type Connection = 'idle' | 'starting' | 'live' | 'stopping' | 'error';

export interface TurnRecord {
  turnId: string;
  sealReason: string | null;
  window: { from: number; to: number } | null;
  request: Omit<AlignRequest, 'sessionToken'> | null;
  alignment: AlignmentResponse | null;
  receipt: ExecutionReceipt | null;
  outcome: string;
  timings: Record<string, number | null>;
}

export interface EngineView {
  connection: Connection;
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

export class PointSpeakEngine {
  readonly pointer = new PointerHistory();
  private view: EngineView;
  private listeners = new Set<() => void>();
  private session: SessionInfo | null = null;
  private rtc: RtcHandle | null = null;
  private capture: CaptureHandle | null = null;
  private pipeline: CapturePipeline | null = null;
  private tick: ReturnType<typeof setInterval> | null = null;
  private turnConfig: TurnConfig = { ...DEFAULT_TURN_CONFIG, sampleRate: 48_000 };
  private waiting: { toFrame: number; run: () => void } | null = null;
  private inflight: AbortController | null = null;
  private clarifyTimer: ReturnType<typeof setTimeout> | null = null;
  private landingTimer: ReturnType<typeof setTimeout> | null = null;
  private applied = new Map<string, ExecutionReceipt>();

  constructor(private readonly deps: EngineDeps) {
    this.view = { connection: 'idle', rtc: null, error: null, turn: initialTurnState, status: STATUS.idle, transcript: '', receipt: '', scene: createSceneHistory(INITIAL_SCENE), pending: null, landing: [], highlights: [], last: null };
  }

  getView = () => this.view;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private set(patch: Partial<EngineView>) { this.view = { ...this.view, ...patch }; for (const l of this.listeners) l(); }

  sceneVersion = () => this.view.scene.current.version;

  async start(): Promise<void> {
    if (this.view.connection === 'starting' || this.view.connection === 'live') return;
    this.set({ connection: 'starting', error: null, status: '正在连接…' });
    try {
      this.session = await this.deps.createSession();
      this.rtc = await this.deps.startRtc(this.session, (rtc, detail) => this.set({ rtc, ...(rtc === 'failed' ? { error: `RTC 连接失败：${detail ?? ''}` } : {}) }));
      this.capture = await this.deps.startCapture(this.rtc.track, b => this.onBlock(b), s => { if (s !== 'running' && this.pipeline) this.onPipeline([this.pipeline.invalidate(`AudioContext ${s}`, this.pipeline.ring.availableTo ?? 0)]); });
      this.pipeline = new CapturePipeline(this.capture.sampleRate);
      this.turnConfig = { ...DEFAULT_TURN_CONFIG, sampleRate: this.capture.sampleRate };
      this.dispatch({ type: 'session-start', epochId: this.pipeline.epochId });
      this.tick = setInterval(() => this.onTick(), 200);
      this.set({ connection: 'live' });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.teardown();
      this.set({ connection: 'error', error: `无法开始：${message}`, status: '未开始' });
    }
  }

  async stop(): Promise<void> {
    if (this.view.connection === 'idle' || this.view.connection === 'stopping') return;
    this.set({ connection: 'stopping' });
    this.dispatch({ type: 'session-stop' });
    await this.teardown();
    this.set({ connection: 'idle', rtc: null, status: STATUS.idle });
  }

  /** pagehide: stop locally and release the remote session with a beacon. */
  pageHide(): void {
    if (this.session) this.deps.leaveSessionBeacon(this.session.sessionToken);
    this.session = null;
    void this.teardown();
  }

  private async teardown(): Promise<void> {
    if (this.tick) clearInterval(this.tick);
    this.tick = null;
    this.inflight?.abort();
    this.inflight = null;
    this.waiting = null;
    this.clearClarify();
    const capture = this.capture, rtc = this.rtc, session = this.session;
    this.capture = null; this.rtc = null; this.pipeline = null; this.session = null;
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
      if (e.type === 'epoch-change') this.dispatch(e);
      else if (e.type === 'speech-start') this.dispatch({ type: 'speech-start', frame: e.frame, timeMs: this.frameTime(e.frame), epochId: e.epochId });
      else this.dispatch({ type: 'seal', frame: e.frame, reason: 'vad', epochId: e.epochId, lastVoicedFrame: e.lastVoicedFrame });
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
  }

  /** The 「说完」 button / shortcut. */
  sealManually(): void {
    const p = this.pipeline;
    if (!p) return;
    this.dispatch({ type: 'seal', frame: p.ring.availableTo ?? 0, reason: 'manual', epochId: p.epochId, lastVoicedFrame: p.lastVoicedFrame });
  }

  private dispatch(event: TurnEvent): TurnStep {
    const before = this.view.turn;
    const step = reduceTurn(before, event, this.turnConfig);
    if (step.dropped) return step;
    const patch: Partial<EngineView> = { turn: step.state, status: STATUS[step.state.phase] };
    if (step.state.turn === null && before.turn !== null) {
      // The turn ended (applied, cancelled, failed): drop pending UI and in-flight work for it.
      this.inflight?.abort(); this.inflight = null; this.waiting = null; this.clearClarify();
      Object.assign(patch, { pending: null, highlights: [] });
      const o = step.state.lastOutcome;
      if (o && o.kind !== 'applied') patch.receipt = o.kind === 'cancelled' ? `已取消：${o.message}` : `未执行：${o.message}`;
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
    const sealedAt = this.deps.now();
    const clip = buildClip(p, { fromFrame, toFrame, epochId }, `${turnId}-r${revision}`);
    if (!clip.ok) { this.dispatch({ type: 'cancel', message: clip.reason }); return; }
    const start = this.frameTime(fromFrame), end = this.frameTime(toFrame);
    const window = { from: start - (this.deps.pointerLeadMs ?? 4000), to: end };
    const request: Omit<AlignRequest, 'sessionToken'> = {
      turnId, revision, configVersion: this.deps.configVersion, audio: { wavBase64: clip.wavBase64, meta: clip.meta },
      pointer: this.pointer.between(window.from, window.to), scene: this.view.scene.current,
    };
    const record: TurnRecord = { turnId, sealReason, window, request, alignment: null, receipt: null, outcome: 'processing', timings: { resampleMs: Math.round(clip.resampleMs), wavBytes: clip.wavBytes } };
    this.set({ last: record, receipt: '', transcript: '' });
    const controller = new AbortController();
    this.inflight = controller;
    let alignment: AlignmentResponse;
    try {
      alignment = await this.deps.alignAndEdit({ ...request, sessionToken: session.sessionToken }, controller.signal);
    } catch (error) {
      if (controller.signal.aborted) return;
      this.dispatch({ type: 'response', turnId, revision, outcome: 'failed', message: error instanceof Error ? error.message : String(error) });
      this.set({ last: { ...record, outcome: 'failed' } });
      return;
    }
    if (this.inflight === controller) this.inflight = null;
    const latency = Math.round(this.deps.now() - sealedAt);
    const timings = { ...record.timings, responseLatencyMs: latency, timingRequestMs: alignment.diagnostics.timingRequestMs, intentRequestMs: alignment.diagnostics.intentRequestMs };
    const plan = alignment.plan;
    if (plan.turnId !== turnId || plan.revision !== revision) { this.dispatch({ type: 'response', turnId, revision, outcome: 'failed', message: '响应与当前轮次不匹配' }); return; }
    const accepted = this.dispatch({ type: 'response', turnId, revision, outcome: plan.status, message: plan.issues.join('；') || '无法确定要修改的元素或位置' });
    if (accepted.dropped) return; // late, cancelled or foreign
    this.set({ transcript: alignment.rawTranscript, last: { ...record, alignment, timings, outcome: plan.status } });
    if (plan.status === 'ready') this.applyPlan(plan);
    else if (plan.status === 'clarify') this.openClarify(alignment);
  }

  private applyPlan(plan: EditPlan): void {
    const result = applyEditPlan(this.view.scene.current, plan, activeTurnOf(this.view.turn), this.applied);
    if (result.status === 'rejected') { this.dispatch({ type: 'apply-rejected', turnId: plan.turnId, revision: plan.revision, message: result.reason }); return; }
    if (result.status === 'duplicate') { this.dispatch({ type: 'applied', turnId: plan.turnId, revision: plan.revision }); return; }
    this.applied.set(plan.planId, result.receipt);
    const receipt = describeReceipt(result.receipt);
    this.set({ scene: commitScene(this.view.scene, result.nextScene), receipt, landing: result.landingMarkers, last: this.view.last && { ...this.view.last, receipt: result.receipt, outcome: 'applied' } });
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

export function describeReceipt(receipt: ExecutionReceipt): string {
  const COLOR_NAMES: Record<string, string> = { '#d64541': '红色', '#2f6fd6': '蓝色', '#2f9e5b': '绿色', '#f2c230': '黄色', '#ef8a2c': '橙色', '#8e55c9': '紫色', '#e86fa3': '粉色', '#1f1f1f': '黑色', '#ffffff': '白色', '#8a8a8a': '灰色', '#8b5a3c': '棕色', '#2bb3c0': '青色' };
  return '已修改：' + receipt.changes.map(c => (c.kind === 'set_background'
    ? `${labelOf(c.elementId)} 背景 → ${COLOR_NAMES[c.to] ?? c.to}`
    : `${labelOf(c.elementId)} 移到 (${Math.round(c.toCenter.x)}, ${Math.round(c.toCenter.y)})${c.clamped ? '（已限制在画布内）' : ''}`)).join('；');
}
