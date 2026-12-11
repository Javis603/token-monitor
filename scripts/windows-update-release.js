'use strict';

const { createPrivateKey, createPublicKey } = require('node:crypto');
const { copyFile, readFile, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { parseUpdateInfo } = require('electron-updater/out/providers/Provider');
const {
  BRIDGE_VERSION,
  WINDOWS_UPDATE_METADATA,
  signWindowsUpdateManifest,
  verifyWindowsInstaller,
  verifyWindowsUpdateManifest,
  windowsInstallerDigest,
  windowsInstallerName,
  windowsUpdatePublicKey
} = require('../src/electron/windowsUpdateManifest');

function releasePolicy(version, tag, mode = '') {
  windowsInstallerName(version);
  if (tag !== `v${version}`) throw new Error('Windows release tag does not match package.json');
  if (!['', 'signpath', 'manifest-only'].includes(mode)) {
    throw new Error('WINDOWS_AUTHENTICODE_MODE must be signpath or manifest-only');
  }
  const authenticode = mode !== 'manifest-only';
  const isBridge = version === BRIDGE_VERSION;
  if (isBridge && !authenticode) throw new Error('The Windows bridge requires SignPath Authenticode');
  return { authenticode, isBridge, signApplication: authenticode };
}

function releaseKeys(env) {
  const publicKey = windowsUpdatePublicKey(env.WINDOWS_UPDATE_PUBLIC_KEY);
  if (!env.WINDOWS_UPDATE_SIGNING_KEY) throw new Error('WINDOWS_UPDATE_SIGNING_KEY is required');
  const privateKey = createPrivateKey({
    key: Buffer.from(env.WINDOWS_UPDATE_SIGNING_KEY, 'base64'),
    format: 'der',
    type: 'pkcs8'
  });
  if (privateKey.asymmetricKeyType !== 'ed25519' || !publicKey.equals(createPublicKey(privateKey))) {
    throw new Error('Windows update signing key does not match the packaged public key');
  }
  return { publicKey, privateKey };
}

async function readWindowsUpdaterMetadata(directory) {
  const name = 'latest.yml';
  const path = join(directory, name);
  const yaml = await readFile(path, 'utf8');
  return { yaml, metadata: parseUpdateInfo(yaml, name, path) };
}

function verifyLegacyMetadata(metadata, manifest) {
  const installer = windowsInstallerName(manifest.version);
  const file = metadata.files?.[0];
  if (metadata.version !== manifest.version || metadata.files?.length !== 1
      || file?.url !== installer || file.sha512 !== manifest.sha512 || file.size !== manifest.size
      || metadata.path !== installer || metadata.sha512 !== manifest.sha512 || metadata.packages
      || metadata.stagingPercentage != null || metadata.minimumSystemVersion != null
      || (metadata.tag !== undefined && metadata.tag !== `v${manifest.version}`)) {
    throw new Error('latest.yml does not identify the verified Windows installer');
  }
}

async function stageWindowsUpdate({ directory, bridgeDirectory, version, policy, keys }) {
  const installer = windowsInstallerName(version);
  const digest = await windowsInstallerDigest(join(directory, installer));
  const manifest = { version, ...digest, authenticode: policy.authenticode };
  const current = await readWindowsUpdaterMetadata(directory);
  const { metadata } = current;
  verifyLegacyMetadata(metadata, manifest);
  const signed = signWindowsUpdateManifest(manifest, keys.privateKey);
  verifyWindowsUpdateManifest(signed, keys.publicKey);

  let legacy = current;
  if (!policy.isBridge) {
    const bridgeInstaller = windowsInstallerName(BRIDGE_VERSION);
    const bridge = verifyWindowsUpdateManifest(
      JSON.parse(await readFile(join(bridgeDirectory, WINDOWS_UPDATE_METADATA), 'utf8')),
      keys.publicKey
    );
    if (bridge.version !== BRIDGE_VERSION || !bridge.authenticode) {
      throw new Error('The original signed Windows bridge is required');
    }
    await verifyWindowsInstaller(join(bridgeDirectory, bridgeInstaller), bridge);
    legacy = await readWindowsUpdaterMetadata(bridgeDirectory);
    verifyLegacyMetadata(legacy.metadata, bridge);
    await copyFile(join(bridgeDirectory, bridgeInstaller), join(directory, bridgeInstaller));
    await copyFile(join(bridgeDirectory, bridgeInstaller + '.blockmap'), join(directory, bridgeInstaller + '.blockmap'));
  }

  // Older GitHub updaters derive both blockmap URLs from the installer's tag.
  // Keep the original bridge tag even when latest.yml is fetched from a later release.
  const bridgeTag = `v${BRIDGE_VERSION}`;
  const legacyYaml = legacy.metadata.tag === bridgeTag ? legacy.yaml : `${legacy.yaml.trimEnd()}\ntag: ${bridgeTag}\n`;
  await writeFile(join(directory, 'latest.yml'), legacyYaml);

  // JSON is valid YAML and keeps signature encoding independent of the emitter.
  // Electron-updater still reads the full changelog from the release feed.
  await writeFile(join(directory, WINDOWS_UPDATE_METADATA), JSON.stringify({
    ...signed,
    releaseDate: metadata.releaseDate
  }) + '\n');
}

async function main() {
  const { extractFile } = require('@electron/asar');
  const [command, directory, bridgeDirectory] = process.argv.slice(2);
  const { version } = require('../package.json');
  if (command === 'verify-package') {
    const packaged = JSON.parse(extractFile(directory, 'package.json').toString('utf8'));
    windowsUpdatePublicKey(process.env.WINDOWS_UPDATE_PUBLIC_KEY);
    if (packaged.windowsUpdatePublicKey !== process.env.WINDOWS_UPDATE_PUBLIC_KEY || packaged.version !== version) {
      throw new Error('Windows app.asar is missing the expected update public key or version');
    }
    return;
  }

  const policy = releasePolicy(version, process.env.GITHUB_REF_NAME, process.env.WINDOWS_AUTHENTICODE_MODE);
  const keys = releaseKeys(process.env);
  if (command === 'preflight') {
    console.log(`authenticode=${policy.authenticode}`);
    console.log(`sign_application=${policy.signApplication}`);
    console.log(`installer_only=${policy.isBridge}`);
    console.log(`artifact_configuration=${policy.isBridge ? 'installer-only' : 'initial'}`);
  } else if (command === 'stage' && directory && (policy.isBridge || bridgeDirectory)) {
    await stageWindowsUpdate({ directory, bridgeDirectory, version, policy, keys });
  } else {
    throw new Error('Expected preflight, verify-package <app.asar> or stage <directory> [bridge-directory]');
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { releaseKeys, releasePolicy, stageWindowsUpdate };
