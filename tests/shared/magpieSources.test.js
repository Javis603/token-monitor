'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { resolveMagpieUsagePath, MAGPIE_USAGE_CHECK_ID } = require('../../src/shared/providers/magpie/paths');
const { clientSourceRoots } = require('../../src/shared/clientSources');
const { watchIgnoreMatcher } = require('../../src/shared/watchPolicy');
const { configFingerprint } = require('../../src/shared/collector');
const { hasDisjointReasoning } = require('../../src/shared/history');

test('resolveMagpieUsagePath follows TOKEN_MONITOR_MAGPIE_USAGE_PATH, XDG_CONFIG_HOME, then ~/.config/magpie/usage.jsonl', () => {
  const home = '/tmp/magpie-home';
  assert.equal(
    resolveMagpieUsagePath({ homeDir: home, env: {} }),
    path.join(home, '.config', 'magpie', 'usage.jsonl')
  );
  assert.equal(
    resolveMagpieUsagePath({ homeDir: home, env: { XDG_CONFIG_HOME: '/tmp/xdg-cfg' } }),
    path.join('/tmp/xdg-cfg', 'magpie', 'usage.jsonl')
  );
  // Relative XDG_CONFIG_HOME is ignored, matching Magpie's appdir.go.
  assert.equal(
    resolveMagpieUsagePath({ homeDir: home, env: { XDG_CONFIG_HOME: 'relative/xdg' } }),
    path.join(home, '.config', 'magpie', 'usage.jsonl')
  );
  assert.equal(
    resolveMagpieUsagePath({
      homeDir: home,
      env: { XDG_CONFIG_HOME: '/tmp/xdg-cfg', TOKEN_MONITOR_MAGPIE_USAGE_PATH: '/var/data/custom-usage.jsonl' }
    }),
    path.resolve('/var/data/custom-usage.jsonl')
  );
  // Explicit --home scans (WSL) ignore host env overrides.
  assert.equal(
    resolveMagpieUsagePath({
      homeDir: home,
      useEnvRoots: false,
      env: { XDG_CONFIG_HOME: '/tmp/xdg-cfg', TOKEN_MONITOR_MAGPIE_USAGE_PATH: '/var/data/custom-usage.jsonl' }
    }),
    path.join(home, '.config', 'magpie', 'usage.jsonl')
  );
});

test('clientSourceRoots registers magpie-usage and watchPolicy ignores sibling Magpie state files', () => {
  const home = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'tm-magpie-watch-'));
  try {
    const dir = path.join(home, '.config', 'magpie');
    fs.mkdirSync(dir, { recursive: true });
    const usageFile = path.join(dir, 'usage.jsonl');
    fs.writeFileSync(usageFile, '');
    const roots = clientSourceRoots('magpie', { homeDir: home, env: {} });
    assert.deepEqual(roots.magpie, [
      { id: MAGPIE_USAGE_CHECK_ID, dir, sourcePath: usageFile }
    ]);

    const ignored = watchIgnoreMatcher('magpie', { homeDir: home, env: {} });
    assert.equal(ignored(dir), false);
    assert.equal(ignored(usageFile), false);
    assert.equal(ignored(path.join(dir, 'quotas.json')), true);
    assert.equal(ignored(path.join(dir, 'quota-history.json')), true);
    assert.equal(ignored(path.join(dir, 'plugins', 'foo.js')), true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Magpie watches case-variant ledger names on Windows only', () => {
  const home = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'tm-magpie-case-'));
  try {
    const file = path.join(home, 'usage.jsonl');
    fs.writeFileSync(file, '');
    const env = { TOKEN_MONITOR_MAGPIE_USAGE_PATH: path.join(home, 'USAGE.JSONL') };
    const windows = watchIgnoreMatcher('magpie', { homeDir: home, env, platform: 'win32' });
    assert.equal(windows(file), false);
    assert.equal(windows(path.join(home, 'quotas.json')), true);

    const linux = watchIgnoreMatcher('magpie', { homeDir: home, env, platform: 'linux' });
    assert.equal(linux(file), true);
    assert.equal(linux(env.TOKEN_MONITOR_MAGPIE_USAGE_PATH), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('configFingerprint tracks Magpie ledger path overrides when magpie is enabled', () => {
  const a = configFingerprint('claude,magpie', '2024-01-01', true, null, 'rev', { homeDir: '/tmp/h', env: {} });
  const b = configFingerprint('claude,magpie', '2024-01-01', true, null, 'rev', {
    homeDir: '/tmp/h',
    env: { TOKEN_MONITOR_MAGPIE_USAGE_PATH: '/tmp/other/usage.jsonl' }
  });
  assert.notEqual(a, b);
  assert.equal(hasDisjointReasoning('magpie'), true);
});
