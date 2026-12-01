// Visual landing markers (PRD FR-05, TechStack §6.2): a crosshair at the requested point; when the move was clamped
// to keep the element inside the canvas, a second dot marks the actual centre with a dashed link between them.
import type { LandingMarker } from '@spatial/shared/point-speak';

export function LandingMarkers({ markers }: { markers: LandingMarker[] }) {
  return (
    <>
      {markers.map((m, i) => (
        <span key={`${m.elementId}-${i}`} className="ps-landing" data-testid="landing-marker">
          <span className="ps-cross" style={{ left: m.requestedPoint.x, top: m.requestedPoint.y }}><i className="ps-cross-pulse"/></span>
          {m.clamped && (
            <>
              <svg className="ps-clamp-link" width="100%" height="100%"><line x1={m.requestedPoint.x} y1={m.requestedPoint.y} x2={m.center.x} y2={m.center.y}/></svg>
              <span className="ps-dot" style={{ left: m.center.x, top: m.center.y }} title="实际落点（已限制在画布内）"/>
            </>
          )}
        </span>
      ))}
    </>
  );
}
