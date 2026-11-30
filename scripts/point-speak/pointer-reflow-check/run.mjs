#!/usr/bin/env node
// Credential-free Chromium check for the pointer tracker under a stationary pointer (T03 review rounds 4–6):
// a position-only canvas shift, a scene-version change, the canvas moving away and back under the pointer,
// and a clipped canvas shifting behind an outside button without producing a false canvas point.
// Usage: node scripts/point-speak/pointer-reflow-check/run.mjs   (exit code 1 on any failed expectation)
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const studio = createRequire(path.join(root, 'apps/studio/package.json'));
const { createServer } = await import(pathToFileURL(studio.resolve('vite')).href);
const pw = await import(pathToFileURL(createRequire(path.join(root, 'package.json')).resolve('@playwright/test')).href);
const chromium = pw.chromium ?? pw.default.chromium;
const server = await createServer({ root: here, configFile: false, logLevel: 'error', server: { host: '127.0.0.1', port: 0, fs: { allow: [root] } } });
await server.listen();
const browser = await chromium.launch();
const results = [];
const expect = (name, ok, detail) => { results.push(ok); console.log(`${ok ? 'OK  ' : 'FAIL'} ${name} — ${JSON.stringify(detail)}`); };
try {
  const page = await browser.newPage({ viewport: { width: 600, height: 300 } });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/`);
  await page.waitForFunction(() => document.title === 'ready');
  const last = () => page.evaluate(() => { const s = window.probe.history.all().pop(); return { kind: s.kind, v: s.sceneVersion, el: s.elementId, x: s.point?.x ?? null, y: s.point?.y ?? null, hover: window.probe.hover() }; });
  const step = async (left, version) => { await page.evaluate(([l, v]) => { document.getElementById('c').style.left = `${l}px`; window.probe.setVersion(v); }, [left, version]); await page.waitForTimeout(150); return last(); };

  await page.mouse.move(100, 50); await page.mouse.move(101, 50); await page.waitForTimeout(100);
  const start = await last();
  expect('pointer on A at canvas x=41 (canvas left 60)', start.el === 'A' && start.x === 41 && start.v === 2, start);
  const shifted = await step(0, 3);
  expect('position-only shift re-hit-tests: B at x=101, v3, hover B', shifted.el === 'B' && shifted.x === 101 && shifted.v === 3 && shifted.hover === 'B', shifted);
  await page.evaluate(() => window.probe.setVersion(4)); await page.waitForTimeout(100);
  const versioned = await last();
  expect('scene version change alone re-samples at v4', versioned.v === 4 && versioned.el === 'B', versioned);
  const away = await step(220, 5);
  expect('canvas moved away: outside, v5', away.el === null && away.x === null && away.v === 5 && away.hover === null, away);
  const back = await step(0, 6);
  expect('canvas moved back under the stationary pointer: B at x=101, v6', back.el === 'B' && back.x === 101 && back.v === 6 && back.hover === 'B', back);

  // Round-6 clipped canvas case: move pointer onto external button at (390, 145), then shift canvas to (300, 80)
  // with scrollTop=12 while #clip hides y>=120. Raw bounding box overlaps (390, 145), but hit-test hits #ext outside #c.
  await page.mouse.move(390, 145); await page.waitForTimeout(100);
  const leftForExt = await last();
  await page.evaluate(() => {
    const c = document.getElementById('c');
    c.style.left = '300px';
    c.style.top = '80px';
    c.scrollTop = 12;
    window.probe.setVersion(8);
  });
  await page.waitForTimeout(150);
  const clipped = await last();
  expect('clipped canvas behind outside button stays outside (no false point)', leftForExt.x === null && clipped.el === null && clipped.x === null && clipped.hover === null, { leftForExt, clipped });

  const count = await page.evaluate(() => window.probe.history.all().length);
  await page.waitForTimeout(500);
  expect('idle pointer adds no samples', (await page.evaluate(() => window.probe.history.all().length)) === count, { count });
  expect('no page errors', errors.length === 0, errors);
} finally {
  await browser.close();
  await server.close();
}
console.log(`\n${results.filter(Boolean).length}/${results.length} pointer reflow checks passed`);
process.exitCode = results.every(Boolean) ? 0 : 1;
