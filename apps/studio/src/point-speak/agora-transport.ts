// Agora RTC for the trial (D02, path II): one per-visitor channel, the microphone track published upstream, and
// connection state shown to the user. No MLLM agent, no remote audio playback, no assistant transcript. The SDK is
// imported lazily so the page's first load stays small.
import type { IAgoraRTCClient, IMicrophoneAudioTrack } from 'agora-rtc-sdk-ng';
import type { SessionInfo } from './api.ts';

export type RtcState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'failed';

export interface RtcHandle {
  /** The published microphone track, shared with the local capture worklet (no second getUserMedia). */
  track: MediaStreamTrack;
  stop(): Promise<void>;
}

const cancelled = () => new DOMException('RTC start cancelled', 'AbortError');

/**
 * `signal` cancels a start in progress: an already opened microphone is closed at once (also while join is still
 * pending) and nothing is published after cancellation.
 */
export async function startRtc(session: SessionInfo, onState: (state: RtcState, detail?: string) => void, signal?: AbortSignal): Promise<RtcHandle> {
  const aborted = () => signal?.aborted === true;
  const { default: AgoraRTC } = await import('agora-rtc-sdk-ng');
  if (aborted()) throw cancelled();
  AgoraRTC.setLogLevel(3);
  const client: IAgoraRTCClient = AgoraRTC.createClient({ mode: 'rtc', codec: 'vp8' });
  client.on('connection-state-change', (current, _prev, reason) => {
    const map: Record<string, RtcState> = { CONNECTING: 'connecting', CONNECTED: 'connected', RECONNECTING: 'reconnecting', DISCONNECTED: 'disconnected', DISCONNECTING: 'disconnected' };
    onState(map[current] ?? 'disconnected', reason);
  });
  let mic: IMicrophoneAudioTrack | null = null;
  const onAbort = () => { mic?.close(); void client.leave().catch(() => undefined); };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    onState('connecting');
    mic = await AgoraRTC.createMicrophoneAudioTrack({ AEC: true, ANS: false, AGC: false });
    if (aborted()) throw cancelled();
    await client.join(session.appId, session.channel, session.rtcToken, session.uid);
    if (aborted()) throw cancelled();
    await client.publish([mic]);
    if (aborted()) throw cancelled();
  } catch (error) {
    mic?.close();
    await client.leave().catch(() => undefined);
    if (!aborted()) onState('failed', error instanceof Error ? error.message : String(error));
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  const published = mic;
  return {
    track: published.getMediaStreamTrack(),
    async stop() {
      // Release the microphone first; network cleanup must not keep it open (weak network / reconnecting).
      published.close();
      const cleanup = (async () => { await client.unpublish([published]).catch(() => undefined); await client.leave().catch(() => undefined); })();
      await Promise.race([cleanup, new Promise(resolve => setTimeout(resolve, 3000))]);
    },
  };
}
