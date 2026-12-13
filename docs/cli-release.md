# Publishing Token Monitor CLI

The [Release workflow](../.github/workflows/release.yml) packages `token-monitor-cli` after the desktop GitHub Release succeeds in `Javis603/token-monitor`. Only stable tags matching the root package version are eligible. The `cli-package` job tests the installed commands and uploads the tarball as the `cli-npm` Actions artifact. Its summary records the npm decision.

## Package the CLI manually

Open **Actions → Package CLI → Run workflow** and select the branch to build. Use `main` for a first publication after the intended changes have merged. The [packaging workflow](../.github/workflows/cli-package.yml) runs the same CLI tests, build and installation checks as a stable release. The version comes from the selected commit’s `package.json`. A manual run needs no tag or npm credentials and only uploads the `cli-npm` artifact. It never publishes to npm or builds the desktop app.

Check the source commit in the run summary. After extracting the artifact, compare `shasum -a 512 token-monitor-cli-*.tgz` with the summary before using it.

## First publication

A registry 404 or an npm staged placeholder (`latest` at `0.0.0-stage`) selects `bootstrap`. It leaves the artifact for a maintainer and skips automated publication. Confirm the package name or ownership and the source commit (and tag for a Release run) before continuing. If a build was staged earlier, compare its integrity with the final artifact. Never approve an outdated staged build. Resolve any pending submission for the same version before publishing.

1. Use an npm account with a verified email and two-factor authentication. Sign in with `npm login` and confirm the publishing identity with `npm whoami`.
2. Download and extract the `cli-npm` artifact from the verified Package CLI or Release run into a clean directory. Inspect its single tarball with `npm publish ./token-monitor-cli-*.tgz --access public --ignore-scripts --dry-run`.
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

## Publish the CLI without a desktop release

After the first npm publication and trusted publisher setup, open **Actions → Release → Run workflow**. Select `main` and enter the exact stable version already in `package.json`, without a leading `v`. This requests a public npm release. Use **Package CLI** for a test build.

The manual Release run skips desktop builds and GitHub Release creation. It shares the tag workflow's CLI tests, registry checks, artifact verification and trusted publisher. It cannot bump the version or overwrite an existing version. Check the run summary for the publication decision.

## Retries

An identical published version is skipped. Different contents for an existing version fail the job. An older tag cannot intentionally move `latest` backwards. If npm authentication fails, check the trusted publisher settings and rerun the failed job. The desktop release is already public at that point. If a publish may have succeeded despite a network error, compare the registry integrity with the artifact before retrying.
