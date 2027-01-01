# Engine provenance

The current Rust baseline is [Javis603/tokscale@687dfb576bd6c4ee388a782a9a13a4f52c163948](https://github.com/Javis603/tokscale/commit/687dfb576bd6c4ee388a782a9a13a4f52c163948), based on [junhoyeo/tokscale v4.29.0](https://github.com/junhoyeo/tokscale/commit/d064ed4edef8e305ada9086ffc8725a115051971). The original import used the fork tag `token-monitor-cd0294aa` based on [v4.27.1](https://github.com/junhoyeo/tokscale/commit/859b7af80110213ad1434298e35fe6da0b8c2059). The retired npm wrapper was 4.27.2. The Rust delta therefore includes the v4.27.2 Fx changes.

Compare the [two fork trees](https://github.com/Javis603/tokscale/compare/cd0294aa969257803b372d51f918d3e2fec86502..687dfb576bd6c4ee388a782a9a13a4f52c163948) directly. The fork rebased its existing downstream commits, so the commit range alone includes work already present here. See [third-party notices](THIRD_PARTY_NOTICES.md).

## Workspace boundary

- `tm-core` owns collection, pricing, caches, reports and their fixtures. Keep Token Monitor's client partitions, session and workspace metadata, date windows and diagnostic capture. Fx snapshots and native logs report exclusive cache and reasoning buckets. Token Monitor adds the separate reasoning bucket once in live usage and History. Sable is an engine filter only and accepts explicit `usage.jsonl` paths. Pi Roam contributes to Pi and caches only complete SQLite reads. The scanner and desktop watcher prefer `$GEMINI_CLI_HOME/.gemini/tmp` with a legacy `tmp` fallback. Antigravity uses the raw override.
- `tm-sources` owns preflight and source operations. The compared trees have no source-adapter delta. Preserve the macOS pending-reset check and `cached_rpc_retries_a_pending_reset_but_not_an_unrelated_einval` in `src/antigravity.rs`.
- `tm-cli` exposes Token Monitor's commands. Model JSON includes `totalReasoning` in each report. `clients --json` reports local counts, primary paths, Pi Roam paths and coverage diagnostics. Only that diagnostic scan reads the Codex thread index. It uses read-only SQLite and parses `sqlite_home` with the fork's TOML parser. Unconfirmed threads do not imply missing usage.
- Exclude TUI and text rendering, standalone hourly and session commands, account activity and budget commands, social sign-in, uploads, Foundation Models, frontend assets, npm packaging and vendor release workflows. Token Monitor owns its three-crate workspace, lockfile, toolchain and eight-target build recipe.

## Selective backports

Review individual upstream commits against the pinned base. Port only the relevant behavior and tests to the owning crate, keeping local accounting changes and names intact. Record each backport below with its full source SHA, affected paths, deviations and regression test. Check notices for new third-party material. Run the workspace and differential gates before accepting any change to accounting. Never replace the workspace with a new upstream snapshot.

| Source | Scope | Deviations and verification |
| --- | --- | --- |
| Javis603/tokscale@cd0294aa969257803b372d51f918d3e2fec86502 | Initial import | Compare with the original executable using `TM_ENGINE_REFERENCE_BIN` in the parity suite. |
| junhoyeo/tokscale@d064ed4edef8e305ada9086ffc8725a115051971 | Through v4.29.0 in `tm-core/src` and `tm-cli/src` | Runtime SIMD newline search, 272k full-request pricing, Copilot partial OTel and parallel requests, Gemini roots and retention, Sable, Pi Roam, OpenClaw titles, Codex archive limits and index coverage, Fx model calls, filter placement and reasoning. See module tests, `tm-core/tests/pi_roam.rs`, `tm-cli/tests/reports.rs` and executable parity. |
| Javis603/tokscale@9705c55837016820e5fd9026e49bc6f88b7a41e8 (#74) | `tm-core/src/{lib.rs,message_cache.rs,message_cache/codex_index.rs,sessions/codex.rs}` | Cache compressed rollouts and lazily read TCXIDX05 history. Test replacements, legacy digests, valid TCXIDX04 migration and damaged shards. |
| Javis603/tokscale@241c57a3ba58ee547ad2ffde33e5bacc332405eb (#75) | `tm-core/src/{scanner.rs,lib.rs,message_cache.rs,sessions/grok.rs}` | Filter WorkBuddy discovery, preload DSH and Cline shards and cache verified empty DSH and Grok logs. Test nested profiles, appends and equal-size replacements. |
| Javis603/tokscale@946386ede921bb5b65562a1c026728b12cd0e121 | `tm-core/src/sessions/fx.rs` | Preserve unmatched usage timestamps. See `native_unmatched_usage_keeps_each_frame_time_across_later_calls`. |
| Javis603/tokscale@687dfb576bd6c4ee388a782a9a13a4f52c163948 | `tm-core/src/sessions/fx.rs` | Pair calls only within the same turn. Test equal-sized replies across turns and ordered batches within a step. |
| Javis603/tokscale@1fc3b5faf19ba806420303c7bc19f5535ec850a0 (#76) | `tm-core/src/{message_cache.rs,sessions/codex.rs}` | Skip pre-fork tasks in user forks without embedded parent metadata. Require a UUIDv7 child ID before holding the replay gate, and use parser version 28 because 27 is taken locally. See `user_fork_skips_pre_fork_tasks_without_embedded_parent_metadata` and `user_fork_without_session_id_counts_its_own_task`. |
