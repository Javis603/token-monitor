# Engine provenance

The import starts at [Javis603/tokscale@cd0294aa969257803b372d51f918d3e2fec86502](https://github.com/Javis603/tokscale/commit/cd0294aa969257803b372d51f918d3e2fec86502), the shipped fork tag `token-monitor-cd0294aa`. Its upstream base is [junhoyeo/tokscale v4.27.1 at 859b7af8](https://github.com/junhoyeo/tokscale/commit/859b7af8). The npm wrapper version is independent of that base.

The first commit is a source snapshot for comparison. It includes the workspace manifests, lockfile, toolchain and Clippy configuration, `crates/tokscale-core` with its fixtures, custom pricing schema and example, and selected `crates/tokscale-cli` sources. These include the report dispatcher, diagnostics, client filters, scanner settings, source adapters, and the files containing their lock, process and storage helpers. Compare those paths directly against the pinned tree. See [third-party notices](THIRD_PARTY_NOTICES.md).

The workspace split keeps collection and reporting in `tm-core`, conditional online preflight and source operations in `tm-sources`, and the consumed JSON and command surface in `tm-cli`. Preserve the fork's client partitions and cache formats. Do not import frontend or npm packages, TUI renderers, screenshots, charts, social sign-in, upload commands, report summarizers, Foundation Models, or unrelated CLI commands.

## Selective backports

Review individual upstream commits against the pinned base. Port only the relevant behavior and tests to the owning crate, keeping local accounting changes and names intact. Record each backport below with its full source SHA, affected paths, deviations and regression test. Check notices for new third-party material. Run the workspace and differential gates before accepting any change to accounting. Never replace the workspace with a new upstream snapshot.

| Source | Scope | Deviations and verification |
| --- | --- | --- |
| Javis603/tokscale@cd0294aa969257803b372d51f918d3e2fec86502 | Initial import | Workspace split described above. Compare with the manifest-pinned executable in the parity suite. |
