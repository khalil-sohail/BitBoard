"use client";

import { useEffect, useEffectEvent, useMemo, useReducer, useRef, useState, useCallback } from "react";
import { Chess } from "chess.js";
import { boardTermination, enginePosition, positionAtPly } from '@/lib/game-history';
import type { NewGameConfig } from "@/components/setup/session-setup.types";
import { useEngine } from "@/hooks/useEngine";
import { useChessGame } from "@/hooks/useChessGame";
import { useChessClock } from "@/hooks/useChessClock";
import { useMoveReview } from "@/hooks/useMoveReview";
import { useTrainingHint } from "@/hooks/useTrainingHint";
import { PlayerColor, DifficultyLevel, GameMode, TimeControl, TIME_CONTROLS, type EngineInfo } from "@/types/engine";
import { NormalizedEvaluation, gradeMove, normalizeEngineInfo } from "@/lib/engine-evaluation";
import {
  clockTransitionAfterLegalMove,
  shouldAcceptEngineBestMove,
  shouldStartEngineClockForSearch,
  shouldStartPlayerClock,
} from "@/lib/time-management-policy";
import {
  canChangeTrainingSettings,
  canPlayerMove,
  canRequestHint,
  initialTrainingState,
  resultFromTerminal,
  trainingReducer,
} from "@/lib/training-machine";
import { hintLevelUsedForMove } from "@/lib/training-hint";
import { composeBoardArrows, toChessboardArrows } from "@/lib/board-arrows";
import { resolveSearchPolicy } from "@/lib/search-policy";
import type { PendingPromotion, PromotionPiece } from "@/lib/promotion";
import type { AnalysisSnapshot } from "@/lib/board-arrows";
import type { SearchPurpose } from "@/lib/engine-difficulty";
import { createOpponentMoveApplicationReceipt } from "@/lib/engine-result-ownership";
import { analysisDisplayReducer, selectCurrentAnalysisSnapshot } from './analysis-display-state';
import { currentGameResult, type SessionLifecycleStatus } from './session-lifecycle';

// ── Types ────────────────────────────────────────────────────────────────────

interface PendingMoveReview {
  reviewId: number;
  moveIndex: number;
  resultFen: string;
  playerColor: PlayerColor;
  legalMoveCount: number;
  bestEvaluation: NormalizedEvaluation | null;
  isBook: boolean;
  hintLevelUsed: 0 | 1 | 2 | 3;
  resultRequestId: number | null;
}

type AnalysisSourceKind = 'default' | 'fen' | 'pgn' | 'board';

// Default time control: 3+0
const DEFAULT_TC = TIME_CONTROLS[2];

// ── Component ─────────────────────────────────────────────────────────────────

export function useSessionControllerValue() {
  const { status, engineInfo, bestMoveResult, terminalCompletion, queuePosition, searchRetryCount, waitingForSessionReady, searchStartedRequestId, searchStartedPositionKey, clockStopSignal, sendMove, newGame, startAnalysis, stopEngine, releaseSession, ownsOpponentReceipt, acknowledgeAppliedEngineMove, setEngineOption } = useEngine();
  const { game, fen, moveHistory, initialFen, makeMove, resetGame, undoMove, loadFen, exportPgn, loadPgn, turn } = useChessGame();
  const { grades, evalGraphData, recordPositionEval, setMoveGrade, resetGrades, truncateReviews } = useMoveReview();

  const [playerColor, setPlayerColor] = useState<PlayerColor>('w');
  const [orientation, setOrientation]   = useState<PlayerColor>('w');
  const [difficulty, setDifficulty]     = useState<DifficultyLevel>('standard');
  const [gameMode, setGameMode]         = useState<GameMode>('fair');
  const [timeControl, setTimeControl]   = useState<TimeControl>(DEFAULT_TC);
  const [gameStatus, setGameStatus]     = useState<SessionLifecycleStatus>('idle');
  const [resignedBy, setResignedBy]     = useState<PlayerColor | null>(null);
  // Default to false so the user can explore the UI before starting a game.
  const [isSetupOpen, setIsSetupOpen] = useState(false);
  const [maxDepth, setMaxDepth] = useState(10);
  const [multiPv, setMultiPv] = useState(3);
  const [ownBook, setOwnBook] = useState(true);
  const [trainingPonderEnabled, setTrainingPonderEnabled] = useState(false);
  const [promotionResetKey, setPromotionResetKey] = useState(0);
  const [timeoutColor, setTimeoutColor] = useState<PlayerColor | null>(null);
  const [fairPlaySessionFailure, setFairPlaySessionFailure] = useState<string | null>(null);
  const [analysisDisplay, dispatchAnalysisDisplay] = useReducer(analysisDisplayReducer, { live: null, finalized: null });
  const [analysisPaused, setAnalysisPaused] = useState(false);
  const [analysisSource, setAnalysisSource] = useState<AnalysisSourceKind>('default');
  const [analysisCursorPly, setAnalysisCursorPly] = useState<number | null>(null);
  const [trainingState, dispatchTraining] = useReducer(trainingReducer, initialTrainingState);
  const [latestTrainingReviewInfo, setLatestTrainingReviewInfo] = useState<EngineInfo | null>(null);
  const setupTriggerRef = useRef<HTMLElement | null>(null);
  const appliedOwnBookRef = useRef<boolean | null>(null);
  const lastClockSearchPositionRef = useRef<string | null>(null);
  const appliedBestMoveRequestRef = useRef<number | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    queueMicrotask(() => {
      setTrainingPonderEnabled(window.localStorage.getItem('bitboard.trainingPonderEnabled') === 'true');
    });
  }, []);

  const handleTrainingPonderChange = useCallback((enabled: boolean) => {
    setTrainingPonderEnabled(enabled);
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('bitboard.trainingPonderEnabled', String(enabled));
    }
    if (!enabled && gameMode === 'training') {
      stopEngine();
    }
  }, [gameMode, stopEngine]);

  // ── Derived mode flags ───────────────────────────────────────────────────
  const isAnalysis = gameMode === 'analysis';
  const isTraining = gameMode === 'training';

  // Whether a real time control is active
  // Detach clock entirely from Training and Analysis modes
  const hasTC = !isAnalysis && !isTraining && timeControl.initialMs > 0;
  const isGameActive = gameStatus === 'active';

  // ── Clock ─────────────────────────────────────────────────────────────────
  const handleTimeout = useCallback((color: PlayerColor) => {
    stopEngine();
    setTimeoutColor(color);
    setGameStatus('completed');
  }, [stopEngine]);

  const clock = useChessClock({
    initialWhiteMs: timeControl.initialMs,
    initialBlackMs: timeControl.initialMs,
    whiteIncMs:     timeControl.incMs,
    blackIncMs:     timeControl.incMs,
    onTimeout:      handleTimeout,
  }, game);

  const nextReviewIdRef = useRef(1);
  const pendingMoveReviewRef = useRef<PendingMoveReview | null>(null);

  const engineColor: PlayerColor = playerColor === 'w' ? 'b' : 'w';
  const displayedPly = isAnalysis ? analysisCursorPly ?? moveHistory.length : moveHistory.length;
  const analysisPositionFen = positionAtPly(initialFen, moveHistory, displayedPly);
  const displayedGame = useMemo(() => analysisCursorPly !== null && isAnalysis
    ? new Chess(analysisPositionFen) : game, [analysisCursorPly, analysisPositionFen, game, isAnalysis]);
  const termination = useMemo(() => boardTermination(displayedGame, moveHistory, displayedPly),
    [displayedGame, moveHistory, displayedPly]);
  const sessionUnavailable = waitingForSessionReady || status === 'connecting' || status === 'queued' ||
    status === 'disconnected' || status === 'session_expired' || status === 'error';

  const engineAutoEnabled = !isAnalysis;

  const showEvalBar     = isTraining || isAnalysis;
  const showEnginePanel = isTraining || isAnalysis;
  const showEngineConf  = isTraining || isAnalysis;
  const showClock       = !isAnalysis && hasTC;

  const engineOptionsUnavailable =
    status === 'connecting' ||
    status === 'queued' ||
    status === 'disconnected' ||
    status === 'session_expired' ||
    status === 'error' ||
    status === 'thinking' ||
    status === 'analyzing' ||
    (isTraining && !canChangeTrainingSettings(trainingState));

  const resolvePolicy = useCallback((purpose: SearchPurpose, overrides: { multiPv?: number } = {}) => {
    return resolveSearchPolicy({
      mode: gameMode,
      purpose,
      difficulty,
      userMaxDepth: maxDepth,
      multiPv: overrides.multiPv ?? multiPv,
      trainingPonderEnabled,
      fairPonderEnabled: gameMode === 'fair',
      clock: hasTC
        ? {
            wtime: clock.whiteMs,
            btime: clock.blackMs,
            winc: timeControl.incMs,
            binc: timeControl.incMs,
          }
        : undefined,
    });
  }, [clock.blackMs, clock.whiteMs, difficulty, gameMode, hasTC, maxDepth, multiPv, timeControl.incMs, trainingPonderEnabled]);

  const startResolvedAnalysis = useCallback((
    rootFen: string,
    purpose: Exclude<SearchPurpose, 'opponent'>,
    requestedMultiPv = multiPv,
  ) => {
    const policy = resolvePolicy(purpose, { multiPv: requestedMultiPv });
    const position = enginePosition(initialFen, moveHistory, displayedPly);
    return startAnalysis(rootFen, position, undefined, policy.multiPv, purpose, policy.limit, policy.source, gameMode);
  }, [displayedPly, gameMode, initialFen, moveHistory, multiPv, resolvePolicy, startAnalysis]);

  useEffect(() => {
    if (
      status === 'connecting' ||
      status === 'queued' ||
      status === 'disconnected' ||
      status === 'session_expired' ||
      status === 'error'
    ) {
      appliedOwnBookRef.current = null;
    }
  }, [status]);

  useEffect(() => {
    if (!hasTC) return;
    if (
      status === 'queued' ||
      status === 'disconnected' ||
      status === 'session_expired' ||
      status === 'error'
    ) {
      clock.stopClock();
      lastClockSearchPositionRef.current = null;
    }
  }, [clock, hasTC, status]);

  useEffect(() => {
    if (status !== 'idle') return;
    if (appliedOwnBookRef.current === ownBook) return;
    setEngineOption('OwnBook', ownBook);
    appliedOwnBookRef.current = ownBook;
  }, [ownBook, setEngineOption, status]);

  const handleOwnBookChange = useCallback((enabled: boolean) => {
    setOwnBook(enabled);
    if (status === 'idle') {
      setEngineOption('OwnBook', enabled);
      appliedOwnBookRef.current = enabled;
    } else {
      appliedOwnBookRef.current = null;
    }
  }, [setEngineOption, status]);

  // ── Effective game-over (board or resign) ────────────────────────────────
  const effectiveGameOver = !isAnalysis && ((isGameActive && termination !== null) || gameStatus === 'completed');
  const playerClockActiveSide = clock.activeSide;
  const playerClockIsRunning = clock.isRunning;
  const startPlayerClock = clock.startClock;
  const stopClockForEngineSignal = clock.stopClock;

  // The player owns the initial/reconnected turn only after the engine session
  // is ready. Engine turns remain search-owned and start on search-started.
  useEffect(() => {
    if (!shouldStartPlayerClock({
      hasTimeControl: hasTC,
      gameStatus,
      isTerminal: effectiveGameOver,
      timeoutColor,
      engineReady: status === 'idle',
      waitingForSessionReady,
      turn,
      playerColor,
      activeSide: playerClockActiveSide,
      isRunning: playerClockIsRunning,
    })) return;
    startPlayerClock(playerColor);
  }, [effectiveGameOver, gameStatus, hasTC, playerColor, playerClockActiveSide, playerClockIsRunning, startPlayerClock, status, timeoutColor, turn, waitingForSessionReady]);

  const trainingBoardInteractive = isTraining && isGameActive && canPlayerMove(trainingState) &&
    !effectiveGameOver && !sessionUnavailable;

  useEffect(() => {
    if (!isTraining || gameStatus !== 'active') return;
    if (waitingForSessionReady) return;
    if (trainingState.status === 'initializing' && status === 'idle') {
      dispatchTraining({ type: 'READY', turn });
    } else if (trainingState.status === 'resetting' && status === 'idle') {
      dispatchTraining({ type: 'RESET_COMPLETED', playerColor, turn });
    }
  }, [gameStatus, isTraining, playerColor, status, trainingState.status, turn, waitingForSessionReady]);

  useEffect(() => {
    if (!isTraining || gameStatus !== 'active') return;
    if (status === 'disconnected' || status === 'session_expired') {
      pendingMoveReviewRef.current = null;
      dispatchTraining({ type: 'DISCONNECTED' });
    } else if (status === 'error') {
      pendingMoveReviewRef.current = null;
      dispatchTraining({ type: 'ENGINE_FAILED', message: 'Engine connection failed' });
    } else if (status === 'idle' && trainingState.status === 'connection-lost') {
      dispatchTraining({ type: 'RECONNECTED', turn });
    }
  }, [gameStatus, isTraining, status, trainingState.status, turn]);

  useEffect(() => {
    if (!effectiveGameOver) return;
    const result = currentGameResult(game, turn, timeoutColor, resignedBy, termination !== null);
    if (isTraining) dispatchTraining({ type: 'TERMINAL', result });
    if (result.winner) game.setHeader('Result', result.winner === 'white' ? '1-0' : '0-1');
    else if (result.reason === 'draw' || result.reason === 'stalemate') game.setHeader('Result', '1/2-1/2');
  }, [effectiveGameOver, game, isTraining, resignedBy, termination, timeoutColor, turn]);

  // ── Engine auto-trigger ──────────────────────────────────────────────────
  useEffect(() => {
    if (!engineAutoEnabled) return;
    // ONLY fire when the game is actively running
    if (!isGameActive) return;
    if (waitingForSessionReady) return;
    if (gameMode === 'training' && trainingState.status !== 'waiting-engine-move') return;
    if (turn === engineColor && status === 'idle' && !effectiveGameOver) {
      if (gameMode === 'training') {
        dispatchTraining({ type: 'ENGINE_SEARCH_STARTED' });
      }
      const policy = resolvePolicy('opponent');
      sendMove(fen, enginePosition(initialFen, moveHistory, moveHistory.length), {
        difficulty,
        searchLimit: policy.limit,
        multiPv: policy.multiPv,
        ponder: policy.ponder,
        policySource: policy.source,
        mode: gameMode,
        trainingPonderEnabled,
      });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [turn, status, fen, initialFen, moveHistory, waitingForSessionReady, difficulty, effectiveGameOver, engineColor, engineAutoEnabled, isGameActive, maxDepth, multiPv, gameMode, trainingState.status, resolvePolicy, trainingPonderEnabled]);

  // Queue/reconnect policy: the engine clock is paused until the backend
  // confirms that the matching UCI search actually started.
  useEffect(() => {
    if (!searchStartedPositionKey || lastClockSearchPositionRef.current === searchStartedPositionKey) return;
    if (!shouldStartEngineClockForSearch({
      hasTimeControl: hasTC,
      gameStatus,
      isTerminal: effectiveGameOver,
      timeoutColor,
      turn,
      engineColor,
      searchStartedRequestId,
      // Position identity, rather than requestId, distinguishes a controlled
      // retry using a fresh engine generation.
      lastStartedRequestId: null,
    })) return;

    lastClockSearchPositionRef.current = searchStartedPositionKey;
    clock.startClock(engineColor);
  }, [clock, effectiveGameOver, engineColor, gameStatus, hasTC, searchStartedPositionKey, searchStartedRequestId, timeoutColor, turn]);

  useEffect(() => {
    if (clockStopSignal === 0) return;
    stopClockForEngineSignal();
  }, [clockStopSignal, stopClockForEngineSignal]);

  // ── Analysis Mode Continuous Eval ─────────────────────────────────────────
  useEffect(() => {
    if (gameStatus !== 'active' || gameMode !== 'analysis' || analysisPaused) return;
    if (termination || waitingForSessionReady) return;

    // Immediately send the current position to the engine
    const timer = setTimeout(() => {
      // A new request (position, depth, MultiPV, or resume) owns a new
      // informational snapshot. Do not present the preceding request as live.
      dispatchAnalysisDisplay({ type: 'CLEAR' });
      startResolvedAnalysis(analysisPositionFen, 'analysis');
    }, 100);
    return () => clearTimeout(timer);
  }, [analysisPaused, analysisPositionFen, gameMode, startResolvedAnalysis, termination, waitingForSessionReady, gameStatus, maxDepth, multiPv]);

  // ── Training Mode Continuous Eval ─────────────────────────────────────────
  const hintSearching = trainingState.status === 'waiting-player' && trainingState.hint?.status === 'searching';
  useEffect(() => {
    if (gameStatus !== 'active' || gameMode !== 'training') return;
    if (effectiveGameOver || sessionUnavailable) return;
    if (trainingState.status !== 'waiting-player' || hintSearching) return;
    if (turn !== engineColor) {
      const timer = setTimeout(() => {
        startResolvedAnalysis(fen, 'training-root-review');
      }, 100);
      return () => clearTimeout(timer);
    }
  }, [fen, gameMode, turn, engineColor, startResolvedAnalysis, effectiveGameOver, gameStatus, maxDepth, multiPv, trainingState.status, sessionUnavailable, hintSearching]);

  // ── Apply engine best move + clock management ────────────────────────────
  const normalizedInfo = useMemo(() => normalizeEngineInfo(engineInfo), [engineInfo]);
  const displayEngineInfo = normalizedInfo?.purpose === 'training-hint' ? null : normalizedInfo;
  const latestEngineInfoRef = useRef(normalizedInfo);
  useEffect(() => {
    if (normalizedInfo?.purpose !== 'training-hint') {
      latestEngineInfoRef.current = normalizedInfo;
    }
  }, [normalizedInfo]);

  useEffect(() => {
    if (!normalizedInfo?.requestId || !normalizedInfo.rootFen || normalizedInfo.purpose === 'training-hint') return;
    if (normalizedInfo.pvs.length === 0) return;

    const snapshot: AnalysisSnapshot = {
      requestId: normalizedInfo.requestId,
      mode: normalizedInfo.mode,
      purpose: normalizedInfo.purpose,
      fen: normalizedInfo.rootFen,
      positionFen: normalizedInfo.positionFen,
      positionKey: normalizedInfo.positionKey,
      sessionId: normalizedInfo.sessionId,
      sessionGeneration: normalizedInfo.sessionGeneration,
      lines: normalizedInfo.pvs.map(line => ({ ...line, pv: [...line.pv] })),
      requestedLimit: normalizedInfo.requestedLimit,
      reportedDepth: normalizedInfo.reportedDepth ?? normalizedInfo.depth ?? null,
      selectiveDepth: normalizedInfo.selectiveDepth ?? null,
      multiPv: normalizedInfo.pvs.length,
      status: 'live',
      createdAt: Date.now(),
    };

    dispatchAnalysisDisplay({ type: 'INFO', snapshot });
  }, [normalizedInfo]);

  useEffect(() => {
    if (!bestMoveResult || bestMoveResult.purpose === 'opponent') return;
    dispatchAnalysisDisplay({ type: 'COMPLETE', requestId: bestMoveResult.requestId });
  }, [bestMoveResult]);

  useEffect(() => {
    dispatchAnalysisDisplay({ type: 'FEN_CHANGED', fen: isAnalysis ? analysisPositionFen : fen });
  }, [analysisPositionFen, fen, isAnalysis]);

  useEffect(() => {
    dispatchAnalysisDisplay({ type: 'CLEAR' });
  }, [gameMode, gameStatus]);

  const trainingHint = useTrainingHint({
    fen,
    engineStatus: status,
    trainingState,
    engineInfo: normalizedInfo,
    dispatchTraining,
    startHintAnalysis: (rootFen) => startResolvedAnalysis(rootFen, 'training-hint', 1),
  });

  const boardArrows = useMemo(() => toChessboardArrows(composeBoardArrows({
    mode: gameMode,
    trainingState,
    currentFen: isAnalysis ? analysisPositionFen : fen,
    engineInfo: displayEngineInfo,
    analysis: analysisDisplay,
    hintView: isTraining ? trainingHint.hintView : null,
  })), [analysisDisplay, analysisPositionFen, displayEngineInfo, fen, gameMode, isAnalysis, isTraining, trainingHint.hintView, trainingState]);

  const hintRequestAvailable = canRequestHint(trainingState, status, {
    isTraining,
    isGameActive,
    isTerminal: effectiveGameOver,
    isPlayerTurn: turn === playerColor,
    hasPromotionPending: trainingState.status === 'promotion-pending',
  });

  useEffect(() => {
    const evaluation = normalizedInfo?.pvs?.[0]?.evaluation ?? null;
    if (evaluation && normalizedInfo?.rootFen === (isAnalysis ? analysisPositionFen : fen) && normalizedInfo.purpose !== 'training-hint') {
      recordPositionEval(evaluation, displayedPly);
    }
  }, [analysisPositionFen, displayedPly, fen, isAnalysis, normalizedInfo, recordPositionEval]);

  useEffect(() => {
    const pendingReview = pendingMoveReviewRef.current;
    if (!pendingReview) return;
    if (gameMode !== 'training' || gameStatus !== 'active') return;
    if (trainingState.status !== 'reviewing-player-move') return;
    if (status !== 'idle' || fen !== pendingReview.resultFen) return;
    if (pendingReview.resultRequestId !== null) return;

    pendingReview.resultRequestId = startResolvedAnalysis(fen, 'training-result-review');
  }, [fen, gameMode, gameStatus, maxDepth, multiPv, startResolvedAnalysis, status, trainingState.status]);

  useEffect(() => {
    const pendingReview = pendingMoveReviewRef.current;
    if (pendingReview?.resultRequestId === null || pendingReview?.resultRequestId === undefined) return;
    if (status !== 'idle') return;
    if (bestMoveResult?.purpose !== 'training-result-review') return;
    if (bestMoveResult.requestId !== pendingReview.resultRequestId) return;
    if (bestMoveResult.rootFen !== pendingReview.resultFen) return;

    const reviewInfo = normalizedInfo?.requestId === bestMoveResult.requestId &&
      normalizedInfo.rootFen === pendingReview.resultFen
      ? normalizedInfo
      : latestEngineInfoRef.current?.requestId === bestMoveResult.requestId &&
          latestEngineInfoRef.current.rootFen === pendingReview.resultFen
        ? latestEngineInfoRef.current
        : null;

    const rawResultEvaluation = reviewInfo?.pvs?.[0]?.evaluation ?? null;
    const resultLooksSyntheticBook =
      pendingReview.moveIndex < 10 &&
      reviewInfo?.depth === 1 &&
      rawResultEvaluation?.kind === 'centipawn' &&
      rawResultEvaluation.value === 0;
    const resultEvaluation = resultLooksSyntheticBook ? null : rawResultEvaluation;
    const review = gradeMove({
      best: pendingReview.bestEvaluation,
      played: resultEvaluation,
      playerColor: pendingReview.playerColor,
      legalMoveCount: pendingReview.legalMoveCount,
      isBook: pendingReview.isBook,
    });
    if (review) {
      setMoveGrade(pendingReview.moveIndex, review.grade, review.loss, { hintLevelUsed: pendingReview.hintLevelUsed });
    }
    recordPositionEval(resultEvaluation, pendingReview.moveIndex + 1);
    setLatestTrainingReviewInfo(reviewInfo);
    dispatchTraining({ type: 'REVIEW_COMPLETED', reviewId: pendingReview.reviewId, available: resultEvaluation !== null });
    pendingMoveReviewRef.current = null;
  }, [bestMoveResult, normalizedInfo, recordPositionEval, setMoveGrade, status]);

  useEffect(() => {
    const pendingReview = pendingMoveReviewRef.current;
    if (pendingReview?.resultRequestId === null || pendingReview?.resultRequestId === undefined) return;
    if (terminalCompletion?.rootFen !== pendingReview.resultFen) return;
    if (terminalCompletion.purpose !== 'training-result-review') return;
    if (terminalCompletion.requestId !== pendingReview.resultRequestId) return;

    recordPositionEval(null, pendingReview.moveIndex + 1);
    dispatchTraining({ type: 'REVIEW_COMPLETED', reviewId: pendingReview.reviewId, available: false });
    pendingMoveReviewRef.current = null;
  }, [recordPositionEval, terminalCompletion]);

  useEffect(() => {
    if (gameMode !== 'training') return;
    if (terminalCompletion?.purpose !== 'opponent' || terminalCompletion.rootFen !== fen) return;
    dispatchTraining({ type: 'TERMINAL', result: resultFromTerminal(terminalCompletion.terminal) });
    queueMicrotask(() => setGameStatus('completed'));
  }, [fen, gameMode, terminalCompletion]);

  useEffect(() => {
    if (gameMode !== 'training') return;
    if (trainingState.status === 'showing-feedback') {
      dispatchTraining({ type: 'FEEDBACK_SHOWN' });
    }
  }, [gameMode, trainingState.status]);

  const applyOpponentResult = useEffectEvent(() => {
    if (!engineAutoEnabled) return;
    const moveResult = bestMoveResult;
    if (moveResult?.purpose !== 'opponent') return;
    const applicationReceipt = createOpponentMoveApplicationReceipt(moveResult, gameMode);
    const backendTimed = moveResult?.receivedAt !== undefined && moveResult.engineDeadlineAt !== undefined;
    const backendTimely = !backendTimed || moveResult.receivedAt! <= moveResult.engineDeadlineAt!;
    const timeoutOnlyCompletion = gameStatus === 'completed' && timeoutColor !== null;
    if (!isGameActive && !timeoutOnlyCompletion) return;
    if (!shouldAcceptEngineBestMove({ gameStatus, timeoutColor }) && !(timeoutOnlyCompletion && backendTimely)) return;
    if (sessionUnavailable || appliedBestMoveRequestRef.current === moveResult.requestId) return;
    if (applicationReceipt && !ownsOpponentReceipt(applicationReceipt)) return;
    if (moveResult.move && turn === engineColor) {
      const rejectionReason =
        !backendTimely ? 'flag-fell-before-backend-result' :
        !applicationReceipt ? 'missing-application-identity' :
        moveResult.positionFen !== fen ? 'fen-mismatch' :
        moveResult.expectedSide !== turn ? 'side-to-move-mismatch' :
        null;

      if (process.env.NODE_ENV !== 'production') {
        console.debug('[engine-bestmove-decision]', {
          requestId: moveResult.requestId,
          currentRequestId: appliedBestMoveRequestRef.current,
          move: moveResult.move,
          receivedAt: moveResult.receivedAt,
          currentFen: fen,
          expectedFen: moveResult.rootFen,
          clockExpired: timeoutColor !== null || !backendTimely,
          gameOver: effectiveGameOver,
          accepted: rejectionReason === null,
          rejectionReason,
        });
      }

      if (rejectionReason !== null) {
        clock.stopClock();
        if (applicationReceipt) {
          acknowledgeAppliedEngineMove({
            receipt: applicationReceipt,
            applied: false,
            oldFen: fen,
            failureReason: rejectionReason,
          });
        }
        setGameStatus('completed');
        return;
      }
      if (!applicationReceipt) return;
      appliedBestMoveRequestRef.current = moveResult.requestId;
      const acceptedMove = moveResult.move;

      // Receipt transfers clock ownership away from the search immediately;
      // application is then acknowledged separately.
      clock.stopClock();

      const from      = acceptedMove.substring(0, 2);
      const to        = acceptedMove.substring(2, 4);
      const promotion = acceptedMove.length === 5 ? acceptedMove[4] : undefined;
      const applied = makeMove({ from, to, promotion });
      if (applied) {
        acknowledgeAppliedEngineMove({
          receipt: applicationReceipt, applied: true, oldFen: fen, newFen: applied.move.after,
        });
        setTimeoutColor(null);
        if (timeoutOnlyCompletion) setGameStatus('active');
        if (isTraining) dispatchTraining({ type: 'ENGINE_MOVE_RECEIVED' });
        const transition = clockTransitionAfterLegalMove({
          hasTimeControl: hasTC,
          mover: engineColor,
          nextSide: game.turn(),
          isTerminal: applied.termination !== null,
        });
        if (transition.incrementSide) clock.applyIncrement(transition.incrementSide);
        if (transition.completeGame) setGameStatus('completed');
        else if (transition.nextActiveSide) clock.startClock(transition.nextActiveSide);
      } else {
        acknowledgeAppliedEngineMove({
          receipt: applicationReceipt, applied: false, oldFen: fen, failureReason: 'move_application_failed',
        });
        queueMicrotask(() => setGameStatus('completed'));
      }
    }
  });
  useEffect(() => {
    if (bestMoveResult?.purpose !== 'opponent') return;
    let current = true;
    queueMicrotask(() => { if (current) applyOpponentResult(); });
    return () => { current = false; };
  }, [bestMoveResult]);

  useEffect(() => {
    if (!engineAutoEnabled || turn !== engineColor || status !== 'error') return;
    clock.stopClock();
    queueMicrotask(() => {
      if (gameMode === 'fair') {
        setFairPlaySessionFailure('Game ended because the engine session became unavailable');
      }
      setGameStatus('completed');
    });
  }, [clock, engineAutoEnabled, engineColor, gameMode, status, turn]);

  // ── Global Game Over Watcher (Teardown) ──────────────────────────────────
  useEffect(() => {
    if (!effectiveGameOver) return;
    stopClockForEngineSignal();
    stopEngine();
    releaseSession();
  }, [effectiveGameOver, stopEngine, stopClockForEngineSignal, releaseSession]);

  // ── User move handler ────────────────────────────────────────────────────
  const handleUserMove = (move: { from: string; to: string; promotion?: string }) => {
    if (!isAnalysis && (sessionUnavailable || (!isTraining && status !== 'idle'))) return false;
    const completingPromotion = trainingState.status === 'promotion-pending' && move.promotion &&
      move.from === trainingState.promotion.from && move.to === trainingState.promotion.to;
    if (isTraining && !canPlayerMove(trainingState) && !completingPromotion) return false;
    if (isAnalysis && termination) return false;
    // Historical Analysis positions are a read-only cursor over the canonical
    // game. Return to the latest position before creating a new branch.
    if (isAnalysis && analysisCursorPly !== null && analysisCursorPly < moveHistory.length) return false;
    if (!isAnalysis && turn === engineColor) return false;
    // Block moves if game not started or already over
    if (!isAnalysis && (!isGameActive || effectiveGameOver)) return false;

    const moveIndex = moveHistory.length;

    const rootInfo = latestEngineInfoRef.current?.rootFen === fen &&
      (!isTraining || latestEngineInfoRef.current?.purpose === 'training-root-review')
      ? latestEngineInfoRef.current
      : null;
    const bestPv = rootInfo?.pvs?.[0];
    const rootBestMove = bestPv?.pv?.[0];
    const rootEvaluation = bestPv?.evaluation ?? null;
    const legalMoveCount = game.moves({ verbose: true }).length;
    const hintLevelUsed = gameMode === 'training' ? hintLevelUsedForMove(trainingState, fen) : 0;
    const applied = makeMove(move);
    if (applied) {
      const resultFen = applied.move.after;
      if (isAnalysis) {
        stopEngine();
        dispatchAnalysisDisplay({ type: 'CLEAR' });
        setAnalysisSource('board');
        setAnalysisCursorPly(null);
      }
      if (isTraining && !applied.termination) {
        const reviewId = nextReviewIdRef.current++;
        const uciMove = `${move.from}${move.to}${move.promotion ?? ''}`;
        const isLikelyBook =
          moveIndex < 10 &&
          rootInfo?.depth === 1 &&
          rootEvaluation?.kind === 'centipawn' &&
          rootEvaluation.value === 0 &&
          rootBestMove === uciMove;
        pendingMoveReviewRef.current = {
          reviewId,
          moveIndex,
          resultFen,
          playerColor,
          legalMoveCount,
          bestEvaluation: rootEvaluation,
          isBook: isLikelyBook,
          hintLevelUsed,
          resultRequestId: null,
        };
        dispatchTraining({ type: 'REVIEW_STARTED', reviewId });
      }
      const transition = clockTransitionAfterLegalMove({
        hasTimeControl: hasTC,
        mover: applied.move.color,
        nextSide: engineColor,
        isTerminal: applied.termination !== null,
      });

      if (transition.stopClock) {
        clock.stopClock();
        if (transition.incrementSide) {
          clock.applyIncrement(transition.incrementSide);
        }
      }

      if (!isAnalysis && transition.completeGame) {
        setGameStatus('completed');
      }
    }
    return Boolean(applied);
  };

  const handlePromotionPending = (promotion: PendingPromotion) => {
    if (gameMode === 'training') {
      dispatchTraining({ type: 'PROMOTION_REQUIRED', promotion });
    }
  };

  const handlePromotionSelected = (piece: PromotionPiece) => {
    if (gameMode === 'training') {
      dispatchTraining({ type: 'PROMOTION_SELECTED', piece });
    }
  };

  const handlePromotionCancelled = () => {
    if (gameMode === 'training') {
      dispatchTraining({ type: 'PROMOTION_CANCELLED' });
    }
  };

  // ── Resign ───────────────────────────────────────────────────────────────
  const handleResign = () => {
    if (sessionUnavailable || !isGameActive || effectiveGameOver || isAnalysis) return;
    setResignedBy(playerColor);
    setGameStatus('completed');
    clock.stopClock();
  };

  // ── New game ─────────────────────────────────────────────────────────────
  const handleNewGame = () => {
    setupTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setIsSetupOpen(true);
  };

  const handleStartNewGame = (config: NewGameConfig) => {
    setIsSetupOpen(false);

    const resolvedColor: PlayerColor =
      config.playerColor === 'random'
        ? (Math.random() < 0.5 ? 'w' : 'b')
        : config.playerColor;

    setPlayerColor(resolvedColor);
    setOrientation(resolvedColor);
    setDifficulty(config.difficulty);
    setTimeControl(config.timeControl);
    setResignedBy(null);
    setTimeoutColor(null);
    setFairPlaySessionFailure(null);
    setLatestTrainingReviewInfo(null);
    setAnalysisPaused(false);
    setAnalysisCursorPly(null);
    setGameStatus('active');
    if (gameMode === 'training') {
      dispatchTraining({ type: 'RESET_REQUESTED', reason: 'new-game', playerColor: resolvedColor });
      dispatchTraining({ type: 'ENTER', playerColor: resolvedColor });
    } else {
      dispatchTraining({ type: 'EXIT' });
    }

    setPromotionResetKey(value => value + 1);
    resetGame();
    resetGrades();
    pendingMoveReviewRef.current = null;

    clock.resetClock({
      initialWhiteMs: config.timeControl.initialMs,
      initialBlackMs: config.timeControl.initialMs,
    });
    newGame();

    if (config.maxDepth !== undefined) {
      setMaxDepth(config.maxDepth);
    }

  };

  // ── Mode change ──────────────────────────────────────────────────────────
  const handleModeChange = (newMode: GameMode) => {
    setIsSetupOpen(false);
    stopEngine();
    if (gameMode === 'training') {
      dispatchTraining({ type: 'RESET_REQUESTED', reason: 'mode-switch', playerColor });
    }
    if (newMode !== 'training') {
      dispatchTraining({ type: 'EXIT' });
    }
    setPromotionResetKey(value => value + 1);
    pendingMoveReviewRef.current = null;
    resetGrades();
    setLatestTrainingReviewInfo(null);
    setResignedBy(null);
    setTimeoutColor(null);
    setGameMode(newMode);
    setGameStatus('idle');
    setFairPlaySessionFailure(null);
    clock.stopClock();
    if (gameMode === 'analysis' && newMode !== 'analysis') {
      setAnalysisSource('default');
      resetGame();
    }
  };

  // ── Check square ─────────────────────────────────────────────────────────
  let checkSquare: string | null = null;
  const displayedTurn = displayedGame.turn() as PlayerColor;
  if (displayedGame.isCheck()) {
    const board = displayedGame.board();
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        if (board[r][c]?.type === 'k' && board[r][c]?.color === displayedTurn) {
          checkSquare = String.fromCharCode(97 + c) + (8 - r);
          break;
        }
      }
    }
  }

  const lastMove = displayedPly > 0 ? {
    from: moveHistory[displayedPly - 1].from,
    to:   moveHistory[displayedPly - 1].to,
  } : null;

  // ── Game over result string ───────────────────────────────────────────────
  const gameOverMessage = (() => {
    if (timeoutColor !== null) {
      return `${timeoutColor === 'w' ? 'Black' : 'White'} wins on Time`;
    }
    if (resignedBy !== null) {
      return `${resignedBy === 'w' ? 'Black' : 'White'} wins by Resignation`;
    }
    if (fairPlaySessionFailure !== null) return fairPlaySessionFailure;
    return termination ?? 'Game Over';
  })();

  const openSetup = useCallback(() => {
    setupTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setIsSetupOpen(true);
  }, []);
  const closeSetup = useCallback(() => {
    const trigger = setupTriggerRef.current;
    setIsSetupOpen(false);
    // Restore after the dialog cleanup removes `inert` from the application shell.
    requestAnimationFrame(() => {
      if (trigger?.isConnected) trigger.focus();
    });
  }, []);
  const startAnalysisSession = useCallback(() => {
    setAnalysisPaused(false);
    setGameStatus('active');
  }, []);
  const stopAnalysisSession = useCallback(() => {
    setAnalysisPaused(true);
    dispatchAnalysisDisplay({ type: 'STOPPED' });
    stopEngine();
  }, [stopEngine]);
  const flipBoard = useCallback(() => setOrientation(value => value === 'w' ? 'b' : 'w'), []);
  function beginAnalysis(source: AnalysisSourceKind) {
    dispatchAnalysisDisplay({ type: 'CLEAR' });
    setAnalysisSource(source);
    setAnalysisCursorPly(null);
    setAnalysisPaused(false);
    setPromotionResetKey(value => value + 1);
    resetGrades();
    pendingMoveReviewRef.current = null;
    setGameStatus('active');
    setIsSetupOpen(false);
  }

  const startAnalysisFromDefault = () => {
    resetGame();
    newGame();
    beginAnalysis('default');
    return true;
  };

  const startAnalysisFromFen = (sourceFen: string) => {
    if (!loadFen(sourceFen)) return false;
    stopEngine();
    beginAnalysis('fen');
    return true;
  };

  const startAnalysisFromPgn = (sourcePgn: string) => {
    if (loadPgn(sourcePgn) === false) return false;
    stopEngine();
    beginAnalysis('pgn');
    return true;
  };

  const trainingPresentationInfo = normalizedInfo?.purpose === 'training-root-review' || normalizedInfo?.purpose === 'training-result-review'
    ? normalizedInfo
    : latestTrainingReviewInfo;

  const currentAnalysisSnapshot = useMemo(() => {
    return selectCurrentAnalysisSnapshot(analysisDisplay, analysisPositionFen);
  }, [analysisDisplay, analysisPositionFen]);

  const navigateAnalysis = useCallback((requestedPly: number) => {
    const ply = Math.max(0, Math.min(moveHistory.length, Math.trunc(requestedPly)));
    if (!Number.isFinite(ply) || ply === displayedPly) return;
    stopEngine();
    dispatchAnalysisDisplay({ type: 'CLEAR' });
    setAnalysisCursorPly(ply === moveHistory.length ? null : ply);
  }, [displayedPly, moveHistory.length, stopEngine]);

  const canUndo = isTraining && isGameActive && !effectiveGameOver && !sessionUnavailable &&
    turn === playerColor && trainingState.status === 'waiting-player' && trainingState.hint?.status !== 'searching' &&
    status !== 'thinking' && status !== 'result_ready' && moveHistory.length >= 2;
  const undoLastExchange = () => {
    if (!canUndo || !undoMove()) return false;
    // Reset the bridge's previous opponent receipt as the same move may be played again.
    newGame();
    pendingMoveReviewRef.current = null;
    latestEngineInfoRef.current = null;
    setLatestTrainingReviewInfo(null);
    dispatchAnalysisDisplay({ type: 'CLEAR' });
    dispatchTraining({ type: 'HINT_CLEARED' });
    truncateReviews(moveHistory.length - 2);
    setPromotionResetKey(value => value + 1);
    return true;
  };

  return {
    mode: {
      value: gameMode,
      isAnalysis,
      isTraining,
      change: handleModeChange,
    },
    lifecycle: {
      status: gameStatus,
      isActive: isGameActive,
      isComplete: effectiveGameOver,
      gameOverMessage,
      timeoutColor,
      resignedBy,
    },
    board: {
      fen: isAnalysis ? analysisPositionFen : fen,
      orientation,
      arrows: boardArrows,
      checkSquare,
      lastMove,
      promotionResetKey,
      trainingHintView: isTraining ? trainingHint.hintView : null,
      disabled: isAnalysis ? analysisCursorPly !== null || termination !== null :
        sessionUnavailable || !isGameActive || effectiveGameOver || turn !== playerColor ||
        (isTraining ? !trainingBoardInteractive : status !== 'idle'),
      onMove: handleUserMove,
      onPromotionPending: handlePromotionPending,
      onPromotionSelected: handlePromotionSelected,
      onPromotionCancelled: handlePromotionCancelled,
    },
    engine: {
      status,
      queuePosition,
      displayInfo: displayEngineInfo,
      showEvaluation: showEvalBar,
      showPanel: showEnginePanel,
      showConfiguration: showEngineConf,
      optionsUnavailable: engineOptionsUnavailable,
    },
    clocks: {
      value: clock,
      show: showClock,
      timeControl,
    },
    setup: {
      isOpen: isSetupOpen,
      playerColor,
      difficulty,
      timeControl,
      maxDepth,
      multiPv,
      ownBook,
      trainingPonderEnabled,
      open: openSetup,
      close: closeSetup,
      start: handleStartNewGame,
      changeDifficulty: setDifficulty,
      changeMaxDepth: setMaxDepth,
      changeMultiPv: setMultiPv,
      changeOwnBook: handleOwnBookChange,
      changeTrainingPonder: handleTrainingPonderChange,
    },
    fairPlay: {
      connectionStatus: status,
      queuePosition,
      currentTurn: turn,
      searchRetryCount,
      waitingForSessionReady,
    },
    training: {
      state: trainingState,
      hint: trainingHint,
      canRequestHint: hintRequestAvailable,
      currentTurn: turn,
      analysisInfo: trainingPresentationInfo,
    },
    analysis: {
      resetFen: startAnalysisFromDefault,
      exportPgn,
      start: startAnalysisSession,
      stop: stopAnalysisSession,
      resume: startAnalysisSession,
      startFromDefault: startAnalysisFromDefault,
      startFromFen: startAnalysisFromFen,
      startFromPgn: startAnalysisFromPgn,
      paused: analysisPaused,
      source: analysisSource,
      termination,
      recordedResult: game.getHeaders().Result,
      positionFen: analysisPositionFen,
      positionTurn: analysisPositionFen.split(/\s+/)[1] === 'b' ? 'b' as const : 'w' as const,
      snapshot: currentAnalysisSnapshot,
      displayInfo: currentAnalysisSnapshot && normalizedInfo?.requestId === currentAnalysisSnapshot.requestId && normalizedInfo.rootFen === analysisPositionFen ? normalizedInfo : null,
      controlsUnavailable: status === 'connecting' || status === 'queued' || status === 'disconnected' || status === 'session_expired' || status === 'error',
      cursorPly: analysisCursorPly ?? moveHistory.length,
      historyLength: moveHistory.length,
      navigate: navigateAnalysis,
    },
    history: {
      moves: moveHistory,
      grades,
      evaluationGraph: evalGraphData,
    },
    actions: {
      newGame: handleNewGame,
      undo: undoLastExchange,
      flipBoard,
      resign: handleResign,
      canUndo,
      canResign: isGameActive && !effectiveGameOver && !isAnalysis && !sessionUnavailable,
    },
  } as const;

}
