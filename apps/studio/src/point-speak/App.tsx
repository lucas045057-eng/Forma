// Trial page: canvas, voice start/stop with 「说完」, one status/transcript/receipt line, clarification, undo/reset
// and collapsed diagnostics — nothing else from the Studio workbench (PRD §3, AC-02). Two capture modes: 自动听写
// (the VAD opens and seals turns) and 按住空格说 (push-to-talk: hold Space or 按住说话, release to submit).
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent } from 'react';
import { PointSpeakEngine, type EngineDeps, type InputMode } from './engine.ts';
import { attachPointerTracker, type PointerTrackerHandle } from './pointer-tracker.ts';
import { PointSpeakScene } from './PointSpeakScene.tsx';
import { ClarifyBar } from './ClarifyBar.tsx';
import { DiagnosticsPanel } from './DiagnosticsPanel.tsx';
import type { Target } from '@spatial/shared/deixis';

const CONNECTION_TEXT = { idle: '未连接', starting: '连接中…', live: '已连接', stopping: '正在断开…', error: '连接失败' } as const;
const MODES: Array<{ mode: InputMode; label: string }> = [{ mode: 'auto', label: '自动听写' }, { mode: 'ptt', label: '按住空格说' }];
/** Display tone only: failures and cancellations must not look like a green success receipt. */
const receiptTone = (receipt: string) => (receipt.startsWith('未执行') ? 'is-fail' : receipt.startsWith('已取消') ? 'is-muted' : 'is-ok');
const isTyping = (t: EventTarget | null) => t instanceof HTMLElement && (['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName) || t.isContentEditable);
const isButton = (t: EventTarget | null) => t instanceof HTMLElement && ['BUTTON', 'SUMMARY'].includes(t.tagName);
const isSpace = (e: KeyboardEvent) => e.code === 'Space' || e.key === ' ';
const isModified = (e: KeyboardEvent) => e.ctrlKey || e.metaKey || e.altKey || e.shiftKey;
/** A mouse click leaves no focus behind, so a later Space/Enter cannot click the same button again. */
const blurClick = (fn: () => void) => (e: MouseEvent<HTMLButtonElement>) => { if (e.detail > 0) e.currentTarget.blur(); fn(); };

export function App({ deps }: { deps: EngineDeps }) {
  const engine = useMemo(() => new PointSpeakEngine(deps), [deps]);
  const view = useSyncExternalStore(engine.subscribe, engine.getView);
  const [hovered, setHovered] = useState<string | null>(null);
  const [clarifyError, setClarifyError] = useState<string | null>(null);
  const tracker = useRef<PointerTrackerHandle | null>(null);
  /** The pointer holding 按住说话 (released by a window-level pointerup, so the canvas still sees the moves). */
  const pttPointer = useRef<number | null>(null);

  const canvasRef = useCallback((el: HTMLDivElement | null) => {
    tracker.current?.dispose();
    tracker.current = el ? attachPointerTracker(el, { history: engine.pointer, sceneVersion: engine.sceneVersion, onHover: setHovered }) : null;
  }, [engine]);

  useEffect(() => {
    const onPageHide = () => engine.pageHide();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || isTyping(e.target)) return;
      if (e.key === 'Escape') { engine.cancelPending(); return; } // also from a focused button and while holding
      if (isSpace(e) && engine.getView().inputMode === 'ptt') {
        // Space talks in this mode: no page scroll and no click on a focused button (Shift+Space included).
        e.preventDefault();
        if (!e.repeat && !isModified(e)) engine.pttPress('key');
        return;
      }
      if (isButton(e.target)) {
        // A focused button keeps one deliberate Enter; a held-down (repeating) Enter or one during a hold clicks nothing.
        if (e.key === 'Enter' && (e.repeat || engine.pttHolding)) e.preventDefault();
        return;
      }
      if (e.repeat || isModified(e)) return;
      if (e.key === 'Enter') { e.preventDefault(); engine.sealManually(); }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (!isSpace(e)) return;
      if (engine.getView().inputMode === 'ptt' && !isTyping(e.target)) e.preventDefault(); // buttons activate on Space keyup
      engine.pttRelease('key'); // only a hold opened by Space ends here, not a mouse hold
    };
    const onPointerUp = (e: PointerEvent) => {
      if (e.pointerId !== pttPointer.current) return;
      pttPointer.current = null;
      engine.pttRelease('pointer');
    };
    // A release outside the window may never arrive: the owner pointer showing up again with its primary button no
    // longer down (a move, or a new press) ends the hold first (review r2).
    const onPointerSeen = (e: PointerEvent) => { if (e.pointerId === pttPointer.current && (e.type === 'pointerdown' || (e.buttons & 1) === 0)) onPointerUp(e); };
    // Never stay recording when the key-up / pointer-up can no longer arrive (window switched away or page hidden).
    const releaseAll = () => { pttPointer.current = null; engine.pttRelease('any'); };
    const onVisibility = () => { if (document.visibilityState === 'hidden') releaseAll(); };
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    window.addEventListener('pointermove', onPointerSeen, { capture: true, passive: true });
    window.addEventListener('pointerdown', onPointerSeen, { capture: true });
    window.addEventListener('blur', releaseAll);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      window.removeEventListener('pointermove', onPointerSeen, { capture: true });
      window.removeEventListener('pointerdown', onPointerSeen, { capture: true });
      window.removeEventListener('blur', releaseAll);
      document.removeEventListener('visibilitychange', onVisibility);
      void engine.stop();
    };
  }, [engine]);

  const live = view.connection === 'live';
  const ptt = view.inputMode === 'ptt';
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
          <span className="ps-mode" role="group" aria-label="收音模式">
            {MODES.map(m => (
              <button key={m.mode} type="button" className="ps-mode-btn" aria-pressed={view.inputMode === m.mode} data-testid={`mode-${m.mode}`} onClick={blurClick(() => engine.setInputMode(m.mode))}>{m.label}</button>
            ))}
          </span>
          {ptt
            ? <button type="button" className={`ps-btn ps-btn-primary ps-ptt${view.turn.phase === 'capturing' ? ' is-holding' : ''}`} data-testid="ptt"
                disabled={!live || (view.turn.phase !== 'listening' && view.turn.phase !== 'capturing')}
                onPointerDown={e => {
                  if (e.button !== 0) return;
                  e.preventDefault(); // no focus, no text selection
                  // No pointer capture (touch captures implicitly, on the element actually hit — maybe the <kbd>):
                  // moves over the canvas must reach its tracker.
                  for (const el of [e.target, e.currentTarget]) if (el instanceof Element && el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
                  // Only the press that opened the hold owns it: a second finger cannot take the release over.
                  if (engine.pttPress('pointer')) pttPointer.current = e.pointerId;
                }}
                onGotPointerCapture={e => { if (e.target instanceof Element) e.target.releasePointerCapture(e.pointerId); }}>按住说话 <kbd aria-hidden="true">Space</kbd></button>
            : <button type="button" className="ps-btn" onClick={blurClick(() => engine.sealManually())} disabled={!live || view.turn.phase !== 'capturing'} title="快捷键 Enter">说完 <kbd aria-hidden="true">↵</kbd></button>}
          <button type="button" className="ps-btn" onClick={blurClick(() => engine.undo())} disabled={view.scene.past.length === 0} aria-label="撤销上一轮" title="撤销上一轮">撤销</button>
          <button type="button" className="ps-btn" onClick={blurClick(() => engine.reset())}>重置</button>
          <span className="ps-mode-hint">环境较吵时可切换按住空格说</span>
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
