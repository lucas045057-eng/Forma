// Browser-side harness for T03: one Agora microphone track shared with the capture worklet (no second
// getUserMedia), optional real RTC join/publish, VAD segmentation and clean release. Driven by run.mjs.
import AgoraRTC from 'agora-rtc-sdk-ng';
import { startCapture, type CaptureBlock } from '../../../apps/studio/src/point-speak/audio/capture-worklet.ts';
import { PcmRingBuffer } from '../../../apps/studio/src/point-speak/audio/ring-buffer.ts';
import { ClockMapper } from '../../../apps/studio/src/point-speak/audio/clock-map.ts';
import { DEFAULT_VAD_CONFIG, EnergyVad, type VadEvent } from '../../../apps/studio/src/point-speak/audio/vad.ts';
import { resampleTo16k } from '../../../apps/studio/src/point-speak/audio/resample-16k.ts';

interface RunOptions { seconds: number; join: null | { appId: string; channel: string; token: string; uid: number } }

async function run(options: RunOptions) {
  AgoraRTC.setLogLevel(4);
  const report: Record<string, unknown> = { userAgent: navigator.userAgent };
  const getUserMediaCalls = { count: 0 };
  const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = (c?: MediaStreamConstraints) => { getUserMediaCalls.count++; return original(c); };

  const mic = await AgoraRTC.createMicrophoneAudioTrack({ AEC: true, ANS: false, AGC: false });
  const track = mic.getMediaStreamTrack();
  let client: ReturnType<typeof AgoraRTC.createClient> | null = null;
  if (options.join) {
    client = AgoraRTC.createClient({ mode: 'rtc', codec: 'vp8' });
    const t0 = performance.now();
    await client.join(options.join.appId, options.join.channel, options.join.token, options.join.uid);
    await client.publish([mic]);
    report.agoraJoinPublishMs = Math.round(performance.now() - t0);
    report.agoraConnectionState = client.connectionState;
  }

  const blocks: Array<{ startFrame: number; length: number; silent: boolean }> = [];
  const states: string[] = [];
  let ring: PcmRingBuffer | null = null;
  let vad: EnergyVad | null = null;
  const vadEvents: VadEvent[] = [];
  let discontinuities = 0;
  const capture = await startCapture(track, (b: CaptureBlock) => {
    blocks.push({ startFrame: b.startFrame, length: b.samples.length, silent: b.samples.every(v => v === 0) });
    if (ring!.push(b.samples, b.startFrame) !== 'ok') { discontinuities++; ring!.reset(); ring!.push(b.samples, b.startFrame); }
    vadEvents.push(...vad!.process(b.samples, b.startFrame));
  }, s => states.push(s));
  ring = new PcmRingBuffer(capture.sampleRate, 20);
  vad = new EnergyVad({ ...DEFAULT_VAD_CONFIG, sampleRate: capture.sampleRate });
  const clock = new ClockMapper(capture.sampleRate);
  const timer = setInterval(() => clock.sample(() => capture.context.currentTime, () => performance.now()), 250);
  await new Promise(r => setTimeout(r, options.seconds * 1000));
  clearInterval(timer);

  // Resample the last utterance to 16 kHz as the upload path will.
  const segs = vadEvents.reduce<Array<{ start: number; end: number }>>((acc, e) => {
    if (e.type === 'speech-start') acc.push({ start: e.frame, end: -1 });
    else if (acc.length) acc[acc.length - 1].end = e.lastVoicedFrame;
    return acc;
  }, []);
  const lastClosed = [...segs].reverse().find(s => s.end > 0);
  if (lastClosed) {
    const pre = Math.round(capture.sampleRate * 0.2), post = Math.round(capture.sampleRate * 0.15);
    const pcm = ring.read(Math.max(lastClosed.start - pre, ring.availableFrom ?? 0), Math.min(lastClosed.end + post, ring.availableTo ?? 0));
    if (pcm) {
      const t0 = performance.now();
      const r = resampleTo16k(pcm, capture.sampleRate);
      report.resample = { sourceFrames: pcm.length, outSamples: r.samples.length, ms: Math.round(performance.now() - t0), method: r.method };
    }
  }

  // Release in the same order the trial page will: stop capture, unpublish/leave, close the track.
  await capture.stop();
  if (client) { await client.unpublish([mic]); await client.leave(); report.agoraAfterLeave = client.connectionState; }
  mic.close();
  const gapList = blocks.slice(1).map((b, i) => ({ atBlock: i + 1, expected: blocks[i].startFrame + blocks[i].length, got: b.startFrame })).filter(g => g.expected !== g.got);
  const gaps = gapList.length;
  report.gapDetails = gapList.map(g => ({ atBlock: g.atBlock, deltaFrames: g.got - g.expected }));
  report.silentBlockIndexes = blocks.map((b, i) => (b.silent ? i : -1)).filter(i => i >= 0);
  const fit = clock.current();
  return {
    ...report,
    sampleRate: capture.sampleRate,
    getUserMediaCalls: getUserMediaCalls.count,
    blocks: blocks.length,
    silentBlocks: blocks.filter(b => b.silent).length,
    frameGaps: gaps,
    ringDiscontinuities: discontinuities,
    contextStates: states,
    trackStateAfterClose: track.readyState,
    clock: { status: fit.status, anchors: fit.anchors, slopeVsNominal: fit.slopeMsPerFrame / (1000 / capture.sampleRate), mappingUncertaintyMs: fit.mappingUncertaintyMs, maxResidualMs: fit.maxResidualMs },
    vadSegmentsSeconds: segs.map(s => ({ start: +(s.start / capture.sampleRate).toFixed(2), end: s.end > 0 ? +(s.end / capture.sampleRate).toFixed(2) : null, durationS: s.end > 0 ? +((s.end - s.start) / capture.sampleRate).toFixed(2) : null })),
  };
}

declare global { interface Window { runAudioCheck: typeof run } }
window.runAudioCheck = run;
document.getElementById('status')!.textContent = 'ready';
