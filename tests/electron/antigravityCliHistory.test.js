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
const { writeStatusLineSnapshot } = require('../../src/shared/providers/antigravity/cliStatusLine');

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
    },
    observedAt: saved.observedAt
  });
  assert.ok(Number.isSafeInteger(saved.observedAt));
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  writeStatusLineSnapshot(file, input, saved.observedAt + 30_000);
  writeStatusLineSnapshot(file, { ...input, email: '' }, saved.observedAt + 60_000);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).observedAt, saved.observedAt);
});

test('Antigravity CLI A → B → A resumes A’s persistent history and keeps anonymous CLI readings separate', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-agy-cli-history-'));
  const file = path.join(directory, 'quota.json');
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

  // Exercise the real CLI JSON parser and snapshot reader without a Google login.
  fs.writeFileSync(path.join(directory, process.platform === 'win32' ? 'agy.exe' : 'agy'), '');
  const cliCalls = [];
  const deviceId = 'fixture-device';
  const runtime = createLimitsRuntime({ limitProviders: ['antigravity'], deviceId }, {
    now: () => now,
    autoStart: false,
    autoRetry: false,
    env: { PATH: directory, TOKEN_MONITOR_ANTIGRAVITY_STATUSLINE_FILE: file },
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
    writeStatusLineSnapshot(file, statusLine(email, fraction), time(minute));
    now = time(minute) + 10_000;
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
  assert.deepEqual(cliCalls, [['--version'], ['usage', '--json']]);

  now = time(26);
  const afterExpiry = await refresh();
  assert.equal(afterExpiry.accountEmail, '');
  assert.equal(afterExpiry.accountKey, anonymous.accountKey);
  assert.equal(afterExpiry.windows[0].usedPercent, 50);
  assert.deepEqual(cliCalls, [['--version'], ['usage', '--json'], ['--version'], ['usage', '--json']]);
  assert.deepEqual(await points(nextA), [[time(5), 12.5], [time(15), 25]]);
  assert.deepEqual(errors, []);
});
