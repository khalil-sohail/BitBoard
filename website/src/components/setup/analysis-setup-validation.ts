import { Chess } from 'chess.js';
import { MAX_FEN_LENGTH, MAX_PGN_LENGTH, MAX_MOVES } from '../../lib/chess-input-limits';
import { validateFenString } from '../../lib/engine-protocol';

export function validateFen(value: string): string | null {
  if (value.length > MAX_FEN_LENGTH) return 'FEN is too long.';
  if (!value.trim()) return 'Enter a FEN position.';
  const result = validateFenString(value.trim());
  return result.ok === false ? result.error.message : null;
}

export function parseImportedPgn(value: string): Chess {
  if (value.length > MAX_PGN_LENGTH) throw new Error('PGN exceeds 65,536 characters.');
  if (!value.trim()) throw new Error('Paste a PGN game.');
  const game = new Chess();
  try {
    game.loadPgn(value);
  } catch {
    throw new Error('Enter a valid PGN mainline.');
  }
  const root = game.getHeaders().FEN;
  if ((root && !validateFenString(root).ok) || !validateFenString(game.fen()).ok) {
    throw new Error('PGN position is outside the supported FEN limits.');
  }
  if (game.history().length > MAX_MOVES) throw new Error('PGN exceeds 512 half-moves.');
  return game;
}

export function validatePgn(value: string): string | null {
  try {
    parseImportedPgn(value);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}
