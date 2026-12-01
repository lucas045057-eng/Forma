// Energy VAD on 10 ms frames with an adaptive noise floor and closed-loop no-speech floor elevation.
// It only finds utterance boundaries in auto mode (TechStack §5.3); word times always come from the timing provider.
// WebRTC ANS suppresses stationary hum/fan noise upstream (`agora-transport.ts`), while `raiseNoiseFloor` elevates a
// slowly decaying floor whenever the transcription service confirms a sealed clip contained no speech (`noSpeech`),
// preventing residual bursty room noise from repeatedly hogging the turn slot.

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
  /** Starting noise-floor estimate (dBFS) when no calibration window is used. */
  initialNoiseDb: number;
  /**
   * Calibration at start (a new EnergyVad per capture start / clock epoch): the first frames seed the noise floor
   * from their low percentile, then are replayed, so speech that starts immediately is still detected. 0 disables it.
   */
  calibrationMs: number;
  /**
   * The seeded floor never exceeds this. −62 keeps the initial start threshold (seed + marginDb = −54 dBFS) below soft
   * −52 dBFS speech that fills the whole calibration window, yet above a steady −57 dBFS hum.
   */
  maxSeedNoiseDb: number;
}

export const DEFAULT_VAD_CONFIG: Omit<VadConfig, 'sampleRate'> = {
  frameMs: 10,
  silenceMs: 1000,
  minSpeechMs: 120,
  minLevelDb: -60,
  marginDb: 8,
  initialNoiseDb: -68,
  calibrationMs: 300,
  maxSeedNoiseDb: -62,
};

const SEED_PERCENTILE = 0.2;
/** Ceiling on `learnedFloorDb` so the voiced threshold (`floor + marginDb`) never exceeds −22 dBFS. */
const MAX_LEARNED_FLOOR_DB = -30;
/** Max single-event step-up so one isolated loud bang in a quiet room cannot jump straight to −30 dBFS. */
const MAX_FLOOR_STEP_DB = 12;
const INITIAL_STEP_BASE_DB = -54;
/** Headroom (dB) placed above a confirmed no-speech clip's 95th-percentile frame energy. */
const NO_SPEECH_HEADROOM_DB = 2.5;
/** Gentle drift while bursts continue, plus fast recovery after 3.5 s of continuous quiet below `learnedFloorDb`. */
const LEARNED_DECAY_DB_PER_FRAME = 0.0003;
const QUIET_RECOVERY_MS = 3500;
const QUIET_DECAY_DB_PER_FRAME = 0.2;

export type VadEvent =
  | { type: 'speech-start'; frame: number }
  | { type: 'speech-end'; frame: number; lastVoicedFrame: number };

interface Frame { db: number; frame: number }

/** 95th-percentile 10 ms frame energy (dBFS) of a mono sample slice, or null if shorter than one frame. */
export function measureNoiseP95Db(samples: Float32Array, sampleRate: number, frameMs = 10): number | null {
  const frameLen = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
  const dbs: number[] = [];
  for (let i = 0; i + frameLen <= samples.length; i += frameLen) {
    let energy = 0;
    for (let j = i; j < i + frameLen; j++) energy += samples[j] * samples[j];
    dbs.push(10 * Math.log10(energy / frameLen + 1e-12));
  }
  if (dbs.length === 0) return null;
  dbs.sort((a, b) => a - b);
  return dbs[Math.min(dbs.length - 1, Math.floor((dbs.length - 1) * 0.95))];
}

export class EnergyVad {
  private readonly frameLen: number;
  private pending = new Float32Array(0);
  private pendingStart = 0;
  private noiseDb: number;
  private learnedFloorDb: number;
  private quietBelowFloorFrames = 0;
  /** Frames held until the noise floor is seeded (null once calibrated or when calibration is off). */
  private calibration: Frame[] | null;
  private inSpeech = false;
  private draining = false;
  private voicedRun = 0;
  private candidateStart = 0;
  private lastVoicedEnd = 0;
  private silentFrames = 0;

  constructor(private readonly config: VadConfig) {
    this.frameLen = Math.max(1, Math.round((config.sampleRate * config.frameMs) / 1000));
    this.noiseDb = config.initialNoiseDb;
    this.learnedFloorDb = config.initialNoiseDb;
    this.calibration = config.calibrationMs > 0 ? [] : null;
  }

  get speaking(): boolean { return this.inSpeech; }
  /** True while the first frames are held to seed the noise floor (no speech-start can be reported yet). */
  get calibrating(): boolean { return this.calibration !== null; }
  /** Frame just after the last voiced 10 ms frame of the current/last utterance. */
  get lastVoicedFrame(): number { return this.lastVoicedEnd; }
  /** Current effective noise floor (dBFS), exposed for diagnostics and tests. */
  get currentNoiseDb(): number { return this.noiseDb; }

  /**
   * Elevates the minimum noise floor from a clip that the transcription service proved had no speech, so bursty or
   * elevated room noise does not keep re-triggering turns during quiet gaps between bursts.
   */
  raiseNoiseFloor(noiseP95Db: number): void {
    if (!Number.isFinite(noiseP95Db)) return;
    const rawTarget = noiseP95Db + NO_SPEECH_HEADROOM_DB - this.config.marginDb;
    const stepCap = Math.max(INITIAL_STEP_BASE_DB, this.learnedFloorDb) + MAX_FLOOR_STEP_DB;
    const targetFloor = Math.min(MAX_LEARNED_FLOOR_DB, rawTarget, stepCap);
    if (targetFloor > this.learnedFloorDb) {
      this.learnedFloorDb = targetFloor;
      this.quietBelowFloorFrames = 0;
    }
    if (this.learnedFloorDb > this.noiseDb) this.noiseDb = this.learnedFloorDb;
    this.endUtterance();
  }

  /** Clears open utterance state and any un-replayed calibration frames (on mode switch) while keeping framing and floor. */
  endUtterance(): void {
    this.inSpeech = false;
    this.draining = false;
    this.voicedRun = 0;
    this.silentFrames = 0;
    if (this.calibration) this.calibration = [];
  }

  /** After a >12 s timeout, swallows any remaining voiced tail until 150 ms of unvoiced pause (preserving pause already seen). */
  drainUtterance(): void {
    if (!this.inSpeech || this.silentFrames >= Math.ceil(150 / this.config.frameMs)) { this.endUtterance(); return; }
    this.draining = true;
  }

  /** Completes any pending startup calibration immediately without emitting auto-VAD events (used by manual mode). */
  finishCalibration(): void {
    if (!this.calibration) return;
    if (this.calibration.length > 0) {
      const sorted = this.calibration.map(c => c.db).sort((a, b) => a - b);
      const seeded = Math.min(sorted[Math.floor((sorted.length - 1) * SEED_PERCENTILE)], this.config.maxSeedNoiseDb);
      this.noiseDb = Math.max(this.learnedFloorDb, seeded);
    }
    this.calibration = null;
  }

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
      events.push(...this.feed({ db, frame: base + i }));
    }
    this.pending = buf.slice(i);
    this.pendingStart = base + i;
    return events;
  }

  private feed(f: Frame): VadEvent[] {
    if (!this.calibration) return this.step(f);
    this.calibration.push(f);
    if (this.calibration.length < Math.ceil(this.config.calibrationMs / this.config.frameMs)) return [];
    const sorted = this.calibration.map(c => c.db).sort((a, b) => a - b);
    const seeded = Math.min(sorted[Math.floor((sorted.length - 1) * SEED_PERCENTILE)], this.config.maxSeedNoiseDb);
    this.noiseDb = Math.max(this.learnedFloorDb, seeded);
    const held = this.calibration;
    this.calibration = null;
    return held.flatMap(c => this.step(c));
  }

  private step(f: Frame): VadEvent[] {
    const { db, frame } = f;
    if (this.learnedFloorDb > this.config.initialNoiseDb) {
      if (db >= this.learnedFloorDb) this.quietBelowFloorFrames = 0;
      else this.quietBelowFloorFrames += 1;
      const decay = this.quietBelowFloorFrames >= Math.ceil(QUIET_RECOVERY_MS / this.config.frameMs)
        ? QUIET_DECAY_DB_PER_FRAME
        : LEARNED_DECAY_DB_PER_FRAME;
      this.learnedFloorDb = Math.max(this.config.initialNoiseDb, this.learnedFloorDb - decay);
    } else {
      this.quietBelowFloorFrames = 0;
    }
    const voiced = db >= Math.max(this.config.minLevelDb, this.noiseDb + this.config.marginDb);
    if (!voiced) this.noiseDb = Math.max(this.learnedFloorDb, this.noiseDb + (db - this.noiseDb) * 0.05);
    else this.noiseDb = Math.max(this.learnedFloorDb, this.noiseDb + 0.002);

    const minSpeechFrames = Math.ceil(this.config.minSpeechMs / this.config.frameMs);
    const silenceFrames = Math.ceil(this.config.silenceMs / this.config.frameMs);
    if (this.draining) {
      if (voiced) this.silentFrames = 0;
      else if (++this.silentFrames >= Math.ceil(150 / this.config.frameMs)) this.endUtterance();
      return [];
    }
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
    this.inSpeech = false;
    this.voicedRun = 0;
    this.silentFrames = 0;
  }
}
