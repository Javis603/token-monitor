// @ts-check
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { installSourceEnvGuard } = require('../helpers/sourceEnv');
const { installInProcessWatchHost } = require('../helpers/watchHost');
const { startCollector } = require('../../src/shared/collector');

installSourceEnvGuard(test);
installInProcessWatchHost(test);

/**
 * @param {import('node:test').TestContext} t
 * @param {{watchEnabled: boolean, watchTriggersCollection?: boolean, intervalRequiresActivity?: boolean, visibilityAdaptive?: boolean, clients?: string}} [watch]
 * @param {(h: ReturnType<typeof startCollector>, write: () => void) => void} [duringFirstMonth]
 */
async function smart(t, watch = { watchEnabled: true, watchTriggersCollection: false }, duringFirstMonth) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'tm-smart-'));
  const projects = path.join(dir, '.claude', 'projects');
  fs.mkdirSync(projects, { recursive: true });
  fs.mkdirSync(path.join(dir, '.codex', 'sessions'), { recursive: true });
  const catalog = path.join(dir, '.gemini', 'antigravity', 'conversation_summaries.db');
  if (watch.clients?.includes('antigravity')) fs.mkdirSync(path.dirname(catalog), { recursive: true });
  t.mock.method(os, 'homedir', () => dir);
  const watcher = Object.assign(new EventEmitter(), { close() {} });
  /** @type {{ignored?: (file: string, stats: object) => boolean}} */
  let watcherOptions = {};
  /** @param {string[]} _dirs @param {typeof watcherOptions} options */
  function openWatcher(_dirs, options) {
    watcherOptions = options;
    return watcher;
  }
  t.mock.method(require('../../src/shared/fileWatcher'), 'watch', openWatcher);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  /** @type {string[]} */
  const updates = [];
  /** @type {string[]} */
  const scans = [];
  let tokens = 1;
  let seen = 0;
  let fail = false;
  let timeoutClient = '';
  let rejectPublication = false;
  const handle = startCollector({
    homeDir: dir, clients: 'claude,codex', deviceId: 'test', agentVersion: 'test',
    allTimeSince: '2024-01-01', watchUsePolling: false,
    intervalMs: 600000, intervalRequiresActivity: true, ...watch,
    anchorPersistenceEnabled: false, sessionActivityPolling: false,
    codexLocalUsageEnabled: false, limitsEnabled: false, historyEnabled: false,
    runAntigravitySync: async () => {},
    /** @param {Error} error */
    onError(error) { if (!fail && !rejectPublication) throw error; },
    /** @param {{clients: string}} input */
    runTokscale: async ({ clients }) => {
      scans.push(clients);
      if (scans.length === 2 && duringFirstMonth) {
        duringFirstMonth(handle, () => { tokens++; watcher.emit('all', 'change', path.join(projects, 'one.jsonl')); });
      }
      if (fail) throw new Error('test scan failed');
      if (timeoutClient && clients.includes(timeoutClient)) throw Object.assign(new Error('deadline'), { code: 'ETIMEDOUT' });
      return { entries: clients.includes('claude') ? [{ client: 'claude', model: 'm', input: tokens }] : [] };
    },
    /** @param {{today:{totalTokens:number}}} summary @param {string} reason */
    onUpdate(summary, reason) {
      if (rejectPublication) throw new Error('test publication failed');
      seen = summary.today.totalTokens;
      updates.push(reason);
    }
  });
  t.after(async () => {
    handle.stop();
    await handle.whenIdle();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await handle.whenIdle();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(seen, duringFirstMonth ? 2 : 1);
  return {
    handle, scans, updates, get seen() { return seen; },
    /** @param {boolean} value */
    setFailure(value) { fail = value; },
    /** @param {string} client */
    setTimeoutClient(client) { timeoutClient = client; },
    codexWrite() { watcher.emit('all', 'change', path.join(dir, '.codex', 'sessions', 'one.jsonl')); },
    /** @param {boolean} value */
    setPublicationFailure(value) { rejectPublication = value; },
    change(file = path.join(projects, 'one.jsonl')) { tokens++; watcher.emit('all', 'change', file); },
    catalogWrite() { watcher.emit('all', 'change', `${catalog}-wal`); },
    discoverWrite() {
      tokens++;
      const file = path.join(projects, 'one.jsonl');
      const stats = { isFile: () => true, mtimeMs: Date.now() };
      watcherOptions.ignored?.(file, stats);
      watcherOptions.ignored?.(file, stats);
      watcher.emit('ready');
    },
    interval() { t.mock.timers.tick(600000); }
  };
}

test('visible collection scans on reveal, then retains hidden writes for Smart checks', async t => {
  const f = await smart(t, { watchEnabled: true, watchTriggersCollection: false, visibilityAdaptive: true });
  f.change();
  t.mock.timers.tick(2000);
  await f.handle.whenIdle();
  assert.equal(f.seen, 1);

  assert.equal(f.handle.setLiveWhileVisible(true), true);
  await f.handle.whenIdle();
  assert.equal(f.seen, 2);
  assert.equal(f.updates.at(-1), 'window-visible');
  assert.equal(f.handle.setLiveWhileVisible(true), true);
  assert.equal(f.seen, 2);

  f.change();
  t.mock.timers.tick(2000);
  await f.handle.whenIdle();
  assert.equal(f.seen, 3);
  assert.match(f.updates.at(-1) ?? '', /^watch:/);

  f.change();
  assert.equal(f.handle.setLiveWhileVisible(false), true);
  t.mock.timers.tick(2000);
  await f.handle.whenIdle();
  assert.equal(f.seen, 3, 'hiding cancels a pending watch scan');
  f.interval();
  await f.handle.whenIdle();
  assert.equal(f.seen, 4, 'the pending write survives the switch to Smart');

  f.change();
  t.mock.timers.tick(2000);
  await f.handle.whenIdle();
  assert.equal(f.seen, 4);

  f.interval();
  await f.handle.whenIdle();
  assert.equal(f.seen, 5);
  assert.equal(f.scans.at(-1), 'claude');
});

test('revealing during the initial scan picks up a write after Today', async t => {
  const f = await smart(t, { watchEnabled: true, watchTriggersCollection: false, visibilityAdaptive: true }, (handle, write) => {
    write();
    assert.equal(handle.setLiveWhileVisible(true), true);
  });
  assert.equal(f.updates.at(-1), 'coalesced');
  assert.equal(f.seen, 2);
});

test('a write discovered during watcher startup waits for the next Smart check and targets its client', async t => {
  const f = await smart(t);
  f.discoverWrite();
  t.mock.timers.tick(2000);
  await f.handle.whenIdle();
  assert.equal(f.seen, 1);
  f.interval();
  await f.handle.whenIdle();
  assert.equal(f.seen, 2);
  assert.deepEqual(f.scans.slice(3), ['claude']);
});

test('Live picks up a startup write once through its normal debounce', async t => {
  const f = await smart(t, { watchEnabled: true, intervalRequiresActivity: false });
  f.discoverWrite();
  t.mock.timers.tick(1000);
  await f.handle.whenIdle();
  assert.equal(f.seen, 1);
  t.mock.timers.tick(1000);
  await f.handle.whenIdle();
  assert.equal(f.seen, 2);
  assert.deepEqual(f.scans.slice(3), ['claude']);
});

test('a failed idle refresh cannot start polling when only interval gating is enabled', async t => {
  const f = await smart(t, { watchEnabled: false });
  f.setFailure(true);
  assert.equal(await f.handle.tick('manual'), false);
  f.setFailure(false);
  const idle = f.scans.length;
  for (let i = 0; i < 2; i++) {
    f.interval();
    await f.handle.whenIdle();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(f.scans.length, idle);
});

test('a failed refresh widens the next Live event without waking idle intervals', async t => {
  const f = await smart(t, { watchEnabled: true });
  f.setFailure(true);
  assert.equal(await f.handle.tick('manual'), false);
  f.setFailure(false);
  const idle = f.scans.length;
  f.interval();
  await f.handle.whenIdle();
  assert.equal(f.scans.length, idle);
  f.change();
  t.mock.timers.tick(2000);
  await f.handle.whenIdle();
  assert.deepEqual(f.scans.slice(idle), ['claude,codex']);
  assert.equal(f.seen, 2);
});

test('a catalog event retries Antigravity usage after a partial Live timeout', async t => {
  const f = await smart(t, { watchEnabled: true, clients: 'claude,antigravity' });
  const startup = f.scans.length;
  f.setTimeoutClient('antigravity');
  f.change();
  f.catalogWrite();
  t.mock.timers.tick(2000);
  await f.handle.whenIdle();
  assert.deepEqual(f.scans.slice(startup), ['claude,antigravity', 'claude', 'antigravity']);

  f.setTimeoutClient('');
  await new Promise(resolve => setImmediate(resolve));
  f.catalogWrite();
  t.mock.timers.tick(2000);
  await f.handle.whenIdle();
  assert.deepEqual(f.scans.slice(startup + 3), ['antigravity']);
});

test('an unchanged Antigravity catalog handled by Live leaves the next gated interval idle', async t => {
  const f = await smart(t, { watchEnabled: true, clients: 'claude,antigravity' });
  const startup = f.scans.length;
  f.catalogWrite();
  t.mock.timers.tick(2000);
  await f.handle.whenIdle();
  assert.equal(f.handle.getDiagnostics().lastTickReasonCode, 'watch-event');
  assert.equal(f.scans.length, startup);
  f.interval();
  await f.handle.whenIdle();
  assert.equal(f.scans.length, startup);
  assert.deepEqual(f.updates, ['interval']);
});

test('an interval landing inside a manual scan does not repeat activity already covered', async t => {
  const f = await smart(t);
  f.change();
  const refresh = f.handle.tick('manual');
  f.interval();
  await refresh;
  assert.equal(f.seen, 2);
  assert.deepEqual(f.updates, ['interval', 'manual']);
  assert.equal(f.scans.length, 6, 'two full scans with the serial test scanner');
});

test('refreshing another client cannot consume pending Smart activity', async t => {
  const f = await smart(t);
  f.change();
  await f.handle.refreshClient('codex');
  f.interval();
  await f.handle.whenIdle();
  assert.equal(f.seen, 2);
  assert.equal(f.scans.at(-1), 'claude');
});

test('activity arriving after an unrelated target queues stays pending for the next interval', async t => {
  const f = await smart(t);
  const manual = f.handle.tick('manual');
  const queued = f.handle.refreshClient('codex');
  f.change();
  await Promise.all([manual, queued]);
  const count = f.scans.length;
  f.interval();
  await f.handle.whenIdle();
  assert.deepEqual(f.scans.slice(count), ['claude']);
});

test('a failed manual scan leaves its activity eligible for retry', async t => {
  const f = await smart(t);
  f.change();
  f.setFailure(true);
  assert.equal(await f.handle.tick('manual'), false);
  f.setFailure(false);
  f.interval();
  await f.handle.whenIdle();
  assert.equal(f.seen, 2);
});

test('a second change to the same client during an interval survives that scan', async t => {
  const f = await smart(t);
  f.change();
  f.interval();
  f.change();
  await f.handle.whenIdle();
  await new Promise(resolve => setImmediate(resolve));
  f.interval();
  await f.handle.whenIdle();
  assert.deepEqual(f.scans.slice(3), ['claude', 'claude']);
  assert.equal(f.seen, 3);
});

test('a failed publication cannot acknowledge activity, but a failed idle refresh does not start polling', async t => {
  const f = await smart(t);
  f.setPublicationFailure(true);
  assert.equal(await f.handle.tick('manual'), false);
  const idle = f.scans.length;
  f.interval();
  await f.handle.whenIdle();
  assert.equal(f.scans.length, idle);
  f.change();
  assert.equal(await f.handle.tick('manual'), false);
  f.setPublicationFailure(false);
  f.interval();
  await f.handle.whenIdle();
  assert.equal(f.seen, 2);
});

test('a matching targeted refresh covers the change and an unknown path still requires all clients', async t => {
  const f = await smart(t);
  f.change();
  await f.handle.refreshClient('claude');
  assert.equal(f.seen, 2);
  f.interval();
  await f.handle.whenIdle();
  assert.deepEqual(f.scans.slice(3), ['claude']);
  f.change('/unknown/one.jsonl');
  await f.handle.refreshClient('codex');
  f.interval();
  await f.handle.whenIdle();
  assert.equal(f.scans.at(-1), 'claude,codex');
  assert.equal(f.seen, 3);
});

test('a partial Today timeout keeps only the missed Smart activity pending', async t => {
  const f = await smart(t);
  f.setTimeoutClient('codex');
  f.change();
  f.codexWrite();
  f.interval();
  await f.handle.whenIdle();
  assert.equal(f.seen, 2);
  assert.deepEqual(f.scans.slice(3), ['claude,codex', 'claude', 'codex']);
  f.setTimeoutClient('');
  await new Promise(resolve => setImmediate(resolve));
  f.interval();
  await f.handle.whenIdle();
  assert.deepEqual(f.scans.slice(6), ['codex']);
  await new Promise(resolve => setImmediate(resolve));
  f.interval();
  await f.handle.whenIdle();
  assert.equal(f.scans.length, 7);
});
