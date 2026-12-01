import { describe, expect, it } from 'vitest';
import { PcmRingBuffer } from './ring-buffer.ts';
import { resampleTo16k } from './resample-16k.ts';
import { decodeWavPcm16, encodeWavPcm16 } from './wav.ts';
import { ClockMapper, fitClockMap, frameToPageTimeMs } from './clock-map.ts';
import { DEFAULT_VAD_CONFIG, EnergyVad, type VadEvent } from './vad.ts';
import { CapturePipeline, isEpochChange } from './capture-pipeline.ts';
import { CAPTURE_PROCESSOR_SOURCE } from './capture-worklet.ts';

/** Runs the worklet processor source in a sandbox, driving `currentFrame` like the audio rendering thread does. */
function runWorklet(quanta: number[]) {
  const posted: Array<{ startFrame: number; samples: Float32Array }> = [];
  let Processor: new () => { process(inputs: Float32Array[][]): boolean } = class {} as never;
  const scope = { currentFrame: 0 };
  class AudioWorkletProcessor { port = { postMessage: (m: { startFrame: number; samples: Float32Array }) => posted.push({ startFrame: m.startFrame, samples: m.samples.slice() }), onmessage: null }; }
  // eslint-disable-next-line no-new-func
  new Function('AudioWorkletProcessor', 'registerProcessor', 'scope', `with (scope) { ${CAPTURE_PROCESSOR_SOURCE} }`)(
    AudioWorkletProcessor, (_name: string, cls: typeof Processor) => { Processor = cls; }, scope);
  const p = new Processor();
  for (const frame of quanta) {
    scope.currentFrame = frame;
    p.process([[Float32Array.from({ length: 128 }, (_, i) => (frame + i) / 1e6)]]);
  }
  return posted;
}

describe('capture worklet framing', () => {
  it('tags each sample with its real frame and splits blocks at skipped render quanta', () => {
    const quanta = [...Array.from({ length: 8 }, (_, i) => i * 128), ...Array.from({ length: 16 }, (_, i) => 5824 + i * 128)];
    const posted = runWorklet(quanta);
    expect(posted[0].startFrame).toBe(0);
    expect(posted[0].samples.length).toBe(1024); // partial block shipped at the gap
    expect(posted[1].startFrame).toBe(5824);
    for (const b of posted) expect(b.samples[0]).toBeCloseTo(b.startFrame / 1e6, 9); // sample value encodes its frame
    const pipeline = new CapturePipeline(48_000, { epochPrefix: 'p' });
    const events = posted.flatMap(b => pipeline.push(b.samples, b.startFrame));
    expect(events.filter(e => e.type === 'epoch-change')).toHaveLength(1);
    expect(pipeline.epochId).toBe('p-1');
  });

  it('gives every capture session its own epoch ids, so a stopped session cannot match the next one', () => {
    const a = new CapturePipeline(48_000), b = new CapturePipeline(48_000);
    expect(a.epochId).not.toBe(b.epochId);
  });
});

const tone = (rate: number, seconds: number, hz: number, amp = 0.5) => Float32Array.from({ length: Math.round(rate * seconds) }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / rate));
const rms = (x: Float32Array, from = 0, to = x.length) => Math.sqrt(x.subarray(from, to).reduce((s, v) => s + v * v, 0) / Math.max(1, to - from));

describe('PcmRingBuffer', () => {
  it('reads exact frames, detects gaps, and refuses overwritten ranges', () => {
    const rb = new PcmRingBuffer(10, 1); // 10 frames capacity
    expect(rb.push(Float32Array.from([1, 2, 3, 4]), 100)).toBe('ok');
    expect(rb.push(Float32Array.from([5, 6]), 104)).toBe('ok');
    expect(Array.from(rb.read(101, 105)!)).toEqual([2, 3, 4, 5]);
    expect(rb.push(Float32Array.from([9]), 107)).toBe('discontinuity');
    expect(rb.push(Float32Array.from([7, 8, 9, 10, 11, 12, 13, 14]), 106)).toBe('ok'); // frames 100..113, capacity 10
    expect(rb.availableFrom).toBe(104);
    expect(rb.read(100, 105)).toBeNull();
    expect(Array.from(rb.read(110, 114)!)).toEqual([11, 12, 13, 14]);
    expect(rb.read(110, 115)).toBeNull(); // not written yet
  });
});

describe('resampleTo16k', () => {
  it('really resamples 48 kHz: length, in-band amplitude and anti-aliasing', () => {
    const passband = resampleTo16k(tone(48000, 1, 1000), 48000);
    expect(passband.samples.length).toBe(16000);
    expect(passband.sampleRate).toBe(16000);
    expect(rms(passband.samples, 800, 15200)).toBeCloseTo(0.5 / Math.SQRT2, 2);
    // 12 kHz is above the 8 kHz output Nyquist: without filtering it would alias to 4 kHz at full level.
    expect(rms(resampleTo16k(tone(48000, 1, 12000), 48000).samples, 800, 15200)).toBeLessThan(0.01);
  });

  it('adds no delay: an impulse at 100 ms stays at 100 ms (also for 44.1 kHz)', () => {
    for (const rate of [48000, 44100]) {
      const input = new Float32Array(rate / 2);
      input[Math.round(rate * 0.1)] = 1;
      const { samples, delayCorrectionMs } = resampleTo16k(input, rate);
      const peak = samples.reduce((best, v, i) => (Math.abs(v) > Math.abs(samples[best]) ? i : best), 0);
      expect(Math.abs(peak - 1600)).toBeLessThanOrEqual(1);
      expect(delayCorrectionMs).toBe(0);
    }
  });
});

describe('WAV PCM16', () => {
  it('round-trips samples and writes the real sample rate', () => {
    const samples = Float32Array.from([0, 0.5, -0.5, 1, -1, 2]);
    const bytes = encodeWavPcm16(samples, 16000);
    expect(bytes.length).toBe(44 + 12);
    const back = decodeWavPcm16(bytes);
    expect(back.sampleRate).toBe(16000);
    expect(Array.from(back.samples).map(v => Math.round(v * 1000) / 1000)).toEqual([0, 0.5, -0.5, 1, -1, 1]);
  });
});

describe('clock mapping', () => {
  it('fits frame→page time, reports an uncertainty, and never claims a measured capture offset', () => {
    const rate = 48000;
    const anchors = Array.from({ length: 20 }, (_, i) => {
      const frame = i * 4800; // every 100 ms
      return { frame, pageTimeMs: 1234.5 + frame * (1000 / rate) * 1.0001 + (i % 2 ? 0.3 : -0.3), spanMs: 0.2 };
    });
    const fit = fitClockMap(anchors, rate, 'e1');
    expect(fit.status).toBe('estimated');
    expect(fit.captureOffsetMs).toBeNull();
    expect(frameToPageTimeMs(fit, 48000)).toBeCloseTo(1234.5 + 1000.1, 0);
    expect(fit.mappingUncertaintyMs!).toBeGreaterThan(0.3);
    expect(fitClockMap([], rate, 'e1').status).toBe('invalid');
  });

  it('reports a rewinding audio clock instead of changing epoch silently', () => {
    const m = new ClockMapper(48000);
    expect(m.add({ frame: 1000, pageTimeMs: 10, spanMs: 0.1 })).toBe('ok');
    expect(m.add({ frame: 500, pageTimeMs: 20, spanMs: 0.1 })).toBe('rewind');
    expect(m.epochId).toBe('epoch-0');
  });

  it('round-4 re-check: a clock rewind is emitted as an epoch change, and a later frame gap is still accepted', async () => {
    const { reduceTurn, initialTurnState, DEFAULT_TURN_CONFIG } = await import('../turn-coordinator.ts');
    const cfg = { ...DEFAULT_TURN_CONFIG, sampleRate: 48_000 };
    const pipe = new CapturePipeline(48_000, { epochPrefix: 'C' });
    let s = reduceTurn(initialTurnState, { type: 'session-start', epochId: pipe.epochId }, cfg).state;
    pipe.push(new Float32Array(14_400), 0);
    s = reduceTurn(s, { type: 'speech-start', frame: 4_800, timeMs: 100, epochId: pipe.epochId }, cfg).state;
    let now = 0;
    expect(pipe.sampleClock(() => 0.3, () => (now += 1))).toBeNull();
    const rewind = pipe.sampleClock(() => 0, () => (now += 1));
    expect(rewind).toMatchObject({ type: 'epoch-change', fromEpochId: 'C-0', epochId: 'C-1' });
    s = reduceTurn(s, rewind!, cfg).state;
    expect(s).toMatchObject({ epochId: 'C-1', turn: null, lastOutcome: { kind: 'cancelled' } });
    // The next real gap continues the chain C-1 → C-2 and is accepted.
    pipe.push(new Float32Array(2048), 0);
    const gap = pipe.push(new Float32Array(2048), 50_000).find(isEpochChange)!;
    expect(gap).toMatchObject({ fromEpochId: 'C-1', epochId: 'C-2' });
    expect(reduceTurn(s, gap, cfg).dropped).toBeNull();
  });
});

describe('EnergyVad', () => {
  const rate = 16000;
  /**
   * Air-conditioner-like background modelled on live turn-34: bursts of a ~246 Hz tone with harmonics, wandering ±2 %,
   * rising and falling over ~50 ms (as measured), between quieter stretches 18 dB down where it keeps sounding.
   */
  const aircon = (amp: number, onS = 0.35, offS = 0.4, from = 0) => {
    let phase = 0;
    return (t: number) => {
      if (t < from) return 0;
      phase += (2 * Math.PI * 246 * (1 + 0.02 * Math.sin(2 * Math.PI * 0.5 * t))) / rate;
      const c = (t - from) % (onS + offS);
      const ramp = (x: number) => 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, x / 0.05)));
      const env = 1 / 8 + (7 / 8) * Math.min(ramp(c), ramp(onS - c)) * Math.min(1, (t - from) / 0.05);
      return amp * env * (Math.sin(phase) + 0.5 * Math.sin(2 * phase) + 0.3 * Math.sin(3 * phase)) / 1.2;
    };
  };
  const run = (parts: Array<[number, number]>, humAmp = 0, overrides: Partial<typeof DEFAULT_VAD_CONFIG> = {}, background?: (t: number) => number, voiceHz?: number) => {
    // [seconds, amplitude] of a voice-like tone whose pitch glides 120–220 Hz (speech never holds one pitch);
    // low-level noise everywhere, an optional steady 100 Hz hum from the very start, and an optional background.
    let frame = 0;
    let voicePhase = 0;
    const vad = new EnergyVad({ ...DEFAULT_VAD_CONFIG, ...overrides, sampleRate: rate });
    const events: VadEvent[] = [];
    let seed = 1;
    for (const [seconds, amp] of parts) {
      const n = Math.round(rate * seconds);
      const block = Float32Array.from({ length: n }, (_, i) => {
        const t = (frame + i) / rate;
        voicePhase += (2 * Math.PI * (voiceHz ?? 170 + 50 * Math.sin(2 * Math.PI * 4 * t))) / rate;
        return amp * Math.sin(voicePhase) + humAmp * Math.sin(2 * Math.PI * 100 * t) + (background?.(t) ?? 0)
          + 0.0005 * (((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5);
      });
      // feed in odd-sized chunks to exercise block stitching
      for (let i = 0; i < n; i += 997) events.push(...vad.process(block.subarray(i, Math.min(n, i + 997)), frame + i));
      frame += n;
    }
    return events;
  };

  it('finds one utterance and seals after 1000 ms of silence', () => {
    const events = run([[0.5, 0], [1.0, 0.3], [1.3, 0]]);
    expect(events.map(e => e.type)).toEqual(['speech-start', 'speech-end']);
    expect(events[0].frame / rate).toBeCloseTo(0.5, 1);
    const end = events[1] as Extract<VadEvent, { type: 'speech-end' }>;
    expect(end.lastVoicedFrame / rate).toBeCloseTo(1.5, 1);
    expect((end.frame - end.lastVoicedFrame) / rate).toBeGreaterThanOrEqual(1.0);
    // …and does not seal yet after only 900 ms of silence.
    expect(run([[0.5, 0], [1.0, 0.3], [0.9, 0]]).map(e => e.type)).toEqual(['speech-start']);
  });

  it('keeps soft syllables around −52 dBFS voiced (live laptop mic), but not a −64 dBFS hiss', () => {
    // Sine RMS dBFS = 20·log10(A/√2): A 0.0036 ≈ −51.9 dBFS, A 0.00089 ≈ −64 dBFS.
    const soft = run([[0.5, 0], [0.4, 0.02], [0.6, 0.0036], [0.4, 0.02], [1.3, 0]]);
    expect(soft.map(e => e.type)).toEqual(['speech-start', 'speech-end']);
    expect((soft[1] as Extract<VadEvent, { type: 'speech-end' }>).lastVoicedFrame / rate).toBeCloseTo(1.9, 1);
    expect(run([[0.5, 0], [1.0, 0.00089], [1.3, 0]])).toEqual([]);
  });

  it('review r1: a steady −57 dBFS hum from startup does not hold the VAD in speech past a one-second command', () => {
    // A 0.002 sine ≈ −57 dBFS hum; −42 dBFS speech (A 0.0112) from 0.5 to 1.5 s.
    const parts: Array<[number, number]> = [[0.5, 0], [1.0, 0.0112], [1.5, 0]];
    const events = run(parts, 0.002);
    expect(events.map(e => e.type)).toEqual(['speech-start', 'speech-end']);
    expect(events[0].frame / rate).toBeCloseTo(0.5, 1);
    expect((events[1] as Extract<VadEvent, { type: 'speech-end' }>).lastVoicedFrame / rate).toBeCloseTo(1.5, 1);
    // Without the calibration window (and the steady-tone gate) the hum itself starts "speech" at once and never ends.
    expect(run(parts, 0.002, { calibrationMs: 0, steadyToneGate: false }).map(e => [e.type, Math.round((e.frame / rate) * 10) / 10])).toEqual([['speech-start', 0]]);
  });

  it('review r2: soft −52 dBFS speech that fills the calibration window from frame 0 is still detected', () => {
    const events = run([[1.0, 0.0036], [1.3, 0]]);
    expect(events.map(e => e.type)).toEqual(['speech-start', 'speech-end']);
    expect(events[0].frame).toBe(0);
  });

  it('still detects speech that starts inside the calibration window, at its real start frame', () => {
    const events = run([[0.1, 0], [1.0, 0.3], [1.3, 0]]);
    expect(events.map(e => e.type)).toEqual(['speech-start', 'speech-end']);
    expect(events[0].frame / rate).toBeCloseTo(0.1, 1);
  });

  it('does not split a sentence at an 800 ms pause while the pointer moves to the next target', () => {
    expect(run([[0.3, 0], [0.5, 0.3], [0.8, 0], [0.6, 0.3], [1.3, 0]]).map(e => e.type)).toEqual(['speech-start', 'speech-end']);
  });

  it('does not split 「这个……改成红色」 at a 400 ms thinking pause', () => {
    expect(run([[0.3, 0], [0.4, 0.3], [0.4, 0], [0.6, 0.3], [1.3, 0]]).map(e => e.type)).toEqual(['speech-start', 'speech-end']);
  });

  describe('sustained-hum gate (live turn-34: air-conditioner outdoor unit)', () => {
    // A 0.02 tone ≈ −37 dBFS bursts, like the −35 ~ −45 dBFS bursts measured in the trace; quiet parts ≈ −55 dBFS.
    const after = (events: VadEvent[], seconds: number) => events.filter(e => e.frame / rate >= seconds);

    it('learns a sustained hum within a few seconds; after that its bursts start no turn', () => {
      const events = run([[14, 0]], 0, {}, aircon(0.02));
      // The first bursts may open one turn (the server drops a turn without speech); it is sealed once learned.
      expect(events.map(e => e.type)).toEqual(['speech-start', 'speech-end']);
      expect(events[1].frame / rate).toBeLessThan(6);
      expect(run([[14, 0]], 0, { steadyToneGate: false }, aircon(0.02)).map(e => e.type)).toEqual(['speech-start']);
    });

    it('with the hum learned, a command starts and ends at its real bounds and is sealed 1 s later', () => {
      // −42 and −45 dBFS speech under −37 dBFS bursts. (The hum's −55 dBFS quiet level is the noise floor here, so the
      // energy threshold itself is ≈ −47 dBFS — quieter speech is missed with or without the gate.)
      for (const [amp, humAmp] of [[0.0112, 0.02], [0.008, 0.02]]) {
        const events = after(run([[7, 0], [1.0, amp], [3, 0]], 0, {}, aircon(humAmp)), 6.5);
        expect(events.map(e => e.type)).toEqual(['speech-start', 'speech-end']);
        // Frames masked by a louder burst read as the hum, so the start may land up to ~0.1 s late — inside the
        // 200 ms pre-roll the clip adds before it.
        expect(events[0].frame / rate).toBeGreaterThanOrEqual(6.98);
        expect(events[0].frame / rate).toBeLessThanOrEqual(7.15);
        const end = events[1] as Extract<VadEvent, { type: 'speech-end' }>;
        expect(end.lastVoicedFrame / rate).toBeCloseTo(8.0, 1);
        expect((end.frame - end.lastVoicedFrame) / rate).toBeCloseTo(1.0, 1);
      }
    });

    it('review r1: without a sustained hum it is exactly the energy VAD, also for level-tone syllables and soft speech with dips', () => {
      const cases: Array<{ parts: Array<[number, number]>; voiceHz?: number }> = [
        // 「加宽」-like: two level-tone syllables at one pitch with a weak consonant gap.
        { parts: [[0.5, 0], [0.22, 0.0112], [0.06, 0.0005], [0.25, 0.0112], [1.3, 0]], voiceHz: 220 },
        { parts: [[0.5, 0], [0.4, 0.0056], [0.05, 0], [0.5, 0.0056], [0.08, 0], [0.4, 0.0056], [1.3, 0]] },
        { parts: [[0.5, 0], [1.2, 0.3], [1.3, 0]], voiceHz: 180 },
      ];
      for (const { parts, voiceHz } of cases) {
        const on = run(parts, 0, {}, undefined, voiceHz);
        expect(on.map(e => e.type)).toEqual(['speech-start', 'speech-end']);
        expect(on).toEqual(run(parts, 0, { steadyToneGate: false }, undefined, voiceHz));
      }
    });

    it('review r1: repeated level-tone commands at one pitch are not learned as a hum', () => {
      // Six 「加宽」-like commands at 220 Hz, one every 2 s: each is its own turn and none is lost.
      const command: Array<[number, number]> = [[0.22, 0.0112], [0.06, 0.0005], [0.25, 0.0112], [1.47, 0]];
      const events = run([[0.5, 0], ...Array.from({ length: 6 }, () => command).flat()], 0, {}, undefined, 220);
      expect(events.filter(e => e.type === 'speech-start')).toHaveLength(6);
      expect(events).toEqual(run([[0.5, 0], ...Array.from({ length: 6 }, () => command).flat()], 0, { steadyToneGate: false }, undefined, 220));
    });

    it('review r2: slow repeated speech holding one pitch ≥ 250 ms is not learned (silence between phrases)', () => {
      // Five −48 dBFS phrases of two 350 ms level syllables at 220 Hz, 1.1 s apart, then the same again: no hum is
      // heard below the threshold between them, so nothing is learned and every onset equals the energy VAD's.
      const phrase: Array<[number, number]> = [[0.35, 0.0056], [0.05, 0.0005], [0.35, 0.0056], [1.1, 0]];
      const parts: Array<[number, number]> = [[0.5, 0], ...Array.from({ length: 6 }, () => phrase).flat(), [1, 0]];
      const on = run(parts, 0, {}, undefined, 220);
      expect(on.filter(e => e.type === 'speech-start')).toHaveLength(6);
      expect(on).toEqual(run(parts, 0, { steadyToneGate: false }, undefined, 220));
    });

    it('review r2: a short noise inside a learned hum does not leave an onset pending for the next command', () => {
      // A continuous (never quiet) hum, learned from its long steady stretches; a 60 ms click at 6 s (too short to
      // start a turn); 14 s more hum; a command at 20 s.
      let phase = 0;
      const hum = (t: number) => {
        phase += (2 * Math.PI * 245 * (1 + 0.01 * Math.sin(2 * Math.PI * 0.3 * t))) / rate;
        return 0.02 * (Math.sin(phase) + 0.5 * Math.sin(2 * phase)) / 1.1;
      };
      let seed = 7;
      const background = (t: number) => hum(t) + (t >= 6 && t < 6.06 ? 0.3 * (((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5) : 0);
      // The command (−33 dBFS) is louder than the hum (−37 dBFS), as speech over a steady background usually is.
      const events = run([[20, 0], [1.0, 0.03], [2, 0]], 0, {}, background).filter(e => e.frame / rate >= 5);
      expect(events.map(e => e.type)).toEqual(['speech-start', 'speech-end']);
      expect(events[0].frame / rate).toBeGreaterThanOrEqual(19.98);
      expect(events[0].frame / rate).toBeLessThanOrEqual(20.15);
    });
  });
});
