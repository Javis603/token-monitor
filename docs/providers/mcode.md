---
summary: "MiniMax Code usage: upstream's headless captures plus the fork's read of the local runtime store."
ids: [mcode]
read_when:
  - Changing MiniMax Code source detection or watch behavior
  - Debugging missing, doubled or stale MiniMax Code usage
  - Changing how the fork reads the runtime store or where its data directories resolve
---

# MiniMax Code

`mcode` is the product's own CLI name and upstream tokscale's client id, so it is the tracked id too. It shares a README row with the [MiniMax AI Tool Limits provider](minimax.md), and `LIMIT_PROVIDER_BY_CLIENT` maps it there, so a detected MiniMax Code seeds that provider on a first run and its usage is attributed to it. The ids stay separate; `normalizeClientName()` maps only the product spellings to `mcode` and leaves the bare vendor name alone.

## Sources

| Source | Reader |
| --- | --- |
| `tokscale headless mcode exec` captures under the tokscale headless roots | upstream `sessions/mcode.rs` |
| The runtime store the CLI writes, on the local runtime the desktop app is also built on (see Known gaps): `<data-dir>/v2/sessions/<yyyy>/<mm>/<dd>/<dir>/` | the engine supplement in `engine/crates/tm-core/src/token_monitor/mcode.rs` |

The supplement reports under upstream's `mcode` id rather than as a fork-only client, so nothing migrates if upstream starts reading the store; it is then removed from the fork. Upstream's headless lane runs unchanged, and a turn it already counted in the same scan is skipped by the supplement, because a capture and the store carry the same Session and turn ids.

The data directory is a non-empty `MINIMAX_DATA_DIR`, else `MAVIS_DATA_DIR`, as MiniMax Code resolves it; otherwise `~/.minimax`, the earlier `~/.mavis`, and every `-<profile>` variant of either. `.mavis` is often a link to `.minimax`, so both the fork and `providers/mcode/paths.js` read a store once by its real path. A scan with `--home` (WSL) ignores the overrides, which describe the host, so WSL discovery marks a home that has `.minimax`, `.mavis` or a profile store. A profile is matched by name, as the fork does, so a profile that is a link is watched too.

## Accounting

Each session directory holds `messages.jsonl`, the active history, and `snapshots/g<generation>--<id>.jsonl`, the whole active history before each compaction. Compaction keeps the identity of every message it retains, so assistant messages are counted once by `message_id` across the chain. Pi usage keeps cache reads out of `input`. MiniMax Code reports reasoning inside `output`, while tokscale adds `reasoning` on top of it, so a reported `reasoning` is added only when it cannot be part of `output`.

The runtime also projects usage into the SQLite `local_runtime_token_usage` table. That projection is best effort (a failed write is swallowed) and early releases left its model empty, so main turns always come from the history files. Advisor calls take their usage from the projection, which splits the cache buckets, and fall back to the `advisor` tool results in the history when it has no matching row. Each call counts once, under the advisor's model in the Session that asked. The same database supplies Session titles and workspaces.

Deleting or rewinding a Session in MiniMax Code removes its history, as in other tools; the deleted-session archive keeps usage already observed.

## Watching and custom paths

The watcher follows each store's `v2/sessions` tree and the headless `mcode` directories. MiniMax Code writes there only during a turn, and the scan does not write back, so the watch cannot re-trigger itself. A custom `mcode` scan path is a MiniMax Code data directory — the directory containing `v2/sessions`, such as `.minimax` or `.minimax-<profile>` — not its parent.

The fork caches the usage rows of each history file by length and mtime in `token-monitor/mcode-<home hash>.json` under tokscale's cache directory, one file per scanned home, because history files carry whole conversations and tool output.

## Known gaps

The store layout was read from the open-source CLI and the shared `local-runtime-v2`, and checked against a BYOK CLI run. The desktop app is not open source, so its use of the same store, sessions from before the v2 history layout that MiniMax Code has not opened since, and the provider and model strings of a MiniMax account have not been checked against real data.

## Verification

```bash
node --test tests/shared/clientHealth.test.js tests/shared/wslUsage.test.js tests/shared/usage.test.js
npm run ensure:engine
node --test tests/engine/parity.test.js
```

The parity suite runs the compacted Session and overlapping headless capture defined in `tests/engine/fixtures.js` through the prepared engine. It fails if a store turn counts twice. From `engine/`, run `cargo test -p tm-core token_monitor::mcode` and `cargo test -p tm-core --test token_monitor_mcode`.
