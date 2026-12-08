# Bitboard Chess Engine and Analysis Platform

Bitboard combines a native C++23 UCI chess engine with a Next.js board and a Node.js WebSocket session manager. Fair Play offers timed games against the engine. Training adds move reviews and progressive hints. Analysis accepts FEN and PGN, streams evaluation and principal variations, and lets you navigate the mainline.

## Run locally

Use Linux or a compatible POSIX environment with GNU Make, a C++23-capable g++ with pthreads, Node.js and npm. The locked tools support Node 20.19+, 22.13+ on their respective major lines, or 24 and later. Install all locked npm dependencies, including the build and test tools.

```sh
make setup
make dev
```

Open `http://127.0.0.1:3000`. Development builds the native engine incrementally and enables frontend hot reload. Stop it with Ctrl+C. To run the optimized application:

```sh
make prod
```

Production builds the native engine, standard Next production output and compiled TypeScript server as needed. Both modes use one custom Node server on one port for pages, public/static assets and same-origin `/api/engine`. Each admitted browser session has a native engine child. The existing queue and search limits apply in both modes. Run the modes separately in one checkout. Stop running servers before cleaning or rebuilding their output.

Native Make builds require Python 3 and a GCC-compatible C++ compiler. Make tracks per-object header dependencies and checks the compiler driver, target, preprocessing, compilation and link configuration on each invocation. Change `CXX`, `CPPFLAGS`, `OPT_FLAGS`, `ARCH_FLAGS`, `RELEASE_FLAGS`, `LDFLAGS` or `LDLIBS` on the Make command line. The local `engine/chess-engine.manifest` records input and executable checksums. Candidate and release builds also write a sidecar with their selected header and executable checksums. UCI reports the evaluation profile compiled into the executable. On heterogeneous CPUs, bind repeat builds to the same core class when comparing checksums with `-march=native`. Use a clean build after changing the host CPU with `-march=native`, system headers, compiler backend, linker installation or libraries in place.

UCI `BookDepth` is an exclusive limit in absolute game plies. A FEN at White's first turn has ply 0. Each played halfmove advances the root by one. Fullmove number and side to move recover the same horizon after reconnecting. Clock allocation can also use the last two observed clock-search scores for the moving side. Send `ucinewgame` at game boundaries to clear those observations.


| Command | Purpose |
|---|---|
| `make help` | List application commands. |
| `make setup` | Install dependencies from the lockfile. |
| `make dev` | Start the development application. |
| `make build` | Prepare optimized production artifacts without serving. |
| `make prod` | Start the production application. |
| `make test` | Run native and web suites, including real-engine Fair Play integration. |
| `make verify` | Also lint, typecheck, build and run the production Chrome gameplay regression. |
| `make clean` | Remove generated application builds. Local configuration, books, docs and tuning data are preserved. |

The browser regression needs an installed Google Chrome or Chromium. Set `CHROME_BIN=/absolute/path/to/chrome` if automatic discovery does not find it.

## Optional server configuration

Both commands work with the defaults below. Keep local overrides in `.env` at the repository root. If the file does not yet exist, create it with `cp .env.example .env`. Edit it and run `make dev` or `make prod`. Restart the server to apply edits. An explicit shell value takes precedence over the root file, which takes precedence over the default. For example, `BITBOARD_ENGINE_COUNT=1 make prod` overrides only the count.

Use literal values and quote paths containing spaces or `#`. Shell expressions and `$VAR` references are literal text in the root file. Absolute paths work. Relative engine and book paths retain their historical base, `website/`. To migrate from the former `website/.env.local`, copy the supported overrides below to the root file and archive the original privately. Retired split-port settings are obsolete.

| Variable | Default and use |
|---|---|
| `PORT` | 3000, decimal integer 1–65535. Example: `PORT=3100 make prod`. |
| `BITBOARD_HOST` | 127.0.0.1. Use an explicit address only on a trusted network. |
| `ENGINE_PATH` | `../engine/chess-engine`. A trusted Bitboard-compatible executable supporting the fixed managed Hash handshake. |
| `BOOK_PATH` | `../engine/openings/performance.bin`. A readable Polyglot book up to 64 MiB, passed explicitly to the child. |
| `BITBOARD_HASH_MIB` | 32 MiB. Fixed table budget per managed engine, range 1–64. |
| `BITBOARD_ENGINE_COUNT` | 2 concurrent processes, range 1–4. Additional clients join the existing queue. |
| `DEBUG` | Default `false`. Use `true` for detailed bridge logs. |

Both runtimes validate Hash and engine count at startup. Each child reserves its Hash budget plus 128 MiB for book loading, search and runtime overhead until process close. The server calculates the aggregate budget as `(hashMiB + 128) × engineCount`. The defaults reserve 160 MiB per engine and 320 MiB across the pool. Four engines with 64 MiB Hash reach the 768 MiB ceiling. If your root `.env` or shell still sets `BITBOARD_ENGINE_POOL_MIB`, remove it to silence the startup warning. Its value is ignored.

One search worker serves each engine. The table is allocated once at startup. Browser sessions cannot resize it. These logical reservations apply to one server instance. Actual RSS varies, and the host supplies any hard OS memory ceiling.

Standalone UCI retains adjustable Hash sizes up to 32,768 MiB on 64-bit systems. A resize can temporarily hold both tables. Failed allocations preserve the current table.

Make sets `NODE_ENV` to `development` or `production`. The server reads the root file before initializing Next and the engine pool. Offline tuning, tournaments and direct UCI execution do not read it. Next retains its framework-specific precedence under `website/`: shell, `.env.<mode>.local`, `.env.local`, `.env.<mode>`, then `.env`. These files do not configure the managed pool. All settings in the table are server-only. The browser derives its socket URL from the page origin. Startup checks the port, executable and book before accepting sessions.

## Application limits

The engine accepts same-origin HTTP browser upgrades to `/api/engine`. Use the configured hostname or the listener’s local IP and port. A loopback connection also accepts `localhost`. Local integration clients may omit Origin. Forwarded headers have no role in admission. Use trusted clients even when explicitly binding another interface.

| Resource | Local policy |
|---|---|
| Engine WebSockets | Up to the configured engine count plus 20 connections (22 by default). Each connection requests one slot. The FIFO holds up to 20 waiters. Disconnect or release frees a queue place. |
| New engine connections | A server-wide burst up to the connection limit, replenished at two upgrades/second. A full server rejects the upgrade with HTTP 503. A depleted upgrade allowance returns 429. Retry later. |
| Engine messages | Text JSON, at most 16,384 UTF-8 bytes per message. Binary closes with 1003, oversize with 1009. Compression is disabled. |
| Requests per connection | Burst of 24, replenished at eight/second. Excess work returns `RATE_LIMITED`. Stop, release and the acknowledgment matching the outstanding result can proceed immediately. |
| Positions and imports | FEN up to 256 characters, six fields. A move list or imported PGN mainline supports up to 512 half-moves. PGN input supports 65,536 UTF-16 code units including annotations. The browser parses PGN locally. |

Admission limits apply to one server. Unrestricted public access remains unsupported.

## Continuing an interrupted game

Keep the page open. If the connection drops, the engine exits, or its session expires, Bitboard pauses both clocks and preserves the game, move history, playing side, board orientation and completed Training feedback. Recovery requests a fresh engine through the usual FIFO queue. Play resumes after the engine confirms the replayed position. The player's clock resumes on the player's turn. The engine clock resumes when its replacement search starts. Time spent disconnected or queued costs neither side time.

For an active session, automatic retries wait 1, 3 and 8 seconds. **Retry connection** starts another attempt after recovery stops. **Return to setup** cancels acquisition. A session can wait in the queue until a slot opens or you leave. An idle engine session expires after two minutes and an active allocation has a two-hour maximum.

You can browse Analysis history while waiting. A running analysis starts at the latest selected position with the current settings. An explicitly stopped analysis stays stopped. A replacement engine starts with fresh search and ponder state.

The game record lives in the current browser page. Reloading or closing it ends recovery. Account-based recovery, cross-device recovery and durable server-side game storage are unavailable.

## Engine and offline tuning

```sh
make -C engine
(cd engine && ./chess-engine --mode=gui)
make -C engine test
```

The engine supports legal move generation, make/unmake, tapered evaluation, alpha-beta search, iterative deepening, transposition tables, Polyglot openings, time controls and UCI. It ships with `builtin-default-v1`. The website README describes the UI and focused tests.

The website, terminal game and bundled Python GUI choose a fresh opening-book seed per native process. Direct UCI launches use the compiled profile seed for reproducible matches and tuning. Pass `--random-book-seed` to opt into automatic initialization with another UCI client. The native UCI handshake reports the starting seed. To replay a sequence, send `setoption name BookSeed value N` with the same candidate pool and move requests. Every explicit seed command restarts the sequence, including zero. Ordinary option updates and `ucinewgame` preserve its state.

Offline tuning is optional. Create `.venv` at the repository root, install `tools/tuning/requirements.txt`, provide private PGNs in `tuning/pgn/` and a reference Stockfish at `tuning/engines/stockfish` (or pass `STOCKFISH=/absolute/path`). Example targets:

```sh
make tune-estimate RELEASE_ID=v2 TUNE_MODE=prototype
make tune RELEASE_ID=v2
make tune-resume RELEASE_ID=v2
make tune-inspect RELEASE_ID=v2
make tune-verify RELEASE_ID=v2
```

Run the bounded Python unit suites with `.venv/bin/python -m unittest discover -s tools/tuning -p 'test_*.py'`. They use checked-in fixtures and temporary files.

Tuning never promotes automatically. The candidate executable for this example is `tuning/runs/v2/release/chess-engine-v2`. The separate commands `make tune-match RELEASE_ID=v2` and `make tune-promote-prepare RELEASE_ID=v2` request match testing and promotion preparation. Hash-locked promotion, rollback and `engine-release` remain explicit Makefile targets. `make tune-clean RELEASE_ID=v2 CONFIRM=1` cleans only that run. Full-corpus tuning and promotion should wait for trustworthy candidate and match validation.

## Current limitations

Use the application with trusted local clients. Training plots evaluations from White’s perspective. Gaps mark positions without an evaluation, and mate scores retain their distance. Training offers a two-ply takeback after a complete turn. Fair Play has no takebacks. Board Flip changes the view. Analysis can inspect earlier positions of completed PGNs. Native terminal scoring has known limitations. The server sends Fair Play sessions the final opponent move and gameplay lifecycle events. Evaluations, principal variations, search statistics and predicted replies stay outside that session protocol. Training receives coaching information and Analysis receives engine variations. Players on a local machine can still consult another session or an external engine. No calibrated Elo, WCAG conformance or production concurrency rating is claimed.

## Screenshots

<table>
  <tr>
    <td width="33.33%" align="center">
      <img src="./assets/screenshots/challenge.png"
          alt="Fair Play mode showing a live game against the Bitboard chess engine, featuring the interactive chessboard, move history, game clocks, captured pieces, and real-time engine interaction through the web interface."
          width="100%" />
    </td>
    <td width="33.33%" align="center">
      <img src="./assets/screenshots/training-mode.png"
        alt="Bitboard training mode with chessboard, move feedback, and engine-assisted practice workflow"
        width="100%" />
    </td>
    <td width="33.33%" align="center">
      <img src="./assets/screenshots/analysis-mode.png"
        alt="Bitboard analysis mode showing real-time engine evaluation, principal variation, depth, and move history"
        width="100%" />
    </td>
  </tr>
  <tr>
    <td align="center"><strong>Fair Play Mode</strong></td>
    <td align="center"><strong>Training Mode</strong></td>
    <td align="center"><strong>Analysis Mode</strong></td>
  </tr>
</table>
