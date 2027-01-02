# Hub and sync

[HTTP API](../API.md) defines request fields, omission and clearing rules. [Desktop source switching](desktop.md#widget-mode-switching) covers generation changes and iCloud deletion.

- [Device updates](#device-updates) · [Upload deltas](#upload-deltas) · [Fixed ranges](#fixed-ranges-and-projects) · [Streaming](#streaming)
- [Subscriptions](#shared-subscriptions) · [Settings](#settings-reconciliation) · [Account presentation](#automatic-account-presentation) · [Title admission](#title-admission) · [Atomicity](#hub-atomicity)

## Storage and shutdown

**Node Hub persistence.** Desktop Host runs the Node Hub and its single SQLite writer in a dedicated worker thread. Local uploads and reads use worker messages without loopback HTTP. Keep admission checks, mutations and commits together in that worker. Standalone uses the same Hub directly. Both default to SQLite WAL with synchronous FULL commits. The store tracks published records by reference, so replace changed records rather than mutating published objects. A change to a session must not rewrite other sessions, devices or historical range pages. Keep page ordering and revision metadata consistent with their detail rows in the same transaction.

Explicit JSON files retain atomic replacement. Opt-in batching uses a fixed first-upload deadline without delaying API/SSE updates. Device deletion, subscriptions, shared settings/title policies and startup title cleanup persist immediately. Failed immediate writes roll back the candidate; failed batches retain pending data for retry. See [configuration](../configuration.md) for migration, rollback and batching tradeoffs.

**Node Hub shutdown.** `stop()` closes HTTP/direct-ingest admission before ending response-owned SSE streams, flushes before draining admitted HTTP bodies, and flushes again afterward. Force-close lingering connections after the drain timer; event-loop load can delay timers, so they are not hard bounds. Concurrent stops share completion; final-save failures reject without discarding pending data. Clear batch timers on stop and re-arm retained data on successful restart. Standalone signal handlers use this lifecycle and report failures. The [API reference](../API.md) defines client-visible shutdown behavior.

**HTTPS Host pairing.** An optional HTTPS address in Host settings selects a same-machine reverse proxy. The embedded Hub listens on loopback with its shared-secret gate and advertises only the configured HTTPS address. The proxy terminates TLS and must support streaming `/api/stats/stream`. A malformed saved address stops Host startup so it cannot expose a plaintext LAN listener. A blank address selects direct LAN hosting.

## Device updates

`DeviceState` combines collected usage, runtime metadata and limits. [Limits-only updates](../API.md#limits-only-updates) preserve usage time. Node and Worker normalize on ingest and aggregate on read without provider credentials.

Never export cold previews or publish incomplete baselines as records. Older anchors keep their own period windows and last-known costs until repriced. Expired windows drop out of aggregation. Before all three periods finish, History is an incomplete read-only archive projection.

`aggregateDevices()` keeps expired devices in stats with `stale: true`. Expiry alone never deletes a device. See [device removal](desktop.md#icloud-identity-and-deletion).

For a shared device ID, headless `notConfigured` reports preserve widget-managed Copilot accounts; widget clear/disable updates remain authoritative.

A device's empty `notConfigured` or `disabled` state does not replace another device's last usable quota in the same provider lane. The retained reading keeps its original timestamp and stale marker. Signing out on the reporting device or deleting its device record removes that device's reading from the aggregate.

The long-running agent, the widget's live HTTP sync and the desktop Hub Host hold quota probe results for a one-second quiet period, capped at three seconds from the first queued update. Usage updates and explicit quota clears go straight to the upload queue with the latest device record and replace any waiting result. A Hub Client widget displays quota results as they arrive; a Hub Host widget shows them when the batch reaches its embedded Hub. Configured upload intervals and one-shot agent runs use their existing schedules.

### Upload deltas

Widget and headless HTTP producers negotiate revisioned upload deltas on full ingest, independently of SSE. `uploadDelta.js` owns bounded ephemeral wire baselines; the client keeps only its last acknowledged payload and opaque token. Reconstruct and ingest inside the existing mutation lane, then acknowledge. Never patch normalized storage directly: normalization, retained limits/history and title-policy checks still belong to the normal ingest boundary. Full/legacy writes, deletion and privacy revocation invalidate affected baselines; restart/eviction or a lost ACK recovers through a current full snapshot. A delta is used only when its envelope is smaller than the full payload.

Legacy Hubs retain the History omission optimization: omit only acknowledged unchanged wire content, with complete History on startup, destination/credential/device changes, stream reconnection, failed uploads and periodic reconciliation at the next publication. Changed History and explicit clears are sent immediately. Live Today remains a separate period; renderer overlays never update uploaded History.

## Fixed ranges and projects

### Publishing

Use [device-local dates](collection.md#fixed-ranges) with Monday as the sync week start. Authenticated clients receive per-device revisions and pull selected detail pages. HTTP producers send changes against the last acknowledged range revision where supported. Bootstrap, recovery and embedded Hub admission use full pages.

When supported, publish 31 local dates together only if they reconstruct the accepted usage. This revision can restore Today and Month detail omitted for size. Restoring full History must preserve compatibility rows. Retain the four fixed ranges for older producers, older Hubs and iCloud.

### Reading

Verify the calendar and published revision before combining devices. Use the local scan captured with displayed stats in Hub Client and iCloud modes. History supplies missing totals and Trends. For Yesterday, Week, Last 7 days and Last 30 days, Edge Dock prefers matching local collector ranges or resolved device ranges in sync mode before falling back to History. Sessions and Projects require exact detail for every contributor through the day of its latest snapshot. If retained History has usage after that day, use History for that device and leave detail unavailable. Accounting queries require the full range. A matching History snapshot with zero tokens and zero cost proves a device contributes nothing. Open transcripts only for local sessions. The Dashboard can show a single device’s verified pages or History independently when another device lacks coverage. Device-only results carry session ownership and per-device periods without a fleet total. Keep aggregate detail unavailable until every contributor is covered.

Warm visible tabs serially. During refresh keep a complete snapshot with its own totals only while source, devices, calendar and settings match.

### iCloud pages

iCloud writes immutable detail pages keyed by content, then a revision-bound index, then the device document. Readers require the published index and every page for the selected range. Sync can deliver files out of order, so pruning retains pages referenced by the current and previous publications and defers page cleanup when the previous index is unavailable. Updated readers also accept the previous layout. Older readers still consume the device record and use History for range totals.

### All-time projects

Oversized all-time project rollups use an independent content revision and bounded pages on Node Hub and Worker. The main report keeps its totals and legacy omission flag. Authenticated stats carry only the readable revision. Desktop pulls the rollup when displaying Projects for Total, applies the normal model presentation, and merges it with inline project data from other devices. Hub records with incomplete retained project attribution still surface the existing incomplete state.

## Streaming

Use the [stream protocol](../API.md#get-apistatsstream) independently of REST and local overlays. Serialize once per fan-out and share encoded chunks across Worker peers.

- v4 patches require an immutable revision baseline. Use full frames for bootstrap, recovery and patches no smaller than a snapshot. On an invalid patch or revision gap, reconnect for a complete snapshot. v3 supports timestamp-only freshness. Older clients receive full stats.
- Bound slow writes, skip blocked heartbeats and recover the latest complete state. Coalesce Worker reads into one active and one pending batch. Explicit mutations, especially privacy revocations, require a full snapshot even when later ingests join the batch.

Worker heartbeats verify storage access before writing, and abort their streams if that check fails. A replaced Durable Object can retain an old streaming response and timer without receiving new ingests; [Cloudflare enforces object uniqueness on storage access](https://developers.cloudflare.com/durable-objects/platform/known-issues/#global-uniqueness). A timer-only heartbeat can otherwise keep an orphaned stream alive indefinitely while its stats stop updating. The liveness check is read-only and does not persist a heartbeat record.

## Shared subscriptions

The account picker retains healthy readings even when a provider cannot supply a stable account key or display identity. Missing identity alone does not imply an unconfigured placeholder; known failed identities and saved bindings remain available independently.

Subscriptions are one list per selected backend, not deduplicated per-device copies: account keys differ across platforms and would double totals. `src/shared/subscriptionDisplay.js` owns presentation; Hub endpoints and iCloud snapshots own persistence.

- Hub writes use the `baseUpdatedAt` the editor opened with, returning `409` on mismatch. A queued write cannot retarget a refreshed base. Client/host local copies are caches; refuse offline writes rather than fork the list.
- The desktop subscription runtime owns the selected list and its disk cache. An unwritten Hub can show an empty list online without erasing its last confirmed offline cache. Both embedded and HTTP reads must supply a valid document. Only clear a pending adoption when the stored list confirms all adopted records after normalization.
- Desktop discovery compares device-owned records with the winning list before replacing them with a Hub cache. This includes a revision notice arriving before startup finishes and a competing first write. Store unmatched records with the cache for the user to review. Only explicit reconciliation can seed an unwritten Hub. A versioned empty list represents a deletion.
- Desktop edits, adoption and discard run through `subscriptions/editor.mts`. A decision belongs to the Hub shown in the notice. Recheck that Hub and its pending records before clearing them after an asynchronous write. The editor consumes the reply or re-reads on rejection. The peer window and Dock also need a refreshed conflict winner because subsequent stats carrying the cached version will not cause another read.
- Authenticated stats/SSE carry `subscriptionsUpdatedAt`; mismatches trigger a reread in the subscription lane, with bounded retry and no periodic polling. An absent stamp means no news. Consecutive notices waiting on the same hub can share a read of the whole list. An explicit operation or the start of a read separates batches, so later edits cannot be swallowed by an older snapshot. Keep `statsWithSubscriptionVersion()` outside Worker `getStats()`, which the public route exposes.
- Version 1 writers would drop plan history, explicit unbinding, custom services and their appearance, and credited top-ups when saving the full list. Hubs accept writes on `PUT /api/v2/subscriptions` and return `426` on the old route. A `404` on the v2 route prompts the user to update the Hub. iCloud subscription snapshots use schema 2 and outrank schema 1 snapshots. Older apps refuse writes when they see an unreadable snapshot. A downgrade can still replace the same writer file if that file is temporarily unavailable.
- iCloud chooses a whole-list winner by schema version, then counter/writer ID, among discovered files; edits must match that discovered revision. Refuse writes on unreadable/invalid files or unresolved newer own publications. This is not cross-Mac atomic CAS: unseen concurrent writes can both succeed, and the losing edit must be reapplied after propagation.
- A stable writer identity survives Device ID changes. Its ledger distinguishes reserved counters from published/in-flight ones and retains exact in-flight candidates for restart recovery; reservation gaps alone must not block writes. Legacy pending counters without candidates fail closed until visible. Local records remain set aside until the discovered winner contains them completely, without promising protection from later remote winners.

## Shared sync content

`src/shared/syncContent.js` defines portable model-alias/custom-pricing groups, integer revisions and title-policy generations. Upload only bounded, allowlisted groups, never `settings.json` wholesale. [The API reference](../API.md#get--put-apisyncsettingskind) defines payloads: malformed input must not become an empty replacement, and never-written `null` differs from an intentional empty value. Pricing preserves unset versus numeric zero across all supported rates.

### Settings reconciliation

Default-off choices are destination-bound. First enable previews the exact remote revision/local fingerprint and requires a local/server choice on conflict; opted-out devices keep local preferences. Editors pin their opening revision and destination through `syncContentBase`; stale or wrong-destination writes fail before local application. Install an adopted revision before the settings push so the renderer sees the pair. Adoption follows ordinary settings paths: pricing updates Tokscale and refreshes usage/history; aliases only regroup presentation. Authenticated revision markers invalidate caches but carry no group content. Worker public stats expose neither private markers nor titles.

### Automatic account presentation

`accountPresentationSync.js` shares labels and order automatically in Client and Host modes through [revisioned settings](../API.md#automatic-account-presentation). Local mode uses only its cache. Keep private destination bindings across restart and switching, independently of optional consent.

- Publish locally authored slot names only for absent keys. Never seed a new Hub from another Hub's cache. Preserve missing names if another initializer wins. Adopt shared labels including explicit blanks without overwriting locally authored input.
- Refresh the settings panels on authenticated revision changes. Refetch and replay edits after conflicts. Journal unacknowledged edits until the Hub supports replay.

### Desktop consent and recovery

`electron/syncContentRuntime.js` owns optional selections independently of title display. CredentialStore binds an opaque random destination ID to the exact URL, credentials, mode and Device ID; renderer/preferences expose only that ID and host. Changed bindings and legacy verifier migration reset consent. Storage failure disables optional sending, preserves settings access and retries recovery.

- Before remote title admission, persist a private cleanup journal plus OFF/pending state. Consent and its committed-admission marker are saved atomically before journal deletion. Restart retries deletion of committed journals without revoking consent; uncommitted admissions remain cleanup obligations.
- OFF synchronously aborts pending uploads before disk/network work. Before replacing connection settings/credentials, durably save the old cleanup context and OFF/pending preferences. Refuse the transition if either write fails; keep the old connection and retry with sending OFF. Preference-only state writes must not depend on a successful secret-store write.
- Restart reconstructs title OFF/pending state for unresolved revocation obligations. Title cleanup alone leaves model alias and pricing selections intact for the same destination. When both admission and prior cleanup support scoped ownership, the current destination can admit titles while cleanup for a different destination remains pending. Legacy or unscoped cleanup keeps admission blocked until acknowledged. The sync panel shows the prompt when cleanup blocks admission. Keep cleanup credentials until remote OFF is acknowledged *and* pending-row removal is durable. Orphan journals are revoked again; missing contexts remain in the cleanup queue. No scheme guarantees durable revocation when all storage writes fail, but the running process must stop sending immediately.

### Title admission

Require independent server permission, sender consent, authenticated capability discovery and an enabled per-device policy with an exact ingest generation. Refresh permission for title-bearing uploads. Receiving OFF revokes sender consent; receiving ON invalidates capabilities without granting or erasing sender consent. Unsupported/failed negotiation sends usage without titles, and agent probes/uploads refuse redirects.

Disabling always advances generation, persists and immediately purges stored titles, including offline records; device deletion keeps a disabled policy tombstone. Server-disabled startup/read cleanup strips titles and invalidates enabled generations so later re-enabling cannot revive old tokens. Each ingest strips previous titles before restoring only this upload's permitted canonical titles. Preview/message/compatibility fields never cross; title consent/generation survive payload reduction and the reduced 413 retry. Exact bounds and negotiation behavior are in the [title-sync API](../API.md#put-apisynctitlesdeviceid).

### Agent ownership

`src/agent/titleSync.js` uses its own `agent-sync-credentials.json`, never the desktop store. Persist the exact revocation binding before admission; disabling or changing a binding moves it durably to cleanup before replacement negotiation. Cleanup runs before collection and on later uploads in bounded, rotating batches. Same-URL/device pending cleanup blocks title admission; unrelated destinations may proceed with authorized titles/usage. Storage corruption, errors or competing writers fail closed for titles, not basic usage. Process claims serialize overlapping launches without discarding the journal. CLI/env consent is a fresh declaration each launch; dry runs do not negotiate or access journals. State migration and uninstall are covered in the [agent guide](../headless-agent.md#title-sync-state-and-migration). Revocation cannot remove exported copies or backups.

### Hub atomicity

Node revision/policy checks and synchronous commits cannot be separated by an await. Cloudflare Worker mutations share a promise lane and Durable Object input gate, with transactions for compound cleanup/deletion. Expected validation/CAS errors leave the gate before being thrown, avoiding a Durable Object reset that drops streams. Interleaved ingest, disable and settings writes must not bypass generation/CAS checks. Policies and shared groups stay outside device records and aggregation.
