#!/bin/bash
# WorkBuddy fnOS sandbox-center guard (v5.12.2-rebootfix4 - authoritative copy).
# v5.12.2: 5.12.0's sandbox_error_recent only grepped info.log, but fail-closed
# errors are written by the CLI to logs/sandbox/<session>/sandbox_<ts>.log ->
# the guard never saw them, never restarted the adapter, and a center that
# died after a nightly unclean shutdown stayed dead until manual help.
# This version scans the CLI logs (last hour) with info.log as fallback;
# everything else (sweep with pid verification, 15-min cooldown, P1
# idle-vs-broken gating) is unchanged from 5.12.0.
# Authoritative copy lives in cmd/sandbox-guard.sh; watchdog restores it over
# adapter/sandbox-guard.sh whenever a stale/overwritten version is detected.
#
# v5.12.0-fnosfix fixes two defects in 5.11.9-rebootfix:
#   1) P0: ensure_center used raw ${TRIM_APPDEST} under `set -u`.  root crontab
#      invokes watchdog -> guard with NO TRIM_* env, so guard died at line 113
#      ("TRIM_APPDEST: unbound variable") and never recovered the center.
#      FIX: always use the canonicalized ${DEST}; watchdog also injects env.
#   2) P1: daemon spawns sandbox-center ON DEMAND (spawn-if-missing).  A center
#      absence while the adapter is idle is NORMAL.  5.11.9 would restart the
#      adapter every 2 minutes once (1) was fixed, killing live sessions.
#      FIX: restart is gated by real sandbox-error evidence + 15-min cooldown.
#
# ROOT CAUSE of "sandbox broken after restart/shutdown" (fixed here):
#   A) Stale lock in /tmp: sandbox-center's single-instance lock lives at
#      /tmp/workbuddy-sandbox-center-<hash>.lock and stores the holder pid.
#      On an app restart (cmd/main stop -> start) the center is killed but the
#      lock FILE survives in /tmp.  The freshly spawned center then reads the
#      stale lock, believes an "older center" still holds the lock, and exits
#      with code 3 (lock-conflict).  The daemon retries spawn 10 times, all
#      fail, connect times out -> rule snapshot unavailable -> fail-closed
#      ("sandbox creation failed (0xFFFFF826)").
#   B) Double-center race: this guard used to spawn its OWN center (with only
#      --app_home, so it listens on the plain hash socket) while the daemon
#      spawns its center on the epoch socket (hash-<daemonPid>.sock).  When the
#      guard's orphan center won the lock first, the daemon could never claim
#      it -> permanent sandbox death until manual intervention.
#   FIX: this guard NEVER spawns a center anymore.  The daemon is the single
#      owner of sandbox-center.  When the center is observed dead while the
#      adapter is alive, the guard restarts the ADAPTER (cmd/main restart) so
#      the daemon respawns its center on its own epoch socket.  Stale
#      /tmp lock+socket files are swept by cmd/main (stop/start) and by the
#      watchdog as a last-resort backstop.
#
# Socket note: socket name = FNV-1a hash of the FULL app_home path string;
# VAR/DEST are canonicalized via readlink -f so the CLI computes the same hash.
#
# UID source: prefer the user-*-personal directory name (the UID the CLI
# actually uses), fall back to settings.json legacyOwnerUid, then persisted.
#
# Modes:
#   once             - wait up to WB_GUARD_WAIT s for the business UID, then report
#   cron             - self-heal: dead center + live adapter -> adapter restart
#   stop             - stop center (used by uninstall)
#   status           - print state

set -u
# cron's default PATH often lacks /usr/sbin (where runuser lives).
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

APP="workbuddy"
DEST="${TRIM_APPDEST:-/var/apps/${APP}/target}"
VAR="${TRIM_PKGVAR:-/var/apps/${APP}/var}"
# CRITICAL: center socket name is a hash of the app_home path string; the CLI
# computes it from the dereferenced real data dir. Always canonicalize.
[ -d "$VAR" ] && VAR="$(readlink -f "$VAR" 2>/dev/null || printf '%s' "$VAR")"
[ -d "$DEST" ] && DEST="$(readlink -f "$DEST" 2>/dev/null || printf '%s' "$DEST")"
RUN_AS="${TRIM_USERNAME:-${APP}}"
LOG_FILE="${VAR}/log/sandbox-guard.log"
UID_FILE="${VAR}/etc/sandbox-uid"
WAIT_SECS="${WB_GUARD_WAIT:-600}"
SELF="$(readlink -f "$0" 2>/dev/null || printf '%s' "$0")"
RESTART_STAMP="${VAR}/etc/sandbox-guard.last-restart"
RESTART_COOLDOWN="${WB_GUARD_RESTART_COOLDOWN:-900}"   # seconds; anti-restart-storm

log_msg() { echo "$(date '+%Y-%m-%d %H:%M:%S') - $1" >> "${LOG_FILE}" 2>/dev/null || true; }
valid_id() { case "$1" in ''|*[!A-Za-z0-9_-]*) return 1 ;; *) return 0 ;; esac; }

center_bin() {
    local b
    for b in "${DEST}"/runtime/cli/vendor/sandbox/*/sandbox-center; do
        [ -f "$b" ] || continue
        [ -x "$b" ] || chmod 755 "$b" 2>/dev/null || true
        [ -x "$b" ] && { printf '%s' "$b"; return 0; }
    done
    return 1
}

resolve_uid() {
    local v d f
    # Prefer the directory the CLI actually uses (user-<uid>-personal).
    for d in "${VAR}/.workbuddy" "${VAR}/.workbuddy/app" "${VAR}/data" "${VAR}"; do
        [ -d "$d" ] || continue
        v="$(ls -1dt "${d}"/user-*-personal 2>/dev/null | head -n 1 | sed -n 's#.*/user-\([A-Za-z0-9_-]\{1,64\}\)-personal$#\1#p')"
        if valid_id "$v"; then printf '%s' "$v"; return 0; fi
    done
    f="${VAR}/.workbuddy/settings.json"
    if [ -r "$f" ]; then
        v="$(sed -n 's/.*"legacyOwnerUid"[[:space:]]*:[[:space:]]*"*\([A-Za-z0-9_-]\{1,64\}\).*/\1/p' "$f" 2>/dev/null | head -n 1)"
        if valid_id "$v"; then printf '%s' "$v"; return 0; fi
    fi
    [ -s "$UID_FILE" ] && { v="$(cat "$UID_FILE" 2>/dev/null || true)"; valid_id "$v" && { printf '%s' "$v"; return 0; }; }
    return 1
}

persist_uid() {
    mkdir -p "${VAR}/etc" 2>/dev/null || true
    printf '%s' "$1" > "${UID_FILE}" 2>/dev/null || true
    chmod 600 "${UID_FILE}" 2>/dev/null || true
    chown "${RUN_AS}:${RUN_AS}" "${UID_FILE}" 2>/dev/null || chown "${RUN_AS}" "${UID_FILE}" 2>/dev/null || true
}

center_pid()     { pgrep -u "${RUN_AS}" -f -- 'sandbox-center .*--app_home' 2>/dev/null | head -n 1; }
supervisor_pid() { pgrep -u "${RUN_AS}" -f -- 'sandbox-guard[.]sh supervise' 2>/dev/null | head -n 1; }
adapter_running(){ pgrep -u "${RUN_AS}" -f 'adapter/server[.]mjs' >/dev/null 2>&1; }

# --- v5.12.0-fnosfix helper: distinguish "idle" from "broken" --------------
# The daemon spawns sandbox-center with "spawn-if-missing" only when a sandbox
# request arrives.  No center + live adapter is therefore NOT a failure by
# itself.  We only restart the adapter when the daemon log shows a recent
# sandbox failure AND no stale lock explains it.
sandbox_error_recent() {
    # v5.12.2: fail-closed errors are written by the CLI to
    # <var>/logs/sandbox/<session>/sandbox_<ts>.log, NOT (only) to info.log.
    # Scan the CLI logs first (errors within the last hour), then info.log.
    local f ts now cutoff
    now="$(date +%s 2>/dev/null || printf '0')"
    cutoff=$((now - 3600))
    # v5.12.3: on fnOS the CLI writes its session logs to
    #   <var>/.workbuddy/logs/sandbox/<yyyymmdd>/sandbox_<pid>_<seq>.log
    # (note the extra .workbuddy level), so 5.12.2 scanned a directory that
    # does not exist and never saw a single error.  Scan both layouts.
    for f in "${VAR}"/logs/sandbox/*/sandbox_*.log \
             "${VAR}"/.workbuddy/logs/sandbox/*/sandbox_*.log; do
        [ -e "$f" ] || continue
        ts="$(stat -c %Y "$f" 2>/dev/null || printf '0')"
        [ "$ts" -ge "$cutoff" ] 2>/dev/null || continue
        if grep -qaE '0xFFFFF826|sandbox creation failed|SandboxError|rule snapshot unavailable|规则快照不可用|无法连接 sandbox-center' "$f" 2>/dev/null; then
            return 0
        fi
    done
    if [ -f "${VAR}/info.log" ]; then
        [ -n "$(find "${VAR}/info.log" -mmin -10 2>/dev/null)" ] || return 1
        tail -n 400 "${VAR}/info.log" 2>/dev/null \
            | grep -aEi 'sandbox.?center|sandbox creation failed|0xFFFFF826|lock.?conflict|rule snapshot|sandbox.*timeout' 2>/dev/null \
            | grep -aEi 'error|fail|timeout|conflict|refused|0xFFFFF826|unavailable' 2>/dev/null \
            >/dev/null 2>&1
    fi
}

# Remove /tmp lock/socket files whose holder pid is gone OR is not a real
# sandbox-center.  Echo the number removed (0 is a valid result).
sweep_stale_center_files() {
    local f pid cmd n=0 any_center=0
    pgrep -u "${RUN_AS}" -f -- 'sandbox-center .*--app_home' >/dev/null 2>&1 && any_center=1
    for f in /tmp/workbuddy-sandbox-center-*.lock /tmp/workbuddy-sandbox-center-*.sock; do
        [ -e "$f" ] || continue
        # Never unlink a socket while a center is alive: that would sever a
        # live sandbox connection even though the center itself is healthy.
        case "$f" in *.sock) [ "$any_center" = "1" ] && continue ;; esac
        pid=""
        case "$f" in
            *.lock) pid="$(head -c 64 "$f" 2>/dev/null | tr -dc '0-9' || true)" ;;
        esac
        if [ -n "$pid" ] && [ "$pid" -gt 0 ] 2>/dev/null && [ -d "/proc/${pid}" ]; then
            cmd="$(tr '\0' ' ' < "/proc/${pid}/cmdline" 2>/dev/null || true)"
            case "$cmd" in *sandbox-center*) continue ;; esac
        fi
        rm -f "$f" 2>/dev/null && n=$((n + 1))
    done
    printf '%s' "$n"
}

# Anti-restart-storm: at most one adapter restart per RESTART_COOLDOWN seconds.
cooldown_ok() {
    local now prev
    now="$(date +%s)"
    prev=0
    [ -s "$RESTART_STAMP" ] && prev="$(cat "$RESTART_STAMP" 2>/dev/null || printf '0')"
    case "$prev" in ''|*[!0-9]*) prev=0 ;; esac
    if [ $((now - prev)) -lt "$RESTART_COOLDOWN" ]; then return 1; fi
    mkdir -p "$(dirname "$RESTART_STAMP")" 2>/dev/null || true
    printf '%s' "$now" > "$RESTART_STAMP" 2>/dev/null || true
    return 0
}

# We never spawn a center ourselves (daemon is the single owner).  Restart the
# adapter ONLY on real evidence, and never more often than the cooldown.
ensure_center() {
    local uid="${1:-}" pid swept
    valid_id "$uid" || { log_msg "guard: no valid uid; skip ensure_center"; return 0; }
    persist_uid "$uid"
    pid="$(center_pid)"
    if [ -n "$pid" ]; then
        log_msg "guard: center healthy (pid=${pid})"
        return 0
    fi
    if ! adapter_running; then
        log_msg "guard: center down and adapter down; watchdog owns adapter restart"
        return 0
    fi
    swept="$(sweep_stale_center_files)"
    if [ "${swept:-0}" -gt 0 ]; then
        log_msg "guard: swept ${swept} stale center lock/socket; daemon spawns on next request"
        return 0
    fi
    if ! sandbox_error_recent; then
        log_msg "guard: center idle (daemon spawns on demand); no restart"
        return 0
    fi
    if ! cooldown_ok; then
        log_msg "guard: sandbox error seen but restart suppressed by ${RESTART_COOLDOWN}s cooldown"
        return 0
    fi
    log_msg "guard: sandbox error + no center + adapter up -> restart adapter"
    # v5.12: ALWAYS use the canonicalized DEST.  Raw ${TRIM_APPDEST} is
    # unbound when invoked from root crontab under `set -u` (5.11.9 P0).
    if [ -x "${DEST}/cmd/main" ]; then
        ( nohup bash "${DEST}/cmd/main" restart >> "${LOG_FILE}" 2>&1 & ) 2>/dev/null
    elif [ -x "/var/apps/${APP}/cmd/main" ]; then
        ( nohup bash "/var/apps/${APP}/cmd/main" restart >> "${LOG_FILE}" 2>&1 & ) 2>/dev/null
    else
        log_msg "guard: cmd/main not found at ${DEST}/cmd/main"
    fi
}

kill_center() {
    local cp
    cp="$(center_pid)"
    [ -n "$cp" ] && kill -TERM "$cp" 2>/dev/null || true
    sleep 1
    [ -n "$cp" ] && kill -KILL "$cp" 2>/dev/null || true
    log_msg "guard: stopped center(${cp:-none})"
}

case "${1:-cron}" in
    once)
        # Startup path (cmd/main): just wait for login UID and report status.
        # Do NOT restart anything here - the daemon may still be spawning its
        # center; watchdog cron (every 2 min) performs real self-healing.
        i=0
        while [ "$i" -lt "${WAIT_SECS}" ]; do
            adapter_running || exit 0
            if uid="$(resolve_uid)"; then
                log_msg "guard: once: adapter up, uid=${uid}, center=$(center_pid || echo none)"
                exit 0
            fi
            sleep 5; i=$((i + 5))
        done
        log_msg "guard: business UID not found within ${WAIT_SECS}s; cron will retry"
        exit 0 ;;
    cron)
        adapter_running || exit 0
        uid="$(resolve_uid 2>/dev/null || true)"
        [ -n "$uid" ] || exit 0
        ensure_center "$uid"; exit 0 ;;
    stop)   kill_center; exit 0 ;;
    status)
        echo "adapter   : $(pgrep -u "${RUN_AS}" -f 'adapter/server[.]mjs' | head -1)"
        echo "guard      : v5.12.0-fnosfix (daemon-owned center, env-safe)"
        echo "center    : $(center_pid)"
        echo "resolved uid: $(resolve_uid 2>/dev/null || echo NONE)"
        echo "run_as    : ${RUN_AS}"
        echo "var       : ${VAR}"
        echo "dest      : ${DEST}"
        ls -l /tmp/*sandbox-center*.sock 2>/dev/null | head -5 ;;
    *) echo "usage: $0 {once|cron|stop|status}" >&2; exit 1 ;;
esac
