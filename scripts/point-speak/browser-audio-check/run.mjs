#!/usr/bin/env node
// T03 real-Chromium check. Feeds a known synthetic Chinese clip as the fake microphone, shares the Agora
// microphone track with the capture worklet, optionally joins a throw-away RTC channel, and reports frame
// continuity, silent blocks, clock fit, VAD segments and release. Credentials are read from --env and never printed.
// Usage: node scripts/point-speak/browser-audio-check/run.mjs [--env <server .env>] [--wav <file>] [--seconds 16] [--no-join] [--out <file>]
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const studioRequire = createRequire(path.join(root, 'apps/studio/package.json'));
const serverRequire = createRequire(path.join(root, 'apps/server/package.json'));
const { createServer } = await import(pathToFileURL(studioRequire.resolve('vite')).href);
const playwright = await import(pathToFileURL(createRequire(path.join(root, 'package.json')).resolve('@playwright/test')).href);
const chromium = playwright.chromium ?? playwright.default.chromium;

const wav = path.resolve(root, opt('--wav', 'docs/evidence/probe-samples/2026-11-30T12-31-24-503Z/synthetic-native.wav'));
const seconds = Number(opt('--seconds', '16'));
let join = null;
if (!args.includes('--no-join')) {
  const envFile = opt('--env', path.join(root, 'apps/server/.env'));
  const env = Object.fromEntries((existsSync(envFile) ? readFileSync(envFile, 'utf8') : '').split(/\r?\n/).map(l => /^([A-Z0-9_]+)=(.*)$/.exec(l.trim())).filter(Boolean).map(m => [m[1], m[2].trim()]));
  if (env.AGORA_APP_ID && env.AGORA_APP_CERTIFICATE) {
    const { RtcTokenBuilder, RtcRole } = serverRequire('agora-token');
    const channel = `ps_audio_check_${Date.now().toString(36)}`;
    const uid = 1001;
    join = { appId: env.AGORA_APP_ID, channel, uid, token: RtcTokenBuilder.buildTokenWithUid(env.AGORA_APP_ID, env.AGORA_APP_CERTIFICATE, channel, uid, RtcRole.PUBLISHER, 600, 600) };
  } else console.log('Agora credentials not found; running without RTC join');
}

const server = await createServer({
  root: here, configFile: false, logLevel: 'error',
  resolve: { alias: { 'agora-rtc-sdk-ng': studioRequire.resolve('agora-rtc-sdk-ng') } },
  server: { host: '127.0.0.1', port: 0, fs: { allow: [root] } },
});
await server.listen();
const url = `http://127.0.0.1:${server.config.server.port ?? server.httpServer.address().port}/`;
const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`, '--autoplay-policy=no-user-gesture-required'] });
const errors = [];
try {
  const page = await browser.newPage();
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(url);
  await page.waitForFunction(() => document.getElementById('status')?.textContent === 'ready');
  const result = await page.evaluate(o => window.runAudioCheck(o), { seconds, join });
  const report = { checkedAt: new Date().toISOString(), mode: 'synthetic', fakeMicrophoneFile: path.relative(root, wav), rtcJoin: Boolean(join), seconds, pageErrors: errors, result };
  const text = JSON.stringify(report, null, 2);
  console.log(text);
  const out = opt('--out');
  if (out) { mkdirSync(path.dirname(path.resolve(root, out)), { recursive: true }); writeFileSync(path.resolve(root, out), text + '\n'); }
} finally {
  await browser.close();
  await server.close();
}
