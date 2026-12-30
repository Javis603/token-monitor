---
summary: "Antigravity provider notes: token/session tracking, CLI and RPC quota probing, standalone OAuth, identity, and aggregation."
ids: [antigravity]
read_when:
  - Adding or changing Antigravity token or session tracking
  - Changing Antigravity CLI, local RPC, or standalone OAuth quota collection
  - Debugging duplicate Antigravity accounts or cross-device aggregation
  - Changing Antigravity credentials, artifact discovery, or endpoint fallbacks
---

# Antigravity provider

- [Usage roots and self-sync](#source-roots-and-self-sync) · [watching](#watch-behavior) · [session metadata](#session-titles-projects-and-turn-state) · [T3 activity](#live-activity-in-t3-code) · [context](#context-window-in-standalone-cli)
- [Quota source order](#source-order) · [RPC](#local-rpc) · [OAuth](#standalone-oauth) · [account identity](#identity-and-aggregation) · [verification](#verification-checklist)

An OAuth account is not a token-history source. Likewise, finding local Antigravity sessions does not identify the Google account that owns a quota row.

## Token and session activity

`src/shared/collector.js` owns the `tokscale` usage scans. Antigravity follows the same today/month/all-time usage pipeline as the other tracked clients.

### Source roots and self-sync

Token Monitor recognizes these native Antigravity roots under `~/.gemini/`:

- `antigravity`
- `antigravity-ide`
- `antigravity-backup`

When Antigravity tracking is enabled and at least one native root exists, `maybeSyncAntigravity()` in `src/shared/providers/antigravity/selfSync.js` runs `tokscale antigravity sync` before the relevant scan. It is built once by the collector, which injects the process-wide self-sync throttle and the tokscale command resolver rather than letting this module create either. `tokscale` writes the normalized cache under its configured `antigravity-cache` directory.

The widget publishes its first local usage scan from the existing cache before a due startup sync. The normal source catch-up queue then syncs Antigravity and runs a complete collection to pick up newly imported historical usage. Source changes after startup still use targeted Today scans. Explicit refreshes and one-shot collection still await the sync before scanning.

The default `--budget-ms 25000` leaves five seconds before the 30-second subprocess timeout for Tokscale to checkpoint the manifest and exit. A clean budget stop can leave sessions for a later pass. Concurrent refreshes share the active sync. Source changes during a sync stay queued, with the source interval or failure backoff measured from completion. A failed startup import alone does not schedule recurring retries. The next successful import still reconciles all periods.

The normalized client id is `antigravity`. The tokscale aliases `antigravity-cli` and `antigravity-extension` must continue to normalize and filter back to that parent id so targeted scans do not clear one partition and write another.

The parse-local CLI source lives under `${GEMINI_CLI_HOME || ~/.gemini}/antigravity-cli/conversations`. Tokscale reads stable, IDE, and Insiders extension databases from `antigravity/conversations`, `antigravity-ide/conversations`, and `antigravity-insiders/conversations` under `~/.gemini` and any distinct `GEMINI_CLI_HOME`. Explicit `--home` scans ignore the host override. The extra directories trigger local scans independently of desktop sync.

Token Monitor also discovers Antigravity ACP conversation directories from standalone Antigravity ACP, T3 Code, and Orca. Standalone ACP stores them at `${GEMINI_CLI_HOME || ~/.gemini}/antigravity-acp/conversations`. T3 Code stores them at `~/.t3/userdata/providers/antigravity/<profile-id>/antigravity-acp/conversations` (or under the configured `T3CODE_HOME`). Orca stores them at `agy-sessions/<profile-id>/conversations` and `antigravity-chat/<profile-id>/conversations` under `~/Library/Application Support/orca` on macOS, `%APPDATA%\orca` on Windows, and `${XDG_CONFIG_HOME:-$HOME/.config}/orca` on Linux. All three conventional home layouts are scanned on every platform. An absolute `ORCA_USER_DATA_PATH` adds a custom Orca root. Tokscale discovers these ACP roots directly, including paths with commas. Explicit `--home` scans ignore the host overrides. On Windows with a redirected `HOME`, Token Monitor also watches the original user profile and forwards profile-only ACP directories through the extra-directory option, which cannot encode commas or line breaks. When Orca copies a CLI conversation, matching history counts once and new turns in either copy still count.

With Antigravity tracking enabled, these directories are read by the CLI scanner and watched for updates. Live collection picks up new slots created under an existing Orca data directory. Overlaps with manual Antigravity scan paths are read only once by the CLI scanner. Settings → Tools → Antigravity shows the directories in an expandable Auto-discovered row when any are present. The Source counter excludes them.

Normal scans include both database identities. A custom Antigravity root is passed only to `antigravity` and `antigravity-cli`: the CLI and extension use the same `*.db` parser, so passing one custom directory to both would count rows without response IDs twice. When a persisted custom root is inside the built-in extension directory — the pre-upgrade workaround for reading it — the `antigravity-cli` leg is dropped for that root so its files are not parsed a second time. A custom root that contains the extension directory keeps the leg because it may hold databases outside it; the shared subtree can still count rows without response IDs twice until Tokscale dedupes on canonical file paths.

### Watch behavior

The native roots are watched so that a change there triggers an Antigravity-targeted refresh. Read-only SQLite scans can rewrite `*.db-shm` wal-indexes and create and remove empty `*.db-wal` sidecars for quiescent conversations. The collector ignores SHM events and empty WAL additions and changes. It also ignores removal of a conversation WAL last observed at 0 bytes. Database writes, non-empty WAL changes and WAL removals without a prior empty observation still trigger a refresh. Runtime and summary-mirror files such as `agyhub_summaries_proto.pb` stay ignored. Summary updates use `conversation_summaries.db(-wal)` without requesting RPC self-sync.

For a conversation with neither usable database rows nor synced usage, Tokscale falls back to `brain/<id>/.system_generated/logs/transcript.jsonl`. Those transcripts are not watched, so their usage updates on the next full scan and carries no project.

The generated `antigravity-cache` directory is deliberately not watched. Token Monitor's own sync writes it, so watching it would create a refresh loop.

### Session titles, projects and turn state

Local Antigravity rows can open Session Details. The reader opens the selected conversation database read-only under the standalone CLI, Desktop, IDE, a discovered ACP profile, or an additional Antigravity scan directory. Windows can also open databases in scoped WSL homes. The details show prompts, model replies and per-generation token usage when the database can match the reply to its usage record. Cost uses the same proportional estimate as other file-based providers. Rows whose local database is unavailable show the standard transcript-unavailable message.

Antigravity session entries are joined against the local `conversation_summaries.db` SQLite database located under the Antigravity configuration roots (`~/.gemini/antigravity`, or paths specified via `ANTIGRAVITY_HOME`/`ANTIGRAVITY_DATA_DIR`), the CLI root beside its `conversations` directory, and each discovered ACP profile root beside its `conversations` directory. The CLI root follows the collector's existing `GEMINI_CLI_HOME` path policy, ACP profile overrides are ignored for WSL lookups, and the Stable and Insiders extension catalogs also follow `GEMINI_CLI_HOME` for host scans.

For each conversation ID:

- The title is resolved from the `title` column (falling back to `preview` when the title is empty, and falling back to `agent_name` when both are empty). Titles are trimmed and limited to 96 code points.
- Subagent relationships are resolved from `parent_conversation_id` when present, populating `parentSessionId` on the session row. This enables grouping of child subagent conversations under their parent in the Sessions and Edge Dock views.
- A missing project association is resolved from `workspace_uris` (file URLs); later summary changes refresh or clear that association across today/month/all-time and the persisted anchor. Provenance is per period: a native historical project remains authoritative even when Today receives the same project ID from the summary. WSL workspace URLs are decoded as POSIX paths even though the reader runs on Windows.
- Desktop, CLI and discovered ACP stores can report the current turn through their conversation status. A running turn reopens an existing usage row, and a fully idle conversation with a recorded user prompt marks the turn as ended. For a subagent, the reader uses its catalog modification time to choose the newest available status across copies, falling back to the prompt time when the modification time is unavailable. The prompt timestamp can advance activity before the next token update. A rename can change `last_modified_time`, so that field never advances activity. Older schemas, backup stores and unavailable statuses use the existing activity estimate. For retained sessions outside Today, an unreadable catalog can reuse a recent subagent status already confirmed for the same usage anchor without advancing activity.
- Desktop side questions (`/btw`) record usage and their own `conversations/<id>.db` but no summary row. When `conversation_parents` links one to a parent summary row, the reader resolves its title from the parent's `raw_summary` annotation (`side_question_titles`) and inherits the parent's `workspace_uris`. It leaves `parentSessionId` unset so side questions stay standalone (like human forks) instead of grouping under the parent as subagents. A missing parent summary is treated as a miss in that store. For a Today session without a direct summary row and with activity inside the running window, the reader checks the newest step of every copy of that database in the fixed source roots. The turn ends only when each copy ends with a completed planner response (`step_type` 15, `status` 3); an unfinished step in any copy revokes an earlier completion. An unreadable copy gives no reading and leaves the activity estimate in charge. Readings are cached per database/WAL fingerprint, and configured recursive scan roots are not searched.

The reader opens the database read-only, queries only requested session IDs, and caches source rows and misses per database/WAL fingerprint. A changed fingerprint revalidates each requested row while preserving its last successful value on transient failures, including a temporarily missing or unstatable database; failed rows remain eligible for retry. Successfully clearing both title and preview, or confirming that a row is missing, removes only that catalog override, including on the first lookup after restart. Check all candidate stores before treating a missing row as deletion; an unreadable candidate is not proof of absence. Prefer usable titles over empty rows and fresh reads over stale rows. When only stale rows remain, retain the last selected source until an earlier candidate can be successfully revalidated. Each store's confirmed misses discard its old rows, even when the file becomes unavailable, without shadowing another store. The existing anchor also records the summary title source, so its temporary disappearance after restart cannot be mistaken for deletion in an unrelated store. Catalog title provenance uses the existing local metadata and anchor ledger, so watch renames and removals survive later read misses and restarts without changing usage baselines. Project identities are derived on each lookup so changing the Projects setting does not require a database write. WSL lookups ignore all host environment overrides, including `GEMINI_CLI_HOME`.

For T3 Code Antigravity ACP, a strong native conversation reference in T3's V2 database lets the T3 thread title take precedence. The native catalog supplies the title when T3 has no usable title. Verified T3 thread IDs group runs of the same conversation, and verified T3 delegation links group subagents under their parent. Native parent links take precedence and each Antigravity conversation keeps its own accounting identity. T3 metadata is refreshed during usage collection. A confirmed ownership conflict revokes the T3 thread and delegation links while retaining any native parent link.

The database and its WAL are watched, including under the environment overrides and the resolved CLI root. Metadata reads, discovery and watch policies share the collector's environment and configured home; the top-level environment takes precedence over an environment injected through metadata dependencies. Summary-only directories admit those exact files and attribute events to them rather than to the whole parent; unrelated runtime files and the reader's SHM writes do not trigger collection. In Live mode, summary-only events reuse the last compatible Today scan. Background writes that leave session metadata unchanged do not publish an update. Conversation usage writes still trigger a scan and retain their source-sync behavior, including when they coincide with summary edits. Watch ticks refresh sessions present in today; month/all-time-only titles refresh on the next full scan.

### Live activity in T3 Code

Token Monitor matches the Antigravity ACP conversation ID to T3 Code's active run. The activity watcher follows T3's state database and validates the owning server process before renewing the running observation. This keeps a quiet run visible beyond the usage-based timeout. Before the first tokens arrive, a verified running session appears locally in Sessions, Home and Edge Dock. Its usage row takes over as soon as tokens are recorded. Completion or loss of verified live evidence removes the temporary row and returns existing usage rows to the shared idle or turn-based display rules. Desktop and standalone CLI use the catalog's turn readings.

For a recent ACP usage row, Context Window uses the occupied tokens and model capacity reported by ACP and saved by T3 Code for that native conversation. Resumed or historical runs with a different native ID do not inherit the current conversation's reading. The automatic compaction threshold in Antigravity's own database is separate from the model capacity.

### Context Window in standalone CLI

The interactive CLI can share its Context Window through its [status-line command](https://antigravity.google/docs/cli/statusline/). Set the following in Antigravity CLI settings, using the absolute path to the script in a Token Monitor checkout and a Node.js 22.22+ executable available to the CLI. `stack_with_default` preserves the built-in status line.

```json
{
  "statusLine": {
    "type": "command",
    "command": "node --disable-warning=ExperimentalWarning \"/absolute/path/to/Token Monitor/src/shared/providers/antigravity/cliContext.js\"",
    "stack_with_default": true
  }
}
```

If you use a custom status line, have that script pass the same stdin JSON to `cliContext.js` while continuing to render its usual output. The hook stores only the conversation ID, the window capacity, occupancy derived from the CLI's reported percentage, and the observation time. The token count can differ by rounding. Context appears on recent usage rows and follows their existing visibility rules.

### Boundary with quota collection

Token/session totals are machine-local activity. They are not deduplicated by Google email and do not use the standalone OAuth credentials described below. Changes to quota identity or account aggregation must not alter usage attribution.

## Limits and quota

Antigravity quota collection starts in `fetchAntigravityLimits()` in `src/shared/limits/collector.js`. It supports three sources:

1. the installed Antigravity CLI’s quota report (`agy usage --json` on 1.5.22 and newer, print-mode `/usage` on earlier supported versions);
2. local RPC from a running Antigravity app, CLI, or IDE process;
3. standalone OAuth for GUI-managed Google accounts, which continues working while Antigravity is closed.

### Source order

Settings → AI Tool Limits → Antigravity → Connection controls which sources this device queries.

- **CLI only** (default) reads the current CLI login and, on desktop, the other saved CLI sign-ins. Linked OAuth accounts do not participate.
- **Auto** tries the signed-in `agy` CLI first when there are no enabled managed accounts, then falls back to local RPC. With enabled managed accounts, it uses local RPC (which may be anonymous) and OAuth readings concurrently, keeping identified accounts separate when identity is available.
- **Linked accounts only** refreshes enabled OAuth accounts.

The CLI version probe has a 3-second timeout. The quota command has 20 seconds to allow for CLI startup and sign-in checks. The CLI quota report omits identity. On builds advertising the status flag, Token Monitor runs one `agy login --status` alongside the quota command. Changing accounts externally during a refresh can misattribute that sample because the commands run independently. If the status check fails or cannot identify a personal Google account, the quota stays device-scoped. When no permitted source returns fresh CLI quota and no fallback succeeds, the last CLI quota stays visible as unavailable while CLI readings are enabled.

Local RPC probes try the running sources in this order. A desktop installation can supply quota on its own.

1. app
2. CLI
3. IDE

In **Auto** with enabled managed accounts, a successful local RPC snapshot with a trusted email replaces the remote result for the matching account. When both sources return grouped windows for that account, groups present only in OAuth (such as `Gemini 4 Argon` when the local language server predates Hub 2.16.0) are retained alongside the live local groups.

When linked-account collection is enabled, an account-scoped manual refresh fetches only the requested OAuth account. Under **Settings → AI Tool Limits → Antigravity → Connection**, **CLI only** is the default (including after upgrading from settings without `antigravityQuotaSource`), so undocumented local RPC and internal OAuth endpoints stay opt-in until explicitly confirmed in Settings, and adding standalone OAuth accounts is available only after switching to **Auto** or **Linked accounts only**. Switching to **Linked accounts only** stops both local quota readers on this device and removes their cached quota rows while saved OAuth accounts continue to refresh according to their enabled state; switching to **CLI only** pauses local OAuth and RPC polling on this device.

### Switching the CLI account

Open **Settings → AI Tool Limits → Antigravity** to see the current personal Google sign-in. When a saved account is readable, the panel checks the CLI’s native credential store or token file on opening and when the window regains focus. If saved sign-ins exist but the system’s secure storage is unavailable, Settings shows a storage error and cannot identify the active login. If the saved list is empty or secure storage is available but no individual entry decrypts, Token Monitor can use `agy login --status` instead. This can require an online check, including after you remove the last saved account.

In **CLI only**, choose **Add account** and complete Google sign-in in your browser. Token Monitor runs `agy login` in a temporary home with file storage forced. The CLI handles the browser callback. Token Monitor saves the new sign-in automatically and removes the temporary home. Adding another account leaves the live CLI unchanged until you choose **Switch**. When you sign in again to the active account, Token Monitor waits for its running live CLI quota and login-status commands to finish, then rechecks the active account before replacing its login. In **Auto** and **Linked accounts only**, **Add account** still adds a standalone OAuth account. If both sign-ins share an email, they appear on one row. On that shared row, **Remove** targets the saved CLI copy in **CLI only** and the linked OAuth account in the other modes. A separate saved CLI row remains removable in any mode. When only the linked account is saved, **CLI only** offers no **Remove** on the shared row.

In **CLI only**, Token Monitor checks the live login once and runs `agy usage --json` (1.5.22 or newer) for each other saved account in a separate temporary home. Up to three accounts run at once. Each refresh shares CLI version and login-help checks across batches. After an abrupt exit, the next launch attempts to remove leftover login and quota homes for this app profile.

If the live store is unreadable, Token Monitor checks other saved profiles only when the CLI returns usable quota with an email. A successful `agy login --status` alone is insufficient if the usage query fails. Skipping isolated checks avoids renewing the same login twice. Previous readings remain visible as unavailable. Any anonymous live reading belongs to this device only. A confirmed logout allows all saved profiles to refresh. If the saved list cannot be decrypted, the live CLI can still supply quota.

Each isolated check verifies the expected email before usage and checks the credential file again afterward. If usage fails or the refresh is cancelled, Token Monitor can still save a renewal already written to the temporary home. The email must match and the original saved copy must still be current. If encryption or storage fails before the new copy takes effect, Token Monitor retries the save once without repeating the quota query. It does not retain the temporary login for recovery. If storage stays unavailable or the app exits before saving and the old login expires, sign in again.

In **CLI only** and **Auto**, when a CLI check renews a saved live login, Token Monitor checks the native credential again and updates the encrypted copy only if the account and storage slot still match and the saved copy has not changed. A failed save leaves the native login and any usable quota intact, but the saved copy may be out of date.

In a multi-account Limits group, ✓ indicates the local CLI login when saved sign-ins are available. Hover or focus another saved account to switch. Linked or remote quota alone does not grant a switch target.

On Linux, Token Monitor writes to the Secret Service collection it checked before replacing the login. On CLI versions with unified sessions, the session marker selects the unified credential instead of the legacy one. Both switching and renewing the active login check the selected slot before writing and verify the slot, email and token pair afterward. Avoid signing in or out through `agy` during either operation. Another process can change the login between the last check and the write, and Token Monitor can overwrite that change.

**Switch** immediately pauses new CLI checks and prevents earlier refreshes from starting more batches. It lets isolated checks finish saving renewals, then cancels running live commands and waits for them to exit. If the live account or credential slot changed during that wait, switching stops. Token Monitor backs up the departing login, writes the selected login and checks the stored identity. Refusal before the write leaves the cached readings intact. Reopen existing CLI sessions to use the new account.

If switching or renewing reports an error, check the active account again. A write can take effect before the system reports a disk sync or verification failure. If the live login changed but saving its encrypted copy failed, sign in again after storage recovers.

Saved sign-ins use Electron’s asynchronous safe storage in the local credential store. On Linux, Token Monitor only saves credentials encrypted through Secret Service or Secret Portal. If a sign-in cannot be decrypted, Settings warns the user and preserves its ciphertext. While records are unreadable, the store keeps hashed IDs of removed accounts so older copies cannot restore them when unlocked. Other sign-ins remain usable.

Removing a saved copy leaves the active CLI login intact. In **CLI only**, Token Monitor clears the removed account’s cached CLI quota unless it can confirm that the account is active. If the live identity is unavailable, its quota can reappear on a successful refresh. If adding or removing a sign-in changes the saved list before a disk sync error, Limits refreshes from the updated list even though Settings reports the error. After the first save, CLI-only refreshes reconcile the latest saved list with the live login even when the last saved copy has been removed.

When the CLI supplies quota (**CLI only**, or **Auto** without enabled linked accounts), replacing the login triggers a fresh quota check. **CLI only** keeps identified readings as unavailable if the next refresh fails. A switch discards anonymous device readings. Switching leaves linked-account refreshes alone.

### Local RPC

The probe discovers the running process and connects to its loopback RPC service. For Antigravity desktop builds that advertise a host bridge token on stdin, it reads the RPC port and credential from the matching PID’s `~/.gemini/antigravity/daemon/hub_*.json` descriptor and verifies that the process owns the listener and the connected socket before sending the credential. Older builds provide the RPC credential on the process command line.

Local quota comes from the grouped quota summary. If a source cannot provide a usable summary, the probe tries the next local source until its deadline. When all sources fail, the limits runtime applies its last-good policy. An authentication rejection can clear a cached reading if the current runtime has already associated that process and credential with the reading. Ambiguous failures keep the previous reading. User status supplies account identity and plan information after a successful quota lookup.

Identity lookup may fail while quota lookup succeeds. Such a row is valid but anonymous; it must remain device-scoped during hub aggregation. Do not give anonymous RPC rows a cross-device-stable fallback key, because two unrelated Google accounts could otherwise collapse into one row. An anonymous local row also cannot be safely matched to a managed OAuth account, so both rows may be visible until local identity becomes available.

In **Auto** mode, the Subscriptions account picker can select the last local RPC sign-in after a restart, including while the language server is closed or its quota reading has no account email. The desktop remembers the email on this device, combines it with matching linked accounts, and updates it when a different local sign-in is confirmed. Remembering the email does not publish a quota reading to Limits or the Hub. A subscription with a saved account identity keeps that identity if the account is unavailable and can be rebound explicitly in the editor.

### Standalone OAuth

The Electron main process owns the browser OAuth flow:

- the callback server binds only to `127.0.0.1` on an ephemeral port;
- `state` is a 32-byte random value;
- authorization-code exchange uses PKCE with `S256`;
- a callback with the wrong state is rejected without cancelling the valid pending flow;
- access and refresh tokens remain in the main-process credential store;
- the renderer receives account metadata only.

OAuth client discovery prefers explicit environment overrides, then supported installed artifacts, and finally the bundled official Antigravity Hub desktop client pair. Installed-artifact discovery is an optional compatibility source, not a requirement for standalone login. The bundled fallback is what keeps the flow available across supported desktop platforms.

The OAuth scopes intentionally cover Cloud Code quota access plus Google profile/email identity. Account identity currently uses the normalized email returned by Google userinfo rather than OpenID `sub`; keep the user-info request and identity derivation aligned if the scopes change.

Remote quota collection uses the Cloud Code bootstrap, onboarding, grouped quota-summary, available-models, and legacy quota endpoints. Grouped quota-summary requests prefer `daily-cloudcode-pa.googleapis.com`, matching the CLI's service: production can return a different Gemini quota window for the same credential and project, even when both requests succeed. Production remains a compatibility fallback when daily returns no usable windows or a non-terminal error; authentication, account-verification and rate-limit errors stop the attempt. Available-model discovery retains production, daily, and sandbox endpoint fallbacks. The legacy quota request is also used to verify suspicious all-100-percent available-model responses.

A generic `403 PERMISSION_DENIED` may mean that one quota endpoint is unavailable and must continue through the existing fallbacks. Only a 403 that explicitly asks the user to verify the account at `accounts.google.com` becomes `actionRequired: accountVerification`; the UI then directs the user to open Antigravity, complete verification, and refresh. Never forward the provider-supplied verification URL because it may contain account-specific parameters.

### Quota mapping

Grouped quota responses map into the normalized limits windows used by every provider. Preserve the distinction between:

- Gemini windows;
- Claude/GPT shared windows;
- Gemini 4 Argon windows;
- five-hour windows;
- weekly windows.

Standalone OAuth can still produce legacy model pools when grouped quota is unavailable. These rows and rows synced from older devices keep the fallback layout. A legacy pool without a finite remaining fraction keeps its reset information in the normalized record, and the renderer hides the row across the Limits page, Edge Dock, Home, Notch compact windows, and usage checklist. A real zero stays visible as exhausted.

On the Limits page, Edge Dock and Home, a five-hour bucket that Antigravity reports as blocked by an exhausted weekly quota shows zero remaining, whether or not the bucket also carries a reset time; each bucket displays its own reset countdown when supplied. Other disabled buckets remain visible without a meter.

The Limits page and Edge Dock show Gemini, Claude/GPT, and Gemini 4 Argon in their existing order, followed by new groups in service order. New groups use the service's display name and show whichever five-hour or weekly buckets the summary supplies. Names that need shortening or sanitization use a stable suffix so RPC and OAuth agree on the group within the Hub label limit. Other periods are skipped. A weekly-only Argon allowance spans the full row.

In Edge Dock settings, the Antigravity quota picker can follow a whole model group or a specific window. A group pin uses the five-hour reading when available, falls back to the weekly reading, and shows zero when either window is exhausted. The rail compares the selected group's readings across visible accounts. If the group temporarily has no usable reading, the selection is kept and the rail shows a placeholder.

### Identity and aggregation

Managed OAuth accounts use a normalized Google email to derive their stable `accountKey`. Identified CLI and RPC readings use the same key. Returning to an account resumes its quota history. Synced readings retain the email even on a [loopback Node Hub without a secret](../API.md#authentication), so changing the Hub authentication setting does not split account history. Earlier anonymous history remains separate.

The anonymous CLI reading uses a hash of the reporting device ID as its account key. Names and order use that key, and changing the signed-in Google account on the device keeps the same CLI row. Refreshes read the currently signed-in CLI.

The CLI usage report has no plan name. In **Settings → AI Tool Limits → Antigravity**, choose **Edit plan label** in the CLI row's menu to give it a display name for the plan. Clear the field to remove the label. In the synced Limits view, the latest non-stale OAuth or RPC plan for the same account takes precedence even when the CLI supplies the quota. Identified accounts use only their own manual label when no fresh plan is available. Existing device labels remain available for unidentified CLI readings. After upgrading, set a label for each identified account that needs one. Update the Hub or Worker and all connected desktops before saving a label. Older desktops that receive the shared setting with a plan label cannot sync account names or order.

Anonymous local RPC readings are scoped to their source device, even when their fallback account hashes match. A `Not signed in` status without an account key or any quota windows is shared across devices and appears as a single row in Limits.

When changing these rules, keep Node and Worker aggregation in sync:

1. Edit `aggregateKey()` in [Antigravity's shared aggregation policy](../../src/shared/providers/antigravity/corePolicy.js).
2. Run `npm run update:hub-build` to update the build marker and regenerate the Worker copy.
3. Cover same-account deduplication, anonymous cross-device separation, and consolidated sign-in statuses.

## Settings and credentials

GUI-managed accounts use shared account-slot persistence while the Antigravity owner retains OAuth and renewal. Existing records migrate with stable IDs after destination readback; disabled and incomplete records are preserved, and overflow remains available through the legacy owner. `antigravityManagedAccounts` in renderer settings is a safe metadata projection; raw tokens never enter renderer-visible settings.

Settings persistence failures must leave account metadata unchanged. `saveSettings()` owns the in-memory settings rollback, while Antigravity account handlers compensate any dynamic credential write performed before that transaction. Credential writes and metadata writes form one user-visible operation even though they use separate files.

Managed account metadata must still reach the collector when its credential is missing or unreadable. The collector turns that account into an actionable unauthorized row so the UI can ask the user to sign in again; silently filtering it out would leave Settings claiming that the account is linked while quota collection behaves as though it does not exist.

The headless agent and standalone hub do not read the widget credential store. They can receive already-normalized limits through the normal device record, but they do not inherit the widget's managed OAuth accounts.

## Platform behavior

The bundled OAuth client and loopback browser flow are platform-independent. Environment overrides are also platform-independent. Installed-artifact discovery is only an optional source and may have platform-specific paths.

Local RPC availability depends on a compatible Antigravity process and discoverable loopback endpoint on that machine. Standalone OAuth is the path that allows quota refresh while all Antigravity processes are closed.

Token/session tracking remains dependent on local source data. OAuth does not make local token history available when the underlying Antigravity data is absent.

## Verification checklist

For provider changes, cover the affected paths rather than treating one successful OAuth login as complete validation:

- native root and parse-local token discovery;
- targeted watch refresh without a cache feedback loop;
- local RPC with and without account identity;
- app-closed standalone OAuth refresh;
- access-token refresh and persistence;
- matching RPC/OAuth account replacement;
- multiple managed accounts;
- anonymous RPC separation across devices;
- Node/Worker aggregation parity;
- settings persistence rollback;
- platform-specific artifact discovery when changed.

Run focused tests while iterating, then finish with `npm run sync:worker` when shared Worker files changed, `npm run verify`, and `git diff --check`.
