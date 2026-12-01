// Self-contained alignment orchestration for POST /api/align-and-edit (TechStack v1.1 §3.1, §7.2).
// Verifies sessionToken, audio/pointer/scene contracts, obtains word-level timing, maps UTF-8 spans to
// page-timeline Mentions, parses intent (deterministic rules first), resolves mentions and compiles EditPlan.
import {
  validatePointerHistory,
  validateSceneSnapshot,
  type AlignmentResponse,
  type PointerSample,
  type SceneSnapshot,
} from '@spatial/shared/deixis';
import {
  clockUncertaintyMs,
  compileEditPlan,
  DEFAULT_RESOLVE_CONFIG,
  extractMentions,
  offsetToPageTimeMs,
  providerWordsToSpans,
  resolveMentions,
  type ProviderWord,
  type ResolveConfig,
} from '@spatial/shared/point-speak';
import { collectEnvSecrets, missingNames, type PointSpeakEnv } from './env.ts';
import { checkOrigin, jsonResponse, readJsonBody, ServerHttpError } from './http.ts';
import { resolveTurnIntent, type IntentFallback, type IntentResolution } from './intent.ts';
import { createRedactor } from './redact.ts';
import { verifySessionToken } from './session.ts';
import { createTimingProvider, type TimingProvider } from './timing-provider.ts';
import { MAX_REQUEST_BYTES, validateAudioPayload } from './wav-check.ts';

export interface AlignDeps {
  env: PointSpeakEnv;
  timing?: TimingProvider;
  intentFallback?: IntentFallback;
  now?: () => number;
  resolveConfig?: Partial<ResolveConfig>;
}

export type NoSpeechReason = 'empty-transcript' | 'words-beyond-clip';

/** No word can start after the audio ends; `toleranceMs` absorbs the provider's time quantization. */
const startsAfterClip = (w: ProviderWord, clipMs: number, toleranceMs: number) =>
  w.startOffsetMs != null && w.startOffsetMs >= clipMs + toleranceMs;

/**
 * Why a clip carried no usable speech, or null. Live trials (VAD triggered by an air-conditioner hum): the provider
 * returned an empty transcript, or a fluent sentence whose every word started after the end of the 2.6 s clip — a
 * hallucination. Untimed words leave the clip judged as speech.
 */
export function noSpeechReason(normalizedTranscript: string, words: readonly ProviderWord[], clipMs: number, toleranceMs = 0): NoSpeechReason | null {
  if (!normalizedTranscript.trim()) return 'empty-transcript';
  const allBeyond = words.length > 0 && words.every(w => startsAfterClip(w, clipMs, toleranceMs));
  return allBeyond ? 'words-beyond-clip' : null;
}

/** Review r1: one real filler (「嗯」) inside the clip must not let a hallucinated command after it edit the scene. */
export function hasWordsAfterClip(words: readonly ProviderWord[], clipMs: number, toleranceMs = 0): boolean {
  return words.some(w => startsAfterClip(w, clipMs, toleranceMs));
}

/** Plan issue for a transcript that is partly hallucinated; the client shows it as 「转写不可靠…请重说」. */
export const WORDS_AFTER_CLIP_ISSUE = 'transcript has words after the end of the audio (possible hallucination)';

export async function runAlignAndEdit(req: Request, deps: AlignDeps): Promise<Response> {
  const redactor = createRedactor(collectEnvSecrets(deps.env));
  let activeRedactor = redactor;
  try {
    if (req.method !== 'POST') throw new ServerHttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST 请求');
    checkOrigin(req, deps.env.appOrigin);
    const body = await readJsonBody(req, MAX_REQUEST_BYTES);

    const missingSecret = missingNames(deps.env, ['SESSION_SIGNING_SECRET']);
    if (missingSecret.length > 0) {
      throw new ServerHttpError(503, 'NOT_CONFIGURED', `服务端缺少配置：${missingSecret.join(', ')}`);
    }

    const sessionToken = typeof body.sessionToken === 'string' ? body.sessionToken : '';
    const tokenRedactor = sessionToken ? createRedactor([...collectEnvSecrets(deps.env), sessionToken]) : redactor;
    activeRedactor = tokenRedactor;
    const sessionCheck = verifySessionToken(body.sessionToken, deps.env.sessionSigningSecret, (deps.now ?? Date.now)());
    if (!sessionCheck.ok) {
      throw new ServerHttpError(401, sessionCheck.code, sessionCheck.message);
    }

    const turnId = typeof body.turnId === 'string' && body.turnId.trim() ? body.turnId.trim() : '';
    if (!turnId) throw new ServerHttpError(400, 'INVALID_TURN', 'turnId 不能为空');
    const revision = body.revision;
    if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0) {
      throw new ServerHttpError(400, 'INVALID_TURN', 'revision 必须为非负整数');
    }
    const configVersion = typeof body.configVersion === 'string' && body.configVersion.trim()
      ? body.configVersion.trim()
      : deps.env.configVersion;

    const { wavBase64, meta } = validateAudioPayload(body.audio);

    const pointerProblems = validatePointerHistory(body.pointer);
    if (pointerProblems.length > 0) {
      throw new ServerHttpError(400, 'INVALID_POINTER', `指针历史格式无效：${pointerProblems.slice(0, 3).join('；')}`);
    }
    const pointer = body.pointer as PointerSample[];

    const sceneProblems = validateSceneSnapshot(body.scene);
    if (sceneProblems.length > 0) {
      throw new ServerHttpError(400, 'INVALID_SCENE', `场景快照无效：${sceneProblems.slice(0, 3).join('；')}`);
    }
    const scene = body.scene as SceneSnapshot;

    const budgetController = new AbortController();
    const budgetTimer = setTimeout(() => budgetController.abort(), 55_000);
    const signal = AbortSignal.any([req.signal, budgetController.signal]);

    try {
      const timingProvider = deps.timing ?? createTimingProvider(deps.env, redactor);
      const timing = await timingProvider({ wavBase64, meta }, signal);
      const { spans, warnings: spanWarnings } = providerWordsToSpans(timing.normalizedTranscript, timing.words);
      const { knownMs, unknownParts } = clockUncertaintyMs(meta);
      const clockWarnings = unknownParts.length > 0 ? [`音频时钟存在未标定误差项：${unknownParts.join(', ')}`] : [];

      // A clip without usable speech (VAD triggered by noise) is never parsed: a hallucinated 「这个…」 must not edit.
      const clipMs = (meta.encodedSampleCount / meta.encodedSampleRate) * 1000;
      const noSpeech = noSpeechReason(timing.normalizedTranscript, timing.words, clipMs, timing.quantumMs);
      // Any word after the end of the audio makes the whole transcript untrustworthy: never edit from it.
      const unreliable = noSpeech !== null || hasWordsAfterClip(timing.words, clipMs, timing.quantumMs);
      const mentions = unreliable ? [] : extractMentions(timing.normalizedTranscript, spans, {
        turnId,
        revision,
        quantumMs: timing.quantumMs,
        extraUncertaintyMs: knownMs,
        toPageTime: offsetMs => offsetToPageTimeMs(meta, offsetMs),
      });

      const intentRes: IntentResolution = unreliable
        ? { intent: { operations: [], parserSource: 'deterministic-rule' }, parser: noSpeech ? 'skipped(no-speech)' : 'skipped(unreliable-transcript)', requestMs: 0, warnings: [], redactedEvents: [] }
        : await resolveTurnIntent(timing.normalizedTranscript, mentions, deps.env, redactor, signal, deps.intentFallback);

      const resolveConfig: ResolveConfig = { ...DEFAULT_RESOLVE_CONFIG, ...deps.resolveConfig, configVersion };
      const bindings = resolveMentions(mentions, pointer, scene, resolveConfig);
      const compiled = compileEditPlan(intentRes.intent, bindings, scene, { turnId, revision });
      const plan = noSpeech ? { ...compiled, issues: [`no speech detected (${noSpeech})`] }
        : unreliable ? { ...compiled, issues: [WORDS_AFTER_CLIP_ISSUE] } : compiled;

      const warnings = [
        ...timing.warnings,
        ...spanWarnings,
        ...clockWarnings,
        ...intentRes.warnings,
        ...(noSpeech ? [`未检测到有效语音（${noSpeech === 'empty-transcript' ? '转写为空' : '所有词的起始时间都超出录音长度，疑似转写幻觉'}），本轮已忽略`]
          : unreliable ? ['部分词的起始时间超出录音长度，疑似转写幻觉，本轮不执行'] : []),
      ].map(w => tokenRedactor.redactString(w));

      const response: AlignmentResponse = {
        plan,
        rawTranscript: timing.rawTranscript,
        normalizedTranscript: timing.normalizedTranscript,
        words: spans,
        mentions,
        audioClock: meta.clock,
        provider: {
          routeMode: 'local-16k-sidecar',
          timingProvider: timing.provider,
          timingModel: timing.model,
          intentParser: intentRes.parser,
        },
        diagnostics: {
          timingRequestMs: timing.requestMs,
          intentRequestMs: intentRes.requestMs,
          configVersion,
          warnings,
          ...(noSpeech ? { noSpeech } : {}),
          redactedProviderEvents: [
            ...timing.redactedEvents,
            ...intentRes.redactedEvents,
          ].map(e => tokenRedactor.redactDeep(e)),
        },
      };

      return jsonResponse(200, response);
    } finally {
      clearTimeout(budgetTimer);
    }
  } catch (error) {
    if (error instanceof ServerHttpError) {
      return jsonResponse(error.status, { code: error.code, message: activeRedactor.redactString(error.message) });
    }
    const msg = error instanceof Error ? error.message : String(error);
    return jsonResponse(500, { code: 'INTERNAL_ERROR', message: activeRedactor.redactString(msg) });
  }
}
