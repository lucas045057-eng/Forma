// Real anti-aliased resampling to 16 kHz (TechStack v1.1 §5.3): a symmetric Blackman-windowed sinc low-pass
// evaluated at each output instant. Symmetric taps centred on the output instant give zero group delay, so the
// resampling delay correction is a known 0 ms (not an assumption hidden behind null).

export const TARGET_RATE = 16000;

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

/**
 * @param input mono samples at `sourceRate`
 * @param zeroCrossings half-width of the kernel in low-pass zero crossings (quality/speed trade-off)
 */
export function resampleTo16k(input: Float32Array, sourceRate: number, zeroCrossings = 16): ResampleResult {
  if (!Number.isFinite(sourceRate) || sourceRate <= 0) throw new Error(`invalid source rate ${sourceRate}`);
  if (sourceRate === TARGET_RATE) return { samples: input.slice(), sampleRate: TARGET_RATE, method: 'copy', delayCorrectionMs: 0 };
  const ratio = sourceRate / TARGET_RATE;
  // Cut-off just below the lower Nyquist frequency, normalised to the source rate.
  const cutoff = (0.45 * Math.min(TARGET_RATE, sourceRate)) / sourceRate;
  const halfWidth = Math.ceil(zeroCrossings / (2 * cutoff)); // in source samples
  const outLength = Math.floor(input.length / ratio);
  const out = new Float32Array(outLength);
  for (let n = 0; n < outLength; n++) {
    const x = n * ratio;
    const centre = Math.floor(x);
    let acc = 0;
    let norm = 0;
    for (let k = centre - halfWidth + 1; k <= centre + halfWidth; k++) {
      const d = x - k;
      const w = Math.abs(d) >= halfWidth ? 0 : blackman(d / halfWidth);
      const arg = 2 * cutoff * d;
      const h = w * (arg === 0 ? 1 : Math.sin(Math.PI * arg) / (Math.PI * arg));
      norm += h;
      if (k >= 0 && k < input.length) acc += input[k] * h;
    }
    out[n] = norm === 0 ? 0 : acc / norm;
  }
  return {
    samples: out, sampleRate: TARGET_RATE, delayCorrectionMs: 0,
    method: `windowed-sinc(blackman, ${zeroCrossings} zero-crossings, cutoff ${Math.round(cutoff * sourceRate)} Hz) ${sourceRate}→${TARGET_RATE}`,
  };
}
