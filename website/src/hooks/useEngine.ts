import { EngineConnection, type AcquisitionPhase } from '../lib/engine-connection';
import { useState, useRef, useCallback, useEffect, useLayoutEffect } from 'react';
import type { EngineBestMoveResult, EngineInfo, EngineTerminalCompletion, GameMode } from '../types/engine';
import { useToast } from '../components/ui/Toast';
import { EngineRequestId, shouldAcceptSearchResponse } from '../lib/engine-response-filter';
import type { EngineDifficulty, SearchPurpose } from '../lib/engine-difficulty';
import type { SearchLimit } from '../lib/engine-protocol';
import {
  matchesActiveOpponentResult,
  statusAfterBestMove,
  type OpponentMoveApplicationReceipt,
} from '../lib/engine-result-ownership';

export type ConnectionStatus = 'connecting' | 'queued' | 'idle' | 'thinking' | 'analyzing' | 'result_ready' | 'disconnected' | 'session_expired' | 'error';

const acquisitionStatus: Record<AcquisitionPhase, ConnectionStatus> = {
  released: 'disconnected', connecting: 'connecting', queued: 'queued', initializing: 'connecting',
  synchronizing: 'connecting', ready: 'idle', reconnecting: 'disconnected', unavailable: 'error',
};

export interface SendMoveOptions {
  /** Remaining white clock time in ms (0 = no time control). */
  wtime?: number;
  /** Remaining black clock time in ms (0 = no time control). */
  btime?: number;
  /** White increment per move in ms. */
  winc?: number;
  /** Black increment per move in ms. */
  binc?: number;
  /** Opponent strength profile. Review and analysis requests never use this. */
  difficulty: EngineDifficulty;
  /** Optional depth limit to cap the engine's search. */
  depth?: number;
  /** Resolved authoritative search limit. */
  searchLimit?: SearchLimit;
  /** Number of principal variations to calculate (1-3). */
  multiPv?: number;
  /** Explicitly allow backend-managed pondering for fair engine games only. */
  ponder?: boolean;
  policySource?: string;
  mode?: GameMode;
  trainingPonderEnabled?: boolean;
}

export function useEngine(restore: () => { fen: string; moves: string[]; positionFen: string; ownBook: boolean }, active: boolean, mode: GameMode) {
  const intent = useRef({ restore, active, mode });
  useLayoutEffect(() => { intent.current = { restore, active, mode }; }, [restore, active, mode]);
  const connection = useRef<EngineConnection | null>(null);
  const [phase, setPhase] = useState<AcquisitionPhase>('released');
  const [status, setReactStatus] = useState<ConnectionStatus>('disconnected');
  const [engineInfo, setEngineInfo] = useState<EngineInfo | null>(null);
  const [terminalCompletion, setTerminalCompletion] = useState<EngineTerminalCompletion | null>(null);
  const [bestMoveResult, setBestMoveResult] = useState<EngineBestMoveResult | null>(null);
  const [queuePosition, setQueuePosition] = useState<number | null>(null);
  const [searchRetryCount, setSearchRetryCount] = useState<number | null>(null);
  const waitingForSessionReady = phase !== 'ready';
  const nextRequestIdRef = useRef<EngineRequestId>(1);
  const activeRequestIdRef = useRef<EngineRequestId | null>(null);
  const activeRootFenRef = useRef<string | null>(null);
  const activePurposeRef = useRef<SearchPurpose | null>(null);
  const activeLimitRef = useRef<SearchLimit | null>(null);
  const activePositionKeyRef = useRef<string | null>(null);
  const activeSessionGenerationRef = useRef<number | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const activePositionFenRef = useRef<string | null>(null);
  const activeModeRef = useRef<GameMode | null>(null);
  const [searchStartedRequestId, setSearchStartedRequestId] = useState<EngineRequestId | null>(null);
  const [searchStartedPositionKey, setSearchStartedPositionKey] = useState<string | null>(null);
  const [clockStopSignal, setClockStopSignal] = useState(0);

  // Track state internally to avoid stale closures in WS message handlers
  const statusRef = useRef<ConnectionStatus>('disconnected');

  const setStatus = useCallback((s: ConnectionStatus) => {
    statusRef.current = s;
    setReactStatus(s);
  }, []);

  const readySocket = useCallback(() => connection.current?.readySocket ?? null, []);
  const { addToast } = useToast();

  const allocateRequestId = useCallback((): EngineRequestId => {
    const requestId = nextRequestIdRef.current;
    nextRequestIdRef.current += 1;
    return requestId;
  }, []);

  const clearActiveRequestIdentity = useCallback(() => {
    activeRequestIdRef.current = null;
    activeRootFenRef.current = null;
    activePurposeRef.current = null;
    activeLimitRef.current = null;
    setSearchStartedRequestId(null);
    activePositionKeyRef.current = null;
    activeSessionGenerationRef.current = null;
    activeSessionIdRef.current = null;
    activePositionFenRef.current = null;
    activeModeRef.current = null;
    setSearchStartedPositionKey(null);
    setSearchRetryCount(null);
  }, []);

  const invalidateActiveRequest = useCallback(() => {
    setEngineInfo(null);
    clearActiveRequestIdentity();
    setBestMoveResult(null);
    setTerminalCompletion(null);
  }, [clearActiveRequestIdentity]);

  const activateRequest = useCallback((requestId: EngineRequestId, rootFen: string, purpose: SearchPurpose, limit?: SearchLimit, mode?: GameMode) => {
    clearActiveRequestIdentity();
    activeRequestIdRef.current = requestId;
    activeRootFenRef.current = rootFen;
    activePurposeRef.current = purpose;
    activeLimitRef.current = limit ?? null;
    activeModeRef.current = mode ?? null;
    setBestMoveResult(null);
    setEngineInfo(null);
    setTerminalCompletion(null);
    setSearchStartedRequestId(null);
    setSearchRetryCount(null);
  }, [clearActiveRequestIdentity]);

  useEffect(() => {
    const owner = new EngineConnection({
      open: () => {
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        return new WebSocket(`${protocol}//${window.location.host}/api/engine?mode=${intent.current.mode}`);
      },
      wantsRecovery: () => intent.current.active,
      position: () => intent.current.restore(),
      nextRequest: allocateRequestId,
      onPhase: (next, position) => {
        invalidateActiveRequest();
        setPhase(next);
        setQueuePosition(position ?? null);
        setStatus('idle');
      },
      onSearchMessage: data => {
        switch (data.type) {
          case 'search-started':
            if (shouldAcceptSearchResponse({ activeRequestId: activeRequestIdRef.current }, data.requestId)) {
              if (data.positionFen !== activeRootFenRef.current) return;
              activePositionKeyRef.current = data.positionKey ?? null;
              activeSessionGenerationRef.current = data.sessionGeneration ?? null;
              activeSessionIdRef.current = data.sessionId ?? null;
              activePositionFenRef.current = data.positionFen ?? null;
              setSearchStartedRequestId(data.requestId);
              setSearchStartedPositionKey(data.positionKey ?? null);
            }
            break;
          case 'info':
            if (activePositionKeyRef.current &&
                shouldAcceptSearchResponse({ activeRequestId: activeRequestIdRef.current }, data.requestId)) {
              const infoIdentity = {
                rootFen: activeRootFenRef.current ?? undefined,
                positionFen: activePositionFenRef.current ?? undefined,
                positionKey: activePositionKeyRef.current ?? undefined,
                sessionId: activeSessionIdRef.current ?? undefined,
                sessionGeneration: activeSessionGenerationRef.current ?? undefined,
                mode: activeModeRef.current ?? undefined,
                purpose: activePurposeRef.current ?? undefined,
                requestedLimit: activeLimitRef.current ?? undefined,
              };
              setEngineInfo(prev => ({
                requestId: data.requestId,
                ...infoIdentity,
                depth: data.depth,
                reportedDepth: data.depth,
                selectiveDepth: data.selectiveDepth ?? null,
                pvs: data.pvs || [],
                nodes: data.nodes ?? prev?.nodes,
                time: data.time ?? prev?.time,
              }));
            }
            break;
          case 'bestmove':
            if (shouldAcceptSearchResponse({ activeRequestId: activeRequestIdRef.current }, data.requestId) &&
                (data.positionFen === activeRootFenRef.current && ((data.terminal && !activePositionKeyRef.current) || (activePositionKeyRef.current === data.positionKey &&
                activeSessionGenerationRef.current === data.sessionGeneration &&
                activeSessionIdRef.current === data.sessionId &&
                activePositionFenRef.current === data.positionFen)))) {
              const purpose = activePurposeRef.current ?? undefined;
              const rootFen = activeRootFenRef.current ?? undefined;
              const result: EngineBestMoveResult = {
                requestId: data.requestId,
                rootFen,
                positionFen: data.positionFen,
                positionKey: data.positionKey,
                sessionId: data.sessionId,
                sessionGeneration: data.sessionGeneration,
                positionSequence: data.positionSequence,
                expectedSide: data.expectedSide,
                purpose,
                move: data.move,
                source: data.source,
                receivedAt: data.receivedAt,
                engineDeadlineAt: data.engineDeadlineAt,
              };
              setBestMoveResult(result);
              setClockStopSignal(value => value + 1);
              if (data.move === null && data.terminal) {
                setTerminalCompletion({
                  requestId: data.requestId,
                  rootFen,
                  purpose,
                  terminal: data.terminal,
                });
                clearActiveRequestIdentity();
                setStatus('idle');
              } else {
                const nextStatus = statusAfterBestMove(result);
                if (nextStatus === 'idle') {
                  // Review, hint, and Analysis searches are informational. Their
                  // bestmove finalizes the snapshot but never awaits board application.
                  clearActiveRequestIdentity();
                }
                setStatus(nextStatus);
              }
            }
            break;
          case 'search-retrying':
            if (shouldAcceptSearchResponse({ activeRequestId: activeRequestIdRef.current }, data.requestId)) {
              activePositionKeyRef.current = null;
              activeSessionGenerationRef.current = null;
              activeSessionIdRef.current = null;
              activePositionFenRef.current = null;
              setBestMoveResult(null);
              setSearchStartedRequestId(null);
              setSearchStartedPositionKey(null);
              setClockStopSignal(value => value + 1);
              setSearchRetryCount(typeof data.retryCount === 'number' ? data.retryCount : 1);
              setStatus('thinking');
            }
            break;
          case 'move-applied':
            if (shouldAcceptSearchResponse({ activeRequestId: activeRequestIdRef.current }, data.requestId)) {
              invalidateActiveRequest();
              setStatus('idle');
            }
            break;
          case 'error':
            if (data.code === 'UNSUPPORTED_OPERATION') {
              addToast(data.message, 'warning');
              break;
            }
            if (data.code === 'RATE_LIMITED' && data.requestId === undefined) {
              addToast(data.message, 'warning');
              break;
            }
            if (data.requestId === undefined ||
                shouldAcceptSearchResponse({ activeRequestId: activeRequestIdRef.current }, data.requestId)) {
              if (['ENGINE_SEARCH_TIMEOUT', 'ENGINE_STOP_TIMEOUT', 'MOVE_APPLICATION_TIMEOUT'].includes(data.code)) {
                connection.current?.interrupted(true);
                break;
              }
              if (activePurposeRef.current !== 'opponent' || !['ENGINE_RESULT_REJECTED', 'MOVE_APPLICATION_FAILED'].includes(data.code)) {
                connection.current?.interrupted(false);
                addToast(data.message || 'Engine unavailable', 'error');
                break;
              }
              invalidateActiveRequest();
              setClockStopSignal(value => value + 1);
              setStatus('error');
              addToast(data.message || 'Engine error occurred', 'error');
            }
            break;
        }
      },
    });
    connection.current = owner;
    owner.connect();
    let resumeOnShow = false;
    const hide = (event: PageTransitionEvent) => {
      resumeOnShow = event.persisted && intent.current.active && owner.phase !== 'released';
      owner.release();
    };
    const show = () => {
      if (resumeOnShow && intent.current.active) owner.restart();
      resumeOnShow = false;
    };
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', show);
    return () => {
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', show);
      connection.current = null;
      owner.release();
    };
  }, [addToast, allocateRequestId, clearActiveRequestIdentity, invalidateActiveRequest, setStatus]);

  /**
   * Send a move to the engine.
   *
   * If wtime/btime are provided (> 0), the engine will use real time controls.
   * Otherwise it uses the selected opponent difficulty profile.
   */
  const sendMove = useCallback((
    fen: string,
    position: { fen: string; moves: string[] },
    options: SendMoveOptions,
  ) => {
    const socket = readySocket();
    if (socket && statusRef.current === 'idle') {
      setStatus('thinking');
      const requestId = allocateRequestId();
      const resolvedLimit = options.searchLimit ?? (options.depth !== undefined ? { mode: 'depth' as const, depth: options.depth } : undefined);
      activateRequest(requestId, fen, 'opponent', resolvedLimit, options.mode);

      if (process.env.NODE_ENV !== 'production') {
        console.debug('[engine-search-request]', {
          requestId,
          purpose: 'opponent',
          mode: options.mode,
          fen,
          trainingPonderEnabled: options.trainingPonderEnabled,
          requestedLimit: options.depth !== undefined ? { mode: 'depth', depth: options.depth } : undefined,
          resolvedLimit,
          policySource: options.policySource,
          ponder: options.ponder === true,
          accepted: true,
        });
      }

      socket.send(JSON.stringify({
        type: 'move',
        requestId,
        purpose: 'opponent',
        ...position,
        wtime:      options.wtime      ?? 0,
        btime:      options.btime      ?? 0,
        winc:       options.winc       ?? 0,
        binc:       options.binc       ?? 0,
        depth:      options.searchLimit ? undefined : options.depth,
        searchLimit: options.searchLimit,
        multiPv:    options.multiPv ?? 1,
        difficulty: options.difficulty,
        ponder:     options.ponder === true,
      }));
    }
  }, [activateRequest, allocateRequestId, readySocket, setStatus]);

  const newGame = useCallback(() => {
    const owner = connection.current;
    if (!owner) return;
    // A first setup may already own a FIFO place. No abandoned game owns it.
    if (!intent.current.active && ['connecting', 'queued', 'initializing'].includes(owner.phase)) return;
    owner.restart();
  }, []);

  const reconnect = useCallback(() => connection.current?.restart(), []);
  const releaseSession = useCallback(() => connection.current?.release(), []);
  const stopEngine = useCallback(() => {
    const requestId = activeRequestIdRef.current;
    invalidateActiveRequest();
    if (statusRef.current === 'analyzing') setStatus('idle');
    const socket = readySocket();
    if (socket) {
      socket.send(JSON.stringify(requestId === null ? { type: 'stop' } : { type: 'stop', requestId }));
    }
  }, [invalidateActiveRequest, readySocket, setStatus]);

  const startAnalysis = useCallback((
    fen: string,
    position: { fen: string; moves: string[] },
    depth?: number,
    multiPv?: number,
    purpose: Exclude<SearchPurpose, 'opponent'> = 'analysis',
    searchLimit?: SearchLimit,
    policySource?: string,
    mode?: GameMode,
  ): EngineRequestId | null => {
    const socket = readySocket();
    if (socket) {
      const requestId = allocateRequestId();
      setStatus('analyzing');
      const resolvedLimit = searchLimit ?? (depth !== undefined ? { mode: 'depth' as const, depth } : undefined);
      activateRequest(requestId, fen, purpose, resolvedLimit, mode);
      if (process.env.NODE_ENV !== 'production') {
        console.debug('[engine-search-request]', {
          requestId,
          purpose,
          mode,
          fen,
          requestedLimit: depth !== undefined ? { mode: 'depth', depth } : undefined,
          resolvedLimit,
          policySource,
          ponder: false,
          accepted: true,
        });
      }
      socket.send(JSON.stringify({ type: 'analyze', requestId, purpose, ...position, depth: searchLimit ? undefined : depth, searchLimit, multiPv }));
      return requestId;
    }
    return null;
  }, [activateRequest, allocateRequestId, readySocket, setStatus]);

  const ownsOpponentReceipt = useCallback((receipt: OpponentMoveApplicationReceipt) => {
    const activeIdentity = {
      ownerMode: activeModeRef.current,
      purpose: activePurposeRef.current,
      requestId: activeRequestIdRef.current,
      positionKey: activePositionKeyRef.current,
      sessionId: activeSessionIdRef.current,
      sessionGeneration: activeSessionGenerationRef.current,
      positionFen: activePositionFenRef.current,
    };
    return Boolean(readySocket()) && matchesActiveOpponentResult(activeIdentity, receipt);
  }, [readySocket]);

  const acknowledgeAppliedEngineMove = useCallback((params: {
    receipt: OpponentMoveApplicationReceipt;
    applied: boolean;
    oldFen: string;
    newFen?: string;
    failureReason?: string;
  }) => {
    const { receipt, ...acknowledgment } = params;
    const socket = readySocket();
    if (!socket || !ownsOpponentReceipt(receipt)) return false;
    socket.send(JSON.stringify({
      type: 'resultAck',
      requestId: receipt.requestId,
      positionKey: receipt.positionKey,
      ...acknowledgment,
    }));
    return true;
  }, [ownsOpponentReceipt, readySocket]);

  return {
    status: phase === 'ready' ? status : acquisitionStatus[phase],
    engineInfo,
    bestMoveResult,
    terminalCompletion,
    queuePosition,
    searchRetryCount,
    waitingForSessionReady,
    searchStartedRequestId,
    searchStartedPositionKey,
    clockStopSignal,
    sendMove,
    newGame,
    reconnect,
    phase,
    readySocket,
    stopEngine,
    startAnalysis,
    releaseSession,
    ownsOpponentReceipt,
    acknowledgeAppliedEngineMove,
    invalidateActiveRequest,
  };
}
