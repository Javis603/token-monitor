# Publishing Token Monitor CLI

The [Release workflow](../.github/workflows/release.yml) packages `token-monitor-cli` after the desktop GitHub Release succeeds in `Javis603/token-monitor`. Only stable tags matching the root package version are eligible. The `cli-package` job tests the installed commands and uploads the tarball as the `cli-npm` Actions artifact. Its summary records the npm decision.

## First publication

A registry 404 or an npm staged placeholder (`latest` at `0.0.0-stage`) selects `bootstrap`. It leaves the artifact for a maintainer and skips automated publication. Confirm the package name or ownership and the Release tag and commit before continuing. If a build was staged earlier, compare its integrity with the final artifact. Never approve an outdated staged build. Resolve any pending submission for the same version before publishing.

1. Use an npm account with a verified email and two-factor authentication. Sign in with `npm login` and confirm the publishing identity with `npm whoami`.
2. Download and extract the `cli-npm` artifact from that Release run into a clean directory. Inspect its single tarball with `npm publish ./token-monitor-cli-*.tgz --access public --ignore-scripts --dry-run`.
3. When ready to make this version public, publish that same tarball with `npm publish ./token-monitor-cli-*.tgz --access public --ignore-scripts`. Do not publish the desktop checkout.
4. Check `npm view token-monitor-cli version repository.url`. Install the public package with `npm install -g token-monitor-cli@latest` and verify `tm --version`.

## Enable automatic releases

Set up [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) shortly before the **next new stable release**. A new configuration expires if its first successful trusted publish does not happen within two days. Recreate the configuration if it expires. Rerunning a published version will not validate it.

In npm package settings, add a GitHub Actions trusted publisher with these exact values.

| Field | Value |
| --- | --- |
| Organization or user | `Javis603` |
| Repository | `token-monitor` |
| Workflow filename | `release.yml` |
| Environment | Leave blank |
| Allowed action | Enable direct `npm publish` |

Only the isolated `cli-publish` job has OIDC write permission for npm. It verifies the tarball's SHA-512 digest and publishes it with the `latest` tag. No npm token secret is needed. Check the package version and provenance on npm after the first automated release.

## Retries

An identical published version is skipped. Different contents for an existing version fail the job. An older tag cannot intentionally move `latest` backwards. If npm authentication fails, check the trusted publisher settings and rerun the failed job. The desktop release is already public at that point. If a publish may have succeeded despite a network error, compare the registry integrity with the artifact before retrying.
