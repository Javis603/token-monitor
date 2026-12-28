// @ts-check
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { runManualDeviceRefresh } = require('../../src/electron/deviceRuntimeCoordinator');
const { createStatsPublicationBatcher, createRendererSnapshots } = require('../../src/electron/statsPublisher');

const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
const refreshSource = main.slice(main.indexOf('let manualStatsRefreshInFlight ='), main.indexOf('function managedPricingSidecarPath('));
const dockSource = main.slice(main.indexOf('function configuredDockItemLists('), main.indexOf('function edgeDockShowsLiveRate('))
  + main.slice(main.indexOf('// Only ranges without a matching local snapshot'), main.indexOf('const dockSessionExpiry ='));
const pushSource = main.slice(main.indexOf('function sendPush('), main.indexOf('function statsHistoryRevision('));

/** @typedef {{totalTokens: number}} Period */
/** @typedef {{today: Period, month: Period, allTime: Period, history?: {daily: {tokens: number}[]}}} Usage */
/** @typedef {{updatedAt?: string, historyRevision?: string, devices?: object[], periods?: Record<string, object>, nativeRangeWindows?: object, fixedRangeRevisions?: Record<string,string>, local?: string, remote?: string, limits?: unknown}} Stats */
/** @typedef {Stats & {snapshot: {id: number, source: string}}} Published */
/** @typedef {(sender: object, options: {streamCache?: boolean, feedback?: boolean, force?: boolean}) => Promise<Published>} StatsHandler */
/** @typedef {{forceHistory?: boolean, todayOnly?: boolean}} TickOptions */
/** @typedef {{tick(reason: string, options: TickOptions): Promise<unknown>, refreshLimits(...args: unknown[]): Promise<unknown>, getDiagnostics?(): object}} Runtime */
/** @typedef {() => void} Timer */
/** @typedef {{metric: string, sessions: object[]}} Cell */
/** @typedef {{stats: Stats, derivedPeriods: Record<string, Period>}} Projection */
/** @typedef {{hubMode: string, limitsEnabled: boolean, limitProviders: string[], edgeDockItems?: {type: string, metric: string}[], historyEnabled?: boolean, codexResetForecastEnabled?: boolean}} Settings */

// Functions from main.js are injected by the VM. Declare the exercised inputs and outputs.
/**
 * @typedef {object} DockScope
 * @property {Stats | null | undefined} dockStats
 * @property {Record<string, Period>} dockPeriods
 * @property {Stats | null} latestHubStats
 * @property {object | null} lastCollectedDevice
 * @property {object | null} statsPushSource
 * @property {{hub: {getStats(): Promise<unknown>}}} embeddedHub
 * @property {{now(): number}} Date
 * @property {{handle(channel: string, handler: StatsHandler): void}} ipcMain
 * @property {(generation: number, mode: string) => boolean} hubModeRequestIsCurrent
 * @property {() => {url: string, secret?: string}} effectiveHubConfig
 * @property {(url: string) => Promise<unknown>} fetchFromHub
 * @property {(stats: Stats) => void} setLatestHubStatsCache
 * @property {(stats: Stats) => Stats} composeLocalSyncSummary
 * @property {(stats: Stats, generation: number, selection: string, options: {onRangeReadMiss(): void}) => Promise<unknown>} resolveSyncedPeriodForStats
 * @property {(options?: {force?: boolean, forceUsage?: boolean}) => Promise<Stats>} fetchStats
 * @property {() => Promise<Stats | Usage>} refreshManualStats
 * @property {() => Promise<{ok: boolean}>} refreshStatsFromEdgeDock
 * @property {() => boolean} canRefreshEdgeDockStats
 * @property {() => void} repaintDockSurfaces
 * @property {(settings: object) => void} syncDockSurfaces
 * @property {(stats: Stats) => void} updateEdgeDockCells
 * @property {(projection: {stats: Stats}) => void} pushNotchCells
 * @property {(payload: {event: string, data: {stats: Stats}}) => void} sendPush
 * @property {(options: {reason: string, generation: number}) => void} requestSyncDisplayStats
 * @property {() => Promise<string>} scanFullUsage
 * @property {{getForecast(): Promise<unknown>}} codexResetForecastClient
 */

/** @template T @param {T} stats */
function identity(stats) { return stats; }

function deferred() {
  /** @type {(value?: unknown) => void} */
  let resolve = () => assert.fail('missing resolver');
  /** @type {(error: Error) => void} */
  let reject = () => assert.fail('missing rejection handler');
  /** @type {Promise<unknown>} */
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function fixture() {
  const usage = deferred();
  const limits = deferred();
  const history = deferred();
  /** @type {[string, ...unknown[]][]} */
  const calls = [];
  const globals = {
    AbortSignal,
    setTimeout: /** @type {(callback: Timer, delay: number) => {unref(): void}} */ (setTimeout),
    clearTimeout,
    deviceRuntimeHandle: /** @type {Runtime | null} */ ({
      refreshLimits: (...args) => { calls.push(['limits', ...args]); return limits.promise; },
      tick: (...args) => { calls.push(['usage', ...args]); return usage.promise; }
    }),
    hubModeGeneration: 1, sourceLifecycle: { pending: /** @type {Promise<unknown> | null} */ (null) },
    statsPushRevision: 0,
    latestStatsMatchCurrentSource: () => true,
    settings: /** @type {Settings} */ ({ hubMode: 'local', limitsEnabled: false, limitProviders: [] }),
    mode: 'local',
    latestStats: /** @type {Stats | null} */ (null),
    localStats: /** @type {Stats | Usage} */ ({ updatedAt: '2026-10-07T00:00:00Z' }),
    currentHubStatsIdentity: () => 'local',
    ownsUsageRuntime: () => Boolean(globals.deviceRuntimeHandle),
    runManualDeviceRefresh,
    electronPresentationStats: identity,
    scheduleLimitPresentationExpiry() {},
    desktopQuotaStats: identity,
    syncPluginQuotaSurfaceDemand() {},
    edgeDockController: /** @type {{isRunning(): boolean, setCells(cells: Projection): void, setAppearance(): void, sync(): void} | null} */ ({
      isRunning: () => true, setAppearance() {}, sync() {},
      /** @param {Projection} cells */
      setCells(cells) { context.dockStats = cells.stats; context.dockPeriods = cells.derivedPeriods; }
    }),
    notchController: /** @type {{isRunning(): boolean} | null} */ (null),
    dockSessionExpiry: { schedule() {} },
    /** @param {Stats} stats */
    createEdgeDockCellBuilder: stats => (/** @type {Pick<Projection,"derivedPeriods">} */ options) => ({ stats, derivedPeriods: options.derivedPeriods }),
    EDGE_DOCK_DERIVED_PERIODS: ['yesterday', 'week', 'last7', 'last30'],
    fixedPeriodRangesApi: {
      ...require('../../src/electron/renderer/fixedPeriodRanges'),
      localDayKey: () => '2026-10-07',
      deviceInventorySignature: () => 'devices',
      /** @param {unknown} _ @param {object[]} devices */
      joinDeviceHistorySources: (_, devices) => devices,
      /** @param {string} _ @param {object[]} devices */
      fixedPeriodSnapshotFromDevices: (_, devices) => ({ status: 'ready', period: devices[0] })
    },
    getDashboardHistory: () => history.promise,
    collectorCalendarLocale: () => 'en-GB',
    SYNC_WEEK_STARTS_ON: 1,
    app: { getLocale: () => 'en' },
    resolveRegionalLocale: () => 'en',
    trayMenuLocale: () => 'en',
    syncCodexPresentationActiveAccount() {},
    syncProvenanceActive: () => true,
    codexAccountsForRenderer: () => [],
    codexPresentationPendingAccountId: '',
    codexPresentationActiveAccountId: '',
    desktopLiveRate: { sample: null, history: [] },
    updateDesktopLiveRate() {},
    /** @param {Stats} stats */
    statsHistoryRevision: (stats) => stats?.historyRevision,
    injectLocalDeviceStatus: identity,
    getAccountPresentationSync: () => ({ notifyStats() {}, refresh: async () => {} }),
    getSyncContentRuntime: () => ({ notifyStats() {} }),
    getLimitsHistoryStore: () => ({ record: (/** @type {unknown[]} */ ...args) => calls.push(['history', ...args]) }),
    limitsHistoryController: null,
    migrateCodexAdditionalLimits() {},
    rendererSnapshots: createRendererSnapshots({ source: () => globals.hubModeGeneration }),
    ...require('../../src/electron/statsDelivery.mts'),
    fingerprintStats: require('../../src/shared/statsDelta').fingerprintStats,
    lastRendererStatsFingerprint: null,
    scheduleMacWidgetSnapshot() {},
    leaderboard: null,
    pluginRuntime: /** @type {{refreshLimits(): Promise<unknown>, manager: {surfaceCatalog(): object[]}, publishStats(): void} | null} */ (null),
    updateTrayDisplay() {},
    mainWindow: null,
    mainWindowStatsPushWanted: () => true,
    dashboardWindow: null,
    maybeAdoptSharedSubscriptionRevision() {},
    console: { log(/** @type {string} */ _message) {}, warn() {} }
  };
  const context = /** @type {typeof globals & DockScope} */ (globals);
  vm.runInNewContext(`${refreshSource}\n${dockSource}\n${pushSource}`, context);
  return { context, usage, limits, history, calls };
}

for (const first of ['App', 'Edge Dock']) {
  test(`${first} and the other refresh button share the existing App refresh`, async () => {
    const { context, usage, limits, calls } = fixture();
    let completed = false;
    const app = () => context.refreshManualStats();
    const dock = () => context.refreshStatsFromEdgeDock();
    const requests = first === 'App' ? [app(), dock()] : [dock(), app()];
    const both = Promise.all(requests).then((values) => { completed = true; return values; });
    assert.equal(JSON.stringify(calls), JSON.stringify([
      ['limits', { all: true }, 'manual'],
      ['usage', 'manual', { todayOnly: true, refreshTodayHistory: true, refreshWsl: true, forceHistory: false, forceSelfSync: false }]
    ]));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(completed, false);
    usage.resolve(true);
    const values = await both;
    assert.equal(completed, true, 'background limits must not hold either button open');
    assert.equal(JSON.stringify(values[first === 'App' ? 1 : 0]), JSON.stringify({ ok: true }));
    assert.equal(values[first === 'App' ? 0 : 1], context.localStats);
    assert.equal(context.dockStats, context.localStats);
    limits.reject(new Error('background quota failure'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 2, 'each producer was dispatched only once');
  });
}

test('a rejected shared refresh releases both callers and permits retry', async () => {
  const { context, usage, limits, calls } = fixture();
  const error = new Error('usage transport failed');
  const observed = Promise.allSettled([context.refreshManualStats(), context.refreshStatsFromEdgeDock()]);
  usage.reject(error);
  const results = await observed;
  assert.ok(results.every((result) => result.status === 'rejected' && result.reason === error));
  assert.ok(context.deviceRuntimeHandle);
  context.deviceRuntimeHandle.tick = async () => true;
  await context.refreshManualStats();
  assert.equal(calls.filter(([source]) => source === 'limits').length, 2);
  limits.resolve();
});

test('runtime or mode replacement does not join an obsolete refresh', async () => {
  const { context, usage, limits } = fixture();
  const old = context.refreshManualStats();
  const nextUsage = deferred();
  let ticks = 0;
  context.hubModeGeneration += 1;
  context.deviceRuntimeHandle = {
    refreshLimits: async () => {},
    tick: () => { ticks += 1; return nextUsage.promise; }
  };
  const next = context.refreshManualStats();
  assert.notEqual(old, next);
  usage.resolve(true);
  await old;
  assert.equal(context.dockStats, undefined, 'an obsolete request must not update the replacement dock source');
  assert.equal(context.refreshManualStats(), next, 'old cleanup must not clear the new request');
  assert.equal(ticks, 1);
  nextUsage.resolve(true);
  await next;
  limits.resolve();
});

test('a pending Host read follows the new source after mode reconciliation', async () => {
  const { context } = fixture();
  const reply = deferred();
  const switching = deferred();
  context.mode = 'sync';
  context.settings.hubMode = 'host';
  context.embeddedHub = { hub: { getStats: () => reply.promise } };
  context.hubModeRequestIsCurrent = (generation, mode) =>
    generation === context.hubModeGeneration && mode === context.settings.hubMode;
  const read = context.fetchStats();
  context.hubModeGeneration++;
  context.settings.hubMode = 'local';
  context.sourceLifecycle.pending = switching.promise.then(() => { context.mode = 'local'; context.sourceLifecycle.pending = null; });
  reply.resolve({ updatedAt: 'stale host' });
  await new Promise(resolve => setImmediate(resolve));
  switching.resolve();
  assert.equal(await read, context.localStats);
});

test('Edge Dock refresh is available without local collection or limits', async () => {
  const { context, usage, limits } = fixture();
  assert.equal(context.canRefreshEdgeDockStats(), true);
  usage.resolve(true);
  assert.equal(JSON.stringify(await context.refreshStatsFromEdgeDock()), JSON.stringify({ ok: true }));
  limits.resolve();
  context.deviceRuntimeHandle = null;
  assert.equal(context.canRefreshEdgeDockStats(), true);
  assert.equal((await context.refreshStatsFromEdgeDock()).ok, true);
});

test('Client manual refresh paints the fresh Hub response without a stats push or local runtime', async () => {
  const { context, calls } = fixture();
  const old = { updatedAt: 'old' };
  const fresh = { updatedAt: 'fresh', limits: { providers: [{ provider: 'codex', accountKey: 'fresh' }] } };
  /** @type {string[]} */
  const requests = [];
  context.deviceRuntimeHandle = null;
  context.mode = 'client';
  context.settings.hubMode = 'client';
  context.latestStats = old;
  context.dockStats = old;
  context.effectiveHubConfig = () => ({ url: 'https://hub.example', secret: 'test' });
  context.fetchFromHub = async (url) => { requests.push(url); return { ok: true, json: async () => fresh }; };
  context.hubModeRequestIsCurrent = () => true;
  context.setLatestHubStatsCache = () => {};
  context.composeLocalSyncSummary = identity;
  context.injectLocalDeviceStatus = identity;
  context.lastCollectedDevice = null;
  assert.equal(context.canRefreshEdgeDockStats(), true);
  assert.equal((await context.refreshStatsFromEdgeDock()).ok, true);
  assert.deepEqual(requests, ['https://hub.example/api/stats']);
  assert.equal(context.dockStats, fresh);
  assert.equal(context.latestStats, old, 'a manual read must not become latestStats');
  assert.deepEqual(calls, [['history', 'local', fresh.limits]], 'the accepted manual observation is recorded without a push');
});

test('Edge Dock uses all four matching local scan ranges with History off and discards them at rollover', () => {
  const { context } = fixture();
  const ranges = context.fixedPeriodRangesApi;
  const selections = context.EDGE_DOCK_DERIVED_PERIODS;
  context.settings.edgeDockItems = selections.map(metric => ({ type: 'stat', metric }));
  context.settings.historyEnabled = false;
  context.getDashboardHistory = () => assert.fail('native ranges do not need History');
  let todayKey = '2026-10-07';
  ranges.localDayKey = () => todayKey;
  /** @type {Timer} */
  let rollover = () => assert.fail('timer not installed');
  context.setTimeout = callback => {
    rollover = callback;
    return { unref() {} };
  };
  context.clearTimeout = () => {};
  const periods = Object.fromEntries(selections.map((metric, index) => [metric, { totalTokens: index + 1, costUsd: 2.5 }]));
  context.latestStats = {
    periods,
    nativeRangeWindows: Object.fromEntries(selections.map(metric => [metric, ranges.rangeForSelection(metric, { todayKey, locale: 'en-GB' })]))
  };

  context.repaintDockSurfaces();
  assert.deepEqual({ ...context.dockPeriods }, periods);
  todayKey = '2026-10-08';
  rollover();
  assert.deepEqual({ ...context.dockPeriods }, {});
});

test('Edge Dock prefers synchronized ranges and reads History only for unresolved selections', async () => {
  const { context } = fixture();
  context.mode = 'sync';
  context.settings.edgeDockItems = ['yesterday', 'week'].map(metric => ({ type: 'stat', metric }));
  const device = { deviceId: 'here', totalTokens: 10 };
  const stats = { fixedRangeRevisions: { here: 'rev1' }, devices: [device] };
  context.latestStats = stats;
  context.electronPresentationStats = source => ({ ...source });
  context.resolveSyncedPeriodForStats = async (source, generation, selection) => {
    assert.equal(source, stats, 'reuse the captured stats rather than a presentation copy');
    assert.equal(generation, context.hubModeGeneration);
    return selection === 'yesterday' ? { status: 'ready', period: { totalTokens: 100 } } : null;
  };
  /** @type {string[]} */
  const fallbackSelections = [];
  context.getDashboardHistory = async () => ({ fixedPeriods: { historyTransportAvailable: true } });
  context.fixedPeriodRangesApi.fixedPeriodSnapshotFromDevices = (selection, devices) => {
    fallbackSelections.push(selection);
    return { status: 'ready', period: devices[0] };
  };
  context.repaintDockSurfaces();
  await new Promise(setImmediate);
  assert.deepEqual(fallbackSelections, ['week']);
  assert.equal(context.dockPeriods.yesterday.totalTokens, 100);
  assert.equal(context.dockPeriods.week.totalTokens, 10);
});

test('a late synchronized range cannot replace a newer revision with History off', async () => {
  const { context } = fixture();
  context.mode = 'sync';
  context.settings.historyEnabled = false;
  context.settings.edgeDockItems = [{ type: 'stat', metric: 'yesterday' }];
  context.getDashboardHistory = () => assert.fail('History is off');
  const previous = deferred();
  /** @type {string[]} */
  const calls = [];
  context.resolveSyncedPeriodForStats = async source => {
    assert.ok(source.fixedRangeRevisions);
    const revision = source.fixedRangeRevisions.here;
    calls.push(revision);
    return revision === 'old' ? previous.promise : { status: 'ready', period: { totalTokens: 200 } };
  };
  context.latestStats = { fixedRangeRevisions: { here: 'old' } };
  context.repaintDockSurfaces();
  context.repaintDockSurfaces();
  await new Promise(setImmediate);
  context.latestStats = { fixedRangeRevisions: { here: 'new' } };
  context.repaintDockSurfaces();
  await new Promise(setImmediate);
  assert.equal(context.dockPeriods.yesterday.totalTokens, 200);
  previous.resolve({ status: 'ready', period: { totalTokens: 100 } });
  await new Promise(setImmediate);
  assert.equal(context.dockPeriods.yesterday.totalTokens, 200);
  assert.deepEqual(calls, ['old', 'new']);
});

test('Edge Dock discards a previous Hub snapshot until the replacement source publishes', async () => {
  const { context } = fixture();
  context.mode = 'sync';
  context.settings.edgeDockItems = [{ type: 'stat', metric: 'yesterday' }];
  let currentSource = true;
  context.latestStatsMatchCurrentSource = () => currentSource;
  const previous = deferred();
  /** @type {[string,number][]} */
  const calls = [];
  context.resolveSyncedPeriodForStats = async (stats, generation) => {
    assert.ok(stats.fixedRangeRevisions);
    calls.push([stats.fixedRangeRevisions.here, generation]);
    return generation === 1 ? previous.promise : { status: 'ready', period: { totalTokens: 222 } };
  };
  context.latestStats = { fixedRangeRevisions: { here: 'old' } };
  context.repaintDockSurfaces();
  await new Promise(setImmediate);
  context.hubModeGeneration++;
  currentSource = false;
  context.repaintDockSurfaces();
  previous.resolve({ status: 'ready', period: { totalTokens: 111 } });
  await new Promise(setImmediate);
  assert.deepEqual({ ...context.dockPeriods }, {});
  assert.deepEqual(calls, [['old', 1]]);

  context.latestStats = { fixedRangeRevisions: { here: 'new' } };
  currentSource = true;
  context.repaintDockSurfaces();
  await new Promise(setImmediate);
  assert.deepEqual(calls, [['old', 1], ['new', 2]]);
  assert.equal(context.dockPeriods.yesterday.totalTokens, 222);
});

test('an exact period repaints while another waits and a failed range retries at the same revision', async () => {
  const { context } = fixture();
  context.mode = 'sync';
  context.settings.historyEnabled = false;
  context.settings.edgeDockItems = ['yesterday', 'week'].map(metric => ({ type: 'stat', metric }));
  context.latestStats = { fixedRangeRevisions: { here: 'rev' } };
  const week = deferred();
  /** @type {Timer[]} */
  const retries = [];
  let weekReads = 0;
  context.setTimeout = (callback, delay) => {
    if (delay === 5000) retries.push(callback);
    return { unref() {} };
  };
  context.clearTimeout = () => {};
  context.resolveSyncedPeriodForStats = async (_stats, _generation, selection, { onRangeReadMiss }) => {
    if (selection === 'yesterday') return { status: 'ready', period: { totalTokens: 7 } };
    if (++weekReads !== 1) return { status: 'ready', period: { totalTokens: 70 } };
    await week.promise;
    onRangeReadMiss();
    return { status: 'ready', detailsAvailable: true, period: { totalTokens: 0 } };
  };
  context.repaintDockSurfaces();
  await new Promise(setImmediate);
  assert.equal(context.dockPeriods.yesterday.totalTokens, 7);
  assert.equal(Object.hasOwn(context.dockPeriods, 'week'), false);
  week.resolve(null);
  await new Promise(setImmediate);
  assert.equal(retries.length, 1);
  retries[0]();
  await new Promise(setImmediate);
  assert.equal(weekReads, 2);
  assert.equal(context.dockPeriods.week.totalTokens, 70);
  assert.equal(retries.length, 1);
});

test('a later repaint retries exhausted History reads at the same revision after cooldown', async () => {
  const { context } = fixture();
  context.settings.edgeDockItems = [{ type: 'stat', metric: 'yesterday' }];
  const device = { deviceId: 'local', totalTokens: 42 };
  context.latestStats = { historyRevision: 'same', devices: [device] };
  let now = 0;
  context.Date = class extends Date { static now() { return now; } };
  context.clearTimeout = () => {};
  /** @type {Timer[]} */
  const retries = [];
  context.setTimeout = (callback, delay) => {
    if (delay === 5000) retries.push(callback);
    return { unref() {} };
  };
  let historyReads = 0;
  context.getDashboardHistory = async () => {
    if (++historyReads <= 3) return null;
    return { fixedPeriods: { historyTransportAvailable: true } };
  };
  const flush = () => new Promise(setImmediate);
  context.repaintDockSurfaces();
  await flush();
  for (let attempt = 0; attempt < 2; attempt++) {
    const retry = retries.shift();
    assert.ok(retry);
    retry();
    await flush();
  }
  assert.equal(historyReads, 3);
  assert.equal(context.dockPeriods.yesterday, undefined);

  context.repaintDockSurfaces();
  await flush();
  assert.equal(historyReads, 3);
  now += 30_000;
  context.repaintDockSurfaces();
  await flush();
  assert.equal(historyReads, 4);
  assert.equal(context.dockPeriods.yesterday, device);
});

test('a delayed derived-period repaint retains the manually refreshed snapshot until a stats push replaces it', async () => {
  const { context, history } = fixture();
  const old = { historyRevision: '1', devices: [{ today: 'old' }] };
  const fresh = { historyRevision: '2', devices: [{ today: 'fresh' }] };
  context.latestStats = old;
  Object.assign(context, {
    deviceRuntimeHandle: null,
    mode: 'client',
    effectiveHubConfig: () => ({ url: 'https://hub.example' }),
    fetchFromHub: async () => ({ ok: true, json: async () => fresh }),
    hubModeRequestIsCurrent: () => true,
    setLatestHubStatsCache() {},
    composeLocalSyncSummary: identity,
    lastCollectedDevice: null
  });
  context.settings.hubMode = 'client';
  context.settings.edgeDockItems = [{ type: 'stat', metric: 'week' }];
  await context.refreshStatsFromEdgeDock();
  assert.equal(context.dockStats, fresh);
  history.resolve({ fixedPeriods: { historyTransportAvailable: true } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.dockStats, fresh, 'history completion must not repaint the old push snapshot');
  assert.equal(context.dockPeriods.week, fresh.devices[0]);
  assert.equal(context.latestStats, old, 'manual reads must not change the shared push snapshot');
  const pushed = { historyRevision: '3', devices: [{ today: 'pushed' }] };
  context.sendPush({ event: 'stats', data: { stats: pushed } });
  await new Promise((resolve) => setImmediate(resolve));
  context.repaintDockSurfaces();
  assert.equal(context.dockStats, pushed, 'a new push must replace the manually refreshed source');
  assert.equal(context.dockPeriods.week, pushed.devices[0]);
});

test('dock re-projections keep manual stats through settings updates but never across a mode generation', async () => {
  const { context, usage, limits } = fixture();
  const old = { updatedAt: 'old' };
  context.latestStats = old;
  usage.resolve(true);
  await context.refreshStatsFromEdgeDock();
  const fresh = context.localStats;
  const syncSource = main.slice(main.indexOf('function syncDockSurfaces('), main.indexOf('function refreshLimitStatsPresentation('));
  Object.assign(context, {
    screenUiSuspended: false,
    canUseEdgeDock: () => true,
    syncNotch() {},
    ensureEdgeDockController: () => context.edgeDockController,
    edgeDockAppearance: () => ({})
  });
  vm.runInNewContext(syncSource, context);
  context.syncDockSurfaces({});
  assert.equal(context.dockStats, fresh, 'settings must re-project the manual snapshot');
  context.hubModeGeneration += 1;
  context.repaintDockSurfaces();
  assert.equal(context.dockStats, old, 'a different mode must not reuse the manual snapshot');
  limits.resolve();
});

test('forecast completion and session expiry re-project the manually refreshed dock source', async t => {
  const { context, usage, limits } = fixture();
  const forecast = deferred();
  context.latestStats = { updatedAt: 'old' };
  context.settings.codexResetForecastEnabled = true;
  context.codexResetForecastClient = { getForecast: () => forecast.promise };
  usage.resolve(true);
  await context.refreshStatsFromEdgeDock();
  forecast.resolve({ status: 'ready' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.dockStats, context.localStats, 'forecast completion must retain the manual snapshot');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const { createDockSessionExpiry } = require('../../src/electron/edgeDock/sessionExpiry.mts');
  const expiry = createDockSessionExpiry(context.repaintDockSurfaces);
  context.dockStats = null;
  expiry.schedule(Date.now(), { dock: [{ metric: 'sessions', runningExpiresAt: Date.now() + 1000 }] });
  t.mock.timers.tick(1050);
  assert.equal(context.dockStats, context.localStats, 'session expiry must retain the manual snapshot');
  limits.resolve();
});

test('App manual-button IPC uses the shared entry; other stats reads retain their options', () => {
  assert.match(main, /const manual = options\?\.force === true && options\?\.feedback === true && options\.forceHistory !== true;[\s\S]*?await \(manual\s+\? refreshManualStats\(\)\s+: fetchStats\(\{\s+\.\.\.options,\s+onStreamCacheHit:[\s\S]*?\}\s*\)/);
});

/** @param {DockScope} context */
function registerStatsGet(context) {
  /** @type {StatsHandler} */
  let handler = () => assert.fail('stats:get not registered');
  context.ipcMain = { handle: (_name, fn) => { handler = fn; } };
  const start = main.indexOf("  ipcMain.handle('stats:get',");
  vm.runInNewContext(main.slice(start, main.indexOf("  ipcMain.handle('devices:delete',", start)), context);
  return handler;
}

for (const first of ['App', 'native']) test(`${first} manual refresh starts one shared plugin refresh without waiting for quota`, async () => {
  const { context, usage, limits } = fixture();
  const quota = deferred();
  /** @type {string[]} */
  const logs = [];
  let pluginCalls = 0;
  context.pluginRuntime = { refreshLimits: () => { pluginCalls++; return quota.promise; }, manager: { surfaceCatalog: () => [] }, publishStats() {} };
  context.console.log = message => logs.push(message);
  context.statsPushSource = null; context.latestStats = null;
  const handler = registerStatsGet(context);
  const app = () => handler({}, { force: true, feedback: true });
  const native = () => context.refreshStatsFromEdgeDock();
  const pending = [first === 'App' ? app() : native()];
  assert.equal(pluginCalls, 1, 'the initiating entry point refreshes plugin quotas');
  pending.push(first === 'App' ? native() : app());
  assert.equal(pluginCalls, 1, 'both actual entry points join one plugin refresh');
  usage.resolve(true); await Promise.all(pending);
  quota.reject(Error('synthetic quota failure')); await new Promise(setImmediate);
  assert.ok(logs.some(message => message.includes('[plugins] Limits refresh failed: synthetic quota failure')));
  context.pluginRuntime.refreshLimits = async () => { pluginCalls++; };
  await native(); assert.equal(pluginCalls, 2, 'a later manual action can retry');
  limits.resolve();
});

// The IPC reply is a projection. Check which original record its stamp addresses.
/** @param {ReturnType<typeof fixture>["context"]} context @param {Published} reply */
function publishedRecord(context, reply) {
  return context.rendererSnapshots.get(reply.snapshot.id, reply.snapshot.source);
}

function clientFixture() {
  const fixtureResult = fixture();
  const { context } = fixtureResult;
  const response = deferred();
  Object.assign(context, {
    deviceRuntimeHandle: null,
    mode: 'client',
    effectiveHubConfig: () => ({ url: 'https://hub.example' }),
    fetchFromHub: async () => ({ ok: true, json: () => response.promise }),
    hubModeRequestIsCurrent: () => true,
    setLatestHubStatsCache() {},
    composeLocalSyncSummary: identity,
    lastCollectedDevice: null
  });
  context.settings.hubMode = 'client';
  const old = { updatedAt: 'old' };
  context.latestStats = old;
  context.dockStats = old;
  return { ...fixtureResult, response, old };
}

test('a concurrent cached IPC publication cannot suppress a fresh Hub response', async () => {
  const { context, response } = clientFixture();
  const cached = { updatedAt: 'cached' };
  const fresh = { updatedAt: 'fresh' };
  /** @type {[Stats, boolean][]} */
  const notifications = [];
  Object.assign(context, {
    streamConnected: true,
    statsPushSource: null,

    currentHubStatsCache: () => cached,
    latestHubStatsReceivedAt: new Date().toISOString(),
    HUB_STREAM_CACHE_FRESH_MS: 60_000,
    getSyncContentRuntime: () => ({ notifyStats: (/** @type {Stats} */ stats, /** @type {{cached?: boolean}} */ options) => notifications.push([stats, Boolean(options.cached)]) }),
  });
  const handler = registerStatsGet(context);
  const pending = handler({}, {});
  assert.equal(publishedRecord(context, await handler({}, { streamCache: true })), cached);
  response.resolve(fresh);
  assert.equal(publishedRecord(context, await pending), fresh);
  assert.deepEqual(notifications, [[cached, true], [fresh, false]]);
});

for (const coldStart of [false, true]) test(`a pending Hub fallback cannot replace an accepted manual snapshot or cache (${coldStart ? 'cold start' : 'published'})`, async () => {
  const { context, response, old } = clientFixture();
  const manual = { updatedAt: 'manual' };
  const reset = { updatedAt: 'reset' };
  /** @type {Stats | undefined} */
  let cached;
  Object.assign(context, {
    latestStats: coldStart ? null : old,
    latestStatsMatchCurrentSource: () => Boolean(context.latestStats),
    statsPushSource: null,
    currentHubStatsCache: () => cached,
    setLatestHubStatsCache: (/** @type {Stats} */ stats) => { cached = stats; },
  });
  const handler = registerStatsGet(context);
  const pending = handler({}, {});
  context.fetchFromHub = async () => ({ ok: true, json: async () => manual });
  assert.equal((await context.refreshStatsFromEdgeDock()).ok, true);
  assert.equal(context.dockStats, manual);
  response.resolve({ updatedAt: 'stale' });
  assert.equal(publishedRecord(context, await pending), coldStart ? manual : old, 'a superseded fallback returns a current snapshot');
  assert.equal(context.dockStats, manual, 'the late fallback does not reach the dock or rate observer');
  assert.equal(cached, manual, 'the late response does not overwrite the newer Hub cache');

  context.fetchFromHub = async () => ({ ok: true, json: async () => reset });
  assert.equal(publishedRecord(context, await handler({}, {})), reset, 'a read started after the manual refresh can publish a reset');
  assert.equal(context.dockStats, reset);
  assert.equal(cached, reset);
});

test('App-only Client refresh updates the dock and replaces its previous manual snapshot', async () => {
  const { context, response, old } = clientFixture();
  const fresh = { updatedAt: 'fresh' };
  const request = context.refreshManualStats();
  response.resolve(fresh);
  assert.equal(await request, fresh);
  assert.equal(context.dockStats, fresh);
  assert.equal(context.latestStats, old);
  const newer = { updatedAt: 'newer' };
  context.fetchFromHub = async () => ({ ok: true, json: async () => newer });
  assert.equal(await context.refreshManualStats(), newer);
  context.repaintDockSurfaces();
  assert.equal(context.dockStats, newer);
});

for (const entry of ['App', 'Edge Dock']) {
  test(`${entry} pending manual read cannot overwrite a stats push that arrives before it completes`, async () => {
    const { context, response } = clientFixture();
    const pushed = { historyRevision: '3', devices: [{ today: 'pushed' }] };
    const freshRead = { historyRevision: '2', devices: [{ today: 'read' }] };
    const request = entry === 'App' ? context.refreshManualStats() : context.refreshStatsFromEdgeDock();
    context.sendPush({ event: 'stats', data: { stats: pushed } });
    assert.equal(context.dockStats, pushed);
    response.resolve(freshRead);
    await request;
    assert.equal(context.dockStats, pushed, 'late manual completion must not repaint over the push');
    context.repaintDockSurfaces();
    assert.equal(context.dockStats, pushed, 'late manual completion must not retain an override');
  });
}

test('runtime replacement without a mode change invalidates the dock manual source and pending completion', async () => {
  const { context, usage, limits } = fixture();
  const old = { updatedAt: 'pushed' };
  context.latestStats = old;
  usage.resolve(true);
  await context.refreshManualStats();
  assert.equal(context.dockStats, context.localStats);
  const nextUsage = deferred();
  assert.ok(context.deviceRuntimeHandle);
  context.deviceRuntimeHandle.tick = () => nextUsage.promise;
  const pending = context.refreshManualStats();
  context.deviceRuntimeHandle = null;
  context.repaintDockSurfaces();
  assert.equal(context.dockStats, old);
  nextUsage.resolve(true);
  await pending;
  assert.equal(context.dockStats, old);
  limits.resolve();
});

test('Settings gets completed local quotas before Host, iCloud, or cold Client stats', () => {
  const { accountStatus } = require('../../src/electron/renderer/limits/accountSlotsPanel');
  const accountIdentityApi = require('../../src/electron/renderer/accountIdentity');
  const { projectDesktopPlanLabels, rendererStats } = require('../../src/electron/statsPublisher');
  const app = fs.readFileSync(require.resolve('../../src/electron/renderer/app.js'), 'utf8');
  const scope = { provider: 'antigravity', account: null };
  const { cliDeviceKey } = require('../../src/shared/providers/antigravity/cliDeviceKey');
  const reading = { provider: 'antigravity', status: 'ok', source: 'cli', accountKey: 'google-a', accountEmail: 'a@example.test' };
  const presented = { ...reading, planLabel: 'Google AI Pro' };
  const muse = { provider: 'muse', source: 'web', status: 'ok', planLabel: 'Muse Power' };
  const result = { updatedAt: '2026-11-19T10:01:00.000Z', providers: [reading, muse] };
  const oldLimits = { updatedAt: result.updatedAt, providers: [] };

  for (const hubMode of ['host', 'icloud', 'client']) {
    /** @type {string[]} */
    const trace = [];
    const publishedLimits = hubMode === 'icloud' ? { providers: [] } : oldLimits;
    const previousStats = hubMode === 'client' ? null : { devices: [{ deviceId: 'here', limits: publishedLimits }] };
    const state = { settings: { deviceId: 'here' }, stats: previousStats };
    const renderer = vm.createContext({
      state, accountIdentityApi, settingsLocalLimits: null, limitProbes: [],
      localDeviceLimitsProviders: () => accountIdentityApi.localDeviceLimitsProviders(state.stats, 'here'),
      isSettingsSurfaceVisible: () => true, preserveSettingsPanelScroll: (/** @type {Timer} */ paint) => paint(),
      limitWindowsView: { syncLimitRefreshButtons() {} },
      accountSlotPanels: new Map(), automaticAccountPanels: new Map(), legacyAccountOwners: {
        antigravity: { refreshReadings() {
          trace.push(accountStatus({ enabled: true }, renderer.localProviderStatuses('antigravity')[0],
            true, renderer.limitProbes.some((/** @type {{provider: string}} */ probe) => probe.provider === 'antigravity')));
        } }
      }
    });
    vm.runInContext(app.slice(app.indexOf('function settingsLocalDeviceLimitsProviders('), app.indexOf('function renderWorkbuddyStatus(')), renderer);
    vm.runInContext(app.slice(app.indexOf('function setLimitProbes('), app.indexOf('let limitProbesPushed')), renderer);
    /** @type {Timer[]} */
    const microtasks = [];
    const mainContext = vm.createContext({
      settings: { deviceId: 'here', hubMode, limitAccountPresentation: {
        antigravity: { planLabels: { [cliDeviceKey('here')]: 'Legacy', [reading.accountKey]: 'Google AI Pro' } }
      } }, edgeDockController: null,
      projectDesktopPlanLabels,
      mainWindow: { isDestroyed: () => false, webContents: {
        /** @param {string} _channel @param {{probes: object[], local: object}} data */
        send(_channel, { probes, local }) { renderer.setLimitProbes(probes, local); }
      } },
      queueMicrotask: (/** @type {Timer} */ callback) => microtasks.push(callback)
    });
    vm.runInContext(main.slice(main.indexOf('let limitProbes = [];'), main.indexOf('let copilotLoginController')), mainContext);
    mainContext.publishLimitProbes([scope]);
    mainContext.updateSettingsLocalLimits(result);
    mainContext.publishLimitProbes([]);
    const task = microtasks.shift();
    assert.ok(task);
    task();
    assert.deepEqual(trace, ['checking', 'connected'], hubMode);
    assert.deepEqual(renderer.localProviderStatuses('antigravity'), [presented], hubMode);
    assert.equal(renderer.localProviderStatuses('muse')[0].planLabel, 'Power', hubMode);
    assert.equal(state.stats, previousStats, 'the usage/sync snapshot has not arrived');

    state.stats = rendererStats({ devices: [{ deviceId: 'here', limits: { ...result, providers: [{ ...presented, stale: true }, muse] } }] });
    assert.equal(renderer.localProviderStatuses('antigravity')[0].stale, true, 'return to published presentation once it catches up');
    mainContext.clearSettingsLimitState();
    state.stats = previousStats;
    mainContext.publishLimitProbes([scope]);
    mainContext.updateSettingsLocalLimits({ ...result, providers: [] });
    mainContext.publishLimitProbes([]);
    const nextTask = microtasks.shift();
    assert.ok(nextTask);
    nextTask();
    assert.deepEqual(trace.slice(-2), ['checking', 'unavailable'], 'a finished check with no reading remains unavailable');
  }
});

for (const entry of ['App', 'Edge Dock']) {
  test(`${entry} Client refresh adopts fresh Hub stats after its pending local publication batch`, async () => {
    const { context, response } = clientFixture();
    /** @type {Timer[]} */
    const timers = [];
    Object.assign(context, {
      mode: 'sync',
      latestHubStats: { remote: 'old' },
      lastCollectedDevice: { local: 'fresh' },
      composeLocalSyncSummary: (/** @type {Stats} */ hub, /** @type {Stats} */ local) => ({ ...hub, ...local }),
      setLatestHubStatsCache: (/** @type {Stats} */ stats) => { context.latestHubStats = stats; },
      updateDiscordRpcDisplay() {},
      /** @param {{windowMs: number, publish: (stats: object) => void}} options */
      createStatsPublicationBatcher: (options) => createStatsPublicationBatcher({
        ...options,
        setTimeout: (/** @type {Timer} */ callback) => { timers.push(callback); return timers.length; },
        clearTimeout() {}
      })
    });
    const batchSource = main.slice(main.indexOf('const SYNC_STATS_PUBLISH_WINDOW_MS ='), main.indexOf('function startSyncCollector('));
    vm.runInNewContext(batchSource, context);
    const request = entry === 'App' ? context.refreshManualStats() : context.refreshStatsFromEdgeDock();
    context.requestSyncDisplayStats({ reason: 'local', generation: context.hubModeGeneration });
    assert.equal(timers.length, 1);
    timers[0]();
    assert.equal(context.dockStats?.remote, 'old');
    assert.equal(context.dockStats?.local, 'fresh');
    response.resolve({ remote: 'fresh' });
    await request;
    assert.equal(context.dockStats?.remote, 'fresh');
    assert.equal(context.dockStats?.local, 'fresh');
    context.repaintDockSurfaces();
    assert.equal(context.dockStats?.remote, 'fresh');
  });
}


test('a push shares session work across surfaces and drops it before the next expiry repaint', t => {
  const { context } = fixture();
  const rows = require('../../src/electron/renderer/sessionRows');
  const { buildNotchData } = require('../../src/electron/notch/data');
  const { createEdgeDockCellBuilder } = require('../../src/electron/renderer/edgeDock/presentation');
  const group = t.mock.method(rows, 'groupSessionRows');
  const project = t.mock.fn(stats => stats);
  let now = Date.parse('2026-12-14T03:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const session = { sessionId: 'a', client: 'claude', totalTokens: 10, lastUsedAt: new Date(now - 599000).toISOString() };
  const stats = { periods: { today: { sessions: { 'claude:a': session } } } };
  const items = [{ type: 'stat', metric: 'sessions', runningOnly: true }];
  /** @type {number[]} */
  const side = [];
  /** @type {number[]} */
  const top = [];
  let running = true;
  context.settings.edgeDockItems = items;
  assert.ok(context.edgeDockController);
  Object.assign(context.edgeDockController, {
    isRunning: () => running,
    setCells: (/** @type {Cell[]} */ cells) => side.push(cells[0].sessions.length)
  });
  Object.assign(context, {
    Date, createEdgeDockCellBuilder, desktopQuotaStats: project,
    notchPanelItems: require('../../src/electron/notch/panel').notchPanelItems,
    notchController: { isRunning: () => running, setData(/** @type {{cells: Cell[]}} */ data) {
      const cell = data.cells.find(c => c.metric === 'sessions');
      assert.ok(cell);
      top.push(cell.sessions.length);
    } },
    notchHistory: { read: () => null },
    /** @param {Stats} input @param {Cell[]} cells @param {(options: object) => Cell[]} buildCells */
    notchDataFor: (input, cells, buildCells) => buildNotchData(input, cells, context.settings, { buildCells })
  });
  vm.runInNewContext(main.slice(main.indexOf('function pushNotchCells('), main.indexOf('function ensureEdgeDockController(')), context);
  context.updateEdgeDockCells(stats);
  assert.equal(group.mock.callCount(), 1);
  assert.equal(project.mock.callCount(), 1);
  now += 2000;
  context.updateEdgeDockCells(stats);
  assert.deepEqual(side, [1, 0], 'running-only dock expires the entry');
  assert.deepEqual(top, [1, 1], 'Notch keeps the recent entry');
  running = false;
  context.updateEdgeDockCells(stats);
  assert.equal(group.mock.callCount(), 2);
  assert.equal(project.mock.callCount(), 2);
});

test('manual App refresh feeds an independently enabled Notch through the same snapshot source', async () => {
  const { context, usage, limits } = fixture();
  context.edgeDockController = null;
  context.notchController = { isRunning: () => true };
  let topStats;
  context.pushNotchCells = ({ stats }) => { topStats = stats; };
  const refreshed = context.refreshManualStats();
  usage.resolve(true);
  await refreshed;
  assert.equal(topStats, context.localStats);
  limits.resolve();
});

test('generic settings/account refresh waits for new limits without dispatching usage', async () => {
  const { context, limits, calls } = fixture();
  let completed = false;
  const request = context.fetchStats({ force: true }).then((stats) => { completed = true; return stats; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(completed, false, 'do not return the previous limits snapshot');
  assert.equal(JSON.stringify(calls), JSON.stringify([['limits', { all: true }, 'manual']]));
  context.localStats = { limits: 'fresh' };
  limits.resolve();
  assert.equal(await request, context.localStats);
});

for (const historyEnabled of [true, false]) test(`manual refresh reconciles older-only usage with History ${historyEnabled ? 'on' : 'off'}`, async (t) => {
  // Freeze the calendar (timers stay real): crossing local midnight between the
  // startup scan and the manual refresh legitimately promotes it to a full scan.
  t.mock.timers.enable({ apis: ['Date'], now: new Date().setHours(12, 0, 0, 0) });
  const { startCollector, localTodayKey } = require('../../src/shared/collector');
  const { context } = fixture();
  /** @type {string[][]} */
  const calls = [];
  let imported = false;
  /** @type {((flags: string[]) => Promise<void>) | undefined} */
  let reportGate;
  /** @type {(() => Promise<void>) | undefined} */
  let graphGate;
  /** @type {string[]} */
  const graphs = [];
  const runtime = startCollector({
    clients: 'claude', allTimeSince: '2024-01-01', deviceId: 'manual-history-test',
    intervalMs: 3600000, watchEnabled: false, wslScanEnabled: false,
    historyEnabled, historyIntervalMs: 3600000,
    dailyHistoryArchiveEnabled: false, anchorPersistenceEnabled: false,
    sessionUsageArchiveEnabled: false, sessionActivityPolling: false,
    codexLocalUsageEnabled: false, projectsEnabled: false, limitsEnabled: false,
    /** @param {{flags: string[]}} options */
    runTokscale: async ({ flags }) => {
      calls.push(flags);
      await reportGate?.(flags);
      const input = flags.includes('--today') ? 10 : imported ? 150 : 100;
      return { entries: [{ client: 'claude', sessionId: 's1', model: 'test', input, output: 0, cost: 0 }] };
    },
    /** @param {{day?: string}} options */
    runGraph: async ({ day }) => {
      graphs.push(day || 'full');
      await graphGate?.();
      return { contributions: [{ date: localTodayKey(new Date(Date.now() - 86400000)), clients: [
        { client: 'claude', modelId: 'test', tokens: { input: imported ? 140 : 90 }, cost: 0 }
      ] }] };
    },
    /** @param {Usage} summary */
    onUpdate: (summary) => { context.localStats = summary; }
  });
  try {
    await runtime.whenIdle();
    assert.ok('month' in context.localStats);
    assert.equal(context.localStats.month.totalTokens, 100);
    imported = true;
    context.settings.historyEnabled = historyEnabled;
    context.deviceRuntimeHandle = {
      refreshLimits: async () => {}, tick: (...args) => runtime.tick(...args),
      getDiagnostics: () => ({ usage: runtime.getDiagnostics() })
    };
    calls.length = 0;
    const recent = await context.refreshManualStats();
    assert.ok('month' in recent);
    assert.equal(recent.month.totalTokens, 100);
    assert.equal(recent.allTime.totalTokens, 100);
    assert.equal(recent.history?.daily[0].tokens, historyEnabled ? 90 : undefined);
    assert.deepEqual(calls, [['--today']]);
    assert.deepEqual(graphs, historyEnabled ? ['full', localTodayKey()] : []);
    calls.length = 0;
    assert.equal(await context.scanFullUsage(), 'done');
    const stats = context.localStats;
    assert.equal(stats.today.totalTokens, 10);
    assert.equal(stats.month.totalTokens, 150);
    assert.equal(stats.allTime.totalTokens, 150);
    assert.equal(stats.history?.daily[0].tokens, historyEnabled ? 140 : undefined);
    assert.equal(JSON.stringify(calls), JSON.stringify([['--today'], ['--month'], ['--since', '2024-01-01']]));
    assert.deepEqual(graphs, historyEnabled ? ['full', localTodayKey(), 'full'] : []);

    for (const firstFailed of historyEnabled ? [false, true] : []) {
      const entered = deferred();
      const release = deferred();
      let pass = 0;
      graphGate = async () => {
        if (++pass === 1) {
          entered.resolve();
          await release.promise;
          if (firstFailed) throw new Error('first graph failed');
        } else if (!firstFailed) {
          throw new Error('second graph failed');
        }
      };
      const scan = context.scanFullUsage();
      await entered.promise;
      const queued = runtime.tick('manual', { forceHistory: true });
      release.resolve();
      assert.equal(await scan, firstFailed ? 'historyFailed' : 'done');
      assert.equal(await queued, true);
      assert.equal(pass, 2);
      assert.equal(Boolean(runtime.getDiagnostics().lastHistoryFailureCode), !firstFailed);
    }
    graphGate = undefined;

    for (const first of ['full', 'today']) {
      const entered = deferred();
      const release = deferred();
      reportGate = async (flags) => {
        if (calls.length === 1) {
          entered.resolve();
          await release.promise;
        }
        if (flags.includes('--month')) throw new Error('full usage scan failed');
      };
      calls.length = 0;
      const background = runtime.tick('watch', { todayOnly: true });
      await entered.promise;
      const todayFirst = first === 'today' ? context.refreshManualStats() : null;
      const scan = context.scanFullUsage();
      const ordinary = todayFirst || context.refreshManualStats();
      release.resolve();
      assert.equal(await scan, 'failed');
      await ordinary;
      assert.equal(await background, true);
      assert.deepEqual(calls, [['--today'], ['--today'], ['--month'], ['--today']], first);
    }
  } finally {
    await runtime.stop();
  }
});

test('Settings full scan works with the tray and History disabled', async () => {
  const { context, usage, limits, calls } = fixture();
  Object.assign(context.settings, { showTrayIcon: false, historyEnabled: false });
  const request = context.scanFullUsage();
  assert.equal(JSON.stringify(calls), JSON.stringify([
    ['limits', { all: true }, 'manual'],
    ['usage', 'manual', { forceHistory: true, reportHistoryOutcome: true, forceSelfSync: true }]
  ]));
  usage.resolve({ ok: true, historyFailed: false });
  limits.resolve();
  assert.equal(await request, 'done');
});

test('full scan reports unavailable collection and a rejected tick', async () => {
  const { context, usage, limits, calls } = fixture();
  context.ownsUsageRuntime = () => false;
  assert.equal(await context.scanFullUsage(), 'unavailable');
  assert.equal(calls.length, 0);

  context.ownsUsageRuntime = () => true;
  const request = context.scanFullUsage();
  usage.resolve(false);
  limits.resolve();
  assert.equal(await request, 'failed');
});


test('full scan reports local History failure without reading an offline Hub', async () => {
  const { context, usage, limits } = fixture();
  context.mode = 'client';
  context.settings.hubMode = 'client';
  context.fetchFromHub = () => assert.fail('Settings scan must not fetch remote stats');
  const request = context.scanFullUsage();
  usage.resolve({ ok: true, historyFailed: true });
  limits.resolve();
  assert.equal(await request, 'historyFailed');
});

test('an ordinary refresh requested during a full scan uses its own Today tick', async () => {
  const { context, limits } = fixture();
  const full = deferred();
  const ordinary = deferred();
  /** @type {TickOptions[]} */
  const options = [];
  assert.ok(context.deviceRuntimeHandle);
  context.deviceRuntimeHandle.tick = (_reason, value) => {
    options.push(value);
    return value.forceHistory ? full.promise : ordinary.promise;
  };
  const fullScan = context.scanFullUsage();
  const refresh = context.refreshManualStats();
  assert.equal(options.length, 2);
  assert.equal(options[1].todayOnly, true);
  full.resolve(false);
  ordinary.resolve(true);
  limits.resolve();
  assert.equal(await fullScan, 'failed');
  assert.equal(await refresh, context.localStats);
});

for (const source of ['host', 'client']) {
  for (const failed of [false, true]) {
    test(`a late ${source} ${failed ? 'failure' : 'snapshot'} follows the final switch without forcing another scan`, async () => {
      const { context } = fixture();
      const reply = deferred();
      context.mode = 'sync';
      context.settings.hubMode = source;
      context.embeddedHub = { hub: { getStats: () => reply.promise } };
      context.effectiveHubConfig = () => ({ url: 'https://hub.invalid' });
      context.fetchFromHub = () => reply.promise;
      context.AbortSignal = AbortSignal;
      context.hubModeRequestIsCurrent = generation => generation === context.hubModeGeneration;
      let scans = 0;
      context.runManualDeviceRefresh = async () => { scans++; return true; };
      const read = context.fetchStats({ force: true, forceUsage: true });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(scans, 1);
      context.hubModeGeneration++;
      const first = deferred();
      const last = deferred();
      context.sourceLifecycle.pending = first.promise;
      if (failed) reply.reject(new Error('disconnected'));
      else reply.resolve({ ok: true, json: async () => ({ old: true }) });
      await new Promise(resolve => setImmediate(resolve));
      context.sourceLifecycle.pending = last.promise;
      first.resolve();
      await new Promise(resolve => setImmediate(resolve));
      context.settings.hubMode = 'local';
      context.mode = 'local';
      context.sourceLifecycle.pending = null;
      last.resolve();
      assert.equal(await read, context.localStats);
      assert.equal(scans, 1);
    });
  }
}

test('an active Host read error reaches the caller', async () => {
  const { context } = fixture();
  context.mode = 'sync';
  context.settings.hubMode = 'host';
  context.embeddedHub = { hub: { async getStats() { throw new Error('Host unavailable'); } } };
  context.hubModeRequestIsCurrent = () => true;
  await assert.rejects(context.fetchStats(), /Host unavailable/);
});

for (const overtaken of [false, true]) {
  test(`Dock refresh binds to the selected runtime after a switch (newer push: ${overtaken})`, async () => {
    const { context, usage, limits, calls } = fixture();
    const switchDone = deferred();
    const nextRuntime = context.deviceRuntimeHandle;
    context.deviceRuntimeHandle = null;
    context.sourceLifecycle.pending = switchDone.promise;
    const dock = context.refreshStatsFromEdgeDock();
    const app = context.refreshManualStats();
    assert.equal(calls.length, 0);
    context.deviceRuntimeHandle = nextRuntime;
    context.sourceLifecycle.pending = null;
    switchDone.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.filter(([kind]) => kind === 'usage').length, 1);
    if (overtaken) context.statsPushRevision++;
    usage.resolve(true);
    limits.resolve();
    assert.equal((await dock).ok, true);
    assert.equal(await app, context.localStats);
    assert.equal(context.dockStats, overtaken ? undefined : context.localStats);
  });
}
