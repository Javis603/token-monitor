// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { engineHash } = require('./identity');
const { TARGETS, assetName } = require('./targets');
const { MANIFEST, SIGNATURE, verifyRelease } = require('./verify-release');

/**
 * Only absence permits publication. A partial or invalid release requires
 * investigation, never an automatic overwrite of a content-addressed tag.
 * @param {{tag_name: string, draft: boolean, prerelease: boolean, assets: {name: string}[]}} release
 * @param {string} tag
 */
function validateRelease(release, tag) {
  const expected = [...TARGETS.map(assetName), MANIFEST, SIGNATURE];
  const assets = release.assets.map(asset => asset.name);
  if (release.tag_name !== tag || release.draft !== false || release.prerelease !== true ||
      assets.length !== expected.length || !expected.every(name => assets.includes(name))) {
    throw new Error('Unexpected or incomplete engine release: ' + tag);
  }
}

async function main() {
  const { GH_TOKEN, GITHUB_OUTPUT, GITHUB_REPOSITORY } = process.env;
  if (!GH_TOKEN || !GITHUB_OUTPUT || !GITHUB_REPOSITORY) throw new Error('Missing release workflow environment');
  const hash = engineHash();
  const tag = 'engine-' + hash;
  const response = await fetch(`https://api.github.com/repos/${GITHUB_REPOSITORY}/releases/tags/${tag}`, {
    headers: { Authorization: 'Bearer ' + GH_TOKEN, Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(30000)
  });
  if (response.ok) {
    validateRelease(await response.json(), tag);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-release-'));
    try {
      execFileSync('gh', ['release', 'download', tag, '--repo', GITHUB_REPOSITORY, '--dir', dir]);
      verifyRelease(dir, hash);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } else if (response.status !== 404 || process.argv.includes('--require-existing')) {
    throw new Error('Release lookup failed with HTTP ' + response.status);
  }
  fs.appendFileSync(GITHUB_OUTPUT, `hash=${hash}\nexists=${response.ok}\n`);
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { validateRelease };
