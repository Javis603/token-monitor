'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const semver = require('semver');
const { execFileSync } = require('node:child_process');

const name = 'token-monitor-cli';

function releasePlan(tag, manifest, registry, integrity) {
  const { version } = manifest;
  if (manifest.name !== name || !semver.valid(version) || tag !== 'v' + version ||
      !/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error('CLI package does not match a stable release tag.');
  if (registry === null) return 'bootstrap';
  if (registry.name !== name || !registry.versions) throw new Error('Invalid npm registry response.');
  const existing = registry.versions[version];
  if (existing) {
    if (existing.dist?.integrity !== integrity) throw new Error('Published version has different tarball contents.');
    return 'published';
  }
  const latest = registry['dist-tags']?.latest;
  if (latest === '0.0.0-stage') return 'bootstrap';
  if (!semver.valid(latest)) throw new Error('Cannot determine current npm latest version.');
  return semver.gt(version, latest) ? 'publish' : 'older';
}

function releaseTag(env) {
  if (env.GITHUB_EVENT_NAME === 'workflow_dispatch') {
    if (env.GITHUB_REF !== 'refs/heads/main' || !/^\d+\.\d+\.\d+$/.test(env.REQUESTED_CLI_VERSION)) {
      throw new Error('Manual CLI publishing requires main and an exact stable version.');
    }
    return 'v' + env.REQUESTED_CLI_VERSION;
  }
  return env.GITHUB_REF_NAME;
}

async function main() {
  const tag = releaseTag(process.env);
  const file = path.join('dist', 'cli', name + '-' + require('../package.json').version + '.tgz');
  const manifest = JSON.parse(execFileSync('tar', ['-xOf', file, 'package/package.json'], { encoding: 'utf8' }));
  const integrity = 'sha512-' + crypto.createHash('sha512').update(fs.readFileSync(file)).digest('base64');
  const response = await fetch('https://registry.npmjs.org/' + name, { signal: AbortSignal.timeout(15000) });
  if (!response.ok && response.status !== 404) throw new Error('npm registry HTTP ' + response.status);
  const plan = releasePlan(tag, manifest, response.status === 404 ? null : await response.json(), integrity);
  if (plan === 'bootstrap') {
    console.log('::warning::First CLI release requires manual npm publication. Download the cli-npm artifact and follow docs/cli-release.md.');
  }
  console.log(name + ' ' + tag + ' — ' + plan);
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, 'CLI npm release: **' + plan + '** (' + tag + ')\n');
  fs.appendFileSync(process.env.GITHUB_OUTPUT, 'version=' + manifest.version + '\nplan=' + plan + '\nintegrity=' + integrity + '\n');
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { releasePlan, releaseTag };
