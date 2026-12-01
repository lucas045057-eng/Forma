// Clarification: names the exact mention (「第二个『这个』指 A 还是 B？」) and offers its candidates. Choosing one only
// updates this pending turn locally (confirmCandidate) — nothing is re-recorded or re-transcribed.
import type { Target } from '@spatial/shared/deixis';
import type { PendingTurn } from '@spatial/shared/point-speak';
import { ELEMENT_CONTENT, labelOf } from './scene-model.ts';

const ORDINAL = ['第一个', '第二个', '第三个', '第四个', '第五个', '第六个'];

/** 「A · 立即购买」: the badge the user sees on the canvas plus the element's own caption. */
const elementCaption = (id: string) => (ELEMENT_CONTENT[id] ? `${labelOf(id)} · ${ELEMENT_CONTENT[id].title}` : labelOf(id));

export function ClarifyBar({ pending, onPick, onCancel, error }: { pending: PendingTurn; onPick: (mentionId: string, target: Target) => void; onCancel: () => void; error: string | null }) {
  const open = pending.bindings.filter(b => b.status === 'ambiguous');
  return (
    <div className="ps-clarify" role="dialog" aria-label="确认指代" data-testid="clarify-bar">
      <p className="ps-clarify-title"><i className="ps-led" aria-hidden="true"/>指代有歧义，请点选你指的那一个<small>点选后直接执行，不用重说</small></p>
      {open.map(b => {
        const m = pending.mentions.find(x => x.id === b.mentionId);
        const sameText = pending.mentions.filter(x => x.text === m?.text);
        const ordinal = sameText.length > 1 ? ORDINAL[sameText.findIndex(x => x.id === m?.id)] ?? '' : '';
        return (
          <div key={b.mentionId} className="ps-clarify-row">
            <span className="ps-clarify-q">{ordinal}「{m?.text ?? '指代'}」指的是</span>
            {b.alternatives.map((a, i) => (
              <button key={i} type="button" className="ps-chip" data-testid="clarify-candidate" onClick={() => onPick(b.mentionId, a)}>
                {a.kind === 'element' ? elementCaption(a.elementId) : `位置 ${i + 1}（${Math.round(a.point.x)}, ${Math.round(a.point.y)}）`}
              </button>
            ))}
          </div>
        );
      })}
      <button type="button" className="ps-chip ps-chip-quiet" onClick={onCancel}>都不是，取消本轮</button>
      {error && <p className="ps-error">{error}</p>}
    </div>
  );
}
