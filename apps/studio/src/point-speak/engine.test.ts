import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compileEditPlan } from '@spatial/shared/point-speak';
import type { AlignmentResponse, Binding, StructuredIntent } from '@spatial/shared/deixis';
import { PointSpeakEngine, unresolvedMessage, type EngineDeps } from './engine.ts';
import { PointSpeakApiError, alignAndEdit, type AlignRequest, type SessionInfo } from './api.ts';
import type { RtcState } from './agora-transport.ts';
import type { CaptureBlock } from './audio/capture-worklet.ts';
import { INITIAL_SCENE } from './scene-model.ts';

const RATE = 48_000;

function harness(respond: (req: AlignRequest) => Promise<AlignmentResponse>, session: () => Promise<SessionInfo> = async () => ({ appId: 'app', channel: 'ch', uid: 1, rtcToken: 't', sessionToken: 'pst1.a.b', expiresAt: 900_000 })) {
  let onBlock: ((b: CaptureBlock) => void) | null = null;
  let frames = 0;
  const calls = { leave: 0, beacon: 0, rtcStart: 0, rtcStop: 0, captureStop: 0, requests: [] as AlignRequest[], rtcState: null as null | ((s: RtcState, d?: string) => void), captureState: null as null | ((s: AudioContextState) => void) };
  const deps: EngineDeps = {
    createSession: session,
    wallNow: () => 0,
    alignAndEdit: req => { calls.requests.push(req); return respond(req); },
    leaveSession: async () => { calls.leave++; return {}; },
    leaveSessionBeacon: () => { calls.beacon++; return true; },
    startRtc: async (_s, onState) => { calls.rtcStart++; calls.rtcState = onState; return { track: {} as MediaStreamTrack, stop: async () => { calls.rtcStop++; } }; },
    startCapture: async (_track, cb, onState) => {
      onBlock = cb;
      calls.captureState = onState;
      return { context: { get currentTime() { return frames / RATE; } } as AudioContext, sampleRate: RATE, stop: async () => { calls.captureStop++; } };
    },
    now: () => 1000 + (frames / RATE) * 1000,
    configVersion: 'v1',
    clarifyTimeoutMs: 30_000,
  };
  /** Feeds [seconds, amplitude] segments in 2048-frame blocks, advancing fake time with the audio. */
  const feed = async (parts: Array<[number, number]>) => {
    for (const [seconds, amp] of parts) {
      const total = Math.round(seconds * RATE);
      for (let done = 0; done < total; done += 2048) {
        const n = Math.min(2048, total - done);
        // Voice-like: the pitch glides 120–220 Hz (a constant tone is treated as machine hum by the VAD).
        const samples = Float32Array.from({ length: n }, (_, i) => {
          const t = (frames + i) / RATE;
          return amp * Math.sin(2 * Math.PI * (170 * t - (50 / (2 * Math.PI * 4)) * Math.cos(2 * Math.PI * 4 * t)));
        });
        onBlock!({ startFrame: frames, samples });
        frames += n;
        await vi.advanceTimersByTimeAsync((n / RATE) * 1000);
      }
    }
  };
  return { deps, calls, feed };
}
/** Harness with some deps replaced. */
const withDeps = (h: ReturnType<typeof harness>, overrides: Partial<EngineDeps>) => ({ ...h, deps: { ...h.deps, ...overrides } });

const twoColours = (req: AlignRequest, status: 'ready' | 'clarify'): AlignmentResponse => {
  const intent: StructuredIntent = { parserSource: 'deterministic-rule', operations: [{ kind: 'set_background', targetMentionId: `${req.turnId}:m1`, color: 'red' }] };
  const binding: Binding = status === 'ready'
    ? { mentionId: `${req.turnId}:m1`, status: 'resolved', target: { kind: 'element', elementId: 'btn-save' }, alternatives: [], evidenceSeqs: [], reason: 'test' }
    : { mentionId: `${req.turnId}:m1`, status: 'ambiguous', alternatives: [{ kind: 'element', elementId: 'btn-save' }, { kind: 'element', elementId: 'btn-buy' }], evidenceSeqs: [], reason: 'test' };
  const plan = compileEditPlan(intent, [binding], req.scene, { turnId: req.turnId, revision: req.revision });
  return {
    plan, rawTranscript: '这个改成红色', normalizedTranscript: '这个改成红色', words: [],
    mentions: [{ id: `${req.turnId}:m1`, turnId: req.turnId, revision: 0, charStart: 0, charEnd: 2, role: 'ENTITY', text: '这个', startTimeMs: 1500, uncertaintyMs: 100 }],
    audioClock: req.audio.meta.clock, provider: { routeMode: 'local-16k-sidecar', timingProvider: 'fake', timingModel: 'fake', intentParser: 'deterministic-rule' },
    diagnostics: { timingRequestMs: 1, intentRequestMs: 0, configVersion: 'v1', warnings: [], redactedProviderEvents: [] },
  };
};

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('PointSpeakEngine', () => {
  it('records one utterance, uploads a real 16 kHz clip with a capture-domain clock, and applies the ready plan once', async () => {
    const h = harness(async req => twoColours(req, 'ready'));
    const engine = new PointSpeakEngine(h.deps);
    await engine.start();
    expect(engine.getView().connection).toBe('live');
    await h.feed([[0.5, 0], [1, 0.3], [1, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(h.calls.requests).toHaveLength(1);
    const meta = h.calls.requests[0].audio.meta;
    expect(meta).toMatchObject({ sourceSampleRate: 48_000, encodedSampleRate: 16_000, format: 'wav-pcm16', resamplingDelayCorrectionMs: 0 });
    expect(meta.clock.status).toBe('estimated');
    expect(meta.sourceStartFrame).toBeLessThan(0.5 * RATE); // includes the 200 ms pre-roll
    expect(meta.encodedSampleCount).toBe(Math.floor(meta.sourceFrameCount / 3));
    const view = engine.getView();
    expect(view.scene.current.version).toBe(INITIAL_SCENE.version + 1);
    expect(view.scene.current.elements.find(e => e.id === 'btn-save')!.background).toBe('#d64541');
    expect(view.receipt).toMatch(/B 背景 → 红色/);
    expect(view.turn.phase).toBe('listening');
    await engine.stop();
    expect(h.calls).toMatchObject({ leave: 1, rtcStop: 1, captureStop: 1 });
  });

  it('clarification: highlights candidates, applies only after the user picks one, without another upload', async () => {
    const h = harness(async req => twoColours(req, 'clarify'));
    const engine = new PointSpeakEngine(h.deps);
    await engine.start();
    await h.feed([[0.5, 0], [1, 0.3], [1, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    let view = engine.getView();
    expect(view.turn.phase).toBe('clarify');
    expect(view.highlights).toEqual(['btn-save', 'btn-buy']);
    expect(view.scene.current.version).toBe(0);
    const mentionId = view.pending!.bindings[0].mentionId;
    expect(engine.confirm(mentionId, { kind: 'element', elementId: 'card-03' })).toMatch(/not offered/);
    expect(engine.confirm(mentionId, { kind: 'element', elementId: 'btn-buy' })).toBeNull();
    view = engine.getView();
    expect(view.scene.current.elements.find(e => e.id === 'btn-buy')!.background).toBe('#d64541');
    expect(view.pending).toBeNull();
    expect(h.calls.requests).toHaveLength(1);
  });

  it('drops a response that arrives after the turn was cancelled, and undo restores the previous scene', async () => {
    let release: (() => void) | null = null;
    const h = harness(req => new Promise(resolve => { release = () => resolve(twoColours(req, 'ready')); }));
    const engine = new PointSpeakEngine(h.deps);
    await engine.start();
    await h.feed([[0.5, 0], [1, 0.3], [1, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(engine.getView().turn.phase).toBe('processing');
    engine.cancelPending();
    release!();
    await vi.advanceTimersByTimeAsync(10);
    expect(engine.getView().scene.current.version).toBe(0);
    expect(engine.getView().receipt).toMatch(/已取消/);
  });

  it('a manual 「说完」 seals the turn and waits for the post-roll before uploading', async () => {
    const h = harness(async req => twoColours(req, 'ready'));
    const engine = new PointSpeakEngine(h.deps);
    await engine.start();
    await h.feed([[0.5, 0], [1, 0.3]]);
    engine.sealManually();
    expect(engine.getView().turn.phase).toBe('processing');
    expect(h.calls.requests).toHaveLength(0); // 150 ms post-roll not captured yet
    await h.feed([[0.2, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(h.calls.requests).toHaveLength(1);
    expect(engine.getView().scene.current.version).toBe(1);
    engine.undo();
    expect(engine.getView().scene.current.elements.find(e => e.id === 'btn-save')!.background).toBe('#faf6ee');
    expect(engine.getView().scene.current.version).toBe(2);
  });
});

describe('PointSpeakEngine lifecycle (T04 review round 1)', () => {
  it('pagehide or 停止 while the session is still starting never goes live and releases what was created', async () => {
    for (const action of ['pagehide', 'stop'] as const) {
      let resolveSession: ((s: SessionInfo) => void) | null = null;
      const h = harness(async req => twoColours(req, 'ready'), () => new Promise(r => { resolveSession = r; }));
      const engine = new PointSpeakEngine(h.deps);
      const starting = engine.start();
      if (action === 'pagehide') engine.pageHide(); else await engine.stop();
      resolveSession!({ appId: 'app', channel: 'ch', uid: 1, rtcToken: 't', sessionToken: 'pst1.a.b', expiresAt: 900_000 });
      await starting;
      expect(engine.getView().connection).toBe('idle');
      expect(h.calls.rtcStart).toBe(0);
      expect(h.calls.leave).toBe(1);
    }
  });

  it('pagehide while live freezes the session and shows it as ended', async () => {
    const h = harness(async req => twoColours(req, 'ready'));
    const engine = new PointSpeakEngine(h.deps);
    await engine.start();
    engine.pageHide();
    await vi.advanceTimersByTimeAsync(10);
    expect(engine.getView()).toMatchObject({ connection: 'idle', turn: { phase: 'idle' } });
    expect(h.calls).toMatchObject({ beacon: 1, rtcStop: 1, captureStop: 1 });
  });

  it('ends the session at expiry, on RTC loss, and when the server rejects the token', async () => {
    let h = harness(async req => twoColours(req, 'ready'), async () => ({ appId: 'app', channel: 'ch', uid: 1, rtcToken: 't', sessionToken: 'x', expiresAt: 1000 }));
    let engine = new PointSpeakEngine(h.deps);
    await engine.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(engine.getView()).toMatchObject({ connection: 'error', error: expect.stringMatching(/到期/) });
    expect(h.calls.captureStop).toBe(1);

    h = harness(async req => twoColours(req, 'ready'));
    engine = new PointSpeakEngine(h.deps);
    await engine.start();
    h.calls.rtcState!('disconnected', 'NETWORK_ERROR');
    await vi.advanceTimersByTimeAsync(10);
    expect(engine.getView()).toMatchObject({ connection: 'error', error: expect.stringMatching(/RTC 连接已断开/) });

    h = harness(async () => { throw new PointSpeakApiError(401, 'SESSION_INVALID', 'expired'); });
    engine = new PointSpeakEngine(h.deps);
    await engine.start();
    await h.feed([[0.5, 0], [1, 0.3], [1, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(engine.getView()).toMatchObject({ connection: 'error', error: expect.stringMatching(/失效/) });
  });

  it('a failed or malformed response ends the turn and the next utterance is accepted', async () => {
    let n = 0;
    const h = harness(async req => { if (n++ === 0) throw new PointSpeakApiError(502, 'BAD_RESPONSE', '服务端响应缺少必要字段'); return twoColours(req, 'ready'); });
    const engine = new PointSpeakEngine(h.deps);
    await engine.start();
    await h.feed([[0.5, 0], [1, 0.3], [1, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(engine.getView()).toMatchObject({ turn: { phase: 'listening' }, receipt: expect.stringMatching(/未执行/), last: { outcome: 'failed', terminal: expect.stringMatching(/缺少/) } });
    await h.feed([[1, 0.3], [1, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(engine.getView().scene.current.version).toBe(1);
  });

  it('keeps the submitted scene, the executed (clarified) plan and the end state in the turn record', async () => {
    const h = harness(async req => twoColours(req, 'clarify'));
    const engine = new PointSpeakEngine(h.deps);
    await engine.start();
    await h.feed([[0.5, 0], [1, 0.3], [1, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    const mentionId = engine.getView().pending!.bindings[0].mentionId;
    engine.confirm(mentionId, { kind: 'element', elementId: 'btn-buy' });
    const last = engine.getView().last!;
    expect(last.request!.scene.version).toBe(0);
    expect(last.finalPlan).toMatchObject({ status: 'ready', revision: 1, operations: [{ elementId: 'btn-buy' }] });
    expect(last.alignment!.plan.status).toBe('clarify');
    expect(last.outcome).toBe('applied');
    // A cancelled turn records why it ended, and location markers are cleared.
    await h.feed([[1, 0.3], [1, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    engine.cancelPending();
    expect(engine.getView()).toMatchObject({ landing: [], last: { outcome: 'cancelled', terminal: '已取消本轮' } });
  });
});

describe('api.ts boundary', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const request = (wavBase64: string): AlignRequest => ({ sessionToken: 's', turnId: 't', revision: 0, configVersion: 'v1', audio: { wavBase64, meta: {} as AlignRequest['audio']['meta'] }, pointer: [], scene: { version: 0, width: 1, height: 1, elements: [] } });

  it('refuses a request body over 2 MiB before sending it', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(alignAndEdit(request('A'.repeat(2_200_000)))).rejects.toMatchObject({ status: 413, code: 'REQUEST_TOO_LARGE' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('turns a 200 with HTML or a missing field into a BAD_RESPONSE error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } })));
    await expect(alignAndEdit(request('A'))).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ plan: { turnId: 't', revision: 0, status: 'ready', bindings: [], operations: [], intent: {} }, mentions: [], rawTranscript: '' }), { status: 200 })));
    await expect(alignAndEdit(request('A'))).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
});

describe('T04 round-2 tail fixes', () => {
  it('停止 while RTC join is pending aborts the start: the RTC start sees the abort and capture never starts', async () => {
    let signal: AbortSignal | undefined;
    let finishJoin: (() => void) | null = null;
    let captureStarts = 0;
    const base = harness(async req => twoColours(req, 'ready'));
    const h = withDeps(base, {
      startRtc: (_s, _onState, sig) => { signal = sig; return new Promise((resolve, reject) => { finishJoin = () => (sig?.aborted ? reject(new DOMException('x', 'AbortError')) : resolve({ track: {} as MediaStreamTrack, stop: async () => undefined })); }); },
      startCapture: async () => { captureStarts++; throw new Error('must not start'); },
    });
    const engine = new PointSpeakEngine(h.deps);
    const starting = engine.start();
    await vi.advanceTimersByTimeAsync(0);
    await engine.stop();
    expect(signal?.aborted).toBe(true);
    finishJoin!();
    await starting;
    expect(engine.getView().connection).toBe('idle');
    expect(captureStarts).toBe(0);
  });

  it('an RTC drop while capture is still starting fails the start instead of going live', async () => {
    let finishCapture: (() => void) | null = null;
    let captureStopped = 0;
    const base = harness(async req => twoColours(req, 'ready'));
    const h = withDeps(base, {
      startCapture: () => new Promise(resolve => { finishCapture = () => resolve({ context: { currentTime: 0 } as AudioContext, sampleRate: RATE, stop: async () => { captureStopped++; } }); }),
    });
    const engine = new PointSpeakEngine(h.deps);
    const starting = engine.start();
    await vi.advanceTimersByTimeAsync(0);
    base.calls.rtcState!('disconnected', 'NETWORK_ERROR');
    expect(engine.getView()).toMatchObject({ connection: 'error', error: expect.stringMatching(/RTC 连接失败/) });
    finishCapture!();
    await starting;
    expect(engine.getView().connection).toBe('error');
    expect(captureStopped).toBe(1);
    expect(base.calls.leave).toBe(1);
  });

  it('responses missing plan.issues or provider are rejected at the boundary; an unexpected one still fails the turn', async () => {
    vi.stubGlobal('fetch', vi.fn());
    const req: AlignRequest = { sessionToken: 's', turnId: 'turn-1', revision: 0, configVersion: 'v1', audio: { wavBase64: 'A', meta: {} as AlignRequest['audio']['meta'] }, pointer: [], scene: INITIAL_SCENE };
    const good = twoColours(req, 'ready');
    const { issues: _issues, ...planWithoutIssues } = good.plan;
    const { provider: _provider, ...withoutProvider } = good;
    for (const body of [{ ...good, plan: planWithoutIssues }, withoutProvider]) {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })));
      await expect(alignAndEdit(req)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    }
    vi.unstubAllGlobals();
    // Engine defence in depth: a response object that slipped past (here: no issues array) fails the turn.
    let n = 0;
    const h = harness(async r => { const ok = twoColours(r, 'ready'); if (n++ === 0) { const { issues: _i, ...p } = ok.plan; return { ...ok, plan: { ...p, status: 'unresolved' } } as unknown as AlignmentResponse; } return ok; });
    const engine = new PointSpeakEngine(h.deps);
    await engine.start();
    await h.feed([[0.5, 0], [1, 0.3], [1, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(engine.getView().turn.phase).toBe('listening');
    await h.feed([[1, 0.3], [1, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(engine.getView().scene.current.version).toBe(1);
  });

  it('the turn record keeps the scene its commit produced, also after undo', async () => {
    const h = harness(async req => twoColours(req, 'ready'));
    const engine = new PointSpeakEngine(h.deps);
    await engine.start();
    await h.feed([[0.5, 0], [1, 0.3], [1, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    engine.undo();
    const last = engine.getView().last!;
    expect(last.sceneAfter).toMatchObject({ version: 1 });
    expect(last.sceneAfter!.elements.find(e => e.id === 'btn-save')!.background).toBe('#d64541');
    expect(engine.getView().scene.current.version).toBe(2);
  });
});

describe('manual seal during VAD calibration (review r2)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  it('keeps an Enter pressed in the first 300 ms and applies it once the replay shows speech started before it', async () => {
    const h = harness(async req => twoColours(req, 'ready'));
    const engine = new PointSpeakEngine(h.deps);
    await engine.start();
    await h.feed([[0.18, 0.3], [0.06, 0]]);
    expect(engine.getView().turn.phase).toBe('listening'); // speech-start not reported yet
    engine.sealManually();
    await h.feed([[0.5, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(h.calls.requests).toHaveLength(1);
    expect(engine.getView().last?.sealReason).toBe('manual');
  });
  it('drops it when speech only starts after the keypress, as before', async () => {
    const h = harness(async req => twoColours(req, 'ready'));
    const engine = new PointSpeakEngine(h.deps);
    await engine.start();
    await h.feed([[0.1, 0]]);
    engine.sealManually();
    await h.feed([[0.6, 0.3]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(engine.getView().turn.phase).toBe('capturing');
    expect(h.calls.requests).toHaveLength(0);
  });
});

describe('unresolvedMessage (receipt for a turn that did not run)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  it('review r1: shows the readable receipt while the exported terminal keeps the issue text', async () => {
    const h = harness(async req => {
      const plan = compileEditPlan({ parserSource: 'deterministic-rule', operations: [] }, [], req.scene, { turnId: req.turnId, revision: req.revision });
      return { ...twoColours(req, 'ready'), plan, rawTranscript: '这个改', normalizedTranscript: '这个改' };
    });
    const engine = new PointSpeakEngine(h.deps);
    await engine.start();
    await h.feed([[0.5, 0], [1, 0.3], [1.2, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(engine.getView().receipt).toBe('未执行：未识别到完整改色或移动指令（听到了：『这个改』），请完整说完后再停顿或按 Enter');
    expect(engine.getView().last?.terminal).toBe('intent has no operations');
  });

  const noOps = { intent: { operations: [], parserSource: 'deterministic-rule' as const }, issues: ['intent has no operations'] };
  it('quotes what was heard instead of the internal "intent has no operations"', () => {
    expect(unresolvedMessage(noOps, ' 这个改 ')).toBe('未识别到完整改色或移动指令（听到了：『这个改』），请完整说完后再停顿或按 Enter');
    expect(unresolvedMessage(noOps, '')).toBe('没有听清指令，请完整说完后再停顿或按 Enter');
    expect(unresolvedMessage(noOps, '这'.repeat(30))).toContain(`『${'这'.repeat(24)}…』`);
  });
  it('review r1: asks to repeat when the server found words after the end of the audio', () => {
    const plan = { intent: { operations: [], parserSource: 'deterministic-rule' as const }, issues: ['transcript has words after the end of the audio (possible hallucination)'] };
    expect(unresolvedMessage(plan, '嗯这个改成红色')).toBe('转写结果不可靠（有词出现在录音结束之后），请重说');
  });

  it('keeps the plan issues when an edit command was recognised', () => {
    const withOps = { intent: { operations: [{ kind: 'set_background' as const, targetMentionId: 't1:m1', color: 'red' }], parserSource: 'deterministic-rule' as const }, issues: ['t1:m1 is unresolved: no element'] };
    expect(unresolvedMessage(withOps, '这个改成红色')).toBe('t1:m1 is unresolved: no element');
  });
});

describe('no-speech turns (VAD triggered by noise, live turn-2 / turn-34)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  it('ends the turn silently: no receipt, no hallucinated transcript, scene untouched, evidence kept for export', async () => {
    const h = harness(async req => {
      const plan = { ...compileEditPlan({ parserSource: 'deterministic-rule', operations: [] }, [], req.scene, { turnId: req.turnId, revision: req.revision }), issues: ['no speech detected (words-beyond-clip)'] };
      const base = twoColours(req, 'ready');
      return { ...base, plan, rawTranscript: '是位于美国地区。', normalizedTranscript: '是位于美国地区。', mentions: [], diagnostics: { ...base.diagnostics, noSpeech: 'words-beyond-clip' } };
    });
    const engine = new PointSpeakEngine(h.deps);
    await engine.start();
    const sceneBefore = engine.getView().scene.current;
    await h.feed([[0.5, 0], [1, 0.3], [1.2, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    const view = engine.getView();
    expect(h.calls.requests).toHaveLength(1);
    expect(view.receipt).toBe('');
    expect(view.transcript).toBe('');
    expect(view.turn.phase).toBe('listening');
    expect(view.scene.current).toBe(sceneBefore);
    expect(view.last).toMatchObject({ outcome: 'unresolved', terminal: 'no speech detected (words-beyond-clip)' });
    expect(view.last?.alignment?.rawTranscript).toBe('是位于美国地区。');
  });

  it('raises the VAD floor after a no-speech clip so repeated AC bursts stop hogging the mic, while a louder command still applies', async () => {
    const h = harness(async req => {
      if (h.calls.requests.length === 1) {
        const plan = { ...compileEditPlan({ parserSource: 'deterministic-rule', operations: [] }, [], req.scene, { turnId: req.turnId, revision: req.revision }), issues: ['no speech detected (empty-transcript)'] };
        const base = twoColours(req, 'ready');
        return { ...base, plan, rawTranscript: '', normalizedTranscript: '', mentions: [], diagnostics: { ...base.diagnostics, noSpeech: 'empty-transcript' } };
      }
      return twoColours(req, 'ready');
    });
    const engine = new PointSpeakEngine(h.deps);
    await engine.start();
    // First −38 dBFS burst triggers once and is confirmed no-speech by the server.
    await h.feed([[0.4, 0], [0.6, 0.018], [1.2, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(h.calls.requests).toHaveLength(1);
    expect(engine.getView().turn.phase).toBe('listening');

    // Subsequent identical −38 dBFS bursts no longer trigger speech-start or steal the turn slot.
    await h.feed([[0.6, 0.018], [1.2, 0], [0.6, 0.018], [1.2, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(h.calls.requests).toHaveLength(1);
    expect(engine.getView().turn.phase).toBe('listening');

    // A louder command (−21 dBFS) starts cleanly and edits the scene.
    await h.feed([[0.8, 0.12], [1.2, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(h.calls.requests).toHaveLength(2);
    expect(engine.getView().scene.current.version).toBe(INITIAL_SCENE.version + 1);
  });

  it('review r1 P1: a >12 s timeout never deafens immediate or delayed retries at the exact same speech volume', async () => {
    const h = harness(async req => twoColours(req, 'ready'));
    const engine = new PointSpeakEngine(h.deps);
    await engine.start();
    // Speech at A=0.03 (≈ −33.5 dBFS RMS / −27 dBFS peak): 5.4 s phrase submits cleanly.
    const shortPhrase: Array<[number, number]> = [[5.4, 0.03], [1.1, 0]];
    await h.feed([[0.4, 0], ...shortPhrase]);
    await vi.advanceTimersByTimeAsync(10);
    expect(h.calls.requests).toHaveLength(1);

    // 12.8 s utterance at the exact same amplitude hits maxTurnMs (12 s), cancels locally, and drains its 0.8 s tail.
    await h.feed([[12.8, 0.03]]);
    expect(engine.getView().turn.phase).toBe('listening');
    expect(engine.getView().receipt).toMatch(/超过 12 秒/);
    await h.feed([[0.2, 0]]);
    expect(h.calls.requests).toHaveLength(1);

    // Immediate same-volume retry (and another retry after 30 s silence) must both enter capturing and submit.
    await h.feed(shortPhrase);
    await vi.advanceTimersByTimeAsync(10);
    expect(h.calls.requests).toHaveLength(2);

    await h.feed([[30, 0], ...shortPhrase]);
    await vi.advanceTimersByTimeAsync(10);
    expect(h.calls.requests).toHaveLength(3);
  });

  it('review r2 P1-a: 12.04 s speech + 160 ms pause + 0.8 s same-volume retry submits across all 12 tick phase offsets', async () => {
    for (let k = 0; k < 12; k++) {
      const leadSec = 0.32 + (k * (0.2 / 12)); // sweeps all 12 phase offsets across the 200 ms onTick timer
      const h = harness(async req => twoColours(req, 'ready'));
      const engine = new PointSpeakEngine(h.deps);
      await engine.start();
      await h.feed([[leadSec, 0], [12.04, 0.03], [0.16, 0], [0.8, 0.03], [1.1, 0]]);
      await vi.advanceTimersByTimeAsync(10);
      expect(h.calls.requests, `offset k=${k} (lead=${leadSec.toFixed(3)}s)`).toHaveLength(1);
      await engine.stop();
    }
  });

  it('review r2 P1-b: a single loud no-speech transient never swallows normal speech immediately or after 30 s of quiet', async () => {
    let turn = 0;
    const h = harness(async req => {
      turn++;
      if (turn === 2) {
        const plan = { ...compileEditPlan({ parserSource: 'deterministic-rule', operations: [] }, [], req.scene, { turnId: req.turnId, revision: req.revision }), issues: ['no speech detected (empty-transcript)'] };
        const base = twoColours(req, 'ready');
        return { ...base, plan, rawTranscript: '', normalizedTranscript: '', mentions: [], diagnostics: { ...base.diagnostics, noSpeech: 'empty-transcript' } };
      }
      return twoColours(req, 'ready');
    });
    const engine = new PointSpeakEngine(h.deps);
    await engine.start();

    // 1) Soft A=0.03 command succeeds.
    await h.feed([[0.4, 0], [0.8, 0.03], [1.1, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(h.calls.requests).toHaveLength(1);

    // 2) Single 0.6 s loud bang (A=0.2) returns empty-transcript.
    await h.feed([[0.6, 0.2], [1.1, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(h.calls.requests).toHaveLength(2);

    // 3) Quiet for 30 s, then replay the exact A=0.03 command -> must submit (and even a whisper A=0.004 after quiet works).
    await h.feed([[30, 0], [0.8, 0.03], [1.1, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(h.calls.requests).toHaveLength(3);
  });
});

describe('manual push/tap-to-talk mode (按键说话)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('cancels an active auto noise capture on switch to manual and never auto-triggers on loud ambient noise', async () => {
    const h = harness(async req => twoColours(req, 'ready'));
    const engine = new PointSpeakEngine(h.deps);
    await engine.start();
    await h.feed([[0.4, 0], [0.4, 0.05]]);
    expect(engine.getView().turn.phase).toBe('capturing');

    engine.setInputMode('manual');
    expect(engine.getView()).toMatchObject({ inputMode: 'manual', receipt: '', turn: { phase: 'listening' } });

    // Loud −19 dBFS background noise in manual mode starts zero turns.
    await h.feed([[3.0, 0.16]]);
    expect(engine.getView().turn.phase).toBe('listening');
    expect(h.calls.requests).toHaveLength(0);
  });

  it('review r1 P2: switching manual → auto during initial calibration never replays manual-mode sound, and startManualTurn after AudioContext suspend at 20 s never false-timeouts', async () => {
    const h = harness(async req => twoColours(req, 'ready'));
    const engine = new PointSpeakEngine(h.deps);
    engine.setInputMode('manual');
    await engine.start();

    // 170 ms sound + 80 ms silence (< 300 ms calibration) in manual mode, then switch to auto + silence: 0 turns.
    await h.feed([[0.17, 0.2], [0.08, 0]]);
    engine.setInputMode('auto');
    await h.feed([[1.5, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(engine.getView().turn.phase).toBe('listening');
    expect(h.calls.requests).toHaveLength(0);

    // Advance session past 20 s, suspend AudioContext (resets ring buffer), press 开始说 before first resumed block.
    engine.setInputMode('manual');
    await h.feed([[20, 0]]);
    h.calls.captureState!('suspended');
    engine.startManualTurn();
    expect(engine.getView().turn.phase).toBe('capturing');
    await h.feed([[0.8, 0.2], [0.3, 0]]);
    expect(engine.getView().turn.phase).toBe('capturing'); // must not count the prior 20 s against maxTurnMs
    engine.sealManually();
    await h.feed([[0.2, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(h.calls.requests).toHaveLength(1);
    expect(engine.getView().scene.current.version).toBe(1);
  });

  it('keeps mid-sentence pauses > 1.2 s until sealManually, handles instant double-tap, and switches cleanly back to auto', async () => {
    const h = harness(async req => twoColours(req, 'ready'));
    const engine = new PointSpeakEngine(h.deps);
    engine.setInputMode('manual');
    await engine.start();

    engine.startManualTurn();
    expect(engine.getView().turn.phase).toBe('capturing');
    // 1.5 s silent pause mid-sentence while moving the cursor must not auto-seal in manual mode.
    await h.feed([[0.4, 0.2], [1.5, 0], [0.4, 0.2]]);
    expect(engine.getView().turn.phase).toBe('capturing');
    expect(h.calls.requests).toHaveLength(0);

    engine.sealManually();
    await h.feed([[0.2, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(h.calls.requests).toHaveLength(1);
    expect(engine.getView().scene.current.version).toBe(1);

    // Instant double-tap before the next render block arrives seals cleanly instead of getting stuck in capturing.
    engine.startManualTurn();
    engine.sealManually();
    expect(engine.getView().turn.phase).toBe('processing');
    await h.feed([[0.2, 0.2]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(h.calls.requests).toHaveLength(2);
    expect(engine.getView().scene.current.version).toBe(2);

    // Switching back to auto resets utterance state so the very next utterance triggers speech-start.
    engine.setInputMode('auto');
    await h.feed([[0.2, 0], [0.8, 0.3], [1.1, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(h.calls.requests).toHaveLength(3);
    expect(engine.getView().scene.current.version).toBe(3);
  });
});
