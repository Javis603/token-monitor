'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { pidFilePath, sharedDataDir, writeJsonAtomic } = require('../../src/shared/config');

test('ordinary atomic JSON writes report EPERM when a second writer replaces the staged bytes', { skip: process.platform !== 'win32' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'cache.json');
  fs.writeFileSync(file, '{"writer":"old"}');
  const denied = Object.assign(new Error('temporarily denied'), { code: 'EPERM' });
  const rename = fs.renameSync;
  let attempts = 0;
  t.mock.method(fs, 'renameSync', (staged, target) => {
    if (target === file && ++attempts === 1) {
      assert.deepEqual(JSON.parse(fs.readFileSync(staged, 'utf8')), { writer: 'first' });
      fs.writeFileSync(staged, '{"writer":"second"}');
      throw denied;
    }
    rename(staged, target);
  });

  assert.throws(() => writeJsonAtomic(file, { writer: 'first' }), error => error === denied);
  assert.equal(attempts, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { writer: 'old' });
});

test('sharedDataDir uses TOKEN_MONITOR_SHARED_DIR override', () => {
  const previous = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = path.join(os.tmpdir(), 'token-monitor-test');
  try {
    assert.equal(sharedDataDir(), process.env.TOKEN_MONITOR_SHARED_DIR);
    assert.equal(pidFilePath(), path.join(process.env.TOKEN_MONITOR_SHARED_DIR, 'agent.pid'));
  } finally {
    if (previous === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = previous;
  }
});

test('sharedDataDir follows Electron userData-compatible platform paths', () => {
  const home = path.join(path.sep, 'Users', 'javis');
  assert.equal(
    sharedDataDir({ platform: 'darwin', homeDir: home, env: {} }),
    path.join(home, 'Library', 'Application Support', 'Token Monitor')
  );
  assert.equal(
    sharedDataDir({ platform: 'win32', homeDir: home, env: { APPDATA: 'C:\\Users\\javis\\AppData\\Roaming' } }),
    path.join('C:\\Users\\javis\\AppData\\Roaming', 'Token Monitor')
  );
  assert.equal(
    sharedDataDir({ platform: 'linux', homeDir: home, env: { XDG_CONFIG_HOME: '/tmp/config' } }),
    path.join('/tmp/config', 'Token Monitor')
  );
});
