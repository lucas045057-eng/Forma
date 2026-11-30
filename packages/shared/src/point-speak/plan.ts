// Intent + bindings → executable plan, and the no-re-transcription clarification loop (TechStack v1.1 §8.4).
import { normalizeColor, type Binding, type EditOp, type EditPlan, type Mention, type ScenePoint, type SceneSnapshot, type StructuredIntent, type Target } from '../deixis.ts';

export interface TurnRef { turnId: string; revision: number }

export const planIdOf = (turn: TurnRef) => `${turn.turnId}:r${turn.revision}`;

/**
 * Centre that keeps the element fully inside the canvas; `clamped` tells whether the request was moved.
 * Returns null when the element cannot fit inside the canvas at all (no valid placement exists).
 */
export function clampCentre(scene: SceneSnapshot, size: { width: number; height: number }, requested: ScenePoint): { center: ScenePoint; clamped: boolean } | null {
  if (size.width > scene.width || size.height > scene.height) return null;
  const clampAxis = (v: number, half: number, limit: number) => Math.min(Math.max(v, half), limit - half);
  const center = { x: clampAxis(requested.x, size.width / 2, scene.width), y: clampAxis(requested.y, size.height / 2, scene.height) };
  return { center, clamped: Math.abs(center.x - requested.x) > 1e-6 || Math.abs(center.y - requested.y) > 1e-6 };
}

/**
 * Compiles operations from already-resolved bindings only; the model never picks targets here. `bindings` must hold
 * one binding per mention of the turn. Any ambiguous binding used by an operation makes the whole turn `clarify`
 * (nothing is applied partially); missing, unresolved or role-mismatched bindings, mentions no operation uses,
 * unknown elements, elements that cannot fit and invalid colours make it `unresolved`.
 */
export function compileEditPlan(intent: StructuredIntent, bindings: readonly Binding[], scene: SceneSnapshot, turn: TurnRef): EditPlan {
  const byMention = new Map(bindings.map(b => [b.mentionId, b]));
  const elements = new Map(scene.elements.map(e => [e.id, e]));
  const issues: string[] = [];
  let needsClarify = false;
  const operations: EditOp[] = [];
  const targetOf = (mentionId: string, kind: Target['kind']): Target | null => {
    const b = byMention.get(mentionId);
    if (!b) { issues.push(`no binding for ${mentionId}`); return null; }
    if (b.status === 'ambiguous') { needsClarify = true; issues.push(`${mentionId} is ambiguous`); return null; }
    if (b.status !== 'resolved') { issues.push(`${mentionId} is unresolved: ${b.reason}`); return null; }
    if (b.target.kind !== kind) { issues.push(`${mentionId} resolved to a ${b.target.kind}, but the operation needs a ${kind}`); return null; }
    return b.target;
  };
  if (intent.operations.length === 0) issues.push('intent has no operations');
  for (const op of intent.operations) {
    const target = targetOf(op.targetMentionId, 'element');
    const el = target?.kind === 'element' ? elements.get(target.elementId) : undefined;
    if (target?.kind === 'element' && !el) issues.push(`element ${target.elementId} is not in scene version ${scene.version}`);
    if (op.kind === 'set_background') {
      const color = normalizeColor(op.color);
      if (!color) issues.push(`colour "${op.color}" is not allowed`);
      if (el && color) operations.push({ kind: 'set_background', targetMentionId: op.targetMentionId, elementId: el.id, color });
    } else {
      const destination = targetOf(op.destinationMentionId, 'location');
      if (el && destination?.kind === 'location') {
        const placed = clampCentre(scene, el, destination.point);
        if (!placed) issues.push(`element ${el.id} is larger than the canvas`);
        else operations.push({ kind: 'move_to', targetMentionId: op.targetMentionId, destinationMentionId: op.destinationMentionId, elementId: el.id, requestedPoint: destination.point, ...placed });
      }
    }
  }
  // Every mention of the turn must be explained by an operation; an intent that silently drops one (e.g. a model
  // returning only the first of two clauses) must not commit half a sentence.
  const referenced = new Set(intent.operations.flatMap(op => (op.kind === 'move_to' ? [op.targetMentionId, op.destinationMentionId] : [op.targetMentionId])));
  for (const b of bindings) if (!referenced.has(b.mentionId)) issues.push(`mention ${b.mentionId} is not used by any operation`);
  const blocking = issues.filter(i => !i.endsWith('is ambiguous'));
  const status: EditPlan['status'] = blocking.length ? 'unresolved' : needsClarify ? 'clarify' : 'ready';
  return {
    planId: planIdOf(turn), turnId: turn.turnId, revision: turn.revision, expectedSceneVersion: scene.version,
    status, intent, bindings: [...bindings], operations: status === 'ready' ? operations : [], issues: status === 'ready' ? [] : issues,
  };
}

/** Everything the browser keeps for a turn waiting on clarification. */
export interface PendingTurn {
  turnId: string;
  revision: number;
  expectedSceneVersion: number;
  intent: StructuredIntent;
  mentions: Mention[];
  bindings: Binding[];
  /** Page time after which the pending turn expires and can no longer be confirmed. */
  expiresAtMs: number;
}

export type ConfirmResult = { ok: true; pending: PendingTurn; plan: EditPlan } | { ok: false; reason: string };

const sameTarget = (a: Target, b: Target) =>
  a.kind === 'element' && b.kind === 'element' ? a.elementId === b.elementId
    : a.kind === 'location' && b.kind === 'location' ? Math.hypot(a.point.x - b.point.x, a.point.y - b.point.y) < 0.5 : false;

/**
 * The user picked a highlighted candidate. Valid only for the active turn, a mention of that turn whose binding is
 * ambiguous, a candidate the binding offered (same role), an unchanged scene and an unexpired turn. Bumps the local
 * revision and recompiles with the same compileEditPlan — no audio is uploaded or transcribed again.
 */
export function confirmCandidate(pending: PendingTurn, choice: { turnId: string; mentionId: string; target: Target }, scene: SceneSnapshot, nowMs: number): ConfirmResult {
  if (choice.turnId !== pending.turnId) return { ok: false, reason: 'candidate belongs to another turn' };
  if (nowMs > pending.expiresAtMs) return { ok: false, reason: 'clarification expired' };
  if (scene.version !== pending.expectedSceneVersion) return { ok: false, reason: `scene changed (v${pending.expectedSceneVersion} → v${scene.version})` };
  const mention = pending.mentions.find(m => m.id === choice.mentionId);
  if (!mention) return { ok: false, reason: 'mention is not part of this turn' };
  const binding = pending.bindings.find(b => b.mentionId === choice.mentionId);
  if (!binding || binding.status !== 'ambiguous') return { ok: false, reason: 'mention is not awaiting clarification' };
  const expectedKind = mention.role === 'ENTITY' ? 'element' : 'location';
  if (choice.target.kind !== expectedKind) return { ok: false, reason: `a ${mention.role} needs a ${expectedKind}` };
  if (!binding.alternatives.some(a => sameTarget(a, choice.target))) return { ok: false, reason: 'candidate was not offered for this mention' };
  const confirmed: Binding = { mentionId: binding.mentionId, status: 'resolved', target: choice.target, alternatives: binding.alternatives, evidenceSeqs: binding.evidenceSeqs, reason: `confirmed by user (was: ${binding.reason})` };
  const bindings = pending.bindings.map(b => (b.mentionId === choice.mentionId ? confirmed : b));
  const next: PendingTurn = { ...pending, revision: pending.revision + 1, bindings };
  return { ok: true, pending: next, plan: compileEditPlan(pending.intent, bindings, scene, next) };
}
