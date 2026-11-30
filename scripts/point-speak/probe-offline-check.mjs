// Offline regression checks for probe.mjs (no network beyond a local echo server): run `node scripts/point-speak/probe-offline-check.mjs`.
import http from 'node:http';
import { spawnSync, spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const probe = process.argv[2] ?? fileURLToPath(new URL('./probe.mjs', import.meta.url));
const tmp = mkdtempSync(path.join(os.tmpdir(), 'probe-offline-'));
const run = (envFile, extra, label) => {
  const out = path.join(tmp, label);
  const r = spawnSync(process.execPath, [probe, '--env', envFile, '--out', out, ...extra], { encoding: 'utf8', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
  return { code: r.status, stdout: r.stdout + r.stderr, out };
};
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };

// 1. Invalid --only must exit 1.
const empty = path.join(tmp, 'empty.env'); writeFileSync(empty, '');
let r = run(empty, ['--only', 'intnet'], 'bad-only');
check('invalid --only exits 1', r.code === 1, r.stdout.split('\n').find(l => l.includes('args')));
r = run(empty, ['--repeat', '0'], 'bad-repeat');
check('invalid --repeat exits 1', r.code === 1);

// 2. Explicit provider with missing config must FAIL (exit 1).
const partial = path.join(tmp, 'partial.env'); writeFileSync(partial, 'INTENT_PROVIDER=openai-compatible\nINTENT_MODEL=m\n');
r = run(partial, ['--only', 'intent'], 'missing-config');
check('explicit provider missing config exits 1', r.code === 1 && /intent\.openai-compatible — missing INTENT_API_BASE_URL, INTENT_API_KEY/.test(r.stdout));

// 3. Redaction: a 5-char secret containing a quote and a backslash, echoed back by the endpoint raw and JSON-escaped.
const SECRET = 'a"b\\c';
const server = http.createServer((req, res) => {
  let body = ''; req.on('data', c => { body += c; }); req.on('end', () => {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `bad key ${req.headers.authorization}`, echoed: SECRET, raw: `raw:${SECRET}` } }));
  });
});
await new Promise(ok => server.listen(0, '127.0.0.1', ok));
const port = server.address().port;
const redactEnv = path.join(tmp, 'redact.env');
writeFileSync(redactEnv, `INTENT_PROVIDER=openai-compatible\nINTENT_API_BASE_URL=http://127.0.0.1:${port}/v1\nINTENT_API_KEY=${SECRET}\nINTENT_MODEL=test-model\n`);
const child = await new Promise(resolve => {
  const c = spawn(process.execPath, [probe, '--env', redactEnv, '--out', path.join(tmp, 'redact'), '--only', 'intent'], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
  let out = ''; c.stdout.on('data', d => { out += d; }); c.stderr.on('data', d => { out += d; });
  c.on('close', code => resolve({ code, out }));
});
server.close();
const dir = path.join(tmp, 'redact', readdirSync(path.join(tmp, 'redact'))[0]);
const files = readdirSync(dir).map(f => readFileSync(path.join(dir, f), 'utf8'));
const escaped = JSON.stringify(SECRET).slice(1, -1);
const leaks = [child.out, ...files].filter(t => t.includes(SECRET) || t.includes(escaped));
check('short/escaped secret absent from stdout and archive', leaks.length === 0, `${files.length} files scanned`);
const report = JSON.parse(readFileSync(path.join(dir, 'probe-report.json'), 'utf8'));
check('endpoint identity recorded', report.intentEndpoint?.endpoint === `http://127.0.0.1:${port}/v1` && report.intentEndpoint?.variableFamily === 'INTENT_*');
check('failing endpoint exits 1', child.code === 1);


console.log(`\n${results.filter(x => x.ok).length}/${results.length} offline checks passed`);
process.exitCode = results.every(x => x.ok) ? 0 : 1;
