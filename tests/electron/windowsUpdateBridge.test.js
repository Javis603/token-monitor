'use strict';

const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, join } = require('node:path');
const { test } = require('node:test');
const { serializeToYaml } = require('builder-util');
const { NsisUpdater } = require('electron-updater/out/NsisUpdater');
const { parseUpdateInfo } = require('electron-updater/out/providers/Provider');
const { configureWindowsUpdateProvider } = require('../../src/electron/windowsUpdateProvider');
const {
  signWindowsUpdateManifest,
  verifyWindowsUpdateManifest,
  windowsInstallerDigest,
  windowsInstallerName
} = require('../../src/electron/windowsUpdateManifest');
const { releaseKeys, releasePolicy, stageWindowsUpdate } = require('../../scripts/windows-update-release');

const ownerRepo = 'Javis603/token-monitor';
const channel = 'latest.yml';
const keyPair = generateKeyPairSync('ed25519');
const publicKey = keyPair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const privateKey = keyPair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');

async function tempDir(t) {
  const directory = await mkdtemp(join(tmpdir(), 'token-monitor-windows-update-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function makeRelease(directory, version, mode, bridgeDirectory) {
  await mkdir(directory);
  const name = windowsInstallerName(version);
  const installer = join(directory, name);
  await writeFile(installer, `Installer bytes for ${version}`);
  await writeFile(installer + '.blockmap', `Blockmap for ${version}`);
  const digest = await windowsInstallerDigest(installer);
  await writeFile(join(directory, 'latest.yml'), [
    `version: ${version}`,
    'files:',
    `  - url: ${name}`,
    `    sha512: ${digest.sha512}`,
    `    size: ${digest.size}`,
    `path: ${name}`,
    `sha512: ${digest.sha512}`,
    ''
  ].join('\n'));
  const policy = releasePolicy(version, 'v' + version, mode);
  const keys = releaseKeys({ WINDOWS_UPDATE_PUBLIC_KEY: publicKey, WINDOWS_UPDATE_SIGNING_KEY: privateKey });
  await stageWindowsUpdate({ directory, bridgeDirectory, version, policy, keys });
  return installer;
}

async function createUpdater(t, {
  version, latestVersion, release, download = copyFile,
  assetVersion = latestVersion, assets = release
}) {
  const directory = await tempDir(t);
  const updater = new NsisUpdater(null, {
    version,
    isPackaged: true,
    whenReady: async () => {},
    name: 'Token Monitor',
    userDataPath: directory,
    baseCachePath: directory
  });
  updater._testOnlyOptions = { platform: 'win32' };
  updater.logger = null;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.disableDifferentialDownload = true;
  const configPath = join(directory, 'app-update.yml');
  await writeFile(configPath, JSON.stringify({
    provider: 'github',
    owner: 'Javis603',
    repo: 'token-monitor',
    publisherName: 'SignPath Foundation',
    updaterCacheDirName: 'update-cache'
  }));
  updater.updateConfigPath = configPath;

  const requested = [];
  const latestTag = 'v' + latestVersion;
  const base = `/${ownerRepo}/releases`;
  updater.httpExecutor = {
    async request({ path }) {
      requested.push(path);
      if (path === base + '.atom') {
        return `<feed><entry><link href="https://github.com${base}/tag/${latestTag}"/>
          <title>Release ${latestTag}</title><content>Release notes</content></entry></feed>`;
      }
      if (path === base + '/latest') return JSON.stringify({ tag_name: latestTag });
      assert.equal(path, `${base}/download/${latestTag}/${channel}`);
      return readFile(join(release, channel), 'utf8');
    },
    async download(url, destination) {
      requested.push(url.pathname);
      assert.ok(url.pathname.startsWith(`${base}/download/v${assetVersion}/`));
      await download(join(assets, basename(url.pathname)), destination);
    }
  };
  return { updater, requested };
}

test('a delayed Windows 0.108 client follows later metadata to the original signed 0.109 installer', async (t) => {
  const root = await tempDir(t);
  const bridge = join(root, 'bridge');
  const release = join(root, 'later');
  const original = await makeRelease(bridge, '0.109.0', '');
  await makeRelease(release, '0.112.0', 'manifest-only', bridge);
  await assert.rejects(readFile(join(release, basename(original))), { code: 'ENOENT' });
  await assert.rejects(readFile(join(release, basename(original) + '.blockmap')), { code: 'ENOENT' });
  const { updater, requested } = await createUpdater(t, {
    version: '0.108.0', latestVersion: '0.112.0', release,
    assetVersion: '0.109.0', assets: bridge
  });
  let checks = 0;
  updater.verifyUpdateCodeSignature = async (names, installer) => {
    checks++;
    assert.deepEqual(names, ['SignPath Foundation']);
    assert.deepEqual(await readFile(installer), await readFile(original));
    return null;
  };
  const { updateInfo } = await updater.checkForUpdates();
  assert.equal(updateInfo.version, '0.109.0');
  const { provider } = updater.updateInfoAndProvider;
  const [{ url }] = provider.resolveFiles(updateInfo);
  const releaseBase = `/${ownerRepo}/releases/download`;
  const [previousBlockmap, bridgeBlockmap] = await provider.getBlockMapFiles(url, '0.108.0', '0.109.0');
  assert.equal(previousBlockmap.pathname, `${releaseBase}/v0.108.0/Token-Monitor-Setup-0.108.0.exe.blockmap`);
  assert.equal(bridgeBlockmap.pathname, `${releaseBase}/v0.109.0/Token-Monitor-Setup-0.109.0.exe.blockmap`);
  await updater.downloadUpdate();
  assert.equal(checks, 1);
  assert.ok(requested.includes(`${releaseBase}/v0.112.0/latest.yml`));
  assert.ok(requested.includes(`${releaseBase}/v0.109.0/Token-Monitor-Setup-0.109.0.exe`));
  const { tokenMonitorUpdate, ...legacy } = parseUpdateInfo(await readFile(join(release, channel), 'utf8'), channel, release);
  assert.equal(legacy.path, basename(original));
  assert.equal(verifyWindowsUpdateManifest(tokenMonitorUpdate, keyPair.publicKey).version, '0.112.0');
  await assert.rejects(readFile(join(release, 'windows-v2.yml')), { code: 'ENOENT' });
});

test('0.109 reads the signed update in latest.yml and verifies a cached installer before starting it', async (t) => {
  const root = await tempDir(t);
  const bridge = join(root, 'bridge');
  const release = join(root, 'later');
  await makeRelease(bridge, '0.109.0', 'signpath');
  await makeRelease(release, '0.112.0', 'manifest-only', bridge);
  const { updater, requested } = await createUpdater(t, {
    version: '0.109.0', latestVersion: '0.112.0', release
  });
  updater.verifyUpdateCodeSignature = async () => assert.fail('Manifest-only release should not require Authenticode');
  const verifyPending = configureWindowsUpdateProvider(updater, publicKey);
  const { updateInfo, isUpdateAvailable } = await updater.checkForUpdates();
  assert.equal(isUpdateAvailable, true);
  assert.equal(updateInfo.version, '0.112.0');
  assert.equal(updateInfo.releaseNotes, 'Release notes');
  await assert.rejects(verifyPending('0.112.0'), /No verified Windows installer/);
  const [installer] = await updater.downloadUpdate();
  await verifyPending('0.112.0');
  const assetPath = `/${ownerRepo}/releases/download/v0.112.0/Token-Monitor-Setup-0.112.0.exe`;
  assert.ok(requested.includes(assetPath));
  await writeFile(installer, 'wrong installer bytes');
  await assert.rejects(verifyPending('0.112.0'), /differs from the signed update manifest/);
  assert.equal(requested.filter(path => path === assetPath).length, 1);
  await updater.downloadUpdate();
  assert.equal(requested.filter(path => path === assetPath).length, 2);
  await verifyPending('0.112.0');
});

test('the signed channel rejects stale versions, wrong signatures, and modified downloads', async (t) => {
  const root = await tempDir(t);
  const bridge = join(root, 'bridge');
  const release = join(root, 'later');
  await makeRelease(bridge, '0.109.0', 'signpath');
  await makeRelease(release, '0.112.0', 'signpath', bridge);
  const { updater: newer } = await createUpdater(t, { version: '0.113.0', latestVersion: '0.112.0', release });
  configureWindowsUpdateProvider(newer, publicKey);
  assert.equal((await newer.checkForUpdates()).isUpdateAvailable, false);

  const matching = { version: '0.109.0', latestVersion: '0.112.0', release };
  const { updater } = await createUpdater(t, {
    ...matching,
    download: async (_source, destination) => writeFile(destination, 'modified bytes')
  });
  updater.verifyUpdateCodeSignature = async () => assert.fail('A modified installer must fail before Authenticode');
  configureWindowsUpdateProvider(updater, publicKey);
  await updater.checkForUpdates();
  await assert.rejects(updater.downloadUpdate(), /differs from the signed update manifest/);

  const { updater: signed } = await createUpdater(t, matching);
  let signedChecks = 0;
  signed.verifyUpdateCodeSignature = async () => { signedChecks++; return null; };
  configureWindowsUpdateProvider(signed, publicKey);
  await signed.checkForUpdates();
  await signed.downloadUpdate();
  assert.equal(signedChecks, 1);

  const file = join(release, channel);
  const { tokenMonitorUpdate, ...legacy } = parseUpdateInfo(await readFile(file, 'utf8'), channel, file);
  const invalid = { ...tokenMonitorUpdate, signature: Buffer.alloc(64).toString('base64') };
  await writeFile(file, serializeToYaml({ ...legacy, tokenMonitorUpdate: invalid }));
  await assert.rejects(signed.checkForUpdates(), /Invalid Windows update manifest signature/);
  await writeFile(file, serializeToYaml(legacy));
  await assert.rejects(signed.checkForUpdates(), /Invalid Windows update encoding/);
});

test('rejects a valid manifest when its version differs from the discovered GitHub tag', async (t) => {
  const root = await tempDir(t);
  const bridge = join(root, 'bridge');
  const release = join(root, 'later');
  await makeRelease(bridge, '0.109.0', 'signpath');
  await makeRelease(release, '0.112.0', 'manifest-only', bridge);
  const file = join(release, channel);
  const envelope = parseUpdateInfo(await readFile(file, 'utf8'), channel, file);
  await writeFile(file, serializeToYaml({ ...envelope, tag: 'v0.112.0' }));
  const { updater } = await createUpdater(t, {
    version: '0.109.0', latestVersion: '0.113.0', release
  });
  configureWindowsUpdateProvider(updater, publicKey);
  await assert.rejects(updater.checkForUpdates(), /manifest version differs from the release tag/);
});

test('Windows v0.109.0 signs its application and installer and later releases support manifest-only mode', () => {
  assert.deepEqual(releasePolicy('0.109.0', 'v0.109.0', 'signpath'), {
    authenticode: true, isBridge: true, signApplication: true
  });
  assert.deepEqual(releasePolicy('0.110.0', 'v0.110.0', ''), {
    authenticode: true, isBridge: false, signApplication: true
  });
  assert.deepEqual(releasePolicy('0.110.0', 'v0.110.0', 'manifest-only'), {
    authenticode: false, isBridge: false, signApplication: false
  });
});

test('the bridge requires Authenticode and staging rejects replacement bridge bytes', async (t) => {
  assert.throws(() => releasePolicy('0.109.0', 'v0.109.0', 'manifest-only'), /requires SignPath Authenticode/);
  assert.throws(() => releasePolicy('0.109.0', 'v0.110.0', ''), /tag does not match/);
  const otherKey = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  assert.throws(() => releaseKeys({ WINDOWS_UPDATE_PUBLIC_KEY: otherKey, WINDOWS_UPDATE_SIGNING_KEY: privateKey }), /does not match/);
  const envelope = signWindowsUpdateManifest({
    version: '0.110.0', size: 1, sha512: Buffer.alloc(64).toString('base64'), authenticode: false
  }, keyPair.privateKey);
  await assert.rejects(async () => verifyWindowsUpdateManifest(envelope, generateKeyPairSync('ed25519').publicKey), /signature/);

  const root = await tempDir(t);
  const bridge = join(root, 'bridge');
  const installer = await makeRelease(bridge, '0.109.0', '');
  await writeFile(installer, 'replacement bytes');
  await assert.rejects(makeRelease(join(root, 'later'), '0.112.0', '', bridge), /differs from the signed update manifest/);
});
