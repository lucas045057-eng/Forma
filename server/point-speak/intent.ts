// Two-stage intent parser (TechStack v1.1 §7.1):
// 1. Deterministic Chinese grammar rules (< 1 ms, zero network latency) via @spatial/shared/point-speak.
// 2. Fast lightweight LLM fallback only when rules return null, strictly validated via validateStructuredIntent.
import { validateStructuredIntent, type Mention, type StructuredIntent } from '@spatial/shared/deixis';
import { parseIntentByRule } from '@spatial/shared/point-speak';
import type { PointSpeakEnv } from './env.ts';
import type { Redactor } from './redact.ts';

const DEFAULT_GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

export interface IntentResolution {
  intent: StructuredIntent;
  parser: string;
  requestMs: number;
  warnings: string[];
  redactedEvents: unknown[];
}

export type IntentFallback = (
  transcript: string,
  mentions: readonly Mention[],
  signal: AbortSignal,
) => Promise<{
  intent: StructuredIntent | null;
  parser: string;
  requestMs: number;
  warnings: string[];
  redactedEvents: unknown[];
}>;

function resolveCompatConfig(env: PointSpeakEnv) {
  const provider = env.intentProvider;
  const usesExplicitCompat =
    provider === 'openai-compatible' ||
    (provider === 'rule-with-llm-fallback' && Boolean(env.intentApiBaseUrl || env.intentApiKey || env.intentModel));
  if (usesExplicitCompat) {
    return {
      family: 'INTENT_*',
      baseUrl: env.intentApiBaseUrl,
      apiKey: env.intentApiKey,
      model: env.intentModel,
    };
  }
  return {
    family: 'CODING_AGENT_*',
    baseUrl: env.codingAgentBaseUrl,
    apiKey: env.codingAgentApiKey,
    model: env.codingAgentModel,
  };
}

function buildIntentPrompt(transcript: string, mentions: readonly Mention[]): string {
  const annotated = mentions
    .map(m => `${m.id}(${m.role}): "${m.text}"@${m.charStart}-${m.charEnd}`)
    .join(', ');
  return [
    `用户原话：「${transcript}」`,
    `已识别指代：${annotated}`,
    '请把指令解析为受限 JSON：{"operations":[...]}。',
    '仅允许两种操作：',
    '1) {"kind":"set_background","targetMentionId":"<ENTITY mention id>","color":"英文CSS颜色名如red/blue/green/yellow/orange/purple/pink/black/white/gray/brown/cyan或#rrggbb"}',
    '2) {"kind":"move_to","targetMentionId":"<ENTITY mention id>","destinationMentionId":"<LOCATION mention id>"}',
    '必须覆盖全部已识别指代，不得自造 mentionId、elementId 或坐标。只输出 JSON。',
  ].join('\n');
}

function extractJsonObject(raw: string): unknown {
  const stripped = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    return JSON.parse(stripped);
  } catch {
    return null;
  }
}

export function createLlmIntentFallback(
  env: PointSpeakEnv,
  redactor: Redactor,
  fetchImpl: typeof fetch = fetch,
): IntentFallback {
  return async (transcript, mentions, signal) => {
    const t0 = performance.now();
    const timeout = AbortSignal.timeout(8_000);
    const combined = AbortSignal.any([signal, timeout]);
    const useGemini = env.intentProvider === 'gemini';

    if (useGemini) {
      if (!env.geminiApiKey || !env.intentModel) {
        return {
          intent: null,
          parser: 'llm-fallback(unconfigured)',
          requestMs: 0,
          warnings: ['规则未命中且未配置 Gemini 意图兜底凭据'],
          redactedEvents: [],
        };
      }
      const schema = {
        type: 'OBJECT',
        properties: {
          operations: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                kind: { type: 'STRING', enum: ['set_background', 'move_to'] },
                targetMentionId: { type: 'STRING' },
                color: { type: 'STRING' },
                destinationMentionId: { type: 'STRING' },
              },
              required: ['kind', 'targetMentionId'],
            },
          },
        },
        required: ['operations'],
      };
      const geminiBase = (env.geminiApiBaseUrl || DEFAULT_GEMINI_API_BASE).replace(/\/+$/, '');
      const geminiModel = env.intentModel.replace(/^models\//, '');
      try {
        const res = await fetchImpl(`${geminiBase}/models/${encodeURIComponent(geminiModel)}:generateContent`, {
          method: 'POST',
          redirect: 'error',
          signal: combined,
          headers: { 'x-goog-api-key': env.geminiApiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: buildIntentPrompt(transcript, mentions) }] }],
            generationConfig: { responseMimeType: 'application/json', responseSchema: schema, temperature: 0 },
          }),
        });
        const requestMs = Math.round(performance.now() - t0);
        const text = await res.text().catch(() => '');
        const json = text ? (() => { try { return JSON.parse(text); } catch { return null; } })() : null;
        const output = (json as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> } | null)
          ?.candidates?.[0]?.content?.parts?.map(p => p.text ?? '').join('') ?? '';
        if (!res.ok) {
          return {
            intent: null,
            parser: `gemini/${env.intentModel}`,
            requestMs,
            warnings: [`意图兜底返回 HTTP ${res.status}`],
            redactedEvents: [redactor.redactDeep({ provider: 'gemini', model: env.intentModel, status: res.status, requestMs })],
          };
        }
        const candidate = extractJsonObject(output);
        if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
          return { intent: null, parser: `gemini/${env.intentModel}`, requestMs, warnings: ['意图兜底输出不是合法 JSON 对象'], redactedEvents: [] };
        }
        const normalized: StructuredIntent = {
          operations: Array.isArray((candidate as { operations?: unknown }).operations)
            ? ((candidate as { operations: unknown[] }).operations as StructuredIntent['operations'])
            : [],
          parserSource: 'llm-fallback',
        };
        const problems = validateStructuredIntent(normalized, mentions);
        if (problems.length > 0) {
          return {
            intent: null,
            parser: `gemini/${env.intentModel}`,
            requestMs,
            warnings: [`意图兜底输出未通过校验：${problems.join('；')}`],
            redactedEvents: [redactor.redactDeep({ provider: 'gemini', model: env.intentModel, status: res.status, requestMs, problems })],
          };
        }
        return {
          intent: normalized,
          parser: `gemini/${env.intentModel}`,
          requestMs,
          warnings: [],
          redactedEvents: [redactor.redactDeep({ provider: 'gemini', model: env.intentModel, status: res.status, requestMs })],
        };
      } catch (error) {
        return {
          intent: null,
          parser: `gemini/${env.intentModel}`,
          requestMs: Math.round(performance.now() - t0),
          warnings: [`意图兜底失败：${redactor.redactString(error instanceof Error ? error.message : String(error))}`],
          redactedEvents: [],
        };
      }
    }

    const compat = resolveCompatConfig(env);
    if (!compat.baseUrl || !compat.apiKey || !compat.model) {
      return {
        intent: null,
        parser: 'deterministic-rule',
        requestMs: 0,
        warnings: ['规则未命中且未配置意图兜底模型'],
        redactedEvents: [],
      };
    }

    const url = `${compat.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        redirect: 'error',
        signal: combined,
        headers: { Authorization: `Bearer ${compat.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: compat.model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [{ role: 'user', content: buildIntentPrompt(transcript, mentions) }],
        }),
      });
      const requestMs = Math.round(performance.now() - t0);
      const text = await res.text().catch(() => '');
      const json = text ? (() => { try { return JSON.parse(text); } catch { return null; } })() : null;
      const output = (json as { choices?: Array<{ message?: { content?: string } }> } | null)
        ?.choices?.[0]?.message?.content ?? '';

      if (!res.ok) {
        return {
          intent: null,
          parser: `openai-compatible/${compat.model}`,
          requestMs,
          warnings: [`意图兜底返回 HTTP ${res.status}`],
          redactedEvents: [redactor.redactDeep({ provider: 'openai-compatible', model: compat.model, status: res.status, requestMs })],
        };
      }
      const candidate = extractJsonObject(output);
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
        return {
          intent: null,
          parser: `openai-compatible/${compat.model}`,
          requestMs,
          warnings: ['意图兜底输出不是合法 JSON 对象'],
          redactedEvents: [],
        };
      }
      const normalized: StructuredIntent = {
        operations: Array.isArray((candidate as { operations?: unknown }).operations)
          ? ((candidate as { operations: unknown[] }).operations as StructuredIntent['operations'])
          : [],
        parserSource: 'llm-fallback',
      };
      const problems = validateStructuredIntent(normalized, mentions);
      if (problems.length > 0) {
        return {
          intent: null,
          parser: `openai-compatible/${compat.model}`,
          requestMs,
          warnings: [`意图兜底输出未通过校验：${problems.join('；')}`],
          redactedEvents: [redactor.redactDeep({ provider: 'openai-compatible', model: compat.model, status: res.status, requestMs, problems })],
        };
      }
      return {
        intent: normalized,
        parser: `openai-compatible/${compat.model}`,
        requestMs,
        warnings: [],
        redactedEvents: [redactor.redactDeep({ provider: 'openai-compatible', model: compat.model, status: res.status, requestMs })],
      };
    } catch (error) {
      return {
        intent: null,
        parser: `openai-compatible/${compat.model}`,
        requestMs: Math.round(performance.now() - t0),
        warnings: [`意图兜底失败：${redactor.redactString(error instanceof Error ? error.message : String(error))}`],
        redactedEvents: [],
      };
    }
  };
}

export async function resolveTurnIntent(
  transcript: string,
  mentions: readonly Mention[],
  env: PointSpeakEnv,
  redactor: Redactor,
  signal: AbortSignal,
  fallbackImpl?: IntentFallback,
): Promise<IntentResolution> {
  if (mentions.length === 0) {
    return {
      intent: { operations: [], parserSource: 'deterministic-rule' },
      parser: 'deterministic-rule',
      requestMs: 0,
      warnings: ['未识别到「这个/那个/这里/那里」指代词'],
      redactedEvents: [],
    };
  }

  const ruleIntent = parseIntentByRule(transcript, mentions);
  if (ruleIntent) {
    return {
      intent: ruleIntent,
      parser: 'deterministic-rule',
      requestMs: 0,
      warnings: [],
      redactedEvents: [],
    };
  }

  if (env.intentProvider === 'rule-only') {
    return {
      intent: { operations: [], parserSource: 'deterministic-rule' },
      parser: 'deterministic-rule',
      requestMs: 0,
      warnings: ['规则未命中（rule-only 模式已禁用 LLM 兜底）'],
      redactedEvents: [],
    };
  }

  const fb = fallbackImpl ?? createLlmIntentFallback(env, redactor);
  const res = await fb(transcript, mentions, signal);
  if (res.intent) {
    const problems = validateStructuredIntent(res.intent, mentions);
    if (problems.length > 0) {
      return {
        intent: { operations: [], parserSource: 'llm-fallback' },
        parser: res.parser,
        requestMs: res.requestMs,
        warnings: [...res.warnings, `意图兜底未通过契约校验：${problems.join('；')}`],
        redactedEvents: res.redactedEvents,
      };
    }
  }
  return {
    intent: res.intent ?? { operations: [], parserSource: 'llm-fallback' },
    parser: res.parser,
    requestMs: res.requestMs,
    warnings: res.warnings,
    redactedEvents: res.redactedEvents,
  };
}
