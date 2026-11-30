#!/usr/bin/env node
// Offline same-condition replay comparison (TechStack v1.1 §6.2, §7.1, §11.3).
// Imports the exact shared pure functions (resolveMentions + compileEditPlan) and compares
// Baseline A (instant) vs Candidate B (bounded-lookback) on identical exported trace fixtures.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileEditPlan, DEFAULT_RESOLVE_CONFIG, resolveMentions } from '../../packages/shared/src/point-speak/index.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2).filter(a => a !== '--');
const opt = (name, def = undefined) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
};

const inputArg = opt('--input');
if (!inputArg) {
  console.error('Usage: pnpm replay:point-speak -- --input <trace-file-or-dir> [--config <json>] [--out-csv <file>]');
  process.exit(1);
}

const configPath = path.resolve(root, opt('--config', 'docs/evidence/experiment-config.json'));
const fileConfig = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {};
const baseConfig = {
  ...DEFAULT_RESOLVE_CONFIG,
  lookbackMs: fileConfig.lookbackMs ?? DEFAULT_RESOLVE_CONFIG.lookbackMs,
  defaultUncertaintyMs: fileConfig.defaultUncertaintyMs ?? DEFAULT_RESOLVE_CONFIG.defaultUncertaintyMs,
  dominance: fileConfig.dominance ?? DEFAULT_RESOLVE_CONFIG.dominance,
  recentEntryMs: fileConfig.recentEntryMs ?? DEFAULT_RESOLVE_CONFIG.recentEntryMs,
  minDwellMs: fileConfig.minDwellMs ?? DEFAULT_RESOLVE_CONFIG.minDwellMs,
  locationSpreadPx: fileConfig.locationSpreadPx ?? DEFAULT_RESOLVE_CONFIG.locationSpreadPx,
  configVersion: fileConfig.configVersion ?? DEFAULT_RESOLVE_CONFIG.configVersion,
};

const inputPath = path.resolve(root, inputArg);
if (!existsSync(inputPath)) {
  console.error(`Input path not found: ${inputPath}`);
  process.exit(1);
}

const collectJsonFiles = target => {
  const st = statSync(target);
  if (st.isFile()) return [target];
  return readdirSync(target)
    .filter(f => f.endsWith('.json'))
    .sort()
    .map(f => path.join(target, f));
};

const files = collectJsonFiles(inputPath);
if (files.length === 0) {
  console.error(`No trace JSON files found in ${inputPath}`);
  process.exit(1);
}

const summarizePlan = plan => {
  if (plan.status !== 'ready') return `${plan.status}(${plan.bindings.map(b => b.status).join(',')})`;
  return plan.operations
    .map(op =>
      op.kind === 'set_background'
        ? `${op.elementId}:${op.color}`
        : `${op.elementId}->(${Math.round(op.center.x)},${Math.round(op.center.y)})`,
    )
    .join('; ');
};

const csvRows = [
  'caseId,mode,sourceMode,configVersion,transcript,intentBeforeTest,instantStatus,instantSummary,boundedStatus,boundedSummary,differs',
];
const csvCell = v => `"${String(v ?? '').replace(/"/g, '""')}"`;

console.log(`Replaying ${files.length} trace(s) with configVersion=${baseConfig.configVersion} (lookbackMs=${baseConfig.lookbackMs}, minDwellMs=${baseConfig.minDwellMs})`);
console.log('---');

for (const file of files) {
  const trace = JSON.parse(readFileSync(file, 'utf8'));
  if (!trace || typeof trace !== 'object' || !trace.scene || !Array.isArray(trace.scene.elements) || !trace.alignment) {
    console.error(`Invalid trace format in ${path.relative(root, file)}: expected trace.scene.elements and trace.alignment`);
    process.exit(1);
  }
  const caseId = trace.caseId ?? trace.turnId ?? path.basename(file, '.json');
  const sourceMode = trace.mode ?? 'unknown';
  const scene = trace.scene;
  const pointer = trace.pointer ?? [];
  const mentions = trace.alignment?.mentions ?? [];
  const intent = trace.alignment?.plan?.intent ?? { operations: [], parserSource: 'deterministic-rule' };
  const transcript = trace.alignment?.rawTranscript ?? '';

  const bindingsA = resolveMentions(mentions, pointer, scene, { ...baseConfig, mode: 'instant' });
  const planA = compileEditPlan(intent, bindingsA, scene, { turnId: trace.turnId ?? caseId, revision: 0 });

  const bindingsB = resolveMentions(mentions, pointer, scene, { ...baseConfig, mode: 'bounded-lookback' });
  const planB = compileEditPlan(intent, bindingsB, scene, { turnId: trace.turnId ?? caseId, revision: 0 });

  const sumA = summarizePlan(planA);
  const sumB = summarizePlan(planB);
  const differs = sumA !== sumB || planA.status !== planB.status;

  console.log(`[replay <- ${sourceMode}] ${caseId} 「${transcript}」`);
  console.log(`  A (instant)         : ${sumA}`);
  console.log(`  B (bounded-lookback): ${sumB}${differs ? '  <-- DIFF' : ''}`);

  csvRows.push(
    [caseId, 'replay', sourceMode, baseConfig.configVersion, transcript, trace.intentBeforeTest ?? '', planA.status, sumA, planB.status, sumB, differs]
      .map(csvCell)
      .join(','),
  );
}

const outCsv = opt('--out-csv');
if (outCsv) {
  const outPath = path.resolve(root, outCsv);
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, csvRows.join('\n') + '\n');
  console.log(`Wrote comparison CSV: ${path.relative(root, outPath)}`);
}
