'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const collectorPath = require.resolve('../../src/shared/collector');

for (const refreshDuringStartup of [false, true]) test(
  refreshDuringStartup
    ? 'a refresh queued during startup satisfies the Antigravity catch-up'
    : 'the first desktop record publishes before Antigravity sync and its targeted delta',
  { timeout: 5000 },
  async t => {
    // The process-wide self-sync throttle is part of the collector module.
    delete require.cache[collectorPath];
    const { startCollector } = require(collectorPath);
    if (refreshDuringStartup) t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-antigravity-startup-'));
    fs.mkdirSync(path.join(homeDir, '.gemini', 'antigravity'), { recursive: true });
    const firstPublication = Promise.withResolvers();
    const finishFirstPublication = Promise.withResolvers();
    const syncStarted = Promise.withResolvers();
    const finishSync = Promise.withResolvers();
    const catchUp = Promise.withResolvers();
    const scans = [];
    let antigravityInput = 10;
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
            input: client === 'antigravity' ? antigravityInput : 5,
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
    assert.equal(first.today.totalTokens, 15);
    assert.equal(syncCalls, 0);
    const firstScanCount = scans.length;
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
    assert.equal(scans.length, firstScanCount + 1);
    assert.equal(scans.at(-1).clients, 'antigravity');
    assert.ok(scans.at(-1).flags.includes('--today'));
    for (const period of ['today', 'month', 'allTime']) {
      assert.equal(refreshed[period].totalTokens, 25);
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
      async runTokscale({ clients }) {
        if (synced && !failedScan && clients === 'antigravity') {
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
            input: client === 'antigravity' ? (synced ? 20 : 10) : 5
          }))
        };
      },
      onUpdate(summary) {
        totals.push(summary.today.totalTokens);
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
  }
);
