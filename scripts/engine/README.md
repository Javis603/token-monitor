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

The [recipe](../../engine/build-recipe.json) owns the target matrix and compiler settings. Cargo manifests select bundled SQLite and vendored native TLS for Cursor on Linux. The supported targets are macOS and Windows on x64 and arm64, plus Linux on both architectures with GNU or musl libc. Keep the recipe aligned with Cargo and bump its revision when changing a build step, tool or flag outside the workspace that affects binary output. Workflow-only changes otherwise reuse a verified release.

Pull requests build with read-only permissions. Trusted main runs build again, attest the eight binaries and sign the exact UTF-8 bytes of `manifest.json`. The detached signature is 64 raw Ed25519 bytes. The release job verifies every digest under a per-hash lock and creates only a non-latest prerelease named `engine-<H>`. A malformed or incomplete existing release fails validation. Investigate it before retrying. No job replaces existing assets. To verify an unpacked directory containing exactly the ten assets, run `node scripts/engine/verify-release.js /path/to/assets` from the matching source checkout.

## One-time setup before merging

As the maintainer authenticated in GitHub CLI with permission to manage repository secrets, run this once from the repository root.

```sh
node scripts/engine/setup-signing.js
```

The command generates an Ed25519 pair in memory, pipes the private PKCS#8 PEM to the repository Actions secret `TM_ENGINE_MANIFEST_SIGNING_KEY` on `Javis603/token-monitor`, and writes only the public SPKI PEM to `scripts/engine/manifest-public.pem`. Commit the public file on the PR branch before merging. Never commit a private key. The command refuses to rotate an existing secret or overwrite a public key. If secret creation fails, confirm the secret is absent before discarding the unused public file and retrying. Keep this key independent of Windows update and installer signing.
