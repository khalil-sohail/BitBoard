import assert from 'node:assert/strict';
import { Chess } from 'chess.js';

// Four deterministic Polyglot entries. Every reply is decoded, checked and
// returned by the normal native engine, including its book-depth policy.
export function terminalFixtureBook() {
  const entries = [
    [0x9d5f7aee7e779da1n, 'g8f6'], // 1. Nf3
    [0x1dd5a2edbb6bbd0an, 'f6g8'], // 1. Nf3 Nf6 2. Ng1
    [0x288a7029b65b13edn, 'e7e5'], // 1. f3
    [0x01bf79b5cdcb06c6n, 'd8h4'], // 1. f3 e5 2. g4
  ];
  const square = (file, rank) => (Number(rank) - 1) * 8 + file.charCodeAt(0) - 97;
  const bytes = Buffer.alloc(16 * entries.length);
  entries.forEach(([key, move], i) => {
    bytes.writeBigUInt64BE(key, 16 * i);
    bytes.writeUInt16BE(square(move[0], move[1]) * 64 + square(move[2], move[3]), 16 * i + 8);
    bytes.writeUInt16BE(1, 16 * i + 10);
  });
  return bytes;
}

// Exercise the persistent controller through the board, setup, sidebars and real
// socket. Holding delivery lets a user act during an otherwise immediate book hit.
export async function exerciseGameState(cdp, {
  evaluate, clickButton, move, setRange, setTextArea, waitUntil, messages, fairClockState, clockSeconds,
}, bookFixture = false) {
  const ui = source => evaluate(cdp, source);
  const click = label => clickButton(cdp, label);
  const play = (from, to) => move(cdp, from, to, 0);
  const until = (check, label) => waitUntil(check, 15_000, label);
  const frames = (direction, type) => messages(cdp, direction, type).map(f => f.message);
  const history = () => ui(`[...document.querySelectorAll('[data-live-history] strong')].map(cell => cell.textContent)`);
  const textIncludes = value => ui(`document.body.innerText.includes(${JSON.stringify(value)})`);
  const plies = n => until(async () => (await history()).length === n, `${n} displayed plies`);
  const flip = () => click('Flip board');
  const hold = (purpose, type = 'bestmove') => ui(`window.hold = ${JSON.stringify({ purpose, type })}`);
  const flush = () => ui('window.hold = null; window.delayed.splice(0).forEach(deliver => deliver())');
  const disconnect = () => ui('window.engineSocket.close()');
  const waitHeld = () => until(() => ui('window.delayed.length > 0'), 'held correlated engine response');
  const ackCount = () => frames('sent', 'resultAck').length;
  const clock = async label => (await fairClockState(cdp)).clocks.find(c => c.label.startsWith(label));
  const waitClock = label => until(async () => (await clock(label))?.label.includes('active clock'), `${label} clock ownership`);
  const clockWarnings = [];
  const captureWarning = raw => {
    const m = JSON.parse(raw);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.args.some(a => String(a.value).includes('[Clock Sync Warning]'))) clockWarnings.push(m.params.args[0].value);
  };
  cdp.socket.on('message', captureWarning);

  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    const NativeSocket = window.WebSocket;
    window.delayed = [];
    window.requests = new Map();
    window.deliverOld = () => {};
    window.WebSocket = class extends NativeSocket {
      constructor(...args) {
        super(...args);
        if (String(args[0]).endsWith('/api/engine')) window.engineSocket = this;
      }
      send(data) {
        if (this === window.engineSocket) {
          const msg = JSON.parse(data);
          if (msg.purpose) window.requests.set(msg.requestId, msg.purpose);
        }
        return super.send(data);
      }
      set onmessage(listener) {
        if (this !== window.engineSocket) { super.onmessage = listener; return; }
        super.onmessage = e => {
          const msg = JSON.parse(e.data);
          const purpose = window.requests.get(msg.requestId);
          const deliver = () => listener.call(this, e);
          if (msg.type === 'info' || msg.type === 'bestmove') {
            if (purpose === 'training-hint' && msg.type === 'info') window.lastHintInfo = deliver;
            if (window.hold?.purpose === purpose && window.hold?.type === msg.type) {
              window.delayed.push(deliver);
              return;
            }
          }
          deliver();
        };
      }
    };
  ` });
  async function reset() {
    cdp.frames.length = 0;
    await cdp.send('Page.reload', { ignoreCache: true });
    await until(() => frames('received', 'ready').length > 0, 'ready game connection after reload');
    await until(() => textIncludes('Set up game'), 'fresh Fair Play setup');
    assert.equal(await ui('document.title'), 'Bitboard Chess Engine');
    assert.equal(await ui('location.pathname'), '/');
  }
  const viewport = (width, height) => cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });
  const openMobile = async () => {
    await viewport(390, 844);
    await ui("document.querySelector('[data-compact-status]').click()");
  };
  async function startFair(color, setup = 'Set up game') {
    await click(setup); await click(color); await click('1+1'); await click('Start Fair Play');
  }
  async function stableClocks(action, duration = 1200) {
    const before = await fairClockState(cdp);
    assert.ok(before.clocks.every(c => !c.label.includes('active clock')));
    await action();
    // Sample across more than one displayed second.
    const since = Date.now();
    await until(async () => {
      assert.deepEqual(await fairClockState(cdp), before);
      return Date.now() - since >= duration;
    }, 'unchanged paused clocks');
  }
  async function assertReplay() {
    for (const request of [...frames('sent', 'move'), ...frames('sent', 'analyze')]) {
      const started = frames('received', 'search-started').find(m => m.requestId === request.requestId);
      if (!started) continue;
      const root = new Chess(request.fen);
      for (const m of request.moves) root.move(m);
      assert.equal(started.positionFen, root.fen());
      for (const ack of frames('sent', 'resultAck').filter(m => m.requestId === request.requestId)) {
        assert.equal(request.purpose, 'opponent');
        assert.equal(ack.applied, true);
        assert.equal(ack.positionKey, started.positionKey);
        assert.equal(ack.oldFen, root.fen());
        const result = frames('received', 'bestmove').find(m => m.requestId === request.requestId);
        root.move(result.move);
        assert.equal(ack.newFen, root.fen());
      }
    }
    assert.deepEqual(frames('received', 'error'), []);
    const ids = frames('sent', 'resultAck').map(m => m.requestId);
    assert.equal(new Set(ids).size, ids.length);
  }

  await viewport(1440, 900);
  await reset();
  if (bookFixture) {
    for (const [line, result] of [
      [[['g1','f3'], ['f3','g1'], ['g1','f3'], ['f3','g1']], 'Draw by Repetition'],
      [[['f2','f3'], ['g2','g4']], 'Black Wins by Checkmate'],
    ]) {
      await startFair('White', result.startsWith('Draw') ? 'Set up game' : 'New game');
      const before = ackCount();
      for (const [i, [from, to]] of line.entries()) {
        await waitClock('You'); await play(from, to); await plies(2 * (i + 1));
      }
      await until(() => textIncludes(result), result);
      assert.equal(ackCount() - before, line.length);
      assert.ok(frames('received','bestmove').filter(m => m.move).every(m => m.source === 'book'));
      await stableClocks(flip);
      await assertReplay();
    }
    console.log('Native book fixture completed threefold and checkmate in timed Fair Play');
    cdp.socket.off('message', captureWarning);
    assert.deepEqual(clockWarnings, []);
    return;
  }

  for (const color of ['White', 'Black']) {
    if (color === 'Black') await reset();
    if (color === 'White') await ui('window.realNow = Date.now; window.testTime = Date.now(); Date.now = () => window.testTime');
    await hold('opponent');
    await startFair(color);
    const human = 'You, ' + color;
    const engine = color === 'White' ? 'Engine, Black' : 'Engine, White';
    if (color === 'White') {
      await waitClock(human);
      const before = await clock(human);
      await ui('window.testTime += 3000');
      await flip();
      await until(async () => clockSeconds((await clock(human)).value) < clockSeconds(before.value), 'flipped initial player countdown');
      assert.equal(frames('sent', 'move').length, 0);
      await play('e2', 'e4');
    }
    await waitHeld(); await waitClock(engine);
    const engineBefore = await clock(engine);
    const paused = await clock(human);
    const requests = frames('sent', 'move').length;
    if (color === 'White') {
      const limit = frames('sent', 'move').at(-1).searchLimit;
      assert.equal(limit.wtime, 58_000, 'exactly one player increment');
      assert.equal(limit.btime, 60_000);
      await ui('window.testTime += 2000');
    }
    await flip(); await flip();
    await until(async () => clockSeconds((await clock(engine)).value) < clockSeconds(engineBefore.value), 'flipped engine countdown');
    assert.equal((await clock(human)).value, paused.value);
    assert.equal(frames('sent','move').length, requests);
    await flush();
    await waitClock(human);
    const previous = frames('sent','resultAck').at(-1);
    const board = new Chess(previous.newFen);
    const selected = board.moves({verbose:true}).find(m => m.piece === 'n');
    await play(selected.from, selected.to);
    await until(() => ackCount() === 2, 'second legal engine reply');
    await waitClock(human);
    if (color === 'White') assert.equal(frames('sent', 'move').at(-1).searchLimit.btime, 59_000, 'exactly one opponent increment');
    const last = frames('sent','resultAck').at(-1);
    assert.equal((await history()).length, color === 'White' ? 4 : 3);
    assert.equal(frames('sent','move').at(-1).moves.length, (await history()).length - 1);
    await assertReplay();
    if (color === 'White') {
      const finalHistory = await history();
      await disconnect();
      await until(() => textIncludes('Engine connection lost'), 'paused disconnected game');
      const local = new Chess(last.newFen).moves({ verbose: true })[0];
      await ui('Date.now = window.realNow');
      const sessionStarts = frames('sent', 'newgame').length;
      await stableClocks(async () => { await play(local.from, local.to); await flip(); }, 5200);
      assert.equal(frames('sent', 'newgame').length, sessionStarts);
      assert.deepEqual(await history(), finalHistory);
      assert.equal(ackCount(), 2);
    } else {
      await click('Resign'); await click('Confirm resign');
      await until(() => textIncludes('White wins by Resignation'), 'Black resignation');
      await stableClocks(flip);
      await startFair('White', 'New game');
      await plies(0); await waitClock('You, White');
      await hold('opponent'); await play('e2','e4'); await waitHeld();
      await disconnect(); await until(() => textIncludes('Engine connection lost'), 'engine turn disconnect');
      await stableClocks(flush);
      assert.deepEqual(await history(), ['e4']);
      assert.equal(ackCount(), 2);
    }
  }

  for (const color of ['White','Black']) {
    await reset(); await click('Training'); await click('Set up'); await click(color);
    await setRange(cdp, 'training-review-depth', 2); await click('Start Training');
    const opening = color === 'White' ? 0 : 1;
    await plies(opening);
    await until(() => ui(`[...document.querySelectorAll('button')].some(b => b.textContent.includes('Request hint') && !b.disabled)`), 'Training player turn');
    const original = await history();
    const from = color === 'White' ? 'e2' : 'e7';
    const to = color === 'White' ? 'e4' : 'e5';
    await hold('training-result-review'); await play(from,to); await waitHeld();
    await flip(); assert.ok(await ui(`document.querySelector('[data-training-state] header').textContent.includes(${JSON.stringify('You are ' + color)})`));
    await ui('window.deliverOld = window.delayed[0]');
    await ui("window.hold = {purpose:'opponent', type:'bestmove'}; window.delayed.splice(0).forEach(deliver => deliver())");
    await waitHeld(); await flip();
    // Hold the next root review's PV so the hint must obtain its own native result.
    await ui("window.hold = {purpose:'training-root-review', type:'info'}; window.delayed.splice(0).forEach(deliver => deliver())");
    await plies(opening + 2);
    await waitHeld();
    await until(() => ui(`[...document.querySelectorAll('button')].some(b => b.textContent.includes('Request hint') && !b.disabled)`), 'hint available');
    await click('Request hint');
    await until(() => textIncludes('Next hint'), 'hint delivered');
    await flip();
    if (color === 'White') await openMobile();
    await until(() => ui("typeof window.lastHintInfo === 'function'"), 'correlated hint info');
    await click('Undo last turn');
    await plies(opening);
    assert.deepEqual(await history(), original);
    await ui('window.deliverOld(); window.lastHintInfo()');
    await flush();
    assert.equal(await textIncludes('Next hint'), false);
    assert.ok(await ui("document.querySelector('[aria-labelledby=training-feedback-title]').textContent.includes('after review')"));
    await viewport(1440,900);
    await until(() => ui(`[...document.querySelectorAll('button')].some(b => b.textContent.includes('Request hint') && !b.disabled)`), 'restored hint eligibility');
    await click('Request hint'); await until(() => textIncludes('Next hint'), 'new hint');
    const replacement = color === 'White' ? ['d2','d4'] : ['g8','f6'];
    await play(...replacement); await plies(opening + 2);
    assert.notDeepEqual(await history(), [...original, color === 'White' ? 'e4' : 'e5', (await history()).at(-1)]);
    assert.equal(ackCount(), opening + 2);
    await assertReplay();
    if (color === 'White') {
      await hold('training-result-review');
      const board = new Chess(frames('sent','resultAck').at(-1).newFen);
      const next = board.moves({ verbose:true })[0];
      await play(next.from,next.to); await waitHeld();
      const record = await history();
      await disconnect(); await until(() => textIncludes('Engine unavailable'), 'review disconnect');
      await flush(); assert.deepEqual(await history(), record);
      assert.equal(ackCount(), 2);
    }
  }

  await reset(); await click('Analysis'); await click('Set up');
  const blackRoot = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 17';
  for (const [i,pgn] of [
    '1. f3 e5 2. g4 Qh4# 0-1',
    '[SetUp "1"]\n[FEN "7k/5K2/4Q3/8/8/8/8/8 w - - 0 17"]\n\n17. Qg6 1/2-1/2',
    '1. e4 e5 1-0', '1. d4 1/2-1/2', '1. Nf3 *',
    `[SetUp "1"]\n[FEN "${blackRoot}"]\n\n17... e5 18. Nf3 Nc6 19. Bb5 1-0`,
  ].entries()) {
    if (i) await click('Change position');
    await click('PGN'); await setRange(cdp,'analysis-setup-depth',2); await setTextArea(cdp,'analysis-pgn',pgn);
    const game = new Chess(); game.loadPgn(pgn);
    const moves = game.history({verbose:true});
    const count = () => frames('sent','analyze').length;
    const before = count();
    await click('Load & Analyze'); await plies(moves.length);
    assert.deepEqual(await history(),game.history());
    assert.ok(await textIncludes(game.getHeaders().Result));
    const snapshot = async fen => until(() => ui(`document.querySelector('[data-analysis-state]')?.dataset.analysisSnapshotFen === ${JSON.stringify(fen)}`), 'evaluation at ' + fen);
    const nav = async name => ui(`document.querySelector('[aria-label="Go to ${name}"]').click()`);
    if (game.isGameOver()) {
      assert.equal(count(), before);
      assert.equal(await ui("document.querySelector('[data-analysis-state]').dataset.analysisState"), 'terminal');
    } else await snapshot(game.fen());
    await nav('starting position'); await snapshot(moves[0].before);
    await hold('analysis','info');
    const target = moves.length > 1 ? 1 : 0;
    if (target) {
      await nav('next move'); await waitHeld();
      await nav('starting position'); await flush(); await snapshot(moves[0].before);
    } else await flush();
    await click('Stop analysis');
    const stopped = count();
    await nav('latest position'); await flip(); await nav('starting position');
    assert.equal(await ui("document.querySelector('[data-analysis-state]').dataset.analysisSnapshotFen"), undefined);
    assert.equal(count(),stopped);
    await click('Resume analysis'); await snapshot(moves[0].before);
    await nav('latest position');
    if (!game.isGameOver()) await snapshot(game.fen());
    assert.deepEqual(await history(),game.history());
    if (i === 5) {
      assert.deepEqual(await ui(`[...document.querySelectorAll('[data-live-history] tbody tr')].map(r=>[r.children[0].textContent,...[...r.querySelectorAll('td')].map(c=>c.querySelector('strong')?.textContent ?? '')])`), [['17.','','e5'],['18.','Nf3','Nc6'],['19.','Bb5','']]);
    }
  }
  const importedHistory = await history();
  const priorSnapshot = await ui("document.querySelector('[data-analysis-state]').dataset.analysisSnapshotFen");
  await click('Change position'); await click('PGN'); await setTextArea(cdp,'analysis-pgn','1. e4 e5 2. Bh9');
  await click('Load & Analyze');
  assert.ok(await ui("document.getElementById('analysis-source-error')?.textContent.includes('valid PGN')"));
  await click('Cancel');
  assert.deepEqual(await history(), importedHistory);
  assert.equal(await ui("document.querySelector('[data-analysis-state]').dataset.analysisSnapshotFen"), priorSnapshot);
  // Exercise position editing and the promotion dialog at mobile size.
  await click('Change position'); await click('FEN');
  await setTextArea(cdp,'analysis-fen','7k/P7/8/8/8/8/8/7K w - - 0 19'); await click('Load & Analyze');
  await viewport(390,844); await play('a7','a8');
  await ui("document.querySelector('[aria-label=\"Promote to Rook\" i]').click()");
  await plies(1);
  assert.deepEqual(await history(), ['a8=R+']);
  await viewport(844,390);
  await disconnect();
  await until(() => ui("document.querySelector('[data-analysis-state]').dataset.analysisState === 'reconnecting'"), 'local Analysis after disconnect');
  await ui("document.querySelector('[aria-label=\"Go to starting position\"]').click()");
  assert.ok(await textIncludes('Ply 0 of 1') || await ui("document.querySelector('[aria-label=\"Go to starting position\"]').disabled"));
  assert.deepEqual(await history(), ['a8=R+']);
  assert.equal(ackCount(),0);
  await assertReplay();
  cdp.socket.off('message',captureWarning);
  assert.deepEqual(clockWarnings,[]);
  console.log('H03 Chrome passed both player colors, timed Flip, Training Undo, delayed delivery, disconnect, six PGNs and mobile promotion');
}
