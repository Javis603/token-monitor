// @ts-check
'use strict';

const { createHash, createPublicKey, sign, verify } = require('node:crypto');
const { createReadStream } = require('node:fs');
const semver = /** @type {{valid: (version: string) => string | null, lt: (a: string, b: string) => boolean}} */ (
  // @ts-expect-error semver has no type declarations in this project.
  require('semver')
);

const BRIDGE_VERSION = '0.109.0';
const WINDOWS_UPDATE_CHANNEL = 'windows-v2';
const WINDOWS_UPDATE_METADATA = WINDOWS_UPDATE_CHANNEL + '.yml';
const SIGNED_CONTEXT = Buffer.from('Token Monitor Windows update manifest v1\0');

/** @typedef {{version: string, size: number, sha512: string, authenticode: boolean}} WindowsUpdateManifest */

/** @param {string} version */
function windowsInstallerName(version) {
  if (!/^\d+\.\d+\.\d+$/.test(version) || semver.valid(version) !== version || semver.lt(version, BRIDGE_VERSION)) {
    throw new Error('Invalid Windows update version');
  }
  return `Token-Monitor-Setup-${version}.exe`;
}

/** @param {unknown} value @param {number} maxLength */
function readBase64(value, maxLength) {
  if (typeof value !== 'string' || value.length > maxLength) {
    throw new Error('Invalid Windows update encoding');
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length === 0 || bytes.toString('base64') !== value) {
    throw new Error('Invalid Windows update encoding');
  }
  return bytes;
}

/** @param {unknown} value */
function windowsUpdatePublicKey(value) {
  const key = createPublicKey({ key: readBase64(value, 60), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Windows update key must be Ed25519');
  return key;
}

/** @param {unknown} value @returns {WindowsUpdateManifest} */
function readManifest(value) {
  const { version, size, sha512, authenticode } = /** @type {Partial<WindowsUpdateManifest>} */ (value || {});
  if (typeof version !== 'string' || typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0
      || typeof sha512 !== 'string' || readBase64(sha512, 88).length !== 64 || typeof authenticode !== 'boolean') {
    throw new Error('Invalid Windows update manifest');
  }
  windowsInstallerName(version);
  if (version === BRIDGE_VERSION && !authenticode) throw new Error('The Windows bridge requires Authenticode');
  return { version, size, sha512, authenticode };
}

/** @param {unknown} value @param {import('node:crypto').KeyObject} publicKey */
function verifyWindowsUpdateManifest(value, publicKey) {
  const { payload, signature } = /** @type {{payload?: unknown, signature?: unknown}} */ (value || {});
  const bytes = readBase64(payload, 512);
  const signatureBytes = readBase64(signature, 88);
  if (!verify(null, Buffer.concat([SIGNED_CONTEXT, bytes]), publicKey, signatureBytes)) {
    throw new Error('Invalid Windows update manifest signature');
  }
  return readManifest(JSON.parse(bytes.toString('utf8')));
}

/** @param {WindowsUpdateManifest} manifest @param {import('node:crypto').KeyObject} privateKey */
function signWindowsUpdateManifest(manifest, privateKey) {
  const bytes = Buffer.from(JSON.stringify(readManifest(manifest)));
  return {
    payload: bytes.toString('base64'),
    signature: sign(null, Buffer.concat([SIGNED_CONTEXT, bytes]), privateKey).toString('base64')
  };
}

/** @param {string} installerPath */
async function windowsInstallerDigest(installerPath) {
  const hash = createHash('sha512');
  let size = 0;
  for await (const chunk of createReadStream(installerPath)) {
    size += chunk.length;
    hash.update(chunk);
  }
  return { size, sha512: hash.digest('base64') };
}

/** @param {string} path @param {{size: number, sha512: string}} expected */
async function verifyWindowsInstaller(path, expected) {
  const digest = await windowsInstallerDigest(path);
  if (digest.size !== expected.size || digest.sha512 !== expected.sha512) {
    throw new Error('Windows installer differs from the signed update manifest');
  }
}

module.exports = {
  BRIDGE_VERSION,
  WINDOWS_UPDATE_CHANNEL,
  WINDOWS_UPDATE_METADATA,
  signWindowsUpdateManifest,
  verifyWindowsInstaller,
  verifyWindowsUpdateManifest,
  windowsInstallerDigest,
  windowsInstallerName,
  windowsUpdatePublicKey
};
