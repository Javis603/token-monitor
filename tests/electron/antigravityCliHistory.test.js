'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createLimitsHistoryStore } = require('../../src/electron/limits/historyStore');
const { projectLimitStatsForDisplay } = require('../../src/electron/limits/statsPresentation');
const { aggregateLimits } = require('../../src/shared/limits/core');
const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
const { accountKey } = require('../../src/shared/providers/antigravity/oauth');
const { cliDeviceKey } = require('../../src/shared/providers/antigravity/cliDeviceKey');

test('one concurrent CLI identity check per refresh keeps A → B → A and anonymous history separate', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-history-'));
  fs.writeFileSync(path.join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy'), '');
  const time = minute => new Date(2026, 10, 3, 9, minute).getTime();
  let now = time(0);
  const open = () => createLimitsHistoryStore(path.join(dir, 'history.sqlite'), { now: () => now });
  let history = open();
  const deviceId = 'test-device';
  let email, remaining, completeUsage;
  const calls = [];
  const runtime = createLimitsRuntime({ deviceId, limitProviders: ['antigravity'], antigravityQuotaSource: 'cli' }, {
    now: () => now, autoStart: false, autoRetry: false, env: { PATH: dir },
    execFile(_file, args, _options, callback) {
      calls.push(args.join(' '));
      queueMicrotask(() => {
        if (args[0] === '--version') return callback(null, '1.5.28');
        if (args[0] === 'help') return callback(null, '', '  --status   Check login');
        if (args[0] === 'usage') {
          completeUsage = () => callback(null, JSON.stringify({
            status: 'SUCCESS', num_turns: 0, command: { data: { groups: [{
              name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: remaining,
                reset_time: new Date(2026, 10, 8, 12).toISOString() }]
            }] } }
          }));
          return;
        }
        assert.equal(args.join(' '), 'login --status');
        assert.equal(typeof completeUsage, 'function');
        completeUsage();
        completeUsage = null;
        if (!email) return callback(new Error('status timeout'));
        callback(null, `Signed in as ${email} (Google OAuth).`);
      });
      return { kill() {} };
    }
  });
  t.after(async () => {
    runtime.stop();
    await history.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function observe(minute, login, fraction) {
    now = time(minute);
    email = login;
    remaining = fraction;
    calls.length = 0;
    await runtime.refresh({ provider: 'antigravity' }, 'manual');
    assert.deepEqual(calls, ['--version', 'usage --json', 'help login', 'login --status']);
    const devices = [{ deviceId, limits: runtime.getSnapshot() }];
    const limits = aggregateLimits(devices, 0, now);
    const visible = projectLimitStatsForDisplay({ devices, limits }, { localDeviceId: deviceId });
    assert.equal(visible.limits.providers.length, 1);
    const [row] = visible.limits.providers;
    assert.equal(row.accountKey, login ? accountKey(login) : cliDeviceKey(deviceId));
    assert.equal(row.status, 'ok');
    await history.record('local', visible.limits);
    return row;
  }
  const a = await observe(0, 'a@example.test', 0.875);
  const b = await observe(5, 'b@example.test', 0.375);
  const anonymous = await observe(10, '', 0.5);
  await history.close();
  history = open();
  const back = await observe(15, 'A@Example.test', 0.75);
  assert.equal(a.accountKey, back.accountKey);
  async function points(row) {
    const result = await history.query('local', row);
    assert.equal(result.persistent, true);
    return result.windows[0].points.map(point => [point.at, point.value]);
  }
  assert.deepEqual(await points(back), [[time(0), 12.5], [time(15), 25]]);
  assert.deepEqual(await points(b), [[time(5), 62.5]]);
  assert.deepEqual(await points(anonymous), [[time(10), 50]]);
});

test('uses the CLI status flag only when advertised and accepts only an explicit Google login', async t => {
  const { readAntigravityCliEmail } = require('../../src/shared/providers/antigravity/cliQuota');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-agy-status-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy'), '');
  let help = 'Usage: agy login';
  let status = 'Signed in as Alice@Example.test (Google OAuth).\n';
  const commands = [];
  const deps = {
    env: { PATH: dir },
    execFile(_command, args, _options, callback) {
      commands.push(args);
      queueMicrotask(() => args[0] === 'help' ? callback(null, '', help) : callback(null, status, ''));
      return {};
    }
  };
  assert.equal(await readAntigravityCliEmail(deps), null);
  assert.deepEqual(commands, [['help', 'login']]);
  help += '\n  --status    Check authentication status';
  assert.equal(await readAntigravityCliEmail(deps), 'alice@example.test');
  assert.deepEqual(commands.at(-1), ['login', '--status']);
  status = 'Could not verify alice@example.test';
  assert.equal(await readAntigravityCliEmail(deps), null);
});

test('pausing or removing saved OAuth leaves the same account’s CLI reading available', async t => {
  const provider = 'antigravity';
  const email = 'a@example.test';
  const runtime = createLimitsRuntime({ limitProviders: [provider], antigravityQuotaSource: 'cli' }, {
    autoStart: false, autoRetry: false,
    antigravityCliQuota: async () => ({
      accountEmail: email, windows: [{ name: 'Gemini weekly', kind: 'weekly', remainingFraction: 0.75 }]
    })
  });
  t.after(() => runtime.stop());
  await runtime.refresh({ provider }, 'manual');
  const scope = { provider, accountId: 'saved-a', accountKey: accountKey(email) };
  for (const reason of ['account-state', 'account-removed', 'settings-change']) {
    runtime.clear(scope, reason);
    assert.equal(runtime.getSnapshot().providers[0]?.source, 'cli');
  }
  runtime.clear({ provider }, 'settings-change');
  assert.deepEqual(runtime.getSnapshot().providers, []);
});

test('switching in Token Monitor cancels a late CLI result before publishing the new login', async t => {
  const provider = 'antigravity';
  const snapshot = email => ({
    accountEmail: email, sourceDetail: 'cli',
    windows: [{ name: 'Gemini weekly', kind: 'weekly', remainingFraction: 0.75 }]
  });
  const started = Promise.withResolvers();
  const old = Promise.withResolvers();
  let pending = false;
  let email = 'a@example.test';
  const runtime = createLimitsRuntime({ limitProviders: [provider], antigravityQuotaSource: 'auto' }, {
    autoStart: false, autoRetry: false,
    antigravityCliQuota: async ({ signal }) => {
      if (!pending) return snapshot(email);
      started.resolve(signal);
      return old.promise;
    }
  });
  t.after(() => runtime.stop());
  const refresh = () => runtime.refresh({ provider }, 'manual');
  await refresh();
  assert.equal(runtime.getSnapshot().providers[0].accountEmail, email);
  pending = true;
  const inflight = refresh();
  const signal = await started.promise;
  runtime.clear({ provider, source: 'cli' }, 'system-account-switch');
  assert.ok(signal.aborted);
  assert.equal((await inflight).superseded, true);
  assert.deepEqual(runtime.getSnapshot().providers, []);
  pending = false;
  email = 'b@example.test';
  const fresh = runtime.refresh({ provider }, 'system-account-switch');
  old.resolve(snapshot('a@example.test'));
  await fresh;
  assert.deepEqual(runtime.getSnapshot().providers.map(row => row.accountEmail), [email]);
});

test('CLI-only switch fences late probes but keeps each identified quota if the next probe fails', async t => {
  const provider = 'antigravity';
  const scope = { provider };
  const profile = (accountEmail, remainingFraction) => ({
    accountEmail, windows: remainingFraction == null ? [] : [{ name: 'Gemini', kind: 'weekly', remainingFraction }]
  });
  const a = 'a@example.test';
  const b = 'b@example.test';
  const c = 'c@example.test';
  const started = Promise.withResolvers();
  const late = Promise.withResolvers();
  const finished = Promise.withResolvers();
  let batch = [profile(a, 0.3), profile(b, 0.6), profile(c, 0.8)];
  const runtime = createLimitsRuntime({ limitProviders: [provider], antigravityQuotaSource: 'cli' }, {
    autoStart: false, autoRetry: false,
    onEvent(event) {
      if (event.type === 'probe-finish' && !batch) finished.resolve();
    },
    antigravityCliQuota: async ({ signal }) => {
      if (batch) return batch;
      started.resolve(signal);
      return late.promise;
    }
  });
  t.after(() => runtime.stop());
  const rows = () => runtime.getSnapshot().providers.map(row =>
    [row.accountEmail, row.windows[0]?.remainingPercent, row.status]).sort();
  await runtime.refresh(scope, 'manual');
  const before = rows();
  batch = null;
  const inflight = runtime.refresh(scope, 'manual');
  const signal = await started.promise;
  runtime.clear({ provider, source: 'cli' }, 'system-account-switch');
  assert.ok(signal.aborted);
  assert.equal((await inflight).superseded, true);
  late.resolve([profile(a, 0.01)]);
  await finished.promise;
  assert.deepEqual(rows(), before);
  // Both a successful replacement and a refused one trigger a new probe.
  for (const order of [[b, a, c], [a, b, c]]) {
    batch = order.map(email => profile(email));
    await runtime.refresh(scope, 'system-account-switch');
    assert.deepEqual(rows(), [[a, 30, 'unavailable'], [b, 60, 'unavailable'], [c, 80, 'unavailable']]);
  }
});

test('an anonymous CLI quota cannot follow a switch to a different login', async t => {
  const provider = 'antigravity';
  const runtime = createLimitsRuntime({ limitProviders: [provider], antigravityQuotaSource: 'cli' }, {
    autoStart: false, autoRetry: false,
    antigravityCliQuota: async () => ({ windows: [{ name: 'Gemini', kind: 'weekly', remainingFraction: 0.6 }] })
  });
  t.after(() => runtime.stop());
  await runtime.refresh({ provider }, 'manual');
  assert.equal(runtime.getSnapshot().providers.length, 1);
  runtime.clear({ provider, source: 'cli' }, 'system-account-switch');
  assert.deepEqual(runtime.getSnapshot().providers, []);
});
