import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compileEditPlan } from '@spatial/shared/point-speak';
import type { AlignmentResponse, Binding, StructuredIntent } from '@spatial/shared/deixis';
import { PointSpeakEngine, unresolvedMessage, type EngineDeps } from './engine.ts';
import { PointSpeakApiError, alignAndEdit, type AlignRequest, type SessionInfo } from './api.ts';
import type { RtcState } from './agora-transport.ts';
import type { CaptureBlock } from './audio/capture-worklet.ts';
import { INITIAL_SCENE } from './scene-model.ts';
import { summarize } from './trace.ts';

const RATE = 48_000;

function harness(respond: (req: AlignRequest) => Promise<AlignmentResponse>, session: () => Promise<SessionInfo> = async () => ({ appId: 'app', channel: 'ch', uid: 1, rtcToken: 't', sessionToken: 'pst1.a.b', expiresAt: 900_000 })) {
  let onBlock: ((b: CaptureBlock) => void) | null = null;
  let frames = 0;
  const calls = { leave: 0, beacon: 0, rtcStart: 0, rtcStop: 0, captureStop: 0, requests: [] as AlignRequest[], rtcState: null as null | ((s: RtcState, d?: string) => void) };
  const deps: EngineDeps = {
    createSession: session,
    wallNow: () => 0,
    alignAndEdit: req => { calls.requests.push(req); return respond(req); },
    leaveSession: async () => { calls.leave++; return {}; },
    leaveSessionBeacon: () => { calls.beacon++; return true; },
    startRtc: async (_s, onState) => { calls.rtcStart++; calls.rtcState = onState; return { track: {} as MediaStreamTrack, stop: async () => { calls.rtcStop++; } }; },
    startCapture: async (_track, cb) => {
      onBlock = cb;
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
        const samples = Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * 220 * (frames + i)) / RATE));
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
  it('keeps the plan issues when an edit command was recognised', () => {
    const withOps = { intent: { operations: [{ kind: 'set_background' as const, targetMentionId: 't1:m1', color: 'red' }], parserSource: 'deterministic-rule' as const }, issues: ['t1:m1 is unresolved: no element'] };
    expect(unresolvedMessage(withOps, '这个改成红色')).toBe('t1:m1 is unresolved: no element');
  });
});

describe('push-to-talk mode (按住空格说)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const live = async (respond: (req: AlignRequest) => Promise<AlignmentResponse> = async req => twoColours(req, 'ready')) => {
    const h = harness(respond);
    const engine = new PointSpeakEngine(h.deps);
    await engine.start();
    engine.setInputMode('ptt');
    return { h, engine };
  };

  it('noise never opens a turn; a hold opens one at the press frame and the release frame ends the clip', async () => {
    const { h, engine } = await live();
    expect(engine.getView().status).toBe('按住空格键说话，同时移动指针；松开自动执行');
    // 2 s of loud sound, then silence: the VAD hears it (and its lastVoicedFrame goes stale), but nothing opens.
    await h.feed([[2, 0.3], [1.2, 0]]);
    expect(engine.getView().turn.phase).toBe('listening');
    engine.pttPress(); // at frame 153 600
    expect(engine.getView().turn.phase).toBe('capturing');
    expect(engine.getView().status).toBe('正在录这一句，松开空格提交…');
    await h.feed([[1, 0]]); // held 1 s (quiet: the VAD marks nothing voiced)
    engine.pttRelease(); // at frame 201 600
    expect(engine.getView().turn.phase).toBe('processing');
    await h.feed([[0.2, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(h.calls.requests).toHaveLength(1);
    const meta = h.calls.requests[0].audio.meta;
    expect(meta.sourceStartFrame).toBe(153_600 - 9_600); // press − 200 ms pre-roll
    expect(meta.sourceStartFrame + meta.sourceFrameCount).toBe(201_600 + 7_200); // release + 150 ms post-roll
    expect(engine.getView().last).toMatchObject({ sealReason: 'ptt', outcome: 'applied' });
    expect(engine.getView().receipt).toMatch(/已修改/);
  });

  it('drops a press under 200 ms silently; a repeated press, Enter and the VAD neither reopen nor seal the hold', async () => {
    const { h, engine } = await live();
    await h.feed([[0.5, 0]]);
    engine.pttPress();
    await h.feed([[0.1, 0.3]]);
    engine.pttRelease();
    expect(engine.getView()).toMatchObject({ receipt: '', turn: { phase: 'listening', lastOutcome: { turnId: 'turn-1', kind: 'cancelled' } } });
    engine.pttPress();
    engine.pttPress(); // key repeat
    expect(engine.getView().turn.turn?.turnId).toBe('turn-2');
    engine.sealManually(); // Enter is not a release
    await h.feed([[0.6, 0.3], [1.3, 0]]); // the VAD would have started and ended an utterance here
    expect(engine.getView().turn.phase).toBe('capturing');
    expect(h.calls.requests).toHaveLength(0);
    engine.pttRelease();
    engine.pttRelease(); // a second release (button up + lost capture) is a no-op
    await h.feed([[0.2, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(h.calls.requests).toHaveLength(1);
    expect(h.calls.requests[0].turnId).toBe('turn-2');
  });

  it('cancels a hold past 12 s from the tick (frames held, not VAD frames); the release after it does nothing', async () => {
    const { h, engine } = await live();
    await h.feed([[0.5, 0]]);
    engine.pttPress();
    await h.feed([[12.4, 0]]);
    expect(engine.getView().turn.phase).toBe('listening');
    expect(engine.getView().receipt).toMatch(/超过 12 秒/);
    engine.pttRelease();
    await h.feed([[0.3, 0]]);
    expect(h.calls.requests).toHaveLength(0);
  });

  it('mode switches: an unsealed capture is cancelled quietly; a request in flight and a clarification go on', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let answer: 'ready' | 'clarify' = 'ready';
    const h = harness(async req => { await gate; return twoColours(req, answer); });
    const engine = new PointSpeakEngine(h.deps);
    await engine.start();
    // auto → ptt while the VAD is capturing: cancelled, no receipt, and the VAD's end of it seals nothing.
    await h.feed([[0.5, 0], [0.5, 0.3]]);
    expect(engine.getView().turn.phase).toBe('capturing');
    engine.setInputMode('ptt');
    expect(engine.getView()).toMatchObject({ inputMode: 'ptt', receipt: '', turn: { phase: 'listening' } });
    await h.feed([[1.5, 0]]);
    expect(h.calls.requests).toHaveLength(0);
    // ptt → auto while holding: cancelled the same way, and the release afterwards does nothing.
    engine.pttPress();
    await h.feed([[0.5, 0.3]]);
    engine.setInputMode('auto');
    expect(engine.getView()).toMatchObject({ inputMode: 'auto', receipt: '', turn: { phase: 'listening' } });
    engine.pttRelease();
    await h.feed([[1.5, 0]]);
    expect(h.calls.requests).toHaveLength(0);
    // A request in flight survives a switch and still applies.
    engine.setInputMode('ptt');
    engine.pttPress();
    await h.feed([[0.6, 0.3]]);
    engine.pttRelease();
    await h.feed([[0.2, 0]]);
    expect(engine.getView().turn.phase).toBe('processing');
    engine.setInputMode('auto');
    expect(engine.getView().turn.phase).toBe('processing');
    release();
    await vi.advanceTimersByTimeAsync(10);
    expect(engine.getView().receipt).toMatch(/已修改/);
    // A clarification survives a switch and can still be confirmed.
    answer = 'clarify';
    await h.feed([[0.5, 0], [1, 0.3], [1.2, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(engine.getView().turn.phase).toBe('clarify');
    engine.setInputMode('ptt');
    const pending = engine.getView().pending!;
    expect(engine.confirm(pending.bindings[0].mentionId, { kind: 'element', elementId: 'btn-buy' })).toBeNull();
    expect(engine.getView().receipt).toMatch(/A 背景 → 红色/);
  });
});

describe('no-speech and unreliable transcripts (server guard)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const noSpeech = (req: AlignRequest): AlignmentResponse => {
    const base = twoColours(req, 'ready');
    const plan = { ...compileEditPlan({ parserSource: 'deterministic-rule', operations: [] }, [], req.scene, { turnId: req.turnId, revision: req.revision }), issues: ['no speech detected (empty-transcript)'] };
    return { ...base, plan, rawTranscript: '', normalizedTranscript: '', mentions: [], diagnostics: { ...base.diagnostics, noSpeech: 'empty-transcript' } };
  };

  it('auto mode ends a no-speech turn quietly; the scene is untouched and the export keeps the reason', async () => {
    const h = harness(async req => noSpeech(req));
    const engine = new PointSpeakEngine(h.deps);
    await engine.start();
    await h.feed([[0.5, 0], [1, 0.3], [1.2, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    const view = engine.getView();
    expect(h.calls.requests).toHaveLength(1);
    expect(view).toMatchObject({ receipt: '', transcript: '', turn: { phase: 'listening' } });
    expect(view.scene.current).toBe(INITIAL_SCENE);
    expect(view.last).toMatchObject({ outcome: 'unresolved', terminal: 'no speech detected (empty-transcript)' });
  });

  it('push-to-talk says so, since the press was deliberate', async () => {
    const h = harness(async req => noSpeech(req));
    const engine = new PointSpeakEngine(h.deps);
    await engine.start();
    engine.setInputMode('ptt');
    engine.pttPress();
    await h.feed([[0.6, 0]]);
    engine.pttRelease();
    await h.feed([[0.2, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(engine.getView()).toMatchObject({ receipt: '未执行：未检测到有效语音，请重试', turn: { phase: 'listening' } });
    expect(engine.getView().scene.current).toBe(INITIAL_SCENE);
  });

  it('shows the normalized transcript (Deepgram raw text has spaces) and asks to repeat an unreliable one', async () => {
    const h = harness(async req => ({ ...twoColours(req, 'ready'), rawTranscript: '这 个 改成 红色', normalizedTranscript: '这个改成红色' }));
    const engine = new PointSpeakEngine(h.deps);
    await engine.start();
    await h.feed([[0.5, 0], [1, 0.3], [1.2, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(engine.getView().transcript).toBe('这个改成红色');
    expect(engine.getView().last?.alignment?.rawTranscript).toBe('这 个 改成 红色'); // the export keeps the raw text
    expect(summarize(engine.getView().last!.alignment)[0]).toBe('原话：这个改成红色');
    const unreliable = { intent: { operations: [], parserSource: 'deterministic-rule' as const }, issues: ['transcript has words after the end of the audio (possible hallucination)'] };
    expect(unresolvedMessage(unreliable, '嗯这个改成红色')).toBe('转写结果不可靠，请重说');
  });
});

describe('push-to-talk review r1', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('switching back to auto during calibration never replays the cancelled hold', async () => {
    const h = harness(async req => twoColours(req, 'ready'));
    const engine = new PointSpeakEngine(h.deps);
    await engine.start();
    engine.setInputMode('ptt'); // still inside the VAD's 300 ms calibration
    await h.feed([[0.2, 0.3]]);
    engine.setInputMode('auto');
    await h.feed([[2, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    expect(h.calls.requests).toHaveLength(0);
    expect(engine.getView().turn.phase).toBe('listening');
  });

  it('a hold ends only by its own input: a Space keyup does not end a mouse hold; blur ends either', async () => {
    const h = harness(async req => twoColours(req, 'ready'));
    const engine = new PointSpeakEngine(h.deps);
    await engine.start();
    engine.setInputMode('ptt');
    await h.feed([[0.5, 0]]);
    engine.pttPress('pointer');
    await h.feed([[0.5, 0.3]]);
    engine.pttRelease('key');
    expect(engine.getView().turn.phase).toBe('capturing');
    expect(engine.pttHolding).toBe(true);
    engine.pttRelease('pointer');
    expect(engine.getView().turn.phase).toBe('processing');
    await h.feed([[0.3, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    // Review r2: only the press that opened the hold owns it (a second finger's press is refused).
    expect(engine.pttPress('pointer')).toBe(true);
    expect(engine.pttPress('pointer')).toBe(false);
    await h.feed([[0.5, 0.3]]);
    engine.pttRelease('pointer');
    await h.feed([[0.3, 0]]);
    await vi.advanceTimersByTimeAsync(10);
    engine.pttPress('key');
    await h.feed([[0.5, 0.3]]);
    engine.pttRelease('any'); // window blur / hidden page
    expect(engine.getView().turn.phase).toBe('processing');
  });

  it('a stalled capture stream: a hold with no captured audio is cancelled; a missing post-roll stops waiting', async () => {
    let clock = 1000;
    const base = harness(async req => twoColours(req, 'ready'));
    const h = withDeps(base, { now: () => clock });
    const engine = new PointSpeakEngine(h.deps);
    await engine.start();
    engine.setInputMode('ptt');
    await h.feed([[0.5, 0]]);
    // No block arrives during the hold.
    engine.pttPress();
    clock += 400; await vi.advanceTimersByTimeAsync(400);
    engine.pttRelease();
    expect(engine.getView().turn.phase).toBe('listening');
    expect(engine.getView().receipt).toMatch(/没有录到声音/);
    // A real hold, then the stream stops before the post-roll arrives.
    engine.pttPress();
    await h.feed([[0.5, 0.3]]);
    clock += 500;
    engine.pttRelease();
    expect(engine.getView().turn.phase).toBe('processing');
    clock += 2000; await vi.advanceTimersByTimeAsync(2000);
    expect(engine.getView().turn.phase).toBe('listening');
    expect(engine.getView().receipt).toMatch(/音频中断/);
    expect(h.calls.requests).toHaveLength(0);
  });
});
