import type { GameMode } from '../types/engine';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { MAX_RAW_MESSAGE_BYTES } from './engine-protocol';
import { requestBudget } from './request-budget';

export const QUEUE_CAPACITY = 20;

function authority(host: string, port: number) {
  const literal = host.includes(':') ? `[${host}]` : host.toLowerCase();
  return port === 80 ? literal : `${literal}:${port}`;
}

export function supportedOrigin(req: IncomingMessage, hostname: string, port: number) {
  const local = req.socket.localAddress;
  const allowed = new Set([authority(hostname, port)]);
  if (local) {
    allowed.add(authority(local, port));
    if (local.startsWith('::ffff:') && local.includes('.')) allowed.add(authority(local.slice(7), port));
  }
  if (local === '::1' || local?.startsWith('127.') || local?.startsWith('::ffff:127.')) {
    allowed.add(authority('localhost', port));
  }
  const host = req.headers.host?.toLowerCase();
  if (!host || !allowed.has(host)) return false;
  return req.headers.origin === undefined || req.headers.origin === `http://${host}`;
}

export function engineTransport(
  hostname: string, port: number, capacity: number,
  connect: (ws: WebSocket, id: string, mode: GameMode) => void,
  maxPayload = MAX_RAW_MESSAGE_BYTES, now?: () => number,
) {
  const server = new WebSocketServer({ noServer: true, maxPayload, perMessageDeflate: false });
  const admit = requestBudget(capacity, 2, now);
  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const url = req.url ?? '';
    const separator = url.indexOf('?');
    const query = new URLSearchParams(separator < 0 ? '' : url.slice(separator + 1));
    const mode = query.get('mode') ?? 'fair';
    const validMode = mode === 'fair' || mode === 'training' || mode === 'analysis';
    const refusal = !supportedOrigin(req, hostname, port) ? '403 Forbidden'
      : !validMode || query.getAll('mode').length > 1 ? '400 Bad Request'
      : server.clients.size >= capacity ? '503 Service Unavailable'
      : !admit() ? '429 Too Many Requests' : null;
    if (!validMode || refusal) {
      console.warn('Engine upgrade rejected:', refusal);
      socket.once('finish', () => socket.destroy());
      socket.end(`HTTP/1.1 ${refusal}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    server.handleUpgrade(req, socket, head, ws => {
      // ws closes a malformed or oversized stream. Queued sockets also need
      // an error listener until their close event removes their reservation.
      ws.on('error', () => console.warn('Engine WebSocket transport error'));
      connect(ws, randomUUID(), mode);
    });
  }
  return { server, upgrade };
}
