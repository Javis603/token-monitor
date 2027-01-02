'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

// main.js requires electron at the top level, so it cannot be loaded here; these
// guard the wiring at the source level instead (same approach as the
// renderHomeTrendsModule guard in homeOverview.test.js).
const rendererSource = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
const mainSource = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');

test('the regular refresh button requests feedback without forcing a rescan', () => {
  const handler = rendererSource.match(/els\.refreshButton\.addEventListener\('click',[\s\S]*?\n\}\);/);
  assert.ok(handler, 'refresh button handler exists');
  assert.match(handler[0], /refreshStats\(\{ force: true, feedback: true \}\)/);
  assert.doesNotMatch(handler[0], /forceHistory|forceSelfSync/);
});

test('a forced history refresh restores the Home full-history retry budget', () => {
  const refreshStats = rendererSource.match(/async function refreshStats\(options = \{\}\) \{([\s\S]*?)\n\}\n\nasync function refreshStatusViewManually/);
  assert.ok(refreshStats, 'refreshStats exists');
  const body = refreshStats[1];
  assert.match(body, /options\.forceHistory === true/);
  assert.match(body, /homeHistoryLoadedSignature = ''/);
  assert.match(body, /homeHistoryRetrySignature = ''/);
  assert.match(body, /homeHistoryRetries = 0/);
  assert.match(body, /homeHistorySignature = ''/);
});

function historyRefreshFixture() {
  const homeOverviewApi = require('../../src/electron/renderer/homeOverview');
  const fixedPeriodRangesApi = require('../../src/electron/renderer/fixedPeriodRanges');
  const history = { daily: [{ date: '2026-08-11', tokens: 20 }], deviceHistories: [] };
  const stats = { historyRevision: 'same-revision', historyPreview: { daily: history.daily } };
  const state = {
    period: 'yesterday', breakdown: 'home', stats,
    homeHistoryRequested: true, homeHistoryLoadedSignature: '', homeHistorySignature: stats.historyRevision,
    homeHistoryRetrySignature: stats.historyRevision, homeHistoryRetries: 3,
    fixedPeriodHistoryRequested: true, fixedPeriodHistoryFailed: true, fixedPeriodHistoryRetries: 3,
    fixedPeriodHistorySignature: `${stats.historyRevision}:2026-08-12:${fixedPeriodRangesApi.deviceInventorySignature([])}`,
    fixedPeriodHistoryRetryTimer: null, syncedFixedPeriodCache: new Map([['week', { snapshot: history }]])
  };
  const requests = [];
  const homeReads = [];
  const source = (start, end) => rendererSource.slice(rendererSource.indexOf(start), rendererSource.indexOf(end));
  const context = {
    state, homeOverviewApi, fixedPeriodRangesApi, clearTimeout, setTimeout,
    HOME_HISTORY_MAX_RETRIES: 3, FIXED_PERIOD_HISTORY_MAX_RETRIES: 3,
    fixedPeriodTodayKey: () => '2026-08-12',
    syncedFixedPeriodKey: () => '', canRenderNativeDevices: () => false,
    buildFixedPeriodSnapshot: () => ({}), showFixedPeriod() {}, render() {},
    fixedPeriodHistoryCoordinator: () => ({ active: () => false }),
    loadFixedPeriodHistory: (options) => context.performFixedPeriodHistoryLoad(options),
    window: { tokenMonitor: {
      getStats: async (options) => { requests.push(options); return stats; },
      getDashboardHistory: async (options) => { requests.push(options?.includeDevices ? 'fixed' : 'home'); return history; }
    } },
    allTimeSessions: { invalidate() {}, attach: (value) => value },
    sessionStatsForDisplay: (value) => value,
    statsRenderScheduler: { request: () => homeReads.push(context.loadHomeHistory()) },
    observeLiveTokenRate() {}, observeDisplayLiveTokenRates() {}, applyCodexActiveAccountFromStats() {},
    maybeUpdateBarsIcon() {}, clearRefreshButtonFeedbackTimer() {}, setRefreshButtonState() {}, settleRefreshButtonState() {}
  };
  vm.runInNewContext([
    source('async function loadHomeHistory()', 'function fixedPeriodTodayKey('),
    source('function fixedPeriodHistorySignature(', 'function showFixedPeriod('),
    source('async function performFixedPeriodHistoryLoad(', 'function fixedPeriodHistoryCoordinator('),
    source('function resetFixedPeriodHistoryRetryBudget(', 'function fixedPeriodMessageKey('),
    source('async function refreshStats(options', 'async function refreshStatusViewManually(')
  ].join('\n'), context);
  return { state, stats, history, requests, homeReads, context };
}

test('ordinary refresh retries unavailable Home and fixed-period History at the same revision', async () => {
  const { context, homeReads, requests, state, history } = historyRefreshFixture();
  await context.refreshStats({ force: true, feedback: true });
  await Promise.all(homeReads);
  assert.deepEqual(requests, [{ force: true, feedback: true }, 'fixed', 'home']);
  assert.equal(state.homeHistory, history);
  assert.equal(state.fixedPeriodHistory, history);
  assert.equal(state.fixedPeriodHistoryFailed, false);
  assert.equal(state.homeHistoryLoadedSignature, 'same-revision');
  assert.equal(state.syncedFixedPeriodCache.get('week').snapshot, history);

  requests.length = 0;
  await context.refreshStats({ force: true, feedback: true });
  assert.deepEqual(requests, [{ force: true, feedback: true }], 'successful reads stay cached on ordinary refresh');
});

test('ordinary refresh does not re-read an in-flight Home History revision when it succeeds', async () => {
  const { context, state, stats, history, homeReads, requests } = historyRefreshFixture();
  state.homeHistoryRequested = false;
  state.fixedPeriodHistoryFailed = false;
  state.period = 'today';
  let finishHistory;
  const pendingHistory = new Promise((resolve) => { finishHistory = resolve; });
  context.window.tokenMonitor.getDashboardHistory = () => {
    requests.push('home');
    return pendingHistory;
  };
  context.render = () => homeReads.push(context.loadHomeHistory());
  const homeRequest = context.loadHomeHistory();
  await context.refreshStats({ force: true, feedback: true });
  finishHistory(history);
  await homeRequest;
  await Promise.all(homeReads);
  assert.equal(state.homeHistoryLoadedSignature, stats.historyRevision);
  assert.deepEqual(requests, ['home', { force: true, feedback: true }]);
});

test('ordinary refresh recovers an exhausted fixed-period device mismatch at the same revision', async () => {
  const { context, state, stats, history, requests } = historyRefreshFixture();
  stats.devices = [{ deviceId: 'local' }, { deviceId: 'remote' }];
  history.deviceHistories = stats.devices;
  state.homeHistoryLoadedSignature = stats.historyRevision;
  state.fixedPeriodHistory = { ...history, deviceHistories: [stats.devices[0]] };
  state.fixedPeriodHistoryFailed = false;
  state.fixedPeriodHistorySignature = context.fixedPeriodHistorySignature();
  state.fixedPeriodHistoryRetrySignature = state.fixedPeriodHistorySignature;

  await context.refreshStats({});
  assert.deepEqual(requests.splice(0), [{}]);
  assert.equal(state.fixedPeriodHistoryRetries, 3);

  const refresh = { force: true, feedback: true };
  await context.refreshStats(refresh);
  assert.deepEqual(requests.splice(0), [refresh, 'fixed']);
  assert.equal(state.fixedPeriodHistory, history);
  assert.equal(state.fixedPeriodHistoryRetries, 0);

  await context.refreshStats(refresh);
  assert.deepEqual(requests, [refresh]);
});

test('fetchStats forces History for explicit usage refreshes and keeps plain force limits-only', () => {
  const fetchStats = mainSource.match(/async function fetchStats\(options = \{\}\) \{([\s\S]*?)\n {2}if \(mode === 'local'\)/);
  assert.ok(fetchStats, 'fetchStats exists');
  const head = fetchStats[1];
  assert.match(head, /const forceHistory = options\?\.forceHistory === true \|\| options\?\.forceUsage === true/);
  assert.match(head, /refreshUsage: todayOnly \|\| forceHistory \|\| forceSelfSync,\s+todayOnly,\s+forceHistory,/);
  assert.match(rendererSource, /await window\.tokenMonitor\.scanFullUsage\(\)/);
  assert.match(mainSource, /ipcMain\.handle\('usage:fullScan',[\s\S]*?return scanFullUsage\(\)/);
});

test('Full scan clears old notices and only shows actionable results', async () => {
  const handler = rendererSource.match(/document\.getElementById\('fullUsageScanButton'\)[\s\S]*?\n\s*\}\);/)[0];
  const status = { dataset: {} };
  const button = { dataset: {}, addEventListener: (_, fn) => { button.click = fn; } };
  let result;
  vm.runInNewContext(handler, {
    document: { getElementById: id => id === 'fullUsageScanButton' ? button : status },
    window: { tokenMonitor: { scanFullUsage: async () => result } }, t: key => key
  });
  for (result of ['failed', 'unavailable', 'historyFailed', 'done']) {
    await button.click({ currentTarget: button });
    assert.equal(button.disabled, false);
    assert.equal(status.textContent, result === 'done' ? '' : `settings.fullScan.${result}`);
  }
});
