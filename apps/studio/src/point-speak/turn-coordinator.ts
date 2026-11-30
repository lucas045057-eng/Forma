// The single owner of a turn's lifecycle (TechStack v1.1 §5.3, §8.4, §9.3; PRD §3): one active turn per session,
// sealed exactly once (VAD silence or the manual 「说完」 button), responses accepted only for the active turn and
// revision, and anything late, cancelled or from another clock epoch dropped. Exceeding the maximum duration
// cancels the turn with a "please say it again" message — a long utterance is never truncated and submitted.

export type SealReason = 'vad' | 'manual';
export type TurnPhase = 'idle' | 'listening' | 'capturing' | 'processing' | 'clarify';
export type TurnOutcomeKind = 'applied' | 'unresolved' | 'failed' | 'cancelled';

export interface TurnConfig {
  sampleRate: number;
  preRollMs: number;
  postRollMs: number;
  maxTurnMs: number;
}
export const DEFAULT_TURN_CONFIG: Omit<TurnConfig, 'sampleRate'> = { preRollMs: 200, postRollMs: 150, maxTurnMs: 12_000 };

export interface ActiveTurnInfo {
  turnId: string;
  revision: number;
  epochId: string;
  startFrame: number;
  startTimeMs: number;
  sealedFrame: number | null;
  sealReason: SealReason | null;
}

export interface TurnState {
  phase: TurnPhase;
  /** Current capture clock epoch; events from other epochs are dropped. */
  epochId: string;
  turn: ActiveTurnInfo | null;
  counter: number;
  lastOutcome: { turnId: string; kind: TurnOutcomeKind; message: string } | null;
}

export type TurnEvent =
  | { type: 'session-start'; epochId: string }
  | { type: 'session-stop' }
  | { type: 'speech-start'; frame: number; timeMs: number; epochId: string }
  /** `lastVoicedFrame` is the VAD's last voiced frame — required for both reasons, so a manual 「说完」 is measured the same way. */
  | { type: 'seal'; frame: number; reason: SealReason; epochId: string; lastVoicedFrame: number }
  /** Periodic while capturing; `lastVoicedFrame` from the VAD. */
  | { type: 'tick'; frame: number; epochId: string; lastVoicedFrame: number }
  /** `fromEpochId` is the epoch being replaced; an event that does not replace the current epoch is stale and ignored. */
  | { type: 'epoch-change'; fromEpochId: string; epochId: string }
  | { type: 'response'; turnId: string; revision: number; outcome: 'ready' | 'clarify' | 'unresolved' | 'failed'; message?: string }
  | { type: 'confirmed'; turnId: string; revision: number }
  | { type: 'applied'; turnId: string; revision: number; message?: string }
  | { type: 'apply-rejected'; turnId: string; revision: number; message: string }
  | { type: 'cancel'; message?: string }
  | { type: 'clarify-timeout'; turnId: string };

/** Audio range to upload: speech start − pre-roll … last voiced frame + post-roll (§9.3). Read it once the ring holds `toFrame`. */
export type TurnEffect = { type: 'submit'; turnId: string; revision: number; epochId: string; fromFrame: number; toFrame: number; sealReason: SealReason };

export interface TurnStep { state: TurnState; effects: TurnEffect[]; dropped: string | null }

export const initialTurnState: TurnState = { phase: 'idle', epochId: '', turn: null, counter: 0, lastOutcome: null };

const keep = (state: TurnState, why: string): TurnStep => ({ state, effects: [], dropped: why });
const ok = (state: TurnState, effects: TurnEffect[] = []): TurnStep => ({ state, effects, dropped: null });
const done = (state: TurnState, kind: TurnOutcomeKind, message: string): TurnState =>
  ({ ...state, phase: state.phase === 'idle' ? 'idle' : 'listening', turn: null, lastOutcome: state.turn ? { turnId: state.turn.turnId, kind, message } : state.lastOutcome });
const matches = (state: TurnState, turnId: string, revision?: number) =>
  state.turn !== null && state.turn.turnId === turnId && (revision === undefined || state.turn.revision === revision);
const ms = (frames: number, config: TurnConfig) => (frames / config.sampleRate) * 1000;
const frames = (millis: number, config: TurnConfig) => Math.round((millis * config.sampleRate) / 1000);
const tooLong = (config: TurnConfig) => `超过 ${config.maxTurnMs / 1000} 秒，请缩短后重说`;

export function reduceTurn(state: TurnState, event: TurnEvent, config: TurnConfig): TurnStep {
  switch (event.type) {
    case 'session-start':
      return state.phase === 'idle' ? ok({ ...state, phase: 'listening', epochId: event.epochId }) : keep(state, 'session already active');
    case 'session-stop':
      return ok({ ...done(state, 'cancelled', 'session stopped'), phase: 'idle' });
    case 'speech-start': {
      if (event.epochId !== state.epochId) return keep(state, `speech from epoch ${event.epochId}, current ${state.epochId}`);
      if (state.phase !== 'listening') return keep(state, `speech ignored while ${state.phase}`);
      const counter = state.counter + 1;
      const turn: ActiveTurnInfo = { turnId: `turn-${counter}`, revision: 0, epochId: event.epochId, startFrame: event.frame, startTimeMs: event.timeMs, sealedFrame: null, sealReason: null };
      return ok({ ...state, phase: 'capturing', counter, turn });
    }
    case 'tick':
      // Maximum duration counts voiced speech (start … last voiced frame), the same rule a seal uses, so a tick and
      // a seal racing each other reach the same decision, and trailing silence while the VAD waits never counts.
      if (state.phase !== 'capturing' || !state.turn || event.epochId !== state.turn.epochId) return keep(state, 'no capturing turn');
      if (ms(event.lastVoicedFrame - state.turn.startFrame, config) <= config.maxTurnMs) return keep(state, 'within limit');
      return ok(done(state, 'cancelled', tooLong(config)));
    case 'seal': {
      if (state.phase !== 'capturing' || !state.turn) return keep(state, state.phase === 'listening' ? 'nothing to seal (no speech detected)' : `already sealed or not capturing (${state.phase})`);
      if (event.epochId !== state.turn.epochId) return keep(state, `seal from epoch ${event.epochId}, turn is in ${state.turn.epochId}`);
      if (event.frame <= state.turn.startFrame) return keep(state, 'seal precedes this turn\'s speech start');
      const voicedEnd = Math.min(event.frame, Math.max(state.turn.startFrame, event.lastVoicedFrame));
      if (ms(voicedEnd - state.turn.startFrame, config) > config.maxTurnMs) return ok(done(state, 'cancelled', tooLong(config)));
      const turn = { ...state.turn, sealedFrame: event.frame, sealReason: event.reason };
      const fromFrame = Math.max(0, turn.startFrame - frames(config.preRollMs, config));
      // Post-roll always follows the last voiced frame. After a manual 「说完」 those frames may not be captured yet:
      // the caller waits until the ring buffer holds `toFrame` (at most postRollMs) before reading the clip.
      const toFrame = voicedEnd + frames(config.postRollMs, config);
      return ok({ ...state, phase: 'processing', turn }, [{ type: 'submit', turnId: turn.turnId, revision: turn.revision, epochId: turn.epochId, fromFrame, toFrame, sealReason: event.reason }]);
    }
    case 'epoch-change': {
      if (event.fromEpochId !== state.epochId) return keep(state, `stale epoch change ${event.fromEpochId}→${event.epochId} (current ${state.epochId})`);
      const next = { ...state, epochId: event.epochId };
      // §5.2: any unfinished turn (capturing, awaiting the response, or awaiting clarification) is invalidated.
      if (state.turn) return ok(done(next, 'cancelled', '音频时钟变化（设备切换/挂起/断帧），请重说'));
      return ok(next);
    }
    case 'response':
      if (state.phase !== 'processing' || !matches(state, event.turnId, event.revision)) return keep(state, `late or foreign response for ${event.turnId}/r${event.revision}`);
      if (event.outcome === 'clarify') return ok({ ...state, phase: 'clarify' });
      if (event.outcome === 'ready') return ok(state); // the caller applies, then reports applied/apply-rejected
      return ok(done(state, event.outcome, event.message ?? event.outcome));
    case 'confirmed':
      if (state.phase !== 'clarify' || !matches(state, event.turnId) || event.revision !== state.turn!.revision + 1) return keep(state, 'confirmation does not belong to the pending turn');
      return ok({ ...state, turn: { ...state.turn!, revision: event.revision } });
    case 'applied':
      if (!matches(state, event.turnId, event.revision) || (state.phase !== 'processing' && state.phase !== 'clarify')) return keep(state, 'applied event for an inactive turn');
      return ok(done(state, 'applied', event.message ?? 'applied'));
    case 'apply-rejected':
      if (!matches(state, event.turnId, event.revision)) return keep(state, 'rejection for an inactive turn');
      return ok(done(state, 'failed', event.message));
    case 'cancel':
      if (!state.turn) return keep(state, 'no active turn');
      return ok(done(state, 'cancelled', event.message ?? 'cancelled'));
    case 'clarify-timeout':
      if (state.phase !== 'clarify' || !matches(state, event.turnId)) return keep(state, 'timeout for an inactive turn');
      return ok(done(state, 'cancelled', 'clarification timed out'));
  }
}

/** The `ActiveTurn` that applyEditPlan checks against. */
export function activeTurnOf(state: TurnState): { turnId: string; revision: number; cancelled: boolean } | null {
  return state.turn && (state.phase === 'processing' || state.phase === 'clarify') ? { turnId: state.turn.turnId, revision: state.turn.revision, cancelled: false } : null;
}
