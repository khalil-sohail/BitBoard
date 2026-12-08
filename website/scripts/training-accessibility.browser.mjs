import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { Chess } from 'chess.js';

const require = createRequire(import.meta.url);
const axe = readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');

// This fixture changes only the delivered review scores. Request identities, legal moves,
// result receipts, searches and recovery still go through the real session.
function installReviewFixture() {
  const scores = [30, 15, null, null, -45, 0, 'mate', -85, 'blackMate'];
  window.WebSocket = class extends WebSocket {
    requests = new Map();
    constructor(...args) {
      super(...args);
      if (new URL(args[0]).pathname === '/api/engine') window.fixtureSocket = this;
    }
    send(data) {
      if (this === window.fixtureSocket) {
        const request = JSON.parse(data);
        if (request.type === 'analyze') this.requests.set(request.requestId, request);
      }
      return super.send(data);
    }
    set onmessage(listener) {
      super.onmessage = event => {
        if (this === window.fixtureSocket) {
          const msg = JSON.parse(event.data);
          const req = this.requests.get(msg.requestId);
          if (msg.type === 'info' && req?.purpose.startsWith('training-')) {
            const ply = req.moves.length;
            const score = scores[ply];
            if (score === null) return;
            const sign = ply % 2 === 0 ? 1 : -1;
            for (const pv of msg.pvs) {
              delete pv.score;
              delete pv.mate;
              if (score === 'mate') pv.mate = 2 * sign;
              else if (score === 'blackMate') pv.mate = -sign;
              else pv.score = score * sign;
            }
            event = new MessageEvent('message', { data: JSON.stringify(msg) });
          }
          if (req?.purpose === 'training-root-review' && !req.moves.length && window.holdInitialReview) {
            (window.initialReviewFrames ??= []).push(() => listener.call(this,event));
            if (msg.type === 'bestmove') window.initialReviewComplete = true;
            return;
          }
          if (req && msg.type === 'bestmove') window.lastFixtureResult = req;
        }
        listener.call(this, event);
      };
    }
  };
}

export async function exerciseTrainingAccessibility(cdp, { evaluate, clickButton, move, setRange, messages, waitUntil, pressDialogKey, runtime }) {
  const ui = expr => evaluate(cdp, expr);
  const click = label => clickButton(cdp, label);
  const width = (w, h) => cdp.send('Emulation.setDeviceMetricsOverride', {width:w, height:h, deviceScaleFactor:1, mobile:false});
  const evidence = [];
  async function scan(screen) {
    const result = await ui(`axe.run(document, {runOnly: {type:'tag',values:['wcag2a','wcag2aa','wcag21aa','wcag22aa']}}).then(r=>({
      violations:r.violations.map(v=>[v.id,v.nodes.map(n=>({target:n.target,html:n.html}))]),
      contrast:r.passes.find(v=>v.id==='color-contrast')?.nodes.flatMap(n=>n.any.filter(a=>a.data?.contrastRatio).map(a=>[n.html,a.data])) ?? []
    }))`);
    console.log('Accessibility screen', screen, JSON.stringify(result));
    assert.equal(result.violations.some(([id]) => id === 'aria-prohibited-attr'), false, screen + ' valid ARIA naming');
    assert.equal(result.violations.some(([id]) => id === 'color-contrast'), false, screen + ' text contrast');
  }
  async function primary(selector, state) {
    const measured = await ui(`(() => {
      const el=document.querySelector(${JSON.stringify(selector)}), css=getComputedStyle(el);
      const rgb=s=>s.match(/[\\d.]+/g).map(Number);
      const luminance=s=>rgb(s).reduce((sum,v,i)=>sum+[.2126,.7152,.0722][i]*(v<=10.31475?v/3294.6:((v/255+.055)/1.055)**2.4),0);
      const fg=css.color,bg=css.backgroundColor;
      if(!fg.startsWith('rgb(')||!bg.startsWith('rgb(')||css.backgroundImage!=='none') throw Error('Expected opaque solid fill');
      for(let p=el;p;p=p.parentElement)if(getComputedStyle(p).opacity!=='1')throw Error('Expected opaque control');
      const a=luminance(fg),b=luminance(bg);
      return {label:el.textContent,fg,bg,size:css.fontSize,weight:css.fontWeight,ratio:(Math.max(a,b)+.05)/(Math.min(a,b)+.05)};
    })()`);
    evidence.push({state,...measured});
    assert.ok(measured.ratio >= 4.5, JSON.stringify(measured));
  }

  await width(1440,900);
  const installed = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {source:`(${installReviewFixture.toString()})()`});
  await cdp.send('Page.reload');
  await waitUntil(()=>ui("!!window.fixtureSocket && window.fixtureSocket.readyState===1 && document.body?.innerText.includes('Set up game')"),30000,'hydrated fixture');
  await ui(axe);
  await scan('Fair Play idle');
  for (const mode of ['Fair Play','Analysis','Training']) {
    if (mode !== 'Fair Play') await click(mode);
    await primary('[data-live-actions] [data-variant=primary]','idle');
    await click('Set up');
    const submit = '[role=dialog] button[type=submit]';
    await scan(mode + ' setup');
    await primary(submit,'normal');
    if (mode === 'Fair Play') {
      await cdp.send('DOM.enable'); await cdp.send('CSS.enable');
      const {root} = await cdp.send('DOM.getDocument');
      const {nodeId} = await cdp.send('DOM.querySelector',{nodeId:root.nodeId,selector:submit});
      for (const state of ['hover','active']) {
        await cdp.send('CSS.forcePseudoState',{nodeId,forcedPseudoClasses:[state]});
        await primary(submit,state);
      }
      await cdp.send('CSS.forcePseudoState',{nodeId,forcedPseudoClasses:[]});
      await ui("document.querySelector('[aria-label=\"Close setup\"]').focus()");
      await pressDialogKey(cdp,'Tab',9,8);
      assert.ok(await ui(`document.activeElement.matches('${submit}:focus-visible') && getComputedStyle(document.activeElement).outlineStyle!=='none'`));
      await primary(submit,'keyboard focus');
      for(const [w,h] of [[1440,900],[1024,768],[390,844],[800,360],[720,450],[320,360]]) {
        await width(w,h);
        assert.ok(await ui(`(()=>{const b=document.querySelector('${submit}').getBoundingClientRect();return document.documentElement.scrollWidth<=innerWidth && b.left>=0 && b.right<=innerWidth && b.top>=0 && b.bottom<=innerHeight})()`), 'setup reflow '+w);
        if(w===1440||w===320) {
          const shot=await cdp.send('Page.captureScreenshot');
          writeFileSync(join(tmpdir(),`bitboard-h08-${runtime??'verify'}-${w}.png`),Buffer.from(shot.data,'base64'));
        }
      }
      // Native 400% zoom on a 1440-wide window also reduces available height.
      await width(360,238);
      for (const selector of ['[role=dialog] [aria-pressed=true]', submit]) {
        assert.ok(await ui(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          el.focus();
          el.scrollIntoView({block:'center'});
          const rect = el.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.x + rect.width/2, rect.y + rect.height/2);
          return el === document.activeElement && el.contains(hit) && rect.top >= 0 && rect.bottom <= innerHeight;
        })()`), 'reachable high-zoom setup control ' + selector);
      }
      await width(1440,900);
      await click('1+1'); await click('Start Fair Play');
      await waitUntil(()=>ui("!!document.querySelector('[aria-label*=\"active clock\"]')"),15000,'running clock');
      await scan('Fair Play active');
    } else if (mode==='Analysis') {
      await click('Load & Analyze');
      await waitUntil(()=>ui("!!document.querySelector('[data-analysis-snapshot-fen]')"),15000,'Analysis snapshot');
      await scan('Analysis active');
    } else {
      await setRange(cdp,'training-review-depth',1);
      await ui('window.holdInitialReview=true');
      await click('Start Training');
    }
  }
  console.log('Primary control measurements',JSON.stringify(evidence));
  const rootAt = ply => waitUntil(()=>ui(`window.lastFixtureResult?.purpose==='training-root-review' && window.lastFixtureResult.moves.length===${ply}`),30000,'root review at ply '+ply);
  await waitUntil(()=>ui('window.initialReviewComplete'),20000,'held initial evaluation');
  assert.ok(await ui("[...document.querySelectorAll('details')].some(e=>e.textContent.includes('No evaluation data'))"));
  await ui("window.holdInitialReview=false;window.initialReviewFrames.forEach(deliver=>deliver())");
  await ui("[...document.querySelectorAll('summary')].find(el=>el.textContent.includes('Evaluation history')).parentElement.open=true");
  const titles = () => ui("[...document.querySelectorAll('.recharts-area-dots circle title')].map(e=>e.textContent)");
  const expected = ['+0.30','+0.15',null,null,'-0.45','0.00','+M2','-0.85','-M1'];
  async function checkGraph(ply) {
    const labels=expected.slice(0,ply+1).flatMap((label,i)=>label===null?[]:[`Ply ${i}: ${label}`]);
    await waitUntil(async()=>JSON.stringify(await titles())===JSON.stringify(labels),5000,'graph markers '+JSON.stringify(labels));
    const paths=await ui("[...document.querySelectorAll('.recharts-area path[d]')].map(el=>el.getAttribute('d'))");
    assert.equal(paths.some(d=>/NaN|Infinity/.test(d)),false);
    if(ply>=4) {
      const line=await ui("document.querySelector('.recharts-area-curve')?.getAttribute('d')");
      assert.equal(line?.match(/M/g)?.length,2,'discontinuous step line '+line);
    }
  }
  await checkGraph(0);
  for(let ply=2;ply<=8;ply+=2) {
    const game=new Chess(messages(cdp,'sent','analyze').at(-1).message.fen);
    for(const uci of messages(cdp,'sent','analyze').at(-1).message.moves) game.move(uci);
    const next=game.moves({verbose:true}).find(m=>!m.promotion);
    await move(cdp,next.from,next.to);
    await rootAt(ply); await checkGraph(ply);
  }
  await scan('Training active');
  const original=await titles();
  await click('Flip board');assert.deepEqual(await titles(),original);
  await click('Undo last turn');await rootAt(6);await checkGraph(6);
  console.log('Graph fixture', JSON.stringify({positions:expected,markers:original,afterUndo:await titles()}));

  await ui(`window.toastOwner=document.querySelector('[role=status][aria-relevant=additions]');
    window.toastFocus=document.querySelector('button[aria-current=page]');window.toastFocus.focus();
    window.insertions=0;new MutationObserver(rs=>window.insertions+=rs.reduce((n,r)=>n+r.addedNodes.length,0)).observe(window.toastOwner,{childList:true});
    window.fixtureNotice=(code,message)=>window.fixtureSocket.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({type:'error',code,message})}));
    window.fixtureNotice('UNSUPPORTED_OPERATION','Fixture notice');window.fixtureNotice('UNSUPPORTED_OPERATION','Fixture notice');`);
  await waitUntil(()=>ui("window.toastOwner.textContent==='Fixture notice'"),3000,'polite toast');
  await ui("window.fixtureNotice('INVALID_MESSAGE','Fixture error')");
  await waitUntil(()=>ui("document.querySelector('[role=alert][aria-relevant=additions]').textContent==='Fixture error'"),3000,'urgent toast');
  const tree=await cdp.send('Accessibility.getFullAXTree');
  for(const role of ['alert','status']) assert.ok(tree.nodes.some(n=>n.role?.value===role && n.properties?.some(p=>p.name==='live'&&p.value.value===(role==='alert'?'assertive':'polite'))));
  assert.ok(await ui("window.toastOwner===document.querySelector('[role=status][aria-relevant=additions]') && window.toastFocus===document.activeElement && window.insertions===1"));
  await scan('notifications');
  await waitUntil(()=>ui("window.toastOwner.textContent==='' && document.querySelector('[role=alert][aria-relevant=additions]').textContent===''"),5000,'expired toasts');
  assert.equal(await ui("document.querySelector('.sr-only[role=alert]').textContent"),'Recovery unsuccessful. Your position is preserved.');
  await ui("[...document.querySelectorAll('button')].find(b=>b.textContent==='Retry connection').focus()");
  await pressDialogKey(cdp,'Enter',13);
  await waitUntil(()=>ui("document.querySelector('.sr-only[role=status]').textContent==='Engine ready.'"),15000,'usable after retry');
  await checkGraph(6);
  assert.ok(await ui("document.activeElement.matches('button[aria-current=page]')"));
  await cdp.send('Page.removeScriptToEvaluateOnNewDocument',installed);
}
