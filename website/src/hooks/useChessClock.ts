import { useState, useRef, useCallback, useEffect } from 'react';
import type { Chess } from 'chess.js';
import { PlayerColor } from '../types/engine';

export interface ClockState {
  whiteMs: number;
  blackMs: number;
  /** Which side's clock is currently ticking, or null if paused. */
  activeSide: PlayerColor | null;
  isRunning: boolean;
}

export interface UseChessClockReturn extends ClockState {
  /** Start (or resume) the given side's clock. */
  startClock: (side: PlayerColor) => void;
  /** Pause both clocks without resetting. */
  stopClock: () => void;
  /** Add the increment to the given side's remaining time. */
  applyIncrement: (side: PlayerColor) => void;
  /** Reset both clocks to initial values and stop. */
  resetClock: (config?: ResetClockConfig) => void;
}

interface ClockConfig {
  initialWhiteMs: number;
  initialBlackMs: number;
  whiteIncMs: number;
  blackIncMs: number;
  readyForPlay?: () => unknown;
  onTimeout?: (color: PlayerColor) => void;
}

interface ResetClockConfig {
  initialWhiteMs: number;
  initialBlackMs: number;
}

const TICK_MS = 100; // update interval

export function useChessClock({
  initialWhiteMs,
  initialBlackMs,
  whiteIncMs,
  blackIncMs,
  onTimeout,
  readyForPlay,
}: ClockConfig, game?: Pick<Chess, 'turn'>): UseChessClockReturn {
  const [whiteMs, setWhiteMs] = useState(initialWhiteMs);
  const turn = game?.turn();
  const [blackMs, setBlackMs] = useState(initialBlackMs);
  const [activeSide, setActiveSide] = useState<PlayerColor | null>(null);
  const [isRunning, setIsRunning] = useState(false);

  // We hold mutable refs for values that are read inside the interval callback
  // to avoid stale-closure issues.
  const activeSideRef  = useRef<PlayerColor | null>(null);
  const whiteMsRef     = useRef(initialWhiteMs);
  const blackMsRef     = useRef(initialBlackMs);
  const intervalRef    = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastTickRef    = useRef<number>(0);

  useEffect(() => {
    if (process.env.NODE_ENV !== 'production' && activeSide && turn && activeSide !== turn) {
      console.warn(`[Clock Sync Warning] activeSide is ${activeSide} but turn is ${turn}`);
    }
  }, [activeSide, turn]);

  const clearTick = useCallback(() => {
    if (intervalRef.current !== null) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    }
  }, []);

  const stopClock = useCallback(() => {
    clearTick();
    activeSideRef.current = null;
    setActiveSide(null);
    setIsRunning(false);
  }, [clearTick]);

  const runTick = useCallback(() => {
    if (readyForPlay && !readyForPlay()) { stopClock(); return; }
    const now = Date.now();
    const elapsed = now - lastTickRef.current;
    lastTickRef.current = now;

    if (elapsed <= 0) {
      return;
    }

    if (activeSideRef.current === 'w') {
      const previousMs = whiteMsRef.current;
      const newMs = Math.max(0, previousMs - elapsed);
      whiteMsRef.current = newMs;
      setWhiteMs(newMs);
      if (newMs <= 0 && previousMs > 0) {
        clearTick();
        activeSideRef.current = null;
        setActiveSide(null);
        setIsRunning(false);
        onTimeout?.('w');
      }
    } else if (activeSideRef.current === 'b') {
      const previousMs = blackMsRef.current;
      const newMs = Math.max(0, previousMs - elapsed);
      blackMsRef.current = newMs;
      setBlackMs(newMs);
      if (newMs <= 0 && previousMs > 0) {
        clearTick();
        activeSideRef.current = null;
        setActiveSide(null);
        setIsRunning(false);
        onTimeout?.('b');
      }
    }
  }, [clearTick, onTimeout, readyForPlay, stopClock]);

  const startTick = useCallback(() => {
    clearTick();
    lastTickRef.current = Date.now();
    intervalRef.current = setInterval(runTick, TICK_MS);
  }, [clearTick, runTick]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible' && intervalRef.current !== null) {
        runTick();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [runTick]);

  const startClock = useCallback((side: PlayerColor) => {
    if (readyForPlay && !readyForPlay()) return;
    activeSideRef.current = side;
    setActiveSide(side);
    setIsRunning(true);
    startTick();
  }, [readyForPlay, startTick]);

  const applyIncrement = useCallback((side: PlayerColor) => {
    if (side === 'w') {
      whiteMsRef.current += whiteIncMs;
      setWhiteMs(whiteMsRef.current);
    } else {
      blackMsRef.current += blackIncMs;
      setBlackMs(blackMsRef.current);
    }
  }, [whiteIncMs, blackIncMs]);

  const resetClock = useCallback((config?: ResetClockConfig) => {
    const nextWhiteMs = config?.initialWhiteMs ?? initialWhiteMs;
    const nextBlackMs = config?.initialBlackMs ?? initialBlackMs;

    clearTick();
    activeSideRef.current = null;
    setActiveSide(null);
    setIsRunning(false);
    setWhiteMs(nextWhiteMs);
    setBlackMs(nextBlackMs);
    whiteMsRef.current = nextWhiteMs;
    blackMsRef.current = nextBlackMs;
  }, [clearTick, initialWhiteMs, initialBlackMs]);

  // Cleanup on unmount
  useEffect(() => () => {
    clearTick();
  }, [clearTick]);

  return {
    whiteMs,
    blackMs,
    activeSide,
    isRunning,
    startClock,
    stopClock,
    applyIncrement,
    resetClock,
  };
}
