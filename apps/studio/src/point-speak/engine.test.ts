import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compileEditPlan } from '@spatial/shared/point-speak';
import type { AlignmentResponse, Binding, StructuredIntent } from '@spatial/shared/deixis';
import { PointSpeakEngine, type EngineDeps } from './engine.ts';
import type { AlignRequest } from './api.ts';
import type { CaptureBlock } from './audio/capture-worklet.ts';
import { INITIAL_SCENE } from './scene-model.ts';

const RATE = 48_000;

function harness(respond: (req: AlignRequest) => Promise<AlignmentResponse>) {
  let onBlock: ((b: CaptureBlock) => void) | null = null;
  let frames = 0;
  const calls = { leave: 0, rtcStop: 0, captureStop: 0, requests: [] as AlignRequest[] };
  const deps: EngineDeps = {
    createSession: async () => ({ appId: 'app', channel: 'ch', uid: 1, rtcToken: 't', sessionToken: 'pst1.a.b', expiresAt: 0 }),
    alignAndEdit: req => { calls.requests.push(req); return respond(req); },
    leaveSession: async () => { calls.leave++; return {}; },
    leaveSessionBeacon: () => true,
    startRtc: async () => ({ track: {} as MediaStreamTrack, stop: async () => { calls.rtcStop++; } }),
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
