#!/usr/bin/env node
// M0 capability probe for 边说边指. Prints only variable NAMES and redacted samples, never secret values.
// Usage: pnpm probe:point-speak [-- --env <file>] [--out <dir>] [--only agora|timing|intent] [--compare-intent] [--skip-agora-join] [--tts-model <id>] [--repeat <n>]
// Options accept `--name value` or `--name=value`. Unknown options or a value option without a value fail the run before any paid call.
// Every run writes into its own sub-directory <out>/<runId>/ so earlier evidence is never overwritten.
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const VALUE_OPTIONS = new Set(['--env', '--out', '--only', '--tts-model', '--repeat']);
const BOOLEAN_OPTIONS = new Set(['--skip-agora-join', '--compare-intent']);
const ALLOWED_OPTIONS_LIST = [...VALUE_OPTIONS, ...BOOLEAN_OPTIONS].join(', ');
function parseArgs(argv) {
  const values = {}, flags = new Set(), errors = [];
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--') continue;
    const eq = raw.indexOf('=');
    const name = eq > 0 ? raw.slice(0, eq) : raw;
    if (VALUE_OPTIONS.has(name)) {
      const value = eq > 0 ? raw.slice(eq + 1) : argv[i + 1];
      if (value === undefined || value === '' || (eq < 0 && value.startsWith('--'))) { errors.push(`${name} needs a value`); continue; }
      if (eq < 0) i++;
      values[name] = value;
    } else if (BOOLEAN_OPTIONS.has(name)) {
      if (eq > 0) errors.push(`${name} does not take a value`);
      else flags.add(name);
    } else {
      // Never echo raw unknown tokens: a mistyped flag or positional arg could carry a secret value.
      errors.push(`unknown argument (allowed options: ${ALLOWED_OPTIONS_LIST})`);
    }
  }
  return { values, flags, errors };
}
const parsed = parseArgs(process.argv.slice(2));
const flag = name => parsed.flags.has(name);
const option = name => parsed.values[name];
const runId = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.resolve(root, option('--out') ?? 'docs/evidence/probe-samples', runId);
const GEMINI = 'https://generativelanguage.googleapis.com/v1beta';

function loadEnv() {
  const candidates = [option('--env'), path.join(root, '.env.point-speak'), path.join(root, 'apps/server/.env')].filter(Boolean);
  const env = {};
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
      if (m && env[m[1]] === undefined) env[m[1]] = m[2].trim().replace(/^"(.*)"$/, '$1');
    }
    env.__source = path.relative(root, file);
    break;
  }
  for (const [k, v] of Object.entries(process.env)) if (/^(AGORA_|GEMINI_|VOICE_COPILOT_|TIMING_|INTENT_|CODING_AGENT_)/.test(k) && v) env[k] = v;
  // The existing Forma server stores the Gemini key as the MLLM key; reuse it when GEMINI_API_KEY is absent.
  if (!env.GEMINI_API_KEY && env.VOICE_COPILOT_VENDOR === 'gemini_live' && env.VOICE_COPILOT_MLLM_API_KEY) {
    env.GEMINI_API_KEY = env.VOICE_COPILOT_MLLM_API_KEY;
    env.__geminiKeyFrom = 'VOICE_COPILOT_MLLM_API_KEY';
  }
  return env;
}

const env = loadEnv();

// ---------- redaction: applied to every string before it is truncated, printed or written ----------
const secrets = new Set();
// Every non-empty sensitive value is masked, together with its JSON-escaped form (an endpoint may echo it inside JSON text).
const addSecret = v => {
  if (typeof v !== 'string' || !v.trim()) return;
  secrets.add(v);
  const escaped = JSON.stringify(v).slice(1, -1);
  if (escaped !== v) secrets.add(escaped);
};
for (const k of Object.keys(env)) if (/(SECRET|CERTIFICATE|KEY|CUSTOMER_ID|TOKEN)/.test(k)) addSecret(env[k]);
const agoraBasic = env.AGORA_CUSTOMER_ID && env.AGORA_CUSTOMER_SECRET ? Buffer.from(`${env.AGORA_CUSTOMER_ID}:${env.AGORA_CUSTOMER_SECRET}`).toString('base64') : '';
addSecret(agoraBasic);
const SENSITIVE_FIELD = /^(token|api_key|apikey|authorization|x-goog-api-key|secret|password|customer_secret)$/i;
function redactString(text) {
  // Longest first so a secret that contains another is removed whole.
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) text = text.split(s).join('[REDACTED]');
  return text
    .replace(/"(token|api_key|apiKey|authorization|x-goog-api-key)"\s*:\s*"[^"]*"/gi, '"$1": "[REDACTED]"')
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9+/=._-]{8,}/g, '$1 [REDACTED]')
    .replace(/\b007[A-Za-z0-9+/=]{40,}/g, '[RTC_TOKEN_REDACTED]')
    .replace(/\b(AIza[0-9A-Za-z_-]{20,}|AQ\.[0-9A-Za-z_-]{20,}|sk-[0-9A-Za-z_-]{20,})/g, '[KEY_REDACTED]')
    .replace(/([?&]key=)[^&\s"]+/g, '$1[REDACTED]');
}
// Walks the structure before anything is serialized: redacts string values, masks values of sensitive field names,
// and redacts property NAMES too (a provider could echo a credential as a key). Redacted names get a unique suffix.
function redactDeep(value) {
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === 'object') {
    let n = 0;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => {
      const safeKey = redactString(k);
      return [safeKey === k ? k : `[REDACTED_KEY_${++n}]`, SENSITIVE_FIELD.test(k) ? '[REDACTED]' : redactDeep(v)];
    }));
  }
  return value ?? null;
}
function redact(value) {
  return typeof value === 'string' ? redactString(value) : JSON.stringify(redactDeep(value), null, 2);
}
const clip = (s, n) => { const r = redact(String(s ?? '')); return r.length > n ? r.slice(0, n) + '…' : r; };

const report = { runId, probedAt: new Date().toISOString(), mode: 'synthetic', envSource: env.__source ?? null, geminiKeyFrom: env.__geminiKeyFrom ?? 'GEMINI_API_KEY', checks: [] };
function record(name, status, details = {}) {
  const safe = redactDeep(details);
  report.checks.push({ name, status, ...safe });
  console.log(`[${status}] ${name}${safe.summary ? ' — ' + clip(safe.summary, 400) : ''}`);
}
function save(name, data) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, name), Buffer.isBuffer(data) ? data : redact(data) + '\n');
}

async function timedFetch(url, init = {}, timeoutMs = 30_000) {
  const t0 = performance.now();
  try {
    const res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: res.status, ms: Math.round(performance.now() - t0), text, json };
  } catch (e) {
    return { status: 0, ms: Math.round(performance.now() - t0), text: e.name === 'TimeoutError' ? `timeout after ${timeoutMs} ms` : e.message, json: null };
  }
}

// Up to 3 attempts on 429/5xx/network errors. Records every attempt and the wall-clock total including backoff,
// so a model that needed retries is never reported with only its last attempt's latency.
async function withRetry(fn, attempts = 3) {
  const t0 = performance.now();
  const log = [];
  let last;
  for (let i = 0; i < attempts; i++) {
    last = await fn();
    log.push({ status: last.status, ms: last.ms, ...(last.status === 0 ? { error: clip(last.text, 120) } : {}) });
    if (last.status !== 0 && last.status < 500 && last.status !== 429) break;
    if (i < attempts - 1) await new Promise(r => setTimeout(r, 1500 * (i + 1)));
  }
  return { ...last, attempts: log, totalMs: Math.round(performance.now() - t0) };
}
const latency = r => `${r.attempts.length} attempt(s) [${r.attempts.map(a => `${a.status}:${a.ms}ms`).join(', ')}], total ${r.totalMs} ms incl. backoff`;

// ---------- WAV helpers (PCM16 mono) ----------
function wav(samples, rate) {
  const buf = Buffer.alloc(44 + samples.length * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + samples.length * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) buf.writeInt16LE(samples[i], 44 + i * 2);
  return buf;
}
// Accepts raw PCM16LE or a RIFF/WAVE container (some TTS models return audio/wav); returns samples and the real rate.
function decodePcm(b64, mimeType) {
  let b = Buffer.from(b64, 'base64');
  let rate = Number(/rate=(\d+)/.exec(mimeType)?.[1] ?? 24000);
  if (b.toString('ascii', 0, 4) === 'RIFF') {
    let off = 12;
    while (off + 8 <= b.length) {
      const id = b.toString('ascii', off, off + 4), size = b.readUInt32LE(off + 4);
      if (id === 'fmt ') {
        rate = b.readUInt32LE(off + 12);
        if (b.readUInt16LE(off + 8) !== 1 || b.readUInt16LE(off + 10) !== 1 || b.readUInt16LE(off + 22) !== 16) throw new Error('TTS WAV is not mono PCM16');
      }
      if (id === 'data') { b = b.subarray(off + 8, off + 8 + Math.min(size, b.length - off - 8)); break; }
      off += 8 + size + (size & 1);
    }
  }
  const out = new Int16Array(b.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = b.readInt16LE(i * 2);
  return { pcm: out, rate };
}
// Trim leading/trailing silence by a 10 ms RMS gate; returns the voiced region (the synthetic placement reference).
function trimSilence(pcm, rate, gate = 500) {
  const win = Math.round(rate / 100);
  const rms = i => { let s = 0; const end = Math.min(i + win, pcm.length); for (let j = i; j < end; j++) s += pcm[j] * pcm[j]; return Math.sqrt(s / Math.max(1, end - i)); };
  let start = 0, end = pcm.length;
  while (start < pcm.length && rms(start) < gate) start += win;
  while (end > start && rms(Math.max(start, end - win)) < gate) end -= win;
  return pcm.subarray(start, end);
}
function resample(pcm, from, to) {
  if (from === to) return pcm;
  // Linear interpolation; adequate for a probe. Production resampling is validated separately (T03).
  const n = Math.floor(pcm.length * to / from), out = new Int16Array(n);
  for (let i = 0; i < n; i++) { const x = i * from / to, i0 = Math.floor(x), f = x - i0; out[i] = Math.round((pcm[i0] ?? 0) * (1 - f) + (pcm[i0 + 1] ?? pcm[i0] ?? 0) * f); }
  return out;
}

// ---------- 1. env ----------
// Required names depend on the selected sections. Default Agora probe also tests /join (which needs GEMINI_API_KEY) unless --skip-agora-join is set.
const only = option('--only');
report.only = only ?? null;
const AGORA_BASE_VARS = ['AGORA_APP_ID', 'AGORA_APP_CERTIFICATE', 'AGORA_CUSTOMER_ID', 'AGORA_CUSTOMER_SECRET'];
const requiredFor = section => {
  const sections = section ? [section] : ['agora', 'timing', 'intent'];
  const req = [];
  if (sections.includes('agora')) {
    req.push(...AGORA_BASE_VARS);
    if (!flag('--skip-agora-join')) req.push('GEMINI_API_KEY');
  }
  if (sections.includes('timing')) req.push('GEMINI_API_KEY');
  return [...new Set(req)];
};

// Affirmative check for repeated /leave: accepts 2xx, 404, or 400 ErrConflict whose reason explicitly states the task
// is already shutting down / stopped / left, and rejects negations such as "The task is not shutting down."
function isRepeatLeaveAlreadyEnded(status, json) {
  if (status >= 200 && status < 300) return true;
  if (status === 404) return true;
  if (status !== 400 || json?.detail !== 'ErrConflict') return false;
  const reason = String(json?.reason ?? '');
  if (/\b(not|never|cannot|can't|isn't|aren't|unable|failed)\b/i.test(reason)) return false;
  return /\balready in the process of shutting down\b|\balready shutting down\b|\bis shutting down\b|\balready (stopped|left|terminated)\b/i.test(reason);
}

// ---------- 2. Agora ----------
async function probeAgora() {
  if (AGORA_BASE_VARS.some(k => !env[k])) return record('agora', 'FAIL', { summary: 'Agora credentials missing' });
  const require = createRequire(path.join(root, 'apps/server/package.json'));
  const { RtcTokenBuilder, RtcRole } = require('agora-token');
  const channel = `ps_probe_${Date.now().toString(36)}`;
  const token = RtcTokenBuilder.buildTokenWithUid(env.AGORA_APP_ID, env.AGORA_APP_CERTIFICATE, channel, 2001, RtcRole.PUBLISHER, 600, 600);
  addSecret(token);
  record('agora.token', token.startsWith('007') ? 'PASS' : 'FAIL', { summary: `AccessToken2 built locally (length ${token.length}, version prefix ${token.slice(0, 3)})` });
  const restRoot = (env.AGORA_REST_BASE_URL || 'https://api.agora.io/api/conversational-ai-agent/v2').replace(/\/+$/, '');
  const base = `${restRoot}/projects/${encodeURIComponent(env.AGORA_APP_ID)}`;
  const headers = { Authorization: `Basic ${agoraBasic}`, 'Content-Type': 'application/json' };
  const list = await timedFetch(`${base}/agents?limit=1`, { headers }, 15_000);
  record('agora.rest', list.status === 200 ? 'PASS' : 'FAIL', { summary: `GET /agents → HTTP ${list.status} in ${list.ms} ms${list.status === 200 ? '' : ': ' + clip(list.text, 200)}`, httpStatus: list.status, ms: list.ms });
  if (flag('--skip-agora-join') || list.status !== 200) return;
  if (!env.GEMINI_API_KEY) return record('agora.join(text-only,no-greeting)', 'FAIL', { summary: 'GEMINI_API_KEY missing for MLLM join probe (use --skip-agora-join for token+REST only)' });
  // Throw-away agent to verify ConvoAI REST join/leave lifecycle; left immediately. (Production v1.1 uses pure RTC without a muted background MLLM.)
  const model = env.VOICE_COPILOT_MODEL || 'models/gemini-3.8-live';
  const instructions = 'You only listen. Never speak.';
  const body = {
    name: channel, properties: {
      channel, token, agent_rtc_uid: '2001', remote_rtc_uids: ['1001'], enable_string_uid: false, idle_timeout: 120,
      parameters: { data_channel: 'datastream', transcript: { enable: true, protocol_version: 'v2' } },
      mllm: {
        enable: true, vendor: 'gemini', url: env.VOICE_COPILOT_URL || undefined, api_key: env.GEMINI_API_KEY, model,
        instructions,
        input_modalities: ['audio'], output_modalities: ['text'],
        params: { model, instructions, transcribe_agent: false, transcribe_user: true },
      },
    },
  };
  const join = await timedFetch(`${base}/join`, { method: 'POST', headers, body: JSON.stringify(body) }, 20_000);
  save('agora-join.redacted.json', { request: redactDeep(body), status: join.status, ms: join.ms, response: join.json ?? clip(join.text, 400) });
  const agentId = join.json?.agent_id;
  record('agora.join(text-only,no-greeting)', agentId ? 'PASS' : 'FAIL', {
    summary: `POST /join (mllm vendor gemini, model ${model}, output_modalities [text]) → HTTP ${join.status} in ${join.ms} ms${agentId ? '' : ': ' + clip(join.text, 200)}`,
    httpStatus: join.status, ms: join.ms, mllmModel: model, responseKeys: join.json ? Object.keys(join.json) : [],
  });
  if (!agentId) return;
  const leave = await timedFetch(`${base}/agents/${encodeURIComponent(agentId)}/leave`, { method: 'POST', headers, body: '{}' }, 15_000);
  const again = await timedFetch(`${base}/agents/${encodeURIComponent(agentId)}/leave`, { method: 'POST', headers, body: '{}' }, 15_000);
  save('agora-leave.redacted.json', { first: { status: leave.status, ms: leave.ms, body: leave.json ?? clip(leave.text, 400) }, repeated: { status: again.status, ms: again.ms, body: again.json ?? clip(again.text, 400) } });
  const repeatEnded = isRepeatLeaveAlreadyEnded(again.status, again.json);
  record('agora.leave', leave.status >= 200 && leave.status < 300 && repeatEnded ? 'PASS' : 'FAIL', {
    summary: `leave → HTTP ${leave.status}; repeated leave → HTTP ${again.status} ${clip(again.text, 200)}; repeat classified as ${repeatEnded ? 'already-ended' : 'FAILURE'}`,
    httpStatus: leave.status, repeatStatus: again.status, repeatBody: again.json ?? clip(again.text, 400),
  });
}

// ---------- 3. synthetic test audio with known placement ----------
const PHRASES = ['这个改成红色', '这个改成蓝色', '把这个挪到这里'];
// What each phrase must yield: its first character and every deictic mention as consecutive characters, in order.
const PHRASE_EXPECT = [
  { first: '这', mentions: [['这', '个']] },
  { first: '这', mentions: [['这', '个']] },
  { first: '把', mentions: [['这', '个'], ['这', '里']] },
];
const bare = s => String(s ?? '').replace(/[\s。，、！？,.!?]+$/u, '');
async function tts(text) {
  const model = option('--tts-model') ?? 'gemini-3.8-flash-tts';
  const r = await withRetry(() => timedFetch(`${GEMINI}/models/${model}:generateContent`, {
    method: 'POST', headers: { 'x-goog-api-key': env.GEMINI_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: [{ parts: [{ text }] }], generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } } } }),
  }, 60_000));
  const part = r.json?.candidates?.[0]?.content?.parts?.find(p => p.inlineData);
  if (!part) throw new Error(`TTS HTTP ${r.status}: ${clip(r.text, 200)}`);
  const { pcm, rate } = decodePcm(part.inlineData.data, part.inlineData.mimeType);
  return { pcm, rate, mimeType: part.inlineData.mimeType, model };
}
// 800 ms silence + phrase + 500 ms gap + phrase + 500 ms gap + phrase + 400 ms silence; each phrase trimmed to its voiced region.
async function buildClip() {
  const parts = [];
  for (const p of PHRASES) parts.push(await tts(p));
  const rate = parts[0].rate;
  if (parts.some(p => p.rate !== rate)) throw new Error('TTS returned mixed sample rates');
  const ms = n => Math.round(rate * n / 1000);
  const voiced = parts.map(p => trimSilence(p.pcm, rate));
  const total = ms(800) + voiced.reduce((s, v) => s + v.length, 0) + ms(500) * (voiced.length - 1) + ms(400);
  const pcm = new Int16Array(total);
  const placements = [];
  let at = ms(800);
  voiced.forEach((v, i) => {
    pcm.set(v, at);
    placements.push({ phrase: PHRASES[i], voicedStartMs: Math.round(at / rate * 1000), voicedEndMs: Math.round((at + v.length) / rate * 1000) });
    at += v.length + ms(500);
  });
  return { pcm, rate, placements, durationMs: Math.round(total / rate * 1000), ttsModel: parts[0].model, ttsMime: parts[0].mimeType };
}

// ---------- 4. word timing ----------
const quantum = words => { const v = words.flatMap(w => [w.startMs, w.endMs]).filter(x => x != null); const gcd = (a, b) => b ? gcd(b, a % b) : a; let g = 0; for (const x of v) g = gcd(g, Math.abs(x)); return g || null; };
const parseOffset = s => { const m = /^(-?\d+(?:\.\d+)?)s$/.exec(String(s ?? '')); return m ? Math.round(Number(m[1]) * 1000) : null; };
async function transcribe(wavBuf, label) {
  const model = env.TIMING_MODEL || 'gemini-3.5-transcribe';
  const body = {
    model: `models/${model.replace(/^models\//, '')}`,
    input: [{ type: 'audio', data: wavBuf.toString('base64'), mime_type: 'audio/wav' }],
    generation_config: { transcription_config: { mode: { type: 'verbatim', timestamp_granularities: ['word'] }, language_codes: ['cmn-Hans-CN'] } },
  };
  const r = await withRetry(() => timedFetch(`${GEMINI}/interactions`, { method: 'POST', headers: { 'x-goog-api-key': env.GEMINI_API_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 60_000));
  save(`timing-${label}.redacted.json`, { attempts: r.attempts, totalMs: r.totalMs, response: r.json ?? clip(r.text, 2000) });
  const words = [];
  let text = '';
  for (const step of r.json?.steps ?? []) for (const c of step.content ?? []) {
    if (typeof c.text === 'string') text += c.text;
    for (const a of c.annotations ?? []) if (a.type === 'word_info') words.push({ text: a.text, startIndex: a.start_index ?? null, endIndex: a.end_index ?? null, startMs: parseOffset(a.start_offset), endMs: parseOffset(a.end_offset), rawStart: a.start_offset, rawEnd: a.end_offset });
  }
  // start_index/end_index observed as UTF-8 BYTE offsets; every word must carry them and decode to its own text.
  const bytes = Buffer.from(text, 'utf8');
  const indexIsUtf8 = words.length > 0 && words.every(w => Number.isInteger(w.startIndex) && Number.isInteger(w.endIndex)
    && w.startIndex >= 0 && w.startIndex <= w.endIndex && w.endIndex <= bytes.length
    && bytes.subarray(w.startIndex, w.endIndex).toString('utf8') === w.text)
    // Spans must advance through the text without overlap, so a repeated 「这个」 cannot reuse an earlier span.
    && words.every((w, i) => i === 0 || w.startIndex >= words[i - 1].endIndex);
  const offsetsParsed = words.length > 0 && words.every(w => w.startMs != null && w.endMs != null && w.endMs >= w.startMs);
  const monotonic = words.every((w, i) => i === 0 || w.startMs >= words[i - 1].startMs);
  return { ...r, text, words, model, indexIsUtf8, offsetsParsed, monotonic };
}

async function probeTiming() {
  if (!env.GEMINI_API_KEY) return record('timing', 'FAIL', { summary: 'GEMINI_API_KEY missing' });
  let clipData;
  try { clipData = await buildClip(); } catch (e) { return record('timing.synthetic-audio', 'FAIL', { summary: e.message }); }
  record('timing.synthetic-audio', 'PASS', { summary: `TTS ${clipData.ttsModel} ${clipData.ttsMime}; duration ${clipData.durationMs} ms; placements ${JSON.stringify(clipData.placements)}`, mode: 'synthetic', placements: clipData.placements, sampleRate: clipData.rate, durationMs: clipData.durationMs });
  const repeats = Number(option('--repeat') ?? 1);
  for (let i = 1; i <= repeats; i++) {
    const byRate = {};
    for (const [tag, pcm, rate] of [['native', clipData.pcm, clipData.rate], ['16k', resample(clipData.pcm, clipData.rate, 16000), 16000]]) {
      const label = `${tag}-r${i}`;
      const buf = wav(pcm, rate);
      if (i === 1) save(`synthetic-${tag}.wav`, buf);
      const t = await transcribe(buf, label);
      byRate[tag] = t;
      const onsets = clipData.placements.map((p, pi) => {
        const inWindow = t.words.filter(x => x.startMs != null && x.startMs >= p.voicedStartMs - 200 && x.startMs < p.voicedEndMs + 200);
        const w = inWindow[0];
        const expect = PHRASE_EXPECT[pi];
        let from = 0;
        const mentions = expect.mentions.map(chars => {
          for (let k = from; k + chars.length <= inWindow.length; k++) {
            if (chars.every((ch, j) => bare(inWindow[k + j].text) === ch)) { from = k + chars.length; return { text: chars.join(''), startMs: inWindow[k].startMs }; }
          }
          return { text: chars.join(''), startMs: null };
        });
        const firstOk = bare(w?.text) === expect.first;
        return { phrase: p.phrase, firstWord: w?.text ?? null, firstWordExpected: expect.first, firstOk, mentions, referenceMs: p.voicedStartMs, returnedMs: w?.startMs ?? null, diffMs: w ? w.startMs - p.voicedStartMs : null };
      });
      const ok = t.status === 200 && t.indexIsUtf8 && t.offsetsParsed && t.monotonic && onsets.every(o => o.firstOk && o.mentions.every(m => m.startMs != null));
      record(`timing.${label}(${rate}Hz)`, ok ? 'PASS' : 'FAIL', {
        summary: `HTTP ${t.status}, ${latency(t)}; text「${t.text.trim()}」; ${t.words.length} words; index ${t.indexIsUtf8 ? 'UTF-8 bytes' : 'NOT verified'}; offsets ${t.offsetsParsed ? 'parsed' : 'NOT parsed'}; observed quantum ${quantum(t.words)} ms; phrase-onset diffs ${JSON.stringify(onsets.map(o => o.diffMs))} ms; mentions ${onsets.flatMap(o => o.mentions.map(m => `${m.text}@${m.startMs}`)).join(' ')}`,
        mode: 'synthetic', httpStatus: t.status, attempts: t.attempts, totalMs: t.totalMs, transcript: t.text, words: t.words,
        indexIsUtf8: t.indexIsUtf8, offsetsParsed: t.offsetsParsed, monotonic: t.monotonic, observedQuantumMs: quantum(t.words), phraseOnsets: onsets,
      });
    }
    const a = byRate.native?.words ?? [], b = byRate['16k']?.words ?? [];
    const diffs = [];
    for (let k = 0; k < Math.max(a.length, b.length); k++) {
      if (a[k]?.text !== b[k]?.text || a[k]?.startMs !== b[k]?.startMs || a[k]?.endMs !== b[k]?.endMs) diffs.push({ index: k, native: a[k] && `${a[k].text} ${a[k].startMs}-${a[k].endMs}`, k16: b[k] && `${b[k].text} ${b[k].startMs}-${b[k].endMs}` });
    }
    record(`timing.rate-compare-r${i}`, 'INFO', { summary: diffs.length ? `${diffs.length} word boundaries differ between ${clipData.rate} Hz and 16 kHz` : 'all word texts and boundaries identical', differences: diffs });
  }
}

// ---------- 5. intent ----------
const INTENT_CASES = [
  { id: 'two-colors', prompt: '用户语句：「[m1:这个]改成红色，[m2:这个]改成蓝色」。可用指代：m1(ENTITY), m2(ENTITY)。',
    expect: [{ kind: 'set_background', targetMentionId: 'm1', color: 'red' }, { kind: 'set_background', targetMentionId: 'm2', color: 'blue' }] },
  { id: 'move', prompt: '用户语句：「把[m1:这个]挪到[m2:这里]」。可用指代：m1(ENTITY), m2(LOCATION)。',
    expect: [{ kind: 'move_to', targetMentionId: 'm1', destinationMentionId: 'm2' }] },
];
const INTENT_RULES = '只输出 JSON：{"operations":[{"kind":"set_background"|"move_to","targetMentionId":"…","color":"英文 CSS 颜色名(仅set_background)","destinationMentionId":"…(仅move_to)"}]}，只引用已有 mentionId。';
const COLOR_ALIASES = { red: ['red', '#f00', '#ff0000'], blue: ['blue', '#00f', '#0000ff'] };
function checkIntent(out, expect) {
  let p = null;
  try { p = JSON.parse(String(out).replace(/^```(?:json)?|```$/g, '').trim()); } catch {}
  const ops = p?.operations;
  const ok = Array.isArray(ops) && ops.length === expect.length && expect.every((e, i) => {
    const o = ops[i];
    if (!o || o.kind !== e.kind || o.targetMentionId !== e.targetMentionId) return false;
    if (e.kind === 'set_background') return COLOR_ALIASES[e.color].includes(String(o.color ?? '').trim().toLowerCase()) && o.destinationMentionId == null;
    return o.destinationMentionId === e.destinationMentionId && o.color == null;
  });
  return { parsed: p, ok };
}
async function runIntentCandidate(label, call) {
  for (const c of INTENT_CASES) {
    const r = await withRetry(() => call(`${c.prompt}${INTENT_RULES}`));
    const out = r.output ?? '';
    const { parsed, ok } = checkIntent(out, c.expect);
    save(`intent-${label.replace(/[^\w.-]+/g, '_')}-${c.id}.redacted.json`, { candidate: label, ...(label.startsWith('openai-compatible/') && report.intentEndpoint ? { endpoint: report.intentEndpoint.endpoint, variableFamily: report.intentEndpoint.variableFamily } : {}), case: c.id, attempts: r.attempts, totalMs: r.totalMs, output: out, error: out ? undefined : clip(r.text, 300) });
    record(`intent.${label}.${c.id}`, ok ? 'PASS' : 'FAIL', { summary: `${latency(r)}; ${clip(out || r.text, 200)}`, attempts: r.attempts, totalMs: r.totalMs, output: parsed ?? clip(out, 400) });
  }
}
async function probeIntent() {
  const schema = { type: 'OBJECT', properties: { operations: { type: 'ARRAY', items: { type: 'OBJECT', properties: {
    kind: { type: 'STRING', enum: ['set_background', 'move_to'] }, targetMentionId: { type: 'STRING' }, color: { type: 'STRING' }, destinationMentionId: { type: 'STRING' } }, required: ['kind', 'targetMentionId'] } } }, required: ['operations'] };
  const provider = env.INTENT_PROVIDER || '';
  const compare = flag('--compare-intent') || !provider;
  if (provider === 'gemini' && (!env.GEMINI_API_KEY || !env.INTENT_MODEL)) record('intent.gemini', 'FAIL', { summary: `INTENT_PROVIDER=gemini but missing ${['GEMINI_API_KEY', 'INTENT_MODEL'].filter(k => !env[k]).join(', ')}` });
  const geminiModels = provider === 'gemini' && !compare
    ? [env.INTENT_MODEL].filter(Boolean)
    : compare ? [...new Set([provider === 'gemini' ? env.INTENT_MODEL : null, 'gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-3.1-flash-lite'].filter(Boolean))] : [];
  if (env.GEMINI_API_KEY) for (const model of geminiModels) {
    await runIntentCandidate(`gemini/${model}`, async text => {
      const r = await timedFetch(`${GEMINI}/models/${model}:generateContent`, { method: 'POST', headers: { 'x-goog-api-key': env.GEMINI_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text }] }], generationConfig: { responseMimeType: 'application/json', responseSchema: schema, temperature: 0 } }) }, 30_000);
      return { ...r, output: r.json?.candidates?.[0]?.content?.parts?.map(p => p.text).join('') ?? '' };
    });
  }
  if (provider === 'gemini' && !compare) return;
  const usesExplicitCompat = provider === 'openai-compatible' || (provider === 'rule-with-llm-fallback' && Boolean(env.INTENT_API_BASE_URL || env.INTENT_API_KEY || env.INTENT_MODEL));
  const compat = usesExplicitCompat
    ? { family: 'INTENT_*', base: env.INTENT_API_BASE_URL, key: env.INTENT_API_KEY, model: env.INTENT_MODEL, names: ['INTENT_API_BASE_URL', 'INTENT_API_KEY', 'INTENT_MODEL'] }
    : { family: 'CODING_AGENT_*', base: env.CODING_AGENT_BASE_URL, key: env.CODING_AGENT_API_KEY, model: env.CODING_AGENT_MODEL, names: ['CODING_AGENT_BASE_URL', 'CODING_AGENT_API_KEY', 'CODING_AGENT_MODEL'] };
  const absent = compat.names.filter((n, i) => ![compat.base, compat.key, compat.model][i]);
  if (absent.length) return record('intent.openai-compatible', provider === 'openai-compatible' ? 'FAIL' : 'SKIP', { summary: `missing ${absent.join(', ')}` });
  addSecret(compat.key);
  let endpoint;
  try { const u = new URL(compat.base); endpoint = `${u.origin}${u.pathname.replace(/\/+$/, '')}`; }
  catch { return record('intent.openai-compatible', 'FAIL', { summary: `${compat.names[0]} is not a valid URL` }); }
  report.intentEndpoint = { endpoint, variableFamily: compat.family, variables: compat.names, model: compat.model };
  record('intent.openai-compatible.config', 'INFO', { summary: `endpoint ${endpoint} via ${compat.family} (${compat.names.join(', ')}), model ${compat.model}`, ...report.intentEndpoint });
  await runIntentCandidate(`openai-compatible/${compat.model}`, async text => {
    const r = await timedFetch(`${compat.base.replace(/\/+$/, '')}/chat/completions`, { method: 'POST', headers: { Authorization: `Bearer ${compat.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: compat.model, temperature: 0, response_format: { type: 'json_object' }, messages: [{ role: 'user', content: text }] }) }, 30_000);
    return { ...r, output: r.json?.choices?.[0]?.message?.content ?? '' };
  });
}

// Argument validation: print only option/variable names and allowed values — never echo raw untrusted values.
const argErrors = [...parsed.errors];
if (only !== undefined && !['agora', 'timing', 'intent'].includes(only)) argErrors.push('--only must be agora|timing|intent');
const repeatArg = option('--repeat');
if (repeatArg !== undefined && !(Number.isInteger(Number(repeatArg)) && Number(repeatArg) > 0)) argErrors.push('--repeat must be a positive integer');
if (env.INTENT_PROVIDER && !['rule-with-llm-fallback', 'gemini', 'openai-compatible'].includes(env.INTENT_PROVIDER)) {
  argErrors.push('INTENT_PROVIDER must be rule-with-llm-fallback|gemini|openai-compatible');
}
if (argErrors.length) {
  // Nothing has been called yet; do not create an evidence directory for an invalid invocation.
  console.log(`[FAIL] args — ${redactString(argErrors.join('; '))}`);
  process.exit(1);
}
{
  const missing = requiredFor(only).filter(k => !env[k]);
  record('env', missing.length ? 'FAIL' : 'PASS', { summary: missing.length ? `missing for ${only ?? 'all sections'}: ${missing.join(', ')}` : `required names for ${only ?? 'all sections'} present (source ${report.envSource})`, missing });
  if (!only || only === 'agora') await probeAgora().catch(e => record('agora', 'FAIL', { summary: e.message }));
  if (!only || only === 'timing') await probeTiming().catch(e => record('timing', 'FAIL', { summary: e.message }));
  if (!only || only === 'intent') await probeIntent().catch(e => record('intent', 'FAIL', { summary: e.message }));
  if (!report.checks.some(c => c.name !== 'env' && (c.status === 'PASS' || c.status === 'FAIL'))) record('coverage', 'FAIL', { summary: 'no requested probe produced a PASS/FAIL result (everything skipped)' });
}
save('probe-report.json', report);
const failed = report.checks.filter(c => c.status === 'FAIL').length;
console.log(`\n${report.checks.length} checks, ${failed} failed. Redacted run: ${path.relative(root, outDir)}`);
process.exitCode = failed ? 1 : 0;
