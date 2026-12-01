import http from 'node:http';
import { describe, expect, it } from 'vitest';
import type { AudioClipMeta, PointerSample, SceneSnapshot } from '@spatial/shared/deixis';
import { assertAlignmentResponse } from '../../apps/studio/src/point-speak/api.ts';
import { encodeWavPcm16 } from '../../apps/studio/src/point-speak/audio/wav.ts';
import { hasWordsAfterClip, noSpeechReason, runAlignAndEdit, WORDS_AFTER_CLIP_ISSUE } from './align.ts';
import { isRepeatLeaveAlreadyEnded } from './agora.ts';
import { collectEnvSecrets, missingNames, readPointSpeakEnv, type PointSpeakEnv } from './env.ts';
import { jsonResponse } from './http.ts';
import { toNodeHandler } from './node-adapter.ts';
import { createRedactor } from './redact.ts';
import { handleLeave } from './routes/leave.ts';
import { handleSessions } from './routes/sessions.ts';
import { signSessionToken, verifySessionToken } from './session.ts';
import {
  createDeepgramTimingProvider,
  createGeminiTimingProvider,
  createTimingProvider,
  parseDeepgramPayload,
  TRANSIENT_RETRY_BACKOFF_MS,
  type TimingProvider,
} from './timing-provider.ts';
import { MAX_WAV_BYTES } from './wav-check.ts';
import { extractMentions, providerWordsToSpans, type ProviderWord } from '@spatial/shared/point-speak';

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

    // evidenceMode follows the timing provider in use: a loopback Deepgram base is synthetic, and a loopback Gemini
    // base no longer marks a Deepgram session as synthetic.
    const modeOf = async (overrides: Partial<PointSpeakEnv>) => ((await (await handleSessions(
      new Request('http://localhost/api/copilot/sessions', { method: 'POST', headers: ORIGIN_HEADER }), baseEnv(overrides),
    )).json()) as { evidenceMode: string }).evidenceMode;
    expect(await modeOf({ timingProvider: 'deepgram', deepgramApiBaseUrl: 'http://127.0.0.1:3199/__e2e/deepgram/v1' })).toBe('synthetic');
    expect(await modeOf({ timingProvider: 'deepgram', geminiApiBaseUrl: 'http://127.0.0.1:3199/__e2e/gemini/v1beta' })).toBe('live');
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

describe('timing provider: Deepgram Nova-3 pre-recorded REST (TIMING_PROVIDER=deepgram)', () => {
  const DG_KEY = 'dg_test_fake_key_0123456789abcdef0123';
  const dgEnv = (overrides: Partial<PointSpeakEnv> = {}) => baseEnv({
    timingProvider: 'deepgram',
    timingModel: readPointSpeakEnv({ TIMING_PROVIDER: 'deepgram' }).timingModel,
    deepgramApiKey: DG_KEY,
    ...overrides,
  });
  const dgWord = (word: string, start: number, end: number, punctuated = word) => ({ word, punctuated_word: punctuated, start, end, confidence: 0.98 });
  /** Deepgram's zh-CN shape: space-separated words, float seconds; first clause per character, second as multi-char words. */
  const dgPayload = {
    metadata: { request_id: 'req-1' },
    results: {
      channels: [{
        alternatives: [{
          transcript: '这 个 改成 红色， 这个 改成 蓝色。',
          confidence: 0.97,
          words: [
            dgWord('这', 0.19999999, 0.30000001),
            dgWord('个', 0.30000001, 0.4),
            dgWord('改成', 0.4, 0.6),
            dgWord('红色', 0.6, 0.8, '红色，'),
            dgWord('这个', 1.1199999, 1.3),
            dgWord('改成', 1.3, 1.5),
            dgWord('蓝色', 1.5, 1.7, '蓝色。'),
          ],
        }],
      }],
    },
  };
  const pointer: PointerSample[] = [
    { seq: 1, timeMs: 900, sceneVersion: 0, elementId: 'btn-buy', point: { x: 80, y: 360 }, kind: 'enter' },
    { seq: 2, timeMs: 1800, sceneVersion: 0, elementId: 'btn-save', point: { x: 240, y: 360 }, kind: 'enter' },
  ];
  const tokenFor = (env: PointSpeakEnv) => signSessionToken(
    { v: 1, sessionId: 's1', channel: 'c1', userUid: 100001, purpose: 'point-speak', issuedAt: 1000, expiresAt: 9_000_000_000 },
    env.sessionSigningSecret,
  );
  const alignRequest = (env: PointSpeakEnv, audio = makeAudio(32_000)) => new Request('http://localhost/api/align-and-edit', {
    method: 'POST',
    headers: ORIGIN_HEADER,
    body: JSON.stringify({ sessionToken: tokenFor(env), turnId: 'turn-dg', revision: 0, configVersion: 'v1', audio, pointer, scene: SAMPLE_SCENE }),
  });
  /** Swaps globalThis.fetch so the align route's own factory path (no injected provider) is exercised. */
  async function withFetch<T>(impl: typeof fetch, run: () => Promise<T>): Promise<T> {
    const orig = globalThis.fetch;
    globalThis.fetch = impl;
    try { return await run(); } finally { globalThis.fetch = orig; }
  }

  it('reads DEEPGRAM_API_KEY / DEEPGRAM_API_BASE_URL, defaults the model to nova-3, and registers the key as a secret', () => {
    const env = readPointSpeakEnv({ TIMING_PROVIDER: 'deepgram', DEEPGRAM_API_KEY: ` ${DG_KEY} ` });
    expect(env).toMatchObject({ timingProvider: 'deepgram', timingModel: 'nova-3', deepgramApiKey: DG_KEY, deepgramApiBaseUrl: 'https://api.deepgram.com/v1' });
    expect(readPointSpeakEnv({ DEEPGRAM_API_BASE_URL: 'https://dg.example/v1/' }).deepgramApiBaseUrl).toBe('https://dg.example/v1');
    expect(readPointSpeakEnv({}).timingModel).toBe('gemini-3.5-transcribe'); // gemini default unchanged
    expect(collectEnvSecrets(env)).toContain(DG_KEY);
    expect(missingNames(readPointSpeakEnv({ TIMING_PROVIDER: 'deepgram' }), ['DEEPGRAM_API_KEY'])).toEqual(['DEEPGRAM_API_KEY']);
  });

  it('joins words without CJK spaces, maps float seconds to ms and gives exact UTF-8 byte spans', () => {
    const parsed = parseDeepgramPayload(dgPayload)!;
    expect(parsed.rawTranscript).toBe('这 个 改成 红色， 这个 改成 蓝色。');
    expect(parsed.normalizedTranscript).toBe('这个改成红色，这个改成蓝色。');
    const bytes = Buffer.from(parsed.normalizedTranscript, 'utf8');
    for (const w of parsed.words) expect(bytes.subarray(w.startIndex!, w.endIndex!).toString('utf8')).toBe(w.text);
    expect(parsed.words.map(w => [w.text, w.startIndex, w.endIndex, w.startOffsetMs, w.endOffsetMs])).toEqual([
      ['这', 0, 3, 200, 300], ['个', 3, 6, 300, 400], ['改成', 6, 12, 400, 600], ['红色', 12, 18, 600, 800],
      ['这个', 21, 27, 1120, 1300], ['改成', 27, 33, 1300, 1500], ['蓝色', 33, 39, 1500, 1700],
    ]);
    expect(parsed.warnings).toEqual([]);
    // Latin words keep their separating space (and its byte); a word without times keeps null offsets, never 0.
    const mixed = parseDeepgramPayload({ results: { channels: [{ alternatives: [{ transcript: 'OK Google 这个', words: [dgWord('OK', 0.1, 0.2), dgWord('Google', 0.2, 0.5), { word: '这个' }] }] }] } })!;
    expect(mixed.normalizedTranscript).toBe('OK Google这个');
    expect(mixed.words.map(w => [w.startIndex, w.endIndex, w.startOffsetMs])).toEqual([[0, 2, 100], [3, 9, 200], [9, 15, null]]);
    // review r1: a standalone symbol joins without a space (「50%这个」), and byte spans stay exact.
    const percent = parseDeepgramPayload({ results: { channels: [{ alternatives: [{ transcript: '50 % 这个', words: [dgWord('50', 0.1, 0.3), dgWord('%', 0.3, 0.4), dgWord('这个', 0.5, 0.7)] }] }] } })!;
    expect(percent.normalizedTranscript).toBe('50%这个');
    expect(percent.words.map(w => [w.text, w.startIndex, w.endIndex])).toEqual([['50', 0, 2], ['%', 2, 3], ['这个', 3, 9]]);
    // review r2: attachment is directional, so English word boundaries after punctuation, a suffix symbol or a
    // combining mark keep their space, with exact byte spans; the no-words fallback follows the same rule.
    const latin = (transcript: string, words: unknown[]) => parseDeepgramPayload({ results: { channels: [{ alternatives: [{ transcript, words }] }] } })!;
    const hello = latin('Hello, world.', [dgWord('hello', 0.1, 0.3, 'Hello,'), dgWord('world', 0.3, 0.6, 'world.')]);
    expect(hello.normalizedTranscript).toBe('Hello, world.');
    expect(hello.words.map(w => [w.text, w.startIndex, w.endIndex])).toEqual([['Hello,', 0, 6], ['world', 7, 12]]);
    expect(latin('50% off', [dgWord('50', 0.1, 0.2), dgWord('%', 0.2, 0.3), dgWord('off', 0.3, 0.5)]).normalizedTranscript).toBe('50% off');
    expect(latin('café noir', [dgWord('café', 0.1, 0.4), dgWord('noir', 0.4, 0.7)]).normalizedTranscript).toBe('café noir');
    expect(latin('(OK) $5', [dgWord('(', 0.1, 0.1), dgWord('OK', 0.1, 0.2), dgWord(')', 0.2, 0.2), dgWord('$', 0.3, 0.3), dgWord('5', 0.3, 0.4)]).normalizedTranscript).toBe('(OK) $5');
    expect(latin('Hello, world. 这 个', []).normalizedTranscript).toBe('Hello, world.这个');
    // Silence and a transcript without words[] are reported, and a payload with no alternative is rejected.
    expect(parseDeepgramPayload({ results: { channels: [{ alternatives: [{ transcript: '', words: [] }] }] } })?.warnings).toEqual(['未识别到有效语音文本']);
    expect(parseDeepgramPayload({ results: { channels: [{ alternatives: [{ transcript: '这 个 改成 红色', words: [] }] }] } })).toMatchObject({ normalizedTranscript: '这个改成红色', warnings: ['转写结果未返回词级时间戳'] });
    expect(parseDeepgramPayload({ results: { channels: [] } })).toBeNull();
    expect(parseDeepgramPayload(null)).toBeNull();
  });

  it('runs a full SC-01 turn through the factory: one REST call with raw WAV bytes, both 「这个」 bound in order', async () => {
    const env = dgEnv();
    const audio = makeAudio(32_000);
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const res = await withFetch((async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(JSON.stringify(dgPayload), { status: 200 });
    }) as unknown as typeof fetch, () => runAlignAndEdit(alignRequest(env, audio), { env, now: () => 5000 }));
    expect(res.status).toBe(200);
    const data = await res.json();
    assertAlignmentResponse(data);

    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('https://api.deepgram.com/v1/listen?model=nova-3&language=zh-CN&punctuate=true&smart_format=true');
    expect(seen[0].init.method).toBe('POST');
    expect(seen[0].init.headers).toEqual({ Authorization: `Token ${DG_KEY}`, 'Content-Type': 'audio/wav' });
    expect(Buffer.from(seen[0].init.body as Uint8Array).equals(Buffer.from(audio.wavBase64, 'base64'))).toBe(true);

    expect(data.provider).toMatchObject({ timingProvider: 'deepgram', timingModel: 'nova-3', intentParser: 'deterministic-rule' });
    expect(data.normalizedTranscript).toBe('这个改成红色，这个改成蓝色。');
    expect(data.mentions.map((m: { text: string; startTimeMs: number | null }) => [m.text, m.startTimeMs])).toEqual([['这个', 1200], ['这个', 2120]]);
    expect(data.plan.status).toBe('ready');
    expect(data.plan.operations).toEqual([
      { kind: 'set_background', targetMentionId: 'turn-dg:m1', elementId: 'btn-buy', color: '#d64541' },
      { kind: 'set_background', targetMentionId: 'turn-dg:m2', elementId: 'btn-save', color: '#2f6fd6' },
    ]);
    // ±uncertainty is never narrower than the 50 ms quantum floor, despite millisecond-precise float seconds.
    for (const m of data.mentions as Array<{ uncertaintyMs: number }>) expect(m.uncertaintyMs).toBeGreaterThanOrEqual(25);
    expect(JSON.stringify(data)).not.toContain(DG_KEY);
  });

  it('review r1: a leading quote in punctuated_word stays in the transcript but does not delay the mention onset', () => {
    const quoted = parseDeepgramPayload({ results: { channels: [{ alternatives: [{ transcript: '“这个 改成 红色”', words: [
      dgWord('这个', 0.8, 1.1, '“这个'), dgWord('改成', 1.1, 1.3), dgWord('红色', 1.3, 1.6, '红色”'),
    ] }] }] } })!;
    expect(quoted.normalizedTranscript).toBe('“这个改成红色”');
    expect(quoted.words.map(w => [w.text, w.startIndex, w.endIndex])).toEqual([['这个', 3, 9], ['改成', 9, 15], ['红色', 15, 21]]);
    const { spans, warnings } = providerWordsToSpans(quoted.normalizedTranscript, quoted.words);
    expect(warnings).toEqual([]);
    const mentions = extractMentions(quoted.normalizedTranscript, spans, { turnId: 't', revision: 0, quantumMs: 50 });
    expect(mentions.map(m => [m.text, m.startTimeMs])).toEqual([['这个', 800]]);
  });

  it('review r1: refuses a 200 reply whose transcript echoes the configured key, without returning it', async () => {
    const env = dgEnv();
    const echo = { results: { channels: [{ alternatives: [{ transcript: `这个 ${DG_KEY}`, words: [dgWord('这个', 0.2, 0.4), dgWord(DG_KEY, 0.4, 0.9)] }] }] } };
    const res = await withFetch((async () => new Response(JSON.stringify(echo))) as typeof fetch,
      () => runAlignAndEdit(alignRequest(env), { env, now: () => 5000 }));
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ code: 'TIMING_INVALID_RESPONSE', message: '词时间转写响应包含服务端密钥，已拒绝' });
    expect(text).not.toContain(DG_KEY.slice(0, 16));
  });

  it('keeps the quantum at or above 50 ms for millisecond-precise word times', async () => {
    const env = dgEnv();
    const payload = { results: { channels: [{ alternatives: [{ transcript: '这个', words: [dgWord('这个', 0.213, 0.347)] }] }] } };
    const result = await createDeepgramTimingProvider(env, createRedactor([DG_KEY]), (async () => new Response(JSON.stringify(payload))) as typeof fetch)(
      { wavBase64: 'UklGRg==', meta: makeAudio(1_600).meta }, new AbortController().signal);
    expect(result.quantumMs).toBe(50);
    expect(result.redactedEvents[0]).toMatchObject({ provider: 'deepgram', model: 'nova-3', status: 200, transientRetries: 0, wordCount: 1 });
  });

  it('returns 503 NOT_CONFIGURED naming only DEEPGRAM_API_KEY when the key is missing, without calling upstream', async () => {
    const env = dgEnv({ deepgramApiKey: '' });
    let calls = 0;
    const res = await withFetch((async () => { calls += 1; return new Response('{}'); }) as typeof fetch,
      () => runAlignAndEdit(alignRequest(env), { env, now: () => 5000 }));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ code: 'NOT_CONFIGURED', message: '服务端缺少配置：DEEPGRAM_API_KEY' });
    expect(calls).toBe(0);
  });

  it('retries a 429 once after the 600 ms backoff, then succeeds and records the retry', async () => {
    const env = dgEnv();
    const calls: number[] = [];
    const fetchImpl = (async () => {
      calls.push(performance.now());
      return calls.length === 1 ? new Response(`{"err_code":"TOO_MANY_REQUESTS","key":"${DG_KEY}"}`, { status: 429 }) : new Response(JSON.stringify(dgPayload));
    }) as typeof fetch;
    const result = await createTimingProvider(env, createRedactor(collectEnvSecrets(env)), fetchImpl)(
      { wavBase64: makeAudio(1_600).wavBase64, meta: makeAudio(1_600).meta }, new AbortController().signal);
    expect(calls).toHaveLength(2);
    expect(calls[1] - calls[0]).toBeGreaterThanOrEqual(TRANSIENT_RETRY_BACKOFF_MS - 20);
    expect(result.normalizedTranscript).toBe('这个改成红色，这个改成蓝色。');
    expect(result.warnings.join()).toMatch(/瞬时 HTTP 429.*重试 1 次成功/);
    expect(result.redactedEvents[0]).toMatchObject({ provider: 'deepgram', transientRetries: 1, retriedStatuses: [429] });
    expect(JSON.stringify(result)).not.toContain(DG_KEY);
  });

  it('never leaks the key: a second 429, a 401 echoing it, and a network error quoting it are all redacted', async () => {
    const env = dgEnv();
    const run = (impl: typeof fetch) => withFetch(impl, () => runAlignAndEdit(alignRequest(env), { env, now: () => 5000 }));

    let n = 0;
    const twice429 = await run((async () => { n += 1; return new Response(`Token ${DG_KEY}`, { status: 429 }); }) as typeof fetch);
    expect(twice429.status).toBe(502);
    const twiceText = await twice429.text();
    expect(JSON.parse(twiceText)).toEqual({ code: 'TIMING_UPSTREAM_ERROR', message: '词时间转写失败（HTTP 429，已重试 1 次）' });
    expect(n).toBe(2);

    const echo401 = await run((async () => new Response(`invalid credentials Token ${DG_KEY}`, { status: 401 })) as typeof fetch);
    expect(echo401.status).toBe(502);
    const echoText = await echo401.text();

    const netErr = await run((async () => { throw new Error(`connect failed: Authorization: Token ${DG_KEY}`); }) as typeof fetch);
    expect(netErr.status).toBe(502);
    const netText = await netErr.text();
    expect(JSON.parse(netText).code).toBe('TIMING_UNREACHABLE');

    for (const text of [twiceText, echoText, netText]) {
      expect(text).not.toContain(DG_KEY);
      expect(text).not.toContain(DG_KEY.slice(0, 16));
    }
  });

  it('keeps the Gemini path for TIMING_PROVIDER=gemini and still rejects unknown providers with 503', async () => {
    const redactor = createRedactor([]);
    const input = { wavBase64: 'UklGRg==', meta: makeAudio(1_600).meta };
    const geminiOk = (async () => new Response(JSON.stringify({ steps: [{ content: [{ text: '这个', annotations: [] }] }] }))) as typeof fetch;
    await expect(createTimingProvider(baseEnv(), redactor, geminiOk)(input, new AbortController().signal)).resolves.toMatchObject({ provider: 'gemini', model: 'gemini-3.5-transcribe' });
    await expect(createTimingProvider(baseEnv({ timingProvider: 'whisper' }), redactor, geminiOk)(input, new AbortController().signal))
      .rejects.toMatchObject({ status: 503, code: 'NOT_CONFIGURED', message: '不支持的 TIMING_PROVIDER：whisper' });
  });
});

describe('no-speech clips (VAD triggered by noise, live turn-2 / turn-34)', () => {
  const env = baseEnv();
  const token = signSessionToken(
    { v: 1, sessionId: 's1', channel: 'c1', userUid: 100001, purpose: 'point-speak', issuedAt: 1000, expiresAt: 9_000_000_000 },
    env.sessionSigningSecret,
  );
  /** A 2 s clip; the pointer sits on A for the whole turn, so a parsed 「这个改成红色」 would really edit A. */
  const pointer: PointerSample[] = [{ seq: 1, timeMs: 500, sceneVersion: 0, elementId: 'btn-buy', point: { x: 80, y: 360 }, kind: 'enter' }];
  const timingWith = (normalizedTranscript: string, words: ProviderWord[]): TimingProvider => async () => ({
    rawTranscript: normalizedTranscript, normalizedTranscript, words, provider: 'deepgram', model: 'nova-3', quantumMs: 50, requestMs: 7, warnings: [], redactedEvents: [],
  });
  const perChar = (text: string, startMs: number, stepMs = 100): ProviderWord[] => {
    let byte = 0;
    return [...text].map((ch, i) => {
      const len = Buffer.byteLength(ch);
      const w = { text: ch, startIndex: byte, endIndex: byte + len, startOffsetMs: startMs + i * stepMs, endOffsetMs: startMs + (i + 1) * stepMs };
      byte += len;
      return w;
    });
  };
  async function align(timing: TimingProvider) {
    let fallbackCalls = 0;
    const res = await runAlignAndEdit(
      new Request('http://localhost/api/align-and-edit', {
        method: 'POST',
        headers: ORIGIN_HEADER,
        body: JSON.stringify({ sessionToken: token, turnId: 'turn-n', revision: 0, configVersion: 'v1', audio: makeAudio(32_000), pointer, scene: SAMPLE_SCENE }),
      }),
      { env, timing, now: () => 5000, intentFallback: async () => { fallbackCalls += 1; return { intent: null, parser: 'x', requestMs: 0, warnings: [], redactedEvents: [] }; } },
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    assertAlignmentResponse(data);
    return { data, fallbackCalls };
  }

  it('classifies an empty transcript and words that all start after the clip ends, and nothing else', () => {
    expect(noSpeechReason('', [], 2000)).toBe('empty-transcript');
    expect(noSpeechReason('  ', [], 2000)).toBe('empty-transcript');
    // Live turn-2: a 2.62 s clip, words at 3920–5520 ms.
    expect(noSpeechReason('是位于美国地区。', perChar('是位于美国地区。', 3920), 2620)).toBe('words-beyond-clip');
    expect(noSpeechReason('这个改成红色', perChar('这个改成红色', 1900), 2000)).toBeNull(); // first word inside the clip
    expect(noSpeechReason('这个改成红色', [], 2000)).toBeNull(); // no words: cannot judge, keep the turn
    const untimed = perChar('这个', 2500).map((w, i) => (i === 0 ? { ...w, startOffsetMs: null } : w));
    expect(noSpeechReason('这个', untimed, 2000)).toBeNull();
  });

  it('an empty transcript skips intent parsing (no LLM fallback call) and marks the response as noSpeech', async () => {
    const { data, fallbackCalls } = await align(timingWith('', []));
    expect(fallbackCalls).toBe(0);
    expect(data.diagnostics.noSpeech).toBe('empty-transcript');
    expect(data.plan).toMatchObject({ status: 'unresolved', operations: [], issues: ['no speech detected (empty-transcript)'] });
    expect(data.mentions).toEqual([]);
    expect(data.provider.intentParser).toBe('skipped(no-speech)');
    expect(data.diagnostics.warnings.join()).toContain('未检测到有效语音（转写为空），本轮已忽略');
  });

  it('a hallucinated 「这个改成红色」 whose words all start after the 2 s clip never becomes an edit', async () => {
    const { data } = await align(timingWith('这个改成红色', perChar('这个改成红色', 2400)));
    expect(data.diagnostics.noSpeech).toBe('words-beyond-clip');
    expect(data.plan.status).toBe('unresolved');
    expect(data.plan.operations).toEqual([]);
    expect(data.mentions).toEqual([]);
    // The same words inside the clip are a real command and edit A.
    const real = await align(timingWith('这个改成红色', perChar('这个改成红色', 400)));
    expect(real.data.diagnostics.noSpeech).toBeUndefined();
    expect(real.data.plan).toMatchObject({ status: 'ready', operations: [{ kind: 'set_background', elementId: 'btn-buy' }] });
  });

  it('review r1: one real filler inside the clip does not let a hallucinated command after the clip edit', async () => {
    // Codex r1 reproduction: 「嗯」 at 400 ms, then 「这个改成红色」 entirely after 4 s, on a 2 s clip.
    const words = [...perChar('嗯', 400), ...perChar('这个改成红色', 4000).map(w => ({ ...w, startIndex: w.startIndex! + 3, endIndex: w.endIndex! + 3 }))];
    const { data, fallbackCalls } = await align(timingWith('嗯这个改成红色', words));
    expect(fallbackCalls).toBe(0);
    expect(data.diagnostics.noSpeech).toBeUndefined(); // there was real sound: the user is told to repeat
    expect(data.plan).toMatchObject({ status: 'unresolved', operations: [], issues: [WORDS_AFTER_CLIP_ISSUE] });
    expect(data.provider.intentParser).toBe('skipped(unreliable-transcript)');
    // The provider's quantization is tolerated: a last word starting within one quantum of the end still counts.
    expect(hasWordsAfterClip(perChar('红', 2040), 2000, 100)).toBe(false);
    expect(hasWordsAfterClip(perChar('红', 2100), 2000, 100)).toBe(true);
  });
});
