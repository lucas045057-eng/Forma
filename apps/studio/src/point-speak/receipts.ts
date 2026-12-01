// User-facing receipt texts for the trial page: what was changed, or why a turn did not run.
import type { ExecutionReceipt } from '@spatial/shared/point-speak';
import type { EditPlan } from '@spatial/shared/deixis';
import { labelOf } from './scene-model.ts';

/**
 * Why a turn did not run, in words the user can act on. When no edit command was recognised (often a VAD cut after
 * 「这个改」), quote what was heard instead of the internal 'intent has no operations'; other issues stay as they are.
 */
export function unresolvedMessage(plan: Pick<EditPlan, 'intent' | 'issues'>, rawTranscript: string): string {
  // Server align.ts WORDS_AFTER_CLIP_ISSUE: part of the transcript started after the audio ended, so nothing was parsed.
  if (plan.issues.some(i => i.startsWith('transcript has words after the end of the audio'))) return '转写结果不可靠，请重说';
  if (plan.intent.operations.length === 0) {
    const heard = rawTranscript.trim();
    return heard
      ? `未识别到完整改色或移动指令（听到了：『${heard.length > 24 ? `${heard.slice(0, 24)}…` : heard}』），请完整说完后再停顿或按 Enter`
      : '没有听清指令，请完整说完后再停顿或按 Enter';
  }
  return plan.issues.join('；') || '无法确定要修改的元素或位置';
}

export function describeReceipt(receipt: ExecutionReceipt): string {
  const COLOR_NAMES: Record<string, string> = { '#d64541': '红色', '#2f6fd6': '蓝色', '#2f9e5b': '绿色', '#f2c230': '黄色', '#ef8a2c': '橙色', '#8e55c9': '紫色', '#e86fa3': '粉色', '#1f1f1f': '黑色', '#ffffff': '白色', '#8a8a8a': '灰色', '#8b5a3c': '棕色', '#2bb3c0': '青色' };
  return '已修改：' + receipt.changes.map(c => (c.kind === 'set_background'
    ? `${labelOf(c.elementId)} 背景 → ${COLOR_NAMES[c.to] ?? c.to}`
    : `${labelOf(c.elementId)} 移到 (${Math.round(c.toCenter.x)}, ${Math.round(c.toCenter.y)})${c.clamped ? '（已限制在画布内）' : ''}`)).join('；');
}
