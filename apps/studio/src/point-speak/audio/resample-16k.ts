// Real anti-aliased resampling to 16 kHz (TechStack v1.1 §5.3): a symmetric Blackman-windowed sinc low-pass
// evaluated at each output instant. Symmetric taps centred on the output instant give zero group delay, so the
// resampling delay correction is a known 0 ms (not an assumption hidden behind null).
//
// For integer source rates the output instants repeat their fractional position every P outputs
// (P = 16000 / gcd(rate, 16000): 1 for 48 kHz, 160 for 44.1 kHz), so the normalised taps of each phase are computed
// once and cached; the per-sample loop is then a plain multiply-add. Other rates evaluate the same formula directly.

export const TARGET_RATE = 16000;
const MAX_PHASES = 1024;

export interface ResampleResult {
  samples: Float32Array;
  sampleRate: number;
  method: string;
  /** Delay the filter adds to the encoded timeline, in ms (0 for the symmetric kernel). */
  delayCorrectionMs: number;
}

function blackman(x: number): number {
  // x in [-1, 1]
  return 0.42 + 0.5 * Math.cos(Math.PI * x) + 0.08 * Math.cos(2 * Math.PI * x);
}

/** Windowed-sinc tap at distance `d` source samples from the output instant. */
function tap(d: number, halfWidth: number, cutoff: number): number {
  const w = Math.abs(d) >= halfWidth ? 0 : blackman(d / halfWidth);
  const arg = 2 * cutoff * d;
  return w * (arg === 0 ? 1 : Math.sin(Math.PI * arg) / (Math.PI * arg));
}

function kernel(sourceRate: number, zeroCrossings: number) {
  // Cut-off just below the lower Nyquist frequency, normalised to the source rate.
  const cutoff = (0.45 * Math.min(TARGET_RATE, sourceRate)) / sourceRate;
  return { ratio: sourceRate / TARGET_RATE, cutoff, halfWidth: Math.ceil(zeroCrossings / (2 * cutoff)) }; // halfWidth in source samples
}

/** The formula evaluated at every output instant (used for rates without a small polyphase table, and as the test reference). */
export function resampleDirect(input: Float32Array, sourceRate: number, zeroCrossings = 16): Float32Array {
  const { ratio, cutoff, halfWidth } = kernel(sourceRate, zeroCrossings);
  const out = new Float32Array(Math.floor(input.length / ratio));
  for (let n = 0; n < out.length; n++) {
    const x = n * ratio;
    const centre = Math.floor(x);
    let acc = 0;
    let norm = 0;
    for (let k = centre - halfWidth + 1; k <= centre + halfWidth; k++) {
      const h = tap(x - k, halfWidth, cutoff);
      norm += h;
      if (k >= 0 && k < input.length) acc += input[k] * h;
    }
    out[n] = norm === 0 ? 0 : acc / norm;
  }
  return out;
}

interface PolyphaseTable { phases: number; step: number; halfWidth: number; taps: Float64Array }
const tables = new Map<string, PolyphaseTable | null>();

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

/** Normalised taps per output phase, cached by (sourceRate, zeroCrossings); null when the rate has no small period. */
function polyphaseTable(sourceRate: number, zeroCrossings: number): PolyphaseTable | null {
  const key = `${sourceRate}:${zeroCrossings}`;
  const cached = tables.get(key);
  if (cached !== undefined) return cached;
  let table: PolyphaseTable | null = null;
  if (Number.isInteger(sourceRate)) {
    const g = gcd(sourceRate, TARGET_RATE);
    const phases = TARGET_RATE / g;
    if (phases <= MAX_PHASES) {
      const { cutoff, halfWidth } = kernel(sourceRate, zeroCrossings);
      const width = 2 * halfWidth;
      const taps = new Float64Array(phases * width);
      for (let p = 0; p < phases; p++) {
        // Output instant = centre + p / phases; tap i sits at source index centre − halfWidth + 1 + i.
        let norm = 0;
        for (let i = 0; i < width; i++) norm += (taps[p * width + i] = tap(p / phases - (i - halfWidth + 1), halfWidth, cutoff));
        for (let i = 0; i < width; i++) taps[p * width + i] = norm === 0 ? 0 : taps[p * width + i] / norm;
      }
      table = { phases, step: sourceRate / g, halfWidth, taps };
    }
  }
  tables.set(key, table);
  return table;
}

function resampleWithTable(input: Float32Array, t: PolyphaseTable, outLength: number): Float32Array {
  const width = 2 * t.halfWidth;
  const out = new Float32Array(outLength);
  const last = input.length - 1;
  for (let n = 0; n < out.length; n++) {
    const pos = n * t.step; // output instant × phases, exact in integers
    const p = pos % t.phases;
    const first = (pos - p) / t.phases - t.halfWidth + 1;
    const base = p * width - first;
    let acc = 0;
    for (let k = Math.max(first, 0), end = Math.min(first + width - 1, last); k <= end; k++) acc += input[k] * t.taps[base + k];
    out[n] = acc;
  }
  return out;
}

/**
 * @param input mono samples at `sourceRate`
 * @param zeroCrossings half-width of the kernel in low-pass zero crossings (quality/speed trade-off)
 */
export function resampleTo16k(input: Float32Array, sourceRate: number, zeroCrossings = 16): ResampleResult {
  if (!Number.isFinite(sourceRate) || sourceRate <= 0) throw new Error(`invalid source rate ${sourceRate}`);
  if (sourceRate === TARGET_RATE) return { samples: input.slice(), sampleRate: TARGET_RATE, method: 'copy', delayCorrectionMs: 0 };
  const { ratio, cutoff } = kernel(sourceRate, zeroCrossings);
  const table = polyphaseTable(sourceRate, zeroCrossings);
  return {
    samples: table ? resampleWithTable(input, table, Math.floor(input.length / ratio)) : resampleDirect(input, sourceRate, zeroCrossings),
    sampleRate: TARGET_RATE, delayCorrectionMs: 0,
    method: `windowed-sinc(blackman, ${zeroCrossings} zero-crossings, cutoff ${Math.round(cutoff * sourceRate)} Hz) ${sourceRate}→${TARGET_RATE}`,
  };
}
