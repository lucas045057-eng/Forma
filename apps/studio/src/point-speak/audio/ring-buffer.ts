// Fixed-capacity mono PCM ring buffer addressed by absolute AudioContext frame numbers (one capture epoch).

export type PushResult = 'ok' | 'discontinuity';

export class PcmRingBuffer {
  readonly capacity: number;
  private readonly data: Float32Array;
  /** Absolute frame of the first sample ever written in this epoch, or null when empty. */
  private firstFrame: number | null = null;
  /** Absolute frame just after the last written sample. */
  private endFrame = 0;

  constructor(readonly sampleRate: number, seconds = 20) {
    this.capacity = Math.ceil(sampleRate * seconds);
    this.data = new Float32Array(this.capacity);
  }

  /**
   * Appends a block that must start exactly where the previous one ended. A gap or overlap is reported as a
   * discontinuity and nothing is written: the caller starts a new clock epoch (TechStack §5.2 step 4).
   */
  push(block: Float32Array, startFrame: number): PushResult {
    if (!Number.isInteger(startFrame) || startFrame < 0) return 'discontinuity';
    if (this.firstFrame !== null && startFrame !== this.endFrame) return 'discontinuity';
    if (this.firstFrame === null) { this.firstFrame = startFrame; this.endFrame = startFrame; }
    // Only the newest `capacity` samples of an oversized block can survive.
    const skip = Math.max(0, block.length - this.capacity);
    for (let i = skip; i < block.length; i++) this.data[(startFrame + i) % this.capacity] = block[i];
    this.endFrame = startFrame + block.length;
    return 'ok';
  }

  /** Oldest frame still held (inclusive). */
  get availableFrom(): number | null {
    return this.firstFrame === null ? null : Math.max(this.firstFrame, this.endFrame - this.capacity);
  }

  /** Frame just after the newest sample. */
  get availableTo(): number | null {
    return this.firstFrame === null ? null : this.endFrame;
  }

  /** Copies [from, to). Returns null if any part was never written or has already been overwritten. */
  read(from: number, to: number): Float32Array | null {
    const start = this.availableFrom;
    if (start === null || from < start || to > this.endFrame || to < from) return null;
    const out = new Float32Array(to - from);
    for (let f = from; f < to; f++) out[f - from] = this.data[f % this.capacity];
    return out;
  }

  reset(): void {
    this.firstFrame = null;
    this.endFrame = 0;
  }
}
