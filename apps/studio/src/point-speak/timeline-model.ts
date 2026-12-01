// Pure geometry for the diagnostics 「语音指代 × 指针轨迹」 timeline: mentions (onset ± uncertainty) on the upper
// track, pointer stays on elements A–F on the lower track, and one link per bound mention. It only reads what the
// turn already recorded (alignment mentions, the plan's bindings, the submitted pointer window) and never feeds back
// into binding or the exported trace. Returns null when the turn has nothing time-aligned to draw.
import type { Binding, EditPlan, Mention, PointerSample } from '@spatial/shared/deixis';

export interface TimelineMention { id: string; text: string; role: Mention['role']; onsetMs: number; uncertaintyMs: number }
export interface TimelineStay { elementId: string; fromMs: number; toMs: number }
export interface TimelineLink {
  mentionId: string;
  onsetMs: number;
  /** Where the link lands on the pointer track. */
  atMs: number;
  target: { kind: 'element'; elementId: string } | { kind: 'location' };
  /** true when the pointer was already on the bound element at the onset; false = recovered from the lookback. */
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

/** Uninterrupted stays on an element, clipped to [from, to]. Blank space and outside-canvas time are gaps. */
export function pointerStays(samples: readonly PointerSample[], fromMs: number, toMs: number): TimelineStay[] {
  const out: TimelineStay[] = [];
  samples.forEach((s, i) => {
    if (!s.elementId) return;
    const start = Math.max(s.timeMs, fromMs);
    const end = Math.min(i + 1 < samples.length ? samples[i + 1].timeMs : toMs, toMs);
    if (end <= start) return;
    const prev = out[out.length - 1];
    if (prev && prev.elementId === s.elementId && prev.toMs === start) prev.toMs = end;
    else out.push({ elementId: s.elementId, fromMs: start, toMs: end });
  });
  return out;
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

  // Show the bounded-lookback span before the first mention (not the whole pointer lead) up to the end of the turn.
  const firstMs = Math.min(...mentions.map(m => m.onsetMs - m.uncertaintyMs));
  const lastMs = Math.max(...mentions.map(m => m.onsetMs + m.uncertaintyMs));
  const fromMs = Math.max(firstMs - LOOKBACK_SPAN_MS, input.window?.from ?? -Infinity);
  const toMs = Math.max(lastMs + PAD_MS, Math.min(input.window?.to ?? -Infinity, lastMs + TAIL_MAX_MS));
  const stays = pointerStays(samples, fromMs, toMs);

  const bindings = new Map<string, Binding>((input.plan?.bindings ?? []).map(b => [b.mentionId, b]));
  const links: TimelineLink[] = [];
  const unbound: string[] = [];
  for (const m of mentions) {
    const b = bindings.get(m.id);
    if (!b || b.status !== 'resolved') { unbound.push(m.id); continue; }
    if (b.target.kind === 'location') {
      links.push({ mentionId: m.id, onsetMs: m.onsetMs, atMs: m.onsetMs, target: { kind: 'location' }, atOnset: stateAt(samples, m.onsetMs)?.point != null });
      continue;
    }
    const id = b.target.elementId;
    // Land on the stay of the bound element closest to the onset (inside it when the onset hit it directly).
    let atMs = m.onsetMs;
    let best = Infinity;
    for (const s of stays) {
      if (s.elementId !== id) continue;
      const x = Math.min(Math.max(m.onsetMs, s.fromMs), s.toMs);
      if (Math.abs(x - m.onsetMs) < best) { best = Math.abs(x - m.onsetMs); atMs = x; }
    }
    links.push({ mentionId: m.id, onsetMs: m.onsetMs, atMs, target: { kind: 'element', elementId: id }, atOnset: stateAt(samples, m.onsetMs)?.elementId === id });
  }
  return { fromMs, toMs, mentions, stays, links, unbound };
}
