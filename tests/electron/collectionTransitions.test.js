// @ts-check
'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { collectionSchedule, normalizeCollectionPreferences } = require('../../src/electron/settings/collection.mts');
const { usageConfigFromSettings } = require('../../src/electron/runtimeConfig');
const { createDeviceRuntime } = require('../../src/shared/usage/deviceRuntime');
const { installSourceEnvGuard, SOURCE_ENV_KEYS } = require('../helpers/sourceEnv');
const { installInProcessWatchHost } = require('../helpers/watchHost');

installSourceEnvGuard(test, [...SOURCE_ENV_KEYS, 'TOKEN_MONITOR_SHARED_DIR']);
installInProcessWatchHost(test);

test('desktop mode changes drain the previous scan, retry Smart activity and restore the fixed interval', async t => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'tm-collection-'));
  const file = path.join(dir, '.claude', 'projects', 'one.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  process.env.TOKEN_MONITOR_SHARED_DIR = dir;
  t.mock.method(os, 'homedir', () => dir);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date(2026, 4, 12, 12).getTime() });
  /** @type {EventEmitter[]} */
  const watchers = [];
  t.mock.method(require('../../src/shared/fileWatcher'), 'watch', () => {
    const watcher = Object.assign(new EventEmitter(), { close() {} });
    watchers.push(watcher);
    return watcher;
  });

  const minute = 60_000;
  const gate = new EventEmitter();
  /** @type {string[]} */
  const scans = [];
  /** @typedef {{totalTokens: number, costUsd: number}} Usage */
  /** @typedef {Usage & {sessions: Record<string, Usage>}} Period */
  /** @type {Record<string, Period>[]} */
  const published = [];
  let today = 10;
  let block = false;
  let fail = false;
  let preferences = normalizeCollectionPreferences({ collectionMode: 'interval', collectionIntervalMs: 15 * minute });
  function usageOptions() {
    return {
      ...usageConfigFromSettings({
        ...preferences, deviceId: 'test', clients: 'claude', historyEnabled: false, sessionUsageArchiveEnabled: false
      }, collectionSchedule(preferences)),
      homeDir: dir, sessionActivityPolling: false,
      /** @param {{flags: string[]}} request */
      async runTokscale({ flags }) {
        // One session has 100 tokens earlier this month and another 100 last month.
        const input = today + (flags.includes('--today') ? 0 : flags.includes('--month') ? 100 : 200);
        scans.push(flags[0]);
        if (fail) throw new Error('simulated scan failure');
        if (block) await once(gate, 'release');
        return { entries: [{ client: 'claude', model: 'm', sessionId: 'one', input, cost: input / 4 }] };
      }
    };
  }
  const runtime = createDeviceRuntime({
    usageOptions: usageOptions(),
    /** @param {Record<string, Period>} record */
    onRecord(record) { published.push(record); }
  }, { createLimitsRuntime: () => ({ stop() {} }) });
  t.after(async () => {
    block = false;
    runtime.stop();
    gate.emit('release');
    await runtime.whenIdle();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** @param {Parameters<typeof normalizeCollectionPreferences>[0]} patch */
  function switchMode(patch) {
    preferences = normalizeCollectionPreferences(patch, preferences);
    assert.equal(runtime.reconfigureUsage(usageOptions()), true);
  }

  /** @param {number} ms @param {string[]} expectedScans @param {boolean} [expectUpdate] */
  async function advance(ms, expectedScans, expectUpdate = expectedScans.length > 0) {
    t.mock.timers.tick(ms);
    await runtime.whenIdle();
    await nextTurn();
    assert.deepEqual(scans.splice(0), expectedScans);
    assert.equal(published.length, expectUpdate ? 1 : 0);
    if (!expectUpdate) return;
    const [record] = published.splice(0);
    for (const [key, total] of Object.entries({ today, month: today + 100, allTime: today + 200 })) {
      const period = record[key];
      for (const usage of [period, period.sessions['claude:one']]) {
        assert.equal(usage.totalTokens, total, key);
        assert.equal(usage.costUsd, total / 4, key);
      }
    }
  }

  const full = ['--today', '--month', '--since'];
  await advance(0, full);
  assert.equal(watchers.length, 0);

  // Stop the fixed collector mid-scan. Only its replacement may publish.
  block = true;
  today = 11;
  t.mock.timers.tick(15 * minute);
  await nextTurn();
  assert.equal(gate.listenerCount('release'), 1);
  today = 12;
  // Older renderers included the Smart cadence in the settings patch.
  switchMode({ collectionMode: 'smart', collectionIntervalMs: 10 * minute });
  await nextTurn();
  assert.deepEqual(scans.splice(0), ['--today']);
  block = false;
  gate.emit('release');
  await advance(0, ['--today']);

  await advance(10 * minute, []);
  today = 13;
  watchers[0].emit('all', 'change', file);
  fail = true;
  await advance(10 * minute - 1, []);
  await advance(1, ['--today'], false);
  fail = false;
  await advance(10 * minute, ['--today']);

  switchMode({ collectionMode: 'live' });
  await advance(0, ['--today']);
  today = 14;
  watchers[1].emit('all', 'change', file);
  await advance(1499, []);
  await advance(1, ['--today']);

  // The retired watcher cannot wake Interval. The next tick crosses an hour
  // since the initial full scan, even though three collectors took over.
  switchMode({ collectionMode: 'interval' });
  await advance(0, ['--today']);
  assert.equal(watchers.length, 2);
  today = 15;
  watchers[1].emit('all', 'change', file);
  await advance(15 * minute - 1, []);
  await advance(1, full);
});
