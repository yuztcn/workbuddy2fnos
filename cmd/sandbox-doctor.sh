#!/bin/bash
# WorkBuddy fnOS sandbox doctor (v5.11.9-rebootfix companion).
# Read-only diagnostics: run on the NAS (as root or the app user) after a
# restart/shutdown to see WHY the sandbox is broken.  Prints a verdict.
#
#   bash /var/apps/workbuddy/cmd/sandbox-doctor.sh
#
# Verdict codes:
#   HEALTHY            - center live, socket listening, no stale files
#   STALE_LOCK         - /tmp lock file survives with a dead holder pid
#   DOUBLE_CENTER      - two sandbox-center processes (guard orphan + daemon)
#   CENTER_DEAD        - no center at all while adapter is alive
#   ADAPTER_DOWN       - adapter itself is down
#   UNKNOWN            - inconclusive; attach the output to the report
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

APP="workbuddy"
BASE="/var/apps/${APP}"
VAR="${BASE}/var"
DEST="${BASE}/target"
LOG="${VAR}/log"
# v5.12.1: never trust TRIM_USERNAME blindly (an SSH session may export a
# different user, e.g. "Lucky", which makes pgrep -u miss the real service
# user workbuddy -> false ADAPTER_DOWN).  Detect the adapter user-agnostically.
RUN_AS="${TRIM_USERNAME:-${APP}}"

echo "================ WorkBuddy sandbox doctor ================"
echo "time: $(date '+%F %T')"

# --- 1) processes -------------------------------------------------
echo "--- processes ---"
# user-agnostic pgrep first; -u only as a secondary confirmation
ADAPTER_PIDS="$(pgrep -f 'adapter/server[.]mjs' 2>/dev/null | head -3 | tr '\n' ' ')"
[ -n "$ADAPTER_PIDS" ] || ADAPTER_PIDS="$(pgrep -u "${RUN_AS}" -f 'adapter/server[.]mjs' 2>/dev/null | head -3 | tr '\n' ' ')"
CENTER_PIDS="$(pgrep -f 'sandbox-center .*--app_home' 2>/dev/null | head -5 | tr '\n' ' ')"
[ -n "$CENTER_PIDS" ] || CENTER_PIDS="$(pgrep -u "${RUN_AS}" -f 'sandbox-center .*--app_home' 2>/dev/null | head -5 | tr '\n' ' ')"
echo "adapter : ${ADAPTER_PIDS:-none}"
echo "centers : ${CENTER_PIDS:-none}"
echo "guards  : $(pgrep -f 'sandbox-guard[.]sh supervise' | head -3 | tr '\n' ' ')"
echo "run_as  : ${RUN_AS} (TRIM_USERNAME=${TRIM_USERNAME:-unset})"

# --- 2) /tmp lock + sockets ---------------------------------------
echo "--- /tmp center files ---"
shopt -s nullglob
for f in /tmp/workbuddy-sandbox-center-*; do
    kind="file"
    case "$f" in *.sock) kind="socket";; *.lock) kind="lock";; esac
    pid=""
    case "$f" in
        *.lock) pid="$(head -c 64 "$f" 2>/dev/null | tr -dc '0-9')";;
    esac
    alive="no"
    [ -n "$pid" ] && [ -d "/proc/${pid}" ] && alive="YES"
    printf '  %-10s %s holder_pid=%s alive=%s\n' "$kind" "$f" "${pid:-none}" "$alive"
done
shopt -u nullglob
[ -e /tmp/workbuddy-sandbox-center-* ] || echo "  (none)"

# --- 3) daemon log: sandbox-center lines ---------------------------
echo "--- daemon log (last SandboxCenter lines) ---"
if [ -r "${LOG}/info.log" ]; then
    grep -a 'SandboxCenter' "${LOG}/info.log" 2>/dev/null | tail -15 | sed 's/^/  /'
else
    echo "  info.log not readable"
fi
echo "--- guard log (tail) ---"
[ -r "${LOG}/sandbox-guard.log" ] && tail -8 "${LOG}/sandbox-guard.log" | sed 's/^/  /' || echo "  sandbox-guard.log missing"
echo "--- watchdog log (tail) ---"
[ -r "${LOG}/wb-watchdog.log" ] && tail -8 "${LOG}/wb-watchdog.log" | sed 's/^/  /' || echo "  wb-watchdog.log missing"

# --- 4) verdict -----------------------------------------------------
centers="$(echo "$CENTER_PIDS" | wc -w)"
adapter="$(echo "$ADAPTER_PIDS" | wc -w)"
stale=0
for f in /tmp/workbuddy-sandbox-center-*.lock; do
    [ -e "$f" ] || continue
    pid="$(head -c 64 "$f" 2>/dev/null | tr -dc '0-9')"
    if [ -z "$pid" ] || [ ! -d "/proc/${pid}" ]; then stale=1; fi
done

echo "--- recent sandbox errors (CLI logs + info.log) ---"
_err=0
for _f in "${VAR}"/logs/sandbox/*/sandbox_*.log; do
    [ -e "$_f" ] || continue
    if grep -qaE '0xFFFFF826|sandbox creation failed|SandboxError' "$_f" 2>/dev/null; then
        echo "  ERROR in $_f"; _err=1
    fi
done
[ -r "${VAR}/log/info.log" ] && grep -qaE '0xFFFFF826|sandbox creation failed|SandboxError' "${VAR}/log/info.log" 2>/dev/null \
    && { echo "  ERROR in info.log"; _err=1; }
[ "$_err" = "0" ] && echo "  (none found)"

echo "--- verdict ---"
if [ "$adapter" -eq 0 ]; then
    echo "ADAPTER_DOWN: adapter not running; start it from the App Center first."
elif [ "$centers" -eq 0 ]; then
    echo "CENTER_DEAD: adapter alive but no sandbox-center. Wait ~2 min for the"
    echo "  watchdog to restart the adapter, or run: bash ${BASE}/cmd/main restart"
elif [ "$centers" -gt 1 ]; then
    echo "DOUBLE_CENTER: ${centers} sandbox-center processes fight over the lock."
    echo "  Kill them all, then restart the adapter:"
    echo "  pkill -f 'sandbox-center .*--app_home'; sleep 2; pkill -9 -f 'sandbox-center .*--app_home'"
    echo "  bash ${BASE}/cmd/main restart"
elif [ "$stale" -eq 1 ]; then
    echo "STALE_LOCK: a /tmp lock file outlives its holder. The v5.11.9-rebootfix"
    echo "  package sweeps these automatically; if you still see this, remove by hand:"
    echo "  rm -f /tmp/workbuddy-sandbox-center-*.lock /tmp/workbuddy-sandbox-center-*.sock"
    echo "  then: bash ${BASE}/cmd/main restart"
else
    echo "HEALTHY: one live center, no stale files. If the UI still shows sandbox"
    echo "  errors, check the daemon log lines above for connection timeouts."
fi
echo "=============================================================="
