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
  const script = path.join(root, options.scriptName || 'fixture.js');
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
  assert.ok(
    entries.some((entry) => entry.owner === 'tests/scripts/timezoneProbe.test.js'),
    'probe did not produce a record for the expected owner'
  );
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
    new Date(new String('2024-01-01T12:00:00'));
    new Date({ valueOf() { return '2024-01-01T12:00:00'; } });
    Date.parse('01/02/2024');
    Date.parse({ toString() { return '01/02/2024'; } });
    Date();
  `, { env: { TZ: 'Asia/Kathmandu' } });
  assertCleanRun(positive);
  assert.ok(positive.reasons.has('date-constructor:local-components'));
  assert.ok(positive.reasons.has('date-constructor:local-string'));
  assert.ok(positive.reasons.has('date-parse:local-string'));
  assert.ok(positive.reasons.has('date-constructor:coercible-object'));
  assert.ok(positive.reasons.has('date-parse:coercible'));
  assert.ok(positive.reasons.has('date-call:local-string'));

  const negative = runFixture(t, `
    new Date('2024-01-01');
    new Date('2024-01-01T12:00:00Z');
    new Date('2024-01-01T12:00:00+05:45');
    new Date('2024-01-01T12:00:00+0545');
    Date.parse('2024-01-01T12:00:00Z');
    new Date(new Date(0));
  `, { env: { TZ: 'Asia/Kathmandu' } });
  assertCleanRun(negative);
  assert.equal(negative.reasons.size, 0);
});

test('Date parsing treats local legacy strings, including numeric zero, as sensitive only outside UTC', (t) => {
  const kathmanduEnv = { TZ: 'Asia/Kathmandu' };
  const isoLocal = runFixture(t, "new Date('2026-10-23T00:00:00');", { env: kathmanduEnv });
  assertCleanRun(isoLocal);
  assert.ok(isoLocal.reasons.has('date-constructor:local-string'));

  const monthName = runFixture(t, "new Date('Oct 23 2026');", { env: kathmanduEnv });
  assertCleanRun(monthName);
  assert.ok(monthName.reasons.has('date-constructor:local-string'));

  const boxed = runFixture(t, "Date.parse(new String('Oct 23 2026'));", { env: kathmanduEnv });
  assertCleanRun(boxed);
  assert.ok(boxed.reasons.has('date-parse:coercible'));

  const vmPositive = runFixture(t, 'require("node:vm").runInNewContext("new Date(\'2026-10-23T00:00:00\')", {});', { env: kathmanduEnv });
  assertCleanRun(vmPositive);
  assert.ok(vmPositive.reasons.has('date-constructor:local-string'));

  const utcMonthName = runFixture(t, "new Date('Oct 23 2026');", { env: { TZ: 'UTC' } });
  assertCleanRun(utcMonthName);
  assert.equal(utcMonthName.reasons.size, 0, [...utcMonthName.reasons].join(', '));

  const negative = runFixture(t, `
    new Date('');
    new Date('Project');
    new Date('2026');
    new Date('2026-10');
    new Date('2026-10-23');
    new Date('+002026-10-23');
    new Date('2026-10-23T00:00:00Z');
    new Date('2026-10-23T00:00:00+05:45');
    new Date('2026-10-23T00:00:00.123Z');
    new Date('Fri Oct 23 2026 10:00:00 GMT+0545');
    new Date('Oct 23 2026 10:00 UTC');
    new Date('2026-10-23 10:00:00 -0800');
    Date.parse(undefined);
    require('node:vm').runInNewContext("new Date('2026-10-23')", {});
  `, { env: kathmanduEnv });
  assertCleanRun(negative);
  assert.equal(negative.reasons.size, 0, [...negative.reasons].join(', '));

  for (const text of ['0012-13-01', 'Session 3', 'key-1', 'key-1234', '+275760-09-13T12:00:00', '-2026', '20260-01', 's5']) {
    const legacyLocal = runFixture(t, `Date.parse(${JSON.stringify(text)});`, { env: kathmanduEnv });
    assertCleanRun(legacyLocal);
    assert.ok(legacyLocal.reasons.has('date-parse:local-string'), text);
  }

  const vmRangeEdge = runFixture(t, 'require("node:vm").runInNewContext("Date.parse(\'+275760-09-13T12:00:00\')", {});', { env: kathmanduEnv });
  assertCleanRun(vmRangeEdge);
  assert.ok(vmRangeEdge.reasons.has('date-parse:local-string'));

  const numericParse = runFixture(t, 'Date.parse(0);', { env: kathmanduEnv });
  assertCleanRun(numericParse);
  assert.ok(numericParse.reasons.has('date-parse:local-string'));
});

test('Date constructor flags functions with coercion hooks in the main realm', (t) => {
  const run = runFixture(t, `
    const coercible = function () {};
    coercible[Symbol.toPrimitive] = () => '2026-10-23T00:00:00Z';
    new Date(coercible);
  `);
  assertCleanRun(run);
  assert.ok(run.reasons.has('date-constructor:coercible-object'));
});

test('Date constructor flags functions with coercion hooks in the vm realm', (t) => {
  const run = runFixture(t, `
    require('node:vm').runInNewContext(\`
      const coercible = function () {};
      coercible[Symbol.toPrimitive] = () => '2026-10-23T00:00:00Z';
      new Date(coercible);
    \`, {});
  `);
  assertCleanRun(run);
  assert.ok(run.reasons.has('date-constructor:coercible-object'));
});

test('Date brand checks do not mistake objects inheriting Date.prototype for dates', (t) => {
  const main = runFixture(t, `
    const fake = Object.create(Date.prototype);
    Object.defineProperty(fake, Symbol.toPrimitive, { value: () => '2026-10-23T00:00:00' });
    new Date(fake);
  `, { env: { TZ: 'Asia/Kathmandu' } });
  assertCleanRun(main);
  assert.ok(main.reasons.has('date-constructor:coercible-object'), 'main realm');

  const vm = runFixture(t, `
    require('node:vm').runInNewContext(\`
      const fake = Object.create(Date.prototype);
      Object.defineProperty(fake, Symbol.toPrimitive, { value: () => '2026-10-23T00:00:00' });
      new Date(fake);
    \`, {});
  `, { env: { TZ: 'Asia/Kathmandu' } });
  assertCleanRun(vm);
  assert.ok(vm.reasons.has('date-constructor:coercible-object'), 'vm realm');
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

test('accessor-backed timeZone options count as local in the main realm', (t) => {
  const run = runFixture(t, `
    let reads = 0;
    const options = {};
    Object.defineProperty(options, 'timeZone', { get: () => { reads++; return 'UTC'; } });
    new Intl.DateTimeFormat('en-US', options);
    new Date(0).toLocaleString('en-US', options);
    if (reads !== 2) throw new Error('timeZone getter reads: ' + reads);
  `);
  assertCleanRun(run);
  assert.ok(run.reasons.has('intl:local-timezone'));
  assert.ok(run.reasons.has('date-local:toLocaleString'));
});

test('accessor-backed timeZone options count as local in the vm realm', (t) => {
  const run = runFixture(t, `
    require('node:vm').runInNewContext(\`
      let reads = 0;
      const options = {};
      Object.defineProperty(options, 'timeZone', { get: () => { reads++; return 'UTC'; } });
      new Intl.DateTimeFormat('en-US', options);
      new Date(0).toLocaleString('en-US', options);
      if (reads !== 2) throw new Error('timeZone getter reads: ' + reads);
    \`, {});
  `);
  assertCleanRun(run);
  assert.ok(run.reasons.has('intl:local-timezone'));
  assert.ok(run.reasons.has('date-local:toLocaleString'));
});

test('data timeZone properties on the prototype chain remain explicit', (t) => {
  const run = runFixture(t, `
    const options = Object.create({ timeZone: 'UTC' });
    new Intl.DateTimeFormat('en-US', options);
    new Date(0).toLocaleString('en-US', options);
    require('node:vm').runInNewContext(\`
      const options = Object.create({ timeZone: 'UTC' });
      new Intl.DateTimeFormat('en-US', options);
      new Date(0).toLocaleString('en-US', options);
    \`, {});
  `);
  assertCleanRun(run);
  assert.equal(run.reasons.size, 0, [...run.reasons].join(', '));
});

test('proxy formatter options count as local in the main realm', (t) => {
  const run = runFixture(t, `
    const options = new Proxy({ timeZone: 'UTC' }, {});
    new Intl.DateTimeFormat('en-US', options);
    new Date(0).toLocaleString('en-US', options);
  `);
  assertCleanRun(run);
  assert.ok(run.reasons.has('intl:local-timezone'));
  assert.ok(run.reasons.has('date-local:toLocaleString'));
});

test('proxy formatter options count as local in the vm realm', (t) => {
  const run = runFixture(t, `
    require('node:vm').runInNewContext("const options = new Proxy({ timeZone: 'UTC' }, {}); new Intl.DateTimeFormat('en-US', options); new Date(0).toLocaleString('en-US', options);", {});
  `);
  assertCleanRun(run);
  assert.ok(run.reasons.has('intl:local-timezone'));
  assert.ok(run.reasons.has('date-local:toLocaleString'));
});

test('locale array accessors count as local while data locales stay explicit', (t) => {
  const accessor = runFixture(t, `
    const locales = [];
    Object.defineProperty(locales, '0', { get: () => 'en-US' });
    new Intl.DateTimeFormat(locales, { timeZone: 'UTC' });
    new Date(0).toLocaleString(locales, { timeZone: 'UTC' });
  `);
  assertCleanRun(accessor);
  assert.ok(accessor.reasons.has('intl:local-timezone'));
  assert.ok(accessor.reasons.has('date-local:toLocaleString'));

  const vmAccessor = runFixture(t, `
    require('node:vm').runInNewContext("const locales = []; Object.defineProperty(locales, '0', { get: () => 'en-US' }); new Intl.DateTimeFormat(locales, { timeZone: 'UTC' }); new Date(0).toLocaleString(locales, { timeZone: 'UTC' });", {});
  `);
  assertCleanRun(vmAccessor);
  assert.ok(vmAccessor.reasons.has('intl:local-timezone'));
  assert.ok(vmAccessor.reasons.has('date-local:toLocaleString'));

  const clean = runFixture(t, `
    new Date(0).toLocaleString('en-US', { timeZone: 'UTC' });
    new Date(0).toLocaleString(['en-US'], { timeZone: 'UTC' });
  `);
  assertCleanRun(clean);
  assert.equal(clean.reasons.size, 0, [...clean.reasons].join(', '));
});

test('formatter option accessors count as local despite data timeZone', (t) => {
  const fixtures = {
    localeMatcher: "Object.defineProperty(options, 'localeMatcher', { get: () => 'lookup' });",
    calendar: "Object.defineProperty(options, 'calendar', { get: () => 'gregory' });"
  };
  for (const [property, accessor] of Object.entries(fixtures)) {
    const run = runFixture(t, `
      const options = { timeZone: 'UTC' };
      ${accessor}
      new Intl.DateTimeFormat('en-US', options);
      new Date(0).toLocaleString('en-US', options);
    `);
    assertCleanRun(run);
    assert.ok(run.reasons.has('intl:local-timezone'), property);
    assert.ok(run.reasons.has('date-local:toLocaleString'), property);
  }
});

test('Intl.DateTimeFormat keeps its call receiver and ignores a cleared host Map', (t) => {
  const run = runFixture(t, `
    const assert = require('node:assert/strict');
    const receiver = Object.create(Intl.DateTimeFormat.prototype);
    assert.equal(Intl.DateTimeFormat.call(receiver, 'en-US', { timeZone: 'UTC' }), receiver);
    assert.equal(receiver.resolvedOptions().timeZone, 'UTC');
    assert.equal(require('node:vm').runInNewContext(
      "const r = Object.create(Intl.DateTimeFormat.prototype);"
        + "Intl.DateTimeFormat.call(r, 'en-US', { timeZone: 'UTC' }) === r && r.resolvedOptions().timeZone === 'UTC'",
      {}
    ), true);
    const HostMap = globalThis.Map;
    globalThis.Map = undefined;
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: 'UTC' });
      require('node:vm').runInNewContext("new Intl.DateTimeFormat('en-US', { timeZone: 'UTC' })", {});
    } finally {
      globalThis.Map = HostMap;
    }
  `);
  assertCleanRun(run);
  assert.equal(run.reasons.size, 0, [...run.reasons].join(', '));
});

test('coercible formatter option values count as local in both realms', (t) => {
  const main = `
    const options = { timeZone: 'UTC', localeMatcher: { toString() { delete options.timeZone; return 'lookup'; } } };
    new Intl.DateTimeFormat('en-US', options);
  `;
  const vm = `
    require('node:vm').runInNewContext(
      "const options = { timeZone: 'UTC', localeMatcher: { toString() { delete options.timeZone; return 'lookup'; } } };"
        + "new Intl.DateTimeFormat('en-US', options);",
      {}
    );
  `;
  for (const [realm, code] of [['main', main], ['vm', vm]]) {
    const run = runFixture(t, code);
    assertCleanRun(run);
    assert.ok(run.reasons.has('intl:local-timezone'), `${realm}: ${[...run.reasons].join(', ')}`);
  }
});

test('node children inherit owner and NODE_OPTIONS while non-node children are flagged', (t) => {
  const nodeRun = runFixture(t, `
    const { spawnSync } = require('node:child_process');
    const child = process.argv[1] + '-child.js';
    require('node:fs').writeFileSync(child, '');
    const result = spawnSync(process.execPath, [child], { stdio: 'ignore' });
    if (result.status !== 0) process.exit(1);
    process.stdout.write(String(process.pid));
  `);
  assertCleanRun(nodeRun);
  const parentPid = Number(nodeRun.result.stdout.trim().split(/\s+/).pop());
  assert.ok(Number.isInteger(parentPid), nodeRun.result.stdout);
  assert.ok(nodeRun.entries.length >= 2);
  assert.ok(nodeRun.entries.every((entry) => entry.owner === 'tests/scripts/timezoneProbe.test.js'));
  assert.ok(
    nodeRun.entries.some((entry) => entry.owner === 'tests/scripts/timezoneProbe.test.js' && entry.pid !== parentPid),
    'expected a probe record from the child PID'
  );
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

test('NODE_OPTIONS merely mentioning the probe outside --require does not count as coverage', (t) => {
  const run = runFixture(t, `
    const env = {
      ...process.env,
      NODE_OPTIONS: '--title=' + ${JSON.stringify(probePath)}
    };
    require('node:child_process').spawnSync(process.execPath, ['-e', ''], { env, stdio: 'ignore' });
  `);
  assertCleanRun(run);
  assert.ok(run.reasons.has('child-uninstrumented:node'));
});

test('NODE_OPTIONS require spellings count as probe coverage', (t) => {
  const quoted = JSON.stringify(probePath);
  for (const nodeOptions of [
    `--require ${quoted}`,
    `-r ${quoted}`,
    `--require=${quoted}`
  ]) {
    const run = runFixture(t, `
      const env = { ...process.env, NODE_OPTIONS: ${JSON.stringify(nodeOptions)} };
      const child = require('node:child_process').spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { env, encoding: 'utf8' });
      if (child.status !== 0) {
        console.error(child.stderr || child.stdout);
        process.exit(1);
      }
      process.stdout.write(child.stdout);
    `);
    assertCleanRun(run);
    const childPid = Number(run.result.stdout.trim().split(/\s+/).pop());
    assert.ok(Number.isInteger(childPid), `${nodeOptions}: ${run.result.stdout}`);
    assert.ok(
      run.entries.some((entry) => entry.owner === 'tests/scripts/timezoneProbe.test.js' && entry.pid === childPid),
      `${nodeOptions}: expected a probe record from child PID ${childPid}`
    );
    assert.ok(!run.reasons.has('child-uninstrumented:node'), nodeOptions);
  }
});

test('node children without explicit env use the effective current env', (t) => {
  const run = runFixture(t, `
    delete process.env.NODE_OPTIONS;
    require('node:child_process').spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  `);
  assertCleanRun(run);
  assert.ok(run.reasons.has('child-uninstrumented:node'));
});

test('node children with explicit env require the probe owner', (t) => {
  const missingOwner = runFixture(t, `
    const env = { ...process.env };
    delete env.TZ_PROBE_OWNER;
    require('node:child_process').spawnSync(process.execPath, ['-e', ''], { env, stdio: 'ignore' });
  `);
  assertCleanRun(missingOwner);
  assert.ok(missingOwner.reasons.has('child-uninstrumented:node'));

  const wrongOwner = runFixture(t, `
    const env = { ...process.env, TZ_PROBE_OWNER: 'tests/scripts/other.test.js' };
    require('node:child_process').spawnSync(process.execPath, ['-e', ''], { env, stdio: 'ignore' });
  `);
  assertCleanRun(wrongOwner);
  assert.ok(wrongOwner.reasons.has('child-uninstrumented:node'));

  const correctOwner = runFixture(t, `
    require('node:child_process').spawnSync(process.execPath, ['-e', ''], {
      env: { ...process.env }, stdio: 'ignore'
    });
  `);
  assertCleanRun(correctOwner);
  assert.ok(!correctOwner.reasons.has('child-uninstrumented:node'));
});

test('inherited child and worker environments must retain the recorded owner', (t) => {
  const run = runFixture(t, `
    delete process.env.TZ_PROBE_OWNER;
    const child = require('node:child_process').spawnSync(process.execPath, ['-e', '']);
    require('node:assert/strict').equal(child.status, 0);
    new (require('node:worker_threads').Worker)('', { eval: true });
  `);
  assertCleanRun(run);
  assert.ok(run.reasons.has('child-uninstrumented:node'));
  assert.ok(run.reasons.has('worker-uninstrumented'));
});

test('node children are checked against a replaced process environment', (t) => {
  const run = runFixture(t, `
    const assert = require('node:assert/strict');
    process.env = {};
    const child = require('node:child_process').spawnSync(process.execPath, ['-e', '']);
    assert.equal(child.status, 0, child.error?.message);
  `);
  assertCleanRun(run);
  assert.ok(run.reasons.has('child-uninstrumented:node'));
});

test('child probe output must be absolute and child launch options are read by Node', (t) => {
  const relative = runFixture(t, `
    const path = require('node:path');
    const records = process.env.TZ_PROBE_DIR;
    process.chdir(__dirname);
    process.env.TZ_PROBE_DIR = path.basename(records);
    const cwd = path.join(__dirname, 'child');
    require('node:fs').mkdirSync(cwd);
    const child = require('node:child_process').spawnSync(process.execPath, ['-e', ''], { cwd });
    require('node:assert/strict').equal(child.status, 0);
  `);
  assertCleanRun(relative);
  assert.ok(relative.reasons.has('child-uninstrumented:node'));

  const accessor = runFixture(t, `
    const assert = require('node:assert/strict');
    let reads = 0;
    const child = require('node:child_process').spawnSync(process.execPath, ['-e', ''], {
      get env() {
        assert.equal(++reads, 1);
        return process.env;
      }
    });
    assert.equal(child.status, 0);
    assert.equal(reads, 1);
  `);
  assertCleanRun(accessor);
  assert.ok(accessor.reasons.has('child-uninstrumented:node'));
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
  assert.ok(!run.reasons.has('worker-uninstrumented'));
});

test('vm probe bridge does not clobber caller sandbox properties', (t) => {
  const run = runFixture(t, `
    const assert = require('node:assert/strict');
    const vm = require('node:vm');
    const sandbox = { __tokenMonitorTzProbeRecord: 42 };
    assert.equal(vm.runInNewContext('__tokenMonitorTzProbeRecord', sandbox), 42);
    assert.equal(sandbox.__tokenMonitorTzProbeRecord, 42);
  `);
  assertCleanRun(run);
  assert.ok(!run.reasons.has('vm'));
});

test('vm bridge descriptor failures record vm without throwing or mutating the sandbox', (t) => {
  const run = runFixture(t, `
    const vm = require('node:vm');
    let bridgeWrites = 0;
    const sandbox = new Proxy({}, {
      getOwnPropertyDescriptor(target, key) {
        if (typeof key === 'string' && key.startsWith('__tokenMonitorTzProbeRecord')) throw new Error('bridge descriptor failure');
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
      defineProperty(target, key, descriptor) {
        if (typeof key === 'string' && key.startsWith('__tokenMonitorTzProbeRecord')) bridgeWrites++;
        return Reflect.defineProperty(target, key, descriptor);
      },
      deleteProperty(target, key) {
        if (typeof key === 'string' && key.startsWith('__tokenMonitorTzProbeRecord')) bridgeWrites++;
        return Reflect.deleteProperty(target, key);
      }
    });
    if (vm.runInNewContext('40 + 2', sandbox) !== 42) throw new Error('vm result mismatch');
    if (bridgeWrites !== 0) throw new Error('bridge mutated the sandbox');
  `);
  assertCleanRun(run);
  assert.ok(run.reasons.has('vm'));
});

test('vm runInNewContext entry points preserve context code-generation options', (t) => {
  const run = runFixture(t, `
    const assert = require('node:assert/strict');
    const vm = require('node:vm');
    const options = { contextCodeGeneration: { strings: false } };
    for (const runInContext of [
      () => vm.runInNewContext('eval("1")', {}, options),
      () => new vm.Script('eval("1")').runInNewContext({}, options)
    ]) {
      let error;
      try { runInContext(); } catch (caught) { error = caught; }
      assert.equal(error?.name, 'EvalError');
    }
  `);
  assertCleanRun(run);
  assert.equal(run.reasons.size, 0, [...run.reasons].join(', '));
});

test('vm Script runInNewContext preserves subclass overrides', (t) => {
  const run = runFixture(t, `
    const { Script } = require('node:vm');
    class CustomScript extends Script {
      runInContext() { return 42; }
    }
    require('node:assert/strict').equal(new CustomScript('1').runInNewContext(), 42);
  `);
  assertCleanRun(run);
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

test('vm formatters do not depend on sandbox utility globals', (t) => {
  for (const key of ['Map', 'Object', 'Reflect', 'Array']) {
    const explicitSource = `
      const result = require('node:vm').runInNewContext(
        "new Intl.DateTimeFormat('en-US', { timeZone: 'UTC' }).format(new Date(0))",
        { ${key}: undefined }
      );
      console.log(result);
    `;
    const plainEnv = { ...process.env, NODE_OPTIONS: '' };
    delete plainEnv.TZ_PROBE_DIR;
    delete plainEnv.TZ_PROBE_OWNER;
    const plain = spawnSync(process.execPath, ['-e', explicitSource], {
      cwd: repoRoot,
      env: plainEnv,
      encoding: 'utf8'
    });
    assert.equal(plain.status, 0, `${key}: ${plain.stderr || plain.stdout}`);

    const probed = runFixture(t, explicitSource);
    assertCleanRun(probed);
    assert.equal(probed.result.stdout, plain.stdout, key);
    assert.equal(probed.reasons.size, 0, `${key}: ${[...probed.reasons].join(', ')}`);

    const local = runFixture(t, `
      require('node:vm').runInNewContext(
        "new Intl.DateTimeFormat('en-US').format(new Date(0))",
        { ${key}: undefined }
      );
    `);
    assertCleanRun(local);
    assert.ok(local.reasons.has('intl:local-timezone'), key);
  }
});

test('node:sqlite date and time spellings are detected in independent fixtures', (t) => {
  const sqlRun = (method, sql) => runFixture(t, `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.${method}(${JSON.stringify(sql)});
    db.close();
  `);
  const cases = [
    ['exec', "SELECT date('2024-01-01')", 'sqlite:exec'],
    ['exec', "SELECT time('12:00:00')", 'sqlite:exec'],
    ['exec', "SELECT datetime('2024-01-01T00:00:00Z')", 'sqlite:exec'],
    ['exec', "SELECT strftime('%Y', '2024-01-01')", 'sqlite:exec'],
    ['exec', "SELECT julianday('2024-01-01')", 'sqlite:exec'],
    ['prepare', 'SELECT unixepoch(?)', 'sqlite:prepare'],
    ['prepare', 'SELECT "datetime"(?, ?)', 'sqlite:prepare'],
    ['prepare', 'SELECT datetime/**/(?, ?)', 'sqlite:prepare'],
    ['prepare', 'SELECT [julianday] (?)', 'sqlite:prepare'],
    ['exec', "SELECT 'localtime'", 'sqlite:exec'],
    ['prepare', "SELECT/* note */datetime('2026-10-23', ?)", 'sqlite:prepare'],
    ['prepare', "SELECT '--', datetime(?, ?)", 'sqlite:prepare'],
    ['prepare', "SELECT '--', datetime/**/(?, ?) AS stamp", 'sqlite:prepare']
  ];
  for (const [method, sql, expected] of cases) {
    const run = sqlRun(method, sql);
    assertCleanRun(run);
    assert.ok(run.reasons.has(expected), sql);
    assert.equal(run.reasons.size, 1, `${sql}: ${[...run.reasons].join(', ')}`);
  }
});

test('node:sqlite SQL tag stores are conservatively treated as timezone sensitive', (t) => {
  const { DatabaseSync } = require('node:sqlite');
  if (typeof DatabaseSync.prototype.createTagStore !== 'function') {
    t.skip('SQLite SQL tag stores are unavailable on this Node version');
    return;
  }

  const run = runFixture(t, `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(':memory:');
    const sql = ["SELECT date(0, 'unixepoch', 'localtime')"];
    sql.raw = [...sql];
    db.createTagStore().get(sql);
    db.close();
  `);
  assertCleanRun(run);
  assert.ok(run.reasons.has('sqlite:createTagStore'));
});

test('node:sqlite plain columns and parameters stay clean', (t) => {
  const columnOnly = runFixture(t, `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE t(time TEXT)');
    db.prepare('SELECT time FROM t');
    db.close();
  `);
  assertCleanRun(columnOnly);
  assert.equal(columnOnly.reasons.size, 0);

  const parameterOnly = runFixture(t, `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.prepare('SELECT ?').get('2024-01-01T00:00:00Z');
    db.close();
  `);
  assertCleanRun(parameterOnly);
  assert.equal(parameterOnly.reasons.size, 0);
});

test('Intl.DateTimeFormat prototype constructor is instrumented in main and vm realms', (t) => {
  const positive = runFixture(t, `
    const assert = require('node:assert/strict');
    assert.equal(Intl.DateTimeFormat.prototype.constructor, Intl.DateTimeFormat);
    new Intl.DateTimeFormat.prototype.constructor('en-US');
  `);
  assertCleanRun(positive);
  assert.ok(positive.reasons.has('intl:local-timezone'));

  const vmPositive = runFixture(t, `
    require('node:vm').runInNewContext('new Intl.DateTimeFormat.prototype.constructor("en-US")', {});
  `);
  assertCleanRun(vmPositive);
  assert.ok(vmPositive.reasons.has('intl:local-timezone'));

  const negative = runFixture(t, `
    new Intl.DateTimeFormat.prototype.constructor('en-US', { timeZone: 'UTC' });
    require('node:vm').runInNewContext('new Intl.DateTimeFormat.prototype.constructor("en-US", { timeZone: "UTC" })', {});
  `);
  assertCleanRun(negative);
  assert.equal(negative.reasons.size, 0);
});

test('process.env TZ reads are detected while writes and deletes are not', (t) => {
  const positive = runFixture(t, `
    process.env.TZ;
    'TZ' in process.env;
    Object.getOwnPropertyDescriptor(process.env, 'TZ');
  `);
  assertCleanRun(positive);
  assert.ok(positive.reasons.has('env:TZ'));

  const writeOnly = runFixture(t, `
    const sample = new Date('2024-01-01T00:00:00Z');
    const before = sample.getTimezoneOffset();
    process.env.TZ = before === -345 ? 'UTC' : 'Asia/Kathmandu';
    const after = new Date('2024-01-01T00:00:00Z').getTimezoneOffset();
    if (after === before) throw new Error('TZ assignment did not reach Node timezone handling');
    delete process.env.TZ;
  `);
  assertCleanRun(writeOnly);
  assert.ok(!writeOnly.reasons.has('env:TZ'));

  const enumerationAndDefaultChild = runFixture(t, `
    process.env.TZ_PROBE_CHILD_MARKER = 'present';
    if (!Object.keys(process.env).includes('TZ_PROBE_CHILD_MARKER')) throw new Error('Object.keys lost env entries');
    if ({ ...process.env }.TZ_PROBE_CHILD_MARKER !== 'present') throw new Error('spread lost env entries');
    const child = require('node:child_process').spawnSync(process.execPath, [
      '-e', 'if (process.env.TZ_PROBE_CHILD_MARKER !== "present") process.exit(1)'
    ], { stdio: 'ignore' });
    delete process.env.TZ_PROBE_CHILD_MARKER;
    if (child.status !== 0) throw new Error('default child env lost entries');
  `);
  assertCleanRun(enumerationAndDefaultChild);
});

test('ESM named child_process imports use the probe wrappers', (t) => {
  const shell = process.platform === 'win32' ? 'cmd.exe' : 'sh';
  const args = process.platform === 'win32' ? ['/c', 'exit 0'] : ['-c', 'exit 0'];
  const run = runFixture(t, `
    import { spawnSync } from 'node:child_process';
    spawnSync(${JSON.stringify(shell)}, ${JSON.stringify(args)}, { stdio: 'ignore' });
  `, { scriptName: 'fixture.mjs' });
  assertCleanRun(run);
  assert.ok(run.reasons.has(`child:${shell}`), [...run.reasons].join(', '));
});

test('promisified execFile is inspected before spawning children', (t) => {
  const shell = process.platform === 'win32' ? 'cmd.exe' : 'sh';
  const args = process.platform === 'win32' ? ['/c', 'exit 0'] : ['-c', 'exit 0'];
  const run = runFixture(t, `
    const { promisify } = require('node:util');
    const childProcess = require('node:child_process');
    const execFile = promisify(childProcess.execFile);
    execFile(${JSON.stringify(shell)}, ${JSON.stringify(args)})
      .catch((error) => { console.error(error); process.exit(1); });
  `);
  assertCleanRun(run);
  assert.ok(run.reasons.has(`child:${shell}`), [...run.reasons].join(', '));
});

test('promisified exec is inspected before spawning children', (t) => {
  const shell = process.platform === 'win32' ? 'cmd.exe' : 'sh';
  const execCommand = process.platform === 'win32' ? 'cmd.exe /c exit 0' : 'sh -c "exit 0"';
  const run = runFixture(t, `
    const { promisify } = require('node:util');
    const childProcess = require('node:child_process');
    const exec = promisify(childProcess.exec);
    exec(${JSON.stringify(execCommand)})
      .catch((error) => { console.error(error); process.exit(1); });
  `);
  assertCleanRun(run);
  assert.ok(run.reasons.has(`child:${shell}`), [...run.reasons].join(', '));
});

test('node children with explicit env require both probe preload and probe output directory', (t) => {
  const missingOutput = runFixture(t, `
    const env = { ...process.env };
    delete env.TZ_PROBE_DIR;
    require('node:child_process').spawnSync(process.execPath, ['-e', ''], { env, stdio: 'ignore' });
  `);
  assertCleanRun(missingOutput);
  assert.ok(missingOutput.reasons.has('child-uninstrumented:node'));

  const complete = runFixture(t, `
    require('node:child_process').spawnSync(process.execPath, ['-e', ''], {
      env: { ...process.env }, stdio: 'ignore'
    });
  `);
  assertCleanRun(complete);
  assert.ok(!complete.reasons.has('child-uninstrumented:node'));
});

test('children and workers writing probe records to another directory are flagged', (t) => {
  const child = runFixture(t, `
    const env = { ...process.env, TZ_PROBE_DIR: require('node:path').join(__dirname, 'elsewhere') };
    require('node:child_process').spawnSync(process.execPath, ['-e', ''], { env, stdio: 'ignore' });
  `);
  assertCleanRun(child);
  assert.ok(child.reasons.has('child-uninstrumented:node'), [...child.reasons].join(', '));

  const worker = runFixture(t, `
    const { Worker } = require('node:worker_threads');
    const env = { ...process.env, TZ_PROBE_DIR: '' };
    new Worker('', { eval: true, env });
  `);
  assertCleanRun(worker);
  assert.ok(worker.reasons.has('worker-uninstrumented'), [...worker.reasons].join(', '));
});

test('workers with explicit env missing probe output are flagged', (t) => {
  const run = runFixture(t, `
    const { Worker } = require('node:worker_threads');
    const env = { ...process.env };
    delete env.TZ_PROBE_DIR;
    new Worker('', { eval: true, env });
  `);
  assertCleanRun(run);
  assert.ok(run.reasons.has('worker-uninstrumented'));
});

test('workers with explicit env missing probe preload are flagged', (t) => {
  const run = runFixture(t, `
    const { Worker } = require('node:worker_threads');
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    new Worker('', { eval: true, env, execArgv: [] });
  `);
  assertCleanRun(run);
  assert.ok(run.reasons.has('worker-uninstrumented'));
});

test('workers with inherited env stay covered', (t) => {
  const run = runFixture(t, `
    const { Worker } = require('node:worker_threads');
    const worker = new Worker('new Date(0).getHours()', { eval: true, execArgv: [] });
    worker.on('error', (error) => { console.error(error); process.exitCode = 1; });
    worker.on('exit', (code) => { if (code !== 0) process.exitCode = code; });
  `);
  assertCleanRun(run);
  assert.ok(
    run.entries.some((entry) => entry.owner === 'tests/scripts/timezoneProbe.test.js' && entry.reasons.includes('date-local:getHours')),
    'expected the worker local-Date reason on an owner record'
  );
  assert.ok(!run.reasons.has('worker-uninstrumented'));
});

test('workers with execArgv preload stay covered', (t) => {
  const run = runFixture(t, `
    const { Worker } = require('node:worker_threads');
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    const worker = new Worker('new Date(0).getHours()', {
      eval: true,
      env,
      execArgv: ['--require', ${JSON.stringify(probePath)}]
    });
    worker.on('error', (error) => { console.error(error); process.exitCode = 1; });
    worker.on('exit', (code) => { if (code !== 0) process.exitCode = code; });
  `);
  assertCleanRun(run);
  assert.ok(
    run.entries.some((entry) => entry.owner === 'tests/scripts/timezoneProbe.test.js' && entry.reasons.includes('date-local:getHours')),
    'expected the worker local-Date reason on an owner record'
  );
  assert.ok(!run.reasons.has('worker-uninstrumented'));
});

test('workers with explicit env require the probe owner', (t) => {
  const missingOwner = runFixture(t, `
    const { Worker } = require('node:worker_threads');
    const env = { ...process.env };
    delete env.TZ_PROBE_OWNER;
    new Worker('', { eval: true, env });
  `);
  assertCleanRun(missingOwner);
  assert.ok(missingOwner.reasons.has('worker-uninstrumented'));

  const wrongOwner = runFixture(t, `
    const { Worker } = require('node:worker_threads');
    new Worker('', { eval: true, env: { ...process.env, TZ_PROBE_OWNER: 'tests/scripts/other.test.js' } });
  `);
  assertCleanRun(wrongOwner);
  assert.ok(wrongOwner.reasons.has('worker-uninstrumented'));

  const correctOwner = runFixture(t, `
    const { Worker } = require('node:worker_threads');
    new Worker('', { eval: true, env: { ...process.env } });
  `);
  assertCleanRun(correctOwner);
  assert.ok(!correctOwner.reasons.has('worker-uninstrumented'));
});

test('worker termination preserves incrementally written reasons', (t) => {
  const run = runFixture(t, `
    const { Worker } = require('node:worker_threads');
    const worker = new Worker(
      'const { parentPort } = require("node:worker_threads"); new Date(0).getHours(); parentPort.postMessage("ready"); while (true) {}',
      { eval: true }
    );
    worker.once('message', () => worker.terminate());
    worker.once('exit', () => process.exit(0));
  `);
  assertCleanRun(run);
  assert.ok(run.reasons.has('date-local:getHours'));
});

test('SIGKILLed node children preserve incrementally written reasons', { skip: process.platform === 'win32' }, (t) => {
  const run = runFixture(t, `
    const child = require('node:child_process').spawnSync(process.execPath, [
      '-e', 'new Date(0).getHours(); process.kill(process.pid, "SIGKILL")'
    ], { env: { ...process.env }, stdio: 'ignore' });
    if (child.signal !== 'SIGKILL') throw new Error('child did not SIGKILL itself');
  `);
  assertCleanRun(run);
  assert.ok(run.reasons.has('date-local:getHours'));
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

test('timezone manifest NODE_OPTIONS quoting loads the probe from a path with spaces', (t) => {
  const weird = 'C:\\dir space\\quo"te\\probe.js';
  assert.equal(
    manifest.nodeOptionsWithProbe(weird),
    '--require "C:\\\\dir space\\\\quo\\"te\\\\probe.js"'
  );

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tz probe dir-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const copiedProbe = path.join(root, 'tz-probe.js');
  const script = path.join(root, 'fixture.js');
  const probeDir = path.join(root, 'records');
  fs.copyFileSync(probePath, copiedProbe);
  fs.writeFileSync(script, `
    const child = require('node:child_process').spawnSync(process.execPath, ['-e', ''], {
      env: { ...process.env }, encoding: 'utf8'
    });
    require('node:assert/strict').equal(child.status, 0, child.stderr);
    process.stdout.write(String(child.pid));
  `);
  const env = {
    ...process.env,
    TZ_PROBE_OWNER: 'tests/scripts/timezoneProbe.test.js',
    TZ_PROBE_DIR: probeDir,
    NODE_OPTIONS: manifest.nodeOptionsWithProbe(copiedProbe)
  };
  const result = spawnSync(process.execPath, [script], { cwd: repoRoot, env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const entries = [];
  for (const name of fs.readdirSync(probeDir)) {
    for (const line of fs.readFileSync(path.join(probeDir, name), 'utf8').split('\n').filter(Boolean)) {
      entries.push(JSON.parse(line));
    }
  }
  assert.ok(entries.some((entry) => entry.pid === Number(result.stdout.trim())
    && entry.owner === 'tests/scripts/timezoneProbe.test.js'), 'expected a probe record from the child');
  assert.ok(entries.every((entry) => entry.owner === 'tests/scripts/timezoneProbe.test.js'));
  assert.ok(!entries.some((entry) => entry.reasons.includes('child-uninstrumented:node')));
});

test('default-include sensitive listing uses injected file lists', () => {
  const files = ['tests/a.test.js', 'tests/b.test.js', 'tests/new.test.js'];
  const exempt = ['tests/a.test.js'];
  assert.deepEqual(manifest.sensitiveFiles(files, exempt), ['tests/b.test.js', 'tests/new.test.js']);
});

test('timezone manifest write is restricted to Linux', () => {
  assert.throws(
    () => manifest.assertLinuxWritePlatform('darwin'),
    /must be generated on linux, not darwin.*macOS generation misses Linux-only paths/
  );
  assert.doesNotThrow(() => manifest.assertLinuxWritePlatform('linux'));
});
