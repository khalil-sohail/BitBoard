#!/usr/bin/env bash
set -euo pipefail
engine=${ENGINE:-./chess-engine}
book=$(mktemp)
trap 'rm -f "$book"' EXIT

standalone=$("$engine" --mode=gui --book="$book" <<'UCI'
uci
setoption name Hash value 1.5
setoption name Hash value -1
setoption name Hash value 0
setoption name Hash value 2
setoption name Hash value 1
isready
quit
UCI
)
[[ $(grep -cx 'info string Invalid Hash value' <<<"$standalone") == 3 ]]
grep -q '^info string Hash set to 2 MiB' <<<"$standalone"
grep -q '^info string Hash set to 1 MiB' <<<"$standalone"
grep -qx 'readyok' <<<"$standalone"

managed=$("$engine" --mode=gui --book="$book" --managed-hash-mib=1 <<'UCI'
uci
setoption name Hash value 2
ucinewgame
isready
quit
UCI
)
grep -qx 'option name Hash type spin default 1 min 1 max 1' <<<"$managed"
grep -qx 'info string Invalid Hash value' <<<"$managed"
grep -qx 'readyok' <<<"$managed"
if "$engine" --mode=gui --managed-hash-mib=65 </dev/null; then exit 1; fi
echo 'Native Hash configuration tests passed'
