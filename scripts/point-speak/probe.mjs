#!/usr/bin/env node
// M0 capability probe for 边说边指. Prints only variable NAMES and redacted samples, never secret values.
// Usage: pnpm probe:point-speak [-- --skip-agora-join] [--env <file>] [--out <dir>]
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const flag = name => args.includes(name);
const option = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const outDir = path.resolve(root, option('--out') ?? 'docs/evidence/probe-samples');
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
  for (const [k, v] of Object.entries(process.env)) if (/^(AGORA_|GEMINI_|VOICE_COPILOT_|TIMING_|INTENT_)/.test(k) && v) env[k] = v;
  // The existing Forma server stores the Gemini key as the MLLM key; reuse it when GEMINI_API_KEY is absent.
  if (!env.GEMINI_API_KEY && env.VOICE_COPILOT_VENDOR === 'gemini_live' && env.VOICE_COPILOT_MLLM_API_KEY) {
    env.GEMINI_API_KEY = env.VOICE_COPILOT_MLLM_API_KEY;
    env.__geminiKeyFrom = 'VOICE_COPILOT_MLLM_API_KEY';
  }
  return env;
}

const env = loadEnv();
const secrets = ['AGORA_APP_CERTIFICATE', 'AGORA_CUSTOMER_ID', 'AGORA_CUSTOMER_SECRET', 'GEMINI_API_KEY', 'VOICE_COPILOT_MLLM_API_KEY', 'INTENT_API_KEY']
  .map(k => env[k]).filter(v => v && v.length >= 8);
function redact(value) {
  let text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  for (const s of secrets) text = text.split(s).join('[REDACTED]');
  return text.replace(/"(token|api_key|Authorization)"\s*:\s*"[^"]*"/gi, '"$1": "[REDACTED]"').replace(/\b007[A-Za-z0-9+/=]{40,}/g, '[RTC_TOKEN_REDACTED]');
}
const report = { probedAt: new Date().toISOString(), envSource: env.__source ?? null, geminiKeyFrom: env.__geminiKeyFrom ?? 'GEMINI_API_KEY', checks: [] };
function record(name, status, details) {
  report.checks.push({ name, status, ...details });
  console.log(`[${status}] ${name}${details.summary ? ' — ' + details.summary : ''}`);
}
function save(name, data) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, name), Buffer.isBuffer(data) || typeof data === 'string' ? data : redact(data) + '\n');
}

async function timedFetch(url, init = {}, timeoutMs = 30_000) {
  const t0 = performance.now();
  const res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, ms: Math.round(performance.now() - t0), text, json };
}

// Up to 3 attempts on 429/5xx/network errors with short backoff; the attempt count is recorded.
async function withRetry(fn, attempts = 3) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try { last = await fn(); if (last.status < 500 && last.status !== 429) return { ...last, attempts: i + 1 }; }
    catch (e) { last = { status: 0, ms: 0, text: e.message, json: null }; }
    await new Promise(r => setTimeout(r, 1500 * (i + 1)));
  }
  return { ...last, attempts };
}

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
      if (id === 'fmt ') { rate = b.readUInt32LE(off + 12); if (b.readUInt16LE(off + 10) !== 1 || b.readUInt16LE(off + 22) !== 16) throw new Error('TTS WAV is not mono PCM16'); }
      if (id === 'data') { b = b.subarray(off + 8, off + 8 + Math.min(size, b.length - off - 8)); break; }
      off += 8 + size + (size & 1);
    }
  }
  return { pcm: pcmFromBuffer(b), rate };
}
function pcmFromBuffer(b) { const out = new Int16Array(b.length >> 1); for (let i = 0; i < out.length; i++) out[i] = b.readInt16LE(i * 2); return out; }
// Trim leading/trailing silence by a 10 ms RMS gate; returns the voiced region.
function trimSilence(pcm, rate, gate = 500) {
  const win = Math.round(rate / 100);
  const rms = i => { let s = 0; for (let j = i; j < Math.min(i + win, pcm.length); j++) s += pcm[j] * pcm[j]; return Math.sqrt(s / win); };
  let start = 0, end = pcm.length;
  while (start < pcm.length && rms(start) < gate) start += win;
  while (end > start && rms(Math.max(start, end - win)) < gate) end -= win;
  return pcm.subarray(start, end);
}

// ---------- 1. env ----------
const required = ['AGORA_APP_ID', 'AGORA_APP_CERTIFICATE', 'AGORA_CUSTOMER_ID', 'AGORA_CUSTOMER_SECRET', 'GEMINI_API_KEY'];
const missing = required.filter(k => !env[k]);
record('env', missing.length ? 'FAIL' : 'PASS', { summary: missing.length ? `missing: ${missing.join(', ')}` : `all required names present (source ${report.envSource})`, missing });

// ---------- 2. Agora ----------
async function probeAgora() {
  if (missing.some(k => k.startsWith('AGORA_'))) return record('agora', 'SKIP', { summary: 'credentials missing' });
  const require = createRequire(path.join(root, 'apps/server/package.json'));
  const { RtcTokenBuilder, RtcRole } = require('agora-token');
  const channel = `ps_probe_${Date.now().toString(36)}`;
  const token = RtcTokenBuilder.buildTokenWithUid(env.AGORA_APP_ID, env.AGORA_APP_CERTIFICATE, channel, 2001, RtcRole.PUBLISHER, 600, 600);
  record('agora.token', token.startsWith('007') ? 'PASS' : 'FAIL', { summary: `AccessToken2 built locally (length ${token.length}, version prefix ${token.slice(0, 3)})` });
  const base = `https://api.agora.io/api/conversational-ai-agent/v2/projects/${encodeURIComponent(env.AGORA_APP_ID)}`;
  const auth = 'Basic ' + Buffer.from(`${env.AGORA_CUSTOMER_ID}:${env.AGORA_CUSTOMER_SECRET}`).toString('base64');
  const list = await timedFetch(`${base}/agents?limit=1`, { headers: { Authorization: auth } }, 15_000).catch(e => ({ status: 0, ms: 0, text: e.message }));
  record('agora.rest', list.status >= 200 && list.status < 300 ? 'PASS' : 'FAIL', { summary: `GET /agents → HTTP ${list.status} in ${list.ms} ms`, httpStatus: list.status, ms: list.ms });
  if (flag('--skip-agora-join') || list.status !== 200) return;
  // Join a throw-away agent with the trial configuration (no greeting, no agent transcript, text output) and leave at once.
  const model = env.VOICE_COPILOT_MODEL || 'models/gemini-3.8-live';
  const body = {
    name: channel, properties: {
      channel, token, agent_rtc_uid: '2001', remote_rtc_uids: ['1001'], enable_string_uid: false, idle_timeout: 120,
      advanced_features: { enable_mllm: true },
      parameters: { data_channel: 'datastream', transcript: { enable: true, protocol_version: 'v2' } },
      mllm: {
        enable: true, vendor: 'gemini', url: env.VOICE_COPILOT_URL || undefined, api_key: env.GEMINI_API_KEY, model,
        instructions: 'You only listen. Never speak.', transcribe_agent: false, transcribe_user: true,
        input_modalities: ['audio'], output_modalities: ['text'], params: { model, instructions: 'You only listen. Never speak.' },
      },
    },
  };
  const join = await timedFetch(`${base}/join`, { method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 20_000).catch(e => ({ status: 0, ms: 0, text: e.message }));
  save('agora-join-response.redacted.json', join.json ?? { raw: join.text.slice(0, 400) });
  const agentId = join.json?.agent_id;
  record('agora.join(text-only,no-greeting)', agentId ? 'PASS' : 'FAIL', { summary: `POST /join → HTTP ${join.status} in ${join.ms} ms${agentId ? '' : ': ' + redact(join.text).slice(0, 200)}`, httpStatus: join.status, ms: join.ms, responseKeys: join.json ? Object.keys(join.json) : [] });
  if (!agentId) return;
  const leave = await timedFetch(`${base}/agents/${encodeURIComponent(agentId)}/leave`, { method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: '{}' }, 15_000).catch(e => ({ status: 0, ms: 0, text: e.message }));
  const again = await timedFetch(`${base}/agents/${encodeURIComponent(agentId)}/leave`, { method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: '{}' }, 15_000).catch(e => ({ status: 0, ms: 0, text: e.message }));
  record('agora.leave', leave.status >= 200 && leave.status < 300 ? 'PASS' : 'FAIL', { summary: `leave → HTTP ${leave.status}; repeated leave → HTTP ${again.status} (idempotency evidence)`, httpStatus: leave.status, repeatStatus: again.status });
}

// ---------- 3. synthetic test audio with known placement ----------
async function tts(text) {
  const model = option('--tts-model') ?? 'gemini-3.8-flash-tts';
  const r = await withRetry(() => timedFetch(`${GEMINI}/models/${model}:generateContent`, {
    method: 'POST', headers: { 'x-goog-api-key': env.GEMINI_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: [{ parts: [{ text }] }], generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } } } }),
  }, 60_000));
  const part = r.json?.candidates?.[0]?.content?.parts?.find(p => p.inlineData);
  if (!part) throw new Error(`TTS HTTP ${r.status}: ${redact(r.text).slice(0, 200)}`);
  const { pcm, rate } = decodePcm(part.inlineData.data, part.inlineData.mimeType);
  return { pcm, rate, mimeType: part.inlineData.mimeType, model };
}
// Build: 800 ms silence + "这个改成红色" + 500 ms gap + "这个改成蓝色" + 400 ms silence, every phrase trimmed to its voiced region.
async function buildClip() {
  const phrases = ['这个改成红色', '这个改成蓝色'];
  const parts = [];
  for (const p of phrases) parts.push(await tts(p));
  const rate = parts[0].rate;
  const lead = Math.round(rate * 0.8), gap = Math.round(rate * 0.5), tail = Math.round(rate * 0.4);
  const voiced = parts.map(p => trimSilence(p.pcm, rate));
  const total = lead + voiced[0].length + gap + voiced[1].length + tail;
  const pcm = new Int16Array(total);
  const placements = [];
  let at = lead;
  voiced.forEach((v, i) => { pcm.set(v, at); placements.push({ phrase: phrases[i], voicedStartMs: Math.round(at / rate * 1000), voicedEndMs: Math.round((at + v.length) / rate * 1000) }); at += v.length + gap; });
  return { pcm, rate, placements, ttsModel: parts[0].model, ttsMime: parts[0].mimeType };
}
function resample(pcm, from, to) {
  if (from === to) return pcm;
  // Linear interpolation; adequate for a probe. Production resampling is validated separately (T04a).
  const n = Math.floor(pcm.length * to / from), out = new Int16Array(n);
  for (let i = 0; i < n; i++) { const x = i * from / to, i0 = Math.floor(x), f = x - i0; out[i] = Math.round((pcm[i0] ?? 0) * (1 - f) + (pcm[i0 + 1] ?? pcm[i0] ?? 0) * f); }
  return out;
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
  save(`timing-${label}.redacted.json`, r.json ?? { raw: r.text.slice(0, 2000) });
  const words = [];
  let text = '';
  for (const step of r.json?.steps ?? []) for (const c of step.content ?? []) {
    if (typeof c.text === 'string') text += c.text;
    for (const a of c.annotations ?? []) if (a.type === 'word_info') words.push({ text: a.text, startIndex: a.start_index ?? null, endIndex: a.end_index ?? null, startMs: parseOffset(a.start_offset), endMs: parseOffset(a.end_offset), rawStart: a.start_offset, rawEnd: a.end_offset });
  }
  // start_index/end_index observed as UTF-8 BYTE offsets (3 per CJK char); verified against the text here.
  const bytes = Buffer.from(text, 'utf8');
  const indexIsUtf8 = words.length > 0 && words.every(w => w.startIndex == null || bytes.subarray(w.startIndex, w.endIndex).toString('utf8') === w.text);
  return { status: r.status, ms: r.ms, attempts: r.attempts, text, words, model, indexIsUtf8 };
}

async function probeTiming() {
  if (!env.GEMINI_API_KEY) return record('timing', 'SKIP', { summary: 'no Gemini key' });
  let clip;
  try { clip = await buildClip(); } catch (e) { return record('timing.synthetic-audio', 'FAIL', { summary: e.message }); }
  record('timing.synthetic-audio', 'PASS', { summary: `TTS ${clip.ttsModel} ${clip.ttsMime}; placements ${JSON.stringify(clip.placements)}`, mode: 'synthetic', placements: clip.placements, sampleRate: clip.rate });
  const repeats = Number(option('--repeat') ?? 1);
  const variants = [];
  for (let i = 1; i <= repeats; i++) variants.push([`native-r${i}`, clip.pcm, clip.rate], [`16k-r${i}`, resample(clip.pcm, clip.rate, 16000), 16000]);
  for (const [label, pcm, rate] of variants) {
    const buf = wav(pcm, rate);
    save(`synthetic-${label}.wav`, buf);
    try {
      const t = await transcribe(buf, label);
      const zhe = t.words.filter(w => /这/.test(w.text));
      const errs = zhe.slice(0, 2).map((w, i) => w.startMs == null ? null : w.startMs - clip.placements[i]?.voicedStartMs);
      record(`timing.${label}(${rate}Hz)`, t.status === 200 && t.words.length ? 'PASS' : 'FAIL', {
        summary: `HTTP ${t.status} in ${t.ms} ms; text「${t.text.trim()}」; ${t.words.length} words; 「这」starts ${zhe.map(w => w.rawStart).join(', ')}; onset − synthetic placement = ${JSON.stringify(errs)} ms; index unit ${t.indexIsUtf8 ? 'UTF-8 bytes' : 'NOT UTF-8 bytes'}; offset quantum ${quantum(t.words)} ms`, indexIsUtf8: t.indexIsUtf8, offsetQuantumMs: quantum(t.words),
        mode: 'synthetic', httpStatus: t.status, ms: t.ms, transcript: t.text, words: t.words, onsetMinusPlacementMs: errs,
      });
    } catch (e) { record(`timing.${label}`, 'FAIL', { summary: e.message }); }
  }
}

// ---------- 5. intent ----------
const INTENT_PROMPT = '用户语句：「[m1:这个]改成红色，[m2:这个]改成蓝色」。可用指代：m1(ENTITY), m2(ENTITY)。只输出 JSON：{"operations":[{"kind":"set_background"|"move_to","targetMentionId":"…","color":"CSS颜色名(仅set_background)","destinationMentionId":"…(仅move_to)"}]}，引用已有 mentionId。';
function checkIntent(out) {
  let p = null;
  try { p = JSON.parse(String(out).replace(/^```(?:json)?|```$/g, '').trim()); } catch {}
  return { parsed: p, ok: p?.operations?.length === 2 && p.operations[0].targetMentionId === 'm1' && p.operations[1].targetMentionId === 'm2' };
}
async function probeIntent() {
  const schema = { type: 'OBJECT', properties: { operations: { type: 'ARRAY', items: { type: 'OBJECT', properties: {
    kind: { type: 'STRING', enum: ['set_background', 'move_to'] }, targetMentionId: { type: 'STRING' }, color: { type: 'STRING' }, destinationMentionId: { type: 'STRING' } }, required: ['kind', 'targetMentionId'] } } }, required: ['operations'] };
  const models = [...new Set([env.INTENT_MODEL, 'gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-3.1-flash-lite'].filter(Boolean))];
  for (const model of env.GEMINI_API_KEY ? models : []) {
    const r = await withRetry(() => timedFetch(`${GEMINI}/models/${model}:generateContent`, { method: 'POST', headers: { 'x-goog-api-key': env.GEMINI_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: INTENT_PROMPT }] }], generationConfig: { responseMimeType: 'application/json', responseSchema: schema, temperature: 0 } }) }, 30_000));
    const out = r.json?.candidates?.[0]?.content?.parts?.map(p => p.text).join('') ?? '';
    save(`intent-${model}.redacted.json`, { model, status: r.status, ms: r.ms, attempts: r.attempts, output: out, error: out ? undefined : redact(r.text).slice(0, 300) });
    const { parsed, ok } = checkIntent(out);
    record(`intent.gemini/${model}`, ok ? 'PASS' : 'FAIL', { summary: `HTTP ${r.status} in ${r.ms} ms after ${r.attempts} attempt(s); ${(out || redact(r.text)).slice(0, 160)}`, httpStatus: r.status, ms: r.ms, attempts: r.attempts, output: parsed ?? out });
  }
  // OpenAI-compatible endpoint already configured for Forma's coding agent: a candidate fallback, never both online.
  const base = env.INTENT_API_BASE_URL || env.CODING_AGENT_BASE_URL, key = env.INTENT_API_KEY || env.CODING_AGENT_API_KEY, model = env.CODING_AGENT_MODEL;
  if (!base || !key || !model) return record('intent.openai-compatible', 'SKIP', { summary: 'no OpenAI-compatible endpoint configured' });
  secrets.push(key);
  const r = await withRetry(() => timedFetch(`${base.replace(/\/+$/, '')}/chat/completions`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, temperature: 0, response_format: { type: 'json_object' }, messages: [{ role: 'user', content: INTENT_PROMPT }] }) }, 30_000));
  const out = r.json?.choices?.[0]?.message?.content ?? '';
  save('intent-openai-compatible.redacted.json', { model, host: new URL(base).host, status: r.status, ms: r.ms, attempts: r.attempts, output: out, error: out ? undefined : redact(r.text).slice(0, 300) });
  const { parsed, ok } = checkIntent(out);
  record(`intent.openai-compatible/${model}`, ok ? 'PASS' : 'FAIL', { summary: `HTTP ${r.status} in ${r.ms} ms; ${(out || redact(r.text)).slice(0, 160)}`, httpStatus: r.status, ms: r.ms, output: parsed ?? out });
}

await probeAgora().catch(e => record('agora', 'FAIL', { summary: e.message }));
await probeTiming().catch(e => record('timing', 'FAIL', { summary: e.message }));
await probeIntent().catch(e => record('intent', 'FAIL', { summary: e.message }));
save('probe-report.json', report);
const failed = report.checks.filter(c => c.status === 'FAIL').length;
console.log(`\n${report.checks.length} checks, ${failed} failed. Redacted samples: ${path.relative(root, outDir)}`);
process.exitCode = failed ? 1 : 0;
