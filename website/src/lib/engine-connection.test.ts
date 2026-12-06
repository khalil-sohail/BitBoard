import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { EngineConnection, type AcquisitionPhase } from './engine-connection';

class Socket {
  readyState = 1;
  sent: Record<string, unknown>[] = [];
  onmessage?: (e: { data: string }) => void;
  onclose?: (e: { code: number }) => void;
  onopen?: () => void;
  onerror?: () => void;
  close() { this.readyState = 3; }
  send(raw: string) { this.sent.push(JSON.parse(raw)); }
  receive(type: string, fields: object = {}) { this.onmessage?.({ data: JSON.stringify({ type, ...fields }) }); }
  lose(code = 1006) { this.close(); this.onclose?.({ code }); }
}

mock.timers.enable({ apis: ['setTimeout'] });
try {
  let next = 0;
  const sockets: Socket[] = [];
  const phases: AcquisitionPhase[] = [];
  const delivered: string[] = [];
  const target = { fen: 'root', moves: ['e2e4'], positionFen: 'selected', ownBook: false };
  const connection = new EngineConnection({
    open: () => { const s = new Socket(); sockets.push(s); return s as unknown as WebSocket; },
    position: () => ({ ...target, moves: [...target.moves] }), wantsRecovery: () => true,
    nextRequest: () => ++next, onPhase: p => phases.push(p), onSearchMessage: data => delivered.push(data.type),
  });
  function initialized(s: Socket) {
    s.receive('initializing', { sessionId: 'id', sessionGeneration: 1 });
    s.receive('ready', {sessionId: 'obsolete', sessionGeneration: 1});
    assert.equal(connection.phase, 'initializing');
    s.receive('ready', { sessionId: 'id', sessionGeneration: 1 });
    assert.equal(connection.readySocket, null);
  }
  function restored(s: Socket, positionFen = target.positionFen) {
    s.receive('position-ready', { sessionId: 'id', sessionGeneration: 1, requestId: next, positionFen });
  }
  connection.connect(); connection.connect();
  assert.equal(sockets.length, 1);
  sockets[0].receive('queued', { position: 1 });
  sockets[0].receive('error', { code: 'UNSUPPORTED_OPERATION' });
  assert.deepEqual(delivered.splice(0), ['error']);
  mock.timers.tick(120_000);
  assert.equal(connection.phase, 'queued');
  initialized(sockets[0]);
  const sent = sockets[0].sent;
  assert.deepEqual(sent.at(-1), { type: 'position', requestId: 1, fen: 'root', moves: ['e2e4'] });
  target.moves.push('e7e5'); target.positionFen = 'latest';
  restored(sockets[0], 'selected');
  assert.equal(connection.phase, 'synchronizing');
  assert.deepEqual(sent.at(-1)?.moves, target.moves);
  restored(sockets[0]); assert.equal(connection.phase, 'ready');
  sockets[0].receive('info'); sockets[0].lose();
  assert.equal(connection.phase, 'reconnecting');
  for (const delay of [1000, 3000, 8000]) {
    const before: number = sockets.length;
    mock.timers.tick(delay - 1); assert.equal(sockets.length, before);
    mock.timers.tick(1); assert.equal(sockets.length, before + 1);
    sockets.at(-1)!.lose();
  }
  assert.equal(connection.phase, 'unavailable');
  mock.timers.tick(60_000); assert.equal(sockets.length, 4);
  connection.restart();
  const active = sockets.at(-1)!;
  initialized(active); restored(active);
  const previous = phases.length;
  for (const old of sockets.slice(0, -1)) {
    old.onopen?.(); old.onerror?.(); old.lose(); old.receive('queued'); old.receive('ready'); old.receive('bestmove');
  }
  assert.equal(phases.length, previous); assert.deepEqual(delivered, ['info']);
  active.receive('session_expired'); connection.release();
  mock.timers.tick(60_000); assert.equal(sockets.length, 5);
  for (const stage of ['connecting', 'queued', 'initializing', 'synchronizing']) {
    connection.restart();
    const old = sockets.at(-1)!;
    if (stage !== 'connecting') old.receive('queued');
    if (stage === 'initializing') old.receive('initializing', { sessionId: 'id', sessionGeneration: 1 });
    if (stage === 'synchronizing') initialized(old);
    connection.release(); old.receive('ready'); restored(old);
    mock.timers.tick(60_000); assert.equal(connection.phase, 'released'); assert.equal(old.readyState, 3);
  }
  for (const code of [1000, 1002, 1003, 1008, 1009, 1013]) {
    connection.restart(); sockets.at(-1)!.lose(code);
    assert.equal(connection.phase, 'unavailable');
  }
  for (const stage of ['connecting', 'initializing', 'synchronizing']) {
    connection.restart(); const s = sockets.at(-1)!;
    if (stage === 'initializing') s.receive('initializing', { sessionId: 'id', sessionGeneration: 1 });
    if (stage === 'synchronizing') initialized(s);
    mock.timers.tick(20_000);
    assert.equal(connection.phase, 'reconnecting'); assert.equal(s.readyState, 3);
    connection.release();
  }
  connection.restart(); sockets.at(-1)!.receive('error', { code: 'ENGINE_INIT_FAILED' });
  assert.equal(connection.phase, 'unavailable');
  connection.release();
  console.log('Connection deadlines, bounded recovery, stale delivery, position confirmation and cancellation passed');
} finally { mock.timers.reset(); }

// Real timer handles supplement the fake-clock transition assertions.
const activeTimers = () => process.getActiveResourcesInfo().filter(resource => resource === 'Timeout').length;
const baseline = activeTimers();
const socket = new Socket();
const owner = new EngineConnection({
  open: () => socket as unknown as WebSocket, position: () => ({fen: '', moves: [], positionFen: '', ownBook: true}),
  nextRequest: () => 1, wantsRecovery: () => true, onPhase: () => {}, onSearchMessage: () => {},
});
owner.connect(); assert.equal(activeTimers(), baseline + 1);
socket.receive('queued'); assert.equal(activeTimers(), baseline);
socket.lose(); assert.equal(activeTimers(), baseline + 1);
owner.release(); assert.equal(activeTimers(), baseline);
