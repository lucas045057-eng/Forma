import http from 'node:http';
import { describe, expect, it } from 'vitest';
import type { AudioClipMeta, PointerSample, SceneSnapshot } from '@spatial/shared/deixis';
import { assertAlignmentResponse } from '../../apps/studio/src/point-speak/api.ts';
import { encodeWavPcm16 } from '../../apps/studio/src/point-speak/audio/wav.ts';
import { runAlignAndEdit } from './align.ts';
import { isRepeatLeaveAlreadyEnded } from './agora.ts';
import { readPointSpeakEnv, type PointSpeakEnv } from './env.ts';
import { jsonResponse } from './http.ts';
import { toNodeHandler } from './node-adapter.ts';
import { createRedactor } from './redact.ts';
import { handleLeave } from './routes/leave.ts';
import { handleSessions } from './routes/sessions.ts';
import { signSessionToken, verifySessionToken } from './session.ts';
import { createGeminiTimingProvider, TRANSIENT_RETRY_BACKOFF_MS } from './timing-provider.ts';
import { MAX_WAV_BYTES } from './wav-check.ts';

function baseEnv(overrides: Partial<PointSpeakEnv> = {}): PointSpeakEnv {
  return {
    ...readPointSpeakEnv({}),
    appOrigin: 'http://localhost',
    agoraAppId: '95b60794d09c4a36ac90d9716e7a7b95',
    agoraAppCertificate: '0123456789abcdef0123456789abcdef',
    agoraCustomerId: 'cid_test_value_123',
    agoraCustomerSecret: 'csec_test_value_456',
    sessionSigningSecret: 'signing-secret-for-unit-tests-only',
    geminiApiKey: 'AIzaTestFakeGeminiKey1234567890abcd',
    ...overrides,
  };
}

function tamperToken(token: string): string {
  const parts = token.split('.');
  const sig = Buffer.from(parts[2], 'base64url');
  sig[0] ^= 0x01;
  parts[2] = sig.toString('base64url');
  return parts.join('.');
}

const ORIGIN_HEADER = { origin: 'http://localhost' };

const SAMPLE_SCENE: SceneSnapshot = {
  version: 0,
  width: 960,
  height: 600,
  elements: [
    { id: 'btn-buy', label: 'A', kind: 'button', x: 48, y: 344, width: 128, height: 44, background: '#756044' },
    { id: 'btn-save', label: 'B', kind: 'button', x: 192, y: 344, width: 128, height: 44, background: '#faf6ee' },
    { id: 'btn-gift', label: 'C', kind: 'button', x: 744, y: 500, width: 168, height: 44, background: '#756044' },
  ],
};

function makeAudio(sampleCount = 16_000, clockStatus: AudioClipMeta['clock']['status'] = 'estimated') {
  const wav = encodeWavPcm16(new Float32Array(sampleCount), 16_000);
  const meta: AudioClipMeta = {
    clipId: 'clip-1',
    sourceSampleRate: 48_000,
    sourceStartFrame: 0,
    sourceFrameCount: sampleCount * 3,
    encodedSampleRate: 16_000,
    encodedSampleCount: sampleCount,
    channels: 1,
    clock: {
      epochId: 'e1',
      slopeMsPerFrame: 1000 / 48_000,
      offsetMs: 1000,
      mappingUncertaintyMs: 2,
      captureOffsetMs: null,
      captureUncertaintyMs: null,
      method: 'linear-fit',
      status: clockStatus,
    },
    resamplingMethod: 'linear',
    resamplingDelayCorrectionMs: 0,
    format: 'wav-pcm16',
  };
  return { wavBase64: Buffer.from(wav).toString('base64'), meta };
}

function utf8WordInfo(text: string, chars: Array<{ char: string; startSec: string | null; endSec: string | null }>) {
  let byteCursor = 0;
  let charCursor = 0;
  return chars.map(item => {
    const idx = text.indexOf(item.char, charCursor);
    const prefixBytes = Buffer.byteLength(text.slice(0, idx), 'utf8');
    const lenBytes = Buffer.byteLength(item.char, 'utf8');
    byteCursor = prefixBytes;
    charCursor = idx + item.char.length;
    return {
      type: 'word_info',
      text: item.char,
      start_index: byteCursor,
      end_index: byteCursor + lenBytes,
      start_offset: item.startSec,
      end_offset: item.endSec,
    };
  });
}

describe('stateless session & Agora isolation', () => {
  it('returns 503 (never silent mock) when APP_ORIGIN or Agora/signing credentials are missing or invalid', async () => {
    const emptyEnv = readPointSpeakEnv({});
    const noOriginRes = await handleSessions(
      new Request('http://localhost/api/copilot/sessions', { method: 'POST', headers: { origin: 'https://evil.example.com' } }),
      baseEnv({ appOrigin: '' }),
    );
    expect(noOriginRes.status).toBe(503);
    expect(((await noOriginRes.json()) as { code: string }).code).toBe('NOT_CONFIGURED');

    const res = await handleSessions(
      new Request('http://localhost/api/copilot/sessions', { method: 'POST', headers: ORIGIN_HEADER }),
      { ...emptyEnv, appOrigin: 'http://localhost' },
    );
    expect(res.status).toBe(503);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe('NOT_CONFIGURED');
    expect(body.message).toContain('AGORA_APP_ID');
    expect(body.message).toContain('SESSION_SIGNING_SECRET');

    const badCertRes = await handleSessions(
      new Request('http://localhost/api/copilot/sessions', { method: 'POST', headers: ORIGIN_HEADER }),
      baseEnv({ agoraAppCertificate: 'not-a-valid-32-hex-cert' }),
    );
    expect(badCertRes.status).toBe(503);
    expect(((await badCertRes.json()) as { code: string }).code).toBe('NOT_CONFIGURED');
  });

  it('issues isolated per-visitor channels, 007 RTC token, pst1.* token and epoch-ms expiry', async () => {
    const env = baseEnv();
    const t0 = Date.now();
    const res1 = await handleSessions(new Request('http://localhost/api/copilot/sessions', { method: 'POST', headers: ORIGIN_HEADER }), env);
    const res2 = await handleSessions(new Request('http://localhost/api/copilot/sessions', { method: 'POST', headers: ORIGIN_HEADER }), env);
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    const s1 = (await res1.json()) as { appId: string; channel: string; uid: number; rtcToken: string; sessionToken: string; expiresAt: number; evidenceMode: string };
    const s2 = (await res2.json()) as typeof s1;
    expect(s1.appId).toBe(env.agoraAppId);
    expect(s1.channel).not.toBe(s2.channel);
    expect(s1.rtcToken.startsWith('007')).toBe(true);
    expect(s1.sessionToken.startsWith('pst1.')).toBe(true);
    expect(s1.evidenceMode).toBe('live');
    expect(s1.expiresAt).toBeGreaterThan(t0 + 800_000);
    const verified = verifySessionToken(s1.sessionToken, env.sessionSigningSecret, t0 + 1000);
    expect(verified.ok).toBe(true);
    if (verified.ok) expect(verified.payload.channel).toBe(s1.channel);

    const synthRes = await handleSessions(
      new Request('http://localhost/api/copilot/sessions', { method: 'POST', headers: ORIGIN_HEADER }),
      baseEnv({ geminiApiBaseUrl: 'http://127.0.0.1:3199/__e2e/gemini/v1beta' }),
    );
    expect(synthRes.status).toBe(200);
    expect(((await synthRes.json()) as { evidenceMode: string }).evidenceMode).toBe('synthetic');
  });

  it('rejects tampered, non-canonical base64url, or expired tokens on /align-and-edit and /leave', async () => {
    const env = baseEnv();
    const valid = signSessionToken(
      { v: 1, sessionId: 's1', channel: 'c1', userUid: 100001, purpose: 'point-speak', issuedAt: 1000, expiresAt: 2000 },
      env.sessionSigningSecret,
    );
    const liveToken = signSessionToken(
      { v: 1, sessionId: 's2', channel: 'c2', userUid: 100002, purpose: 'point-speak', issuedAt: 1000, expiresAt: Date.now() + 600_000 },
      env.sessionSigningSecret,
    );
    const tampered = tamperToken(liveToken);

    const leaveTampered = await handleLeave(
      new Request('http://localhost/api/copilot/leave', { method: 'POST', headers: ORIGIN_HEADER, body: JSON.stringify({ sessionToken: tampered }) }),
      env,
    );
    expect(leaveTampered.status).toBe(401);
    expect(((await leaveTampered.json()) as { code: string }).code).toBe('SESSION_INVALID');

    // Flip trailing non-canonical base64url padding bit: 256-bit HMAC -> 43 chars, last char encodes 2 low unused bits
    const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const parts = valid.split('.');
    const lastIdx = B64URL.indexOf(parts[2].at(-1)!);
    const altChar = B64URL[lastIdx ^ 0x01];
    parts[2] = parts[2].slice(0, -1) + altChar;
    const nonCanonical = parts.join('.');
    expect(verifySessionToken(nonCanonical, env.sessionSigningSecret, 1500).ok).toBe(false);

    const alignExpired = await runAlignAndEdit(
      new Request('http://localhost/api/align-and-edit', {
        method: 'POST',
        headers: ORIGIN_HEADER,
        body: JSON.stringify({ sessionToken: valid, turnId: 't1', revision: 0, configVersion: 'v1', audio: makeAudio(), pointer: [], scene: SAMPLE_SCENE }),
      }),
      { env, now: () => 2001 },
    );
    expect(alignExpired.status).toBe(401);
    expect(((await alignExpired.json()) as { code: string }).code).toBe('SESSION_EXPIRED');
  });

  it('handles idempotent leave for pure RTC and optional ConvoAI agentId', async () => {
    const env = baseEnv();
    const future = Date.now() + 600_000;
    const rtcOnlyToken = signSessionToken(
      { v: 1, sessionId: 's-rtc', channel: 'ch-rtc', userUid: 100002, purpose: 'point-speak', issuedAt: 1000, expiresAt: future },
      env.sessionSigningSecret,
    );
    const resRtc = await handleLeave(
      new Request('http://localhost/api/copilot/leave', { method: 'POST', headers: ORIGIN_HEADER, body: JSON.stringify({ sessionToken: rtcOnlyToken }) }),
      env,
    );
    expect(resRtc.status).toBe(200);

    const withAgentToken = signSessionToken(
      { v: 1, sessionId: 's-ag', channel: 'ch-ag', userUid: 100003, purpose: 'point-speak', issuedAt: 1000, expiresAt: future, agentId: 'ag-1' },
      env.sessionSigningSecret,
    );
    const mockConflictOk = (async () =>
      new Response(JSON.stringify({ detail: 'ErrConflict', reason: 'Conflict: The task is already in the process of shutting down.' }), { status: 400 })) as typeof fetch;
    const okLeave = await handleLeave(
      new Request('http://localhost/api/copilot/leave', { method: 'POST', headers: ORIGIN_HEADER, body: JSON.stringify({ sessionToken: withAgentToken }) }),
      env,
      mockConflictOk,
    );
    expect(okLeave.status).toBe(200);

    expect(isRepeatLeaveAlreadyEnded(400, { detail: 'ErrConflict', reason: 'The task is not shutting down.' })).toBe(false);
    expect(isRepeatLeaveAlreadyEnded(404, {})).toBe(true);
  });

  it('enforces APP_ORIGIN when configured', async () => {
    const env = baseEnv({ appOrigin: 'https://trial.example.com' });
    const bad = await handleSessions(
      new Request('http://localhost/api/copilot/sessions', { method: 'POST', headers: { origin: 'https://evil.example.com' } }),
      env,
    );
    expect(bad.status).toBe(403);
    const ok = await handleSessions(
      new Request('http://localhost/api/copilot/sessions', { method: 'POST', headers: { origin: 'https://trial.example.com' } }),
      env,
    );
    expect(ok.status).toBe(200);
  });
});

describe('align-and-edit validation, Gemini parsing, rules vs LLM fallback and redaction', () => {
  it('enforces 413 for oversized WAV/request, 400 for bad WAV sampleRate, and 422 for invalid clock', async () => {
    const env = baseEnv();
    const token = signSessionToken(
      { v: 1, sessionId: 's1', channel: 'c1', userUid: 100001, purpose: 'point-speak', issuedAt: 1000, expiresAt: 9_000_000_000 },
      env.sessionSigningSecret,
    );

    const invalidClock = await runAlignAndEdit(
      new Request('http://localhost/api/align-and-edit', {
        method: 'POST',
        headers: ORIGIN_HEADER,
        body: JSON.stringify({ sessionToken: token, turnId: 't1', revision: 0, configVersion: 'v1', audio: makeAudio(16_000, 'invalid'), pointer: [], scene: SAMPLE_SCENE }),
      }),
      { env, now: () => 5000 },
    );
    expect(invalidClock.status).toBe(422);

    const badSampleRateWav = Buffer.from(encodeWavPcm16(new Float32Array(16_000), 48_000)).toString('base64');
    const audioMismatch = makeAudio(16_000);
    audioMismatch.wavBase64 = badSampleRateWav;
    const mismatchRes = await runAlignAndEdit(
      new Request('http://localhost/api/align-and-edit', {
        method: 'POST',
        headers: ORIGIN_HEADER,
        body: JSON.stringify({ sessionToken: token, turnId: 't1', revision: 0, configVersion: 'v1', audio: audioMismatch, pointer: [], scene: SAMPLE_SCENE }),
      }),
      { env, now: () => 5000 },
    );
    expect(mismatchRes.status).toBe(400);

    const bigAudio = makeAudio(Math.ceil((MAX_WAV_BYTES + 100) / 2));
    const bigRes = await runAlignAndEdit(
      new Request('http://localhost/api/align-and-edit', {
        method: 'POST',
        headers: ORIGIN_HEADER,
        body: JSON.stringify({ sessionToken: token, turnId: 't1', revision: 0, configVersion: 'v1', audio: bigAudio, pointer: [], scene: SAMPLE_SCENE }),
      }),
      { env, now: () => 5000 },
    );
    expect(bigRes.status).toBe(413);
  });

  it('parses Gemini UTF-8 byte spans & "0.800s" offsets, runs deterministic SC-01 rules in 0ms, and satisfies assertAlignmentResponse', async () => {
    const env = baseEnv();
    const token = signSessionToken(
      { v: 1, sessionId: 's1', channel: 'c1', userUid: 100001, purpose: 'point-speak', issuedAt: 1000, expiresAt: 9_000_000_000 },
      env.sessionSigningSecret,
    );
    const transcript = '这个改成红色，这个改成蓝色';
    const geminiPayload = {
      steps: [
        {
          content: [
            {
              text: transcript,
              annotations: utf8WordInfo(transcript, [
                { char: '这', startSec: '0.200s', endSec: '0.300s' },
                { char: '个', startSec: '0.300s', endSec: '0.400s' },
                { char: '改', startSec: '0.400s', endSec: '0.500s' },
                { char: '成', startSec: '0.500s', endSec: '0.600s' },
                { char: '红', startSec: '0.600s', endSec: '0.700s' },
                { char: '色', startSec: '0.700s', endSec: '0.800s' },
                { char: '这', startSec: '1.100s', endSec: '1.200s' },
                { char: '个', startSec: '1.200s', endSec: '1.300s' },
                { char: '改', startSec: '1.300s', endSec: '1.400s' },
                { char: '成', startSec: '1.400s', endSec: '1.500s' },
                { char: '蓝', startSec: '1.500s', endSec: '1.600s' },
                { char: '色', startSec: '1.600s', endSec: '1.700s' },
              ]),
            },
          ],
        },
      ],
    };
    const fakeGemini = (async () => new Response(JSON.stringify(geminiPayload), { status: 200 })) as typeof fetch;
    const redactor = createRedactor([env.geminiApiKey]);
    const pointer: PointerSample[] = [
      { seq: 1, timeMs: 900, sceneVersion: 0, elementId: 'btn-buy', point: { x: 80, y: 360 }, kind: 'enter' },
      { seq: 2, timeMs: 1800, sceneVersion: 0, elementId: 'btn-save', point: { x: 240, y: 360 }, kind: 'enter' },
    ];

    const res = await runAlignAndEdit(
      new Request('http://localhost/api/align-and-edit', {
        method: 'POST',
        headers: ORIGIN_HEADER,
        body: JSON.stringify({ sessionToken: token, turnId: 'turn-1', revision: 0, configVersion: 'v1', audio: makeAudio(32_000), pointer, scene: SAMPLE_SCENE }),
      }),
      { env, timing: createGeminiTimingProvider(env, redactor, fakeGemini), now: () => 5000 },
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    assertAlignmentResponse(data);
    expect(data.provider.intentParser).toBe('deterministic-rule');
    expect(data.diagnostics.intentRequestMs).toBe(0);
    expect(data.plan.status).toBe('ready');
    expect(data.plan.operations).toEqual([
      { kind: 'set_background', targetMentionId: 'turn-1:m1', elementId: 'btn-buy', color: '#d64541' },
      { kind: 'set_background', targetMentionId: 'turn-1:m2', elementId: 'btn-save', color: '#2f6fd6' },
    ]);
  });

  it('rejects LLM fallback hallucinations via validateStructuredIntent and keeps missing offsets null', async () => {
    const env = baseEnv();
    const token = signSessionToken(
      { v: 1, sessionId: 's1', channel: 'c1', userUid: 100001, purpose: 'point-speak', issuedAt: 1000, expiresAt: 9_000_000_000 },
      env.sessionSigningSecret,
    );
    const pointer: PointerSample[] = [
      { seq: 1, timeMs: 1100, sceneVersion: 0, elementId: 'btn-buy', point: { x: 80, y: 360 }, kind: 'enter' },
    ];
    const res = await runAlignAndEdit(
      new Request('http://localhost/api/align-and-edit', {
        method: 'POST',
        headers: ORIGIN_HEADER,
        body: JSON.stringify({ sessionToken: token, turnId: 't-bad', revision: 0, configVersion: 'v1', audio: makeAudio(32_000), pointer, scene: SAMPLE_SCENE }),
      }),
      {
        env,
        now: () => 5000,
        timing: async () => ({
          rawTranscript: '把这个弄漂亮一点',
          normalizedTranscript: '把这个弄漂亮一点',
          words: [{ text: '这', startIndex: 3, endIndex: 6, startOffsetMs: null, endOffsetMs: null }],
          provider: 'gemini',
          model: 'gemini-3.5-transcribe',
          quantumMs: 100,
          requestMs: 42,
          warnings: [],
          redactedEvents: [],
        }),
        intentFallback: async () => ({
          // Hallucinated unknown operation + dropped mention
          intent: { operations: [{ kind: 'set_background', targetMentionId: 'wrong-id', color: 'url(javascript:alert(1))' }], parserSource: 'llm-fallback' } as never,
          parser: 'openai-compatible/test',
          requestMs: 120,
          warnings: ['意图兜底输出未通过校验：targetMentionId must reference an ENTITY mention'],
          redactedEvents: [{ rawKey: env.geminiApiKey, [env.geminiApiKey]: 'echoed-as-key' }],
        }),
      },
    );
    expect(res.status).toBe(200);
    const bodyText = await res.text();
    expect(bodyText).not.toContain(env.geminiApiKey);
    expect(bodyText).not.toContain(token);
    const data = JSON.parse(bodyText);
    assertAlignmentResponse(data);
    expect(data.mentions[0].startTimeMs).toBeNull();
    expect(data.plan.status).toBe('unresolved');
    expect(data.plan.operations).toEqual([]);
  });

  it('never leaks full or partial secrets in upstream timing error messages even past 220 chars', async () => {
    const env = baseEnv();
    const token = signSessionToken(
      { v: 1, sessionId: 's1', channel: 'c1', userUid: 100001, purpose: 'point-speak', issuedAt: 1000, expiresAt: 9_000_000_000 },
      env.sessionSigningSecret,
    );
    const paddedPrefix = 'x'.repeat(221);
    const leakyGemini = (async () =>
      new Response(`${paddedPrefix}${env.geminiApiKey}`, { status: 403 })) as typeof fetch;
    const redactor = createRedactor([env.geminiApiKey]);
    const res = await runAlignAndEdit(
      new Request('http://localhost/api/align-and-edit', {
        method: 'POST',
        headers: ORIGIN_HEADER,
        body: JSON.stringify({ sessionToken: token, turnId: 't-err', revision: 0, configVersion: 'v1', audio: makeAudio(32_000), pointer: [], scene: SAMPLE_SCENE }),
      }),
      { env, timing: createGeminiTimingProvider(env, redactor, leakyGemini), now: () => 5000 },
    );
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).not.toContain(env.geminiApiKey);
    expect(text).not.toContain(env.geminiApiKey.slice(0, 12));
  });

  it('rejects HTTP 200 timing responses with stream failure, invalid JSON, or missing steps, and tags loopback provider synthetic-gemini', async () => {
    const env = baseEnv();
    const token = signSessionToken(
      { v: 1, sessionId: 's1', channel: 'c1', userUid: 100001, purpose: 'point-speak', issuedAt: 1000, expiresAt: 9_000_000_000 },
      env.sessionSigningSecret,
    );
    const redactor = createRedactor([env.geminiApiKey]);

    const streamFailFetch = (async () => ({
      ok: true,
      status: 200,
      text: async () => { throw new Error('unexpected EOF'); },
    } as unknown as Response)) as typeof fetch;
    const streamRes = await runAlignAndEdit(
      new Request('http://localhost/api/align-and-edit', {
        method: 'POST',
        headers: ORIGIN_HEADER,
        body: JSON.stringify({ sessionToken: token, turnId: 't-eof', revision: 0, configVersion: 'v1', audio: makeAudio(32_000), pointer: [], scene: SAMPLE_SCENE }),
      }),
      { env, timing: createGeminiTimingProvider(env, redactor, streamFailFetch), now: () => 5000 },
    );
    expect(streamRes.status).toBe(502);
    expect(((await streamRes.json()) as { code: string }).code).toBe('TIMING_STREAM_ERROR');

    const invalidJsonFetch = (async () => new Response('not-json', { status: 200 })) as typeof fetch;
    const invalidJsonRes = await runAlignAndEdit(
      new Request('http://localhost/api/align-and-edit', {
        method: 'POST',
        headers: ORIGIN_HEADER,
        body: JSON.stringify({ sessionToken: token, turnId: 't-badjson', revision: 0, configVersion: 'v1', audio: makeAudio(32_000), pointer: [], scene: SAMPLE_SCENE }),
      }),
      { env, timing: createGeminiTimingProvider(env, redactor, invalidJsonFetch), now: () => 5000 },
    );
    expect(invalidJsonRes.status).toBe(502);
    expect(((await invalidJsonRes.json()) as { code: string }).code).toBe('TIMING_INVALID_RESPONSE');

    const noStepsFetch = (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch;
    const noStepsRes = await runAlignAndEdit(
      new Request('http://localhost/api/align-and-edit', {
        method: 'POST',
        headers: ORIGIN_HEADER,
        body: JSON.stringify({ sessionToken: token, turnId: 't-nosteps', revision: 0, configVersion: 'v1', audio: makeAudio(32_000), pointer: [], scene: SAMPLE_SCENE }),
      }),
      { env, timing: createGeminiTimingProvider(env, redactor, noStepsFetch), now: () => 5000 },
    );
    expect(noStepsRes.status).toBe(502);
    expect(((await noStepsRes.json()) as { code: string }).code).toBe('TIMING_INVALID_RESPONSE');

    const synthEnv = baseEnv({ geminiApiBaseUrl: 'http://127.0.0.1:3199/__e2e/gemini/v1beta' });
    const synthFetch = (async () =>
      new Response(JSON.stringify({ steps: [{ content: [{ text: '这个改成红色', annotations: utf8WordInfo('这个改成红色', [{ char: '这', startSec: '0.200s', endSec: '0.300s' }]) }] }] }), { status: 200 })) as typeof fetch;
    const synthRes = await runAlignAndEdit(
      new Request('http://localhost/api/align-and-edit', {
        method: 'POST',
        headers: ORIGIN_HEADER,
        body: JSON.stringify({ sessionToken: token, turnId: 't-synth', revision: 0, configVersion: 'v1', audio: makeAudio(32_000), pointer: [{ seq: 1, timeMs: 1100, sceneVersion: 0, elementId: 'btn-buy', point: { x: 80, y: 360 }, kind: 'enter' }], scene: SAMPLE_SCENE }),
      }),
      { env: synthEnv, timing: createGeminiTimingProvider(synthEnv, redactor, synthFetch), now: () => 5000 },
    );
    expect(synthRes.status).toBe(200);
    expect(((await synthRes.json()) as { provider: { timingProvider: string } }).provider.timingProvider).toBe('synthetic-gemini');
  });

  it('preserves UTF-8 byte spans across multi-part steps and leading whitespace', async () => {
    const env = baseEnv();
    const token = signSessionToken(
      { v: 1, sessionId: 's1', channel: 'c1', userUid: 100001, purpose: 'point-speak', issuedAt: 1000, expiresAt: 9_000_000_000 },
      env.sessionSigningSecret,
    );
    const part1 = '  这个改成红色';
    const part2 = '，这个改成蓝色';
    const geminiPayload = {
      steps: [
        {
          content: [
            {
              text: part1,
              annotations: utf8WordInfo(part1, [
                { char: '这', startSec: '0.200s', endSec: '0.300s' },
                { char: '个', startSec: '0.300s', endSec: '0.400s' },
                { char: '改', startSec: '0.400s', endSec: '0.500s' },
                { char: '成', startSec: '0.500s', endSec: '0.600s' },
                { char: '红', startSec: '0.600s', endSec: '0.700s' },
                { char: '色', startSec: '0.700s', endSec: '0.800s' },
              ]),
            },
            {
              text: part2,
              annotations: utf8WordInfo(part2, [
                { char: '，', startSec: '0.900s', endSec: '1.000s' },
                { char: '这', startSec: '1.100s', endSec: '1.200s' },
                { char: '个', startSec: '1.200s', endSec: '1.300s' },
                { char: '改', startSec: '1.300s', endSec: '1.400s' },
                { char: '成', startSec: '1.400s', endSec: '1.500s' },
                { char: '蓝', startSec: '1.500s', endSec: '1.600s' },
                { char: '色', startSec: '1.600s', endSec: '1.700s' },
              ]),
            },
          ],
        },
      ],
    };
    const fakeGemini = (async () => new Response(JSON.stringify(geminiPayload), { status: 200 })) as typeof fetch;
    const redactor = createRedactor([env.geminiApiKey]);
    const pointer: PointerSample[] = [
      { seq: 1, timeMs: 900, sceneVersion: 0, elementId: 'btn-buy', point: { x: 80, y: 360 }, kind: 'enter' },
      { seq: 2, timeMs: 1800, sceneVersion: 0, elementId: 'btn-save', point: { x: 240, y: 360 }, kind: 'enter' },
    ];
    const res = await runAlignAndEdit(
      new Request('http://localhost/api/align-and-edit', {
        method: 'POST',
        headers: ORIGIN_HEADER,
        body: JSON.stringify({ sessionToken: token, turnId: 't-multi', revision: 0, configVersion: 'v1', audio: makeAudio(32_000), pointer, scene: SAMPLE_SCENE }),
      }),
      { env, timing: createGeminiTimingProvider(env, redactor, fakeGemini), now: () => 5000 },
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    assertAlignmentResponse(data);
    expect(data.normalizedTranscript).toBe('这个改成红色，这个改成蓝色');
    expect(data.mentions.map(m => m.startTimeMs)).toEqual([1200, 2100]);
    expect(data.plan.status).toBe('ready');
    expect(data.plan.operations).toEqual([
      { kind: 'set_background', targetMentionId: 't-multi:m1', elementId: 'btn-buy', color: '#d64541' },
      { kind: 'set_background', targetMentionId: 't-multi:m2', elementId: 'btn-save', color: '#2f6fd6' },
    ]);
  });

  it('fails closed with 503 when APP_ORIGIN is malformed', async () => {
    const env = baseEnv({ appOrigin: 'trial.example.com' });
    const res = await handleSessions(
      new Request('http://localhost/api/copilot/sessions', { method: 'POST', headers: { origin: 'https://trial.example.com' } }),
      env,
    );
    expect(res.status).toBe(503);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('NOT_CONFIGURED');
  });

  it('skips LLM fallback completely when INTENT_PROVIDER=rule-only', async () => {
    const env = baseEnv({
      intentProvider: 'rule-only',
      codingAgentBaseUrl: 'http://127.0.0.1:9/v1',
      codingAgentApiKey: 'should-not-be-called',
      codingAgentModel: 'unused-model',
    });
    const token = signSessionToken(
      { v: 1, sessionId: 's1', channel: 'c1', userUid: 100001, purpose: 'point-speak', issuedAt: 1000, expiresAt: 9_000_000_000 },
      env.sessionSigningSecret,
    );
    let fallbackCalled = false;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fallbackCalled = true;
      throw new Error('fetch should not be called in rule-only mode');
    }) as typeof fetch;
    try {
      const pointer: PointerSample[] = [
        { seq: 1, timeMs: 1000, sceneVersion: 0, elementId: 'btn-buy', point: { x: 80, y: 360 }, kind: 'enter' },
      ];
      const res = await runAlignAndEdit(
        new Request('http://localhost/api/align-and-edit', {
          method: 'POST',
          headers: ORIGIN_HEADER,
          body: JSON.stringify({ sessionToken: token, turnId: 't-rule-only', revision: 0, configVersion: 'v1', audio: makeAudio(32_000), pointer, scene: SAMPLE_SCENE }),
        }),
        {
          env,
          now: () => 5000,
          timing: async () => ({
            rawTranscript: '把这个弄漂亮一点',
            normalizedTranscript: '把这个弄漂亮一点',
            words: [
              { text: '把', startIndex: 0, endIndex: 3, startOffsetMs: 100, endOffsetMs: 200 },
              { text: '这', startIndex: 3, endIndex: 6, startOffsetMs: 200, endOffsetMs: 300 },
              { text: '个', startIndex: 6, endIndex: 9, startOffsetMs: 300, endOffsetMs: 400 },
            ],
            provider: 'gemini',
            model: 'gemini-3.5-transcribe',
            quantumMs: 100,
            requestMs: 25,
            warnings: [],
            redactedEvents: [],
          }),
        },
      );
      expect(res.status).toBe(200);
      expect(fallbackCalled).toBe(false);
      const data = await res.json();
      expect(data.provider.intentParser).toBe('deterministic-rule');
      expect(data.diagnostics.warnings.some((w: string) => w.includes('rule-only'))).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('returns HTTP 413 REQUEST_TOO_LARGE cleanly from toNodeHandler on oversized body', async () => {
    const server = http.createServer(
      toNodeHandler(async () => jsonResponse(200, { ok: true }), 64),
    );
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('expected numeric port');
      const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port: addr.port, path: '/api/test', method: 'POST', headers: { 'Content-Type': 'application/json' } },
          res => {
            const chunks: Buffer[] = [];
            res.on('data', c => chunks.push(Buffer.from(c)));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
          },
        );
        req.on('error', reject);
        req.end(JSON.stringify({ payload: 'x'.repeat(256) }));
      });
      expect(result.status).toBe(413);
      expect(JSON.parse(result.body).code).toBe('REQUEST_TOO_LARGE');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe('timing provider: bounded single retry on transient 429/503', () => {
  const okPayload = JSON.stringify({ steps: [{ content: [{ text: '这个改成红色', annotations: [] }] }] });
  const input = { wavBase64: 'UklGRg==', meta: makeAudio(1_600).meta };
  /** Replies with the given statuses in order and counts the calls. */
  function scripted(statuses: number[]) {
    const calls: number[] = [];
    const fetchImpl = (async () => {
      const status = statuses[Math.min(calls.length, statuses.length - 1)];
      calls.push(performance.now());
      return status === 200 ? new Response(okPayload, { status }) : new Response('{"error":"busy"}', { status });
    }) as typeof fetch;
    return { calls, fetchImpl };
  }
  const env = baseEnv();
  const redactor = createRedactor([env.geminiApiKey]);

  it('retries a 429 once after the 600 ms backoff and records the retry honestly', async () => {
    const { calls, fetchImpl } = scripted([429, 200]);
    const result = await createGeminiTimingProvider(env, redactor, fetchImpl)(input, new AbortController().signal);
    expect(calls).toHaveLength(2);
    expect(calls[1] - calls[0]).toBeGreaterThanOrEqual(TRANSIENT_RETRY_BACKOFF_MS - 20);
    expect(result.normalizedTranscript).toBe('这个改成红色');
    expect(result.warnings.join()).toMatch(/瞬时 HTTP 429.*重试 1 次成功/);
    expect(result.redactedEvents[0]).toMatchObject({ status: 200, transientRetries: 1, retriedStatuses: [429] });
    expect(result.requestMs).toBeGreaterThanOrEqual(TRANSIENT_RETRY_BACKOFF_MS - 20);
  });

  it('retries a 503 once too, but a second transient failure still surfaces as 502', async () => {
    const ok503 = scripted([503, 200]);
    await expect(createGeminiTimingProvider(env, redactor, ok503.fetchImpl)(input, new AbortController().signal)).resolves.toMatchObject({ redactedEvents: [{ transientRetries: 1, retriedStatuses: [503] }] });
    const { calls, fetchImpl } = scripted([429, 429, 200]);
    const error = await createGeminiTimingProvider(env, redactor, fetchImpl)(input, new AbortController().signal).catch(e => e);
    expect(error).toMatchObject({ status: 502, code: 'TIMING_UPSTREAM_ERROR' });
    expect(error.message).toMatch(/HTTP 429，已重试 1 次/);
    expect(calls).toHaveLength(2); // never a third attempt
  });

  it('does not retry a non-transient 400, and reports no retry on a first-try success', async () => {
    const bad = scripted([400, 200]);
    await expect(createGeminiTimingProvider(env, redactor, bad.fetchImpl)(input, new AbortController().signal)).rejects.toMatchObject({ status: 502, code: 'TIMING_UPSTREAM_ERROR', message: '词时间转写失败（HTTP 400）' });
    expect(bad.calls).toHaveLength(1);
    const ok = await createGeminiTimingProvider(env, redactor, scripted([200]).fetchImpl)(input, new AbortController().signal);
    expect(ok.redactedEvents[0]).toMatchObject({ transientRetries: 0 });
    expect(ok.redactedEvents[0]).not.toHaveProperty('retriedStatuses');
    expect(ok.warnings.join()).not.toMatch(/重试/);
  });

  it('aborts immediately when the caller cancels during the backoff wait', async () => {
    const { calls, fetchImpl } = scripted([429, 200]);
    const controller = new AbortController();
    const started = performance.now();
    setTimeout(() => controller.abort(), 50);
    await expect(createGeminiTimingProvider(env, redactor, fetchImpl)(input, controller.signal)).rejects.toMatchObject({ status: 499, code: 'ABORTED' });
    expect(performance.now() - started).toBeLessThan(TRANSIENT_RETRY_BACKOFF_MS - 200);
    expect(calls).toHaveLength(1);
  });
});
