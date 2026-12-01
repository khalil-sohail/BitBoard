import { Chess, type Move } from 'chess.js';
import { MAX_MOVES } from './chess-input-limits';

export function snapshotGame(game: Chess) {
  const moves = game.history({ verbose: true });
  const fen = game.fen();
  return { game, moves, fen, initialFen: moves[0]?.before ?? fen };
}

export function positionAtPly(initialFen: string, moves: readonly Move[], ply: number) {
  return ply === 0 ? initialFen : moves[ply - 1].after;
}

// chess.js emits only legally capturable EP targets in fen(). Its internal
// repetition hash can also distinguish a pseudo-capturable but pinned pawn.
export function boardTermination(game: Chess, moves: readonly Move[], ply = moves.length): string | null {
  if (game.isCheckmate()) return game.turn() === 'w' ? 'Black Wins by Checkmate' : 'White Wins by Checkmate';
  if (game.isStalemate()) return 'Draw by Stalemate';
  if (game.isInsufficientMaterial()) return 'Draw by Insufficient Material';
  if (game.isDrawByFiftyMoves()) return 'Draw by Fifty-move Rule';
  if (ply >= 4) {
    const fen = game.fen();
    const key = fen.split(' ').slice(0, 4).join(' ') + ' ';
    let seen = 1;
    // No position before a pawn move or capture can recur.
    const earliest = Math.max(0, ply - Number(fen.split(' ')[4]));
    for (let i = ply - 1; i >= earliest; i--) {
      if (moves[i].before.startsWith(key) && ++seen === 3) return 'Draw by Repetition';
    }
  }
  return null;
}

export function enginePosition(initialFen: string, moves: readonly Move[], ply: number) {
  let start = 0;
  if (ply > MAX_MOVES) {
    // A searchable position has fewer than 100 reversible half-moves.
    // Rebase only at a proven repetition boundary, never at an arbitrary ply.
    start = ply - Number(positionAtPly(initialFen, moves, ply).split(' ')[4]);
    if (start < 1 || ply - start > MAX_MOVES) throw new Error('Position exceeds the supported reversible search history.');
  }
  return {
    fen: positionAtPly(initialFen, moves, start),
    moves: moves.slice(start, ply).map(move => move.lan),
  };
}

export function undoLastTurn(game: Chess) {
  if (game.history().length < 2) return false;
  game.undo();
  game.undo();
  return true;
}
