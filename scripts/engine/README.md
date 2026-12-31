# Standalone collection engine

This workspace is additive. The shipping desktop and agent still use the pinned npm executable. See [provenance and backports](../../engine/UPSTREAM.md) and [third-party notices](../../engine/THIRD_PARTY_NOTICES.md).

## Local checks

From the repository root, with Node dependencies installed, run the following commands. Run Cargo from `engine/` so rustup reads the workspace toolchain.

```sh
(cd engine && cargo fmt --all -- --check &&
  cargo clippy --workspace --all-targets --locked -- -D warnings &&
  cargo test --workspace --locked &&
  cargo build --release --locked -p tm-cli)
npm run ensure:tokscale
node --test 'tests/engine/*.test.js'
```

The parity suite checks the installed reference digest against the vendor manifest. It selects `TM_ENGINE_BIN` when set, then a local release or debug build. Set an absolute path to test a specific build. Without any of these the differential suite skips, and ordinary Node checks never install Rust or download an engine. Tests compare session timestamps, durations, prices and token counts. They allow for elapsed scan time, graph generation time and unordered row iteration.

## Identity and build

`node scripts/engine/identity.js` prints H. SHA-256 starts with the bytes of `tm-engine-v1` and one NUL. Each file contributes two frames, its UTF-8 POSIX path relative to `engine/` and its content. Each frame starts with an unsigned big-endian 64-bit byte length. Paths sort by UTF-8 bytes. Text uses LF. Binary fixtures retain their bytes. Symlinks are rejected. The top-level target directory, upstream ledger, editor files and local caches are excluded. Use a clean checkout for release verification.

The [recipe](../../engine/build-recipe.json) owns the target matrix and compiler settings. Cargo manifests select bundled SQLite and vendored native TLS for Cursor on Linux. The supported targets are macOS and Windows on x64 and arm64, plus Linux on both architectures with GNU or musl libc. Keep the recipe aligned with Cargo and bump its revision when changing a build step, tool or flag outside the workspace that affects binary output. Workflow-only changes otherwise reuse a verified package.

## Distribution through GitHub Container Registry

The [publisher](../../.github/workflows/engine-publish.yml) stores one OCI artifact at `ghcr.io/<owner>/<repo>/tm-engine:engine-<H>` using the lowercase repository path. For this project the package is `ghcr.io/javis603/token-monitor/tm-engine`. The OCI tag stays inside the registry. Git tags, GitHub Releases and the desktop update feed stay untouched.

Pull requests build with read-only permissions. Trusted `main` runs build again, attest the eight binaries and sign the exact UTF-8 bytes of `manifest.json`. The ten layers contain those binaries, the manifest and its 64-byte Ed25519 signature `manifest.json.sig`. The OCI config is the empty JSON object. The source and revision annotations identify the checkout containing the [licenses](../../engine/licenses/) and [third-party notices](../../engine/THIRD_PARTY_NOTICES.md).

The workflow uses the built-in `GITHUB_TOKEN`. Only the publish job gets `packages: write`. A denied read-only lookup can mean a new or inaccessible package. The workflow defers that decision to the publisher, which checks again under the per-hash lock with pull and push scope. Only a missing manifest or repository (HTTP 404) permits a new upload. A denied publisher, incomplete package or failed verification stops publication. Investigate access and package integrity before retrying. Never retag an existing hash. The publisher downloads and verifies all ten files after publication and before reusing any existing tag.

## Signing and rotation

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
