import type { GameMode } from '../types/engine';
import type { ClientMessage, SearchLimit } from './engine-protocol';
import type { SearchPurpose } from './engine-difficulty';
import type { TerminalResult } from './engine-terminal';

type Assignment = { sessionId: string; sessionGeneration: number };
type Position = Assignment & { positionKey: string; positionFen: string; positionSequence: number; expectedSide: 'w' | 'b' };
type ResultFlags = { resultValidated?: boolean; moveApplied?: boolean; clockStopped?: boolean };

export type EngineEvent =
  | { type: 'queued'; position: number }
  | ({ type: 'initializing' | 'ready' } & Assignment)
  | ({ type: 'position-ready'; requestId: number; positionFen: string } & Assignment)
  | { type: 'released' }
  | { type: 'session_expired'; reason: string }
  | ({ type: 'search-started'; requestId: number; startedAt: number; engineDeadlineAt?: number;
       requestedLimit?: SearchLimit } & Position)
  | { type: 'info'; requestId: number; depth: number; selectiveDepth: number | null; requestedLimit: SearchLimit;
      nodes?: number; time?: number; pvs: { multipv: number; score?: number; mate?: number; pv?: string[] }[] }
  | ({ type: 'bestmove'; requestId: number; move: string | null; positionFen: string; expectedSide: 'w' | 'b';
       terminal?: TerminalResult; receivedAt?: number; engineDeadlineAt?: number; newFen?: string;
       source?: string; book?: { candidateCount: number; selectedWeight?: number } } & Partial<Position> & ResultFlags)
  | ({ type: 'search-retrying' | 'error'; requestId?: number; code: string; message: string; retryCount?: number;
       failureReason?: string; retryAllowed?: boolean } & Partial<Position> & ResultFlags)
  | ({ type: 'move-applied'; requestId: number; positionKey: string; oldFen: string; newFen: string } & ResultFlags);

function allowsPurpose(mode: GameMode, purpose: SearchPurpose) {
  switch (purpose) {
    case 'analysis': return mode === 'analysis';
    case 'opponent': return mode === 'fair' || mode === 'training';
    case 'training-hint':
    case 'training-result-review':
    case 'training-root-review': return mode === 'training';
  }
}

export function supportsOperation(mode: GameMode, request: ClientMessage) {
  if (request.type === 'move' || request.type === 'analyze') return allowsPurpose(mode, request.purpose);
  if (mode === 'fair' && request.type === 'setoption' && request.name === 'MultiPV') return request.value === 1;
  return true;
}

// Project every Fair Play frame, including nested data, before the socket writer.
// Undefined optional fields are omitted by JSON serialization.
export function publicEngineMessage(mode: GameMode, event: EngineEvent) {
  if (mode === 'analysis' || mode === 'training') return event;
  const { type } = event;
  switch (type) {
    case 'info': return null;
    case 'released': return { type };
    case 'session_expired': return { type, reason: event.reason };
    case 'queued': return { type, position: event.position };
    case 'ready':
    case 'initializing': return { type, sessionId: event.sessionId, sessionGeneration: event.sessionGeneration };
    case 'position-ready': return { type, requestId: event.requestId, positionFen: event.positionFen,
      sessionId: event.sessionId, sessionGeneration: event.sessionGeneration };
    case 'error':
    case 'search-retrying': return { type, requestId: event.requestId, code: event.code, message: event.message,
      retryCount: event.retryCount, failureReason: event.failureReason, clockStopped: event.clockStopped };
    case 'move-applied': return { type, requestId: event.requestId, positionKey: event.positionKey,
      oldFen: event.oldFen, newFen: event.newFen };
    case 'search-started': return { type, requestId: event.requestId, sessionId: event.sessionId,
      sessionGeneration: event.sessionGeneration, positionKey: event.positionKey, positionFen: event.positionFen };
    case 'bestmove': return { type, requestId: event.requestId, sessionId: event.sessionId,
      sessionGeneration: event.sessionGeneration, positionKey: event.positionKey, positionFen: event.positionFen,
      expectedSide: event.expectedSide, move: event.move, receivedAt: event.receivedAt, engineDeadlineAt: event.engineDeadlineAt,
      terminal: event.terminal && { reason: event.terminal.reason, winner: event.terminal.winner } };
  }
}
