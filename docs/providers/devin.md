---
summary: "Devin (Cognition) usage: CLI session logs and SQLite databases, plus Desktop ACP stores."
ids: [devin]
read_when:
  - Changing Devin source detection or watch behavior
  - Debugging missing Devin usage or session titles
  - Changing Devin account quota collection
---

# Devin

Devin is both a Tokscale-backed usage client and an optional AI Tool Limits provider. The logical client id is `devin`; Tokscale splits it into two scanners — `devin-cli` and `devin-desktop` — and Token Monitor expands `devin` to both (`tokscaleClientMapping.js`) and folds their rows back into one client. Existing saved client selections are preserved; enable Devin in the tracked-tools settings if it is not selected. Local token tracking needs no Devin credentials. Daily/weekly quota and extra usage balance need the separate web session setup below.

## Account limits

Token Monitor requests `GET https://app.devin.ai/api/<organization>/billing/quota/usage` with the browser session's Bearer token. In Settings → AI Tool Limits → Devin, open Devin Usage & Limits, inspect the successful `billing/quota/usage` request in DevTools, then paste its `Authorization` value and `x-cog-org-id`. The token is stored in the local credential store; it is never exposed to the renderer after saving and is sent only to `app.devin.ai`.

The response supplies Daily and Weekly percentages and reset timestamps. When Devin sets `hide_daily_quota` to `true`, Token Monitor omits Daily while retaining Weekly. `overage_balance` (or `overage_balance_cents`) is shown as the USD Extra usage balance. The quota payload carries no plan field for most accounts, so when `plan_name` is absent the plan label comes from a best-effort `GET /api/billing/subscription` call (same headers, org scoped through `x-cog-org-id`), reading the subscription `slug`. Headless installs can set `DEVIN_BEARER_TOKEN` and `DEVIN_ORGANIZATION`; `TOKEN_MONITOR_DEVIN_BEARER_TOKEN` and `TOKEN_MONITOR_DEVIN_ORGANIZATION` are also accepted.

The widget supports multiple accounts, each with its own token and organization. When configured with an internal org ID, Token Monitor also checks the current membership with the same credentials. The card can display the member's email when the returned organization matches, and falls back to the configured organization when the lookup is unavailable. Membership results are cached in memory for that token and organization. A migrated stored token keeps its effective organization, including an environment-backed organization. Environment credentials remain a read-only account.

## Sources

**Devin CLI** writes per-session `sessions/<id>/log.jsonl` and `meta.json`. Older versions store messages in `sessions.db`. The default database path is `~/.local/share/devin/cli/sessions.db`. Both layouts are checked under `$XDG_DATA_HOME/devin/cli` (default `~/.local/share/devin/cli`), `~/AppData/Roaming/devin/cli`, and on Windows also `%APPDATA%/devin/cli`. Usage comes from assistant message metrics.

**Devin Desktop** stores ACP usage updates in per-session SQLite files under `User/acp-messages` or NDJSON under `User/acp-events`. Both the `Devin` and `devin` directory names are supported under macOS Application Support, the Linux config root, and Windows Roaming. The default `devin-cloud` agent meters usage on the server, so a default Desktop installation reports zero Desktop tokens. Agents that record token counts locally can contribute Desktop usage. ACU-only events supply no token count.

When both scanners find usage for the same session, legacy CLI database usage takes precedence over Desktop. For CLI session logs, Desktop covers usage through its last recorded usage timestamp and later log entries still count. A request ID shared by both CLI layouts counts once, using the database copy.

## Session metadata

Session titles, activity timestamps, and project attribution come from the CLI `sessions` table via `src/shared/providers/devin/sessionMetadata.js`. Devin's opaque session ids (e.g. `lavender-flock`) carry no timestamp of their own, so without the database a session falls back to the scan's own activity bounds.

T3 Code’s ACP Registry driver stores these same opaque ids in strong `nativeThreadRef` records. The shared T3 relationship reader binds a configured registry `agentId: "devin"` to the `devin` accounting client using the `settings.json` beside the T3 database, so provider switches, accepted replacement runs and app-owned delegated children reuse the common grouping path. Neither titles nor the generated session name establish a parent. Local commands and executable overrides cannot prove this binding. Grouping changes no Devin token or cost records and adds no live-activity source.

## Cost

Usage is priced by Tokscale's model table like any other client. Devin subscription seats and ACU credit accounting are not an API meter, so displayed cost is an estimate, not an invoice.
