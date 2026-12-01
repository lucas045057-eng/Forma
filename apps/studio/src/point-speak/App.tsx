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
/** Display tone only: failures and cancellations must not look like a green success receipt. */
const receiptTone = (receipt: string) => (receipt.startsWith('未执行') ? 'is-fail' : receipt.startsWith('已取消') ? 'is-muted' : 'is-ok');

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
      if (e.isComposing) return;
      if (e.repeat) {
        if (e.key === 'Enter' || e.code === 'Space') e.preventDefault();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) {
        if ((e.code === 'Space' || e.key === 'Enter') && e.target instanceof HTMLButtonElement) e.preventDefault();
        return;
      }
      if (e.key === 'Escape') { engine.cancelPending(); return; }
      if (e.target instanceof HTMLElement && ['INPUT', 'TEXTAREA', 'BUTTON', 'SUMMARY'].includes(e.target.tagName)) return;
      const snap = engine.getView();
      if (e.code === 'Space' && snap.inputMode === 'manual' && snap.connection === 'live') {
        e.preventDefault();
        if (snap.turn.phase === 'capturing') engine.sealManually();
        else if (snap.turn.phase === 'listening') engine.startManualTurn();
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        if (snap.inputMode === 'manual' && snap.turn.phase === 'listening') engine.startManualTurn();
        else engine.sealManually();
      }
    };
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('pagehide', onPageHide); window.removeEventListener('keydown', onKey); void engine.stop(); };
  }, [engine]);

  const live = view.connection === 'live';
  const manual = view.inputMode === 'manual';
  const blurClick = (fn: () => void) => (e: React.MouseEvent<HTMLButtonElement>) => { if (e.detail > 0) e.currentTarget.blur(); fn(); };
  const onPick = (mentionId: string, target: Target) => setClarifyError(engine.confirm(mentionId, target));

  return (
    <main className="ps-page">
      <header className="ps-header">
        <div className="ps-brandmark">
          <span className="ps-logo" aria-hidden="true">F</span>
          <div>
            <h1 className="ps-title">边说边指</h1>
            <p className="ps-hint">指着画布上的元素 A–F 或留白处，同时开口说：</p>
            <p className="ps-phrases"><span>「这个改成红色，这个改成蓝色」</span><span>「把这个挪到这里」</span></p>
          </div>
        </div>
        <div className="ps-controls">
          <span className={`ps-conn is-${view.connection}`} data-testid="connection"><i className="ps-led" aria-hidden="true"/>{CONNECTION_TEXT[view.connection]}{view.rtc && live ? ` · RTC ${view.rtc}` : ''}</span>
          {live || view.connection === 'stopping' || view.connection === 'starting'
            ? <button type="button" className="ps-btn" onClick={blurClick(() => void engine.stop())} disabled={view.connection === 'stopping'}>停止</button>
            : <button type="button" className="ps-btn ps-btn-primary" onClick={blurClick(() => void engine.start())} data-testid="start">开始（允许麦克风）</button>}
          <button type="button" className={`ps-btn ${manual ? 'is-active' : ''}`} aria-pressed={manual} onClick={blurClick(() => engine.toggleInputMode())} data-testid="input-mode" title="嘈杂或空调环境下开启：不自动抢麦，按空格键开始与结束本句">按键说话</button>
          {manual && view.turn.phase !== 'capturing'
            ? <button type="button" className="ps-btn ps-btn-primary" onClick={blurClick(() => engine.startManualTurn())} disabled={!live || view.turn.phase !== 'listening'} data-testid="manual-talk" title="快捷键 Space / Enter">开始说 <kbd aria-hidden="true">Space</kbd></button>
            : <button type="button" className="ps-btn" onClick={blurClick(() => engine.sealManually())} disabled={!live || view.turn.phase !== 'capturing'} title="快捷键 Space / Enter">说完 <kbd aria-hidden="true">↵</kbd></button>}
          <button type="button" className="ps-btn" onClick={blurClick(() => engine.undo())} disabled={view.scene.past.length === 0} aria-label="撤销上一轮" title="撤销上一轮">撤销</button>
          <button type="button" className="ps-btn" onClick={blurClick(() => engine.reset())}>重置</button>
        </div>
      </header>
      {view.error && <p className="ps-error" role="alert">{view.error}</p>}
      <section className="ps-status" aria-live="polite" data-testid="status">
        <span className={`ps-phase is-${view.turn.phase}`}><i className="ps-led" aria-hidden="true"/>{view.status}</span>
        {view.turn.phase === 'processing' && <span className="ps-substatus">正在定位指代词时间…</span>}
        {view.transcript && <span className="ps-transcript">「{view.transcript}」</span>}
        {view.receipt && <span className={`ps-receipt ${receiptTone(view.receipt)}`} data-testid="receipt">{view.receipt}</span>}
      </section>
      {view.pending && <ClarifyBar pending={view.pending} onPick={onPick} onCancel={() => engine.cancelPending()} error={clarifyError}/>}
      <div className="ps-stage">
        <PointSpeakScene scene={view.scene.current} hovered={hovered} highlights={view.highlights} landing={view.landing} canvasRef={canvasRef}/>
      </div>
      <DiagnosticsPanel last={view.last} pointer={engine.pointer} scene={view.scene.current} configVersion={deps.configVersion}/>
    </main>
  );
}
