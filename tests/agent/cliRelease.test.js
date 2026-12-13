'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { releasePlan, releaseTag } = require('../../scripts/cli-release');

const manifest = { name: 'token-monitor-cli', version: '1.2.3' };
const registry = { name: manifest.name, versions: {}, 'dist-tags': { latest: '1.2.2' } };
const plan = data => releasePlan('v1.2.3', manifest, data, 'sha512-test');

test('manual CLI releases require main and confirmation of the packaged version', () => {
  const env = { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', REQUESTED_CLI_VERSION: '1.2.3' };
  assert.equal(releasePlan(releaseTag(env), manifest, registry), 'publish');
  assert.equal(releasePlan(releaseTag(env), manifest, null), 'bootstrap');
  assert.throws(() => releaseTag({ ...env, GITHUB_REF: 'refs/tags/main' }), /requires main/);
  for (const version of ['', '1.2.3-beta', 'v1.2.3', '1.2.4']) {
    assert.throws(() => releasePlan(releaseTag({ ...env, REQUESTED_CLI_VERSION: version }), manifest, registry), /stable/);
  }
  assert.equal(releaseTag({ ...env, GITHUB_EVENT_NAME: 'push', GITHUB_REF_NAME: 'v2.0.0' }), 'v2.0.0');
});

test('npm publication requires the correct package, stable tag and version', () => {
  assert.equal(plan(null), 'bootstrap');
  assert.equal(plan({ ...registry, 'dist-tags': { latest: '0.0.0-stage' } }), 'bootstrap');
  assert.equal(plan(registry), 'publish');
  assert.throws(() => releasePlan('v1.2.4', manifest, registry), /stable release/);
  assert.throws(() => releasePlan('v1.2.3', { ...manifest, name: 'token-monitor' }, null), /stable release/);
  assert.throws(() => releasePlan('v1.2.3-beta', { ...manifest, version: '1.2.3-beta' }, registry), /stable release/);
  assert.throws(() => plan({}), /registry/);
});

test('retrying cannot overwrite published bytes or roll back latest', () => {
  const versions = { '1.2.3': { dist: { integrity: 'sha512-test' } } };
  assert.equal(plan({ ...registry, versions }), 'published');
  assert.equal(plan({ ...registry, 'dist-tags': { latest: '1.3.0' } }), 'older');
  assert.throws(() => plan({ ...registry, versions: { '1.2.3': {} } }), /different tarball/);
});
