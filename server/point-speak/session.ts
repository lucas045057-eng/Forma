// Stateless HMAC-SHA256 visitor session handle (TechStack v1.1 §9.1).
// Token format: pst1.<base64url(payload)>.<base64url(hmac)> (matches trace.ts redaction pattern).
// All timestamps are epoch milliseconds (matches engine.ts expiry timer).
import crypto from 'node:crypto';

export const SESSION_TOKEN_PREFIX = 'pst1.';

export interface SessionPayload {
  v: 1;
  sessionId: string;
  channel: string;
  userUid: number;
  purpose: 'point-speak';
  issuedAt: number;
  expiresAt: number;
  /** Optional Agora ConvoAI agentId if a future mode starts one; path II (D02) leaves this unset. */
  agentId?: string;
}

export type VerifySessionResult =
  | { ok: true; payload: SessionPayload }
  | { ok: false; code: 'SESSION_INVALID' | 'SESSION_EXPIRED'; message: string };

function hmacDigest(signingInput: string, secret: string): Buffer {
  return crypto.createHmac('sha256', secret).update(signingInput, 'utf8').digest();
}

export function signSessionToken(payload: SessionPayload, secret: string): string {
  if (!secret) throw new Error('SESSION_SIGNING_SECRET is required');
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `${SESSION_TOKEN_PREFIX}${encoded}`;
  const sig = hmacDigest(signingInput, secret).toString('base64url');
  return `${signingInput}.${sig}`;
}

export function verifySessionToken(
  token: unknown,
  secret: string,
  nowMs = Date.now(),
): VerifySessionResult {
  if (!secret || typeof token !== 'string' || !token.startsWith(SESSION_TOKEN_PREFIX)) {
    return { ok: false, code: 'SESSION_INVALID', message: '会话令牌无效' };
  }
  const rest = token.slice(SESSION_TOKEN_PREFIX.length);
  const dot = rest.indexOf('.');
  if (dot <= 0 || dot === rest.length - 1 || rest.indexOf('.', dot + 1) !== -1) {
    return { ok: false, code: 'SESSION_INVALID', message: '会话令牌格式无效' };
  }
  const encodedPayload = rest.slice(0, dot);
  const providedSigB64 = rest.slice(dot + 1);
  let providedSig: Buffer;
  try {
    providedSig = Buffer.from(providedSigB64, 'base64url');
  } catch {
    return { ok: false, code: 'SESSION_INVALID', message: '会话签名无效' };
  }
  const expectedSig = hmacDigest(`${SESSION_TOKEN_PREFIX}${encodedPayload}`, secret);
  if (providedSig.length !== expectedSig.length || !crypto.timingSafeEqual(providedSig, expectedSig)) {
    return { ok: false, code: 'SESSION_INVALID', message: '会话签名校验失败' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, code: 'SESSION_INVALID', message: '会话载荷无法解析' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: 'SESSION_INVALID', message: '会话载荷结构无效' };
  }
  const p = parsed as Record<string, unknown>;
  if (
    p.v !== 1 ||
    p.purpose !== 'point-speak' ||
    typeof p.sessionId !== 'string' || !p.sessionId ||
    typeof p.channel !== 'string' || !p.channel ||
    typeof p.userUid !== 'number' || !Number.isInteger(p.userUid) || p.userUid <= 0 ||
    typeof p.issuedAt !== 'number' || !Number.isFinite(p.issuedAt) ||
    typeof p.expiresAt !== 'number' || !Number.isFinite(p.expiresAt) ||
    (p.agentId !== undefined && typeof p.agentId !== 'string')
  ) {
    return { ok: false, code: 'SESSION_INVALID', message: '会话字段无效' };
  }
  if (nowMs >= p.expiresAt) {
    return { ok: false, code: 'SESSION_EXPIRED', message: '会话已过期，请重新开始' };
  }

  return {
    ok: true,
    payload: {
      v: 1,
      sessionId: p.sessionId,
      channel: p.channel,
      userUid: p.userUid,
      purpose: 'point-speak',
      issuedAt: p.issuedAt,
      expiresAt: p.expiresAt,
      ...(p.agentId ? { agentId: p.agentId } : {}),
    },
  };
}
