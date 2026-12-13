'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const semver = require('semver');
const { updateCli, watchUpdates } = require('../../src/agent/update');
const { version, repository } = require('../../package.json');

const latest = semver.inc(version, 'major');
const metadata = (v = latest) => JSON.stringify({ version: v, 'repository.url': repository.url });
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-update-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('manual checks never install and latest never downgrades', async () => {
  for (const v of [latest, version, '0.0.1']) {
    const logs = [];
    await updateCli(v === latest ? ['--check'] : [], {
      run: async args => { assert.equal(args[0], 'view'); return metadata(v); },
      log: line => logs.push(line)
    });
    assert.match(logs[0], v === latest ? /→/ : /up to date/);
  }
  await assert.rejects(updateCli(['--force']), /Usage/);
});

test('only update the running global npm package and verify the resulting version', async t => {
  const dir = fixture(t);
  const root = path.join(dir, 'token-monitor-cli');
  fs.mkdirSync(root);
  const calls = [];
  const run = async args => {
    calls.push(args[0]);
    if (args[0] === 'view') return metadata();
    if (args[0] === 'root') return dir;
    assert.deepEqual(args.slice(0, 3), ['install', '-g', 'token-monitor-cli@' + latest]);
    fs.writeFileSync(path.join(root, 'package.json'), metadata());
  };
  const log = () => {};
  await assert.rejects(updateCli([], { root: dir, run, log }), /not installed globally/);
  await updateCli([], { root, run, log });
  assert.deepEqual(calls, ['view', 'root', 'view', 'root', 'install']);
  await assert.rejects(updateCli([], { root, log, run: async args => {
    if (args[0] === 'install') throw new Error('private npm diagnostics');
    return run(args);
  } }), /Update failed/);
});

test('bad registry metadata, unsupported Node and unpublished releases never install', async () => {
  for (const response of ['bad json', metadata('invalid'), JSON.stringify({ version: latest }),
    JSON.stringify({ ...JSON.parse(metadata()), 'engines.node': '<1' })]) {
    await assert.rejects(updateCli([], { run: async () => response, log() {} }), /metadata|Upgrade Node/);
  }
  await assert.rejects(updateCli([], { run: async () => { throw Object.assign(new Error(), { stdout: 'E404' }); } }), /No public release/);
});

test('dashboard follows the desktop launch delay, cooldown and hourly outdated checks', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 0 });
  const notices = [];
  let queries = 0;
  const run = async () => {
    queries++;
    if (queries === 3) throw new Error('offline');
    return metadata(queries === 1 ? version : latest);
  };
  watchUpdates(value => notices.push(value), { run, env: {} });
  watchUpdates(assert.fail, { run, env: { TOKEN_MONITOR_UPDATE_CHECK: '0' } });
  const hour = 3600000;
  const advance = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  await advance(14999);
  assert.equal(queries, 0);
  await advance(1);
  assert.equal(queries, 1);
  await advance(hour - 15000);
  assert.equal(queries, 1);
  await advance(hour);
  assert.equal(queries, 2);
  await advance(hour);
  assert.equal(queries, 3);
  await advance(hour);
  assert.equal(queries, 4);
  assert.deepEqual(notices, [null, latest, latest]);
});

test('npm placeholder is not a CLI release even when npm returns just the version', async () => {
  for (const response of ['0.0.0-stage', { version: '0.0.0-stage' }]) {
    await assert.rejects(updateCli([], { run: async () => JSON.stringify(response) }), /No public release/);
  }
});

test('npm 12 single-version arrays work but ambiguous results are rejected', async () => {
  const logs = [];
  await updateCli(['--check'], { run: async () => '[' + metadata() + ']', log: line => logs.push(line) });
  assert.ok(logs.some(line => line.includes(latest)));
  await assert.rejects(updateCli([], { run: async () => '[' + metadata() + ',' + metadata() + ']' }), /Unexpected/);
});
