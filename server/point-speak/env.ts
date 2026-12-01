// Server environment configuration for 边说边指 (TechStack v1.1 §11.2).
// Never exposes secret values in errors or logs; only variable NAMES are reported when missing.

export interface PointSpeakEnv {
  agoraAppId: string;
  agoraAppCertificate: string;
  agoraCustomerId: string;
  agoraCustomerSecret: string;
  agoraRestBaseUrl: string;
  sessionSigningSecret: string;
  appOrigin: string;
  configVersion: string;
  sessionTtlSec: number;
  timingProvider: string;
  timingModel: string;
  geminiApiKey: string;
  geminiApiBaseUrl: string;
  deepgramApiKey: string;
  deepgramApiBaseUrl: string;
  intentProvider: string;
  intentModel: string;
  intentApiBaseUrl: string;
  intentApiKey: string;
  codingAgentBaseUrl: string;
  codingAgentApiKey: string;
  codingAgentModel: string;
}

const str = (raw: Record<string, string | undefined>, key: string, fallback = '') => (raw[key] ?? fallback).trim();

function parseTtl(rawValue: string | undefined): number {
  if (!rawValue || !rawValue.trim()) return 900;
  const n = Number(rawValue);
  if (!Number.isFinite(n)) return 900;
  return Math.max(60, Math.min(3600, Math.round(n)));
}

export function readPointSpeakEnv(raw: Record<string, string | undefined> = process.env): PointSpeakEnv {
  const vendor = str(raw, 'VOICE_COPILOT_VENDOR');
  const mllmKey = str(raw, 'VOICE_COPILOT_MLLM_API_KEY');
  const geminiKey = str(raw, 'GEMINI_API_KEY') || (vendor === 'gemini_live' ? mllmKey : '');
  const timingProvider = str(raw, 'TIMING_PROVIDER', 'gemini');

  return {
    agoraAppId: str(raw, 'AGORA_APP_ID'),
    agoraAppCertificate: str(raw, 'AGORA_APP_CERTIFICATE'),
    agoraCustomerId: str(raw, 'AGORA_CUSTOMER_ID'),
    agoraCustomerSecret: str(raw, 'AGORA_CUSTOMER_SECRET'),
    agoraRestBaseUrl: str(raw, 'AGORA_REST_BASE_URL', 'https://api.agora.io/api/conversational-ai-agent/v2').replace(/\/+$/, ''),
    sessionSigningSecret: str(raw, 'SESSION_SIGNING_SECRET'),
    appOrigin: str(raw, 'APP_ORIGIN'),
    configVersion: str(raw, 'POINT_SPEAK_CONFIG_VERSION', 'v1'),
    sessionTtlSec: parseTtl(raw.POINT_SPEAK_SESSION_TTL_SEC),
    timingProvider,
    // The default model follows the provider, so TIMING_PROVIDER=deepgram alone selects nova-3.
    timingModel: str(raw, 'TIMING_MODEL', timingProvider === 'deepgram' ? 'nova-3' : 'gemini-3.5-transcribe'),
    geminiApiKey: geminiKey,
    geminiApiBaseUrl: str(raw, 'GEMINI_API_BASE_URL', 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, ''),
    deepgramApiKey: str(raw, 'DEEPGRAM_API_KEY'),
    deepgramApiBaseUrl: str(raw, 'DEEPGRAM_API_BASE_URL', 'https://api.deepgram.com/v1').replace(/\/+$/, ''),
    intentProvider: str(raw, 'INTENT_PROVIDER', 'rule-with-llm-fallback'),
    intentModel: str(raw, 'INTENT_MODEL'),
    intentApiBaseUrl: str(raw, 'INTENT_API_BASE_URL'),
    intentApiKey: str(raw, 'INTENT_API_KEY'),
    codingAgentBaseUrl: str(raw, 'CODING_AGENT_BASE_URL'),
    codingAgentApiKey: str(raw, 'CODING_AGENT_API_KEY'),
    codingAgentModel: str(raw, 'CODING_AGENT_MODEL'),
  };
}

export function collectEnvSecrets(env: PointSpeakEnv): string[] {
  const list = [
    env.agoraAppCertificate,
    env.agoraCustomerId,
    env.agoraCustomerSecret,
    env.sessionSigningSecret,
    env.geminiApiKey,
    env.deepgramApiKey,
    env.intentApiKey,
    env.codingAgentApiKey,
  ].filter(Boolean);
  if (env.agoraCustomerId && env.agoraCustomerSecret) {
    list.push(Buffer.from(`${env.agoraCustomerId}:${env.agoraCustomerSecret}`, 'utf8').toString('base64'));
  }
  return list;
}

const ENV_FIELD_NAMES = {
  AGORA_APP_ID: 'agoraAppId',
  AGORA_APP_CERTIFICATE: 'agoraAppCertificate',
  AGORA_CUSTOMER_ID: 'agoraCustomerId',
  AGORA_CUSTOMER_SECRET: 'agoraCustomerSecret',
  SESSION_SIGNING_SECRET: 'sessionSigningSecret',
  GEMINI_API_KEY: 'geminiApiKey',
  DEEPGRAM_API_KEY: 'deepgramApiKey',
} as const;

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function missingNames(env: PointSpeakEnv, required: ReadonlyArray<keyof typeof ENV_FIELD_NAMES>): string[] {
  return required.filter(name => !env[ENV_FIELD_NAMES[name]]);
}
