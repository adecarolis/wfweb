#!/usr/bin/env bash
# Orchestrate the virtual-rig test bench: one virtualrig + N wfweb instances,
# each wfweb connecting over LAN UDP to its own virtual IC-7610.
#
# Usage:
#   ./scripts/testrig.sh up [INTERNAL] [EXTERNAL] [virtualrig flags...]
#                                                       (default 2 0, max 16 total)
#   ./scripts/testrig.sh down
#   ./scripts/testrig.sh status
#   ./scripts/testrig.sh logs [i|virtualrig]
#
# INTERNAL is the number of LAN-UDP virtual rigs (each gets its own wfweb).
# EXTERNAL is the number of slots reserved for outside programs (JS8Call,
# wsjt-x, ...) that connect via Hamlib NET rigctl + PulseAudio. testrig
# does NOT auto-launch anything for external slots — it just prints the
# connection info so you can wire up the program yourself.
#
# Examples:
#   ./scripts/testrig.sh up 2          # 2 internal, 0 external (back-compat)
#   ./scripts/testrig.sh up 1 1        # 1 internal + 1 external (e.g. JS8Call)
#   ./scripts/testrig.sh up 2 1 --broadcast --noise 50
#
# Anything after the two counts is forwarded to virtualrig.
#
# TESTRIG_SHARED=1 starts every wfweb with --shared (Shared Station), its
# accounts under .testrig/shared_<i>; the setup code is in wfweb_<i>.log.
#
# Scratch dir .testrig/ holds PIDs, logs, per-instance settings files and
# per-instance scratch logbooks (logbook_<i>.adi) — bench QSOs never reach
# the operator's real logbook.

set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$SCRIPT_DIR/.." && pwd)
SCRATCH="$REPO/.testrig"
VIRTUALRIG="$REPO/tools/virtualrig/virtualrig"
WFWEB="$REPO/wfweb"
BASE_PORT=50001      # virtualrig rig 0 control port; civ=+1, audio=+2, next rig=+10
WEB_BASE=9080        # wfweb #i serves HTTPS on WEB_BASE+i*10, WebSocket on WEB_BASE+i*10+1
WEB_STEP=10          # wfweb also binds webPort+1 for WebSocket, so stride must be >= 2
CTRL_PORT=5900       # virtualrig control panel (HTTP)
RIGCTLD_BASE=4532    # external slot e gets rigctld on RIGCTLD_BASE+e

die() { echo "testrig: $*" >&2; exit 1; }

require_binaries() {
    [[ -x "$VIRTUALRIG" ]] || die "virtualrig not built. Run: cd tools/virtualrig && qmake && make -j\$(nproc)"
    [[ -x "$WFWEB" ]]      || die "wfweb not built. Run: qmake wfweb.pro && make -j\$(nproc)"
}

pid_alive() {
    local pidfile=$1
    [[ -f "$pidfile" ]] || return 1
    local pid
    pid=$(cat "$pidfile" 2>/dev/null) || return 1
    [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null
}

stop_pidfile() {
    local pidfile=$1
    [[ -f "$pidfile" ]] || return 0
    local pid
    pid=$(cat "$pidfile" 2>/dev/null) || { rm -f "$pidfile"; return 0; }
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
        kill -TERM "$pid" 2>/dev/null || true
        # Give it ~3s to exit gracefully.
        for _ in 1 2 3 4 5 6; do
            kill -0 "$pid" 2>/dev/null || break
            sleep 0.5
        done
        kill -0 "$pid" 2>/dev/null && kill -KILL "$pid" 2>/dev/null || true
    fi
    rm -f "$pidfile"
}

count_existing_wfwebs() {
    # Echo the highest-numbered wfweb_<i>.pid that exists, plus 1 (the count).
    local i=0
    while [[ -f "$SCRATCH/wfweb_${i}.pid" ]]; do
        i=$((i + 1))
    done
    echo "$i"
}

wait_for_web() {
    local port=$1
    local deadline=$(( $(date +%s) + 15 ))
    while (( $(date +%s) < deadline )); do
        # -k: skip TLS verify (self-signed). -o /dev/null -w %{http_code}: just care if it answers.
        local code
        # A failed connect already prints 000 for %{http_code}: an `|| echo 000`
        # here made it "000000", which passed the test below, so this returned
        # at once and a bench test could reach the page before it listened.
        code=$(curl -sk -o /dev/null -w '%{http_code}' --connect-timeout 1 --max-time 2 \
            "https://127.0.0.1:${port}/" 2>/dev/null) || true
        # Any real status code means the HTTP server is listening and replying.
        if [[ "$code" =~ ^[1-5][0-9][0-9]$ ]]; then
            return 0
        fi
        sleep 0.5
    done
    return 1
}

cmd_up() {
    require_binaries
    local n=${1:-2}
    shift || true
    [[ "$n" =~ ^[0-9]+$ ]] || die "INTERNAL must be an integer"

    # If next arg is numeric, it's the external count; otherwise default 0
    # and treat all remaining args as passthrough flags.
    local n_ext=0
    if [[ ${1:-} =~ ^[0-9]+$ ]]; then
        n_ext=$1
        shift
    fi
    local extra_args=("$@")

    (( n + n_ext >= 1 ))       || die "Need at least one slot (INTERNAL + EXTERNAL >= 1)"
    (( n + n_ext <= 16 ))      || die "INTERNAL + EXTERNAL must be <= 16 (got $n+$n_ext)"

    if pid_alive "$SCRATCH/virtualrig.pid"; then
        die "test rig already running (.testrig/virtualrig.pid). Run: $0 down"
    fi

    mkdir -p "$SCRATCH"

    echo "testrig: starting virtualrig (internal=$n, external=$n_ext, base port $BASE_PORT)"
    # Note: the subshell groups the cd with the launch but the `&` inside it
    # backgrounds the nohup itself (not the enclosing subshell), so `$!` is the
    # real virtualrig PID. Writing it inside the subshell keeps the whole thing
    # local — we don't touch the parent shell's cwd.
    (
        cd "$REPO"
        nohup "$VIRTUALRIG" --rigs "$n" --external "$n_ext" \
            --base-port "$BASE_PORT" --rigctld-base-port "$RIGCTLD_BASE" \
            "${extra_args[@]}" \
            > "$SCRATCH/virtualrig.log" 2>&1 &
        echo $! > "$SCRATCH/virtualrig.pid"
    )

    # Give virtualrig a moment to bind sockets.
    sleep 1
    if ! pid_alive "$SCRATCH/virtualrig.pid"; then
        echo "testrig: virtualrig exited immediately. Last log lines:" >&2
        tail -n 20 "$SCRATCH/virtualrig.log" >&2 || true
        exit 1
    fi

    for (( i=0; i<n; i++ )); do
        local ctrl=$(( BASE_PORT + i*10 ))
        local civ=$((  BASE_PORT + i*10 + 1 ))
        local aud=$((  BASE_PORT + i*10 + 2 ))
        local web=$(( WEB_BASE + i*WEB_STEP ))
        local settings="$SCRATCH/wfweb_${i}.ini"
        local log="$SCRATCH/wfweb_${i}.log"
        local logbook="$SCRATCH/logbook_${i}.adi"
        local sstvdir="$SCRATCH/sstv_${i}"
        local contestdir="$SCRATCH/contest_${i}"
        local pidfile="$SCRATCH/wfweb_${i}.pid"
        local shared_args=()
        if [[ -n "${TESTRIG_SHARED:-}" ]]; then
            shared_args=(--shared --shared-dir "$SCRATCH/shared_${i}")
        fi

        echo "testrig: starting wfweb #$i (web :$web -> rig LAN :$ctrl/$civ/$aud)"
        # --logbook / --no-remote-log: without them wfweb falls back to the
        # operator's real <AppData>/logbook.adi, and a QSO between the bench
        # stations would land in the station log (and any remote logger).
        # --sstv-dir likewise keeps bench SSTV pictures out of <AppData>/sstv.
        (
            cd "$REPO"
            nohup "$WFWEB" \
                -s "$settings" \
                -l "$log" \
                --logbook "$logbook" \
                --sstv-dir "$sstvdir" \
                --contest-dir "$contestdir" \
                --no-remote-log \
                -p "$web" \
                --lan 127.0.0.1 \
                --lan-control "$ctrl" \
                --lan-serial  "$civ" \
                --lan-audio   "$aud" \
                --lan-user    wfweb \
                --lan-pass    wfweb \
                "${shared_args[@]}" \
                </dev/null >/dev/null 2>&1 &
            echo $! > "$pidfile"
        )
    done

    # Poll each web server until it responds, so we don't print URLs that 404.
    echo "testrig: waiting for web UIs to come up..."
    for (( i=0; i<n; i++ )); do
        local web=$(( WEB_BASE + i*WEB_STEP ))
        if ! wait_for_web "$web"; then
            echo "testrig: wfweb #$i (:$web) did not become ready within 15s." >&2
            echo "        See: $SCRATCH/wfweb_${i}.log" >&2
        fi
    done

    # Labels match virtualrig's "virtual-IC7300-A..P" naming.
    local labels="ABCDEFGHIJKLMNOP"
    echo
    echo "Test rig is up (internal=$n, external=$n_ext)."
    echo
    for (( i=0; i<n; i++ )); do
        local web=$(( WEB_BASE + i*WEB_STEP ))
        local label=${labels:i:1}
        printf '  Rig #%d  "virtual-IC7300-%s"   https://127.0.0.1:%d\n' "$i" "$label" "$web"
    done
    if (( n_ext > 0 )); then
        echo
        echo "  External slots — wire your program in manually:"
        for (( e=0; e<n_ext; e++ )); do
            local idx=$(( n + e ))
            local label=${labels:idx:1}
            local rport=$(( RIGCTLD_BASE + e ))
            printf '    Slot #%d "external-%s"\n' "$idx" "$label"
            printf '       CAT     →  Hamlib NET rigctl  127.0.0.1:%d\n' "$rport"
            printf '       Output  →  virtualrig-%s-output  (program TX → rig)\n' "$label"
            printf '       Input   →  virtualrig-%s-input   (rig RX → program)\n' "$label"
        done
    fi
    echo
    printf '  Bench control panel:               http://127.0.0.1:%d\n' "$CTRL_PORT"
    echo
    echo "virtualrig log:  $SCRATCH/virtualrig.log"
    if (( n > 0 )); then
        echo "wfweb logs:      $SCRATCH/wfweb_{0..$((n-1))}.log"
        echo "wfweb logbooks:  $SCRATCH/logbook_{0..$((n-1))}.adi (scratch)"
    fi
    echo
    echo "Stop with:       $0 down"
}

cmd_down() {
    [[ -d "$SCRATCH" ]] || { echo "testrig: nothing to stop."; return 0; }
    local stopped=0
    for pidfile in "$SCRATCH"/wfweb_*.pid; do
        [[ -e "$pidfile" ]] || continue
        stop_pidfile "$pidfile"
        stopped=$((stopped + 1))
    done
    if [[ -f "$SCRATCH/virtualrig.pid" ]]; then
        stop_pidfile "$SCRATCH/virtualrig.pid"
        stopped=$((stopped + 1))
    fi
    if (( stopped == 0 )); then
        echo "testrig: nothing was running."
    else
        echo "testrig: stopped $stopped process(es). Logs kept in $SCRATCH/."
    fi
}

cmd_status() {
    [[ -d "$SCRATCH" ]] || { echo "testrig: not running (no $SCRATCH)."; return 0; }
    if pid_alive "$SCRATCH/virtualrig.pid"; then
        echo "virtualrig: UP (pid $(cat "$SCRATCH/virtualrig.pid"))"
    else
        echo "virtualrig: down"
    fi
    local n
    n=$(count_existing_wfwebs)
    for (( i=0; i<n; i++ )); do
        local pidfile="$SCRATCH/wfweb_${i}.pid"
        local web=$(( WEB_BASE + i*WEB_STEP ))
        if pid_alive "$pidfile"; then
            printf 'wfweb #%d:   UP (pid %s)   https://127.0.0.1:%d\n' \
                "$i" "$(cat "$pidfile")" "$web"
        else
            printf 'wfweb #%d:   down\n' "$i"
        fi
    done
}

cmd_logs() {
    local which=${1:-virtualrig}
    local path
    case "$which" in
        virtualrig|vr|rig) path="$SCRATCH/virtualrig.log" ;;
        [0-9]|[0-9][0-9])  path="$SCRATCH/wfweb_${which}.log" ;;
        *) die "logs target must be 'virtualrig' or a wfweb index (0..N-1)" ;;
    esac
    [[ -f "$path" ]] || die "log not found: $path"
    tail -F "$path"
}

main() {
    local cmd=${1:-}
    shift || true
    case "$cmd" in
        up)     cmd_up "$@" ;;
        down)   cmd_down "$@" ;;
        status) cmd_status "$@" ;;
        logs)   cmd_logs "$@" ;;
        ''|help|-h|--help)
            sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'
            ;;
        *) die "unknown command: $cmd (try: up | down | status | logs)" ;;
    esac
}

main "$@"
