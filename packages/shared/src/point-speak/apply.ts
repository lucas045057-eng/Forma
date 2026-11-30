// The browser's single state-commit gate (TechStack v1.1 §3.2, §7.1): whole-turn atomic apply, idempotent per
// planId, plus whole-turn undo and reset. Every successful change bumps the scene version, which invalidates any
// plan, pending clarification or pointer history compiled against the older version.
import { normalizeColor, type EditPlan, type ScenePoint, type SceneSnapshot } from '../deixis.ts';
import { clampCentre, compileEditPlan } from './plan.ts';

export interface ActiveTurn {
  turnId: string;
  /** Latest local revision of the turn; plans from older revisions are stale (e.g. a late network response). */
  revision: number;
  cancelled: boolean;
}

export interface LandingMarker {
  elementId: string;
  requestedPoint: ScenePoint;
  center: ScenePoint;
  clamped: boolean;
}

export interface ExecutionReceipt {
  planId: string;
  turnId: string;
  revision: number;
  fromVersion: number;
  toVersion: number;
  changes: Array<
    | { kind: 'set_background'; elementId: string; from: string; to: string }
    | { kind: 'move_to'; elementId: string; fromCenter: ScenePoint; toCenter: ScenePoint; requestedPoint: ScenePoint; clamped: boolean }
  >;
}

export type ApplyResult =
  | { status: 'applied'; nextScene: SceneSnapshot; receipt: ExecutionReceipt; landingMarkers: LandingMarker[] }
  | { status: 'duplicate'; receipt: ExecutionReceipt }
  | { status: 'rejected'; reason: string };

/**
 * Every binding of the turn must be resolved, and every operation must target exactly what its mentions resolved to
 * (element id for the target, point for a move destination). A plan whose operations were altered after compilation,
 * or that leaves an ambiguous mention behind, is refused here rather than trusted.
 */
function bindingGate(plan: EditPlan): string | null {
  const byMention = new Map(plan.bindings.map(b => [b.mentionId, b]));
  const pending = plan.bindings.find(b => b.status !== 'resolved');
  if (pending) return `binding ${pending.mentionId} is ${pending.status}`;
  for (const op of plan.operations) {
    const target = byMention.get(op.targetMentionId);
    if (target?.status !== 'resolved' || target.target.kind !== 'element' || target.target.elementId !== op.elementId) {
      return `operation on ${op.elementId} does not match the binding of ${op.targetMentionId}`;
    }
    if (op.kind === 'move_to') {
      const dest = byMention.get(op.destinationMentionId);
      if (dest?.status !== 'resolved' || dest.target.kind !== 'location' || dest.target.point.x !== op.requestedPoint.x || dest.target.point.y !== op.requestedPoint.y) {
        return `move destination does not match the binding of ${op.destinationMentionId}`;
      }
    }
  }
  return null;
}

/**
 * Validates everything first and only then builds the next snapshot, so a turn is applied completely or not at all.
 * `applied` holds receipts of plans already executed; replaying one returns its receipt instead of applying twice.
 */
export function applyEditPlan(scene: SceneSnapshot, plan: EditPlan, active: ActiveTurn | null, applied: ReadonlyMap<string, ExecutionReceipt>): ApplyResult {
  const previous = applied.get(plan.planId);
  if (previous) return { status: 'duplicate', receipt: previous };
  if (!active) return { status: 'rejected', reason: 'no active turn' };
  if (active.cancelled) return { status: 'rejected', reason: 'turn was cancelled' };
  if (plan.turnId !== active.turnId) return { status: 'rejected', reason: `plan is for turn ${plan.turnId}, active turn is ${active.turnId}` };
  // Only the exact active revision may apply: older ones are late responses, newer ones were never activated locally.
  if (plan.revision !== active.revision) return { status: 'rejected', reason: `${plan.revision < active.revision ? 'stale' : 'unactivated'} revision ${plan.revision} (active ${active.revision})` };
  if (plan.status !== 'ready') return { status: 'rejected', reason: `plan status is ${plan.status}` };
  if (plan.expectedSceneVersion !== scene.version) return { status: 'rejected', reason: `scene version changed (expected v${plan.expectedSceneVersion}, now v${scene.version})` };
  if (plan.operations.length === 0) return { status: 'rejected', reason: 'plan has no operations' };
  const gate = bindingGate(plan);
  if (gate) return { status: 'rejected', reason: gate };
  // The operation list must be exactly what the turn's intent and bindings compile to on this scene: a truncated,
  // reordered or extended list (e.g. one operation dropped in transit) would otherwise commit half a sentence.
  const expected = compileEditPlan(plan.intent, plan.bindings, scene, plan);
  if (expected.status !== 'ready') return { status: 'rejected', reason: `intent and bindings do not compile to a ready plan: ${expected.issues.join('; ')}` };
  const key = (ops: EditPlan['operations']) => JSON.stringify(ops.map(op => (op.kind === 'set_background'
    ? [op.kind, op.targetMentionId, op.elementId, normalizeColor(op.color)]
    : [op.kind, op.targetMentionId, op.destinationMentionId, op.elementId, op.requestedPoint.x, op.requestedPoint.y])));
  if (key(expected.operations) !== key(plan.operations)) return { status: 'rejected', reason: 'operations do not match the compiled intent' };

  const elements = new Map(scene.elements.map(e => [e.id, { ...e }]));
  const changes: ExecutionReceipt['changes'] = [];
  const landingMarkers: LandingMarker[] = [];
  for (const op of plan.operations) {
    const el = elements.get(op.elementId);
    if (!el) return { status: 'rejected', reason: `element ${op.elementId} does not exist` };
    if (op.kind === 'set_background') {
      const color = normalizeColor(op.color);
      if (!color) return { status: 'rejected', reason: `colour ${op.color} is not allowed` };
      changes.push({ kind: 'set_background', elementId: el.id, from: el.background, to: color });
      el.background = color;
    } else {
      const finitePoint = (p: ScenePoint) => Number.isFinite(p.x) && Number.isFinite(p.y);
      if (!finitePoint(op.requestedPoint) || !finitePoint(op.center)) return { status: 'rejected', reason: 'move target is not a finite point' };
      // Re-derive the clamp against the live snapshot instead of trusting the plan's numbers.
      const placed = clampCentre(scene, el, op.requestedPoint);
      if (!placed) return { status: 'rejected', reason: `element ${el.id} is larger than the canvas` };
      const { center, clamped } = placed;
      const fromCenter = { x: el.x + el.width / 2, y: el.y + el.height / 2 };
      changes.push({ kind: 'move_to', elementId: el.id, fromCenter, toCenter: center, requestedPoint: op.requestedPoint, clamped });
      landingMarkers.push({ elementId: el.id, requestedPoint: op.requestedPoint, center, clamped });
      el.x = center.x - el.width / 2;
      el.y = center.y - el.height / 2;
    }
  }
  const nextScene: SceneSnapshot = { ...scene, version: scene.version + 1, elements: scene.elements.map(e => elements.get(e.id)!) };
  const receipt: ExecutionReceipt = { planId: plan.planId, turnId: plan.turnId, revision: plan.revision, fromVersion: scene.version, toVersion: nextScene.version, changes };
  return { status: 'applied', nextScene, receipt, landingMarkers };
}

/** Scene state with whole-turn undo. Versions only ever increase, so undo/reset also invalidate stale plans. */
export interface SceneHistory {
  initial: SceneSnapshot;
  current: SceneSnapshot;
  /** Snapshots before each applied turn, most recent last. */
  past: SceneSnapshot[];
}

export const createSceneHistory = (initial: SceneSnapshot): SceneHistory => ({ initial, current: initial, past: [] });

export function commitScene(history: SceneHistory, next: SceneSnapshot): SceneHistory {
  return { ...history, current: next, past: [...history.past, history.current] };
}

/** Restores the elements as they were before the last applied turn, under a new version. */
export function undoLastTurn(history: SceneHistory): SceneHistory | null {
  const before = history.past[history.past.length - 1];
  if (!before) return null;
  return { ...history, current: { ...before, version: history.current.version + 1 }, past: history.past.slice(0, -1) };
}

/** Back to the initial content under a new version; the undo stack is cleared. */
export function resetScene(history: SceneHistory): SceneHistory {
  return { ...history, current: { ...history.initial, version: history.current.version + 1 }, past: [] };
}
