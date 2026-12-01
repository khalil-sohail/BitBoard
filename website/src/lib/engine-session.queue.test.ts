import { engineResourcePolicy } from './engine-resources';
import { EventEmitter } from 'events';
import { ChildProcess, spawn } from 'child_process';
import { PassThrough } from 'stream';
import { strict as assert } from 'assert';
import { WebSocket } from 'ws';
import { EnginePoolManager } from './engine-session';

interface ServerMessage {
  type?: string;
  position?: number;
  message?: string;
}

class MockSocket extends EventEmitter {
  public readyState: number = WebSocket.OPEN;
  public readonly sent: ServerMessage[] = [];

  public send(payload: string): void {
    if (this.readyState !== WebSocket.OPEN) {
      throw new Error('Cannot send to closed socket');
    }

    const parsed = JSON.parse(payload) as ServerMessage;
    this.sent.push(parsed);
    this.emit('sent', parsed);
  }

  public close(): void {
    if (this.readyState === WebSocket.CLOSED) {
      return;
    }

    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }

  public markClosedWithoutEvent(): void {
    this.readyState = WebSocket.CLOSED;
  }

  public messagesOfType(type: string): ServerMessage[] {
    return this.sent.filter(message => message.type === type);
  }

  public asWebSocket(): WebSocket {
    return this as unknown as WebSocket;
  }
}

class FakeEngineProcess extends EventEmitter {
  public readonly stdin = new PassThrough();
  public readonly stdout = new PassThrough();
  public readonly stderr = new PassThrough();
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
    if (line === 'uci') {
      this.stdout.write('option name Hash type spin default 32 min 32 max 32\nuciok\n');
      return;
    }

    if (line === 'isready') {
      this.stdout.write('readyok\n');
      return;
    }

    if (line.startsWith('go')) {
      this.stdout.write('bestmove e2e4\n');
      return;
    }

    if (line === 'quit') {
      this.exitCode = 0;
      setImmediate(() => { this.emit('exit', 0, null); this.emit('close', 0, null); });
    }
  }
}

function createPool(queueCapacity = 20): EnginePoolManager {
  return new EnginePoolManager({
    queueCapacity,
    maxConcurrent: 1,
    enginePath: process.execPath,
    idleTimeoutMs: 30_000,
    sessionMaxMs: 30_000,
    spawnEngineProcess: () => new FakeEngineProcess().asChildProcess(),
  });
}

function lastMessageOfType(socket: MockSocket, type: string): ServerMessage | undefined {
  const messages = socket.messagesOfType(type);
  return messages[messages.length - 1];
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

async function cleanupSockets(...sockets: MockSocket[]): Promise<void> {
  sockets.forEach(socket => socket.close());
  await new Promise(resolve => setTimeout(resolve, 20));
}

async function testDisconnectWhileQueued(): Promise<void> {
  const pool = createPool();
  const active = new MockSocket();
  const queued = new MockSocket();
  const next = new MockSocket();

  pool.handleConnection(active.asWebSocket(), 'active');
  await waitForMessage(active, 'ready');

  pool.handleConnection(queued.asWebSocket(), 'queued');
  assert.equal(lastMessageOfType(queued, 'queued')?.position, 1);

  queued.close();
  assert.deepEqual(pool.getDebugState().queuedIds, []);

  pool.handleConnection(next.asWebSocket(), 'next');
  assert.equal(lastMessageOfType(next, 'queued')?.position, 1);

  active.close();
  await waitForMessage(next, 'ready');

  assert.equal(queued.messagesOfType('ready').length, 0);
  assert.deepEqual(pool.getDebugState().activeIds, ['next']);

  await cleanupSockets(next);
}

async function testQueuePositionsUpdate(): Promise<void> {
  const pool = createPool();
  const active = new MockSocket();
  const first = new MockSocket();
  const middle = new MockSocket();
  const last = new MockSocket();

  pool.handleConnection(active.asWebSocket(), 'active');
  await waitForMessage(active, 'ready');

  pool.handleConnection(first.asWebSocket(), 'first');
  pool.handleConnection(middle.asWebSocket(), 'middle');
  pool.handleConnection(last.asWebSocket(), 'last');

  assert.equal(lastMessageOfType(first, 'queued')?.position, 1);
  assert.equal(lastMessageOfType(middle, 'queued')?.position, 2);
  assert.equal(lastMessageOfType(last, 'queued')?.position, 3);

  middle.close();

  assert.deepEqual(pool.getDebugState().queuedIds, ['first', 'last']);
  assert.equal(lastMessageOfType(first, 'queued')?.position, 1);
  assert.equal(lastMessageOfType(last, 'queued')?.position, 2);

  active.close();
  await waitForMessage(first, 'ready');
  assert.equal(lastMessageOfType(last, 'queued')?.position, 1);

  await cleanupSockets(first, last);
}

async function testDeadSocketSkippedDuringAssignment(): Promise<void> {
  const pool = createPool();
  const active = new MockSocket();
  const dead = new MockSocket();
  const next = new MockSocket();

  pool.handleConnection(active.asWebSocket(), 'active');
  await waitForMessage(active, 'ready');

  pool.handleConnection(dead.asWebSocket(), 'dead');
  pool.handleConnection(next.asWebSocket(), 'next');
  dead.markClosedWithoutEvent();

  active.close();
  await waitForMessage(next, 'ready');

  assert.equal(dead.messagesOfType('ready').length, 0);
  assert.deepEqual(pool.getDebugState().activeIds, ['next']);
  assert.deepEqual(pool.getDebugState().queuedIds, []);

  await cleanupSockets(next);
}

async function testActiveCloseDoesNotRunWaitingCleanup(): Promise<void> {
  const pool = createPool();
  const active = new MockSocket();
  const assigned = new MockSocket();
  const waiting = new MockSocket();

  pool.handleConnection(active.asWebSocket(), 'active');
  await waitForMessage(active, 'ready');

  pool.handleConnection(assigned.asWebSocket(), 'assigned');
  pool.handleConnection(waiting.asWebSocket(), 'waiting');

  active.close();
  await waitForMessage(assigned, 'ready');

  assert.deepEqual(pool.getDebugState().queuedIds, ['waiting']);

  assigned.close();
  await waitForMessage(waiting, 'ready');

  assert.deepEqual(pool.getDebugState().activeIds, ['waiting']);
  assert.deepEqual(pool.getDebugState().queuedIds, []);

  await cleanupSockets(waiting);
}

async function testIdempotentRemoval(): Promise<void> {
  const pool = createPool();
  const active = new MockSocket();
  const queued = new MockSocket();

  pool.handleConnection(active.asWebSocket(), 'active');
  await waitForMessage(active, 'ready');

  pool.handleConnection(queued.asWebSocket(), 'queued');
  queued.close();
  queued.close();

  assert.deepEqual(pool.getDebugState().queuedIds, []);

  active.close();
  assert.deepEqual(pool.getDebugState().activeIds, []);

  await cleanupSockets();
}

async function testImmediateDisconnectAroundEnqueue(): Promise<void> {
  const pool = createPool();
  const active = new MockSocket();
  const queued = new MockSocket();

  pool.handleConnection(active.asWebSocket(), 'active');
  await waitForMessage(active, 'ready');

  pool.handleConnection(queued.asWebSocket(), 'queued');
  queued.close();

  assert.deepEqual(pool.getDebugState().queuedIds, []);

  active.close();
  assert.deepEqual(pool.getDebugState().activeIds, []);
}

async function testServerShutdownDrainsWaitersBeforeEngines(): Promise<void> {
  const pool = createPool();
  const active = new MockSocket();
  const queued = new MockSocket();
  pool.handleConnection(active.asWebSocket(), 'active');
  await waitForMessage(active, 'ready');
  pool.handleConnection(queued.asWebSocket(), 'queued');
  await pool.shutdown();
  assert.equal(queued.readyState, WebSocket.CLOSED);
  assert.equal(queued.messagesOfType('ready').length, 0);
  assert.deepEqual(pool.getDebugState(), { reservedMiB: 0, activeIds: [], queuedIds: [] });
}

// Keep exit and pipe closure under test control, as on a retiring native process.
class StartingChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kills = 0;
  kill() { this.kills++; return true; }
  exit() { this.exitCode = 1; this.emit('exit', 1, null); }
  close() { this.emit('close', this.exitCode, null); }
  ready() { this.stdout.write('option name Hash type spin default 1 min 1 max 1\nuciok\nreadyok\n'); }
}

async function testProcessReservations(resources: ReturnType<typeof engineResourcePolicy>): Promise<void> {
  const children: StartingChild[] = [];
  const reservationsAtSpawn: number[] = [];
  const pool = new EnginePoolManager({
    resources, enginePath: process.execPath,
    spawnEngineProcess: (_path, args) => {
      assert.ok(args.includes('--managed-hash-mib=1'));
      reservationsAtSpawn.push(pool.getDebugState().reservedMiB);
      const child = new StartingChild();
      children.push(child);
      return child as unknown as ChildProcess;
    },
  });
  const clients = Array.from({ length: 5 }, () => new MockSocket());
  clients.forEach((client, index) => pool.handleConnection(client.asWebSocket(), String(index)));
  assert.deepEqual(reservationsAtSpawn, [129, 258]);
  assert.deepEqual(pool.getDebugState().queuedIds, ['2', '3', '4']);
  clients[0].close(); // disconnect during startup
  assert.equal(children[0].kills, 1);
  children[0].exit();
  assert.equal(pool.getDebugState().reservedMiB, 258);
  assert.equal(children.length, 2);
  children[0].close();
  assert.equal(children.length, 3);
  children[0].close(); // duplicate event cannot release the next owner's resources
  assert.equal(pool.getDebugState().reservedMiB, 258);

  children[1].stdout.write('uciok\nreadyok\n'); // incompatible engine
  assert.equal(clients[1].messagesOfType('ready').length, 0);
  assert.equal(clients[1].messagesOfType('error').length, 1);
  assert.equal(children[1].kills, 1);
  children[1].exit();
  children[1].close();
  children[2].ready();
  await waitForMessage(clients[2], 'ready');
  clients[2].emit('message', Buffer.from('{"type":"newgame"}'));
  assert.equal(children.length, 4);
  children[2].exit(); // unexpected exit of an assigned child
  assert.equal(clients[2].messagesOfType('error').length, 1);
  assert.equal(children.length, 4);
  const shutdown = pool.shutdown();
  assert.equal(clients[4].readyState, WebSocket.CLOSED);
  assert.equal(pool.getDebugState().reservedMiB, 258);
  children[2].close();
  children[3].exit();
  children[3].close();
  await shutdown;
  assert.deepEqual(pool.getDebugState(), { reservedMiB: 0, activeIds: [], queuedIds: [] });
  assert.deepEqual(reservationsAtSpawn, [129, 258, 258, 258]);
}

async function testStartupFailures(): Promise<void> {
  const child = new StartingChild();
  let first = true;
  const pool = new EnginePoolManager({
    startupTimeoutMs: 20, enginePath: process.execPath,
    spawnEngineProcess: () => {
      if (first) { first = false; throw new Error('fixture startup failure'); }
      return child as unknown as ChildProcess;
    },
  });
  const failed = new MockSocket();
  pool.handleConnection(failed.asWebSocket(), 'failed');
  assert.equal(failed.messagesOfType('error').length, 1);
  assert.equal(pool.getDebugState().reservedMiB, 0);
  const hung = new MockSocket();
  pool.handleConnection(hung.asWebSocket(), 'hung');
  await waitForMessage(hung, 'error');
  assert.equal(child.kills, 1);
  assert.equal(pool.getDebugState().reservedMiB, 160);
  child.emit('error', new Error('spawn error'));
  child.close();
  await pool.shutdown();
  assert.equal(pool.getDebugState().reservedMiB, 0);
}

async function testFailedNativeInitializationReaped(): Promise<void> {
  let child: ChildProcess | undefined;
  const pool = new EnginePoolManager({
    enginePath: process.execPath,
    spawnEngineProcess: () => {
      // A real child that exits before its UCI handshake, as on initialization failure.
      child = spawn(process.execPath, ['-e', 'process.exit(1)']);
      return child;
    },
  });
  const client = new MockSocket();
  pool.handleConnection(client.asWebSocket(), 'init-failure');
  assert.equal(pool.getDebugState().reservedMiB, 160);
  await waitForMessage(client, 'error');
  await pool.shutdown();
  assert.equal(child?.exitCode, 1);
  assert.equal(client.readyState, WebSocket.CLOSED);
  assert.equal(pool.getDebugState().reservedMiB, 0);
}

async function testQueueCapacity(): Promise<void> {
  const pool = createPool(1);
  const [active, queued, refused] = [new MockSocket(), new MockSocket(), new MockSocket()];
  pool.handleConnection(active.asWebSocket(), 'active');
  await waitForMessage(active, 'ready');
  pool.handleConnection(queued.asWebSocket(), 'queued');
  pool.handleConnection(queued.asWebSocket(), 'queued');
  pool.handleConnection(refused.asWebSocket(), 'full');
  assert.equal(refused.readyState, WebSocket.CLOSED);
  assert.deepEqual(pool.getDebugState().queuedIds, ['queued']);
  queued.emit('message', Buffer.from('{"type":"releaseSession"}'));
  assert.deepEqual(pool.getDebugState().queuedIds, []);
  assert.deepEqual(pool.getDebugState().activeIds, ['active']);
  active.close();
  await pool.shutdown();
}

async function run(): Promise<void> {
  await testQueueCapacity();
  await testFailedNativeInitializationReaped();
  const resources = engineResourcePolicy({ BITBOARD_HASH_MIB: '1', BITBOARD_ENGINE_COUNT: '2' });
  await testProcessReservations(resources);
  // Leave a slot free so the same lifecycle assertions exercise the MiB limit independently.
  await testProcessReservations({ ...resources, maxEngines: 3 });
  await testStartupFailures();
  await testServerShutdownDrainsWaitersBeforeEngines();
  await testDisconnectWhileQueued();
  await testQueuePositionsUpdate();
  await testDeadSocketSkippedDuringAssignment();
  await testActiveCloseDoesNotRunWaitingCleanup();
  await testIdempotentRemoval();
  await testImmediateDisconnectAroundEnqueue();

  console.log('engine-session queue tests passed');
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
