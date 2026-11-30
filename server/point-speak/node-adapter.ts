// Adapter from Node IncomingMessage/ServerResponse (Vercel Functions & local dev server) to Web Request/Response.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { jsonResponse, ServerHttpError } from './http.ts';

export type WebRouteHandler = (req: Request) => Promise<Response>;

function readNodeBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const rawLen = req.headers['content-length'];
  if (rawLen !== undefined) {
    const declared = Number(rawLen);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return Promise.reject(new ServerHttpError(413, 'REQUEST_TOO_LARGE', `请求体超过 ${Math.round(maxBytes / 1024)} KiB 上限`));
    }
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        if (typeof req.pause === 'function') req.pause();
        fail(new ServerHttpError(413, 'REQUEST_TOO_LARGE', `请求体超过 ${Math.round(maxBytes / 1024)} KiB 上限`));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, total));
    };

    const onError = (err: Error) => fail(err);

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

export function toNodeHandler(handler: WebRouteHandler, maxBytes: number) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const host = req.headers.host || 'localhost';
      const protoHeader = req.headers['x-forwarded-proto'];
      const proto = typeof protoHeader === 'string' && protoHeader ? protoHeader.split(',')[0].trim() : 'http';
      const url = new URL(req.url || '/', `${proto}://${host}`).toString();
      const method = (req.method || 'GET').toUpperCase();

      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else {
          headers.set(k, v);
        }
      }

      const ac = new AbortController();
      if (typeof req.on === 'function') {
        req.on('close', () => {
          if (!req.complete) ac.abort();
        });
      }
      if (typeof res.on === 'function') {
        res.on('close', () => {
          if (!res.writableEnded) ac.abort();
        });
      }

      const hasBody = method !== 'GET' && method !== 'HEAD';
      const bodyBuf = hasBody ? await readNodeBody(req, maxBytes) : undefined;
      const webReq = new Request(url, {
        method,
        headers,
        body: bodyBuf && bodyBuf.length > 0 ? new Uint8Array(bodyBuf) : undefined,
        signal: ac.signal,
      });

      const webRes = await handler(webReq);
      if (res.destroyed || res.writableEnded) return;
      res.statusCode = webRes.status;
      webRes.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });
      const outBuf = Buffer.from(await webRes.arrayBuffer());
      if (!res.destroyed && !res.writableEnded) res.end(outBuf);
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      const isTooLarge = error instanceof ServerHttpError && error.status === 413;
      const errRes =
        error instanceof ServerHttpError
          ? jsonResponse(error.status, { code: error.code, message: error.message })
          : jsonResponse(500, { code: 'INTERNAL_ERROR', message: '服务端内部错误' });
      res.statusCode = errRes.status;
      errRes.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });
      if (isTooLarge) res.setHeader('Connection', 'close');
      res.end(Buffer.from(await errRes.arrayBuffer()));
    }
  };
}
