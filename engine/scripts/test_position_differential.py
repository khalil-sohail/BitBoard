"""Compare the native test driver with python-chess (tools/tuning/requirements.txt)."""
from pathlib import Path
import random
import subprocess
import sys

import chess
import chess.polyglot


def audit_boards():
    boards = [chess.Board(fen) for fen in (
        "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1",
        "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1",
        "n1n5/PPPk4/8/8/8/8/4Kppp/5N1N b - - 0 1",
    )]
    rng = random.Random(20261130)
    for _ in range(14):
        board = chess.Board()
        for ply in range(70):
            if board.is_game_over():
                break
            if ply % 5 == 0:
                boards.append(board.copy(stack=False))
            board.push(rng.choice(list(board.legal_moves)))
    return boards


def identity(board):
    return (" ".join(board.fen(en_passant="fen").split()[:4]),
            str(chess.polyglot.zobrist_hash(board)))


def compare(executable, fens):
    output = subprocess.run([executable, "--compare-positions"], input="\n".join(fens) + "\n",
                            text=True, capture_output=True, check=True, timeout=90)
    lines = iter(output.stdout.splitlines())
    total_moves = 0
    for fen in fens:
        board = chess.Board(fen)
        raw, key, nodes = next(lines).split("\t")
        # python-chess cleans impossible flags on export. Native FEN preserves
        # their bits. Legal moves and perft remain comparable on these fixtures.
        inconsistent = bool(board.status() & chess.STATUS_BAD_CASTLING_RIGHTS)
        if not inconsistent:
            assert (raw, key) == identity(board), fen
        children = {}
        for line in lines:
            if line == "end":
                break
            move, raw, key = line.split("\t")
            assert move not in children
            children[move] = (raw, key)
        moves = list(board.legal_moves)
        assert set(children) == {m.uci() for m in moves}, (fen, children)
        count = 0
        for move in moves:
            board.push(move)
            if not inconsistent:
                assert children[move.uci()] == identity(board), (fen, move)
            count += board.legal_moves.count()
            board.pop()
        assert count == int(nodes), (fen, count, nodes)
        total_moves += len(moves)
    assert next(lines, None) is None
    print(f"{len(fens)} positions, {total_moves} legal moves, zero differences")


if __name__ == "__main__":
    binary = Path(sys.argv[1] if len(sys.argv) > 1 else
                  Path(__file__).parents[1] / "chess-engine-tests").resolve()
    compare(binary, [b.fen(en_passant="fen") for b in audit_boards()])
    compare(binary, [
        "7k/8/5KQ1/8/8/8/8/8 w - - 0 1",
        "7k/5K2/6Q1/8/8/8/8/8 b - - 0 1",
        "7k/6Q1/6K1/8/8/8/8/8 b - - 0 1",
        "4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1",
        "4r1k1/8/8/3pP3/8/8/8/4K3 w - d6 0 1",
        "8/8/8/r4pPK/8/8/8/7k w - f6 0 1",
        "4k3/8/8/3p4/8/8/8/4K3 w - d6 0 1",
        "4k3/8/8/8/8/8/8/4K3 w K - 0 1",
        "r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1",
        "r3k2r/8/8/8/8/8/8/R3K2R b KQkq - 0 1",
        "4k3/8/8/8/8/8/8/4K2B w K - 0 1",
        "4k3/8/8/8/8/8/8/4K2r w K - 0 1",
        "7k/8/6K1/8/8/8/8/7R b - - 0 1",
        "1r2k3/P7/8/8/8/8/8/4K3 w - - 0 1",
        "8/8/8/8/2Q4K/8/8/7k w - - 0 1",
        "8/8/8/8/2Q5/6K1/8/7k b - - 1 1",
    ])
