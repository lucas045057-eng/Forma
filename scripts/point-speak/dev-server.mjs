#!/usr/bin/env node
// Local same-origin server serving the built dist/point-speak static output and the exact bundled
// .vercel/output/functions/api/**.func/index.mjs handlers (TechStack v1.1 §11.3).
// With `--synthetic-e2e` (127.0.0.1 only), injects test credentials and a loopback Gemini timing stub so Playwright
// tests exercise the real production frontend + real server bundles without hitting paid upstream services.
import http from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const opt = (name, def) => {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : def;
};

const syntheticE2e = args.includes('--synthetic-e2e');
const port = Number(opt('--port', process.env.POINT_SPEAK_PORT ?? (syntheticE2e ? '3199' : '3101')));
const distDir = path.join(root, 'dist/point-speak');
const funcRoot = path.join(root, '.vercel/output/functions/api');

const loadEnvFile = file => {
  if (!file || !existsSync(file)) return false;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].trim().replace(/^"(.*)"$/, '$1');
    }
  }
  return true;
};

if (!syntheticE2e) {
  const customEnv = opt('--env', '');
  if (customEnv) loadEnvFile(path.resolve(root, customEnv));
  else if (!loadEnvFile(path.join(root, '.env.point-speak'))) {
    loadEnvFile(path.join(root, 'apps/server/.env'));
  }
}

for (const reqPath of [
  path.join(distDir, 'index.html'),
  path.join(funcRoot, 'copilot/sessions.func/index.mjs'),
  path.join(funcRoot, 'copilot/leave.func/index.mjs'),
  path.join(funcRoot, 'align-and-edit.func/index.mjs'),
]) {
  if (!existsSync(reqPath)) {
    console.error(`Missing built artifact (${path.relative(root, reqPath)}). Run "pnpm build:point-speak" first.`);
    process.exit(1);
  }
}

const [{ default: sessionsHandler }, { default: leaveHandler }, { default: alignHandler }] = await Promise.all([
  import(pathToFileURL(path.join(funcRoot, 'copilot/sessions.func/index.mjs')).href),
  import(pathToFileURL(path.join(funcRoot, 'copilot/leave.func/index.mjs')).href),
  import(pathToFileURL(path.join(funcRoot, 'align-and-edit.func/index.mjs')).href),
]);

// State for `--synthetic-e2e` loopback timing stub (127.0.0.1 only)
let scenario = {
  transcript: '这个改成红色，这个改成蓝色',
  offsetsMs: [200, 1200],
  delayMs: 0,
  httpStatus: 200,
};

function buildWordAnnotations(transcript, offsetsMs) {
  const annotations = [];
  let cursor = 0;
  let mentionIdx = 0;
  for (const ch of Array.from(transcript)) {
    const startByte = Buffer.byteLength(transcript.slice(0, cursor), 'utf8');
    const lenByte = Buffer.byteLength(ch, 'utf8');
    const isDeicticFirst = (ch === '这' || ch === '那') && ['个', '里', '儿'].includes(transcript[cursor + ch.length] ?? '');
    let startOffset = null;
    let endOffset = null;
    if (isDeicticFirst) {
      const ms = offsetsMs[mentionIdx] ?? 500 + mentionIdx * 900;
      startOffset = `${(ms / 1000).toFixed(3)}s`;
      endOffset = `${((ms + 100) / 1000).toFixed(3)}s`;
      mentionIdx++;
    }
    annotations.push({
      type: 'word_info',
      text: ch,
      start_index: startByte,
      end_index: startByte + lenByte,
      start_offset: startOffset,
      end_offset: endOffset,
    });
    cursor += ch.length;
  }
  return { steps: [{ content: [{ text: transcript, annotations }] }] };
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const readBody = req =>
  new Promise(resolve => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });

let ready = false;
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
  if (url.pathname === '/health') {
    res.statusCode = ready ? 200 : 503;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: ready, mode: syntheticE2e ? 'synthetic-e2e' : 'local-prod' }));
    return;
  }

  if (syntheticE2e && url.pathname === '/__e2e/scenario' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)) || '{}');
    scenario = {
      transcript: typeof body.transcript === 'string' ? body.transcript : scenario.transcript,
      offsetsMs: Array.isArray(body.offsetsMs) ? body.offsetsMs : scenario.offsetsMs,
      delayMs: typeof body.delayMs === 'number' ? body.delayMs : 0,
      httpStatus: typeof body.httpStatus === 'number' ? body.httpStatus : 200,
    };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, scenario }));
    return;
  }

  if (syntheticE2e && url.pathname === '/__e2e/gemini/v1beta/interactions' && req.method === 'POST') {
    await readBody(req);
    if (scenario.delayMs > 0) await new Promise(r => setTimeout(r, scenario.delayMs));
    res.statusCode = scenario.httpStatus;
    res.setHeader('Content-Type', 'application/json');
    if (scenario.httpStatus !== 200) {
      res.end(JSON.stringify({ error: { message: 'synthetic upstream error' } }));
      return;
    }
    res.end(JSON.stringify(buildWordAnnotations(scenario.transcript, scenario.offsetsMs)));
    return;
  }

  if (url.pathname === '/api/copilot/sessions') {
    await sessionsHandler(req, res);
    return;
  }
  if (url.pathname === '/api/copilot/leave') {
    await leaveHandler(req, res);
    return;
  }
  if (url.pathname === '/api/align-and-edit') {
    await alignHandler(req, res);
    return;
  }
  if (url.pathname.startsWith('/api/')) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ code: 'NOT_FOUND', message: 'Not Found' }));
    return;
  }

  const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
  const resolved = path.resolve(distDir, rel);
  const relFromDist = path.relative(distDir, resolved);
  if (relFromDist.startsWith('..') || path.isAbsolute(relFromDist) || !existsSync(resolved) || statSync(resolved).isDirectory()) {
    res.statusCode = 404;
    res.end('Not Found');
    return;
  }
  const ext = path.extname(resolved).toLowerCase();
  res.setHeader('Content-Type', MIME[ext] ?? 'application/octet-stream');
  res.end(readFileSync(resolved));
});

await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
const actualPort = server.address().port;

if (syntheticE2e) {
  process.env.AGORA_APP_ID = '00000000000000000000000000000000';
  process.env.AGORA_APP_CERTIFICATE = '11111111111111111111111111111111';
  process.env.SESSION_SIGNING_SECRET = 'synthetic-e2e-signing-secret-only';
  process.env.TIMING_PROVIDER = 'gemini';
  process.env.TIMING_MODEL = 'gemini-3.5-transcribe';
  process.env.GEMINI_API_KEY = 'synthetic-e2e-gemini-key';
  process.env.GEMINI_API_BASE_URL = `http://127.0.0.1:${actualPort}/__e2e/gemini/v1beta`;
  process.env.INTENT_PROVIDER = 'rule-only';
  for (const key of [
    'INTENT_API_BASE_URL',
    'INTENT_API_KEY',
    'INTENT_MODEL',
    'CODING_AGENT_BASE_URL',
    'CODING_AGENT_API_KEY',
    'CODING_AGENT_MODEL',
    'VOICE_COPILOT_VENDOR',
    'VOICE_COPILOT_MLLM_API_KEY',
    'AGORA_CUSTOMER_ID',
    'AGORA_CUSTOMER_SECRET',
    'AGORA_REST_BASE_URL',
  ]) {
    delete process.env[key];
  }
  process.env.APP_ORIGIN = `http://127.0.0.1:${actualPort},http://localhost:${actualPort}`;
} else if (!process.env.APP_ORIGIN?.trim()) {
  process.env.APP_ORIGIN = `http://127.0.0.1:${actualPort},http://localhost:${actualPort}`;
}
ready = true;

console.log(`[point-speak dev-server] http://127.0.0.1:${actualPort}/ (${syntheticE2e ? 'synthetic-e2e' : 'local-prod'})`);
