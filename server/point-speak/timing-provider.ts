// Word-level timing provider adapter (M0 verified: Gemini Interactions API verbatim + word_info).
// Preserves exact UTF-8 byte offsets from the provider and keeps missing offsets as null (never 0).
import type { AudioClipMeta } from '@spatial/shared/deixis';
import type { ProviderWord } from '@spatial/shared/point-speak';
import { isLoopbackUrl, missingNames, type PointSpeakEnv } from './env.ts';
import { ServerHttpError } from './http.ts';
import type { Redactor } from './redact.ts';

const DEFAULT_GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const TIMING_TIMEOUT_MS = 20_000;
/** Transient upstream statuses worth one bounded retry (rate limit / temporarily unavailable). */
const TRANSIENT_STATUSES = new Set([429, 503]);
const MAX_TRANSIENT_RETRIES = 1;
export const TRANSIENT_RETRY_BACKOFF_MS = 600;

/** Resolves after `ms`, or rejects as soon as `signal` aborts (the timer is cleared either way). */
function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export interface TimingResult {
  rawTranscript: string;
  normalizedTranscript: string;
  words: ProviderWord[];
  provider: string;
  model: string;
  quantumMs: number;
  requestMs: number;
  warnings: string[];
  redactedEvents: unknown[];
}

export type TimingProvider = (
  input: { wavBase64: string; meta: AudioClipMeta },
  signal: AbortSignal,
) => Promise<TimingResult>;

export function parseSecondsOffsetMs(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const m = /^(-?\d+(?:\.\d+)?)s$/.exec(raw.trim());
  if (!m) return null;
  const ms = Math.round(Number(m[1]) * 1000);
  return Number.isFinite(ms) ? ms : null;
}

function gcd(a: number, b: number): number {
  return b ? gcd(b, a % b) : a;
}

export function inferQuantumMs(words: readonly ProviderWord[], fallback = 100): number {
  let g = 0;
  for (const w of words) {
    for (const v of [w.startOffsetMs, w.endOffsetMs]) {
      if (v != null && Number.isFinite(v) && v > 0) g = gcd(g, Math.abs(Math.round(v)));
    }
  }
  return g > 0 ? Math.min(g, 200) : fallback;
}

export function parseGeminiInteractionsPayload(json: unknown): {
  rawTranscript: string;
  words: ProviderWord[];
  warnings: string[];
} {
  const warnings: string[] = [];
  const words: ProviderWord[] = [];
  let rawTranscript = '';

  const steps = json && typeof json === 'object' ? (json as { steps?: unknown }).steps : null;
  if (!Array.isArray(steps)) {
    return { rawTranscript: '', words: [], warnings: ['转写响应缺少 steps'] };
  }

  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    const contents = (step as { content?: unknown }).content;
    if (!Array.isArray(contents)) continue;
    for (const part of contents) {
      if (!part || typeof part !== 'object') continue;
      const p = part as { text?: unknown; annotations?: unknown };
      const partByteBase = Buffer.byteLength(rawTranscript, 'utf8');
      if (typeof p.text === 'string') rawTranscript += p.text;
      if (!Array.isArray(p.annotations)) continue;
      for (const ann of p.annotations) {
        if (!ann || typeof ann !== 'object') continue;
        const a = ann as Record<string, unknown>;
        if (a.type !== 'word_info' || typeof a.text !== 'string') continue;
        const startIdx = typeof a.start_index === 'number' && Number.isInteger(a.start_index) ? a.start_index + partByteBase : null;
        const endIdx = typeof a.end_index === 'number' && Number.isInteger(a.end_index) ? a.end_index + partByteBase : null;
        words.push({
          text: a.text,
          startIndex: startIdx,
          endIndex: endIdx,
          startOffsetMs: parseSecondsOffsetMs(a.start_offset),
          endOffsetMs: parseSecondsOffsetMs(a.end_offset),
        });
      }
    }
  }
  if (!rawTranscript.trim()) warnings.push('未识别到有效语音文本');
  if (rawTranscript.trim() && words.length === 0) warnings.push('转写结果未返回词级时间戳');
  return { rawTranscript, words, warnings };
}

export function createGeminiTimingProvider(
  env: PointSpeakEnv,
  redactor: Redactor,
  fetchImpl: typeof fetch = fetch,
): TimingProvider {
  return async ({ wavBase64 }, signal) => {
    if (env.timingProvider !== 'gemini') {
      throw new ServerHttpError(503, 'NOT_CONFIGURED', `不支持的 TIMING_PROVIDER：${env.timingProvider}`);
    }
    const missing = missingNames(env, ['GEMINI_API_KEY']);
    if (missing.length > 0) {
      throw new ServerHttpError(503, 'NOT_CONFIGURED', `服务端缺少配置：${missing.join(', ')}`);
    }

    const model = env.timingModel || 'gemini-3.5-transcribe';
    const wireModel = model.startsWith('models/') ? model : `models/${model}`;
    const apiBase = (env.geminiApiBaseUrl || DEFAULT_GEMINI_API_BASE).replace(/\/+$/, '');
    const timeout = AbortSignal.timeout(TIMING_TIMEOUT_MS);
    const combined = AbortSignal.any([signal, timeout]);
    const t0 = performance.now();

    const requestInit: RequestInit = {
      method: 'POST',
      redirect: 'error',
      signal: combined,
      headers: { 'x-goog-api-key': env.geminiApiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: wireModel,
        input: [{ type: 'audio', data: wavBase64, mime_type: 'audio/wav' }],
        generation_config: {
          transcription_config: { mode: { type: 'verbatim', timestamp_granularities: ['word'] }, language_codes: ['cmn-Hans-CN'] },
        },
      }),
    };

    // At most one bounded retry, and only for a transient 429/503; every other failure surfaces immediately.
    const retriedStatuses: number[] = [];
    let res: Response;
    for (;;) {
      try {
        res = await fetchImpl(`${apiBase}/interactions`, requestInit);
      } catch (error) {
        if (signal.aborted) throw new ServerHttpError(499, 'ABORTED', '请求已取消');
        if (timeout.aborted) throw new ServerHttpError(504, 'TIMING_TIMEOUT', '词时间转写超时');
        throw new ServerHttpError(502, 'TIMING_UNREACHABLE', `无法连接词时间服务：${redactor.redactString(error instanceof Error ? error.message : String(error))}`);
      }
      if (res.ok) break;
      await res.body?.cancel().catch(() => undefined);
      const remainingMs = TIMING_TIMEOUT_MS - (performance.now() - t0);
      const canRetry = retriedStatuses.length < MAX_TRANSIENT_RETRIES
        && TRANSIENT_STATUSES.has(res.status)
        && remainingMs > TRANSIENT_RETRY_BACKOFF_MS;
      if (!canRetry) {
        const after = retriedStatuses.length > 0 ? `，已重试 ${retriedStatuses.length} 次` : '';
        throw new ServerHttpError(502, 'TIMING_UPSTREAM_ERROR', `词时间转写失败（HTTP ${res.status}${after}）`);
      }
      retriedStatuses.push(res.status);
      try {
        await abortableDelay(TRANSIENT_RETRY_BACKOFF_MS, combined);
      } catch {
        if (signal.aborted) throw new ServerHttpError(499, 'ABORTED', '请求已取消');
        throw new ServerHttpError(504, 'TIMING_TIMEOUT', '词时间转写超时');
      }
    }

    const requestMs = Math.round(performance.now() - t0);

    let rawText: string;
    try {
      rawText = await res.text();
    } catch {
      if (signal.aborted) throw new ServerHttpError(499, 'ABORTED', '请求已取消');
      if (timeout.aborted) throw new ServerHttpError(504, 'TIMING_TIMEOUT', '读取词时间转写响应超时');
      throw new ServerHttpError(502, 'TIMING_STREAM_ERROR', '读取词时间转写响应中断');
    }

    let json: unknown = null;
    try {
      json = rawText.trim() ? JSON.parse(rawText) : null;
    } catch {
      json = null;
    }
    if (!json || typeof json !== 'object' || !Array.isArray((json as { steps?: unknown }).steps)) {
      throw new ServerHttpError(502, 'TIMING_INVALID_RESPONSE', '词时间转写返回了无效的响应格式');
    }

    const providerName = isLoopbackUrl(apiBase) ? 'synthetic-gemini' : 'gemini';
    const parsed = parseGeminiInteractionsPayload(json);
    const quantumMs = inferQuantumMs(parsed.words, 100);
    // Keep repeated deictic words intact; only normalize outer whitespace and adjust UTF-8 byte spans accordingly.
    const normalizedTranscript = parsed.rawTranscript.trim();
    const leadingMatch = /^\s+/.exec(parsed.rawTranscript);
    const leadingBytes = leadingMatch ? Buffer.byteLength(leadingMatch[0], 'utf8') : 0;
    const maxBytes = Buffer.byteLength(normalizedTranscript, 'utf8');
    const shiftedWords: ProviderWord[] = parsed.words.map(w => {
      const s = w.startIndex === null ? null : w.startIndex - leadingBytes;
      const e = w.endIndex === null ? null : w.endIndex - leadingBytes;
      const inRange = s !== null && e !== null && s >= 0 && e > s && e <= maxBytes;
      return {
        ...w,
        startIndex: inRange ? s : null,
        endIndex: inRange ? e : null,
      };
    });
    const redactedEvents = [
      redactor.redactDeep({
        provider: providerName,
        model,
        status: res.status,
        requestMs,
        transientRetries: retriedStatuses.length,
        ...(retriedStatuses.length > 0 ? { retriedStatuses } : {}),
        wordCount: shiftedWords.length,
        transcriptLength: normalizedTranscript.length,
      }),
    ];

    return {
      rawTranscript: parsed.rawTranscript,
      normalizedTranscript,
      words: shiftedWords,
      provider: providerName,
      model,
      quantumMs,
      requestMs,
      warnings: retriedStatuses.length > 0
        ? [...parsed.warnings, `词时间转写首次遇到瞬时 HTTP ${retriedStatuses.join('/')}，退避 ${TRANSIENT_RETRY_BACKOFF_MS} ms 后重试 1 次成功`]
        : parsed.warnings,
      redactedEvents,
    };
  };
}
