# Usage collection

`src/shared/collector.js` owns scan policy. [Engine selection](../architecture.md#generated-and-registered-state) and CLI compatibility live in `src/shared/engine/`. `clientSources.js` owns canonical host roots; `clientSourceObservations.js` derives checks and diagnostics from them, and the collector applies watch policy. Source attribution, ignore policy and exporter paths must share those roots, including through symlinks and Windows path aliases.

## Scans and anchors

Capture one system IANA timezone at scan start for all reports, WSL homes and History graphs. Pass `--bucket-timezone` without changing Tokscale's saved submission calendar. A date, zone or UTC-offset change invalidates the anchor, including at DST transitions. With `TZ` unset, restart headless agents after an OS timezone change if Node cached the old zone. Keep daily observations by zone, without rebucketing older history.

- **Full tick.** Use one `--window` scan for Today, Month and All Time. Use three serial scans for a legacy All Time bound that cannot form a window or a `TM_ENGINE_BIN` override that rejects the flag. Local and offline Cursor scans share `usage/scanWindows.js`. Reject the whole batch if any core period is missing or malformed.
- **Watch tick.** Scan `--today` for the union of changed clients. If that scan times out and exact per-client partitions are available, retry each client once in sequence. Keep the last observation for timed-out clients and leave their pending work eligible for retry. Reject the tick if none succeed or attribution is unsafe. `applyPeriodDelta()` replaces the anchor's Today contribution exactly for append-only logs. Preserve the [partition invariants](../providers/README.md#partition-invariants) and keep mutable session maps independent of the frozen anchor. See [watching](../architecture.md#watching) for event handling.
- **Restart.** Persist after publication. Coalesce writes to the latest pending snapshot and defer watch metadata writes until a non-watch tick or graceful stop. Full scans and explicit refreshes flush immediately. Flush the temporary file before same-directory rename. A replacement waits for graceful shutdown. After failure or forced exit the last successful anchor remains usable.

## Fixed ranges

The full scan reads 29 past days for Yesterday, Week, Last 7 days and Last 30 days, plus day 30 for daily sync. Missing day 30 alone disables daily sync. Other missing days disable native ranges. Only full ticks capture past days. Watch ticks combine anchored days with fresh Today. Preview requires matching date, week start and source coverage.

Retain up to 30 past dates for deleted sessions. Scanned rows win within a range. Exclude untracked clients. Sync ranges separately from ordinary records. Fall back to History when `--window` or Cursor days are unavailable, WSL or Codex Dots contribute, or calendar boundaries differ. See [range publication](hub-sync.md#fixed-ranges-and-projects).

## Refresh and pricing

Generic settings and account refreshes wait for limits without starting usage collection. Saving or clearing credentials reuses one provider invalidation even for unchanged values. Await it when the runtime is ready, then read stats without collecting again. Panel refresh targets that provider. App, Dashboard, Dock and tray refresh reuse a valid anchor, refresh opted-in WSL and request today's History. Settings → Collection full scan requests all periods, forces source self-sync and reconciles enabled History for older imports and corrections.

- **Rate timing.** Use the familiar generation-speed label and explain its estimated timing basis in auxiliary copy. Use scanner-supplied matched timed-output buckets when present, with a compatibility estimate for older binaries; never apportion output by total-token coverage. Request performance timing and session/active-time spans have separate purposes. A parser timing change must preserve that distinction and invalidate its source cache; a new binary revision also requires fresh collector anchors. See the [throughput wire contract](../API.md#throughput).
- **Pricing authority.** Tokscale applies overrides before aggregation. Managed model edits preserve manually authored provider-scoped rules and other top-level pricing metadata. Incomplete rate coverage preserves the original row cost except for explicit free-model overrides. Pricing content and binary revisions invalidate anchors and require full usage/history refreshes; mixed-revision scans must not publish. Fresh prices, including zero, replace archived live costs only for matching source usage; archive-only records keep their costs.
- **History refresh.** The resident collector reconciles the entire History graph on startup and on the first collection tick due after six hours. Between reconciliations, the configured History interval (15 minutes by default) runs a date-bounded Tokscale graph and replaces only today's History bucket, including message counts and active time. The daily archive applies its usual retention rules to that scan. Earlier days and graph-wide timing come from the last successful full reconciliation. Day rollover, calendar, pricing and source invalidations, and explicit History refreshes still request a full graph. Failed reconciliations remain eligible at the configured interval, with the existing targeted rollover retry. A Codex Dots ledger read failure keeps the previous History until a retry. One-shot collection still requests the full graph when its sources are available.
- **Catalog refresh.** Resident widget/agent period and history scans and all model-price lookups use Tokscale offline mode; catalog downloads run independently of source events in a background task. Failed refreshes retain cached prices and retry with backoff. Catalog replacements, including partial refreshes, invalidate the pricing revision and follow the pricing authority rules above. One-shot collection retains online scan behavior.

## Session retention

- **Session retention.** Normal scanner rows replace the whole archived observation for the same canonical client/session and period, including lower counts and explicit zero; missing identities stay retained. Only completed three-period scans may clear Today/month for IDs still present in allTime. When a watch scan omits a session previously seen today, the broader anchor deltas contain only earlier days, possibly zero. Preserve the whole archived periods and add only the retained Today contribution to those remainders and current ranges. Released aliases contribute one latest whole-period observation. Retention trusts scanner output and does not reconstruct corrected historical daily usage. An Antigravity conversation missing from a scan is not replayed in a period that already has a row for a fork whose database, read while that fork was live, holds every one of the parent's usage response IDs; a surviving database file alone proves nothing. A parent whose own database can no longer be read before that match is recorded stays counted. A parent stays covered when a later fork replaces that fork. When a watch scan moves only Today to the fork, the parent keeps its earlier days until a full scan assigns them to the fork.
- **Archive replay.** Restore explicit saved input without reclassifying it as unknown. Native session identities win over matching client snapshots; identity-free legacy remainder stays retained. Equal aggregate amounts do not prove overlap. See [archive replay](../archive-replay.md).

## Engine usage archive (opt-in)

`tm-engine archive --db FILE` keeps permanent usage in SQLite for shadow comparison. Nothing else opens it: the JavaScript archives above stay authoritative until cutover. `reconcile` scans Claude and Reasonix, `project` prints JSON, and `verify`, `backup` and `recover` maintain the file. Code and the write contract live in `engine/crates/tm-core/src/archive/`.

- **Units.** A unit is what one source can correct as a whole: one API response for Claude, one stats file for Reasonix. A write replaces all of its facts, so usage moved to another day moves once. Keys never derive from counts, days or models. Units missing from a scan stay.
- **Authority.** Only a complete read of the source that supplied a unit may lower it. Other evidence, including a fork's partial copy, can only add. A file smaller than its last accepted read has lost records and cannot lower anything either. Checkpoints move only on reads that may correct.
- **Calendar.** A unit keeps the zone it was first archived under, and later growth is dated in that zone. New units use the scan's zone.
- **Prices.** Equal usage takes a fresh price, including zero. Losing price coverage never clears a known cost. Unpriced tokens are stored beside the cost.
- **Attribution.** Messages come from the same parse as reports. Reasonix has no session, project or message count. Projections omit it from those groupings rather than inventing an entry, and never print source paths.
- **Legacy totals.** `import-floors` stores daily totals by client and model from the JavaScript archive. A projection adds only the part that archived units do not cover, without a session or project. Floors carry over any overcount already in the imported day.
- **New lanes.** Check that the client's buckets are disjoint (`hasDisjointReasoning()` in `history.js`) and that its keys survive a rescan before adding it to `LANES`. Totals sum every bucket.

## Scanner compatibility and metadata

- **CLI contract.** The [executable tests](../../scripts/engine/README.md#local-checks) verify the client catalog, including aliases and IDs absent from help. Send the full filter on every report and graph. A rejected client or grouping fails the request. Silently dropping an ID would undercount usage.
- **Metadata fallback.** Request workspace grouping when Projects is enabled. Local resolvers remain enabled and skip only sessions already attributed. Only a decoded path becomes a `projectIdentity()` hash; opaque workspace keys must not create a second project identity. A linked git worktree resolves to its repository (`projectRoot.js`, via the worktree's `commondir`), so Projects, which groups by label, does not split one repository per worktree; submodules stay separate. Resolved mappings persist in `project-roots.json` in the shared data dir because a deleted worktree no longer proves its repository. `usage.js` accepts nested tokscale JSON rather than assuming one layout.
- **Separate retention.** [Codex Dots usage](../providers/codex.md#dots-local-execution) merges after native/WSL scans, outside native delta anchors and scan partitions. Its ledger owns retention; generic archives must not duplicate it. Visibility changes refresh the projection without restarting observation.
- **Shared metadata reads.** Context, turn state, prompt-cache and waiting observations reuse provider-owned session indexes rather than independent transcript readers. Preserve accounting identity across append scans so repeated records do not restart cache estimates. In anchored propagation, omitted `promptCache` preserves the observation and explicit `null` clears it. Provider rules live in [Claude](../providers/claude.md#usage-and-session-metadata) and [Codex](../providers/codex.md#session-metadata-and-context).
- **Catalog edits are not activity.** Title/project refreshes preserve transcript activity, context, cache, period-native attribution and token/cost baselines. Keep provenance in local metadata caches and anchors, never published rows. Confirmed removals clear only the matching override and restore native fallback; unreadable/missing stores do not prove deletion. Persist metadata-only changes without advancing `fullScanAt`, independently of usage anchors, so renames/removals survive restart and later read misses. Watch refresh covers today's sessions, including retained partitions; older-only sessions wait for a full scan. See [Antigravity](../providers/antigravity.md#session-titles-projects-and-turn-state) and the provider title-precedence rules.

## Self-sync

The CLI adapter supplies the executable and environment. `collector.js` shares one module-level throttle across provider self-syncs. Replacing a collector in the same process preserves the throttle's rate limits and backoff. Each collector owns its pending event queue and timer. Cancellation during replacement does not count as a provider failure.

Keep the floor and catch-up deadline centralized in `selfSyncThrottle.js`. `forceSelfSync`, `sourceSelfSync` and `todayOnly` are independent. Forcing a sync must not downgrade a full scan. Source details belong in [Cursor](../providers/cursor.md#self-sync-and-sessions) and [Antigravity](../providers/antigravity.md#source-roots-and-self-sync).

Continuous Cursor and Amp imports run independently of local collection. Cursor merges completed snapshots. Amp replaces thread exports individually and schedules a full usage and History scan when an import writes any threads, including partial imports. Its cadence does not depend on local file activity. One-shot collection awaits self-sync.

## WSL

Windows and WSL have separate user homes and should track disjoint sources. WSL scanning is opt-in. The widget preserves saved choices and the agent accepts `TOKEN_MONITOR_WSL_SCAN=1` or `--wslScan=true`. `src/shared/wslUsage.js` scans only running distros, serially, after checking the Windows WSL registry key. Never start a stopped distro or invoke the install-prompt stub on a machine without WSL.

Full scans and scheduled or manual Today refreshes rescan enabled WSL sources. Each explicit `--home` uses one three-period windowed scan with the host calendar, using the same serial fallback as the host. Host watches do not extend into WSL. Anchored watch ticks reuse `wslAnchor` outside the native delta calculation. Merge WSL usage before deriving client status.

Resident collectors wait up to one second for an asynchronous WSL scan, then publish native usage with the last matching same-day WSL snapshot, if available. Coalesce refreshes while that scan runs. Its completion requests a normal tick so newer native usage wins. Keep the completed result until publication succeeds. A deferred full scan requires a full reconciliation before marking the archive complete. Persist incomplete coverage so a restart retries that reconciliation. Withhold native fixed ranges while coverage is pending, including in the desktop startup seed. Changing day, zone, offset, pricing or sources invalidates pending results. Shutdown drains the subprocess. One-shot agents wait for WSL before their only usage publication.

## Subprocess lifecycle

`SIGTERM` requests termination; it does not establish exit. Aborts, timeouts and pipe failures hold the replacement barrier until `close`, escalating to `SIGKILL` when needed. A bounded final grace reports `subprocess-termination-unconfirmed` instead of deadlocking; generation fences still reject late output.

On Windows, `subprocessPriority.js` lowers Tokscale scans and Antigravity syncs to below normal just after spawn, then restores their starting priority after 10 seconds to avoid starvation. Both steps are best effort. Skip children that start at or below that priority. Leave macOS and Linux priorities unchanged because unprivileged restoration can fail.

Failed usage reconfiguration restores the last-known-good runtime and retries the latest desired settings with bounded backoff. Exhaustion is reported; a newer setting starts a fresh retry budget.

## Usage worker

`src/shared/usage/usageHost.js` moves collection, transforms and session-archive writes off Electron's main thread. Its summaries are already transformed (`{ transformed: true }`); `DeviceRuntime` must not transform or archive them again.

Archive projection can share canonical live session rows read-only while copying mutable period and session maps. Replay must replace rows rather than mutate them. `DeviceState` owns the published accounting data. The default archive APIs still return complete JSON copies for callers outside this internal projection path.

While a renderer can still request an earlier snapshot, the desktop can reuse identical frozen session rows from the preceding publication in a newly transferred worker summary. The new scan determines membership and order. Clearing the last snapshot stops these comparisons. Mutable snapshots and cold previews stay detached.

- The desktop worker caps its V8 young generation at 24 MiB. After publication it collects its own heap above an adaptive threshold. Reclaiming little raises the threshold. Collection failures must not interrupt publication.
- Replacement and archive clearing wait for worker exit, preventing overlapping collectors, descriptor sets and archive writers.
- After a transformed worker delivery, Electron releases its cold-anchor archive and SQLite connection without deleting persisted rows. In-process fallback must fully reload the archive and revision before capturing.
- Widget previews read snapshots from their own store without capture, migration or pruning. Archive read/write failures reject normal widget and headless publication; genuinely empty archives remain valid. Failed cold-anchor reads skip publication. Headless `--dry-run` uses best-effort reads, which may fall back to an empty archive, and writes neither the archive nor Hub data. Remove the private scan-completion hint before publication.
- `sessionUsageArchiveStore.js` streams archive rows and captures the revision before scanning. Publish loads/revision changes only after cursor completion, and close failed cursors so retries cannot publish partial archives or skip concurrent writes.
- Confirming an unchanged zero for Today or Month advances that period's capture time. SQLite stores confirmations separately from session payloads under the same revision so every writer rejects delayed captures without rewriting unchanged usage.
- `USAGE_TRANSFORM_SETTING_KEYS` is the worker's settings contract. Send saved patches before the reconfigure delay and resolve `settings:update` only after acknowledgement, so a completed archive pause guarantees no further capture.
- Worker failure reports `usage-worker-failed` and pins subsequent runtimes to the in-process fallback; `TOKEN_MONITOR_USAGE_WORKER=0` selects it explicitly.
- Quit cannot wait for a responsive worker. All worker subprocesses must use `createSubprocessTermination()` so the shared live-process table lets main's `stopAll()` signal them synchronously.
