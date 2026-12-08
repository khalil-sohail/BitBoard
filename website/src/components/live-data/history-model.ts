import type { Move } from 'chess.js';
import { storedMoveNotation } from './move-notation';
import type { MoveHistoryEntry } from './live-data.types';

export interface MoveHistoryRow {
  number: number;
  white?: MoveHistoryEntry;
  black?: MoveHistoryEntry;
}

export function historyEntry(move: Move, index: number): MoveHistoryEntry {
  return { ply: index + 1, color: move.color, moveNumber: Number(move.before.split(' ')[5]), notation: storedMoveNotation(move) };
}

export function groupMoveHistoryEntries(entries: readonly MoveHistoryEntry[]): MoveHistoryRow[] {
  const rows: MoveHistoryRow[] = [];
  for (const entry of entries) {
    let row = rows.at(-1);
    if (row?.number !== entry.moveNumber) {
      row = { number: entry.moveNumber };
      rows.push(row);
    }
    row[entry.color === 'w' ? 'white' : 'black'] = entry;
  }
  return rows;
}
