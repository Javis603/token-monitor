# Cloud agent sessions

Cloud agent boxes (Claude Code cloud, Codex cloud, Grok Bot's box) are short-lived and
only see their own transcripts, so the desktop widget never reads them. The
collector in `scripts/cloud/cloud-session-collector.sh` runs the headless agent on
the box itself and posts to a hub.

## Install

From an environment setup script, pinned to a commit. The commit pin is required.
If the argument is omitted, the installer prints an error and exits 1. It does not
fall back to `main`.

```bash
curl -fsSL https://raw.githubusercontent.com/Screddyice/token-monitor/<commit>/scripts/cloud/cloud-session-collector.sh | bash -s -- <commit>
```

It clones this repo to `/opt/token-monitor`, installs production dependencies,
fetches the pinned tokscale build, writes `/usr/local/bin/token-hub-report`, and adds
that command as a Claude Code `Stop` and `SessionEnd` hook in `~/.claude/settings.json`
(other hooks are kept). Clone and dependency failures still exit 0, so those failures
do not block a session. A missing pin does.

## Settings

| Variable | Default | Purpose |
|---|---|---|
| `TOKEN_MONITOR_HUB_URL` | `https://os.shawn-reddy.com/token-hub` | Hub base URL; a path prefix is allowed. |
| `TOKEN_MONITOR_SECRET` | unset | Hub secret, when the platform cannot inject the `Authorization` header itself. |
| `TOKEN_HUB_DEVICE_PREFIX` | `claude-cloud` | Device id prefix. |
| `TOKEN_HUB_CLIENTS` | `claude,codex` | Clients collected. |

Each session posts as its own device: the hub replaces a device's totals with its
latest post, and a fresh box cannot see earlier sessions. When the hook input or
`CLAUDE_CODE_REMOTE_SESSION_ID` carries a session id, the device id is
`<prefix>-<session id>` (12 characters). With no session id, it is
`<prefix>-<hostname>-<suffix>`. The suffix is a short random id written on first
use to `/tmp/token-hub-device-id` and reused for the rest of that session, so
`Stop` and `SessionEnd` update the same device and another box with the same
hostname does not overwrite it.

The report hook returns immediately and posts in the background. Posts share one
lock. A new post waits up to 180 seconds for the lock. If it is still held, the
hook appends the device id to `/tmp/token-hub-report.queue/pending` and keeps
waiting until the lock is free, then posts. A `SessionEnd` that arrives while
`Stop` is still posting is not dropped.

A finished session's `today`/`month` expire at its local midnight like any offline
device; `allTime` stays.

Limits collection is off on cloud boxes; account limits come from the desktop.

## Secrets

Never put the hub secret in a setup script. In Claude Code cloud, add a network
secret for the hub host and path (`Authorization`, prefix `Bearer`); the proxy adds
the header and the box never sees the value. Elsewhere, provide
`TOKEN_MONITOR_SECRET` through the platform's secret store.
