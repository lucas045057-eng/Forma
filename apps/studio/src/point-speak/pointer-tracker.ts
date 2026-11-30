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
  /** Observations that arrived with an event time older than the newest recorded sample (dropped, never rewritten). */
  droppedOutOfOrder = 0;

  constructor(private readonly windowMs = 30_000) {}

  /**
   * Records an observation; returns the stored sample, or null when it is a redundant leave or arrived out of order.
   * An out-of-order event is dropped rather than re-timed: re-timing it would let an older hit overwrite a newer one.
   */
  /** Counts an event dropped before reaching the history (e.g. older than a pending coalesced move). */
  noteDroppedOutOfOrder(): void { this.droppedOutOfOrder += 1; }

  observe(o: PointerObservation, sceneVersion: number, layout = false): PointerSample | null {
    const inside = o.point !== null;
    const newest = this.samples[this.samples.length - 1];
    if (newest && o.timeMs < newest.timeMs) { this.droppedOutOfOrder += 1; return null; }
    if (!inside && !this.last.inside && !layout) return null;
    const kind: PointerSample['kind'] = layout ? 'layout' : !inside ? 'leave' : (!this.last.inside || o.elementId !== this.last.elementId) ? 'enter' : 'move';
    const sample: PointerSample = {
      seq: ++this.seq, timeMs: o.timeMs, sceneVersion, kind,
      point: inside ? { x: o.point!.x, y: o.point!.y } : null,
      elementId: inside ? o.elementId : null,
    };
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

/**
 * Ordering logic between DOM events and the history, independent of the DOM so it can be tested. Plain moves on the
 * same target are coalesced (the caller flushes once per animation frame); switches, leaving and layout changes
 * first flush the pending move and are then recorded at once. Each observation keeps the scene version that was
 * current when its event happened, not when it was flushed.
 */
export class PointerRecorder {
  private pending: { o: PointerObservation; version: number } | null = null;
  private lastTarget: string | null | undefined;

  constructor(private readonly history: PointerHistory) {}

  /** Returns true when a coalesced move is now pending and the caller should schedule `flush`. */
  pointer(o: PointerObservation, version: number): boolean {
    // An event older than the coalesced move it would replace is stale: drop it rather than move the pointer back.
    if (this.pending && o.timeMs < this.pending.o.timeMs) { this.history.noteDroppedOutOfOrder(); return false; }
    const switched = o.elementId !== this.lastTarget;
    this.lastTarget = o.elementId;
    if (!switched) {
      const scheduled = this.pending !== null;
      this.pending = { o, version };
      return !scheduled;
    }
    this.flush();
    this.history.observe(o, version);
    return false;
  }

  leave(timeMs: number, version: number): void {
    this.flush();
    this.lastTarget = undefined;
    this.history.observe({ timeMs, point: null, elementId: null }, version);
  }

  /**
   * Layout changed. `locate` reports where the unmoved pointer is now, after the reflow: its new canvas position and
   * the element under it (the canvas may have moved or resized, so the old canvas point is not reused). null means
   * the pointer is outside the canvas.
   */
  layout(timeMs: number, version: number, locate: () => { point: { x: number; y: number }; elementId: string | null } | null): void {
    this.flush();
    const here = locate();
    this.lastTarget = here ? here.elementId : undefined;
    this.history.observe({ timeMs, point: here?.point ?? null, elementId: here?.elementId ?? null }, version, true);
  }

  flush(): void {
    if (!this.pending) return;
    const { o, version } = this.pending;
    this.pending = null;
    this.history.observe(o, version);
  }
}

export interface TrackerOptions {
  history: PointerHistory;
  sceneVersion: () => number;
  /** Optional hover feedback (light highlight). */
  onHover?: (elementId: string | null) => void;
}

export interface PointerTrackerHandle {
  /** Re-sample the unmoved pointer now (call after the app changes the scene or anything that may move the canvas). */
  relayout(): void;
  dispose(): void;
}

/**
 * Wires a canvas container to a PointerHistory.
 * The pointer's viewport position is followed across the whole page, so layout changes are handled even when the
 * pointer does not move: a canvas that moves away from, or back under, a stationary pointer (the browser may fire
 * no pointer event at all), a canvas that only shifts (e.g. a panel opening above it), or a scene edit under it.
 * While the pointer is on the page, a per-frame watcher compares the canvas rectangle and the scene version and
 * re-samples on change; container/window resize, any scroll (captured once at the window) and `relayout()` do too.
 * Outside the canvas nothing is recorded once the history already says "outside".
 */
export function attachPointerTracker(container: HTMLElement, options: TrackerOptions): PointerTrackerHandle {
  const elementAt = (target: Element | null) => {
    const hit = target?.closest('[data-el-id]') ?? null;
    return hit && container.contains(hit) ? hit.getAttribute('data-el-id') : null;
  };
  const recorder = new PointerRecorder(options.history);
  // Last viewport position of the pointer anywhere on the page (null once it has left the document).
  let pagePointer: { x: number; y: number } | null = null;
  // Whether the newest recorded sample places the pointer inside the canvas.
  let inside = false;
  let hovered: string | null = null;
  const setHover = (id: string | null) => { if (id !== hovered) { hovered = id; options.onHover?.(id); } };
  const toCanvas = (x: number, y: number, rect: DOMRect) => ({ x: x - rect.left + container.scrollLeft, y: y - rect.top + container.scrollTop });
  const locateAt = (x: number, y: number) => {
    const rect = container.getBoundingClientRect();
    if (x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) return null;
    const topHit = document.elementFromPoint(x, y);
    if (!topHit || !container.contains(topHit)) return null;
    return { point: toCanvas(x, y, rect), elementId: elementAt(topHit) };
  };
  const locate = () => (pagePointer ? locateAt(pagePointer.x, pagePointer.y) : null);
  let observed = { key: '', version: options.sceneVersion() };
  const rectKey = () => { const r = container.getBoundingClientRect(); return `${r.left},${r.top},${r.width},${r.height},${container.scrollLeft},${container.scrollTop}`; };
  const relayout = () => {
    observed = { key: rectKey(), version: options.sceneVersion() };
    const here = locate();
    setHover(here?.elementId ?? null);
    if (!here && !inside) return;
    recorder.layout(performance.now(), observed.version, () => here);
    inside = here !== null;
  };
  let flushFrame = 0;
  const flush = () => { flushFrame = 0; recorder.flush(); };
  let watchFrame = 0;
  const watch = () => {
    watchFrame = 0;
    if (!pagePointer) return;
    if (rectKey() !== observed.key || options.sceneVersion() !== observed.version) relayout();
    watchFrame = requestAnimationFrame(watch);
  };
  const startWatch = () => { if (!watchFrame) { observed.key ||= rectKey(); watchFrame = requestAnimationFrame(watch); } };
  const record = (e: PointerEvent, elementId: string | null) => {
    const rect = container.getBoundingClientRect();
    setHover(elementId);
    pagePointer = { x: e.clientX, y: e.clientY };
    observed = { key: rectKey(), version: options.sceneVersion() };
    inside = true;
    if (recorder.pointer({ timeMs: e.timeStamp, point: toCanvas(e.clientX, e.clientY, rect), elementId }, observed.version) && !flushFrame) flushFrame = requestAnimationFrame(flush);
    startWatch();
  };
  const move = (e: PointerEvent) => record(e, elementAt(e.target instanceof Element ? e.target : null));
  // pointerenter targets the container itself: verify unclipped hit inside the container before recording.
  const enter = (e: PointerEvent) => { const here = locateAt(e.clientX, e.clientY); if (here) record(e, here.elementId); };
  const leave = (e: PointerEvent) => {
    setHover(null);
    inside = false;
    recorder.leave(e.timeStamp, options.sceneVersion());
  };
  const pageMove = (e: PointerEvent) => { pagePointer = { x: e.clientX, y: e.clientY }; startWatch(); };
  const pageLeave = () => { pagePointer = null; };
  const onLayout = () => relayout();
  const resize = new ResizeObserver(onLayout);
  container.addEventListener('pointermove', move);
  container.addEventListener('pointerdown', move);
  container.addEventListener('pointerenter', enter);
  container.addEventListener('pointerleave', leave);
  window.addEventListener('pointermove', pageMove, { passive: true, capture: true });
  document.documentElement.addEventListener('pointerleave', pageLeave);
  window.addEventListener('resize', onLayout);
  window.addEventListener('scroll', onLayout, { passive: true, capture: true });
  resize.observe(container);
  return {
    relayout,
    dispose() {
      container.removeEventListener('pointermove', move);
      container.removeEventListener('pointerdown', move);
      container.removeEventListener('pointerenter', enter);
      container.removeEventListener('pointerleave', leave);
      window.removeEventListener('pointermove', pageMove, { capture: true });
      document.documentElement.removeEventListener('pointerleave', pageLeave);
      window.removeEventListener('resize', onLayout);
      window.removeEventListener('scroll', onLayout, { capture: true });
      resize.disconnect();
      if (flushFrame) cancelAnimationFrame(flushFrame);
      if (watchFrame) cancelAnimationFrame(watchFrame);
      pagePointer = null;
    },
  };
}
