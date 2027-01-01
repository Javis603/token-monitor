# AGENTS.md

This file provides shared project guidance for coding agents that load it. Read linked documents as needed. [Tripwires](#tripwires) cover constraints that are easy to break across subsystems.

## Commands

```bash
npm start          # launch the Electron widget (= npm run widget / npm run dev)
npm run hub        # start the Node hub on port 17321
npm run agent      # start the headless collector→hub agent
npm run agent:once # one-shot collect+post, then exit (useful for cron/launchd)
npm test           # run the node:test suite (node --test "tests/**/*.test.js")
npm run lint       # ESLint flat config (eslint.config.js)
npm run typecheck  # TypeScript and opt-in JavaScript checks (no emit)
npm run verify     # lint + typecheck + test (single local entry point)
```

Automated verification is `npm run verify`; CI uses Node 22 and 24, with a smaller [docs-only matrix](docs/testing.md#ci-selection-and-time-zone-tests). Chokidar 6 sets the minimum supported Node version to 22.22.0.

New shared JavaScript modules start with `// @ts-check`. Existing JavaScript files opt in with JSDoc when touched for a reason. Desktop main-process `.mts` modules use erasable TypeScript with explicit import extensions and no emit. Keep their dependency graphs synchronous for CommonJS callers. See [Testing](docs/testing.md#typescript-in-the-desktop-main-process).

To dry-run the agent without posting: `npm run agent:once -- --dry-run`.

## Where guidance lives

Start with the section for the behavior you are changing. Follow other links only when you cross that boundary. For a long file, scan its headings first.

| Changing… | Read first |
|---|---|
| Runtime ownership, Worker isolation or generated state | [Entry points](docs/architecture.md#entry-points-and-the-worker-boundary) or [build identity](docs/architecture.md#generated-and-registered-state) |
| Usage accounting, archive or worker | [Scans and anchors](docs/architecture/collection.md#scans-and-anchors), [retention](docs/architecture/collection.md#session-retention) or [worker](docs/architecture/collection.md#usage-worker) |
| Watch roots, events or targeted refreshes | [Watching](docs/architecture.md#watching), [partition invariants](docs/providers/README.md#partition-invariants), and the matching provider note's source rules |
| Session grouping or live activity | [Relationships](docs/architecture.md#session-relationships) or [activity](docs/architecture/desktop.md#live-activity) |
| Limits runtime or provider requests | [Refresh](docs/architecture/limits.md#refresh-and-retention) or [transport](docs/architecture/limits.md#outbound-transport) |
| Settings, credentials or account identity | [Storage and redaction](docs/architecture.md#settings-and-credentials), [slots](docs/architecture/limits.md#account-storage) or [account owners](docs/desktop-account-owners.md) |
| Existing provider under `src/{shared,electron}/providers/<id>/` | Match the id with `grep -lE '^ids:.*[[, ]<id>[],]' docs/providers/*.md` and use `read_when`. If absent, check [layout](docs/providers/README.md#where-provider-code-lives), code and tests |
| Add or rename a tracked client | [Client checklist](docs/providers/README.md#adding-a-tracked-client) and [partition invariants](docs/providers/README.md#partition-invariants) |
| Add or rename a limits provider | [Limits checklist](docs/providers/README.md#adding-a-limits-provider) |
| Desktop windows, publication or plugins | [Desktop](docs/architecture/desktop.md) or [publication](docs/architecture/desktop.md#publication) |
| Hub persistence, sync or subscriptions | [Storage](docs/architecture/hub-sync.md#storage-and-shutdown), [sync](docs/architecture/hub-sync.md#shared-sync-content) or [subscriptions](docs/architecture/hub-sync.md#shared-subscriptions) |
| Device wire fields or HTTP endpoints | Matching endpoint in [API](docs/API.md). For ingest start with the [field index](docs/API.md#post-apiingest) |

Before changing runtime behavior, identify the relevant entry point, authoritative implementation, and affected callers. Scale investigation to the task; resolve any mismatch with documented contracts before editing.

Reading guidance does not require editing it. Update the narrowest relevant section in the same change when that change invalidates guidance or introduces a constraint a future change could silently break. Correct or remove stale text in place rather than appending history. Restoring documented behavior or refactoring usually needs no documentation edit.

## Tripwires

- **Worker isolation.** `worker/` cannot import above itself. Edit `src/shared/`, never the `@generated` copies under `worker/src/shared/`, then run `npm run sync:worker`; CI fails on drift. Modules in that closure stay free of Node built-ins. → `docs/architecture.md` (Entry points)
- **Hub build marker.** Run `npm run update:hub-build` once after the final Hub/shared change; never hand-edit generated Worker metadata. `limits/providers.js` is in the Hub core, so adding, reordering or renaming a limits provider moves the marker too. → `docs/architecture.md` (Generated and registered state)
- **Collection engine.** All tracked-client usage parsers belong in `engine/crates/tm-core/`. Keep JavaScript responsible for orchestration and metadata. App startup, agent collection and packaging use `ensure:engine` or its programmatic equivalent. Install, Hub, lint, typecheck, test and verify must never download or build the engine. → `docs/architecture.md` (Generated and registered state)
- **One full scan, exact deltas.** Full ticks read today/month/allTime from one `--window` scan, or serially on binaries without it; watch ticks scan `--today` only and apply an exact delta. Do not parallelise the scans or turn the delta into an estimate. → [Accounting](docs/architecture/collection.md#scans-and-anchors)
- **No watch cooldown.** The product promises 3–5 s updates; a mid-tick watch event re-arms the debounce. Do not add a cooldown, and do not watch the self-synced tokscale cache dirs (they re-trigger forever). → `docs/architecture.md` (Watching)
- **Client ids are partition keys.** Each tracked-client id must be a fixed point of `normalizeClientName()`, every tokscale alias must filter back to its parent, and the filter must never emit `synthetic`. → `docs/providers/README.md` (Partition invariants)
- **Limits refresh triggers.** Local token usage never triggers a limits refresh, and `burn-rate` stays out of `COOLDOWN_BYPASS_REASONS`. → [Refresh](docs/architecture/limits.md#refresh-and-retention)
- **Electron transport.** Provider calls take the injected transport. Under Chromium never set a `Host` header, keep `credentials: 'omit'`, and expect a cross-origin `Referer` with a path to be cancelled. → [Transport](docs/architecture/limits.md#outbound-transport)
- **Credentials stay in main.** Renderer settings are default-deny; a raw credential crosses only through an explicit allowlist. New fixed credentials declare a `storePath` in the provider's `account.js` (`CREDENTIAL_SETTING_PATHS` derives from it) — never a literal entry in `credentialStore.js`, never a provider-specific store. Limits account leaves must stay require-free; renderer form DTOs expose display/action metadata, never store paths, resolvers or secrets. → `docs/architecture.md` (Settings and credentials)
- **Public stats stay public.** In the Worker, the subscription version stamp and sync-settings revisions are added by `statsWithSubscriptionVersion()` on authenticated paths only; folding them into `getStats()` leaks through the unauthenticated public route. The Node hub has no public route, so its `getStats()` sets both directly. → [Subscriptions](docs/architecture/hub-sync.md#shared-subscriptions)
- **Balance quotas.** Key money display off `windows[].metric === 'credits'` through `limits/balanceDisplay.js`, never a provider whitelist; display-only percentages stay out of the wire shape. → [Balance quotas](docs/architecture/limits.md#balance-quotas)
- **Compatibility surfaces.** Settings keys, env vars, CLI flags, Hub endpoints and the wire shape have external users. Treat changes as breaking and plan the migration.

## Conventions

- **Consider ecosystem conventions first.** Justify a custom solution after weighing the standard library, framework or established pattern.
- **Work from evidence.** Fix demonstrated bugs and expected failures within scope without routine confirmation. Avoid speculative safeguards. Rarity alone cannot dismiss a correctness or security issue. Report material unresolved risks with evidence.
- **Validate at boundaries.** Normalize external and persisted data where it enters. Trust internal guarantees instead of repeating checks or masking invalid internal values with empty defaults, unless a new boundary or stronger invariant requires validation. Preserve compatibility checks.
- **Keep abstractions useful.** Extract helpers for meaningful duplication, clarity or ownership, including single-use helpers when appropriate. Avoid speculative reuse.
- **Don't add dependencies or new tooling without discussing it first** (in the issue or PR description).
- **Document a rule once.** Keep cross-runtime ownership and the reasons for shared constraints in [architecture](docs/architecture.md). Link to subsystem or provider guidance for exceptions. Keep local mechanics beside the code, regression scenarios in tests and change history in the PR. For public docs describe supported behavior, limits and examples. Verify claims against the implementation and prefer a lookup over a list that will drift.

### Commit messages

Use `<type>(<scope>): <subject>` with a conventional type (`feat`, `fix`, `refactor`, `docs`, `chore`, `perf`, `test`, …). Prefer the provider id for single-provider changes, otherwise the subsystem. Omit scope for cross-cutting changes. Aim for ≤72 characters. Add a body only for non-obvious rationale, tradeoffs or relevant issue context. Keep paragraphs unwrapped.

**Do:**

```
fix(dashboard): balance stat card widths
feat(wsl): scan usage from running WSL distros
docs(i18n): add Japanese README
```

**Don't** — vague subjects, or internal review/agent jargon (`P0`/`P1`, "review findings", "hardening pass"):

```
fix: address P0 review findings   ❌
fix: hardening pass round 2       ❌
fix: various improvements         ❌
```

Never add an AI `Co-Authored-By` trailer. **Do** keep the genuine human `Co-authored-by:` trailer on a multi-author squash (e.g. a maintainer follow-up on a contributor PR) and keep the `(#NN)` PR-number suffix GitHub appends to squash subjects.

### Pull requests

- PR titles follow the commit-message convention above — they become the squash-merge subject.
- In the description: summarize the change and why it is needed, link any related issue, and record checks and results, including `npm run verify` or why it could not be completed. For bug fixes, include a regression check that fails before and passes after the fix, or explain why that proof is unavailable.
- Match further validation to the changed behaviour: include reproducible before/after evidence where applicable (screenshots/GIFs for UI changes), and state relevant untested platforms and outstanding manual acceptance checks. Documentation-only edits need relevant guidance/link checks; unrelated manual runtime checks are not required.

### Authoring GitHub content via `gh`

Pass PR/issue bodies and comments via file (`gh issue comment --body-file <path>`, `gh api -X PATCH … -F body=@<path>`). Inline shell interpolation can corrupt Markdown backticks. Keep paragraphs continuous and let GitHub wrap them.
