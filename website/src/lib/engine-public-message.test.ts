import assert from 'node:assert/strict';
import { publicEngineMessage, type EngineEvent } from './engine-public-message';
import { DEFAULT_START_FEN } from './engine-protocol';

const owner = { sessionId: 'owner', sessionGeneration: 2 };
const position = { ...owner, positionFen: DEFAULT_START_FEN, positionKey: 'key', requestId: 3 };
const search = { ...position, expectedSide: 'w' as const, positionSequence: 4 };
const terminal = { reason: 'checkmate' as const, winner: 'white' as const, predictedMate: 5 };
const info: EngineEvent = { type: 'info', requestId: 3, depth: 8, selectiveDepth: 13, nodes: 42, time: 3,
  requestedLimit: { mode: 'depth', depth: 8 },
  pvs: [{ multipv: 1, mate: 3, pv: ['e2e4'] }, { multipv: 2, score: -80, pv: ['d2d4'] }] };

const fairCases: [EngineEvent, unknown][] = [
  [info, null],
  [{ type: 'initializing', ...owner }, { type: 'initializing', ...owner }],
  [{ type: 'ready', ...owner }, { type: 'ready', ...owner }],
  [{ type: 'queued', position: 3 }, { type: 'queued', position: 3 }],
  [{ type: 'position-ready', ...position }, { type: 'position-ready', ...owner, requestId: 3, positionFen: DEFAULT_START_FEN }],
  [{ type: 'search-started', ...search, startedAt: 10 }, { type: 'search-started', ...position }],
  [{ type: 'bestmove', ...search, move: 'e2e4', receivedAt: 20, source: 'book', book: { candidateCount: 4 } },
    { type: 'bestmove', ...position, expectedSide: 'w', move: 'e2e4', receivedAt: 20 }],
  [{ type: 'bestmove', expectedSide: 'b', positionFen: DEFAULT_START_FEN, requestId: 5, move: null, terminal },
    { type: 'bestmove', expectedSide: 'b', positionFen: DEFAULT_START_FEN, requestId: 5, move: null,
      terminal: { reason: 'checkmate', winner: 'white' } }],
  [{ type: 'error', code: 'ENGINE_LOST', message: 'Engine exited unexpectedly' },
    { type: 'error', code: 'ENGINE_LOST', message: 'Engine exited unexpectedly' }],
  [{ type: 'search-retrying', ...search, code: 'ENGINE_RESULT_REJECTED', message: 'Retrying', retryCount: 1 },
    { type: 'search-retrying', requestId: 3, code: 'ENGINE_RESULT_REJECTED', message: 'Retrying', retryCount: 1 }],
  [{ type: 'move-applied', requestId: 3, positionKey: 'key', oldFen: 'before', newFen: 'after', resultValidated: true },
    { type: 'move-applied', requestId: 3, positionKey: 'key', oldFen: 'before', newFen: 'after' }],
  [{ type: 'session_expired', reason: 'idle' }, { type: 'session_expired', reason: 'idle' }],
  [{ type: 'released' }, { type: 'released' }],
];
for (const [event, expected] of fairCases) {
  const internal = { ...event, diagnostic: { pv: ['e2e4'], raw: 'private' } };
  assert.deepEqual(JSON.parse(JSON.stringify(publicEngineMessage('fair', internal))), expected);
}
for (const mode of ['training', 'analysis'] as const) {
  assert.deepEqual(publicEngineMessage(mode, info), info);
}
console.log('Engine public message projections passed');
