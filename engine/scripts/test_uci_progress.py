"""Exercise UCI root progression and score-history lifetime with a tiny Polyglot book."""
import os
from pathlib import Path
import re
import struct
import subprocess
import tempfile

START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"
E4 = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1"
CASTLE = "r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1"
MATE = "7k/6Q1/6K1/8/8/8/8/8 b - - 0 1"


def entry(key, uci, extra=0):
    def square(name):
        return ord(name[0]) - ord("a") + 8 * (int(name[1]) - 1)
    move = square(uci[:2]) * 64 + square(uci[2:]) + extra
    return struct.pack(">QHHI", key, move, 1, 0)


def exercise(path):
    engine = subprocess.Popen([os.getenv("ENGINE", "./chess-engine"), "--mode=gui",
                               "--book=" + str(path)], text=True,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    def send(command):
        print(command, file=engine.stdin, flush=True)

    def search(position, command):
        send("position " + position)
        send("go " + command)
        lines = []
        for line in engine.stdout:
            lines.append(line.strip())
            if line.startswith("bestmove "):
                return "\n".join(lines)
        raise AssertionError(lines)

    def book(position, expected):
        output = search(position, "depth 1")
        hit = re.search(r"info string book move (\w+)", output)
        assert (hit[1] if hit else None) == expected, output

    def clock(position, limits, ply, samples, hard=None):
        output = search(position, limits)
        assert f"clock gamePly {ply} scoreSamples {samples} " in output, output
        if hard is not None:
            assert f"hardBudgetMs {hard}\n" in output, output
        return output

    try:
        send("setoption name BookDepth value 1")
        book("startpos", "e2e4")
        for pos in ["startpos moves e2e4", "fen " + START + " moves e2e4", "fen " + E4]:
            book(pos, None)
        send("setoption name BookDepth value 2")
        book("fen " + E4, "c7c5")
        cycle = "g1f3 g8f6 f3g1 f6g8"
        book("startpos moves " + " ".join([cycle] * 129), None)
        book("fen " + START.replace("0 1", "4 3") + " moves " + " ".join([cycle] * 128), None)
        book("fen " + START.replace("0 1", "516 259"), None)
        for move_number in [2, 51]:
            book("fen " + E4[:-1] + str(move_number), None)
        book("fen " + CASTLE, "e1g1")
        book("fen 4k3/8/8/8/8/8/8/4K3 w K - 0 1", None)
        book("fen 4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1", "e5d6")
        book("fen 4k3/P7/8/8/8/8/8/4K3 w - - 0 1", "a7a8q")
        book("fen 4k3/8/8/8/8/8/1p6/K7 w - - 0 1", "a1b2")
        book("fen 5k2/P7/8/8/8/8/8/4K3 w - - 0 1", None)
        book("fen 4k3/8/8/8/8/8/8/K3R2B w - - 0 1", None)
        book("fen 5k2/8/8/8/8/8/8/4K3 w - - 0 1", None)
        book("fen " + MATE, None)
        book("startpos moves d2d4", None)
        send("setoption name OwnBook value false")
        book("startpos", None)

        # Custom Black root, one continuation crosses the fullmove boundary.
        black = "fen " + E4[:-1] + "10"
        white = "fen rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq c6 0 11"
        limits = "wtime 2935 btime 3035 winc 10 binc 30"
        clock(black, limits, 19, 0, 130)
        clock(black + " moves c7c5", limits, 20, 0, 110)
        clock(white, limits, 20, 1, 110)
        book("startpos", None)  # Fixed depth contributes no clock sample.
        search("startpos", "movetime 20")
        clock(white, limits + " movestogo 10", 20, 2)
        send("ucinewgame")
        clock(white, limits, 20, 0, 110)
        clock("fen 7k/5K2/6Q1/8/8/8/8/8 w - - 0 11", limits, 20, 1)
        assert "instability 1 " in clock(white, limits, 20, 2, 143)
        clock("fen " + MATE, limits, 1, 0)
        clock(black, "wtime 39 btime 39", 19, 0, 0)
        for bad in ["0", "-1", "22x", "99999999999999999999"]:
            send("position fen " + START[:-1] + bad)
            send("go wtime 39 btime 39")
            result = []
            for line in engine.stdout:
                result.append(line)
                if line.startswith("bestmove "):
                    break
            assert "Invalid FEN" in "".join(result) and "gamePly 19 " in "".join(result)
        clock("fen " + E4[:-1] + "2147483647 moves c7c5", "wtime 39 btime 39",
              4294967294, 2, 0)
        send("position " + black)

        # Stop an active clock search after it completes its first iteration.
        send("go wtime 200000 btime 200000")
        for line in engine.stdout:
            if line.startswith("info depth 1 "):
                break
        send("stop")
        for line in engine.stdout:
            if line.startswith("bestmove "):
                break
        clock(black, limits, 19, 0, 130)

        # Commands can arrive back-to-back before the worker is scheduled.
        send("go infinite")
        send("stop")
        for line in engine.stdout:
            if line.startswith("bestmove "):
                break
        send("go ponder " + limits)
        send("stop")
        for line in engine.stdout:
            if line.startswith("bestmove "):
                break
        clock(black, limits, 19, 1, 130)
        send("ucinewgame")
        send("go ponder " + limits)
        send("ponderhit")
        for line in engine.stdout:
            if line.startswith("bestmove "):
                break
        clock("startpos", limits, 0, 1)
    finally:
        send("quit")
        engine.wait(timeout=10)
        assert engine.returncode == 0


def exercise_book_seed(path):
    start_key = 0x463b96181691fc9c
    path.write_bytes(entry(start_key, "e2e4") + entry(start_key, "d2d4"))
    probes = ["position startpos", "go depth 1"] * 16
    updates = ["uci", "ucinewgame", "setoption name OwnBook value true",
               "setoption name BookDepth value 30", "setoption name BookSelection value weighted",
               "setoption name BookSelectionTopN value 1"]

    def run(commands, automatic=False):
        args = [os.getenv("ENGINE", "./chess-engine"), "--mode=gui", "--managed-hash-mib=1",
                "--book=" + str(path)]
        if automatic:
            args.append("--random-book-seed")
        result = subprocess.run(args, input="\n".join(["uci", *commands, "quit", ""]),
                                text=True, capture_output=True, check=True, timeout=10)
        seeds = re.findall(r"^option name BookSeed type spin default (\d+) min 0 max 2147483647$",
                           result.stdout, re.MULTILINE)
        moves = re.findall(r"^bestmove (\w+)$", result.stdout, re.MULTILINE)
        hits = re.findall(r"^info string book move (\w+) candidates 2 weight 1$",
                          result.stdout, re.MULTILINE)
        assert seeds and len(set(seeds)) == 1, seeds
        assert len(moves) == commands.count("go depth 1") and moves == hits, result.stdout
        assert set(moves) <= {"e2e4", "d2d4"}, moves
        return int(seeds[0]), moves

    # Replay the actual automatic seed without any assumption about which moves it picks.
    seed, automatic = run(probes + updates + probes, automatic=True)
    profile, replay = run([f"setoption name BookSeed value {seed}"] + probes * 2)
    assert automatic == replay and profile == 1592594996
    # Ordinary UCI, including zero and reissuing the same explicit reseed command.
    for seed in [0, profile, 2147483647]:
        set_seed = [f"setoption name BookSeed value {seed}"]
        _, reference = run(set_seed + probes * 2)
        _, edited = run(set_seed + probes + updates + probes + set_seed + probes, automatic=True)
        assert edited == reference + reference[:16] and len(set(reference)) == 2
    print("UCI opening seed replay, option updates and new-game continuity passed")


with tempfile.TemporaryDirectory() as directory:
    book_path = Path(directory) / "fixture.bin"
    book_path.write_bytes(b"".join([
        entry(0x463b96181691fc9c, "e2e4"), entry(0x823c9b50fd114196, "c7c5"),
        entry(0xfda239cc692a6053, "e1h1"), entry(0x5e854d7a97eb14c6, "e1h1"),
        entry(0x5f442aad040588ec, "e5d6"), entry(0xe7783b5a70da7685, "a7a8", 4 << 12),
        entry(0xa4c6bd49910c9fdd, "a1b2"), entry(0x87d23578eb316a2d, "a7a8", 5 << 12),
        entry(0x27562bbeae2ee258, "e1h1"), entry(0x3e2f43580c00086e, "e1e2", 0x8000),
        entry(0xefcd3646ed05f14c, "h8g8"),
    ]))
    exercise(book_path)
    exercise_book_seed(book_path)
print("UCI book, game progression and clock score history passed")
