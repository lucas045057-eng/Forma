// Offline regression checks for probe.mjs (no network beyond a local echo server): run `node scripts/point-speak/probe-offline-check.mjs`.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const probe = process.argv[2] ?? fileURLToPath(new URL('./probe.mjs', import.meta.url));
const tmp = mkdtempSync(path.join(os.tmpdir(), 'probe-offline-'));
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); };
// A minimal env: only PATH, so no AGORA_/GEMINI_/INTENT_ variables leak in from the caller's shell.
const run = (args) => new Promise(resolve => {
  const c = spawn(process.execPath, [probe, ...args], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
  let out = ''; c.stdout.on('data', d => { out += d; }); c.stderr.on('data', d => { out += d; });
  c.on('close', code => resolve({ code, out }));
});
const envFile = (name, text) => { const f = path.join(tmp, name); writeFileSync(f, text); return f; };
const runDirs = out => existsSync(out) ? readdirSync(out) : [];

// Local OpenAI-compatible + Agora REST stand-in.
const SECRET = 'a"b\\c';
let leaveCount = 0;
let repeatLeaveReason = 'Conflict: The task is already in the process of shutting down.';
const server = http.createServer((req, res) => {
  let body = ''; req.on('data', c => { body += c; }); req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url.startsWith('/agora/projects/')) {
      if (req.method === 'GET' && req.url.includes('/agents')) {
        res.end(JSON.stringify({ data: { list: [] } }));
        return;
      }
      if (req.method === 'POST' && req.url.endsWith('/join')) {
        res.end(JSON.stringify({ agent_id: 'agent_test_1', status: 'RUNNING' }));
        return;
      }
      if (req.method === 'POST' && req.url.endsWith('/leave')) {
        leaveCount += 1;
        if (leaveCount === 1) { res.end(JSON.stringify({})); return; }
        res.statusCode = 400;
        res.end(JSON.stringify({ detail: 'ErrConflict', reason: repeatLeaveReason }));
        return;
      }
    }
    if (req.url.startsWith('/ok/')) {
      const prompt = JSON.parse(body).messages[0].content;
      const ops = prompt.includes('挪到')
        ? [{ kind: 'move_to', targetMentionId: 'm1', destinationMentionId: 'm2' }]
        : [{ kind: 'set_background', targetMentionId: 'm1', color: 'red' }, { kind: 'set_background', targetMentionId: 'm2', color: 'blue' }];
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ operations: ops }) } }] }));
      return;
    }
    res.statusCode = 400;
    res.end(JSON.stringify({ error: { message: `bad key ${req.headers.authorization}`, echoed: SECRET, raw: `raw:${SECRET}`, [SECRET]: 'secret used as a property name' } }));
  });
});
await new Promise(ok => server.listen(0, '127.0.0.1', ok));
const port = server.address().port;

// 1. Argument validation: fails before any call, writes no evidence directory, and NEVER echoes raw secret values.
const secretEnv = envFile('secret-only.env', `GEMINI_API_KEY=${SECRET}\n`);
for (const [label, args] of [
  ['invalid --only value', ['--only', `intnet_${SECRET}`]],
  ['dangling --only', ['--only']],
  ['--only followed by another option', ['--only', '--repeat', '1']],
  ['invalid --repeat', ['--repeat', '0']],
  ['unknown argument carrying secret', [`--leak=${SECRET}`, SECRET]],
]) {
  const out = path.join(tmp, `args-${results.length}`);
  const r = await run(['--env', secretEnv, '--out', out, ...args]);
  const escaped = JSON.stringify(SECRET).slice(1, -1);
  const noLeak = !r.out.includes(SECRET) && !r.out.includes(escaped);
  check(`${label} exits 1 without evidence dir or secret echo`, r.code === 1 && /\[FAIL\] args/.test(r.out) && runDirs(out).length === 0 && noLeak, r.out.trim().split('\n')[0]);
}

// 2. --only=intent form is honoured, and only the selected section runs (no Agora/Gemini credentials needed).
const okEnv = envFile('ok.env', `INTENT_PROVIDER=openai-compatible\nINTENT_API_BASE_URL=http://127.0.0.1:${port}/ok/v1\nINTENT_API_KEY=${SECRET}\nINTENT_MODEL=test-model\n`);
let out = path.join(tmp, 'ok');
let r = await run(['--env', okEnv, '--out', out, '--only=intent']);
check('--only=intent with a working selected endpoint exits 0', r.code === 0, r.out.trim().split('\n').slice(-1)[0]);
check('--only=intent runs no Agora or timing probe', !/\] (agora|timing)/.test(r.out));

// 3. Explicit provider with missing config must FAIL.
out = path.join(tmp, 'missing');
r = await run(['--env', envFile('partial.env', 'INTENT_PROVIDER=openai-compatible\nINTENT_MODEL=m\n'), '--out', out, '--only', 'intent']);
check('explicit provider missing config exits 1', r.code === 1 && /intent\.openai-compatible — missing INTENT_API_BASE_URL, INTENT_API_KEY/.test(r.out));

// 4. Redaction: short secret with quote/backslash, echoed raw, JSON-escaped and as a property name.
out = path.join(tmp, 'redact');
r = await run(['--env', envFile('bad.env', `INTENT_PROVIDER=openai-compatible\nINTENT_API_BASE_URL=http://127.0.0.1:${port}/bad/v1\nINTENT_API_KEY=${SECRET}\nINTENT_MODEL=test-model\n`), '--out', out, '--only', 'intent']);
const dir = path.join(out, runDirs(out)[0]);
const files = readdirSync(dir).map(f => readFileSync(path.join(dir, f), 'utf8'));
const escaped = JSON.stringify(SECRET).slice(1, -1);
const leaks = [r.out, ...files].filter(t => t.includes(SECRET) || t.includes(escaped));
check('secret absent from stdout and archive (value, escaped, property name)', leaks.length === 0, `${files.length} files scanned`);
const report = JSON.parse(readFileSync(path.join(dir, 'probe-report.json'), 'utf8'));
check('endpoint identity recorded', report.intentEndpoint?.endpoint === `http://127.0.0.1:${port}/bad/v1` && report.intentEndpoint?.variableFamily === 'INTENT_*');
check('failing endpoint exits 1', r.code === 1);

// 5. Agora --only=agora requires GEMINI_API_KEY when join is enabled, but passes with --skip-agora-join on 4 Agora vars.
const agora4Vars = `AGORA_APP_ID=95b60794d09c4a36ac90d9716e7a7b95\nAGORA_APP_CERTIFICATE=0123456789abcdef0123456789abcdef\nAGORA_CUSTOMER_ID=cid_secret_12345\nAGORA_CUSTOMER_SECRET=csec_secret_67890\nAGORA_REST_BASE_URL=http://127.0.0.1:${port}/agora\n`;
out = path.join(tmp, 'agora-missing-gemini');
r = await run(['--env', envFile('agora4.env', agora4Vars), '--out', out, '--only=agora']);
check('--only=agora without GEMINI_API_KEY fails env and join', r.code === 1 && /missing for agora: GEMINI_API_KEY/.test(r.out));

out = path.join(tmp, 'agora-skip-join');
r = await run(['--env', envFile('agora4-skip.env', agora4Vars), '--out', out, '--only=agora', '--skip-agora-join']);
check('--only=agora --skip-agora-join with 4 Agora vars exits 0', r.code === 0);

// 6. Repeated leave negation ("The task is not shutting down.") must FAIL, affirmative must PASS.
const agoraWithGemini = `${agora4Vars}GEMINI_API_KEY=${SECRET}\n`;
leaveCount = 0;
repeatLeaveReason = 'The task is not shutting down.';
out = path.join(tmp, 'agora-negated-leave');
r = await run(['--env', envFile('agora-neg.env', agoraWithGemini), '--out', out, '--only=agora']);
check('repeated leave with negated shutting-down reason exits 1', r.code === 1 && /\[FAIL\] agora\.leave/.test(r.out));

leaveCount = 0;
repeatLeaveReason = 'Conflict: The task is already in the process of shutting down.';
out = path.join(tmp, 'agora-ok-leave');
r = await run(['--env', envFile('agora-ok.env', agoraWithGemini), '--out', out, '--only=agora']);
check('repeated leave with affirmative shutting-down reason exits 0', r.code === 0 && /\[PASS\] agora\.leave/.test(r.out));

server.close();
console.log(`\n${results.filter(x => x.ok).length}/${results.length} offline checks passed`);
process.exitCode = results.every(x => x.ok) ? 0 : 1;
