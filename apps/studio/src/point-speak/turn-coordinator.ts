// The single owner of a turn's lifecycle (TechStack v1.1 §5.3, §8.4; PRD §3): one active turn per session, sealed
// exactly once (VAD silence, the manual 「说完」 button, or the maximum duration), responses accepted only for the
// active turn and revision, and anything late, cancelled or from an old clock epoch dropped.

export type SealReason = 'vad' | 'manual' | 'max-duration';
export type TurnPhase = 'idle' | 'listening' | 'capturing' | 'processing' | 'clarify';
export type TurnOutcomeKind = 'applied' | 'unresolved' | 'failed' | 'cancelled';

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
  turn: ActiveTurnInfo | null;
  counter: number;
  lastOutcome: { turnId: string; kind: TurnOutcomeKind; message: string } | null;
}

export type TurnEvent =
  | { type: 'session-start' }
  | { type: 'session-stop' }
  | { type: 'speech-start'; frame: number; timeMs: number; epochId: string }
  | { type: 'seal'; frame: number; reason: SealReason }
  | { type: 'epoch-change'; epochId: string }
  | { type: 'response'; turnId: string; revision: number; outcome: 'ready' | 'clarify' | 'unresolved' | 'failed'; message?: string }
  | { type: 'confirmed'; turnId: string; revision: number }
  | { type: 'applied'; turnId: string; revision: number; message?: string }
  | { type: 'apply-rejected'; turnId: string; revision: number; message: string }
  | { type: 'cancel'; message?: string }
  | { type: 'clarify-timeout'; turnId: string };

export type TurnEffect = { type: 'submit'; turnId: string; revision: number; epochId: string; fromFrame: number; toFrame: number; sealReason: SealReason };

export interface TurnStep { state: TurnState; effects: TurnEffect[]; dropped: string | null }

export const initialTurnState: TurnState = { phase: 'idle', turn: null, counter: 0, lastOutcome: null };

const keep = (state: TurnState, why: string): TurnStep => ({ state, effects: [], dropped: why });
const done = (state: TurnState, kind: TurnOutcomeKind, message: string): TurnState =>
  ({ ...state, phase: 'listening', turn: null, lastOutcome: state.turn ? { turnId: state.turn.turnId, kind, message } : state.lastOutcome });
const matches = (state: TurnState, turnId: string, revision?: number) =>
  state.turn !== null && state.turn.turnId === turnId && (revision === undefined || state.turn.revision === revision);

export function reduceTurn(state: TurnState, event: TurnEvent): TurnStep {
  switch (event.type) {
    case 'session-start':
      return state.phase === 'idle' ? { state: { ...state, phase: 'listening' }, effects: [], dropped: null } : keep(state, 'session already active');
    case 'session-stop':
      return { state: { ...done(state, 'cancelled', 'session stopped'), phase: 'idle' }, effects: [], dropped: null };
    case 'speech-start': {
      if (state.phase !== 'listening') return keep(state, `speech ignored while ${state.phase}`);
      const counter = state.counter + 1;
      const turn: ActiveTurnInfo = { turnId: `turn-${counter}`, revision: 0, epochId: event.epochId, startFrame: event.frame, startTimeMs: event.timeMs, sealedFrame: null, sealReason: null };
      return { state: { ...state, phase: 'capturing', counter, turn }, effects: [], dropped: null };
    }
    case 'seal': {
      if (state.phase !== 'capturing' || !state.turn) return keep(state, state.phase === 'listening' ? 'nothing to seal (no speech detected)' : `already sealed or not capturing (${state.phase})`);
      if (event.frame <= state.turn.startFrame) return keep(state, 'seal before speech start');
      const turn = { ...state.turn, sealedFrame: event.frame, sealReason: event.reason };
      return {
        state: { ...state, phase: 'processing', turn }, dropped: null,
        effects: [{ type: 'submit', turnId: turn.turnId, revision: turn.revision, epochId: turn.epochId, fromFrame: turn.startFrame, toFrame: event.frame, sealReason: event.reason }],
      };
    }
    case 'epoch-change':
      // A clock epoch change invalidates any turn whose audio frames belong to the old epoch.
      if (!state.turn || state.turn.epochId === event.epochId) return keep(state, 'no turn affected');
      return { state: done(state, 'cancelled', 'audio clock changed (device/suspend); please say it again'), effects: [], dropped: null };
    case 'response':
      if (state.phase !== 'processing' || !matches(state, event.turnId, event.revision)) return keep(state, `late or foreign response for ${event.turnId}/r${event.revision}`);
      if (event.outcome === 'clarify') return { state: { ...state, phase: 'clarify' }, effects: [], dropped: null };
      if (event.outcome === 'ready') return { state, effects: [], dropped: null }; // the caller applies, then reports applied/apply-rejected
      return { state: done(state, event.outcome, event.message ?? event.outcome), effects: [], dropped: null };
    case 'confirmed':
      if (state.phase !== 'clarify' || !matches(state, event.turnId) || event.revision !== state.turn!.revision + 1) return keep(state, 'confirmation does not belong to the pending turn');
      return { state: { ...state, turn: { ...state.turn!, revision: event.revision } }, effects: [], dropped: null };
    case 'applied':
      if (!matches(state, event.turnId, event.revision) || (state.phase !== 'processing' && state.phase !== 'clarify')) return keep(state, 'applied event for an inactive turn');
      return { state: done(state, 'applied', event.message ?? 'applied'), effects: [], dropped: null };
    case 'apply-rejected':
      if (!matches(state, event.turnId, event.revision)) return keep(state, 'rejection for an inactive turn');
      return { state: done(state, 'failed', event.message), effects: [], dropped: null };
    case 'cancel':
      if (!state.turn) return keep(state, 'no active turn');
      return { state: done(state, 'cancelled', event.message ?? 'cancelled'), effects: [], dropped: null };
    case 'clarify-timeout':
      if (state.phase !== 'clarify' || !matches(state, event.turnId)) return keep(state, 'timeout for an inactive turn');
      return { state: done(state, 'cancelled', 'clarification timed out'), effects: [], dropped: null };
  }
}

/** Whether the capturing turn has reached the maximum duration and must be sealed now. */
export function mustForceSeal(state: TurnState, currentFrame: number, sampleRate: number, maxTurnMs = 12_000): boolean {
  return state.phase === 'capturing' && state.turn !== null && ((currentFrame - state.turn.startFrame) / sampleRate) * 1000 >= maxTurnMs;
}

/** The `ActiveTurn` that applyEditPlan checks against. */
export function activeTurnOf(state: TurnState): { turnId: string; revision: number; cancelled: boolean } | null {
  return state.turn && (state.phase === 'processing' || state.phase === 'clarify') ? { turnId: state.turn.turnId, revision: state.turn.revision, cancelled: false } : null;
}
