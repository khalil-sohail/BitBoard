import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import WebSocket from 'ws';
import { Chess } from 'chess.js';

// Only descend from the process spawned by this harness. Restrict signals to
// the one bundled executable below that process on the dedicated one-slot pool.
export function managedChild(parent, engineBinary) {
  function descendants(pid) {
    const children = new Set();
    for (const thread of readdirSync(`/proc/${pid}/task`)) {
      let raw;
      try { raw = readFileSync(`/proc/${pid}/task/${thread}/children`, 'utf8'); }
      catch { continue; }
      for (const child of raw.trim().split(/\s+/).filter(Boolean)) children.add(Number(child));
    }
    return [...children].flatMap(child => [child, ...descendants(child)]);
  }
  const executable = realpathSync(engineBinary);
  const matches = descendants(parent.pid).filter(pid => {
    try { return readlinkSync(`/proc/${pid}/exe`) === executable; } catch { return false; }
  });
  assert.equal(matches.length, 1, 'one assigned native child of the test server');
  return matches[0];
}

export async function exerciseQueuedRecovery(cdp, {
  appUrl, evaluate, clickButton, move, setTextArea, setRange, clickAnalysisLineCount,
  fairClockState, waitUntil, messages, terminateChild, exerciseFullscreen, saveEvidence,
}) {
  const ui = expression => evaluate(cdp, expression);
  const click = label => clickButton(cdp, label);
  const until = (check, label) => waitUntil(check, 15_000, label);
  const frames = (direction, type) => messages(cdp, direction, type).map(f => f.message);
  const snapshot = fen => until(() => ui(`document.querySelector('[data-analysis-state]')?.dataset.analysisSnapshotFen === ${JSON.stringify(fen)}`),'analysis PV for selected root');
  const viewport = (width, height) => cdp.send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1, mobile: width < 600});
  const startFen = new Chess().fen();
  const pgn = '1. f3 e5 2. g4 Qh4# 0-1';
  const selected = new Chess(); selected.move('f3');
  await cdp.send('Emulation.setDeviceMetricsOverride',{ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.send('Page.addScriptToEvaluateOnNewDocument',{ source: `
    window.WebSocket = class extends WebSocket {
      constructor(...args) { super(...args); if (new URL(args[0]).pathname === '/api/engine') window.queueTestSocket = this; }
      set onmessage(listener) {
        if (this !== window.queueTestSocket) { super.onmessage = listener; return; }
        super.onmessage = e => {
          if (window.holdNativeReady && JSON.parse(e.data).type === 'ready') {
            window.heldNativeReady = () => listener.call(this,e);
            return;
          }
          listener.call(this,e);
        };
      }
    };
  ` });
  cdp.frames.length = 0;
  await cdp.send('Page.reload', { ignoreCache: true });
  await until(() => frames('received','position-ready').length > 0, 'initial engine synchronized');
  await click('Analysis');
  async function acquireBlocker(onQueued) {
    const ws = new WebSocket(appUrl.replace('http:','ws:') + 'api/engine');
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { ws.close(); reject(new Error('holder readiness timeout')); }, 10_000);
      ws.on('message', raw => {
        const {type} = JSON.parse(raw);
        if (type === 'queued') onQueued?.();
        if (type === 'ready') { clearTimeout(timeout); resolve(); }
      });
      ws.once('error', error => { clearTimeout(timeout); reject(error); });
    });
    return ws;
  }
  let holder = await acquireBlocker();
  try {
    await click('Set up'); await click('PGN'); await setTextArea(cdp,'analysis-pgn',pgn);
    await setRange(cdp,'analysis-setup-depth',2); await click('Load & Analyze');
    await until(() => frames('received','queued').length, 'queued PGN');
    await ui("document.querySelector('[aria-label=\"Go to starting position\"]').click()");
    await ui("document.querySelector('[aria-label=\"Go to next move\"]').click()");
    await setRange(cdp, 'live-analysis-depth', 3);
    await clickAnalysisLineCount(cdp, 2);
    await ui(`window.queueAnnouncement=[...document.querySelectorAll('[role=status]')].find(e=>e.textContent==='Waiting for an engine');
      window.queueMutations=0; new MutationObserver(records=>window.queueMutations+=records.length).observe(window.queueAnnouncement,{subtree:true,childList:true,characterData:true});
      window.queueTestSocket.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({type:'queued',position:7})}));`);
    await until(()=>ui(`document.querySelector('[aria-label="Engine connection"]').textContent.includes('position 7')`), 'visible queue progression');
    assert.ok(await ui("window.queueAnnouncement.textContent==='Waiting for an engine' && window.queueMutations===0"));
    for (const [w,h] of [[1440,900], [1024,768], [390,844], [844,390]]) {
      await viewport(w,h);
      assert.ok(await ui("document.documentElement.scrollWidth <= innerWidth + 1"));
      assert.ok(await ui("document.body.innerText.includes('Return to setup')"));
      assert.ok(await ui(`document.querySelector('[aria-label="Engine connection"]').getBoundingClientRect().bottom <= document.querySelector('[aria-label="Chessboard"]').getBoundingClientRect().top + 1`), 'notice leaves the entire board visible');
      if (w === 390) {
        if (saveEvidence) await saveEvidence();
        await ui("document.querySelector('[data-compact-status]').click()");
        await until(() => ui("document.querySelector('[data-responsive-session-panel]').dataset.expanded === 'true'"),'queued mobile details opened');
        await ui(`document.querySelector('[aria-label="Collapse session panel"]').click()`);
      }
    }
    await exerciseFullscreen(cdp,844,390); await viewport(1440,900);
    assert.equal(frames('sent','analyze').length,0);
    holder.close(); await snapshot(selected.fen());
    const first = frames('sent','analyze');
    assert.equal(first.length,1); assert.equal(first[0].fen,startFen); assert.deepEqual(first[0].moves,['f2f3']);
    assert.deepEqual(first[0].searchLimit, {mode: 'depth', depth: 3});
    assert.equal(first[0].multiPv, 2);
    assert.ok(await ui("document.querySelector('[data-analysis-state]').innerText.includes('0-1')"));
    assert.equal(frames('received','search-started').at(-1).positionFen,selected.fen());

    // A normal waiter gets the retiring slot before the recovering page.
    const occupying = acquireBlocker();
    await ui('window.queueTestSocket.close()'); holder = await occupying;
    await until(() => frames('received','queued').length >= 2, 'recovery joined FIFO');
    await click('Stop analysis');
    await ui("document.querySelector('[aria-label=\"Go to starting position\"]').click()");
    holder.close();
    await until(() => ui("document.querySelector('[data-analysis-state]')?.dataset.analysisState === 'stopped'"),'stopped queued intent');
    assert.equal(frames('sent','analyze').length,1);
    assert.equal(frames('received','position-ready').at(-1).positionFen,startFen);
    await click('Resume analysis'); await snapshot(startFen);
    const resumed = frames('sent', 'analyze').at(-1);
    assert.deepEqual(resumed.searchLimit, first[0].searchLimit);
    assert.equal(resumed.multiPv, first[0].multiPv);
    assert.equal(frames('sent','resultAck').length,0);

    const another = acquireBlocker();
    await ui('window.queueTestSocket.close()'); holder = await another;
    await until(() => frames('received','queued').length >= 3,'queued for cancellation');
    await cdp.send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
    await click('Return to setup');
    await until(() => ui('window.queueTestSocket.readyState === 3'), 'cancelled queue socket closed');
    await click('Cancel'); await click('Fair Play'); holder.close();
    await click('Set up'); await click('White'); await click('1+1'); await click('Start Fair Play');
    await cdp.send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
    await until(() => ui("[...document.querySelectorAll('time')].some(t=>t.parentElement.getAttribute('aria-label')?.includes('active clock'))"),'ready replacement game');
    await move(cdp,'e2','e4');
    await until(() => frames('sent','resultAck').length === 1,'first replacement game reply');
    if (terminateChild) {
      const before = frames('received','position-ready').length;
      const last = frames('sent','resultAck')[0];
      const board = new Chess(last.newFen), next = board.moves({verbose:true})[0];
      const history = () => ui("[...document.querySelectorAll('[data-live-history] strong')].map(cell => cell.textContent)");
      const applied = await history();
      assert.equal(applied.length, 2);
      let blockerQueued = false;
      const occupying = acquireBlocker(() => { blockerQueued = true; });
      await until(() => blockerQueued, 'another client queued behind the active game');
      terminateChild();
      holder = await occupying;
      await until(() => ui("document.querySelector('[data-fair-play-state]').dataset.fairPlayState === 'queued'"), 'same timed game waiting for a fresh engine');
      const paused = await fairClockState(cdp);
      assert.equal(paused.clocks.length, 2);
      assert.ok(paused.clocks.every(clock => !clock.label.includes('active clock')));
      await move(cdp,next.from,next.to);
      const observedAt = performance.now();
      await until(async () => {
        assert.deepEqual(await fairClockState(cdp), paused);
        return performance.now() - observedAt > 1100;
      }, 'both remaining times stayed fixed across a displayed second in FIFO');
      assert.deepEqual(await history(), applied);
      assert.equal(frames('received','position-ready').length, before);
      assert.equal(frames('sent','move').length, 1);
      holder.close();
      await until(() => frames('received','position-ready').length > before,'restored after native exit');
      assert.equal(frames('received','position-ready').at(-1).positionFen,last.newFen);
      await until(async () => (await fairClockState(cdp)).clocks.some(clock =>
        clock.label.startsWith('You, White') && clock.label.includes('active clock')), 'owner resumed after queue and position restoration');
      await move(cdp,next.from,next.to);
      await until(() => frames('sent','resultAck').length === 2,'legal reply from replacement native child');
      assert.equal(frames('received','error').filter(m=>m.code === 'ENGINE_LOST').length,1);
    }
    assert.equal(frames('received','error').filter(m=>m.code !== 'ENGINE_LOST').length,0);
    assert.equal(frames('sent','analyze').length,2);
    const setupsBeforeCancel = frames('received','ready').length;
    await ui('window.queueTestSocket.close()');
    await until(() => ui("document.body.innerText.includes('Reconnecting…')"),'retry pending');
    await click('Return to setup'); await click('Cancel');
    await click('Training'); await click('Set up'); await setRange(cdp,'training-review-depth',2); await click('Start Training');
    await until(() => frames('sent','analyze').some(m => m.purpose === 'training-root-review'), 'new mode after cancelling retry');
    assert.equal(frames('received','ready').length,setupsBeforeCancel + 1);
    await ui('window.holdNativeReady = true; window.queueTestSocket.close()');
    await until(() => ui("typeof window.heldNativeReady === 'function'"),'native ready held during client initialization');
    assert.ok(await ui("document.body.innerText.includes('Initializing engine')"));
    const abandoned = frames('sent','analyze').length;
    await click('Return to setup'); await click('Cancel');
    await click('Analysis'); await click('Set up'); await ui('window.holdNativeReady = false');
    await setRange(cdp,'analysis-setup-depth',2); await click('Load & Analyze');
    await snapshot(startFen);
    const session = frames('received','position-ready').at(-1).sessionId;
    await ui('window.heldNativeReady()');
    assert.equal(frames('received','position-ready').at(-1).sessionId,session);
    assert.equal(frames('sent','analyze').length,abandoned + 1);
    console.log('Queued Analysis starts once, latest historical root, stopped recovery, mobile cancellation and replacement game passed; native exit exercised:',Boolean(terminateChild));
  } finally {
    if (holder.readyState < 2) { const closed = once(holder,'close'); holder.close(); await closed; }
  }
}
