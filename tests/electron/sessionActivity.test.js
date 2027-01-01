// @ts-check
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const projection = require('../../src/shared/sessionActivityProjection');
const titles = require('../../src/electron/sessionTitleDisplay');
const publisher = require('../../src/electron/statsPublisher');
const syncDisplay = require('../../src/electron/syncDisplayStats');
const { mergedLocalAllTimeSessions } = require('../../src/shared/localSessions');
const codexSideChats = {
  ...require('../../src/electron/codexSideChats'),
  codexSideChatCatalogs: new WeakMap(),
  desktopCodexSideChatParents: () => new Map(),
  codexSideChatOptions: () => ({ deviceId: 'local' })
};

/** @typedef {{client: string, sessionId: string, title?: string, totalTokens?: number, liveActivity?: {state: string}, sourceDevice?: {deviceId: string, ambiguous?: boolean}}} Session */
/** @typedef {Record<string, Session>} Sessions */
/** @typedef {{id: number, source: string}} Snapshot */
/** @typedef {{periods: {allTime: {sessions?: Sessions}}, nativeSessions?: {today: Sessions}, snapshot: Snapshot}} Detail */
/** @typedef {{deviceId: string, updatedAt: string, today: object, month: {sessions: Sessions}, allTime: object, nativeRanges?: {week: object}}} Device */
/** @typedef {{devices: {deviceId: string}[], hub?: string, periods: {month: {totalTokens: number}}, fixedRangeRevisions?: Record<string,string>, localFixedRangeRevision?: string}} Stats */
/** @typedef {Stats & {snapshot: Snapshot}} Published */
/** @typedef {(event: null, options: object) => Promise<Published>} GetStats */
/** @typedef {{ok: true, json: () => Promise<Stats>}} Reply */

/** @template T @param {T} stats */
function identity(stats) { return stats; }

/** @param {object} _stats @param {Sessions} sessions */
function projectModelAliasSessions(_stats, sessions) { return sessions; }

/** @param {Device[]} devices @param {number} [now] */
function aggregateStats(devices, now = Date.now()) {
  /** @type {{periods: object, devices: {deviceId: string}[]}} */
  const stats = require('../../src/shared/usage').aggregateDevices(devices, 600_000, now);
  assert.ok('month' in stats.periods);
  return /** @type {Stats} */ (stats);
}

function pendingRead() {
  /** @type {(reply: Reply) => void} */
  let release = () => assert.fail('missing resolver');
  /** @type {Promise<Reply>} */
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

test('host and iCloud activity snapshots retain the captured local history for TOTAL pulls', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const publishStart = source.indexOf('function publishLocalSessionActivity(');
  const publishEnd = source.indexOf('\n// Two options', publishStart);
  const pullStart = source.indexOf('function rendererAllTimeSessions(');
  const pullEnd = source.indexOf('\nlet codexPresentationPendingSince', pullStart);
  for (const mode of ['host', 'icloud']) {
    /** @type {Session} */
    const session = { client: 'claude', sessionId: 'past', totalTokens: 500, title: 'Past' };
    const local = { deviceId: 'local', allTime: { sessions: { 'claude:past': session } } };
    const previous = { periods: { today: { sessions: {} }, month: { sessions: {} }, allTime: { sessions: {} } } };
    const snapshots = new WeakMap(); snapshots.set(previous, { localDevice: local });
    const patch = { observations: [{ client: 'claude', sessionId: 'past',
      liveActivity: { state: 'waiting', observedAt: new Date().toISOString() } }],
      nativeSessions: { today: {}, month: {}, allTime: {} } };
    const globals = {
      settings: {}, latestStats: previous, latestStatsSource: { generation: 1, identity: mode },
      hubModeGeneration: 1, currentHubStatsIdentity: () => mode, localStats: previous, lastCollectedDevice: local, localDevice: local,
      ownsUsageRuntime: () => true, ...syncDisplay, ...projection, ...require('../../src/electron/sessionDeviceSources'),
      snapshotLocalDevices: snapshots, rendererSnapshots: publisher.createRendererSnapshots({ source: () => mode }),
      presentationCache: publisher.createStatsPresentationCache(), allTimeSessionsCache: publisher.createStatsPresentationCache(),
      mergedLocalAllTimeSessions, projectModelAliasSessions, ...codexSideChats,
      electronPresentationStats: identity, updateEdgeDockCells: () => {}, sendPush: () => {},
      withoutSessionTitles: titles.withoutSessionTitles, pluginRuntime: null, leaderboard: null
    };
    vm.runInNewContext(source.slice(publishStart, publishEnd) + '\n' + source.slice(pullStart, pullEnd), globals);
    const context = /** @type {typeof globals & {publishLocalSessionActivity(patch: object): void, rendererAllTimeSessions(stats: object): Sessions}} */ (globals);
    context.publishLocalSessionActivity(patch);
    const pulled = context.rendererAllTimeSessions(context.latestStats);
    assert.equal(pulled['claude:past']?.totalTokens, 500, mode);
    assert.equal(pulled['claude:past']?.liveActivity?.state, 'waiting', mode);
    assert.equal(pulled['claude:past']?.sourceDevice?.deviceId, 'local', mode);
    assert.equal(local.allTime.sessions['claude:past'].liveActivity, undefined, 'original accounting snapshot is immutable');
  }
});

test('a late TOTAL load reapplies title policy after restoring a previously visible native activity row', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  const displayStart = source.indexOf('let localSessionActivity = null;');
  const displayEnd = source.indexOf('\nfunction setRendererSettings(', displayStart);
  const loadStart = source.indexOf('const allTimeSessions = allTimeSessionsApi.');
  const loadEnd = source.indexOf('\nfunction handleWindowVisibilityChange', loadStart);
  const snapshot = { id: 1, source: 'local' };
  /** @type {{stats: Detail, settings: {sessionTitlesEnabled?: boolean}}} */
  const state = { stats: { snapshot, periods: { allTime: {} } }, settings: {} };
  /** @type {(sessions: Sessions) => void} */
  let finish = () => assert.fail('no load');
  const globals = { state, allTimeSessionsApi: require('../../src/electron/renderer/allTimeSessions'),
    allTimeSessionsNeeded: () => true, statsRenderScheduler: { request: () => {} }, console,
    window: { TokenMonitorSessionActivityProjection: projection, TokenMonitorSessionTitleDisplay: titles,
      tokenMonitor: { getAllTimeSessions: () => new Promise(resolve => { finish = resolve; }) } } };
  vm.runInNewContext(source.slice(displayStart, displayEnd) + '\n' + source.slice(loadStart, loadEnd)
    + '\nglobalThis.loader = allTimeSessions;', globals);
  const context = /** @type {typeof globals & {incoming: object, loader: {ensure(): void}}} */ (globals);
  context.incoming = { snapshot, patch: { observations: [],
    nativeSessions: { today: { zero: { client: 'claude', sessionId: 'zero', title: 'PRIVATE native title' } } } } };
  vm.runInNewContext('localSessionActivity = incoming;', context);
  context.loader.ensure();
  await Promise.resolve();
  state.settings.sessionTitlesEnabled = false;
  finish({ old: { client: 'claude', sessionId: 'old', title: 'PRIVATE history title', totalTokens: 500 } });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(state.stats.periods.allTime.sessions && state.stats.nativeSessions);
  assert.equal(state.stats.periods.allTime.sessions.old.title, undefined);
  assert.equal(state.stats.nativeSessions.today.zero.title, undefined);
  assert.equal(state.stats.periods.allTime.sessions.old.totalTokens, 500);
});

test('renderer activity survives late detail loads on the same accounting snapshot and respects title policy and source changes', (t) => {
  t.mock.method(Date, 'now', () => Date.parse('2026-10-09T00:01:00Z'));
  const source = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  const start = source.indexOf('let localSessionActivity = null;');
  const end = source.indexOf('\nfunction setRendererSettings(', start);
  const globals = { state: { settings: { sessionTitlesEnabled: false } }, window: {
    TokenMonitorSessionActivityProjection: projection, TokenMonitorSessionTitleDisplay: titles
  } };
  vm.runInNewContext(source.slice(start, end), globals);
  const context = /** @type {typeof globals & {incoming: object, sessionStatsForDisplay(stats: Detail): Detail, applyLocalSessionActivity(stats: Detail): Detail}} */ (globals);
  const native = { client: 'claude', sessionId: 'zero', title: 'PRIVATE', native: true };
  context.incoming = { snapshot: { id: 1, source: 'local' }, patch: { observations: [{ client: 'claude', sessionId: 'old',
    liveActivity: { state: 'waiting', observedAt: '2026-10-09T00:01:00Z' } }], nativeSessions: { today: { zero: native } } } };
  vm.runInNewContext('localSessionActivity = incoming;', context);
  /** @type {Detail} */
  const lateDetail = { snapshot: { id: 1, source: 'local' }, periods: { allTime: { sessions: {
    old: { client: 'claude', sessionId: 'old', title: 'PRIVATE', totalTokens: 500 }
  } } } };
  const shown = context.sessionStatsForDisplay(lateDetail);
  assert.ok(shown.periods.allTime.sessions && shown.nativeSessions && lateDetail.periods.allTime.sessions);
  assert.equal(require('../../src/shared/sessionLive').sessionWithActivity(shown.periods.allTime, 'old').liveActivity.state, 'waiting');
  assert.equal(shown.periods.allTime.sessions.old.title, undefined);
  assert.equal(shown.nativeSessions.today.zero.title, undefined);
  assert.equal(lateDetail.periods.allTime.sessions.old.liveActivity, undefined);
  for (const snapshot of [{ id: 2, source: 'local' }, { id: 1, source: 'new-hub' }]) {
    const next = { ...lateDetail, snapshot };
    assert.equal(context.applyLocalSessionActivity(next), next);
  }
});


/** @param {string} hubMode @param {Map<string, string>} [parents] */
function mainActivityHarness(hubMode, parents) {
  const source = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  /** @param {string} start @param {string} end */
  const body = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start) + start.length));
  const clock = Date.now();
  const row = { client: 'claude', sessionId: 'live', totalTokens: 100, costUsd: 1,
    lastUsedAt: new Date(clock - 5000).toISOString(), turnEnded: false,
    liveActivity: { state: 'running', observedAt: new Date(clock - 5000).toISOString() } };
  const period = () => ({ totalTokens: 100, costUsd: 1, sessions: { 'claude:live': row } });
  /** @type {Device} */
  const local = { deviceId: 'local', updatedAt: new Date(clock - 5000).toISOString(),
    today: period(), month: period(), allTime: period() };
  /** @returns {Stats} */
  const aggregate = () => aggregateStats([local], clock);
  /** @type {{data: {stats?: Published, snapshot?: Snapshot, patch?: object, reason?: string}}[]} */
  const pushes = [];
  /** @type {GetStats} */
  let get = () => assert.fail('stats:get not registered');
  const globals = {
    console, Date, AbortSignal, settings: { hubMode }, mode: 'sync', hubModeGeneration: 1,
    lastCollectedDevice: local, localDevice: null, localStats: null, latestStats: /** @type {Stats|null} */ (null), statsPushSource: null,
    statsPushRevision: 0, manualStatsRevision: 0, lastExportAt: 0, edgeDockManualStats: null, deviceRuntimeHandle: {},
    ...projection, ...syncDisplay, ...codexSideChats, ...require('../../src/electron/sessionDeviceSources'),
    ...require('../../src/electron/statsDelivery.mts'),
    fingerprintStats: require('../../src/shared/statsDelta').fingerprintStats,
    lastRendererStatsFingerprint: null,
    rendererSnapshots: publisher.createRendererSnapshots({
      source: () => globals.currentHubStatsIdentity(),
      detailsFor: () => parents && { parents, options: { deviceId: 'local' } }
    }),
    snapshotLocalDevices: new WeakMap(), presentationCache: publisher.createStatsPresentationCache(),
    embeddedHub: { hub: { getStats: aggregate } }, icloudRuntimeHandle: { getStats: aggregate },
    currentHubStatsCache: () => null, currentHubStatsIdentity: () => hubMode,
    effectiveHubConfig: () => ({ url: 'https://fixture.invalid' }),
    /** @returns {Promise<Reply>} */
    fetchFromHub: async () => ({ ok: true, json: async () => aggregate() }),
    sourceLifecycle: { pending: null }, setLatestHubStatsCache() {},
    getAccountPresentationSync: () => ({ notifyStats() {}, refresh: async () => {} }),
    getSyncContentRuntime: () => ({ notifyStats() {} }), electronPresentationStats: identity,
    getLimitsHistoryStore: () => ({ record() {} }), limitsHistoryController: null,
    migrateCodexAdditionalLimits() {}, scheduleMacWidgetSnapshot() {}, updateEdgeDockCells() {}, pluginRuntime: null, leaderboard: null,
    syncCodexPresentationActiveAccount() {}, updateTrayDisplay() {}, statsHistoryRevision: () => '',
    maybeAdoptSharedSubscriptionRevision() {}, withoutSessionTitles: titles.withoutSessionTitles,
    mainWindow: { isDestroyed: () => false, webContents: { send: (/** @type {string} */ _topic, /** @type {typeof pushes[number]} */ payload) => pushes.push(payload) } },
    mainWindowStatsPushWanted: () => true,
    dashboardWindow: null,
    ipcMain: { handle: (/** @type {string} */ channel, /** @type {GetStats} */ handler) => { if (channel === 'stats:get') get = handler; } }
  };
  vm.runInNewContext(body('function hubModeRequestIsCurrent(', '\nfunction currentHubStatsIdentity(')
    + body('function ownsUsageRuntime(', '\nasync function deleteDeviceFromHub(')
    + body('function injectLocalDeviceStatus(', '\nfunction macWidgetConfiguration(')
    + body('function publishLocalSessionActivity(', '\n// Two options')
    + body('function sendPush(', '\nfunction statsHistoryRevision(')
    + body('async function fetchStats(', '\nfunction managedPricingSidecarPath(')
    + body("  ipcMain.handle('stats:get',", "  ipcMain.handle('devices:delete',"), globals);
  const context = /** @type {typeof globals & {
   * sendPush(event: {event: 'stats', data: {stats: Stats}}): void,
   * publishLocalSessionActivity(patch: object): void, startSyncCollector(): void, latestHubStats: Stats|null
   * }} */ (globals);
  /** @param {string} state */
  const patch = state => ({ observations: [{ client: 'claude', sessionId: 'live',
    liveActivity: { state, observedAt: new Date(clock).toISOString() } }],
    nativeSessions: { today: {}, month: {}, allTime: {} } });
  /** @param {Stats} stats */
  const state = stats => require('../../src/shared/sessionLive').sessionWithActivity(stats.periods.month, 'claude:live').liveActivity.state;
  function latest() {
    assert.ok(context.latestStats);
    return context.latestStats;
  }
  function pushedStats() {
    const stats = pushes.at(-1)?.data.stats;
    assert.ok(stats);
    return stats;
  }
  return { context, get, aggregate, pushes, patch, state, local, latest, pushedStats };
}

test('a native side chat uses the published catalog on the activity IPC lane', () => {
  const parent = '12345678-0000-4000-8000-000000000001';
  const child = '12345678-0000-4000-8000-000000000002';
  const f = mainActivityHarness('host', new Map([[child, parent]]));
  f.context.sendPush({ event: 'stats', data: { stats: f.aggregate() } });
  const first = f.pushedStats().snapshot;
  f.context.publishLocalSessionActivity({ observations: [], nativeSessions: { today: {
    'codex:child': { client: 'codex', sessionId: 'child', nativeSessionId: child, totalTokens: 0, tokenDataUnavailable: true }
  }, month: {}, allTime: {} } });
  const event = f.pushes.at(-1)?.data;
  assert.equal(event?.snapshot?.id, first.id);
  const patch = /** @type {{ nativeSessions: { today: Record<string, {sideChatParentId: string, totalTokens: number}> } }} */ (event?.patch);
  assert.equal(patch.nativeSessions.today['codex:child'].sideChatParentId, parent);
  assert.equal(patch.nativeSessions.today['codex:child'].totalTokens, 0);
});

test('stats reads adopt the published snapshot used by subsequent activity patches', async () => {
  for (const mode of ['host', 'icloud', 'client']) {
    const f = mainActivityHarness(mode);
    f.context.sendPush({ event: 'stats', data: { stats: f.aggregate() } });
    const first = f.pushedStats().snapshot;
    const pulled = await f.get(null, {});
    assert.notEqual(pulled.snapshot.id, first.id, mode);
    assert.equal(pulled.snapshot.id, f.pushedStats().snapshot.id, 'other consumers see the adopted read');
    f.context.publishLocalSessionActivity(f.patch('waiting'));
    const event = f.pushes.at(-1)?.data;
    assert.ok(event?.snapshot && event.patch);
    assert.equal(event.snapshot.id, pulled.snapshot.id, mode);
    assert.equal(f.state(projection.applyActivityPatch(pulled, event.patch)), 'waiting', mode);
    assert.equal(f.context.rendererSnapshots.get(pulled.snapshot.id), f.context.latestStats);
  }
});

test('iCloud stats use captured live ranges for this Mac while cloud publication is pending', () => {
  const f = mainActivityHarness('icloud');
  f.local.nativeRanges = { week: f.local.today };
  const stats = f.aggregate();
  stats.fixedRangeRevisions = { local: 'older', remote: 'published' };
  f.context.sendPush({ event: 'stats', data: { stats } });
  const captured = f.latest();
  assert.ok(captured.fixedRangeRevisions);
  assert.equal(captured.localFixedRangeRevision, JSON.stringify(['local', f.local.updatedAt]));
  assert.equal(captured.fixedRangeRevisions.remote, 'published');
  assert.equal(Object.hasOwn(captured.fixedRangeRevisions, 'local'), false);
  assert.equal(f.context.snapshotLocalDevices.get(captured).localDevice, f.local);

  f.context.lastCollectedDevice = { ...f.local, nativeRanges: undefined };
  f.context.sendPush({ event: 'stats', data: { stats: { ...f.aggregate(), fixedRangeRevisions: { local: 'older' } } } });
  assert.equal(f.latest().localFixedRangeRevision, undefined);
  const revisions = f.latest().fixedRangeRevisions;
  assert.ok(revisions);
  assert.equal(Object.hasOwn(revisions, 'local'), false);
});

test('full aggregates and reads preserve local waiting and unknown clears without changing accounting', async () => {
  for (const mode of ['host', 'icloud']) {
    const f = mainActivityHarness(mode);
    f.context.sendPush({ event: 'stats', data: { stats: f.aggregate() } });
    for (const state of ['waiting', 'unknown']) {
      f.context.publishLocalSessionActivity(f.patch(state));
      f.context.sendPush({ event: 'stats', data: { stats: f.aggregate() } });
      assert.equal(f.state(f.latest()), state, mode);
      assert.equal(f.state(await f.get(null, {})), state, mode);
      assert.equal(f.latest().periods.month.totalTokens, 100);
      assert.equal(f.local.month.sessions['claude:live'].liveActivity?.state, 'running', 'source record stays immutable');
    }
  }
});

test('a full push arriving during a stats read supersedes the old response', async () => {
  const f = mainActivityHarness('client');
  const read = pendingRead();
  f.context.fetchFromHub = () => read.promise;
  const pending = f.get(null, {});
  const newer = f.aggregate(); newer.periods.month.totalTokens = 200;
  f.context.sendPush({ event: 'stats', data: { stats: newer } });
  const current = f.context.latestStats;
  read.release({ ok: true, json: async () => f.aggregate() });
  const pulled = await pending;
  assert.equal(f.context.latestStats, current);
  assert.equal(pulled.periods.month.totalTokens, 200);
  assert.equal(pulled.snapshot.id, f.pushedStats().snapshot.id);
});

test('host and iCloud both publish local activity', () => {
  for (const mode of ['host', 'icloud']) {
    const f = mainActivityHarness(mode);
    f.context.sendPush({ event: 'stats', data: { stats: f.aggregate() } });
    f.context.publishLocalSessionActivity(f.patch('waiting'));
    assert.equal(f.state(f.latest()), 'waiting');
  }
});


test('a retried stats read adopts the new Hub even after the old Hub pushed', async () => {
  for (const changeGeneration of [false, true]) {
    const f = mainActivityHarness('client');
    let hub = 'A'; const read = pendingRead();
    f.context.currentHubStatsIdentity = () => hub;
    f.context.fetchFromHub = () => hub === 'A' ? read.promise
      : Promise.resolve({ ok: true, json: async () => ({ ...f.aggregate(), hub: 'B' }) });
    const pending = f.get(null, {});
    f.context.sendPush({ event: 'stats', data: { stats: { ...f.aggregate(), hub: 'A' } } });
    hub = 'B';
    if (changeGeneration) f.context.hubModeGeneration++;
    read.release({ ok: true, json: async () => ({ ...f.aggregate(), hub: 'A' }) });
    const result = await pending;
    assert.equal(result.hub, 'B');
    assert.equal(f.latest().hub, 'B');
    assert.equal(result.snapshot.source, 'B');
    assert.equal(result.snapshot.id, f.pushedStats().snapshot.id);
  }
});


test('a push from the new Hub still supersedes its pending retried read', async () => {
  const f = mainActivityHarness('client');
  let hub = 'A'; const a = pendingRead(), b = pendingRead();
  f.context.currentHubStatsIdentity = () => hub;
  f.context.fetchFromHub = () => hub === 'A' ? a.promise : b.promise;
  const pending = f.get(null, {});
  f.context.sendPush({ event: 'stats', data: { stats: { ...f.aggregate(), hub: 'A' } } });
  hub = 'B'; f.context.hubModeGeneration++;
  a.release({ ok: true, json: async () => f.aggregate() });
  await new Promise(resolve => setImmediate(resolve));
  f.context.sendPush({ event: 'stats', data: { stats: { ...f.aggregate(), hub: 'B-push' } } });
  b.release({ ok: true, json: async () => ({ ...f.aggregate(), hub: 'B-read' }) });
  assert.equal((await pending).hub, 'B-push');
});

test('a new Hub local collector batch cannot attribute the old Hub push revision to itself', async () => {
  for (const changeGeneration of [false, true]) {
    const f = mainActivityHarness('client');
    const source = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
    let hub = 'A'; const a = pendingRead(), b = pendingRead();
    /** @type {{enqueue(record: Device, n: number): Promise<void>}} */
    let sink = { enqueue: () => assert.fail('missing sink') };
    /** @type {{flush(): void}} */
    let batch = { flush: () => assert.fail('missing batch') };
    Object.assign(f.context, {
      latestHubStats: null,
      currentHubStatsIdentity: () => hub,
      setLatestHubStatsCache: (/** @type {Stats} */ stats) => { f.context.latestHubStats = stats; },
      fetchFromHub: () => hub === 'A' ? a.promise : b.promise,
      createStatsPublicationBatcher: (/** @type {{publish: (stats: object) => void, windowMs: number}} */ options) => {
        const created = publisher.createStatsPublicationBatcher({ ...options, setTimeout: () => 1, clearTimeout() {} });
        batch = created;
        return created;
      },
      createSyncUploadScheduler: () => ({ enqueue: async () => {}, flush() {}, stop() {} }),
      createDesktopDeviceRuntime: (/** @type {object} */ _usage, /** @type {{sink: typeof sink}} */ delivery) => { sink = delivery.sink; return {}; },
      activateDeviceRuntime() {}, stopSyncCollector() {}, updateDiscordRpcDisplay() {},
      captureMacWidgetProducerOwner() {}, syncUploadIntervalMs: () => 300_000, postToHub() {},
      seedInitialLimitProviders() {}, usageTransform: { transform: identity },
      electronUsageConfig: () => ({})
    });
    vm.runInNewContext(source.slice(source.indexOf('const SYNC_STATS_PUBLISH_WINDOW_MS ='),
      source.indexOf('// Host mode:', source.indexOf('function startSyncCollector('))), f.context);
    const pending = f.get(null, {});
    f.context.sendPush({ event: 'stats', data: { stats: { ...f.aggregate(), hub: 'A' } } });
    const revisionA = f.context.statsPushRevision;
    hub = 'B';
    if (changeGeneration) f.context.hubModeGeneration++;
    a.release({ ok: true, json: async () => f.aggregate() });
    await new Promise(resolve => setImmediate(resolve));
    f.context.startSyncCollector();
    await sink.enqueue(f.local, 1);
    batch.flush();
    assert.equal(f.pushes.at(-1)?.data.reason, 'local', 'the real collector batch published');
    assert.equal(f.pushedStats().snapshot.source, 'B');
    assert.equal(f.context.statsPushRevision, revisionA, 'local batches do not supersede remote reads');
    assert.deepEqual(Array.from(f.latest().devices, device => device.deviceId), ['local']);
    const remote = { ...f.local, deviceId: 'remote' };
    const fromB = aggregateStats([f.local, remote]);
    b.release({ ok: true, json: async () => fromB });
    const result = await pending;
    assert.deepEqual(Array.from(result.devices, device => device.deviceId).sort(), ['local', 'remote']);
    assert.deepEqual(Array.from(f.latest().devices, device => device.deviceId).sort(), ['local', 'remote']);
    assert.equal(result.snapshot.source, 'B');
    assert.equal(result.snapshot.id, f.pushedStats().snapshot.id);
  }
});

test('All Time summaries deny local ownership on incomplete Month pages or a paged owner collision', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const start = source.indexOf('function rendererAllTimeSessions(');
  const end = source.indexOf('\nlet codexPresentationPendingSince', start);
  const id = 'claude:shared';
  const localSession = { client: 'claude', sessionId: 'shared', totalTokens: 500 };
  const localDevice = { deviceId: 'local', allTime: { sessions: { [id]: localSession } } };
  /** @param {string} deviceId */
  const owner = deviceId => ({ deviceId });
  const globals = {
    settings: {}, hubModeGeneration: 1, snapshotLocalDevices: new WeakMap(),
    mergedLocalAllTimeSessions, ...projection, completeLocalSyncStats: identity,
    allTimeSessionsCache: publisher.createStatsPresentationCache(),
    projectModelAliasSessions, ...codexSideChats,
    ...require('../../src/electron/sessionDeviceSources')
  };
  vm.runInNewContext(source.slice(start, end), globals);
  const context = /** @type {typeof globals & {resolveSyncedPeriodForStats(): Promise<object>, rendererAllTimeSessions(stats: object): Promise<Record<string, Session & {sourceDevice: {deviceId: string, ambiguous?: boolean}}>>}} */ (globals);
  for (const [detailsAvailable, pagedOwner, expectedLocal] of /** @type {const} */ ([
    [false, 'local', false],
    [true, 'remote', false],
    [true, 'local', true]
  ])) {
    const stats = { periods: {}, sessionDetailsOmitted: { month: 1 }, fixedRangeRevisions: { remote: 'revision' } };
    context.snapshotLocalDevices.set(stats, { localDevice });
    context.resolveSyncedPeriodForStats = async () => ({
      detailsAvailable,
      period: { sessions: { [id]: { ...localSession, sourceDevice: owner(pagedOwner) } } }
    });
    const sessions = await context.rendererAllTimeSessions(stats);
    assert.equal(sessions[id].totalTokens, 500);
    assert.equal(sessions[id].sourceDevice.deviceId === 'local', expectedLocal);
    assert.equal(sessions[id].sourceDevice.ambiguous === true, !expectedLocal);
  }
});


test('local activity is kept for collection without re-stamping stats from a previous Hub', () => {
  const f = mainActivityHarness('client');
  f.context.sendPush({ event: 'stats', data: { stats: f.aggregate() } });
  const previous = f.context.latestStats;
  f.context.hubModeGeneration++;
  f.context.publishLocalSessionActivity(f.patch('waiting'));
  assert.equal(f.context.latestStats, previous);
  assert.equal(f.pushes.length, 1);
  const { sessionWithActivity } = require('../../src/shared/sessionLive');
  assert.equal(sessionWithActivity(f.context.lastCollectedDevice.month, 'claude:live').liveActivity.state, 'waiting');
});
