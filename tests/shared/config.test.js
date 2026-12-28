'use strict';

const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { defaultDeviceId, pidFilePath, sharedDataDir } = require('../../src/shared/config');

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

function deviceIdFor(t, hostname) {
  const mock = t.mock.method(os, 'hostname', () => hostname);
  try { return defaultDeviceId(); } finally { mock.mock.restore(); }
}

test('computers named in another script get their own device ID', (t) => {
  const ids = {
    'Иван-ПК': 'иван-пк',
    'Ноутбук': 'ноутбук',
    '张三的电脑': '张三的电脑',
    // The Latin part alone is shared by every "<user>-PC".
    '张三-PC': '张三-pc',
    '李四-PC': '李四-pc',
    'राम-पीसी.local': 'राम-पीसी-local',
    '🖥️ Иван': 'иван'
  };
  for (const [hostname, id] of Object.entries(ids)) assert.equal(deviceIdFor(t, hostname), id);
});

test('Latin computer names keep their device ID', (t) => {
  const ids = {
    'DESKTOP-AB12CD3': 'desktop-ab12cd3',
    'macbook.local': 'macbook-local',
    'José_PC': 'jos-_pc',
    'Müller’s Laptop': 'm-ller-s-laptop',
    'Johnʼs-PC': 'john-s-pc',
    '192.168.1.5': '192-168-1-5',
    'É': 'device',
    'ＰＣ': 'device',
    '🖥️': 'device',
    '': 'device'
  };
  for (const [hostname, id] of Object.entries(ids)) assert.equal(deviceIdFor(t, hostname), id);
});
