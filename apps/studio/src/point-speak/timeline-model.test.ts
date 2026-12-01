import { describe, expect, it } from 'vitest';
import type { Binding, Mention, PointerSample } from '@spatial/shared/deixis';
import { buildTimeline, pointerStays } from './timeline-model.ts';

const sample = (seq: number, timeMs: number, elementId: string | null, sceneVersion = 2): PointerSample =>
  ({ seq, timeMs, sceneVersion, elementId, point: { x: 10, y: 10 }, kind: elementId ? 'enter' : 'move' });
const mention = (n: number, startTimeMs: number | null, role: Mention['role'] = 'ENTITY'): Mention =>
  ({ id: `t1:m${n}`, turnId: 't1', revision: 0, charStart: n * 4, charEnd: n * 4 + 2, role, text: role === 'ENTITY' ? '这个' : '这里', startTimeMs, uncertaintyMs: 60 });
const resolved = (n: number, elementId: string, evidenceSeqs: number[] = []): Binding => ({ mentionId: `t1:m${n}`, status: 'resolved', target: { kind: 'element', elementId }, alternatives: [], evidenceSeqs, reason: '' });
const resolvedAt = (n: number, point: { x: number; y: number }, evidenceSeqs: number[]): Binding => ({ mentionId: `t1:m${n}`, status: 'resolved', target: { kind: 'location', point }, alternatives: [], evidenceSeqs, reason: '' });

describe('alignment timeline model (display only)', () => {
  it('merges consecutive samples on one element into a stay and skips blank space', () => {
    const stays = pointerStays([sample(1, 0, 'btn-buy'), sample(2, 100, 'btn-buy'), sample(3, 300, null), sample(4, 500, 'btn-save')], 0, 900);
    expect(stays).toEqual([{ elementId: 'btn-buy', fromMs: 0, toMs: 300, seqs: [1, 2] }, { elementId: 'btn-save', fromMs: 500, toMs: 900, seqs: [4] }]);
  });

  it('links each resolved mention, marking an onset hit solid and a lookback hit dashed', () => {
    const pointer = [sample(1, 0, 'btn-buy'), sample(2, 1200, null), sample(3, 1400, 'btn-save')];
    const model = buildTimeline({
      mentions: [mention(1, 1000), mention(2, 1300), mention(3, 1700)],
      plan: { bindings: [resolved(1, 'btn-buy'), resolved(2, 'btn-buy', [1]), { mentionId: 't1:m3', status: 'ambiguous', alternatives: [], evidenceSeqs: [], reason: '' }] },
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

  it('review r1: a lookback link uses the cited earlier stay, never a later return, and is omitted without evidence', () => {
    // A until 900, blank, back on A at 1050; the mention at 1000 was bound to A from the lookback (evidence seq 1).
    const pointer = [sample(1, 0, 'btn-buy'), sample(2, 900, null), sample(3, 1050, 'btn-buy')];
    const build = (evidence: number[]) => buildTimeline({ mentions: [mention(1, 1000)], plan: { bindings: [resolved(1, 'btn-buy', evidence)] }, pointer, sceneVersion: 2, window: { from: -4000, to: 1300 } })!;
    expect(build([1, 3]).links).toEqual([{ mentionId: 't1:m1', onsetMs: 1000, atMs: 900, target: { kind: 'element', elementId: 'btn-buy' }, atOnset: false }]);
    expect(build([]).links).toEqual([]);
  });

  it('review r1: a location link is solid only when the onset point is the bound point', () => {
    const pointer: PointerSample[] = [{ ...sample(1, 0, null), point: { x: 0, y: 0 } }, { ...sample(2, 800, null), point: { x: 10, y: 0 } }];
    const build = (point: { x: number; y: number }, evidence: number[]) => buildTimeline({ mentions: [mention(1, 1000, 'LOCATION')], plan: { bindings: [resolvedAt(1, point, evidence)] }, pointer, sceneVersion: 2, window: { from: -4000, to: 1300 } })!;
    expect(build({ x: 0, y: 0 }, [1]).links).toEqual([{ mentionId: 't1:m1', onsetMs: 1000, atMs: 0, target: { kind: 'location' }, atOnset: false }]);
    expect(build({ x: 10, y: 0 }, [2]).links[0]).toMatchObject({ atMs: 1000, atOnset: true });
  });

  it('review r1: the right edge never runs past the recorded turn', () => {
    const model = buildTimeline({ mentions: [{ ...mention(1, 1000), uncertaintyMs: 20 }], plan: null, pointer: [sample(1, 0, 'btn-buy')], sceneVersion: 2, window: { from: -4000, to: 1100 } })!;
    expect(model.toMs).toBe(1100);
    // review r2: also when the turn ends inside the last onset's uncertainty window.
    const early = buildTimeline({ mentions: [{ ...mention(1, 1000), uncertaintyMs: 20 }], plan: null, pointer: [sample(1, 0, 'btn-buy')], sceneVersion: 2, window: { from: -4000, to: 1010 } })!;
    expect(early.toMs).toBe(1010);
    expect(early.stays.at(-1)?.toMs).toBe(1010);
    expect(model.stays.at(-1)?.toMs).toBe(1100);
  });

  it('falls back (null) without word times or pointer samples of the submitted scene version', () => {
    const base = { plan: null, window: null, sceneVersion: 2 };
    expect(buildTimeline({ ...base, mentions: [mention(1, null)], pointer: [sample(1, 0, 'btn-buy')] })).toBeNull();
    expect(buildTimeline({ ...base, mentions: [mention(1, 100)], pointer: [sample(1, 0, 'btn-buy', 1)] })).toBeNull();
    expect(buildTimeline({ ...base, mentions: [], pointer: [sample(1, 0, 'btn-buy')] })).toBeNull();
  });
});
