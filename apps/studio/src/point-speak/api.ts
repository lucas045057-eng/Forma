// Network boundary of the trial page (the only point-speak module allowed to call fetch). Same-origin JSON calls
// with timeouts; HTTP 200 alignment responses still carry plan.status, which the caller must check.
import type { AlignmentResponse, AudioClipMeta, PointerSample, SceneSnapshot } from '@spatial/shared/deixis';

export interface SessionInfo {
  appId: string;
  channel: string;
  uid: number;
  rtcToken: string;
  sessionToken: string;
  expiresAt: number;
}

export interface AlignRequest {
  sessionToken: string;
  turnId: string;
  revision: number;
  configVersion: string;
  audio: { wavBase64: string; meta: AudioClipMeta };
  pointer: PointerSample[];
  scene: SceneSnapshot;
}

export class PointSpeakApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

async function postJson<T>(path: string, body: unknown, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let res: Response;
  try {
    res = await fetch(path, { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: combined });
  } catch (error) {
    if (signal?.aborted) throw new PointSpeakApiError(0, 'ABORTED', '请求已取消');
    if (timeout.aborted) throw new PointSpeakApiError(0, 'TIMEOUT', `请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
    throw new PointSpeakApiError(0, 'NETWORK', error instanceof Error ? error.message : '网络错误');
  }
  const text = await res.text();
  let json: unknown = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON error body */ }
  if (!res.ok) {
    const detail = json && typeof json === 'object' ? (json as { code?: string; message?: string }) : {};
    throw new PointSpeakApiError(res.status, detail.code ?? `HTTP_${res.status}`, detail.message ?? `请求失败（HTTP ${res.status}）`);
  }
  return json as T;
}

export const createSession = () => postJson<SessionInfo>('/api/copilot/sessions', {}, 15_000);

export const alignAndEdit = (request: AlignRequest, signal?: AbortSignal) => postJson<AlignmentResponse>('/api/align-and-edit', request, 65_000, signal);

export const leaveSession = (sessionToken: string) => postJson<{ ok: boolean }>('/api/copilot/leave', { sessionToken }, 8_000);

/** Best-effort release on pagehide; the token travels in the body (TechStack §7.2). */
export function leaveSessionBeacon(sessionToken: string): boolean {
  if (typeof navigator === 'undefined' || !navigator.sendBeacon) return false;
  return navigator.sendBeacon('/api/copilot/leave', new Blob([JSON.stringify({ sessionToken })], { type: 'application/json' }));
}
