'use strict';

const { leaderboardHistoryState, resolveLeaderboardDevices } = require('../../src/electron/historySource');
const { rendererSettings: renderSettings } = require('../fixtures/rendererSettings');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  createIcloudSyncStore,
  deviceFilenameForId,
  writerFilenameForId
} = require('../../src/electron/icloudSync');
const { createIcloudSyncRuntime, ICLOUD_DEVICE_PUBLISH_INTERVAL_MS } = require('../../src/electron/icloudSyncRuntime');

function rootFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-icloud-runtime-'));
  fs.mkdirSync(path.join(root, 'CloudDocs'), { recursive: true });
  return { root, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function record(deviceId, tokens) {
  const now = new Date();
  const localDate = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((part, index) => index === 0 ? String(part) : String(part).padStart(2, '0'))
    .join('-');
  const stamp = now.toISOString();
  return {
    deviceId,
    hostname: deviceId,
    platform: 'darwin-arm64',
    updatedAt: stamp,
    receivedAt: stamp,
    today: { totalTokens: tokens, clients: { codex: tokens } },
    month: { totalTokens: tokens, clients: { codex: tokens } },
    allTime: { totalTokens: tokens, clients: { codex: tokens } },
    historyAvailable: true,
    history: { daily: [{ date: localDate, tokens }], monthly: [], summary: {} }
  };
}

async function waitFor(predicate, label = 'condition') {
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function blockingWriteFs() {
  const base = fs.promises;
  let blockWrites = false;
  let blocked = false;
  let releaseBlockedWrite = () => {};
  let writeGate = Promise.resolve();
  const api = {
    ...base,
    open: async (...args) => {
      const handle = await base.open(...args);
      const filename = String(args[0] || '');
      if (!blockWrites || !filename.endsWith('.tmp')) return handle;
      return new Proxy(handle, {
        get(target, property, receiver) {
          if (property === 'sync') {
            return async (...syncArgs) => {
              if (!blocked) {
                blocked = true;
                await writeGate;
              }
              return target.sync(...syncArgs);
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
    }
  };
  return {
    api,
    enable() {
      blockWrites = true;
      blocked = false;
      writeGate = new Promise((resolve) => { releaseBlockedWrite = resolve; });
    },
    isBlocked: () => blocked,
    release() {
      blockWrites = false;
      releaseBlockedWrite();
    }
  };
}

test('iCloud publishes the latest queued snapshot once a minute while local stats stay live', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-11T06:00:00.000Z') });
  const attempts = [];
  let releaseFirst;
  let releaseSecond;
  const runtime = createIcloudSyncRuntime({
    store: {
      discoverDevices: async () => ({ records: [], errors: [] }),
      async writeDevice(value) {
        attempts.push(value.today.totalTokens);
        if (attempts.length === 1) await new Promise(resolve => { releaseFirst = resolve; });
        if (attempts.length === 2) await new Promise(resolve => { releaseSecond = resolve; });
        return { revision: attempts.length, visible: true };
      }
    },
    devicePublishIntervalMs: ICLOUD_DEVICE_PUBLISH_INTERVAL_MS,
    now: Date.now, reconcileMs: 0, watchFactory: () => null
  });
  await runtime.start();
  const first = runtime.writeDevice(record('mac-a', 10));
  assert.equal(runtime.getStats().periods.today.totalTokens, 10, 'local usage is visible before iCloud finishes writing');
  t.mock.timers.tick(5_000);
  releaseFirst();
  assert.equal(await first, true);
  const firstWriteAt = runtime.getStatus().lastWriteAt;
  t.mock.timers.tick(7_000);
  const superseded = runtime.writeDevice(record('mac-a', 20));
  assert.equal(runtime.getStats().periods.today.totalTokens, 20);
  t.mock.timers.tick(12_000);
  const pending = runtime.writeDevice(record('mac-a', 30));
  assert.equal(await superseded, false);
  assert.deepEqual(attempts, [10]);
  assert.equal(runtime.getStatus().lastWriteAt, firstWriteAt);
  t.mock.timers.tick(40_999);
  assert.deepEqual(attempts, [10]);
  t.mock.timers.tick(1);
  assert.deepEqual(attempts, [10, 30]);

  t.mock.timers.tick(12_000);
  const latest = runtime.writeDevice(record('mac-a', 40));
  assert.equal(runtime.getStats().periods.today.totalTokens, 40);
  releaseSecond();
  assert.equal(await pending, true);
  assert.equal(runtime.getStats().periods.today.totalTokens, 40, 'an older completion cannot repaint the latest local stats');
  t.mock.timers.tick(59_999);
  assert.deepEqual(attempts, [10, 30], 'the next deadline is measured from completion of the slow write');
  t.mock.timers.tick(1);
  assert.equal(await latest, true);
  const canceled = runtime.writeDevice(record('mac-a', 50));
  await runtime.stop();
  assert.equal(await canceled, false);
  t.mock.timers.tick(60_000);
  assert.deepEqual(attempts, [10, 30, 40]);
});

test('runtime watches, debounces, aggregates devices, and keeps iCloud state visible', async () => {
  const fixture = rootFixture();
  try {
    const writer = createIcloudSyncStore({
      platform: 'darwin', home: fixture.root, cloudDocsRoot: path.join(fixture.root, 'CloudDocs'), writerId: 'writer-a'
    });
    const otherWriter = createIcloudSyncStore({
      platform: 'darwin', home: fixture.root, cloudDocsRoot: path.join(fixture.root, 'CloudDocs'), writerId: 'writer-b'
    });
    let deviceReads = 0;
    let subscriptionReads = 0;
    let onWatch;
    const stats = [];
    const runtime = createIcloudSyncRuntime({
      store: {
        ...writer,
        discoverDevices: async () => { deviceReads += 1; return writer.discoverDevices(); },
        discoverSubscriptions: async () => { subscriptionReads += 1; return writer.discoverSubscriptions(); }
      },
      debounceMs: 5,
      reconcileMs: 0,
      watchFactory: (_root, callback) => {
        onWatch = callback;
        return { close() {} };
      },
      onStats: (next) => stats.push(next),
      historyEnabled: true
    });
    await runtime.start();
    assert.equal(runtime.getStatus().state, 'available');
    assert.equal(deviceReads, 1);
    assert.equal(subscriptionReads, 1);
    await runtime.writeDevice(record('mac-a', 10));
    assert.equal(runtime.getStats().periods.today.totalTokens, 10);
    assert.equal(deviceReads, 1, 'a local write does not scan every device file');
    assert.equal(subscriptionReads, 1, 'a local write does not rescan subscriptions');
    await otherWriter.writeDevice(record('mac-b', 20));
    onWatch();
    onWatch();
    await waitFor(
      () => runtime.getDevices().some((entry) => entry.deviceId === 'mac-b'),
      'watch reconciliation to discover the second device'
    );
    assert.deepEqual(runtime.getDevices().map((entry) => entry.deviceId), ['mac-a', 'mac-b']);
    assert.equal(runtime.getStats().periods.today.totalTokens, 30);
    assert.equal(runtime.getStats().historyPreview.daily.at(-1).tokens, 30);
    assert.equal(deviceReads, 2, 'the watcher still discovers remote changes');
    assert.equal(subscriptionReads, 2);
    assert.ok(stats.length >= 2);
    await runtime.stop();
  } finally {
    fixture.cleanup();
  }
});

test('reconciliation keeps the first local scan visible while its iCloud write is pending', async () => {
  const fixture = rootFixture();
  const gate = blockingWriteFs();
  const store = createIcloudSyncStore({
    platform: 'darwin', home: fixture.root, cloudDocsRoot: path.join(fixture.root, 'CloudDocs'),
    writerId: 'local', fsApi: gate.api
  });
  const runtime = createIcloudSyncRuntime({
    store, devicePublishIntervalMs: ICLOUD_DEVICE_PUBLISH_INTERVAL_MS,
    reconcileMs: 0, watchFactory: () => null
  });
  let publication;
  try {
    await runtime.start();
    gate.enable();
    publication = runtime.writeDevice(record('mac-a', 10));
    await waitFor(gate.isBlocked, 'first publication to block');
    assert.equal(runtime.getStats().periods.today.totalTokens, 10);
    await runtime.reconcile('watch');
    assert.equal(runtime.getStats().periods.today.totalTokens, 10, 'an unpublished device is still locally visible');
  } finally {
    gate.release();
    await publication;
    await runtime.stop();
    fixture.cleanup();
  }
});

test('a cached tombstone hides the local overlay until a newer revision publishes', async () => {
  const fixture = rootFixture();
  const gate = blockingWriteFs();
  let runtime;
  let publication;
  try {
    const cloudDocsRoot = path.join(fixture.root, 'CloudDocs');
    const remote = createIcloudSyncStore({
      platform: 'darwin', home: fixture.root, cloudDocsRoot, writerId: 'remote'
    });
    for (let tokens = 1; tokens <= 3; tokens += 1) {
      await remote.writeDevice(record('shared-device', tokens));
    }
    await remote.deleteDevice('shared-device');
    await fs.promises.unlink(path.join(remote.status().devicesRoot, deviceFilenameForId('shared-device')));

    const local = createIcloudSyncStore({
      platform: 'darwin', home: fixture.root, cloudDocsRoot, writerId: 'local', fsApi: gate.api
    });
    runtime = createIcloudSyncRuntime({
      store: local,
      devicePublishIntervalMs: ICLOUD_DEVICE_PUBLISH_INTERVAL_MS,
      reconcileMs: 0,
      watchFactory: () => ({ close() {} })
    });
    await runtime.start();
    assert.deepEqual(runtime.getDevices(), []);
    gate.enable();
    publication = runtime.writeDevice(record('shared-device', 4));
    await waitFor(gate.isBlocked, 'replacement publication to block');
    assert.deepEqual(runtime.getDevices(), []);
    gate.release();
    assert.equal(await publication, true);
    assert.equal(runtime.getDevices()[0].periods.today.totalTokens, 4);
    const written = JSON.parse(await fs.promises.readFile(
      path.join(local.status().devicesRoot, deviceFilenameForId('shared-device')),
      'utf8'
    ));
    assert.equal(written.revision, 4);
  } finally {
    gate.release();
    await publication;
    await runtime?.stop();
    fixture.cleanup();
  }
});

test('an older reconciliation cannot hide a device published while subscriptions were loading', async () => {
  let reads = 0;
  let localPublished = false;
  let releaseSubscriptions;
  const publishedDeviceCounts = [];
  const local = record('local', 7);
  const noSubscriptions = { winner: null, revisionToken: '', errors: [] };
  const store = {
    paths: () => ({ syncRoot: '/tmp/icloud-test-root' }),
    status: () => ({ supported: true, available: true, state: 'available' }),
    discoverDevices: async () => {
      reads += 1;
      return { records: localPublished ? [local] : [], errors: [] };
    },
    discoverSubscriptions: () => reads === 2
      ? new Promise((resolve) => { releaseSubscriptions = () => resolve(noSubscriptions); })
      : Promise.resolve(noSubscriptions),
    writeDevice: async () => {
      localPublished = true;
      return { revision: 1, skipped: false, visible: true };
    }
  };
  const runtime = createIcloudSyncRuntime({
    store,
    reconcileMs: 0,
    watchFactory: () => ({ close() {} }),
    onStats: (stats) => { publishedDeviceCounts.push(stats.devices.length); }
  });
  await runtime.start();
  const publishedBeforeWrite = publishedDeviceCounts.length;
  const olderReconciliation = runtime.reconcile('watch');
  await waitFor(() => typeof releaseSubscriptions === 'function', 'subscription read to block');
  await runtime.writeDevice(local);
  assert.equal(runtime.getDevices()[0].deviceId, 'local');
  releaseSubscriptions();
  await olderReconciliation;
  assert.equal(runtime.getDevices()[0].deviceId, 'local');
  await waitFor(() => reads === 3, 'fresh reconciliation to run');
  assert.equal(runtime.getDevices()[0].deviceId, 'local');
  assert.ok(publishedDeviceCounts.slice(publishedBeforeWrite).every((count) => count === 1));
  await runtime.stop();
});

test('a remote tombstone suppresses the queued local overlay despite an unrelated read error', async () => {
  const fixture = rootFixture();
  let runtime;
  try {
    const cloudDocsRoot = path.join(fixture.root, 'CloudDocs');
    const localStore = createIcloudSyncStore({
      platform: 'darwin',
      home: fixture.root,
      cloudDocsRoot,
      writerId: 'writer-a'
    });
    const remoteStore = createIcloudSyncStore({
      platform: 'darwin',
      home: fixture.root,
      cloudDocsRoot,
      writerId: 'writer-b'
    });
    let clock = Date.now();
    runtime = createIcloudSyncRuntime({
      store: localStore,
      devicePublishIntervalMs: ICLOUD_DEVICE_PUBLISH_INTERVAL_MS,
      now: () => clock,
      reconcileMs: 0,
      watchFactory: () => ({ close() {} })
    });

    await runtime.start();
    await runtime.writeDevice(record('shared-device', 10));
    const queued = runtime.writeDevice(record('shared-device', 20));
    assert.equal(runtime.getStats().periods.today.totalTokens, 20);
    await remoteStore.deleteDevice('shared-device');
    await fs.promises.writeFile(path.join(localStore.paths().devicesRoot, deviceFilenameForId('other-device')), '{');

    await runtime.reconcile('tombstone');
    assert.equal(runtime.getStatus().lastReconcileErrorCategory, 'invalid-json');
    assert.deepEqual(runtime.getDevices(), []);

    clock += ICLOUD_DEVICE_PUBLISH_INTERVAL_MS;
    await runtime.writeDevice(record('shared-device', 10));
    assert.equal(await queued, false);
    assert.deepEqual(runtime.getDevices().map((entry) => ({
      deviceId: entry.deviceId,
      tokens: entry.periods.today.totalTokens
    })), [{ deviceId: 'shared-device', tokens: 10 }]);
    const republished = await localStore.discoverDevices();
    assert.equal(republished.documents[0].revision, 2);
  } finally {
    await runtime?.stop();
    fixture.cleanup();
  }
});

test('runtime waits for the sync directory to initialize before opening a watcher', async () => {
  let watchCalls = 0;
  const store = {
    paths: () => ({ syncRoot: '/tmp/icloud-test-root' }),
    status: () => ({ supported: true, available: true, state: 'initializing', root: '[redacted]/Token Monitor/sync-v1' }),
    discoverDevices: async () => ({ records: [], errors: [] }),
    discoverSubscriptions: async () => ({ winner: null, revisionToken: '', errors: [] })
  };
  const runtime = createIcloudSyncRuntime({
    store,
    reconcileMs: 0,
    watchFactory: () => { watchCalls += 1; return { close() {} }; }
  });
  await runtime.start();
  assert.equal(watchCalls, 0);
  assert.equal(runtime.getStatus().watcher, 'unavailable');
  await runtime.stop();
});

test('runtime does not recreate a failed watcher until it restarts', async () => {
  let watchCalls = 0;
  let failWatcher;
  const store = {
    paths: () => ({ syncRoot: '/tmp/icloud-test-root' }),
    status: () => ({ supported: true, available: true, state: 'available', root: '[redacted]/Token Monitor/sync-v1' }),
    discoverDevices: async () => ({ records: [], errors: [] }),
    discoverSubscriptions: async () => ({ winner: null, revisionToken: '', errors: [] })
  };
  const runtime = createIcloudSyncRuntime({
    store,
    debounceMs: 60_000,
    reconcileMs: 0,
    watchFactory: (_root, _onChange, onError) => {
      watchCalls += 1;
      failWatcher = onError;
      return { close() {} };
    }
  });

  await runtime.start();
  assert.equal(watchCalls, 1);
  assert.equal(typeof failWatcher, 'function');
  failWatcher(Object.assign(new Error('watch budget exhausted'), { code: 'ENOSPC' }));
  await runtime.reconcile('after-watcher-error');
  assert.equal(watchCalls, 1);

  await runtime.stop();
  await runtime.start();
  assert.equal(watchCalls, 2);
  await runtime.stop();
});

test('runtime retains the last-good aggregate when iCloud Drive disappears', async () => {
  const fixture = rootFixture();
  try {
    const store = createIcloudSyncStore({
      platform: 'darwin', home: fixture.root, cloudDocsRoot: path.join(fixture.root, 'CloudDocs'), writerId: 'writer-a'
    });
    const runtime = createIcloudSyncRuntime({ store, reconcileMs: 0, watchFactory: () => ({ close() {} }) });
    await runtime.start();
    await runtime.writeDevice(record('mac-a', 42));
    fs.rmSync(path.join(fixture.root, 'CloudDocs'), { recursive: true, force: true });
    await runtime.reconcile('periodic');
    assert.equal(runtime.getStats().periods.today.totalTokens, 42);
    assert.equal(runtime.getStatus().availability, 'unavailable');
    assert.equal(runtime.getStatus().state, 'waiting');
    await runtime.stop();
  } finally {
    fixture.cleanup();
  }
});

test('an unavailable iCloud root does not hide a collected record after its first write fails', async () => {
  const fixture = rootFixture();
  try {
    const store = createIcloudSyncStore({
      platform: 'darwin', home: fixture.root, cloudDocsRoot: path.join(fixture.root, 'CloudDocs'), writerId: 'writer-a'
    });
    const runtime = createIcloudSyncRuntime({ store, reconcileMs: 0, watchFactory: () => ({ close() {} }) });
    await runtime.start();
    fs.rmSync(path.join(fixture.root, 'CloudDocs'), { recursive: true, force: true });
    assert.equal(await runtime.writeDevice(record('mac-a', 42)), false);
    assert.equal(runtime.getStats().periods.today.totalTokens, 42);
    await runtime.reconcile('periodic');
    assert.equal(runtime.getStatus().availability, 'unavailable');
    assert.equal(runtime.getStats().periods.today.totalTokens, 42);
    await runtime.stop();
  } finally {
    fixture.cleanup();
  }
});

test('a successful reconciliation clears the current diagnostic error', async () => {
  let emitError = true;
  let currentStoreError = 'invalid-json';
  let clearCalls = 0;
  const store = {
    paths: () => ({ syncRoot: '/tmp/icloud-test-root' }),
    status: () => ({
      supported: true,
      available: true,
      state: 'available',
      root: '[redacted]/Token Monitor/sync-v1',
      lastErrorCategory: currentStoreError
    }),
    clearError: () => {
      clearCalls += 1;
      currentStoreError = '';
    },
    discoverDevices: async () => ({ records: [], errors: emitError ? [{ category: 'invalid-json' }] : [] }),
    discoverSubscriptions: async () => ({ winner: null, revisionToken: '', errors: [] }),
    writeDevice: async () => ({ revision: 1, skipped: false, visible: true })
  };
  const runtime = createIcloudSyncRuntime({ store, reconcileMs: 0, watchFactory: () => ({ close() {} }) });
  await runtime.start();
  assert.equal(runtime.getStatus().lastErrorCategory, 'invalid-json');
  await runtime.writeDevice(record('local', 1));
  assert.equal(runtime.getStatus().lastErrorCategory, 'invalid-json', 'a local write does not clear an unvalidated read error');
  emitError = false;
  await runtime.reconcile('recovered');
  assert.equal(runtime.getStatus().lastErrorCategory, '');
  assert.equal(runtime.getStatus().lastReconcileErrorCategory, '');
  assert.equal(clearCalls, 1);
  await runtime.stop();
});

test('generation fencing discards a read that completes after stop', async () => {
  const recordValue = record('late', 9);
  let resolveRead;
  const store = {
    paths: () => ({ syncRoot: '/tmp/icloud-test-root' }),
    status: () => ({ supported: true, available: true, state: 'available', root: '[redacted]/Token Monitor/sync-v1' }),
    discoverDevices: () => new Promise((resolve) => { resolveRead = () => resolve({ records: [recordValue], errors: [] }); }),
    discoverSubscriptions: async () => ({ winner: null, revisionToken: '', errors: [] })
  };
  let published = 0;
  const runtime = createIcloudSyncRuntime({
    store,
    reconcileMs: 0,
    watchFactory: () => ({ close() {} }),
    onStats: () => { published += 1; }
  });
  const started = runtime.start();
  await new Promise((resolve) => setImmediate(resolve));
  const stopping = runtime.stop();
  let stopSettled = false;
  stopping.then(() => { stopSettled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopSettled, false);
  resolveRead();
  await Promise.all([started, stopping]);
  assert.equal(published, 0);
  assert.equal(runtime.getDevices().length, 0);
});

test('a restarted runtime does not let the old reconcile promise clear the new generation', async () => {
  const firstRecord = record('old-generation', 1);
  const secondRecord = record('new-generation', 2);
  let reads = 0;
  let resolveFirstRead;
  const store = {
    paths: () => ({ syncRoot: '/tmp/icloud-test-root' }),
    status: () => ({ supported: true, available: true, state: 'available', root: '[redacted]/Token Monitor/sync-v1' }),
    discoverDevices: () => {
      reads += 1;
      if (reads === 1) return new Promise((resolve) => { resolveFirstRead = () => resolve({ records: [firstRecord], errors: [] }); });
      return Promise.resolve({ records: [secondRecord], errors: [] });
    },
    discoverSubscriptions: async () => ({ winner: null, revisionToken: '', errors: [] })
  };
  const runtime = createIcloudSyncRuntime({
    store,
    reconcileMs: 0,
    watchFactory: () => ({ close() {} })
  });
  const firstStart = runtime.start();
  await new Promise((resolve) => setImmediate(resolve));
  const firstStop = runtime.stop();
  resolveFirstRead();
  await firstStop;
  await runtime.start();
  assert.equal(runtime.getDevices()[0].deviceId, 'new-generation');
  await firstStart;
  assert.equal(runtime.getDevices()[0].deviceId, 'new-generation');
  await runtime.stop();
});

test('a late device write from a stopped generation cannot repaint the restarted runtime', async () => {
  const firstRecord = record('late-generation', 7);
  let resolveWrite;
  const store = {
    paths: () => ({ syncRoot: '/tmp/icloud-test-root' }),
    status: () => ({ supported: true, available: true, state: 'available', root: '[redacted]/Token Monitor/sync-v1' }),
    discoverDevices: async () => ({ records: [], errors: [] }),
    discoverSubscriptions: async () => ({ winner: null, revisionToken: '', errors: [] }),
    writeDevice: () => new Promise((resolve) => { resolveWrite = resolve; })
  };
  const runtime = createIcloudSyncRuntime({
    store,
    reconcileMs: 0,
    watchFactory: () => ({ close() {} })
  });
  await runtime.start();
  const pendingWrite = runtime.writeDevice(firstRecord);
  await new Promise((resolve) => setImmediate(resolve));
  const stopping = runtime.stop();
  await new Promise((resolve) => setImmediate(resolve));
  resolveWrite();
  await stopping;
  assert.equal(await pendingWrite, false);
  await runtime.start();
  assert.equal(runtime.getDevices().length, 0);
  await runtime.stop();
});

test('runtime stop waits for reconciliation, closes the store once, and is idempotent', async () => {
  let resolveDevices;
  let closeCalls = 0;
  const store = {
    paths: () => ({ syncRoot: '/tmp/icloud-test-root' }),
    status: () => ({ supported: true, available: true, state: 'available', root: '[redacted]/Token Monitor/sync-v1' }),
    discoverDevices: () => new Promise((resolve) => { resolveDevices = resolve; }),
    discoverSubscriptions: async () => ({ winner: null, revisionToken: '', errors: [] }),
    close: () => { closeCalls += 1; return Promise.resolve(); }
  };
  const runtime = createIcloudSyncRuntime({
    store,
    reconcileMs: 0,
    watchFactory: () => ({ close() {} })
  });
  const starting = runtime.start();
  await new Promise((resolve) => setImmediate(resolve));
  const firstStop = runtime.stop();
  const secondStop = runtime.stop();
  assert.strictEqual(firstStop, secondStop);
  assert.equal(closeCalls, 1);
  let stopSettled = false;
  firstStop.then(() => { stopSettled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopSettled, false);
  resolveDevices({ records: [], errors: [] });
  await Promise.all([starting, firstStop]);
  assert.equal(stopSettled, true);
  assert.equal(runtime.getStatus().state, 'stopped');
  await runtime.stop();
  assert.equal(closeCalls, 1);
});

test('main awaits old iCloud runtime teardown before mode or sink replacement', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'electron', 'main.js'), 'utf8');
  const startIcloud = main.slice(
    main.indexOf('async function startIcloudCollector()'),
    main.indexOf('\nfunction startSyncCollector()', main.indexOf('async function startIcloudCollector()'))
  );
  const restart = main.slice(
    main.indexOf('function restartDeviceRuntimeForMode()'),
    main.indexOf('\nfunction usageCollectorNameForMode()', main.indexOf('function restartDeviceRuntimeForMode()'))
  );
  assert.match(restart, /if \(settings\.hubMode === 'icloud'\) \{\s*return startIcloudCollector\(\)\.catch\(\(error\) => \{/);
  assert.match(restart, /recordDiagnosticEvent\(\{ subsystem: 'icloud', code: 'icloud-start-failed' \}\)/);
  assert.match(startIcloud, /catch \(error\) \{[\s\S]*if \(icloudRuntimeHandle === runtime\)[\s\S]*icloudRuntimeHandle = null;[\s\S]*await runtime\.stop\(\)/);
  assert.match(startIcloud, /devicePublishIntervalMs: ICLOUD_DEVICE_PUBLISH_INTERVAL_MS/);
  assert.match(startIcloud, /syncUploadIntervalMs: 0/);
  assert.doesNotMatch(main, /void icloudRuntimeHandle\.stop\(\)/);
});

test('runtime quiescence prevents an old device write from landing after replacement', async () => {
  const fixture = rootFixture();
  try {
    const cloudDocsRoot = path.join(fixture.root, 'CloudDocs');
    const ledgerPath = path.join(fixture.root, 'revision-ledger.json');
    const blockedFs = blockingWriteFs();
    const storeA = createIcloudSyncStore({
      platform: 'darwin',
      home: fixture.root,
      cloudDocsRoot,
      writerId: 'writer-a',
      revisionLedgerPath: ledgerPath,
      fsApi: blockedFs.api
    });
    const runtimeA = createIcloudSyncRuntime({
      store: storeA,
      reconcileMs: 0,
      watchFactory: () => ({ close() {} })
    });
    await runtimeA.start();
    await runtimeA.writeDevice(record('shared-device', 1));

    blockedFs.enable();
    const oldWrite = runtimeA.writeDevice(record('shared-device', 2));
    await waitFor(blockedFs.isBlocked, 'old device write to block');
    const stopping = runtimeA.stop();
    let replacementStarted = false;
    const storeB = createIcloudSyncStore({
      platform: 'darwin',
      home: fixture.root,
      cloudDocsRoot,
      writerId: 'writer-b',
      revisionLedgerPath: ledgerPath
    });
    const runtimeB = createIcloudSyncRuntime({
      store: storeB,
      reconcileMs: 0,
      watchFactory: () => ({ close() {} })
    });
    const replacement = (async () => {
      await stopping;
      replacementStarted = true;
      await runtimeB.start();
      const oldDocument = JSON.parse(await fs.promises.readFile(
        path.join(storeB.status().devicesRoot, deviceFilenameForId('shared-device')),
        'utf8'
      ));
      assert.equal(oldDocument.revision, 2);
      await runtimeB.writeDevice(record('shared-device', 9));
    })();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(replacementStarted, false);

    blockedFs.release();
    assert.equal(await oldWrite, false);
    await replacement;
    const final = await storeB.discoverDevices();
    assert.equal(final.records[0].periods.today.totalTokens, 9);
    assert.equal(final.documents[0].revision, 3);
    await runtimeB.stop();
  } finally {
    fixture.cleanup();
  }
});

test('runtime quiescence drains a pending subscription write before replacement', async () => {
  const fixture = rootFixture();
  try {
    const cloudDocsRoot = path.join(fixture.root, 'CloudDocs');
    const ledgerPath = path.join(fixture.root, 'revision-ledger.json');
    const subscriptionFilename = writerFilenameForId('writer-a');
    let releaseSubscriptionWrite;
    let subscriptionWriteBlocked = false;
    const storeA = createIcloudSyncStore({
      platform: 'darwin', home: fixture.root, cloudDocsRoot, writerId: 'writer-a', revisionLedgerPath: ledgerPath,
      fsApi: {
        ...fs.promises,
        rename: async (from, to) => {
          if (String(to).endsWith(subscriptionFilename)) {
            subscriptionWriteBlocked = true;
            await new Promise((resolve) => { releaseSubscriptionWrite = resolve; });
          }
          return fs.promises.rename(from, to);
        }
      }
    });
    const runtimeA = createIcloudSyncRuntime({ store: storeA, reconcileMs: 0, watchFactory: () => ({ close() {} }) });
    await runtimeA.start();
    const subscription = (id) => ({
      id, provider: 'codex', planName: 'Test', amountMinor: 100, currency: 'USD', interval: 'month',
      intervalCount: 1, startDate: '2026-01-01', topUps: [], autoRenew: true,
      updatedAt: '2026-09-06T10:00:00.000Z'
    });
    const oldSave = runtimeA.saveSubscriptions([subscription('old')], '');
    await waitFor(() => subscriptionWriteBlocked, 'old subscription write to block');
    const stopping = runtimeA.stop();
    // Different writers keep separate local ledgers; sharing the injected
    // ledger would make B claim A's unseen in-flight subscription snapshot.
    const storeB = createIcloudSyncStore({
      platform: 'darwin', home: fixture.root, cloudDocsRoot, writerId: 'writer-b',
      revisionLedgerPath: path.join(fixture.root, 'writer-b-revision-ledger.json')
    });
    const runtimeB = createIcloudSyncRuntime({ store: storeB, reconcileMs: 0, watchFactory: () => ({ close() {} }) });
    const replacement = (async () => {
      await stopping;
      await runtimeB.start();
      const current = runtimeB.getSubscriptions();
      assert.equal(current.subscriptions[0].id, 'old');
      await runtimeB.saveSubscriptions([subscription('new')], current.revisionToken);
    })();
    releaseSubscriptionWrite();
    await assert.rejects(oldSave, { code: 'icloud_stopped' });
    await replacement;
    assert.equal(runtimeB.getSubscriptions().subscriptions[0].id, 'new');
    assert.equal(runtimeB.getSubscriptions().revision.counter, 2);
    await runtimeB.stop();
  } finally {
    fixture.cleanup();
  }
});

test('runtime quiescence drains a pending deletion before replacement', async () => {
  const fixture = rootFixture();
  try {
    const cloudDocsRoot = path.join(fixture.root, 'CloudDocs');
    const ledgerPath = path.join(fixture.root, 'revision-ledger.json');
    const blockedFs = blockingWriteFs();
    const storeA = createIcloudSyncStore({
      platform: 'darwin', home: fixture.root, cloudDocsRoot, writerId: 'writer-a', revisionLedgerPath: ledgerPath, fsApi: blockedFs.api
    });
    const runtimeA = createIcloudSyncRuntime({ store: storeA, reconcileMs: 0, watchFactory: () => ({ close() {} }) });
    await runtimeA.start();
    await runtimeA.writeDevice(record('shared-delete', 1));
    blockedFs.enable();
    const oldDelete = storeA.deleteDevice('shared-delete');
    await waitFor(blockedFs.isBlocked, 'old deletion to block');
    const stopping = runtimeA.stop();
    const storeB = createIcloudSyncStore({
      platform: 'darwin', home: fixture.root, cloudDocsRoot, writerId: 'writer-b', revisionLedgerPath: ledgerPath
    });
    const runtimeB = createIcloudSyncRuntime({ store: storeB, reconcileMs: 0, watchFactory: () => ({ close() {} }) });
    let replacementStarted = false;
    const replacement = (async () => {
      await stopping;
      replacementStarted = true;
      await runtimeB.start();
      await runtimeB.writeDevice(record('shared-delete', 9));
    })();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(replacementStarted, false);
    blockedFs.release();
    await oldDelete;
    await replacement;
    const final = await storeB.discoverDevices();
    assert.equal(final.records[0].periods.today.totalTokens, 9);
    assert.equal(final.documents[0].revision, 2);
    const tombstone = JSON.parse(await fs.promises.readFile(
      path.join(storeB.status().deletionsRoot, writerFilenameForId('writer-a')),
      'utf8'
    ));
    assert.equal(tombstone.deletions[0].targetDeviceRevision, 1);
    await runtimeB.stop();
  } finally {
    fixture.cleanup();
  }
});

test('runtime manual deletion refuses a live device while internal cleanup still works', async () => {
  const fixture = rootFixture();
  let runtime;
  try {
    const store = createIcloudSyncStore({
      platform: 'darwin', home: fixture.root, cloudDocsRoot: path.join(fixture.root, 'CloudDocs'), writerId: 'writer-a'
    });
    runtime = createIcloudSyncRuntime({ store, reconcileMs: 0, watchFactory: () => ({ close() {} }) });
    await runtime.start();
    await runtime.writeDevice(record('mac-a', 1));
    await assert.rejects(() => runtime.deleteDevice('mac-a'), { code: 'device_not_stale' });
    assert.deepEqual((await store.discoverDevices()).records.map((entry) => entry.deviceId), ['mac-a']);
    await runtime.writeDevice(record('mac-b', 2), { retiredDeviceIds: ['mac-a'] });
    assert.deepEqual((await store.discoverDevices()).records.map((entry) => entry.deviceId), ['mac-b']);
  } finally {
    await runtime?.stop();
    fixture.cleanup();
  }
});

test('a temporarily missing subscription file keeps the last-good winner', async () => {
  const fixture = rootFixture();
  try {
    const store = createIcloudSyncStore({
      platform: 'darwin', home: fixture.root, cloudDocsRoot: path.join(fixture.root, 'CloudDocs'), writerId: 'writer-a'
    });
    const subscription = {
      id: 'one', provider: 'codex', planName: 'Test', amountMinor: 100, currency: 'USD', interval: 'month',
      intervalCount: 1, startDate: '2026-01-01', topUps: [], autoRenew: true,
      updatedAt: '2026-09-06T10:00:00.000Z'
    };
    let published = [];
    const runtime = createIcloudSyncRuntime({
      store,
      reconcileMs: 0,
      watchFactory: () => ({ close() {} }),
      onSubscriptions: (document) => { published.push(document); }
    });
    await runtime.start();
    await runtime.saveSubscriptions([subscription], '');
    published = [];
    fs.rmSync(path.join(store.status().subscriptionsRoot, writerFilenameForId('writer-a')));
    await runtime.reconcile('watch');
    assert.equal(published.length, 0);
    assert.equal(runtime.getSubscriptions().subscriptions[0].id, 'one');
    await runtime.stop();
  } finally {
    fixture.cleanup();
  }
});

test('an explicit empty subscription snapshot publishes an authoritative clear', async () => {
  const fixture = rootFixture();
  try {
    const store = createIcloudSyncStore({
      platform: 'darwin', home: fixture.root, cloudDocsRoot: path.join(fixture.root, 'CloudDocs'), writerId: 'writer-a'
    });
    const subscription = {
      id: 'one', provider: 'codex', planName: 'Test', amountMinor: 100, currency: 'USD', interval: 'month',
      intervalCount: 1, startDate: '2026-01-01', topUps: [], autoRenew: true,
      updatedAt: '2026-09-06T10:00:00.000Z'
    };
    const published = [];
    const runtime = createIcloudSyncRuntime({
      store,
      reconcileMs: 0,
      watchFactory: () => ({ close() {} }),
      onSubscriptions: (document) => { published.push(document); }
    });
    await runtime.start();
    const initial = await runtime.saveSubscriptions([subscription], '');
    published.length = 0;
    await runtime.saveSubscriptions([], initial.revisionToken);
    assert.equal(published.at(-1).subscriptions.length, 0);
    assert.equal(runtime.getSubscriptions().subscriptions.length, 0);
    await runtime.stop();
  } finally {
    fixture.cleanup();
  }
});

test('runtime keeps the empty-snapshot distinction across a restart with no subscription winner', async () => {
  const fixture = rootFixture();
  try {
    const store = createIcloudSyncStore({
      platform: 'darwin', home: fixture.root, cloudDocsRoot: path.join(fixture.root, 'CloudDocs'), writerId: 'writer-a'
    });
    const subscription = {
      id: 'one', provider: 'codex', planName: 'Test', amountMinor: 100, currency: 'USD', interval: 'month',
      intervalCount: 1, startDate: '2026-01-01', topUps: [], autoRenew: true,
      updatedAt: '2026-09-06T10:00:00.000Z'
    };
    const runtime = createIcloudSyncRuntime({ store, reconcileMs: 0, watchFactory: () => ({ close() {} }) });
    await runtime.start();
    await runtime.saveSubscriptions([subscription], '');
    const subscriptionPath = path.join(store.status().subscriptionsRoot, writerFilenameForId('writer-a'));
    await fs.promises.unlink(subscriptionPath);
    await runtime.stop();

    const restartedStore = createIcloudSyncStore({
      platform: 'darwin', home: fixture.root, cloudDocsRoot: path.join(fixture.root, 'CloudDocs'), writerId: 'writer-a'
    });
    const restarted = createIcloudSyncRuntime({
      store: restartedStore, reconcileMs: 0, watchFactory: () => ({ close() {} })
    });
    await restarted.start();
    assert.equal(restarted.getSubscriptions(), null);
    assert.equal((await restartedStore.discoverSubscriptions()).winner, null);
    await restarted.stop();
  } finally {
    fixture.cleanup();
  }
});

test('a stale subscription save refreshes the deterministic winner before rejecting', async () => {
  const fixture = rootFixture();
  try {
    const first = createIcloudSyncStore({
      platform: 'darwin', home: fixture.root, cloudDocsRoot: path.join(fixture.root, 'CloudDocs'), writerId: 'writer-a'
    });
    const second = createIcloudSyncStore({
      platform: 'darwin', home: fixture.root, cloudDocsRoot: path.join(fixture.root, 'CloudDocs'), writerId: 'writer-b'
    });
    const subscription = (id) => ({
      id, provider: 'codex', planName: 'Test', amountMinor: 100, currency: 'USD', interval: 'month',
      intervalCount: 1, startDate: '2026-01-01', topUps: [], autoRenew: true,
      updatedAt: '2026-09-06T10:00:00.000Z'
    });
    const runtime = createIcloudSyncRuntime({ store: first, reconcileMs: 0, watchFactory: () => ({ close() {} }) });
    await runtime.start();
    const initial = await runtime.saveSubscriptions([subscription('one')], '');
    const base = initial.revisionToken;
    await second.writeSubscriptions([subscription('two')], { baseRevision: (await second.discoverSubscriptions()).revisionToken });
    await assert.rejects(
      runtime.saveSubscriptions([subscription('stale')], base),
      { code: 'stale_write' }
    );
    assert.equal(runtime.getSubscriptions().subscriptions[0].id, 'two');
    await runtime.stop();
  } finally {
    fixture.cleanup();
  }
});

function retainIdentity(previous, next) {
  const vm = require('node:vm');
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const source = main.slice(main.indexOf('function retainIcloudDeviceIdentity('), main.indexOf('async function startIcloudCollector()'));
  vm.runInNewContext(`${source}\nretainIcloudDeviceIdentity(previous, next);`, { previous, next });
  return next;
}

test('settings identity handoff survives restart and hides a temporarily missing former record', async () => {
  const fixture = rootFixture();
  let runtime;
  try {
    const options = {
      platform: 'darwin', home: fixture.root, cloudDocsRoot: path.join(fixture.root, 'CloudDocs'),
      revisionLedgerPath: path.join(fixture.root, 'revisions.json')
    };
    const firstStore = createIcloudSyncStore({ ...options, writerId: 'mac-a' });
    await firstStore.writeDevice(record('mac-a', 42));
    const oldPath = path.join(firstStore.paths().devicesRoot, deviceFilenameForId('mac-a'));
    const oldDocument = fs.readFileSync(oldPath);
    await firstStore.close();
    const settings = JSON.parse(JSON.stringify(retainIdentity(
      { hubMode: 'icloud', deviceId: 'mac-a' },
      { hubMode: 'icloud', deviceId: 'mac-b', icloudRetiredDeviceIds: ['untrusted'] }
    )));
    assert.deepEqual(settings.icloudRetiredDeviceIds, ['mac-a']);
    fs.unlinkSync(oldPath);
    const store = createIcloudSyncStore({ ...options, writerId: 'mac-a' });
    runtime = createIcloudSyncRuntime({ store, reconcileMs: 0, watchFactory: () => null });
    await runtime.start();
    assert.equal(await runtime.writeDevice(record('mac-b', 42), { retiredDeviceIds: settings.icloudRetiredDeviceIds }), true);
    fs.writeFileSync(oldPath, oldDocument);
    await runtime.reconcile('old-file-reappears');
    assert.deepEqual(runtime.getDevices().map((entry) => entry.deviceId), ['mac-b']);
    assert.equal(runtime.getStats().periods.today.totalTokens, 42);
    assert.equal(runtime.getStats().periods.allTime.totalTokens, 42);
    const reader = createIcloudSyncStore({ ...options, writerId: 'remote' });
    assert.deepEqual((await reader.discoverDevices()).records.map((entry) => entry.deviceId), ['mac-b']);
  } finally {
    await runtime?.stop();
    fixture.cleanup();
  }
});

test('iCloud writer identity persists before startup and cannot be patched from the renderer', () => {
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const start = main.slice(main.indexOf('async function startIcloudCollector()'), main.indexOf('\nfunction startSyncCollector()', main.indexOf('async function startIcloudCollector()')));
  assert.match(start, /if \(!settings\.icloudWriterId\) \{\s*settings\.icloudWriterId = settings\.deviceId;\s*if \(!saveSettings\(\)\) throw/);
  assert.match(start, /writerId: settings\.icloudWriterId/);
  assert.equal(Object.hasOwn(renderSettings({ icloudWriterId: 'private' }), 'icloudWriterId'), false);
  const patchStart = main.indexOf('function applySettingsPatch(');
  assert.ok(patchStart >= 0);
  const patch = main.slice(patchStart);
  assert.match(patch, /delete normalizedPatch\.icloudWriterId/);
  assert.match(patch, /icloudWriterId: String\(settings\.icloudWriterId \|\| ''\)/);
});

test('failed replacement keeps the old cloud record and failed cleanup retries on an unchanged publish', async () => {
  const fixture = rootFixture();
  let runtime;
  try {
    const cloudDocsRoot = path.join(fixture.root, 'CloudDocs');
    let failure = '';
    const store = createIcloudSyncStore({
      platform: 'darwin', home: fixture.root, cloudDocsRoot, writerId: 'writer', staleAfterMs: 600_000,
      fsApi: { ...fs.promises, rename: async (from, to) => {
        if ((failure === 'publish' && to.endsWith(deviceFilenameForId('mac-b')))
          || (failure === 'cleanup' && path.dirname(to).endsWith('deletions'))) {
          throw Object.assign(new Error('test write failure'), { code: 'EIO' });
        }
        return fs.promises.rename(from, to);
      } }
    });
    await store.writeDevice(record('mac-a', 42));
    runtime = createIcloudSyncRuntime({ store, reconcileMs: 0, watchFactory: () => null });
    await runtime.start();
    const snapshot = record('mac-b', 50);
    snapshot.history.summary.activeDaysComplete = true;
    const source = { hubMode: 'icloud', icloudSync: runtime, localDevice: snapshot };
    const shared = async () => (await resolveLeaderboardDevices(source, 'mac-b')).map(row => [row.deviceId, row.history.daily[0].tokens]);
    const options = { retiredDeviceIds: ['mac-a'] };
    failure = 'publish';
    assert.equal(await runtime.writeDevice(snapshot, options), false);
    assert.deepEqual((await store.discoverDevices()).records.map((entry) => entry.deviceId), ['mac-a']);
    assert.equal(runtime.getStats().periods.allTime.totalTokens, 42);
    assert.deepEqual(await shared(), [], 'do not relay the former ID or overlay its replacement');
    failure = 'cleanup';
    assert.equal(await runtime.writeDevice(snapshot, options), false);
    assert.equal((await store.discoverDevices()).records.length, 2);
    assert.equal(runtime.getStats().periods.allTime.totalTokens, 42);
    await runtime.reconcile('cleanup-still-failing');
    assert.equal(runtime.getStats().periods.today.totalTokens, 42);
    assert.equal(runtime.getStats().periods.allTime.totalTokens, 42);
    assert.deepEqual(await shared(), [], 'both copies on disk still represent one pending device');
    assert.equal(leaderboardHistoryState(source, 'mac-b'), 'loading');
    failure = '';
    assert.equal(await runtime.writeDevice(snapshot, options), true);
    assert.deepEqual(await shared(), [['mac-b', 50]]);
    assert.equal(leaderboardHistoryState(source, 'mac-b'), 'ready');
    assert.deepEqual(runtime.getDevices().map((entry) => entry.deviceId), ['mac-b']);
    assert.equal(runtime.getStats().periods.allTime.totalTokens, 50);
  } finally {
    await runtime?.stop();
    fixture.cleanup();
  }
});

test('successive settings edits retain all former identities and ignore renderer cleanup state', () => {
  const a = { hubMode: 'icloud', deviceId: 'mac-a' };
  const b = retainIdentity(a, { hubMode: 'icloud', deviceId: 'mac-b' });
  const c = retainIdentity(b, { hubMode: 'icloud', deviceId: 'mac-c', icloudRetiredDeviceIds: [] });
  assert.deepEqual(Array.from(c.icloudRetiredDeviceIds), ['mac-a', 'mac-b']);
  const reverted = retainIdentity(c, { hubMode: 'icloud', deviceId: 'mac-a' });
  assert.deepEqual(Array.from(reverted.icloudRetiredDeviceIds), ['mac-a', 'mac-b', 'mac-c']);
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const patchStart = main.indexOf('function applySettingsPatch(');
  assert.ok(patchStart >= 0);
  const handler = main.slice(patchStart);
  assert.ok(handler.indexOf('retainIcloudDeviceIdentity(previousSettingsState, settings)') < handler.indexOf('saveSettings({ throwOnError: true })'));
  assert.match(main, /runtime.writeDevice\(visibleSummary, \{ retiredDeviceIds \}\)/);
});

test('a reconciliation started before identity cleanup cannot resurrect the retired record', async () => {
  const fixture = rootFixture();
  let runtime;
  let release = () => {};
  try {
    const store = createIcloudSyncStore({
      platform: 'darwin', home: fixture.root, cloudDocsRoot: path.join(fixture.root, 'CloudDocs'), writerId: 'writer'
    });
    await store.writeDevice(record('mac-a', 42));
    let blocked = false;
    let entered = false;
    const gate = new Promise((resolve) => { release = resolve; });
    runtime = createIcloudSyncRuntime({
      store: { ...store, discoverSubscriptions: async () => {
        if (blocked) { entered = true; await gate; }
        return store.discoverSubscriptions();
      } },
      reconcileMs: 0, watchFactory: () => null
    });
    await runtime.start();
    blocked = true;
    const pending = runtime.reconcile('before-handoff');
    await waitFor(() => entered);
    assert.equal(await runtime.writeDevice(record('mac-b', 42), { retiredDeviceIds: ['mac-a'] }), true);
    assert.equal(runtime.getStats().periods.allTime.totalTokens, 42);
    release();
    await pending;
    assert.deepEqual(runtime.getDevices().map((entry) => entry.deviceId), ['mac-b']);
    assert.equal(runtime.getStats().periods.allTime.totalTokens, 42);
    // Reverting the setting must publish above the old tombstone and must never
    // delete the current ID even if it is still in the persisted cleanup list.
    assert.equal(await runtime.writeDevice(record('mac-a', 42), { retiredDeviceIds: ['mac-a', 'mac-b'] }), true);
    assert.deepEqual(runtime.getDevices().map((entry) => entry.deviceId), ['mac-a']);
    assert.equal(runtime.getStats().periods.allTime.totalTokens, 42);
  } finally {
    release();
    await runtime?.stop();
    fixture.cleanup();
  }
});

test('restart keeps an unfinished multi-ID handoff out of the aggregate until matching cleanup', async () => {
  const fixture = rootFixture();
  let runtime;
  try {
    const store = createIcloudSyncStore({
      platform: 'darwin', home: fixture.root, cloudDocsRoot: path.join(fixture.root, 'CloudDocs'), writerId: 'writer'
    });
    for (const id of ['mac-a', 'mac-b', 'mac-c']) await store.writeDevice(record(id, 42));
    runtime = createIcloudSyncRuntime({
      store, deviceId: 'mac-c', retiredDeviceIds: ['mac-a', 'mac-b'],
      reconcileMs: 0, watchFactory: () => null
    });
    await runtime.start();
    assert.equal(runtime.getStats().periods.today.totalTokens, 42);
    assert.equal(runtime.getStats().periods.allTime.totalTokens, 42);
    assert.deepEqual(runtime.getDevices({ omitPendingHandoff: true }), []);
    // A write without the matching cleanup is not proof the handoff completed.
    await runtime.writeDevice(record('mac-c', 42));
    await runtime.reconcile('still-pending');
    assert.equal(runtime.getStats().periods.allTime.totalTokens, 42);
    await runtime.writeDevice(record('mac-c', 42), { retiredDeviceIds: ['mac-a', 'mac-b'] });
    assert.deepEqual(runtime.getDevices().map((entry) => entry.deviceId), ['mac-c']);
    assert.equal(runtime.getStats().periods.allTime.totalTokens, 42);
  } finally {
    await runtime?.stop();
    fixture.cleanup();
  }
});

test('leaving iCloud retains its identity through Local and Hub edits until iCloud publication', async () => {
  const fixture = rootFixture();
  let runtime;
  try {
    const store = createIcloudSyncStore({
      platform: 'darwin', home: fixture.root, cloudDocsRoot: path.join(fixture.root, 'CloudDocs'), writerId: 'writer'
    });
    await store.writeDevice(record('mac-a', 42));
    const local = retainIdentity({ hubMode: 'icloud', deviceId: 'mac-a' }, { hubMode: 'local', deviceId: 'mac-a' });
    const sameId = retainIdentity(local, { hubMode: 'icloud', deviceId: 'mac-a' });
    assert.deepEqual(Array.from(sameId.icloudRetiredDeviceIds), ['mac-a']);
    runtime = createIcloudSyncRuntime({
      store: { discoverDevices: () => store.discoverDevices() },
      deviceId: sameId.deviceId, retiredDeviceIds: sameId.icloudRetiredDeviceIds,
      reconcileMs: 0, watchFactory: () => null
    });
    await runtime.start();
    assert.deepEqual(runtime.getDevices({ omitPendingHandoff: true }).map(row => row.deviceId), ['mac-a']);
    await runtime.stop();
    const edited = retainIdentity(local, { hubMode: 'local', deviceId: 'mac-b' });
    const hub = retainIdentity(edited, { hubMode: 'client', deviceId: 'mac-b' });
    const returned = JSON.parse(JSON.stringify(retainIdentity(hub, { hubMode: 'icloud', deviceId: 'mac-b' })));
    assert.deepEqual(returned.icloudRetiredDeviceIds, ['mac-a']);
    assert.deepEqual((await store.discoverDevices()).records.map((entry) => entry.deviceId), ['mac-a']);
    runtime = createIcloudSyncRuntime({
      store, deviceId: returned.deviceId, retiredDeviceIds: returned.icloudRetiredDeviceIds,
      reconcileMs: 0, watchFactory: () => null
    });
    await runtime.start();
    assert.equal(await runtime.writeDevice(record(returned.deviceId, 42), {
      retiredDeviceIds: returned.icloudRetiredDeviceIds
    }), true);
    assert.deepEqual((await store.discoverDevices()).records.map((entry) => entry.deviceId), ['mac-b']);
    assert.equal(runtime.getStats().periods.today.totalTokens, 42);
    assert.equal(runtime.getStats().periods.allTime.totalTokens, 42);
  } finally {
    await runtime?.stop();
    fixture.cleanup();
  }
});
