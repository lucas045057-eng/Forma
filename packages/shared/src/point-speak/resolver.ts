// The single pure binding function shared by the live server and offline replay (TechStack v1.1 §8.1).
import type { Binding, Mention, PointerSample, ScenePoint, SceneSnapshot, Target } from '../deixis.ts';

export interface ResolveConfig {
  mode: 'instant' | 'bounded-lookback';
  /** How far back bounded-lookback searches when the onset itself has no target. */
  lookbackMs: number;
  /** Used when a mention carries no uncertainty of its own. */
  defaultUncertaintyMs: number;
  /** Share of the onset window the centre element must hold when another element is also in the window. */
  dominance: number;
  /** bounded-lookback: an element entered less than this before the onset is "just arrived" … */
  recentEntryMs: number;
  /** … and a previous element held at least this long inside the lookback window conflicts with it. */
  minDwellMs: number;
  /** A location whose pointer moved further than this inside the onset window is ambiguous. */
  locationSpreadPx: number;
  configVersion: string;
}

export const DEFAULT_RESOLVE_CONFIG: ResolveConfig = {
  mode: 'bounded-lookback', lookbackMs: 1500, defaultUncertaintyMs: 100, dominance: 0.6,
  recentEntryMs: 250, minDwellMs: 80, locationSpreadPx: 120, configVersion: 'v1',
};

interface Segment { start: number; end: number; elementId: string | null; point: ScenePoint | null; seq: number }

/** Piecewise-constant pointer state over [from, to], including the state already in effect at `from`. */
function segments(samples: readonly PointerSample[], from: number, to: number): Segment[] {
  const out: Segment[] = [];
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const start = Math.max(s.timeMs, from);
    const end = Math.min(i + 1 < samples.length ? samples[i + 1].timeMs : Infinity, to);
    if (end > start) out.push({ start, end, elementId: s.elementId, point: s.point, seq: s.seq });
  }
  return out;
}

function stateAt(samples: readonly PointerSample[], t: number): PointerSample | null {
  let found: PointerSample | null = null;
  for (const s of samples) { if (s.timeMs <= t) found = s; else break; }
  return found;
}

function coverage(segs: readonly Segment[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const s of segs) if (s.elementId) out.set(s.elementId, (out.get(s.elementId) ?? 0) + (s.end - s.start));
  return out;
}

/** The previous onset of the same turn (latest one strictly before this mention) and every mention bound at it. */
interface PreviousMention { onsetMs: number; bindings: Binding[] }

/**
 * Earliest time from which a later mention of the same turn may count an earlier dwell as a rival.
 * When the previous mention was resolved to the element under the pointer at its own onset, that whole uninterrupted
 * stay is already explained by it, so the cutoff is the end of that stay: in fast speech (「这个红，这个蓝」 ~0.5 s apart)
 * leaving A for B is the expected hand-over, not a conflict for the second mention. Otherwise (ambiguous, unresolved,
 * a location, or resolved to something else) the stay is not settled — the user may still confirm another candidate
 * for the first mention — so only the previous onset itself is used as the cutoff.
 */
function rivalCutoff(samples: readonly PointerSample[], prev: PreviousMention): number {
  const atOnset = stateAt(samples, prev.onsetMs)?.elementId ?? null;
  const settled = atOnset !== null && prev.bindings.every(b => b.status === 'resolved' && b.target.kind === 'element' && b.target.elementId === atOnset);
  if (!settled) return prev.onsetMs;
  for (const s of samples) if (s.timeMs > prev.onsetMs && s.elementId !== atOnset) return s.timeMs;
  return Infinity;
}

/** When the pointer most recently entered `elementId` at or before t (start of the uninterrupted stay). */
function entryTime(samples: readonly PointerSample[], t: number, elementId: string): number {
  let entry = -Infinity;
  for (const s of samples) {
    if (s.timeMs > t) break;
    if (s.elementId !== elementId) entry = -Infinity;
    else if (entry === -Infinity) entry = s.timeMs;
  }
  return entry;
}

const element = (elementId: string): Target => ({ kind: 'element', elementId });
const location = (point: ScenePoint): Target => ({ kind: 'location', point });
const distance = (a: ScenePoint, b: ScenePoint) => Math.hypot(a.x - b.x, a.y - b.y);
const ranked = (cov: Map<string, number>) => [...cov.entries()].sort((a, b) => b[1] - a[1]);

/**
 * Baseline A (`instant`): only the pointer state in effect at the onset — no window, no history, no future samples.
 * Candidate B (`bounded-lookback`): keeps a clear onset hit, but checks the onset uncertainty window and recent entry
 * conflicts; when the onset has no element it searches [t − lookback, t + u]. Competing candidates → ambiguous.
 */
function resolveEntity(m: Mention, t: number, u: number, samples: readonly PointerSample[], scene: SceneSnapshot, config: ResolveConfig, prev: PreviousMention | null): Binding {
  const known = new Set(scene.elements.map(e => e.id));
  const centre = stateAt(samples, t);
  const centreId = centre?.elementId && known.has(centre.elementId) ? centre.elementId : null;

  if (config.mode === 'instant') {
    if (centreId) return { mentionId: m.id, status: 'resolved', target: element(centreId), alternatives: [], evidenceSeqs: [centre!.seq], reason: `pointer on ${centreId} at the onset` };
    return { mentionId: m.id, status: 'unresolved', alternatives: [], evidenceSeqs: centre ? [centre.seq] : [], reason: centre ? 'pointer was not on an element at the onset' : 'no pointer sample before the onset' };
  }

  if (centreId) {
    const windowSegs = segments(samples, t - u, t + u).filter(s => !s.elementId || known.has(s.elementId));
    const seqs = windowSegs.map(s => s.seq);
    const cov = coverage(windowSegs);
    const total = Math.max(2 * u, 1e-9);
    const share = u > 0 ? (cov.get(centreId) ?? 0) / total : 1;
    const others = ranked(cov).filter(([id]) => id !== centreId);
    if (others.length > 0 && share < config.dominance) {
      return { mentionId: m.id, status: 'ambiguous', alternatives: [element(centreId), ...others.map(([id]) => element(id))], evidenceSeqs: seqs, score: share,
        reason: `onset window ±${Math.round(u)} ms spans ${[centreId, ...others.map(([id]) => id)].join(', ')}; ${centreId} holds ${(share * 100).toFixed(0)}% (< ${config.dominance * 100}%)` };
    }
    const entry = entryTime(samples, t, centreId);
    if (t - entry < config.recentEntryMs) {
      // Only dwell after what the previous mention already explains counts (see rivalCutoff); a single mention keeps the full lookback.
      const from = prev === null ? t - config.lookbackMs : Math.max(t - config.lookbackMs, rivalCutoff(samples, prev));
      const rivals = ranked(coverage(segments(samples, from, entry))).filter(([id, ms]) => id !== centreId && known.has(id) && ms >= config.minDwellMs);
      if (rivals.length > 0) {
        return { mentionId: m.id, status: 'ambiguous', alternatives: [element(centreId), ...rivals.map(([id]) => element(id))], evidenceSeqs: seqs,
          reason: `${centreId} entered only ${Math.round(t - entry)} ms before the onset (< ${config.recentEntryMs} ms) after dwelling on ${rivals.map(([id, ms]) => `${id} ${Math.round(ms)} ms`).join(', ')}` };
      }
    }
    return { mentionId: m.id, status: 'resolved', target: element(centreId), alternatives: [], evidenceSeqs: [centre!.seq, ...seqs], score: share,
      margin: others.length ? share - (others[0][1] / total) : share, reason: `pointer on ${centreId} at the onset` };
  }

  // No element at the onset. Two kinds of evidence:
  //  - elements inside the onset uncertainty window (direct but uncertain), and
  //  - elements touched in the lookback window [t − lookback, t + u] (history).
  // They must agree; any disagreement is a conflict to clarify, never a silent pick.
  // A later mention only weighs what comes after the stay the previous mention already explains (rivalCutoff), so a
  // long settled dwell on A cannot outvote the B the user moved on to before 「…这个」. The cut applies only when the
  // remainder holds a real dwell (≥ minDwell): after a mere graze, or a return to blank from the same A, the full
  // lookback stands (a graze stays a conflict; the same element may be referenced again).
  const fullFrom = t - config.lookbackMs;
  const cut = prev === null ? fullFrom : Math.max(fullFrom, rivalCutoff(samples, prev));
  const knownSegs = (from: number) => segments(samples, from, t + u).filter(s => s.elementId && known.has(s.elementId));
  const from = cut > fullFrom && [...coverage(knownSegs(cut)).values()].some(ms => ms >= config.minDwellMs) ? cut : fullFrom;
  const span = `[−${Math.round(t - from)}, +${Math.round(u)}] ms${from === fullFrom ? '' : ' (after the stay the previous mention settled)'}`;
  const lookSegs = knownSegs(from);
  const lookSeqs = lookSegs.map(s => s.seq);
  const recent = ranked(coverage(lookSegs));
  const inWindow = new Set(coverage(segments(samples, Math.max(t - u, from), t + u)).keys());
  const conflict = (why: string) => ({ mentionId: m.id, status: 'ambiguous' as const, alternatives: [...recent].sort((a, b) => Number(inWindow.has(b[0])) - Number(inWindow.has(a[0]))).map(([id]) => element(id)),
    evidenceSeqs: lookSeqs, reason: `no target at the onset; ${why}: ${recent.map(([id, ms]) => `${id} ${Math.round(ms)} ms`).join(', ')} within ${span}` });
  const resolved = (id: string, ms: number, why: string): Binding => ({ mentionId: m.id, status: 'resolved', target: element(id), alternatives: [], evidenceSeqs: lookSeqs, score: ms,
    reason: `no target at the onset; ${why} within the lookback window ${span}` });

  if (recent.length === 0) return { mentionId: m.id, status: 'unresolved', alternatives: [], evidenceSeqs: lookSeqs, reason: `no element at the onset or within the ${config.lookbackMs} ms lookback` };
  if (recent.length === 1) return resolved(recent[0][0], recent[0][1], `${recent[0][0]} is the only element touched`);
  // History pick: one element must clearly dominate (≥ minDwell and more than twice the runner-up).
  const [top, second] = recent;
  const historyPick = top[1] >= config.minDwellMs && second[1] * 2 < top[1] ? top[0] : null;
  const dominance = `${top[0]} dwelt ${Math.round(top[1])} ms vs ${second[0]} ${Math.round(second[1])} ms`;
  if (inWindow.size === 0) return historyPick ? resolved(top[0], top[1], dominance) : conflict('no element clearly dominates');
  // The onset window holds exactly one element and the history clearly favours the same one: the evidence agrees.
  if (inWindow.size === 1 && historyPick !== null && inWindow.has(historyPick)) return resolved(historyPick, top[1], `onset window and history agree (${dominance})`);
  return conflict(inWindow.size > 1 ? 'the onset window spans several elements' : 'the onset window and the earlier history point at different elements');
}

function resolveLocation(m: Mention, t: number, u: number, samples: readonly PointerSample[], config: ResolveConfig): Binding {
  const centre = stateAt(samples, t);
  if (config.mode === 'instant') {
    if (centre?.point) return { mentionId: m.id, status: 'resolved', target: location(centre.point), alternatives: [], evidenceSeqs: [centre.seq], reason: 'pointer position at the onset' };
    return { mentionId: m.id, status: 'unresolved', alternatives: [], evidenceSeqs: centre ? [centre.seq] : [], reason: 'no in-canvas pointer position at the onset' };
  }
  const windowSegs = segments(samples, t - u, t + u);
  const seqs = windowSegs.map(s => s.seq);
  if (centre?.point) {
    const c = centre.point;
    const points = windowSegs.map(s => s.point).filter((p): p is ScenePoint => p !== null);
    const farthest = points.reduce((best, p) => (distance(p, c) > distance(best, c) ? p : best), c);
    const spread = distance(farthest, c);
    if (spread <= config.locationSpreadPx) {
      return { mentionId: m.id, status: 'resolved', target: location(c), alternatives: [], evidenceSeqs: [centre.seq, ...seqs],
        reason: `pointer at (${Math.round(c.x)}, ${Math.round(c.y)}) at the onset; moved ≤ ${Math.round(spread)} px within ±${Math.round(u)} ms` };
    }
    // Offer the onset point, the point that caused the ambiguity, and the window's first/last positions (deduplicated).
    const alternatives = [c, farthest, points[0], points[points.length - 1]]
      .filter((p, i, all) => all.findIndex(q => distance(p, q) < 1) === i).map(location);
    return { mentionId: m.id, status: 'ambiguous', alternatives, evidenceSeqs: seqs,
      reason: `pointer moved ${Math.round(spread)} px (> ${config.locationSpreadPx} px) within the onset window ±${Math.round(u)} ms` };
  }
  const back = segments(samples, t - config.lookbackMs, t).filter(s => s.point);
  const lastSeg = back[back.length - 1];
  if (lastSeg?.point) {
    return { mentionId: m.id, status: 'resolved', target: location(lastSeg.point), alternatives: [], evidenceSeqs: [lastSeg.seq],
      reason: `pointer outside the canvas at the onset; last in-canvas point ${Math.round(t - lastSeg.end)} ms earlier within the lookback` };
  }
  return { mentionId: m.id, status: 'unresolved', alternatives: [], evidenceSeqs: seqs, reason: 'no in-canvas pointer position at the onset or within the lookback' };
}

/**
 * Binds every mention on its own pointer evidence (the same element may be referenced repeatedly, A→B→A); the only
 * coupling is that a later entity's recent-entry conflict check and its blank-onset lookback skip what the previous
 * mention already explains (see rivalCutoff). Only samples of the scene's current version are used; older-version
 * trajectories never drive edits of a newer scene.
 */
export function resolveMentions(mentions: readonly Mention[], history: readonly PointerSample[], scene: SceneSnapshot, config: ResolveConfig = DEFAULT_RESOLVE_CONFIG): Binding[] {
  const samples = history.filter(s => s.sceneVersion === scene.version).sort((a, b) => a.timeMs - b.timeMs || a.seq - b.seq);
  // Bind in onset order so a later mention can see how the previous onset was bound; report in the caller's order.
  const byOnset = mentions.map((m, i) => ({ m, i })).sort((a, b) => (a.m.startTimeMs ?? Infinity) - (b.m.startTimeMs ?? Infinity) || a.i - b.i);
  const out = new Array<Binding>(mentions.length);
  let prev: PreviousMention | null = null; // the last onset group strictly before the one being bound
  let group: PreviousMention | null = null; // the onset group being bound (mentions sharing one onset see the same prev)
  for (const { m, i } of byOnset) {
    if (m.startTimeMs == null) { out[i] = { mentionId: m.id, status: 'unresolved', alternatives: [], evidenceSeqs: [], reason: 'word time missing for this mention' }; continue; }
    if (samples.length === 0) { out[i] = { mentionId: m.id, status: 'unresolved', alternatives: [], evidenceSeqs: [], reason: `no pointer samples for scene version ${scene.version}` }; continue; }
    const u = m.uncertaintyMs ?? config.defaultUncertaintyMs;
    const t = m.startTimeMs;
    if (group === null || group.onsetMs < t) { prev = group; group = { onsetMs: t, bindings: [] }; }
    out[i] = m.role === 'ENTITY' ? resolveEntity(m, t, u, samples, scene, config, prev) : resolveLocation(m, t, u, samples, config);
    group.bindings.push(out[i]);
  }
  return out;
}
