import { Chess } from 'chess.js';

// Independent oracle for Chrome's network frames. Socket ownership survives
// page reloads and test helpers clearing their local frame history.
const allowed = {
  queued: 'position', initializing: 'sessionId sessionGeneration', ready: 'sessionId sessionGeneration',
  'position-ready': 'sessionId sessionGeneration requestId positionFen',
  'search-started': 'sessionId sessionGeneration requestId positionKey positionFen',
  bestmove: 'sessionId sessionGeneration requestId positionKey positionFen expectedSide move receivedAt engineDeadlineAt terminal',
  'move-applied': 'requestId positionKey oldFen newFen',
  'search-retrying': 'code message requestId retryCount failureReason clockStopped',
  error: 'code message requestId retryCount failureReason clockStopped',
  released: '', session_expired: 'reason',
};

export function engineWireObservations() {
  const sockets = new Map();
  const counts = { fairSessions: 0, fairFrames: 0, restricted: 0, fairMoves: 0,
    receipts: 0, incorrectReceipts: 0, terminalReceipts: 0, positionChecks: 0, positionFailures: 0,
    reviews: 0, hints: 0, analysisEvaluations: 0, analysisPvs: 0, analysisMultiPvs: 0 };
  function observe({ method, params }) {
    if (method === 'Network.webSocketCreated') {
      const url = new URL(params.url);
      if (url.pathname === '/api/engine') sockets.set(params.requestId, { mode: url.searchParams.get('mode') ?? 'fair', purposes: new Map(), results: new Map(), positions: new Map() });
      return;
    }
    const socket = sockets.get(params?.requestId);
    if (!socket) return;
    if (method === 'Network.webSocketFrameSent') {
      const frame = JSON.parse(params.response.payloadData);
      if (frame.type === 'position' && frame.requestId !== undefined) {
        const root = new Chess(frame.fen);
        for (const move of frame.moves) root.move(move);
        socket.positions.set(frame.requestId, root.fen());
      }
      if (frame.type === 'resultAck') {
        counts.receipts++;
        const result = socket.results.get(frame.requestId);
        if (result?.move === null) counts.terminalReceipts++;
        const root = new Chess(frame.oldFen);
        if (socket.purposes.get(frame.requestId) !== 'opponent' || !result?.move ||
            !frame.applied || result.positionFen !== frame.oldFen || result.positionKey !== frame.positionKey ||
            root.move(result.move).after !== frame.newFen) counts.incorrectReceipts++;
        socket.results.delete(frame.requestId);
      }
      if (frame.purpose) socket.purposes.set(frame.requestId, frame.purpose);
    }
    if (method !== 'Network.webSocketFrameReceived') return;
    const m = JSON.parse(params.response.payloadData);
    if (m.type === 'position-ready') {
      counts.positionChecks++;
      if (socket.positions.get(m.requestId) !== m.positionFen) counts.positionFailures++;
    }
    if (m.type === 'bestmove') socket.results.set(m.requestId, m);
    if (socket.mode === 'fair') {
      counts.fairFrames++;
      if (m.type === 'initializing') counts.fairSessions++;
      if (m.type === 'bestmove' && m.move) counts.fairMoves++;
      const keys = Object.hasOwn(allowed, m.type) && ['type', ...allowed[m.type].split(' ')];
      if (!keys || Object.keys(m).some(key => !keys.includes(key) ||
          (key !== 'terminal' && m[key] !== null && typeof m[key] === 'object')) ||
          (m.terminal && Object.keys(m.terminal).some(key => !['reason','winner'].includes(key)))) counts.restricted++;
    } else if (socket.mode === 'training' && m.type === 'bestmove') {
      const purpose = socket.purposes.get(m.requestId);
      if (purpose === 'training-hint') counts.hints++;
      if (['training-result-review','training-root-review'].includes(purpose)) counts.reviews++;
    } else if (socket.mode === 'analysis' && m.type === 'info') {
      if (m.pvs.some(p => p.score !== undefined || p.mate !== undefined)) counts.analysisEvaluations++;
      if (m.pvs.some(p => p.pv?.length)) counts.analysisPvs++;
      if (m.pvs.some(p => p.multipv > 1 && p.pv?.length)) counts.analysisMultiPvs++;
    }
  }
  return { observe, counts };
}
