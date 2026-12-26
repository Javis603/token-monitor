'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const collectorPath = require.resolve('../../src/shared/collector');
const { installInProcessWatchHost } = require('../helpers/watchHost');

installInProcessWatchHost(test);

for (const scenario of ['queued', 'refresh', 'missing-source']) test(
  scenario === 'missing-source'
    ? 'a missing Antigravity source leaves startup catch-up Today-only'
    : scenario === 'refresh'
    ? 'a refresh queued during startup satisfies the Antigravity catch-up'
    : 'the first desktop record publishes before Antigravity sync and its historical reconciliation',
  { timeout: 5000 },
  async t => {
    const refreshDuringStartup = scenario === 'refresh';
    // The process-wide self-sync throttle is part of the collector module.
    delete require.cache[collectorPath];
    const { startCollector } = require(collectorPath);
    if (refreshDuringStartup) t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-antigravity-startup-'));
    const nativeRoot = path.join(homeDir, '.gemini', 'antigravity');
    fs.mkdirSync(nativeRoot, { recursive: true });
    const firstPublication = Promise.withResolvers();
    const finishFirstPublication = Promise.withResolvers();
    const syncStarted = Promise.withResolvers();
    const finishSync = Promise.withResolvers();
    const catchUp = Promise.withResolvers();
    const scans = [];
    let antigravityInput = 0;
    let syncCalls = 0;
    const collector = startCollector({
      clients: 'antigravity,codex',
      allTimeSince: '2024-01-01',
      homeDir,
      env: {},
      osInfo: {},
      deviceId: 'desktop',
      agentVersion: 'test',
      now: () => new Date(2026, 10, 1, 12),
      historyEnabled: false,
      projectsEnabled: false,
      watchEnabled: false,
      intervalMs: 600000,
      anchorPersistenceEnabled: false,
      wslScanEnabled: false,
      codexLocalUsageEnabled: false,
      sessionActivityPolling: false,
      deferAntigravityStartupSync: true,
      async runAntigravitySync() {
        syncCalls += 1;
        syncStarted.resolve();
        await finishSync.promise;
        antigravityInput = 20;
      },
      async runTokscale({ clients, flags }) {
        scans.push({ clients, flags });
        return {
          entries: clients.split(',').map(client => ({
            client,
            sessionId: `${client}-session`,
            model: 'test-model',
            input: client === 'antigravity' && antigravityInput
              ? antigravityInput + (flags.includes('--today') ? 0 : flags.includes('--month') ? 30 : 80)
              : client === 'codex' ? 5 : 0,
            output: 0,
            cost: 0
          }))
        };
      },
      async onUpdate(summary, reason) {
        if (reason === 'interval') {
          firstPublication.resolve(summary);
          await finishFirstPublication.promise;
        } else if (reason === (refreshDuringStartup ? 'coalesced' : 'source-sync')) {
          catchUp.resolve(summary);
        }
      },
      onError(error) {
        firstPublication.reject(error);
        catchUp.reject(error);
      }
    });
    t.after(async () => {
      collector.stop();
      finishFirstPublication.resolve();
      finishSync.resolve();
      await collector.whenIdle();
      fs.rmSync(homeDir, { force: true, recursive: true });
    });

    const first = await Promise.race([firstPublication.promise, syncStarted.promise]);
    assert.ok(first, 'Antigravity sync started before the first publication');
    assert.equal(first.today.totalTokens, 5);
    assert.equal(syncCalls, 0);
    const firstScanCount = scans.length;
    if (scenario === 'missing-source') {
      fs.rmdirSync(nativeRoot);
      finishFirstPublication.resolve();
      await catchUp.promise;
      await collector.whenIdle();
      assert.equal(await collector.refreshClient('antigravity'), true);
      assert.equal(syncCalls, 0);
      assert.deepEqual(scans.slice(firstScanCount), [
        { clients: 'antigravity', flags: ['--today'] },
        { clients: 'antigravity', flags: ['--today'] }
      ]);
      return;
    }
    const queuedRefresh = refreshDuringStartup ? collector.refreshClient('antigravity') : null;
    finishFirstPublication.resolve();
    await syncStarted.promise;
    assert.equal(scans.length, firstScanCount, 'the catch-up scan must await sync');

    finishSync.resolve();
    const refreshed = await catchUp.promise;
    if (queuedRefresh) {
      assert.equal(await queuedRefresh, true);
      // Advance past the source floor; the coalesced refresh used the queued work.
      t.mock.timers.tick(10_001);
      await collector.whenIdle();
    }
    assert.equal(syncCalls, 1);
    const catchUpScans = scans.slice(firstScanCount);
    assert.equal(catchUpScans.length, 3);
    assert.ok(catchUpScans.every(scan => scan.clients.split(',').sort().join(',') === 'antigravity,codex'));
    for (const [period, total] of Object.entries({ today: 25, month: 55, allTime: 105 })) {
      assert.equal(refreshed[period].totalTokens, total);
      assert.equal(refreshed[period].clients.codex, 5);
    }
  }
);

for (const discardScan of [false, true]) test(
  `Smart collection retries a ${discardScan ? 'discarded' : 'failed'} startup catch-up on its next interval`,
  async t => {
    delete require.cache[collectorPath];
    const { startCollector } = require(collectorPath);
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-antigravity-retry-'));
    fs.mkdirSync(path.join(homeDir, '.gemini', 'antigravity'), { recursive: true });
    const first = Promise.withResolvers();
    const failed = Promise.withResolvers();
    const totals = [];
    const allTimeTotals = [];
    let synced = false;
    let failedScan = false;
    const collector = startCollector({
      clients: 'antigravity,codex',
      allTimeSince: '2024-01-01',
      homeDir,
      env: {},
      osInfo: {},
      deviceId: 'smart',
      agentVersion: 'test',
      historyEnabled: false,
      watchEnabled: false,
      intervalRequiresActivity: true,
      intervalMs: 60_000,
      anchorPersistenceEnabled: false,
      wslScanEnabled: false,
      sessionActivityPolling: false,
      deferAntigravityStartupSync: true,
      async runAntigravitySync() { synced = true; },
      async runTokscale({ clients, flags }) {
        if (synced && !failedScan && clients.includes('antigravity')) {
          failedScan = true;
          if (!discardScan) throw new Error('injected catch-up scan failure');
          void collector.setCodexDotsVisible(false);
          failed.resolve({ reason: 'discarded' });
        }
        return {
          entries: clients.split(',').map(client => ({
            client,
            sessionId: `${client}-session`,
            model: 'test-model',
            input: client === 'antigravity' ? (synced ? (flags.includes('--since') ? 100 : 20) : 10) : 5
          }))
        };
      },
      onUpdate(summary) {
        totals.push(summary.today.totalTokens);
        allTimeTotals.push(summary.allTime.totalTokens);
        if (totals.length === 1) first.resolve();
      },
      onError(error, reason) { failed.resolve({ error, reason }); }
    });
    t.after(async () => {
      collector.stop();
      await collector.whenIdle();
      fs.rmSync(homeDir, { force: true, recursive: true });
    });

    await first.promise;
    await collector.whenIdle();
    t.mock.timers.tick(1);
    assert.equal((await failed.promise).reason, discardScan ? 'discarded' : 'source-sync');
    await collector.whenIdle();

    if (!discardScan) assert.equal(await collector.refreshClient('codex'), true);
    assert.deepEqual(totals, [15, 15]);

    t.mock.timers.tick(60_000);
    await collector.whenIdle();
    assert.deepEqual(totals, [15, 15, 25], 'Smart mode must retry after an unrelated successful refresh');
    assert.deepEqual(allTimeTotals, [15, 15, 105]);
  }
);

test('refresh during a slow startup sync reuses the checkpoint and keeps the next source floor', async t => {
  delete require.cache[collectorPath];
  const { startCollector, selfSyncThrottle } = require(collectorPath);
  const { SYNC_SOURCE_EVENT_MIN_INTERVAL_MS: floor } = require('../../src/shared/selfSyncThrottle');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-antigravity-overlap-'));
  fs.mkdirSync(path.join(homeDir, '.gemini', 'antigravity'), { recursive: true });
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let syncs = 0;
  const publications = [];
  const collector = startCollector({
    clients: 'antigravity', allTimeSince: '2024-01-01', deviceId: 'desktop',
    homeDir, historyEnabled: false, watchEnabled: false, intervalMs: 600_000,
    anchorPersistenceEnabled: false, sessionActivityPolling: false,
    deferAntigravityStartupSync: true,
    async runAntigravitySync() {
      syncs++;
      started.resolve();
      await finish.promise;
    },
    async runTokscale() {
      return { entries: [{ client: 'antigravity', sessionId: 'session', model: 'test', input: syncs + 1 }] };
    },
    onUpdate(summary) { publications.push(summary.allTime.totalTokens); }
  });
  t.after(async () => {
    collector.stop();
    finish.resolve();
    await collector.whenIdle();
    fs.rmSync(homeDir, { force: true, recursive: true });
  });
  await collector.whenIdle();
  assert.deepEqual(publications, [1]);
  t.mock.timers.tick(1);
  await started.promise;
  t.mock.timers.tick(25_000);
  const refresh = collector.refreshClient('antigravity', { forceSync: true });
  finish.resolve();
  assert.equal(await refresh, true);
  assert.equal(syncs, 1, 'do not force a second import immediately after the startup checkpoint');
  assert.deepEqual(publications, [1, 2, 2]);
  assert.equal(selfSyncThrottle.msUntilDue('antigravity', floor), floor);
  t.mock.timers.tick(floor);
  await collector.tick('source-sync', { sourceSelfSync: ['antigravity'], todayOnly: true });
  assert.equal(syncs, 2, 'a later source change can sync normally');
});

for (const sourceChanged of [false, true]) test(
  sourceChanged
    ? 'a real source event consumed by a failed startup import retries after backoff'
    : 'a failed deferred startup import does not schedule recurring full scans on an idle desktop',
  async t => {
    delete require.cache[collectorPath];
    const { startCollector } = require(collectorPath);
    const { SYNC_MIN_INTERVAL_MS } = require('../../src/shared/selfSyncThrottle');
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const homeDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'tm-antigravity-idle-'));
    fs.mkdirSync(path.join(homeDir, '.gemini', 'antigravity'), { recursive: true });
    const watcher = Object.assign(new EventEmitter(), { close() {} });
    t.mock.method(require('../../src/shared/fileWatcher'), 'watch', () => watcher);
    const totals = [];
    let attempts = 0;
    const collector = startCollector({
      clients: 'antigravity', allTimeSince: '2024-01-01', deviceId: 'desktop',
      homeDir, historyEnabled: false, watchEnabled: true, watchTriggersCollection: false, intervalMs: 3_600_000,
      anchorPersistenceEnabled: false, sessionActivityPolling: false,
      deferAntigravityStartupSync: true,
      async runAntigravitySync() {
        if (++attempts === 1) throw new Error('unavailable');
      },
      async runTokscale({ flags }) {
        const input = attempts > 1 && flags.includes('--since') ? 50 : 1;
        return { entries: [{ client: 'antigravity', sessionId: 'test', model: 'test', input }] };
      },
      onUpdate(summary) { totals.push(summary.allTime.totalTokens); }
    });
    t.after(async () => {
      collector.stop();
      await collector.whenIdle();
      fs.rmSync(homeDir, { force: true, recursive: true });
    });
    await collector.whenIdle();
    if (sourceChanged) watcher.emit('all', 'change', path.join(homeDir, '.gemini', 'antigravity', 'conversations', 'test.db'));
    t.mock.timers.tick(1);
    await collector.whenIdle();
    assert.equal(attempts, 1);
    t.mock.timers.tick(SYNC_MIN_INTERVAL_MS + 1);
    await collector.whenIdle();
    if (!sourceChanged) {
      assert.equal(attempts, 1, 'startup alone is not a native write to retry');
      await collector.refreshClient('antigravity', { forceSync: true });
    }
    assert.equal(attempts, 2);
    assert.deepEqual(totals, [1, 1, 50], 'the next actual import still reconciles older usage');
  }
);
