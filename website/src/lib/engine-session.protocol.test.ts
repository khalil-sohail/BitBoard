import type { GameMode } from '../types/engine';
import { Chess } from 'chess.js';
import { EventEmitter } from 'events';
import { ChildProcess, SpawnOptions } from 'child_process';
import path from 'path';
import { PassThrough } from 'stream';
import { strict as assert } from 'assert';
import { WebSocket } from 'ws';
import { EnginePoolManager } from './engine-session';
import {
  DEFAULT_START_FEN,
  buildGoCommand,
  buildPositionCommand,
  buildSetOptionCommand,
  parseClientMessage,
  validateClientMessage,
} from './engine-protocol';

interface ServerMessage {
  type?: string;
  code?: string;
  message?: string;
  requestId?: number;
  move?: string | null;
  startedAt?: number;
  receivedAt?: number;
  engineDeadlineAt?: number;
  ponder?: string | null;
  source?: 'search' | 'book';
  book?: {
    candidateCount: number;
    selectedWeight?: number;
  };
  terminal?: {
    reason: string;
    winner?: string;
  };
  depth?: number;
  selectiveDepth?: number | null;
  requestedLimit?: unknown;
  generatedGoCommand?: string;
  positionKey?: string;
  positionFen?: string;
  newFen?: string;
  sessionGeneration?: number;
  failureReason?: string;
  retryCount?: number;
  clockStopped?: boolean;
  pvs?: unknown[];
}

function acknowledgeAppliedMove(socket: MockSocket, message: ServerMessage): void {
  assert.equal(typeof message.requestId, 'number');
  assert.equal(typeof message.positionKey, 'string');
  assert.equal(typeof message.positionFen, 'string');
  const board = new Chess(message.positionFen);
  board.move(message.move!);
  if (message.newFen !== undefined) assert.equal(message.newFen, board.fen());
  socket.emitRawMessage(JSON.stringify({
    type: 'resultAck',
    requestId: message.requestId,
    positionKey: message.positionKey,
    applied: true,
    oldFen: message.positionFen,
    newFen: board.fen(),
  }));
}

class MockSocket extends EventEmitter {
  public readyState: number = WebSocket.OPEN;
  public readonly sent: ServerMessage[] = [];

  public send(payload: string): void {
    if (this.readyState !== WebSocket.OPEN) {
      throw new Error('Cannot send to closed socket');
    }

    this.sent.push(JSON.parse(payload) as ServerMessage);
    this.emit('sent', this.sent[this.sent.length - 1]);
  }

  public close(): void {
    if (this.readyState === WebSocket.CLOSED) {
      return;
    }

    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }

  public asWebSocket(): WebSocket {
    return this as unknown as WebSocket;
  }

  public emitRawMessage(payload: string): void {
    this.emit('message', Buffer.from(payload));
  }
}

class RecordingEngineProcess extends EventEmitter {
  public readonly stdin = new PassThrough();
  public readonly stdout = new PassThrough();
  public readonly stderr = new PassThrough();
  public readonly writes: string[] = [];
  public exitCode: number | null = null;
  public signalCode: NodeJS.Signals | null = null;
  private lineBuffer = '';
  private sideToMove: 'w' | 'b' = 'w';

  public constructor() {
    super();
    this.stdin.setEncoding('utf8');
    this.stdin.on('data', chunk => {
      this.lineBuffer += chunk.toString();
      const lines = this.lineBuffer.split('\n');
      this.lineBuffer = lines.pop() || '';
      lines.forEach(line => this.handleLine(line.trim()));
    });
  }

  public kill(signal?: NodeJS.Signals | number): boolean {
    if (this.exitCode !== null || this.signalCode !== null) {
      return false;
    }

    this.signalCode = typeof signal === 'string' ? signal : 'SIGTERM';
    setImmediate(() => { this.emit('exit', null, this.signalCode); this.emit('close', null, this.signalCode); });
    return true;
  }

  public asChildProcess(): ChildProcess {
    return this as unknown as ChildProcess;
  }

  private handleLine(line: string): void {
    if (!line) {
      return;
    }

    this.writes.push(line);

    if (line === 'uci') {
      this.stdout.write('info string tuning profile=test-profile hash=sha256:0000000000000000000000000000000000000000000000000000000000000000 schema=1 model=test-model\n');
      this.stdout.write('option name Hash type spin default 32 min 32 max 32\nuciok\n');
      return;
    }

    if (line === 'isready') {
      this.stdout.write('readyok\n');
      return;
    }

    if (line.startsWith('position ')) {
      const parts = line.split(/\s+/);
      if (parts[1] === 'fen') this.sideToMove = parts[3] === 'b' ? 'b' : 'w';
      else {
        const movesIndex = parts.indexOf('moves');
        const moveCount = movesIndex < 0 ? 0 : parts.length - movesIndex - 1;
        this.sideToMove = moveCount % 2 === 0 ? 'w' : 'b';
      }
      return;
    }

    if (line.startsWith('go')) {
      this.stdout.write(`bestmove ${this.sideToMove === 'w' ? 'e2e4' : 'e7e5'}\n`);
      return;
    }

    if (line === 'quit') {
      this.exitCode = 0;
      setImmediate(() => { this.emit('exit', 0, null); this.emit('close', 0, null); });
    }
  }
}

class ManualEngineProcess extends EventEmitter {
  public readonly stdin = new PassThrough();
  public readonly stdout = new PassThrough();
  public readonly stderr = new PassThrough();
  public readonly writes: string[] = [];
  public exitCode: number | null = null;
  public signalCode: NodeJS.Signals | null = null;
  private lineBuffer = '';

  public constructor() {
    super();
    this.stdin.setEncoding('utf8');
    this.stdin.on('data', chunk => {
      this.lineBuffer += chunk.toString();
      const lines = this.lineBuffer.split('\n');
      this.lineBuffer = lines.pop() || '';
      lines.forEach(line => this.handleLine(line.trim()));
    });
  }

  public emitInfo(line = 'info depth 1 score cp 10 nodes 1 time 1 pv e2e4'): void {
    this.stdout.write(`${line}\n`);
  }

  public emitBestMove(move = 'bestmove e2e4'): void {
    this.stdout.write(`${move}\n`);
  }

  public kill(signal?: NodeJS.Signals | number): boolean {
    if (this.exitCode !== null || this.signalCode !== null) {
      return false;
    }

    this.signalCode = typeof signal === 'string' ? signal : 'SIGTERM';
    setImmediate(() => { this.emit('exit', null, this.signalCode); this.emit('close', null, this.signalCode); });
    return true;
  }

  public asChildProcess(): ChildProcess {
    return this as unknown as ChildProcess;
  }

  private handleLine(line: string): void {
    if (!line) {
      return;
    }

    this.writes.push(line);

    if (line === 'uci') {
      this.stdout.write('info string tuning profile=test-profile hash=sha256:0000000000000000000000000000000000000000000000000000000000000000 schema=1 model=test-model\n');
      this.stdout.write('option name Hash type spin default 32 min 32 max 32\nuciok\n');
      return;
    }

    if (line === 'isready') {
      this.stdout.write('readyok\n');
      return;
    }

    if (line === 'quit') {
      this.exitCode = 0;
      setImmediate(() => { this.emit('exit', 0, null); this.emit('close', 0, null); });
    }
  }
}

function waitForMessage(socket: MockSocket, type: string): Promise<ServerMessage> {
  const existing = socket.sent.find(message => message.type === type);
  if (existing) {
    return Promise.resolve(existing);
  }

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.off('sent', handleSent);
      reject(new Error(`Timed out waiting for ${type}`));
    }, 2_000);

    const handleSent = (message: ServerMessage) => {
      if (message.type !== type) {
        return;
      }

      clearTimeout(timeout);
      socket.off('sent', handleSent);
      resolve(message);
    };

    socket.on('sent', handleSent);
  });
}

function messagesOfType(socket: MockSocket, type: string): ServerMessage[] {
  return socket.sent.filter(message => message.type === type);
}

async function flushEvents(): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve));
}

async function createManualSession(mode: GameMode = 'fair'): Promise<{ pool: EnginePoolManager; engine: ManualEngineProcess; socket: MockSocket }> {
  const engine = new ManualEngineProcess();
  const pool = new EnginePoolManager({
    maxConcurrent: 1,
    enginePath: process.execPath,
    idleTimeoutMs: 30_000,
    sessionMaxMs: 30_000,
    spawnEngineProcess: () => engine.asChildProcess(),
  });
  const socket = new MockSocket();

  pool.handleConnection(socket.asWebSocket(), 'manual-session', mode);
  await waitForMessage(socket, 'ready');
  engine.writes.length = 0;
  socket.sent.length = 0;

  return { pool, engine, socket };
}

async function createManualSessionFactory(options: Pick<NonNullable<ConstructorParameters<typeof EnginePoolManager>[0]>,
  'stopAckTimeoutMs' | 'depthSearchWatchdogMs' | 'searchWatchdogToleranceMs' | 'requestBurst' | 'now'> = {}, mode: GameMode = 'fair'): Promise<{
  pool: EnginePoolManager;
  engines: ManualEngineProcess[];
  socket: MockSocket;
}> {
  const engines: ManualEngineProcess[] = [];
  const pool = new EnginePoolManager({
    maxConcurrent: 1,
    enginePath: process.execPath,
    idleTimeoutMs: 30_000,
    sessionMaxMs: 30_000,
    ...options,
    spawnEngineProcess: () => {
      const engine = new ManualEngineProcess();
      engines.push(engine);
      return engine.asChildProcess();
    },
  });
  const socket = new MockSocket();

  pool.handleConnection(socket.asWebSocket(), 'watchdog-session', mode);
  await waitForMessage(socket, 'ready');
  engines[0].writes.length = 0;
  socket.sent.length = 0;

  return { pool, engines, socket };
}

function parsePayload(payload: unknown) {
  return parseClientMessage(Buffer.from(JSON.stringify(payload)));
}

function opponentSearch(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'move',
    requestId: 1,
    purpose: 'opponent',
    difficulty: 'standard',
    fen: DEFAULT_START_FEN,
    moves: [],
    ...overrides,
  };
}

function fairPonderSearch(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return opponentSearch({ ponder: true, ...overrides });
}

function analysisSearch(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'analyze',
    requestId: 1,
    purpose: 'analysis',
    fen: DEFAULT_START_FEN,
    moves: [],
    ...overrides,
  };
}

function assertInvalid(payload: unknown, code: string): void {
  const result = parsePayload(payload);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.code, code);
  }
}

function assertValid(payload: unknown): void {
  const result = parsePayload(payload);
  assert.equal(result.ok, true);
}

function testJsonBoundary(): void {
  assertValid({ type: 'newgame' });

  const invalidJson = parseClientMessage(Buffer.from('{bad'));
  assert.equal(invalidJson.ok, false);
  if (!invalidJson.ok) assert.equal(invalidJson.error.code, 'INVALID_JSON');

  assertInvalid(null, 'INVALID_MESSAGE');
  assertInvalid([], 'INVALID_MESSAGE');
  assertInvalid('stop', 'INVALID_MESSAGE');
  assertInvalid({ type: 'unknown' }, 'UNKNOWN_MESSAGE_TYPE');

  assertInvalid({ type: 'newgame', enginePath: 'extra' }, 'INVALID_MESSAGE');
  assertInvalid({ type: 'stop', unexpected: 1 }, 'INVALID_MESSAGE');
  assertInvalid(opponentSearch({ wtime: null, btime: 0 }), 'INVALID_NUMBER');
  assertInvalid(analysisSearch({ searchLimit: { mode: 'depth', depth: 2, movetimeMs: 1 } }), 'INVALID_MESSAGE');
  assertValid({ type: 'position', fen: DEFAULT_START_FEN, moves: Array(512).fill('g1f3') });

  const oversized = parseClientMessage(Buffer.from(JSON.stringify({ type: 'newgame', pad: 'x'.repeat(20_000) })));
  assert.equal(oversized.ok, false);
  if (!oversized.ok) assert.equal(oversized.error.code, 'MESSAGE_TOO_LARGE');
}

function testFenValidation(): void {
  assertValid({ type: 'position', fen: DEFAULT_START_FEN, moves: [] });
  assertInvalid({ type: 'position', fen: '8/8/8/8/8/8/8/8 w - - 0', moves: [] }, 'INVALID_FEN');
  assertInvalid({ type: 'position', fen: '8/8/8/8/8/8/8/8 x - - 0 1', moves: [] }, 'INVALID_FEN');
  assertInvalid({ type: 'position', fen: `${DEFAULT_START_FEN}\n`, moves: [] }, 'INVALID_FEN');
  assertInvalid({ type: 'position', fen: `${DEFAULT_START_FEN} ${'x'.repeat(300)}`, moves: [] }, 'INVALID_FEN');
}

function testMoveValidation(): void {
  assertValid(opponentSearch({ moves: ['e2e4', 'e7e8q'] }));
  assertInvalid(opponentSearch({ moves: ['i2e4'] }), 'INVALID_MOVE');
  assertInvalid(opponentSearch({ moves: ['e7e8x'] }), 'INVALID_MOVE');
  assertInvalid(opponentSearch({ moves: [42] }), 'INVALID_MOVE');
  assertInvalid(opponentSearch({ moves: Array.from({ length: 513 }, () => 'e2e4') }), 'INVALID_MOVE');
  assertInvalid(opponentSearch({ moves: ['e2e4\nstop'] }), 'INVALID_MOVE');
}

function testRequestIdValidation(): void {
  assertInvalid(opponentSearch({ requestId: undefined }), 'INVALID_MESSAGE');
  assertInvalid(analysisSearch({ requestId: undefined }), 'INVALID_MESSAGE');
  assertValid(opponentSearch({ requestId: 7 }));
  assertValid(analysisSearch({ requestId: 8, depth: 1, multiPv: 1 }));
  assertValid({ type: 'stop', requestId: 9 });
  assertInvalid(opponentSearch({ requestId: 0 }), 'INVALID_MESSAGE');
  assertInvalid(opponentSearch({ requestId: -1 }), 'INVALID_MESSAGE');
  assertInvalid(opponentSearch({ requestId: 1.5 }), 'INVALID_MESSAGE');
  assertInvalid(opponentSearch({ requestId: '1' }), 'INVALID_MESSAGE');
  assertInvalid(opponentSearch({ requestId: Number.MAX_SAFE_INTEGER + 1 }), 'INVALID_MESSAGE');
}

function testResultAcknowledgementValidation(): void {
  const key = `sha256:${'0'.repeat(64)}`;
  assertValid({ type: 'resultAck', requestId: 7, positionKey: key, applied: true, oldFen: DEFAULT_START_FEN, newFen: DEFAULT_START_FEN });
  assertValid({ type: 'resultAck', requestId: 7, positionKey: key, applied: false, oldFen: DEFAULT_START_FEN, failureReason: 'move_application_failed' });
  assertInvalid({ type: 'resultAck', requestId: 7, positionKey: '', applied: true, oldFen: DEFAULT_START_FEN }, 'INVALID_MESSAGE');
  assertInvalid({ type: 'resultAck', requestId: 7, positionKey: key, applied: 'yes', oldFen: DEFAULT_START_FEN }, 'INVALID_MESSAGE');
  assertInvalid({ type: 'resultAck', requestId: 7, positionKey: key, applied: true, oldFen: DEFAULT_START_FEN }, 'INVALID_MESSAGE');
}

function testNumericValidation(): void {
  assertValid({
    ...opponentSearch({ moves: ['e2e4'] }),
    wtime: 180000,
    btime: 180000,
    winc: 2000,
    binc: 2000,
    multiPv: 3,
  });
  assertValid(opponentSearch({ depth: 10 }));
  assertValid(opponentSearch({ movetime: 1000 }));
  assertValid(opponentSearch({ wtime: 180000, btime: 180000, winc: 0, binc: 0 }));
  assertInvalid(opponentSearch({ wtime: 180000, btime: 180000, depth: 10 }), 'INVALID_MESSAGE');
  assertInvalid(opponentSearch({ wtime: 180000, btime: 180000, movetime: 1000 }), 'INVALID_MESSAGE');
  assertInvalid(opponentSearch({ depth: 10, movetime: 1000 }), 'INVALID_MESSAGE');
  assertInvalid(opponentSearch({ wtime: 180000 }), 'INVALID_MESSAGE');
  assertInvalid(opponentSearch({ winc: 1000 }), 'INVALID_MESSAGE');

  assertInvalid(opponentSearch({ depth: -1 }), 'INVALID_NUMBER');
  assertInvalid(opponentSearch({ depth: 0 }), 'INVALID_NUMBER');
  assertInvalid(opponentSearch({ depth: 1.5 }), 'INVALID_NUMBER');
  assertInvalid(opponentSearch({ depth: 65 }), 'INVALID_NUMBER');

  const nanResult = validateClientMessage(opponentSearch({ depth: NaN }));
  assert.equal(nanResult.ok, false);
  if (!nanResult.ok) assert.equal(nanResult.error.code, 'INVALID_NUMBER');

  const infinityResult = validateClientMessage(opponentSearch({ wtime: Infinity, btime: 1000 }));
  assert.equal(infinityResult.ok, false);
  if (!infinityResult.ok) assert.equal(infinityResult.error.code, 'INVALID_NUMBER');
}

function testDifficultyAndPurposeValidation(): void {
  assertValid(opponentSearch({ difficulty: 'blitz' }));
  assertValid(opponentSearch({ difficulty: 'standard' }));
  assertValid(opponentSearch({ difficulty: 'deep' }));
  assertInvalid(opponentSearch({ difficulty: undefined }), 'INVALID_MESSAGE');
  assertInvalid(opponentSearch({ difficulty: 'easy' }), 'INVALID_MESSAGE');
  assertInvalid(opponentSearch({ purpose: 'analysis' }), 'INVALID_MESSAGE');
  assertValid(analysisSearch({ purpose: 'analysis' }));
  assertValid(analysisSearch({ purpose: 'training-root-review' }));
  assertValid(analysisSearch({ purpose: 'training-result-review' }));
  assertValid(analysisSearch({ purpose: 'training-hint' }));
  assertInvalid(analysisSearch({ purpose: 'opponent' }), 'INVALID_MESSAGE');
  assertInvalid(analysisSearch({ purpose: 'review' }), 'INVALID_MESSAGE');
  assertInvalid(analysisSearch({ difficulty: 'blitz' }), 'INVALID_MESSAGE');
}

function testOptionValidation(): void {
  assertValid({ type: 'setoption', name: 'OwnBook', value: true });
  assertInvalid({ type: 'setoption', name: 'Hash', value: 32 }, 'INVALID_OPTION');
  assertInvalid({ type: 'setoption', name: 'Threads', value: 4 }, 'INVALID_OPTION');
  assertInvalid({ type: 'setoption', name: 'Hash', value: 0 }, 'INVALID_OPTION');
  assertInvalid({ type: 'setoption', name: 'OwnBook', value: 'true\n' }, 'INVALID_OPTION');
  assertInvalid({ type: 'setoption', name: 'OwnBook\n', value: true }, 'INVALID_OPTION');
}

function testUciBuilders(): void {
  assert.equal(
    buildPositionCommand(DEFAULT_START_FEN, ['e2e4']),
    'position startpos moves e2e4',
  );
  assert.equal(
    buildPositionCommand('8/8/8/8/8/8/8/K6k w - - 0 1', []),
    'position fen 8/8/8/8/8/8/8/K6k w - - 0 1',
  );
  assert.equal(
    buildGoCommand({ mode: 'clock', wtime: 180000, btime: 180000, winc: 2000, binc: 2000 }),
    'go wtime 180000 btime 180000 winc 2000 binc 2000',
  );
  assert.equal(
    buildGoCommand({ mode: 'clock', wtime: 180000, btime: 180000, winc: 0, binc: 0, movestogo: 20 }, { ponder: true }),
    'go ponder wtime 180000 btime 180000 winc 0 binc 0 movestogo 20',
  );
  assert.equal(
    buildGoCommand({ mode: 'depth', depth: 10 }),
    'go depth 10',
  );
  assert.equal(
    buildGoCommand({ mode: 'movetime', movetimeMs: 1000 }),
    'go movetime 1000',
  );
  assert.equal(buildSetOptionCommand('OwnBook', false), 'setoption name OwnBook value false');
}

async function testInvalidInputDoesNotWriteToEngine(): Promise<void> {
  const engine = new RecordingEngineProcess();
  const spawnOptions: SpawnOptions[] = [];
  const pool = new EnginePoolManager({
    maxConcurrent: 1,
    enginePath: process.execPath,
    idleTimeoutMs: 30_000,
    sessionMaxMs: 30_000,
    spawnEngineProcess: (_enginePath, _args, options) => {
      spawnOptions.push(options ?? {});
      return engine.asChildProcess();
    },
  });
  const socket = new MockSocket();

  pool.handleConnection(socket.asWebSocket(), 'session');
  await waitForMessage(socket, 'ready');
  assert.equal(spawnOptions[0].cwd, path.dirname(process.execPath));
  engine.writes.length = 0;

  socket.emitRawMessage(JSON.stringify({ type: 'setoption', name: 'Hash', value: 8 }));
  assert.equal(socket.sent.at(-1)?.code, 'INVALID_OPTION');
  assert.deepEqual(engine.writes, []);
  socket.sent.length = 0;

  socket.emitRawMessage('{bad');
  await waitForMessage(socket, 'error');
  assert.equal(socket.sent[socket.sent.length - 1].code, 'INVALID_JSON');
  assert.deepEqual(engine.writes, []);

  socket.emitRawMessage(JSON.stringify({ type: 'position', fen: `${DEFAULT_START_FEN}\n`, moves: [] }));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(socket.sent[socket.sent.length - 1].code, 'INVALID_FEN');
  assert.deepEqual(engine.writes, []);

  socket.emitRawMessage(JSON.stringify({ type: 'position', fen: DEFAULT_START_FEN, moves: ['a1a8'] }));
  assert.equal(socket.sent.at(-1)?.code, 'POSITION_MISMATCH');
  assert.deepEqual(engine.writes, []);

  socket.emitRawMessage(JSON.stringify({ type: 'position', fen: DEFAULT_START_FEN, moves: ['e2e4'] }));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(engine.writes, ['position startpos moves e2e4']);

  engine.writes.length = 0;
  socket.emitRawMessage(JSON.stringify(opponentSearch({ requestId: 1, moves: ['bad'] })));
  socket.emitRawMessage(JSON.stringify(opponentSearch({ requestId: 2, moves: ['e2e4'], difficulty: 'deep', multiPv: 1 })));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(engine.writes, [
    'setoption name MultiPV value 1',
    'setoption name OwnBook value true',
    'setoption name BookSelection value best',
    'position startpos moves e2e4',
    'go depth 8',
  ]);

  socket.close();
}

async function testInfoCarriesRequestId(): Promise<void> {
  const { engine, socket } = await createManualSession('analysis');

  socket.emitRawMessage(JSON.stringify(analysisSearch({ requestId: 10, depth: 2, multiPv: 1 })));
  engine.emitInfo();
  engine.emitInfo('info depth 2 score cp 20 nodes 2 time 2 pv d2d4');

  const infos = messagesOfType(socket, 'info');
  assert.equal(infos.length, 2);
  assert.equal(infos[0].requestId, 10);
  assert.equal(infos[1].requestId, 10);
  assert.deepEqual(infos[1].requestedLimit, { mode: 'depth', depth: 2 });

  socket.close();
}

async function testDepthLimitedSearchSuppressesNominalDepthViolation(): Promise<void> {
  const { engine, socket } = await createManualSession('analysis');

  socket.emitRawMessage(JSON.stringify(analysisSearch({ requestId: 11, depth: 2, multiPv: 1 })));
  await flushEvents();
  engine.emitInfo('info depth 3 seldepth 8 score cp 20 nodes 2 time 2 pv d2d4');
  engine.emitInfo('info depth 2 seldepth 8 score cp 20 nodes 2 time 2 pv d2d4');
  await flushEvents();

  const infos = messagesOfType(socket, 'info');
  assert.equal(infos.length, 1);
  assert.equal(infos[0].depth, 2);
  assert.equal(infos[0].selectiveDepth, 8);

  socket.close();
}

async function testBookBestMoveCarriesExplicitMetadata(): Promise<void> {
  const { engine, socket } = await createManualSession('training');

  socket.emitRawMessage(JSON.stringify(opponentSearch({ requestId: 12, difficulty: 'standard' })));
  await flushEvents();
  engine.emitInfo('info string book move e2e4 candidates 3 weight 42');
  engine.emitBestMove('bestmove e2e4');
  await flushEvents();

  const infos = messagesOfType(socket, 'info');
  const bestMoves = messagesOfType(socket, 'bestmove');
  assert.equal(infos.length, 0);
  assert.equal(bestMoves.length, 1);
  assert.equal(bestMoves[0].requestId, 12);
  assert.equal(bestMoves[0].move, 'e2e4');
  assert.equal(bestMoves[0].source, 'book');
  assert.deepEqual(bestMoves[0].book, { candidateCount: 3, selectedWeight: 42 });

  socket.close();
}

async function testStopSwallowsTrailingBestMove(): Promise<void> {
  const { engine, socket } = await createManualSession('analysis');

  socket.emitRawMessage(JSON.stringify(analysisSearch({ requestId: 1, depth: 2, multiPv: 1 })));
  engine.emitInfo();
  socket.emitRawMessage(JSON.stringify({ type: 'stop', requestId: 1 }));
  engine.emitBestMove('bestmove e2e4');
  await flushEvents();

  assert.equal(messagesOfType(socket, 'info').length, 1);
  assert.equal(messagesOfType(socket, 'bestmove').length, 0);

  socket.close();
}

async function testNewerSearchSupersedesOlderSearch(): Promise<void> {
  const { engine, socket } = await createManualSession('analysis');

  socket.emitRawMessage(JSON.stringify(analysisSearch({ requestId: 1, depth: 2, multiPv: 1 })));
  socket.emitRawMessage(JSON.stringify(analysisSearch({ requestId: 2, moves: ['e2e4'], depth: 2, multiPv: 1 })));

  engine.emitInfo('info depth 1 score cp 11 nodes 1 time 1 pv e2e4');
  engine.emitBestMove('bestmove e2e4');
  await flushEvents();
  engine.emitInfo('info depth 1 score cp 22 nodes 1 time 1 pv e7e5');
  engine.emitBestMove('bestmove e7e5');
  await flushEvents();

  const infos = messagesOfType(socket, 'info');
  const bestMoves = messagesOfType(socket, 'bestmove');
  assert.equal(infos.length, 1);
  assert.equal(infos[0].requestId, 2);
  assert.equal(bestMoves.length, 1);
  assert.equal(bestMoves[0].requestId, 2);
  assert.equal(bestMoves[0].move, 'e7e5');

  socket.close();
}

async function testTerminalBestMoveCarriesClassification(): Promise<void> {
  const checkmate = await createManualSession('analysis');
  checkmate.socket.emitRawMessage(JSON.stringify(analysisSearch({
    requestId: 90,
    fen: '7k/6Q1/7K/8/8/8/8/8 b - - 0 1',
    depth: 2,
    multiPv: 1,
  })));
  checkmate.engine.emitBestMove('bestmove 0000');
  await flushEvents();
  const checkmateBest = messagesOfType(checkmate.socket, 'bestmove')[0];
  assert.equal(checkmateBest.requestId, 90);
  assert.equal(checkmateBest.move, null);
  assert.deepEqual(checkmateBest.terminal, { reason: 'checkmate', winner: 'white' });
  checkmate.socket.close();

  const stalemate = await createManualSession('analysis');
  stalemate.socket.emitRawMessage(JSON.stringify(analysisSearch({
    requestId: 91,
    fen: '8/8/8/8/8/5kq1/8/7K w - - 0 1',
    depth: 2,
    multiPv: 1,
  })));
  stalemate.engine.emitBestMove('bestmove 0000');
  await flushEvents();
  const stalemateBest = messagesOfType(stalemate.socket, 'bestmove')[0];
  assert.equal(stalemateBest.move, null);
  assert.deepEqual(stalemateBest.terminal, { reason: 'stalemate' });
  stalemate.socket.close();

  const draw = await createManualSession('analysis');
  draw.socket.emitRawMessage(JSON.stringify(analysisSearch({
    requestId: 92,
    fen: '8/8/8/8/8/8/8/K6k w - - 0 1',
    depth: 2,
    multiPv: 1,
  })));
  draw.engine.emitBestMove('bestmove 0000');
  await flushEvents();
  const drawBest = messagesOfType(draw.socket, 'bestmove')[0];
  assert.equal(drawBest.move, null);
  assert.deepEqual(drawBest.terminal, { reason: 'draw' });
  draw.socket.close();
}

async function testTerminalBestMoveClearsSearchAndLaterRequestWorks(): Promise<void> {
  const { engine, socket } = await createManualSession('analysis');

  socket.emitRawMessage(JSON.stringify(analysisSearch({
    requestId: 93,
    fen: '8/8/8/8/8/5kq1/8/7K w - - 0 1',
    depth: 2,
    multiPv: 1,
  })));
  engine.emitBestMove('bestmove 0000');
  await flushEvents();

  socket.emitRawMessage(JSON.stringify(analysisSearch({ requestId: 94, depth: 2, multiPv: 1 })));
  engine.emitBestMove('bestmove e2e4');
  await flushEvents();

  const bestMoves = messagesOfType(socket, 'bestmove');
  assert.equal(bestMoves.length, 2);
  assert.equal(bestMoves[0].requestId, 93);
  assert.equal(bestMoves[0].move, null);
  assert.equal(bestMoves[1].requestId, 94);
  assert.equal(bestMoves[1].move, 'e2e4');
  assert.equal(bestMoves.some(message => message.move === '0000'), false);

  socket.close();
}

async function testStaleTerminalBestMoveIsSwallowed(): Promise<void> {
  const { engine, socket } = await createManualSession('analysis');

  socket.emitRawMessage(JSON.stringify(analysisSearch({ requestId: 95, depth: 2, multiPv: 1 })));
  socket.emitRawMessage(JSON.stringify(analysisSearch({ requestId: 96, moves: ['e2e4'], depth: 2, multiPv: 1 })));
  engine.emitBestMove('bestmove 0000');
  await flushEvents();
  engine.emitBestMove('bestmove e7e5');
  await flushEvents();

  const bestMoves = messagesOfType(socket, 'bestmove');
  assert.equal(bestMoves.length, 1);
  assert.equal(bestMoves[0].requestId, 96);
  assert.equal(bestMoves[0].move, 'e7e5');

  socket.close();
}

async function testNewGameSwallowsOldBestMove(): Promise<void> {
  const { engine, socket } = await createManualSession('analysis');

  socket.emitRawMessage(JSON.stringify(analysisSearch({ requestId: 1, depth: 2, multiPv: 1 })));
  socket.emitRawMessage(JSON.stringify({ type: 'newgame' }));
  engine.emitBestMove('bestmove e2e4');
  await flushEvents();

  assert.equal(messagesOfType(socket, 'bestmove').length, 0);
  assert.ok(engine.writes.includes('ucinewgame'));
  assert.ok(engine.writes.includes('isready'));

  socket.close();
}

async function testReleaseSessionIgnoresProcessOutput(): Promise<void> {
  const { engine, socket } = await createManualSession('analysis');

  socket.emitRawMessage(JSON.stringify(analysisSearch({ requestId: 1, depth: 2, multiPv: 1 })));
  socket.emitRawMessage(JSON.stringify({ type: 'releaseSession' }));
  const sentBeforeOutput = socket.sent.length;
  engine.emitInfo();
  engine.emitBestMove('bestmove e2e4');
  await flushEvents();

  assert.equal(socket.sent.length, sentBeforeOutput);
}

async function testRapidAnalyzeReplacementUsesLatestRequest(): Promise<void> {
  const { engine, socket } = await createManualSession('analysis');

  socket.emitRawMessage(JSON.stringify(analysisSearch({ requestId: 1, depth: 2, multiPv: 1 })));
  socket.emitRawMessage(JSON.stringify(analysisSearch({ requestId: 2, moves: ['e2e4'], depth: 2, multiPv: 1 })));
  socket.emitRawMessage(JSON.stringify(analysisSearch({ requestId: 3, moves: ['d2d4'], depth: 2, multiPv: 1 })));

  engine.emitBestMove('bestmove e2e4');
  await flushEvents();
  engine.emitInfo('info depth 1 score cp 33 nodes 1 time 1 pv d7d5');
  engine.emitBestMove('bestmove d7d5');

  const infos = messagesOfType(socket, 'info');
  const bestMoves = messagesOfType(socket, 'bestmove');
  assert.equal(infos.length, 1);
  assert.equal(infos[0].requestId, 3);
  assert.equal(bestMoves.length, 1);
  assert.equal(bestMoves[0].requestId, 3);

  socket.close();
}

async function testSetOptionUsesActiveSessionBeforeSearch(): Promise<void> {
  const { engine, socket } = await createManualSession('analysis');

  socket.emitRawMessage(JSON.stringify({ type: 'setoption', name: 'OwnBook', value: false }));
  socket.emitRawMessage(JSON.stringify(analysisSearch({ requestId: 20, depth: 2, multiPv: 1 })));
  await flushEvents();

  assert.deepEqual(engine.writes.slice(0, 6), [
    'setoption name OwnBook value false',
    'setoption name MultiPV value 1',
    'setoption name OwnBook value false',
    'setoption name BookSelection value best',
    'position startpos',
    'go depth 2',
  ]);

  engine.emitInfo('info depth 1 score cp 20 nodes 1 time 1 pv e2e4');
  engine.emitBestMove('bestmove e2e4');
  await flushEvents();
  assert.equal(messagesOfType(socket, 'bestmove')[0].requestId, 20);

  socket.close();
}

async function testSetOptionDoesNotLeakAcrossClients(): Promise<void> {
  const firstEngine = new ManualEngineProcess();
  const secondEngine = new ManualEngineProcess();
  const engines = [firstEngine, secondEngine];
  let spawnIndex = 0;
  const pool = new EnginePoolManager({
    maxConcurrent: 2,
    enginePath: process.execPath,
    idleTimeoutMs: 30_000,
    sessionMaxMs: 30_000,
    spawnEngineProcess: () => {
      const engine = engines[spawnIndex];
      spawnIndex += 1;
      if (!engine) throw new Error('unexpected engine spawn');
      return engine.asChildProcess();
    },
  });
  const firstSocket = new MockSocket();
  const secondSocket = new MockSocket();

  pool.handleConnection(firstSocket.asWebSocket(), 'first', 'analysis');
  pool.handleConnection(secondSocket.asWebSocket(), 'second');
  await waitForMessage(firstSocket, 'ready');
  await waitForMessage(secondSocket, 'ready');
  firstEngine.writes.length = 0;
  secondEngine.writes.length = 0;

  firstSocket.emitRawMessage(JSON.stringify({ type: 'setoption', name: 'OwnBook', value: false }));
  secondSocket.emitRawMessage(JSON.stringify({ type: 'setoption', name: 'OwnBook', value: true }));
  firstSocket.emitRawMessage(JSON.stringify(analysisSearch({ requestId: 40, depth: 2, multiPv: 1 })));
  await flushEvents();

  assert.ok(firstEngine.writes.includes('setoption name OwnBook value false'));
  assert.ok(firstEngine.writes.includes('go depth 2'));
  assert.equal(firstEngine.writes.includes('setoption name OwnBook value true'), false);
  assert.deepEqual(secondEngine.writes, ['setoption name OwnBook value true']);

  firstSocket.close();
  secondSocket.close();
}

async function testSetOptionQueuesBehindActiveSearch(): Promise<void> {
  const { engine, socket } = await createManualSession('analysis');

  socket.emitRawMessage(JSON.stringify(analysisSearch({ requestId: 30, depth: 3, multiPv: 1 })));
  socket.emitRawMessage(JSON.stringify({ type: 'setoption', name: 'OwnBook', value: false }));
  await flushEvents();

  assert.ok(engine.writes.includes('stop'));
  const ownBookWritesBeforeAck = engine.writes.filter(line => line === 'setoption name OwnBook value false');
  assert.equal(ownBookWritesBeforeAck.length, 1);

  engine.emitBestMove('bestmove e2e4');
  await flushEvents();

  assert.ok(engine.writes.includes('setoption name OwnBook value false'));
  const ownBookWritesAfterAck = engine.writes.filter(line => line === 'setoption name OwnBook value false');
  assert.equal(ownBookWritesAfterAck.length, 2);
  assert.equal(messagesOfType(socket, 'bestmove').length, 0);

  socket.emitRawMessage(JSON.stringify(analysisSearch({ requestId: 31, depth: 2, multiPv: 1 })));
  engine.emitBestMove('bestmove d2d4');
  await flushEvents();

  assert.equal(messagesOfType(socket, 'bestmove')[0].requestId, 31);
  socket.close();
}

async function testNewGameDoesNotResetOwnBookOption(): Promise<void> {
  const { engine, socket } = await createManualSession();

  socket.emitRawMessage(JSON.stringify({ type: 'setoption', name: 'OwnBook', value: false }));
  socket.emitRawMessage(JSON.stringify({ type: 'newgame' }));
  await flushEvents();

  const ownBookWrites = engine.writes.filter(line => line.startsWith('setoption name OwnBook'));
  assert.deepEqual(ownBookWrites, ['setoption name OwnBook value false']);
  assert.ok(engine.writes.includes('ucinewgame'));

  socket.close();
}

async function testDifficultyProfilesGenerateDistinctOpponentCommands(): Promise<void> {
  const blitz = await createManualSession('training');
  blitz.socket.emitRawMessage(JSON.stringify(opponentSearch({ requestId: 50, difficulty: 'blitz', multiPv: 3 })));
  await flushEvents();
  assert.deepEqual(blitz.engine.writes.slice(0, 5), [
    'setoption name MultiPV value 1',
    'setoption name OwnBook value true',
    'setoption name BookSelection value weighted',
    'position startpos',
    'go movetime 1000',
  ]);
  blitz.socket.close();

  const standard = await createManualSession('training');
  standard.socket.emitRawMessage(JSON.stringify(opponentSearch({ requestId: 51, difficulty: 'standard', multiPv: 3 })));
  await flushEvents();
  assert.deepEqual(standard.engine.writes.slice(0, 6), [
    'setoption name MultiPV value 1',
    'setoption name OwnBook value true',
    'setoption name BookSelection value top-n-weighted',
    'setoption name BookSelectionTopN value 4',
    'position startpos',
    'go movetime 3000',
  ]);
  standard.socket.close();

  const deep = await createManualSession('training');
  deep.socket.emitRawMessage(JSON.stringify(opponentSearch({ requestId: 52, difficulty: 'deep', multiPv: 3 })));
  await flushEvents();
  assert.deepEqual(deep.engine.writes.slice(0, 5), [
    'setoption name MultiPV value 1',
    'setoption name OwnBook value true',
    'setoption name BookSelection value best',
    'position startpos',
    'go depth 8',
  ]);
  deep.socket.close();
}

async function testReviewAndAnalysisProfilesGenerateStableCommands(): Promise<void> {
  const { engine, socket } = await createManualSession('training');

  socket.emitRawMessage(JSON.stringify(analysisSearch({
    requestId: 60,
    purpose: 'training-root-review',
    depth: 11,
    multiPv: 3,
  })));
  await flushEvents();
  assert.deepEqual(engine.writes.slice(0, 5), [
    'setoption name MultiPV value 3',
    'setoption name OwnBook value false',
    'setoption name BookSelection value best',
    'position startpos',
    'go depth 11',
  ]);

  engine.emitBestMove('bestmove e2e4');
  await flushEvents();
  engine.writes.length = 0;

  socket.emitRawMessage(JSON.stringify(analysisSearch({
    requestId: 61,
    purpose: 'training-result-review',
    depth: 11,
    multiPv: 3,
    moves: ['e2e4'],
  })));
  await flushEvents();
  assert.deepEqual(engine.writes.slice(0, 5), [
    'setoption name MultiPV value 3',
    'setoption name OwnBook value false',
    'setoption name BookSelection value best',
    'position startpos moves e2e4',
    'go depth 11',
  ]);

  engine.emitBestMove('bestmove e7e5');
  await flushEvents();
  engine.writes.length = 0;

  const analysis = await createManualSession('analysis');
  analysis.socket.emitRawMessage(JSON.stringify(analysisSearch({
    requestId: 62,
    purpose: 'analysis',
    depth: 7,
    multiPv: 2,
  })));
  await flushEvents();
  assert.deepEqual(analysis.engine.writes.slice(0, 5), [
    'setoption name MultiPV value 2',
    'setoption name OwnBook value false',
    'setoption name BookSelection value best',
    'position startpos',
    'go depth 7',
  ]);

  analysis.engine.emitBestMove('bestmove d2d4');
  await flushEvents();
  analysis.socket.close();

  socket.emitRawMessage(JSON.stringify(analysisSearch({
    requestId: 63,
    purpose: 'training-hint',
    depth: 11,
    multiPv: 1,
  })));
  await flushEvents();
  assert.deepEqual(engine.writes.slice(0, 5), [
    'setoption name MultiPV value 1',
    'setoption name OwnBook value false',
    'setoption name BookSelection value best',
    'position startpos',
    'go depth 11',
  ]);

  socket.close();
}

async function testResolvedSearchLimitObjectDrivesCommands(): Promise<void> {
  const { engine, socket } = await createManualSession('training');

  socket.emitRawMessage(JSON.stringify(opponentSearch({
    requestId: 64,
    difficulty: 'standard',
    multiPv: 3,
    searchLimit: { mode: 'depth', depth: 4 },
  })));
  await flushEvents();

  assert.deepEqual(engine.writes.slice(0, 5), [
    'setoption name MultiPV value 3',
    'setoption name OwnBook value true',
    'setoption name BookSelection value top-n-weighted',
    'setoption name BookSelectionTopN value 4',
    'position startpos',
  ]);
  assert.equal(engine.writes[5], 'go depth 4');
  assert.deepEqual(messagesOfType(socket, 'search-started')[0].requestedLimit, { mode: 'depth', depth: 4 });

  socket.close();
}

async function testClockBasedOpponentKeepsClockCommand(): Promise<void> {
  const { engine, socket } = await createManualSession('training');

  socket.emitRawMessage(JSON.stringify(opponentSearch({
    requestId: 70,
    difficulty: 'blitz',
    wtime: 180000,
    btime: 180000,
    winc: 2000,
    binc: 2000,
    multiPv: 3,
  })));
  await flushEvents();

  assert.deepEqual(engine.writes.slice(0, 5), [
    'setoption name MultiPV value 3',
    'setoption name OwnBook value true',
    'setoption name BookSelection value weighted',
    'position startpos',
    'go wtime 180000 btime 180000 winc 2000 binc 2000',
  ]);

  socket.close();
}

async function testPonderStartsFromPredictedReplyWithClockContext(): Promise<void> {
  const { engine, socket } = await createManualSession();

  socket.emitRawMessage(JSON.stringify(fairPonderSearch({
    requestId: 100,
    difficulty: 'blitz',
    wtime: 120000,
    btime: 118000,
    winc: 1000,
    binc: 1000,
    multiPv: 1,
  })));
  await flushEvents();
  engine.emitBestMove('bestmove d2d4 ponder g8f6');
  await flushEvents();

  assert.ok(engine.writes.includes('position startpos moves d2d4 g8f6'));
  assert.ok(engine.writes.includes('go ponder wtime 120000 btime 118000 winc 1000 binc 1000'));
  assert.equal(engine.writes.includes('position startpos moves d2d4'), false);
  assert.equal(engine.writes.includes('go ponder'), false);

  socket.close();
}

async function testPonderHitUsesPonderhitAndRequestOwnership(): Promise<void> {
  const { engine, socket } = await createManualSession();

  socket.emitRawMessage(JSON.stringify(fairPonderSearch({
    requestId: 101,
    difficulty: 'deep',
    wtime: 60000,
    btime: 60000,
    winc: 0,
    binc: 0,
  })));
  await flushEvents();
  engine.emitBestMove('bestmove d2d4 ponder g8f6');
  await flushEvents();
  acknowledgeAppliedMove(socket, messagesOfType(socket, 'bestmove')[0]);
  await flushEvents();

  engine.writes.length = 0;
  socket.sent.length = 0;
  socket.emitRawMessage(JSON.stringify(fairPonderSearch({
    requestId: 102,
    difficulty: 'deep',
    fen: DEFAULT_START_FEN,
    moves: ['d2d4', 'g8f6'],
    wtime: 59000,
    btime: 60000,
    winc: 0,
    binc: 0,
  })));
  await flushEvents();

  assert.deepEqual(engine.writes, ['ponderhit']);
  const writesAtHit = [...engine.writes];

  engine.emitInfo('info depth 9 score cp 44 nodes 10 time 20 pv g1f3');
  engine.emitBestMove('bestmove g1f3 ponder b8c6');
  await flushEvents();

  const infos = messagesOfType(socket, 'info');
  const bestMoves = messagesOfType(socket, 'bestmove');
  assert.deepEqual(infos, []);
  assert.equal(messagesOfType(socket, 'search-started')[0].requestId, 102);
  assert.equal(bestMoves[0].ponder, undefined);
  assert.equal(bestMoves.length, 1);
  assert.equal(bestMoves[0].requestId, 102);
  assert.equal(bestMoves[0].move, 'g1f3');
  assert.equal(writesAtHit.includes('stop'), false);
  assert.equal(writesAtHit.some(line => line.startsWith('position ')), false);
  assert.equal(writesAtHit.some(line => line.startsWith('go ')), false);

  socket.close();
}

async function testPonderMissStopsSwallowsAndStartsFreshWithoutDuplication(): Promise<void> {
  const { engine, socket } = await createManualSession();

  socket.emitRawMessage(JSON.stringify(fairPonderSearch({
    requestId: 103,
    difficulty: 'deep',
    wtime: 60000,
    btime: 60000,
    winc: 0,
    binc: 0,
  })));
  await flushEvents();
  engine.emitBestMove('bestmove d2d4 ponder g8f6');
  await flushEvents();
  acknowledgeAppliedMove(socket, messagesOfType(socket, 'bestmove')[0]);
  await flushEvents();

  engine.writes.length = 0;
  socket.sent.length = 0;
  socket.emitRawMessage(JSON.stringify(fairPonderSearch({
    requestId: 104,
    difficulty: 'deep',
    fen: DEFAULT_START_FEN,
    moves: ['d2d4', 'e7e6'],
    wtime: 59000,
    btime: 60000,
    winc: 0,
    binc: 0,
  })));
  await flushEvents();

  assert.deepEqual(engine.writes, ['stop']);

  engine.emitBestMove('bestmove c1f4 ponder g8f6');
  await flushEvents();

  assert.equal(messagesOfType(socket, 'bestmove').length, 0);
  assert.ok(engine.writes.includes('position startpos moves d2d4 e7e6'));
  assert.equal(engine.writes.filter(line => line.startsWith('go ')).length, 1);

  engine.emitBestMove('bestmove c1f4 ponder g8f6');
  await flushEvents();
  assert.equal(messagesOfType(socket, 'bestmove')[0].requestId, 104);

  socket.close();
}

async function testPonderTimingProfiles(): Promise<void> {
  const blitz = await createManualSession();
  blitz.socket.emitRawMessage(JSON.stringify(fairPonderSearch({ requestId: 105, difficulty: 'blitz' })));
  await flushEvents();
  blitz.engine.emitBestMove('bestmove d2d4 ponder g8f6');
  await flushEvents();
  assert.ok(blitz.engine.writes.includes('go ponder movetime 1000'));
  blitz.socket.close();

  const deep = await createManualSession();
  deep.socket.emitRawMessage(JSON.stringify(fairPonderSearch({ requestId: 106, difficulty: 'deep' })));
  await flushEvents();
  deep.engine.emitBestMove('bestmove d2d4 ponder g8f6');
  await flushEvents();
  assert.ok(deep.engine.writes.includes('go ponder depth 8'));
  deep.socket.close();

  const clocked = await createManualSession();
  clocked.socket.emitRawMessage(JSON.stringify(fairPonderSearch({
    requestId: 107,
    difficulty: 'standard',
    wtime: 90000,
    btime: 88000,
    winc: 2000,
    binc: 2000,
  })));
  await flushEvents();
  clocked.engine.emitBestMove('bestmove d2d4 ponder g8f6');
  await flushEvents();
  assert.ok(clocked.engine.writes.includes('go ponder wtime 90000 btime 88000 winc 2000 binc 2000'));
  clocked.socket.close();
}

async function testInvalidIllegalAndUngatedPonderAreIgnored(): Promise<void> {
  const invalid = await createManualSession();
  invalid.socket.emitRawMessage(JSON.stringify(fairPonderSearch({ requestId: 108, difficulty: 'deep' })));
  await flushEvents();
  invalid.engine.emitBestMove('bestmove d2d4 ponder notauci');
  await flushEvents();
  assert.equal(messagesOfType(invalid.socket, 'bestmove')[0].ponder, undefined);
  assert.equal(invalid.engine.writes.some(line => line.startsWith('go ponder')), false);
  invalid.socket.close();

  const illegal = await createManualSession();
  illegal.socket.emitRawMessage(JSON.stringify(fairPonderSearch({ requestId: 109, difficulty: 'deep' })));
  await flushEvents();
  illegal.engine.emitBestMove('bestmove d2d4 ponder d2d4');
  await flushEvents();
  assert.equal(messagesOfType(illegal.socket, 'bestmove')[0].ponder, undefined);
  assert.equal(illegal.engine.writes.some(line => line.startsWith('go ponder')), false);
  illegal.socket.close();

  const trainingLike = await createManualSession();
  trainingLike.socket.emitRawMessage(JSON.stringify(opponentSearch({ requestId: 110, difficulty: 'deep' })));
  await flushEvents();
  trainingLike.engine.emitBestMove('bestmove d2d4 ponder g8f6');
  await flushEvents();
  assert.equal(trainingLike.engine.writes.some(line => line.startsWith('go ponder')), false);
  trainingLike.socket.close();

  const analysis = await createManualSession('training');
  analysis.socket.emitRawMessage(JSON.stringify(analysisSearch({ requestId: 111, purpose: 'training-hint', depth: 8, multiPv: 1 })));
  await flushEvents();
  analysis.engine.emitBestMove('bestmove d2d4 ponder g8f6');
  await flushEvents();
  assert.equal(analysis.engine.writes.some(line => line.startsWith('go ponder')), false);
  analysis.socket.close();
}

async function testPonderCancellationControlOperations(): Promise<void> {
  const reset = await createManualSession();
  reset.socket.emitRawMessage(JSON.stringify(fairPonderSearch({ requestId: 112, difficulty: 'deep' })));
  await flushEvents();
  reset.engine.emitBestMove('bestmove d2d4 ponder g8f6');
  await flushEvents();
  reset.engine.writes.length = 0;
  reset.socket.emitRawMessage(JSON.stringify({ type: 'newgame' }));
  await flushEvents();
  assert.deepEqual(reset.engine.writes, ['stop']);
  reset.engine.emitBestMove('bestmove c1f4 ponder e7e6');
  await flushEvents();
  assert.ok(reset.engine.writes.includes('ucinewgame'));
  assert.equal(messagesOfType(reset.socket, 'bestmove').length, 1);
  reset.socket.close();

  const option = await createManualSession();
  option.socket.emitRawMessage(JSON.stringify(fairPonderSearch({ requestId: 113, difficulty: 'deep' })));
  await flushEvents();
  option.engine.emitBestMove('bestmove d2d4 ponder g8f6');
  await flushEvents();
  option.engine.writes.length = 0;
  option.socket.emitRawMessage(JSON.stringify({ type: 'setoption', name: 'OwnBook', value: false }));
  await flushEvents();
  assert.deepEqual(option.engine.writes, ['stop']);
  option.engine.emitBestMove('bestmove c1f4 ponder e7e6');
  await flushEvents();
  assert.ok(option.engine.writes.includes('setoption name OwnBook value false'));
  option.socket.close();
}

async function testPonderSpecialMoveValidationAndMatching(): Promise<void> {
  const promotionFen = '4k3/6P1/8/8/8/8/8/4K3 b - - 0 1';
  const promotion = await createManualSession();
  promotion.socket.emitRawMessage(JSON.stringify(fairPonderSearch({
    requestId: 114,
    difficulty: 'deep',
    fen: promotionFen,
  })));
  await flushEvents();
  promotion.engine.emitBestMove('bestmove e8d7 ponder g7g8n');
  await flushEvents();
  assert.ok(promotion.engine.writes.includes('position fen 4k3/6P1/8/8/8/8/8/4K3 b - - 0 1 moves e8d7 g7g8n'));
  acknowledgeAppliedMove(promotion.socket, messagesOfType(promotion.socket, 'bestmove')[0]);
  await flushEvents();
  promotion.engine.writes.length = 0;
  promotion.socket.emitRawMessage(JSON.stringify(fairPonderSearch({
    requestId: 115,
    difficulty: 'deep',
    fen: promotionFen,
    moves: ['e8d7', 'g7g8q'],
  })));
  await flushEvents();
  assert.deepEqual(promotion.engine.writes, ['stop']);
  promotion.socket.close();

  const castlingFen = 'r3k2r/p7/8/8/8/8/8/R3K2R b KQkq - 0 1';
  const castling = await createManualSession();
  castling.socket.emitRawMessage(JSON.stringify(fairPonderSearch({
    requestId: 116,
    difficulty: 'deep',
    fen: castlingFen,
  })));
  await flushEvents();
  castling.engine.emitBestMove('bestmove a7a6 ponder e1g1');
  await flushEvents();
  assert.ok(castling.engine.writes.includes('position fen r3k2r/p7/8/8/8/8/8/R3K2R b KQkq - 0 1 moves a7a6 e1g1'));
  castling.socket.close();

  const enPassantFen = '4k3/3p4/8/4P3/8/8/8/4K3 b - - 0 1';
  const enPassant = await createManualSession();
  enPassant.socket.emitRawMessage(JSON.stringify(fairPonderSearch({
    requestId: 117,
    difficulty: 'deep',
    fen: enPassantFen,
  })));
  await flushEvents();
  enPassant.engine.emitBestMove('bestmove d7d5 ponder e5d6');
  await flushEvents();
  assert.ok(enPassant.engine.writes.includes('position fen 4k3/3p4/8/4P3/8/8/8/4K3 b - - 0 1 moves d7d5 e5d6'));
  enPassant.socket.close();
}

async function testDifficultyChangeAffectsNextSearchOnly(): Promise<void> {
  const { engine, socket } = await createManualSession();

  socket.emitRawMessage(JSON.stringify(opponentSearch({ requestId: 80, difficulty: 'blitz' })));
  socket.emitRawMessage(JSON.stringify(opponentSearch({ requestId: 81, difficulty: 'deep' })));
  await flushEvents();

  assert.ok(engine.writes.includes('go movetime 1000'));
  assert.ok(engine.writes.includes('stop'));
  assert.equal(engine.writes.includes('go depth 8'), false);

  engine.emitBestMove('bestmove e2e4');
  await flushEvents();

  assert.ok(engine.writes.includes('go depth 8'));
  assert.equal(messagesOfType(socket, 'bestmove').length, 0);

  engine.emitBestMove('bestmove d2d4');
  await flushEvents();
  assert.equal(messagesOfType(socket, 'bestmove')[0].requestId, 81);

  socket.close();
}

async function testSearchWatchdogRecoversHungEngine(): Promise<void> {
  const { engines, socket } = await createManualSessionFactory({
    searchWatchdogToleranceMs: 20,
    stopAckTimeoutMs: 20,
  });

  socket.emitRawMessage(JSON.stringify(opponentSearch({ requestId: 200, movetime: 1, multiPv: 1 })));
  await waitForMessage(socket, 'search-started');
  const error = await waitForMessage(socket, 'error');
  assert.equal(error.code, 'ENGINE_SEARCH_TIMEOUT');
  assert.equal(error.requestId, 200);

  const ready = await waitForMessage(socket, 'ready');
  assert.equal(ready.type, 'ready');
  assert.equal(engines.length, 2);
  assert.ok(engines[0].signalCode !== null || engines[0].exitCode !== null);

  socket.sent.length = 0;
  engines[1].writes.length = 0;
  socket.emitRawMessage(JSON.stringify(opponentSearch({ requestId: 201, movetime: 100, multiPv: 1 })));
  await waitForMessage(socket, 'search-started');
  engines[1].emitBestMove('bestmove e2e4');
  await flushEvents();
  assert.equal(messagesOfType(socket, 'bestmove')[0].requestId, 201);

  socket.close();
}

async function testSearchResultJustBeforeWatchdogClearsTimer(): Promise<void> {
  const { engines, socket } = await createManualSessionFactory({
    searchWatchdogToleranceMs: 50,
    stopAckTimeoutMs: 20,
  });

  socket.emitRawMessage(JSON.stringify(opponentSearch({ requestId: 202, movetime: 20, multiPv: 1 })));
  await waitForMessage(socket, 'search-started');
  engines[0].emitBestMove('bestmove e2e4');
  await flushEvents();
  acknowledgeAppliedMove(socket, messagesOfType(socket, 'bestmove')[0]);
  await flushEvents();
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.equal(messagesOfType(socket, 'bestmove')[0].requestId, 202);
  assert.equal(messagesOfType(socket, 'error').length, 0);
  assert.equal(engines.length, 1);

  socket.close();
}

async function testDuplicateBestMoveLineCompletesOnce(): Promise<void> {
  const { engine, socket } = await createManualSession();

  socket.emitRawMessage(JSON.stringify(opponentSearch({ requestId: 206, movetime: 100, multiPv: 1 })));
  await waitForMessage(socket, 'search-started');
  engine.emitBestMove('bestmove e2e4');
  engine.emitBestMove('bestmove e2e4');
  await flushEvents();

  const bestMoves = messagesOfType(socket, 'bestmove');
  assert.equal(bestMoves.length, 1);
  assert.equal(bestMoves[0].requestId, 206);

  socket.close();
}

async function testClockSearchLifecycleCarriesBackendTiming(): Promise<void> {
  const { engine, socket } = await createManualSession('training');

  socket.emitRawMessage(JSON.stringify(opponentSearch({
    requestId: 207,
    wtime: 60_000,
    btime: 60_000,
    winc: 0,
    binc: 0,
    multiPv: 1,
  })));
  const started = await waitForMessage(socket, 'search-started');
  assert.equal(typeof started.startedAt, 'number');
  assert.equal(typeof started.engineDeadlineAt, 'number');

  engine.emitBestMove('bestmove e2e4');
  await flushEvents();

  const bestMove = messagesOfType(socket, 'bestmove')[0];
  assert.equal(bestMove.requestId, 207);
  assert.equal(typeof bestMove.receivedAt, 'number');
  assert.equal(bestMove.engineDeadlineAt, started.engineDeadlineAt);

  socket.close();
}

async function testStopAckWatchdogRecoversUnresponsiveEngine(): Promise<void> {
  const { engines, socket } = await createManualSessionFactory({
    searchWatchdogToleranceMs: 5_000,
    stopAckTimeoutMs: 20,
  });

  socket.emitRawMessage(JSON.stringify(opponentSearch({ requestId: 203, movetime: 5000, multiPv: 1 })));
  await waitForMessage(socket, 'search-started');
  socket.emitRawMessage(JSON.stringify({ type: 'stop', requestId: 203 }));
  const error = await waitForMessage(socket, 'error');
  assert.equal(error.code, 'ENGINE_STOP_TIMEOUT');
  assert.equal(error.requestId, 203);
  await waitForMessage(socket, 'ready');
  assert.equal(engines.length, 2);

  engines[0].emitBestMove('bestmove e2e4');
  await flushEvents();
  assert.equal(messagesOfType(socket, 'bestmove').length, 0);

  socket.close();
}

async function testPonderMissStopWatchdogRecovers(): Promise<void> {
  const { engines, socket } = await createManualSessionFactory({
    searchWatchdogToleranceMs: 5_000,
    stopAckTimeoutMs: 20,
  });

  socket.emitRawMessage(JSON.stringify(fairPonderSearch({
    requestId: 204,
    difficulty: 'deep',
    wtime: 60000,
    btime: 60000,
    winc: 0,
    binc: 0,
  })));
  await waitForMessage(socket, 'search-started');
  engines[0].emitBestMove('bestmove d2d4 ponder g8f6');
  await flushEvents();
  acknowledgeAppliedMove(socket, messagesOfType(socket, 'bestmove')[0]);
  await flushEvents();
  socket.sent.length = 0;

  socket.emitRawMessage(JSON.stringify(fairPonderSearch({
    requestId: 205,
    difficulty: 'deep',
    fen: DEFAULT_START_FEN,
    moves: ['d2d4', 'e7e6'],
    wtime: 59000,
    btime: 60000,
    winc: 0,
    binc: 0,
  })));

  const error = await waitForMessage(socket, 'error');
  assert.equal(error.code, 'ENGINE_STOP_TIMEOUT');
  assert.equal(error.requestId, 204);
  await waitForMessage(socket, 'ready');
  assert.equal(engines.length, 2);

  socket.close();
}

async function testReportedFairPlayDesynchronizationIsRejectedAndRetriedOnce(): Promise<void> {
  const reportedFen = 'r2r2k1/p1R2pp1/bp2p3/6N1/3P4/P3P3/1n3PPP/5RK1 w - - 2 20';
  const { engines, socket } = await createManualSessionFactory({ stopAckTimeoutMs: 500 });
  socket.emitRawMessage(JSON.stringify(opponentSearch({
    requestId: 54,
    fen: reportedFen,
    moves: [],
    searchLimit: { mode: 'depth', depth: 4 },
    ponder: false,
  })));
  await flushEvents();
  assert.deepEqual(engines[0].writes.slice(-2), [`position fen ${reportedFen}`, 'go depth 4']);

  engines[0].emitBestMove('bestmove b6c5');
  const retrying = await waitForMessage(socket, 'search-retrying');
  assert.equal(retrying.requestId, 54);
  assert.equal(retrying.failureReason, 'wrong_side_piece');
  assert.equal(retrying.retryCount, 1);
  assert.equal(retrying.clockStopped, true);

  for (let attempt = 0; attempt < 20 && engines.length < 2; attempt += 1) await flushEvents();
  assert.equal(engines.length, 2);
  for (let attempt = 0; attempt < 20 && !engines[1].writes.includes('go depth 4'); attempt += 1) await flushEvents();
  assert.deepEqual(engines[1].writes.slice(-2), [`position fen ${reportedFen}`, 'go depth 4']);

  // Output from the terminated generation cannot be attributed to the retry.
  engines[0].emitBestMove('bestmove b6c5');
  engines[1].emitBestMove('bestmove c7f7');
  await flushEvents();
  const results = messagesOfType(socket, 'bestmove');
  assert.equal(results.length, 1);
  assert.equal(results[0].move, 'c7f7');
  assert.equal(results[0].positionFen, reportedFen);
  assert.equal(results[0].sessionGeneration, 2);

  acknowledgeAppliedMove(socket, results[0]);
  const applied = await waitForMessage(socket, 'move-applied');
  assert.equal(applied.requestId, 54);

  const writesBeforeDuplicate = engines[1].writes.length;
  socket.sent.length = 0;
  socket.emitRawMessage(JSON.stringify(opponentSearch({ requestId: 55, fen: reportedFen, moves: [], searchLimit: { mode: 'depth', depth: 4 }, ponder: false })));
  const duplicate = await waitForMessage(socket, 'error');
  assert.equal(duplicate.code, 'DUPLICATE_POSITION_REQUEST');
  assert.equal(duplicate.clockStopped, true);
  assert.equal(engines[1].writes.length, writesBeforeDuplicate);
  socket.close();
}

async function testSecondIllegalResultEndsTurnWithoutAnotherRetry(): Promise<void> {
  const reportedFen = 'r2r2k1/p1R2pp1/bp2p3/6N1/3P4/P3P3/1n3PPP/5RK1 w - - 2 20';
  const { engines, socket } = await createManualSessionFactory({ stopAckTimeoutMs: 500 });
  socket.emitRawMessage(JSON.stringify(opponentSearch({ requestId: 70, fen: reportedFen, moves: [], searchLimit: { mode: 'depth', depth: 4 }, ponder: false })));
  await flushEvents();
  engines[0].emitBestMove('bestmove b6c5');
  await waitForMessage(socket, 'search-retrying');
  for (let attempt = 0; attempt < 20 && engines.length < 2; attempt += 1) await flushEvents();
  for (let attempt = 0; attempt < 20 && !engines[1].writes.some(line => line.startsWith('go ')); attempt += 1) await flushEvents();
  socket.sent.length = 0;
  engines[1].emitBestMove('bestmove b6c5');
  const failure = await waitForMessage(socket, 'error');
  assert.equal(failure.code, 'ENGINE_RESULT_REJECTED');
  assert.equal(failure.retryCount, 2);
  assert.equal(failure.clockStopped, true);
  assert.equal(messagesOfType(socket, 'search-retrying').length, 0);
  socket.close();
}

async function testApplicationTimeoutStopsTurnAndResetsSession(): Promise<void> {
  const { engines, socket } = await createManualSessionFactory({ stopAckTimeoutMs: 20 });
  socket.emitRawMessage(JSON.stringify(opponentSearch({ requestId: 80, movetime: 100, ponder: false })));
  await flushEvents();
  engines[0].emitBestMove('bestmove e2e4');
  const result = await waitForMessage(socket, 'bestmove');
  assert.equal(result.move, 'e2e4');
  const failure = await waitForMessage(socket, 'error');
  assert.equal(failure.code, 'MOVE_APPLICATION_TIMEOUT');
  assert.equal(failure.clockStopped, true);
  for (let attempt = 0; attempt < 20 && engines.length < 2; attempt += 1) await flushEvents();
  assert.equal(engines.length, 2);
  socket.close();
}

async function testOldFenMismatchRejectsApplication(): Promise<void> {
  const { engines, socket } = await createManualSessionFactory({ stopAckTimeoutMs: 500 });
  socket.emitRawMessage(JSON.stringify(opponentSearch({ requestId: 81, movetime: 100, ponder: false })));
  await flushEvents();
  engines[0].emitBestMove('bestmove e2e4');
  const result = await waitForMessage(socket, 'bestmove');
  socket.emitRawMessage(JSON.stringify({
    type: 'resultAck', requestId: 81, positionKey: result.positionKey,
    applied: true, oldFen: 'rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq - 0 1',
    newFen: new Chess(result.positionFen).move(result.move!).after,
  }));
  const failure = await waitForMessage(socket, 'error');
  assert.equal(failure.code, 'MOVE_APPLICATION_FAILED');
  assert.equal(failure.failureReason, 'position_mismatch');
  assert.equal(failure.clockStopped, true);
  socket.close();
}

async function testRequestBudget(): Promise<void> {
  let time = 100;
  const { socket, engines, pool } = await createManualSessionFactory({ requestBurst: 1, now: () => time }, 'training');
  const send = (data: unknown) => socket.emitRawMessage(JSON.stringify(data));
  send(opponentSearch({ depth: 2 }));
  engines[0].emitBestMove('bestmove e2e4');
  acknowledgeAppliedMove(socket, await waitForMessage(socket, 'bestmove'));
  await waitForMessage(socket, 'move-applied');
  const count = engines[0].writes.length;
  send(analysisSearch({ purpose: 'training-hint', requestId: 2, depth: 2 }));
  assert.equal(socket.sent.at(-1)?.code, 'RATE_LIMITED');
  assert.equal(socket.sent.at(-1)?.requestId, 2);
  assert.equal(engines[0].writes.length, count);
  time += 125;
  send(analysisSearch({ purpose: 'training-hint', requestId: 3, depth: 2 }));
  assert.equal(engines[0].writes.at(-1), 'go depth 2');
  send({ type: 'stop', requestId: 3 });
  assert.equal(engines[0].writes.at(-1), 'stop');
  send({ type: 'releaseSession' });
  assert.equal(socket.readyState, WebSocket.CLOSED);
  await pool.shutdown();
}

async function testAckInTransitAtDisconnect() {
  const { engines, socket, pool } = await createManualSessionFactory();
  socket.emitRawMessage(JSON.stringify(opponentSearch()));
  engines[0].emitBestMove();
  const result = await waitForMessage(socket, 'bestmove');
  const board = new Chess();
  board.move(result.move!);
  // The transport accepted this exact applied receipt. Hold delivery to the
  // old handler until its connection has closed and a new owner is ready.
  const outbound = [JSON.stringify({ type: 'resultAck', requestId: result.requestId,
    positionKey: result.positionKey, applied: true, oldFen: result.positionFen, newFen: board.fen() })];
  const replacement = new MockSocket();
  pool.handleConnection(replacement.asWebSocket(), 'replacement');
  socket.close();
  await waitForMessage(replacement, 'ready');
  socket.emitRawMessage(outbound.shift()!);
  assert.equal(messagesOfType(socket, 'move-applied').length, 0);
  assert.equal(messagesOfType(replacement, 'move-applied').length, 0);
  replacement.emitRawMessage(JSON.stringify({type: 'position', fen: DEFAULT_START_FEN, moves: ['e2e4'], requestId: 2}));
  assert.equal((await waitForMessage(replacement, 'position-ready')).positionFen, board.fen());
  board.move('e5');
  replacement.emitRawMessage(JSON.stringify(opponentSearch({requestId: 3, moves: ['e2e4','e7e5']})));
  assert.equal((await waitForMessage(replacement, 'search-started')).positionFen, board.fen());
  engines[1].emitBestMove('bestmove g1f3');
  const next = await waitForMessage(replacement, 'bestmove');
  acknowledgeAppliedMove(replacement, next);
  assert.equal((await waitForMessage(replacement, 'move-applied')).requestId, 3);
  assert.equal(messagesOfType(replacement, 'error').length, 0);
  replacement.close(); await pool.shutdown();
}

async function testExitDuringOwnedOperation() {
  for (const purpose of ['opponent', 'awaiting-application', 'training-root-review', 'training-result-review', 'training-hint', 'analysis']) {
    const mode = purpose === 'analysis' ? 'analysis' : purpose.startsWith('training-') ? 'training' : 'fair';
    const { engines, socket, pool } = await createManualSessionFactory({}, mode);
    const child = engines[0];
    const opponent = purpose === 'opponent' || purpose === 'awaiting-application';
    socket.emitRawMessage(JSON.stringify(opponent ? opponentSearch() : analysisSearch({ purpose })));
    await waitForMessage(socket, 'search-started');
    if (purpose === 'awaiting-application') {
      child.emitBestMove();
      await waitForMessage(socket, 'bestmove');
    }
    child.exitCode = 1;
    child.emit('exit', 1, null);
    const failure = await waitForMessage(socket, 'error');
    assert.equal(failure.code, 'ENGINE_LOST');
    assert.equal(socket.readyState, WebSocket.CLOSED);
    assert.deepEqual(pool.getDebugState(), { activeIds: [], queuedIds: [], reservedMiB: 160 });
    const count = socket.sent.length;
    child.emitInfo(); child.emitBestMove(); child.emit('close', 1, null);
    assert.equal(socket.sent.length, count);
    await pool.shutdown();
    assert.deepEqual(pool.getDebugState(), { activeIds: [], queuedIds: [], reservedMiB: 0 });
  }
}

async function testFairTerminalPositions() {
  const { socket, engine, pool } = await createManualSession();
  const positions = [
    { fen: '7k/6Q1/7K/8/8/8/8/8 b - - 0 1', moves: [], terminal: { reason: 'checkmate', winner: 'white' } },
    { fen: '8/8/8/8/8/5kq1/8/7K w - - 0 1', moves: [], terminal: { reason: 'stalemate' } },
    { fen: DEFAULT_START_FEN, moves: ['g1f3','g8f6','f3g1','f6g8','g1f3','g8f6','f3g1','f6g8'], terminal: { reason: 'draw' } },
  ];
  for (const [i, { fen, moves, terminal }] of positions.entries()) {
    const board = new Chess(fen);
    for (const move of moves) board.move(move);
    const requestId = i + 1;
    socket.emitRawMessage(JSON.stringify(opponentSearch({ requestId, fen, moves })));
    assert.deepEqual(socket.sent.at(-1), { type: 'bestmove', requestId, move: null,
      expectedSide: board.turn(), positionFen: board.fen(), terminal });
  }
  assert.deepEqual(engine.writes, []);
  socket.close();
  await pool.shutdown();
}

async function testSessionPurposeOwnership() {
  for (const mode of ['fair', 'training', 'analysis'] as const) {
    const { pool, socket, engine } = await createManualSession(mode);
    const request = mode === 'analysis' ? analysisSearch({ depth: 2 }) : opponentSearch({ depth: 2 });
    socket.emitRawMessage(JSON.stringify(request));
    const started = await waitForMessage(socket, 'search-started');
    const writes = [...engine.writes];
    const reservation = pool.getDebugState();
    const incompatible = mode === 'analysis' ? [opponentSearch(), analysisSearch({ purpose: 'training-hint' })]
      : mode === 'training' ? [analysisSearch()] : [
        ...['training-root-review', 'training-result-review', 'training-hint', 'analysis'].map(purpose => analysisSearch({ purpose })),
        { type: 'setoption', name: 'MultiPV', value: 3 },
      ];
    for (const operation of incompatible) {
      socket.emitRawMessage(JSON.stringify(operation));
      assert.equal(socket.sent.at(-1)?.code, 'UNSUPPORTED_OPERATION');
      assert.deepEqual(engine.writes, writes);
      assert.deepEqual(pool.getDebugState(), reservation);
    }
    engine.emitInfo();
    engine.emitBestMove();
    const result = await waitForMessage(socket, 'bestmove');
    assert.equal(result.requestId, started.requestId);
    assert.equal(result.positionKey, started.positionKey);
    assert.equal(messagesOfType(socket, 'info').length, mode === 'fair' ? 0 : 1);
    if (mode !== 'analysis') acknowledgeAppliedMove(socket, result);
    socket.close();
    await pool.shutdown();
  }
}

async function run(): Promise<void> {
  await testFairTerminalPositions();
  await testSessionPurposeOwnership();
  await testExitDuringOwnedOperation();
  await testAckInTransitAtDisconnect();
  await testRequestBudget();
  testJsonBoundary();
  testFenValidation();
  testMoveValidation();
  testRequestIdValidation();
  testResultAcknowledgementValidation();
  testNumericValidation();
  testDifficultyAndPurposeValidation();
  testOptionValidation();
  testUciBuilders();
  await testInvalidInputDoesNotWriteToEngine();
  await testInfoCarriesRequestId();
  await testDepthLimitedSearchSuppressesNominalDepthViolation();
  await testBookBestMoveCarriesExplicitMetadata();
  await testStopSwallowsTrailingBestMove();
  await testNewerSearchSupersedesOlderSearch();
  await testTerminalBestMoveCarriesClassification();
  await testTerminalBestMoveClearsSearchAndLaterRequestWorks();
  await testStaleTerminalBestMoveIsSwallowed();
  await testNewGameSwallowsOldBestMove();
  await testReleaseSessionIgnoresProcessOutput();
  await testRapidAnalyzeReplacementUsesLatestRequest();
  await testSetOptionUsesActiveSessionBeforeSearch();
  await testSetOptionDoesNotLeakAcrossClients();
  await testSetOptionQueuesBehindActiveSearch();
  await testNewGameDoesNotResetOwnBookOption();
  await testDifficultyProfilesGenerateDistinctOpponentCommands();
  await testReviewAndAnalysisProfilesGenerateStableCommands();
  await testResolvedSearchLimitObjectDrivesCommands();
  await testClockBasedOpponentKeepsClockCommand();
  await testPonderStartsFromPredictedReplyWithClockContext();
  await testPonderHitUsesPonderhitAndRequestOwnership();
  await testPonderMissStopsSwallowsAndStartsFreshWithoutDuplication();
  await testPonderTimingProfiles();
  await testInvalidIllegalAndUngatedPonderAreIgnored();
  await testPonderCancellationControlOperations();
  await testPonderSpecialMoveValidationAndMatching();
  await testDifficultyChangeAffectsNextSearchOnly();
  await testSearchWatchdogRecoversHungEngine();
  await testSearchResultJustBeforeWatchdogClearsTimer();
  await testDuplicateBestMoveLineCompletesOnce();
  await testClockSearchLifecycleCarriesBackendTiming();
  await testStopAckWatchdogRecoversUnresponsiveEngine();
  await testPonderMissStopWatchdogRecovers();
  await testReportedFairPlayDesynchronizationIsRejectedAndRetriedOnce();
  await testSecondIllegalResultEndsTurnWithoutAnotherRetry();
  await testApplicationTimeoutStopsTurnAndResetsSession();
  await testOldFenMismatchRejectsApplication();

  console.log('engine-session protocol tests passed');
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
