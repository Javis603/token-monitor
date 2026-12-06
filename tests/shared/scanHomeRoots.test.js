'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { clientSourceRoots, profileScanRoots } = require('../../src/shared/clientSources');
const { tokscaleCommand } = require('../../src/shared/collector');

// A Windows user-level HOME that is not the profile: Tokscale resolves every
// home-relative root under it, while most tools keep writing under the profile.
const profile = 'C:\\Users\\Me';
const scanHome = 'D:\\Tools\\home';
const redirected = { homeDir: profile, platform: 'win32', env: { HOME: scanHome }, antigravityAcpPaths: [] };

function view(roots) {
  return roots.map(({ id, dir, optional, extraScan }) => [id, dir, Boolean(optional), Boolean(extraScan)]);
}

test('a redirected Windows HOME keeps both copies of a home-relative source root', () => {
  const roots = clientSourceRoots('antigravity,qwen,gemini', redirected);
  const extension = ['.gemini', 'antigravity', 'conversations'];

  // Roots Token Monitor resolves under the profile stay first and are handed to
  // the scan; Tokscale's own copy is added so health and watching see it too.
  assert.deepEqual(view(roots.antigravity).filter(([id]) => id === 'antigravity-extension-data'), [
    ['antigravity-extension-data', path.join(profile, ...extension), false, true],
    ['antigravity-extension-data', path.join(scanHome, ...extension), true, false]
  ]);
  assert.deepEqual(view(roots.qwen), [
    ['qwen-projects', path.join(profile, '.qwen', 'projects'), false, true],
    ['qwen-projects', path.join(scanHome, '.qwen', 'projects'), true, false]
  ]);
  // Roots already resolved under Tokscale's home gain the profile copy.
  assert.deepEqual(view(roots.gemini), [
    ['gemini-sessions', path.join(scanHome, '.gemini', 'tmp'), false, false],
    ['gemini-sessions', path.join(profile, '.gemini', 'tmp'), true, true]
  ]);
});

test('sources the scan cannot take as extra directories keep following Tokscale\'s home', () => {
  const roots = clientSourceRoots('opencode,claude,zcode', redirected);
  // OpenCode's databases cannot be supplied through TOKSCALE_EXTRA_DIRS.
  assert.deepEqual(view(roots.opencode), [
    ['opencode-data', path.join(scanHome, '.local', 'share', 'opencode'), false, false]
  ]);
  // Claude Desktop's retained stores have their own reader.
  const desktop = roots.claude.filter(({ id }) => id.startsWith('claude-desktop-'));
  assert.ok(desktop.length > 0);
  assert.ok(desktop.every(({ dir, extraScan }) => dir.startsWith(scanHome) && !extraScan));
  // An exact-file source is detected under both homes but never handed over.
  assert.deepEqual(view(roots.zcode).filter(([id]) => id === 'zcode-cli-db'), [
    ['zcode-cli-db', path.join(profile, '.zcode', 'cli', 'db'), false, false],
    ['zcode-cli-db', path.join(scanHome, '.zcode', 'cli', 'db'), true, false]
  ]);
});

test('source roots are unchanged while Tokscale\'s home is the profile', () => {
  for (const env of [{}, { HOME: profile }, { HOME: 'c:\\users\\me\\' }, { HOME: '/c/Users/Me' }]) {
    const roots = clientSourceRoots('qwen,gemini', { ...redirected, env });
    assert.deepEqual(view(roots.qwen), [['qwen-projects', path.join(profile, '.qwen', 'projects'), false, false]]);
    assert.equal(roots.gemini.length, 1);
    assert.deepEqual(profileScanRoots({ ...redirected, env }), []);
  }
  // Off Windows HOME is the home, so there is never a second copy.
  assert.deepEqual(profileScanRoots({ homeDir: '/home/me', platform: 'linux', env: { HOME: '/srv/other' } }), []);
});

// A redirect needs native Windows paths, so the on-disk half runs there only.
const windowsOnly = { skip: process.platform !== 'win32' };

function redirectedHomes(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-scan-home-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const mkdir = (...parts) => {
    const dir = path.join(...parts);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  return { profile: path.join(tmp, 'profile'), scanHome: path.join(tmp, 'home'), mkdir };
}

test('profile scan roots are the handed-over directories that exist', windowsOnly, (t) => {
  const homes = redirectedHomes(t);
  const extension = homes.mkdir(homes.profile, '.gemini', 'antigravity', 'conversations');
  const cli = homes.mkdir(homes.profile, '.gemini', 'antigravity-cli', 'conversations');
  const qwen = homes.mkdir(homes.profile, '.qwen', 'projects');
  // Tokscale reads its own home without help.
  homes.mkdir(homes.scanHome, '.qwen', 'projects');
  const options = { homeDir: homes.profile, platform: 'win32', env: { HOME: homes.scanHome }, antigravityAcpPaths: [] };
  const forClients = (roots, ...clients) => roots.filter(({ client }) => clients.includes(client));

  assert.deepEqual(forClients(profileScanRoots(options), 'antigravity', 'qwen'), [
    { client: 'antigravity', dir: extension },
    { client: 'qwen', dir: qwen },
    { client: 'antigravity', dir: cli }
  ]);
  // GEMINI_CLI_HOME places the CLI directory for Tokscale as well, so only the
  // home-relative extension directory still needs handing over.
  const withCliHome = { ...options, env: { ...options.env, GEMINI_CLI_HOME: path.join(homes.profile, '.gemini') } };
  assert.deepEqual(forClients(profileScanRoots(withCliHome), 'antigravity'), [
    { client: 'antigravity', dir: extension }
  ]);
});

test('the scan environment carries the profile Antigravity roots under a redirected HOME', windowsOnly, (t) => {
  const homes = redirectedHomes(t);
  const extension = homes.mkdir(homes.profile, '.gemini', 'antigravity', 'conversations');
  const saved = { HOME: process.env.HOME, TOKSCALE_EXTRA_DIRS: process.env.TOKSCALE_EXTRA_DIRS };
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  delete process.env.TOKSCALE_EXTRA_DIRS;
  process.env.HOME = homes.scanHome;
  const entries = (options) => String(tokscaleCommand({ homeDir: homes.profile, ...options }).env.TOKSCALE_EXTRA_DIRS || '')
    .split(',').filter((entry) => entry.endsWith(extension));
  const custom = { customScanPaths: { antigravity: [extension] } };

  // Built-in root: no setting names it, yet the scan must still receive it.
  assert.deepEqual(entries({}), [`antigravity:${extension}`, `antigravity-cli:${extension}`]);
  // Custom root on the same directory: read once, with the CLI parser kept.
  assert.deepEqual(entries(custom), [`antigravity:${extension}`, `antigravity-cli:${extension}`]);

  // With HOME on the profile the built-in scan owns the directory again.
  process.env.HOME = homes.profile;
  assert.deepEqual(entries({}), []);
  assert.deepEqual(entries(custom), [`antigravity:${extension}`]);
});
