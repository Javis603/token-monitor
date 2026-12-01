'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..', '..');
const probePath = path.join(repoRoot, 'scripts', 'ci', 'tz-probe.js');
const manifest = require('../../scripts/ci/timezone-manifest.js');

function runFixture(t, source, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tz-probe-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = path.join(root, 'fixture.js');
  const probeDir = path.join(root, 'records');
  fs.writeFileSync(script, source);
  const env = {
    ...process.env,
    ...options.env,
    TZ_PROBE_OWNER: 'tests/scripts/timezoneProbe.test.js',
    TZ_PROBE_DIR: probeDir,
    NODE_OPTIONS: `--require ${JSON.stringify(probePath)}`
  };
  const result = spawnSync(process.execPath, [...(options.nodeArgs || []), script], {
    cwd: repoRoot,
    env,
    encoding: 'utf8'
  });
  const entries = [];
  if (fs.existsSync(probeDir)) {
    for (const name of fs.readdirSync(probeDir)) {
      for (const line of fs.readFileSync(path.join(probeDir, name), 'utf8').split('\n').filter(Boolean)) {
        entries.push(JSON.parse(line));
      }
    }
  }
  const reasons = new Set(entries.flatMap((entry) => entry.reasons));
  return { result, entries, reasons };
}

function assertCleanRun(run) {
  assert.equal(run.result.status, 0, run.result.stderr || run.result.stdout);
  assert.equal(run.result.error, undefined);
}

test('Date local APIs are detected while UTC and ISO APIs are not', (t) => {
  const positive = runFixture(t, `
    const date = new Date(0);
    date.getFullYear(); date.getMonth(); date.getDate(); date.getDay(); date.getHours();
    date.getMinutes(); date.getSeconds(); date.getYear(); date.getTimezoneOffset();
    date.setFullYear(2024); date.setMonth(0); date.setDate(1); date.setHours(1);
    date.setMinutes(1); date.setSeconds(1); date.setMilliseconds(1); date.setYear(2024);
    date.toString(); date.toDateString(); date.toTimeString();
  `);
  assertCleanRun(positive);
  for (const name of [
    'getFullYear', 'getMonth', 'getDate', 'getDay', 'getHours', 'getMinutes', 'getSeconds',
    'getYear', 'getTimezoneOffset', 'setFullYear', 'setMonth', 'setDate', 'setHours',
    'setMinutes', 'setSeconds', 'setMilliseconds', 'setYear', 'toString', 'toDateString', 'toTimeString'
  ]) assert.ok(positive.reasons.has(`date-local:${name}`), name);

  const negative = runFixture(t, `
    const date = new Date(0);
    date.getUTCFullYear(); date.getUTCMonth(); date.getUTCDate(); date.getUTCDay();
    date.getUTCHours(); date.getUTCMinutes(); date.getUTCSeconds();
    date.setUTCFullYear(2024); date.setUTCMonth(0); date.setUTCDate(1); date.setUTCHours(1);
    date.setUTCMinutes(1); date.setUTCSeconds(1); date.setUTCMilliseconds(1);
    date.toISOString(); Date.UTC(2024, 0, 1);
  `);
  assertCleanRun(negative);
  assert.equal(negative.reasons.size, 0);
});

test('Date constructor and parse distinguish local and explicit-timezone strings', (t) => {
  const positive = runFixture(t, `
    new Date(2024, 0, 1);
    new Date('2024-01-01T12:00:00');
    Date.parse('01/02/2024');
    Date();
  `);
  assertCleanRun(positive);
  assert.ok(positive.reasons.has('date-constructor:local-components'));
  assert.ok(positive.reasons.has('date-constructor:local-string'));
  assert.ok(positive.reasons.has('date-parse:local-string'));
  assert.ok(positive.reasons.has('date-call:local-string'));

  const negative = runFixture(t, `
    new Date('2024-01-01');
    new Date('2024-01-01T12:00:00Z');
    new Date('2024-01-01T12:00:00+05:45');
    new Date('2024-01-01T12:00:00+0545');
    Date.parse('2024-01-01T12:00:00Z');
  `);
  assertCleanRun(negative);
  assert.equal(negative.reasons.size, 0);
});

test('Date replacement preserves identity, subclassing, and prototype relationships', (t) => {
  const run = runFixture(t, `
    const assert = require('node:assert/strict');
    assert.equal(Object.getPrototypeOf(new Date()), Date.prototype);
    assert.ok(new Date() instanceof Date);
    class CustomDate extends Date {}
    const custom = new CustomDate(0);
    assert.ok(custom instanceof CustomDate);
    assert.ok(custom instanceof Date);
    assert.equal(Object.getPrototypeOf(custom), CustomDate.prototype);
  `);
  assertCleanRun(run);
});

test('node:test MockTimers and Date.now method mocking remain compatible', (t) => {
  const run = runFixture(t, `
    const test = require('node:test');
    const assert = require('node:assert/strict');
    test('mock timers', (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2020-01-01T00:00:00Z') });
      assert.equal(Date.now(), Date.parse('2020-01-01T00:00:00Z'));
      assert.equal(new Date().toISOString(), '2020-01-01T00:00:00.000Z');
      t.mock.timers.reset();
    });
    test('mock method', (t) => {
      t.mock.method(Date, 'now', () => 42);
      assert.equal(Date.now(), 42);
    });
  `, { nodeArgs: ['--test'] });
  assertCleanRun(run);
});

test('Intl.DateTimeFormat is local-time sensitive only without explicit timeZone', (t) => {
  const positive = runFixture(t, `
    new Intl.DateTimeFormat('en-US');
    Intl.DateTimeFormat().resolvedOptions().timeZone;
  `);
  assertCleanRun(positive);
  assert.ok(positive.reasons.has('intl:local-timezone'));

  const negative = runFixture(t, `
    new Intl.DateTimeFormat('en-US', { timeZone: 'UTC' });
    Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kathmandu' }).format(new Date(0));
  `);
  assertCleanRun(negative);
  assert.equal(negative.reasons.size, 0);
});

test('toLocale methods respect explicit timeZone options', (t) => {
  const positive = runFixture(t, 'new Date(0).toLocaleString("en-US");');
  assertCleanRun(positive);
  assert.ok(positive.reasons.has('date-local:toLocaleString'));

  const negative = runFixture(t, `
    new Date(0).toLocaleString('en-US', { timeZone: 'UTC' });
    new Date(0).toLocaleDateString('en-US', { timeZone: 'Asia/Kathmandu' });
    new Date(0).toLocaleTimeString('en-US', { timeZone: 'UTC' });
  `);
  assertCleanRun(negative);
  assert.equal(negative.reasons.size, 0);
});

test('node children inherit owner and NODE_OPTIONS while non-node children are flagged', (t) => {
  const nodeRun = runFixture(t, `
    const { spawnSync } = require('node:child_process');
    const child = process.argv[1] + '-child.js';
    require('node:fs').writeFileSync(child, '');
    const result = spawnSync(process.execPath, [child], { stdio: 'ignore' });
    if (result.status !== 0) process.exit(1);
  `);
  assertCleanRun(nodeRun);
  assert.ok(nodeRun.entries.length >= 2);
  assert.ok(nodeRun.entries.every((entry) => entry.owner === 'tests/scripts/timezoneProbe.test.js'));
  assert.ok(!nodeRun.reasons.has('child-uninstrumented:node'));

  const shell = process.platform === 'win32' ? 'cmd.exe' : 'sh';
  const args = process.platform === 'win32' ? ['/c', 'exit 0'] : ['-c', 'exit 0'];
  const nonNode = runFixture(t, `
    require('node:child_process').spawnSync(${JSON.stringify(shell)}, ${JSON.stringify(args)}, { stdio: 'ignore' });
  `);
  assertCleanRun(nonNode);
  assert.ok([...nonNode.reasons].some((reason) => reason.startsWith('child:')));
});

test('node children with custom env are flagged only when NODE_OPTIONS is dropped', (t) => {
  const positive = runFixture(t, `
    require('node:child_process').spawnSync(process.execPath, ['-e', ''], {
      env: { PATH: process.env.PATH }, stdio: 'ignore'
    });
  `);
  assertCleanRun(positive);
  assert.ok(positive.reasons.has('child-uninstrumented:node'));

  const negative = runFixture(t, `
    require('node:child_process').spawnSync(process.execPath, ['-e', ''], {
      env: { ...process.env }, stdio: 'ignore'
    });
  `);
  assertCleanRun(negative);
  assert.ok(!negative.reasons.has('child-uninstrumented:node'));
});

test('worker threads run the preload and attribute reasons to the same owner', (t) => {
  const run = runFixture(t, `
    const { Worker } = require('node:worker_threads');
    const worker = new Worker('new Date(0).getHours()', { eval: true });
    worker.on('error', (error) => { throw error; });
  `);
  assertCleanRun(run);
  assert.ok(run.reasons.has('date-local:getHours'));
  assert.ok(run.entries.every((entry) => entry.owner === 'tests/scripts/timezoneProbe.test.js'));
  assert.ok(!run.reasons.has('worker'));
});

test('vm runInNewContext and createContext receive probe instrumentation', (t) => {
  const positive = runFixture(t, `
    const vm = require('node:vm');
    vm.runInNewContext('new Date(0).getMinutes()', {});
    const context = vm.createContext({});
    vm.runInContext('new Date(0).getSeconds()', context);
    new vm.Script('new Date(0).getHours()').runInNewContext({});
  `);
  assertCleanRun(positive);
  assert.ok(positive.reasons.has('date-local:getMinutes'));
  assert.ok(positive.reasons.has('date-local:getSeconds'));
  assert.ok(positive.reasons.has('date-local:getHours'));
  assert.ok(!positive.reasons.has('vm'));

  const negative = runFixture(t, `
    require('node:vm').runInNewContext('new Date(0).toISOString()', {});
  `);
  assertCleanRun(negative);
  assert.equal(negative.reasons.size, 0);
});

test('node:sqlite localtime SQL is detected and neutral SQL is not', (t) => {
  const positive = runFixture(t, `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.exec("SELECT datetime('now')");
    db.close();
  `);
  assertCleanRun(positive);
  assert.ok(positive.reasons.has('sqlite:exec'));

  const negative = runFixture(t, `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.exec("SELECT strftime('%Y', '2024-01-01')");
    db.prepare('SELECT unixepoch(?)').get('2024-01-01T00:00:00Z');
    db.close();
  `);
  assertCleanRun(negative);
  assert.equal(negative.reasons.size, 0);
});

test('multi-file test runner parents do not capture the first test file as owner', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tz-probe-runner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const one = path.join(root, 'one.test.js');
  const two = path.join(root, 'two.test.js');
  const probeDir = path.join(root, 'records');
  fs.writeFileSync(one, 'require("node:test")("one", () => {});');
  fs.writeFileSync(two, 'require("node:test")("two", () => {});');
  const env = {
    ...process.env,
    TZ_PROBE_DIR: probeDir,
    NODE_OPTIONS: `--require ${JSON.stringify(probePath)}`
  };
  delete env.TZ_PROBE_OWNER;
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_WORKER_ID;
  const result = spawnSync(process.execPath, ['--test', one, two], { cwd: repoRoot, env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const owners = new Set();
  for (const name of fs.readdirSync(probeDir)) {
    for (const line of fs.readFileSync(path.join(probeDir, name), 'utf8').split('\n').filter(Boolean)) {
      owners.add(JSON.parse(line).owner);
    }
  }
  assert.ok(owners.has(one.split(path.sep).join('/')), [...owners].join(', '));
  assert.ok(owners.has(two.split(path.sep).join('/')), [...owners].join(', '));
});

test('default-include sensitive listing uses injected file lists', () => {
  const files = ['tests/a.test.js', 'tests/b.test.js', 'tests/new.test.js'];
  const exempt = ['tests/a.test.js'];
  assert.deepEqual(manifest.sensitiveFiles(files, exempt), ['tests/b.test.js', 'tests/new.test.js']);
});
