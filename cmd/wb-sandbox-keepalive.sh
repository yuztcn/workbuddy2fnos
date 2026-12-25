#!/bin/bash
# WB-SANDBOX-KEEPALIVE v3 for WorkBuddy on fnOS   (2026-12-01)
#
# Root cause proven on a live fnOS install (v5.12.2):
#   the sandbox CLI derives /tmp/workbuddy-sandbox-center-<hash>.sock from
#   app_home (/vol3/@appdata/workbuddy/.workbuddy) and connects to it, but on
#   fnOS NOTHING ever spawns sandbox-center.  The socket therefore never
#   exists, every RunExecutable fails with
#       0xFFFFF826 center 规则快照不可用（--uid 未传或 center 从未可达且无缓存）
#   and because the guard only watches log paths that fnOS never writes, the
#   sandbox stays dead until someone starts the center by hand.
#
# Verified fix (live, reproduced end-to-end):
#   SANDBOX_CENTER_UID=<business uid>  <center> --app_home <app_home>
#   creates exactly the socket the CLI waits for (hash d136719fd9023e6e on
#   this install) and the sandbox recovers immediately.
#
# This script owns exactly one center.  Single instance via flock, so it can be
# launched from @reboot, from cron every 2 minutes and from cmd/main start
# without ever producing duplicates.
#
# Modes:
#   (no arg)   run the supervision loop forever
#   --ensure   start the loop only if it is not already running, then exit
#   --once     do a single check pass, then exit (for doctor / manual test)
set -u

SELF_BIN="$(command -v bash 2>/dev/null || echo /bin/bash)"
APP=workbuddy
APP_USER=workbuddy
INTERVAL=10
FASTFAIL_LIMIT=3
SLOW_INTERVAL=60

# ---------------------------------------------------------------- data dirs --
# cron/@reboot provide no TRIM_* env, so fall back to a volume glob.
VAR="${TRIM_PKGVAR:-}"
if [ -z "$VAR" ] || [ ! -d "$VAR" ]; then
    VAR=""
    for d in /vol*/@appdata/$APP; do
        [ -d "$d" ] && { VAR="$d"; break; }
    done
fi
[ -n "$VAR" ] || exit 0

# [fnos-fix] normalize to real path: agent rule-sync hashes the real /vol path.
VAR="$(readlink -f "$VAR" 2>/dev/null || printf %s "$VAR")"

APPHOME="$VAR/.workbuddy"
UIDF="$VAR/etc/sandbox-uid"
LOG="$VAR/log/sandbox-keepalive.log"
LOCK=/var/lock/wb-sandbox-keepalive.lock
PIDF=/var/lock/wb-sandbox-keepalive.pid

mkdir -p "$VAR/log" /var/lock 2>/dev/null || true

log() {
    # cap at 512KB so a long-lived daemon cannot fill the volume
    if [ -f "$LOG" ]; then
        sz=$(stat -c %s "$LOG" 2>/dev/null || echo 0)
        case "$sz" in ''|*[!0-9]*) sz=0 ;; esac
        [ "$sz" -gt 524288 ] && { tail -c 200000 "$LOG" > "$LOG.tmp" 2>/dev/null && mv -f "$LOG.tmp" "$LOG" 2>/dev/null; }
    fi
    printf '%s - %s\n' "$(date '+%F %T')" "$*" >> "$LOG" 2>/dev/null
}

# ------------------------------------------------------------ single instance --
take_lock() {
    if command -v flock >/dev/null 2>&1; then
        exec 9>"$LOCK" 2>/dev/null || return 0
        flock -n 9 || return 1
        return 0
    fi
    # no flock: fall back to the pidfile probe (racy but adequate as a backstop)
    loop_running && return 1
    return 0
}

loop_running() {
    local p
    [ -s "$PIDF" ] || return 1
    p=$(cat "$PIDF" 2>/dev/null)
    case "$p" in ''|*[!0-9]*) return 1 ;; esac
    [ -d "/proc/$p" ] || return 1
    tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null | grep -q 'wb-sandbox-keepalive' || return 1
    return 0
}

# ------------------------------------------------------------------- helpers --
center_bin() {
    local c
    for c in "${TRIM_APPDEST:-/var/apps/$APP/target}"/runtime/cli/vendor/sandbox/*/sandbox-center \
             /var/apps/$APP/target/runtime/cli/vendor/sandbox/*/sandbox-center \
             /var/apps/$APP/runtime/cli/vendor/sandbox/*/sandbox-center \
             /vol*/@appcenter/$APP/runtime/cli/vendor/sandbox/*/sandbox-center; do
        [ -x "$c" ] && { printf '%s' "$c"; return 0; }
    done
    return 1
}

resolve_uid() {
    local u
    if [ -s "$UIDF" ]; then
        u=$(cat "$UIDF" 2>/dev/null || true)
        case "$u" in
            ''|*[!A-Za-z0-9_-]*) : ;;
            *) printf '%s' "$u"; return 0 ;;
        esac
    fi
    u=$(ls -1dt "$APPHOME"/user-*-personal 2>/dev/null | head -n 1 \
        | sed -n 's#.*/user-\([A-Za-z0-9_-]*\)-personal$#\1#p')
    [ -n "$u" ] || return 1
    mkdir -p "$(dirname "$UIDF")" 2>/dev/null || true
    printf '%s' "$u" > "$UIDF" 2>/dev/null \
        && chown "$APP_USER:$APP_USER" "$UIDF" 2>/dev/null \
        && chmod 600 "$UIDF" 2>/dev/null
    log "recovered uid file: $u"
    printf '%s' "$u"
}

center_alive() { pgrep -f -- 'sandbox-center .*--app_home' >/dev/null 2>&1; }
adapter_alive() { pgrep -f 'adapter/server[.]mjs' >/dev/null 2>&1; }

center_pid() { pgrep -f -- 'sandbox-center .*--app_home' 2>/dev/null | head -n 1; }

# stale lock/socket whose holder is gone (or is a recycled pid) must go first,
# otherwise a fresh center reads the lock, assumes an older center owns it and
# exits with code 3.
sweep_stale() {
    local f pid cmd
    center_alive && return 0
    for f in /tmp/workbuddy-sandbox-center-*.lock /tmp/workbuddy-sandbox-center-*.sock; do
        [ -e "$f" ] || continue
        pid=""
        case "$f" in
            *.lock) pid=$(head -c 64 "$f" 2>/dev/null | tr -dc '0-9') ;;
        esac
        if [ -n "$pid" ] && [ "$pid" -gt 0 ] 2>/dev/null && [ -d "/proc/$pid" ]; then
            cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)
            case "$cmd" in *sandbox-center*) continue ;; esac
        fi
        rm -f "$f" 2>/dev/null && log "swept stale $f (pid=${pid:-none})"
    done
}

start_center() {
    local uid bin
    uid=$(resolve_uid) || { log "no business uid yet, skip"; return 1; }
    bin=$(center_bin)  || { log "center binary not found, skip"; return 1; }
    log "starting center uid=$uid app_home=$APPHOME"
    if [ "$(id -u)" = "0" ]; then
        setsid runuser -u "$APP_USER" -- env SANDBOX_CENTER_UID="$uid" \
            "$bin" --app_home "$APPHOME" >> "$LOG" 2>&1 < /dev/null &
    else
        setsid env SANDBOX_CENTER_UID="$uid" \
            "$bin" --app_home "$APPHOME" >> "$LOG" 2>&1 < /dev/null &
    fi
    local i=0
    while [ "$i" -lt 20 ]; do
        sleep 1
        if center_alive; then
            log "center up (pid=$(center_pid))"
            return 0
        fi
        i=$((i + 1))
    done
    log "center start FAILED (no process after 20s)"
    return 1
}

# one supervision step; echoes 0 when the center is (or just became) healthy
step() {
    adapter_alive || return 0          # app stopped -> nothing to do
    center_alive && return 0
    sweep_stale
    start_center
}

# ------------------------------------------------------------------- modes --
case "${1:-}" in
--ensure)
    loop_running && exit 0
    # Spawn a DETACHED loop and return at once.  Do not exec into loop mode:
    # the flock fd would be inherited and the re-opened lock would deadlock.
    setsid "$SELF_BIN" "$0" >> "$LOG" 2>&1 < /dev/null &
    exit 0
    ;;
--once)
    step >/dev/null 2>&1
    center_alive && echo "center alive (pid=$(center_pid))" || echo "center absent"
    exit 0
    ;;
esac

# --- loop mode -----------------------------------------------------------------
take_lock || exit 0
printf '%s' "$$" > "$PIDF" 2>/dev/null || true
log "keepalive loop started (pid=$$, data=$VAR)"

fails=0
while :; do
    if adapter_alive && ! center_alive; then
        if step; then
            fails=0
            sleep "$INTERVAL"
            continue
        fi
        fails=$((fails + 1))
        if [ "$fails" -ge "$FASTFAIL_LIMIT" ]; then
            log "center keeps dying, backing off to ${SLOW_INTERVAL}s"
            sleep "$SLOW_INTERVAL"
            continue
        fi
    else
        fails=0
    fi
    sleep "$INTERVAL"
done
