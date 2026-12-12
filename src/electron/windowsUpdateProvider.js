// @ts-check
'use strict';

const { rm } = require('node:fs/promises');
const { GitHubProvider } = require('electron-updater/out/providers/GitHubProvider');
const {
  verifyWindowsInstaller,
  verifyWindowsUpdateManifest,
  windowsInstallerName,
  windowsUpdatePublicKey
} = require('./windowsUpdateManifest');

/** @typedef {import('./windowsUpdateManifest').WindowsUpdateManifest} WindowsUpdateManifest */

/**
 * Keep GitHub's release discovery, full changelog and differential downloads.
 * Only the authenticated fields can select a version, filename or installer.
 * @param {import('electron-updater').NsisUpdater} updater
 * @param {string} publicKeyText
 */
function configureWindowsUpdateProvider(updater, publicKeyText) {
  const publicKey = windowsUpdatePublicKey(publicKeyText);
  /** @type {WindowsUpdateManifest | undefined} */
  let currentManifest;
  /** @type {import('electron-updater/out/types').UpdateDownloadedEvent | undefined} */
  let downloaded;
  updater.on('update-downloaded', (event) => { downloaded = event; });
  const verifyAuthenticode = updater.verifyUpdateCodeSignature.bind(updater);

  class SignedWindowsProvider extends GitHubProvider {
    /** @type {string | undefined} */
    discoveredTag;

    /**
     * @param {import('builder-util-runtime').CustomPublishOptions} options
     * @param {import('electron-updater').AppUpdater} updater
     * @param {import('electron-updater/out/providers/Provider').ProviderRuntimeOptions} runtimeOptions
     */
    constructor(options, updater, runtimeOptions) {
      super({ provider: 'github', owner: options.owner, repo: options.repo }, updater, runtimeOptions);
    }

    /** @type {GitHubProvider['httpRequest']} */
    async httpRequest(url, headers, cancellationToken) {
      const response = await super.httpRequest(url, headers, cancellationToken);
      // GitHubProvider merges the metadata over its discovered tag. Capture
      // the tag from the release lookup before the metadata has been parsed.
      if (url.pathname === `/${this.options.owner}/${this.options.repo}/releases/latest` && response !== null) {
        this.discoveredTag = JSON.parse(response).tag_name;
      }
      return response;
    }

    async getLatestVersion() {
      this.discoveredTag = undefined;
      const release = await super.getLatestVersion();
      const { tokenMonitorUpdate } = /** @type {typeof release & {tokenMonitorUpdate?: {releaseDate?: unknown}}} */ (release);
      const manifest = verifyWindowsUpdateManifest(tokenMonitorUpdate, publicKey);
      const tag = `v${manifest.version}`;
      if (this.discoveredTag !== tag) throw new Error('Windows update manifest version differs from the release tag');
      currentManifest = manifest;
      return {
        tag,
        version: manifest.version,
        files: [{ url: windowsInstallerName(manifest.version), size: manifest.size, sha512: manifest.sha512 }],
        path: windowsInstallerName(manifest.version),
        sha512: manifest.sha512,
        releaseDate: typeof tokenMonitorUpdate?.releaseDate === 'string' ? tokenMonitorUpdate.releaseDate : '',
        releaseName: release.releaseName,
        releaseNotes: release.releaseNotes
      };
    }
  }

  updater.setFeedURL({
    provider: 'custom',
    updateProvider: SignedWindowsProvider,
    owner: 'Javis603',
    repo: 'token-monitor'
  });
  updater.allowPrerelease = false;
  updater.allowDowngrade = false;
  updater.disableWebInstaller = true;
  updater.verifyUpdateCodeSignature = async (publisherNames, installerPath) => {
    const manifest = currentManifest;
    if (!manifest) return 'Windows update manifest has not been verified';
    await verifyWindowsInstaller(installerPath, manifest);
    return manifest.authenticode ? verifyAuthenticode(publisherNames, installerPath) : null;
  };

  // electron-updater can reuse a cached download without running its signature
  // callback. Verify the actual pending file again before handing it to Windows.
  return async function verifyPendingInstaller(/** @type {string} */ version) {
    const manifest = currentManifest;
    if (manifest?.version !== version || downloaded?.version !== version || downloaded.sha512 !== manifest.sha512) {
      throw new Error('No verified Windows installer for the pending update');
    }
    const installerPath = downloaded.downloadedFile;
    try {
      await verifyWindowsInstaller(installerPath, manifest);
    } catch (error) {
      downloaded = undefined;
      // Within the current process electron-updater only checks whether its
      // cached installer still exists. Remove an unverified file before retry.
      await rm(installerPath, { force: true });
      throw error;
    }
  };
}

module.exports = { configureWindowsUpdateProvider };
