'use strict';

// Unless TOKEN_MONITOR_USAGE_WORKER=0, the collector, the transform and the
// session archive writer run on a worker thread (tests/shared/usageHost.test.js
// covers the host itself). main.js cannot be required outside Electron, so these
// pin the wiring that decides whether every runtime actually goes through it.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { createSessionUsageArchiveStore } = require('../../src/shared/usage/sessionUsageArchiveStore');
const { createUsageTransform } = require('../../src/shared/usage/usageTransform');
const { createUsageHost, createUsageHostCoordinator } = require('../../src/shared/usage/usageHost');
const { createDeviceRuntime } = require('../../src/shared/usage/deviceRuntime');
const { normalizePeriod } = require('../../src/shared/usage');

const ROOT = path.resolve(__dirname, '../..');
const main = fs.readFileSync(path.join(ROOT, 'src/electron/main.js'), 'utf8');

for (const primeArchive of [false, true]) {
  for (const failure of ['open', 'full-cursor', 'revision-cursor']) {
    test(`last-good survives ${failure} after worker handoff (${primeArchive ? 'primed' : 'cold'})`, async (t) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-last-good-'));
      let fail = false;
      let revisionFailed = false;
      const cursors = [];
      class FailingDatabase extends DatabaseSync {
        constructor(file, options = {}) {
          if (fail && failure === 'open') throw new Error('temporary EIO');
          super(file, options);
        }
        prepare(sql) {
          const statement = super.prepare(sql);
          if (!/SELECT session_key, entry_json/.test(sql)) return statement;
          return new Proxy(statement, { get(target, property) {
            if (property !== 'iterate') {
              const value = target[property];
              return typeof value === 'function' ? value.bind(target) : value;
            }
            return (...args) => {
              const rows = target.iterate(...args);
              const cursor = { returned: false, steps: 0 };
              cursors.push(cursor);
              return {
                [Symbol.iterator]() { return this; },
                next() {
                  const row = rows.next();
                  if (fail && cursor.steps++ === 1
                    && (revisionFailed || /WHERE revision/.test(sql) === (failure === 'revision-cursor'))) {
                    revisionFailed = failure === 'revision-cursor';
                    throw new Error('temporary EIO');
                  }
                  return row;
                },
                return() { cursor.returned = true; return rows.return(); }
              };
            };
          } });
        }
      }
      const opts = { env: { TOKEN_MONITOR_SHARED_DIR: dir } };
      const store = createSessionUsageArchiveStore({ ...opts, DatabaseSync: FailingDatabase });
      const writer = createSessionUsageArchiveStore(opts);
      const at = new Date();
      const summary = (id, tokens) => {
        const period = () => normalizePeriod({ totalTokens: tokens, clients: { codex: tokens },
          sessions: { [`codex:${id}`]: { client: 'codex', sessionId: id, totalTokens: tokens } } });
        return { updatedAt: at.toISOString(), today: period(), month: period(), allTime: period() };
      };
      writer.capture(summary('retained', 1000), at);
      const transform = createUsageTransform({ store, log: () => {} });
      if (primeArchive) transform.ensureLoaded();
      let worker;
      class ScriptedWorker extends EventEmitter {
        constructor() { super(); worker = this; }
        postMessage(message) { if (message.type === 'stop') setImmediate(() => this.emit('exit', 0)); }
        unref() {}
      }
      const coordinator = createUsageHostCoordinator({ Worker: ScriptedWorker });
      const start = main.indexOf('function createElectronUsageRuntime(');
      let delivery;
      let limits;
      const context = { usageTransform: transform, latestUsageHost: null, settings: {},
        usageTransformSettings: (settings) => settings,
        console: { log: () => {} },
        createUsageHost: (options, host) => {
          delivery = options;
          return createUsageHost(options, host, { worker: true, coordinator });
        } };
      vm.runInNewContext(main.slice(start, main.indexOf('\n}\n', start) + 3), context);
      const records = [], sinks = [], errors = [], diagnostics = [];
      let liveTokens = 100;
      const runtime = createDeviceRuntime({
        progressive: true, transformUsage: transform.transform,
        envelope: { deviceId: 'last-good' }, sink: { enqueue: (record) => sinks.push(record) },
        onRecord: (record) => records.push(record), onError: (error) => errors.push(error),
        onDiagnosticEvent: (event) => diagnostics.push(event),
        usageOptions: {
          onError: (error) => errors.push(error),
          clients: 'codex', allTimeSince: '2024-01-01', homeDir: dir, env: {},
          osInfo: {}, sessionMetadataDeps: { sessionMetadataResolvers: new Map() },
          lookupModelPricing: async () => null,
          runGraph: async () => { throw new Error('unexpected graph request'); },
          anchorPath: path.join(dir, 'collector-anchor.json'), pricingPath: path.join(dir, 'pricing.json'),
          intervalMs: 3600000, watchEnabled: false, historyEnabled: false,
          dailyHistoryArchiveEnabled: false, anchorPersistenceEnabled: false,
          sessionActivityPolling: false, codexLocalUsageEnabled: false, wslScanEnabled: false,
          runTokscale: async () => ({ entries: [{ client: 'codex', sessionId: 'live', model: 'fixture', input: liveTokens, output: 0 }] })
        }
      }, { createUsageRuntime: context.createElectronUsageRuntime,
        createLimitsRuntime: (_options, deps) => { limits = deps; return { stop() {} }; } });
      t.after(async () => {
        fail = false;
        runtime.stop();
        await context.latestUsageHost.whenIdle();
        store.close(); writer.close();
        fs.rmSync(dir, { recursive: true, force: true });
      });
      await new Promise((resolve) => setImmediate(resolve));
      const workerTransform = createUsageTransform({ store: writer });
      worker.emit('message', { type: 'update', summary: workerTransform.transform(summary('live', 100)) });
      assert.equal(runtime.getSnapshot().allTime.totalTokens, 1100);
      assert.equal(transform.getState().loaded, false, 'worker delivery releases main archive');
      // Revision catch-up starts with a complete loaded object; loaded=true
      // must still not authorize a partial/uncommitted publication.
      if (failure === 'revision-cursor') {
        store.refresh();
        writer.capture(summary('live', 120), at);
      }
      const published = records.length;
      fail = true;
      worker.emit('exit', 1); // Real coordinator starts the real collector fallback.
      await context.latestUsageHost.whenIdle();
      assert.equal(runtime.getSnapshot().allTime.totalTokens, 1100, 'failed archive must not publish live-only 100');
      assert.ok(errors.some((error) => /temporary EIO/.test(error.message)));
      assert.ok(diagnostics.some((event) => event.code === 'collector-tick-failed'));
      assert.equal(context.latestUsageHost.getDiagnostics().lastTickSuccessAt, null);
      assert.equal(records.length, published, 'neither fallback preview nor update may reach publication');
      assert.equal(sinks.length, published);
      assert.throws(() => delivery.onPreview(summary('live', 100), 'progress'), /temporary EIO/);
      assert.throws(() => delivery.onUpdate(summary('live', 100), 'manual'), /temporary EIO/);
      assert.equal(records.length, published);
      assert.equal(sinks.length, published);
      assert.equal(runtime.getSnapshot().allTime.totalTokens, 1100);
      assert.equal(runtime.getSnapshot().allTime.sessions['codex:retained'].totalTokens, 1000);
      if (failure !== 'open') assert.ok(cursors.at(-1).returned, 'failed partial cursor is closed');
      limits.onUpdate({ providers: [] });
      assert.equal(records.at(-1).allTime.totalTokens, 1100, 'limits-only publication carries last-good usage');
      assert.equal(sinks.at(-1).allTime.totalTokens, 1100);
      fail = false;
      liveTokens = 120;
      assert.equal(await runtime.tick('manual'), true);
      assert.equal(runtime.getSnapshot().allTime.totalTokens, 1120);
      assert.equal(sinks.at(-1).allTime.totalTokens, 1120);
      assert.equal(context.latestUsageHost.getDiagnostics().lastFailureCode, null);
      assert.ok(diagnostics.some((event) => event.code === 'collector-recovered'));
      assert.equal(writer.refresh().sessions['codex:retained'].periods.allTime.totalTokens, 1000);
    });
  }
}

test('a genuinely empty database publishes zero usage normally', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-empty-archive-'));
  const store = createSessionUsageArchiveStore({ env: { TOKEN_MONITOR_SHARED_DIR: dir } });
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const transform = createUsageTransform({ store });
  let delivery;
  const records = [];
  const runtime = createDeviceRuntime({ transformUsage: transform.transform,
    onRecord: (record) => records.push(record) }, {
    createUsageRuntime: (options) => { delivery = options; return { stop() {} }; },
    createLimitsRuntime: () => ({ stop() {} })
  });
  t.after(() => runtime.stop());
  const period = () => normalizePeriod({});
  delivery.onUpdate({ updatedAt: new Date().toISOString(), today: period(), month: period(), allTime: period() }, 'startup');
  assert.equal(records.length, 1);
  assert.equal(runtime.getSnapshot().allTime.totalTokens, 0);
  assert.deepEqual(runtime.getSnapshot().allTime.sessions, {});
});

test('Electron releases prime only on transformed worker delivery and forwards fallback callbacks', () => {
  const start = main.indexOf('function createElectronUsageRuntime(');
  const body = main.slice(start, main.indexOf('\n}\n', start) + 3);
  let captured;
  let releases = 0;
  const events = [];
  const context = {
    console: { log: () => {} },
    latestUsageHost: null,
    usageTransform: { release: () => { releases += 1; } },
    createUsageHost: (options) => { captured = options; return { whenIdle: async () => {} }; },
    usageTransformSettings: (settings) => settings,
    settings: {}
  };
  vm.runInNewContext(body, context);
  const options = {
    onUpdate: (...args) => { events.push(args); return 'updated'; },
    onPreview: (...args) => events.push(args)
  };
  context.createElectronUsageRuntime(options);
  assert.equal(releases, 0, 'worker construction alone is not a handoff');
  assert.equal(captured.onUpdate('fallback-before', 'startup'), 'updated');
  assert.equal(releases, 0);
  const meta = { transformed: true };
  captured.onPreview('worker-preview', 'progress', meta);
  assert.equal(releases, 1);
  assert.equal(captured.onUpdate('worker-full', 'startup', meta), 'updated');
  assert.equal(releases, 2);
  captured.onUpdate('fallback-after', 'manual');
  assert.equal(releases, 2, 'fallback keeps its reloaded archive');
  assert.deepEqual(events, [
    ['fallback-before', 'startup', undefined],
    ['worker-preview', 'progress', meta],
    ['worker-full', 'startup', meta],
    ['fallback-after', 'manual', undefined]
  ]);
  context.createElectronUsageRuntime({ onUpdate: options.onUpdate });
  assert.equal(captured.onPreview, undefined, 'do not enable progressive collection for other modes');
  context.usageTransform.release = () => { throw new Error('close failed'); };
  assert.equal(captured.onUpdate('worker-cleanup-failed', 'manual', meta), 'updated', 'cleanup must not discard worker data');
});

test('Electron runtime replacement restores the drained in-process anchor', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-anchor-replace-'));
  const previousDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = dir;
  const anchor = path.join(dir, 'collector-anchor.json');
  const enteredRename = Promise.withResolvers();
  const allowRename = Promise.withResolvers();
  const rename = fs.promises.rename;
  let tokens = 10;
  t.mock.method(fs.promises, 'rename', async (source, destination) => {
    if (destination === anchor && tokens === 20) {
      enteredRename.resolve();
      await allowRename.promise;
    }
    return rename(source, destination);
  });
  const start = main.indexOf('function createElectronUsageRuntime(');
  const context = {
    latestUsageHost: null, settings: {},
    usageTransformSettings: () => ({}),
    createUsageHost: (options, host) => createUsageHost(options, host, { worker: false })
  };
  vm.runInNewContext(main.slice(start, main.indexOf('\n}\n', start) + 3), context);
  const scans = [];
  const create = () => createDeviceRuntime({
    envelope: { deviceId: 'anchor-replace' },
    usageOptions: {
      clients: 'claude', allTimeSince: '2024-01-01', homeDir: dir, env: {}, osInfo: {},
      projectsEnabled: false, historyEnabled: false, intervalMs: 3600000, watchEnabled: false,
      dailyHistoryArchiveEnabled: false, sessionActivityPolling: false, wslScanEnabled: false,
      runTokscale: async ({ flags }) => {
        scans.push(flags);
        return { entries: [{ client: 'claude', sessionId: 'live', model: 'fixture',
          input: flags.includes('--since') ? tokens * 10 : tokens, output: 0, cost: 0 }] };
      }
    }
  }, { createUsageRuntime: context.createElectronUsageRuntime, createLimitsRuntime: () => ({ stop() {} }) });
  let first;
  let oldHost;
  let replacement;
  try {
    first = create();
    oldHost = context.latestUsageHost;
    await oldHost.whenIdle();
    tokens = 20;
    assert.equal(await first.tick('manual'), true);
    await enteredRename.promise;
    first.stop();
    scans.length = 0;
    tokens = 25;
    replacement = create();
    await new Promise(setImmediate);
    allowRename.resolve();
    await context.latestUsageHost.whenIdle();
    assert.deepEqual(scans, [['--today']]);
    assert.equal(replacement.getSnapshot().allTime.totalTokens, 205);
  } finally {
    allowRename.resolve();
    replacement?.stop();
    first?.stop();
    await oldHost?.whenIdle();
    await context.latestUsageHost?.whenIdle();
    if (previousDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = previousDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Execute the actual entry points without starting Electron, workers or network
// listeners. Only the top-level declarations are needed, in any source order.
const collectorFunctions = require('espree').parse(main, { ecmaVersion: 'latest' }).body
  .filter(node => node.type === 'FunctionDeclaration' && [
    'electronUsageConfig', 'startLocalCollector', 'startSyncCollector', 'startHostCollector',
    'startIcloudCollector', 'createDesktopDeviceRuntime', 'activateDeviceRuntime', 'leaderboardHistoryOptions',
    'applyUsageRuntimeForMode'
  ].includes(node.id.name))
  .map(node => main.slice(node.start, node.end)).join('\n');

function collectorHarness(hubMode) {
  const events = [];
  const runtime = {};
  const cloud = { getStatus() {}, async start() {}, async stop() { events.push('cloud-stop'); } };
  const context = {
    ...require('../../src/electron/syncDisplayStats'),
    rendererSnapshots: { hasSnapshots: () => false },
    console: { log: message => events.push(message) },
    process: { platform: 'darwin' }, app: { getPath: () => '/fixture' }, path,
    settings: { collectionMode: 'live', collectionIntervalMs: 300000, hubMode, deviceId: 'fixture', icloudWriterId: 'fixture', sessionUsageArchiveEnabled: false },
    hubModeGeneration: 1, icloudRuntimeEpoch: 0, ICLOUD_DEVICE_PUBLISH_INTERVAL_MS: 1000,
    hubModeRequestIsCurrent: () => true, currentHubStatsIdentity: () => 'fixture',
    stopIcloudRuntime() {}, createIcloudSyncStore() {}, createIcloudSyncRuntime: () => cloud,
    stopLocalCollector() {}, stopSyncCollector() {}, captureMacWidgetProducerOwner: () => 'owner',
    sendStatus(connected, { reason }) { context.status = [connected, reason]; },
    effectiveHubConfig: () => ({ url: 'https://example.invalid' }),
    createSyncUploadScheduler: () => ({}), syncUploadIntervalMs: () => 0, postToHub() {},
    createLimitsUploadBatcher: require('../../src/shared/usage/limitsUploadBatcher').createLimitsUploadBatcher,
    createOrderedSink: require('../../src/shared/orderedSink').createOrderedSink,
    appVersion: () => 'fixture', defaultDeviceId: () => 'fixture', normalizeHistoryIntervalMs: () => 900000,
    collectionSchedule: require('../../src/electron/settings/collection.mts').collectionSchedule,
    collectorWeekStartsOn: () => 0, SYNC_WEEK_STARTS_ON: 1,
    usageConfigFromSettings: require('../../src/electron/runtimeConfig').usageConfigFromSettings,
    primeLocalStatsFromAnchor(options, owner) { context.seed = { options, owner }; events.push('seed'); },
    lastCollectedDevice: { limits: { providers: [] } },
    leaderboard: { historyChanged() { context.historyDevice = context.lastCollectedDevice; } },
    electronDeviceEnvelope: () => ({ deviceId: 'fixture' }),
    electronLimitsConfig: () => ({ enabled: true }), electronLimitsDeps: () => ({ fetch: 'transport' }),
    usageTransform: { transform() {} }, publishLocalSessionActivity() {}, recordDiagnosticEvent() {},
    createElectronUsageRuntime() {},
    createDeviceRuntime(options, deps) {
      events.push('create');
      context.options = options;
      context.deps = deps;
      return runtime;
    },
    usageConfigFingerprint(options) { assert.equal(options, context.options.usageOptions); return 'key'; },
    usageRuntimeReconciler: { setActiveKey(key) { assert.equal(context.deviceRuntimeHandle, runtime); events.push(key); } },
    drainPendingLimitInvalidations(handle) { assert.equal(handle, runtime); events.push('limits'); },
    drainPendingUsageClientRefreshes(handle) { assert.equal(handle, runtime); events.push('usage'); }
  };
  vm.runInNewContext(collectorFunctions, context);
  return { context, events, runtime, cloud };
}

for (const [mode, start, label] of [
  ['local', 'startLocalCollector', 'collector'],
  ['client', 'startSyncCollector', 'sync-collector'],
  ['host', 'startHostCollector', 'host-collector'],
  ['icloud', 'startIcloudCollector', 'icloud-collector']
]) {
  test(`${mode} starts the worker with the same options used for reconciliation and drains queued actions in order`, async () => {
    const { context, events } = collectorHarness(mode);
    await context[start]();
    const { options, deps } = context;
    const local = mode === 'local';
    assert.deepEqual(events, [...(local ? ['seed'] : []), 'create', 'key', 'limits', 'usage']);
    assert.equal(deps.createUsageRuntime, context.createElectronUsageRuntime);
    assert.equal(deps.limitsDeps.fetch, 'transport');
    assert.equal(options.limitsOptions.enabled, true);
    assert.equal(options.envelope.deviceId, 'fixture');
    assert.equal(options.initialLimits, context.lastCollectedDevice.limits);
    assert.equal(options.transformUsage, context.usageTransform.transform);
    assert.equal(options.onSessionActivity, context.publishLocalSessionActivity);
    assert.equal(options.hasRetainedSnapshots(), false);
    context.rendererSnapshots.hasSnapshots = () => true;
    assert.equal(options.hasRetainedSnapshots(), true);
    assert.equal(options.onDiagnosticEvent, context.recordDiagnosticEvent);
    const usage = options.usageOptions;
    assert.equal(usage.intervalMs, 300000);
    assert.equal(usage.watchEnabled, true);
    assert.equal(usage.watchTriggersCollection, true);
    assert.equal(usage.intervalRequiresActivity, false);
    assert.equal(usage.weekStartsOn, local ? 0 : 1);
    assert.equal(usage.dailySessionSyncEnabled, mode === 'client' || mode === 'host');
    assert.equal(usage.dailyHistoryArchiveEnabled, false);
    assert.equal(usage.dailyHistoryArchiveWriteEnabled, undefined);
    assert.equal(Boolean(options.progressive), local);
    assert.equal(Boolean(options.readOnlyPeriods), local);
    assert.equal(typeof options.onColdPreview === 'function', local);
    assert.equal(typeof options.onRecord === 'function', local);
    assert.equal(typeof options.sink?.enqueue === 'function', !local);
    if (!local) assert.equal(options.sink.readOnlyPeriods, true);
    if (local) {
      assert.equal(context.seed.options, usage);
      assert.equal(context.seed.owner, 'owner');
    }
    options.onError(new Error('failure'), 'test');
    if (local) assert.deepEqual(context.status, [false, 'test:failure']);
    else assert.equal(events.at(-1), `[${label}] test: failure`);
  });
}

test('leaderboard diagnostics only qualify a record from the current collector', t => {
  const { leaderboardHistoryState } = require('../../src/electron/historySource');
  const deliveries = [];
  const scan = { lastHistorySuccessAt: '2026-12-23T00:00:00Z', lastHistoryFailureCode: null };
  const context = {
    lastCollectedDevice: { deviceId: 'fixture', historyAvailable: true },
    historyResolverOptions: () => ({ mode: 'local', localDevice: context.lastCollectedDevice })
  };
  vm.runInNewContext(collectorFunctions, context);
  const state = () => leaderboardHistoryState(context.leaderboardHistoryOptions(), 'fixture');
  const runtime = createDeviceRuntime({
    envelope: { deviceId: 'fixture' },
    onRecord(record) { context.lastCollectedDevice = record; }
  }, {
    createUsageRuntime(options) {
      if (options.invalid) throw new Error('invalid scan settings');
      deliveries.push(options);
      context.latestUsageHost = { getDiagnostics: () => scan, stop() {} };
      return context.latestUsageHost;
    },
    createLimitsRuntime: () => ({ stop() {} })
  });
  t.after(() => runtime.stop());
  context.deviceRuntimeHandle = runtime;
  assert.equal(state(), 'loading', 'new diagnostics cannot qualify a retained empty record');
  deliveries[0].onUpdate({ historyAvailable: true }, 'startup');
  assert.equal(state(), 'ready');
  scan.lastHistoryFailureCode = 'history-graph-failed';
  assert.equal(state(), 'loading');
  scan.lastHistoryFailureCode = null;
  const full = { historyAvailable: true, history: { summary: { activeDaysComplete: true } } };
  deliveries[0].onUpdate(full, 'manual');
  assert.equal(state(), 'ready');
  const transitions = [];
  context.usageConfigForMode = () => ({});
  context.leaderboard = { historyChanged() { transitions.push(state()); } };
  assert.equal(context.applyUsageRuntimeForMode(), true);
  assert.deepEqual(transitions, ['loading'], 'notify the open join page before the next record');
  deliveries[0].onUpdate(full, 'late');
  assert.equal(state(), 'loading', 'old complete record stays display-only until replacement publishes');
  scan.lastHistoryFailureCode = 'history-graph-failed';
  deliveries[1].onUpdate({ historyAvailable: true }, 'startup');
  assert.equal(state(), 'loading', 'a failed replacement must not inherit the previous complete history');
  assert.equal(context.lastCollectedDevice.history.summary.activeDaysComplete, true, 'display retains the snapshot');
  scan.lastHistoryFailureCode = null;
  deliveries[1].onUpdate({ historyAvailable: true }, 'manual');
  assert.equal(state(), 'ready');
  assert.equal(context.leaderboardHistoryOptions().localDevice.history, undefined, 'empty scan cannot offer old days');
  deliveries[1].onUpdate(full, 'manual');
  assert.equal(context.leaderboardHistoryOptions().localDevice.history.summary.activeDaysComplete, true);
  deliveries[1].onUpdate({ historyAvailable: true }, 'watch');
  assert.equal(context.leaderboardHistoryOptions().localDevice.history.summary.activeDaysComplete, true);
  assert.equal(state(), 'ready');

  context.usageConfigForMode = () => ({ invalid: true });
  assert.throws(() => context.applyUsageRuntimeForMode(), /invalid scan settings/);
  assert.deepEqual(transitions, ['loading', 'loading'], 'rollback also replaces the collector');
  deliveries[2].onUpdate(full, 'startup');
  assert.equal(state(), 'ready');
});

test('the desktop collector delivers its device record to the configured destination', async () => {
  for (const [mode, start] of [['client', 'startSyncCollector'], ['host', 'startHostCollector'], ['icloud', 'startIcloudCollector']]) {
    const { context, events, cloud } = collectorHarness(mode);
    context.seedInitialLimitProviders = () => {};
    context.requestSyncDisplayStats = () => {};
    context.createSyncUploadScheduler = () => ({ enqueue: record => events.push(['client', record]) });
    context.embeddedHub = { hub: { ingest: ({ summary }) => events.push(['host', summary]) } };
    context.settings.lastPostedDeviceId = 'fixture';
    context.syncContentContext = () => ({ deviceId: 'fixture' });
    context.sameDestination = () => true;
    context.getSyncContentRuntime = () => ({
      status: () => ({ identity: 'fixture' }),
      prepareUpload: async () => ({ identity: 'fixture', signal: { aborted: false } })
    });
    cloud.writeDevice = async record => events.push(['icloud', record]);
    await context[start]();
    const dailySessionPeriods = { '2026-01-01': { totalTokens: 7 } };
    const nativeRanges = { week: { totalTokens: 7 } };
    await context.options.sink.enqueue({ deviceId: 'fixture', dailySessionPeriods, nativeRanges });
    const [destination, record] = events.at(-1);
    assert.equal(destination, mode);
    assert.equal(record.deviceId, 'fixture');
    assert.equal(record.dailySessionPeriods, dailySessionPeriods);
    assert.equal(context.lastCollectedDevice.nativeRanges, nativeRanges);
    if (mode !== 'icloud') assert.equal(context.historyDevice, context.lastCollectedDevice);
    assert.equal(Object.hasOwn(context.lastCollectedDevice, 'dailySessionPeriods'), false);
    if (mode === 'icloud') assert.equal(context.lastCollectedDevice.syncUploadIntervalMs, 0);
  }
});

function hostUploadHarness(t, prepareUpload = async () => ({ identity: 'fixture', signal: { aborted: false } })) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { context } = collectorHarness('host');
  const ingested = [];
  context.seedInitialLimitProviders = () => {};
  context.embeddedHub = { hub: { ingest: ({ summary }) => ingested.push(summary.marker) } };
  context.settings.lastPostedDeviceId = 'fixture';
  context.saveSettings = () => assert.fail('settings saved');
  context.syncContentContext = () => ({ deviceId: 'fixture' });
  context.sameDestination = () => true;
  context.getSyncContentRuntime = () => ({ status: () => ({ identity: 'fixture' }), prepareUpload });
  context.startHostCollector();
  const enqueue = (marker, revision, deferUpload) =>
    context.options.sink.enqueue({ deviceId: 'fixture', marker }, revision, deferUpload);
  return { sink: context.options.sink, enqueue, ingested };
}

test('Hub Host coalesces limits probes into one ingest of the newest record', async (t) => {
  const { enqueue, ingested } = hostUploadHarness(t);
  const first = enqueue('limits-1', 1, true);
  const second = enqueue('limits-2', 2, true);
  assert.deepEqual(ingested, []);
  t.mock.timers.tick(1000);
  await Promise.all([first, second]);
  assert.deepEqual(ingested, ['limits-2']);
  await enqueue('usage-3', 3, false);
  assert.deepEqual(ingested, ['limits-2', 'usage-3']);
});

test('Hub Host stop drops waiting records and fences an ingest already preparing', async (t) => {
  let release;
  let started;
  const preparing = new Promise(resolve => { started = resolve; });
  const prepared = new Promise(resolve => { release = resolve; });
  const { sink, enqueue, ingested } = hostUploadHarness(t, () => { started(); return prepared; });
  const inFlight = enqueue('usage-1', 1, false);
  const waiting = enqueue('limits-2', 2, true);
  await preparing;
  sink.stop();
  release({ identity: 'fixture', signal: { aborted: false } });
  t.mock.timers.tick(3000);
  await Promise.all([inFlight, waiting]);
  assert.deepEqual(ingested, []);
});

test('iCloud cleans up its own device runtime if activation fails, leaving a replacement alone', async () => {
  for (const replaced of [false, true]) {
    const { context, events, runtime } = collectorHarness('icloud');
    const replacement = {};
    context.stopSyncCollector = () => { if (context.deviceRuntimeHandle) events.push('device-stop'); };
    context.drainPendingLimitInvalidations = () => {
      assert.equal(context.deviceRuntimeHandle, runtime);
      if (replaced) context.deviceRuntimeHandle = replacement;
      throw new Error('activation failed');
    };
    await assert.rejects(context.startIcloudCollector(), /activation failed/);
    assert.equal(context.icloudRuntimeHandle, null);
    assert.deepEqual(events, ['create', 'key', ...(replaced ? [] : ['device-stop']), 'cloud-stop']);
  }
});

test('the worker is handed the settings the transform reads', () => {
  const start = main.indexOf('function createElectronUsageRuntime(');
  assert.ok(start >= 0, 'createElectronUsageRuntime not found');
  const body = main.slice(start, main.indexOf('\n}\n', start));
  assert.match(body, /transformSettings: usageTransformSettings\(settings\)/);
});

test('archive diagnostics come from the worker while it owns the archive', () => {
  const start = main.indexOf('getArchiveState: () => {');
  assert.ok(start >= 0, 'getArchiveState not found');
  const body = main.slice(start, main.indexOf('\n  },', start));
  assert.match(body, /latestUsageHost\?\.getArchiveState\?\.\(\) \|\| usageTransform\.getState\(\)/);
});

test('clearing the archive waits for a worker-hosted collector to exit first', () => {
  const start = main.indexOf("ipcMain.handle('sessionUsageArchive:clear', async () => {");
  assert.ok(start >= 0, 'clear handler not found or not async');
  const body = main.slice(start, main.indexOf('\n  });', start));
  const wait = body.indexOf('await whenUsageHostsIdle()');
  const clear = body.indexOf('sessionUsageArchiveStore.clear()');
  assert.ok(body.indexOf('stopLocalCollector()') >= 0 && body.indexOf('stopLocalCollector()') < wait);
  assert.ok(body.indexOf('stopSyncCollector()') >= 0 && body.indexOf('stopSyncCollector()') < wait);
  assert.ok(wait >= 0 && wait < clear, 'the worker must be gone before the archive is deleted');
});

test('a settings change reaches the running worker as soon as it is saved', () => {
  const start = main.indexOf('function applySettingsPatch(');
  assert.ok(start >= 0, 'applySettingsPatch not found');
  const body = main.slice(start, main.indexOf('\n  }\n', start));
  const save = body.indexOf('saveSettings({ throwOnError: true });');
  const update = body.indexOf('latestUsageHost?.updateTransformSettings?.(usageTransformSettings(settings));');
  assert.ok(save >= 0 && update > save, 'the worker is updated right after the settings are saved');
  // Before the usage runtime is reconfigured, which only happens after the settle delay.
  assert.ok(update < body.indexOf('reconfigureUsageRuntimeForMode()'));
});

test('saving settings waits until a worker-hosted transform has applied them', () => {
  const start = main.indexOf("ipcMain.handle('settings:update', async (event, patch) => {");
  assert.ok(start >= 0, 'settings:update handler not found or not async');
  const body = main.slice(start, main.indexOf('\n  });', start));
  assert.ok(body.indexOf('applySettingsPatch(patch,') < body.indexOf('await latestUsageHost?.transformSettingsApplied?.()'));
});

test('Dots visibility refresh only delays its own settings save, including after failure', async () => {
  const start = main.indexOf("ipcMain.handle('settings:update', async (event, patch) => {");
  const registration = main.slice(start, main.indexOf('\n  });', start) + '\n  });'.length);
  let update;
  let failRefresh;
  let saved;
  const refresh = new Promise((_resolve, reject) => { failRefresh = reject; });
  const contentRuntime = { status: () => ({ identity: 'test' }), publishPatch: async () => {} };
  const guardStart = main.indexOf('function assertPluginSkinRequest(');
  const guardEnd = main.indexOf('\nfunction settingsForRenderer(', guardStart);
  assert.ok(guardStart >= 0 && guardEnd > guardStart);
  vm.runInNewContext(main.slice(guardStart, guardEnd) + registration, {
    pluginRuntime: null,
    ipcMain: { handle: (_name, handler) => { update = handler; } },
    getAccountPresentationSync: () => ({ notifyStats() {}, refresh: async () => {} }),
    getSyncContentRuntime: () => contentRuntime,
    latestUsageHost: { transformSettingsApplied: async () => {} },
    settingsForRenderer: () => saved,
    applySettingsPatch: (patch, onRefresh) => {
      saved = patch;
      if (patch.codexDotsVisible !== undefined) onRefresh(refresh);
      return patch;
    }
  });
  let visibilitySettled = false;
  const visibility = update(null, { codexDotsVisible: false });
  const failedVisibility = assert.rejects(visibility, /refresh failed/);
  visibility.finally(() => { visibilitySettled = true; }).catch(() => {});
  const currency = { currency: 'HKD' };
  assert.equal(await update(null, currency), currency);
  assert.equal(visibilitySettled, false);
  failRefresh(new Error('refresh failed'));
  await failedVisibility;
  const language = { language: 'zh-TW' };
  assert.equal(await update(null, language), language);
});

test('a delayed Dots visibility reply keeps the settings saved by a later write', async () => {
  const start = main.indexOf("ipcMain.handle('settings:update', async (event, patch) => {");
  const registration = main.slice(start, main.indexOf('\n  });', start) + '\n  });'.length);
  let update;
  let release;
  const refresh = new Promise((resolve) => { release = resolve; });
  const contentRuntime = { status: () => ({ identity: 'test' }), publishPatch: async () => {} };
  let saved = { codexDotsVisible: true, currency: 'USD', clients: 'codex' };
  const guardStart = main.indexOf('function assertPluginSkinRequest(');
  const guardEnd = main.indexOf('\nfunction settingsForRenderer(', guardStart);
  assert.ok(guardStart >= 0 && guardEnd > guardStart);
  vm.runInNewContext(main.slice(guardStart, guardEnd) + registration, {
    pluginRuntime: null,
    ipcMain: { handle: (_name, handler) => { update = handler; } },
    getAccountPresentationSync: () => ({ notifyStats() {}, refresh: async () => {} }),
    getSyncContentRuntime: () => contentRuntime,
    latestUsageHost: { transformSettingsApplied: async () => {} },
    settingsForRenderer: () => ({ ...saved }),
    applySettingsPatch: (patch, onRefresh) => {
      saved = { ...saved, ...patch };
      if (patch.codexDotsVisible !== undefined) onRefresh(refresh);
      return { ...saved };
    }
  });
  const visibility = update(null, { codexDotsVisible: false });
  const later = await update(null, { currency: 'HKD', clients: 'codex,claude' });
  assert.equal(later.currency, 'HKD');
  release();
  const reply = await visibility;
  assert.deepEqual(reply, later);
  assert.equal(reply.codexDotsVisible, false);
  assert.equal(reply.clients, 'codex,claude');
});

test('a suspended iCloud sink restart cannot stop the replacement collector', async () => {
  const { context, events } = collectorHarness('icloud');
  let finish;
  context.stopIcloudRuntime = () => {
    context.icloudRuntimeEpoch++;
    return new Promise(resolve => { finish = resolve; });
  };
  context.stopSyncCollector = () => assert.fail('new owner already took over');
  const pending = context.startIcloudCollector();
  context.icloudRuntimeEpoch++;
  finish();
  await pending;
  assert.deepEqual(events, []);
});

test('a delayed local completion keeps its own range, native rows and history policy', () => {
  const { context } = collectorHarness('local');
  const sync = require('../../src/electron/syncDisplayStats');
  Object.assign(context, sync, {
    seedInitialLimitProviders() {}, updateDiscordRpcDisplay() {}, sendPush() {},
    withHistoryPreview(stats, [device], enabled = context.settings.historyEnabled !== false) {
      stats.historyPreview = enabled ? device.updatedAt : null;
    }
  });
  context.startLocalCollector();
  const publish = totalTokens => context.options.onRecord({
    deviceId: 'fixture', updatedAt: new Date(totalTokens * 1000).toISOString(),
    allTime: { totalTokens }, nativeRanges: { week: { totalTokens } },
    nativeRangeWindows: { week: { start: '2026-01-05', end: '2026-01-06' } },
    nativeSessions: { today: { a: { totalTokens } } }
  }, { reason: 'watch' });
  publish(10);
  const first = context.localStats;
  context.settings.historyEnabled = false;
  publish(20);
  const complete = sync.completeLocalSyncStats(first);
  assert.equal(complete.periods.week.totalTokens, 10);
  assert.equal(complete.nativeSessions.today.a.totalTokens, 10);
  assert.equal(complete.historyPreview, first.historyPreview);
  assert.equal(sync.completeLocalSyncStats(context.localStats).historyPreview, null);
});

test('desktop source warnings preserve Hub disconnection details without making a stats publication', () => {
  const { context } = collectorHarness('client');
  const pushes = [];
  Object.assign(context, {
    mode: 'sync', streamConnected: false, streamFailure: { reason: 'timeout' }, staleSources: [],
    syncStatsPublication: { flush() {} }, sendPush: payload => pushes.push(payload)
  });
  context.startSyncCollector();
  const sources = [{ client: 'codex', lastSuccessAt: '2026-12-29T08:00:00Z', consecutiveTimeouts: 2, catchingUp: true }];
  context.options.onStaleSources(sources);
  context.options.onStaleSources([]);
  assert.deepEqual(JSON.parse(JSON.stringify(pushes)), [sources, []].map(staleSources => ({
    event: 'status', data: { mode: 'sync', connected: false, reason: 'timeout', staleSources }
  })));
});
