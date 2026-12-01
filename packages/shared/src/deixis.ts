// 边说边指 shared contracts (TechStack v1.1 §7) and runtime validators.
// Times are milliseconds on the page's performance.now() timeline unless a field says "offset";
// character spans are JavaScript UTF-16 indices.

export type ScenePoint = { x: number; y: number };
export type EvidenceMode = 'live' | 'replay' | 'synthetic';
export type MentionRole = 'ENTITY' | 'LOCATION';

export interface PointerSample {
  seq: number;
  timeMs: number;
  sceneVersion: number;
  elementId: string | null;
  /** Always a valid point while the pointer is inside the canvas, even over an element; null only after `leave`. */
  point: ScenePoint | null;
  kind: 'move' | 'enter' | 'leave' | 'layout';
}

export interface AudioClockMap {
  epochId: string;
  slopeMsPerFrame: number;
  offsetMs: number;
  mappingUncertaintyMs: number | null;
  captureOffsetMs: number | null;
  captureUncertaintyMs: number | null;
  method: string;
  status: 'estimated' | 'calibrated' | 'invalid';
}

export interface AudioClipMeta {
  clipId: string;
  sourceSampleRate: number;
  /** First frame of the clip in the capture AudioContext's epoch frame domain. */
  sourceStartFrame: number;
  sourceFrameCount: number;
  encodedSampleRate: number;
  encodedSampleCount: number;
  channels: 1;
  clock: AudioClockMap;
  resamplingMethod: string | null;
  resamplingDelayCorrectionMs: number | null;
  format: 'wav-pcm16';
}

export interface WordSpan {
  text: string;
  charStart: number;
  charEnd: number;
  startOffsetMs: number | null;
  endOffsetMs: number | null;
  source: 'provider-offset' | 'estimated' | 'missing';
}

export interface Mention {
  id: string;
  turnId: string;
  revision: number;
  charStart: number;
  charEnd: number;
  role: MentionRole;
  text: string;
  /** Centre of the onset uncertainty window on the page timeline; null when the word time is missing. */
  startTimeMs: number | null;
  /** Half-width of the onset window (quantisation + clock mapping); null when unknown. */
  uncertaintyMs: number | null;
}

export type Target = { kind: 'element'; elementId: string } | { kind: 'location'; point: ScenePoint };

export interface BindingEvidence {
  mentionId: string;
  alternatives: Target[];
  reason: string;
  evidenceSeqs: number[];
  /** Heuristic ranking value, never a calibrated probability. */
  score?: number;
  margin?: number;
}

export type Binding = BindingEvidence & (
  | { status: 'resolved'; target: Target }
  | { status: 'ambiguous' | 'unresolved'; target?: never }
);

export type IntentOp =
  | { kind: 'set_background'; targetMentionId: string; color: string }
  | { kind: 'move_to'; targetMentionId: string; destinationMentionId: string };

export interface StructuredIntent {
  operations: IntentOp[];
  parserSource: 'deterministic-rule' | 'llm-fallback';
}

export type EditOp =
  | { kind: 'set_background'; targetMentionId: string; elementId: string; color: string }
  | {
      kind: 'move_to'; targetMentionId: string; destinationMentionId: string; elementId: string;
      requestedPoint: ScenePoint; center: ScenePoint; clamped: boolean;
    };

export interface SceneElement {
  id: string;
  label: string;
  kind: 'button' | 'card';
  /** Top-left corner in canvas CSS pixels. */
  x: number;
  y: number;
  width: number;
  height: number;
  background: string;
}

export interface SceneSnapshot {
  version: number;
  width: number;
  height: number;
  elements: SceneElement[];
}

export interface EditPlan {
  planId: string;
  turnId: string;
  revision: number;
  expectedSceneVersion: number;
  status: 'ready' | 'clarify' | 'unresolved';
  intent: StructuredIntent;
  bindings: Binding[];
  operations: EditOp[];
  /** Why the plan is not ready (empty when ready). */
  issues: string[];
}

export interface AlignmentResponse {
  plan: EditPlan;
  rawTranscript: string;
  normalizedTranscript: string;
  words: WordSpan[];
  mentions: Mention[];
  audioClock: AudioClockMap | null;
  provider: { routeMode: 'agora-led' | 'local-16k-sidecar'; timingProvider: string; timingModel: string; intentParser: string };
  diagnostics: {
    timingRequestMs: number; intentRequestMs: number; configVersion: string; warnings: string[]; redactedProviderEvents: unknown[];
    /** Set when the clip carried no usable speech (VAD triggered by noise): the client ends the turn silently. */
    noSpeech?: 'empty-transcript' | 'words-beyond-clip';
  };
}

// ---------------------------------------------------------------------------------------------
// Runtime validation. Each validator returns a list of problems (empty = valid) so callers can
// report all of them; none throws on malformed input.

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

export function isScenePoint(v: unknown): v is ScenePoint {
  return isObject(v) && finite(v.x) && finite(v.y);
}

export function validatePointerSample(v: unknown, where = 'sample'): string[] {
  if (!isObject(v)) return [`${where}: not an object`];
  const problems: string[] = [];
  if (!Number.isInteger(v.seq)) problems.push(`${where}.seq must be an integer`);
  if (!finite(v.timeMs)) problems.push(`${where}.timeMs must be finite`);
  if (!Number.isInteger(v.sceneVersion)) problems.push(`${where}.sceneVersion must be an integer`);
  if (!['move', 'enter', 'leave', 'layout'].includes(v.kind as string)) problems.push(`${where}.kind is invalid`);
  if (v.elementId !== null && !nonEmpty(v.elementId)) problems.push(`${where}.elementId must be a string or null`);
  if (v.point !== null && !isScenePoint(v.point)) problems.push(`${where}.point must be {x,y} or null`);
  // Hard constraint (TechStack §6.2): inside the canvas a point is always present, also over an element.
  if ((v.kind === 'move' || v.kind === 'enter') && v.point === null) problems.push(`${where}: ${v.kind} inside the canvas must carry a point`);
  if (v.elementId !== null && v.point === null) problems.push(`${where}: elementId without point`);
  if (v.kind === 'leave' && (v.point !== null || v.elementId !== null)) problems.push(`${where}: leave must clear point and elementId`);
  return problems;
}

export function validatePointerHistory(v: unknown): string[] {
  if (!Array.isArray(v)) return ['pointer history must be an array'];
  const problems = v.flatMap((s, i) => validatePointerSample(s, `pointer[${i}]`));
  for (let i = 1; i < v.length && problems.length === 0; i++) {
    if (v[i].seq <= v[i - 1].seq) problems.push(`pointer[${i}].seq must increase`);
    if (v[i].timeMs < v[i - 1].timeMs) problems.push(`pointer[${i}].timeMs must not go backwards`);
  }
  return problems;
}

export function validateSceneSnapshot(v: unknown): string[] {
  if (!isObject(v)) return ['scene: not an object'];
  const problems: string[] = [];
  if (!Number.isInteger(v.version)) problems.push('scene.version must be an integer');
  if (!finite(v.width) || (v.width as number) <= 0) problems.push('scene.width must be positive');
  if (!finite(v.height) || (v.height as number) <= 0) problems.push('scene.height must be positive');
  if (!Array.isArray(v.elements)) return [...problems, 'scene.elements must be an array'];
  const ids = new Set<string>();
  v.elements.forEach((e: unknown, i: number) => {
    const where = `scene.elements[${i}]`;
    if (!isObject(e)) { problems.push(`${where}: not an object`); return; }
    if (!nonEmpty(e.id)) problems.push(`${where}.id must be a non-empty string`);
    else if (ids.has(e.id)) problems.push(`${where}.id duplicates ${e.id}`);
    else ids.add(e.id);
    if (typeof e.label !== 'string') problems.push(`${where}.label must be a string`);
    if (e.kind !== 'button' && e.kind !== 'card') problems.push(`${where}.kind must be button|card`);
    for (const k of ['x', 'y', 'width', 'height'] as const) if (!finite(e[k])) problems.push(`${where}.${k} must be finite`);
    if (finite(e.width) && e.width <= 0) problems.push(`${where}.width must be positive`);
    if (finite(e.height) && e.height <= 0) problems.push(`${where}.height must be positive`);
    if (typeof e.background !== 'string' || normalizeColor(e.background) === null) problems.push(`${where}.background must be an allowed colour`);
  });
  return problems;
}

/** Validates model output (or any untrusted intent) against the mentions of this turn. */
export function validateStructuredIntent(v: unknown, mentions: readonly Mention[]): string[] {
  if (!isObject(v) || !Array.isArray(v.operations)) return ['intent.operations must be an array'];
  if (v.operations.length === 0) return ['intent has no operations'];
  const roles = new Map(mentions.map(m => [m.id, m.role]));
  const problems: string[] = [];
  v.operations.forEach((op: unknown, i: number) => {
    const where = `intent.operations[${i}]`;
    if (!isObject(op)) { problems.push(`${where}: not an object`); return; }
    const allowed = op.kind === 'set_background' ? ['kind', 'targetMentionId', 'color'] : op.kind === 'move_to' ? ['kind', 'targetMentionId', 'destinationMentionId'] : null;
    if (!allowed) { problems.push(`${where}.kind is not supported`); return; }
    for (const key of Object.keys(op)) if (!allowed.includes(key)) problems.push(`${where}.${key} is not allowed`);
    if (roles.get(op.targetMentionId as string) !== 'ENTITY') problems.push(`${where}.targetMentionId must reference an ENTITY mention`);
    if (op.kind === 'set_background' && (typeof op.color !== 'string' || normalizeColor(op.color) === null)) problems.push(`${where}.color is not an allowed colour`);
    if (op.kind === 'move_to' && roles.get(op.destinationMentionId as string) !== 'LOCATION') problems.push(`${where}.destinationMentionId must reference a LOCATION mention`);
  });
  if (v.parserSource !== undefined && v.parserSource !== 'deterministic-rule' && v.parserSource !== 'llm-fallback') problems.push('intent.parserSource is invalid');
  // Every mention of the utterance must be explained; dropping one would let half a sentence execute.
  const used = new Set(v.operations.flatMap((op: unknown) => (isObject(op) ? [op.targetMentionId, op.destinationMentionId] : [])));
  for (const m of mentions) if (!used.has(m.id)) problems.push(`mention ${m.id} (${m.text}) is not used by any operation`);
  return problems;
}

// ---------------------------------------------------------------------------------------------
// Colours: a closed palette plus #rgb/#rrggbb. URLs, functions and arbitrary CSS are rejected.

export const COLOR_PALETTE: Readonly<Record<string, string>> = {
  red: '#d64541', blue: '#2f6fd6', green: '#2f9e5b', yellow: '#f2c230', orange: '#ef8a2c', purple: '#8e55c9',
  pink: '#e86fa3', black: '#1f1f1f', white: '#ffffff', gray: '#8a8a8a', brown: '#8b5a3c', cyan: '#2bb3c0',
};
const COLOR_ALIASES: Readonly<Record<string, string>> = { grey: 'gray' };

/** Returns a lowercase #rrggbb value, or null if the input is not an allowed colour. */
export function normalizeColor(input: string): string | null {
  const v = input.trim().toLowerCase();
  const name = COLOR_ALIASES[v] ?? v;
  if (COLOR_PALETTE[name]) return COLOR_PALETTE[name];
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(v);
  if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`;
  return /^#[0-9a-f]{6}$/.test(v) ? v : null;
}

/** Foreground (#1f1f1f or #ffffff) with the higher WCAG contrast against the background. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map(i => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export function readableForeground(background: string): '#1f1f1f' | '#ffffff' {
  const lum = luminance(normalizeColor(background) ?? '#ffffff');
  const contrastDark = (lum + 0.05) / (luminance('#1f1f1f') + 0.05);
  const contrastWhite = 1.05 / (lum + 0.05);
  return contrastDark >= contrastWhite ? '#1f1f1f' : '#ffffff';
}
