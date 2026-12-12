'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { createLimitsUploadBatcher } = require('../../src/shared/usage/limitsUploadBatcher');

function createManualTimers() {
  let nowMs = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    setTimeout(fn, delayMs) {
      const id = nextId++;
      timers.set(id, { fn, dueAt: nowMs + delayMs });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    async advance(ms) {
      nowMs += ms;
      for (;;) {
        const due = Array.from(timers.entries())
          .filter(([, timer]) => timer.dueAt <= nowMs)
          .sort((a, b) => a[1].dueAt - b[1].dueAt);
        if (due.length === 0) break;
        const [id, timer] = due[0];
        timers.delete(id);
        timer.fn();
        await Promise.resolve();
      }
    },
    timerCount() {
      return timers.size;
    }
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function hostCollectorHarness(overrides = {}) {
  const main = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'electron', 'main.js'), 'utf8');
  const start = main.indexOf('function startHostCollector()');
  const end = main.indexOf('\nfunction stopHostStats()', start);
  assert.ok(start >= 0 && end > start, 'startHostCollector bounds not found');

  const timers = createManualTimers();
  const ingests = [];
  const seeded = [];
  const logs = [];
  let runtime = null;
  let saveCalls = 0;
  let prepareImpl = overrides.prepareUpload || (async () => ({
    identity: 'id-1',
    signal: { aborted: false },
    syncSessionTitles: false,
    sessionTitleSyncGeneration: 1
  }));
  let ingestImpl = overrides.ingest || (async (payload) => {
    ingests.push(payload);
  });

  const context = {
    console: { log: (message) => logs.push(String(message)) },
    Promise,
    JSON,
    Date,
    deviceRuntimeHandle: null,
    lastCollectedDevice: null,
    settings: { lastPostedDeviceId: 'local', deviceId: 'local' },
    embeddedHub: {
      hub: {
        ingest: (payload) => ingestImpl(payload)
      }
    },
    createLimitsUploadBatcher: (sink) => createLimitsUploadBatcher(sink, timers),
    stopSyncCollector: () => {
      if (runtime?.sink?.stop) runtime.sink.stop();
    },
    seedInitialLimitProviders: (summary) => seeded.push(summary.marker),
    isExternalAgentActive: overrides.isExternalAgentActive || (() => false),
    usageTransform: { transform: (record) => record, forget: () => {} },
    getSyncContentRuntime: () => ({
      status: () => ({ identity: 'id-1' }),
      prepareUpload: () => prepareImpl()
    }),
    syncContentContext: () => ({ deviceId: context.settings.deviceId }),
    sameDestination: (a, b) => a.deviceId === b.deviceId,
    saveSettings: () => { saveCalls += 1; },
    electronUsageConfig: () => ({}),
    electronDeviceEnvelope: () => ({}),
    electronLimitsConfig: () => ({}),
    electronLimitsDeps: () => ({}),
    publishLocalSessionActivity: () => {},
    recordDiagnosticEvent: () => {},
    createElectronUsageRuntime: () => ({}),
    usageConfigFingerprint: () => 'fp',
    usageRuntimeReconciler: { setActiveKey: () => {} },
    drainPendingRuntimeActions: () => {},
    createDeviceRuntime: (options) => {
      runtime = {
        sink: options.sink,
        stop: () => options.sink?.stop?.(),
        flush: () => options.sink?.flush?.() || Promise.resolve()
      };
      return runtime;
    }
  };

  vm.runInNewContext(main.slice(start, end), context);

  return {
    context,
    timers,
    ingests,
    seeded,
    logs,
    getSaveCalls: () => saveCalls,
    setPrepareUpload: (fn) => { prepareImpl = fn; },
    setIngest: (fn) => { ingestImpl = fn; },
    start: () => {
      context.startHostCollector();
      return runtime;
    }
  };
}

function summaryRecord(marker, extra = {}) {
  return {
    deviceId: 'local',
    marker,
    today: { totalTokens: 10 },
    month: { totalTokens: 10 },
    allTime: { totalTokens: 10, sessions: { s1: { totalTokens: 10 } } },
    nativeSessions: { s1: {} },
    nativeProjects: { p1: {} },
    ...extra
  };
}

test('host collector coalesces deferred limits probes and supersedes pending batch on usage update', async () => {
  const h = hostCollectorHarness();
  const runtime = h.start();

  const p1 = runtime.sink.enqueue(summaryRecord('limit-1'), 1, true);
  await h.timers.advance(500);
  const p2 = runtime.sink.enqueue(summaryRecord('limit-2'), 2, true);
  assert.deepEqual(h.seeded, ['limit-1', 'limit-2']);
  assert.equal(h.context.lastCollectedDevice.marker, 'limit-2');
  assert.equal(h.ingests.length, 0);

  await h.timers.advance(999);
  assert.equal(h.ingests.length, 0);
  await h.timers.advance(1);
  await Promise.all([p1, p2]);

  assert.equal(h.ingests.length, 1);
  assert.equal(h.ingests[0].summary.marker, 'limit-2');
  assert.equal(h.ingests[0].summary.nativeSessions, undefined);
  assert.equal(h.ingests[0].summary.nativeProjects, undefined);
  assert.equal(h.ingests[0].summary.allTime.sessions, undefined);

  const p3 = runtime.sink.enqueue(summaryRecord('limit-3'), 3, true);
  await h.timers.advance(400);
  await runtime.sink.enqueue(summaryRecord('usage-4'), 4, false);
  await p3;
  await h.timers.advance(3000);

  assert.deepEqual(h.ingests.map((item) => item.summary.marker), ['limit-2', 'usage-4']);
  assert.equal(h.timers.timerCount(), 0);
});

test('host collector serializes worker ingests and waits for both batcher and active chain on flush', async () => {
  const firstIngest = deferred();
  let active = 0;
  let maxActive = 0;
  const started = [];
  const h = hostCollectorHarness({
    async ingest(payload) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      started.push(payload.summary.marker);
      if (payload.summary.marker === 'usage-1') await firstIngest.promise;
      active -= 1;
      h.ingests.push(payload);
    }
  });
  const runtime = h.start();

  const first = runtime.sink.enqueue(summaryRecord('usage-1'), 1, false);
  await new Promise(setImmediate);
  assert.deepEqual(started, ['usage-1']);

  const deferredLimit = runtime.sink.enqueue(summaryRecord('limit-2'), 2, true);
  let flushed = false;
  const flushing = runtime.flush().then(() => { flushed = true; });
  await new Promise(setImmediate);

  assert.deepEqual(started, ['usage-1']);
  assert.equal(maxActive, 1);
  assert.equal(flushed, false);

  firstIngest.resolve();
  await Promise.all([first, deferredLimit, flushing]);

  assert.equal(flushed, true);
  assert.equal(maxActive, 1);
  assert.deepEqual(h.ingests.map((item) => item.summary.marker), ['usage-1', 'limit-2']);
});

test('host collector stop cancels pending batches and fences queued uploads even on unchanged hub', async () => {
  const prepareGate = deferred();
  const h = hostCollectorHarness({
    prepareUpload: () => prepareGate.promise
  });
  const runtime = h.start();
  h.context.settings.lastPostedDeviceId = 'stale-id';

  const inFlight = runtime.sink.enqueue(summaryRecord('usage-1'), 1, false);
  await new Promise(setImmediate);
  const queuedDeferred = runtime.sink.enqueue(summaryRecord('limit-2'), 2, true);
  const queuedImmediate = runtime.sink.enqueue(summaryRecord('usage-3'), 3, false);

  runtime.stop();
  prepareGate.resolve({
    identity: 'id-1',
    signal: { aborted: false },
    syncSessionTitles: false,
    sessionTitleSyncGeneration: 1
  });
  await Promise.all([inFlight, queuedDeferred, queuedImmediate]);
  await h.timers.advance(3000);

  assert.equal(h.ingests.length, 0);
  assert.equal(h.getSaveCalls(), 0);
  assert.equal(h.context.settings.lastPostedDeviceId, 'stale-id');
  assert.equal(h.timers.timerCount(), 0);
});

test('host collector skips queued deferred limits ingest if external agent activates before flush', async () => {
  let agentActive = false;
  let prepareCalls = 0;
  const h = hostCollectorHarness({
    isExternalAgentActive: () => agentActive,
    prepareUpload: async () => {
      prepareCalls += 1;
      return {
        identity: 'id-1',
        signal: { aborted: false },
        syncSessionTitles: false,
        sessionTitleSyncGeneration: 1
      };
    }
  });
  const runtime = h.start();

  const pending = runtime.sink.enqueue(summaryRecord('limit-1'), 1, true);
  agentActive = true;
  await h.timers.advance(1000);
  await pending;

  assert.equal(prepareCalls, 0);
  assert.equal(h.ingests.length, 0);
});
