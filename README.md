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

Production builds the native engine, standard Next production output and compiled TypeScript server as needed. Both modes use one custom Node server on one port for pages, public/static assets and same-origin `/api/engine`. Each admitted browser session has a native engine child. The existing queue and search limits apply in both modes. After changing compilers or native build flags, run `make clean` before rebuilding. Run the modes separately in one checkout. Stop running servers before cleaning or rebuilding their output.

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

No environment file is required. Set overrides in the shell or standard Next environment files under `website/`. Shell values take precedence. Relative resource paths are resolved from `website/`.

| Variable | Default and use |
|---|---|
| `PORT` | 3000. Example: `PORT=3100 make prod`. |
| `BITBOARD_HOST` | 127.0.0.1. Use an explicit address only on a trusted network. |
| `ENGINE_PATH` | `../engine/chess-engine`. A trusted Bitboard-compatible executable supporting the fixed managed Hash handshake. |
| `BOOK_PATH` | `../engine/openings/performance.bin`. A readable Polyglot book up to 64 MiB, passed explicitly to the child. |
| `BITBOARD_HASH_MIB` | 32 MiB. Fixed table budget per managed engine, range 1–64. |
| `BITBOARD_ENGINE_COUNT` | 2 concurrent processes, range 1–4. Additional clients join the existing queue. |
| `BITBOARD_ENGINE_POOL_MIB` | 320 MiB. Must cover engine count × (Hash + 128 MiB), maximum 768 MiB. |
| `DEBUG` | Set to `true` for detailed bridge logs. |

Both runtimes validate these integer settings at startup. Each child reserves its Hash budget plus 128 MiB for book loading, search and runtime overhead until process close. One search worker serves each engine. The table is allocated once at startup. Browser sessions cannot resize it. These reservations apply to one server instance. Actual RSS varies, and the host supplies any hard OS memory ceiling.

Standalone UCI retains adjustable Hash sizes up to 32,768 MiB on 64-bit systems. A resize can temporarily hold both tables. Failed allocations preserve the current table.

Launch commands set `NODE_ENV`. Configuration stays on the server. The browser derives its socket URL from the page origin. Startup checks the port, executable and book before accepting sessions.

## Engine and offline tuning

```sh
make -C engine
(cd engine && ./chess-engine --mode=gui)
make -C engine test
```

The engine supports legal move generation, make/unmake, tapered evaluation, alpha-beta search, iterative deepening, transposition tables, Polyglot openings, time controls and UCI. It ships with `builtin-default-v1`. The website README describes the UI and focused tests.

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

Use the application with trusted local clients. Dependency security, reconnect behavior, game history/Undo, player ownership on board flip, and some Analysis and native terminal-scoring paths have known defects. Fair Play hides analysis in the interface but still receives engine telemetry. No calibrated Elo, WCAG conformance or production concurrency rating is claimed.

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
