# Code signing policy

Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

## Signed artifacts

Windows releases ship an NSIS installer (`Token-Monitor-Setup-*.exe`). By default, the release workflow Authenticode-signs both the installer and the application executable it contains. The expected publisher is **SignPath Foundation**.

## Verify a download

In Windows Explorer, right-click the `.exe`, select **Properties**, then open **Digital Signatures**. The signer should be SignPath Foundation and Windows should report that the signature is valid.

You can also inspect the installer in PowerShell:

```powershell
Get-AuthenticodeSignature ".\Token-Monitor-Setup-<version>.exe" | Format-List Path, Status, SignerCertificate, TimeStamperCertificate
```

An Authenticode-signed Token Monitor release should show `Valid` status, SignPath Foundation as the signer, and timestamp information.

After installation, the same check can be run against `Token Monitor.exe` in the application's installation directory.

## Signing controls

- Signing requests originate from the repository's [release workflow](../.github/workflows/release.yml), which builds on GitHub-hosted runners.
- Every production signing request requires manual approval in SignPath.
- The version-controlled [application](../.github/signpath/application-artifact-configuration.xml) and [installer-only](../.github/signpath/installer-only-artifact-configuration.xml) configurations restrict signed files by exact path, product name, and product version.
- SignPath signs the application executable before packaging. It signs the NSIS installer in a second request.
- Before publishing, the release workflow verifies each signature, the signer, and their timestamps.

## Windows update migration

Windows installations on versions through v0.108.0 use the top-level fields in `latest.yml` and require the SignPath Foundation publisher. The v0.109.0 bridge requires both SignPath signatures. Installations from v0.109.0 onward read the `tokenMonitorUpdate` section of `latest.yml`. Its Ed25519 signature binds the release version, installer SHA-512 and byte size, and whether Authenticode is required. The app checks the pending installer again before launch.

Register the configuration under the slug `installer-only` in the SignPath project. For releases using Authenticode, pass `--expect application,installer-only` to the local approval watcher.

Keep the original v0.109.0 release published with its installer and blockmap. In later releases, the top-level fields of `latest.yml` pin the bridge tag so older clients resolve its original installer and the differential blockmaps. The `tokenMonitorUpdate` section describes the current release.

Set the repository variable `WINDOWS_UPDATE_PUBLIC_KEY` to the base64 Ed25519 SPKI DER public key and the repository secret `WINDOWS_UPDATE_SIGNING_KEY` to the base64 PKCS#8 DER private key. Build preflight checks the pair and verifies the public key in the packaged app before submitting to SignPath. Preserve the key across releases. Changing it requires a migration from installations that already trust it.

After publishing v0.109.0, set the repository variable `WINDOWS_AUTHENTICODE_MODE` to `manifest-only` to publish Windows builds during a SignPath outage. The signed manifest and matching installer hash are still required for in-app updates. Windows policies can block executables without Authenticode, including unsigned installers launched from the app. Clear the variable or set it to `signpath` to resume Authenticode signing.

## Team roles

- Committers and reviewers: [@Javis603](https://github.com/Javis603)
- Approvers: [@Javis603](https://github.com/Javis603)

## Privacy

- Privacy policy: [Token Monitor privacy policy](privacy.md)
