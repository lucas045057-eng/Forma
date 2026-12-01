// Pure geometry for the diagnostics 「语音指代 × 指针轨迹」 timeline: mentions (onset ± uncertainty) on the upper
// track, pointer stays on elements A–F on the lower track, and one link per bound mention. It only reads what the
// turn already recorded (alignment mentions, the plan's bindings, the submitted pointer window) and never feeds back
// into binding or the exported trace. Returns null when the turn has nothing time-aligned to draw.
import type { Binding, EditPlan, Mention, PointerSample, ScenePoint } from '@spatial/shared/deixis';

export interface TimelineMention { id: string; text: string; role: Mention['role']; onsetMs: number; uncertaintyMs: number }
export interface TimelineStay { elementId: string; fromMs: number; toMs: number; seqs: number[] }
export interface TimelineLink {
  mentionId: string;
  onsetMs: number;
  /** Where the link lands on the pointer track. */
  atMs: number;
  target: { kind: 'element'; elementId: string } | { kind: 'location' };
  /** true when the pointer was already on the bound target at the onset; false = recovered from cited lookback evidence. */
  atOnset: boolean;
}
export interface TimelineModel { fromMs: number; toMs: number; mentions: TimelineMention[]; stays: TimelineStay[]; links: TimelineLink[]; unbound: string[] }

const PAD_MS = 150;
/** Matches the default bounded-lookback window, so the evidence a lookback hit used is on screen. */
const LOOKBACK_SPAN_MS = 1500;
const TAIL_MAX_MS = 1500;

function stateAt(samples: readonly PointerSample[], t: number): PointerSample | null {
  let found: PointerSample | null = null;
  for (const s of samples) { if (s.timeMs <= t) found = s; else break; }
  return found;
}

/** Uninterrupted stays on an element, clipped to [from, to], with the samples they are made of. Blank space and
 * outside-canvas time are gaps. */
export function pointerStays(samples: readonly PointerSample[], fromMs: number, toMs: number): TimelineStay[] {
  const out: TimelineStay[] = [];
  samples.forEach((s, i) => {
    if (!s.elementId) return;
    const start = Math.max(s.timeMs, fromMs);
    const end = Math.min(i + 1 < samples.length ? samples[i + 1].timeMs : toMs, toMs);
    if (end <= start) return;
    const prev = out[out.length - 1];
    if (prev && prev.elementId === s.elementId && prev.toMs === start) { prev.toMs = end; prev.seqs.push(s.seq); }
    else out.push({ elementId: s.elementId, fromMs: start, toMs: end, seqs: [s.seq] });
  });
  return out;
}

const samePoint = (a: ScenePoint | null | undefined, b: ScenePoint) => !!a && Math.hypot(a.x - b.x, a.y - b.y) < 1;

/**
 * Where a lookback hit's link lands: only on pointer evidence the binding itself cites (evidenceSeqs), preferring the
 * latest evidence at or before the onset, so a link never points at a later return to the same target. null = the
 * evidence is not on screen, and no link is drawn rather than a misleading one.
 */
function evidenceTime(spans: ReadonlyArray<{ fromMs: number; toMs: number }>, onsetMs: number): number | null {
  const before = spans.filter(s => s.fromMs <= onsetMs).sort((a, b) => b.toMs - a.toMs)[0];
  if (before) return Math.min(onsetMs, before.toMs);
  const after = [...spans].sort((a, b) => a.fromMs - b.fromMs)[0];
  return after ? after.fromMs : null;
}

export function buildTimeline(input: {
  mentions: readonly Mention[];
  plan: Pick<EditPlan, 'bindings'> | null;
  pointer: readonly PointerSample[];
  sceneVersion: number;
  window: { from: number; to: number } | null;
}): TimelineModel | null {
  const mentions: TimelineMention[] = input.mentions
    .filter((m): m is Mention & { startTimeMs: number } => m.startTimeMs != null && Number.isFinite(m.startTimeMs))
    .map(m => ({ id: m.id, text: m.text, role: m.role, onsetMs: m.startTimeMs, uncertaintyMs: Math.max(0, m.uncertaintyMs ?? 0) }));
  const samples = input.pointer.filter(s => s.sceneVersion === input.sceneVersion).sort((a, b) => a.timeMs - b.timeMs || a.seq - b.seq);
  if (mentions.length === 0 || samples.length === 0) return null;

  // Show the bounded-lookback span before the first mention (not the whole pointer lead) up to the end of the turn,
  // never past the recorded turn window.
  const firstMs = Math.min(...mentions.map(m => m.onsetMs - m.uncertaintyMs));
  const lastMs = Math.max(...mentions.map(m => m.onsetMs + m.uncertaintyMs));
  const fromMs = Math.max(firstMs - LOOKBACK_SPAN_MS, input.window?.from ?? -Infinity);
  const toMs = input.window ? Math.max(fromMs + 1, Math.min(input.window.to, lastMs + TAIL_MAX_MS)) : lastMs + PAD_MS;
  const stays = pointerStays(samples, fromMs, toMs);

  const bindings = new Map<string, Binding>((input.plan?.bindings ?? []).map(b => [b.mentionId, b]));
  const links: TimelineLink[] = [];
  const unbound: string[] = [];
  for (const m of mentions) {
    const b = bindings.get(m.id);
    if (!b || b.status !== 'resolved') { unbound.push(m.id); continue; }
    const evidence = new Set(b.evidenceSeqs);
    const atOnsetSample = stateAt(samples, m.onsetMs);
    if (b.target.kind === 'location') {
      const point = b.target.point;
      if (samePoint(atOnsetSample?.point, point)) {
        links.push({ mentionId: m.id, onsetMs: m.onsetMs, atMs: m.onsetMs, target: { kind: 'location' }, atOnset: true });
        continue;
      }
      // A location is the cited sample itself: land on its own time, not where the pointer moved on to.
      const spans = samples.flatMap(s => (evidence.has(s.seq) && samePoint(s.point, point) ? [{ fromMs: s.timeMs, toMs: s.timeMs }] : []));
      const atMs = evidenceTime(spans, m.onsetMs);
      if (atMs !== null) links.push({ mentionId: m.id, onsetMs: m.onsetMs, atMs, target: { kind: 'location' }, atOnset: false });
      continue;
    }
    const id = b.target.elementId;
    if (atOnsetSample?.elementId === id) {
      links.push({ mentionId: m.id, onsetMs: m.onsetMs, atMs: m.onsetMs, target: { kind: 'element', elementId: id }, atOnset: true });
      continue;
    }
    const atMs = evidenceTime(stays.filter(s => s.elementId === id && s.seqs.some(q => evidence.has(q))), m.onsetMs);
    if (atMs !== null) links.push({ mentionId: m.id, onsetMs: m.onsetMs, atMs, target: { kind: 'element', elementId: id }, atOnset: false });
  }
  return { fromMs, toMs, mentions, stays, links, unbound };
}
