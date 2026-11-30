// POST /api/copilot/sessions — creates a stateless isolated Agora RTC session (no muted background MLLM agent).
import { createRtcSession } from '../agora.ts';
import { collectEnvSecrets, readPointSpeakEnv, type PointSpeakEnv } from '../env.ts';
import { checkOrigin, jsonResponse, ServerHttpError } from '../http.ts';
import { toNodeHandler } from '../node-adapter.ts';
import { createRedactor } from '../redact.ts';

export async function handleSessions(req: Request, env: PointSpeakEnv = readPointSpeakEnv()): Promise<Response> {
  const redactor = createRedactor(collectEnvSecrets(env));
  try {
    if (req.method !== 'POST') throw new ServerHttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST 请求');
    checkOrigin(req, env.appOrigin);
    const session = createRtcSession(env);
    return jsonResponse(200, session);
  } catch (error) {
    if (error instanceof ServerHttpError) {
      return jsonResponse(error.status, { code: error.code, message: redactor.redactString(error.message) });
    }
    return jsonResponse(500, { code: 'INTERNAL_ERROR', message: '创建会话失败' });
  }
}

export default toNodeHandler(req => handleSessions(req), 64 * 1024);
