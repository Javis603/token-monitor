'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { installSourceEnvGuard } = require('../helpers/sourceEnv');
const { installInProcessWatchHost } = require('../helpers/watchHost');
const { startCollector } = require('../../src/shared/collector');

installSourceEnvGuard(test);
installInProcessWatchHost(test);

const timeout = () => Object.assign(new Error('scan deadline'), { code: 'ETIMEDOUT' });
const report = values => ({ entries: Object.entries(values).map(([client, input]) => ({ client, model: 'm', input })) });
const flush = () => new Promise(resolve => setImmediate(resolve));

async function fixture(t, { clients = 'claude,codex', mode } = {}) {
  // Emit the same long paths as the Windows watcher, even with an 8.3 TEMP.
  const homeDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'tm-catch-up-'));
  const watcher = Object.assign(new EventEmitter(), { close() {} });
  if (mode) {
    for (const dir of ['.claude/projects', '.codex/sessions', '.gemini/antigravity/conversations']) {
      fs.mkdirSync(path.join(homeDir, dir), { recursive: true });
    }
    t.mock.method(require('../../src/shared/fileWatcher'), 'watch', () => watcher);
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-12-28T12:00:00').getTime() });
  }
  let syncs = 0;
  const scans = [], updates = [], jobs = [], errors = [];
  const slow = new Set();
  const values = { claude: 10, codex: 20, antigravity: 30 };
  const handle = startCollector({
    homeDir, env: {}, osInfo: {}, clients, deviceId: 'test', agentVersion: 'test', allTimeSince: '2024-01-01',
    watchEnabled: Boolean(mode), watchTriggersCollection: mode !== 'smart', intervalRequiresActivity: mode === 'smart',
    watchUsePolling: false, watchDebounceMs: 10, runAntigravitySync: async () => { syncs++; },
    anchorPersistenceEnabled: false, historyEnabled: false,
    sessionActivityPolling: false, codexLocalUsageEnabled: false, commandTimeoutMs: 120000,
    intervalMs: mode === 'smart' ? 60000 : 3600000, projectsEnabled: false,
    onError: error => errors.push(error),
    onUpdate: summary => { updates.push(summary); },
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
  const write = file => watcher.emit('all', 'change', path.join(homeDir, file));
  return { handle, tick, scans, updates, jobs, errors, slow, values, write, get syncs() { return syncs; } };
}

test('repeated isolated timeouts recover against the newest healthy partition without overlapping scans', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t);
  f.slow.add('codex');
  f.values.claude = 15;
  await f.tick();
  assert.equal(f.jobs.length, 0);
  assert.equal(f.updates.at(-1).today.totalTokens, 35);
  await f.tick();
  assert.equal(f.jobs.length, 1);
  assert.equal(f.jobs[0].commandTimeoutMs, 360000);
  assert.equal(f.jobs[0].clients, 'codex');
  const offset = f.scans.length;
  f.values.claude = 21;
  await f.tick();
  await f.handle.refreshClient('codex');
  assert.deepEqual(f.scans.slice(offset), ['claude']);
  assert.equal(f.updates.at(-1).today.totalTokens, 41);
  f.jobs[0].resolve(report({ codex: 32 }));
  await flush();
  await f.handle.whenIdle();
  // A synthetic watch tick with no drained Live writes must not start a retry.
  t.mock.timers.tick(1500);
  await f.handle.whenIdle();
  const summary = f.updates.at(-1);
  assert.deepEqual([summary.today, summary.month, summary.allTime].map(p => p.totalTokens), [53, 113, 173]);
  assert.deepEqual(f.scans.slice(offset), ['claude']);
  assert.deepEqual(f.errors, []);
});

test('a single targeted timeout keeps the snapshot and ordinary success resets the timeout streak', async t => {
  const f = await fixture(t);
  f.slow.add('claude');
  assert.equal(await f.handle.refreshClient('claude'), false);
  assert.equal(f.updates.length, 1);
  assert.equal(f.jobs.length, 0);
  f.slow.clear();
  assert.equal(await f.handle.refreshClient('claude'), true);
  f.slow.add('claude');
  await f.handle.refreshClient('claude');
  assert.equal(f.jobs.length, 0);
});

test('failed catch-up backs off only the missed source and stop drains its next attempt', async t => {
  // Ten minutes pass below, so start at noon to stay within one local day.
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-28T12:00:00').getTime() });
  const f = await fixture(t);
  f.slow.add('claude');
  await f.handle.refreshClient('claude');
  await f.handle.refreshClient('claude');
  f.jobs[0].reject(timeout());
  await flush();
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
  assert.equal(f.jobs[0].clients, 'claude');
  f.jobs[0].resolve(report({ claude: 12 }));
  await flush();
  await f.handle.whenIdle();
  assert.equal(f.updates.at(-1).today.totalTokens, 32);
  assert.equal(f.jobs[1].clients, 'codex');
  assert.equal(f.jobs.length, 2);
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
});

test('Smart keeps a write that arrived after the catch-up captured its report', async t => {
  const f = await fixture(t, { mode: 'smart' });
  f.slow.add('claude');
  await f.handle.refreshClient('claude');
  await f.handle.refreshClient('claude');
  const captured = report({ claude: 14 });
  f.values.claude = 18;
  f.write('.claude/projects/new.jsonl');
  f.slow.clear();
  f.jobs[0].resolve(captured);
  await flush();
  await f.handle.whenIdle();
  assert.equal(f.updates.at(-1).today.totalTokens, 34);
  const offset = f.scans.length;
  t.mock.timers.tick(60000);
  await f.handle.whenIdle();
  assert.deepEqual(f.scans.slice(offset), ['claude']);
  assert.equal(f.updates.at(-1).today.totalTokens, 38);
});

test('Live replays writes newer than the recovery report once, targeting only the blocked client', async t => {
  const f = await fixture(t, { mode: 'live' });
  f.slow.add('claude');
  await f.tick();
  await f.tick();
  const captured = report({ claude: 14 });
  const offset = f.scans.length;
  f.values.claude = 18;
  f.write('.claude/projects/new.jsonl');
  t.mock.timers.tick(10);
  await f.handle.whenIdle();
  assert.deepEqual(f.scans.slice(offset), []);

  f.values.codex = 25;
  f.write('.claude/projects/new.jsonl');
  f.write('.codex/sessions/new.jsonl');
  t.mock.timers.tick(10);
  await f.handle.whenIdle();
  assert.deepEqual(f.scans.slice(offset), ['codex']);
  assert.equal(f.updates.at(-1).today.totalTokens, 35);
  f.slow.clear();
  f.jobs[0].resolve(captured);
  await flush();
  await f.handle.whenIdle();
  assert.equal(f.updates.at(-1).today.totalTokens, 39);
  t.mock.timers.tick(10);
  await f.handle.whenIdle();
  assert.equal(f.updates.at(-1).today.totalTokens, 43);
  t.mock.timers.tick(60000);
  await f.handle.whenIdle();
  assert.deepEqual(f.scans.slice(offset), ['codex', 'claude']);
});

test('Live holds direct writes across failed recovery and cooldown until the client is eligible', async t => {
  const f = await fixture(t, { mode: 'live' });
  f.slow.add('codex');
  await f.tick();
  await f.tick();
  const offset = f.scans.length;
  f.write('.codex/sessions/new.jsonl');
  t.mock.timers.tick(10);
  await f.handle.whenIdle();
  f.jobs[0].reject(timeout());
  await flush();
  const retryAt = Date.now() + 600000;
  f.slow.clear();
  f.values.codex = 27;
  t.mock.timers.tick(60000);
  f.write('.codex/sessions/new.jsonl');
  t.mock.timers.tick(10);
  await f.handle.whenIdle();
  const attemptedAt = f.handle.getDiagnostics().lastTickAttemptAt;
  t.mock.timers.tick(retryAt - Date.now() - 1);
  await f.handle.whenIdle();
  assert.equal(f.handle.getDiagnostics().lastTickAttemptAt, attemptedAt);
  assert.deepEqual(f.scans.slice(offset), []);
  t.mock.timers.tick(1);
  t.mock.timers.tick(10);
  await f.handle.whenIdle();
  assert.deepEqual(f.scans.slice(offset), ['codex']);
  assert.equal(f.updates.at(-1).today.totalTokens, 37);
});

test('a full scan covers deferred Live writes without a redundant retry', async t => {
  const f = await fixture(t, { mode: 'live' });
  f.slow.add('claude');
  await f.tick();
  await f.tick();
  f.write('.claude/projects/new.jsonl');
  t.mock.timers.tick(10);
  await f.handle.whenIdle();
  f.slow.clear();
  f.values.claude = 18;
  await f.handle.tick('manual');
  assert.equal(f.jobs[0].signal.aborted, true);
  assert.equal(f.updates.at(-1).today.totalTokens, 38);
  const count = f.scans.length;
  t.mock.timers.tick(600000);
  await f.handle.whenIdle();
  assert.equal(f.scans.length, count);
});

test('a drained source request waits through failed recovery and runs once at the cooldown deadline', async t => {
  const f = await fixture(t, { mode: 'live', clients: 'antigravity' });
  f.slow.add('antigravity');
  await f.handle.refreshClient('antigravity');
  await f.handle.refreshClient('antigravity');
  const offset = f.scans.length;
  const syncs = f.syncs;
  await f.handle.tick('source-sync', {
    todayOnly: true, targetClients: ['antigravity'], sourceSelfSync: ['antigravity']
  });
  f.jobs[0].reject(timeout());
  await flush();
  f.slow.clear();
  const attemptedAt = f.handle.getDiagnostics().lastTickAttemptAt;
  t.mock.timers.tick(599999);
  await f.handle.whenIdle();
  assert.equal(f.handle.getDiagnostics().lastTickAttemptAt, attemptedAt);
  assert.equal(f.syncs, syncs);
  t.mock.timers.tick(1);
  await f.handle.whenIdle();
  assert.equal(f.syncs, syncs + 1);
  assert.deepEqual(f.scans.slice(offset), ['antigravity']);
});

test('only encoded Antigravity conversations request a sync, while every write requests a scan', async t => {
  const f = await fixture(t, { mode: 'live', clients: 'antigravity' });
  const syncs = f.syncs;
  const floor = 11000;
  const write = async file => {
    const offset = f.scans.length;
    t.mock.timers.tick(floor);
    f.write(`.gemini/antigravity/${file}`);
    t.mock.timers.tick(10);
    await f.handle.whenIdle();
    return f.scans.slice(offset);
  };
  for (const file of [
    'conversations/session.db', 'conversations/session.db-journal',
    'conversations/session.db-wal', 'annotations/session.pbtxt', 'brain/session'
  ]) {
    assert.deepEqual(await write(file), ['antigravity'], file);
    assert.equal(f.syncs, syncs, file);
  }
  assert.deepEqual(await write('conversations/session.pb'), ['antigravity']);
  assert.equal(f.syncs, syncs + 1);
});

for (const mixed of [false, true]) {
  test(`Live defers a blocked sync until recovery ${mixed ? 'with a healthy peer' : 'as the only target'}`, async t => {
    const f = await fixture(t, { mode: 'live', clients: mixed ? 'claude,antigravity' : 'antigravity' });
    f.slow.add('antigravity');
    await f.handle.refreshClient('antigravity');
    await f.handle.refreshClient('antigravity');
    const syncs = f.syncs;
    const offset = f.scans.length;
    t.mock.timers.tick(11000);
    f.write('.gemini/antigravity/conversations/session.pb');
    if (mixed) f.write('.claude/projects/new.jsonl');
    t.mock.timers.tick(10);
    await f.handle.whenIdle();
    assert.deepEqual(f.scans.slice(offset), mixed ? ['claude'] : []);
    const attemptedAt = f.handle.getDiagnostics().lastTickAttemptAt;
    t.mock.timers.tick(30000);
    await f.handle.whenIdle();
    assert.equal(f.handle.getDiagnostics().lastTickAttemptAt, attemptedAt, 'no retry loop');
    assert.equal(f.syncs, syncs);
    f.slow.clear();
    f.jobs[0].resolve(report({ antigravity: 35 }));
    await flush();
    await f.handle.whenIdle();
    t.mock.timers.tick(10);
    await f.handle.whenIdle();
    assert.equal(f.syncs, syncs + 1);
    assert.deepEqual(f.scans.slice(offset), mixed ? ['claude', 'antigravity'] : ['antigravity']);
  });
}
