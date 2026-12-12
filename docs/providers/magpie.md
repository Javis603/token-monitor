---
summary: "Magpie local gateway usage notes: usage.jsonl source precedence, native-session overlap boundaries, inclusive reasoning split, and bounded reads."
ids: [magpie]
read_when:
  - Changing Magpie usage collection, source roots, or watch bounds
  - Debugging missing or overlapping usage routed through Magpie
  - Touching src/shared/providers/magpie/paths.js or token_monitor::magpie in the tokscale fork
---

# Magpie

Magpie (`yetone/magpie`) is a local LLM gateway that routes requests across pooled plans and providers while appending per-request usage metadata to `usage.jsonl`.

`magpie` is an opt-in, fork-owned tracked client (`defaultTracked: false`, `forkOnly: true`): enable it in **Settings → tools** to count gateway traffic that does not write a native client transcript (such as headless `pi --no-session` runs, direct scripts, or background automation services).

## Data sources

Usage is parsed locally by `crates/tokscale-core/src/token_monitor/magpie.rs` in Token Monitor's tokscale fork. No credentials, prompts, completions, or network requests are read or sent.

## Source precedence

The ledger path resolves in this order on host scans:

1. `TOKEN_MONITOR_MAGPIE_USAGE_PATH`
2. `$XDG_CONFIG_HOME/magpie/usage.jsonl` (only when `XDG_CONFIG_HOME` is an absolute path, matching Magpie's `internal/appdir/appdir.go`)
3. `~/.config/magpie/usage.jsonl`

Explicit `--home` scans (including WSL homes) ignore host environment overrides and read `<home>/.config/magpie/usage.jsonl`.

The watcher monitors only the ledger's filename inside its parent directory so unrelated Magpie state files (`quotas.json`, `quota-history.json`, `routing/`, `plugins/`) never trigger rescans.

## Deduplication and overlap boundaries

Magpie sits in front of coding agents that Token Monitor may already track natively, and can also import or sync usage from other tools and machines. To keep targeted `--client magpie` scans self-contained without double-counting native transcripts:

- Rows with a non-empty `source` (`reported` external imports such as Cursor, `probe`, `search`) are skipped.
- Rejected attempts (`rejected: true`), failed failover attempts (`handed_on: true`), non-2xx responses, cross-host synced rows (`computer != ""`), and forwarded rows (`via != ""`) are skipped.
- Rows carrying a native client session (`native_session != ""`, or `session != ""` for known native-session coding agents) are skipped so enabling `magpie` alongside `claude`, `codex`, `pi`, `opencode`, etc. does not double-count those sessions.
- Stateless/headless calls (no `native_session`) and custom callers using `X-Magpie-Session` are attributed to the actual routed `provider` and `served`/`model` recorded by Magpie.

## Token accounting

Magpie writes `in` (uncached input), `out` (output **inclusive** of `reasoning`), `cache_read`, `cache_write`, optional `cache_write_1h` (subset of `cache_write`), and optional `reasoning` (subset of `out`).

The fork parser splits `reasoning` out of `out` (`output = out - reasoning`, `reasoning = reasoning`) so `TokenBreakdown::total()` matches `in + out + cache_read + cache_write`, and `magpie` is listed in `TOKSCALE_DISJOINT_REASONING_CLIENTS` so Token Monitor recombines `output + reasoning` cleanly without double-counting.

## Invariants and known gaps

- The ledger path is part of the persisted-anchor fingerprint when `magpie` is enabled; changing `TOKEN_MONITOR_MAGPIE_USAGE_PATH` or `XDG_CONFIG_HOME` invalidates the anchor.
- Reads are bounded (512 MiB file cap, 4 MiB line cap, 500,000 row cap) with a locked fingerprint cache and last-complete-snapshot retention on read errors.
- Routing-only model labels (`auto`, `group/...`) use the `unpriced:magpie` provider to avoid mispricing.
- The vendor pin in `scripts/vendor/tokscale.json` must carry the fork's `token_monitor::magpie` parser.

## Verification

```bash
npm run verify
npm run ensure:tokscale
node scripts/verify-vendored-tokscale.js
node scripts/verify-vendored-tokscale-clients.js
```

Fork parser tests:

```bash
cargo test -p tokscale-core token_monitor::magpie
```
