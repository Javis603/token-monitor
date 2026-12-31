'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { configureWindowsUpdateProvider } = require('../../src/electron/windowsUpdateProvider');
const { signWindowsUpdateManifest } = require('../../src/electron/windowsUpdateManifest');
const { parseTag, parseLatestReleasePayload, latestFromUpdaterInfo, extractUpdaterReleaseHistory } = require('../../src/shared/appUpdater');

const engine = 'engine-' + 'a1'.repeat(32);
const version = '0.120.0';
const desktop = 'v' + version;

test('engine publication only writes to Packages and leaves desktop releases and Git tags alone', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '../../.github/workflows/engine-publish.yml'), 'utf8');
  assert.match(workflow, /packages: write/);
  assert.match(workflow, /node scripts\/engine\/publish-oci\.js dist/);
  assert.match(workflow, /node scripts\/engine\/check-published\.js --require-existing/);
  assert.doesNotMatch(workflow, /contents: write|gh release|git (?:tag|push)|\/releases\//);
});

test('desktop tag, latest and changelog parsers ignore engine prereleases', () => {
  assert.equal(parseTag(engine), null);
  assert.equal(parseLatestReleasePayload({ tag_name: engine, prerelease: true }), null);
  assert.equal(latestFromUpdaterInfo({ version: engine, tag: engine }), null);
  assert.equal(parseLatestReleasePayload({ tag_name: desktop }).version, version);
  const mixed = extractUpdaterReleaseHistory([{ version: engine }, { version }], version);
  assert.deepEqual(mixed.releaseNoteHistory.map(row => row.version), [version]);
});

test('Windows ignores the first Atom entry and binds signed metadata to the stable desktop tag', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const tokenMonitorUpdate = signWindowsUpdateManifest({
    version, size: 100, sha512: Buffer.alloc(64).toString('base64'), authenticode: true
  }, privateKey);
  let feed;
  const updater = {
    fullChangelog: true,
    currentVersion: { raw: '0.119.0' },
    on() {},
    verifyUpdateCodeSignature() {},
    setFeedURL(options) { feed = options; }
  };
  configureWindowsUpdateProvider(updater, publicKey.export({ type: 'spki', format: 'der' }).toString('base64'));
  assert.equal(updater.allowPrerelease, false);
  const base = '/Javis603/token-monitor/releases';
  let latest = desktop;
  const executor = {
    async request({ path }) {
      if (path === base + '.atom') return '<feed>' + [engine, desktop].map(tag =>
        `<entry><link href="https://github.com${base}/tag/${tag}"/><title>${tag}</title><content>notes</content></entry>`).join('') + '</feed>';
      if (path === base + '/latest') return JSON.stringify({ tag_name: latest });
      assert.equal(path, base + '/download/' + latest + '/latest.yml');
      return JSON.stringify({ version, tokenMonitorUpdate });
    }
  };
  const provider = new feed.updateProvider(feed, updater, { platform: 'win32', executor });
  const release = await provider.getLatestVersion();
  assert.equal(release.tag, desktop);
  assert.equal(release.version, version);
  assert.deepEqual(release.releaseNotes.map(row => row.version), [version]);
  latest = engine;
  await assert.rejects(provider.getLatestVersion(), /differs from the release tag/);
});
