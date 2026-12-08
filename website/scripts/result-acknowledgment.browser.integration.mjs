import { exerciseTrainingAccessibility } from './training-accessibility.browser.mjs';
import { engineWireObservations } from './engine-wire-observations.mjs';
import { exerciseQueuedRecovery, managedChild } from './queued-recovery.browser.mjs';
import { exerciseGameState, terminalFixtureBook } from './game-state.browser.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const WebSocket = require('ws');
const { Chess } = require('chess.js');
const existingPort = process.env.BITBOARD_TEST_PORT;
const appPort = existingPort ? Number(existingPort) : 31_000 + (process.pid % 1_000);
assert.ok(Number.isInteger(appPort) && appPort > 0 && appPort < 65536);
const runtime = process.argv.find(arg => /^--runtime=(dev|prod)$/.test(arg))?.split('=')[1];
let ownedServer;
const wire = engineWireObservations();
const nativeBookMoves = [];

let debugPort;
const appUrl = `http://127.0.0.1:${appPort}/`;
const chromeBinary = process.env.CHROME_BIN || ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/opt/google/chrome/chrome'].find(existsSync);
const children = [];
const engineBinary = join(process.cwd(), '../engine/chess-engine');

if (!runtime && !existingPort && !existsSync('.next/BUILD_ID')) throw new Error('Run npm run build before the browser integration test.');
if (!existsSync(engineBinary)) throw new Error('Build engine/chess-engine before the browser integration test.');
if (!chromeBinary || !existsSync(chromeBinary)) throw new Error(`Chrome was not found at ${chromeBinary}. Set CHROME_BIN to override.`);

const profileDir = mkdtempSync(join(tmpdir(), 'bitboard-result-ack-'));
const counters = { panelOpenCount: 0, unexpectedPanelOpenCount: 0, controllerRemountCount: 0,
  horizontalOverflowCount: 0, staleApplicationAckCount: 0, staleAnalysisDisplayCount: 0, responsiveScreenshotsCaptured: 0 };

// Keep the original fail-fast assertions and count the actual sampled violations.
function checkObservation(counter, violated, description) {
  counters[counter] += Number(violated);
  assert.equal(violated, false, description);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const responsiveViewports = [
  [2560, 1600], [1920, 1080], [1600, 900], [1440, 900], [1366, 768], [1200, 800],
  [1024, 768], [834, 1194], [768, 1024], [932, 430], [844, 390], [800, 360],
  [430, 932], [390, 844], [360, 800],
];

async function waitUntil(check, timeoutMs, label) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function startProcess(command, args, options) {
  const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  child.stdout.on('data', chunk => process.stdout.write(String(chunk)));
  child.stderr.on('data', chunk => process.stderr.write(String(chunk)));
  return child;
}

async function createBrowserPage() {
  const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' });
  assert.equal(response.ok, true, `Chrome target creation failed: ${response.status}`);
  return response.json();
}

function connectCdp(url) {
  const socket = new WebSocket(url);
  const frames = [];
  const pending = new Map();
  let nextId = 0;
  socket.on('message', raw => {
    const message = JSON.parse(String(raw));
    wire.observe(message);
    if (message.id) {
      const call = pending.get(message.id);
      if (!call) return;
      pending.delete(message.id);
      if (message.error) call.reject(new Error(JSON.stringify(message.error)));
      else call.resolve(message.result);
      return;
    }
    if (message.method === 'Network.webSocketFrameSent' || message.method === 'Network.webSocketFrameReceived') {
      if (message.method === 'Network.webSocketFrameReceived') {
        try {
          const frame = JSON.parse(message.params.response.payloadData);
          if (frame.type === 'error' && frame.code === 'STALE_APPLICATION_ACK') counters.staleApplicationAckCount++;
        } catch { /* Development HMR can carry non-protocol frames. */ }
      }
      frames.push({
        socketId: message.params.requestId,
        direction: message.method.endsWith('Sent') ? 'sent' : 'received',
        timestamp: Date.now(),
        payload: message.params.response.payloadData,
      });
    }
  });
  return {
    socket,
    frames,
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
  };
}

async function evaluate(cdp, expression) {
  const response = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.text);
  return response.result.value;
}

async function clickButton(cdp, text) {
  const found = await evaluate(cdp, `(() => {
    const button = [...document.querySelectorAll('button')].find(item => item.textContent?.replace(/\\s+/g, ' ').trim().includes(${JSON.stringify(text)}));
    if (!button) return false;
    button.click();
    return true;
  })()`);
  assert.equal(found, true, `Button not found: ${text}`);
  await sleep(200);
}

async function assertArchitectureOpen(cdp) {
  // The portal mounts before the dialog focuses its close button on the next frame.
  await waitUntil(() => evaluate(cdp, `document.activeElement.matches('[role="dialog"] [aria-label="Close architecture"]')`), 2_000, 'initial focus on Close architecture');
  const opened = await evaluate(cdp, `(() => {
    const dialog = document.querySelector('[role="dialog"][aria-labelledby]');
    const close = dialog?.querySelector('[aria-label="Close architecture"]');
    return {
      modal: dialog?.getAttribute('aria-modal'),
      focusInside: dialog?.contains(document.activeElement),
      closeFocused: document.activeElement === close,
      shellInert: document.querySelector('[data-product-app-shell]')?.inert,
      bodyOverflow: document.body.style.overflow,
    };
  })()`);
  assert.deepEqual(opened, { modal: 'true', focusInside: true, closeFocused: true, shellInert: true, bodyOverflow: 'hidden' });
}

async function pressDialogKey(cdp, key, keyCode, modifiers = 0) {
  const params = { key, code: key, windowsVirtualKeyCode: keyCode, modifiers };
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...params });
  if (key === 'Enter') await cdp.send('Input.dispatchKeyEvent', { type: 'char', ...params, text: '\r' });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...params });
}

async function assertArchitectureClosed(cdp, previousOverflow) {
  await waitUntil(() => evaluate(cdp, `!document.querySelector('[role="dialog"]') && document.activeElement === window.__architectureTrigger`), 2_000, 'Architecture dismissal and focus restoration');
  assert.equal(await evaluate(cdp, `document.querySelector('[data-product-app-shell]').inert`), false, 'Architecture dialog left the shell inert');
  assert.equal(await evaluate(cdp, `document.body.style.overflow`), previousOverflow, 'Architecture dialog left the scroll lock active');
}

async function exerciseArchitectureDialog(cdp) {
  const trigger = await evaluate(cdp, `(() => {
    const button = [...document.querySelectorAll('button')].find(item => item.textContent?.trim() === 'Architecture');
    button?.focus();
    if (!button || document.activeElement !== button) return null;
    window.__architectureTrigger = button;
    const rect = button.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, previousOverflow: document.body.style.overflow };
  })()`);
  assert.ok(trigger, 'Architecture trigger was not keyboard focusable');

  await pressDialogKey(cdp, 'Enter', 13);
  await assertArchitectureOpen(cdp);
  for (const modifiers of [0, 8]) { // CDP Shift modifier
    await pressDialogKey(cdp, 'Tab', 9, modifiers);
    assert.equal(await evaluate(cdp, `document.querySelector('[role="dialog"]').contains(document.activeElement)`), true,
      `Architecture dialog lost focus on ${modifiers ? 'Shift+Tab' : 'Tab'}`);
  }
  await pressDialogKey(cdp, 'Escape', 27);
  await assertArchitectureClosed(cdp, trigger.previousOverflow);

  // Dismiss as soon as the portal appears, before its scheduled focus frame.
  // Sample restoration after that frame would have had a chance to steal focus.
  await evaluate(cdp, `(() => {
    window.__rapidArchitectureRestored = null;
    const observer = new MutationObserver(() => {
      const close = document.querySelector('[aria-label="Close architecture"]');
      if (!close) return;
      observer.disconnect();
      close.click();
      requestAnimationFrame(() => {
        window.__rapidArchitectureRestored = document.activeElement === window.__architectureTrigger;
      });
    });
    observer.observe(document.body, { childList: true });
    window.__architectureTrigger.click();
  })()`);
  await waitUntil(() => evaluate(cdp, 'window.__rapidArchitectureRestored !== null'), 2_000, 'frame after rapid Architecture dismissal');
  assert.equal(await evaluate(cdp, 'window.__rapidArchitectureRestored'), true, 'Rapid Architecture dismissal lost focus');
  await assertArchitectureClosed(cdp, trigger.previousOverflow);

  for (const type of ['mousePressed', 'mouseReleased']) {
    await cdp.send('Input.dispatchMouseEvent', { type, x: trigger.x, y: trigger.y, button: 'left', clickCount: 1 });
  }
  await assertArchitectureOpen(cdp);
  await pressDialogKey(cdp, 'Escape', 27);
  await assertArchitectureClosed(cdp, trigger.previousOverflow);
}

async function setRange(cdp, id, value) {
  const changed = await evaluate(cdp, `(() => {
    const input = document.getElementById(${JSON.stringify(id)});
    if (!(input instanceof HTMLInputElement)) return false;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, ${JSON.stringify(String(value))});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return input.value === ${JSON.stringify(String(value))};
  })()`);
  assert.equal(changed, true, `Range not found: ${id}`);
}

async function setTextArea(cdp, id, value) {
  const changed = await evaluate(cdp, `(() => {
    const input = document.getElementById(${JSON.stringify(id)});
    if (!(input instanceof HTMLTextAreaElement)) return false;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return input.value === ${JSON.stringify(value)};
  })()`);
  assert.equal(changed, true, `Textarea not found: ${id}`);
}

async function clickAnalysisLineCount(cdp, value) {
  const clicked = await evaluate(cdp, `(() => {
    const fieldset = [...document.querySelectorAll('fieldset')].find(item => item.textContent?.includes('Lines'));
    const button = fieldset && [...fieldset.querySelectorAll('button')].find(item => item.textContent?.trim() === ${JSON.stringify(String(value))});
    if (!(button instanceof HTMLButtonElement)) return false;
    button.click();
    return true;
  })()`);
  assert.equal(clicked, true, `Analysis line count not found: ${value}`);
  await sleep(200);
}

async function move(cdp, from, to, finalSettleMs = 100) {
  for (const [index, square] of [from, to].entries()) {
    const clicked = await evaluate(cdp, `(() => {
      const element = document.querySelector('[data-square=${JSON.stringify(square)}]');
      if (!element) return false;
      element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      return true;
    })()`);
    assert.equal(clicked, true, `Square not found: ${square}`);
    await sleep(index === 0 ? 100 : finalSettleMs);
  }
}

async function fairClockState(cdp) {
  return evaluate(cdp, `(() => {
    const panel = document.querySelector('[aria-labelledby="fair-play-clocks-title"]');
    if (!(panel instanceof HTMLElement)) return null;
    const clocks = [...panel.querySelectorAll('time')].map(time => ({
      label: time.parentElement?.getAttribute('aria-label') ?? '',
      value: time.textContent?.trim() ?? '',
    }));
    const status = panel.querySelector('[id="fair-play-clocks-title"]')?.parentElement?.querySelector('span')?.textContent?.trim() ?? '';
    return { status, clocks };
  })()`);
}

function clockSeconds(value) {
  const parts = value.split(':').map(Number);
  return parts.length === 2 && parts.every(Number.isFinite) ? parts[0] * 60 + parts[1] : null;
}

async function startClockTransitionObserver(cdp) {
  return evaluate(cdp, `(() => {
    window.__fairClockTransitions = [];
    window.__fairClockObserver?.disconnect();
    const panel = document.querySelector('[aria-labelledby="fair-play-clocks-title"]');
    if (!panel) return false;
    const record = () => window.__fairClockTransitions.push([...panel.querySelectorAll('[aria-label*="clock"]')].map(item => item.getAttribute('aria-label')));
    window.__fairClockObserver = new MutationObserver(record);
    window.__fairClockObserver.observe(panel, { attributes: true, attributeFilter: ['aria-label'], subtree: true });
    record();
    return true;
  })()`);
}

async function responsivePanelLayout(cdp) {
  return evaluate(cdp, `(() => {
    const root = document.querySelector('[data-responsive-session-panel]');
    const strip = document.querySelector('[data-compact-status]');
    const panel = root?.querySelector('[aria-label$="session details"]');
    if (!(root instanceof HTMLElement) || !(strip instanceof HTMLElement) || !(panel instanceof HTMLElement)) return null;
    const visible = element => { const style = getComputedStyle(element); const rect = element.getBoundingClientRect(); return style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0; };
    return {
      expanded: root.dataset.expanded,
      mobile: root.dataset.mobile,
      stripVisible: visible(strip),
      panelVisible: visible(panel),
      panelRole: panel.getAttribute('role'),
      panelAriaHidden: panel.getAttribute('aria-hidden'),
      bodyOverflow: document.body.style.overflow,
      backdrop: Boolean(document.querySelector('[class*="backdrop"]')),
    };
  })()`);
}

async function assertResponsivePanelLayout(cdp, width, sessionEngaged) {
  const layout = await responsivePanelLayout(cdp);
  assert.ok(layout, `Responsive session panel missing at ${width}px`);
  if (width >= 1200) {
    assert.equal(layout.stripVisible, false, `Desktop compact strip visible at ${width}px`);
    assert.equal(layout.panelVisible, true, `Desktop persistent sidebar hidden at ${width}px`);
  } else if (!sessionEngaged) {
    assert.equal(layout.stripVisible, false, `Idle compact strip visible at ${width}px`);
    checkObservation('unexpectedPanelOpenCount', layout.panelVisible, `Idle compact panel visible at ${width}px`);
  } else {
    assert.equal(layout.stripVisible, true, `Compact status strip hidden at ${width}px`);
    checkObservation('unexpectedPanelOpenCount', layout.panelVisible, `Collapsed panel visible at ${width}px`);
    assert.equal(layout.panelAriaHidden, 'true', `Collapsed panel not hidden semantically at ${width}px`);
  }
}

async function exerciseResponsivePanel(cdp, modeLabel) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await sleep(100);
  await evaluate(cdp, `window.__responsiveShellSentinel = document.querySelector('[data-product-app-shell]'); true`);
  await evaluate(cdp, `window.__responsiveBoardSentinel = document.querySelector('[aria-label="Chessboard"]'); window.__responsiveSidebarSentinel = document.querySelector('[aria-label="Session panel"]'); true`);
  const opened = await evaluate(cdp, `(() => { const button = document.querySelector('[data-compact-status]'); if (!(button instanceof HTMLButtonElement)) return false; button.click(); return true; })()`);
  assert.equal(opened, true, `${modeLabel} compact status could not open panel`);
  await waitUntil(async () => (await responsivePanelLayout(cdp))?.expanded === 'true', 2_000, `${modeLabel} mobile panel expansion`);
  let panel = await responsivePanelLayout(cdp);
  counters.panelOpenCount += Number(panel.expanded === 'true');
  assert.equal(panel.panelRole, 'dialog');
  assert.equal(panel.panelVisible, true);
  assert.equal(panel.bodyOverflow, 'hidden');
  assert.equal(panel.backdrop, true);
  checkObservation('controllerRemountCount', !await evaluate(cdp, `window.__responsiveShellSentinel === document.querySelector('[data-product-app-shell]')`), `${modeLabel} shell remounted while opening panel`);
  checkObservation('controllerRemountCount', !await evaluate(cdp, `window.__responsiveBoardSentinel === document.querySelector('[aria-label="Chessboard"]')`), `${modeLabel} board region remounted while opening panel`);
  checkObservation('controllerRemountCount', !await evaluate(cdp, `window.__responsiveSidebarSentinel === document.querySelector('[aria-label="Session panel"]')`), `${modeLabel} sidebar region remounted while opening panel`);
  let screenshot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 35, captureBeyondViewport: false });
  assert.ok(screenshot.data.length > 100, `${modeLabel} mobile expanded screenshot failed`);
  counters.responsiveScreenshotsCaptured++;
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
  await waitUntil(async () => (await responsivePanelLayout(cdp))?.expanded === 'false', 2_000, `${modeLabel} Escape collapse`);
  await waitUntil(() => evaluate(cdp, `document.activeElement === document.querySelector('[data-compact-status]')`), 2_000, `${modeLabel} focus restoration to strip`);

  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 834, height: 1194, deviceScaleFactor: 1, mobile: false });
  await waitUntil(async () => (await responsivePanelLayout(cdp))?.mobile === 'false', 2_000, `${modeLabel} tablet media state`);
  await evaluate(cdp, `document.querySelector('[data-compact-status]')?.click()`);
  await waitUntil(async () => (await responsivePanelLayout(cdp))?.expanded === 'true', 2_000, `${modeLabel} tablet panel expansion`);
  panel = await responsivePanelLayout(cdp);
  counters.panelOpenCount += Number(panel.expanded === 'true');
  assert.equal(panel.panelRole, 'region');
  assert.equal(panel.bodyOverflow, '');
  screenshot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 35, captureBeyondViewport: false });
  assert.ok(screenshot.data.length > 100, `${modeLabel} tablet expanded screenshot failed`);
  counters.responsiveScreenshotsCaptured++;
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1194, height: 834, deviceScaleFactor: 1, mobile: false });
  await sleep(100);
  assert.equal((await responsivePanelLayout(cdp)).expanded, 'true', `${modeLabel} panel state changed across orientation`);
  checkObservation('controllerRemountCount', !await evaluate(cdp, `window.__responsiveShellSentinel === document.querySelector('[data-product-app-shell]')`), `${modeLabel} shell remounted across orientation`);
  checkObservation('controllerRemountCount', !await evaluate(cdp, `window.__responsiveBoardSentinel === document.querySelector('[aria-label="Chessboard"]')`), `${modeLabel} board region remounted across orientation`);
  checkObservation('controllerRemountCount', !await evaluate(cdp, `window.__responsiveSidebarSentinel === document.querySelector('[aria-label="Session panel"]')`), `${modeLabel} sidebar region remounted across orientation`);
  await evaluate(cdp, `document.querySelector('[aria-label="Collapse session panel"]')?.click()`);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
}

async function exerciseFullscreen(cdp, width, height) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 768 });
  await evaluate(cdp, `window.__fullscreenShellSentinel = document.querySelector('[data-product-app-shell]'); true`);
  await cdp.send('Page.bringToFront');
  const entered = await cdp.send('Runtime.evaluate', { expression: 'document.documentElement.requestFullscreen().then(() => true).catch(error => error.message)', awaitPromise: true, returnByValue: true, userGesture: true });
  assert.equal(entered.result.value, true, `Fullscreen entry failed at ${width}x${height}`);
  await waitUntil(() => evaluate(cdp, `document.querySelector('[data-product-app-shell]')?.getAttribute('data-fullscreen') === 'true'`), 2_000, 'fullscreen shell state');
  const state = await evaluate(cdp, `(() => ({
    sameShell: window.__fullscreenShellSentinel === document.querySelector('[data-product-app-shell]'),
    headerDisplay: getComputedStyle(document.querySelector('[data-product-app-shell] > header')).display,
    footerDisplay: getComputedStyle(document.querySelector('[data-product-app-shell] > footer')).display,
    horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
  }))()`);
  checkObservation('controllerRemountCount', !state.sameShell, 'Fullscreen remounted the application shell');
  assert.equal(state.headerDisplay, 'none');
  assert.equal(state.footerDisplay, 'none');
  checkObservation('horizontalOverflowCount', state.horizontalOverflow);
  const screenshot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 35, captureBeyondViewport: false });
  assert.ok(screenshot.data.length > 100);
  counters.responsiveScreenshotsCaptured++;
  await cdp.send('Runtime.evaluate', { expression: 'document.exitFullscreen()', awaitPromise: true, userGesture: true });
  await waitUntil(() => evaluate(cdp, `document.querySelector('[data-product-app-shell]')?.getAttribute('data-fullscreen') === 'false'`), 2_000, 'fullscreen exit');
  checkObservation('controllerRemountCount', !await evaluate(cdp, `window.__fullscreenShellSentinel === document.querySelector('[data-product-app-shell]')`), 'Fullscreen exit remounted shell');
}

async function verifyFairPlayResponsiveLayout(cdp, expectedState) {
  for (const [width, height] of responsiveViewports) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 768 });
    await sleep(80);
    const layout = await evaluate(cdp, `(() => {
      const sidebar = document.querySelector('[data-fair-play-state]');
      if (!(sidebar instanceof HTMLElement)) return null;
      const rect = sidebar.getBoundingClientRect();
      return {
        state: sidebar.dataset.fairPlayState,
        horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        left: rect.left,
        right: rect.right,
        viewportWidth: window.innerWidth,
        sharedHistory: Boolean(sidebar.querySelector('[data-live-history]')),
        sharedEvaluation: Boolean(sidebar.querySelector('[data-live-evaluation]')),
        sharedPv: Boolean(sidebar.querySelector('[data-live-pv]')),
        sharedMetrics: Boolean(sidebar.querySelector('[data-live-metrics]')),
        sharedActions: Boolean(sidebar.querySelector('[data-live-actions]')),
      };
    })()`);
    assert.ok(layout, `Fair Play sidebar missing at ${width}x${height}`);
    assert.equal(layout.state, expectedState, `Unexpected Fair Play state at ${width}x${height}`);
    checkObservation('horizontalOverflowCount', layout.horizontalOverflow, `Fair Play horizontal overflow at ${width}x${height}`);
    assert.ok(layout.left >= -1 && layout.right <= layout.viewportWidth + 1, `Fair Play sidebar clipped at ${width}x${height}`);
    assert.equal(layout.sharedActions, true, `Shared Fair Play actions missing at ${width}x${height}`);
    if (expectedState !== 'idle') assert.equal(layout.sharedHistory, true, `Shared Fair Play history missing at ${width}x${height}`);
    assert.equal(layout.sharedEvaluation, false, 'Fair Play must not render shared evaluation');
    assert.equal(layout.sharedPv, false, 'Fair Play must not render shared PV');
    assert.equal(layout.sharedMetrics, false, 'Fair Play must not render shared engine metrics');
    await assertResponsivePanelLayout(cdp, width, expectedState !== 'idle');
    const screenshot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 35, captureBeyondViewport: false });
    assert.ok(screenshot.data.length > 100, `Fair Play screenshot capture failed at ${width}x${height}`);
    counters.responsiveScreenshotsCaptured++;
  }
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
}

async function verifyTrainingResponsiveLayout(cdp, expectedState) {
  for (const [width, height] of responsiveViewports) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 768 });
    await sleep(80);
    const layout = await evaluate(cdp, `(() => {
      const sidebar = document.querySelector('[data-training-state]');
      if (!(sidebar instanceof HTMLElement)) return null;
      const rect = sidebar.getBoundingClientRect();
      return {
        state: sidebar.dataset.trainingState,
        horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        left: rect.left,
        right: rect.right,
        viewportWidth: window.innerWidth,
        documentHeight: document.documentElement.scrollHeight,
        sharedHistory: Boolean(sidebar.querySelector('[data-live-history]')),
        sharedEvaluation: Boolean(sidebar.querySelector('[data-live-evaluation]')),
        sharedPv: Boolean(sidebar.querySelector('[data-live-pv]')),
        sharedMetrics: Boolean(sidebar.querySelector('[data-live-metrics]')),
        sharedStatus: Boolean(sidebar.querySelector('[data-live-status]')),
        sharedActions: Boolean(sidebar.querySelector('[data-live-actions]')),
      };
    })()`);
    assert.ok(layout, `Training sidebar missing at ${width}x${height}`);
    assert.equal(layout.state, expectedState, `Unexpected Training state at ${width}x${height}`);
    checkObservation('horizontalOverflowCount', layout.horizontalOverflow, `Horizontal overflow at ${width}x${height}`);
    assert.ok(layout.left >= -1 && layout.right <= layout.viewportWidth + 1, `Sidebar clipped at ${width}x${height}`);
    assert.equal(layout.sharedActions, true, `Shared Training actions missing at ${width}x${height}`);
    if (expectedState !== 'idle') {
      assert.equal(layout.sharedHistory, true, `Shared Training history missing at ${width}x${height}`);
      assert.equal(layout.sharedEvaluation, true, `Shared Training evaluation missing at ${width}x${height}`);
      assert.equal(layout.sharedPv, true, `Shared Training PV missing at ${width}x${height}`);
      assert.equal(layout.sharedMetrics, true, `Shared Training metrics missing at ${width}x${height}`);
      assert.equal(layout.sharedStatus, true, `Shared Training status missing at ${width}x${height}`);
    }
    await assertResponsivePanelLayout(cdp, width, expectedState !== 'idle');
    const screenshot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 35, captureBeyondViewport: false });
    assert.ok(screenshot.data.length > 100, `Screenshot capture failed at ${width}x${height}`);
    counters.responsiveScreenshotsCaptured++;
  }
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
}

async function verifyAnalysisResponsiveLayout(cdp, expectedState) {
  for (const [width, height] of responsiveViewports) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 768 });
    await sleep(80);
    const layout = await evaluate(cdp, `(() => {
      const sidebar = document.querySelector('[data-analysis-state]');
      if (!(sidebar instanceof HTMLElement)) return null;
      const rect = sidebar.getBoundingClientRect();
      return {
        state: sidebar.dataset.analysisState,
        horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        left: rect.left,
        right: rect.right,
        viewportWidth: window.innerWidth,
        sharedHistory: Boolean(sidebar.querySelector('[data-live-history]')),
        sharedEvaluation: Boolean(sidebar.querySelector('[data-live-evaluation]')),
        sharedPv: Boolean(sidebar.querySelector('[data-live-pv]')),
        sharedMetrics: Boolean(sidebar.querySelector('[data-live-metrics]')),
        sharedStatus: Boolean(sidebar.querySelector('[data-live-status]')),
        sharedActions: Boolean(sidebar.querySelector('[data-live-actions]')),
        notation: sidebar.querySelector('[data-live-pv] li')?.getAttribute('data-notation') ?? null,
      };
    })()`);
    assert.ok(layout, `Analysis sidebar missing at ${width}x${height}`);
    assert.equal(layout.state, expectedState, `Unexpected Analysis state at ${width}x${height}`);
    checkObservation('horizontalOverflowCount', layout.horizontalOverflow, `Analysis horizontal overflow at ${width}x${height}`);
    assert.ok(layout.left >= -1 && layout.right <= layout.viewportWidth + 1, `Analysis sidebar clipped at ${width}x${height}`);
    assert.equal(layout.sharedActions, true, `Shared Analysis actions missing at ${width}x${height}`);
    if (expectedState !== 'idle') {
      assert.equal(layout.sharedHistory, true, `Shared Analysis history missing at ${width}x${height}`);
      assert.equal(layout.sharedEvaluation, true, `Shared Analysis evaluation missing at ${width}x${height}`);
      assert.equal(layout.sharedPv, true, `Shared Analysis PV missing at ${width}x${height}`);
      assert.equal(layout.sharedMetrics, true, `Shared Analysis metrics missing at ${width}x${height}`);
      assert.equal(layout.sharedStatus, true, `Shared Analysis status missing at ${width}x${height}`);
      assert.ok(layout.notation === 'SAN' || layout.notation === 'UCI', `Analysis PV notation missing at ${width}x${height}`);
    }
    await assertResponsivePanelLayout(cdp, width, expectedState !== 'idle');
    const screenshot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 35, captureBeyondViewport: false });
    assert.ok(screenshot.data.length > 100, `Analysis screenshot capture failed at ${width}x${height}`);
    counters.responsiveScreenshotsCaptured++;
  }
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
}

async function assertCurrentAnalysisSnapshot(cdp) {
  const latestRequest = messages(cdp, 'sent', 'analyze').filter(frame => frame.message.purpose === 'analysis').at(-1)?.message;
  assert.ok(latestRequest, 'No Analysis request was sent');
  const root = new Chess(latestRequest.fen);
  for (const move of latestRequest.moves) root.move(move);
  const expectedFen = root.fen();
  try {
    await waitUntil(() => evaluate(cdp, `(() => {
      const sidebar = document.querySelector('[data-analysis-state]');
      return sidebar?.getAttribute('data-analysis-request-id') === ${JSON.stringify(String(latestRequest.requestId))}
        && sidebar?.getAttribute('data-analysis-snapshot-fen') === ${JSON.stringify(expectedFen)};
    })()`), 20_000, `current Analysis snapshot ${latestRequest.requestId}`);
  } catch (error) {
    const displayed = await evaluate(cdp, `(() => {
      const sidebar = document.querySelector('[data-analysis-state]');
      return { state: sidebar?.getAttribute('data-analysis-state'), requestId: sidebar?.getAttribute('data-analysis-request-id'), fen: sidebar?.getAttribute('data-analysis-snapshot-fen') };
    })()`);
    const received = parsedFrames(cdp, 'received').filter(frame => frame.message.requestId === latestRequest.requestId).map(frame => frame.message.type);
    const analysisRequests = messages(cdp, 'sent', 'analyze').filter(frame => frame.message.purpose === 'analysis').map(frame => frame.message.requestId);
    throw new Error(`${error.message}; request=${JSON.stringify(latestRequest)}; analysisRequests=${JSON.stringify(analysisRequests)}; received=${JSON.stringify(received)}; displayed=${JSON.stringify(displayed)}`);
  }
  const displayed = await evaluate(cdp, `(() => {
    const sidebar = document.querySelector('[data-analysis-state]');
    if (!(sidebar instanceof HTMLElement)) return null;
    return { requestId: Number(sidebar.dataset.analysisRequestId), fen: sidebar.dataset.analysisSnapshotFen };
  })()`);
  checkObservation('staleAnalysisDisplayCount', displayed?.requestId !== latestRequest.requestId || displayed?.fen !== expectedFen, 'Analysis displayed another position');
  assert.deepEqual(displayed, { requestId: latestRequest.requestId, fen: expectedFen });
}

const parsedFrames = (cdp, direction) => cdp.frames
  .filter(frame => frame.direction === direction)
  .map(frame => {
    try { return { ...frame, message: JSON.parse(frame.payload) }; } catch { return null; }
  })
  .filter(Boolean);

const messages = (cdp, direction, type) => parsedFrames(cdp, direction)
  .filter(frame => frame.message.type === type);

async function configureTraining(cdp, reviewDepth = 2, selectMode = true) {
  if (selectMode) await clickButton(cdp, 'Training');
  await clickButton(cdp, 'Set up');
  await setRange(cdp, 'training-review-depth', reviewDepth);
  await clickButton(cdp, 'Start Training');
  await waitUntil(() => messages(cdp, 'received', 'bestmove').length >= 1, 20_000, 'Training root review');
}

async function checkManagedHashOverWebSocket() {
  const socket = new WebSocket(`ws://127.0.0.1:${appPort}/api/engine`);
  const frames = [];
  let failure;
  socket.on('error', error => { failure = error; });
  socket.on('message', raw => frames.push(JSON.parse(String(raw))));
  const waitFor = type => waitUntil(() => {
    if (failure) throw failure;
    return frames.some(frame => frame.type === type);
  }, 15_000, `resource check ${type}`);
  try {
    await waitFor('ready');
    socket.send(JSON.stringify({ type: 'setoption', name: 'Hash', value: 8 }));
    await waitFor('error');
    assert.equal(frames.find(frame => frame.type === 'error').code, 'INVALID_OPTION');
    frames.length = 0;
    socket.send(JSON.stringify({ type: 'newgame' }));
    await waitFor('ready');
    if (process.argv.includes('--book-fixture')) {
      // Same Polyglot key as 1.Nf3, restored directly beyond the managed BookDepth.
      const fen = 'rnbqkbnr/pppppppp/8/8/8/5N2/PPPPPPPP/RNBQKB1R b KQkq - 1 51';
      socket.send(JSON.stringify({ type: 'setoption', name: 'OwnBook', value: true }));
      socket.send(JSON.stringify({ type: 'position', fen, moves: [], requestId: 1 }));
      await waitFor('position-ready');
      assert.equal(frames.find(frame => frame.type === 'position-ready').positionFen, fen);
      socket.send(JSON.stringify({ type: 'move', requestId: 2, purpose: 'opponent',
        fen, moves: [], depth: 2, multiPv: 1, difficulty: 'standard', ponder: false }));
      await waitFor('bestmove');
      const result = frames.find(frame => frame.type === 'bestmove');
      assert.equal(result.source, undefined);
      assert.ok(!nativeBookMoves.some(hit => hit.sessionId === result.sessionId));
      const game = new Chess(fen);
      game.move(result.move);
      socket.send(JSON.stringify({ type: 'resultAck', requestId: 2,
        positionKey: result.positionKey, applied: true, oldFen: fen, newFen: game.fen() }));
      await waitFor('move-applied');
      console.log('Restored ply 101 confirmed and searched with an available book entry');
    }
    socket.send(JSON.stringify({ type: 'releaseSession' }));
    await waitFor('released');
  } finally {
    socket.close();
  }
}

async function run() {
  if (!existingPort) {
    const fixtureEnvironment = {};
    if (process.argv.includes('--book-fixture')) {
      fixtureEnvironment.DEBUG = 'true';
      fixtureEnvironment.BOOK_PATH = join(profileDir, 'terminal-book.bin');
      writeFileSync(fixtureEnvironment.BOOK_PATH, terminalFixtureBook());
    }
    const server = startProcess(runtime ? 'make' : process.execPath, runtime ? ['-C', '..', runtime] : ['dist/server.js'], {
      detached: Boolean(runtime),
      cwd: process.cwd(),
      env: { ...process.env, NODE_ENV: 'production', PORT: String(appPort), BITBOARD_HOST: '127.0.0.1', ENGINE_PATH: engineBinary, BITBOARD_ENGINE_COUNT: '1', ...fixtureEnvironment },
    });
    ownedServer = server;
    if (process.argv.includes('--book-fixture')) {
      let pending = '';
      server.stdout.on('data', chunk => {
        const lines = (pending + chunk.toString()).split('\n');
        pending = lines.pop();
        for (const line of lines) {
          const match = /^\[Engine ([^\]]+)\] info string book move (\w+) candidates /.exec(line);
          if (match) nativeBookMoves.push({ sessionId: match[1], move: match[2] });
        }
      });
    }
    let listening = false;
    server.stdout.on('data', chunk => { if (String(chunk).includes(`Bitboard ${runtime === 'dev' ? 'development' : 'production'} listening`)) listening = true; });
    await waitUntil(() => {
      if (server.exitCode !== null || server.signalCode) throw new Error('Test application exited before listening');
      return listening;
    }, 20_000, 'owned production listener');
  }
  await waitUntil(async () => {
    try { return (await fetch(appUrl)).ok; } catch { return false; }
  }, 20_000, 'application server');

  await checkManagedHashOverWebSocket();

  startProcess(chromeBinary, [
    '--headless=new', '--no-sandbox', '--disable-gpu',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ], { cwd: process.cwd(), env: process.env });
  await waitUntil(async () => {
    try {
      debugPort = Number(readFileSync(join(profileDir, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
      return (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).ok;
    } catch { return false; }
  }, 10_000, 'Chrome debugging endpoint');

  const target = await createBrowserPage();
  const cdp = connectCdp(target.webSocketDebuggerUrl);
  await new Promise(resolve => cdp.socket.once('open', resolve));
  await Promise.all([cdp.send('Page.enable'), cdp.send('Runtime.enable'), cdp.send('Network.enable')]);
  await cdp.send('Page.navigate', { url: appUrl });
  await waitUntil(() => messages(cdp, 'received', 'ready').length > 0, 30_000, 'hydrated page and ready engine');
  await waitUntil(() => evaluate(cdp, `document.body?.innerText.includes('Fair Play') ?? false`), 10_000, 'application page');
  const testAccessibility = () => exerciseTrainingAccessibility(cdp, { evaluate, clickButton, move, setRange, messages, waitUntil, pressDialogKey, runtime });
  if (process.argv.includes('--h08-only')) {
    await testAccessibility();
    await cdp.send('Page.close');
    return;
  }
  const testGameState = () => exerciseGameState(cdp, { evaluate, clickButton, move, setRange, setTextArea, waitUntil, messages, fairClockState, clockSeconds, nativeBookMoves }, process.argv.includes('--book-fixture'));
  const testQueue = () => exerciseQueuedRecovery(cdp, {
    appUrl, evaluate, clickButton, move, setTextArea, setRange, clickAnalysisLineCount,
    fairClockState, waitUntil, messages, exerciseFullscreen,
    saveEvidence: runtime && (async () => {
      const shot = await cdp.send('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false});
      writeFileSync(join(tmpdir(), `bitboard-h04-${runtime}-queued.png`), Buffer.from(shot.data, 'base64'));
    }),
    terminateChild: ownedServer && process.platform === 'linux'
      ? () => process.kill(managedChild(ownedServer, engineBinary), 'SIGTERM') : null,
  });
  if (process.argv.includes('--recovery-queue')) {
    await testQueue();
    if (process.argv.includes('--game-state-only')) await testGameState();
    await cdp.send('Page.close'); return;
  }
  if (process.argv.includes('--game-state-only') || process.argv.includes('--book-fixture')) {
    await testGameState();
    await cdp.send('Page.close');
    return;
  }
  const accessiblePiece = await evaluate(cdp, `(() => {
    const piece = document.querySelector('[data-piece]');
    const control = piece?.closest('[role="button"]');
    return { name: control?.textContent?.replace(/\\s+/g, ' ').trim(), tabIndex: control?.getAttribute('tabindex') };
  })()`);
  assert.match(accessiblePiece.name ?? '', /^(White|Black) (pawn|knight|bishop|rook|queen|king) on [a-h][1-8]$/);
  assert.equal(accessiblePiece.tabIndex, '0');
  await exerciseArchitectureDialog(cdp);

  // Fair Play: the shared history/actions remain policy-restricted, including after completion.
  await verifyFairPlayResponsiveLayout(cdp, 'idle');
  await clickButton(cdp, 'Set up game');
  await clickButton(cdp, '1+1');
  await clickButton(cdp, 'Advanced settings');
  const openingBookDisabled = await evaluate(cdp, `(() => {
    const label = [...document.querySelectorAll('label')].find(item => item.textContent?.includes('Opening book'));
    const checkbox = label?.querySelector('input[type="checkbox"]');
    if (checkbox instanceof HTMLInputElement && checkbox.checked) checkbox.click();
    return checkbox instanceof HTMLInputElement && !checkbox.checked;
  })()`);
  assert.equal(openingBookDisabled, true, 'Opening book could not be disabled for clock transfer coverage');
  await clickButton(cdp, 'Start Fair Play');
  await waitUntil(() => evaluate(cdp, `document.querySelector('[data-fair-play-state]')?.getAttribute('data-fair-play-state') === 'active'`), 10_000, 'active Fair Play session');
  await waitUntil(async () => {
    const clocks = await fairClockState(cdp);
    return clocks?.status === 'Clock running' && clocks.clocks.some(clock => clock.label.startsWith('You,') && clock.label.includes('active clock'));
  }, 10_000, 'initial player clock start');
  const initialPlayerClock = clockSeconds((await fairClockState(cdp)).clocks.find(clock => clock.label.startsWith('You,'))?.value ?? '');
  await sleep(1_200);
  const tickingPlayerClock = clockSeconds((await fairClockState(cdp)).clocks.find(clock => clock.label.startsWith('You,'))?.value ?? '');
  assert.ok(initialPlayerClock !== null && tickingPlayerClock !== null && tickingPlayerClock < initialPlayerClock, 'Player clock did not count down');
  assert.equal(await startClockTransitionObserver(cdp), true, 'Fair Play clock observer could not start');
  await move(cdp, 'e2', 'e4', 0);
  const opponentRequestsAfterMove = messages(cdp, 'sent', 'move').length;
  await move(cdp, 'd2', 'd4', 0);
  assert.equal(messages(cdp, 'sent', 'move').length, opponentRequestsAfterMove, 'Rapid second player move started another engine request');
  await waitUntil(() => messages(cdp, 'sent', 'resultAck').length === 1, 20_000, 'Fair Play result acknowledgment');
  try {
    await waitUntil(async () => (await fairClockState(cdp))?.clocks.some(clock => clock.label.startsWith('You,') && clock.label.includes('active clock')), 5_000, 'player clock after engine reply');
  } catch (error) {
    const clocks = await fairClockState(cdp);
    const fairState = await evaluate(cdp, `document.querySelector('[data-fair-play-state]')?.getAttribute('data-fair-play-state')`);
    const transitions = await evaluate(cdp, `window.__fairClockTransitions`);
    const lifecycleFrames = parsedFrames(cdp, 'received').filter(frame => ['search-started', 'bestmove', 'move-applied', 'error'].includes(frame.message.type)).map(frame => ({ type: frame.message.type, requestId: frame.message.requestId }));
    throw new Error(`${error.message}; fairState=${fairState}; clocks=${JSON.stringify(clocks)}; transitions=${JSON.stringify(transitions)}; frames=${JSON.stringify(lifecycleFrames)}`);
  }
  const incrementedPlayerClock = clockSeconds((await fairClockState(cdp)).clocks.find(clock => clock.label.startsWith('You,'))?.value ?? '');
  assert.ok(incrementedPlayerClock !== null && incrementedPlayerClock >= tickingPlayerClock, 'Player increment was not applied');
  const clockTransitions = await evaluate(cdp, `window.__fairClockObserver?.disconnect(); window.__fairClockTransitions`);
  assert.equal(clockTransitions.flat().some(label => label?.startsWith('Engine,') && label.includes('active clock')), true, 'Engine clock ownership was never rendered');
  await verifyFairPlayResponsiveLayout(cdp, 'active');
  await exerciseResponsivePanel(cdp, 'Fair Play');
  await exerciseFullscreen(cdp, 1440, 900);
  await exerciseFullscreen(cdp, 390, 844);
  await clickButton(cdp, 'Resign');
  await clickButton(cdp, 'Confirm resign');
  await waitUntil(() => evaluate(cdp, `document.querySelector('[data-fair-play-state]')?.getAttribute('data-fair-play-state') === 'completed'`), 5_000, 'completed Fair Play session');
  await verifyFairPlayResponsiveLayout(cdp, 'completed');
  cdp.frames.length = 0;

  // Training: review is informational; only the opponent move is acknowledged once.
  await clickButton(cdp, 'Training');
  await verifyTrainingResponsiveLayout(cdp, 'idle');
  await configureTraining(cdp, 2, false);
  const firstRoot = messages(cdp, 'received', 'bestmove').at(-1).message;
  await move(cdp, 'e2', 'e4');
  await waitUntil(() => messages(cdp, 'sent', 'analyze').some(frame => frame.message.purpose === 'training-result-review'), 10_000, 'Training result review request');
  await waitUntil(() => messages(cdp, 'sent', 'move').length === 1, 20_000, 'Training opponent search');
  await waitUntil(() => messages(cdp, 'sent', 'resultAck').length === 1, 20_000, 'Training result acknowledgment');
  await waitUntil(() => messages(cdp, 'received', 'move-applied').length === 1, 10_000, 'move-applied response');
  const acknowledgment = messages(cdp, 'sent', 'resultAck')[0].message;
  const applied = messages(cdp, 'received', 'move-applied')[0].message;
  assert.equal(acknowledgment.requestId, applied.requestId);
  assert.equal(acknowledgment.positionKey, applied.positionKey);
  assert.equal(acknowledgment.applied, true);
  assert.equal(messages(cdp, 'received', 'error').some(frame => frame.message.code === 'STALE_APPLICATION_ACK'), false);
  assert.equal(messages(cdp, 'sent', 'resultAck').some(frame => frame.message.requestId === firstRoot.requestId), false);
  await verifyTrainingResponsiveLayout(cdp, 'player-turn');
  await exerciseResponsivePanel(cdp, 'Training');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await evaluate(cdp, `document.querySelector('[data-compact-status]')?.click()`);
  counters.panelOpenCount += Number((await responsivePanelLayout(cdp)).expanded === 'true');
  const hintsBefore = messages(cdp, 'sent', 'analyze').filter(frame => frame.message.purpose === 'training-hint').length;
  await clickButton(cdp, 'Request hint');
  await waitUntil(() => evaluate(cdp, `document.body.innerText.includes('Next hint') && !document.body.innerText.includes('Preparing a hint for this position')`), 20_000, 'completed Training hint from mobile panel');
  assert.ok(messages(cdp, 'sent', 'analyze').filter(frame => frame.message.purpose === 'training-hint').length >= hintsBefore, 'Training hint request count regressed');
  await sleep(1_000);
  await evaluate(cdp, `document.querySelector('[aria-label="Collapse session panel"]')?.click()`);
  const trainingResultAckCount = messages(cdp, 'sent', 'resultAck').length;
  assert.equal(trainingResultAckCount, 1);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  // Analysis: every snapshot is informational and position-scoped.
  await clickButton(cdp, 'Analysis');
  await verifyAnalysisResponsiveLayout(cdp, 'idle');
  await clickButton(cdp, 'Set up');
  await setRange(cdp, 'analysis-setup-depth', 2);
  await clickButton(cdp, 'Load & Analyze');
  await waitUntil(() => messages(cdp, 'sent', 'analyze').some(frame => frame.message.purpose === 'analysis'),
    15_000, 'first synchronized Analysis request');
  await assertCurrentAnalysisSnapshot(cdp);
  const acknowledgmentsBeforeAnalysisMove = messages(cdp, 'sent', 'resultAck').length;
  const analysisRequestsBeforeMove = messages(cdp, 'sent', 'analyze').filter(frame => frame.message.purpose === 'analysis').length;
  await move(cdp, 'e2', 'e4');
  await waitUntil(() => messages(cdp, 'sent', 'analyze').filter(frame => frame.message.purpose === 'analysis').length > analysisRequestsBeforeMove, 10_000, 'Analysis restart');
  assert.equal(messages(cdp, 'sent', 'resultAck').length, acknowledgmentsBeforeAnalysisMove);
  await assertCurrentAnalysisSnapshot(cdp);

  const requestsBeforeDepth = messages(cdp, 'sent', 'analyze').filter(frame => frame.message.purpose === 'analysis').length;
  await setRange(cdp, 'live-analysis-depth', 3);
  await waitUntil(() => messages(cdp, 'sent', 'analyze').filter(frame => frame.message.purpose === 'analysis').length > requestsBeforeDepth, 10_000, 'Analysis depth restart');
  assert.equal(messages(cdp, 'sent', 'analyze').filter(frame => frame.message.purpose === 'analysis').at(-1).message.searchLimit.depth, 3);
  await assertCurrentAnalysisSnapshot(cdp);

  const requestsBeforeMultiPv = messages(cdp, 'sent', 'analyze').filter(frame => frame.message.purpose === 'analysis').length;
  await clickAnalysisLineCount(cdp, 2);
  await waitUntil(() => messages(cdp, 'sent', 'analyze').filter(frame => frame.message.purpose === 'analysis').length > requestsBeforeMultiPv, 10_000, 'Analysis MultiPV restart');
  assert.equal(messages(cdp, 'sent', 'analyze').filter(frame => frame.message.purpose === 'analysis').at(-1).message.multiPv, 2);
  await assertCurrentAnalysisSnapshot(cdp);
  await verifyAnalysisResponsiveLayout(cdp, 'analyzing');
  await exerciseResponsivePanel(cdp, 'Analysis');

  await clickButton(cdp, 'Stop analysis');
  await waitUntil(() => evaluate(cdp, `document.querySelector('[data-analysis-state]')?.getAttribute('data-analysis-state') === 'stopped'`), 5_000, 'stopped Analysis state');
  await assertCurrentAnalysisSnapshot(cdp);
  await verifyAnalysisResponsiveLayout(cdp, 'stopped');
  const requestsBeforeResume = messages(cdp, 'sent', 'analyze').filter(frame => frame.message.purpose === 'analysis').length;
  await clickButton(cdp, 'Resume analysis');
  await waitUntil(() => messages(cdp, 'sent', 'analyze').filter(frame => frame.message.purpose === 'analysis').length > requestsBeforeResume, 10_000, 'resumed Analysis request');

  await clickButton(cdp, 'Change position');
  await clickButton(cdp, 'FEN');
  const customFen = 'rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq - 0 1';
  await setTextArea(cdp, 'analysis-fen', customFen);
  const requestsBeforeFen = messages(cdp, 'sent', 'analyze').filter(frame => frame.message.purpose === 'analysis').length;
  await clickButton(cdp, 'Load & Analyze');
  await waitUntil(() => messages(cdp, 'sent', 'analyze').filter(frame => frame.message.purpose === 'analysis').length > requestsBeforeFen, 10_000, 'FEN Analysis request');
  assert.equal(messages(cdp, 'sent', 'analyze').filter(frame => frame.message.purpose === 'analysis').at(-1).message.fen, customFen);
  await waitUntil(() => evaluate(cdp, `document.body.innerText.toLowerCase().includes('fen position')`), 5_000, 'FEN source summary');

  await clickButton(cdp, 'Change position');
  await clickButton(cdp, 'PGN');
  await setTextArea(cdp, 'analysis-pgn', '1. e4 e5');
  const requestsBeforePgn = messages(cdp, 'sent', 'analyze').filter(frame => frame.message.purpose === 'analysis').length;
  await clickButton(cdp, 'Load & Analyze');
  await waitUntil(() => messages(cdp, 'sent', 'analyze').filter(frame => frame.message.purpose === 'analysis').length > requestsBeforePgn, 10_000, 'PGN Analysis request');
  await waitUntil(() => evaluate(cdp, `document.body.innerText.toLowerCase().includes('pgn game') && document.body.innerText.includes('e4')`), 5_000, 'PGN source and history');
  const requestsBeforeNavigation = messages(cdp, 'sent', 'analyze').filter(frame => frame.message.purpose === 'analysis').length;
  await clickButton(cdp, 'e4');
  await waitUntil(() => messages(cdp, 'sent', 'analyze').filter(frame => frame.message.purpose === 'analysis').length > requestsBeforeNavigation, 10_000, 'PGN navigation Analysis request');
  assert.equal(messages(cdp, 'sent', 'resultAck').length, acknowledgmentsBeforeAnalysisMove);

  const analysisResultAckCount = messages(cdp, 'sent', 'resultAck').length - trainingResultAckCount;
  assert.equal(analysisResultAckCount, 0);
  // Delayed Training messages after a mode switch cannot acknowledge in Analysis.
  await cdp.send('Page.reload', { ignoreCache: true });
  await sleep(1_000);
  await waitUntil(() => evaluate(cdp, `document.readyState === 'complete' && document.body.innerText.includes('Fair Play')`), 10_000, 'reloaded application');
  cdp.frames.length = 0;
  await configureTraining(cdp, 18);
  await move(cdp, 'e2', 'e4', 0);
  await clickButton(cdp, 'Analysis');
  const acknowledgmentsAtModeSwitch = messages(cdp, 'sent', 'resultAck').length;
  await sleep(5_000);
  assert.equal(messages(cdp, 'sent', 'resultAck').length, acknowledgmentsAtModeSwitch);
  assert.equal(acknowledgmentsAtModeSwitch, 0);
  assert.equal(messages(cdp, 'received', 'error').some(frame => frame.message.code === 'STALE_APPLICATION_ACK'), false);
  const body = await evaluate(cdp, 'document.body.innerText');
  assert.equal(body.includes('Move application acknowledgement did not match the active result.'), false);

  // Real-timer regression: a player who does not move loses on time, the clock
  // stops, and the completed session remains usable.
  await cdp.send('Page.reload', { ignoreCache: true });
  await waitUntil(() => evaluate(cdp, `document.readyState === 'complete' && document.body?.innerText.includes('Fair Play')`), 10_000, 'timeout test application');
  await clickButton(cdp, 'Set up game');
  await clickButton(cdp, '1+0');
  await clickButton(cdp, 'Start Fair Play');
  await waitUntil(async () => (await fairClockState(cdp))?.clocks.some(clock => clock.label.startsWith('You,') && clock.label.includes('active clock')), 10_000, 'timeout test clock start');
  await waitUntil(() => evaluate(cdp, `document.querySelector('[data-fair-play-state]')?.getAttribute('data-fair-play-state') === 'completed'`), 70_000, 'Fair Play timeout completion');
  const finalClocks = await fairClockState(cdp);
  assert.equal(finalClocks.status, 'Final clocks');
  assert.equal(finalClocks.clocks.some(clock => clock.label.includes('active clock')), false);
  assert.equal(await evaluate(cdp, `document.body.innerText.includes('wins on Time')`), true, 'Timeout result was not presented');

  assert.equal(counters.staleApplicationAckCount, 0);
  const establishedCounters = { ...counters };
  await testGameState();
  if (ownedServer) await testQueue();
  await testAccessibility();
  await cdp.send('Page.close');
  console.log(JSON.stringify({
    status: 'passed',
    trainingResultAckCount,
    analysisResultAckCount,
    delayedModeSwitchResultAckCount: acknowledgmentsAtModeSwitch,
    ...establishedCounters,
  }));
}

try {
  await run();
  console.log('H07 wire', JSON.stringify(wire.counts));
  assert.ok(wire.counts.fairFrames > 0);
  assert.equal(wire.counts.restricted, 0);
  assert.equal(wire.counts.incorrectReceipts, 0);
  assert.equal(wire.counts.terminalReceipts, 0);
  assert.equal(wire.counts.positionFailures, 0);
  if (runtime && ownedServer && process.platform === 'linux') {
    const socket = new WebSocket(appUrl.replace('http:', 'ws:') + 'api/engine');
    const seen = [];
    socket.on('message', raw => seen.push(JSON.parse(raw).type));
    await waitUntil(() => seen.includes('ready'), 10_000, 'shutdown fixture assigned a native process');
    const child = managedChild(ownedServer, engineBinary);
    const serverPid = Number(readFileSync(`/proc/${child}/status`, 'utf8').match(/^PPid:\s+(\d+)/m)[1]);
    const exited = once(ownedServer, 'exit');
    const closed = once(socket, 'close');
    process.kill(serverPid, 'SIGTERM');
    await closed;
    assert.deepEqual(await exited, [0, null]);
    assert.equal(existsSync(`/proc/${child}`), false);
    console.log(`make ${runtime} shut down with one active engine; socket closed, child reaped, exit 0`);
  }
} finally {
  await Promise.all(children.reverse().map(child => new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode) { resolve(); return; }
    child.once('exit', resolve);
    if (runtime && child === ownedServer) process.kill(-child.pid, 'SIGTERM');
    else child.kill('SIGTERM');
  })));
  rmSync(profileDir, { recursive: true, force: true, maxRetries: 3 });
}
