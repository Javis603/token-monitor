'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { applyStatsDelta, buildStatsDelta, fingerprintStats } = require('../../src/shared/statsDelta');
const { applyPeriodDelta, mergeNormalizedPeriods, normalizePeriod } = require('../../src/shared/usage');
const { createDeviceState } = require('../../src/shared/usage/deviceState');
const { composeLocalOnlySummary } = require('../../src/electron/syncDisplayStats');
const { projectSessionDeviceStats } = require('../../src/electron/sessionDeviceSources');

const {
  createRendererSnapshots,
  createStatsPresentationCache,
  createStatsPublicationBatcher,
  rendererStats
} = require('../../src/electron/statsPublisher');

function fakeTimers() {
  const timers = [];
  return {
    timers,
    setTimeout(fn, ms) {
      const timer = { fn, ms, cleared: false, unrefCalled: false, unref() { timer.unrefCalled = true; } };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) { timer.cleared = true; }
  };
}

test('the presentation of one snapshot is projected once for every reader', () => {
  const cache = createStatsPresentationCache();
  const stats = { periods: {} };
  let projections = 0;
  const project = () => { projections += 1; return { projected: projections }; };

  const first = cache.get(stats, 'key', project);
  assert.equal(cache.get(stats, 'key', project), first);
  assert.equal(projections, 1);
});

test('a new snapshot or a new settings key projects again', () => {
  const cache = createStatsPresentationCache();
  const stats = { periods: {} };
  let projections = 0;
  const project = () => { projections += 1; return { projected: projections }; };

  const first = cache.get(stats, 'aliases-a', project);
  const second = cache.get(stats, 'aliases-b', project);
  assert.notEqual(second, first);
  assert.notEqual(cache.get({ periods: {} }, 'aliases-b', project), second);
  assert.equal(projections, 3);
  // Only the latest key is kept per snapshot; going back is a fresh projection.
  cache.get(stats, 'aliases-a', project);
  assert.equal(projections, 4);
});

test('non-object stats pass straight through the projection', () => {
  const cache = createStatsPresentationCache();
  assert.equal(cache.get(null, 'key', (stats) => stats), null);
});

test('requests inside one window publish once, at the window close', () => {
  const clock = fakeTimers();
  const published = [];
  const batcher = createStatsPublicationBatcher({
    windowMs: 1000,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    publish: (entry) => published.push(entry)
  });

  batcher.request({ reason: 'local', at: 'a' });
  batcher.request({ reason: 'local', at: 'b' });
  assert.equal(clock.timers.length, 1, 'a later request joins the open window rather than extending it');
  assert.equal(clock.timers[0].ms, 1000);
  assert.equal(clock.timers[0].unrefCalled, true);
  assert.deepEqual(published, []);

  clock.timers[0].fn();
  assert.deepEqual(published, [{ reason: 'local', at: 'b' }]);

  batcher.request({ reason: 'local', at: 'c' });
  assert.equal(clock.timers.length, 2, 'the next request opens a new window');
});

test('a Hub event in the batch outranks a later local tick', () => {
  const clock = fakeTimers();
  const published = [];
  const batcher = createStatsPublicationBatcher({
    windowMs: 1000,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    publish: (entry) => published.push(entry)
  });

  batcher.request({ reason: 'ingest', at: 'hub' });
  batcher.request({ reason: 'local', at: 'tick' });
  clock.timers[0].fn();
  assert.deepEqual(published, [{ reason: 'ingest', at: 'hub' }]);

  // A Hub event without a reason is still a Hub event.
  batcher.request({ reason: 'local', at: 'tick' });
  batcher.request({ reason: undefined, at: 'snapshot' });
  clock.timers[1].fn();
  assert.deepEqual(published[1], { reason: undefined, at: 'snapshot' });
});

test('flush publishes the pending batch now and closes the window', () => {
  const clock = fakeTimers();
  const published = [];
  const batcher = createStatsPublicationBatcher({
    windowMs: 1000,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    publish: (entry) => published.push(entry)
  });

  batcher.flush();
  assert.deepEqual(published, [], 'nothing pending publishes nothing');

  batcher.request({ reason: 'ingest', at: 'hub' });
  batcher.flush();
  assert.deepEqual(published, [{ reason: 'ingest', at: 'hub' }]);
  assert.equal(clock.timers[0].cleared, true);
});

test('cancel drops the pending batch', () => {
  const clock = fakeTimers();
  const published = [];
  const batcher = createStatsPublicationBatcher({
    windowMs: 1000,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    publish: (entry) => published.push(entry)
  });

  batcher.request({ reason: 'ingest', at: 'hub' });
  batcher.cancel();
  assert.equal(clock.timers[0].cleared, true);
  batcher.flush();
  assert.deepEqual(published, []);
});

function syncModeStats() {
  const localToday = { totalTokens: 10, clients: { claude: 10 }, sessions: { 'claude:a': { totalTokens: 10 } }, projects: { p: { totalTokens: 10 } } };
  const localAllTime = { totalTokens: 90, clients: { claude: 90 }, sessions: { 'claude:a': { totalTokens: 90 } }, projects: { p: { totalTokens: 90 } } };
  return {
    periods: {
      today: { totalTokens: 10, sessions: { 'claude:a': { totalTokens: 10 } } },
      allTime: { totalTokens: 90, sessions: { 'claude:month-only': { totalTokens: 5 } } }
    },
    devices: [
      { deviceId: 'local', history: { daily: [] }, periods: { today: localToday, allTime: localAllTime } },
      { deviceId: 'legacy', today: { totalTokens: 1 } }
    ],
    limits: { providers: [] }
  };
}

test('a retained watch row can change without changing the previously fingerprinted renderer snapshot', () => {
  const updatedAt = '2026-07-16T10:00:00.000Z';
  const key = 'antigravity:retained';
  const today = normalizePeriod({});
  const anchor = normalizePeriod({ totalTokens: 10, sessions: {
    [key]: { client: 'antigravity', sessionId: 'retained', totalTokens: 10, lastUsedAt: updatedAt, turnEnded: true }
  } });
  const device = createDeviceState({ envelope: { deviceId: 'local' } });
  const cache = createStatsPresentationCache();
  const snapshots = createRendererSnapshots({ source: () => 1 });
  const stamp = stats => {
    const projection = cache.get(stats, 'default', () => projectSessionDeviceStats(stats, 'local'));
    return snapshots.stamp(stats, rendererStats(projection), projection);
  };
  const publish = month => composeLocalOnlySummary(
    device.updateUsage({ updatedAt, today, month, allTime: month }),
    stats => stats,
    { nowMs: Date.parse(updatedAt) }
  );

  const original = publish(anchor);
  const previous = stamp(original);
  const fingerprint = fingerprintStats(previous);
  assert.equal(fingerprintStats(stamp(original)).sessions.month, fingerprint.sessions.month, 'a push and a read can reuse the hash map');

  const month = mergeNormalizedPeriods(applyPeriodDelta(anchor, today, today));
  month.sessions[key] = { ...month.sessions[key], turnEnded: false };
  const next = stamp(publish(month));
  const { delta } = buildStatsDelta(fingerprint, next);

  assert.equal(anchor.sessions[key].turnEnded, true);
  assert.equal(previous.periods.month.sessions[key].turnEnded, true);
  assert.notEqual(next.periods.month.sessions, previous.periods.month.sessions);
  assert.equal(delta.sessions.month.upsert[key].turnEnded, false);
  assert.deepEqual(applyStatsDelta(previous, delta), next);
});

test('the renderer copy drops device sessions and projects but keeps their totals', () => {
  const stats = syncModeStats();
  const snapshot = structuredClone(stats);
  const result = rendererStats(stats);

  const local = result.devices[0];
  assert.deepEqual(local.periods.today, { totalTokens: 10, clients: { claude: 10 } });
  assert.deepEqual(local.periods.allTime, { totalTokens: 90, clients: { claude: 90 } });
  assert.equal(local.history, stats.devices[0].history);
  assert.equal(result.devices[1], stats.devices[1], 'a record without periods passes through');
  assert.equal(result.limits, stats.limits);
  assert.deepEqual(stats, snapshot, 'the published snapshot main keeps is not mutated');
  const dashboard = rendererStats(stats, { dashboard: true });
  assert.equal(dashboard.devices[0].periods.today.projects, stats.devices[0].periods.today.projects);
  assert.equal(Object.hasOwn(dashboard.devices[0].periods.today, 'sessions'), false);
});

test('the all-time session list stays out of the renderer copy in every mode', () => {
  const stats = syncModeStats();
  const result = rendererStats(stats);

  assert.equal(Object.hasOwn(result.periods.allTime, 'sessions'), false);
  assert.equal(result.periods.allTime.totalTokens, 90);
  assert.equal(result.periods.today, stats.periods.today, 'today and month keep their sessions');
  // The exporter reads main's copy, which keeps the lossless aggregate.
  assert.deepEqual(stats.periods.allTime.sessions, { 'claude:month-only': { totalTokens: 5 } });

  const withoutList = { periods: { allTime: { totalTokens: 1 } }, devices: [] };
  assert.equal(rendererStats(withoutList).periods, withoutList.periods);
  assert.equal(rendererStats(null), null);
});

test('widget and dashboard snapshots share provider plan display rules', () => {
  const providers = [
    { provider: 'muse', source: 'web', planLabel: 'Muse Free', windows: [{ label: 'Additional balance' }] },
    { provider: 'muse', source: 'web', accountKey: 'power', planLabel: 'Muse Power' },
    { provider: 'muse', source: 'web', planLabel: 'Maximum' },
    { provider: 'muse', source: 'cli', planLabel: 'Muse Code High Usage' },
    { provider: 'zed', planLabel: 'Zed Pro' },
    { provider: 'zai', source: 'api', planLabel: '', accountLabel: 'GLM Coding Pro' },
    { provider: 'zai', source: 'oauth', planLabel: '', accountLabel: 'ZCode Start Plan' },
    { provider: 'codex', planLabel: 'Pro 200' },
    { provider: 'antigravity', source: 'cli', planLabel: 'Zed Pro' }
  ];
  const stats = { limits: { providers }, devices: [{ deviceId: 'local', limits: { providers } }] };
  const original = structuredClone(stats);
  const expected = ['Free', 'Power', 'Maximum', 'Muse Code High Usage', 'Pro', 'Pro', '', 'Pro 200', 'Zed Pro'];
  for (const dashboard of [false, true]) {
    const result = rendererStats(stats, { dashboard });
    assert.deepEqual(result.limits.providers.map(row => row.planLabel), expected);
    assert.deepEqual(result.devices[0].limits.providers.map(row => row.planLabel), expected);
    assert.equal(result.limits.providers[0].windows, providers[0].windows);
    assert.equal(result.devices[0].limits.providers[1].accountKey, 'power');
    assert.equal(result.limits.providers[5].accountLabel, 'GLM Coding Pro');
    assert.equal(result.limits.providers[6], providers[6]);
  }
  assert.deepEqual(stats, original);
});

test('every stats payload sent to the renderer goes through rendererStats and names its snapshot', () => {
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  assert.equal(
    (main.match(/const copy = rendererSnapshots\.stamp\(latestStats, rendererStats\(visibleStats\), visibleStats\)/g) || []).length,
    2,
    'stats push and presentation refresh'
  );
  assert.match(main, /ipcMain\.handle\('stats:get'[\s\S]*?const copy = rendererSnapshots\.stamp\(stats, rendererStats\(visibleStats\), visibleStats\);[\s\S]*?return copy;/);
  assert.doesNotMatch(main, /stats: visibleStats\b/);
  assert.match(
    main,
    /ipcMain\.handle\('stats:allTimeSessions',[\s\S]*?const source = hubModeGeneration;[\s\S]*?rendererAllTimeSessions\(rendererSnapshots\.get\(snapshotId, source\)\)[\s\S]*?return source === hubModeGeneration \? sessions : null;/
  );
  assert.match(main, /createRendererSnapshots\(\{ source: \(\) => hubModeGeneration \}\)/);
});

test('the pulled list completes its snapshot with the local record that snapshot was built with', () => {
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const pull = main.match(/function rendererAllTimeSessions\(stats\) \{([\s\S]*?)\n\}\n/);
  assert.ok(pull, 'rendererAllTimeSessions exists');
  // The live record moves on between publishes; reading it here would show a
  // newer local list under the older snapshot's totals.
  assert.doesNotMatch(pull[1], /lastCollectedDevice/);
  assert.match(pull[1], /snapshotLocalDevices\.get\(stats\)/);
  const inject = main.match(/function injectLocalDeviceStatus\(stats\) \{([\s\S]*?)\n\}\n/);
  assert.match(inject[1], /if \(mode !== 'local'\) \{\s*snapshotLocalDevices\.set\(stats, \{ localDevice: lastCollectedDevice \}\);/);
});

test('a snapshot stays addressable after newer ones are published', () => {
  let source = 3;
  const snapshots = createRendererSnapshots({ source: () => source, limit: 2 });
  const first = { periods: {} };
  const copy = { periods: {}, limits: {} };
  const stamped = snapshots.stamp(first, copy);
  assert.deepEqual(stamped.snapshot, { id: 1, source: 3 });
  assert.equal(stamped.limits, copy.limits);
  assert.equal(Object.hasOwn(copy, 'snapshot'), false, 'the copy passed in is not mutated');
  assert.deepEqual(snapshots.stamp(first, {}).snapshot, { id: 1, source: 3 }, 'one id per snapshot object');

  // The renderer adopted `first` through stats:get; a later push must not
  // redirect a pull for it to the newer snapshot.
  source = 4;
  const second = { periods: {} };
  assert.deepEqual(snapshots.stamp(second, {}).snapshot, { id: 2, source: 4 });
  assert.equal(snapshots.get(1), first);
  assert.equal(snapshots.get(2), second);

  snapshots.stamp({ periods: {} }, {});
  assert.equal(snapshots.get(1), null, 'only the most recent snapshots stay addressable');
  assert.equal(snapshots.get(undefined), null);
  assert.equal(snapshots.stamp(null, null), null);

  // A presentation refresh re-sends an evicted `latestStats`: the id it hands
  // out must resolve, and keep the source the snapshot was built under.
  source = 5;
  assert.deepEqual(snapshots.stamp(first, {}).snapshot, { id: 1, source: 3 });
  assert.equal(snapshots.get(1), first);
  assert.equal(snapshots.get(2), null, 'the re-stamped snapshot counts as recent');
});


test('All Time IPC keeps same-source predecessors and fences a Hub switch before or during the read', async () => {
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const start = main.indexOf("ipcMain.handle('stats:allTimeSessions'");
  const end = main.indexOf('\n  // While a headless agent', start);
  let handler;
  let reads = 0;
  let release;
  const context = {
    hubModeGeneration: 1,
    ipcMain: { handle: (_channel, callback) => { handler = callback; } },
    rendererSnapshots: createRendererSnapshots({ source: () => context.hubModeGeneration }),
    rendererAllTimeSessions(stats) {
      if (!stats) return null;
      reads++;
      return new Promise(resolve => { release = () => resolve(stats.sessions); });
    }
  };
  vm.runInNewContext(main.slice(start, end), context);
  const publish = name => {
    const stats = { sessions: { [name]: {} } };
    return context.rendererSnapshots.stamp(stats, stats).snapshot.id;
  };
  const previous = publish('a');
  publish('b');
  const sameSource = handler(null, previous);
  release();
  assert.deepEqual(await sameSource, { a: {} });

  const pending = handler(null, previous);
  context.hubModeGeneration = 2;
  release();
  assert.equal(await pending, null);
  assert.equal(await handler(null, previous), null);
  assert.equal(reads, 2, 'a previous-source ID never loads session rows');
});
