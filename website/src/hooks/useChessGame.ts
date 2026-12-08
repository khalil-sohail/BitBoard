import { useState, useCallback, useEffect, useRef } from 'react';
import { Chess } from 'chess.js';
import { snapshotGame, undoLastTurn, boardTermination } from '../lib/game-history';

import { parseImportedPgn, validateFen } from '../components/setup/analysis-setup-validation';

export function useChessGame() {
  const [snapshot, publish] = useState(() => snapshotGame(new Chess()));
  const { game } = snapshot;

  const moveAudioRef = useRef<HTMLAudioElement | null>(null);
  const captureAudioRef = useRef<HTMLAudioElement | null>(null);
  const checkAudioRef = useRef<HTMLAudioElement | null>(null);
  const endAudioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    const audioRefs = [
      moveAudioRef,
      captureAudioRef,
      checkAudioRef,
      endAudioRef,
    ];

    try {
      moveAudioRef.current = new Audio('https://images.chesscomfiles.com/chess-themes/sounds/_MP3_/default/move-self.mp3');
      captureAudioRef.current = new Audio('https://images.chesscomfiles.com/chess-themes/sounds/_MP3_/default/capture.mp3');
      checkAudioRef.current = new Audio('https://images.chesscomfiles.com/chess-themes/sounds/_MP3_/default/move-check.mp3');
      endAudioRef.current = new Audio('https://images.chesscomfiles.com/chess-themes/sounds/_MP3_/default/game-end.mp3');
    } catch {
      audioRefs.forEach(ref => {
        ref.current = null;
      });
    }

    return () => {
      audioRefs.forEach(ref => {
        ref.current?.pause();
        ref.current = null;
      });
    };
  }, []);

  const playSound = useCallback((type: 'move' | 'capture' | 'check' | 'end') => {
    try {
        let audio: HTMLAudioElement | null = null;
        if (type === 'end') audio = endAudioRef.current;
        else if (type === 'check') audio = checkAudioRef.current;
        else if (type === 'capture') audio = captureAudioRef.current;
        else audio = moveAudioRef.current;

        if (audio) {
            audio.currentTime = 0;
            void audio.play().catch(() => {});
        }
    } catch {}
  }, []);

  const makeMove = useCallback((move: { from: string; to: string; promotion?: string }) => {
    let result;
    try {
      result = game.move(move);
    } catch {
      return null;
    }
    const next = snapshotGame(game);
    publish(next);
    const termination = boardTermination(game, next.moves);
    if (termination) playSound('end');
    else if (game.isCheck()) playSound('check');
    else if (result.isCapture() || result.isEnPassant()) playSound('capture');
    else playSound('move');
    return { move: result, termination };
  }, [game, playSound]);

  const resetGame = useCallback(() => publish(snapshotGame(new Chess())), []);

  const undoMove = useCallback(() => {
    if (!undoLastTurn(game)) return false;
    publish(snapshotGame(game));
    return true;
  }, [game]);

  const loadFen = useCallback((fen: string) => {
    if (validateFen(fen)) return false;
    publish(snapshotGame(new Chess(fen.trim())));
    return true;
  }, []);

  const exportPgn = useCallback(() => game.pgn(), [game]);

  const loadPgn = useCallback((pgn: string) => {
    try {
      const next = snapshotGame(parseImportedPgn(pgn));
      publish(next);
      return next.fen;
    } catch {
      return false;
    }
  }, []);

  return {
    ...snapshot, moveHistory: snapshot.moves, turn: game.turn(),
    makeMove, resetGame, undoMove, loadFen, loadPgn, exportPgn,
  };
}
