// Redacted diagnostics export (PRD FR-07/FR-09): what was said, mention order, time source, candidates, reasons,
// final operations and receipt. Authorisation material (RTC tokens, session tokens, keys, auth headers) never
// leaves the page; audio is included only when the author explicitly opts in.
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
  alignment: AlignmentResponse | null;
  receipt: unknown;
  outcome: string;
  timings: Record<string, number | null>;
  extra?: Record<string, unknown>;
}

const SENSITIVE_KEY = /(token|secret|password|authorization|api[_-]?key|certificate|credential|signature|cookie)/i;
const SENSITIVE_VALUE = /\b(007[A-Za-z0-9+/=]{40,}|AIza[0-9A-Za-z_-]{20,}|AQ\.[0-9A-Za-z_-]{20,}|sk-[0-9A-Za-z_-]{20,}|(?:Bearer|Basic)\s+[A-Za-z0-9+/=._-]{8,})/g;

/** Deep copy with sensitive keys dropped and token-shaped strings masked. */
export function redactForExport(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(SENSITIVE_VALUE, '[REDACTED]');
  if (Array.isArray(value)) return value.map(redactForExport);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) if (!SENSITIVE_KEY.test(k)) out[k] = redactForExport(v);
    return out;
  }
  return value;
}

export function buildTrace(input: TraceInput, options: { includeAudio: boolean; exportedAt: string }) {
  const { audioWavBase64, ...rest } = input;
  const trace = {
    schema: 'point-speak-trace/v1',
    exportedAt: options.exportedAt,
    ...rest,
    audioWavBase64: options.includeAudio ? audioWavBase64 ?? null : null,
    audioIncluded: options.includeAudio && Boolean(audioWavBase64),
  };
  return redactForExport(trace) as typeof trace;
}

/** Human-readable summary lines for the collapsed diagnostics panel. */
export function summarize(alignment: AlignmentResponse | null): string[] {
  if (!alignment) return ['no alignment result'];
  const lines = [`原话：${alignment.rawTranscript}`, `时间来源：${alignment.provider.timingProvider}/${alignment.provider.timingModel}；意图：${alignment.provider.intentParser}`];
  for (const m of alignment.mentions) {
    const b = alignment.plan.bindings.find(x => x.mentionId === m.id);
    const target = b?.status === 'resolved' ? (b.target.kind === 'element' ? b.target.elementId : `(${Math.round(b.target.point.x)}, ${Math.round(b.target.point.y)})`) : b?.status ?? 'none';
    lines.push(`「${m.text}」@${m.startTimeMs == null ? '—' : `${Math.round(m.startTimeMs)}ms±${Math.round(m.uncertaintyMs ?? 0)}`} → ${target}：${b?.reason ?? ''}`);
  }
  lines.push(`计划：${alignment.plan.status}${alignment.plan.issues.length ? `（${alignment.plan.issues.join('；')}）` : ''}`);
  return lines;
}
