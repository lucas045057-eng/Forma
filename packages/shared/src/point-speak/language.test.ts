import { describe, expect, it } from 'vitest';
import {
  normalizeColor, readableForeground, validatePointerHistory, validatePointerSample, validateSceneSnapshot, validateStructuredIntent,
  type AudioClipMeta, type Mention,
} from '../deixis.ts';
import { extractMentions, offsetToPageTimeMs, providerWordsToSpans, type ProviderWord } from './mentions.ts';
import { parseIntentByRule } from './intent-rules.ts';

// Archived M0 run R1 (synthetic TTS clip, 16 kHz): per-character words with UTF-8 byte indices.
const R1_TEXT = '这个改成红色。这个改成蓝色。把这个挪到这里。';
const R1_WORDS: ProviderWord[] = ([
  ['这', 0, 3, 800, 1000], ['个', 3, 6, 1000, 1200], ['改', 6, 9, 1200, 1400], ['成', 9, 12, 1400, 1800], ['红', 12, 15, 1800, 2200], ['色。', 15, 21, 2200, 2500],
  ['这', 21, 24, 3000, 3200], ['个', 24, 27, 3200, 3500], ['改', 27, 30, 3500, 3800], ['成', 30, 33, 3800, 4100], ['蓝', 33, 36, 4100, 4400], ['色。', 36, 42, 4400, 4600],
  ['把', 42, 45, 5100, 5300], ['这', 45, 48, 5300, 5500], ['个', 48, 51, 5500, 5900], ['挪', 51, 54, 5900, 6300], ['到', 54, 57, 6300, 6500], ['这', 57, 60, 6500, 6700], ['里。', 60, 66, 6700, 6800],
] as const).map(([text, startIndex, endIndex, startOffsetMs, endOffsetMs]) => ({ text, startIndex, endIndex, startOffsetMs, endOffsetMs }));

const turn = { turnId: 't1', revision: 0 };
const mentionsOf = (text: string, words: ProviderWord[]) => extractMentions(text, providerWordsToSpans(text, words).spans, turn);
/** Per-character words at 100 ms per char, for transcripts written in tests. */
const perChar = (text: string, start = 0): ProviderWord[] => {
  let byte = 0;
  return [...text].map((ch, i) => {
    const len = Buffer.byteLength(ch);
    const w = { text: ch, startIndex: byte, endIndex: byte + len, startOffsetMs: start + i * 100, endOffsetMs: start + i * 100 + 100 };
    byte += len;
    return w;
  });
};

describe('contracts', () => {
  it('requires a point inside the canvas even over an element, and a cleared state on leave', () => {
    expect(validatePointerSample({ seq: 1, timeMs: 0, sceneVersion: 0, elementId: 'btn-buy', point: { x: 1, y: 2 }, kind: 'enter' })).toEqual([]);
    expect(validatePointerSample({ seq: 1, timeMs: 0, sceneVersion: 0, elementId: 'btn-buy', point: null, kind: 'move' })).toContain('sample: move inside the canvas must carry a point');
    expect(validatePointerSample({ seq: 2, timeMs: 5, sceneVersion: 0, elementId: 'btn-buy', point: null, kind: 'leave' }).join()).toMatch(/leave must clear/);
    expect(validatePointerHistory([
      { seq: 2, timeMs: 0, sceneVersion: 0, elementId: null, point: { x: 0, y: 0 }, kind: 'move' },
      { seq: 1, timeMs: 1, sceneVersion: 0, elementId: null, point: { x: 0, y: 0 }, kind: 'move' },
    ])).toEqual(['pointer[1].seq must increase']);
  });

  it('validates scene snapshots including duplicate ids and colours', () => {
    const el = { id: 'a', label: 'A', kind: 'card', x: 0, y: 0, width: 10, height: 10, background: '#fff' };
    expect(validateSceneSnapshot({ version: 0, width: 100, height: 100, elements: [el] })).toEqual([]);
    expect(validateSceneSnapshot({ version: 0, width: 100, height: 100, elements: [el, el] }).join()).toMatch(/duplicates a/);
    expect(validateSceneSnapshot({ version: 0, width: 100, height: 100, elements: [{ ...el, background: 'url(x)' }] }).join()).toMatch(/allowed colour/);
  });

  it('rejects model intents that invent fields, mentions, roles or colours', () => {
    const mentions = [{ id: 'm1', role: 'ENTITY' }, { id: 'm2', role: 'LOCATION' }] as Mention[];
    expect(validateStructuredIntent({ operations: [{ kind: 'move_to', targetMentionId: 'm1', destinationMentionId: 'm2' }] }, mentions)).toEqual([]);
    expect(validateStructuredIntent({ operations: [{ kind: 'set_background', targetMentionId: 'm1', color: 'red', elementId: 'x' }] }, mentions).join()).toMatch(/elementId is not allowed/);
    expect(validateStructuredIntent({ operations: [{ kind: 'set_background', targetMentionId: 'm2', color: 'red' }] }, mentions).join()).toMatch(/ENTITY/);
    expect(validateStructuredIntent({ operations: [{ kind: 'set_background', targetMentionId: 'm9', color: 'red' }] }, mentions).join()).toMatch(/ENTITY/);
    expect(validateStructuredIntent({ operations: [{ kind: 'set_background', targetMentionId: 'm1', color: 'url(evil)' }] }, mentions).join()).toMatch(/colour/);
    expect(validateStructuredIntent({ operations: [{ kind: 'delete', targetMentionId: 'm1' }] }, mentions).join()).toMatch(/not supported/);
    expect(validateStructuredIntent({ operations: [] }, mentions)).toEqual(['intent has no operations']);
    // A model that returns only part of the sentence leaves a mention unexplained.
    const two = [{ id: 'm1', role: 'ENTITY', text: '这个' }, { id: 'm2', role: 'ENTITY', text: '那个' }] as Mention[];
    expect(validateStructuredIntent({ operations: [{ kind: 'set_background', targetMentionId: 'm1', color: 'red' }] }, two).join()).toMatch(/m2 .* not used/);
  });

  it('normalises only palette names and hex colours, and picks a readable foreground', () => {
    expect(normalizeColor('Red')).toBe('#d64541');
    expect(normalizeColor('#ABC')).toBe('#aabbcc');
    expect(normalizeColor('rgb(0,0,0)')).toBeNull();
    expect(normalizeColor('red; background:url(x)')).toBeNull();
    expect(readableForeground('#ffffff')).toBe('#1f1f1f');
    expect(readableForeground('blue')).toBe('#ffffff');
    expect(readableForeground('yellow')).toBe('#1f1f1f');
  });
});

describe('mentions', () => {
  it('converts UTF-8 byte indices of the archived R1 response to UTF-16 spans', () => {
    const { spans, warnings } = providerWordsToSpans(R1_TEXT, R1_WORDS);
    expect(warnings).toEqual([]);
    expect(spans).toHaveLength(19);
    for (const s of spans) expect(R1_TEXT.slice(s.charStart, s.charEnd)).toBe(s.text);
    expect(spans[18]).toMatchObject({ text: '里。', charStart: 20, charEnd: 22, startOffsetMs: 6700 });
  });

  it('keeps repeated 这个 apart, finds 这里 as a location, and uses the provider onset with ±quantum uncertainty', () => {
    const mentions = mentionsOf(R1_TEXT, R1_WORDS);
    expect(mentions.map(m => [m.text, m.role, m.charStart, m.startTimeMs, m.uncertaintyMs])).toEqual([
      ['这个', 'ENTITY', 0, 800, 100], ['这个', 'ENTITY', 7, 3000, 100], ['这个', 'ENTITY', 15, 5300, 100], ['这里', 'LOCATION', 19, 6500, 100],
    ]);
    expect(new Set(mentions.map(m => m.id)).size).toBe(4);
  });

  it('falls back to in-order search for a bad byte span and never invents unlocatable words', () => {
    const words = [{ ...R1_WORDS[0], startIndex: 3, endIndex: 6 }, R1_WORDS[1], { text: '不存在', startIndex: null, endIndex: null, startOffsetMs: 1, endOffsetMs: 2 }];
    const { spans, warnings } = providerWordsToSpans('这个', words);
    expect(spans.map(s => [s.text, s.charStart])).toEqual([['这', 0], ['个', 1]]);
    expect(warnings).toHaveLength(2);
  });

  it('drops the time of a search-located word whose text occurs again, instead of moving it to the wrong 这', () => {
    const text = '这个红，这个蓝';
    const { spans } = providerWordsToSpans(text, [{ text: '这', startIndex: 99, endIndex: 102, startOffsetMs: 1500, endOffsetMs: 1600 }]);
    expect(spans[0]).toMatchObject({ charStart: 0, startOffsetMs: null, source: 'missing' });
    expect(extractMentions(text, spans, turn).map(m => m.startTimeMs)).toEqual([null, null]);
  });

  it('interpolates and widens the onset inside a multi-character word, and leaves missing times null', () => {
    const text = '把这个挪到这里';
    const spans = providerWordsToSpans(text, [
      { text: '把这个', startIndex: 0, endIndex: 9, startOffsetMs: 1000, endOffsetMs: 1600 },
      { text: '挪到', startIndex: 9, endIndex: 15, startOffsetMs: null, endOffsetMs: null },
      { text: '这里', startIndex: 15, endIndex: 21, startOffsetMs: 2000, endOffsetMs: 2200 },
    ]).spans;
    const [entity, place] = extractMentions(text, spans, turn);
    expect(entity.startTimeMs).toBeCloseTo(1000 + 600 / 3); // interpolated inside the word, never shifted later
    expect(entity.uncertaintyMs).toBe(600); // the whole word duration
    expect(place).toMatchObject({ role: 'LOCATION', startTimeMs: 2000, uncertaintyMs: 100 });
    // A long merged word: the estimate must stay inside the word span.
    const merged = providerWordsToSpans('帮我把这个', [{ text: '帮我把这个', startIndex: 0, endIndex: 15, startOffsetMs: 1000, endOffsetMs: 1600 }]).spans;
    const [m] = extractMentions('帮我把这个', merged, turn);
    expect(m.startTimeMs!).toBeGreaterThanOrEqual(1000);
    expect(m.startTimeMs!).toBeLessThan(1600);
    expect(extractMentions('这个', [], turn)[0]).toMatchObject({ startTimeMs: null, uncertaintyMs: null });
  });

  it('finds natural classifiers (这块/那张/这条/那项, 这边/那处) but never the connectives 那么/这么/这样/那样', () => {
    const found = (text: string) => extractMentions(text, [], turn).map(m => [m.text, m.role, m.charStart]);
    expect(found('把这块挪到这边，那张卡片放那处')).toEqual([['这块', 'ENTITY', 1], ['这边', 'LOCATION', 5], ['那张', 'ENTITY', 8], ['那处', 'LOCATION', 13]]);
    expect(found('这条和那项都改成红色')).toEqual([['这条', 'ENTITY', 0], ['那项', 'ENTITY', 3]]);
    expect(found('那么这样改，这么做那样也行')).toEqual([]);
    expect(found('那处理一下这个')).toEqual([['这个', 'ENTITY', 5]]); // 处理 is a verb, not a place
  });

  it('maps clip offsets to page time in the capture frame domain, not the 16 kHz encoded domain', () => {
    const meta: AudioClipMeta = {
      clipId: 'c', sourceSampleRate: 48000, sourceStartFrame: 480000, sourceFrameCount: 96000, encodedSampleRate: 16000, encodedSampleCount: 32000, channels: 1,
      clock: { epochId: 'e', slopeMsPerFrame: 1000 / 48000, offsetMs: 100, mappingUncertaintyMs: 2, captureOffsetMs: null, captureUncertaintyMs: null, method: 'linear-fit', status: 'estimated' },
      resamplingMethod: 'windowed-sinc', resamplingDelayCorrectionMs: 0, format: 'wav-pcm16',
    };
    expect(offsetToPageTimeMs(meta, 850)).toBeCloseTo(100 + 10_000 + 850); // frame 480000 = 10 s after the epoch origin
    expect(offsetToPageTimeMs({ ...meta, clock: { ...meta.clock, status: 'invalid' } }, 850)).toBeNull();
  });
});

describe('deterministic intent rules', () => {
  const parse = (text: string) => parseIntentByRule(text, mentionsOf(text, perChar(text)));

  it('parses two colour clauses and the short form 这个红，这个蓝', () => {
    for (const text of ['这个改成红色，这个改成蓝色', '这个红，这个蓝', '把这个的背景换成红色。把那个变成蓝的']) {
      expect(parse(text)).toEqual({ parserSource: 'deterministic-rule', operations: [
        { kind: 'set_background', targetMentionId: 't1:m1', color: 'red' }, { kind: 'set_background', targetMentionId: 't1:m2', color: 'blue' },
      ] });
    }
  });

  it('parses moves and a colour followed by a move of the same element', () => {
    expect(parse('把这个挪到这里')?.operations).toEqual([{ kind: 'move_to', targetMentionId: 't1:m1', destinationMentionId: 't1:m2' }]);
    expect(parse('这个放那里')?.operations).toEqual([{ kind: 'move_to', targetMentionId: 't1:m1', destinationMentionId: 't1:m2' }]);
    expect(parse('把这个改成绿色然后挪到这里')?.operations).toEqual([
      { kind: 'set_background', targetMentionId: 't1:m1', color: 'green' }, { kind: 'move_to', targetMentionId: 't1:m1', destinationMentionId: 't1:m2' },
    ]);
  });

  it('SC-03: splits unpunctuated fast clauses before each further entity mention', () => {
    const twoColours = [
      { kind: 'set_background', targetMentionId: 't1:m1', color: 'red' }, { kind: 'set_background', targetMentionId: 't1:m2', color: 'blue' },
    ];
    for (const text of ['这个红这个蓝', '这个改成红色这个改成蓝色', '把这个改成红色那个改成蓝色', '这个红把那个改成蓝色', '这个改成红的 这个改成蓝的']) {
      expect(parse(text)).toEqual({ parserSource: 'deterministic-rule', operations: twoColours });
    }
    // Moves are untouched, also when an unpunctuated colour clause precedes them.
    expect(parse('把这个挪到这里')?.operations).toEqual([{ kind: 'move_to', targetMentionId: 't1:m1', destinationMentionId: 't1:m2' }]);
    expect(parse('这个红把那个挪到这里')?.operations).toEqual([
      { kind: 'set_background', targetMentionId: 't1:m1', color: 'red' }, { kind: 'move_to', targetMentionId: 't1:m2', destinationMentionId: 't1:m3' },
    ]);
  });

  it('SC-03: an unpunctuated split never rescues a dangling or self-corrected mention', () => {
    expect(parse('这个这个改成红色')).toBeNull(); // self-correction: the first 这个 is unexplained
    expect(parse('这个红这个')).toBeNull(); // trailing mention without a clause
    expect(parse('那个把这个改成红色')).toBeNull(); // filler 那个 without punctuation is still a mention
    expect(parse('这个红那个这个蓝')).toBeNull();
    expect(parse('这个红这个好看一点')).toBeNull(); // second piece outside the grammar fails the whole turn
    expect(parse('随便这个红')).toBeNull(); // unknown prefix is not dropped by the split
  });

  it('parses an entity followed by a common noun and the new classifiers natively (0 ms rule)', () => {
    const twoColours = [
      { kind: 'set_background', targetMentionId: 't1:m1', color: 'red' }, { kind: 'set_background', targetMentionId: 't1:m2', color: 'blue' },
    ];
    for (const text of ['把这个按钮改成红色，把那张卡片改成蓝色', '这个按钮红这张卡片蓝', '这块元素的背景换成红色，那条组件变成蓝的']) {
      expect(parse(text)).toEqual({ parserSource: 'deterministic-rule', operations: twoColours });
    }
    const move = [{ kind: 'move_to', targetMentionId: 't1:m1', destinationMentionId: 't1:m2' }];
    expect(parse('把这块挪到这边')?.operations).toEqual(move);
    expect(parse('把那个图标移到那处')?.operations).toEqual(move);
    expect(parse('那么把这张卡片放到这儿')?.operations).toEqual(move);
  });

  it('leaves freer sentences with the new mentions to the model fallback instead of failing on "no mention"', () => {
    const text = '这张卡片和这个按钮都换成红色';
    expect(mentionsOf(text, perChar(text)).map(m => m.role)).toEqual(['ENTITY', 'ENTITY']); // reaches intent.ts with mentions
    expect(parse(text)).toBeNull(); // outside the rule grammar → LLM fallback, not a silent guess
    expect(parse('这个按钮按钮改成红色')).toBeNull(); // at most one noun after the mention
    expect(parse('把这里按钮改成红色')).toBeNull(); // a noun after a location does not make it an entity
    expect(parse('这么改成红色')).toBeNull(); // 这么 is not a mention
    expect(parse('那样挪到这边')).toBeNull(); // 那样 is not an entity
  });

  it('returns null instead of guessing', () => {
    expect(parse('这个……这个改成红色')).toBeNull(); // self-correction leaves a mention unexplained
    expect(parse('那个，把这个改成红色')).toBeNull(); // filler 那个 is still a mention
    expect(parse('把这里改成红色')).toBeNull(); // a location cannot be recoloured
    expect(parse('这个改得好看一点')).toBeNull(); // outside the grammar
    expect(parse('改成红色')).toBeNull(); // no mention at all
    expect(parse('这个红色？那个蓝色？')).toBeNull(); // a question is not a command
    expect(parse('这个改成蓝色吗')).toBeNull();
    expect(parse('那个是什么颜色')).toBeNull();
    // 「那么」 is a connective, not a question.
    expect(parse('那么把这个改成红色')?.operations).toEqual([{ kind: 'set_background', targetMentionId: 't1:m1', color: 'red' }]);
  });
});
