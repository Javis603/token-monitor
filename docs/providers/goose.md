---
summary: "Local Goose call ledger, legacy session counters and scanner path precedence."
ids: [goose]
read_when:
  - Changing Goose tracking, source health or watch roots
  - Updating the Goose token contract or Tokscale pin
---

# Goose

## Identity and ids

`goose` is a default-tracked, upstream-parsed client, not a fork-only client or limits provider. Desktop and CLI share one local database when they use the same absolute `GOOSE_PATH_ROOT`. ACP downstream Claude Code/Codex sessions may also be counted by those clients; users can disable a tracked client to avoid that overlap.

## Data sources

The pinned Tokscale parser reads dated calls from `usage_ledger` in `sessions.db`. The same calls also contribute to Goose’s cumulative session counters, so only the uncovered historical usage stays on the session creation date. Goose’s `carried_forward` entries belong to this historical usage because their original call dates are unavailable. For sessions without ledger entries, each non-null `accumulated_*` counter takes precedence over its matching legacy counter, including an explicit zero. Legacy counters require a valid session model.

Token Monitor counts input + output. Cache is already included in input; the parser's `reasoning` is an inferred gap between the reported total and input + output, not a measured additive bucket. Do not add it to output or totals. Cost is a Tokscale estimate, not Goose's `accumulated_cost`.

Dated records use the ledger model when available and the session provider. The remaining historical usage is grouped as one record per session and does not provide a historical call count. The estimate may price the inferred reasoning gap at the output rate and does not separate cached input for discounts.

The daily History archive keeps previously captured totals. Live scans assign ledger calls to their actual dates, while older archived dates can retain the previous attribution.

## Source precedence

The scanner contract follows upstream `3542e1c129d2c5f4c69970c10b9398c0a54e73b2`. The installed build is pinned in `scripts/vendor/tokscale.json`.

A raw absolute `GOOSE_PATH_ROOT` is authoritative: only `<root>/data/sessions/sessions.db` is scanned, even if it is absent. Do not trim the value or fall through to default databases. Relative and whitespace-prefixed values are ignored.

Without a valid override, the scanner opens the first existing database:

1. On Windows, `%APPDATA%/Block/goose/data/sessions/sessions.db` when APPDATA is non-empty. Otherwise try the native roaming known folder (or native profile `AppData/Roaming` fallback), then Desktop's `HOME/AppData/Roaming` candidate. APPDATA is not trimmed; a configured APPDATA suppresses those other Windows candidates even if its database is absent.
2. `XDG_DATA_HOME/goose/sessions/sessions.db`, falling back to `~/.local/share/goose/sessions/sessions.db` when the variable is unset or blank. Token Monitor's `tokscaleCommand()` removes blank XDG values before spawning; source health and watch roots use the same fallback.
3. `~/Library/Application Support/goose/sessions/sessions.db`.
4. `~/Library/Application Support/Block/goose/sessions/sessions.db` (no `data/`).
5. `~/.local/share/Block/goose/sessions/sessions.db`.

An explicit Tokscale `--home` scan ignores host APPDATA, HOME and GOOSE_PATH_ROOT, checking `<home>/AppData/Roaming/Block/goose/data/sessions/sessions.db` before the compatibility candidates on every host OS. Normal host collection uses environment-aware discovery. The App reuses its existing native Windows known-folder lookup for health and watch roots. Existing candidate directories remain watched so a higher-priority database created there is discovered after startup; a missing parent directory waits for the regular root refresh. A valid override makes only its own path eligible.

An empty or unreadable earlier database shadows later files; the scanner does not union them or fall through after parsing. Source diagnostics and watch candidates preserve this order. Health probes the exact database, never just an existing directory or sidecar. The watcher admits only direct `sessions.db`, `sessions.db-wal` and `sessions.db-shm` children; configuration, credentials, nested databases and other files stay excluded. WSL discovery uses the two Linux home-relative database markers and scans only running distros; custom environment roots are not discovered there.

The checksum-matched macOS arm64 binary rewrites the SHM wal-index during read-only WAL scans (mtime changed on three reads, bytes changed on two). The existing SQLite sidecar guard therefore suppresses Goose SHM events as scan triggers; DB and WAL events remain triggers. Keep that distinction to avoid a self-triggered collection loop.

## Invariants and known gaps

- macOS/Linux local cumulative usage retains its compatibility paths. Windows default discovery is included in the aligned scanner; real Windows runtime acceptance remains separate from source and mocked-platform tests.
- The legacy macOS `~/Library/Application Support/Block/goose/data/sessions/sessions.db` is still not scanned. Keep it out of watches and presence signals.
- Goose and the aligned scanner both require a raw absolute `GOOSE_PATH_ROOT`.
- `TOKSCALE_EXTRA_DIRS` contributes no Goose usage. Keep Goose out of `customScanPaths`.
- Remote goosed stores, quota collection, title/project/context/duration metadata and conversation reading are outside this integration.

## Verification

Run `node --test tests/shared/gooseSources.test.js tests/shared/tokscaleTokenContracts.test.js`, then `node scripts/verify-vendored-tokscale.js` against the checksum-verified pinned binary. The gate exercises cumulative fallback/zero semantics, inferred reasoning, call-date and legacy creation-date filters, ordered path shadowing, authoritative overrides, Windows/explicit-home discovery, rejected extra directories and uncheckpointed WAL writes. Real Linux, Windows and WSL execution remain separate platform acceptance checks.

Sources: [approved integration boundary](https://github.com/Javis603/token-monitor/issues/980#issuecomment-6149136487), [pinned parser](https://github.com/Javis603/tokscale/blob/e113fcd66967f7e8606e142c035a7a0ef55e8228/crates/tokscale-core/src/sessions/goose.rs), [aligned scanner](https://github.com/junhoyeo/tokscale/blob/3542e1c129d2c5f4c69970c10b9398c0a54e73b2/crates/tokscale-core/src/scanner.rs). The SVG mark and README raster use the maintainer-supplied Goose artwork.
