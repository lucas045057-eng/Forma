// Builds the upload for one sealed turn (TechStack v1.1 §5.2–5.3, §9.3): the capture-domain range is read from the
// ring buffer, really resampled to 16 kHz, encoded as PCM16 WAV and described by AudioClipMeta. The clock map is in
// the capture frame domain (sourceStartFrame), never in the 16 kHz encoded domain.
import type { AudioClipMeta, AudioClockMap } from '@spatial/shared/deixis';
import type { CapturePipeline } from './audio/capture-pipeline.ts';
import { resampleTo16k } from './audio/resample-16k.ts';
import { encodeWavPcm16 } from './audio/wav.ts';

export const LIMITS = { maxWavBytes: 1.25 * 1024 * 1024, maxRequestBytes: 2 * 1024 * 1024 } as const;

export type ClipResult =
  | { ok: true; wavBase64: string; meta: AudioClipMeta; wavBytes: number; clippedStart: boolean; resampleMs: number }
  | { ok: false; reason: string };

export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Only the AudioClockMap fields travel; fit diagnostics stay local. */
const clockOnly = (c: AudioClockMap): AudioClockMap => ({
  epochId: c.epochId, slopeMsPerFrame: c.slopeMsPerFrame, offsetMs: c.offsetMs, mappingUncertaintyMs: c.mappingUncertaintyMs,
  captureOffsetMs: c.captureOffsetMs, captureUncertaintyMs: c.captureUncertaintyMs, method: c.method, status: c.status,
});

export function buildClip(pipeline: CapturePipeline, range: { fromFrame: number; toFrame: number; epochId: string }, clipId: string, now: () => number = () => performance.now()): ClipResult {
  if (range.epochId !== pipeline.epochId) return { ok: false, reason: '音频时钟已变化，请重说' };
  const read = pipeline.read(range.fromFrame, range.toFrame);
  if (!read) return { ok: false, reason: '录音缓冲中没有这段音频，请重说' };
  if (read.clippedEnd) return { ok: false, reason: '句尾音频尚未采集完整，请重说' };
  const clock = pipeline.clock.current();
  if (clock.status === 'invalid') return { ok: false, reason: '音频时钟映射尚未建立，请稍候再说' };
  const t0 = now();
  const resampled = resampleTo16k(read.samples, pipeline.sampleRate);
  const wav = encodeWavPcm16(resampled.samples, resampled.sampleRate);
  const resampleMs = now() - t0;
  if (wav.length > LIMITS.maxWavBytes) return { ok: false, reason: `录音过长（${(wav.length / 1024 / 1024).toFixed(2)} MiB > 1.25 MiB），请缩短后重说` };
  const meta: AudioClipMeta = {
    clipId, sourceSampleRate: pipeline.sampleRate, sourceStartFrame: read.from, sourceFrameCount: read.samples.length,
    encodedSampleRate: resampled.sampleRate, encodedSampleCount: resampled.samples.length, channels: 1, clock: clockOnly(clock),
    resamplingMethod: resampled.method, resamplingDelayCorrectionMs: resampled.delayCorrectionMs, format: 'wav-pcm16',
  };
  return { ok: true, wavBase64: toBase64(wav), meta, wavBytes: wav.length, clippedStart: read.clippedStart, resampleMs };
}
