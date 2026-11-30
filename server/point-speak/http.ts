// HTTP primitives for stateless Web Request -> Response handlers (origin guard, bounded body reader, errors).

export class ServerHttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function jsonResponse(status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

function parseOriginList(appOrigin: string): string[] {
  return appOrigin
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .map(item => {
      try {
        return new URL(item).origin;
      } catch {
        return '';
      }
    })
    .filter(Boolean);
}

/** Verifies Origin (or Referer origin) against APP_ORIGIN when APP_ORIGIN is configured. */
export function checkOrigin(req: Request, appOrigin: string): void {
  if (!appOrigin.trim()) {
    throw new ServerHttpError(503, 'NOT_CONFIGURED', '服务端缺少配置：APP_ORIGIN');
  }
  const allowed = parseOriginList(appOrigin);
  if (allowed.length === 0) {
    throw new ServerHttpError(503, 'NOT_CONFIGURED', 'APP_ORIGIN 配置无效，必须包含协议和域名');
  }

  const originHeader = req.headers.get('origin')?.trim();
  let candidateOrigin = '';
  if (originHeader && originHeader !== 'null') {
    try {
      candidateOrigin = new URL(originHeader).origin;
    } catch {
      candidateOrigin = '';
    }
  } else {
    const referer = req.headers.get('referer')?.trim();
    if (referer) {
      try {
        candidateOrigin = new URL(referer).origin;
      } catch {
        candidateOrigin = '';
      }
    }
  }

  if (!candidateOrigin || !allowed.includes(candidateOrigin)) {
    throw new ServerHttpError(403, 'FORBIDDEN_ORIGIN', '请求来源未被允许');
  }
}

/** Streams a request body up to `maxBytes`; aborts immediately with 413 if exceeded. */
export async function readLimitedBody(req: Request, maxBytes: number): Promise<Buffer> {
  const headerLen = req.headers.get('content-length');
  if (headerLen !== null) {
    const declared = Number(headerLen);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new ServerHttpError(413, 'REQUEST_TOO_LARGE', `请求体超过 ${Math.round(maxBytes / 1024)} KiB 上限`);
    }
  }
  if (!req.body) return Buffer.alloc(0);

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ServerHttpError(413, 'REQUEST_TOO_LARGE', `请求体超过 ${Math.round(maxBytes / 1024)} KiB 上限`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export async function readJsonBody(req: Request, maxBytes: number): Promise<Record<string, unknown>> {
  const buf = await readLimitedBody(req, maxBytes);
  if (buf.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new ServerHttpError(400, 'INVALID_JSON', '请求体必须是合法 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ServerHttpError(400, 'INVALID_JSON', '请求体必须是 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}
