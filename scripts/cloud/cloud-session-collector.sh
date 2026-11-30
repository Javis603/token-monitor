#!/usr/bin/env bash
# Token Monitor collector for cloud agent sessions (Claude Code cloud, Codex cloud,
# or any short-lived Linux box). Run it once from the environment's setup script:
#
#   curl -fsSL https://raw.githubusercontent.com/Screddyice/token-monitor/<commit>/scripts/cloud/cloud-session-collector.sh | bash -s -- <commit> || true
#
# It installs the headless agent under /opt/token-monitor and registers a Claude Code
# Stop/SessionEnd hook in ~/.claude/settings.json that posts this box's usage to the
# hub with `agent.js --once`. Every session gets its own device id, because the hub
# replaces a device's totals with its latest post and each box only sees its own
# transcripts.
#
# The hub secret is never written here. Either the platform injects the
# Authorization header for the hub host (Claude Code cloud network secret), or the
# environment provides TOKEN_MONITOR_SECRET at session time.
set -uo pipefail

REF="${1:-main}"
REPO="${TOKEN_HUB_COLLECTOR_REPO:-https://github.com/Screddyice/token-monitor.git}"
DIR=/opt/token-monitor
REPORT=/usr/local/bin/token-hub-report

log() { echo "token-hub collector: $*" >&2; }

if [ ! -d "$DIR/.git" ]; then
  git clone --quiet --filter=blob:none "$REPO" "$DIR" || { log "clone failed"; exit 0; }
fi
git -C "$DIR" fetch --quiet origin "$REF" 2>/dev/null || true
git -C "$DIR" checkout --quiet --detach "$REF" 2>/dev/null || git -C "$DIR" checkout --quiet --detach FETCH_HEAD || { log "checkout $REF failed"; exit 0; }
( cd "$DIR" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error && node scripts/ensure-vendored-tokscale.js ) >&2 || { log "install failed"; exit 0; }

cat > "$REPORT" <<'REPORT_EOF'
#!/usr/bin/env bash
# Claude Code hook: post this box's token usage to the Token Monitor hub. Never blocks.
input="$(head -c 65536)"
sid="$(printf '%s' "$input" | python3 -c 'import json,sys
try: print(str(json.load(sys.stdin).get("session_id") or "")[:12])
except Exception: pass' 2>/dev/null)"
[ -n "$sid" ] || sid="$(printf '%s' "${CLAUDE_CODE_REMOTE_SESSION_ID:-}" | sed 's/^[a-z]*_//' | cut -c1-12)"
[ -n "$sid" ] || sid="$(hostname | tr -cd 'a-zA-Z0-9-' | cut -c1-12)"
prefix="${TOKEN_HUB_DEVICE_PREFIX:-${1:-claude}-cloud}"
(
  exec 9>/tmp/token-hub-report.lock
  flock -n 9 || exit 0
  cd /opt/token-monitor || exit 0
  node_opts=""
  node --use-system-ca -e 0 2>/dev/null && node_opts="--use-system-ca"
  TOKEN_MONITOR_HUB_URL="${TOKEN_MONITOR_HUB_URL:-https://os.shawn-reddy.com/token-hub}" \
  TOKEN_MONITOR_DEVICE_ID="$prefix-$sid" \
  TOKEN_MONITOR_CLIENTS="${TOKEN_HUB_CLIENTS:-claude,codex}" \
  TOKEN_MONITOR_LIMITS_ENABLED=0 \
  NODE_USE_ENV_PROXY=1 \
  timeout 120 node $node_opts src/agent/agent.js --once >>/tmp/token-hub-report.log 2>&1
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
