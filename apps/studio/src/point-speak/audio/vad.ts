// Energy VAD on 10 ms frames with an adaptive noise floor. It only finds utterance boundaries (TechStack §5.3);
// word times always come from the timing provider. Silence 1000 ms seals by default (live trials: 600 ms and a
// −50 dBFS floor cut real laptop-mic speech after 「这个改」, whose soft syllables sat at −51 ~ −55 dBFS); a manual
// "说完"/Enter seal and the 12 s maximum are handled by the turn coordinator, which guarantees a turn seals only once.
//
// Steady-tone gate (live trial turn-34: an air-conditioner outdoor unit): bursts of a −35 ~ −45 dBFS hum whose pitch
// stayed at 242–254 Hz (periodicity 0.97–0.99) for seconds started a turn on every burst and kept a finished one
// from sealing. Speech never holds one pitch: consonants are aperiodic and Mandarin tones move the pitch. A voiced
// run only counts as speech once it shows that variation; a run that stays one steady tone is treated as silence.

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
   * The seeded floor never exceeds this. −62 keeps the start threshold (seed + marginDb = −54 dBFS) below soft −52 dBFS
   * speech that fills the whole window, yet above a steady −57 dBFS hum.
   */
  maxSeedNoiseDb: number;
  /** Ignore voiced runs that stay one steady periodic tone (machine hum); see the header. */
  steadyToneGate: boolean;
}

export const DEFAULT_VAD_CONFIG: Omit<VadConfig, 'sampleRate'> = {
  frameMs: 10, silenceMs: 1000, minSpeechMs: 120, minLevelDb: -60, marginDb: 8, initialNoiseDb: -68, calibrationMs: 300, maxSeedNoiseDb: -62,
  steadyToneGate: true,
};
/** Low percentile of the calibration frames used as the seeded noise floor. */
const SEED_PERCENTILE = 0.2;

// Steady-tone gate. Pitch is estimated on a ~8 kHz decimated copy over the trailing 40 ms (50–400 Hz).
const PITCH_RATE_HZ = 8000;
const PITCH_WINDOW_MS = 40;
const PITCH_MIN_HZ = 50;
const PITCH_MAX_HZ = 400;
/** A frame is "tonal" when its normalized autocorrelation peak reaches this; its pitch is then compared. */
const TONAL_PERIODICITY = 0.9;
/**
 * Pitch wander a steady tone stays within, relative to the run's running pitch. The turn-34 hum wandered 240–255 Hz;
 * on a tone with harmonics the estimator may also lock onto a related period (×2, ×3/2, ÷3 …), folded back first.
 * Speech moves gradually, so it leaves the ×1 band (evidence) long before it could reach another ratio.
 */
const STEADY_PITCH_OCTAVES = Math.log2(1.06);
const HARMONIC_FOLDS = [1, 2, 3, 4, 1 / 2, 1 / 3, 1 / 4, 3 / 2, 2 / 3, 4 / 3, 3 / 4];
/** Smoothing of the run's pitch (log domain) while it stays steady. */
const PITCH_EMA = 0.25;
/**
 * Speech is active once this many evidence frames fall within the evidence window, and stays active for the hold
 * after the last time that held. Windowed, not per run: a continuous hum keeps one voiced run going for minutes,
 * and evidence left by a command must not make the hum after it count as speech.
 */
const SPEECH_EVIDENCE_FRAMES = 3;
const EVIDENCE_WINDOW_MS = 300;
/** Covers a steady vowel (e.g. a level first tone) inside speech; a hum after the command adds at most this. */
const SPEECH_HOLD_MS = 300;
/** Speech that starts inside an ongoing hum run starts this long before its first evidence frame. */
const SPEECH_LEAD_MS = 50;
/**
 * A clearly aperiodic frame (consonant-like) is evidence only when it is also this far above the voiced threshold.
 * Frames between the two periodicity limits — a hum's onset and low-SNR edges — are no evidence either way. Pitch
 * movement counts at any level, so soft speech still starts.
 */
const APERIODIC_PERIODICITY = 0.6;
const APERIODIC_EVIDENCE_DB = 6;

export type VadEvent =
  | { type: 'speech-start'; frame: number }
  | { type: 'speech-end'; frame: number; lastVoicedFrame: number };

/** Periodicity (0–1) and pitch of one frame, or null when not analysed (too quiet or not enough history): no evidence. */
type Pitch = { periodicity: number; hz: number } | null;
interface Frame { db: number; frame: number; pitch: Pitch }

/** `hz` mapped onto `refHz`'s scale through a 1–4× harmonic/subharmonic, or null when it is not within the wander. */
function foldToward(hz: number, refHz: number): number | null {
  for (const k of HARMONIC_FOLDS) {
    const candidate = hz * k;
    if (Math.abs(Math.log2(candidate / refHz)) <= STEADY_PITCH_OCTAVES) return candidate;
  }
  return null;
}

export class EnergyVad {
  private readonly frameLen: number;
  private pending = new Float32Array(0);
  private pendingStart = 0;
  private noiseDb: number;
  /** Frames held until the noise floor is seeded (null once calibrated or when calibration is off). */
  private calibration: Frame[] | null;
  private inSpeech = false;
  private voicedRun = 0;
  private candidateStart = 0;
  private lastVoicedEnd = 0;
  private silentFrames = 0;
  // Steady-tone gate: running pitch of the current voiced run, recent evidence frames, and the speech hold.
  private runPitchHz: number | null = null;
  private evidence: number[] = [];
  private activeUntil = -Infinity;
  // Decimated history for pitch analysis.
  private readonly decimation: number;
  private readonly pitchRate: number;
  private readonly history: Float32Array;
  private historyWritten = 0;
  private decimAcc = 0;
  private decimCount = 0;
  private readonly window: Float32Array;

  constructor(private readonly config: VadConfig) {
    this.frameLen = Math.max(1, Math.round((config.sampleRate * config.frameMs) / 1000));
    this.noiseDb = config.initialNoiseDb;
    this.calibration = config.calibrationMs > 0 ? [] : null;
    this.decimation = Math.max(1, Math.round(config.sampleRate / PITCH_RATE_HZ));
    this.pitchRate = config.sampleRate / this.decimation;
    this.window = new Float32Array(Math.round((this.pitchRate * PITCH_WINDOW_MS) / 1000));
    this.history = new Float32Array(this.window.length);
  }

  get speaking(): boolean { return this.inSpeech; }
  /** True while the first frames are held to seed the noise floor (no speech-start can be reported yet). */
  get calibrating(): boolean { return this.calibration !== null; }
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
      for (let j = i; j < i + this.frameLen; j++) {
        energy += buf[j] * buf[j];
        this.decimate(buf[j]);
      }
      const db = 10 * Math.log10(energy / this.frameLen + 1e-12);
      // Pitch only matters for frames that can be voiced at all.
      const pitch = this.config.steadyToneGate && db >= this.config.minLevelDb ? this.estimatePitch() : null;
      events.push(...this.feed({ db, frame: base + i, pitch }));
    }
    this.pending = buf.slice(i);
    this.pendingStart = base + i;
    return events;
  }

  /**
   * A steady hum just above minLevelDb at startup would otherwise count as speech, and the floor only creeps up
   * +0.002 dB per voiced frame, so a turn could hit the 12 s limit before ever sealing. Seed the floor first.
   */
  private feed(f: Frame): VadEvent[] {
    if (!this.calibration) return this.step(f);
    this.calibration.push(f);
    if (this.calibration.length < Math.ceil(this.config.calibrationMs / this.config.frameMs)) return [];
    const sorted = this.calibration.map(c => c.db).sort((a, b) => a - b);
    this.noiseDb = Math.min(sorted[Math.floor((sorted.length - 1) * SEED_PERCENTILE)], this.config.maxSeedNoiseDb);
    const held = this.calibration;
    this.calibration = null;
    return held.flatMap(c => this.step(c));
  }

  private ms(millis: number): number { return (millis * this.config.sampleRate) / 1000; }

  /** True when this voiced frame belongs to speech-like sound (always true with the gate off); see the header. */
  private isSpeechLike(f: Frame, thresholdDb: number): boolean {
    if (!this.config.steadyToneGate) return true;
    const p = f.pitch;
    let evidence = false;
    if (!p) evidence = false;
    else if (p.periodicity < TONAL_PERIODICITY) {
      evidence = p.periodicity < APERIODIC_PERIODICITY && f.db >= thresholdDb + APERIODIC_EVIDENCE_DB;
    } else if (this.runPitchHz === null) this.runPitchHz = p.hz;
    else {
      const folded = foldToward(p.hz, this.runPitchHz);
      if (folded === null) { evidence = true; this.runPitchHz = p.hz; } // pitch moved: re-anchor
      else this.runPitchHz = 2 ** ((1 - PITCH_EMA) * Math.log2(this.runPitchHz) + PITCH_EMA * Math.log2(folded));
    }
    const windowStart = f.frame - this.ms(EVIDENCE_WINDOW_MS);
    while (this.evidence.length > 0 && this.evidence[0] < windowStart) this.evidence.shift();
    if (evidence) {
      this.evidence.push(f.frame);
      // The hold runs from the latest evidence frame, so nothing counts as speech > SPEECH_HOLD_MS after it.
      if (this.evidence.length >= SPEECH_EVIDENCE_FRAMES) this.activeUntil = f.frame + this.ms(SPEECH_HOLD_MS);
    }
    return f.frame <= this.activeUntil;
  }

  /** Where speech starts: the voiced run's first frame, unless the run began as a hum before the first evidence. */
  private speechStartFrame(): number {
    if (!this.config.steadyToneGate || this.evidence.length === 0) return this.candidateStart;
    return Math.max(this.candidateStart, Math.round(this.evidence[0] - this.ms(SPEECH_LEAD_MS)));
  }

  private step(f: Frame): VadEvent[] {
    const { db, frame } = f;
    const thresholdDb = Math.max(this.config.minLevelDb, this.noiseDb + this.config.marginDb);
    const voiced = db >= thresholdDb;
    // Noise floor: follow quiet frames quickly, loud frames only very slowly.
    if (!voiced) this.noiseDb += (db - this.noiseDb) * 0.05;
    else this.noiseDb += 0.002;
    const speechLike = voiced && this.isSpeechLike(f, thresholdDb);
    if (!voiced) this.runPitchHz = null;
    const minSpeechFrames = Math.ceil(this.config.minSpeechMs / this.config.frameMs);
    const silenceFrames = Math.ceil(this.config.silenceMs / this.config.frameMs);
    if (!this.inSpeech) {
      if (voiced) {
        if (this.voicedRun === 0) this.candidateStart = frame;
        this.voicedRun += 1;
        // A steady tone keeps extending the run without ever starting.
        if (this.voicedRun >= minSpeechFrames && speechLike) {
          this.inSpeech = true; this.silentFrames = 0; this.lastVoicedEnd = frame + this.frameLen;
          return [{ type: 'speech-start', frame: this.speechStartFrame() }];
        }
      } else this.voicedRun = 0;
      return [];
    }
    // In speech, a steady-tone run counts as silence, so a hum after the command cannot hold the turn open.
    if (speechLike) { this.silentFrames = 0; this.lastVoicedEnd = frame + this.frameLen; return []; }
    this.silentFrames += 1;
    if (this.silentFrames >= silenceFrames) {
      this.inSpeech = false; this.voicedRun = 0;
      return [{ type: 'speech-end', frame: frame + this.frameLen, lastVoicedFrame: this.lastVoicedEnd }];
    }
    return [];
  }

  private decimate(sample: number): void {
    this.decimAcc += sample;
    if (++this.decimCount < this.decimation) return;
    this.history[this.historyWritten % this.history.length] = this.decimAcc / this.decimation;
    this.historyWritten += 1;
    this.decimAcc = 0; this.decimCount = 0;
  }

  /** Normalized autocorrelation pitch over the trailing window; the shortest lag near the best peak wins. */
  private estimatePitch(): Pitch {
    const n = this.window.length;
    if (this.historyWritten < n) return null;
    let mean = 0;
    for (let k = 0; k < n; k++) {
      const v = this.history[(this.historyWritten - n + k) % n];
      this.window[k] = v; mean += v;
    }
    mean /= n;
    for (let k = 0; k < n; k++) this.window[k] -= mean;
    const x = this.window;
    const minLag = Math.max(2, Math.floor(this.pitchRate / PITCH_MAX_HZ));
    const maxLag = Math.min(Math.ceil(this.pitchRate / PITCH_MIN_HZ), n >> 1);
    const r = new Float32Array(maxLag + 2);
    let best = 0;
    for (let lag = minLag; lag <= maxLag + 1; lag++) {
      let num = 0, e1 = 0, e2 = 0;
      for (let k = 0; k + lag < n; k++) { num += x[k] * x[k + lag]; e1 += x[k] * x[k]; e2 += x[k + lag] * x[k + lag]; }
      r[lag] = e1 > 0 && e2 > 0 ? num / Math.sqrt(e1 * e2) : 0;
      if (lag <= maxLag && r[lag] > best) best = r[lag];
    }
    if (best <= 0) return { periodicity: 0, hz: 0 };
    let lag = minLag;
    while (lag < maxLag && !(r[lag] >= best - 0.03 && r[lag] >= r[lag - 1] && r[lag] >= r[lag + 1])) lag++;
    // Parabolic interpolation around the chosen peak, for sub-sample pitch resolution.
    const a = r[lag - 1], b = r[lag], c = r[lag + 1];
    const denom = a - 2 * b + c;
    const shift = denom < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / denom)) : 0;
    return { periodicity: b, hz: this.pitchRate / (lag + shift) };
  }

  reset(): void {
    this.pending = new Float32Array(0);
    this.inSpeech = false; this.voicedRun = 0; this.silentFrames = 0;
    this.runPitchHz = null; this.evidence = []; this.activeUntil = -Infinity;
  }
}
