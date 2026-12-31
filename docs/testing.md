# Testing and coverage

Run `npm run verify` for lint, type checking and the Node test suite. Run `npm run test:coverage` to execute the same suite with coverage. Both commands require the project's supported Node version and installed development dependencies.

## TypeScript in the desktop main process

Node and Electron load the original `.mts` files. Use explicit extensions, `import type` for types and only erasable syntax. A CommonJS caller uses `require('./path.mts')` synchronously, so top-level `await` anywhere in its dependency graph breaks startup. Exercise this path by requiring the real module from a `.test.js` file. Renderer scripts, preload and the generated Worker copies retain their existing JavaScript loaders.

`npm run typecheck` checks the TypeScript sources and opted-in JavaScript without emitting files. Add `// @ts-check` at the top of a `.js` file under `src/` or `tests/` to opt in. The same check runs in CI. Keep test doubles typed at their boundaries so the compiler can check the calls they exercise.

ESLint applies the existing JavaScript rules after Node strips types in memory, preserving source positions. This can produce a Node experimental API warning. Type-only code is checked by TypeScript, and ESLint fixes are disabled for the processed text.

## CI selection and time-zone tests

The time-zone job runs every test file not listed in `tests/timezone-exempt.json` at each sampled UTC offset. Exemptions come from probe evidence collected by `scripts/ci/tz-probe.js`, and every time-zone job first re-proves them with `node scripts/ci/timezone-manifest.js --check`. When that check fails because a file started reaching local time or `env:TZ`, regenerate the manifest on Linux with `node scripts/ci/timezone-manifest.js --write` and commit the result; generation refuses other platforms because exemptions are platform-dependent. New test files are covered by default because unlisted files are time-zone-sensitive until proven otherwise.

`scripts/ci/plan.js` decides which CI jobs a change needs. Docs-only pull requests — documentation under `docs/` in supported Markdown/image formats, or root-level Markdown files — run only the Ubuntu/Node 24 test leg. The Widget job runs when packaged paths (`build.files` in `package.json`) or Widget/build inputs change, and on main. It checks both packaged Mac architectures and runs the executable contracts against the bundled arm64 engine. Pull requests changing `engine/**`, `scripts/engine/**`, `engine-*` workflows or `.gitattributes` also run the Rust checks, the executable contracts and eight target builds. The same diff on main triggers the trusted engine workflow. Node tests run the executable contracts when a local or verified cached engine is available. They skip that suite on a clean checkout. To exercise it explicitly, run `npm run ensure:engine` and then `node --test 'tests/engine/*.test.js'`. Set `TM_ENGINE_REFERENCE_BIN` to compare against an external reference executable. See [engine verification](../scripts/engine/README.md). The `CI result` job is the single check that summarises all planned jobs.

## Live scan CPU and memory

On Apple silicon with more than four available cores, run `node scripts/benchmark-live-scans.js codex 1000 80` or substitute `claude`. The numbers select sessions and turns per session. Prepare the signed cache with `npm run ensure:engine` first. The benchmark verifies the cached executable against the signed manifest. Set `TOKSCALE_BENCH_BINARY` to use a separate copy of that binary. No download or real account is needed.

The benchmark spreads synthetic sessions over 50 UTC days and fixes the scan bounds to the day the run started. Both policies read the same files. Each has its own `TOKSCALE_CONFIG_DIR` because the macOS scanner ignores `XDG_CONFIG_HOME` for its source cache. The benchmark checks that both caches contain data after warm-up.

Each round appends one event. The benchmark alternates which scanner runs first and checks both reports against each other and the expected token totals. Compare the medians of the ten paired offline scans on an otherwise idle machine. macOS `/usr/bin/time -lp` reports user plus system CPU time, wall time and peak RSS for each process. These measurements exclude the watcher debounce, desktop rendering and the resident app. Larger fixtures need space for both caches and the source logs.

## Usage worker message replay

Run `node scripts/benchmark-usage-worker.js` on an otherwise idle machine. It uses a real Node worker and synthetic anchored updates. It never starts Electron, scans files, opens a session archive or contacts a Hub.

The replay sends each transformed summary twice, alternating which path goes first. One path sends the complete summary. The experimental path compares all retained sessions, sends the ordered keys and changed rows for All Time, then reconstructs the list before publishing. Both paths still send Today and Month. The replay checks every published record for equality and mutates a returned row to check that later updates stay independent. The experiment is confined to this script.

Each value is a median in milliseconds except for row counts. `totalMs` covers comparison through publication by DeviceState, including the detached copy. `cpuMs` covers CPU time across the Node process during that interval. The component medians need not sum to the overall median. Excluded work includes generating reports, applying the period delta, transforming the summary, checking the result and rendering. Compare repeated runs on the same host and Node version. These figures do not predict desktop energy use or end-to-end refresh latency.

## Desktop idle and live-rate measurements

Run one scenario per Electron launch on a graphical desktop. The example uses a POSIX shell from the repository root.

```sh
env -u ELECTRON_RUN_AS_NODE TM_DESKTOP_BASELINE=changing TM_BASELINE_SECONDS=30 \
  node_modules/.bin/electron scripts/test-plugin-trusted-app.cjs
```

The fixture uses the production widget renderer and preload with a temporary profile, synthetic local stats and no collector. It enables the live-rate tray and disables motion and token number animations. Leave the window unobscured for `visible`. The other scenarios keep the window loaded but hidden. Both `visible` and `hidden` are idle. In `steady` and `changing`, the fixture sends full snapshots with increasing counters. The rate stays constant in `steady` and varies in `changing`. The default 500 ms interval stresses the renderer. Set `TM_BASELINE_INTERVAL_MS` to 500–5000 to change the delivery cadence. Each snapshot still represents 500 ms of timed model work.

By default the fixture stops at the tray IPC handler. On macOS compare `TM_BASELINE_TRAY=0` (IPC only), `prepare` (also decode, resize and set the template flag) and `1` (also apply changed images to a temporary native tray). Repeat in alternating order with the same displays and power source. Compare runs with equal push and image counts. The `decodeMs`, `prepareMs` and `setImageMs` fields sum synchronous wall time per interval. The OS can continue processing an image after the call returns.

To observe a hidden window after updates stop, run the following on macOS.

```sh
env -u ELECTRON_RUN_AS_NODE TM_DESKTOP_BASELINE=changing TM_BASELINE_SECONDS=20 \
  TM_BASELINE_INTERVAL_MS=4000 TM_BASELINE_TRAY=1 TM_BASELINE_RECOVERY_SECONDS=190 \
  node_modules/.bin/electron scripts/test-plugin-trusted-app.cjs
```

Recovery is optional (0–1800 seconds, default 0). The timer stops at the end of the active interval. Each `recovery` entry covers the time since the previous boundary, ending at 10, 60, 190 or 600 seconds after stopping and at the requested end time. The renderer can still update the tray when a reading becomes idle or expires. Compare the process rows at each boundary before drawing conclusions about memory retention.

If a `changing` sample ends with zero image changes, the fixture allows up to two seconds for an asynchronous repaint to confirm renderer progress. Recovery starts on schedule. A late image counts only in the interval that receives it, so a successful run can report zero active image changes.

The last JSON line covers the selected interval (5–600 seconds, default 30) after five seconds of warm-up. Compare pushes, live-rate PNG deliveries and distinct successive images. The process rows contain Electron's interval CPU percentage, cumulative CPU seconds consumed during the interval where available, idle wakeups per second (unavailable on Windows) and final working set in MiB. A changed process set invalidates the sample. Shared pages can appear in multiple working sets. System compositors, other desktop surfaces, full application startup, tray hibernation and battery drain require separate measurements.

## Coverage reports

Coverage uses [c8](https://github.com/bcoe/c8) as a development dependency around the existing `node:test` runner. Node 22 and 24's built-in test coverage reports only loaded files; c8's `all` option also includes source files that the tests never load, at zero coverage. This keeps untested entry points in the denominator without a custom coverage collector or a test-framework migration.

The scope in `.c8rc.json` includes `.js` and `.mts` under `src/` (Electron main and renderer, agent, Hub and shared modules) and the Worker's own code under `worker/src/`. Generated `worker/src/shared/` copies are excluded because their authoritative implementations are counted under `src/shared/`. Tests, fixtures, build scripts, the website, dependencies and native Swift/C# code are outside this report's scope.

The command prints a per-file table and writes these ignored files under `coverage/`:

- `index.html`: browsable source with uncovered lines and branches.
- `lcov.info`: LCOV data for compatible coverage tools.
- `coverage-summary.json`: totals and per-file percentages.
- `coverage-final.json`: detailed Istanbul coverage data.

CI collects coverage in the existing Linux/Node 24 test run and uploads the reports as the `javascript-coverage` artifact, including when tests fail. Other platform, Node-version and timezone runs continue to exercise the suite without coverage. Reports currently have no percentage threshold; test failures still fail CI. Establish a stable baseline before choosing thresholds.

## Interpreting the results

Coverage records executed code, not whether assertions are sufficient or the packaged application works. Node fixtures and mocks do not establish native Electron, browser or OS integration coverage. Cross-platform code can remain uncovered on the reporting platform even when another CI job tests it.

Some existing tests assert against source text or execute extracted/reconstructed snippets in a VM. Text assertions do not execute that source, and snippets without an accurate source map cannot reliably contribute coverage to the original file. Those originals stay in the report, possibly at zero. Do not assign a snippet the original filename alone: its offsets may refer to different source lines. Prefer loading the complete module; when extraction is necessary, preserve an accurate source map before crediting execution to the original. Treat these entries as attribution gaps to investigate alongside missing tests, rather than excluding them to improve the percentage.
