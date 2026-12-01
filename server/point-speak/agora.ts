// Agora RTC token minting & idempotent agent leave (D02 path II: isolated per-visitor channels, no muted MLLM agent).
import crypto from 'node:crypto';
import AgoraToken from 'agora-token';
import { isLoopbackUrl, missingNames, type PointSpeakEnv } from './env.ts';
import { ServerHttpError } from './http.ts';
import { signSessionToken, type SessionPayload } from './session.ts';

const { RtcRole, RtcTokenBuilder } = AgoraToken;
const HEX_32 = /^[0-9a-f]{32}$/i;

export interface CreatedRtcSession {
  appId: string;
  channel: string;
  uid: number;
  rtcToken: string;
  sessionToken: string;
  expiresAt: number;
  evidenceMode: 'live' | 'synthetic';
}

/**
 * Creates a stateless per-visitor RTC session (AccessToken2 + HMAC sessionToken).
 * Throws 503 if server credentials are absent; never falls back to silent mock.
 */
export function createRtcSession(env: PointSpeakEnv, nowMs = Date.now()): CreatedRtcSession {
  const missing = missingNames(env, ['AGORA_APP_ID', 'AGORA_APP_CERTIFICATE', 'SESSION_SIGNING_SECRET']);
  if (missing.length > 0) {
    throw new ServerHttpError(503, 'NOT_CONFIGURED', `服务端缺少配置：${missing.join(', ')}`);
  }
  if (!HEX_32.test(env.agoraAppId) || !HEX_32.test(env.agoraAppCertificate)) {
    throw new ServerHttpError(503, 'NOT_CONFIGURED', 'AGORA_APP_ID 或 AGORA_APP_CERTIFICATE 格式无效（需为 32 位十六进制字符串）');
  }

  const sessionId = crypto.randomUUID();
  const channel = `ps_${crypto.randomBytes(6).toString('hex')}`;
  const uid = 100_000 + crypto.randomInt(899_999);
  const ttlSec = env.sessionTtlSec;
  const expiresAt = nowMs + ttlSec * 1000;

  const rtcToken = RtcTokenBuilder.buildTokenWithUid(
    env.agoraAppId,
    env.agoraAppCertificate,
    channel,
    uid,
    RtcRole.PUBLISHER,
    ttlSec,
    ttlSec,
  );
  if (typeof rtcToken !== 'string' || !rtcToken.startsWith('007') || rtcToken.length < 40) {
    throw new ServerHttpError(502, 'AGORA_TOKEN_FAILED', '签发 Agora RTC Token 失败');
  }

  const payload: SessionPayload = {
    v: 1,
    sessionId,
    channel,
    userUid: uid,
    purpose: 'point-speak',
    issuedAt: nowMs,
    expiresAt,
  };
  const sessionToken = signSessionToken(payload, env.sessionSigningSecret);

  return {
    appId: env.agoraAppId,
    channel,
    uid,
    rtcToken,
    sessionToken,
    expiresAt,
    // Synthetic when the timing provider actually in use points at a loopback (E2E) endpoint.
    evidenceMode: isLoopbackUrl(env.timingProvider === 'deepgram' ? env.deepgramApiBaseUrl : env.geminiApiBaseUrl) ? 'synthetic' : 'live',
  };
}

/** Affirmative check matching M0 / D02 leave idempotency rules. */
export function isRepeatLeaveAlreadyEnded(status: number, json: unknown): boolean {
  if (status >= 200 && status < 300) return true;
  if (status === 404) return true;
  if (status !== 400 || !json || typeof json !== 'object') return false;
  const rec = json as { detail?: unknown; reason?: unknown };
  if (rec.detail !== 'ErrConflict') return false;
  const reason = String(rec.reason ?? '');
  if (/\b(not|never|cannot|can't|isn't|aren't|unable|failed)\b/i.test(reason)) return false;
  return /\balready in the process of shutting down\b|\balready shutting down\b|\bis shutting down\b|\balready (stopped|left|terminated)\b/i.test(reason);
}

/** Optional remote ConvoAI agent cleanup when a verified token actually carries an `agentId`. */
export async function leaveAgoraAgent(
  agentId: string,
  env: PointSpeakEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!agentId) return;
  const missing = missingNames(env, ['AGORA_APP_ID', 'AGORA_CUSTOMER_ID', 'AGORA_CUSTOMER_SECRET']);
  if (missing.length > 0) {
    throw new ServerHttpError(503, 'NOT_CONFIGURED', `服务端缺少配置：${missing.join(', ')}`);
  }
  const basic = Buffer.from(`${env.agoraCustomerId}:${env.agoraCustomerSecret}`, 'utf8').toString('base64');
  const url = `${env.agoraRestBaseUrl}/projects/${encodeURIComponent(env.agoraAppId)}/agents/${encodeURIComponent(agentId)}/leave`;
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    const aborted = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new ServerHttpError(aborted ? 504 : 502, 'AGORA_LEAVE_FAILED', '结束远端语音会话失败');
  }
  const rawText = await res.text().catch(() => '');
  let json: unknown = null;
  try {
    json = rawText ? JSON.parse(rawText) : null;
  } catch {
    json = null;
  }
  if (!isRepeatLeaveAlreadyEnded(res.status, json)) {
    throw new ServerHttpError(502, 'AGORA_LEAVE_FAILED', `结束远端语音会话返回异常状态 HTTP ${res.status}`);
  }
}
