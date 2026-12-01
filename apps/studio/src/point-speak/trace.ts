// Redacted diagnostics export (PRD FR-07/FR-09): what was said, mention order, time source, candidates, reasons,
// final operations and receipt. Authorisation material (RTC tokens, session tokens, keys, auth headers) never
// leaves the page — also when it sits inside a stringified response body. Audio and the full pointer trajectory
// are exported only when the author explicitly opts in; otherwise the trajectory is limited to the turn window.
import type { AlignmentResponse, AudioClipMeta, EvidenceMode, PointerSample, SceneSnapshot } from '@spatial/shared/deixis';

export interface TraceInput {
  mode: EvidenceMode;
  configVersion: string;
  codeVersion: string | null;
  turnId: string;
  sealReason: string | null;
  intentBeforeTest?: string;
  scene: SceneSnapshot;
  audio: AudioClipMeta | null;
  audioWavBase64?: string | null;
  pointer: PointerSample[];
  /** Page-time window of the turn (speech start − lookback … seal); the default export keeps only this part. */
  turnWindowMs: { from: number; to: number } | null;
  alignment: AlignmentResponse | null;
  receipt: unknown;
  outcome: string;
  timings: Record<string, number | null>;
  extra?: Record<string, unknown>;
}

export interface TraceOptions {
  exportedAt: string;
  /** Author test runs only: include the 16 kHz WAV. */
  includeAudio: boolean;
  /** Author test runs only: include the whole retained pointer history instead of the turn window. */
  includeFullPointer: boolean;
}

const SENSITIVE_KEY = /(token|secret|password|authorization|api[_-]?key|certificate|credential|signature|cookie)/i;
const SENSITIVE_VALUE = /\b(007[A-Za-z0-9+/=]{40,}|pst1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|AIza[0-9A-Za-z_-]{20,}|AQ\.[0-9A-Za-z_-]{20,}|sk-[0-9A-Za-z_-]{20,}|(?:Bearer|Basic)\s+[A-Za-z0-9+/=._-]{8,})/g;
// key=value / "key": "value" pairs inside free text (query strings, logged headers, non-JSON bodies).
const SENSITIVE_PAIR = /(["']?[A-Za-z_-]*(?:token|secret|password|authorization|api[_-]?key|certificate|credential|signature|cookie)["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&}]+)/gi;

// A Cookie / Set-Cookie header value holds several pairs separated by ';' — mask the whole value up to the line end.
const COOKIE_HEADER = /((?:set-)?cookie["']?[ \t]*:[ \t]*)("[^"]*"|[^\r\n]*)/gi;

function redactString(value: string): unknown {
  const trimmed = value.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try { return JSON.stringify(redactForExport(JSON.parse(trimmed))); } catch { /* not JSON: fall through */ }
  }
  return value.replace(COOKIE_HEADER, '$1[REDACTED]').replace(SENSITIVE_VALUE, '[REDACTED]').replace(SENSITIVE_PAIR, '$1[REDACTED]');
}

/** Deep copy with sensitive keys dropped and token-shaped strings masked (including inside stringified JSON). */
export function redactForExport(value: unknown): unknown {
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map(redactForExport);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) if (!SENSITIVE_KEY.test(k)) out[k] = redactForExport(v);
    return out;
  }
  return value;
}

export type ExportedTrace = Record<string, unknown> & { pointerScope: 'full-retained-history' | 'turn-window' | 'none'; audioWavBase64: string | null; audioIncluded: boolean };

export function buildTrace(input: TraceInput, options: TraceOptions): ExportedTrace {
  // Audio is binary data, not text: it is kept out of the redaction pass (masking could corrupt a valid WAV)
  // and attached afterwards only when explicitly requested.
  const { audioWavBase64, pointer, ...rest } = input;
  const window = input.turnWindowMs;
  // Without an explicit opt-in only the turn window is exported; with no window known, nothing is.
  const exportedPointer = options.includeFullPointer ? pointer : !window ? [] : pointer.filter((s, i) => s.timeMs >= window.from && s.timeMs <= window.to
    || (s.timeMs < window.from && (pointer[i + 1]?.timeMs ?? Infinity) > window.from)); // keep the state in effect at the window start
  const redacted = redactForExport({ schema: 'point-speak-trace/v1', exportedAt: options.exportedAt, ...rest, pointer: exportedPointer }) as Record<string, unknown>;
  return {
    ...redacted,
    pointerScope: options.includeFullPointer ? 'full-retained-history' : window ? 'turn-window' : 'none',
    audioWavBase64: options.includeAudio ? audioWavBase64 ?? null : null,
    audioIncluded: options.includeAudio && Boolean(audioWavBase64),
  };
}

/** Human-readable summary lines for the collapsed diagnostics panel. Unknown uncertainty is shown as unknown. */
export function summarize(alignment: AlignmentResponse | null): string[] {
  if (!alignment) return ['no alignment result'];
  const lines = [`原话：${alignment.normalizedTranscript || alignment.rawTranscript}`, `时间来源：${alignment.provider.timingProvider}/${alignment.provider.timingModel}；意图：${alignment.provider.intentParser}`];
  for (const m of alignment.mentions) {
    const b = alignment.plan.bindings.find(x => x.mentionId === m.id);
    const target = b?.status === 'resolved' ? (b.target.kind === 'element' ? b.target.elementId : `(${Math.round(b.target.point.x)}, ${Math.round(b.target.point.y)})`) : b?.status ?? 'none';
    const at = m.startTimeMs == null ? '时间缺失' : `${Math.round(m.startTimeMs)}ms±${m.uncertaintyMs == null ? '未知' : Math.round(m.uncertaintyMs)}`;
    lines.push(`「${m.text}」@${at} → ${target}：${b?.reason ?? ''}`);
  }
  lines.push(`计划：${alignment.plan.status}${alignment.plan.issues.length ? `（${alignment.plan.issues.join('；')}）` : ''}`);
  return lines;
}
