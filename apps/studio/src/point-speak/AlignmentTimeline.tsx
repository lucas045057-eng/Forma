// Diagnostics 「语音指代 × 指针轨迹」 timeline (pure SVG). Upper track: each mention's onset with its ±uncertainty window.
// Lower track: pointer stays on elements A–F. A solid link means the pointer was on the bound target at the onset; a
// dashed link means the target was recovered from the bounded lookback. Unbound mentions get a hollow onset mark.
import type { TimelineModel } from './timeline-model.ts';
import { labelOf } from './scene-model.ts';

const W = 960;
const H = 64;
const X0 = 8;
const X1 = W - 8;
const MENTION_Y = 15;
const MENTION_H = 12;
const POINTER_Y = 40;
const POINTER_H = 14;

const ELEMENT_TONE: Record<string, string> = { A: '#b4532a', B: '#4f6fd6', C: '#8a6a2f', D: '#2f8a6b', E: '#8c5bb5', F: '#c0577a' };
const tone = (elementId: string) => ELEMENT_TONE[labelOf(elementId)] ?? '#71717a';

export function AlignmentTimeline({ model }: { model: TimelineModel }) {
  const span = Math.max(model.toMs - model.fromMs, 1);
  // Clamped: an onset window may reach past a turn that ended inside it; it is pinned to the axis edge.
  const x = (t: number) => X0 + (Math.min(Math.max(t - model.fromMs, 0), span) / span) * (X1 - X0);
  const ms = (t: number) => `${Math.round(t - model.fromMs)} ms`;
  return (
    <figure className="ps-timeline">
      <figcaption>
        <span>语音指代 × 指针轨迹</span>
        <span className="ps-timeline-legend"><i className="is-solid"/>起始时刻命中 <i className="is-dashed"/>回看命中</span>
      </figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label="指代词起始时间与指针悬停区间的对齐时间轴">
        <line className="ps-tl-axis" x1={X0} x2={X1} y1={POINTER_Y + POINTER_H / 2} y2={POINTER_Y + POINTER_H / 2}/>
        {model.stays.map((s, i) => {
          const w = Math.max(x(s.toMs) - x(s.fromMs), 1.5);
          return (
            <g key={`s${i}`}>
              <rect x={x(s.fromMs)} y={POINTER_Y} width={w} height={POINTER_H} rx={3} fill={tone(s.elementId)} opacity={0.85}>
                <title>{`${labelOf(s.elementId)}：${ms(s.fromMs)} – ${ms(s.toMs)}`}</title>
              </rect>
              {w > 16 && <text className="ps-tl-stay" x={x(s.fromMs) + w / 2} y={POINTER_Y + POINTER_H - 3.5}>{labelOf(s.elementId)}</text>}
            </g>
          );
        })}
        {model.links.map(l => (
          <g key={`l${l.mentionId}`}>
            <path className={`ps-tl-link${l.atOnset ? '' : ' is-lookback'}`}
              d={`M${x(l.onsetMs)},${MENTION_Y + MENTION_H} C${x(l.onsetMs)},${POINTER_Y - 4} ${x(l.atMs)},${MENTION_Y + MENTION_H + 4} ${x(l.atMs)},${POINTER_Y}`}/>
            {l.target.kind === 'location' && <circle className="ps-tl-point" cx={x(l.atMs)} cy={POINTER_Y + POINTER_H / 2} r={4}><title>位置落点</title></circle>}
          </g>
        ))}
        {model.mentions.map(m => {
          const bound = !model.unbound.includes(m.id);
          return (
            <g key={m.id}>
              <rect className="ps-tl-window" x={x(m.onsetMs - m.uncertaintyMs)} y={MENTION_Y} width={Math.max(x(m.onsetMs + m.uncertaintyMs) - x(m.onsetMs - m.uncertaintyMs), 2)} height={MENTION_H} rx={3}>
                <title>{`「${m.text}」起始 ${ms(m.onsetMs)}，±${Math.round(m.uncertaintyMs)} ms`}</title>
              </rect>
              <line className={`ps-tl-onset${bound ? '' : ' is-unbound'}`} x1={x(m.onsetMs)} x2={x(m.onsetMs)} y1={MENTION_Y - 2} y2={MENTION_Y + MENTION_H + 2}/>
              <text className="ps-tl-word" x={x(m.onsetMs)} y={MENTION_Y - 4}>{m.text}{bound ? '' : ' ?'}</text>
            </g>
          );
        })}
        <text className="ps-tl-tick" x={X0} y={H - 1}>0 ms</text>
        <text className="ps-tl-tick is-end" x={X1} y={H - 1}>{ms(model.toMs)}</text>
      </svg>
    </figure>
  );
}
