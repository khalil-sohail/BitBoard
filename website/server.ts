import { createServer } from 'node:http';
import type { Socket } from 'node:net';
import { basename, dirname } from 'node:path';
import next from 'next';
import { engineTransport, QUEUE_CAPACITY, supportedOrigin } from './src/lib/engine-transport';
import { NON_TABLE_MIB } from './src/lib/engine-resources';
import { EnginePoolManager } from './src/lib/engine-session';
import { loadRuntimeConfig, validateEngineResources } from './src/lib/server-config';

async function main() {
  const dev = process.env.NODE_ENV === 'development';
  // tsc emits this entry point in website/dist. ts-node runs it in website.
  const dir = basename(__dirname) === 'dist' ? dirname(__dirname) : __dirname;
  const { hostname, port, enginePath, bookPath, engineResources, debug } = loadRuntimeConfig(dir);
  validateEngineResources(enginePath, bookPath);

  const server = createServer();
  const sockets = new Set<Socket>();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const app = next({ dir, dev, hostname, port });
  const pool = new EnginePoolManager({ enginePath, bookPath, debug, resources: engineResources });
  const transport = engineTransport(hostname, port, engineResources.maxEngines + QUEUE_CAPACITY,
    (ws, id, mode) => pool.handleConnection(ws, id, mode));
  const wsServer = transport.server;
  let ready = false;
  let closing = false;
  let preparing: Promise<void> | undefined;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    ready = false;
    server.close();
    const childrenClosed = pool.shutdown();
    for (const ws of wsServer.clients) ws.terminate();
    wsServer.close();
    for (const socket of sockets) socket.destroy();
    await childrenClosed;
    await preparing?.catch(() => undefined);
    await app.close();
  };
  const onSignal = () => {
    if (closing) return;
    void shutdown().then(() => process.exit(0), error => {
      console.error('Bitboard shutdown failed:', error);
      process.exit(1);
    });
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  // Reserve the port before preparing Next or acquiring any engine sessions.
  const handle = app.getRequestHandler();
  server.on('request', (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    if (!ready) { res.writeHead(503).end('Starting Bitboard'); return; }
    void handle(req, res).catch(error => {
      console.error('Request failed', error);
      if (!res.headersSent) res.writeHead(500);
      res.end('Internal server error');
    });
  });
  server.on('upgrade', (req, socket, head) => {
    const pathname = req.url?.split('?')[0];
    if (pathname === '/api/engine') {
      if (!ready) { socket.destroy(); return; }
      transport.upgrade(req, socket, head);
    } else if (!(ready && dev && pathname === '/_next/hmr' && supportedOrigin(req, hostname, port))) {
      socket.destroy();
    }
    // Next installs the development HMR listener when it serves the page.
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, hostname, () => { server.off('error', reject); resolve(); });
    });
    if (closing) return;
    preparing = app.prepare();
    await preparing;
    if (closing) return;
    ready = true;
    console.log(`Bitboard ${dev ? 'development' : 'production'} listening on http://${hostname.includes(':') ? '[' + hostname + ']' : hostname}:${port}`);
    const { maxEngines, hashMiB, perEngineMiB, poolMiB } = engineResources;
    console.log(`Managed engines: ${maxEngines}, Hash: ${hashMiB} MiB, fixed allowance: ${NON_TABLE_MIB} MiB/engine, calculated reservation: ${perEngineMiB} MiB/engine, calculated pool budget: ${poolMiB} MiB`);
  } catch (error) {
    await shutdown();
    throw error;
  }
}

main().catch(error => {
  console.error('Bitboard startup failed:', error.message);
  process.exitCode = 1;
});
