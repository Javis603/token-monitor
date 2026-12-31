'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { installSourceEnvGuard } = require('../helpers/sourceEnv');
const { startCollector } = require('../../src/shared/collector');

installSourceEnvGuard(test);

const timeout = () => Object.assign(new Error('scan deadline'), { code: 'ETIMEDOUT' });
const report = values => ({ entries: Object.entries(values).map(([client, input]) => ({ client, model: 'm', input })) });
const flush = () => new Promise(resolve => setImmediate(resolve));

async function fixture(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-catch-up-'));
  const scans = [], updates = [], statuses = [], jobs = [], errors = [];
  const slow = new Set();
  const values = { claude: 10, codex: 20 };
  const handle = startCollector({
    homeDir, env: {}, osInfo: {}, clients: 'claude,codex', deviceId: 'test', agentVersion: 'test', allTimeSince: '2024-01-01',
    watchEnabled: false, anchorPersistenceEnabled: false, historyEnabled: false,
    sessionActivityPolling: false, codexLocalUsageEnabled: false, commandTimeoutMs: 120000,
    intervalMs: 3600000, projectsEnabled: false,
    onError: error => errors.push(error),
    onUpdate: summary => { updates.push(summary); },
    onStaleSources: sources => statuses.push(sources),
    runTokscale: async ({ clients, flags, commandTimeoutMs, signal }) => {
      scans.push(clients);
      if (flags.includes('--today') && commandTimeoutMs > 120000) {
        return new Promise((resolve, reject) => {
          jobs.push({ clients, commandTimeoutMs, signal, resolve, reject });
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      if (clients === 'claude' && values.gate) await values.gate;
      const ids = clients.split(',');
      if (ids.some(id => slow.has(id))) throw timeout();
      const multiplier = flags.includes('--today') ? 1 : flags.includes('--month') ? 3 : 5;
      return report(Object.fromEntries(ids.map(id => [id, values[id] * multiplier])));
    }
  });
  t.after(async () => {
    handle.stop();
    await handle.whenIdle();
    fs.rmSync(homeDir, { recursive: true, force: true });
  });
  await handle.whenIdle();
  const tick = () => handle.tick('watch:change', { todayOnly: true });
  return { handle, tick, scans, updates, statuses, jobs, errors, slow, values };
}

test('repeated isolated timeouts recover against the newest healthy partition without overlapping scans', async t => {
  const f = await fixture(t);
  const lastSuccessAt = f.updates[0].updatedAt;
  f.slow.add('codex');
  f.values.claude = 15;
  await f.tick();
  assert.deepEqual(f.statuses.at(-1), [{ client: 'codex', lastSuccessAt, consecutiveTimeouts: 1, catchingUp: false }]);
  assert.equal(f.jobs.length, 0);
  assert.equal(f.updates.at(-1).today.totalTokens, 35);
  await f.tick();
  assert.equal(f.jobs.length, 1);
  assert.equal(f.jobs[0].commandTimeoutMs, 360000);
  assert.equal(f.jobs[0].clients, 'codex');
  assert.deepEqual(f.handle.getDiagnostics().staleSources, [{ client: 'codex', lastSuccessAt, consecutiveTimeouts: 2, catchingUp: true }]);
  const offset = f.scans.length;
  f.values.claude = 21;
  await f.tick();
  await f.handle.refreshClient('codex');
  assert.deepEqual(f.scans.slice(offset), ['claude']);
  assert.equal(f.updates.at(-1).today.totalTokens, 41);
  f.jobs[0].resolve(report({ codex: 32 }));
  await flush();
  await f.handle.whenIdle();
  const summary = f.updates.at(-1);
  assert.deepEqual([summary.today, summary.month, summary.allTime].map(p => p.totalTokens), [53, 113, 173]);
  assert.deepEqual(f.statuses.at(-1), []);
  assert.deepEqual(f.scans.slice(offset), ['claude']);
  assert.deepEqual(f.errors, []);
});

test('a single targeted timeout reports stale without a publication and ordinary success clears it', async t => {
  const f = await fixture(t);
  f.slow.add('claude');
  assert.equal(await f.handle.refreshClient('claude'), false);
  assert.equal(f.updates.length, 1);
  assert.equal(f.statuses.at(-1)[0].client, 'claude');
  f.slow.clear();
  assert.equal(await f.handle.refreshClient('claude'), true);
  assert.deepEqual(f.statuses.at(-1), []);
  f.slow.add('claude');
  await f.handle.refreshClient('claude');
  assert.equal(f.jobs.length, 0);
});

test('failed catch-up backs off only the missed source and stop drains its next attempt', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await fixture(t);
  f.slow.add('claude');
  await f.handle.refreshClient('claude');
  await f.handle.refreshClient('claude');
  f.jobs[0].reject(timeout());
  await flush();
  assert.equal(f.statuses.at(-1)[0].catchingUp, false);
  const offset = f.scans.length;
  await f.tick();
  await f.tick();
  assert.deepEqual(f.scans.slice(offset), ['codex', 'codex']);
  t.mock.timers.tick(600000);
  await f.handle.refreshClient('claude');
  assert.equal(f.jobs.length, 2);
  const count = f.updates.length;
  f.handle.stop();
  await f.handle.whenIdle();
  assert.equal(f.jobs[1].signal.aborted, true);
  assert.equal(f.updates.length, count);
});

test('all timed out keeps the snapshot and queues extended scans serially', async t => {
  const f = await fixture(t);
  f.slow.add('claude');
  f.slow.add('codex');
  await f.tick();
  await f.tick();
  assert.equal(f.updates.length, 1);
  assert.equal(f.jobs.length, 1);
  assert.equal(f.statuses.at(-1).length, 2);
  f.jobs[0].resolve(report({ claude: 12 }));
  await flush();
  await f.handle.whenIdle();
  assert.equal(f.updates.at(-1).today.totalTokens, 32);
  assert.equal(f.jobs[1].clients, 'codex');
  assert.deepEqual(f.statuses.at(-1).map(row => row.client), ['codex']);
});

test('a full scan supersedes an extended scan and publishes the new baseline once', async t => {
  const f = await fixture(t);
  f.slow.add('codex');
  await f.handle.refreshClient('codex');
  await f.handle.refreshClient('codex');
  f.slow.clear();
  f.values.codex = 48;
  assert.equal(await f.handle.tick('manual'), true);
  assert.equal(f.jobs[0].signal.aborted, true);
  assert.equal(f.updates.length, 2);
  assert.equal(f.updates.at(-1).today.totalTokens, 58);
  assert.deepEqual(f.statuses.at(-1), []);
});

test('a misattributed catch-up cannot overwrite either source', async t => {
  const f = await fixture(t);
  f.slow.add('codex');
  await f.handle.refreshClient('codex');
  await f.handle.refreshClient('codex');
  f.jobs[0].resolve(report({ claude: 900 }));
  await flush();
  await f.handle.whenIdle();
  assert.match(f.errors.at(-1).message, /Invalid isolated Today report/);
  assert.equal(f.statuses.at(-1)[0].catchingUp, false);
  f.values.claude = 42;
  await f.tick();
  assert.equal(f.updates.at(-1).today.totalTokens, 62);
});

test('recovery that finishes mid-tick waits for the newer healthy publication', async t => {
  const f = await fixture(t);
  f.slow.add('codex');
  await f.handle.refreshClient('codex');
  await f.handle.refreshClient('codex');
  const { promise, resolve } = Promise.withResolvers();
  f.values.gate = promise;
  f.values.claude = 45;
  const pending = f.handle.refreshClient('claude');
  f.jobs[0].resolve(report({ codex: 50 }));
  await flush();
  const beforeRelease = f.updates.length;
  resolve();
  await pending;
  await f.handle.whenIdle();
  assert.equal(beforeRelease, 1);
  assert.deepEqual(f.updates.map(row => row.today.totalTokens), [30, 65, 95]);
  assert.deepEqual(f.statuses.at(-1), []);
});
