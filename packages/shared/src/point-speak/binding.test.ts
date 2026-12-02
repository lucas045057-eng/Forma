import { describe, expect, it } from 'vitest';
import type { Binding, Mention, PointerSample, ScenePoint, SceneSnapshot, StructuredIntent } from '../deixis.ts';
import { DEFAULT_RESOLVE_CONFIG, resolveMentions, type ResolveConfig } from './resolver.ts';
import { compileEditPlan, confirmCandidate, type PendingTurn } from './plan.ts';
import { applyEditPlan, commitScene, createSceneHistory, resetScene, undoLastTurn, type ExecutionReceipt } from './apply.ts';

// Three shared-component buttons on one row plus blank space below (canvas 800×600).
const scene: SceneSnapshot = { version: 3, width: 800, height: 600, elements: [
  { id: 'btn-buy', label: 'A', kind: 'button', x: 40, y: 40, width: 160, height: 48, background: '#ffffff' },
  { id: 'btn-save', label: 'B', kind: 'button', x: 240, y: 40, width: 160, height: 48, background: '#ffffff' },
  { id: 'btn-gift', label: 'C', kind: 'button', x: 440, y: 40, width: 160, height: 48, background: '#ffffff' },
] };
const centreOf = (id: string): ScenePoint => { const e = scene.elements.find(x => x.id === id)!; return { x: e.x + e.width / 2, y: e.y + e.height / 2 }; };
const BLANK: ScenePoint = { x: 400, y: 400 };

/** Steps: [timeMs, elementId | null | 'leave', point?]. A point is always recorded inside the canvas. */
function track(steps: Array<[number, string | null | 'leave', ScenePoint?]>, version = scene.version): PointerSample[] {
  let last: string | null | undefined;
  return steps.map(([timeMs, where, point], i) => {
    if (where === 'leave') { last = undefined; return { seq: i + 1, timeMs, sceneVersion: version, elementId: null, point: null, kind: 'leave' }; }
    const kind = where !== last ? 'enter' : 'move';
    last = where;
    return { seq: i + 1, timeMs, sceneVersion: version, elementId: where, point: point ?? (where ? centreOf(where) : BLANK), kind };
  });
}
const mention = (n: number, role: Mention['role'], startTimeMs: number | null, uncertaintyMs = 50): Mention =>
  ({ id: `t1:m${n}`, turnId: 't1', revision: 0, charStart: n * 4, charEnd: n * 4 + 2, role, text: role === 'ENTITY' ? '这个' : '这里', startTimeMs, uncertaintyMs });
const instant: ResolveConfig = { ...DEFAULT_RESOLVE_CONFIG, mode: 'instant' };
const lookback = DEFAULT_RESOLVE_CONFIG;
const targets = (bs: Binding[]) => bs.map(b => (b.status === 'resolved' ? (b.target.kind === 'element' ? b.target.elementId : `@${b.target.point.x},${b.target.point.y}`) : b.status));

describe('resolveMentions', () => {
  it('SC-01: binds each 这个 to the element under the pointer at its own onset', () => {
    const h = track([[0, 'btn-buy'], [1200, null], [1500, 'btn-save'], [2600, null]]);
    expect(targets(resolveMentions([mention(1, 'ENTITY', 600), mention(2, 'ENTITY', 2000)], h, scene, instant))).toEqual(['btn-buy', 'btn-save']);
  });

  it('allows the same element to be referenced again (A→B→A)', () => {
    const h = track([[0, 'btn-buy'], [600, 'btn-save'], [1200, 'btn-buy']]);
    expect(targets(resolveMentions([mention(1, 'ENTITY', 300), mention(2, 'ENTITY', 900), mention(3, 'ENTITY', 1500)], h, scene, lookback))).toEqual(['btn-buy', 'btn-save', 'btn-buy']);
  });

  it('SC-02: an element then a blank location, and a location may sit on an element (point is always recorded)', () => {
    const h = track([[0, 'btn-buy'], [800, null, { x: 520, y: 330 }], [1600, 'btn-gift', { x: 590, y: 70 }]]);
    expect(targets(resolveMentions([mention(1, 'ENTITY', 400), mention(2, 'LOCATION', 1200), mention(3, 'LOCATION', 1900)], h, scene, instant)))
      .toEqual(['btn-buy', '@520,330', '@590,70']);
  });

  it('SC-04: after leaving the canvas, instant gives up while bounded lookback recovers the dwelt element', () => {
    const h = track([[0, 'btn-buy'], [1000, 'leave']]);
    const m = [mention(1, 'ENTITY', 1400)];
    expect(targets(resolveMentions(m, h, scene, instant))).toEqual(['unresolved']);
    const [b] = resolveMentions(m, h, scene, lookback);
    expect(b).toMatchObject({ status: 'resolved', target: { elementId: 'btn-buy' } });
    expect(b.reason).toMatch(/lookback/);
    expect(targets(resolveMentions(m, h, scene, { ...lookback, lookbackMs: 300 }))).toEqual(['unresolved']);
  });

  it('SC-04: leaving A for B just before 这个 is a conflict for lookback, a plain hit for instant', () => {
    const h = track([[0, 'btn-buy'], [1000, null], [1300, 'btn-save']]);
    const m = [mention(1, 'ENTITY', 1400)];
    expect(targets(resolveMentions(m, h, scene, instant))).toEqual(['btn-save']);
    const [b] = resolveMentions(m, h, scene, lookback);
    expect(b.status).toBe('ambiguous');
    expect(b.alternatives).toEqual([{ kind: 'element', elementId: 'btn-save' }, { kind: 'element', elementId: 'btn-buy' }]);
  });

  it('SC-05: a fly-over of A/B/C with no dwell is ambiguous after the fact, never "all three" nor "the last one"', () => {
    const h = track([[0, null], [1000, 'btn-buy'], [1040, 'btn-save'], [1080, 'btn-gift'], [1120, null]]);
    const [b] = resolveMentions([mention(1, 'ENTITY', 1400)], h, scene, lookback);
    expect(b.status).toBe('ambiguous');
    expect(b.alternatives).toHaveLength(3);
    // …while a clear dwell on B during the same fly-over wins.
    const dwell = track([[0, null], [1000, 'btn-buy'], [1040, 'btn-save'], [1300, 'btn-gift'], [1340, null]]);
    expect(targets(resolveMentions([mention(1, 'ENTITY', 1500)], dwell, scene, lookback))).toEqual(['btn-save']);
  });

  it('lookback marks an onset window split evenly across a switch as ambiguous, but accepts a dominant element', () => {
    const h = track([[0, 'btn-buy'], [1030, 'btn-save']]);
    expect(targets(resolveMentions([mention(1, 'ENTITY', 1000)], h, scene, lookback))).toEqual(['btn-buy']); // A holds 80% of ±50 ms
    expect(resolveMentions([mention(1, 'ENTITY', 1025)], h, scene, lookback)[0].status).toBe('ambiguous'); // A 55% < 60%
    expect(resolveMentions([mention(1, 'ENTITY', 1100)], h, scene, lookback)[0].status).toBe('ambiguous'); // B entered 70 ms ago after a long A dwell
    expect(targets(resolveMentions([mention(1, 'ENTITY', 1030)], h, scene, instant))).toEqual(['btn-save']); // instant: state at t only
  });

  it('instant never uses samples after the onset', () => {
    const h = track([[0, null], [1040, 'btn-save']]);
    expect(targets(resolveMentions([mention(1, 'ENTITY', 1000)], h, scene, instant))).toEqual(['unresolved']);
    expect(targets(resolveMentions([mention(1, 'LOCATION', 1000)], track([[1040, null]]), scene, instant))).toEqual(['unresolved']);
  });

  it('SC-05: a uniform fly-over ending on blank just before 这个 does not default to the last element', () => {
    const h = track([[0, null], [1000, 'btn-buy'], [1040, 'btn-save'], [1080, 'btn-gift'], [1120, null]]);
    const [b] = resolveMentions([mention(1, 'ENTITY', 1150)], h, scene, lookback);
    expect(b.status).toBe('ambiguous');
    expect(b.alternatives.map(a => (a.kind === 'element' ? a.elementId : ''))).toEqual(expect.arrayContaining(['btn-buy', 'btn-save', 'btn-gift']));
  });

  it('review r2: a brief pass over B inside the second onset window is not overridden by an earlier dwell on A', () => {
    // 这个红，那个蓝 — onsets 1000 and 1500 ms (±100). A 600–1200, blank, B 1429–1499, blank.
    const h = track([[0, null], [600, 'btn-buy'], [1200, null], [1429, 'btn-save'], [1499, null]]);
    const [first, second] = resolveMentions([mention(1, 'ENTITY', 1000, 100), mention(2, 'ENTITY', 1500, 100)], h, scene, lookback);
    expect(first).toMatchObject({ status: 'resolved', target: { elementId: 'btn-buy' } });
    expect(second.status).toBe('ambiguous');
    expect(second.alternatives[0]).toEqual({ kind: 'element', elementId: 'btn-save' }); // the onset-window candidate first
    expect(second.alternatives).toContainEqual({ kind: 'element', elementId: 'btn-buy' });
  });

  it('two mentions, second spoken after leaving B: a settled dwell on A no longer outvotes B in the lookback', () => {
    // A 200–1100 (first 这个 at 1000 binds A), blank, B 1150–1550 (400 ms), blank 200 ms, second 这个 at 1750.
    // Over the full lookback A's 850 ms > 2 × B's 400 ms would silently rebind the second mention to A.
    const h = track([[0, null], [200, 'btn-buy'], [1100, null], [1150, 'btn-save'], [1550, null]]);
    const two = [mention(1, 'ENTITY', 1000), mention(2, 'ENTITY', 1750)];
    const [, second] = resolveMentions(two, h, scene, lookback);
    expect(targets(resolveMentions(two, h, scene, lookback))).toEqual(['btn-buy', 'btn-save']);
    expect(second.reason).toMatch(/after the stay the previous mention settled/);
    expect(targets(resolveMentions(two, h, scene, instant))).toEqual(['btn-buy', 'unresolved']);
    // A single mention at the same moment still weighs the whole lookback (A dominates B).
    expect(targets(resolveMentions([mention(1, 'ENTITY', 1750)], h, scene, lookback))).toEqual(['btn-buy']);
  });

  it('two mentions, second after a quick B → C sweep into blank: ambiguous between B and C only, never A', () => {
    const h = track([[0, null], [200, 'btn-buy'], [1100, null], [1150, 'btn-save'], [1350, 'btn-gift'], [1550, null]]);
    const [first, second] = resolveMentions([mention(1, 'ENTITY', 1000), mention(2, 'ENTITY', 1750)], h, scene, lookback);
    expect(first).toMatchObject({ status: 'resolved', target: { elementId: 'btn-buy' } });
    expect(second.status).toBe('ambiguous');
    expect(second.alternatives).toEqual([{ kind: 'element', elementId: 'btn-save' }, { kind: 'element', elementId: 'btn-gift' }]);
  });

  it('two mentions, second after returning to blank from the settled A: the same element is recalled again', () => {
    const h = track([[0, null], [200, 'btn-buy'], [1100, null]]);
    expect(targets(resolveMentions([mention(1, 'ENTITY', 1000), mention(2, 'ENTITY', 1500)], h, scene, lookback))).toEqual(['btn-buy', 'btn-buy']);
  });

  it('two mentions with an unsettled first: the second only skips dwell before the first onset', () => {
    // First 这个 at 1000 is ambiguous (A entered 100 ms earlier after a long C). The C dwell before 1000 is not
    // explained, but the second mention's own history starts at that onset: A 1000–1400 is the only element after it.
    const h = track([[0, 'btn-gift'], [900, 'btn-buy'], [1400, null]]);
    const [first, second] = resolveMentions([mention(1, 'ENTITY', 1000), mention(2, 'ENTITY', 1600)], h, scene, lookback);
    expect(first.status).toBe('ambiguous');
    expect(second).toMatchObject({ status: 'resolved', target: { elementId: 'btn-buy' } });
  });

  it('SC-03: fast 这个…这个 ~500 ms apart binds [A, B] even when B was entered only 150 ms before the second onset', () => {
    // A held 0–1350 (first 这个 at 1000), B entered at 1350, second 这个 at 1500.
    const h = track([[0, 'btn-buy'], [1350, 'btn-save']]);
    const fast = [mention(1, 'ENTITY', 1000), mention(2, 'ENTITY', 1500)];
    expect(targets(resolveMentions(fast, h, scene, lookback))).toEqual(['btn-buy', 'btn-save']);
    expect(targets(resolveMentions(fast, h, scene, instant))).toEqual(['btn-buy', 'btn-save']);
    // Same hand-over through a short blank gap between A and B.
    const gap = track([[0, 'btn-buy'], [1200, null], [1350, 'btn-save']]);
    expect(targets(resolveMentions(fast, gap, scene, lookback))).toEqual(['btn-buy', 'btn-save']);
    // review r2: mentions sharing an onset all see the same strictly earlier mention.
    expect(targets(resolveMentions([...fast, mention(3, 'ENTITY', 1500)], h, scene, lookback))).toEqual(['btn-buy', 'btn-save', 'btn-save']);
  });

  it('SC-03 guard: a single 这个 after the same A → B sweep stays ambiguous, and a new dwell after the first onset still conflicts', () => {
    const h = track([[0, 'btn-buy'], [1350, 'btn-save']]);
    const [only] = resolveMentions([mention(1, 'ENTITY', 1500)], h, scene, lookback);
    expect(only.status).toBe('ambiguous');
    expect(only.alternatives).toEqual([{ kind: 'element', elementId: 'btn-save' }, { kind: 'element', elementId: 'btn-buy' }]);
    // First 这个 on C, then a fresh 500 ms dwell on A before B: A is a real rival for the second mention.
    const detour = track([[0, 'btn-gift'], [700, 'btn-buy'], [1350, 'btn-save']]);
    const [first, second] = resolveMentions([mention(1, 'ENTITY', 500), mention(2, 'ENTITY', 1500)], detour, scene, lookback);
    expect(first).toMatchObject({ status: 'resolved', target: { elementId: 'btn-gift' } });
    expect(second.status).toBe('ambiguous');
    expect(second.alternatives).toEqual([{ kind: 'element', elementId: 'btn-save' }, { kind: 'element', elementId: 'btn-buy' }]);
  });

  it('review r1: an ambiguous first mention does not hide its own candidate from the second mention', () => {
    // 这个红，这个蓝 at 1000 / 1500 ms. C 0–900, A 900–1350, then B. The first 这个 is ambiguous (A just entered after C);
    // if the user later confirms C for it, A must still be on offer for the second instead of B being picked silently.
    const h = track([[0, 'btn-gift'], [900, 'btn-buy'], [1350, 'btn-save']]);
    const [first, second] = resolveMentions([mention(1, 'ENTITY', 1000), mention(2, 'ENTITY', 1500)], h, scene, lookback);
    expect(first.status).toBe('ambiguous');
    expect(first.alternatives).toEqual([{ kind: 'element', elementId: 'btn-buy' }, { kind: 'element', elementId: 'btn-gift' }]);
    expect(second.status).toBe('ambiguous');
    expect(second.alternatives).toEqual([{ kind: 'element', elementId: 'btn-save' }, { kind: 'element', elementId: 'btn-buy' }]);
    // Output keeps the caller's order even when mentions arrive out of onset order.
    const swapped = resolveMentions([mention(2, 'ENTITY', 1500), mention(1, 'ENTITY', 1000)], h, scene, lookback);
    expect(swapped.map(b => b.mentionId)).toEqual(['t1:m2', 't1:m1']);
    expect(swapped[0]).toEqual(second);
  });

  it('targeted re-check: agreeing onset-window and history evidence still resolves', () => {
    // B passed briefly long before; dwell on A 500–1490, then the pointer leaves the canvas. Onset 1500 ± 100.
    const h = track([[0, null], [200, 'btn-save'], [220, null], [500, 'btn-buy'], [1490, 'leave']]);
    expect(resolveMentions([mention(1, 'ENTITY', 1500, 100)], h, scene, lookback)[0]).toMatchObject({ status: 'resolved', target: { elementId: 'btn-buy' } });
  });

  it('review r2: a near-uniform fly-over (79/79/81 ms) does not resolve to the one just over the dwell threshold', () => {
    const h = track([[0, null], [1000, 'btn-buy'], [1079, 'btn-save'], [1158, 'btn-gift'], [1239, null]]);
    expect(resolveMentions([mention(1, 'ENTITY', 1500)], h, scene, lookback)[0].status).toBe('ambiguous');
  });

  it('treats a location as ambiguous when the pointer swept far during the onset window', () => {
    const h = track([[0, null, { x: 100, y: 400 }], [990, null, { x: 300, y: 400 }], [1040, null, { x: 500, y: 400 }]]);
    expect(resolveMentions([mention(1, 'LOCATION', 1000)], h, scene, lookback)[0].status).toBe('ambiguous');
    // A round trip back to the start must still offer the far point that caused the ambiguity.
    const round = track([[0, null, { x: 20, y: 10 }], [960, null, { x: 500, y: 10 }], [990, null, { x: 20, y: 10 }]]);
    const [b] = resolveMentions([mention(1, 'LOCATION', 1000)], round, scene, lookback);
    expect(b.status).toBe('ambiguous');
    expect(b.alternatives).toContainEqual({ kind: 'location', point: { x: 500, y: 10 } });
  });

  it('never uses pointer samples from another scene version, and reports missing word times', () => {
    const old = track([[0, 'btn-buy']], scene.version - 1);
    expect(resolveMentions([mention(1, 'ENTITY', 500)], old, scene, lookback)[0]).toMatchObject({ status: 'unresolved', reason: expect.stringMatching(/version/) });
    expect(resolveMentions([mention(1, 'ENTITY', null)], track([[0, 'btn-buy']]), scene, lookback)[0]).toMatchObject({ status: 'unresolved', reason: expect.stringMatching(/word time/) });
  });
});

const twoColours: StructuredIntent = { parserSource: 'deterministic-rule', operations: [
  { kind: 'set_background', targetMentionId: 't1:m1', color: 'red' }, { kind: 'set_background', targetMentionId: 't1:m2', color: 'blue' },
] };
const moveIntent: StructuredIntent = { parserSource: 'deterministic-rule', operations: [{ kind: 'move_to', targetMentionId: 't1:m1', destinationMentionId: 't1:m2' }] };
const resolvedEl = (n: number, elementId: string): Binding => ({ mentionId: `t1:m${n}`, status: 'resolved', target: { kind: 'element', elementId }, alternatives: [], evidenceSeqs: [], reason: 'test' });
const resolvedAt = (n: number, point: ScenePoint): Binding => ({ mentionId: `t1:m${n}`, status: 'resolved', target: { kind: 'location', point }, alternatives: [], evidenceSeqs: [], reason: 'test' });
const ambiguous = (n: number, ids: string[]): Binding => ({ mentionId: `t1:m${n}`, status: 'ambiguous', alternatives: ids.map(elementId => ({ kind: 'element', elementId })), evidenceSeqs: [], reason: 'test' });
const active = { turnId: 't1', revision: 0, cancelled: false };
const none = new Map<string, ExecutionReceipt>();

describe('compileEditPlan and applyEditPlan', () => {
  it('applies a turn atomically to two instances and leaves the third shared instance untouched', () => {
    const plan = compileEditPlan(twoColours, [resolvedEl(1, 'btn-buy'), resolvedEl(2, 'btn-save')], scene, { turnId: 't1', revision: 0 });
    expect(plan.status).toBe('ready');
    const r = applyEditPlan(scene, plan, active, none);
    if (r.status !== 'applied') throw new Error(r.status);
    expect(r.nextScene.version).toBe(4);
    expect(r.nextScene.elements.map(e => e.background)).toEqual(['#d64541', '#2f6fd6', '#ffffff']);
    expect(scene.elements[0].background).toBe('#ffffff'); // input not mutated
    expect(applyEditPlan(scene, plan, active, new Map([[plan.planId, r.receipt]]))).toEqual({ status: 'duplicate', receipt: r.receipt });
  });

  it('moves the element centre, clamps at the canvas edge and reports landing markers', () => {
    const plan = compileEditPlan(moveIntent, [resolvedEl(1, 'btn-gift'), resolvedAt(2, { x: 790, y: 300 })], scene, { turnId: 't1', revision: 0 });
    expect(plan.operations[0]).toMatchObject({ kind: 'move_to', requestedPoint: { x: 790, y: 300 }, center: { x: 720, y: 300 }, clamped: true });
    const r = applyEditPlan(scene, plan, active, none);
    if (r.status !== 'applied') throw new Error(r.status);
    expect(r.nextScene.elements[2]).toMatchObject({ x: 640, y: 276 });
    expect(r.landingMarkers).toEqual([{ elementId: 'btn-gift', requestedPoint: { x: 790, y: 300 }, center: { x: 720, y: 300 }, clamped: true }]);
  });

  it('holds the whole turn for clarification when one mention is ambiguous, and rejects role mismatches', () => {
    const clarify = compileEditPlan(twoColours, [resolvedEl(1, 'btn-buy'), ambiguous(2, ['btn-save', 'btn-gift'])], scene, { turnId: 't1', revision: 0 });
    expect(clarify).toMatchObject({ status: 'clarify', operations: [] });
    expect(applyEditPlan(scene, clarify, active, none)).toMatchObject({ status: 'rejected' });
    const mismatch = compileEditPlan(moveIntent, [resolvedEl(1, 'btn-buy'), resolvedEl(2, 'btn-save')], scene, { turnId: 't1', revision: 0 });
    expect(mismatch.status).toBe('unresolved');
    expect(mismatch.issues.join()).toMatch(/needs a location/);
  });

  it('rejects stale scene versions, other turns, cancelled turns and late revisions', () => {
    const plan = compileEditPlan(twoColours, [resolvedEl(1, 'btn-buy'), resolvedEl(2, 'btn-save')], scene, { turnId: 't1', revision: 0 });
    expect(applyEditPlan({ ...scene, version: 4 }, plan, active, none)).toMatchObject({ status: 'rejected', reason: expect.stringMatching(/version/) });
    expect(applyEditPlan(scene, plan, { ...active, turnId: 't2' }, none)).toMatchObject({ status: 'rejected' });
    expect(applyEditPlan(scene, plan, { ...active, cancelled: true }, none)).toMatchObject({ status: 'rejected', reason: 'turn was cancelled' });
    expect(applyEditPlan(scene, plan, { ...active, revision: 1 }, none)).toMatchObject({ status: 'rejected', reason: expect.stringMatching(/stale revision/) });
    const ahead = compileEditPlan(twoColours, plan.bindings, scene, { turnId: 't1', revision: 1 });
    expect(applyEditPlan(scene, ahead, active, none)).toMatchObject({ status: 'rejected', reason: expect.stringMatching(/unactivated revision/) });
  });

  it('refuses operations that do not match their resolved bindings', () => {
    const plan = compileEditPlan(twoColours, [resolvedEl(1, 'btn-buy'), resolvedEl(2, 'btn-save')], scene, { turnId: 't1', revision: 0 });
    const retargeted = { ...plan, operations: [{ ...plan.operations[0], elementId: 'btn-gift' }, plan.operations[1]] };
    expect(applyEditPlan(scene, retargeted, active, none)).toMatchObject({ status: 'rejected', reason: expect.stringMatching(/does not match/) });
    expect(applyEditPlan(scene, { ...plan, bindings: [] }, active, none)).toMatchObject({ status: 'rejected' });
    expect(applyEditPlan(scene, { ...plan, bindings: [resolvedAt(1, BLANK), resolvedEl(2, 'btn-save')] }, active, none)).toMatchObject({ status: 'rejected' });
    expect(applyEditPlan(scene, { ...plan, bindings: [...plan.bindings, ambiguous(3, ['btn-gift', 'btn-buy'])] }, active, none)).toMatchObject({ status: 'rejected', reason: expect.stringMatching(/ambiguous/) });
    const move = compileEditPlan(moveIntent, [resolvedEl(1, 'btn-gift'), resolvedAt(2, { x: 300, y: 300 })], scene, { turnId: 't1', revision: 0 });
    const moved = { ...move, operations: move.operations.map(op => (op.kind === 'move_to' ? { ...op, requestedPoint: { x: 10, y: 10 } } : op)) };
    expect(applyEditPlan(scene, moved, active, none)).toMatchObject({ status: 'rejected', reason: expect.stringMatching(/destination/) });
  });

  it('review r2: refuses a ready plan whose operation list was truncated after compilation', () => {
    const plan = compileEditPlan(twoColours, [resolvedEl(1, 'btn-buy'), resolvedEl(2, 'btn-save')], scene, { turnId: 't1', revision: 0 });
    expect(applyEditPlan(scene, { ...plan, operations: plan.operations.slice(0, 1) }, active, none)).toMatchObject({ status: 'rejected', reason: 'operations do not match the compiled intent' });
    expect(applyEditPlan(scene, { ...plan, operations: [...plan.operations].reverse() }, active, none)).toMatchObject({ status: 'rejected' });
  });

  it('does not commit half a sentence when the intent leaves a mention unused', () => {
    const firstOnly: StructuredIntent = { parserSource: 'llm-fallback', operations: [twoColours.operations[0]] };
    const plan = compileEditPlan(firstOnly, [resolvedEl(1, 'btn-buy'), ambiguous(2, ['btn-buy', 'btn-save'])], scene, { turnId: 't1', revision: 0 });
    expect(plan.status).toBe('unresolved');
    expect(plan.issues.join()).toMatch(/t1:m2 is not used/);
  });

  it('refuses a move whose element cannot fit inside the canvas', () => {
    const tiny = { ...scene, width: 80 };
    const plan = compileEditPlan(moveIntent, [resolvedEl(1, 'btn-buy'), resolvedAt(2, { x: 40, y: 300 })], tiny, { turnId: 't1', revision: 0 });
    expect(plan).toMatchObject({ status: 'unresolved', issues: [expect.stringMatching(/larger than the canvas/)] });
  });

  it('applies nothing when any operation of the turn is invalid', () => {
    const plan = compileEditPlan(twoColours, [resolvedEl(1, 'btn-buy'), resolvedEl(2, 'btn-save')], scene, { turnId: 't1', revision: 0 });
    const ghostScene = { ...scene, elements: scene.elements.filter(e => e.id !== 'btn-save') };
    expect(applyEditPlan(ghostScene, plan, active, none)).toMatchObject({ status: 'rejected', reason: expect.stringMatching(/btn-save/) });
  });

  it('undo restores the whole previous turn under a new version, so the old plan can no longer apply', () => {
    const plan = compileEditPlan(twoColours, [resolvedEl(1, 'btn-buy'), resolvedEl(2, 'btn-save')], scene, { turnId: 't1', revision: 0 });
    const r = applyEditPlan(scene, plan, active, none);
    if (r.status !== 'applied') throw new Error(r.status);
    let history = commitScene(createSceneHistory(scene), r.nextScene);
    history = undoLastTurn(history)!;
    expect(history.current.version).toBe(5);
    expect(history.current.elements.map(e => e.background)).toEqual(['#ffffff', '#ffffff', '#ffffff']);
    expect(applyEditPlan(history.current, plan, active, none)).toMatchObject({ status: 'rejected' });
    expect(undoLastTurn(history)).toBeNull();
    expect(resetScene(history).current.version).toBe(6);
  });
});

describe('confirmCandidate (clarification without re-transcription)', () => {
  const mentions = [mention(1, 'ENTITY', 600), mention(2, 'ENTITY', 2000)];
  const pending: PendingTurn = {
    turnId: 't1', revision: 0, expectedSceneVersion: scene.version, intent: twoColours, mentions,
    bindings: [resolvedEl(1, 'btn-buy'), ambiguous(2, ['btn-save', 'btn-gift'])], expiresAtMs: 10_000,
  };

  it('confirms an offered candidate, bumps the revision and yields a ready plan; the late original response is stale', () => {
    const r = confirmCandidate(pending, { turnId: 't1', mentionId: 't1:m2', target: { kind: 'element', elementId: 'btn-gift' } }, scene, 5000);
    if (!r.ok) throw new Error(r.reason);
    expect(r.pending.revision).toBe(1);
    expect(r.plan).toMatchObject({ status: 'ready', revision: 1, planId: 't1:r1' });
    expect(r.plan.operations.map(o => o.elementId)).toEqual(['btn-buy', 'btn-gift']);
    const lateOriginal = compileEditPlan(twoColours, [resolvedEl(1, 'btn-buy'), resolvedEl(2, 'btn-save')], scene, { turnId: 't1', revision: 0 });
    expect(applyEditPlan(scene, lateOriginal, { turnId: 't1', revision: 1, cancelled: false }, none)).toMatchObject({ status: 'rejected', reason: expect.stringMatching(/stale/) });
    expect(applyEditPlan(scene, r.plan, { turnId: 't1', revision: 1, cancelled: false }, none).status).toBe('applied');
  });

  it('refuses other turns, expired or changed scenes, unoffered candidates, resolved mentions and wrong roles', () => {
    const pick = (over: Partial<{ turnId: string; mentionId: string; elementId: string }> = {}) =>
      ({ turnId: over.turnId ?? 't1', mentionId: over.mentionId ?? 't1:m2', target: { kind: 'element' as const, elementId: over.elementId ?? 'btn-save' } });
    expect(confirmCandidate(pending, pick({ turnId: 't2' }), scene, 0)).toMatchObject({ ok: false });
    expect(confirmCandidate(pending, pick(), scene, 20_000)).toMatchObject({ ok: false, reason: 'clarification expired' });
    expect(confirmCandidate(pending, pick(), { ...scene, version: 9 }, 0)).toMatchObject({ ok: false });
    expect(confirmCandidate(pending, pick({ elementId: 'btn-buy' }), scene, 0)).toMatchObject({ ok: false, reason: 'candidate was not offered for this mention' });
    expect(confirmCandidate(pending, pick({ mentionId: 't1:m1' }), scene, 0)).toMatchObject({ ok: false, reason: 'mention is not awaiting clarification' });
    expect(confirmCandidate(pending, { turnId: 't1', mentionId: 't1:m2', target: { kind: 'location', point: BLANK } }, scene, 0)).toMatchObject({ ok: false });
  });
});
