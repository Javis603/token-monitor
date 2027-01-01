---
summary: "Shared runtime ownership, build identity and boundaries between collection, desktop and Hub sync."
read_when:
  - Changing runtime ownership, watcher attribution or session grouping
  - Changing shared settings, credentials, generated state or Worker isolation
---

# Architecture

- [Collection](architecture/collection.md) · [Watching](#watching) · [Session relationships](#session-relationships)
- [Limits and accounts](architecture/limits.md) · [Settings and credentials](#settings-and-credentials) · [Provider notes](providers/README.md)
- [Desktop surfaces](#desktop-surfaces) · [Hub and sync](architecture/hub-sync.md) · [HTTP API](API.md)

## Entry points and the Worker boundary

The widget (`src/electron/launch.js` → `src/electron/main.js`), headless collector (`src/agent/cli.js` → `src/agent/agent.js`) and Node Hub (`src/hub/server.js`) share `src/shared/`. The Cloudflare Hub (`worker/src/index.js`) speaks the same protocol.

Device collection, transforms and archives live in `src/shared/usage/`. The neighboring `src/shared/usage.js` is the Hub-core usage model, not that directory's index: `require('./usage')` resolves the file. Do not add `usage/index.js`.

The [installed CLI](cli-npm.md) ([release process](cli-release.md), `npm run pack:cli`) and checkout share role dispatch. `npm run hub` uses the same preferences as `npm run tm -- hub`. Flags override environment variables, which override saved preferences. Only the checkout loads the project's `.env`.

`tm hub` selects the standalone Hub before agent setup, scanner preparation or collector locking. The installed CLI defaults to `hub/devices.sqlite` under the per-user Token Monitor directory, separate from the embedded Hub and checkout's `data/devices.sqlite`. Stop the previous owner before reusing its database via `TOKEN_MONITOR_DATA_FILE`. See [headless deployment](headless-agent.md).

The public community leaderboard is a separate service that only the maintainer deploys. It never reads a Hub. The App's side is `src/electron/leaderboard/` and uses the public service unless `TOKEN_MONITOR_LEADERBOARD_URL` names another one or is empty; see [leaderboard/README.md](../leaderboard/README.md).

Cloudflare deployment isolates `worker/` into its own repository. Its portable closure, `WORKER_SHARED_MODULES` in `scripts/hub-build-manifest.js`, must not import Node built-ins or anything above `worker/`. Edit the originals in `src/shared/`, then run `npm run sync:worker`; the mirrored `worker/src/shared/` files are generated and CI rejects drift.

## Generated and registered state

Hub update checks use `src/shared/hubBuildRegistry.json`, which hashes the portable core and separate Node/Worker adapters, rather than the product version. A desktop-only release must not require Hub redeployment. This is a registered build identity, not attestation; divergent metadata is unrecognized, not proof that every fork is detectable. Run `npm run update:hub-build` after the final Hub/shared change, including limits-provider registry changes. Each PR adds at most one revision per changed component, pointing to its final build; regenerate from the base branch's registry after further changes. Never edit generated Worker metadata directly.

The [collection engine](../scripts/engine/README.md) has one source of truth in `engine/`. All tracked-client usage parsing belongs in `engine/crates/tm-core/`. The collector owns scan scheduling, aggregation and retention. Its `CollectionEngine` interface in `src/shared/engine/` delegates reports, graphs and pricing to the CLI adapter. The engine's own [usage archive](architecture/collection.md#engine-usage-archive-opt-in) is opt-in and not part of that interface. The Hub and portable Worker never prepare the engine.

Only app startup, agent collection and packaging call `ensure:engine` or its JavaScript entry point. The checkout hashes the engine workspace. The standalone CLI carries that hash and the public verification key. Both reuse a verified `<sharedDataDir>/engine/<hash>/<target>/tm-engine[.exe]`. The packaged app resolves only its staged executable in `resources/engine/`. The retired `tokscale/` download directory is still removed at startup. Keep engine binaries out of that directory and separate from Tokscale's pricing, credentials and source caches.

## Collector pipeline

The widget and headless agent are alternative writers. Both require exclusive access to the default and active data directories, including for previews and one-shot scans. Hold ownership across worker replacement, mode changes and archive clears. Standalone Hub, agent setup and diagnostics do not collect.

- [Scans and anchors](architecture/collection.md#scans-and-anchors) define exact period accounting and [fixed ranges](architecture/collection.md#fixed-ranges).
- [Usage worker](architecture/collection.md#usage-worker) owns transforms and archive writes. See [session retention](architecture/collection.md#session-retention) for replay and identity.
- [Desktop publication](architecture/desktop.md#publication) projects immutable accounting snapshots. [Hub ingestion](architecture/hub-sync.md#device-updates) owns remote acceptance.

### Watching

The collector owns attribution, debounce and tick decisions. `watcherHost.js` isolates descriptors in a child that exits on IPC disconnect. Wait for exit before replacing roots.

- **Subscriptions.** `openWatch()` shares an ancestor subscription only when the combined filter admits every directory down to the nested root and the physical path follows that same route. Keep all logical roots for policy and attribution.
- **Windows.** `winFileWatcher.js` uses one recursive `fs.watch()` per root or linked directory. Ordinary file events and directory notifications skip successfully enumerated directories. Retry failed listings on the next notification or periodic probe. Discover new trees and reconcile the affected tree on a lost notification buffer. Check root identities and existing WALs once a second because Windows can silently move a watch with a renamed root and SQLite can defer WAL write notifications until flush. Never hold a data file open. Linux and Windows polling use Chokidar 6.
- **Linux.** `linuxFileWatcher.js` installs one non-recursive `fs.watch()` per non-ignored directory (sharing one libuv inotify instance per process) plus ref-counted parent watches for permitted file-symlink targets. Transient vanishing files are handled in O(1) without re-listing sibling directories; bounded periodic directory-membership checks recover missed additions and removals after silent kernel `IN_Q_OVERFLOW` drops without re-statting unchanged siblings (periodic full scans cover missed writes to existing files). Probe roots, symlinks and transiently unreadable entries once a second.
- **macOS.** `macFileWatcher.js` pairs one recursive `fs.watch()` per root or linked directory with one watch per file: directory events miss open WAL writes until close, and FSEvents rejects more than 4096 directory watches per process. macOS polling uses Chokidar 4.0.3.
- **Startup.** Scan and watch concurrently. At readiness replay accepted files modified since startup, including link targets under their watched paths. Preserve the start time across early fallback. After readiness start a new recovery window at handoff. Periodic reconciliation still covers deletions, preserved timestamps and missed events.
- **Scheduling.** Preserve 3–5 s updates without cooldown. Re-arm debounce on mid-tick events. `watchMaxWaitMs` excludes time behind an active tick. Smart mode claims only covered clients at scan start. New writes stay pending. Unattributed events or a failed pending scan require all clients at the next check.
- **Attribution.** Watch the union of overlapping roots. Apply each client's policy separately for scanning and self-sync. Preserve verified Copilot exporter identities and aliases on unlink alongside the original path. See [Claude Desktop](providers/claude.md#retained-claude-desktop-usage) for traversal. Windows external link targets can require polling or reconciliation.
- **Exclusions.** Never watch generated sync caches. Ignore self-scan SQLite SHM and empty WAL writes, retaining database and nonempty WAL events. Prune dependency/VCS trees only for custom watches. Built-in roots take precedence and full scans still cover pruned trees.
- **Missing results.** If a combined scan returns usage but omits previously empty clients, recheck just those clients. Keep the batch if still empty. Otherwise scan all clients for Today, including when all targets are missing, prior usage vanishes or attribution is unexpected.
- **Fallback.** Use `openWatch()` everywhere. Enforce `WATCH_POLLING_ENTRY_LIMIT` on actual traversal including links. Descriptor exhaustion, a failed Windows or Linux stream, or a refused FSEvents stream (`FSEVENTS_LIMIT`) selects sticky polling. Never start a second native watcher after unconfirmed exit. If polling is forbidden or over budget, report it and use interval mode.

See [self-sync](architecture/collection.md#self-sync), [WSL](architecture/collection.md#wsl) and [process replacement](architecture/collection.md#subprocess-lifecycle) for sources outside ordinary host watching.

## Limits collector

`src/shared/usage/deviceRuntime.js` separates usage from limits. `LimitsRuntime` owns scheduling, bounded concurrency, per-provider latest-wins lanes, deadlines, backoff and last-good/last-attempt retention. Credential changes refresh only the affected lane, without restarting usage; provider exceptions are documented in their notes.

Read [refresh and retention](architecture/limits.md#refresh-and-retention) for account-scoped failures and [balance quotas](architecture/limits.md#balance-quotas) for money display. [Desktop quota history](limits-history.md) records successful displayed readings locally. Hovering must never probe a provider.

## Settings and credentials

- **Configuration.** `loadDotEnv()` never overrides existing process variables. Node entry points load the root `.env`, Electron only when unpackaged, and Worker uses deployment bindings. CLI flags take precedence over environment variables. Only the agent also reads per-user `agent-config.json` before built-in defaults. A saved secret belongs to its exact Hub base URL. Setup and diagnostics never start the collector or prepare the engine. [`.env.example`](../.env.example) is the operator contract.
- **Storage.** Widget preferences/account metadata live in `userData/settings.json`; raw GUI credentials live in `userData/credentials.json`. The store is plaintext with POSIX `0600` or Windows userData ACLs, not protection from same-user processes. Saved Codex and Antigravity CLI accounts are the exception: each keeps a private CLI home under `userData`, because the CLI renews its own login file there. Agent and standalone Hub never read it.
- **Redaction.** Renderer settings are default-deny; raw credentials cross only through an explicit allowlist. Connection summaries expose the host, not URL credentials/path/query/fragment. Provider credentials and private cleanup contexts remain in main.
- **Registration.** Fixed credentials declare `storePath` in provider `account.js`; `CREDENTIAL_SETTING_PATHS`, refresh scope and renderer projection derive from it. Dynamic accounts use nested paths in the same store, never provider-specific stores. The leaderboard upload key is not a setting: only its own accessors in `credentialStore.js` read or write it. Migration verifies the new store before stripping the source; corrupt, unsupported or symlinked stores must not become empty replacements.
- **Account slots.** Providers opting into slots allow 21 saved slots, with discovered and environment rows additional. See [identity and migration](architecture/limits.md#account-storage) and [desktop account owners](desktop-account-owners.md) before changing persistence.
- **Saved Hubs.** [Profile switches](architecture/desktop.md#saved-hubs-and-device-controls) change both credential and device ownership.
- **Transport.** Probes and collection share the [injected transport](architecture/limits.md#outbound-transport). Document provider exceptions in the [provider notes](providers/README.md).

## Session relationships

`client:sessionId` remains the accounting key. Verified `t3ThreadId` and Codex `nativeSessionId` may join runs for presentation without replacing it. `parentSessionId` and optional `parentClient` are one atomic link; absent `parentClient` means the child's client. Normalization, archives and sync retain verified identities and reject conflicting device evidence. Missing parents never create usage.

T3 can delegate a task to another device, whose store then holds only the parent's thread ID. That device publishes it as `t3ParentThreadId`, one fact with its own `t3ThreadId`, and viewers resolve it against the visible `t3ThreadId` rows. The parent's device cannot supply the link instead, because it never learns the child's native session. Environment IDs and titles from that record stay local, and handoffs are not delegation. A subagent group belongs to the device of its main conversation; Live Flow draws device routes only for work started there. A device that has only helped is named beside its subagents, and takes a free place in the device column without a route.

Native links precede T3 evidence. The [relationship reader](../src/shared/t3/sessionMetadata.js) verifies provider, thread and execution-root ownership; the [identity bindings](../src/shared/t3/sessionIdentity.js) normalize supported UUIDs but match opaque ACP IDs exactly. Human forks, weak identities, conflicts and unknown/incompatible executables remain unbound. Relationships read no conversation content and do not broaden title consent. A parent derived from T3 carries its provenance across refreshes. A complete lookup can update or remove that parent while preserving native links and choosing a parent run present in the period when possible. Older anchors without provenance are refreshed by the next full scan.

Metadata upgrades preserve counters and `fullScanAt`, persisting identities and links before advancing their version. Transient reads apply no partial relationship facts and leave upgrades retryable; corrupt/unsupported stores wait for full scans rather than repeatedly upgrading history.

Sessions, Home and Edge Dock group the complete member set before applying display caps. Count each accounting member once and distinct delegated conversations separately; derive activity/token availability from all members. Grouped calls, cache-hit percentages and generation speed use all accounting members; context and prompt-cache estimates remain specific to the latest main member. Recheck activity at the current clock, including expired-lease transcript fallback; never cache groups across pushes or expiry. Cycles/conflicting parents retain all members with distinct group identities. Provider-specific grouping and visibility rules stay in their notes and renderer tests.

## Session title display

`sessionTitlesEnabled` defaults on and affects Electron presentation only. `src/electron/sessionTitleDisplay.js` hides titles from snapshots, all-time pulls and detail headings without changing collection, metadata caches or local archives. Sync consent is independent, defaults off, and requires the [shared sync protocol](#shared-sync-content).

## Desktop surfaces

- [Renderer lifetime](architecture/desktop.md#renderer-lifetime), [Windows materials](architecture/desktop.md#windows-document-windows), [Edge Dock](architecture/desktop.md#edge-dock-displays) and [Notch](architecture/desktop.md#notch-presentation).
- [Source switches](architecture/desktop.md#widget-mode-switching), [live activity](architecture/desktop.md#live-activity), [publication](architecture/desktop.md#publication) and [detail reads](architecture/desktop.md#snapshot-identity).
- [Plugin boundaries](architecture/desktop.md#desktop-plugins), [tooltips](architecture/desktop.md#native-tooltips), [controls](architecture/desktop.md#controls) and [platform-specific copy](architecture/desktop.md#platform-specific-copy).

## Data flow contract

Settings keys, environment variables, CLI flags, endpoints and wire fields have external consumers. Plan migrations for incompatible changes. [Hub sync](architecture/hub-sync.md) describes ownership and ordering. [API](API.md) defines fields, endpoints and compatibility.

## Shared subscriptions

Each backend owns one [subscription list](architecture/hub-sync.md#shared-subscriptions). In the Worker, attach subscription and settings revisions only to authenticated responses. Keep both out of public stats.

## Shared sync content

Keep title display, title sharing and settings sync independent. [Consent and revocation](architecture/hub-sync.md#shared-sync-content) apply across restarts and destination changes.
