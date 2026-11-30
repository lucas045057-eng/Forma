import { describe, expect, it } from 'vitest';
import { activeTurnOf, initialTurnState, mustForceSeal, reduceTurn, type TurnEvent, type TurnState } from './turn-coordinator.ts';
import { PointerHistory } from './pointer-tracker.ts';
import { buildTrace, redactForExport } from './trace.ts';
import { validatePointerHistory } from '@spatial/shared/deixis';

const play = (events: TurnEvent[], start: TurnState = initialTurnState) => {
  let state = start;
  const log: Array<{ dropped: string | null; effects: number }> = [];
  for (const e of events) {
    const step = reduceTurn(state, e);
    state = step.state;
    log.push({ dropped: step.dropped, effects: step.effects.length });
  }
  return { state, log };
};
const speech = (frame = 1000): TurnEvent => ({ type: 'speech-start', frame, timeMs: frame / 48, epochId: 'e0' });

describe('turn coordinator', () => {
  it('seals a turn exactly once and submits once', () => {
    const { state, log } = play([{ type: 'session-start' }, speech(), { type: 'seal', frame: 50_000, reason: 'vad' }, { type: 'seal', frame: 52_000, reason: 'manual' }]);
    expect(state.phase).toBe('processing');
    expect(log.map(l => l.effects)).toEqual([0, 0, 1, 0]);
    expect(log[3].dropped).toMatch(/already sealed/);
    expect(state.turn).toMatchObject({ turnId: 'turn-1', sealReason: 'vad', sealedFrame: 50_000 });
  });

  it('handles one turn at a time and drops late, foreign or stale responses', () => {
    const base = play([{ type: 'session-start' }, speech(), { type: 'seal', frame: 50_000, reason: 'manual' }]).state;
    expect(reduceTurn(base, speech(60_000)).dropped).toMatch(/ignored while processing/);
    expect(reduceTurn(base, { type: 'response', turnId: 'turn-9', revision: 0, outcome: 'ready' }).dropped).toMatch(/late or foreign/);
    const cancelled = reduceTurn(base, { type: 'cancel' }).state;
    expect(cancelled.lastOutcome).toMatchObject({ turnId: 'turn-1', kind: 'cancelled' });
    expect(reduceTurn(cancelled, { type: 'response', turnId: 'turn-1', revision: 0, outcome: 'ready' }).dropped).toMatch(/late/);
    const next = play([speech(70_000), { type: 'seal', frame: 90_000, reason: 'vad' }], cancelled).state;
    expect(next.turn?.turnId).toBe('turn-2'); // a new turn never inherits the old one
  });

  it('clarification: confirm bumps the revision; the original-revision response is then stale', () => {
    const { state } = play([
      { type: 'session-start' }, speech(), { type: 'seal', frame: 50_000, reason: 'vad' },
      { type: 'response', turnId: 'turn-1', revision: 0, outcome: 'clarify' },
      { type: 'confirmed', turnId: 'turn-1', revision: 1 },
    ]);
    expect(state.phase).toBe('clarify');
    expect(activeTurnOf(state)).toEqual({ turnId: 'turn-1', revision: 1, cancelled: false });
    expect(reduceTurn(state, { type: 'applied', turnId: 'turn-1', revision: 0 }).dropped).not.toBeNull();
    expect(reduceTurn(state, { type: 'applied', turnId: 'turn-1', revision: 1 }).state).toMatchObject({ phase: 'listening', lastOutcome: { kind: 'applied' } });
    expect(reduceTurn(state, { type: 'clarify-timeout', turnId: 'turn-1' }).state.lastOutcome?.kind).toBe('cancelled');
  });

  it('cancels a turn whose audio belongs to an old clock epoch, and forces a seal at 12 s', () => {
    const capturing = play([{ type: 'session-start' }, speech(0)]).state;
    expect(mustForceSeal(capturing, 48_000 * 12, 48_000)).toBe(true);
    expect(mustForceSeal(capturing, 48_000 * 11, 48_000)).toBe(false);
    const after = reduceTurn(capturing, { type: 'epoch-change', epochId: 'e1' }).state;
    expect(after).toMatchObject({ phase: 'listening', turn: null, lastOutcome: { kind: 'cancelled' } });
    expect(reduceTurn(play([{ type: 'session-start' }]).state, { type: 'seal', frame: 10, reason: 'manual' }).dropped).toMatch(/no speech/);
  });
});

describe('PointerHistory', () => {
  it('always records a point inside the canvas, also over elements, and clears it only on leave', () => {
    const h = new PointerHistory();
    h.observe({ timeMs: 0, point: { x: 5, y: 5 }, elementId: null }, 1);
    h.observe({ timeMs: 10, point: { x: 50, y: 20 }, elementId: 'btn-buy' }, 1);
    h.observe({ timeMs: 20, point: { x: 55, y: 22 }, elementId: 'btn-buy' }, 1);
    h.observe({ timeMs: 30, point: null, elementId: null }, 1);
    expect(h.observe({ timeMs: 40, point: null, elementId: null }, 1)).toBeNull(); // redundant leave
    h.observe({ timeMs: 45, point: null, elementId: null }, 2, true);
    const all = h.all();
    expect(all.map(s => s.kind)).toEqual(['enter', 'enter', 'move', 'leave', 'layout']);
    expect(all[1]).toMatchObject({ elementId: 'btn-buy', point: { x: 50, y: 20 } });
    expect(validatePointerHistory(all)).toEqual([]);
  });

  it('keeps a bounded window but the state in effect at the window start', () => {
    const h = new PointerHistory(1000);
    for (let t = 0; t <= 5000; t += 500) h.observe({ timeMs: t, point: { x: t, y: 0 }, elementId: null }, 1);
    expect(h.all()[0].timeMs).toBe(3500);
    expect(h.between(4200, 4600).map(s => s.timeMs)).toEqual([4000, 4500]);
  });
});

describe('trace export', () => {
  it('drops credentials and token-shaped strings, and omits audio unless asked', () => {
    expect(redactForExport({ sessionToken: 'x', rtc: { token: '007abc' }, note: `id 007${'A'.repeat(60)}`, keep: 1 })).toEqual({ rtc: {}, note: 'id [REDACTED]', keep: 1 });
    const trace = buildTrace({
      mode: 'synthetic', configVersion: 'v1', codeVersion: null, turnId: 't1', sealReason: 'vad',
      scene: { version: 1, width: 10, height: 10, elements: [] }, audio: null, audioWavBase64: 'UklGRg==', pointer: [], alignment: null,
      receipt: null, outcome: 'applied', timings: { responseLatencyMs: 1200 }, extra: { apiKey: 'AIza' + 'x'.repeat(30) },
    }, { includeAudio: false, exportedAt: '2026-11-30T00:00:00Z' });
    expect(trace.audioWavBase64).toBeNull();
    expect(JSON.stringify(trace)).not.toMatch(/AIza/);
  });
});
