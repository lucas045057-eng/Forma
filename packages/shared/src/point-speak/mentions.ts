// Provider words → UTF-16 word spans → deictic mentions with page-timeline onsets.
import type { AudioClipMeta, Mention, MentionRole, WordSpan } from '../deixis.ts';

/** A word as returned by the timing provider: indices are UTF-8 BYTE offsets into the transcript (M0 finding). */
export interface ProviderWord {
  text: string;
  startIndex: number | null;
  endIndex: number | null;
  startOffsetMs: number | null;
  endOffsetMs: number | null;
}

/** Maps every UTF-8 byte offset that starts a code point (and the end) to its UTF-16 index. */
function utf8ToUtf16Table(text: string): Map<number, number> {
  const table = new Map<number, number>();
  let byte = 0;
  for (let i = 0; i < text.length;) {
    table.set(byte, i);
    const cp = text.codePointAt(i)!;
    byte += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    i += cp > 0xffff ? 2 : 1;
  }
  table.set(byte, text.length);
  return table;
}

/**
 * Converts provider words to UTF-16 spans. A word whose byte span is out of range, overlaps the previous
 * word or does not decode to its own text falls back to an in-order search; if that fails too the word is
 * dropped with a warning — spans are never invented.
 */
export function providerWordsToSpans(transcript: string, words: readonly ProviderWord[]): { spans: WordSpan[]; warnings: string[] } {
  const table = utf8ToUtf16Table(transcript);
  const spans: WordSpan[] = [];
  const warnings: string[] = [];
  let cursor = 0;
  words.forEach((w, i) => {
    let start = w.startIndex != null ? table.get(w.startIndex) : undefined;
    let end = w.endIndex != null ? table.get(w.endIndex) : undefined;
    const valid = start !== undefined && end !== undefined && start >= cursor && end > start && transcript.slice(start, end) === w.text;
    let positionCertain = true;
    if (!valid) {
      const found = w.text ? transcript.indexOf(w.text, cursor) : -1;
      if (found < 0) { warnings.push(`word[${i}]「${w.text}」could not be located in the transcript; dropped`); return; }
      start = found; end = found + w.text.length;
      // If the text occurs again later, the search may have picked the wrong occurrence: keep the span but never
      // attach this word's time to it (a wrong 「这」 would inherit another mention's onset).
      positionCertain = transcript.indexOf(w.text, found + 1) < 0;
      warnings.push(`word[${i}]「${w.text}」byte span invalid; located by in-order search${positionCertain ? '' : ' (not unique: time dropped)'}`);
    }
    const timed = positionCertain && w.startOffsetMs != null && Number.isFinite(w.startOffsetMs);
    spans.push({
      text: w.text, charStart: start!, charEnd: end!,
      startOffsetMs: timed ? w.startOffsetMs : null,
      endOffsetMs: timed && w.endOffsetMs != null && Number.isFinite(w.endOffsetMs) ? w.endOffsetMs : null,
      source: timed ? 'provider-offset' : 'missing',
    });
    cursor = end!;
  });
  return { spans, warnings };
}

/** Word offset (relative to the uploaded clip) → page time, using the clip's capture-frame clock (TechStack §5.2). */
export function offsetToPageTimeMs(meta: AudioClipMeta, offsetMs: number): number | null {
  if (meta.clock.status === 'invalid' || !Number.isFinite(offsetMs)) return null;
  const sourceFrame = meta.sourceStartFrame + (offsetMs + (meta.resamplingDelayCorrectionMs ?? 0)) * meta.sourceSampleRate / 1000;
  return sourceFrame * meta.clock.slopeMsPerFrame + meta.clock.offsetMs + (meta.clock.captureOffsetMs ?? 0);
}

/** Combined known clock uncertainty for a clip; null components are reported, not treated as zero. */
export function clockUncertaintyMs(meta: AudioClipMeta): { knownMs: number; unknownParts: string[] } {
  const unknownParts: string[] = [];
  let knownMs = 0;
  if (meta.clock.mappingUncertaintyMs == null) unknownParts.push('mapping'); else knownMs += meta.clock.mappingUncertaintyMs;
  if (meta.clock.captureUncertaintyMs == null) unknownParts.push('capture'); else knownMs += meta.clock.captureUncertaintyMs;
  if (meta.resamplingDelayCorrectionMs == null) unknownParts.push('resampling-delay');
  return { knownMs, unknownParts };
}

// ENTITY 这/那 + 个块张条项 (这块、那张卡片), LOCATION 这/那 + 里儿边处 (这边、那处). 么/样 never match, so the
// connectives 那么/这么/这样/那样 stay plain text; 处理 is a verb (「那处理一下」), not a place.
const MENTION_PATTERN = /([这那])([个块张条项]|[里儿边]|处(?!理))/gu;
const ENTITY_CLASSIFIERS = new Set(['个', '块', '张', '条', '项']);
const roleOf = (second: string): MentionRole => (ENTITY_CLASSIFIERS.has(second) ? 'ENTITY' : 'LOCATION');

export interface ExtractOptions {
  turnId: string;
  revision: number;
  /**
   * Provider offset granularity (M0 observed 100 ms steps; whether they are floored or rounded is not documented).
   * The reported offset is used as the onset and the quantum as a symmetric ± uncertainty, which covers both.
   */
  quantumMs?: number;
  /** Known extra uncertainty (clock mapping etc.) added to the half-window. */
  extraUncertaintyMs?: number;
  /** Converts a clip offset to page time; identity when omitted (offset-domain replays and tests). */
  toPageTime?: (offsetMs: number) => number | null;
}

/**
 * Finds 这个/那个/这块/那张/这条/这项 (ENTITY) and 这里/那里/这儿/那儿/这边/那处 (LOCATION) in transcript order. Repeated words are kept
 * as separate mentions. The onset comes from the word span containing the first character: the provider offset
 * itself when the span starts there (per-character providers); when a multi-character word contains it, a linear
 * estimate inside the word with the whole word duration as uncertainty. The onset is never shifted later.
 */
export function extractMentions(transcript: string, spans: readonly WordSpan[], options: ExtractOptions): Mention[] {
  const quantum = options.quantumMs ?? 100;
  const toPage = options.toPageTime ?? ((x: number) => x);
  const mentions: Mention[] = [];
  for (const match of transcript.matchAll(MENTION_PATTERN)) {
    const charStart = match.index!;
    const span = spans.find(s => s.charStart <= charStart && charStart < s.charEnd);
    let onset: number | null = null;
    let halfWindow = quantum;
    if (span?.startOffsetMs != null) {
      if (span.charStart === charStart) onset = span.startOffsetMs;
      else if (span.endOffsetMs != null) {
        const fraction = (charStart - span.charStart) / (span.charEnd - span.charStart);
        onset = span.startOffsetMs + fraction * (span.endOffsetMs - span.startOffsetMs);
        halfWindow = Math.max(quantum, span.endOffsetMs - span.startOffsetMs);
      }
    }
    const pageCentre = onset == null ? null : toPage(onset);
    mentions.push({
      id: `${options.turnId}:m${mentions.length + 1}`,
      turnId: options.turnId,
      revision: options.revision,
      charStart,
      charEnd: charStart + match[0].length,
      role: roleOf(match[2]),
      text: match[0],
      startTimeMs: pageCentre,
      uncertaintyMs: pageCentre == null ? null : halfWindow + (options.extraUncertaintyMs ?? 0),
    });
  }
  return mentions;
}
