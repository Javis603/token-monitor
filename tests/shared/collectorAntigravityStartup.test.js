'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { startCollector } = require('../../src/shared/collector');

test('the first desktop record publishes before Antigravity sync and its targeted delta', { timeout: 5000 }, async t => {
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
      } else if (reason === 'source-sync') {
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
  finishFirstPublication.resolve();
  await syncStarted.promise;
  assert.equal(scans.length, firstScanCount, 'the catch-up scan must await sync');

  finishSync.resolve();
  const refreshed = await catchUp.promise;
  assert.equal(syncCalls, 1);
  assert.equal(scans.length, firstScanCount + 1);
  assert.equal(scans.at(-1).clients, 'antigravity');
  assert.ok(scans.at(-1).flags.includes('--today'));
  for (const period of ['today', 'month', 'allTime']) {
    assert.equal(refreshed[period].totalTokens, 25);
    assert.equal(refreshed[period].clients.codex, 5);
  }
});
