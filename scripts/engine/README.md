# Standalone collection engine

The desktop and headless Agent use the same `tm-engine` executable built from this repository. See [provenance and backports](../../engine/UPSTREAM.md) and [third-party notices](../../engine/THIRD_PARTY_NOTICES.md).

## Preparing an engine

Run `npm run ensure:engine` to prepare the host target. A clean checkout and the installed CLI verify the cached signature, H and binary digest before use. On a cache miss they request an anonymous pull token for GHCR and download only the signed manifest, signature and target binary. Each download must match its OCI descriptor. The engine must also match the digest in the signed manifest. An install lock serializes writers, and each file is renamed into place with the executable last. Cache entries live under `<sharedDataDir>/engine/<H>/<target>/`. Use `--check-only` to inspect without writing, compiling or downloading.

Staged, unstaged or untracked changes in `engine/` select a local `cargo build --locked -p tm-cli`. The resolver selects the host triple explicitly and checks the executable Cargo reports. A clean checkout also builds locally for a confirmed unpublished H. With no published binary in the cache, it can reuse that local build offline if both H and its recorded binary digest still match. A registry failure or verification error never triggers this fallback. Set `TM_ENGINE_BIN` to select an explicit trusted executable in development or in the installed CLI. The installed CLI has a frozen H and target list and never invokes Git or Cargo.

Desktop builds use `npm run ensure:engine -- --stage --platform=darwin-x64` (or `darwin-arm64`, `win32-x64`, `linux-x64`). `--stage` accepts only a verified published build. Electron Builder includes the matching executable, manifest, version and notices under `resources/engine/`. macOS signs the nested executable before sealing the app, which changes its on-disk digest. The packaged resolver uses only this embedded copy, even when an override is present.

The read-only Widget CI job uses `--stage-widget` for both Mac architectures. When the planner detects engine changes on a pull request or main push, this job builds each target locally and marks the staged manifest as `widget-ci`. This avoids waiting for publication. The binaries stay in the job and never enter the signed cache. Other Widget builds use the published engine. Distribution scripts always use `--stage`.

## Local checks

From the repository root, with Node dependencies installed, run the following commands. Run Cargo from `engine/` so rustup reads the workspace toolchain.

```sh
(cd engine && cargo fmt --all -- --check &&
  cargo clippy --workspace --all-targets --locked -- -D warnings &&
  cargo test --workspace --locked &&
  cargo build --release --locked -p tm-cli)
node --test 'tests/engine/*.test.js'
```

The executable suite runs the accounting fixtures, client catalog and auxiliary commands against `TM_ENGINE_BIN`, the prepared engine, or a raw Cargo release or debug build, in that order. Without a candidate it skips. Node checks never build or download an engine. Set `TM_ENGINE_REFERENCE_BIN` to the previous Tokscale executable for an optional differential comparison of timestamps, durations, prices and token counts. The comparison allows for elapsed scan time, graph generation time and unordered row iteration.

## Offline scan and IPC benchmark

```sh
node scripts/engine/bench.js --preset smoke
node scripts/engine/bench.js --engine /path/to/A --compare /path/to/B --preset medium --out results.json
node scripts/engine/bench.js --preset large --active-mib 50 --ticks 20 --json
```

Use `--engine`, `TM_ENGINE_BIN` or a prepared engine, in that order. The benchmark never builds or downloads. Presets use 6 (smoke), 50 (small, default), 500 (medium) or 2,000 (large) synthetic Codex sessions. Large starts with a 200 MiB active rollout per binary. Each engine gets its own temporary home and empty scanner cache. The cold scan covers Today, Month and All Time together. Each warm tick appends one turn and scans only the fixed UTC day using `--since` and `--until`. Any mismatch in uncached input, cached input, visible output, reasoning or messages fails the run.

Comparison starts A then B and reverses order each tick. Speedup is A wall time divided by B wall time (2x means 100% faster). Use `--json` for stdout or `--out FILE` for the full report. Wall time runs from spawn through JSON parsing. Each sample includes stdout bytes, elapsed time from first data to end of stream, parse time and sampled Linux child peak RSS (null when unavailable). The report also includes parent peak RSS, machine and binary details, expected counts and nearest-rank warm percentiles.

## Identity and build

`node scripts/engine/identity.js` prints H. SHA-256 starts with the bytes of `tm-engine-v1` and one NUL. Each file contributes two frames, its UTF-8 POSIX path relative to `engine/` and its content. Each frame starts with an unsigned big-endian 64-bit byte length. Paths sort by UTF-8 bytes. Text uses LF. Binary fixtures retain their bytes. Symlinks are rejected. The top-level target directory, upstream ledger, editor files and local caches are excluded. Use a clean checkout for release verification.

The [recipe](../../engine/build-recipe.json) owns the target matrix and compiler settings. Cargo manifests select bundled SQLite and vendored native TLS for Cursor on Linux. The supported targets are macOS and Windows on x64 and arm64, plus Linux on both architectures with GNU or musl libc. Keep the recipe aligned with Cargo and bump its revision when changing a build step, tool or flag outside the workspace that affects binary output. Workflow-only changes otherwise reuse a verified package.

## Distribution through GitHub Container Registry

The [publisher](../../.github/workflows/engine-publish.yml) stores one OCI artifact at `ghcr.io/<owner>/<repo>/tm-engine:engine-<H>` using the lowercase repository path. For this project the package is `ghcr.io/javis603/token-monitor/tm-engine`. The OCI tag stays inside the registry. Git tags, GitHub Releases and the desktop update feed stay untouched.

Pull requests build with read-only permissions. Trusted `main` runs build again, attest the eight binaries and sign the exact UTF-8 bytes of `manifest.json`. The ten layers contain those binaries, the manifest and its 64-byte Ed25519 signature `manifest.json.sig`. The OCI config is the empty JSON object. The source and revision annotations identify the checkout containing the [licenses](../../engine/licenses/) and [third-party notices](../../engine/THIRD_PARTY_NOTICES.md).

The workflow uses the built-in `GITHUB_TOKEN`. Only the publish job gets `packages: write`. A denied read-only lookup can mean a new or inaccessible package. The workflow defers that decision to the publisher, which checks again under the per-hash lock with pull and push scope. Only a missing manifest or repository (HTTP 404) permits a new upload. A denied publisher, incomplete package or failed verification stops publication. Investigate access and package integrity before retrying. Never retag an existing hash. The publisher downloads and verifies all ten files after publication and before reusing any existing tag.

For a transient failure in `engine-publish.yml`, use **Re-run failed jobs** while the build and signing artifacts are within their three-day retention period. After expiry, start a fresh run with `workflow_dispatch` on `main`. Check that the run resolves the intended H.

## Signing and rotation

Optionally restrict `TM_ENGINE_MANIFEST_SIGNING_KEY` to a GitHub Environment that allows deployments only from `main`. Assign that environment to the workflow's `sign` job before moving the secret. The setup command below provisions a repository secret.

The public key for this repository is already committed. Confirm the matching `TM_ENGINE_MANIFEST_SIGNING_KEY` Actions secret is configured before merging. For initial setup only, the maintainer authenticated in GitHub CLI with permission to manage repository secrets runs the following from the repository root.

```sh
node scripts/engine/setup-signing.js
```

The command generates an Ed25519 pair in memory, pipes the private PKCS#8 PEM to the repository Actions secret `TM_ENGINE_MANIFEST_SIGNING_KEY` on `Javis603/token-monitor`, and writes only the public SPKI PEM to `scripts/engine/manifest-public.pem`. Commit the public file on the PR branch before merging. Never commit a private key. The command refuses to rotate an existing secret or overwrite a public key. If secret creation fails, confirm the secret is absent before discarding the unused public file and retrying. Keep this key independent of Windows update and installer signing.

For a planned rotation, pause publication and generate a fresh Ed25519 pair. Update the secret and land its matching public key together with a new engine hash (bump the recipe revision if needed). Resume publication and verify the new package. Older checkouts retain their own public key for verifying historical packages. Changing the public key alone leaves H unchanged and would fail verification of an already published tag.

## After the first main publication

Open **Packages → tm-engine → Package settings** and confirm the package is linked to `Javis603/token-monitor`. New [GHCR packages default to private](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry). Set visibility to **Public** once to enable anonymous downloads. [GitHub currently provides free Container registry storage and bandwidth](https://docs.github.com/en/billing/concepts/product-billing/github-packages).

From a clean matching checkout outside Actions, verify the public package without credentials. This downloads the entire package to a temporary directory, checks the OCI digests, signature, source hash and all eight binary digests, then removes the directory.

```sh
env -u GITHUB_TOKEN GITHUB_REPOSITORY=Javis603/token-monitor node scripts/engine/check-published.js --require-existing
```

To verify an unpacked directory containing exactly the ten files, run `node scripts/engine/verify-release.js /path/to/assets` from the matching checkout.
