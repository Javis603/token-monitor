'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createDeviceState } = require('../../src/shared/usage/deviceState');
const { extractUsageFromTokscale, mergePeriods } = require('../../src/shared/usage');
const { installInProcessWatchHost } = require('../helpers/watchHost');

installInProcessWatchHost(test);

const {
  localTodayKey, collectHistoryOnce, collectUsageOnce, shouldIncludeHistory, startCollector
} = require('../../src/shared/collector');

// startCollector starts the first tick immediately. Wait for it to finish
// before changing the inputs for the next tick, even on a busy runner.
async function waitForInitialUpdate(runtime, updates) {
  await runtime.whenIdle();
  assert.ok(updates.length > 0, 'the initial tick should publish an update');
}

function waitForCondition(predicate, timeoutMs = 2000) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - startedAt >= timeoutMs) {
        clearInterval(timer);
        reject(new Error('Timed out waiting for collector update'));
      }
    }, 5);
  });
}

test('localTodayKey returns a YYYY-MM-DD string for the given date', () => {
  const key = localTodayKey(new Date(2026, 5, 7, 15, 30)); // local June 7 2026
  assert.equal(key, '2026-06-07');
  assert.match(localTodayKey(), /^\d{4}-\d{2}-\d{2}$/);
});

const SAMPLE_GRAPH = {
  contributions: [
    { date: '2026-06-07', clients: [
      { client: 'claude', modelId: 'opus', tokens: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, cost: 1, messages: 2 }
    ] }
  ]
};

function usageSnapshot(totalTokens) {
  return {
    entries: [{
      client: 'claude',
      modelId: 'opus',
      input: totalTokens,
      cost: 0,
      messages: 1
    }]
  };
}

test('collectHistoryOnce normalizes injected graph JSON into a History', async () => {
  const statuses = [];
  const history = await collectHistoryOnce({
    clients: 'claude', todayKey: '2026-06-07', onHistoryStatus: (status) => statuses.push(status),
    runGraph: async () => SAMPLE_GRAPH
  });
  assert.equal(history.daily.length, 1);
  assert.equal(history.daily[0].tokens, 30);
  assert.equal(history.summary.totalTokens, 30);
  assert.equal(statuses.length, 1);
  assert.ok(statuses[0].attemptedAt);
  assert.ok(statuses[0].successAt);
  assert.equal(statuses[0].failureCode, null);
  assert.ok(statuses[0].durationMs >= 0);
});

test('collectHistoryOnce returns null when the graph run throws', async () => {
  const statuses = [];
  const history = await collectHistoryOnce({
    clients: 'claude', todayKey: '2026-06-07',
    onHistoryStatus: (status) => statuses.push(status),
    runGraph: async () => { throw new Error('boom'); }
  });
  assert.equal(history, null);
  assert.deepEqual(statuses.map(({ failureCode, successAt }) => ({ failureCode, successAt })), [
    { failureCode: 'history-graph-failed', successAt: null }
  ]);
});

test('native graph failure with Dots usage preserves the previous complete device history', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dots-history-failure-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = new Date(2026, 5, 7, 12);
  const common = {
    clients: 'claude,codex', deviceId: 'dots-history-failure', allTimeSince: '2026-01-01', now,
    homeDir: dir, env: { TOKEN_MONITOR_SHARED_DIR: dir, CODEX_HOME: path.join(dir, '.codex') },
    projectsEnabled: false, limitsEnabled: false, wslScanEnabled: false,
    historyEnabled: true, includeHistory: true, deferLiveHistoryCapture: true,
    runTokscale: async () => ({ entries: [] }),
    codexLocalUsageStore: { rows: () => [{
      threadId: 'dots-history-failure-thread', model: 'unknown', observedAt: now.toISOString(),
      usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 10 }
    }] }
  };
  const first = await collectUsageOnce({ ...common, runGraph: async () => SAMPLE_GRAPH });
  assert.equal(first.history.summary.totalTokens, 40);
  assert.equal(first.history.daily[0].perClient.claude.tokens, 30);
  assert.equal(first.history.daily[0].perClient.codex.tokens, 10);
  const state = createDeviceState();
  state.updateUsage(first);
  const corruptArchive = path.join(dir, 'corrupt-history.json');
  fs.writeFileSync(corruptArchive, 'invalid json');
  for (const archive of [
    { dailyHistoryArchiveEnabled: false },
    { dailyHistoryArchiveEnabled: true, dailyHistoryArchiveOptions: { path: path.join(dir, 'missing-history.json') } },
    { dailyHistoryArchiveEnabled: true, dailyHistoryArchiveOptions: { path: corruptArchive } }
  ]) {
    const status = [];
    const failed = await collectUsageOnce({
      ...common, ...archive, onHistoryStatus: (value) => status.push(value),
      runGraph: async () => { throw new Error('temporary graph failure'); }
    });
    assert.equal(failed.today.totalTokens, 10, 'live Dots periods still update');
    assert.equal(Object.hasOwn(failed, 'history'), false, 'partial history must not replace the complete snapshot');
    assert.equal(status[0].successAt, null);
    assert.equal(status[0].failureCode, 'history-graph-failed');
    const record = state.updateUsage(failed);
    assert.deepEqual(record.history, first.history);
  }
});

test('Dots history still merges after a successful empty native scan or a graph failure with retained native history', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dots-history-retained-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const options = {
    clients: 'claude,codex', todayKey: '2026-06-07',
    codexLocalGraph: { contributions: [{ date: '2026-06-07', clients: [{
      client: 'codex', modelId: 'unknown', tokens: { input: 10 }, cost: 0, messages: 1
    }] }] }
  };
  const emptyNative = await collectHistoryOnce({ ...options, runGraph: async () => ({ contributions: [] }) });
  assert.equal(emptyNative.summary.totalTokens, 10);
  const archiveOptions = { dailyHistoryArchiveEnabled: true, dailyHistoryArchiveOptions: { path: path.join(dir, 'history.json') } };
  await collectHistoryOnce({ ...options, ...archiveOptions, runGraph: async () => SAMPLE_GRAPH });
  const fallback = await collectHistoryOnce({
    ...options, ...archiveOptions, runGraph: async () => { throw new Error('temporary graph failure'); }
  });
  assert.equal(fallback.summary.totalTokens, 40);
  assert.equal(fallback.daily[0].perClient.claude.tokens, 30);
  assert.equal(fallback.daily[0].perClient.codex.tokens, 10);
});

test('collector preserves the last successful history timestamp after a failed refresh', async () => {
  let graphCalls = 0;
  const updates = [];
  const runtime = startCollector({
    clients: 'claude',
    allTimeSince: '2024-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'history-diagnostics',
    intervalMs: 60 * 60 * 1000,
    watchEnabled: false,
    watchTriggersCollection: false,
    historyEnabled: true,
    dailyHistoryArchiveEnabled: false,
    anchorPersistenceEnabled: false,
    runTokscale: async () => ({ entries: [] }),
    runGraph: async () => {
      graphCalls += 1;
      if (graphCalls === 1) return SAMPLE_GRAPH;
      throw new Error('history unavailable');
    },
    onUpdate: (summary, reason) => updates.push({ summary, reason })
  });

  try {
    await waitForInitialUpdate(runtime, updates);
    const firstDiagnostics = runtime.getDiagnostics();
    assert.ok(firstDiagnostics.lastHistorySuccessAt);
    const previousSuccessAt = firstDiagnostics.lastHistorySuccessAt;

    await runtime.tick('manual', { forceHistory: true });

    const afterFailure = runtime.getDiagnostics();
    assert.equal(afterFailure.lastHistorySuccessAt, previousSuccessAt);
    assert.equal(afterFailure.lastHistoryFailureCode, 'history-graph-failed');
  } finally {
    runtime.stop();
  }
});

test('startCollector finalizes history on local day rollover before the interval is due', async () => {
  let nowMs = new Date(2026, 7, 11, 23, 45).getTime();
  const initialDay = localTodayKey(new Date(nowMs));
  const graphDays = [];
  const updates = [];
  const runtime = startCollector({
    clients: 'claude',
    allTimeSince: '2026-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'history-rollover',
    intervalMs: 60 * 60 * 1000,
    historyIntervalMs: 60 * 60 * 1000,
    watchEnabled: false,
    watchTriggersCollection: false,
    historyEnabled: true,
    dailyHistoryArchiveEnabled: false,
    anchorPersistenceEnabled: false,
    wslScanEnabled: false,
    now: () => nowMs,
    runTokscale: async () => usageSnapshot(100),
    runGraph: async () => {
      const day = localTodayKey(new Date(nowMs));
      graphDays.push(day);
      return { contributions: [{ date: day, clients: [
        { client: 'claude', modelId: 'opus', tokens: { input: 100 }, cost: 0, messages: 1 }
      ] }] };
    },
    onUpdate: (summary, reason) => updates.push({ summary, reason })
  });

  try {
    await waitForInitialUpdate(runtime, updates);
    nowMs += 16 * 60 * 1000;
    const nextDay = localTodayKey(new Date(nowMs));
    assert.notEqual(nextDay, initialDay);

    await runtime.tick('interval');

    assert.deepEqual(graphDays, [initialDay, nextDay]);
  } finally {
    runtime.stop();
  }
});

test('resident History replaces Today every 15 minutes and reconciles older days at six hours', async (t) => {
  const initial = new Date(2026, 7, 11, 8).getTime();
  let now = initial;
  let todayTokens = 100;
  let olderTokens = 40;
  const graphCalls = [];
  let failDayGraph = false;
  let emptyGraph = false;
  let failPublication = false;
  const updates = [];
  const today = '2026-08-11';
  const older = '2026-07-31';
  const runtime = startCollector({
    clients: 'claude,codex',
    codexLocalUsageEnabled: false,
    allTimeSince: '2026-01-01',
    intervalMs: 60 * 60 * 1000,
    historyCapDays: 2,
    watchEnabled: false,
    historyEnabled: true,
    dailyHistoryArchiveEnabled: false,
    anchorPersistenceEnabled: false,
    sessionActivityPolling: false,
    now: () => now,
    runTokscale: async () => usageSnapshot(todayTokens),
    runGraph: async ({ day: graphDay }) => {
      graphCalls.push(graphDay || 'full');
      if (graphDay && failDayGraph) throw new Error('day graph unavailable');
      if (emptyGraph) return { contributions: [] };
      const day = (date, tokens) => ({
        date, activeTimeMs: graphDay && date === today ? 900 : 500, clients: [
          { client: 'claude', modelId: 'opus', tokens: { input: tokens }, cost: 0, messages: graphDay && date === today ? 4 : 2 },
          ...(date === today ? [{ client: 'codex', modelId: 'gpt-5', tokens: { input: 0 }, cost: 0, messages: 1 }] : [])
        ]
      });
      return {
        contributions: [day(older, olderTokens), day(today, todayTokens)],
        timeMetrics: { totalActiveTimeMs: 1000, longestContinuousMs: 500 }
      };
    },
    onUpdate(summary) {
      if (failPublication) throw new Error('publication unavailable');
      updates.push(summary);
    }
  });
  t.after(() => runtime.stop());
  await waitForInitialUpdate(runtime, updates);

  todayTokens = 150;
  olderTokens = 70;
  now = initial + 14 * 60_000;
  await runtime.tick('interval', { todayOnly: true });
  assert.equal(updates.at(-1).history, undefined);

  now = initial + 15 * 60_000;
  await runtime.tick('interval', { todayOnly: true });
  const projected = updates.at(-1).history;
  assert.deepEqual(graphCalls, ['full', today]);
  assert.equal(projected.daily.find(day => day.date === today).tokens, 150);
  assert.equal(projected.monthly.find(month => month.month === '2026-07').tokens, 40);
  assert.equal(projected.summary.totalTokens, 190);
  assert.equal(projected.summary.timeMetrics.longestContinuousMs, 500);
  assert.equal(projected.summary.messages, 7);
  assert.equal(projected.daily.find(day => day.date === today).activeTimeMs, 900);
  assert.equal(projected.daily.find(day => day.date === today).perClient.codex.messages, 1);
  assert.equal(projected.daily.find(day => day.date === today).perClient.codex.tokens, 0);

  todayTokens = 120;
  now = initial + 30 * 60_000;
  await runtime.tick('interval', { todayOnly: true });
  assert.equal(updates.at(-1).history.summary.totalTokens, 160);
  assert.deepEqual(graphCalls, ['full', today, today]);
  failDayGraph = true;
  now = initial + 45 * 60_000;
  await runtime.tick('interval', { todayOnly: true });
  assert.equal(updates.at(-1).history, undefined, 'a failed day graph leaves published History intact');
  failDayGraph = false;

  now = initial + 6 * 60 * 60_000;
  await runtime.tick('manual', { todayOnly: true, refreshTodayHistory: true });
  assert.equal(graphCalls.at(-1), today, 'ordinary manual refresh stays bounded even when reconciliation is due');
  await runtime.tick('interval', { todayOnly: true });
  assert.deepEqual(graphCalls, ['full', today, today, today, today, 'full']);
  assert.equal(updates.at(-1).history.summary.totalTokens, 190);

  emptyGraph = true;
  now = initial + 12 * 60 * 60_000;
  await runtime.tick('interval', { todayOnly: true });
  assert.equal(graphCalls.length, 7);
  assert.equal(updates.at(-1).history, undefined, 'retain the published History on an empty graph');
  now += 15 * 60_000;
  await runtime.tick('interval', { todayOnly: true });
  assert.equal(graphCalls.at(-1), today);
  assert.deepEqual(updates.at(-1).history.daily, [], 'a successful empty day clears Today');
  assert.equal(updates.at(-1).history.summary.totalTokens, 70, 'the earlier graph day is retained');
  emptyGraph = false;
  olderTokens = 90;
  failPublication = true;
  assert.equal(await runtime.tick('manual', { forceHistory: true }), false);
  assert.equal(graphCalls.at(-1), 'full');
  failPublication = false;
  now += 15 * 60_000;
  await runtime.tick('interval', { todayOnly: true });
  assert.deepEqual(graphCalls.slice(-2), ['full', 'full'], 'retry an unpublished full scan at the configured interval');
  assert.equal(updates.at(-1).history.summary.totalTokens, 210);
});

test('Today History keeps archive-only models with the same retention rules as a full graph', async (t) => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archived-today-history-'));
  const initial = new Date(2026, 7, 11, 8).getTime();
  const todayKey = localTodayKey(new Date(initial));
  const archiveOptions = { path: path.join(homeDir, 'history.json') };
  const graphRow = (modelId, tokens, cost) => ({ client: 'claude', modelId, tokens: { input: tokens }, cost, messages: 1 });
  require('../../src/shared/dailyHistoryArchive').retainDailyHistory({
    contributions: [{ date: todayKey, clients: [graphRow('archived', 80, 2)] }]
  }, { ...archiveOptions, todayKey, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  let now = initial;
  let entries = [{ client: 'claude', model: 'opus', input: 100, cost: 1 }];
  let graphCalls = 0;
  const updates = [];
  const runtime = startCollector({
    clients: 'claude', allTimeSince: '2026-01-01', homeDir,
    now: () => now, intervalMs: 60 * 60 * 1000,
    watchEnabled: false, anchorPersistenceEnabled: false, sessionActivityPolling: false,
    dailyHistoryArchiveEnabled: true, dailyHistoryArchiveOptions: archiveOptions,
    runTokscale: async () => ({ entries }),
    runGraph: async () => {
      graphCalls += 1;
      return { contributions: [{ date: todayKey, clients: [graphRow('opus', entries[0].input, entries[0].cost)] }] };
    },
    onUpdate: summary => updates.push(summary)
  });
  t.after(async () => {
    runtime.stop();
    await runtime.whenIdle();
    fs.rmSync(homeDir, { recursive: true, force: true });
  });
  await waitForInitialUpdate(runtime, updates);
  const assertHistory = (tokens, cost, archivedTokens) => {
    const history = updates.at(-1).history;
    for (const row of [history.daily[0], history.monthly[0]]) {
      assert.equal(row.tokens, tokens);
      assert.equal(row.cost, cost);
      assert.equal(row.perClient.claude.tokens, tokens);
      assert.equal(row.perModel.archived.tokens, archivedTokens);
    }
    assert.equal(history.summary.totalTokens, tokens);
    assert.equal(history.summary.totalCost, cost);
    assert.equal(history.summary.messages, 2);
  };
  assertHistory(180, 3, 80);

  now += 15 * 60_000;
  await runtime.tick('interval', { todayOnly: true });
  assertHistory(180, 3, 80);

  entries = [{ ...entries[0], input: 220, cost: 4 }];
  now += 15 * 60_000;
  await runtime.tick('interval', { todayOnly: true });
  assertHistory(300, 6, 80);

  assert.equal(graphCalls, 3);
});

test('a failed Dots ledger read preserves published History and retries at the next interval', async (t) => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dots-history-retry-'));
  const state = createDeviceState();
  const initial = new Date(2026, 5, 8, 12).getTime();
  let now = initial;
  let ledgerFailed = false;
  let dotsTokens = 30;
  let graphCalls = 0;
  const updates = [];
  const runtime = startCollector({
    clients: 'claude,codex', allTimeSince: '2026-01-01', homeDir,
    env: { TOKEN_MONITOR_SHARED_DIR: homeDir, CODEX_HOME: path.join(homeDir, '.codex') },
    now: () => now, intervalMs: 60 * 60 * 1000,
    watchEnabled: false, anchorPersistenceEnabled: false, sessionActivityPolling: false,
    dailyHistoryArchiveEnabled: false, codexLocalUsageEnabled: true,
    codexLocalUsageStore: { rows() {
      if (ledgerFailed) throw new Error('ledger temporarily unavailable');
      return [{
        threadId: 'dots-history-retry', model: 'unknown', observedAt: new Date(2026, 5, 7, 12).toISOString(),
        usage: { input: dotsTokens, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: dotsTokens }
      }];
    } },
    runTokscale: async () => usageSnapshot(100),
    runGraph: async () => {
      graphCalls += 1;
      return { contributions: [{ ...SAMPLE_GRAPH.contributions[0], date: '2026-06-08' }] };
    },
    onUpdate(summary) { updates.push(state.updateUsage(summary)); }
  });
  t.after(async () => {
    runtime.stop();
    await runtime.whenIdle();
    fs.rmSync(homeDir, { recursive: true, force: true });
  });
  await waitForInitialUpdate(runtime, updates);
  const initialHistory = updates.at(-1).history;
  assert.equal(initialHistory.daily.find(day => day.date === '2026-06-07').perClient.codex.tokens, 30);

  now += 60_000;
  ledgerFailed = true;
  await runtime.tick('manual', { forceHistory: true });
  assert.deepEqual(updates.at(-1).history, initialHistory);
  assert.equal(runtime.getDiagnostics().lastHistoryFailureCode, 'codex-local-usage-read-failed');
  assert.equal(graphCalls, 1);

  ledgerFailed = false;
  dotsTokens = 45;
  now += 15 * 60_000;
  await runtime.tick('interval', { todayOnly: true });
  assert.equal(updates.at(-1).history.daily.find(day => day.date === '2026-06-07').perClient.codex.tokens, 45);
  assert.equal(runtime.getDiagnostics().lastHistoryFailureCode, null);
  assert.equal(graphCalls, 2);
});

test('Today refresh keeps the same active-time semantics as reconciled Dots History', async (t) => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dots-history-cadence-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  let now = new Date(2026, 5, 7, 12).getTime();
  const date = localTodayKey(new Date(now));
  const updates = [];
  const runtime = startCollector({
    clients: 'claude,codex', allTimeSince: '2026-01-01', homeDir,
    env: { TOKEN_MONITOR_SHARED_DIR: homeDir, CODEX_HOME: path.join(homeDir, '.codex') },
    now: () => now,
    intervalMs: 60 * 60 * 1000,
    watchEnabled: false, dailyHistoryArchiveEnabled: false, anchorPersistenceEnabled: false,
    sessionActivityPolling: false,
    codexLocalUsageEnabled: true,
    codexLocalUsageStore: { rows: () => [{
      threadId: 'dots-cadence', model: 'unknown', observedAt: new Date(now).toISOString(),
      usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 10 }
    }] },
    runTokscale: async () => usageSnapshot(30),
    runGraph: async () => ({
      contributions: [{ ...SAMPLE_GRAPH.contributions[0], date, activeTimeMs: 900 }],
      timeMetrics: { totalActiveTimeMs: 500, longestContinuousMs: 500 }
    }),
    onUpdate: summary => updates.push(summary)
  });
  t.after(() => runtime.stop());
  await waitForInitialUpdate(runtime, updates);
  assert.equal(updates[0].history.summary.totalTokens, 40);
  assert.equal(updates[0].history.summary.activeTimeMs, 900);
  now += 15 * 60_000;
  await runtime.tick('interval', { todayOnly: true });
  assert.equal(updates.at(-1).history.summary.activeTimeMs, 900);
  assert.equal(updates.at(-1).history.summary.totalTokens, 40);
});

test('a successful empty day graph clears Dots Today while retaining Yesterday', async (t) => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dots-day-graph-clear-'));
  let now = new Date(2026, 5, 8, 12).getTime();
  let ledgerRows = [{
    threadId: 'dots-today', model: 'unknown', observedAt: new Date(now).toISOString(),
    usage: { input: 30, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 30 }
  }];
  const updates = [];
  const runtime = startCollector({
    clients: 'claude,codex', allTimeSince: '2026-01-01', homeDir,
    env: { TOKEN_MONITOR_SHARED_DIR: homeDir, CODEX_HOME: path.join(homeDir, '.codex') },
    now: () => now, intervalMs: 60 * 60 * 1000,
    watchEnabled: false, anchorPersistenceEnabled: false, sessionActivityPolling: false,
    dailyHistoryArchiveEnabled: true,
    dailyHistoryArchiveOptions: { path: path.join(homeDir, 'history.json') },
    codexLocalUsageEnabled: true,
    codexLocalUsageStore: { rows: () => ledgerRows },
    runTokscale: async () => ({ entries: [] }),
    runGraph: async ({ day }) => day ? { contributions: [] } : SAMPLE_GRAPH,
    onUpdate: summary => updates.push(summary)
  });
  t.after(async () => {
    runtime.stop();
    await runtime.whenIdle();
    fs.rmSync(homeDir, { recursive: true, force: true });
  });
  await waitForInitialUpdate(runtime, updates);
  assert.equal(updates.at(-1).history.summary.totalTokens, 60);

  ledgerRows = [];
  now += 15 * 60_000;
  await runtime.tick('interval', { todayOnly: true });
  assert.deepEqual(updates.at(-1).history.daily.map(row => [row.date, row.tokens]), [['2026-06-07', 30]]);
});

test('routine Today tick preserves fallback History published by a failed archive read', async (t) => {
  const initial = new Date(2026, 5, 8, 8).getTime();
  let now = initial;
  let failArchive = false;
  const state = createDeviceState();
  const runtime = startCollector({
    clients: 'claude', allTimeSince: '2026-01-01',
    intervalMs: 60 * 60 * 1000, now: () => now,
    watchEnabled: false, anchorPersistenceEnabled: false, sessionActivityPolling: false,
    dailyHistoryArchiveEnabled: true, dailyHistoryArchiveWriteEnabled: false,
    dailyHistoryArchiveOptions: { readJson() {
      if (failArchive) throw new Error('archive unavailable');
      return {};
    } },
    runTokscale: async () => usageSnapshot(100),
    runGraph: async () => ({ contributions: [{
      ...SAMPLE_GRAPH.contributions[0],
      clients: [{ client: 'claude', modelId: 'opus', tokens: { input: failArchive ? 70 : 40 } }]
    }] }),
    onUpdate: summary => { state.updateUsage(summary); }
  });
  t.after(() => runtime.stop());
  await runtime.whenIdle();
  assert.ok(state.getSnapshot()?.history);
  failArchive = true;
  now = initial + 14 * 60_000;
  await runtime.tick('manual', { forceHistory: true });
  const fallback = state.getSnapshot().history;
  assert.equal(fallback.dailyTotals[0].tokens, 70);
  assert.equal(fallback.summary.activeDaysComplete, false);

  now = initial + 15 * 60_000;
  await runtime.tick('interval', { todayOnly: true });
  assert.deepEqual(state.getSnapshot().history, fallback);
});

test('startCollector retries a failed rollover History scan once', async () => {
  let nowMs = new Date(2026, 7, 11, 23, 45).getTime();
  let graphCalls = 0;
  const updates = [];
  const runtime = startCollector({
    clients: 'claude',
    allTimeSince: '2026-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'history-rollover-retry',
    intervalMs: 60 * 60 * 1000,
    historyIntervalMs: 60 * 60 * 1000,
    historyRetryMs: 10,
    watchEnabled: false,
    watchTriggersCollection: false,
    historyEnabled: true,
    dailyHistoryArchiveEnabled: false,
    anchorPersistenceEnabled: false,
    wslScanEnabled: false,
    now: () => nowMs,
    runTokscale: async () => usageSnapshot(100),
    runGraph: async () => {
      graphCalls += 1;
      if (graphCalls === 2) throw new Error('temporary rollover failure');
      const date = localTodayKey(new Date(nowMs));
      return { contributions: [{ date, clients: [
        { client: 'claude', modelId: 'opus', tokens: { input: 100 }, cost: 0, messages: 1 }
      ] }] };
    },
    onUpdate: (summary, reason) => updates.push({ summary, reason })
  });

  try {
    await waitForInitialUpdate(runtime, updates);
    nowMs += 16 * 60 * 1000;

    await runtime.tick('interval');
    assert.equal(graphCalls, 2);
    assert.equal(runtime.getDiagnostics().lastHistoryFailureCode, 'history-graph-failed');

    await waitForCondition(() => graphCalls >= 3);
    await waitForCondition(() => updates.at(-1)?.reason === 'history-rollover-retry');
    assert.equal(runtime.getDiagnostics().lastHistoryFailureCode, null);

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(graphCalls, 3);
  } finally {
    runtime.stop();
  }
});

for (const first of ['manual', 'interval']) test(`a queued ${first} refresh keeps a coalesced reconciliation due`, async (t) => {
  const initial = new Date(2026, 7, 11, 8).getTime();
  let now = initial;
  let releaseScan;
  let scanStarted;
  const scanBlocked = new Promise((resolve) => { scanStarted = resolve; });
  const blocked = new Promise((resolve) => { releaseScan = resolve; });
  let blockNext = false;
  const graphCalls = [];
  const runtime = startCollector({
    clients: 'claude', allTimeSince: '2026-01-01', intervalMs: 3600000,
    watchEnabled: false, wslScanEnabled: false, historyEnabled: true,
    dailyHistoryArchiveEnabled: false, anchorPersistenceEnabled: false,
    sessionActivityPolling: false, now: () => now,
    runTokscale: async () => {
      if (blockNext) {
        blockNext = false;
        scanStarted();
        await blocked;
      }
      return usageSnapshot(100);
    },
    runGraph: async ({ day }) => {
      graphCalls.push(day || 'full');
      return { contributions: [{ date: '2026-08-11', clients: [
        { client: 'claude', modelId: 'opus', tokens: { input: 100 }, cost: 0 }
      ] }] };
    }
  });
  t.after(async () => { releaseScan(); await runtime.stop(); });
  await runtime.whenIdle();
  assert.deepEqual(graphCalls, ['full']);

  blockNext = true;
  const inFlight = runtime.tick('watch', { todayOnly: true });
  await scanBlocked;
  now = initial + 6 * 3600000;
  const tick = (reason) => runtime.tick(reason, { todayOnly: true, refreshTodayHistory: reason === 'manual' });
  const firstRequest = tick(first);
  const secondRequest = tick(first === 'manual' ? 'interval' : 'manual');
  releaseScan();
  assert.deepEqual(await Promise.all([inFlight, firstRequest, secondRequest]), [true, true, true]);
  assert.deepEqual(graphCalls, ['full', 'full']);
});

test('a coalesced rollover retry keeps its one-attempt marker', async () => {
  let nowMs = new Date(2026, 7, 11, 23, 45).getTime();
  let graphCalls = 0;
  let blockNextTokscale = false;
  let tokscaleBlocked = false;
  let releaseBlockedTokscale = null;
  const updates = [];
  const runtime = startCollector({
    clients: 'claude',
    allTimeSince: '2026-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'history-rollover-coalesced-retry',
    intervalMs: 60 * 60 * 1000,
    historyIntervalMs: 60 * 60 * 1000,
    historyRetryMs: 10,
    watchEnabled: false,
    watchTriggersCollection: false,
    historyEnabled: true,
    dailyHistoryArchiveEnabled: false,
    anchorPersistenceEnabled: false,
    wslScanEnabled: false,
    now: () => nowMs,
    runTokscale: async () => {
      if (blockNextTokscale) {
        blockNextTokscale = false;
        tokscaleBlocked = true;
        await new Promise((resolve) => { releaseBlockedTokscale = resolve; });
      }
      return usageSnapshot(100);
    },
    runGraph: async () => {
      graphCalls += 1;
      if (graphCalls >= 2) throw new Error('rollover History remains unavailable');
      const date = localTodayKey(new Date(nowMs));
      return { contributions: [{ date, clients: [
        { client: 'claude', modelId: 'opus', tokens: { input: 100 }, cost: 0, messages: 1 }
      ] }] };
    },
    onUpdate: (summary, reason) => updates.push({ summary, reason })
  });

  try {
    await waitForInitialUpdate(runtime, updates);
    nowMs += 16 * 60 * 1000;

    await runtime.tick('interval');
    assert.equal(graphCalls, 2);

    blockNextTokscale = true;
    const inFlight = runtime.tick('manual');
    await waitForCondition(() => tokscaleBlocked);
    await new Promise((resolve) => setTimeout(resolve, 30));
    releaseBlockedTokscale();
    releaseBlockedTokscale = null;
    await inFlight;
    await waitForCondition(() => graphCalls >= 3);

    assert.equal(graphCalls, 3);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(graphCalls, 3);
  } finally {
    if (releaseBlockedTokscale) releaseBlockedTokscale();
    runtime.stop();
  }
});

test('collectHistoryOnce returns null when there are no clients', async () => {
  let called = false;
  const history = await collectHistoryOnce({ clients: '', runGraph: async () => { called = true; return SAMPLE_GRAPH; } });
  assert.equal(history, null);
  assert.equal(called, false);
});

test('collectHistoryOnce retains a prior client observation when a later graph loses it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-daily-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archivePath = path.join(dir, 'daily-history.json');
  const options = {
    clients: 'claude,codex',
    todayKey: '2026-06-07',
    dailyHistoryArchiveEnabled: true,
    dailyHistoryArchiveOptions: { path: archivePath }
  };
  await collectHistoryOnce({
    ...options,
    runGraph: async () => ({ contributions: [{ date: '2026-06-06', clients: [
      { client: 'claude', modelId: 'opus', tokens: { input: 100 }, cost: 4, messages: 5 },
      { client: 'codex', modelId: 'gpt', tokens: { input: 50 }, cost: 2, messages: 3 }
    ] }] })
  });
  const restored = await collectHistoryOnce({
    ...options,
    runGraph: async () => ({ contributions: [{ date: '2026-06-06', clients: [
      { client: 'codex', modelId: 'gpt', tokens: { input: 60 }, cost: 2.5, messages: 4 }
    ] }] })
  });
  assert.equal(restored.daily[0].tokens, 160);
  assert.equal(restored.daily[0].perClient.claude.tokens, 100);
  assert.equal(restored.daily[0].perClient.codex.tokens, 60);
});

test('collectHistoryOnce stores older days locally while capping daily output', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-full-daily-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archivePath = path.join(dir, 'daily-history.json');
  const history = await collectHistoryOnce({
    clients: 'claude',
    todayKey: '2026-07-18',
    capDays: 370,
    dailyHistoryArchiveEnabled: true,
    dailyHistoryArchiveOptions: { path: archivePath },
    runGraph: async () => ({ contributions: [
      { date: '2025-06-01', clients: [
        { client: 'claude', modelId: 'opus', tokens: { input: 25 }, cost: 1, messages: 2 }
      ] },
      { date: '2026-07-17', clients: [
        { client: 'claude', modelId: 'opus', tokens: { input: 100 }, cost: 4, messages: 5 }
      ] }
    ] })
  });
  const stored = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
  assert.deepEqual(Object.keys(stored.days).sort(), ['2025-06-01', '2026-07-17']);
  assert.deepEqual(history.daily.map((day) => day.date), ['2026-07-17']);
  assert.deepEqual(history.monthly.map((month) => month.month), ['2025-06', '2026-07']);
  assert.equal(history.summary.totalTokens, 125);
});

function hostSnapshot(input) {
  return { entries: [{ client: 'claude', model: 'opus', input, cost: 0.1 }] };
}

function wslHistoryOptions(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsl-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const wsl = extractUsageFromTokscale({ entries: [
    { client: 'codebuddy', model: 'gpt', input: 43_000_000, cost: 0.2 },
    { client: 'claude', model: 'sonnet', input: 50, cost: 0.05 }
  ] });
  return {
    clients: 'claude,codebuddy', deviceId: 'wsl-history', allTimeSince: '2026-01-01',
    homeDir: dir, env: { TOKEN_MONITOR_SHARED_DIR: dir },
    intervalMs: 60 * 60 * 1000, historyIntervalMs: 60 * 60 * 1000,
    watchEnabled: false, anchorPersistenceEnabled: false, projectsEnabled: false, limitsEnabled: false,
    historyEnabled: true, dailyHistoryArchiveEnabled: true, dailyHistoryArchiveWriteEnabled: true,
    dailyHistoryArchiveOptions: { path: path.join(dir, 'daily-history.json') },
    wslScanEnabled: true,
    collectWslUsage: async () => ({
      bundle: { today: wsl, month: wsl, allTime: wsl }, detected: ['claude', 'codebuddy']
    }),
    runTokscale: async () => hostSnapshot(100),
    runGraph: async () => ({ contributions: [] })
  };
}

function wslCalendar(options, summary) {
  const archive = JSON.parse(fs.readFileSync(options.dailyHistoryArchiveOptions.path, 'utf8'));
  return archive.calendars[summary.periodWindows.timeZone];
}

function assertHostDay(summary, date, tokens) {
  const day = summary.history.daily.find(day => day.date === date);
  assert.equal(day.tokens, tokens);
  assert.deepEqual(Object.keys(day.perClient), ['claude']);
  assert.equal(day.perClient.claude.tokens, tokens);
  assert.deepEqual(Object.keys(day.perModel), ['opus']);
}

function assertHostLiveDay(calendar, date, tokens) {
  const rows = Object.values(calendar.liveDays[date].observations);
  assert.deepEqual(rows.map(row => [row.client, row.modelId, row.tokens]), [['claude', 'opus', tokens]]);
}

test('collectUsageOnce includes WSL in core periods and activity but only the host in daily history', async t => {
  const options = wslHistoryOptions(t);
  const now = new Date(2026, 7, 5, 12);
  const date = localTodayKey(now);
  const summary = await collectUsageOnce({ ...options, now, includeHistory: true });
  for (const period of [summary.today, summary.month, summary.allTime]) {
    assert.equal(period.totalTokens, 43_000_150);
    assert.deepEqual(period.clients, { claude: 150, codebuddy: 43_000_000 });
  }
  assert.equal(summary.clientStatus.codebuddy, 'active');
  assertHostDay(summary, date, 100);
  assert.equal(summary.history.daily[0].cost, 0.1);
  assertHostLiveDay(wslCalendar(options, summary), date, 100);
});

test('startCollector retains host replay from a watch tick without its frozen WSL usage', async t => {
  const options = wslHistoryOptions(t);
  const now = new Date(2026, 7, 5, 12);
  const date = localTodayKey(now);
  const replay = extractUsageFromTokscale(hostSnapshot(25));
  const updates = [];
  let scans = 0;
  const runtime = startCollector({
    ...options, now,
    collectWslUsage: () => { scans++; return options.collectWslUsage(); },
    onUpdate(summary, reason) {
      const visible = reason === 'watch'
        ? { ...summary, today: mergePeriods(summary.today, replay) }
        : summary;
      updates.push(visible);
      return visible;
    }
  });
  t.after(() => runtime.stop());
  await waitForInitialUpdate(runtime, updates);
  await runtime.tick('watch', { todayOnly: true });
  assert.equal(scans, 1);
  assert.equal(updates.at(-1).today.totalTokens, 43_000_175);
  await runtime.tick('manual', { forceHistory: true });
  const latest = updates.at(-1);
  assertHostDay(latest, date, 125);
  assertHostLiveDay(wslCalendar(options, latest), date, 125);
});

test('startCollector captures host growth during a slow refresh with a zero-usage WSL snapshot', async t => {
  const { emptyWslBundle } = require('../../src/shared/wslUsage');
  const options = wslHistoryOptions(t);
  const now = new Date(2026, 5, 8, 12);
  const date = localTodayKey(now);
  const refresh = Promise.withResolvers();
  const empty = { bundle: emptyWslBundle(), detected: [] };
  const updates = [];
  let host = 100, scans = 0;
  const runtime = startCollector({
    ...options, now,
    runTokscale: async () => hostSnapshot(host),
    collectWslUsage: async () => ++scans === 1 ? empty : refresh.promise,
    onUpdate: summary => updates.push(summary)
  });
  try {
    await waitForInitialUpdate(runtime, updates);
    assertHostLiveDay(wslCalendar(options, updates[0]), date, 100);
    host = 200;
    await runtime.tick('manual', { refreshWsl: true, forceHistory: true });
    assert.equal(scans, 2);
    assert.equal(updates[1].sessionUsageArchiveFullScan, false);
    assert.equal(updates[1].today.totalTokens, 200);
    assertHostLiveDay(wslCalendar(options, updates[1]), date, 200);
  } finally {
    runtime.stop();
    refresh.resolve(empty);
    await runtime.whenIdle();
  }
});

test('startCollector defers live history until it can subtract replayed WSL sessions', async t => {
  const { createSessionUsageArchiveStore } = require('../../src/shared/usage/sessionUsageArchiveStore');
  const { createUsageTransform } = require('../../src/shared/usage/usageTransform');
  const options = wslHistoryOptions(t);
  const now = new Date(2026, 5, 8, 12);
  const date = localTodayKey(now);
  const store = createSessionUsageArchiveStore({
    databasePath: ':memory:',
    path: path.join(options.homeDir, 'sessions.json')
  });
  const { transform } = createUsageTransform({ store, getSettings: () => options });
  const remote = { client: 'codebuddy', model: 'gpt', sessionId: 'wsl', input: 5000 };
  const wsl = extractUsageFromTokscale({ entries: [remote] });
  const saved = extractUsageFromTokscale({ entries: [
    remote, { client: 'claude', model: 'opus', sessionId: 'retained', input: 25 }
  ] });
  transform({ updatedAt: now.toISOString(), today: saved, month: saved, allTime: saved });

  const scan = Promise.withResolvers();
  const updates = [];
  const runtime = startCollector({
    ...options, now, runGraph: async () => SAMPLE_GRAPH,
    collectWslUsage: () => scan.promise,
    onUpdate(summary) {
      const visible = transform(summary);
      updates.push(visible);
      return visible;
    }
  });
  t.after(async () => {
    runtime.stop();
    await runtime.whenIdle();
    store.close();
  });
  try {
    await waitForInitialUpdate(runtime, updates);
    const pending = updates[0];
    assert.equal(pending.today.sessions['codebuddy:wsl'].totalTokens, 5000);
    assert.equal(pending.today.totalTokens, 5125);
    assert.equal(wslCalendar(options, pending).liveDays?.[date], undefined);
    await runtime.tick('manual', { refreshWsl: true, forceHistory: true });
    assert.equal(updates[1].today.totalTokens, 5125);
    assert.equal(wslCalendar(options, updates[1]).liveDays?.[date], undefined);
  } finally {
    scan.resolve({ bundle: { today: wsl, month: wsl, allTime: wsl }, detected: ['codebuddy'] });
  }
  await waitForCondition(() => updates.length === 3);
  await runtime.whenIdle();
  const latest = updates[2];
  for (const period of [latest.today, latest.month, latest.allTime]) {
    assert.equal(period.totalTokens, 5125);
  }
  assertHostLiveDay(wslCalendar(options, latest), date, 125);
});

test('startCollector leaves today empty in history when only WSL has usage', async t => {
  const options = wslHistoryOptions(t);
  const now = new Date(2026, 5, 8, 12);
  const date = localTodayKey(now);
  const updates = [];
  const runtime = startCollector({
    ...options, now, runTokscale: async () => ({ entries: [] }),
    runGraph: async () => SAMPLE_GRAPH,
    onUpdate: summary => updates.push(summary)
  });
  t.after(() => runtime.stop());
  await waitForInitialUpdate(runtime, updates);
  await runtime.tick('manual', { forceHistory: true });
  const latest = updates.at(-1);
  assert.equal(latest.today.totalTokens, 43_000_050);
  assert.deepEqual(latest.history.daily.map(day => day.date), ['2026-06-07']);
  assert.equal(wslCalendar(options, latest).liveDays?.[date], undefined);
});

test('startCollector carries only the host high water mark across midnight with WSL enabled', async t => {
  const options = wslHistoryOptions(t);
  let now = new Date(2026, 7, 5, 23, 55);
  const first = localTodayKey(now);
  const updates = [];
  const runtime = startCollector({
    ...options, now: () => now,
    runTokscale: async () => hostSnapshot(localTodayKey(now) === first ? 100 : 20),
    runGraph: async () => {
      const day = (date, input) => ({ date, clients: [{ client: 'claude', modelId: 'opus', tokens: { input } }] });
      const contributions = [day(first, 90)];
      if (localTodayKey(now) !== first) contributions.push(day(localTodayKey(now), 20));
      return { contributions };
    },
    onUpdate: summary => updates.push(summary)
  });
  t.after(() => runtime.stop());
  await waitForInitialUpdate(runtime, updates);
  await runtime.tick('manual', { forceHistory: true });
  const before = updates.at(-1);
  now = new Date(2026, 7, 6, 0, 5);
  const second = localTodayKey(now);
  await runtime.tick('interval');
  const after = updates.at(-1);
  assert.equal(after.today.totalTokens, 43_000_070);
  assertHostDay(before, first, 100);
  assertHostDay(after, first, 100);
  assertHostDay(after, second, 20);
  const calendar = wslCalendar(options, after);
  assertHostLiveDay(calendar, first, 100);
  assertHostLiveDay(calendar, second, 20);
});

test('collectUsageOnce hands the live day total to history across local rollover', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-live-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archivePath = path.join(dir, 'daily-history.json');
  const common = {
    clients: 'claude',
    allTimeSince: '2026-01-01',
    deviceId: 'live-handoff',
    includeHistory: true,
    historyEnabled: true,
    dailyHistoryArchiveEnabled: true,
    dailyHistoryArchiveWriteEnabled: true,
    dailyHistoryArchiveOptions: { path: archivePath },
    projectsEnabled: false,
    limitsEnabled: false,
    wslScanEnabled: false,
    runGraph: async () => ({ contributions: [{ date: '2026-08-05', clients: [
      { client: 'claude', modelId: 'opus', tokens: { input: 507_800_000 }, cost: 0, messages: 1 }
    ] }] })
  };
  const collect = (now, todayTotal) => collectUsageOnce({
    ...common,
    now,
    runTokscale: async () => usageSnapshot(todayTotal)
  });

  const beforeRollover = await collect(new Date(2026, 7, 5, 23, 55), 645_957_554);
  assert.equal(beforeRollover.today.totalTokens, 645_957_554);
  assert.equal(beforeRollover.history.daily[0].tokens, 645_957_554);

  const afterRollover = await collect(new Date(2026, 7, 6, 0, 5), 11_751_310);
  const previousDay = afterRollover.history.daily.find((day) => day.date === '2026-08-05');
  const currentDay = afterRollover.history.daily.find((day) => day.date === '2026-08-06');
  assert.equal(previousDay.tokens, 645_957_554);
  assert.equal(currentDay.tokens, 11_751_310);
});

test('collectUsageOnce uses the live history snapshot while archive ownership is read-only', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-read-only-live-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archivePath = path.join(dir, 'daily-history.json');
  const result = await collectUsageOnce({
    clients: 'claude',
    allTimeSince: '2026-01-01',
    deviceId: 'read-only-live-history',
    now: new Date(2026, 7, 5, 12),
    includeHistory: true,
    historyEnabled: true,
    dailyHistoryArchiveEnabled: true,
    dailyHistoryArchiveWriteEnabled: false,
    dailyHistoryArchiveOptions: { path: archivePath },
    projectsEnabled: false,
    limitsEnabled: false,
    wslScanEnabled: false,
    runTokscale: async () => usageSnapshot(645_957_554),
    runGraph: async () => ({ contributions: [{ date: '2026-08-05', clients: [
      { client: 'claude', modelId: 'opus', tokens: { input: 507_800_000 }, cost: 0, messages: 1 }
    ] }] })
  });

  assert.equal(result.history.daily[0].tokens, 645_957_554);
  assert.equal(fs.existsSync(archivePath), false);
});

test('startCollector retains a transformed watch total until the next history tick', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-live-history-ticks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archivePath = path.join(dir, 'daily-history.json');
  const todayKey = localTodayKey();
  const updates = [];
  const runtime = startCollector({
    clients: 'claude',
    allTimeSince: '2026-01-01',
    deviceId: 'live-history-ticks',
    intervalMs: 60 * 60 * 1000,
    historyIntervalMs: 15 * 60 * 1000,
    watchEnabled: false,
    watchTriggersCollection: false,
    historyEnabled: true,
    dailyHistoryArchiveEnabled: true,
    dailyHistoryArchiveWriteEnabled: true,
    dailyHistoryArchiveOptions: { path: archivePath },
    projectsEnabled: false,
    limitsEnabled: false,
    wslScanEnabled: false,
    anchorPersistenceEnabled: false,
    runTokscale: async () => usageSnapshot(100),
    runGraph: async () => ({ contributions: [{ date: todayKey, clients: [
      { client: 'claude', modelId: 'opus', tokens: { input: 90 }, cost: 0, messages: 1 }
    ] }] }),
    onUpdate: (summary, reason) => {
      const visibleTotal = reason === 'watch' ? 300 : 200;
      const visible = {
        ...summary,
        today: { ...summary.today, totalTokens: visibleTotal }
      };
      updates.push({ reason, summary: visible });
      return visible;
    }
  });

  try {
    await waitForInitialUpdate(runtime, updates);
    await runtime.tick('watch', { todayOnly: true });
    await runtime.tick('manual', { forceHistory: true });

    const latest = updates.at(-1).summary;
    assert.equal(latest.history.daily.find((day) => day.date === todayKey).tokens, 300);
    const stored = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
    assert.equal(
      Object.values(stored.calendars[Intl.DateTimeFormat().resolvedOptions().timeZone].liveDays[todayKey].observations).reduce((sum, item) => sum + item.tokens, 0),
      300
    );
  } finally {
    runtime.stop();
  }
});

test('startCollector does not subtract a stale Dots view after the current read fails', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-stale-dots-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archivePath = path.join(dir, 'daily-history.json');
  const now = new Date();
  const todayKey = localTodayKey(now);
  const env = {
    CODEX_HOME: path.join(dir, '.codex'),
    TOKEN_MONITOR_CODEX_LOCAL_USAGE: '0',
    TOKEN_MONITOR_SHARED_DIR: dir
  };
  const localRow = {
    threadId: 'local-dots-thread',
    model: 'gpt-test',
    observedAt: now.toISOString(),
    cwd: path.join(dir, 'project'),
    title: 'Local test task',
    turnEnded: false,
    contextTokens: 10,
    contextWindow: 100,
    usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, total: 10 }
  };
  let usageReads = 0;
  let todayScans = 0;
  const usageStore = {
    rows() {
      usageReads += 1;
      if (usageReads === 2) throw new Error('temporary ledger read failure');
      return [localRow];
    }
  };
  const runtime = startCollector({
    clients: 'codex',
    env,
    homeDir: dir,
    pricingPath: path.join(dir, 'pricing.json'),
    codexLocalUsageEnabled: true,
    codexLocalUsageStore: usageStore,
    allTimeSince: '2025-01-01',
    now,
    deviceId: 'stale-dots-history',
    intervalMs: 60 * 60 * 1000,
    historyIntervalMs: 15 * 60 * 1000,
    watchEnabled: false,
    watchTriggersCollection: false,
    historyEnabled: true,
    dailyHistoryArchiveEnabled: true,
    dailyHistoryArchiveWriteEnabled: true,
    dailyHistoryArchiveOptions: { path: archivePath, env },
    projectsEnabled: false,
    limitsEnabled: false,
    wslScanEnabled: false,
    anchorPersistenceEnabled: false,
    runTokscale: async ({ flags }) => {
      if (flags.includes('--today')) {
        todayScans += 1;
        const input = todayScans === 1 ? 100 : 200;
        return { entries: [{ client: 'codex', sessionId: 'native-session', model: 'gpt-test', input, output: 0, messages: 1 }] };
      }
      return { entries: [] };
    },
    runGraph: async () => ({ contributions: [] })
  });

  const retainedTokens = () => {
    const stored = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
    return Object.values(stored.calendars[Intl.DateTimeFormat().resolvedOptions().timeZone].liveDays[todayKey].observations)
      .reduce((sum, item) => sum + item.tokens, 0);
  };

  try {
    await runtime.whenIdle();
    assert.ok(runtime.getDiagnostics().lastTickSuccessAt != null);
    assert.equal(usageReads, 1);
    assert.equal(retainedTokens(), 100);

    await runtime.tick('manual', { forceHistory: true });

    assert.equal(usageReads, 2);
    assert.equal(retainedTokens(), 200);
  } finally {
    runtime.stop();
  }
});

test('collectHistoryOnce falls back to the current graph when archive persistence fails', async () => {
  const messages = [];
  const history = await collectHistoryOnce({
    clients: 'claude',
    todayKey: '2026-06-07',
    dailyHistoryArchiveEnabled: true,
    dailyHistoryArchiveOptions: {
      readJson: () => ({}),
      writeJsonAtomic: () => { throw new Error('disk full'); }
    },
    logger: (message) => messages.push(message),
    runGraph: async () => SAMPLE_GRAPH
  });
  assert.equal(history.daily[0].tokens, 30);
  assert.match(messages.at(-1), /daily history archive failed: disk full/);
});

for (const [label, content] of [['blank', ' \n'], ['malformed JSON', '{"days":']]) {
  test(`collectHistoryOnce falls back safely when the archive is ${label}`, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-archive-'));
    const archivePath = path.join(directory, 'daily-history-archive.json');
    fs.writeFileSync(archivePath, content, 'utf8');
    const before = fs.readFileSync(archivePath);
    const messages = [];
    const statuses = [];
    try {
      const history = await collectHistoryOnce({
        clients: 'claude',
        todayKey: '2026-06-07',
        dailyHistoryArchiveEnabled: true,
        dailyHistoryArchiveOptions: { path: archivePath },
        logger: (message) => messages.push(message),
        onHistoryStatus: (status) => statuses.push(status),
        runGraph: async () => SAMPLE_GRAPH
      });
      assert.equal(history.daily[0].tokens, 30);
      assert.match(messages.at(-1), /daily history archive failed:/);
      assert.equal(statuses.at(-1).failureCode, 'daily-history-archive-failed');
      assert.equal(statuses.at(-1).successAt, null);
      assert.deepEqual(fs.readFileSync(archivePath), before);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
}

test('collectHistoryOnce preserves a lazy archive ownership guard until write time', async () => {
  let canWrite = true;
  let writes = 0;
  const history = await collectHistoryOnce({
    clients: 'claude',
    todayKey: '2026-06-07',
    dailyHistoryArchiveEnabled: true,
    dailyHistoryArchiveWriteEnabled: () => canWrite,
    dailyHistoryArchiveOptions: {
      readJson: () => { canWrite = false; return {}; },
      writeJsonAtomic: () => { writes += 1; }
    },
    runGraph: async () => SAMPLE_GRAPH
  });
  assert.equal(writes, 0);
  assert.equal(history.daily[0].tokens, 30);
});

test('collectHistoryOnce skips graph collection when history is disabled', async () => {
  let graphCalled = false;
  const history = await collectHistoryOnce({
    clients: 'claude',
    historyEnabled: false,
    runGraph: async () => { graphCalled = true; return SAMPLE_GRAPH; }
  });
  assert.equal(graphCalled, false);
  assert.equal(history, null);
});

test('collectUsageOnce sends explicit null history when history collection is disabled', async () => {
  const summary = await collectUsageOnce({
    clients: '',
    deviceId: 'device-a',
    historyEnabled: false,
    limitsEnabled: false
  });
  assert.equal(summary.historyAvailable, false);
  assert.equal(summary.history, null);
});

test('collectUsageOnce omits history entirely on a non-history tick', async () => {
  const summary = await collectUsageOnce({
    clients: '',
    deviceId: 'device-a',
    historyEnabled: true,
    includeHistory: false,
    limitsEnabled: false
  });
  assert.equal(summary.historyAvailable, true);
  assert.equal(Object.hasOwn(summary, 'history'), false);
});

test('collectUsageOnce requests Proma history from tokscale graph', async () => {
  const graphClients = [];
  const summary = await collectUsageOnce({
    now: new Date('2026-06-07T12:00:00Z'),
    clients: 'proma', allTimeSince: '2026-01-01', deviceId: 'proma-only',
    includeHistory: true, limitsEnabled: false, projectsEnabled: false,
    runTokscale: async () => ({ entries: [] }),
    runGraph: async ({ clients }) => {
      graphClients.push(clients);
      return { contributions: [{ date: '2026-06-07', clients: [
        { client: 'proma', modelId: 'gpt-5', tokens: { input: 8 }, cost: 0, messages: 1 }
      ] }] };
    }
  });
  assert.deepEqual(graphClients, ['proma']);
  assert.equal(summary.history.summary.totalTokens, 8);
  assert.equal(summary.history.daily[0].perClient.proma.messages, 1);
});

test('shouldIncludeHistory: first call, throttle window, and force', () => {
  const INT = 15 * 60 * 1000;
  const NOW = 1_000_000_000_000;                                        // realistic epoch ms
  assert.equal(shouldIncludeHistory(NOW, 0, INT, false), true);          // first call: lastAt 0, huge elapsed
  assert.equal(shouldIncludeHistory(NOW, NOW - 900, INT, false), false); // 900ms ago, within window
  assert.equal(shouldIncludeHistory(NOW, NOW - INT, INT, false), true);  // exactly the window elapsed
  assert.equal(shouldIncludeHistory(NOW, NOW - 900, INT, true), true);   // forced
});

test('shouldIncludeHistory returns false when history collection is disabled', () => {
  assert.equal(shouldIncludeHistory(1_000_000_000_000, 0, 0, true, false), false);
});


test('a failed Dots ledger and throwing diagnostic observer do not discard native scans', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dots-diagnostic-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const diagnostics = [];
  const summary = await collectUsageOnce({
    clients: 'codex', deviceId: 'diagnostic-fixture', homeDir: home,
    env: { TOKEN_MONITOR_SHARED_DIR: home, CODEX_HOME: path.join(home, '.codex') },
    projectsEnabled: false, limitsEnabled: false, wslScanEnabled: false,
    historyEnabled: false, includeHistory: false, codexLocalUsageEnabled: true,
    codexLocalUsageStore: { rows() { throw new Error('fixture ledger failure'); } },
    onDiagnosticEvent(event) { diagnostics.push(event.code); throw new Error('fixture observer failure'); },
    runTokscale: async () => ({ entries: [{ client: 'codex', model: 'gpt-test', input: 100, cost: 1 }] })
  });
  assert.equal(summary.today.totalTokens, 100);
  assert.equal(summary.today.costUsd, 1);
  assert.ok(diagnostics.includes('codex-local-usage-read-failed'));
});

test('failed graph scans retain archive data without claiming complete lifetime active days', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-incomplete-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const options = {
    clients: 'claude', todayKey: '2026-06-07', dailyHistoryArchiveEnabled: true,
    dailyHistoryArchiveOptions: { path: path.join(dir, 'history.json') }
  };
  const initial = await collectHistoryOnce({ ...options, runGraph: async () => SAMPLE_GRAPH });
  assert.equal(initial.summary.activeDaysComplete, true);
  for (const codexLocalGraph of [undefined, SAMPLE_GRAPH]) {
    const fallback = await collectHistoryOnce({ ...options, codexLocalGraph,
      runGraph: async () => { throw new Error('fixture graph scan failed'); }
    });
    assert.equal(fallback.summary.activeDaysComplete, false);
    assert.ok(fallback.daily.some(day => day.date === '2026-06-07' && day.tokens > 0));
  }
  const recovered = await collectHistoryOnce({ ...options, runGraph: async () => SAMPLE_GRAPH });
  assert.equal(recovered.summary.activeDaysComplete, true);
});

test('archive read or write failures keep live History incomplete without losing its rows', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-history-archive-failure-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const options = {
    clients: 'claude', todayKey: '2026-06-07', dailyHistoryArchiveEnabled: true,
    dailyHistoryArchiveOptions: { path: path.join(dir, 'history.json') }
  };
  await collectHistoryOnce({ ...options, runGraph: async () => ({ contributions: [
    { ...SAMPLE_GRAPH.contributions[0], date: '2024-01-01' }
  ] }) });
  const fail = () => { throw new Error('fixture archive I/O failure'); };
  for (const io of [{ readJson: fail }, { writeJsonAtomic: fail }]) {
    const history = await collectHistoryOnce({ ...options, runGraph: async () => SAMPLE_GRAPH,
      dailyHistoryArchiveOptions: { ...options.dailyHistoryArchiveOptions, ...io }
    });
    assert.equal(history.summary.activeDaysComplete, false);
    assert.equal(history.daily[0].tokens, 30);
  }
  const recovered = await collectHistoryOnce({ ...options, runGraph: async () => SAMPLE_GRAPH });
  assert.equal(recovered.summary.activeDaysComplete, true);
  assert.equal(recovered.summary.activeDays, 2);
});
