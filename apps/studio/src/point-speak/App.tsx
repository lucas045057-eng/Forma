// Trial page: canvas, voice start/stop with 「说完」, one status/transcript/receipt line, clarification, undo/reset
// and collapsed diagnostics — nothing else from the Studio workbench (PRD §3, AC-02).
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { PointSpeakEngine, type EngineDeps } from './engine.ts';
import { attachPointerTracker, type PointerTrackerHandle } from './pointer-tracker.ts';
import { PointSpeakScene } from './PointSpeakScene.tsx';
import { ClarifyBar } from './ClarifyBar.tsx';
import { DiagnosticsPanel } from './DiagnosticsPanel.tsx';
import type { Target } from '@spatial/shared/deixis';

const CONNECTION_TEXT = { idle: '未连接', starting: '连接中…', live: '已连接', stopping: '正在断开…', error: '连接失败' } as const;

export function App({ deps }: { deps: EngineDeps }) {
  const engine = useMemo(() => new PointSpeakEngine(deps), [deps]);
  const view = useSyncExternalStore(engine.subscribe, engine.getView);
  const [hovered, setHovered] = useState<string | null>(null);
  const [clarifyError, setClarifyError] = useState<string | null>(null);
  const tracker = useRef<PointerTrackerHandle | null>(null);

  const canvasRef = useCallback((el: HTMLDivElement | null) => {
    tracker.current?.dispose();
    tracker.current = el ? attachPointerTracker(el, { history: engine.pointer, sceneVersion: engine.sceneVersion, onHover: setHovered }) : null;
  }, [engine]);

  useEffect(() => {
    const onPageHide = () => engine.pageHide();
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLElement && ['INPUT', 'TEXTAREA', 'BUTTON', 'SUMMARY'].includes(e.target.tagName)) return;
      if (e.key === 'Enter') { e.preventDefault(); engine.sealManually(); }
      if (e.key === 'Escape') engine.cancelPending();
    };
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('pagehide', onPageHide); window.removeEventListener('keydown', onKey); void engine.stop(); };
  }, [engine]);

  const live = view.connection === 'live';
  const onPick = (mentionId: string, target: Target) => setClarifyError(engine.confirm(mentionId, target));

  return (
    <main className="ps-page">
      <header className="ps-header">
        <div>
          <h1 className="ps-title">边说边指</h1>
          <p className="ps-hint">移动指针指着元素或空白处，同时说话。例如：指着 A 说「这个改成红色」，再指着 B 说「这个改成蓝色」；或指着 C 说「把这个挪到这里」并指向留白区。</p>
        </div>
        <div className="ps-controls">
          <span className={`ps-conn is-${view.connection}`} data-testid="connection">{CONNECTION_TEXT[view.connection]}{view.rtc && live ? ` · RTC ${view.rtc}` : ''}</span>
          {live || view.connection === 'stopping'
            ? <button type="button" className="ps-btn" onClick={() => void engine.stop()} disabled={view.connection === 'stopping'}>停止</button>
            : <button type="button" className="ps-btn ps-btn-primary" onClick={() => void engine.start()} disabled={view.connection === 'starting'} data-testid="start">开始（允许麦克风）</button>}
          <button type="button" className="ps-btn" onClick={() => engine.sealManually()} disabled={!live || view.turn.phase !== 'capturing'} title="快捷键 Enter">说完</button>
          <button type="button" className="ps-btn" onClick={() => engine.undo()} disabled={view.scene.past.length === 0}>撤销上一轮</button>
          <button type="button" className="ps-btn" onClick={() => engine.reset()}>重置</button>
        </div>
      </header>
      {view.error && <p className="ps-error" role="alert">{view.error}</p>}
      <section className="ps-status" aria-live="polite" data-testid="status">
        <span className={`ps-phase is-${view.turn.phase}`}>{view.status}</span>
        {view.transcript && <span className="ps-transcript">「{view.transcript}」</span>}
        {view.receipt && <span className="ps-receipt" data-testid="receipt">{view.receipt}</span>}
      </section>
      {view.pending && <ClarifyBar pending={view.pending} onPick={onPick} onCancel={() => engine.cancelPending()} error={clarifyError}/>}
      <div className="ps-stage">
        <PointSpeakScene scene={view.scene.current} hovered={hovered} highlights={view.highlights} landing={view.landing} canvasRef={canvasRef}/>
      </div>
      <DiagnosticsPanel last={view.last} pointer={engine.pointer} scene={view.scene.current} configVersion={deps.configVersion}/>
    </main>
  );
}
