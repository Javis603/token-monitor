---
summary: "Claude provider notes: transcript metadata, turn boundaries, OAuth/Web/CLI quota sources, identity and transport."
ids: [claude]
read_when:
  - Changing Claude session roots, titles, turn state or live context parsing
  - Changing retained Claude Desktop discovery or transcript watch policies
  - Changing Claude OAuth, Web session or CLI limits collection
  - Changing Claude account identity, prepaid credits or cookie renewal
---

# Claude

Claude has independent local-usage/session and account-limits planes. A Claude Code transcript is not proof of which Claude account owns a limits row, and a Web or OAuth credential is not a token-history source.

- Sessions: [titles](#title-precedence), [turn state](#turn-state-and-model), [context](#live-context-occupancy), [Desktop sources](#retained-claude-desktop-usage), [waiting](#live-waiting-status)
- Limits: [fallback order](#limits-source-order), [CLI probes](#cli-probe-isolation), [OAuth](#oauth-renewal), [reset grants](#usage-limit-reset-grants), [Web accounts](#claude-web)

## Usage and session metadata

Native tokens and costs come from tokscale. Its source cache preserves observed compacted Claude history even after the original transcript disappears; deleting the transcript alone does not remove that retained usage. Clearing the corresponding Tokscale cache removes its retained copy. The local adapter in `src/shared/providers/claude/sessionMetadata.js` enriches sessions from `CLAUDE_CONFIG_DIR` or `~/.claude`, checking `projects/` before `transcripts/`.

Cold scans of transcripts over 2 MiB read widening tail windows and stop once `tailStateIsComplete()` returns true; only titles are then searched for in the earlier part. Any new field the metadata scanner tracks must also be checked there, or a cold read of a large file can silently omit it.

### Automatic CC Switch reconciliation

When Claude is tracked, start the widget or agent normally. Its first collection automatically checks the local CC Switch ledger for requests missing from Claude Code transcripts, including streamed responses with zero usage. No environment setup or manual full scan is required. For native-only accounting (for example, if the ledger mirrors traffic from other devices), set `TOKEN_MONITOR_CLAUDE_CC_SWITCH=0` in the process environment and restart. An explicit `1` still works. Packaged widgets do not load the checkout's `.env`.

The collector opens `~/.cc-switch/cc-switch.db` read-only. Only successful `claude` and `claude-desktop` proxy records with separate uncached input (input token semantics 2) are eligible. Imported session rows are not proxy requests. The served `model` gets the usage, even when several requested model names route to it. Costs are estimates from local Tokscale rates, not CC Switch billing totals or provider multipliers. Missing rates leave the affected tokens unpriced. An absent, incompatible or unreadable database leaves native usage alone.

The sources have no shared request ID. Match the model and all four token counters within the streamed response interval, allowing two seconds of clock skew, and consume each match once. If the available transcripts cannot explain the scanner's full token count for a shared model, skip its supplement rather than assume the missing transcript contains no matches. Timing or counter differences between sources can still prevent a match.

Unmatched requests contribute to Claude tool and model totals, fixed ranges and History, not to session or project attribution, message counts or active time. The ledger is read on collection ticks, not watched separately. It owns retention of the supplement from the configured All Time start; clearing its rows removes that evidence on rescan. Native anchors and the live daily archive must not capture the supplement. No proxy IDs, prompts, provider configuration or credentials are needed.

### Title precedence

Native title lookup reads only persisted `custom-title` and `ai-title` records; it never turns prompt text into a title. Custom titles win within the transcript. A usable Cowork title in `local-agent-mode-sessions` takes precedence over the transcript title. Only sessions without a usable transcript or Cowork title need a Code title lookup. When all titles are known, the resolver skips reading Code sessions. If no Cowork store is found, the presence of a Code directory distinguishes an available Desktop installation from a missing one. Retained sessions also work without a `~/.claude` transcript. Look up Claude Desktop metadata in `claude-code-sessions/<account>/<org>/local_<id>.json` and `local-agent-mode-sessions/<account>/<org>/local_<id>.json`, matched by `cliSessionId` under the same three app roots (and their `Claude-3p` variants) plus the Windows MSIX data root `%LOCALAPPDATA%\Claude-Data\claude_<publisher id>` (observed on Desktop 4.4212.0.0; home-relative `AppData/Local` for a scoped home or when `LOCALAPPDATA` is unset; retained usage discovery does not read it); Cowork uses the first valid folder from `userSelectedFolders` for both Sessions and Projects. The internal `outputs` directory is identified by the recorded working directory or the default `~/.claude/cowork/outputs` path. Other decoded scan projects take precedence. Full paths stay local. Desktop does not write that title into transcripts of sessions spawned through Remote Control. Desktop filenames do not identify the CLI session. Both stores use the same directory scan and reuse parsed metadata for unchanged files. An explicit empty folder list or confirmed session deletion clears the saved selection and restores any workspace it displaced in each period. A missing or malformed list does not confirm removal. The title is recorded in the shared catalog-title ledger with `claude-desktop` or `claude-cowork` provenance, which T3 override reuse ignores; once Desktop no longer supplies it and nothing replaces it, the removal invalidates that ledger title so anchored month and all-time rows drop it on the next watch tick when the session is in today's scan; an older-only session drops it on the next full scan. The transcript index is keyed by file size and mtime, scans appended bytes after the first pass and keeps reads bounded around oversized JSONL records. Transcripts are looked up under the primary config dir's `projects/` and `transcripts/` first, then under each Claude custom scan path and inherited `claude:` entry in `TOKSCALE_EXTRA_DIRS` (searched recursively, so a second `CLAUDE_CONFIG_DIR` or its `projects/` both work). Extra-root walks skip nested `subagents/` and `model-calls/` directories and examine up to 100,000 entries per root at a maximum depth of 32. Scoped homes (WSL, remote mirrors) skip extra roots.

An unavailable Desktop title lookup preserves the last known fallback, including from a saved collector anchor after restart. A successfully checked session removal still clears it.

For sessions matched to T3 Code, a usable T3 sidebar title takes precedence over both native title records, which can remain stale after T3 renames a conversation. The shared read-only `src/shared/t3/sessionMetadata.js` reader matches `claudeAgent` V2 rows by `nativeThreadRef.nativeId`; legacy rows use `resume_cursor_json.resume`, not their app-level `threadId`. V2 matches suppress stale legacy titles even when deleted, empty or placeholders. If T3 supplies no usable title, native metadata remains the fallback. Titles are refreshed independently of transcript changes; context, turn state and cache readings still come from the transcript index.

Legacy Claude lookup requires `provider_session_runtime.provider_name = 'claudeAgent'`. Stores without that column keep native titles because the generic `resume` cursor alone cannot establish provider identity. Codex retains its older compatibility path without this column; Claude does not inherit that exception. Malformed legacy cursors are ignored without hiding other valid matches.

T3-owned delegated Claude sessions can carry an independent parent link, including a Codex parent. This uses the shared [relationship reader](../architecture.md#session-relationships); native Claude subagent usage remains accounted for by the parser and is not synthesized into extra session rows.

If the Claude transcript is unavailable, a T3 title updates only the displayed title and preserves the session's existing activity and transcript metadata. When the transcript becomes available again, its turn boundary and other readings apply normally.

Cached overrides record their T3 source explicitly, independently of whether a transcript exists. A confirmed V2 tombstone, empty title or placeholder invalidates that override within the collection. Previously decorated rows recover their prior title, while fresh native labels are preserved. Cached T3 titles are separated from native metadata before a transcript is read, so a transcript with no title cannot inherit a stale override. Missing or unreadable stores do not invalidate overrides and keep cached T3 titles.

### Turn state and model

Turn state comes from the newest assistant `stop_reason` plus any genuine user prompt written after it. `tool_use` is not an ended turn. `tool_result`, meta and compaction records are not new user prompts. Neither is a local slash command such as `/compact` or `/model`: the command a `<local-command-caveat>` meta record introduces (the next user or assistant record after it), and any `<local-command-stdout>`/`<local-command-stderr>` output. Desktop sessions depend on this because they have no registry state, and a manual compaction gets no response. A command record without a caveat was sent to the model and remains a prompt. A user stop (`[Request interrupted by user…]`, also written when Desktop's "rewind to here" stops a running turn before forking a new session with the same title) ends the turn even after `tool_use`; without this the abandoned session reads as running beside its fork. A background subagent outlives the main turn: a `<session>/subagents/agent-*.jsonl` newer than the main transcript keeps the turn open unless its same-stem `.meta.json` records `finished: true`; the check is skipped once the session's newest use, including subagent usage, is outside the ten-minute running window, where it reads idle either way. The adapter emits `true`, `false` or no value deliberately: `false` must clear an older finished state, while no value means there is no evidence.

Recorded reasoning effort comes from the same incremental title index, with a non-null assistant `perTurnEffort` overriding its `effort`. A genuine new main prompt clears the preceding setting until a response records the next one. Tool results, compaction, sidechain responses and synthetic API errors do not replace main effort. Old transcripts without these fields stay unknown; never infer historical settings from the current model or global settings. Oversized records use the existing bounded fragments: a complete root prefix can supply configuration even without tail metadata or a stop reason; tail fields require a complete root metadata or message suffix, excluding nested tool arguments. A complete assistant record with a nonempty string `stop_reason` and no effort clears the setting even when no root metadata follows the message. Without configuration or a valid stop reason, a streamed record preserves prior effort; explicit configuration, including a session clear, still applies before a stop reason is available. On the bounded oversized-record path, effort is applied only after the JSONL newline arrives; no additional structural scan of the discarded middle is performed. Until that newline, retain prior effort, including for user prompts whose sidechain flag has not arrived yet. A complete oversized JSON record without a final newline therefore leaves effort unchanged until its line is terminated. Ordinary fully parsed records still apply at EOF without a newline; existing context and turn-state fragment handling is unchanged. Effort is independent of context/cache expiry, travels through the shared session merge/archive contract, and uses the shared Home, Sessions, Dock and Notch model label without a tooltip. No separate reader, watcher or polling is added. Activity-only registry updates do not supply effort, so a resumed pre-token row remains unknown until normal metadata collection observes a response.

`latestModel` retains the last observed main assistant response model through the same incremental index, including bounded fragments of oversized responses. Sidechain and synthetic API-error records do not replace it; a new user prompt alone does not prove a model switch. It uses no additional transcript reader or polling.

### Live context occupancy

Claude emits `contextTokens`/`contextWindow` from its transcript for sessions that pass `shouldReadSessionContext()`. Use the last serving `message` or `fallback_message` iteration when present, not the request's cumulative usage rollup. Occupancy is `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`; `output_tokens` is not part of the current input context. `input_tokens` is required, while missing cache counters mean zero. A malformed present counter, zeroed assistant notice or incomplete usage record must not erase the last valid reading.

An explicit `[1m]` model marker, supported native Claude 1M model ids and recognized provider Sonnet 5 ids map to 1M. Other nonempty model ids map to Claude Code's 200K default, including third-party bridges as a best-effort estimate; do not present that fallback as an authoritative bridge window. A compact boundary or compact summary clears the pair to `0/0` until the next valid assistant response. Oversized JSONL records use bounded head/tail fragments; accept context only from a complete message-level `usage` object and do not mistake nested `model` or `usage` fields in tool content for the response.

Cache warmth is an optional `promptCache: { observedAt, ttlSeconds }` estimate from the same incremental transcript index used for title, context and turn state, with no extra file read or JSON parse, requiring cache activity and a reported 5-minute or 1-hour write tier in the newest serving response. Mixed tiers use the shorter TTL; unknown tiers and compaction hide the estimate. Duplicate assistant records do not refresh it, and sidechain responses are excluded. The anchor is the first available response observation, not the unrecorded request time, so remaining time may be overstated. No status line, plugin or Claude settings changes are needed. Home, Edge Dock and Sessions share one metrics slot: recent context takes priority, with the context token/window counts and cache countdown available in the shared detail tooltip by hovering its bar or percentage; then a still-valid cache estimate appears after 10 minutes of inactivity, with the last recorded context counts still available on hover. Turn completion alone clears neither reading; the cache countdown ends at the observed TTL.

## Retained Claude Desktop usage

The scanner reads retained Code/Cowork `.claude/projects` and `.claude/transcripts` below `local-agent-mode-sessions` and `claude-code-sessions`, plus the Claude conversation IndexedDB store and its external blobs. Its three app roots are home-relative `Library/Application Support/Claude`, `AppData/Roaming/Claude` and `.config/Claude` on every platform; APPDATA and XDG overrides do not relocate them. Host health and WSL discovery share the same registrations.

Desktop Chat, Code and Cowork usage stays under the existing `claude` accounting id. The scanner reconciles retained transcripts against conversation-cache usage. Cumulative balances with no usage date remain undated and are excluded from dated reports, including Token Monitor's bounded all-time scan. This does not establish cross-device or host/WSL mirror deduplication.

Transcript watches retain discovery ancestors and only the `projects` and `transcripts` lanes below `.claude`. Prune dependency/VCS trees before `.claude`, reject directory links in discovery ancestors, at `.claude` and inside lanes, and preserve explicit lane-root directory links and JSONL file links. Keep creation/removal events for sessions added after startup. Apply these rules only to Desktop transcript roots, preserving the union with overlapping sources; IndexedDB and external blobs use separate roots.

Windows native mode still admits file links and observes link removal and supported lane-root directory changes. External file-target changes have the shared [native watcher limitation](../architecture.md#watching); do not disable symlinks globally to work around it.

## Live waiting status

Native Claude Code supplies state through `<configDir>/sessions/<pid>.json`: recognized `waiting`/`busy`/`idle` states or `blocked`/`active`/`idle` tempo values map to activity by `sessionId`. Validate the PID domain and process start identity on each read; dead or recycled PIDs are not evidence. Linux records use `linux:<machine-id>:<pid-namespace>` and compare `procStart` with field 22 from `/proc/<pid>/stat` (start-time ticks), rejecting zombie/dead states. Darwin and Windows retain their existing process-start checks. Desktop-hosted records, scoped WSL homes, unreadable records and unsupported probes retain transcript fallback. No Claude settings changes are required.

Ignore live observations and pre-token rows whose cwd matches the probe selected by `src/shared/providers/claude/probe.js`. Resolve parent aliases only after validating the current leaf; linked leaves must never hide their target's sessions. POSIX filtering requires the same owner/rwx checks as preparation; unreadable or unsafe leaves keep real sessions visible, and a missing leaf matches only lexically. Keep the legacy `os.tmpdir()/token-monitor-claude-probe` match lexical, including macOS `/var`–`/private/var` aliases, so a planted link cannot hide a project. The synchronous filter omits macOS ACL checks: an owned `0700` project with an Allow ACL reached through a parent alias may have activity/pre-token rows hidden despite launch being refused; token totals and files are unaffected. Registry names alone do not identify probes, and real sessions without transcripts remain eligible.

T3 V2 pending approvals and questions match the `claudeAgent` driver and `nativeThreadRef.nativeId` to the current run. Validate the server incarnation and request response capability; verified T3 running/waiting takes precedence over the registry. Terminal idle uses the latest run completion or message-question resolution time, expires without renewal and yields to a live native registry. A message-answerable question can remain waiting after model completion until answered or cancelled.

The [shared activity pipeline](../architecture/desktop.md#live-activity) owns refresh, patches and thirty-second expiry. Missing evidence clears the prior observation to `unknown`. Only state and observation time are published; registry prompts, paths and process identity remain local. Pre-token rows use local-only `nativeSessions` and disappear on idle, source loss or replacement by unarchived usage rows. Sessions, Home and Edge Dock share waiting state; waiting rows do not count as running. Without reliable evidence, the existing ten-minute transcript rules apply.

## Limits source order

`fetchClaudeAccountsLimits()` collects each saved Web account alongside the automatically detected OAuth/CLI account. Accounts are probed independently; a failed Web session cannot suppress another account. Each Web account has its own organization selection and cached display identity. Account-scoped refreshes publish only the requested identity. Removing or disabling a Web credential reconciles the stable identity through its remaining Web, legacy and OAuth/CLI sources; only a confirmed missing identity is retired. Before identity resolution, clear only that managed ID's provisional row, then reconcile the provider without clearing its other identities. Transient failures retain last-good data through the limits runtime.

The single-credential `fetchClaudeLimits()` remains the form validator and uses these mutually exclusive paths:

1. an explicitly configured Claude Web `sessionKey`;
2. Claude Code OAuth credentials discovered from env/file, Windows Credential Manager or macOS Keychain;
3. the authenticated Claude CLI usage screen as a fallback only for not-configured, rate-limited, unavailable or generic OAuth failures.

The desktop **Allow Claude CLI fallback** setting defaults on. Turning it off prevents limits collection from launching Claude CLI for auth checks, `/usage` or delegated macOS `/status` credential refresh. Web and direct OAuth requests continue; non-macOS OAuth token refresh does not require CLI and remains available. Failed reads use the normal limits-runtime error and last-good retention behavior. The setting applies to this device, not other devices contributing quota readings.

An identity-resolution failure after successful OAuth quota is not allowed to fall through and mint a differently keyed CLI row. The limits runtime retains the previous stable account instead.

### CLI probe isolation

CLI `/usage` prefers print mode on recognized stable releases at or above `2.1.178`, a conservative compatibility gate. Older, prerelease or unknown versions use the original path: PTY on macOS/Linux, direct `/usage` with stdin closed on Windows. Ordinary version/print failures or output without parseable session or all-model weekly quota fall back once. Every attempt revalidates its cwd; unsafe-directory/pin failures, rejected required flags, overflow, cancellation or cleanup failure stop without fallback. Timed-out or cancelled print processes must finish cleanup before fallback starts. Cleanup covers ordinary POSIX process-group descendants and Windows `.cmd` trees, but not deliberately daemonized descendants. Delegated macOS `/status` remains PTY-based: printed quota may be cached and does not prove an OAuth refresh.

POSIX uses `claude-probe` under `sharedDataDir()`, with the `claudeProbeDir` dependency override retained. Windows fixes the probe below `os.userInfo().homedir` at `AppData\Local\Token Monitor\claude-probe`, ignoring environment/home/shared-data overrides for this cwd only. An unavailable, relative or UNC OS profile fails without a shared/temp fallback. Activity filtering uses the same path selection.

Preparation refuses files, symlinks and junctions without deleting data, rewriting settings or repairing existing directories. POSIX requires current-user ownership and private rwx bits (`(mode & 0777) === 0700`, allowing inherited setgid), plus no macOS extended Allow ACL. Parent paths are resolved without auditing or chmod; shared groups are not assumed private. Python runs with `-I` to prevent module imports from cwd or user paths, then reopens and pins the checked leaf by device/inode/owner/mode before launching. A parent writer can still cause refusal or path replacement; project/local settings must remain excluded. Same-user/admin control is outside this boundary.

Windows relies on an already-private local profile, AppData parents and existing leaf; it does not audit owner/DACLs or atomically pin cwd. Shared/network or junction-redirected layouts and broadened ACLs are unsupported and not all detected. Node mode bits do not establish Windows privacy.

`/usage` and delegated `/status` probes use `--setting-sources user`, inline hook/deep-link disabling, and `--strict-mcp-config`. Preserve these restrictions on fallback; unsupported required flags fail closed. Print additionally disables built-in tools with `--tools ""`; the legacy empty `--allowed-tools` argument does not disable tools. Managed Claude policy can override settings. The PTY must explicitly confirm workspace trust and recognize the normal input prompt before sending commands; incomplete or unfamiliar renderings fail rather than receiving blind Enter input. Intentional shutdown preserves captured output, while observed early failures reject. Concurrent probes share no mutable settings file. The minimum CLI version supporting all required flags is unknown; other PTY renderings may fail. Linux/Windows real-account acceptance remains outstanding.

CLI subprocesses set `CLAUDE_CODE_SKIP_PROMPT_HISTORY=1` to suppress prompt history/transcripts, including PTY `/usage` and `/status`. Print also passes `--no-session-persistence`; that flag does not replace the environment setting for interactive probes. Existing transcripts/imported copies are untouched; account-side session creation is unverified.

### OAuth renewal

OAuth usage refreshes reactively after unauthorized responses. Non-macOS platforms may also refresh shortly before expiry; macOS avoids proactive delegated refresh because it spawns Claude Code. Windows credential-file discovery includes running WSL homes when no explicit config root overrides it, using the same registry-gated running-distribution query as usage collection without enumerating the WSL network root. This account-limits discovery is independent of the WSL usage-scan toggle and must leave stopped distributions untouched.

## Usage-limit reset grants

Both usage responses carry Anthropic's reset coupons in a `cedar_ember` block only when the request asks for it, so every OAuth and Web usage call sends `cedar_ember=1` — the same request, not an extra fetch. Grants that still hold resets and have not reached `ends_at` map onto `provider.resetCredits` with per-grant detail (label, cleared windows, usability flags); spent and lapsed grants are dropped so the count never promises a reset the account cannot use.

The OAuth endpoint also gates the block on client surface: a user-agent that is not Claude Code gets `eligible: false` with `ineligible_reason: "surface"` and no grants, so the OAuth usage call presents as `claude-cli/<version> (external, cli)` — the credential is a Claude Code token. Web usage calls are unaffected because they already present as the browser.

`seven_day_overage_included` in a grant's `clears` reads like a modifier on the weekly clear, but Claude Code's own label map calls it "Fable limit" — the credits-backed model's weekly bucket. Most accounts never see that bucket, so it folds into the general Weekly entry when `seven_day` is also cleared and lists as `Fable weekly` only when it is the sole weekly coverage. The display is read-only: the claim endpoint is deliberately not wired, so nothing in the app can spend a grant. A second reset program (`juniper_tide`) exists but is not collected.

## Claude Web

Accept a single bare `sk-ant-…` key or canonical `sessionKey=…` only. Keep the legacy `claudeWebCookie` / `claudeWebOrganizationId` and `CLAUDE_WEB_COOKIE` lane alongside managed Web and automatic OAuth/CLI. Preserve raw `Set-Cookie` and cancellation through Electron (app/system proxies) and Node (environment proxies).

### Managed logins

Use [owner slots](../desktop-account-owners.md#saved-owner-slots) and dedicated account IPC. Reject generic settings writes to `claudeManagedAccounts` and expose only safe metadata. Verify migration before retiring legacy records. In main, bind the legacy display identity to the observed cookie and organization.

Keep login health in main per login, credential and organization. It cannot inherit subscription health or enter synced limits. Preserve both credential controls on merged subscriptions, keyboard focus and pending removal confirmations on background updates.

### Organization selection

1. Prefer chat-capable organizations, then non-API-only, then remaining valid entries. With no saved id, auto-select a sole candidate or leave limits unavailable until the user chooses among multiple candidates. If a saved id is no longer eligible, leave limits unavailable even if only one candidate remains. Use the selected id for usage, membership and balance.
2. Saving the same account/organization updates its login. Refresh that identity. On disable or removal retain the prior row until surviving OAuth/legacy evidence replaces it or absence is confirmed. Do not restrict discovery to the retired login or poll unrelated managed identities. Legacy selection and the manual Settings button refresh provider-wide.
3. Bind cached identity to the selected organization. Write back only while id, enabled state, key and organization match. Check every response for key rotation. During selection keep the renewed key in main and never send it to the renderer. Use it for subsequent requests even if persistence loses a race.

### Identity and prepaid balance

A cold identity cache requires the account endpoint. A transient identity failure may reuse a cached stable identity, but quota without any stable identity is unavailable rather than published under a credential-derived key. Authentication errors do not silently fall through to another local account. A Cloudflare challenge is unavailable, not unauthorized.

When account and organization UUIDs are both available, Claude Web and OAuth quota identity includes both. This keeps different organizations under one login separate across devices while allowing the same organization to deduplicate across sources. OAuth profiles without an organization UUID retain their account-level identity. Older collectors with account-only keys may temporarily show a separate row until every device uses the organization-scoped key.

Prepaid balance is best effort and cached more slowly than usage. A failed or refused prepaid endpoint must not erase the quota row. Transient failures retain the last balance; durable refusal is backed off. An unfunded zero pool is hidden when usage credits are disabled, while a funded or exhausted relevant pool remains visible. The provider emits its credits window explicitly without inventing a percentage meter. If the whole Web probe fails transiently while OAuth still answers, the runtime can retain the previous credits window and balance only until the existing active prepaid-cache TTL expires (normally twice the refresh interval, or ten minutes without one). Current OAuth quota is combined with those cached credits using the prior row timestamp and `unavailable` status; the older balance is never promoted to a fresh successful reading. Authentication failures, removed/disabled Web sources, an expired cache or a disabled balance setting do not carry it forward.

## Verification

For retained Desktop discovery and watch rules, run `node --test tests/shared/claudeDesktopWatch.test.js tests/shared/tokscaleUpstreamSources.test.js`. Run the Claude session, limits and Electron transport tests when changing those parts of this note:

```bash
node --test tests/shared/claudeProbe.test.js tests/shared/claudePrintedUsage.test.js tests/shared/claudeSessionActivity.test.js tests/shared/claudeSessionMetadata.test.js tests/shared/limitCollector.claude.test.js tests/electron/claudeWebFetch.test.js
```
