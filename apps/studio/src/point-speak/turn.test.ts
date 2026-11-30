import { describe, expect, it } from 'vitest';
import { activeTurnOf, DEFAULT_TURN_CONFIG, initialTurnState, reduceTurn, type TurnEvent, type TurnState } from './turn-coordinator.ts';
import { PointerHistory, PointerRecorder } from './pointer-tracker.ts';
import { buildTrace, redactForExport, summarize, type TraceInput } from './trace.ts';
import { encodeWavPcm16, decodeWavPcm16 } from './audio/wav.ts';
import { validatePointerHistory, type AlignmentResponse } from '@spatial/shared/deixis';

const config = { ...DEFAULT_TURN_CONFIG, sampleRate: 48_000 };
const play = (events: TurnEvent[], start: TurnState = initialTurnState) => {
  let state = start;
  const log: Array<{ dropped: string | null; effects: ReturnType<typeof reduceTurn>['effects'] }> = [];
  for (const e of events) {
    const step = reduceTurn(state, e, config);
    state = step.state;
    log.push({ dropped: step.dropped, effects: step.effects });
  }
  return { state, log };
};
const step = (state: TurnState, e: TurnEvent) => reduceTurn(state, e, config);
const start: TurnEvent = { type: 'session-start', epochId: 'e0' };
const speech = (frame = 48_000, epochId = 'e0'): TurnEvent => ({ type: 'speech-start', frame, timeMs: frame / 48, epochId });
const seal = (frame: number, reason: 'vad' | 'manual' = 'vad', epochId = 'e0', lastVoicedFrame?: number): TurnEvent => ({ type: 'seal', frame, reason, epochId, lastVoicedFrame });

describe('turn coordinator', () => {
  it('seals once and submits speech start − 200 ms … last voiced + 150 ms', () => {
    const { state, log } = play([start, speech(48_000), seal(124_800, 'vad', 'e0', 96_000), seal(130_000, 'manual')]);
    expect(state.phase).toBe('processing');
    expect(log[2].effects).toEqual([{ type: 'submit', turnId: 'turn-1', revision: 0, epochId: 'e0', fromFrame: 38_400, toFrame: 103_200, sealReason: 'vad' }]);
    expect(log[3].dropped).toMatch(/already sealed/);
    // A manual seal ends where the user pressed 「说完」.
    expect(play([start, speech(48_000), seal(100_000, 'manual')]).log[2].effects[0]).toMatchObject({ fromFrame: 38_400, toFrame: 100_000 });
  });

  it('cancels instead of submitting when speech exceeds 12 s', () => {
    const capturing = play([start, speech(0)]).state;
    expect(step(capturing, { type: 'tick', frame: 48_000 * 11, epochId: 'e0' }).dropped).toBe('within limit');
    const over = step(capturing, { type: 'tick', frame: 578_176, epochId: 'e0' });
    expect(over.effects).toEqual([]);
    expect(over.state).toMatchObject({ phase: 'listening', turn: null, lastOutcome: { kind: 'cancelled', message: expect.stringMatching(/重说/) } });
    expect(step(capturing, seal(48_000 * 14, 'manual')).effects).toEqual([]); // a late manual seal cannot sneak it through
  });

  it('drops seals and speech starts from another epoch (late events after a cancel)', () => {
    let s = play([start, speech(4000, 'e0')]).state;
    s = step(s, { type: 'epoch-change', epochId: 'e1' }).state; // e0 turn cancelled
    expect(s.lastOutcome?.kind).toBe('cancelled');
    s = step(s, speech(8000, 'e1')).state;
    const late = step(s, seal(12_000, 'vad', 'e0'));
    expect(late.effects).toEqual([]);
    expect(late.dropped).toMatch(/epoch e0/);
    expect(step(play([start]).state, speech(100, 'old')).dropped).toMatch(/epoch old/);
  });

  it('handles one turn at a time and drops late, foreign or stale responses', () => {
    const base = play([start, speech(), seal(100_000, 'manual')]).state;
    expect(step(base, speech(120_000)).dropped).toMatch(/ignored while processing/);
    expect(step(base, { type: 'response', turnId: 'turn-9', revision: 0, outcome: 'ready' }).dropped).toMatch(/late or foreign/);
    const cancelled = step(base, { type: 'cancel' }).state;
    expect(step(cancelled, { type: 'response', turnId: 'turn-1', revision: 0, outcome: 'ready' }).dropped).toMatch(/late/);
    expect(play([speech(150_000), seal(200_000)], cancelled).state.turn?.turnId).toBe('turn-2');
  });

  it('clarification: confirm bumps the revision; the original-revision result is then stale', () => {
    const { state } = play([start, speech(), seal(100_000), { type: 'response', turnId: 'turn-1', revision: 0, outcome: 'clarify' }, { type: 'confirmed', turnId: 'turn-1', revision: 1 }]);
    expect(activeTurnOf(state)).toEqual({ turnId: 'turn-1', revision: 1, cancelled: false });
    expect(step(state, { type: 'applied', turnId: 'turn-1', revision: 0 }).dropped).not.toBeNull();
    expect(step(state, { type: 'applied', turnId: 'turn-1', revision: 1 }).state).toMatchObject({ phase: 'listening', lastOutcome: { kind: 'applied' } });
    expect(step(state, { type: 'clarify-timeout', turnId: 'turn-1' }).state.lastOutcome?.kind).toBe('cancelled');
    expect(step(play([start]).state, seal(10, 'manual')).dropped).toMatch(/no speech/);
  });
});

describe('PointerHistory / PointerRecorder', () => {
  it('always records a point inside the canvas, also over elements, and clears it only on leave', () => {
    const h = new PointerHistory();
    h.observe({ timeMs: 0, point: { x: 5, y: 5 }, elementId: null }, 1);
    h.observe({ timeMs: 10, point: { x: 50, y: 20 }, elementId: 'btn-buy' }, 1);
    h.observe({ timeMs: 20, point: { x: 55, y: 22 }, elementId: 'btn-buy' }, 1);
    h.observe({ timeMs: 30, point: null, elementId: null }, 1);
    expect(h.observe({ timeMs: 40, point: null, elementId: null }, 1)).toBeNull();
    h.observe({ timeMs: 45, point: null, elementId: null }, 2, true);
    expect(h.all().map(s => s.kind)).toEqual(['enter', 'enter', 'move', 'leave', 'layout']);
    expect(validatePointerHistory(h.all())).toEqual([]);
  });

  it('drops an out-of-order event instead of letting an older hit overwrite a newer one', () => {
    const h = new PointerHistory();
    h.observe({ timeMs: 100, point: { x: 1, y: 1 }, elementId: 'A' }, 1);
    h.observe({ timeMs: 110, point: { x: 2, y: 2 }, elementId: 'B' }, 1);
    expect(h.observe({ timeMs: 105, point: { x: 1, y: 1 }, elementId: 'A' }, 1)).toBeNull();
    expect(h.between(115, 115).pop()?.elementId).toBe('B');
    expect(h.droppedOutOfOrder).toBe(1);
  });

  it('keeps the version of each move as it happened and records layout after the pending move', () => {
    const h = new PointerHistory();
    const r = new PointerRecorder(h);
    r.pointer({ timeMs: 0, point: { x: 10, y: 5 }, elementId: 'A' }, 1);
    expect(r.pointer({ timeMs: 8, point: { x: 90, y: 5 }, elementId: 'A' }, 1)).toBe(true); // coalesced, flush scheduled
    r.layout(12, 2); // version changed before the animation frame ran
    expect(h.all().map(s => [s.kind, s.point?.x, s.sceneVersion])).toEqual([['enter', 10, 1], ['move', 90, 1], ['layout', 90, 2]]);
  });

  it('keeps a bounded window but the state in effect at the window start', () => {
    const h = new PointerHistory(1000);
    for (let t = 0; t <= 5000; t += 500) h.observe({ timeMs: t, point: { x: t, y: 0 }, elementId: null }, 1);
    expect(h.all()[0].timeMs).toBe(3500);
    expect(h.between(4200, 4600).map(s => s.timeMs)).toEqual([4000, 4500]);
  });
});

describe('trace export', () => {
  const base: TraceInput = {
    mode: 'synthetic', configVersion: 'v1', codeVersion: null, turnId: 't1', sealReason: 'vad',
    scene: { version: 1, width: 10, height: 10, elements: [] }, audio: null, audioWavBase64: null, turnWindowMs: { from: 1000, to: 2000 },
    pointer: [0, 900, 1500, 2500].map((t, i) => ({ seq: i + 1, timeMs: t, sceneVersion: 1, elementId: null, point: { x: t, y: 0 }, kind: 'move' as const })),
    alignment: null, receipt: null, outcome: 'applied', timings: {},
  };

  it('masks credentials in keys, token-shaped strings and stringified bodies', () => {
    expect(redactForExport({ sessionToken: 'x', rtc: { token: '007abc' }, note: `id 007${'A'.repeat(60)}`, keep: 1 })).toEqual({ rtc: {}, note: 'id [REDACTED]', keep: 1 });
    const body = JSON.stringify({ sessionToken: 'pst1.eyJzIjoxfQ.c2lnbmF0dXJl', channel: 'c1' });
    const trace = buildTrace({ ...base, extra: { responseBody: body, header: 'x-session-token=pst1.abc.def; path=/', url: '/api?api_key=AIzaabcdefghijklmnopqrstuvwx' } }, { exportedAt: 'now', includeAudio: false, includeFullPointer: false });
    const text = JSON.stringify(trace);
    expect(text).not.toMatch(/pst1\.|c2lnbmF0dXJl|AIza/);
    expect(text).toMatch(/c1/);
  });

  it('never alters audio bytes and only exports them on request', () => {
    const samples = new Float32Array(4000).fill(0);
    const wav = encodeWavPcm16(samples, 16_000);
    const b64 = Buffer.from(wav).toString('base64') + '';
    const tricky = Buffer.from(Buffer.from(b64, 'base64')).toString('base64');
    const withAudio = buildTrace({ ...base, audioWavBase64: tricky + '' }, { exportedAt: 'now', includeAudio: true, includeFullPointer: false });
    expect(withAudio.audioWavBase64).toBe(tricky);
    expect(decodeWavPcm16(new Uint8Array(Buffer.from(withAudio.audioWavBase64!, 'base64'))).samples.length).toBe(4000);
    // A base64 payload that happens to contain a token-shaped run must survive untouched.
    const shaped = `+007${'A'.repeat(60)}`;
    expect(buildTrace({ ...base, audioWavBase64: shaped }, { exportedAt: 'now', includeAudio: true, includeFullPointer: false }).audioWavBase64).toBe(shaped);
    expect(buildTrace({ ...base, audioWavBase64: shaped }, { exportedAt: 'now', includeAudio: false, includeFullPointer: false }).audioWavBase64).toBeNull();
  });

  it('exports only the turn window of the pointer trajectory unless the full history is requested', () => {
    const scoped = buildTrace(base, { exportedAt: 'now', includeAudio: false, includeFullPointer: false });
    expect((scoped.pointer as Array<{ timeMs: number }>).map(s => s.timeMs)).toEqual([900, 1500]);
    expect(scoped.pointerScope).toBe('turn-window');
    expect((buildTrace(base, { exportedAt: 'now', includeAudio: false, includeFullPointer: true }).pointer as unknown[]).length).toBe(4);
  });

  it('shows unknown uncertainty as unknown, not ±0', () => {
    const alignment = { rawTranscript: '这个', provider: { timingProvider: 'p', timingModel: 'm', intentParser: 'r' }, mentions: [{ id: 'm1', text: '这个', startTimeMs: 100, uncertaintyMs: null }],
      plan: { bindings: [], status: 'unresolved', issues: [] } } as unknown as AlignmentResponse;
    expect(summarize(alignment)[2]).toMatch(/100ms±未知/);
  });
});
