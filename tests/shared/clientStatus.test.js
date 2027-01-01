'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { statusFromSignals, deriveClientStatus, clientDataDirPresence, clientDiagnosticRoots } = require('../../src/shared/collector');
const { normalizeDeviceRecord, aggregateDevices } = require('../../src/shared/usage');

test('statusFromSignals maps the three states from existing signals', () => {
  const status = statusFromSignals(
    ['claude', 'codex', 'cursor'],
    { claude: true, codex: true, cursor: false },
    { claude: 1200, cursor: 0 }
  );
  assert.deepEqual(status, { claude: 'active', codex: 'waiting', cursor: 'missing' });
});

test('statusFromSignals prefers active even when the directory is gone', () => {
  // tokscale read usage from an archive even though the live dir vanished.
  const status = statusFromSignals(['claude'], { claude: false }, { claude: 50 });
  assert.deepEqual(status, { claude: 'active' });
});

test('clientDataDirPresence reflects whether a data directory exists', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'client-status-'));
  const present = path.join(base, 'hermes-home');
  fs.mkdirSync(present);
  const prevHome = process.env.HERMES_HOME;
  try {
    process.env.HERMES_HOME = present;
    assert.equal(clientDataDirPresence('hermes').hermes, true);
    process.env.HERMES_HOME = path.join(base, 'does-not-exist');
    assert.equal(clientDataDirPresence('hermes').hermes, false);
  } finally {
    if (prevHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = prevHome;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('clientDataDirPresence detects Cline VS Code task storage', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'client-status-cline-'));
  const clineTasks = path.join(base, '.config', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'tasks');
  const clineServerTasks = path.join(base, '.vscode-server', 'data', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'tasks');
  const options = { homeDir: base, env: {} };
  try {
    assert.equal(clientDataDirPresence('cline', options).cline, false);
    fs.mkdirSync(clineTasks, { recursive: true });
    assert.equal(clientDataDirPresence('cline', options).cline, true);
    fs.rmSync(clineTasks, { recursive: true, force: true });
    fs.mkdirSync(clineServerTasks, { recursive: true });
    assert.equal(clientDataDirPresence('cline', options).cline, true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('deriveClientStatus reads dir presence and usage together', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'client-status-'));
  const present = path.join(base, 'hermes-home');
  fs.mkdirSync(present);
  const prevHome = process.env.HERMES_HOME;
  try {
    process.env.HERMES_HOME = present;
    assert.deepEqual(deriveClientStatus('hermes', { clients: { hermes: 999 } }), { hermes: 'active' });
    assert.deepEqual(deriveClientStatus('hermes', { clients: {} }), { hermes: 'waiting' });
    process.env.HERMES_HOME = path.join(base, 'gone');
    assert.deepEqual(deriveClientStatus('hermes', { clients: {} }), { hermes: 'missing' });
  } finally {
    if (prevHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = prevHome;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('clientDataDirPresence detects Antigravity via the CLI conversations dir', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'client-status-agy-'));
  const cliDir = path.join(base, '.gemini', 'antigravity-cli', 'conversations');
  const options = { homeDir: base, env: { TOKSCALE_CONFIG_DIR: path.join(base, '.config', 'tokscale') } };
  try {
    assert.equal(clientDataDirPresence('antigravity', options).antigravity, false);
    fs.mkdirSync(cliDir, { recursive: true });
    assert.equal(clientDataDirPresence('antigravity', options).antigravity, true);
    const roots = clientDiagnosticRoots('antigravity', options).antigravity;
    assert.deepEqual(roots.find(root => root.id === 'antigravity-cli-data'), {
      id: 'antigravity-cli-data', dir: cliDir, exists: true
    });
    // CLI-only home, no countable usage yet: must read waiting, not missing.
    assert.deepEqual(deriveClientStatus('antigravity', { clients: {} }, options), { antigravity: 'waiting' });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('normalizeDeviceRecord keeps valid clientStatus and drops junk', () => {
  const normalized = normalizeDeviceRecord({
    deviceId: 'mac',
    clientStatus: { Claude: 'active', codex: 'waiting', cursor: 'bogus', '': 'missing' }
  });
  assert.deepEqual(normalized.clientStatus, { claude: 'active', codex: 'waiting' });
});

test('aggregateDevices exposes clientStatus on each device entry', () => {
  const stats = aggregateDevices([
    { deviceId: 'mac', clientStatus: { claude: 'active' } }
  ], 0);
  assert.deepEqual(stats.devices[0].clientStatus, { claude: 'active' });
});

test('aggregateDevices omits clientStatus when the record has none', () => {
  const stats = aggregateDevices([{ deviceId: 'mac' }], 0);
  assert.equal(Object.prototype.hasOwnProperty.call(stats.devices[0], 'clientStatus'), false);
});

test('normalizeDeviceRecord keeps valid wslStatus and normalizes ids', () => {
  const normalized = normalizeDeviceRecord({
    deviceId: 'win',
    wslStatus: { state: 'active', detected: ['Codex', 'hermes', ''], withData: ['codex'] }
  });
  assert.deepEqual(normalized.wslStatus, { state: 'active', detected: ['codex', 'hermes'], withData: ['codex'] });
});

test('normalizeDeviceRecord drops wslStatus with an unknown state', () => {
  const normalized = normalizeDeviceRecord({ deviceId: 'win', wslStatus: { state: 'bogus', detected: ['codex'] } });
  assert.equal(normalized.wslStatus, null);
});

test('aggregateDevices exposes wslStatus on each device entry', () => {
  const stats = aggregateDevices([
    { deviceId: 'win', wslStatus: { state: 'no-data', detected: ['hermes'], withData: [] } }
  ], 0);
  assert.deepEqual(stats.devices[0].wslStatus, { state: 'no-data', detected: ['hermes'], withData: [] });
});

test('aggregateDevices omits wslStatus when the record has none', () => {
  const stats = aggregateDevices([{ deviceId: 'win' }], 0);
  assert.equal(Object.prototype.hasOwnProperty.call(stats.devices[0], 'wslStatus'), false);
});

// The three attribution fields describe this machine's own files, so sync/host
// mode stamps the freshly collected values back onto the local device rather
// than trusting whatever the hub echoed. Health has to travel with the other two
// or the local machine is the one device whose diagnostics go missing — the
// opposite of useful, since it is the one the user can act on.
test('sync mode stamps every locally collected attribution field back onto the local device', () => {
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const block = main.slice(main.indexOf('function injectLocalDeviceStatus'), main.indexOf('function injectLocalDeviceStatus') + 700);
  for (const field of ['clientStatus', 'clientHealth', 'wslStatus']) {
    assert.match(block, new RegExp(`lastCollectedDevice\\.${field}\\) device\\.${field} = lastCollectedDevice\\.${field}`), field);
  }
});
