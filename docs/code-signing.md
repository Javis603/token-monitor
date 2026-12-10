# Code signing policy

Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

## Signed artifacts

By default the release workflow Authenticode-signs Token Monitor's Windows application executable, installer (`Token-Monitor-Setup-*.exe`), and portable build (`Token-Monitor-*.exe`). The expected publisher is **SignPath Foundation**.

## Verify a download

In Windows Explorer, right-click the `.exe`, select **Properties**, then open **Digital Signatures**. The signer should be SignPath Foundation and Windows should report that the signature is valid.

You can also inspect both downloads in PowerShell:

```powershell
Get-AuthenticodeSignature ".\Token-Monitor-Setup-<version>.exe", ".\Token-Monitor-<version>.exe" | Format-List Path, Status, SignerCertificate, TimeStamperCertificate
```

An Authenticode-signed Token Monitor release should show `Valid` status, SignPath Foundation as the signer, and timestamp information.

After installation, the same check can be run against `Token Monitor.exe` in the application's installation directory.

## Signing controls

- Signing requests originate from the repository's [release workflow](../.github/workflows/release.yml), which builds on GitHub-hosted runners.
- Every production signing request requires manual approval in SignPath.
- The version-controlled [application](../.github/signpath/application-artifact-configuration.xml) and [release artifact](../.github/signpath/artifact-configuration.xml) configurations restrict signed files by exact path, product name, and product version.
- The application executable is signed before packaging; the resulting installer and any portable wrapper are signed afterward.
- Before publishing, the release workflow verifies each signature, the signer, and their timestamps.

## Windows update migration

Windows installations on versions through v0.108.0 use the legacy `latest.yml` and require the SignPath Foundation publisher. Windows v0.109.0 publishes the Authenticode-signed NSIS installer and leaves the bundled application executable unsigned. The release omits the portable build and makes one SignPath request using the [installer-only configuration](../.github/signpath/installer-only-artifact-configuration.xml). It introduces `windows-v2.yml`, whose Ed25519 signature binds the release version, installer SHA-512 and byte size, and whether Authenticode is required. The app verifies the installed update channel's signature and checks the pending installer again before launch.

Register the configuration under the slug `installer-only` in the SignPath project before releasing v0.109.0. When using the local approval watcher, pass `--expect installer-only`.

Every later release mirrors the original v0.109.0 installer, its blockmap, and its `latest.yml`. Keep the original release published. Old clients still see v0.109.0 first after a long absence, while installations from v0.109.0 onward check the new channel. Windows differential updates continue to use the installer blockmaps.

Set the repository variable `WINDOWS_UPDATE_PUBLIC_KEY` to the base64 Ed25519 SPKI DER public key and the repository secret `WINDOWS_UPDATE_SIGNING_KEY` to the base64 PKCS#8 DER private key. Build preflight checks the pair and verifies the public key in the packaged app before submitting to SignPath. Preserve the key across releases. Changing it requires a migration from installations that already trust it.

After publishing v0.109.0, set the repository variable `WINDOWS_AUTHENTICODE_MODE` to `manifest-only` to publish Windows builds during a SignPath outage. The signed manifest and matching installer hash are still required for in-app updates. Windows policies can block executables without Authenticode, including unsigned installers launched from the app. Portable builds require manual replacement. Clear the variable or set it to `signpath` to resume Authenticode signing.

## Team roles

- Committers and reviewers: [@Javis603](https://github.com/Javis603)
- Approvers: [@Javis603](https://github.com/Javis603)

## Privacy

- Privacy policy: [Token Monitor privacy policy](privacy.md)
