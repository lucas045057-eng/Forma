// The controlled 「木间香薰商品页」 canvas. Decorative content is static; editable instances come from the
// SceneSnapshot (absolute CSS-pixel boxes), so a recolour or move is a pure re-render of declarative state.
import type { ReactNode } from 'react';
import { readableForeground, type SceneElement, type SceneSnapshot } from '@spatial/shared/deixis';
import type { LandingMarker } from '@spatial/shared/point-speak';
import { BLANK_ZONE, CANVAS, ELEMENT_CONTENT } from './scene-model.ts';
import { LandingMarkers } from './LandingMarkers.tsx';

interface Props {
  scene: SceneSnapshot;
  hovered: string | null;
  highlights: string[];
  landing: LandingMarker[];
  canvasRef: (el: HTMLDivElement | null) => void;
}

/** One shared component renders all three button instances (A–C); identity is the data-el-id, not the component. */
function SceneButton({ el, children }: { el: SceneElement; children: ReactNode }) {
  return <div className="ps-el ps-button" data-el-id={el.id} style={boxStyle(el)}>{children}</div>;
}

function SceneCard({ el }: { el: SceneElement }) {
  const c = ELEMENT_CONTENT[el.id];
  return (
    <div className="ps-el ps-card" data-el-id={el.id} style={boxStyle(el)}>
      <span className="ps-card-number">{c?.number}</span>
      <strong>{c?.title}</strong>
      <p>{c?.text}</p>
    </div>
  );
}

const boxStyle = (el: SceneElement) => ({ left: el.x, top: el.y, width: el.width, height: el.height, background: el.background, color: readableForeground(el.background) });

export function PointSpeakScene({ scene, hovered, highlights, landing, canvasRef }: Props) {
  return (
    <div className="ps-canvas" ref={canvasRef} data-testid="ps-canvas" data-scene-version={scene.version} style={{ width: CANVAS.width, height: CANVAS.height }}>
      <div className="ps-decor" aria-hidden="true">
        <div className="ps-nav"><span className="ps-brand">木间<small>MUJIAN / SCENT &amp; LIVING</small></span><span>关于这缕香气</span></div>
        <div className="ps-hero-copy">
          <p className="ps-eyebrow">A LITTLE SPACE TO BREATHE</p>
          <h1>给生活，<br/>留一点香气。</h1>
          <p className="ps-intro">把森林的温柔带回家。木间 · 雪松无火香薰。</p>
          <div className="ps-price">¥ 168 <span>/ 100 mL · 雪松与佛手柑</span></div>
        </div>
        <div className="ps-art">
          <div className="ps-halo"/>
          <div className="ps-reeds"><i/><i/><i/><i/><i/></div>
          <div className="ps-bottle"><div className="ps-cap"/><div className="ps-label">木间<span>CEDARWOOD · 100 mL</span></div></div>
          <div className="ps-plinth"/>
          <p className="ps-art-note">N°01 · 雪松与佛手柑</p>
        </div>
        <div className="ps-band"><p className="ps-eyebrow">SMALL RITUALS, EVERY DAY</p><h2>不必远行，也能亲近自然。</h2></div>
        <div className="ps-blank" style={{ left: BLANK_ZONE.x, top: BLANK_ZONE.y, width: BLANK_ZONE.width, height: BLANK_ZONE.height }}><span>留白</span><small>可以把元素挪到这里</small></div>
      </div>
      {scene.elements.map(el => {
        const c = ELEMENT_CONTENT[el.id];
        const node = el.kind === 'button' ? <SceneButton key={el.id} el={el}>{c?.title ?? el.id}</SceneButton> : <SceneCard key={el.id} el={el}/>;
        return node;
      })}
      <div className="ps-overlay" aria-hidden="true">
        {scene.elements.map(el => (
          <span key={el.id} className={`ps-badge${hovered === el.id ? ' is-hover' : ''}${highlights.includes(el.id) ? ' is-candidate' : ''}`} style={{ left: el.x - 10, top: el.y - 10 }}>{el.label}</span>
        ))}
        {scene.elements.filter(el => highlights.includes(el.id) || hovered === el.id).map(el => (
          <span key={`ring-${el.id}`} className={`ps-ring${highlights.includes(el.id) ? ' is-candidate' : ''}`} style={{ left: el.x - 4, top: el.y - 4, width: el.width + 8, height: el.height + 8 }}/>
        ))}
        <LandingMarkers markers={landing}/>
      </div>
    </div>
  );
}
