---
summary: "Codex provider notes: rollouts, Dots local usage, OAuth and RPC quota sources, managed workspaces and system-account switching."
ids: [codex]
read_when:
  - Changing Dots local executor discovery, usage retention or pricing
  - Changing Codex session metadata, T3 title lookup, context occupancy or turn state
  - Changing Codex OAuth/RPC limits, managed accounts or workspace identity
  - Changing Codex login, system-account switching or reset forecasts
---

# Codex

Codex combines a tokscale-backed usage client, local rollout enrichment, supplementary local-executor observations and a multi-account limits provider. Keep usage and limits separate even though they share the `codex` id.

- Usage: [OpenCodex](#opencodex-model-attribution), [Dots](#dots-local-execution), [cloud tasks](#cloud-tasks), [output timing](#output-rate-timing)
- Sessions: [waiting](#waiting-and-pre-token-rows), [titles](#titles-and-relationship-evidence), [context](#rollouts-and-occupancy), [model and effort](#model-and-effort)
- Quota: [sources](#limits-sources), [login](#login-and-account-switching), [reset forecast](#reset-forecast)

## OpenCodex model attribution

Tokscale can resolve an OpenCodex Responses combo selector to the physical model using `~/.opencodex/usage.jsonl`, or `OPENCODEX_HOME/usage.jsonl` when configured. It requires matching successful attempt, token and timing evidence; ambiguous rows retain the selector. This relabels existing Codex usage without adding token rows. The ledger is consulted during normal Codex scans; ledger-only changes have no dedicated watcher and wait for the next scan, with older periods reconciled by a full scan.

## Dots local execution

`localUsageSource.js` observes hosted App Server counters for local Work tasks without native rollouts. Normal rollout collection remains independent.

### Collection and visibility

- Collection → Codex controls `codexDotsEnabled` (experimental, off) and `codexDotsVisible` (on). Saved selection wins over the initial `TOKEN_MONITOR_CODEX_LOCAL_USAGE=1` default. Packaged widgets ignore project `.env`. Headless agents use their own environment at startup. One-shot scans read the ledger without starting an observer.
- Changing collection rebuilds the runtime. When both Work and cloud collection are off, keep the ledger without probing, connecting or scheduling discovery. Changing visibility only reprojects this device's supplemental usage, including outgoing totals and History. Keep the observer, lease and baseline. Reject old in-flight projections and clear old History if a hidden refresh fails. Other devices' contributions remain independent.

### Executor ownership

Authenticate with the live `CODEX_HOME/auth.json`. Require exactly one execution environment matching a running local `codex exec-server --environment-id` and a recognized origin/source pair (`codex_work_cca` / `aeon_child`, `codex_work_web` / `user` or `codex_work_desktop` / `user`). Exclude cloud coordinators, other devices, ambiguous matches and tasks with native rollout paths. A working directory alone proves nothing.

The executor command can include assignment-valued global `-c` / `--config` overrides and named `--enable` / `--disable` feature flags before `exec-server` (the desktop adds `forced_login_method` and can enable `respect_system_proxy`). Windows process command lines can retain backslash-escaped quotes in those values. Match those options explicitly; searching for `exec-server` anywhere in a command line would admit wrappers or unrelated commands. Allow for PowerShell/CIM cold start during Windows discovery; the probe requests termination after 15 seconds on Windows and two seconds elsewhere, retaining bounded termination escalation and cancellation. Process arguments and environment IDs are never logged.

Use the renewable 30-second ledger lease during replacement. Release it on stop and fence late events. A standby process retries the lease every five seconds without probing or connecting. Only the owner discovers executors. For Work-only collection, check every five seconds with an executor and every 30 seconds without one. Work-only collection opens a remote connection only when a local executor is running. The worker WebSocket uses undici and proxy environment variables including `NO_PROXY`, independently of Electron routing. Never start turns, change configuration, answer approvals or request quotas.

Resume only explicitly active threads. Even with `excludeTurns: true`, resume can initialize resources. Unsubscribe on inactivity, disappearance, lost eligibility or disconnect. Close the connection if unsubscribe fails. Preserve bounded per-thread backoff across reconnects, resetting on recorded usage or normal idle completion after a successful resume. A failed resume keeps its backoff even if the turn completed while it was pending. A matching `thread/environment/disconnected` event delays that thread's next resume by at least 30 seconds. A socket close alone does not impose this delay. Use ordinary watch debounce and respect interval mode.

### Ledger and overlap

`codex-local-usage.sqlite` stores counters, request identities and session/project metadata only. For local Work, the first valid notification after subscribe or reconnect establishes a baseline and records no usage, even if it contains a last request. Deduplicate transactionally with cumulative checkpoints. Never backfill offline gaps or attribute them to the current model. Short tasks and initial requests can be missed. Preserve `usageSource: "codex-dots-local"` and `usageCoverage: "observed-only"` through sync.

Use the actual thread id, stored task name, `projectIdentity(cwd)` and local observation day. A turn-specific `model/rerouted` destination overrides the latest listed `Thread.model`. That fallback is configuration, so earlier reroutes can be missed. Never rewrite historical models. RPC input includes cached input and output includes reasoning. Convert to exclusive input and inclusive output before producing disjoint decoder buckets.

Native rollouts replace the whole overlapping thread in periods, History and detail, even for partial overlap. Exclude supplemental sessions from generic archives and older snapshots with provenance. Strip `codexLocalSessionKeys` from sync. Omit History after native scan failure without nonempty retained history. A successful empty scan permits Dots history. Bounded remote aggregates can lack the provenance needed to subtract Dots usage. Respect title consent and never collect conversation or tool content.

### Pricing and detail

Keep request models and buckets through the detail worker. Only known model ids go to offline catalog lookup. Rotate up to four aggregate misses per tick. Main resolves up to 16 models per detail refresh with the current pricing/binary revision. Native detail skips this lookup. Caches are separate. Retain same-revision rates after command failures, clear them on confirmed missing prices and never reuse across revisions. Count `unpricedTokens` separately from the known API-rate subtotal through filtering and grouping. Never distribute a session subtotal over requests.

### Manual acceptance

1. Enable Codex tracking, project tracking and Show session titles in the widget. Turn on Dots collection and visibility. Connect the desktop local executor and start or continue a local Dots project task.
2. Use a task that makes multiple requests. The first valid usage notification sets the baseline. Keep the same subscription active for at least one more request, then check the title and tokens in Sessions and the directory label in Projects.
3. Restart Token Monitor and confirm the totals persist. Continue the task and repeat step 2 after each new subscription. Only usage observed after the new baseline should increase the totals.

## Cloud tasks

Cloud tasks (`codex_cloud` / `user`) run on OpenAI's servers, write no local rollout and are listed for every device signed in to the account. `thread/read` and `thread/turns/list` carry no token counters, so their usage can only be observed live, through the same `thread/resume` subscription as local Work. The separate “Collect Codex cloud usage” switch (`codexCloudEnabled`, default off; `TOKEN_MONITOR_CODEX_CLOUD_USAGE=1` for the headless agent or as the widget's first-run default) adds `codex_cloud` to discovery without requiring a local executor.

Device ownership comes from the ChatGPT desktop app's `CODEX_HOME/.codex-global-state.sqlite`: creating a thread records `thread-client-id-v1:local:<threadId>` with a `client-new-thread:` value, and opening a thread created elsewhere does not. `cloudOwnership.js` reads that table read-only and caches by the database and WAL signatures. Only SQLite lock contention retains the last successful answer. Missing, unreadable or incompatible state clears eligibility. This ownership rule assumes each device uses its own desktop database. Tasks started on the web or a phone do not have this desktop ownership record.

On every cloud or local Work subscription, including reconnect, the first valid usage notification sets a baseline without adding tokens. A resumed thread can report a restored snapshot in the same shape as a live update. A task with only one observed notification contributes no usage. Later updates count the observed request or its non-overlapping increment. Checkpoints reject replays, and unobserved usage is never backfilled. Cloud usage shares the Work ledger, `usageSource`, visibility switch and native-replacement rules. Its project uses the cloud environment's working-directory string without resolving local Git worktrees or consulting the local project cache.

## Session metadata and context

### Waiting and pre-token rows

The rollout index tracks native `request_user_input` calls by `call_id`; a matching result (including an error), new turn, completion or abort clears waiting. Only `waitingForInput` is published, without question content or call ids. Transcript freshness bounds this signal to ten minutes; it does not prove client liveness. Native approval waiting and asynchronous questions require a reliable client-owned pending/resolution source. Shell escalation arguments, an asynchronous `accepted` result and model completion cannot establish whether a UI request is pending.

The read-only `sessionActivity.js` adapter also reads T3 V2 requests. Match `nativeThreadRef.nativeId` to a verified rollout `session_meta.id`, then join the request through its execution node to the current run. Read the complete first JSONL line in chunks, up to 8 MiB; an incomplete or oversized header never establishes identity from the filename. Approval, elicitation and question requests need answerable pending evidence and a validated server incarnation. Resolved or retired requests clear waiting; live requests require an active run, while same-incarnation message-answerable questions may outlive model completion. Terminal idle uses the latest run completion or message-question resolution time without renewal and yields to newer transcript activity; missing or expired completion evidence falls back to native state. Missing or incompatible stores clear earlier observations to `unknown`. This does not attach to the app-server transport.

Bounded native catalog and current/previous date-folder discovery supplies local-only pre-token rows. Unarchived usage identities take precedence within each period; rows remain outside totals, anchors, archives and sync. A fresh resumed rollout also projects its protocol state onto existing usage rows in other periods, preserving their token/cost values and avoiding duplicate Home/Dock rows. File fingerprints and snapshot-scoped caches avoid repeated discovery, with invalidation on source or candidate changes; process identity and T3 pending requests are read afresh. Discovery never recursively scans history, although an unknown historical rollout alias may require an on-demand accounting-map lookup. Multi-UUID filename hints only admit candidates; the first metadata record still verifies identity. Completed transcript observations use the file timestamp rather than renewing an idle clock. The [shared activity pipeline](../architecture/desktop.md#live-activity) owns event refresh, metadata patches and thirty-second expiry; remote observations renew only on ordinary publications. Historical archives omit both transient fields.

### Titles and relationship evidence

`sessionMetadata.js` joins rollout sessions to Codex's thread databases and, for T3 Code sessions, T3's own thread catalog. T3 drives the same harness but stores generated titles separately; a Codex-only lookup can otherwise fall back to the first user message. Attachment markup and agent boilerplate are stripped before display. Background reviews keep their `sessionKind` rather than masquerading as ordinary chats. A Codex custom scan path (or an inherited `codex:` entry in `TOKSCALE_EXTRA_DIRS`) is treated as another Codex home: its `state_*.sqlite` catalogs and `sessions/` / `archived_sessions/` transcripts are read after the primary home, so wrappers that run each task with a private `CODEX_HOME` keep their titles. A custom root that holds such a catalog (directly or under `sqlite/`) is watched only through those two transcript trees, like the built-in home: the read-only catalog lookup recreates the database's `-wal`/`-shm` while Codex is idle, and watching them would re-trigger collection. The local Session Details view searches for rollouts in the same home order. Scoped homes (WSL, remote mirrors) ignore these additional roots.

Native parent links come from the scan: the tokscale build resolves a subagent's or background review's parent thread to the rollout session id it keeps for that period (the thread's first rollout, else its earliest surviving continuation) and reports it as `parentSessionId`; human forks get none. Every link is kept and synced, reviews included. Updated desktop Sessions, Home and Edge Dock group visible linked members, while reviews stay in their one global group. Missing parents remain standalone. Review classification relies on the Codex thread database; if it is missing or unreadable and no retained classification is available, a review can be grouped as an ordinary subagent. This limitation is accepted.

Desktop session views also group saved side chats using the Codex catalog's explicit attached parent and the verified native IDs of both sessions. Each published usage snapshot retains its own catalog evidence. The views label side chats separately from subagents. If the parent is outside the displayed period, the side chat keeps its own row. Grouping changes only the desktop presentation and keeps each member's original usage.

A shared bounded first-header reader verifies `nativeSessionId` for both accounting and pre-token rollout metadata. It caches only path fingerprints and IDs, retaining historical entries so serial all-time scans do not repeatedly parse unchanged headers. Desktop Sessions, Home and Edge Dock use it to present continuation files as one conversation while preserving every accounting key and detail route. Continuations keep the main role and do not inflate subagent counts; filename hints alone do not establish this identity.

T3-owned delegation adds links independently of title precedence through the shared relationship reader described in [the architecture guide](../architecture.md#session-relationships). Native scan links take precedence.

The shared read-only reader in `src/shared/t3/sessionMetadata.js` handles T3 discovery and catalog lookup; the Codex adapter retains its own title precedence and rollout-ID expansion. T3 V2 uses `statev2.sqlite`: join `orchestration_v2_projection_threads` to its provider-thread rows through `thread_id`, then match `payload_json.nativeThreadRef.nativeId` to the Codex rollout identity. Never match `provider_session_id`, which can be shared across conversations, or restrict a thread to its current default provider: earlier Codex runs remain valid after a provider switch. A V2 native-ID match is authoritative across all discovered stores, even when deleted or carrying an empty/placeholder title: it suppresses retained V1 tables in the same database and the legacy `state.sqlite` cursor join. Legacy titles are used only for IDs absent from V2. Both stores are read-only, and a genuine Codex-generated `name` still takes precedence.

### Rollouts and occupancy

Rollout lookup supports `.jsonl` and `.jsonl.zst` in `sessions` and `archived_sessions`, retaining the same suffix-free accounting key. Plain JSONL takes precedence over its compressed copy; archived files remain detail/metadata sources rather than pre-token live discovery roots. Compressed reads use Node's built-in Zstandard decoder, accepting complete concatenated frames with at most 32 MiB compressed input, 64 MiB total decoded output, a 64 MiB decoder window and 4096 frames. Invalid framing, truncated frames, checksum failures and oversized compressed files yield no verified identity/state and a detail read failure; partial decompression is never published as complete usage. Without a frame checksum, structurally valid content corruption is not detectable by decompression alone; records still pass through the existing JSON/schema checks. Compressed files are decoded again when changed, while plain JSONL retains its append-only reader. Metadata uses the existing decoded head/tail bounds, and detail keeps its 16 MiB per-record bound. Fallback legacy-key discovery is bounded to depth 32 and 100,000 entries across both roots; dated rollouts use direct lookup. Existing plain-file symlink lookup remains supported, while compressed-file reads require a regular, non-symlink file. Tokscale remains the token-counting authority.

`sessionContext.js` reads the newest rollout `token_count` event. `info.last_token_usage` is current occupancy and `info.model_context_window` is the actual per-session capacity; cumulative `total_token_usage` is never occupancy. Context, turn state and reasoning effort share one decoded session index. The initial scan reads at most the newest 1 MiB for context/effort and extends backward up to 8 MiB only to find a turn boundary, without rereading overlapping bytes. Subsequent append-only scans read only new bytes in bounded chunks and retain session state across ticks. Unchanged files reuse the index; replacement, truncation or same-size rewrites reset it. Oversized non-metadata records are skipped with bounded retained memory.

Do not replace the transcript-reported window with a model table. User configuration can change the window for the exact sessions being measured.

### Model and effort

The title query also reads the optional Codex thread `reasoning_effort` column, including for historical and untitled sessions; older schemas remain supported. For recent sessions, the same bounded transcript index reads `turn_context.payload.effort` (or the legacy `reasoning_effort` field) before any token accounting arrives and overrides the catalog setting. A new `task_started` clears the previous effort; missing or malformed new configuration stays unknown rather than inheriting a previous turn, model-name guess or global default. A bounded cold read leaves effort absent until it observes configuration in its metadata range or a new turn start; completion alone supplies no setting evidence. Age or a failed transcript read alone does not clear a saved setting. This adds no transcript reads or polling beyond the existing reader and thirty-minute gate. Pre-token native rows carry the setting from their existing activity read, including when replacing an archived row in Sessions; the activity-only patch for accounting rows still carries activity state, not context or effort.

The same title query also reads the optional thread `model` column as `latestModel`, including historical and untitled sessions. Recent `turn_context` metadata overrides that catalog setting; a missing or malformed model in a new configuration explicitly clears it. A bounded cold read without configuration leaves the catalog setting available. This describes recorded model configuration, not the physical model a routing proxy ultimately served. No additional query, transcript read, watcher or polling is added, and saved observations remain available after the recent-session read gate expires.

The optional `reasoningEffort` snapshot follows fresh Today metadata into anchored periods and is retained in session archives. An unchanged observation with the same `lastUsedAt` can recover its saved setting after a catalog miss; an explicit clear or a newer observation never falls back. Home, Sessions, Edge Dock and the Notch panel share the model/effort presentation. Effort is plain text without a tooltip, remains visible after context/cache expiry and for archived sessions, and disappears only for an unknown setting. For grouped conversations the latest main continuation owns the effort, independently of the group's cumulative model counts and child settings.

### Session identity and cache metrics

Rollout filenames are transcript lookup keys and can contain multiple UUIDs; do not treat every UUID as a resumable conversation or assume a fixed UUID position. Session Details takes its copyable identity from the first `session_meta.id` during the existing on-demand transcript parse, without an extra read or background preload. A multi-UUID key has no copyable ID until that metadata is available. This display identity never replaces the usage/grouping key.

Cache read/write counts and cache-hit-rate statistics are based on recorded usage. Recent context counts keep their existing ten-minute visibility window.

## Output-rate timing

Codex can persist `token_count` after local tools finish. Its timestamp is therefore not always the response completion time. New scanner support must pair `token_usage_record.usage` with the same accepted response counters before using its timestamp as completion, and derive the start from request boundaries without moving it forward when an asynchronous tool result arrives during model output. Older records need a conservative event-based estimate; missing, mismatched or non-positive timing must preserve tokens while contributing no performance sample. Never subtract a sum of tool durations: parallel tool execution and model output can overlap.

Keep rate timing independent from the existing session/activity span, including through incremental state serialization and cache migrations. The UI describes an estimated output rate, including first-output waiting, rather than pure model decoding. The vendored binary determines which timing behavior is available; app-side support alone does not update the scanner.

Explicitly empty assistant completions without reasoning do not contribute speed samples, while their tokens and cost remain recorded. Short nonempty replies, reasoning and tool calls remain eligible even when the estimated rate is low; there is no minimum-rate cutoff.

## Limits sources

The live account normally reads the ChatGPT/Codex backend with the current `auth.json`. The configured `chatgpt_base_url` selects the matching backend path family. Use app-server RPC only for eligible OAuth failures. Each RPC process uses the same isolated CODEX_HOME as its account. Readings report the RPC lane in `sourceDetail` (`app` or `cli`). Reset-credit enrichment remains independent.

For a managed account, RPC output is usable only when the isolated auth snapshot is scoped to that account's selected workspace. Otherwise the explicitly scoped OAuth request must succeed. A transient OAuth failure may use a correctly scoped RPC reading; an unscoped live RPC must never be published under a managed workspace.

The live system account stays visible alongside enabled managed accounts. Composite identity keeps same-email workspaces distinct while collapsing the live and managed observation of the exact same login. Managed-account hydration must preserve local collisions rather than silently coalescing them.

Reset-credit data supplements quota when available. Empty quota can receive one bounded retry for plans expected to expose windows; do not turn absence into zero.

Top-up credits from the OAuth usage response or RPC rate-limit snapshot are emitted as an unmetered `credits` billing window (`currency: 'CREDITS'`, `showMeter: false`) when `unlimited` is true or a non-negative balance is present with `has_credits` or a positive amount. A zero balance is shown when the response has `has_credits: true`. Missing balances and zeros without that flag are omitted. The wallet has no inferred quota percentage in Home or Notch. Settings → AI Usage Limits → Visible usage items controls the current balance across surfaces.

Plan labels come from the quota response's plan type. Display `prolite`, `pro` and `promax` as Pro 100, Pro 200 and Pro 500, the names Codex's status view uses for those tiers. The numbers are the monthly price, not a usage multiplier, so a tier name never implies a fixed quota multiple.

## Login and account switching

Only allowlisted `auth.openai.com` authorization/device URLs may be opened from CLI output. Command discovery and Windows quoting are part of the provider contract because Store/npm installations resolve differently.

On Windows, login and quota RPC try the standalone `codex.exe` on `PATH` before npm shims. Discovery checks that a `codex.cmd` shim exists before invoking the Windows command interpreter, whose missing-command errors depend on the system language and code page.

The Limits view and the Edge Dock never offer a switch to the account in use, including when it is the only row. Switching the system account rewrites the live auth material for the selected workspace. The write is atomic and identity-checked; UI controls serialize the operation and refresh only after it settles. Managed credentials remain in the main-process store.

## Reset forecast

The optional reset forecast is display enrichment from `codex-resets.com`, not quota authority. Its `active_watch.level: strong` signal can be valid with a null chance percentage; the expiry remains the validity boundary. It has independent success/error cache durations and bounded fetch time. A forecast failure must not alter the provider's real windows.

## Verification

Run the Codex session, limits, login and account-switching tests when changing this note's scope:

```bash
node --test tests/shared/codex*.test.js tests/shared/limitCollector.codex*.test.js tests/shared/sessionContext.test.js tests/electron/codex*.test.js
```
