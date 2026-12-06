'use strict';

const assert = require('node:assert/strict');
const { execFile, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createLimitsHistoryStore } = require('../../src/electron/limits/historyStore');
const { projectLimitStatsForDisplay } = require('../../src/electron/limits/statsPresentation');
const { aggregateLimits } = require('../../src/shared/limits/core');
const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
const { accountKey } = require('../../src/shared/providers/antigravity/oauth');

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
      'unknown-weekly': { remaining_fraction: 1 }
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
});

test('automatic macOS Antigravity CLI A → B → A resumes A’s persistent history', { skip: process.platform !== 'darwin' }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-agy-cli-history-'));
  const home = path.join(directory, "settings owner's home");
  const cliSettings = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
  const sharedSettings = path.join(home, '.gemini', 'config', 'config.json');
  const fixture = path.join(directory, "signed-in CLI owner's fixture.cjs");
  const trace = path.join(directory, 'probes.txt');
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

  // Exercise the real macOS PTY, temporary hook and settings write protection.
  for (const file of [cliSettings, sharedSettings]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"existing":true}\n');
  }
  fs.writeFileSync(path.join(directory, 'agy'), '#!/bin/sh\nexec "$TM_FIXTURE_NODE" "$TM_FIXTURE_SCRIPT" "$@"\n', { mode: 0o700 });
  fs.writeFileSync(fixture, `
    const { spawnSync } = require('node:child_process');
    const fs = require('node:fs');
    const path = require('node:path');
    const args = process.argv.slice(2);
    if (args[0] !== '--settings' || args[2] !== '--log-file' || args[3] !== '/dev/null'
        || !process.stdin.isTTY || !process.stdout.isTTY) process.exit(30);
    const settings = JSON.parse(args[1]);
    for (const name of ['antigravity-cli/settings.json', 'config/config.json']) {
      try {
        fs.writeFileSync(path.join(process.env.HOME, '.gemini', name), 'should be denied');
        process.exit(31);
      } catch (error) { if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error; }
    }
    fs.appendFileSync(process.env.TM_FIXTURE_TRACE, JSON.stringify({ cwd: process.cwd(), pid: process.pid }) + '\\n');
    const result = spawnSync('/bin/sh', ['-c', settings.statusLine.command], {
      input: process.env.TM_FIXTURE_FRAME
    });
    if (result.status !== 0 || result.stdout.length > 0) process.exit(32);
    if (JSON.parse(process.env.TM_FIXTURE_FRAME).email) setInterval(() => {}, 1000);
  `);
  const cliCalls = [];
  let frame = {};
  const deviceId = 'fixture-device';
  const runtime = createLimitsRuntime({ limitProviders: ['antigravity'], deviceId }, {
    now: () => now,
    autoStart: false,
    autoRetry: false,
    env: { PATH: directory, HOME: home },
    resolveLimitsCliEnv: async env => ({
      ...env,
      TM_FIXTURE_NODE: process.execPath,
      TM_FIXTURE_SCRIPT: fixture,
      TM_FIXTURE_TRACE: trace,
      TM_FIXTURE_FRAME: JSON.stringify(frame)
    }),
    execFile(_command, args, options, callback) {
      cliCalls.push(args);
      const stdout = args[0] === '--version' ? '1.5.22' : JSON.stringify({
        status: 'SUCCESS',
        num_turns: 0,
        command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 0.5 }] }] } }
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

  frame = statusLine('', 1);
  now = time(26);
  const fallback = await refresh();
  assert.equal(fallback.accountEmail, '');
  assert.equal(fallback.accountKey, anonymous.accountKey);
  assert.equal(fallback.windows[0].usedPercent, 50);
  assert.deepEqual(cliCalls.slice(-2), [['--version'], ['usage', '--json']]);
  assert.deepEqual(await points(nextA), [[time(5), 12.5], [time(15), 25]]);
  const probes = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(new Set(probes.map(probe => probe.cwd)).size, 5);
  for (const probe of probes) {
    assert.equal(fs.existsSync(probe.cwd), false);
    assert.throws(() => process.kill(probe.pid, 0), { code: 'ESRCH' });
  }
  assert.equal(fs.readFileSync(cliSettings, 'utf8'), '{"existing":true}\n');
  assert.equal(fs.readFileSync(sharedSettings, 'utf8'), '{"existing":true}\n');
  assert.deepEqual(errors, []);
});
