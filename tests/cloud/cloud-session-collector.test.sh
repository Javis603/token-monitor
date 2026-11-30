#!/usr/bin/env bash
# Offline checks for scripts/cloud/cloud-session-collector.sh.
# No network: git, npm, curl, and node are mocked or never invoked.
set -u

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SRC="$ROOT/scripts/cloud/cloud-session-collector.sh"
fail=0

ok() { printf 'ok: %s\n' "$*"; }
bad() { printf 'not ok: %s\n' "$*" >&2; fail=$((fail + 1)); }

if [[ ! -f "$SRC" ]]; then
  printf 'missing %s\n' "$SRC" >&2
  exit 1
fi

tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT

extract_report() {
  local dest="$1"
  sed -n "/^cat > \"\\\$REPORT\" <<'REPORT_EOF'$/,/^REPORT_EOF$/p" "$SRC" | sed '1d;$d' > "$dest"
  chmod 755 "$dest"
  [[ -s "$dest" ]]
}

mock_node() {
  local bin="$1" capture="$2"
  mkdir -p "$bin"
  cat > "$bin/node" <<EOF
#!/usr/bin/env bash
if [[ "\${1:-}" == "--use-system-ca" && "\${2:-}" == "-e" ]]; then
  exit 0
fi
if [[ "\$*" == *agent.js* ]]; then
  printf '%s\n' "\${TOKEN_MONITOR_DEVICE_ID:-}" >> "$capture"
fi
exit 0
EOF
  chmod 755 "$bin/node"
}

wait_for() {
  local file="$1" tries="${2:-50}"
  local i
  for ((i = 0; i < tries; i++)); do
    [[ -s "$file" ]] && return 0
    sleep 0.1
  done
  return 1
}

# Background jobs started inside $(...) die with that subshell, which drops the
# lock before the hook runs. Keep the holder as a job of this shell.
start_holder() {
  local file="$1" secs="$2" ready="$3" released="$4"
  (
    exec 9>"$file"
    flock 9
    printf 'held\n' > "$ready"
    sleep "$secs"
    printf 'released\n' > "$released"
  ) &
  HOLDER=$!
}

# --- missing pin -----------------------------------------------------------

pin_dir="$tmpdir/pin"
mkdir -p "$pin_dir/bin"
cat > "$pin_dir/bin/git" <<'EOF'
#!/usr/bin/env bash
printf 'git %s\n' "$*" >> "${GIT_LOG:?}"
exit 99
EOF
chmod 755 "$pin_dir/bin/git"
pin_err="$pin_dir/err"
pin_git="$pin_dir/git.log"
: > "$pin_git"
pin_status=0
GIT_LOG="$pin_git" PATH="$pin_dir/bin:$PATH" timeout 10 bash "$SRC" >"$pin_dir/out" 2>"$pin_err" || pin_status=$?
if [[ "$pin_status" -eq 0 ]]; then
  bad "missing pin exited 0"
else
  ok "missing pin exited $pin_status"
fi
if [[ -s "$pin_git" ]]; then
  bad "missing pin invoked git: $(cat "$pin_git")"
else
  ok "missing pin did not invoke git"
fi
if grep -Eiq 'pin|commit' "$pin_err" && grep -Eiq 'main' "$pin_err"; then
  ok "missing pin explains that main is not the default"
else
  bad "missing pin error was not clear: $(cat "$pin_err")"
fi
if grep -q 'REF="\${1:-main}"' "$SRC"; then
  bad "installer still defaults REF to main"
else
  ok "installer does not default REF to main"
fi

# --- report script ---------------------------------------------------------

report="$tmpdir/token-hub-report"
if ! extract_report "$report"; then
  bad "could not extract the report script"
  printf '%s failed\n' "$fail" >&2
  exit 1
fi

host="$(hostname 2>/dev/null | tr -cd 'a-zA-Z0-9-' | cut -c1-12)"
[[ -n "$host" ]] || host="box"

run_hook() {
  # Usage: run_hook capture state lock wait log [extra env assignments...]
  # Remaining args after the five paths are prefixed env assignments.
  local capture="$1" state="$2" lock="$3" wait_s="$4" log="$5"
  shift 5
  local bin="$tmpdir/bin-$RANDOM"
  mock_node "$bin" "$capture"
  local install="$tmpdir/install-$RANDOM"
  mkdir -p "$install"
  PATH="$bin:$PATH" \
    TOKEN_HUB_INSTALL_DIR="$install" \
    TOKEN_HUB_DEVICE_STATE="$state" \
    TOKEN_HUB_LOCK_FILE="$lock" \
    TOKEN_HUB_LOCK_WAIT="$wait_s" \
    TOKEN_HUB_QUEUE_DIR="$tmpdir/queue-$RANDOM" \
    TOKEN_HUB_REPORT_LOG="$log" \
    env -u CLAUDE_CODE_REMOTE_SESSION_ID \
    "$@" bash "$report" </dev/null >/dev/null 2>&1 || true
}

# Device id fallback: hostname + stable suffix, unique per state file.
cap_a="$tmpdir/cap-a"
state_a="$tmpdir/state-a"
log_a="$tmpdir/log-a"
: > "$cap_a"
run_hook "$cap_a" "$state_a" "$tmpdir/lock-a" 2 "$log_a"
if wait_for "$cap_a"; then
  id_a="$(head -n 1 "$cap_a")"
  if [[ "$id_a" =~ ^claude-cloud-${host}-[0-9a-f]{8}$ ]]; then
    ok "fallback device id is hostname plus suffix ($id_a)"
  else
    bad "fallback device id '$id_a' is not ${host} plus a short suffix"
  fi
else
  id_a=""
  bad "fallback device id was not posted"
fi

cap_a2="$tmpdir/cap-a2"
: > "$cap_a2"
run_hook "$cap_a2" "$state_a" "$tmpdir/lock-a2" 2 "$tmpdir/log-a2"
if wait_for "$cap_a2"; then
  id_a2="$(head -n 1 "$cap_a2")"
  if [[ -n "$id_a" && "$id_a2" == "$id_a" ]]; then
    ok "fallback device id is stable within the session"
  else
    bad "fallback device id changed within the session ($id_a -> $id_a2)"
  fi
else
  bad "second fallback post did not run"
fi

cap_b="$tmpdir/cap-b"
: > "$cap_b"
run_hook "$cap_b" "$tmpdir/state-b" "$tmpdir/lock-b" 2 "$tmpdir/log-b"
if wait_for "$cap_b"; then
  id_b="$(head -n 1 "$cap_b")"
  if [[ -n "$id_a" && "$id_b" != "$id_a" && "$id_b" =~ ^claude-cloud-${host}-[0-9a-f]{8}$ ]]; then
    ok "a different session gets a different device id"
  else
    bad "expected a distinct fallback id, got '$id_b' vs '$id_a'"
  fi
else
  bad "second session did not post a device id"
fi

cap_sid="$tmpdir/cap-sid"
: > "$cap_sid"
state_sid="$tmpdir/state-sid"
bin_sid="$tmpdir/bin-sid"
mock_node "$bin_sid" "$cap_sid"
install_sid="$tmpdir/install-sid"
mkdir -p "$install_sid"
PATH="$bin_sid:$PATH" \
  TOKEN_HUB_INSTALL_DIR="$install_sid" \
  TOKEN_HUB_DEVICE_STATE="$state_sid" \
  TOKEN_HUB_LOCK_FILE="$tmpdir/lock-sid" \
  TOKEN_HUB_LOCK_WAIT=2 \
  TOKEN_HUB_REPORT_LOG="$tmpdir/log-sid" \
  env -u CLAUDE_CODE_REMOTE_SESSION_ID \
  bash "$report" >/dev/null 2>&1 <<'JSON' || true
{"session_id":"0123456789abcdefEXTRA"}
JSON
if wait_for "$cap_sid"; then
  id_sid="$(head -n 1 "$cap_sid")"
  if [[ "$id_sid" == "claude-cloud-0123456789ab" && ! -e "$state_sid" ]]; then
    ok "hook session id is used and the fallback file is not written"
  else
    bad "session id device was '$id_sid' (state exists: $([[ -e "$state_sid" ]] && echo yes || echo no))"
  fi
else
  bad "session id post did not run"
fi

# Lock held longer than the bounded wait: the post is queued and still sent.
cap_lock="$tmpdir/cap-lock"
log_lock="$tmpdir/log-lock"
ready_lock="$tmpdir/ready-lock"
released_lock="$tmpdir/released-lock"
lock_file="$tmpdir/held.lock"
: > "$cap_lock"
: > "$log_lock"
start_holder "$lock_file" 2 "$ready_lock" "$released_lock"
if wait_for "$ready_lock" 30; then
  run_hook "$cap_lock" "$tmpdir/state-lock" "$lock_file" 1 "$log_lock"
  if wait_for "$log_lock" 40 && grep -q 'queued post' "$log_lock"; then
    if [[ -f "$released_lock" ]]; then
      bad "queued post was recorded only after the holder released the lock"
    else
      ok "busy lock records a queued post while the lock is still held"
    fi
  else
    bad "busy lock did not record a queued post: $(cat "$log_lock" 2>/dev/null)"
  fi
  if wait_for "$cap_lock" 50; then
    ok "busy lock still posts instead of dropping the hook"
  else
    bad "busy lock dropped the post"
  fi
else
  bad "test lock was not acquired"
fi
wait "$HOLDER" 2>/dev/null || true

# Lock held briefly inside the wait window: flock -w acquires it and posts.
cap_wait="$tmpdir/cap-wait"
log_wait="$tmpdir/log-wait"
ready_wait="$tmpdir/ready-wait"
released_wait="$tmpdir/released-wait"
lock_wait="$tmpdir/wait.lock"
: > "$cap_wait"
: > "$log_wait"
start_holder "$lock_wait" 1 "$ready_wait" "$released_wait"
if wait_for "$ready_wait" 30; then
  run_hook "$cap_wait" "$tmpdir/state-wait" "$lock_wait" 5 "$log_wait"
  if wait_for "$cap_wait" 40 && [[ -f "$released_wait" ]] && ! grep -q 'queued post' "$log_wait"; then
    ok "lock released within the wait is posted without queueing"
  else
    bad "in-window lock wait did not post cleanly: $(cat "$log_wait" 2>/dev/null)"
  fi
else
  bad "in-window test lock was not acquired"
fi
wait "$HOLDER" 2>/dev/null || true

if [[ "$fail" -ne 0 ]]; then
  printf '%s failed\n' "$fail" >&2
  exit 1
fi
printf 'all cloud session collector checks passed\n'
exit 0
