'use strict';

const assert = require('node:assert/strict');
const { execFile, spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createLimitsHistoryStore } = require('../../src/electron/limits/historyStore');
const { projectLimitStatsForDisplay } = require('../../src/electron/limits/statsPresentation');
const { aggregateLimits } = require('../../src/shared/limits/core');
const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
const { accountKey } = require('../../src/shared/providers/antigravity/oauth');
const { startLinuxStatusLine, startMacStatusLine } = require('../../src/shared/providers/antigravity/cliPty');
const { readStatusLineQuota } = require('../../src/shared/providers/antigravity/cliStatusLine');

const FIXTURE_RESET = new Date(2026, 10, 8, 12).toISOString();
const statusLine = (email, fraction) => ({
  product: 'antigravity',
  email,
  plan_tier: 'Google AI Pro',
  quota: { 'gemini-weekly': { remaining_fraction: fraction, reset_time: FIXTURE_RESET } }
});

test('Antigravity CLI statusLine hook saves only account and supported quota data', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-agy-statusline-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'quota.json');
  const hook = require.resolve('../../src/shared/providers/antigravity/cliStatusLine');
  const input = {
    ...statusLine(' A@Example.COM ', 0),
    conversation_id: 'fixture-conversation',
    transcript_path: '/fixture/transcript',
    quota: {
      ...statusLine('', 0).quota,
      '3p-5h': { disabled: true, remaining_fraction: 1 },
      'gemini-argon-wtu-weekly': { remaining_fraction: 0.75 },
      'credit-balance': { remaining_amount: 100 }
    }
  };
  const runHook = frame => spawnSync(process.execPath, [hook, file], {
    input: JSON.stringify(frame), encoding: 'utf8'
  });
  const first = runHook(input);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, '');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(saved, {
    product: 'antigravity',
    email: 'a@example.com',
    plan_tier: 'Google AI Pro',
    quota: {
      'gemini-weekly': { remaining_fraction: 0, reset_time: FIXTURE_RESET, disabled: false },
      '3p-5h': { remaining_fraction: null, reset_time: null, disabled: true },
      'gemini-argon-wtu-weekly': { remaining_fraction: 0.75, reset_time: null, disabled: false }
    }
  });
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(runHook({ ...input, email: '' }).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), saved);
  assert.equal(runHook({ ...input, quota: { ...input.quota, 'extra-weekly': { remaining_fraction: 1 } } }).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { unsupportedWindows: true });
});

test('Antigravity CLI retains the captured quota while the probe shuts down', async () => {
  const elapsed = new Date(2026, 10, 3, 8).toISOString();
  const frame = statusLine('fixture@example.com', 0.5);
  frame.quota['3p-5h'] = { remaining_fraction: 1, reset_time: elapsed };
  frame.quota['3p-weekly'] = { remaining_fraction: 0.75, reset_time: elapsed };
  frame.quota['gemini-argon-wtu-weekly'] = { disabled: true, reset_time: elapsed };
  const reading = await readStatusLineQuota('agy', {
    env: {},
    now: () => new Date(2026, 10, 3, 9).getTime(),
    startAntigravityStatusLine(_command, _args, { cwd }) {
      const file = path.join(cwd, 'quota.json');
      fs.writeFileSync(file, JSON.stringify(frame));
      const child = new EventEmitter();
      return {
        child,
        stop() {
          fs.rmSync(file, { force: true });
          setTimeout(() => child.emit('close'), 225);
        }
      };
    }
  });
  assert.equal(reading?.accountEmail, 'fixture@example.com');
  assert.deepEqual(reading.windows.map(({ name, remainingFraction, resetTime, showMeter }) => [
    name, remainingFraction, resetTime, showMeter
  ]), [
    ['Gemini weekly', 0.5, FIXTURE_RESET, true],
    ['Gemini 4 Argon weekly', null, null, false],
    ['Claude/GPT 5-hour', 1, null, true]
  ]);
});

const startPty = { darwin: startMacStatusLine, linux: startLinuxStatusLine }[process.platform];
test(`automatic Antigravity CLI A → B → A resumes A’s persistent history on ${process.platform}`, { skip: !startPty }, async t => {
  if (process.platform === 'linux') {
    const guard = require.resolve('../../src/shared/providers/antigravity/cliLandlock');
    const check = spawnSync(process.execPath, [guard, process.execPath, '-p', 'true'], {
      cwd: os.tmpdir(), encoding: 'utf8'
    });
    assert.ifError(check.error);
    // The guard exits silently with status 1 when it cannot apply Landlock.
    if (check.status === 1 && check.stdout === '' && check.stderr === '') {
      t.skip('Landlock filesystem protection is unavailable');
      return;
    }
    assert.equal(check.status, 0, check.stderr);
    assert.equal(check.stdout.trim(), 'true');
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-agy-cli-history-'));
  const home = path.join(directory, "settings owner's home");
  const cliSettings = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
  const sharedSettings = path.join(home, '.gemini', 'config', 'config.json');
  const cliSettingsText = JSON.stringify({ title: { type: 'command', command: '/usr/bin/touch title-ran' } });
  const fixture = path.join(directory, "signed-in CLI owner's fixture.cjs");
  const database = path.join(directory, 'history.sqlite');
  const time = minute => new Date(2026, 10, 3, 9, minute).getTime();
  let now = time(0);
  const errors = [];
  const openHistory = () => createLimitsHistoryStore(database, { now: () => now, onError: error => errors.push(error) });
  let history = openHistory();
  t.after(async () => {
    await history.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  // Exercise the real native PTY, temporary hook and settings write protection.
  for (const file of [cliSettings, sharedSettings]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, file === cliSettings ? cliSettingsText : '{"existing":true}\n');
  }
  fs.writeFileSync(path.join(directory, 'agy'), '');
  fs.writeFileSync(fixture, `
    const { spawnSync } = require('node:child_process');
    const fs = require('node:fs');
    const path = require('node:path');
    const { devNull } = require('node:os');
    const args = process.argv.slice(2);
    if (args[0] !== '--settings' || args[2] !== '--log-file' || args[3] !== devNull
        || !process.stdin.isTTY || !process.stdout.isTTY) process.exit(30);
    const settings = JSON.parse(args[1]);
    const home = process.env.HOME;
    const configuredTitle = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8')).title;
    if (settings.title?.enabled !== false) spawnSync('/bin/sh', ['-c', configuredTitle.command]);
    const replaced = path.join(process.cwd(), 'replacement');
    fs.writeFileSync(replaced, 'should be denied');
    for (const name of ['antigravity-cli/settings.json', 'config/config.json']) {
      const file = path.join(home, '.gemini', name);
      for (const attempt of [
        () => fs.writeFileSync(file, 'should be denied'),
        () => fs.renameSync(replaced, file)
      ]) {
        try { attempt(); process.exit(31); }
        catch (error) { if (!['EPERM', 'EACCES', 'EXDEV', 'EBUSY'].includes(error.code)) throw error; }
      }
    }
    fs.writeFileSync(path.join(process.cwd(), 'trace.json'), JSON.stringify({
      cwd: process.cwd(), pid: process.pid, titleRan: fs.existsSync('title-ran')
    }));
    const result = spawnSync('/bin/sh', ['-c', settings.statusLine.command], {
      input: process.env.TM_FIXTURE_FRAME
    });
    if (result.status !== 0 || result.stdout.length > 0) process.exit(32);
    if (JSON.parse(process.env.TM_FIXTURE_FRAME).email) setInterval(() => {}, 1000);
  `);
  const cliCalls = [];
  const probes = [];
  let frame = {};
  const deviceId = 'fixture-device';
  const runtime = createLimitsRuntime({ limitProviders: ['antigravity'], deviceId }, {
    now: () => now,
    autoStart: false,
    autoRetry: false,
    env: { ...process.env, PATH: directory, HOME: home, USERPROFILE: home },
    resolveLimitsCliEnv: async env => ({
      ...env,
      TM_FIXTURE_FRAME: JSON.stringify(frame)
    }),
    startAntigravityStatusLine(_command, args, options) {
      const runner = startPty(process.execPath, [fixture, ...args], options);
      assert.ok(runner);
      runner.child.once('close', code => {
        const trace = path.join(options.cwd, 'trace.json');
        if (fs.existsSync(trace)) probes.push(JSON.parse(fs.readFileSync(trace, 'utf8')));
        else errors.push(new Error(`native fixture did not start (helper exit ${code})`));
      });
      return runner;
    },
    execFile(_command, args, options, callback) {
      cliCalls.push(args);
      const stdout = args[0] === '--version' ? '1.5.22' : JSON.stringify({
        status: 'SUCCESS',
        num_turns: 0,
        command: { data: { groups: [
          { name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 0.5 }] },
          { name: 'Claude/GPT', buckets: [{ window: 'weekly', remaining_fraction: 0.75 }] },
          { name: 'Extra', buckets: [{ window: 'weekly', remaining_fraction: 0.25 }] }
        ] } }
      });
      return execFile(process.execPath, ['-p', JSON.stringify(stdout)], options, callback);
    }
  });
  t.after(() => runtime.stop());
  async function refresh() {
    await runtime.refresh({ provider: 'antigravity' }, 'manual');
    const snapshot = runtime.getSnapshot();
    assert.equal(snapshot.providers.length, 1);
    const devices = [{ deviceId, limits: snapshot }];
    const limits = aggregateLimits(devices, 0, now);
    const visible = projectLimitStatsForDisplay({ devices, limits }, { localDeviceId: deviceId });
    await history.record('local', visible.limits);
    assert.equal(visible.limits.providers.length, 1);
    return visible.limits.providers[0];
  }
  async function observe(minute, email, fraction) {
    frame = statusLine(email, fraction);
    now = time(minute);
    const row = await refresh();
    assert.equal(row.status, 'ok');
    assert.equal(row.accountKey, accountKey(email));
    assert.equal(row.accountLabel, 'Pro');
    assert.equal(row.updatedAt, new Date(time(minute)).toISOString());
    return row;
  }
  async function points(row) {
    const result = await history.query('local', row);
    assert.equal(result.persistent, true);
    return result.windows[0].points.map(point => [point.at, point.value]);
  }
  const anonymous = await refresh();
  assert.equal(anonymous.accountEmail, '');
  const firstA = await observe(5, 'a@example.com', 0.875);
  const b = await observe(10, 'b@example.com', 0.375);
  assert.notEqual(firstA.accountKey, b.accountKey);
  assert.notEqual(anonymous.accountKey, b.accountKey);

  await history.close();
  history = openHistory();
  const nextA = await observe(15, ' A@Example.COM ', 0.75);
  assert.equal(nextA.accountKey, firstA.accountKey);
  assert.equal(nextA.accountEmail, firstA.accountEmail);
  assert.notEqual(anonymous.accountKey, nextA.accountKey);
  assert.deepEqual(await points(nextA), [[time(5), 12.5], [time(15), 25]]);
  assert.deepEqual(await points(b), [[time(10), 62.5]]);
  assert.deepEqual(await points(anonymous), [[time(0), 50]]);
  assert.deepEqual(cliCalls, [['--version'], ['usage', '--json'], ['--version'], ['--version'], ['--version']]);

  async function checkFallback(minute, quota) {
    frame = statusLine('a@example.com', 1);
    Object.assign(frame.quota, quota);
    now = time(minute);
    const fallback = await refresh();
    assert.equal(fallback.accountEmail, '');
    assert.equal(fallback.accountKey, anonymous.accountKey);
    assert.equal(fallback.windows[0].usedPercent, 50);
    assert.deepEqual(fallback.windows.map(window => window.label), ['Gemini weekly', 'Claude/GPT weekly', 'Extra weekly']);
    assert.deepEqual(cliCalls.slice(-2), [['--version'], ['usage', '--json']]);
  }
  await checkFallback(26, { 'extra-weekly': { remaining_fraction: 0.25 } });
  await checkFallback(27, { '3p-weekly': { remaining_fraction: 0.5, reset_time: new Date(time(0)).toISOString() } });
  assert.deepEqual(await points(nextA), [[time(5), 12.5], [time(15), 25]]);
  assert.equal(new Set(probes.map(probe => probe.cwd)).size, 6);
  for (const probe of probes) {
    assert.equal(probe.titleRan, false);
    assert.equal(fs.existsSync(probe.cwd), false);
    assert.throws(() => process.kill(probe.pid, 0), { code: 'ESRCH' });
  }
  assert.equal(fs.readFileSync(cliSettings, 'utf8'), cliSettingsText);
  assert.equal(fs.readFileSync(sharedSettings, 'utf8'), '{"existing":true}\n');
  assert.deepEqual(errors, []);
});
