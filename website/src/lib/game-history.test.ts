import { strict as assert } from 'node:assert';
import { Chess, DEFAULT_POSITION } from 'chess.js';
import { parseImportedPgn } from '../components/setup/analysis-setup-validation';
import { buildAnalysisHistoryEntries } from '../components/analysis/analysis-live-data';
import { buildTrainingHistoryEntries } from '../components/training/training-live-data';
import { buildFairPlayHistoryEntries } from '../components/fair-play/fair-play-live-data';
import { groupMoveHistoryEntries } from '../components/live-data/history-model';
import { boardTermination, enginePosition, positionAtPly, snapshotGame, undoLastTurn } from './game-history';
import { resolveExactPosition } from './fair-play-engine';

const cycle = ['Nf3', 'Nf6', 'Ng1', 'Ng8'];
const blackRoot = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 17';
function customPgn(fen: string, mainline: string) {
  return `[SetUp "1"]\n[FEN "${fen}"]\n\n${mainline}`;
}
function verifyEveryRoot(game: Chess) {
  const { initialFen, fen, moves } = snapshotGame(game);
  const pgn = game.pgn();
  for (let ply = 0; ply <= moves.length; ply++) {
    const position = enginePosition(initialFen, moves, ply);
    const root = resolveExactPosition(position.fen, position.moves);
    assert.ok(root);
    assert.equal(root.fen(), positionAtPly(initialFen, moves, ply));
    assert.equal(root.history().length, ply);
    assert.equal(boardTermination(root, moves, ply), boardTermination(new Chess(root.fen()), moves, ply));
  }
  assert.equal(game.fen(), fen);
  assert.equal(game.pgn(), pgn);
}
for (const [pgn, result, reason] of [
  ['1. f3 e5 2. g4 Qh4# 0-1', '0-1', 'Black Wins by Checkmate'],
  [customPgn('7k/5K2/4Q3/8/8/8/8/8 w - - 0 17', '17. Qg6 1/2-1/2'), '1/2-1/2', 'Draw by Stalemate'],
  ['[Termination "resignation"]\n\n1. e4 e5 1-0', '1-0', null],
  ['1. e4 1/2-1/2', '1/2-1/2', null],
  ['1. Nf3 *', '*', null],
  [customPgn(blackRoot, '17... e5 18. Nf3 Nc6 19. Bb5 0-1'), '0-1', null],
] as const) {
  const game = parseImportedPgn(pgn);
  assert.equal(game.getHeaders().Result, result);
  verifyEveryRoot(game);
  const copy = parseImportedPgn(game.pgn());
  assert.deepEqual(copy.getHeaders(), game.getHeaders());
  assert.deepEqual(copy.history(), game.history());
  assert.equal(boardTermination(game, snapshotGame(game).moves), reason);
}
const black = parseImportedPgn(customPgn(blackRoot, '17... e5 18. Nf3 Nc6 19. Bb5 *'));
const history = snapshotGame(black).moves;
for (const entries of [buildFairPlayHistoryEntries(history), buildTrainingHistoryEntries(history, []), buildAnalysisHistoryEntries(history, 1)]) {
  assert.deepEqual(groupMoveHistoryEntries(entries).map(r => [r.number, r.white?.notation, r.black?.notation]), [
    [17, undefined, 'e5'], [18, 'Nf3', 'Nc6'], [19, 'Bb5', undefined],
  ]);
  assert.deepEqual(entries.map(e => e.ply), [1, 2, 3, 4]);
}
assert.equal(buildAnalysisHistoryEntries(history, 1)[0].selected, true);

for (const [root, sequence] of [
  ['r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 16 31', ['O-O', 'O-O-O']],
  ['4k3/3p4/8/4P3/8/8/8/4K3 b - - 0 17', ['d5', 'exd6']],
  ['7k/P7/8/8/8/8/8/7K w - - 0 1', ['a8=R+', 'Kg7']],
  [DEFAULT_POSITION, ['e4', 'd5', 'exd5', 'Qxd5']],
] as const) {
  const game = new Chess(root);
  const positions = [game.fen()];
  assert.equal(undoLastTurn(game), false);
  for (const [index, san] of sequence.entries()) {
    game.move(san);
    positions.push(game.fen());
    assert.equal(game.history().length, index + 1);
    if (!index) assert.equal(undoLastTurn(game), false);
  }
  verifyEveryRoot(game);
  const prior = game.pgn();
  assert.throws(() => game.move({ from: 'a1', to: 'a1' }));
  assert.equal(game.pgn(), prior);
  while (game.history().length) {
    assert.equal(undoLastTurn(game), true);
    assert.equal(game.fen(), positions[game.history().length]);
  }
  assert.equal(game.fen(), positions[0]);
}
function reason(game: Chess) { return boardTermination(game, snapshotGame(game).moves); }
for (const secondCycle of [cycle, ['Nc3', 'Nc6', 'Nb1', 'Nb8']]) {
  const game = new Chess();
  for (const san of [...cycle, ...secondCycle]) game.move(san);
  assert.equal(game.isThreefoldRepetition(), true);
  assert.equal(reason(game), 'Draw by Repetition');
  verifyEveryRoot(game);
  assert.equal(reason(parseImportedPgn(game.pgn())), 'Draw by Repetition');
  assert.ok(undoLastTurn(game));
  assert.equal(reason(game), null);
  game.move('e4');
  assert.equal(game.history().length, 7);
  assert.equal(reason(game), null);
}
// Rooks return home, but castling rights were lost on the first circuit.
const rooks = new Chess('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1');
for (let i = 0; i < 2; i++) for (const san of ['Rh2', 'Rh7', 'Rh1', 'Rh8']) rooks.move(san);
assert.equal(reason(rooks), null);
// Only a legal en-passant capture distinguishes otherwise identical positions.
for (const pinned of [false, true]) {
  const g = new Chess(pinned ? '4r1nk/3p4/8/4P3/8/8/8/4K1N1 b - - 0 17' : '6nk/3p4/8/4P3/8/8/8/4K1N1 b - - 0 17');
  g.move('d5');
  for (const san of [...cycle, ...cycle]) g.move(san);
  assert.equal(reason(g), pinned ? 'Draw by Repetition' : null);
}
assert.equal(reason(new Chess('8/8/8/8/8/6k1/8/4K3 w - - 0 17')), 'Draw by Insufficient Material');
assert.equal(reason(new Chess('4k3/8/8/8/8/8/8/R3K3 w - - 100 80')), 'Draw by Fifty-move Rule');

// An imported mainline may contain moves beyond an earlier claimable draw.
// Appending a pawn move beyond the transport cap preserves all reachable repetitions.
const long = new Chess();
for (let i = 0; i < 128; i++) for (const move of cycle) long.move(move);
assert.equal(parseImportedPgn(long.pgn()).history().length, 512);
long.move('e4'); long.move('Nf6');
assert.throws(() => parseImportedPgn(long.pgn()), /512/);
const longState = snapshotGame(long);
const wire = enginePosition(longState.initialFen, longState.moves, 514);
assert.deepEqual(wire.moves, ['g8f6']);
assert.equal(resolveExactPosition(wire.fen, wire.moves)?.fen(), long.fen());
assert.equal(long.history().length, 514);
console.log('Canonical game history, Undo, rules, PGN and replay tests passed');
