// The browser's single state-commit gate (TechStack v1.1 §3.2, §7.1): whole-turn atomic apply, idempotent per
// planId, plus whole-turn undo and reset. Every successful change bumps the scene version, which invalidates any
// plan, pending clarification or pointer history compiled against the older version.
import { normalizeColor, type EditPlan, type ScenePoint, type SceneSnapshot } from '../deixis.ts';
import { clampCentre } from './plan.ts';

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
 * Validates everything first and only then builds the next snapshot, so a turn is applied completely or not at all.
 * `applied` holds receipts of plans already executed; replaying one returns its receipt instead of applying twice.
 */
export function applyEditPlan(scene: SceneSnapshot, plan: EditPlan, active: ActiveTurn | null, applied: ReadonlyMap<string, ExecutionReceipt>): ApplyResult {
  const previous = applied.get(plan.planId);
  if (previous) return { status: 'duplicate', receipt: previous };
  if (!active) return { status: 'rejected', reason: 'no active turn' };
  if (active.cancelled) return { status: 'rejected', reason: 'turn was cancelled' };
  if (plan.turnId !== active.turnId) return { status: 'rejected', reason: `plan is for turn ${plan.turnId}, active turn is ${active.turnId}` };
  if (plan.revision < active.revision) return { status: 'rejected', reason: `stale revision ${plan.revision} (current ${active.revision})` };
  if (plan.status !== 'ready') return { status: 'rejected', reason: `plan status is ${plan.status}` };
  if (plan.expectedSceneVersion !== scene.version) return { status: 'rejected', reason: `scene version changed (expected v${plan.expectedSceneVersion}, now v${scene.version})` };
  if (plan.operations.length === 0) return { status: 'rejected', reason: 'plan has no operations' };
  if (plan.bindings.some(b => b.status !== 'resolved' && plan.operations.some(op => op.targetMentionId === b.mentionId || (op.kind === 'move_to' && op.destinationMentionId === b.mentionId)))) {
    return { status: 'rejected', reason: 'an operation uses an unresolved binding' };
  }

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
      const { center, clamped } = clampCentre(scene, el, op.requestedPoint);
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
