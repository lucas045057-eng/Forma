import { describe, expect, it } from 'vitest';
import type { Binding, Mention, PointerSample } from '@spatial/shared/deixis';
import { buildTimeline, pointerStays } from './timeline-model.ts';

const sample = (seq: number, timeMs: number, elementId: string | null, sceneVersion = 2): PointerSample =>
  ({ seq, timeMs, sceneVersion, elementId, point: { x: 10, y: 10 }, kind: elementId ? 'enter' : 'move' });
const mention = (n: number, startTimeMs: number | null, role: Mention['role'] = 'ENTITY'): Mention =>
  ({ id: `t1:m${n}`, turnId: 't1', revision: 0, charStart: n * 4, charEnd: n * 4 + 2, role, text: role === 'ENTITY' ? '这个' : '这里', startTimeMs, uncertaintyMs: 60 });
const resolved = (n: number, elementId: string): Binding => ({ mentionId: `t1:m${n}`, status: 'resolved', target: { kind: 'element', elementId }, alternatives: [], evidenceSeqs: [], reason: '' });

describe('alignment timeline model (display only)', () => {
  it('merges consecutive samples on one element into a stay and skips blank space', () => {
    const stays = pointerStays([sample(1, 0, 'btn-buy'), sample(2, 100, 'btn-buy'), sample(3, 300, null), sample(4, 500, 'btn-save')], 0, 900);
    expect(stays).toEqual([{ elementId: 'btn-buy', fromMs: 0, toMs: 300 }, { elementId: 'btn-save', fromMs: 500, toMs: 900 }]);
  });

  it('links each resolved mention, marking an onset hit solid and a lookback hit dashed', () => {
    const pointer = [sample(1, 0, 'btn-buy'), sample(2, 1200, null), sample(3, 1400, 'btn-save')];
    const model = buildTimeline({
      mentions: [mention(1, 1000), mention(2, 1300), mention(3, 1700)],
      plan: { bindings: [resolved(1, 'btn-buy'), resolved(2, 'btn-buy'), { mentionId: 't1:m3', status: 'ambiguous', alternatives: [], evidenceSeqs: [], reason: '' }] },
      pointer, sceneVersion: 2, window: { from: -4000, to: 2000 },
    })!;
    expect(model.fromMs).toBe(1000 - 60 - 1500);
    expect(model.toMs).toBe(2000);
    expect(model.links).toEqual([
      { mentionId: 't1:m1', onsetMs: 1000, atMs: 1000, target: { kind: 'element', elementId: 'btn-buy' }, atOnset: true },
      { mentionId: 't1:m2', onsetMs: 1300, atMs: 1200, target: { kind: 'element', elementId: 'btn-buy' }, atOnset: false },
    ]);
    expect(model.unbound).toEqual(['t1:m3']);
  });

  it('falls back (null) without word times or pointer samples of the submitted scene version', () => {
    const base = { plan: null, window: null, sceneVersion: 2 };
    expect(buildTimeline({ ...base, mentions: [mention(1, null)], pointer: [sample(1, 0, 'btn-buy')] })).toBeNull();
    expect(buildTimeline({ ...base, mentions: [mention(1, 100)], pointer: [sample(1, 0, 'btn-buy', 1)] })).toBeNull();
    expect(buildTimeline({ ...base, mentions: [], pointer: [sample(1, 0, 'btn-buy')] })).toBeNull();
  });
});
