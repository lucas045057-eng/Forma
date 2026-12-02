// Deterministic parser for the trial's restricted commands. Returns null whenever the utterance falls outside the
// grammar (or any mention would be left unexplained) so the caller can use the model fallback or clarify instead.
import type { IntentOp, Mention, StructuredIntent } from '../deixis.ts';

const COLOR_WORDS: ReadonlyArray<[RegExp, string]> = [
  [/^(大?红|赤)/u, 'red'], [/^(蓝|靛)/u, 'blue'], [/^绿/u, 'green'], [/^黄/u, 'yellow'], [/^(橙|橘)/u, 'orange'],
  [/^紫/u, 'purple'], [/^粉/u, 'pink'], [/^黑/u, 'black'], [/^白/u, 'white'], [/^(灰)/u, 'gray'], [/^(棕|咖啡|褐)/u, 'brown'], [/^青/u, 'cyan'],
];
const COLOR_ALT = '大红|红|赤|蓝|靛|绿|黄|橙|橘|紫|粉|黑|白|灰|棕|咖啡|褐|青';
const FILLER = /^(?:嗯|啊|呃|额|哦|唔|好|好的|那么|然后|再|接着|并且|同时|还有|请|麻烦|帮我|给我)+|(?:吧|呢|啊|一下|好了|就行)+$/gu;

// Clause shapes over a token string where mentions are written as ⟨E3⟩ / ⟨L4⟩ (index into the turn's mentions).
const ENTITY = '⟨E(\\d+)⟩';
// An entity mention may be followed by a common noun (「这个按钮」「那张卡片」); it names the same pointed-at element.
const ENTITY_NOUN = '(?:按钮|卡片|元素|组件|图标)?';
const COLOR_RE = new RegExp(`^(?:把|将|给)?(?:${ENTITY}${ENTITY_NOUN})?(?:的)?(?:背景(?:色|颜色)?)?(?:(?:改|换|变|设|涂|调|刷|弄)(?:成|为|做)?)?(?:成)?(${COLOR_ALT})(?:色|颜色)?(?:的)?$`, 'u');
// Fast speech often comes back without punctuation (「这个红这个蓝」). Break before every further (把|将|给)⟨E…⟩ — never
// between 把/将/给 and its entity. Each piece must still be a complete clause on its own, so a dangling mention such
// as the self-correction 「这个这个改成红色」 still fails the whole utterance instead of being guessed.
const ENTITY_CLAUSE_START = /(?<![把将给])(?=(?:把|将|给)?⟨E\d+⟩)/u;
const MOVE_RE = new RegExp(`^(?:把|将)?(?:${ENTITY}${ENTITY_NOUN})?(?:挪|移动|移|放|拖|搬|摆)(?:过去|过来)?(?:到|去|至|在)?⟨L(\\d+)⟩(?:来|去)?$`, 'u');

function colorName(word: string): string | null {
  for (const [re, name] of COLOR_WORDS) if (re.test(word)) return name;
  return null;
}

/**
 * Supported shapes per clause (clauses split on punctuation, 然后/再/接着/并且, and — for unpunctuated fast speech —
 * right before each further entity mention; an entity-less clause refers to the previous clause's entity):
 *   (把)这个/那张…(按钮/卡片/元素/组件/图标)(的背景)(改/换/变/设…)(成)红(色)  → set_background
 *   (把)这个/这块…(按钮/卡片…) 挪/移/移动/放/拖/搬 到 这里/这边/那处…          → move_to
 * Every mention of the turn must be consumed exactly once, otherwise the result is null.
 */
export function parseIntentByRule(transcript: string, mentions: readonly Mention[]): StructuredIntent | null {
  if (mentions.length === 0) return null;
  // A question (「这个红色？」「改成蓝色吗」「什么颜色」) is never an edit command; leave it to the fallback/clarification.
  if (/[？?]|吗|什么|怎么|多少|哪|嘛$/u.test(transcript)) return null;
  // Build the token string, replacing each mention's exact span.
  let tokens = '';
  let cursor = 0;
  const ordered = [...mentions].sort((a, b) => a.charStart - b.charStart);
  ordered.forEach(m => {
    tokens += transcript.slice(cursor, m.charStart) + `⟨${m.role === 'ENTITY' ? 'E' : 'L'}${mentions.indexOf(m)}⟩`;
    cursor = m.charEnd;
  });
  tokens += transcript.slice(cursor);
  const clauses = tokens
    .replace(/\s+/gu, '')
    .split(/[，,。．.；;！!？?、]+|然后|接着|并且|再把|再将/u)
    .flatMap(c => c.split(ENTITY_CLAUSE_START))
    .map(c => c.replace(FILLER, ''))
    .filter(Boolean);
  if (clauses.length === 0) return null;

  const operations: IntentOp[] = [];
  const used = new Set<number>();
  let lastEntity: number | null = null;
  const take = (index: number) => { if (used.has(index)) return false; used.add(index); return true; };

  for (const clause of clauses) {
    const color = COLOR_RE.exec(clause);
    if (color) {
      const entity: number | null = color[1] !== undefined ? Number(color[1]) : lastEntity;
      const name = colorName(color[2]);
      if (entity === null || !name || (color[1] !== undefined && !take(entity))) return null;
      operations.push({ kind: 'set_background', targetMentionId: mentions[entity].id, color: name });
      lastEntity = entity;
      continue;
    }
    const move = MOVE_RE.exec(clause);
    if (move) {
      const entity: number | null = move[1] !== undefined ? Number(move[1]) : lastEntity;
      const location = Number(move[2]);
      if (entity === null || (move[1] !== undefined && !take(entity)) || !take(location)) return null;
      operations.push({ kind: 'move_to', targetMentionId: mentions[entity].id, destinationMentionId: mentions[location].id });
      lastEntity = entity;
      continue;
    }
    return null; // Unknown clause: let the fallback (or clarification) handle the whole utterance.
  }
  if (used.size !== mentions.length) return null; // e.g. self-correction 「这个……这个改成红色」
  return { operations, parserSource: 'deterministic-rule' };
}
