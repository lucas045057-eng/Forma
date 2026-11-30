import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compileEditPlan } from '@spatial/shared/point-speak';
import type { AlignmentResponse, Binding, StructuredIntent } from '@spatial/shared/deixis';
import { PointSpeakEngine, type EngineDeps } from './engine.ts';
import { PointSpeakApiError, alignAndEdit, type AlignRequest, type SessionInfo } from './api.ts';
import type { RtcState } from './agora-transport.ts';
import type { CaptureBlock } from './audio/capture-worklet.ts';
import { INITIAL_SCENE } from './scene-model.ts';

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
