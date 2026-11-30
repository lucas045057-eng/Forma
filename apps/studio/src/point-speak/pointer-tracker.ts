// Same-page canvas pointer capture (TechStack v1.1 §6.2–6.3). Inside the canvas every sample carries a point, also
// over an element; only `leave` clears it. Element switches, leaving and layout changes are recorded immediately;
// plain moves inside the same target are coalesced per animation frame. Times are event.timeStamp, which shares the
// page's performance.now() origin with the audio clock anchors.
import type { PointerSample, ScenePoint } from '@spatial/shared/deixis';

export interface PointerObservation {
  timeMs: number;
  /** null = outside the canvas. */
  point: ScenePoint | null;
  elementId: string | null;
}

/** Pure history: assigns seq/kind, enforces the point constraint, keeps a bounded window. */
export class PointerHistory {
  private samples: PointerSample[] = [];
  private seq = 0;
  private last: { inside: boolean; elementId: string | null } = { inside: false, elementId: null };

  constructor(private readonly windowMs = 30_000) {}

  /** Records an observation; returns the stored sample (or null for a redundant leave while already outside). */
  observe(o: PointerObservation, sceneVersion: number, layout = false): PointerSample | null {
    const inside = o.point !== null;
    if (!inside && !this.last.inside && !layout) return null;
    const kind: PointerSample['kind'] = layout ? 'layout' : !inside ? 'leave' : (!this.last.inside || o.elementId !== this.last.elementId) ? 'enter' : 'move';
    const sample: PointerSample = {
      seq: ++this.seq, timeMs: o.timeMs, sceneVersion, kind,
      point: inside ? { x: o.point!.x, y: o.point!.y } : null,
      elementId: inside ? o.elementId : null,
    };
    // Event timestamps can arrive marginally out of order across event types; never let time run backwards.
    const prev = this.samples[this.samples.length - 1];
    if (prev && sample.timeMs < prev.timeMs) sample.timeMs = prev.timeMs;
    this.samples.push(sample);
    this.last = { inside, elementId: sample.elementId };
    this.trim(sample.timeMs);
    return sample;
  }

  private trim(now: number): void {
    // Keep the newest sample that is older than the window so the state at the window start stays known.
    let cut = 0;
    while (cut + 1 < this.samples.length && this.samples[cut + 1].timeMs < now - this.windowMs) cut++;
    if (cut > 0) this.samples.splice(0, cut);
  }

  /** Samples overlapping [fromMs, toMs], including the one in effect at fromMs. */
  between(fromMs: number, toMs: number): PointerSample[] {
    let start = 0;
    for (let i = 0; i < this.samples.length; i++) if (this.samples[i].timeMs <= fromMs) start = i;
    return this.samples.slice(start).filter(s => s.timeMs <= toMs);
  }

  all(): PointerSample[] { return this.samples.slice(); }

  clear(): void { this.samples = []; this.last = { inside: false, elementId: null }; }
}

export interface TrackerOptions {
  history: PointerHistory;
  sceneVersion: () => number;
  /** Optional hover feedback (light highlight). */
  onHover?: (elementId: string | null) => void;
}

/** Wires a canvas container to a PointerHistory. Returns a disposer. */
export function attachPointerTracker(container: HTMLElement, options: TrackerOptions): () => void {
  let pending: PointerObservation | null = null;
  let frame = 0;
  let hovered: string | null = null;
  const toObservation = (e: PointerEvent): PointerObservation => {
    const rect = container.getBoundingClientRect();
    const x = e.clientX - rect.left + container.scrollLeft;
    const y = e.clientY - rect.top + container.scrollTop;
    const target = e.target instanceof Element ? e.target.closest('[data-el-id]') : null;
    const elementId = target && container.contains(target) ? target.getAttribute('data-el-id') : null;
    return { timeMs: e.timeStamp, point: { x, y }, elementId };
  };
  const flush = () => {
    frame = 0;
    if (pending) { options.history.observe(pending, options.sceneVersion()); pending = null; }
  };
  const record = (o: PointerObservation, immediate: boolean) => {
    if (o.elementId !== hovered) { hovered = o.elementId; options.onHover?.(hovered); }
    if (!immediate) {
      pending = o;
      if (!frame) frame = requestAnimationFrame(flush);
      return;
    }
    // A switch is recorded at once; the coalesced move before it must be written first to keep order.
    if (frame) { cancelAnimationFrame(frame); flush(); }
    options.history.observe(o, options.sceneVersion());
  };
  let lastTarget: string | null | undefined;
  const move = (e: PointerEvent) => {
    const o = toObservation(e);
    const switched = o.elementId !== lastTarget;
    lastTarget = o.elementId;
    record(o, switched);
  };
  const leave = (e: PointerEvent) => {
    lastTarget = undefined;
    record({ timeMs: e.timeStamp, point: null, elementId: null }, true);
  };
  const resize = new ResizeObserver(() => {
    const last = options.history.all().pop();
    if (frame) { cancelAnimationFrame(frame); flush(); }
    options.history.observe({ timeMs: performance.now(), point: last?.point ?? null, elementId: last?.elementId ?? null }, options.sceneVersion(), true);
  });
  container.addEventListener('pointermove', move);
  container.addEventListener('pointerdown', move);
  container.addEventListener('pointerleave', leave);
  resize.observe(container);
  return () => {
    container.removeEventListener('pointermove', move);
    container.removeEventListener('pointerdown', move);
    container.removeEventListener('pointerleave', leave);
    resize.disconnect();
    if (frame) cancelAnimationFrame(frame);
  };
}
