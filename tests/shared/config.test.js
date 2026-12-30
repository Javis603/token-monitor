'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { pidFilePath, sharedDataDir, writeJsonAtomic } = require('../../src/shared/config');

test('overlapping atomic JSON writes publish only their own staged bytes', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'cache.json');
  const read = target => JSON.parse(fs.readFileSync(target, 'utf8'));
  writeJsonAtomic(file, 'first', 2, (staged, target) => {
    writeJsonAtomic(file, 'second');
    assert.equal(read(target), 'second');
    assert.equal(read(staged), 'first');
    fs.renameSync(staged, target);
  });
  assert.equal(read(file), 'first');
});

test('failed ordinary JSON replacement reports the original error and cleans up only its own file', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'cache.json');
  writeJsonAtomic(file, 'old');
  const denied = Object.assign(new Error('temporarily denied'), { code: 'EPERM' });
  const rename = t.mock.method(fs, 'renameSync', () => { throw denied; });
  assert.throws(() => writeJsonAtomic(file, 'new'), error => error === denied);
  assert.equal(rename.mock.callCount(), 1);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')), 'old');
  assert.deepEqual(fs.readdirSync(dir), ['cache.json']);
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
