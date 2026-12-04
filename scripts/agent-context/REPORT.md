# Agent-context audit — partial implementation

This is an audit record, not additional coding-agent guidance. All remote changes are on `audit/executable-agent-contracts`. No PR, merge, main-branch update or T3 tool was used. **The executable checks and selective pruning are implemented; exhaustive claim classification and the blinded ablation are not complete.**

## Inventory and review coverage

Baseline: `563d226536bfb2c5bdb9a96cfa6e7dc121e5a317`. The inventory contains 121 tracked documentation/rule files totaling 1,306,072 bytes, with each path, byte size, Git blob and audience. `AGENTS.md` is the only explicit instruction file found. There are no tracked skills or Cursor rule files. This does not cover a contributor's untracked/ignored `.agents/`, `.claude/`, `docs/superpowers/` or global instructions.

`reviewed-claims.tsv` classifies 72 selected root statements and removed domain spans: 19 code restatements, 31 mechanically enforceable claims and 22 judgment calls. Line numbers refer to the baseline. Entries marked partial do not claim exhaustive enforcement. **The remaining documents have not received exhaustive claim-by-claim semantic classification.** The inventory exports paragraph retrieval units with null classifications and an explicit unreviewed marker; these must not be counted as classified claims. Public APIs, user guides and legal notices have separate audiences and were not deleted merely because agents can read them.

Reproduce the complete file/byte inventory and unreviewed-unit export from a clone containing the baseline commit:

```sh
node scripts/agent-context/inventory.js 563d226536bfb2c5bdb9a96cfa6e7dc121e5a317 tmp/agent-context-inventory
```

## Executable replacements

- ESLint rejects direct Node builtin imports in the portable closure, dynamic/uncheckable dependency calls and imports escaping the standalone Worker. Windows separators are checked on POSIX too. This is a static architecture guard, not a hostile-JavaScript sandbox.
- New shared modules require a leading `// @ts-check`. The 250 pre-existing unchecked files have explicit filename exceptions, not directory-wide exclusions.
- Provider account declarations cannot acquire runtime imports or aliased `require` dependencies. JSDoc type imports remain permitted.
- Read-only tests compare generated Worker copies with authoritative source and reject an ambiguous `src/shared/usage/index.js`.
- CI checks PR-title syntax from event JSON without interpolating untrusted title text into shell commands. Semantic scope choices, local commit messages and genuine authorship are not certified by this check.
- Existing behavioral tests remain authoritative for client partitions, collector deltas, credentials and public stats. Tests mandating particular root prose links were removed; tests validating links that remain are retained.

No production runtime behavior or dependency manifests were changed. The model SDK used for a capability check was installed only in a temporary Actions directory, not added to the application.

## Prose candidates

| File | Baseline bytes | Candidate bytes | Removed bytes |
| --- | ---: | ---: | ---: |
| AGENTS.md | 11,961 | 894 | 11,067 |
| docs/architecture.md | 78,108 | 77,283 | 825 |
| docs/providers/README.md | 29,068 | 26,820 | 2,248 |
| Total | 119,137 | 104,997 | 14,140 |

The minimal root is a provisional candidate, not an empirically accepted winner. Domain edits remove the entrypoint map, duplicated generated-source/import constraints, partition rules enumerated by their test, and AccountForm field/block/URL schema repeated from its type. Other provider behavior, compatibility rationale and native-platform constraints remain pending review. No document was deleted as a consequence of the empirical prune rule.

## Verification actually executed

| Revision | Full verification | Tests | Passed | Skipped | Failed / cancelled |
| --- | --- | ---: | ---: | ---: | ---: |
| Original baseline | GitHub run 47293229818 | 12,218 | 12,197 | 21 | 0 / 0 |
| ba73b622ce87c8139a9a41714651965619a5ef81 | GitHub run 47351368373 | 12,260 | 12,239 | 21 | 0 / 0 |

Both runs used GitHub-hosted Ubuntu, Node v24.22.3 and `npm run verify` (lint, typecheck and tests). The implementation artifact is 15849308627, SHA-256 `39fce6b6712a920fcb784d5c01de2a9577ac623f5223511a9c9a416cd76c1864`. See `verification.json` for machine-readable results.

All six negative lint mutations were accepted by the original lint and rejected by the new lint: Node builtin import, Worker directory escape, aliased portable loader, dynamic account import, aliased account require, and a new unchecked shared module. Reproduce with `node scripts/agent-context/mutation-check.js`. This is a lint regression experiment, **not** an agent-text ablation.

The scoring/inventory tests use explicitly synthetic fixtures, not model responses. Native macOS/Windows packaging, Node 22 and live Chromium/provider integration were not exercised in these audit runs. Earlier full local attempts hit the execution timeout and are not reported as passing; the completed GitHub runs above are the full-suite evidence.

The cleanup commit only removes four temporary workflows and adds this report plus the verification record. Implementation, tests, dependency manifests and ordinary CI are unchanged from the verified revision. The full suite was not rerun after that metadata-only cleanup.

## Blinded ablation — not executed

The prune rule and two seeded repair tasks were registered before outcomes at `6529a1ed2193468af4b0e01e6e825f6161bab524`. The tasks exercise real umbrella-client scan selection and Worker public/private stats behavior. They are seeded regressions, not claims of unresolved production bugs.

| Condition | Valid runs | Median score | Text-effect conclusion |
| --- | ---: | --- | --- |
| A: full original | 0/6 | Not measured | Unknown |
| B: domain-only | 0/6 | Not measured | Unknown |
| C: minimal root | 0/6 | Not measured | Unknown |

Capability run 47344111213 started `@github/copilot-sdk@1.0.34`, but `listModels()` returned `[]`. Its successful job status means SDK startup only, not inference availability. Zero inference requests were submitted. No separate callable solver/judge model revisions were established by that check. No fake fresh sessions, self-grading or fixture scores were substituted.

`scorecard.js` implements the preregistered threshold: start with C; promote larger text only for a median gain of at least two points on EACH task, no lost objective probe groups, and no hard-gate failure. Missing evidence returns `no-decision` with exit code 2, not zero scores. It validates an auditor's evidence index; it does not run agents or authenticate the existence of indexed artifacts. Model revisions, budgets, randomized order, exact condition manifests, independent probes and an isolated runner still need freezing before scored runs.

There are no task transcripts. Therefore never-opened documents, injected exposure, leakage and places where extra text helped or hurt are **unknown**. An unopened file would not prove uselessness; prompt-injected root text would count as exposure even without a file-open event. Bundle-level scores would not establish an individual document's causal contribution. No remaining instruction or skill is certified to have earned its context-window cost.

## Temporary infrastructure cleanup

The four temporary workflow files are removed: `agent-context-snapshot.yml`, `agent-audit-runtime.yml`, `agent-eval-preflight.yml` and `agent-context-verify.yml`. The audit branch, executable checks and evidence records remain. Historical Actions runs/artifacts are not erased; downloaded evidence preserves results beyond the Actions artifact retention period. The normal `.github/workflows/ci.yml` retains the proposed PR-title enforcement on this branch only.
