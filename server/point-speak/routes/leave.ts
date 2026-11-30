// POST /api/copilot/leave — verifies HMAC sessionToken (compatible with navigator.sendBeacon) and releases session idempotently.
import { leaveAgoraAgent } from '../agora.ts';
import { collectEnvSecrets, missingNames, readPointSpeakEnv, type PointSpeakEnv } from '../env.ts';
import { checkOrigin, jsonResponse, readJsonBody, ServerHttpError } from '../http.ts';
import { toNodeHandler } from '../node-adapter.ts';
import { createRedactor } from '../redact.ts';
import { verifySessionToken } from '../session.ts';

export async function handleLeave(
  req: Request,
  env: PointSpeakEnv = readPointSpeakEnv(),
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const redactor = createRedactor(collectEnvSecrets(env));
  try {
    if (req.method !== 'POST') throw new ServerHttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST 请求');
    checkOrigin(req, env.appOrigin);
    const body = await readJsonBody(req, 64 * 1024);

    const missing = missingNames(env, ['SESSION_SIGNING_SECRET']);
    if (missing.length > 0) {
      throw new ServerHttpError(503, 'NOT_CONFIGURED', `服务端缺少配置：${missing.join(', ')}`);
    }

    const verified = verifySessionToken(body.sessionToken, env.sessionSigningSecret);
    if (!verified.ok) {
      throw new ServerHttpError(401, verified.code, verified.message);
    }
    if (verified.payload.agentId) {
      await leaveAgoraAgent(verified.payload.agentId, env, fetchImpl);
    }
    return jsonResponse(200, { ok: true, sessionId: verified.payload.sessionId });
  } catch (error) {
    if (error instanceof ServerHttpError) {
      return jsonResponse(error.status, { code: error.code, message: redactor.redactString(error.message) });
    }
    return jsonResponse(500, { code: 'INTERNAL_ERROR', message: '结束会话失败' });
  }
}

export default toNodeHandler(req => handleLeave(req), 64 * 1024);
