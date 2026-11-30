# Cloud agent sessions

Cloud agent boxes (Claude Code cloud, Codex cloud, Grok Bot's box) are short-lived and
only see their own transcripts, so the desktop widget never reads them. The
collector in `scripts/cloud/cloud-session-collector.sh` runs the headless agent on
the box itself and posts to a hub.

## Install

From an environment setup script, pinned to a commit:

```bash
curl -fsSL https://raw.githubusercontent.com/Screddyice/token-monitor/<commit>/scripts/cloud/cloud-session-collector.sh | bash -s -- <commit> || true
```

It clones this repo to `/opt/token-monitor`, installs production dependencies,
fetches the pinned tokscale build, writes `/usr/local/bin/token-hub-report`, and adds
that command as a Claude Code `Stop` and `SessionEnd` hook in `~/.claude/settings.json`
(other hooks are kept). It always exits 0, so a failed install never blocks a session.

## Settings

| Variable | Default | Purpose |
|---|---|---|
| `TOKEN_MONITOR_HUB_URL` | `https://os.shawn-reddy.com/token-hub` | Hub base URL; a path prefix is allowed. |
| `TOKEN_MONITOR_SECRET` | unset | Hub secret, when the platform cannot inject the `Authorization` header itself. |
| `TOKEN_HUB_DEVICE_PREFIX` | `claude-cloud` | Device id prefix; the session id (12 chars) is appended. |
| `TOKEN_HUB_CLIENTS` | `claude,codex` | Clients collected. |

Each session posts as its own device: the hub replaces a device's totals with its
latest post, and a fresh box cannot see earlier sessions. A finished session's
`today`/`month` expire at its local midnight like any offline device; `allTime` stays.

Limits collection is off on cloud boxes; account limits come from the desktop.

## Secrets

Never put the hub secret in a setup script. In Claude Code cloud, add a network
secret for the hub host and path (`Authorization`, prefix `Bearer`); the proxy adds
the header and the box never sees the value. Elsewhere, provide
`TOKEN_MONITOR_SECRET` through the platform's secret store.
