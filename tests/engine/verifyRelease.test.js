'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, sign } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TARGETS, assetName } = require('../../scripts/engine/targets');
const { MANIFEST, SIGNATURE, createManifest, verifyRelease, verifyManifest } = require('../../scripts/engine/verify-release');

const hash = 'a'.repeat(64);
function release(t) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-signed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const target of TARGETS) fs.writeFileSync(path.join(dir, assetName(target)), target);
  const bytes = createManifest(dir, hash);
  const signature = sign(null, bytes, privateKey);
  fs.writeFileSync(path.join(dir, MANIFEST), bytes);
  fs.writeFileSync(path.join(dir, SIGNATURE), signature);
  return { bytes, signature, dir, publicKey, privateKey };
}

test('nine Ed25519-authenticated assets verify against the expected source hash', t => {
  const { dir, publicKey, bytes } = release(t);
  assert.deepEqual(verifyRelease(dir, hash, publicKey), JSON.parse(bytes));
  assert.throws(() => verifyRelease(dir, 'b'.repeat(64), publicKey), /hash mismatch/);
  assert.throws(() => verifyRelease(dir, hash, generateKeyPairSync('ed25519').publicKey), /signature/);
  fs.appendFileSync(path.join(dir, MANIFEST), '\n');
  assert.throws(() => verifyRelease(dir, hash, publicKey), /signature/);
});

test('signed invalid schema, missing, extra, substituted or unsafe targets are rejected', t => {
  const { publicKey, privateKey, bytes } = release(t);
  for (const change of [
    m => { m.schemaVersion = 2; },
    m => { delete m.targets['darwin-x64']; },
    m => { m.targets['linux-ia32'] = {}; },
    m => { m.targets['linux-arm64'].asset = '../evil'; },
    m => { m.targets['linux-arm64'].asset = assetName('linux-x64'); },
    m => { m.targets['linux-arm64'].sha256 = 'abcd'; }
  ]) {
    const manifest = JSON.parse(bytes);
    change(manifest);
    const invalid = Buffer.from(JSON.stringify(manifest));
    assert.throws(() => verifyManifest(invalid, sign(null, invalid, privateKey), hash, publicKey), /schema|targets|entry/);
  }
});

test('rejects modified, absent and extra files even with a valid signature', t => {
  const { dir, publicKey } = release(t);
  const asset = path.join(dir, assetName('win32-arm64'));
  fs.appendFileSync(asset, 'modified');
  assert.throws(() => verifyRelease(dir, hash, publicKey), /SHA-256/);
  fs.writeFileSync(path.join(dir, 'latest.yml'), 'desktop metadata');
  assert.throws(() => verifyRelease(dir, hash, publicKey), /assets/);
  fs.unlinkSync(asset);
  assert.throws(() => verifyRelease(dir, hash, publicKey), /assets/);
});

test('signature bytes must remain intact', t => {
  const { bytes, signature, publicKey } = release(t);
  signature[0] ^= 1;
  assert.throws(() => verifyManifest(bytes, signature, hash, publicKey), /signature/);
});

test('only exact non-draft prereleases qualify for remote verification', () => {
  const { validateRelease } = require('../../scripts/engine/check-published');
  const tag = 'engine-' + hash;
  const release = {
    tag_name: tag, draft: false, prerelease: true,
    assets: [...TARGETS.map(assetName), MANIFEST, SIGNATURE].map(name => ({ name }))
  };
  validateRelease(release, tag);
  for (const change of [{ tag_name: 'v1.0.0' }, { draft: true }, { prerelease: false },
    { assets: release.assets.slice(1) }, { assets: [...release.assets, { name: 'latest.yml' }] }]) {
    assert.throws(() => validateRelease({ ...release, ...change }, tag), /incomplete engine release/);
  }
});
