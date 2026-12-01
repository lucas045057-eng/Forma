// Collapsed-by-default diagnostics (PRD FR-07): transcript, mention order, time source, candidates, reasons, final
// operations and timings, plus a redacted JSON export. Audio and the full pointer history are opt-in for author tests.
import { useMemo, useState } from 'react';
import { buildTrace, summarize } from './trace.ts';
import { buildTimeline } from './timeline-model.ts';
import { AlignmentTimeline } from './AlignmentTimeline.tsx';
import type { TurnRecord } from './engine.ts';
import type { PointerHistory } from './pointer-tracker.ts';
import type { SceneSnapshot } from '@spatial/shared/deixis';

interface Props { last: TurnRecord | null; pointer: PointerHistory; scene: SceneSnapshot; configVersion: string }

export function DiagnosticsPanel({ last, pointer, scene, configVersion }: Props) {
  const [includeAudio, setIncludeAudio] = useState(false);
  const [includeFullPointer, setIncludeFullPointer] = useState(false);
  // Display only: reads the turn's own record and never changes the exported trace.
  const timeline = useMemo(() => (last?.alignment && last.request ? buildTimeline({
    mentions: last.alignment.mentions, plan: last.finalPlan ?? last.alignment.plan, pointer: last.request.pointer,
    sceneVersion: last.request.scene.version, window: last.window,
  }) : null), [last]);
  const exportTrace = () => {
    if (!last) return;
    const trace = buildTrace({
      mode: last.alignment?.provider.timingProvider.startsWith('synthetic') ? 'synthetic' : last.evidenceMode,
      configVersion, codeVersion: import.meta.env.VITE_POINT_SPEAK_COMMIT ?? null, turnId: last.turnId, sealReason: last.sealReason,
      // The scene as submitted (the plan's input), not the current one, so the turn can be replayed exactly.
      scene: last.request?.scene ?? scene, audio: last.request?.audio.meta ?? null, audioWavBase64: last.request?.audio.wavBase64 ?? null,
      pointer: includeFullPointer ? pointer.all() : last.request?.pointer ?? [], turnWindowMs: last.window,
      alignment: last.alignment, receipt: last.receipt, outcome: last.outcome, timings: last.timings,
      extra: { finalPlan: last.finalPlan, terminal: last.terminal, sceneAfter: last.sceneAfter },
    }, { exportedAt: new Date().toISOString(), includeAudio, includeFullPointer });
    const url = URL.createObjectURL(new Blob([JSON.stringify(trace, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `point-speak-${last.turnId}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <details className="ps-diagnostics" data-testid="diagnostics">
      <summary><span>诊断</span><small>{last ? `最近一轮 ${last.turnId}` : '转写、指代、候选与耗时'}</small></summary>
      <div className="ps-diag-body">
        {!last ? <p className="ps-diag-empty">还没有完成的一轮。</p> : (
          <>
            {timeline && <AlignmentTimeline model={timeline}/>}
            <ul className="ps-diag-list">{summarize(last.alignment).map((line, i) => <li key={i}>{line}</li>)}</ul>
            <p className="ps-mono">{Object.entries(last.timings).map(([k, v]) => `${k}=${v ?? '—'}`).join('  ')}</p>
            <div className="ps-diag-actions">
              <label><input type="checkbox" checked={includeAudio} onChange={e => setIncludeAudio(e.target.checked)}/> 导出包含 16 kHz 录音（作者测试）</label>
              <label><input type="checkbox" checked={includeFullPointer} onChange={e => setIncludeFullPointer(e.target.checked)}/> 导出完整指针历史（作者测试）</label>
              <button type="button" className="ps-btn ps-btn-sm" onClick={exportTrace}>导出脱敏 JSON</button>
            </div>
          </>
        )}
      </div>
    </details>
  );
}
