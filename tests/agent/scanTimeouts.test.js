'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const filename = path.resolve(__dirname, '../../src/agent/agent.js');
const source = fs.readFileSync(filename, 'utf8');
const agentRequire = createRequire(filename);

function readUsageOptions(flags, env) {
  let usageOptions;
  vm.runInNewContext(source, {
    require(id) {
      if (id === '../shared/usage/collectorLock') return { claimCollector() {} };
      if (id === '../shared/config') return { ...agentRequire(id), loadDotEnv() {} };
      if (id === './seedClients') return { seedAgentClients: clients => clients };
      if (id === './runtime') return { runAgentOnce(options) { usageOptions = options.usageOptions; } };
      return agentRequire(id);
    },
    fetch() { throw new Error('configuration test must not make requests'); },
    process: { argv: ['node', filename, '--once', '--dry-run', ...flags], env },
    console: { log() {}, warn() {}, error() {} }
  }, { filename });
  return usageOptions;
}

test('Agent watch honors boolean spellings and CLI precedence', () => {
  for (const value of ['0', 'false', 'OFF', 'no']) {
    assert.equal(readUsageOptions(['--watch', value], { TOKEN_MONITOR_WATCH: '1' }).watchEnabled, false);
    assert.equal(readUsageOptions(['--watch=' + value], {}).watchEnabled, false);
  }
  for (const value of ['1', 'true', 'ON', 'yes']) {
    assert.equal(readUsageOptions(['--watch', value], { TOKEN_MONITOR_WATCH: '0' }).watchEnabled, true);
  }
  assert.equal(readUsageOptions(['--watch'], { TOKEN_MONITOR_WATCH: '0' }).watchEnabled, true);
  assert.equal(readUsageOptions([], { TOKEN_MONITOR_WATCH: 'false' }).watchEnabled, false);
  assert.equal(readUsageOptions([], {}).watchEnabled, true);
});

for (const scenario of [
  { flags: [], env: {}, short: 120000, full: undefined },
  { flags: ['--allTimeTimeoutMs'], env: {}, short: 120000, full: undefined },
  { flags: ['--allTimeTimeoutMs'], env: { TOKEN_MONITOR_ALL_TIME_TIMEOUT_MS: '7200000' }, short: 120000, full: '7200000' },
  { flags: ['--allTimeTimeoutMs=invalid'], env: { TOKEN_MONITOR_ALL_TIME_TIMEOUT_MS: '7200000' }, short: 120000, full: '7200000' },
  { flags: ['--allTimeTimeoutMs=Infinity'], env: { TOKEN_MONITOR_ALL_TIME_TIMEOUT_MS: '7200000' }, short: 120000, full: '7200000' },
  { flags: ['--allTimeTimeoutMs=-1', '--timeoutMs=5000'], env: {}, short: 5000, full: 5000 },
  { flags: ['--timeoutMs=5000'], env: {}, short: 5000, full: 5000 },
  { flags: [], env: { TOKEN_MONITOR_TOKSCALE_TIMEOUT_MS: '9000' }, short: 9000, full: 9000 },
  { flags: ['--timeoutMs=5000'], env: { TOKEN_MONITOR_ALL_TIME_TIMEOUT_MS: '' }, short: 5000, full: 5000 },
  { flags: ['--timeoutMs=5000'], env: { TOKEN_MONITOR_ALL_TIME_TIMEOUT_MS: '7200000' }, short: 5000, full: '7200000' },
  { flags: ['--allTimeTimeoutMs=3600000'], env: { TOKEN_MONITOR_ALL_TIME_TIMEOUT_MS: '7200000' }, short: 120000, full: 3600000 }
]) {
  test(`agent timeout precedence: ${JSON.stringify(scenario.flags)} ${JSON.stringify(scenario.env)}`, () => {
    const usageOptions = readUsageOptions(scenario.flags, scenario.env);
    assert.equal(usageOptions.commandTimeoutMs, scenario.short);
    assert.equal(usageOptions.allTimeTimeoutMs, scenario.full);
  });
}

test('Agent runtime honors saved collection switches below environment and flags', t => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'tm-options-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { TOKEN_MONITOR_SHARED_DIR: dir };
  require('../../src/agent/settings').saveSettings(path.join(dir, 'agent-config.json'), {
    hubUrl: 'https://example.org', deviceId: 'lab', secret: '', watch: false, history: false,
    projects: false, sessionArchive: false, wslScan: true
  });
  const options = readUsageOptions([], env);
  assert.equal(options.watchEnabled, false);
  assert.equal(options.historyEnabled, false);
  assert.equal(options.projectsEnabled, false);
  assert.equal(options.dailyHistoryArchiveEnabled, false);
  assert.equal(options.wslScanEnabled, true);
  env.TOKEN_MONITOR_WATCH = '1';
  assert.equal(readUsageOptions([], env).watchEnabled, true);
  assert.equal(readUsageOptions(['--watch=false'], env).watchEnabled, false);
});
