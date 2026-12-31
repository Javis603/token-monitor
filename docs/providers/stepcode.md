---
summary: Step Code pi-style JSONL usage, native scan merge and store resolution
ids: [stepcode]
read_when:
  - Changing Step Code source roots, transcript parsing, token mapping or pricing
  - Debugging Step Code usage totals, copied-session dedup or project attribution
---

## Identity and source

`stepcode` is a Token Monitor-native tracked client. Upstream tokscale has no Step Code parser, so `src/shared/providers/stepcode/usage.js` reads the store and folds a synthesized tokscale-shaped report into `--today`, `--month`, `--since`, `--window` and `graph` scans. The id is never sent to the tokscale binary and is not a `forkOnly` client.

The store is `<agentDir>/sessions/<encoded-project>/<timestamp>_<sessionId>.jsonl`. `agentDir` follows the CLI's own resolution: `STEP_CODING_AGENT_SESSION_DIR` wins, then `STEP_CODING_AGENT_DIR`, then `<home>/<STEPCODE_CONFIG_DIR || .stepcode>/agent`. Explicit `--home` scans ignore those environment overrides. Custom scan paths for `stepcode` are scanned recursively as extra roots.

## Token contract

Each assistant `message` line carries `usage`: `input` (uncached prompt), `output` (generated, already including `reasoning`), `cacheRead`, `cacheWrite` and `reasoning`. Reasoning is a subset of output and is never added again. `totalTokens` equals `input + output + cacheRead + cacheWrite`; the parser ignores a conflicting stored total. Sessions without assistant usage contribute nothing.

A copied session prefix keeps the original message node ids. Files are ordered by session start time (path order breaks ties), and a message id is counted once across the whole store, so the original session owns copied turns and the newer session contributes only its new turns.

## Metadata and pricing

The first `session` line supplies the session id and `cwd`; the latest `session_info.name` supplies the title; `step.activity_capabilities` supplies a subagent's `parentSessionId`. The synthesized report carries these in `sessions` and `workspaces`, so the shared `applyTokscaleSessionMetadata` path resolves projects and titles without a provider resolver.

Step Code writes `usage.cost.total` as zero on subscription plans. Zero-cost rows are priced through the injected tokscale pricing lookup (`inputCostPerToken`, `cacheReadInputTokenCost`, `cacheCreationInputTokenCost`, `outputCostPerToken`) and mark uncovered buckets as `unpricedTokens`. A positive reported cost is authoritative.

## Verification

`node --test tests/shared/stepcode.test.js` covers root resolution, token mapping, copied-session dedup, subagent parents, date windows, windows/graph merge and pricing. A real Step Code store can be checked with `node --test tests/shared/stepcode.test.js` plus a `collectUsageOnce` smoke run against `~/.stepcode`.
