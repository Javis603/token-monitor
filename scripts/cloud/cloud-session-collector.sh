#!/usr/bin/env bash
# Token Monitor collector for cloud agent sessions (Claude Code cloud, Codex cloud,
# or any short-lived Linux box). Run it once from the environment's setup script,
# pinned to a commit. Omitting the pin exits 1; there is no default branch.
#
#   curl -fsSL https://raw.githubusercontent.com/Screddyice/token-monitor/<commit>/scripts/cloud/cloud-session-collector.sh | bash -s -- <commit>
#
# It installs the headless agent under /opt/token-monitor and registers a Claude Code
# Stop/SessionEnd hook in ~/.claude/settings.json that posts this box's usage to the
# hub with `agent.js --once`. Every session gets its own device id, because the hub
# replaces a device's totals with its latest post and each box only sees its own
# transcripts. With no session id the device id is the hostname plus a short suffix
# kept for that session. A held report lock is waited on, not skipped.
#
# The hub secret is never written here. Either the platform injects the
# Authorization header for the hub host (Claude Code cloud network secret), or the
# environment provides TOKEN_MONITOR_SECRET at session time.
set -uo pipefail

REPO="${TOKEN_HUB_COLLECTOR_REPO:-https://github.com/Screddyice/token-monitor.git}"
DIR=/opt/token-monitor
REPORT=/usr/local/bin/token-hub-report

log() { echo "token-hub collector: $*" >&2; }

if [ -z "${1:-}" ]; then
  log "missing explicit commit pin; pass the ref as the first argument (this installer does not default to main)"
  exit 1
fi
REF="$1"

if [ ! -d "$DIR/.git" ]; then
  git clone --quiet --filter=blob:none "$REPO" "$DIR" || { log "clone failed"; exit 0; }
fi
git -C "$DIR" fetch --quiet origin "$REF" 2>/dev/null || true
git -C "$DIR" checkout --quiet --detach "$REF" 2>/dev/null || git -C "$DIR" checkout --quiet --detach FETCH_HEAD || { log "checkout $REF failed"; exit 0; }
( cd "$DIR" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error && node scripts/ensure-vendored-tokscale.js ) >&2 || { log "install failed"; exit 0; }

cat > "$REPORT" <<'REPORT_EOF'
#!/usr/bin/env bash
# Claude Code hook: post this box's token usage to the Token Monitor hub.
# The hook process itself returns immediately. The post runs in the background
# and waits for the report lock instead of dropping a SessionEnd that arrives
# while Stop is still posting.
input="$(head -c 65536)"
sid="$(printf '%s' "$input" | python3 -c 'import json,sys
try: print(str(json.load(sys.stdin).get("session_id") or "")[:12])
except Exception: pass' 2>/dev/null)"
[ -n "$sid" ] || sid="$(printf '%s' "${CLAUDE_CODE_REMOTE_SESSION_ID:-}" | sed 's/^[a-z]*_//' | cut -c1-12)"
prefix="${TOKEN_HUB_DEVICE_PREFIX:-${1:-claude}-cloud}"
state="${TOKEN_HUB_DEVICE_STATE:-/tmp/token-hub-device-id}"
if [ -z "$sid" ]; then
  if [ -s "$state" ]; then
    sid="$(tr -cd 'a-zA-Z0-9-' < "$state" | cut -c1-32)"
  fi
  if [ -z "$sid" ]; then
    host="$(hostname 2>/dev/null | tr -cd 'a-zA-Z0-9-' | cut -c1-12)"
    [ -n "$host" ] || host="box"
    if [ -r /proc/sys/kernel/random/uuid ]; then
      suffix="$(tr -d '-' < /proc/sys/kernel/random/uuid | cut -c1-8)"
    else
      suffix="$(od -An -N4 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n' | cut -c1-8)"
    fi
    [ -n "$suffix" ] || suffix="$(date +%s | cut -c1-8)"
    sid="${host}-${suffix}"
    mkdir -p "$(dirname "$state")" 2>/dev/null || true
    if ! ( set -o noclobber; printf '%s\n' "$sid" > "$state" ) 2>/dev/null; then
      existing="$(tr -cd 'a-zA-Z0-9-' < "$state" | cut -c1-32)"
      [ -n "$existing" ] && sid="$existing"
    fi
  fi
fi
install="${TOKEN_HUB_INSTALL_DIR:-/opt/token-monitor}"
lock="${TOKEN_HUB_LOCK_FILE:-/tmp/token-hub-report.lock}"
wait_s="${TOKEN_HUB_LOCK_WAIT:-180}"
queue="${TOKEN_HUB_QUEUE_DIR:-/tmp/token-hub-report.queue}"
log="${TOKEN_HUB_REPORT_LOG:-/tmp/token-hub-report.log}"
(
  exec 9>"$lock"
  if ! flock -w "$wait_s" 9; then
    mkdir -p "$queue"
    printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date)" "$prefix-$sid" >> "$queue/pending"
    echo "token-hub report: lock held for ${wait_s}s; queued post for $prefix-$sid and waiting" >> "$log"
    if ! flock 9; then
      echo "token-hub report: flock failed; queued post left in $queue/pending" >> "$log"
      exit 1
    fi
  fi
  rm -f "$queue/pending"
  cd "$install" || { echo "token-hub report: missing $install" >> "$log"; exit 0; }
  node_opts=""
  node --use-system-ca -e 0 2>/dev/null && node_opts="--use-system-ca"
  TOKEN_MONITOR_HUB_URL="${TOKEN_MONITOR_HUB_URL:-https://os.shawn-reddy.com/token-hub}" \
  TOKEN_MONITOR_DEVICE_ID="$prefix-$sid" \
  TOKEN_MONITOR_CLIENTS="${TOKEN_HUB_CLIENTS:-claude,codex}" \
  TOKEN_MONITOR_LIMITS_ENABLED=0 \
  NODE_USE_ENV_PROXY=1 \
  timeout 120 node $node_opts src/agent/agent.js --once >>"$log" 2>&1
) </dev/null >/dev/null 2>&1 &
exit 0
REPORT_EOF
chmod 755 "$REPORT"

# Register the hook in the user settings file, and (as root) in the machine's managed
# settings file too. Hosted cloud sessions document hooks from server-managed settings
# and the repository; which local files they also load is not documented, so both are
# written and the first post on the hub confirms which one fired.
register() {
python3 - "$1" "$REPORT" <<'PY' || log "could not register the Claude Code hook in $1"
import json, os, sys
path, report = sys.argv[1], sys.argv[2]
try:
    data = json.load(open(path)) if os.path.exists(path) else {}
except Exception:
    sys.exit(f"{path} is not valid JSON; left unchanged")
hooks = data.setdefault("hooks", {})
command = f"{report} claude"
for event in ("Stop", "SessionEnd"):
    groups = [g for g in hooks.get(event, []) if report not in json.dumps(g)]
    groups.append({"hooks": [{"type": "command", "command": command, "timeout": 10}]})
    hooks[event] = groups
os.makedirs(os.path.dirname(path), exist_ok=True)
tmp = path + ".tmp"
json.dump(data, open(tmp, "w"), indent=2)
os.chmod(tmp, 0o644)
os.replace(tmp, path)
PY
}
register "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json"
if [ "$(id -u)" = 0 ] && [ "${TOKEN_HUB_MANAGED_SETTINGS:-1}" != 0 ]; then
  register /etc/claude-code/managed-settings.json
fi
log "installed at $REF"
exit 0
