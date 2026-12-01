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
  evidenceMode?: 'live' | 'synthetic';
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

export const MAX_REQUEST_BYTES = 2 * 1024 * 1024;

async function postJson<T>(path: string, body: unknown, timeoutMs: number, signal?: AbortSignal, maxBytes = MAX_REQUEST_BYTES): Promise<T> {
  const payload = JSON.stringify(body);
  const bytes = new TextEncoder().encode(payload).length;
  if (bytes > maxBytes) throw new PointSpeakApiError(413, 'REQUEST_TOO_LARGE', `请求过大（${(bytes / 1024 / 1024).toFixed(2)} MiB > ${(maxBytes / 1024 / 1024).toFixed(0)} MiB），请缩短后重说`);
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let res: Response;
  try {
    res = await fetch(path, { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: payload, signal: combined });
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
  if (json === null || typeof json !== 'object') throw new PointSpeakApiError(502, 'BAD_RESPONSE', '服务端返回了无法解析的响应');
  return json as T;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
/** Minimal shape check so a malformed 200 fails the turn instead of breaking the engine. */
export function assertAlignmentResponse(v: unknown): asserts v is AlignmentResponse {
  // Every field the engine, clarification UI and diagnostics read is checked here, before anything enters state.
  const plan = isObj(v) ? v.plan : null;
  const provider = isObj(v) ? v.provider : null;
  const diagnostics = isObj(v) ? v.diagnostics : null;
  const ok = isObj(v) && isObj(plan) && typeof plan.planId === 'string' && typeof plan.turnId === 'string' && typeof plan.revision === 'number'
    && typeof plan.expectedSceneVersion === 'number' && ['ready', 'clarify', 'unresolved'].includes(plan.status as string)
    && Array.isArray(plan.bindings) && Array.isArray(plan.operations) && Array.isArray(plan.issues) && isObj(plan.intent) && Array.isArray(plan.intent.operations)
    && Array.isArray(v.mentions) && v.mentions.every(m => isObj(m) && typeof m.id === 'string' && typeof m.text === 'string')
    && Array.isArray(v.words) && typeof v.rawTranscript === 'string' && typeof v.normalizedTranscript === 'string'
    && isObj(provider) && ['routeMode', 'timingProvider', 'timingModel', 'intentParser'].every(k => typeof provider[k] === 'string')
    && isObj(diagnostics) && typeof diagnostics.timingRequestMs === 'number' && typeof diagnostics.intentRequestMs === 'number' && Array.isArray(diagnostics.warnings)
    && [undefined, 'empty-transcript', 'words-beyond-clip'].includes(diagnostics.noSpeech as string | undefined);
  if (!ok) throw new PointSpeakApiError(502, 'BAD_RESPONSE', '服务端响应缺少必要字段');
}

export const createSession = () => postJson<SessionInfo>('/api/copilot/sessions', {}, 15_000);

export async function alignAndEdit(request: AlignRequest, signal?: AbortSignal): Promise<AlignmentResponse> {
  const json = await postJson<unknown>('/api/align-and-edit', request, 65_000, signal);
  assertAlignmentResponse(json);
  return json;
}

export const leaveSession = (sessionToken: string) => postJson<{ ok: boolean }>('/api/copilot/leave', { sessionToken }, 8_000);

/** Best-effort release on pagehide; the token travels in the body (TechStack §7.2). */
export function leaveSessionBeacon(sessionToken: string): boolean {
  if (typeof navigator === 'undefined' || !navigator.sendBeacon) return false;
  return navigator.sendBeacon('/api/copilot/leave', new Blob([JSON.stringify({ sessionToken })], { type: 'application/json' }));
}
