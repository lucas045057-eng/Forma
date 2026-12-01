// Energy VAD on 10 ms frames with an adaptive noise floor. It only finds utterance boundaries (TechStack §5.3);
// word times always come from the timing provider. Silence 1000 ms seals by default (live trials: 600 ms and a
// −50 dBFS floor cut real laptop-mic speech after 「这个改」, whose soft syllables sat at −51 ~ −55 dBFS); a manual
// "说完"/Enter seal and the 12 s maximum are handled by the turn coordinator, which guarantees a turn seals only once.

export interface VadConfig {
  sampleRate: number;
  frameMs: number;
  /** Silence that ends an utterance. */
  silenceMs: number;
  /** Voiced time required before an utterance counts as started. */
  minSpeechMs: number;
  /** Absolute floor for "voiced" (dBFS). */
  minLevelDb: number;
  /** Voiced when the frame is this many dB above the noise floor. */
  marginDb: number;
  /** Starting noise-floor estimate (dBFS) before any quiet frame has been seen. */
  initialNoiseDb: number;
}

export const DEFAULT_VAD_CONFIG: Omit<VadConfig, 'sampleRate'> = { frameMs: 10, silenceMs: 1000, minSpeechMs: 120, minLevelDb: -60, marginDb: 8, initialNoiseDb: -68 };

export type VadEvent =
  | { type: 'speech-start'; frame: number }
  | { type: 'speech-end'; frame: number; lastVoicedFrame: number };

export class EnergyVad {
  private readonly frameLen: number;
  private pending = new Float32Array(0);
  private pendingStart = 0;
  private noiseDb: number;
  private inSpeech = false;
  private voicedRun = 0;
  private candidateStart = 0;
  private lastVoicedEnd = 0;
  private silentFrames = 0;

  constructor(private readonly config: VadConfig) {
    this.frameLen = Math.max(1, Math.round((config.sampleRate * config.frameMs) / 1000));
    this.noiseDb = config.initialNoiseDb;
  }

  get speaking(): boolean { return this.inSpeech; }
  /** Frame just after the last voiced 10 ms frame of the current/last utterance. */
  get lastVoicedFrame(): number { return this.lastVoicedEnd; }

  /** Feed consecutive blocks (startFrame = absolute frame of block[0]). */
  process(block: Float32Array, startFrame: number): VadEvent[] {
    const events: VadEvent[] = [];
    const contiguous = this.pending.length > 0 && this.pendingStart + this.pending.length === startFrame;
    let buf = block;
    let base = startFrame;
    if (contiguous) {
      buf = new Float32Array(this.pending.length + block.length);
      buf.set(this.pending); buf.set(block, this.pending.length);
      base = this.pendingStart;
    }
    let i = 0;
    for (; i + this.frameLen <= buf.length; i += this.frameLen) {
      let energy = 0;
      for (let j = i; j < i + this.frameLen; j++) energy += buf[j] * buf[j];
      const db = 10 * Math.log10(energy / this.frameLen + 1e-12);
      events.push(...this.step(db, base + i));
    }
    this.pending = buf.slice(i);
    this.pendingStart = base + i;
    return events;
  }

  private step(db: number, frame: number): VadEvent[] {
    const voiced = db >= Math.max(this.config.minLevelDb, this.noiseDb + this.config.marginDb);
    // Noise floor: follow quiet frames quickly, loud frames only very slowly.
    if (!voiced) this.noiseDb += (db - this.noiseDb) * 0.05;
    else this.noiseDb += 0.002;
    const minSpeechFrames = Math.ceil(this.config.minSpeechMs / this.config.frameMs);
    const silenceFrames = Math.ceil(this.config.silenceMs / this.config.frameMs);
    if (!this.inSpeech) {
      if (voiced) {
        if (this.voicedRun === 0) this.candidateStart = frame;
        this.voicedRun += 1;
        if (this.voicedRun >= minSpeechFrames) {
          this.inSpeech = true; this.silentFrames = 0; this.lastVoicedEnd = frame + this.frameLen;
          return [{ type: 'speech-start', frame: this.candidateStart }];
        }
      } else this.voicedRun = 0;
      return [];
    }
    if (voiced) { this.silentFrames = 0; this.lastVoicedEnd = frame + this.frameLen; return []; }
    this.silentFrames += 1;
    if (this.silentFrames >= silenceFrames) {
      this.inSpeech = false; this.voicedRun = 0;
      return [{ type: 'speech-end', frame: frame + this.frameLen, lastVoicedFrame: this.lastVoicedEnd }];
    }
    return [];
  }

  reset(): void {
    this.pending = new Float32Array(0);
    this.inSpeech = false; this.voicedRun = 0; this.silentFrames = 0;
  }
}
