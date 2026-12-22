---
summary: "Explicit DeepTutor ledger paths, disjoint reported/estimated usage, and native-parser release dependency."
ids: [deeptutor, deeptutor-estimated]
read_when:
  - Changing DeepTutor discovery, watching or token accounting
---

# DeepTutor

## Identity and ids

`deeptutor` contains provider-reported counts; `deeptutor-estimated` contains DeepTutor estimates. Both are opt-in, fork-only clients, with explicit labels. Selecting both counts each call once. They are distinct from Codex, even when DeepTutor uses its own Codex OAuth connection. These are usage sources, not limits providers.

## Data sources

Set an absolute `TOKEN_MONITOR_DEEPTUTOR_DB_PATH` in the collector process environment, or an absolute `DEEPTUTOR_HOME`; the latter resolves to `data/user/usage.sqlite3`. An explicit invalid path never falls back to another account. DeepTutor defaults to its launch directory, so guessing `~/.deeptutor` or using Token Monitor's cwd is incorrect. Non-admin accounts require an explicit path to their own ledger; there is no account/project enumeration.

The fork parser reads only the [official v1.6.14 `llm_calls` ledger](https://github.com/HKUDS/DeepTutor/blob/6cf793bd868ba5ecbe64722936d4be8fab5a01df/deeptutor/services/llm/usage_ledger.py), read-only. Its fields are `call_id`, `started_at` (Unix seconds), `session_id`, `turn_id`, `source`, and `usage_json`. It does not read credentials, prompts, notebooks or course material. Both partitions come from one SQLite snapshot per scan; selecting only one filters that snapshot. A call replaced with reported counters therefore moves out of the estimated partition rather than being counted twice.

SQLite WAL commits refresh the cache. A missing or inaccessible ledger, invalid schema or over-budget read retains the last complete snapshot and emits a warning. A successfully read empty ledger clears old usage. The parser skips rows with unknown precision, invalid counters, only a total, or a total that disagrees with the sum of prompt and completion counts. If all rows are unusable, the parser treats the scan as a failed read and keeps the last complete snapshot when available.

When a configured ledger read fails, the fork emits one fixed stderr line, `TOKSCALE_DEEPTUTOR_STATUS=stale` (cached snapshot) or `TOKSCALE_DEEPTUTOR_STATUS=unavailable` (no snapshot). Tools shows a collection warning for the selected partitions, even when cached counts are positive. No stderr text, source path or ledger content enters the health record. A successful read clears the warning.

## Source precedence

Only the ledger is collected. DeepTutor's conversation snapshots may repeat those calls and are not added again. Historical calls recovered only from conversations are deliberately outside this initial integration; no ledger does not prove no past usage. A DB path change invalidates the collector anchor. WSL scans exclude these env-selected sources to avoid reading host data twice.

## Invariants and known gaps

DeepTutor's prompt counter includes cache-read/cache-creation counts, and completion includes reasoning. The parser splits these into disjoint buckets; Token Monitor restores inclusive display output without adding reasoning twice. Estimates and identified subscription or OAuth usage are unpriced. DeepTutor can record Coding Plan calls as `OpenAICompatProvider`, the same ledger identity used for ordinary API calls. Those rows may display an estimated API cost. Estimated calls have no measured throughput.

The watcher follows only the selected database and its WAL. Changing the ledger filename switches both watches, even within one directory. Writes can correct earlier days, so they invalidate the period and history baselines. A manual refresh reads both ledger partitions when both are tracked. If ambiguous attribution triggers a full Today retry, its result supersedes the older read status.

A successful graph replaces the selected partitions on days with ledger observations. An explicitly empty result for Today clears those partitions from the live day. Omitted past days keep their archived usage. The graph takes precedence over an earlier period scan on the same tick.

An unavailable ledger read keeps the last trusted counts for the same day and configuration, including on a full refresh or restart. Windowed reads can combine earlier days with a fresh Today from the same ledger. Serial reads can span separate commits, so a failed Month or All Time read reuses that range's last complete ledger snapshot. Other clients refresh normally. An older anchor without separate ledger counts cannot restore that breakdown. If the graph reports a stale or unavailable ledger, History keeps the last trusted DeepTutor rows and updates the other clients. The scan stays incomplete until the ledger recovers. With a read-only archive, corrections observed during this run take precedence over older rows in the file for the same date. The collector retries ledger changes after a stale period read even if the graph succeeds.

## Local archive and rollback

The first tagged capture adopts existing rows and identifies the ledger by a digest of its configured path. Switching back restores that ledger's usage. For models shared with other clients, daily and per-client counters remain available even when individual model counts cannot be attributed.

On the first write with DeepTutor enabled, the collector imports the existing archive into `daily-history-calendars-ledgers.json` (or `daily-history-archive-ledgers.json` without a calendar). New builds keep using that file for all clients. The earlier file stays in place for older releases. An explicitly supplied archive path stays literal.

Stop the collector and back up the shared directory before a downgrade. Older releases see only the earlier file. On upgrade, rescan the original sources for usage collected during the rollback. Changes made to the earlier file are not merged into the tagged archive.

**Clearing retained data.** In a build with DeepTutor support, **Settings → Collection → Data retention → Clear retained data** removes both archive generations and all retained session usage. Older releases can only clear the earlier files. A clear during a downgrade leaves the tagged files intact, so history can reappear on upgrade. To clear both generations, use the control in the newer build before downgrading or again after upgrading. Backups are separate.

The desktop removes `collector-anchor.json` before restarting collection, so the collector cannot restore Today, Month or All Time from that file. Tokscale stores a separate DeepTutor snapshot that this control leaves intact. If the ledger is unavailable, the parser can still return that snapshot with a `stale` warning. Original sources, including the DeepTutor database, also remain intact and a successful rescan can repopulate usage.

The parser reads the ledger in pages within one read transaction. A scan has a 128 MiB budget for selected row data and a per-row budget of 128 KiB, including up to 64 KiB for usage JSON. Exceeding a budget rejects the scan. Cache snapshots have a separate 128 MiB limit and are rebuilt from the ledger when corrupt. A collector that needs to refresh the snapshot must acquire the cache lock. If another process holds the lock, the collector reports stale or unavailable and can retry on its next scan. Removing the source environment setting disables collection; temporary source disappearance alone preserves the last good cache.

**Release dependency:** this wiring needs the [DeepTutor parser](https://github.com/Javis603/tokscale/pull/19) and a maintainer-published fork build. Update the vendor pin and verify every supported platform before shipping. The current pin is intentionally not replaced with a fabricated version/hash. A catalog entry alone is not a working integration.

## Verification

`node --test tests/shared/deeptutorSources.test.js tests/shared/clientPartitionInvariants.test.js tests/shared/tokscaleTokenContracts.test.js`

For an offline binary-to-collector check, use the fork branch containing the parser. From that checkout:

```sh
cargo test -p tokscale-core --lib token_monitor:: --locked
cargo build -p tokscale-cli --locked
```

Then, from the Token Monitor checkout (PowerShell):

```powershell
$env:TOKEN_MONITOR_TEST_TOKSCALE = 'C:\path\to\tokscale\target\debug\tokscale.exe'
node --test tests/shared/deeptutorBinary.test.js
Remove-Item Env:TOKEN_MONITOR_TEST_TOKSCALE
```

On macOS/Linux:

```sh
TOKEN_MONITOR_TEST_TOKSCALE=/path/to/tokscale/target/debug/tokscale node --test tests/shared/deeptutorBinary.test.js
```

The tests create only synthetic DeepTutor data, override source/cache paths in subprocesses and disable network pricing. They cover each partition's token contract, repeated reads, source DB/WAL hashes, a committed estimated-to-reported replacement, source unavailability, a valid empty ledger, unknown precision and omitted counters. Without the binary environment variable, the tests are skipped. The vendored-binary CI supplies the selected release executable and runs these tests on all four packaged targets after the capability check passes.

`npm run verify` covers shared registration and docs. Before release, publish the companion parser build, update `scripts/vendor/tokscale.json` using that release's real asset metadata, and pass both `node scripts/verify-vendored-tokscale-clients.js` and `node scripts/verify-vendored-tokscale.js` on the packaged targets. Do not disable these gates to bypass the old binary's missing client ids. Packaged desktop UI acceptance remains separate from CLI tests.
