import type { Move } from 'chess.js';
import type { MoveHistoryEntry } from '../live-data/live-data.types';
import { historyEntry } from '../live-data/history-model';

export function buildFairPlayHistoryEntries(moves: readonly Move[]): MoveHistoryEntry[] {
  return moves.map(historyEntry);
}
