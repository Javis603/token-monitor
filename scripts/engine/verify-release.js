// @ts-check
'use strict';

const { createHash, createPublicKey, verify } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { engineHash } = require('./identity');
const { TARGETS, assetName } = require('./targets');

const PUBLIC_KEY_PATH = path.join(__dirname, 'manifest-public.pem');
const MANIFEST = 'manifest.json';
const SIGNATURE = MANIFEST + '.sig';
const HASH = /^[a-f0-9]{64}$/;

/** @param {string} dir @param {string} name */
function readAsset(dir, name) {
  const file = path.join(dir, name);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || !stat.size) throw new Error('Invalid engine asset: ' + name);
  return fs.readFileSync(file);
}

/** @param {string[]} actual @param {readonly string[]} expected */
function exactSet(actual, expected) {
  const missing = expected.filter(name => !actual.includes(name));
  if (missing.length) throw new Error('Missing engine targets or assets: ' + missing.join(', '));
  if (actual.length !== expected.length) {
    const extra = actual.filter(name => !expected.includes(name));
    throw new Error('Unexpected engine targets or assets: ' + extra.join(', '));
  }
}

/** @param {Buffer} bytes */
function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** @param {string} dir @param {string} expectedHash */
function createManifest(dir, expectedHash) {
  if (!HASH.test(expectedHash)) throw new Error('Invalid engine hash');
  exactSet(fs.readdirSync(dir), TARGETS.map(assetName));
  const targets = Object.fromEntries(TARGETS.map(target => {
    const asset = assetName(target);
    return [target, { asset, sha256: sha256(readAsset(dir, asset)) }];
  }));
  return Buffer.from(JSON.stringify({ schemaVersion: 1, engineHash: expectedHash, targets }, null, 2) + '\n');
}

/**
 * Authenticate the exact downloaded bytes before interpreting any fields.
 * Never derive a filesystem path from the supplied manifest.
 * @param {Buffer} bytes @param {Buffer} signature @param {string} expectedHash
 * @param {import('node:crypto').KeyObject} key
 */
function verifyManifest(bytes, signature, expectedHash, key) {
  if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519' || !verify(null, bytes, key, signature)) {
    throw new Error('Invalid Ed25519 manifest signature');
  }
  const manifest = JSON.parse(bytes.toString('utf8'));
  if (manifest?.schemaVersion !== 1) throw new Error('Unsupported engine manifest schema');
  if (!HASH.test(expectedHash) || manifest.engineHash !== expectedHash) throw new Error('Engine hash mismatch');
  exactSet(Object.keys(manifest.targets ?? {}), TARGETS);
  for (const target of TARGETS) {
    const entry = manifest.targets[target];
    if (entry?.asset !== assetName(target) || typeof entry.sha256 !== 'string' || !HASH.test(entry.sha256)) {
      throw new Error('Invalid manifest entry for ' + target);
    }
  }
  return manifest;
}

/**
 * A publisher can retain the verified bytes so a later file change cannot affect an upload.
 * @param {string} dir @param {string} expectedHash @param {import('node:crypto').KeyObject} [key]
 * @param {Map<string, Buffer>} [snapshot]
 */
function verifyRelease(dir, expectedHash, key = createPublicKey(fs.readFileSync(PUBLIC_KEY_PATH)), snapshot) {
  exactSet(fs.readdirSync(dir), [...TARGETS.map(assetName), MANIFEST, SIGNATURE]);
  const bytes = readAsset(dir, MANIFEST);
  const signature = readAsset(dir, SIGNATURE);
  const manifest = verifyManifest(bytes, signature, expectedHash, key);
  snapshot?.set(MANIFEST, bytes);
  snapshot?.set(SIGNATURE, signature);
  for (const target of TARGETS) {
    const asset = assetName(target);
    const binary = readAsset(dir, asset);
    if (sha256(binary) !== manifest.targets[target].sha256) throw new Error('SHA-256 mismatch for ' + target);
    snapshot?.set(asset, binary);
  }
  return manifest;
}

if (require.main === module) verifyRelease(process.argv[2], engineHash());
module.exports = { MANIFEST, SIGNATURE, PUBLIC_KEY_PATH, createManifest, verifyManifest, verifyRelease };
