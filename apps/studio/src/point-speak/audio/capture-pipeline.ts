// Ties capture blocks to the ring buffer, VAD and clock epoch (TechStack v1.1 §5.2–5.3). Any frame discontinuity
// starts a new epoch: the ring buffer and VAD are reset and an `epoch-change` event is emitted so the turn
// coordinator cancels a turn whose audio straddles the gap. Used by the trial page and the browser harness.
import { PcmRingBuffer } from './ring-buffer.ts';
import { ClockMapper } from './clock-map.ts';
import { DEFAULT_VAD_CONFIG, EnergyVad, measureNoiseP95Db, type VadConfig, type VadEvent } from './vad.ts';

export type EpochChangeEvent = { type: 'epoch-change'; fromEpochId: string; epochId: string; reason: string; atFrame: number };
export type PipelineEvent = (VadEvent & { epochId: string }) | EpochChangeEvent;
export const isEpochChange = (e: PipelineEvent): e is EpochChangeEvent => e.type === 'epoch-change';

export class CapturePipeline {
  readonly ring: PcmRingBuffer;
  readonly clock: ClockMapper;
  private vad: EnergyVad;
  private readonly vadConfig: VadConfig;
  discontinuities = 0;

  /**
   * `epochPrefix` must be unique per capture session (default: random), so a late event from a stopped session can
   * never match an epoch of the next session even though both AudioContexts count frames from zero.
   */
  constructor(readonly sampleRate: number, options: { bufferSeconds?: number; vad?: Partial<Omit<VadConfig, 'sampleRate'>>; epochPrefix?: string } = {}) {
    this.ring = new PcmRingBuffer(sampleRate, options.bufferSeconds ?? 20);
    this.clock = new ClockMapper(sampleRate, 64, options.epochPrefix ?? `epoch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
    this.vadConfig = { ...DEFAULT_VAD_CONFIG, ...options.vad, sampleRate };
    this.vad = new EnergyVad(this.vadConfig);
  }

  get epochId(): string { return this.clock.epochId; }
  get lastVoicedFrame(): number { return this.vad.lastVoicedFrame; }
  /** The VAD of the current epoch is still seeding its noise floor (speech-start may arrive up to that window late). */
  get calibrating(): boolean { return this.vad.calibrating; }
  get noiseDb(): number { return this.vad.currentNoiseDb; }

  finishCalibration(): void { this.vad.finishCalibration(); }
  endUtterance(): void { this.vad.endUtterance(); }
  drainUtterance(): void { this.vad.drainUtterance(); }

  /** Measures the 95th-percentile 10 ms frame dBFS over `[from, to)` for closed-loop no-speech floor adaptation. */
  measureRangeP95Db(from: number, to: number): number | null {
    const slice = this.read(from, to);
    return slice ? measureNoiseP95Db(slice.samples, this.sampleRate, this.vadConfig.frameMs) : null;
  }

  raiseNoiseFloor(noiseP95Db: number): void {
    this.vad.raiseNoiseFloor(noiseP95Db);
  }

  /** Feeds one capture block. Returns VAD events tagged with the epoch they belong to, plus any epoch change. */
  push(samples: Float32Array, startFrame: number): PipelineEvent[] {
    const events: PipelineEvent[] = [];
    if (this.ring.push(samples, startFrame) === 'discontinuity') {
      this.discontinuities += 1;
      events.push(this.newEpoch(`capture frames jumped to ${startFrame} (expected ${this.ring.availableTo})`, startFrame));
      this.ring.push(samples, startFrame);
    }
    const epochId = this.epochId;
    for (const e of this.vad.process(samples, startFrame)) events.push({ ...e, epochId });
    return events;
  }

  /**
   * Samples the audio clock for the frame→page mapping. A clock that went backwards starts a new epoch through the
   * same path as a frame gap, so the epoch change is always emitted (never changed silently inside the mapper).
   */
  sampleClock(readFrameTime: () => number, now: () => number): EpochChangeEvent | null {
    const anchor = this.clock.read(readFrameTime, now);
    if (this.clock.add(anchor) === 'ok') return null;
    const event = this.newEpoch(`audio clock went back to frame ${anchor.frame}`, anchor.frame);
    this.clock.add(anchor);
    return event;
  }

  /** AudioContext suspended/resumed or the input device changed. */
  invalidate(reason: string, atFrame: number): EpochChangeEvent {
    return this.newEpoch(reason, atFrame);
  }

  private newEpoch(reason: string, atFrame: number): EpochChangeEvent {
    const fromEpochId = this.clock.epochId;
    this.ring.reset();
    this.vad = new EnergyVad(this.vadConfig);
    const epochId = this.clock.invalidate();
    return { type: 'epoch-change', fromEpochId, epochId, reason, atFrame };
  }

  /** Copies [from, to) clipped to what the buffer still holds; reports the clipping instead of hiding it. */
  read(from: number, to: number): { samples: Float32Array; from: number; to: number; clippedStart: boolean; clippedEnd: boolean } | null {
    const available = this.ring.availableFrom, end = this.ring.availableTo;
    if (available === null || end === null) return null;
    const start = Math.max(from, available), stop = Math.min(to, end);
    const samples = stop > start ? this.ring.read(start, stop) : null;
    return samples ? { samples, from: start, to: stop, clippedStart: start > from, clippedEnd: stop < to } : null;
  }
}
