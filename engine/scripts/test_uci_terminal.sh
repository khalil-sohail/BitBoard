#!/usr/bin/env bash
set -euo pipefail
book=$(mktemp)
trap 'rm -f "$book"' EXIT
coproc SEARCH { "${ENGINE:-./chess-engine}" --mode=gui --book="$book"; }
pid=$SEARCH_PID
send() { printf '%s\n' "$1" >&"${SEARCH[1]}"; }
until_line() {
    output=''
    local line
    while IFS= read -r -t 15 line <&"${SEARCH[0]}"; do
        output+="$line"$'\n'
        [[ $line == "$1"* ]] && return 0
    done
    echo "Expected $1, received $output" >&2
    return 1
}
search() {
    send ucinewgame
    send "position $1"
    send "go depth $2"
    until_line bestmove
    printf '%s' "$output" | grep -E "info depth $2 multipv 1 score $3 |info depth 0 multipv 1 score $3 "
    printf '%s' "$output" | grep -E "^bestmove $4( |$)"
}
send uci
until_line uciok
send 'setoption name OwnBook value false'
send 'setoption name Hash value 32'
send isready
until_line readyok
mate='fen 7k/8/5KQ1/8/8/8/8/8 w - - 0 1'
search "$mate" 1 'mate 1' g6g7
search "$mate" 4 'mate 1' g6g7
search 'fen 8/8/8/8/8/5kq1/8/7K b - - 0 1' 1 'mate 1' g3g2
search 'fen 8/8/8/8/2Q4K/8/8/7k w - - 0 1' 4 'mate 2' h4g3
search 'fen 8/8/8/8/2Q5/6K1/8/7k b - - 1 1' 3 'mate -1' h1g1
search 'fen 7k/5K2/6Q1/8/8/8/8/8 b - - 0 1' 1 'cp 0' 0000
search 'fen 7k/6Q1/6K1/8/8/8/8/8 b - - 100 1' 1 'mate 0' 0000
search 'fen 4k3/8/8/8/8/8/PPPPPPPP/RNBQKBNR w KQ - 0 1' 1 'cp [1-9][0-9]{3}' '[a-h][1-8][a-h][1-8]'
search startpos 2 'cp -?[0-9]+' '[a-h][1-8][a-h][1-8]'
send 'setoption name MultiPV value 8'
send ucinewgame
send 'position fen 7k/8/8/8/8/8/8/R3K3 w - - 0 1 moves e1d1 h8g8 d1e1'
send 'go depth 1'
until_line bestmove
printf '%s' "$output" | grep -E 'score cp 0 .* pv g8h8$'
send 'setoption name MultiPV value 1'
send 'position startpos'
send 'go infinite'
until_line 'info depth 2 '
send stop
until_line bestmove
[[ $output != *'stopReason terminal'* && $output != *'bestmove 0000'* ]]
send quit
wait "$pid"
echo 'UCI terminal, replay and stop tests passed'
