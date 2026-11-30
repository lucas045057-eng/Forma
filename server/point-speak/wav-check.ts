// Server-side validation of the uploaded 16 kHz mono PCM16 WAV and AudioClipMeta (TechStack v1.1 §5.3, §7, §9.3).
import type { AudioClipMeta } from '@spatial/shared/deixis';
import { ServerHttpError } from './http.ts';

export const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
export const MAX_WAV_BYTES = Math.floor(1.25 * 1024 * 1024); // 1,310,720 bytes

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const nullableFinite = (v: unknown): v is number | null => v === null || finite(v);
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

function validateClipMeta(v: unknown): AudioClipMeta {
  if (!isObj(v)) throw new ServerHttpError(400, 'INVALID_AUDIO_META', 'audio.meta 必须是对象');
  if (!nonEmpty(v.clipId)) throw new ServerHttpError(400, 'INVALID_AUDIO_META', 'audio.meta.clipId 无效');
  if (v.format !== 'wav-pcm16') throw new ServerHttpError(400, 'INVALID_AUDIO_META', 'audio.meta.format 必须为 wav-pcm16');
  if (v.channels !== 1) throw new ServerHttpError(400, 'INVALID_AUDIO_META', '仅支持单声道录音');
  if (v.encodedSampleRate !== 16000) throw new ServerHttpError(400, 'INVALID_AUDIO_META', '上传音频必须重采样为 16000 Hz');
  if (!finite(v.sourceSampleRate) || v.sourceSampleRate <= 0) throw new ServerHttpError(400, 'INVALID_AUDIO_META', 'sourceSampleRate 无效');
  if (!Number.isInteger(v.sourceStartFrame) || (v.sourceStartFrame as number) < 0) throw new ServerHttpError(400, 'INVALID_AUDIO_META', 'sourceStartFrame 无效');
  if (!Number.isInteger(v.sourceFrameCount) || (v.sourceFrameCount as number) <= 0) throw new ServerHttpError(400, 'INVALID_AUDIO_META', 'sourceFrameCount 无效');
  if (!Number.isInteger(v.encodedSampleCount) || (v.encodedSampleCount as number) <= 0) throw new ServerHttpError(400, 'INVALID_AUDIO_META', 'encodedSampleCount 无效');
  if (v.resamplingMethod !== null && typeof v.resamplingMethod !== 'string') throw new ServerHttpError(400, 'INVALID_AUDIO_META', 'resamplingMethod 无效');
  if (!nullableFinite(v.resamplingDelayCorrectionMs)) throw new ServerHttpError(400, 'INVALID_AUDIO_META', 'resamplingDelayCorrectionMs 无效');

  const c = v.clock;
  if (!isObj(c)) throw new ServerHttpError(400, 'INVALID_AUDIO_META', 'audio.meta.clock 无效');
  if (!nonEmpty(c.epochId) || !nonEmpty(c.method)) throw new ServerHttpError(400, 'INVALID_AUDIO_META', 'clock 缺少 epochId 或 method');
  if (c.status === 'invalid') throw new ServerHttpError(422, 'CLOCK_INVALID', '音频时钟映射无效，请重说');
  if (c.status !== 'estimated' && c.status !== 'calibrated') throw new ServerHttpError(400, 'INVALID_AUDIO_META', 'clock.status 无效');
  if (!finite(c.slopeMsPerFrame) || (c.slopeMsPerFrame as number) <= 0 || !finite(c.offsetMs)) {
    throw new ServerHttpError(400, 'INVALID_AUDIO_META', 'clock 斜率或偏移无效');
  }
  if (!nullableFinite(c.mappingUncertaintyMs) || !nullableFinite(c.captureOffsetMs) || !nullableFinite(c.captureUncertaintyMs)) {
    throw new ServerHttpError(400, 'INVALID_AUDIO_META', 'clock 不确定度字段无效');
  }

  return v as unknown as AudioClipMeta;
}

function parseWavHeader(wav: Buffer): { sampleRate: number; channels: number; bitsPerSample: number; dataBytes: number } {
  if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
    throw new ServerHttpError(400, 'INVALID_AUDIO', '音频不是合法的 RIFF/WAVE 文件');
  }
  let offset = 12;
  let fmt: { audioFormat: number; channels: number; sampleRate: number; bitsPerSample: number } | null = null;
  let data: { start: number; size: number } | null = null;

  while (offset + 8 <= wav.length) {
    const id = wav.toString('ascii', offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    const chunkStart = offset + 8;
    if (chunkStart + size > wav.length) {
      throw new ServerHttpError(400, 'INVALID_AUDIO', 'WAV 数据块长度越界');
    }
    if (id === 'fmt ') {
      if (size < 16) throw new ServerHttpError(400, 'INVALID_AUDIO', 'WAV fmt 块过短');
      fmt = {
        audioFormat: wav.readUInt16LE(chunkStart),
        channels: wav.readUInt16LE(chunkStart + 2),
        sampleRate: wav.readUInt32LE(chunkStart + 4),
        bitsPerSample: wav.readUInt16LE(chunkStart + 14),
      };
    } else if (id === 'data') {
      data = { start: chunkStart, size };
      break;
    }
    offset = chunkStart + size + (size & 1);
  }

  if (!fmt || !data) throw new ServerHttpError(400, 'INVALID_AUDIO', 'WAV 缺少 fmt 或 data 块');
  if (fmt.audioFormat !== 1 || fmt.channels !== 1 || fmt.bitsPerSample !== 16) {
    throw new ServerHttpError(400, 'INVALID_AUDIO', 'WAV 必须是单声道 PCM16');
  }
  if (data.size <= 0 || (data.size & 1) !== 0) {
    throw new ServerHttpError(400, 'INVALID_AUDIO', 'WAV data 块为空或采样对齐错误');
  }
  return { sampleRate: fmt.sampleRate, channels: fmt.channels, bitsPerSample: fmt.bitsPerSample, dataBytes: data.size };
}

export interface ValidatedAudio {
  wavBytes: Buffer;
  wavBase64: string;
  meta: AudioClipMeta;
}

export function validateAudioPayload(audio: unknown): ValidatedAudio {
  if (!isObj(audio)) throw new ServerHttpError(400, 'INVALID_AUDIO', '请求缺少 audio 对象');
  if (typeof audio.wavBase64 !== 'string' || !audio.wavBase64.trim()) {
    throw new ServerHttpError(400, 'INVALID_AUDIO', '请求缺少 audio.wavBase64');
  }
  const cleanB64 = audio.wavBase64.replace(/\s+/g, '');
  if (cleanB64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanB64)) {
    throw new ServerHttpError(400, 'INVALID_AUDIO', 'audio.wavBase64 不是合法的 base64');
  }
  const wavBytes = Buffer.from(cleanB64, 'base64');
  if (wavBytes.length > MAX_WAV_BYTES) {
    throw new ServerHttpError(413, 'AUDIO_TOO_LARGE', `WAV 超过 1.25 MiB 上限（${wavBytes.length} bytes）`);
  }

  const meta = validateClipMeta(audio.meta);
  const header = parseWavHeader(wavBytes);
  if (header.sampleRate !== meta.encodedSampleRate) {
    throw new ServerHttpError(400, 'INVALID_AUDIO', `WAV 头采样率（${header.sampleRate}）与元数据（${meta.encodedSampleRate}）不一致`);
  }
  if (header.dataBytes !== meta.encodedSampleCount * 2) {
    throw new ServerHttpError(400, 'INVALID_AUDIO', `WAV 采样帧数（${header.dataBytes / 2}）与元数据（${meta.encodedSampleCount}）不一致`);
  }
  return { wavBytes, wavBase64: cleanB64, meta };
}
