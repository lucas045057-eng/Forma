// Word-level timing provider adapters: Gemini Interactions API verbatim + word_info (M0 verified) and Deepgram
// pre-recorded REST (TIMING_PROVIDER=deepgram). Preserves exact UTF-8 byte offsets and keeps missing offsets as null.
import type { AudioClipMeta } from '@spatial/shared/deixis';
import type { ProviderWord } from '@spatial/shared/point-speak';
import { collectEnvSecrets, isLoopbackUrl, missingNames, type PointSpeakEnv } from './env.ts';
import { ServerHttpError } from './http.ts';
import type { Redactor } from './redact.ts';

const DEFAULT_GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_DEEPGRAM_API_BASE = 'https://api.deepgram.com/v1';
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

interface UpstreamReply {
  status: number;
  retriedStatuses: number[];
  requestMs: number;
  rawText: string;
}

/**
 * One upstream POST under the 20 s timeout, with at most one bounded retry and only for a transient 429/503; every
 * other failure surfaces immediately. The body must be replayable (string or buffer). Reads the whole response body.
 */
async function postWithTransientRetry(
  url: string,
  init: Omit<RequestInit, 'signal'>,
  signal: AbortSignal,
  redactor: Redactor,
  fetchImpl: typeof fetch,
): Promise<UpstreamReply> {
  const timeout = AbortSignal.timeout(TIMING_TIMEOUT_MS);
  const combined = AbortSignal.any([signal, timeout]);
  const requestInit: RequestInit = { ...init, signal: combined };
  const t0 = performance.now();
  const retriedStatuses: number[] = [];
  let res: Response;
  for (;;) {
    try {
      res = await fetchImpl(url, requestInit);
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
  return { status: res.status, retriedStatuses, requestMs, rawText };
}

function parseJsonOrNull(rawText: string): unknown {
  try {
    return rawText.trim() ? JSON.parse(rawText) : null;
  } catch {
    return null;
  }
}

const retryWarnings = (retriedStatuses: readonly number[]): string[] => (retriedStatuses.length > 0
  ? [`词时间转写首次遇到瞬时 HTTP ${retriedStatuses.join('/')}，退避 ${TRANSIENT_RETRY_BACKOFF_MS} ms 后重试 1 次成功`]
  : []);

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

    const { status, retriedStatuses, requestMs, rawText } = await postWithTransientRetry(`${apiBase}/interactions`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'x-goog-api-key': env.geminiApiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: wireModel,
        input: [{ type: 'audio', data: wavBase64, mime_type: 'audio/wav' }],
        generation_config: {
          transcription_config: { mode: { type: 'verbatim', timestamp_granularities: ['word'] }, language_codes: ['cmn-Hans-CN'] },
        },
      }),
    }, signal, redactor, fetchImpl);

    const json = parseJsonOrNull(rawText);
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
        status,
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
      warnings: [...parsed.warnings, ...retryWarnings(retriedStatuses)],
      redactedEvents,
    };
  };
}

// ---- Deepgram pre-recorded REST (nova-3) ----

const HAN = /\p{Script=Han}/u;
const CJK_PUNCT = /[　-〿＀-￯‘’“”…—]/u;
const isCjk = (ch: string) => HAN.test(ch) || CJK_PUNCT.test(ch);

/** Attaches to the piece before it: closing punctuation, suffix symbols and combining marks (「50%」, 「Hello,」). */
const ATTACH_LEFT = /[\p{Pe}\p{Pf}\p{M}.,!?;:%…]/u;
/** Attaches to the piece after it: opening punctuation and currency signs (「(OK」, 「$5」). */
const ATTACH_RIGHT = /[\p{Ps}\p{Pi}\p{Sc}]/u;

/**
 * Deepgram separates Chinese words with ASCII spaces. Nothing is inserted next to CJK (「这个改成」, 「50%这个」);
 * elsewhere a space is kept unless the boundary attaches directionally (「50% off」, 「Hello, world.」, 「café noir」).
 */
function joinNeedsSpace(prev: string, next: string): boolean {
  const a = [...prev].at(-1);
  const b = [...next][0];
  if (a === undefined || b === undefined || isCjk(a) || isCjk(b)) return false;
  return !ATTACH_LEFT.test(b) && !ATTACH_RIGHT.test(a);
}

/** Drops ASCII spaces next to CJK characters (for a transcript that came back without words[]). */
export function collapseCjkSpaces(text: string): string {
  return text.trim().replace(/(\S)[ \t]+(?=(\S))/gu, (_m, a: string, b: string) => (joinNeedsSpace(a, b) ? `${a} ` : a));
}

const secondsToMs = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v * 1000) : null);

/**
 * Reads `results.channels[0].alternatives[0]`. The normalized transcript is rebuilt from `words[]` (punctuated_word,
 * else word) so each word's UTF-8 byte span is exact by construction; spaces between CJK pieces are dropped so that
 * 「这」+「个」 and repeated 「这个」 stay matchable. Returns null when the payload has no alternative at all.
 */
export function parseDeepgramPayload(json: unknown): {
  rawTranscript: string;
  normalizedTranscript: string;
  words: ProviderWord[];
  warnings: string[];
} | null {
  const channels = (json as { results?: { channels?: unknown } } | null)?.results?.channels;
  const alternatives = Array.isArray(channels) ? (channels[0] as { alternatives?: unknown } | undefined)?.alternatives : undefined;
  const first: unknown = Array.isArray(alternatives) ? alternatives[0] : undefined;
  if (!first || typeof first !== 'object') return null;
  const alt = first as { transcript?: unknown; words?: unknown };

  const rawTranscript = typeof alt.transcript === 'string' ? alt.transcript : '';
  const words: ProviderWord[] = [];
  let normalized = '';
  for (const item of Array.isArray(alt.words) ? alt.words : []) {
    if (!item || typeof item !== 'object') continue;
    const w = item as { word?: unknown; punctuated_word?: unknown; start?: unknown; end?: unknown };
    const bare = typeof w.word === 'string' ? w.word.trim() : '';
    const piece = (typeof w.punctuated_word === 'string' && w.punctuated_word.trim() ? w.punctuated_word : bare).trim();
    if (!piece) continue;
    if (joinNeedsSpace(normalized, piece)) normalized += ' ';
    // The timed span covers the spoken word only: punctuation around it (「“这个」, 「红色，」) stays in the transcript
    // but must not stretch the word's time (a leading quote would push 「这」's onset later). If smart_format rewrote
    // the word so it no longer appears inside the punctuated form, the whole piece carries the time.
    const at = bare ? piece.indexOf(bare) : -1;
    const text = at >= 0 ? bare : piece;
    const startIndex = Buffer.byteLength(normalized + piece.slice(0, Math.max(at, 0)), 'utf8');
    normalized += piece;
    words.push({
      text,
      startIndex,
      endIndex: startIndex + Buffer.byteLength(text, 'utf8'),
      startOffsetMs: secondsToMs(w.start),
      endOffsetMs: secondsToMs(w.end),
    });
  }
  const normalizedTranscript = words.length > 0 ? normalized : collapseCjkSpaces(rawTranscript);
  const warnings: string[] = [];
  if (!normalizedTranscript) warnings.push('未识别到有效语音文本');
  else if (words.length === 0) warnings.push('转写结果未返回词级时间戳');
  return { rawTranscript, normalizedTranscript, words, warnings };
}

/** Floor for the word-time quantum: millisecond-precise float seconds must not shrink ±uncertainty to a brittle edge. */
const DEEPGRAM_MIN_QUANTUM_MS = 50;

export function createDeepgramTimingProvider(
  env: PointSpeakEnv,
  redactor: Redactor,
  fetchImpl: typeof fetch = fetch,
): TimingProvider {
  return async ({ wavBase64 }, signal) => {
    const missing = missingNames(env, ['DEEPGRAM_API_KEY']);
    if (missing.length > 0) {
      throw new ServerHttpError(503, 'NOT_CONFIGURED', `服务端缺少配置：${missing.join(', ')}`);
    }
    const model = env.timingModel || 'nova-3';
    const apiBase = (env.deepgramApiBaseUrl || DEFAULT_DEEPGRAM_API_BASE).replace(/\/+$/, '');
    const url = `${apiBase}/listen?model=${encodeURIComponent(model)}&language=zh-CN&punctuate=true&smart_format=true`;

    const { status, retriedStatuses, requestMs, rawText } = await postWithTransientRetry(url, {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: `Token ${env.deepgramApiKey}`, 'Content-Type': 'audio/wav' },
      body: Buffer.from(wavBase64, 'base64'),
    }, signal, redactor, fetchImpl);

    const parsed = parseDeepgramPayload(parseJsonOrNull(rawText));
    if (!parsed) throw new ServerHttpError(502, 'TIMING_INVALID_RESPONSE', '词时间转写返回了无效的响应格式');
    // The transcript is returned to the browser and exported in traces: a reply that echoes a configured secret
    // (e.g. a misbehaving proxy) is refused rather than passed on.
    const secrets = collectEnvSecrets(env);
    const texts = [parsed.rawTranscript, parsed.normalizedTranscript, ...parsed.words.map(w => w.text)];
    if (texts.some(t => secrets.some(s => t.includes(s)))) {
      throw new ServerHttpError(502, 'TIMING_INVALID_RESPONSE', '词时间转写响应包含服务端密钥，已拒绝');
    }

    const providerName = isLoopbackUrl(apiBase) ? 'synthetic-deepgram' : 'deepgram';
    const redactedEvents = [
      redactor.redactDeep({
        provider: providerName,
        model,
        status,
        requestMs,
        transientRetries: retriedStatuses.length,
        ...(retriedStatuses.length > 0 ? { retriedStatuses } : {}),
        wordCount: parsed.words.length,
        transcriptLength: parsed.normalizedTranscript.length,
      }),
    ];
    return {
      rawTranscript: parsed.rawTranscript,
      normalizedTranscript: parsed.normalizedTranscript,
      words: parsed.words,
      provider: providerName,
      model,
      quantumMs: Math.max(DEEPGRAM_MIN_QUANTUM_MS, inferQuantumMs(parsed.words, DEEPGRAM_MIN_QUANTUM_MS)),
      requestMs,
      warnings: [...parsed.warnings, ...retryWarnings(retriedStatuses)],
      redactedEvents,
    };
  };
}

/** Picks the adapter from TIMING_PROVIDER: 'deepgram', else Gemini (which rejects any other value with 503). */
export function createTimingProvider(env: PointSpeakEnv, redactor: Redactor, fetchImpl: typeof fetch = fetch): TimingProvider {
  return env.timingProvider === 'deepgram'
    ? createDeepgramTimingProvider(env, redactor, fetchImpl)
    : createGeminiTimingProvider(env, redactor, fetchImpl);
}
