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
const seal = (frame: number, reason: 'vad' | 'manual' = 'vad', epochId = 'e0', lastVoicedFrame = frame): TurnEvent => ({ type: 'seal', frame, reason, epochId, lastVoicedFrame });

describe('turn coordinator', () => {
  it('seals once and submits speech start − 200 ms … last voiced + 150 ms', () => {
    const { state, log } = play([start, speech(48_000), seal(124_800, 'vad', 'e0', 96_000), seal(130_000, 'manual')]);
    expect(state.phase).toBe('processing');
    expect(log[2].effects).toEqual([{ type: 'submit', turnId: 'turn-1', revision: 0, epochId: 'e0', fromFrame: 38_400, toFrame: 103_200, sealReason: 'vad' }]);
    expect(log[3].dropped).toMatch(/already sealed/);
    // Re-check round 3: 11.8 s of speech, 300 ms of silence, then 「说完」 — measured on voiced speech, so it is submitted.
    const longCapture = play([start, speech(0)]).state;
    expect(step(longCapture, seal(48_000 * 12.1, 'manual', 'e0', 566_400)).effects).toEqual([expect.objectContaining({ toFrame: 566_400 + 7_200 })]);
  });

  it('cancels instead of submitting when voiced speech exceeds 12 s — the same rule for tick and seal', () => {
    const capturing = play([start, speech(0)]).state;
    expect(step(capturing, { type: 'tick', frame: 48_000 * 11, epochId: 'e0', lastVoicedFrame: 48_000 * 11 }).dropped).toBe('within limit');
    const over = step(capturing, { type: 'tick', frame: 578_176, epochId: 'e0', lastVoicedFrame: 578_176 });
    expect(over.effects).toEqual([]);
    expect(over.state).toMatchObject({ phase: 'listening', turn: null, lastOutcome: { kind: 'cancelled', message: expect.stringMatching(/重说/) } });
    // Round-2 race: a manual seal at the same point must not submit 12.045 s either.
    expect(step(capturing, seal(578_176, 'manual', 'e0', 578_176)).effects).toEqual([]);
    // 11.5 s of speech followed by the VAD's silence wait is within the limit for both paths (only voiced time counts).
    expect(step(capturing, { type: 'tick', frame: 48_000 * 12.1, epochId: 'e0', lastVoicedFrame: 48_000 * 11.5 }).dropped).toBe('within limit');
    expect(step(capturing, seal(48_000 * 12.1, 'vad', 'e0', 48_000 * 11.5)).effects).toHaveLength(1);
  });

  it('keeps the 150 ms post-roll after a manual 「说完」 (the caller waits for those frames)', () => {
    expect(play([start, speech(48_000), seal(96_000, 'manual', 'e0', 96_000)]).log[2].effects[0]).toMatchObject({ fromFrame: 38_400, toFrame: 103_200 });
  });

  it('invalidates a sealed turn that is still waiting for its response when the clock epoch changes', () => {
    let s = play([start, speech(), seal(100_000)]).state;
    s = step(s, { type: 'epoch-change', fromEpochId: 'e0', epochId: 'e1' }).state;
    expect(s.lastOutcome).toMatchObject({ turnId: 'turn-1', kind: 'cancelled' });
    expect(step(s, { type: 'response', turnId: 'turn-1', revision: 0, outcome: 'ready' }).dropped).toMatch(/late/);
    expect(step(s, { type: 'applied', turnId: 'turn-1', revision: 0 }).dropped).not.toBeNull();
  });

  it('drops seals and speech starts from another epoch (late events after a cancel)', () => {
    let s = play([start, speech(4000, 'e0')]).state;
    s = step(s, { type: 'epoch-change', fromEpochId: 'e0', epochId: 'e1' }).state; // e0 turn cancelled
    expect(s.lastOutcome?.kind).toBe('cancelled');
    s = step(s, speech(8000, 'e1')).state;
    const late = step(s, seal(12_000, 'vad', 'e0'));
    expect(late.effects).toEqual([]);
    expect(late.dropped).toMatch(/epoch e0/);
    expect(step(play([start]).state, speech(100, 'old')).dropped).toMatch(/epoch old/);
  });

  it('ignores a queued epoch change from a stopped session (A) after session B started', () => {
    let s = play([{ type: 'session-start', epochId: 'A-0' }, { type: 'session-stop' }]).state;
    s = play([{ type: 'session-start', epochId: 'B-0' }, speech(4000, 'B-0'), seal(60_000, 'vad', 'B-0')], s).state;
    const stale = step(s, { type: 'epoch-change', fromEpochId: 'A-0', epochId: 'A-1' });
    expect(stale.dropped).toMatch(/stale epoch change/);
    expect(stale.state).toEqual(s); // turn-2 keeps processing, epoch stays B-0
    expect(s.epochId).toBe('B-0');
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
    // The canvas moved right by 60 px: the unmoved pointer is now at canvas x=40 over B — taken from the live layout.
    r.layout(12, 2, () => ({ point: { x: 40, y: 5 }, elementId: 'B' }));
    expect(h.all().map(s => [s.kind, s.point?.x, s.sceneVersion, s.elementId])).toEqual([['enter', 10, 1, 'A'], ['move', 90, 1, 'A'], ['layout', 40, 2, 'B']]);
    r.layout(20, 3, () => null); // reflow moved the canvas away from the pointer
    expect(h.all().pop()).toMatchObject({ kind: 'layout', point: null, elementId: null });
  });

  it('drops an event older than a pending coalesced move', () => {
    const h = new PointerHistory();
    const r = new PointerRecorder(h);
    r.pointer({ timeMs: 100, point: { x: 10, y: 0 }, elementId: 'A' }, 1);
    r.pointer({ timeMs: 110, point: { x: 90, y: 0 }, elementId: 'A' }, 1);
    r.pointer({ timeMs: 105, point: { x: 20, y: 0 }, elementId: 'A' }, 1);
    r.flush();
    expect(h.all().map(s => s.point?.x)).toEqual([10, 90]);
    expect(h.droppedOutOfOrder).toBe(1);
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
    const cert = 'f'.repeat(32);
    expect(JSON.stringify(buildTrace({ ...base, extra: { note: `appCertificate=${cert}`, other: `customer_secret: ${cert}` } }, { exportedAt: 'now', includeAudio: false, includeFullPointer: false }))).not.toContain(cert);
    const cookies = JSON.stringify(buildTrace({ ...base, extra: { headers: 'Cookie: preference=light; sid=demo-marker\nAccept: */*', set: 'Set-Cookie: sid=demo-marker; Path=/' } }, { exportedAt: 'now', includeAudio: false, includeFullPointer: false }));
    expect(cookies).not.toContain('demo-marker');
    expect(cookies).toContain('Accept');
    // An empty Cookie header must not swallow the next diagnostic line.
    expect(JSON.stringify(buildTrace({ ...base, extra: { headers: 'Cookie:\nX-Request-ID: r4' } }, { exportedAt: 'now', includeAudio: false, includeFullPointer: false }))).toContain('X-Request-ID: r4');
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
    const noWindow = buildTrace({ ...base, turnWindowMs: null }, { exportedAt: 'now', includeAudio: false, includeFullPointer: false });
    expect(noWindow.pointer).toEqual([]);
    expect(noWindow.pointerScope).toBe('none');
  });

  it('shows unknown uncertainty as unknown, not ±0', () => {
    const alignment = { rawTranscript: '这个', provider: { timingProvider: 'p', timingModel: 'm', intentParser: 'r' }, mentions: [{ id: 'm1', text: '这个', startTimeMs: 100, uncertaintyMs: null }],
      plan: { bindings: [], status: 'unresolved', issues: [] } } as unknown as AlignmentResponse;
    expect(summarize(alignment)[2]).toMatch(/100ms±未知/);
  });
});

describe('turn coordinator: push-to-talk turns (按住空格说)', () => {
  const press = (frame: number): TurnEvent => ({ type: 'speech-start', frame, timeMs: frame / 48, epochId: 'e0', source: 'ptt' });
  const release = (frame: number, lastVoicedFrame = 0): TurnEvent => ({ type: 'seal', frame, reason: 'ptt', epochId: 'e0', lastVoicedFrame });

  it('submits [press − 200 ms, release + 150 ms] even when the VAD lastVoicedFrame is stale or 0', () => {
    const { state, log } = play([start, press(96_000), release(144_000, 0)]);
    expect(state.phase).toBe('processing');
    expect(log[2].effects).toEqual([{ type: 'submit', turnId: 'turn-1', revision: 0, epochId: 'e0', fromFrame: 86_400, toFrame: 151_200, sealReason: 'ptt' }]);
    // A stale lastVoicedFrame inside the hold changes nothing either.
    expect(play([start, press(96_000), release(144_000, 100_000)]).log[2].effects[0]).toMatchObject({ toFrame: 151_200 });
  });

  it('measures the 12 s limit on the frames held (tick and seal), not on VAD voiced frames', () => {
    const holding = play([start, press(0)]).state;
    expect(step(holding, { type: 'tick', frame: 48_000 * 11.9, epochId: 'e0', lastVoicedFrame: 0 }).dropped).toBe('within limit');
    expect(step(holding, { type: 'tick', frame: 48_000 * 12.1, epochId: 'e0', lastVoicedFrame: 0 }).state).toMatchObject({ phase: 'listening', lastOutcome: { kind: 'cancelled', message: expect.stringMatching(/超过 12 秒/) } });
    expect(step(holding, release(48_000 * 12.1, 0)).state).toMatchObject({ phase: 'listening', lastOutcome: { kind: 'cancelled' } });
  });

  it('a push-to-talk turn is sealed only by its release, and a VAD turn never by a release', () => {
    const holding = play([start, press(48_000)]).state;
    expect(step(holding, seal(96_000, 'vad')).dropped).toMatch(/ptt turn cannot be sealed by vad/);
    expect(step(holding, seal(96_000, 'manual')).dropped).toMatch(/ptt turn cannot be sealed by manual/);
    const vadTurn = play([start, speech(48_000)]).state;
    expect(vadTurn.turn?.source).toBe('vad');
    expect(step(vadTurn, release(96_000)).dropped).toMatch(/vad turn cannot be sealed by ptt/);
  });
});
