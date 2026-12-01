// Energy VAD on 10 ms frames with an adaptive noise floor. It only finds utterance boundaries (TechStack §5.3);
// word times always come from the timing provider. Silence 1000 ms seals by default (live trials: 600 ms and a
// −50 dBFS floor cut real laptop-mic speech after 「这个改」, whose soft syllables sat at −51 ~ −55 dBFS); a manual
// "说完"/Enter seal and the 12 s maximum are handled by the turn coordinator, which guarantees a turn seals only once.
//
// Sustained-hum gate (live trial turn-34: an air-conditioner outdoor unit): bursts of a −35 ~ −45 dBFS hum whose
// pitch stayed at 242–254 Hz (periodicity 0.97–0.99) started a turn on every burst and kept a finished one from
// sealing. The gate acts only on positive evidence of such a machine tone: one pitch class that dominates the steady
// stretches (≥ 250 ms at one pitch) over the last ~10 s, at least 0.6 s in total, spread over at least 3 separate
// seconds, and also heard below the voiced threshold between bursts for ≥ 0.3 s (speech rarely holds one pitch that
// long, and between phrases there is silence; a hum keeps sounding). Once learned, frames that match that pitch
// are background — they neither start a turn nor keep one open. Everything else, and everything while no hum is
// learned, is exactly the energy VAD: speech never has to "prove" itself (level tones, weak consonants and soft
// speech are found as before). The first seconds of a new hum can still start a turn; the server drops a turn
// without speech silently (see align.ts noSpeechReason).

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
  /** Learn a sustained machine hum and treat frames at its pitch as background; see the header. */
  steadyToneGate: boolean;
}

export const DEFAULT_VAD_CONFIG: Omit<VadConfig, 'sampleRate'> = {
  frameMs: 10, silenceMs: 1000, minSpeechMs: 120, minLevelDb: -60, marginDb: 8, initialNoiseDb: -68, calibrationMs: 300, maxSeedNoiseDb: -62,
  steadyToneGate: true,
};
/** Low percentile of the calibration frames used as the seeded noise floor. */
const SEED_PERCENTILE = 0.2;

// Pitch is estimated on a ~8 kHz decimated copy over the trailing 40 ms (50–400 Hz).
const PITCH_RATE_HZ = 8000;
const PITCH_WINDOW_MS = 40;
const PITCH_MIN_HZ = 50;
const PITCH_MAX_HZ = 400;
/** Frames this periodic feed the hum statistics… */
const LEARN_PERIODICITY = 0.9;
/**
 * …but a class only gains weight from steady stretches: consecutive periodic frames each within ±3 % of the
 * stretch's running pitch, for at least this long. The turn-34 hum wandered slowly over 241–251 Hz but held that
 * for 200–500 ms per burst; a spoken syllable, even a level first tone, rarely holds one pitch that long, so a
 * repeated level-tone command is not learned.
 */
const STEADY_STRETCH_MS = 250;
const STRETCH_OCTAVES = Math.log2(1.03);
/** Pitch classes (pitch modulo one octave, so the estimator's octave errors land in the same class). */
const CLASS_BINS = 24;
/** Exponential memory of the statistics. */
const HUM_MEMORY_S = 10;
/**
 * A hum is learned when one class (±1 bin, ≈ ±4 %) holds at least this much steady-stretch time and this share of
 * all steady-stretch time, seen in at least HUM_MIN_SECONDS_SPREAD of the last HUM_SPREAD_WINDOW one-second buckets
 * (≥ 50 ms each). The turn-34 hum reaches that after about 4 s.
 */
const HUM_MIN_SECONDS = 0.6;
const HUM_DOMINANCE = 0.6;
const HUM_MIN_SECONDS_SPREAD = 3;
const HUM_SPREAD_WINDOW = 10;
const BUCKET_MIN_FRAMES = 5;
/**
 * Review r2: the class must also be heard as background for at least this long within the memory — in frames below
 * the voiced threshold (≥ MATCH periodicity), or past the first BACKGROUND_STRETCH_MS of one unbroken steady
 * stretch. The turn-34 hum kept sounding at −55 ~ −60 dBFS between bursts, and a continuous hum holds its pitch for
 * seconds; repeated speech has real silence between phrases and no syllable holds one pitch for a second, so slow
 * level-tone speech is never learned.
 */
const HUM_MIN_BACKGROUND_SECONDS = 0.3;
const BACKGROUND_STRETCH_MS = 1000;
/** Review r2: a pending pre-speech run expires after this long without a speech frame (hum frames are neutral). */
const PENDING_RUN_MAX_GAP_MS = 200;
/** A frame matches a learned hum when it is at least this periodic and its class (or its ×3 class) is this close. */
const MATCH_PERIODICITY = 0.6;
const MATCH_OCTAVES = Math.log2(1.045);

export type VadEvent =
  | { type: 'speech-start'; frame: number }
  | { type: 'speech-end'; frame: number; lastVoicedFrame: number };

/** Periodicity (0–1) and pitch of one frame, or null when not analysed (too quiet or not enough history). */
type Pitch = { periodicity: number; hz: number } | null;
interface Frame { db: number; frame: number; pitch: Pitch }

/** Position of a pitch within its octave, 0 ≤ class < 1. */
const pitchClass = (hz: number) => { const c = Math.log2(hz / PITCH_MIN_HZ); return c - Math.floor(c); };
const classDistance = (a: number, b: number) => { const d = Math.abs(a - b) % 1; return Math.min(d, 1 - d); };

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
  // Hum statistics: decayed periodic time (in frames) per pitch class, their total, and the learned hum class.
  private readonly classWeight = new Float64Array(CLASS_BINS);
  /** Decayed count of below-threshold periodic frames per class (the hum heard between bursts). */
  private readonly backgroundWeight = new Float64Array(CLASS_BINS);
  /** Pre-speech: hum frames since the pending run's last speech frame. */
  private pendingGap = 0;
  private periodicWeight = 0;
  private humClass: number | null = null;
  private readonly decay: number;
  /** Per class: bit i set when the class had ≥ BUCKET_MIN_FRAMES periodic frames in the one-second bucket i ago. */
  private readonly classSeen = new Uint32Array(CLASS_BINS);
  private readonly bucketCount = new Uint16Array(CLASS_BINS);
  private bucketFrames = 0;
  // Current steady stretch: its first pitch class, length, and the bins held until it is long enough to count.
  private stretchClass: number | null = null;
  private stretchLen = 0;
  private stretchBins: number[] = [];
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
    this.decay = Math.exp(-config.frameMs / 1000 / HUM_MEMORY_S);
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
  /** Learned hum pitch class (0–1 within an octave), or null — for diagnostics and tests. */
  get learnedHumClass(): number | null { return this.humClass; }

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
        if (this.config.steadyToneGate) this.decimate(buf[j]);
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

  /** Updates the hum statistics with one frame and returns whether that frame matches the learned hum. */
  private trackHum(p: Pitch, voiced: boolean): boolean {
    if (!this.config.steadyToneGate) return false;
    for (let b = 0; b < CLASS_BINS; b++) { this.classWeight[b] *= this.decay; this.backgroundWeight[b] *= this.decay; }
    if (!voiced && p && p.periodicity >= MATCH_PERIODICITY && p.hz > 0) {
      this.backgroundWeight[Math.floor(pitchClass(p.hz) * CLASS_BINS) % CLASS_BINS] += 1;
    }
    this.periodicWeight *= this.decay;
    if (p && p.periodicity >= LEARN_PERIODICITY && p.hz > 0) {
      const c = pitchClass(p.hz);
      const ref = this.stretchClass;
      const matched = ref === null ? null
        : classDistance(c, ref) <= STRETCH_OCTAVES ? c
          : classDistance(pitchClass(p.hz * 3), ref) <= STRETCH_OCTAVES ? pitchClass(p.hz * 3) : null;
      if (ref !== null && matched !== null) {
        this.stretchLen += 1;
        // Follow a slow wander: move the running class 30 % toward this frame (circular).
        let d = matched - ref;
        if (d > 0.5) d -= 1; else if (d < -0.5) d += 1;
        const next = ref + 0.3 * d;
        this.stretchClass = next - Math.floor(next);
      } else { this.stretchClass = c; this.stretchLen = 1; this.stretchBins = []; }
      const bin = Math.floor(c * CLASS_BINS) % CLASS_BINS;
      if (this.stretchLen < STEADY_STRETCH_MS / this.config.frameMs) this.stretchBins.push(bin);
      else {
        for (const held of this.stretchBins.splice(0)) this.learn(held);
        this.learn(bin);
        if (this.stretchLen > BACKGROUND_STRETCH_MS / this.config.frameMs) this.backgroundWeight[bin] += 1;
      }
    } else { this.stretchClass = null; this.stretchLen = 0; this.stretchBins = []; }
    if (++this.bucketFrames >= 1000 / this.config.frameMs) {
      const mask = (1 << HUM_SPREAD_WINDOW) - 1;
      for (let b = 0; b < CLASS_BINS; b++) {
        this.classSeen[b] = ((this.classSeen[b] << 1) | (this.bucketCount[b] >= BUCKET_MIN_FRAMES ? 1 : 0)) & mask;
        this.bucketCount[b] = 0;
      }
      this.bucketFrames = 0;
    }
    this.humClass = this.dominantClass();
    if (this.humClass === null || !p || p.periodicity < MATCH_PERIODICITY || p.hz <= 0) return false;
    // ×3 covers the estimator locking onto a third of the hum's pitch (seen in the turn-34 trace).
    return classDistance(pitchClass(p.hz), this.humClass) <= MATCH_OCTAVES
      || classDistance(pitchClass(p.hz * 3), this.humClass) <= MATCH_OCTAVES;
  }

  private learn(bin: number): void {
    this.classWeight[bin] += 1;
    this.periodicWeight += 1;
    this.bucketCount[bin] += 1;
  }

  private dominantClass(): number | null {
    let best = -1, bestSum = 0;
    for (let b = 0; b < CLASS_BINS; b++) {
      const sum = this.classWeight[(b + CLASS_BINS - 1) % CLASS_BINS] + this.classWeight[b] + this.classWeight[(b + 1) % CLASS_BINS];
      if (sum > bestSum) { bestSum = sum; best = b; }
    }
    const minFrames = (HUM_MIN_SECONDS * 1000) / this.config.frameMs;
    if (best < 0 || bestSum < minFrames || bestSum < HUM_DOMINANCE * this.periodicWeight) return null;
    const seen = this.classSeen[(best + CLASS_BINS - 1) % CLASS_BINS] | this.classSeen[best] | this.classSeen[(best + 1) % CLASS_BINS];
    let spread = 0;
    for (let m = seen; m; m &= m - 1) spread += 1;
    if (spread < HUM_MIN_SECONDS_SPREAD) return null;
    const background = this.backgroundWeight[(best + CLASS_BINS - 1) % CLASS_BINS] + this.backgroundWeight[best] + this.backgroundWeight[(best + 1) % CLASS_BINS];
    if (background < (HUM_MIN_BACKGROUND_SECONDS * 1000) / this.config.frameMs) return null;
    // Weighted centre of the three bins (circular).
    let acc = 0;
    for (const d of [-1, 0, 1]) acc += d * this.classWeight[(best + d + CLASS_BINS) % CLASS_BINS];
    const centre = (best + 0.5 + acc / bestSum) / CLASS_BINS;
    return centre - Math.floor(centre);
  }

  private step(f: Frame): VadEvent[] {
    const { db, frame } = f;
    const voiced = db >= Math.max(this.config.minLevelDb, this.noiseDb + this.config.marginDb);
    // Noise floor: follow quiet frames quickly, loud frames only very slowly (unchanged by the hum gate).
    if (!voiced) this.noiseDb += (db - this.noiseDb) * 0.05;
    else this.noiseDb += 0.002;
    const hum = this.trackHum(f.pitch, voiced);
    const speech = voiced && !hum;
    const minSpeechFrames = Math.ceil(this.config.minSpeechMs / this.config.frameMs);
    const silenceFrames = Math.ceil(this.config.silenceMs / this.config.frameMs);
    if (!this.inSpeech) {
      if (speech) {
        if (this.voicedRun === 0) this.candidateStart = frame;
        this.voicedRun += 1;
        this.pendingGap = 0;
        if (this.voicedRun >= minSpeechFrames) {
          this.inSpeech = true; this.silentFrames = 0; this.lastVoicedEnd = frame + this.frameLen;
          return [{ type: 'speech-start', frame: this.candidateStart }];
        }
      } else if (!voiced) this.voicedRun = 0;
      // A loud frame at the hum's pitch neither starts nor breaks a run — for a bounded time only, so a short noise
      // cannot leave an onset pending through seconds of hum and backdate the next command.
      else if (this.voicedRun > 0 && ++this.pendingGap * this.config.frameMs > PENDING_RUN_MAX_GAP_MS) this.voicedRun = 0;
      return [];
    }
    // In speech, frames at the hum's pitch count as silence, so the hum cannot hold a finished command open.
    if (speech) { this.silentFrames = 0; this.lastVoicedEnd = frame + this.frameLen; return []; }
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
  }
}
