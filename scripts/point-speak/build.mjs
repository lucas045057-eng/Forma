#!/usr/bin/env node
// Single-entry production build for 边说边指 (TechStack v1.1 §11.1 + D01):
// 1. Vite production build of apps/studio/vite.point-speak.config.ts -> dist/point-speak/
// 2. Copy static assets -> .vercel/output/static/
// 3. esbuild zero-external-dep ESM bundles of server/point-speak/routes/*.ts -> .vercel/output/functions/api/**.func/
// 4. Static secret scan on all client outputs + isolated temp-dir zero-node_modules import check on all server bundles.
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

function copyDirSync(srcDir, dstDir) {
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) copyDirSync(src, dst);
    else writeFileSync(dst, readFileSync(src));
  }
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const studioPkg = path.join(root, 'apps/studio/package.json');
const studioRequire = createRequire(studioPkg);
const viteEntry = studioRequire.resolve('vite');
const viteRequire = createRequire(viteEntry);
const { build: viteBuild } = await import(pathToFileURL(viteEntry).href);
const esbuild = await import(pathToFileURL(viteRequire.resolve('esbuild')).href);

const distDir = path.join(root, 'dist/point-speak');
const vercelDir = path.join(root, '.vercel/output');
const vercelStatic = path.join(vercelDir, 'static');
const vercelFuncs = path.join(vercelDir, 'functions');

console.log('[build] 1/4 Building single-entry frontend (apps/studio/vite.point-speak.config.ts)...');
const prevCwd = process.cwd();
try {
  process.chdir(path.join(root, 'apps/studio'));
  await viteBuild({ configFile: path.join(root, 'apps/studio/vite.point-speak.config.ts') });
} finally {
  process.chdir(prevCwd);
}

const entryHtml = path.join(distDir, 'point-speak.html');
if (!existsSync(entryHtml)) throw new Error(`Expected built HTML missing: ${entryHtml}`);
writeFileSync(path.join(distDir, 'index.html'), readFileSync(entryHtml));

console.log('[build] 2/4 Preparing .vercel/output static + config.json...');
rmSync(vercelDir, { recursive: true, force: true });
copyDirSync(distDir, vercelStatic);

writeFileSync(
  path.join(vercelDir, 'config.json'),
  JSON.stringify(
    {
      version: 3,
      routes: [
        { handle: 'filesystem' },
        { src: '^/api/.*$', status: 404 },
        { src: '^/$', dest: '/index.html' },
      ],
    },
    null,
    2,
  ) + '\n',
);

console.log('[build] 3/4 Bundling stateless server functions with esbuild...');
const ROUTES = [
  { src: 'server/point-speak/routes/sessions.ts', out: 'api/copilot/sessions.func' },
  { src: 'server/point-speak/routes/leave.ts', out: 'api/copilot/leave.func' },
  { src: 'server/point-speak/routes/align-and-edit.ts', out: 'api/align-and-edit.func' },
];

for (const route of ROUTES) {
  const funcDir = path.join(vercelFuncs, route.out);
  mkdirSync(funcDir, { recursive: true });
  await esbuild.build({
    entryPoints: [path.join(root, route.src)],
    outfile: path.join(funcDir, 'index.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    sourcemap: false,
    nodePaths: [path.join(root, 'apps/server/node_modules'), path.join(root, 'node_modules')],
    alias: {
      '@spatial/shared/deixis': path.join(root, 'packages/shared/src/deixis.ts'),
      '@spatial/shared/point-speak': path.join(root, 'packages/shared/src/point-speak/index.ts'),
    },
    banner: {
      js: "import { createRequire as __psCreateRequire } from 'node:module'; const require = __psCreateRequire(import.meta.url);",
    },
  });
  writeFileSync(
    path.join(funcDir, '.vc-config.json'),
    JSON.stringify({ runtime: 'nodejs24.x', handler: 'index.mjs', launcherType: 'Nodejs', maxDuration: 60 }, null, 2) + '\n',
  );
  writeFileSync(path.join(funcDir, 'package.json'), JSON.stringify({ type: 'module' }, null, 2) + '\n');
}

console.log('[build] 4/4 Scanning static bundle for secrets & smoke-testing isolated functions...');

// Collect any known local env secret values (never printed) + fixed secret patterns
const knownSecrets = new Set();
const collectFromFile = file => {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (!m) continue;
    const [, k, raw] = m;
    const v = raw.trim().replace(/^"(.*)"$/, '$1');
    if (/(SECRET|CERTIFICATE|KEY|CUSTOMER_ID|TOKEN)/.test(k) && v.length >= 8) knownSecrets.add(v);
  }
};
collectFromFile(path.join(root, '.env.point-speak'));
collectFromFile(path.join(root, 'apps/server/.env'));
collectFromFile(path.resolve(root, '../../apps/server/.env'));
for (const [k, v] of Object.entries(process.env)) {
  if (/(SECRET|CERTIFICATE|KEY|CUSTOMER_ID|TOKEN)/.test(k) && v && v.length >= 8) knownSecrets.add(v);
}

const SECRET_PATTERNS = [
  /\b007[A-Za-z0-9+/=]{40,}/,
  /\bpst1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/,
  /\bAIza[0-9A-Za-z_-]{20,}/,
  /\bAQ\.[0-9A-Za-z_-]{20,}/,
  /\bsk-[0-9A-Za-z_-]{20,}/,
  /AGORA_APP_CERTIFICATE/,
  /AGORA_CUSTOMER_SECRET/,
  /SESSION_SIGNING_SECRET/,
  /VOICE_COPILOT_MLLM_API_KEY/,
  /CODING_AGENT_API_KEY/,
  /DEEPGRAM_API_KEY/,
];

const walkTextFiles = dir => {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkTextFiles(full));
    else if (/\.(html|js|mjs|css|json|txt)$/i.test(entry.name)) files.push(full);
  }
  return files;
};

const staticFiles = [...walkTextFiles(distDir), ...walkTextFiles(vercelStatic)];
for (const file of staticFiles) {
  const txt = readFileSync(file, 'utf8');
  for (const pat of SECRET_PATTERNS) {
    if (pat.test(txt)) throw new Error(`Secret pattern ${pat} found in static build artifact: ${path.relative(root, file)}`);
  }
  for (const sec of knownSecrets) {
    if (txt.includes(sec)) throw new Error(`Secret value matched in static build artifact: ${path.relative(root, file)}`);
  }
}

// Smoke test all 3 bundles in an isolated temp dir with ZERO node_modules and empty credentials
const smokeDir = mkdtempSync(path.join(os.tmpdir(), 'ps-func-smoke-'));
try {
  copyDirSync(path.join(vercelFuncs, 'api'), path.join(smokeDir, 'api'));
  const smokeScript = path.join(smokeDir, 'smoke.mjs');
  writeFileSync(
    smokeScript,
    `
import { Readable } from 'node:stream';
const call = async (modPath, bodyObj, extraEnv = {}, headers = {}) => {
  for (const k of ['AGORA_APP_ID','AGORA_APP_CERTIFICATE','AGORA_CUSTOMER_ID','AGORA_CUSTOMER_SECRET','SESSION_SIGNING_SECRET','GEMINI_API_KEY','DEEPGRAM_API_KEY','APP_ORIGIN']) {
    delete process.env[k];
  }
  Object.assign(process.env, extraEnv);
  const { default: handler } = await import(modPath + '?t=' + Math.random());
  const raw = bodyObj === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(bodyObj));
  const req = Readable.from(raw.length ? [raw] : []);
  req.method = 'POST';
  req.url = '/api/test';
  req.headers = { host: '127.0.0.1', 'content-type': 'application/json', 'content-length': String(raw.length), ...headers };
  req.complete = true;
  let status = 0;
  let out = '';
  const res = {
    setHeader() {},
    get statusCode() { return status; },
    set statusCode(v) { status = v; },
    end(chunk) { out = chunk ? Buffer.from(chunk).toString('utf8') : ''; }
  };
  await handler(req, res);
  return { status, json: out ? JSON.parse(out) : null };
};
const s503 = await call('./api/copilot/sessions.func/index.mjs', {});
if (s503.status !== 503 || s503.json?.code !== 'NOT_CONFIGURED') throw new Error('sessions missing-env expected 503, got ' + JSON.stringify(s503));
const l503 = await call('./api/copilot/leave.func/index.mjs', { sessionToken: 'x' }, { APP_ORIGIN: 'http://127.0.0.1' }, { origin: 'http://127.0.0.1' });
if (l503.status !== 503 || l503.json?.code !== 'NOT_CONFIGURED') throw new Error('leave missing-env expected 503, got ' + JSON.stringify(l503));
const a503 = await call('./api/align-and-edit.func/index.mjs', { sessionToken: 'x' }, { APP_ORIGIN: 'http://127.0.0.1' }, { origin: 'http://127.0.0.1' });
if (a503.status !== 503 || a503.json?.code !== 'NOT_CONFIGURED') throw new Error('align missing-env expected 503, got ' + JSON.stringify(a503));
const credsOnly = {
  AGORA_APP_ID: '00000000000000000000000000000000',
  AGORA_APP_CERTIFICATE: '11111111111111111111111111111111',
  SESSION_SIGNING_SECRET: 'smoke-test-secret'
};
const noOrigin = await call('./api/copilot/sessions.func/index.mjs', {}, credsOnly);
if (noOrigin.status !== 503 || noOrigin.json?.code !== 'NOT_CONFIGURED') throw new Error('sessions missing APP_ORIGIN expected 503, got ' + JSON.stringify(noOrigin));
const badOrigin = await call('./api/copilot/sessions.func/index.mjs', {}, { ...credsOnly, APP_ORIGIN: 'http://127.0.0.1' }, { origin: 'https://evil.example.com' });
if (badOrigin.status !== 403 || badOrigin.json?.code !== 'FORBIDDEN_ORIGIN') throw new Error('sessions cross-origin expected 403, got ' + JSON.stringify(badOrigin));
const s200 = await call('./api/copilot/sessions.func/index.mjs', {}, { ...credsOnly, APP_ORIGIN: 'http://127.0.0.1' }, { origin: 'http://127.0.0.1' });
if (s200.status !== 200 || !String(s200.json?.rtcToken).startsWith('007') || !String(s200.json?.sessionToken).startsWith('pst1.')) {
  throw new Error('sessions token check failed: ' + JSON.stringify(s200));
}
console.log('Isolated zero-node_modules bundle smoke check passed (4x 503 + 403 + agora-token 200)');
`,
  );
  const res = spawnSync(process.execPath, [smokeScript], {
    cwd: smokeDir,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    throw new Error(`Isolated function smoke check failed:\n${res.stdout}\n${res.stderr}`);
  }
  console.log(res.stdout.trim());
} finally {
  rmSync(smokeDir, { recursive: true, force: true });
}

console.log(`[build] Complete: ${path.relative(root, distDir)} and ${path.relative(root, vercelDir)}`);
