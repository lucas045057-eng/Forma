// Collapsed-by-default diagnostics (PRD FR-07): transcript, mention order, time source, candidates, reasons, final
// operations and timings, plus a redacted JSON export. Audio and the full pointer history are opt-in for author tests.
import { useState } from 'react';
import { buildTrace, summarize } from './trace.ts';
import type { TurnRecord } from './engine.ts';
import type { PointerHistory } from './pointer-tracker.ts';
import type { SceneSnapshot } from '@spatial/shared/deixis';

interface Props { last: TurnRecord | null; pointer: PointerHistory; scene: SceneSnapshot; configVersion: string }

export function DiagnosticsPanel({ last, pointer, scene, configVersion }: Props) {
  const [includeAudio, setIncludeAudio] = useState(false);
  const [includeFullPointer, setIncludeFullPointer] = useState(false);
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
      <summary>诊断</summary>
      {!last ? <p>还没有完成的一轮。</p> : (
        <>
          <ul>{summarize(last.alignment).map((line, i) => <li key={i}>{line}</li>)}</ul>
          <p className="ps-mono">{Object.entries(last.timings).map(([k, v]) => `${k}=${v ?? '—'}`).join('  ')}</p>
          <label><input type="checkbox" checked={includeAudio} onChange={e => setIncludeAudio(e.target.checked)}/> 导出包含 16 kHz 录音（作者测试）</label>
          <label><input type="checkbox" checked={includeFullPointer} onChange={e => setIncludeFullPointer(e.target.checked)}/> 导出完整指针历史（作者测试）</label>
          <button type="button" className="ps-chip" onClick={exportTrace}>导出脱敏 JSON</button>
        </>
      )}
    </details>
  );
}
