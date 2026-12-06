import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { engineTransport } from './engine-transport';

async function run() {
  const http = createServer();
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const { port } = http.address() as AddressInfo;
  const url = `ws://127.0.0.1:${port}/api/engine`;
  const origin = `http://127.0.0.1:${port}`;
  let now = 0;
  const modes: string[] = [];
  const transport = engineTransport('127.0.0.1', port, 1, (ws, _id, mode) => {
    modes.push(mode);
    ws.on('message', data => ws.send(data.toString()));
  }, 64, () => now);
  http.on('upgrade', transport.upgrade);
  try {
    for (const value of ['null', `https://127.0.0.1:${port}`, origin + '/path', 'http://unrelated.invalid']) {
      await assert.rejects(once(new WebSocket(url, { origin: value }), 'open'), /403/);
    }
    await assert.rejects(once(new WebSocket(url, {
      origin: 'http://unrelated.invalid', headers: { Host: 'unrelated.invalid', 'X-Forwarded-Host': '127.0.0.1' },
    }), 'open'), /403/);
    for (const query of ['?mode=', '?mode=other', '?mode=fair&mode=analysis']) {
      await assert.rejects(once(new WebSocket(url + query), 'open'), /400/);
    }
    const first = new WebSocket(url, { origin });
    await once(first, 'open');
    assert.equal(first.extensions, '');
    await assert.rejects(once(new WebSocket(url), 'open'), /503/);
    first.send('a'.repeat(64));
    assert.equal((await once(first, 'message'))[0].length, 64);
    first.send('a'.repeat(65));
    assert.equal((await once(first, 'close'))[0], 1009);
    await assert.rejects(once(new WebSocket(url), 'open'), /429/);
    now += 500;
    const next = new WebSocket(url + '?mode=training');
    await once(next, 'open');
    assert.deepEqual(modes, ['fair', 'training']);
    next.close();
    await once(next, 'close');
  } finally {
    for (const ws of transport.server.clients) ws.terminate();
    transport.server.close();
    http.close();
  }
}

run().then(() => console.log('Engine transport boundaries passed')).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
