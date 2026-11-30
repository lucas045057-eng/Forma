// AudioContext frame → page performance.now() mapping (TechStack v1.1 §5.2). Anchors pair a frame read from
// AudioContext.currentTime with the midpoint of performance.now() sampled just before and after; a least-squares
// line is fitted inside one continuous running epoch. Capture/DSP latency is NOT measured here: captureOffsetMs
// stays null and the status stays `estimated`.
import type { AudioClockMap } from '@spatial/shared/deixis';

export interface ClockAnchor {
  /** AudioContext frame (currentTime × sampleRate). */
  frame: number;
  /** Midpoint of performance.now() read before and after currentTime. */
  pageTimeMs: number;
  /** after − before: how long the paired read took. */
  spanMs: number;
}

export interface ClockFit extends AudioClockMap {
  anchors: number;
  maxResidualMs: number | null;
}

/**
 * Fits frame → ms. With one anchor the nominal slope 1000/sampleRate is used. The mapping uncertainty combines the
 * worst fit residual, half the widest anchor span and the currentTime render-quantum granularity (128 frames).
 */
export function fitClockMap(anchors: readonly ClockAnchor[], sampleRate: number, epochId: string): ClockFit {
  const quantumMs = (128 / sampleRate) * 1000;
  const method = `least-squares(currentTime↔performance.now midpoint), quantum ${quantumMs.toFixed(2)} ms`;
  if (anchors.length === 0) {
    return { epochId, slopeMsPerFrame: 1000 / sampleRate, offsetMs: 0, mappingUncertaintyMs: null, captureOffsetMs: null, captureUncertaintyMs: null, method, status: 'invalid', anchors: 0, maxResidualMs: null };
  }
  const nominal = 1000 / sampleRate;
  let slope = nominal;
  let offset: number;
  if (anchors.length === 1) {
    offset = anchors[0].pageTimeMs - anchors[0].frame * slope;
  } else {
    const n = anchors.length;
    const mx = anchors.reduce((s, a) => s + a.frame, 0) / n;
    const my = anchors.reduce((s, a) => s + a.pageTimeMs, 0) / n;
    let sxx = 0, sxy = 0;
    for (const a of anchors) { sxx += (a.frame - mx) ** 2; sxy += (a.frame - mx) * (a.pageTimeMs - my); }
    // Anchors spread over less than ~50 ms cannot estimate drift reliably: keep the nominal slope.
    if (sxx > 0 && (anchors[n - 1].frame - anchors[0].frame) * nominal >= 50) slope = sxy / sxx;
    offset = my - slope * mx;
  }
  const maxResidual = Math.max(...anchors.map(a => Math.abs(a.pageTimeMs - (a.frame * slope + offset))));
  const maxHalfSpan = Math.max(...anchors.map(a => a.spanMs / 2));
  return {
    epochId, slopeMsPerFrame: slope, offsetMs: offset,
    mappingUncertaintyMs: maxResidual + maxHalfSpan + quantumMs,
    captureOffsetMs: null, captureUncertaintyMs: null,
    method, status: 'estimated', anchors: anchors.length, maxResidualMs: maxResidual,
  };
}

/**
 * Keeps anchors for the current epoch. It never changes epoch on its own: a rewinding audio clock is reported to the
 * caller (CapturePipeline), which owns every epoch change so the coordinator always learns about it.
 */
export class ClockMapper {
  private anchors: ClockAnchor[] = [];
  private epochCounter = 0;
  epochId: string;

  constructor(readonly sampleRate: number, private readonly maxAnchors = 64, private readonly prefix = 'epoch') {
    this.epochId = `${prefix}-0`;
  }

  /** Read both clocks back to back. `readFrameTime` returns AudioContext.currentTime (s); `now` is performance.now. */
  read(readFrameTime: () => number, now: () => number): ClockAnchor {
    const before = now();
    const seconds = readFrameTime();
    const after = now();
    return { frame: Math.round(seconds * this.sampleRate), pageTimeMs: (before + after) / 2, spanMs: after - before };
  }

  /** Adds an anchor to the current epoch, or reports `rewind` (nothing added) when the audio clock went backwards. */
  add(anchor: ClockAnchor): 'ok' | 'rewind' {
    const last = this.anchors[this.anchors.length - 1];
    if (last && anchor.frame < last.frame) return 'rewind';
    this.anchors.push(anchor);
    if (this.anchors.length > this.maxAnchors) this.anchors.shift();
    return 'ok';
  }

  invalidate(): string {
    this.anchors = [];
    this.epochCounter += 1;
    this.epochId = `${this.prefix}-${this.epochCounter}`;
    return this.epochId;
  }

  current(): ClockFit {
    return fitClockMap(this.anchors, this.sampleRate, this.epochId);
  }
}

export const frameToPageTimeMs = (map: AudioClockMap, frame: number) => frame * map.slopeMsPerFrame + map.offsetMs;
