// AudioWorklet capture: forwards mono blocks tagged with the AudioContext frame of their first sample
// (`currentFrame` in the worklet scope), so the page never timestamps audio on message arrival.

/** Processor source, loaded through a Blob URL so the trial build needs no extra asset path. */
export const CAPTURE_PROCESSOR_SOURCE = `
class PointSpeakCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Float32Array(2048);
    this.fill = 0;
    this.blockStart = -1;
    this.stopped = false;
    this.port.onmessage = e => { if (e.data === 'stop') this.stopped = true; };
  }
  flush() {
    if (this.fill === 0) return;
    const samples = this.block.slice(0, this.fill);
    this.port.postMessage({ startFrame: this.blockStart, samples }, [samples.buffer]);
    this.fill = 0;
  }
  process(inputs) {
    if (this.stopped) return false;
    const input = inputs[0];
    const n = input && input[0] ? input[0].length : 128;
    // If render quanta were skipped, ship the partial block with its true length so the gap stays visible
    // downstream (the page detects it as a discontinuity) instead of packing non-adjacent frames together.
    if (this.fill > 0 && currentFrame !== this.blockStart + this.fill) this.flush();
    if (this.fill === 0) this.blockStart = currentFrame;
    // Down-mix to mono; a missing input is recorded as silence so frame numbering stays continuous.
    for (let i = 0; i < n; i++) {
      let s = 0;
      if (input && input.length) { for (let c = 0; c < input.length; c++) s += input[c][i] || 0; s /= input.length; }
      this.block[this.fill++] = s;
      if (this.fill === this.block.length) {
        this.port.postMessage({ startFrame: this.blockStart, samples: this.block }, [this.block.buffer]);
        this.block = new Float32Array(2048);
        this.fill = 0;
        this.blockStart = currentFrame + i + 1;
      }
    }
    return true;
  }
}
registerProcessor('point-speak-capture', PointSpeakCapture);
`;

export interface CaptureBlock { startFrame: number; samples: Float32Array }

export interface CaptureHandle {
  context: AudioContext;
  sampleRate: number;
  stop(): Promise<void>;
}

/**
 * Connects an existing microphone MediaStreamTrack (the same track Agora publishes — no second getUserMedia) to the
 * capture worklet. The worklet output is not routed to the speakers.
 */
export async function startCapture(track: MediaStreamTrack, onBlock: (block: CaptureBlock) => void, onStateChange: (state: AudioContextState) => void): Promise<CaptureHandle> {
  const context = new AudioContext({ latencyHint: 'interactive' });
  const url = URL.createObjectURL(new Blob([CAPTURE_PROCESSOR_SOURCE], { type: 'text/javascript' }));
  try { await context.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
  const source = context.createMediaStreamSource(new MediaStream([track]));
  const node = new AudioWorkletNode(context, 'point-speak-capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
  // Keep the node in the rendering graph through a muted gain so it is always pulled; nothing reaches the speakers.
  const mute = context.createGain();
  mute.gain.value = 0;
  node.port.onmessage = (e: MessageEvent<CaptureBlock>) => onBlock(e.data);
  context.onstatechange = () => onStateChange(context.state);
  source.connect(node);
  node.connect(mute).connect(context.destination);
  if (context.state !== 'running') await context.resume();
  return {
    context, sampleRate: context.sampleRate,
    async stop() {
      node.port.postMessage('stop');
      source.disconnect();
      node.disconnect();
      mute.disconnect();
      if (context.state !== 'closed') await context.close();
    },
  };
}
