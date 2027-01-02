'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { runAgent, runAgentOnce } = require('../../src/agent/runtime');
const { startCollector } = require('../../src/shared/collector');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, reject, resolve };
}

function runtimeHarness() {
  let usageOptions;
  let limitsDeps;
  const limitsRefresh = deferred();
  const deps = {
    deviceRuntimeDeps: {
      createUsageRuntime(options) {
        usageOptions = options;
        return { stop() {}, tick() {}, refreshClient() {} };
      },
      createLimitsRuntime(_options, nextDeps) {
        limitsDeps = nextDeps;
        return {
          clear() {},
          getSnapshot() { return { providers: [] }; },
          reconfigure() {},
          refresh() { return limitsRefresh.promise; },
          stop() {}
        };
      }
    }
  };
  return {
    deps,
    limitsRefresh,
    limitsUpdate: (summary, deferUpload = true) => limitsDeps.onUpdate(summary, { deferUpload }),
    usageError: (error) => usageOptions.onError(error, 'startup'),
    usageUpdate: (summary) => usageOptions.onUpdate(summary, 'startup')
  };
}

test('agent shutdown waits for the restart anchor queued by stop', async () => {
  const { deps } = runtimeHarness();
  const write = deferred();
  const events = [];
  deps.deviceRuntimeDeps.createUsageRuntime = () => ({
    stop() { events.push('queued'); },
    whenIdle() { events.push('waiting'); return write.promise; }
  });
  const runtime = runAgent({}, deps);
  runtime.stop();
  const idle = runtime.whenIdle().then(() => events.push('idle'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ['queued', 'waiting']);
  write.resolve();
  await idle;
  assert.deepEqual(events, ['queued', 'waiting', 'idle']);
});

function usageSummary(tokens = 1) {
  return {
    deviceId: 'device-1',
    updatedAt: 'usage-time',
    today: { totalTokens: tokens },
    month: { totalTokens: tokens },
    allTime: { totalTokens: tokens }
  };
}

test('agent once waits for the initial Amp import before uploading usage', { timeout: 15_000 }, async () => {
  const started = deferred();
  const release = deferred();
  const delivered = [];
  let importsReady = false;
  let scans = 0;
  let runtime;
  const agent = runAgentOnce({
    envelope: { deviceId: 'amp-once' },
    onRuntime: instance => { runtime = instance; },
    usageOptions: {
      clients: 'amp', deviceId: 'amp-once', allTimeSince: '2020-01-01', historyEnabled: false,
      // As the one-shot agent does: the anchor lives in the real data folder, shared with the desktop app.
      anchorPersistenceEnabled: false,
      async runAmpSync() {
        started.resolve();
        await release.promise;
        importsReady = true;
        return { complete: true, exported: 1 };
      },
      async runTokscale() {
        scans++;
        return { entries: importsReady ? [{ source: 'amp', model: 'test', input: 42 }] : [] };
      }
    },
    deliver: record => { delivered.push(record); }
  }, { deviceRuntimeDeps: {
    createUsageRuntime: startCollector,
    createLimitsRuntime: () => ({ refresh: () => null, stop() {} })
  } });
  try {
    await started.promise;
    const concurrentTick = runtime.tick('watch:fixture');
    await new Promise(setImmediate);
    assert.equal(scans, 0);
    assert.equal(delivered.length, 0);
    release.resolve();
    await concurrentTick;
  } finally {
    release.resolve();
    await agent;
  }
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].allTime.clients.amp, 42);
});

test('long-running agent posts usage before hung limits and never overlaps posts', async () => {
  const harness = runtimeHarness();
  const firstSend = deferred();
  const delivered = [];
  let active = 0;
  let maxActive = 0;
  const runtime = runAgent({
    envelope: { deviceId: 'device-1' },
    usageOptions: {},
    limitsOptions: {},
    async deliver(record) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      delivered.push(record);
      if (delivered.length === 1) await firstSend.promise;
      active -= 1;
    }
  }, harness.deps);

  harness.usageUpdate(usageSummary(10));
  await new Promise(setImmediate);
  assert.equal(delivered.length, 1);
  harness.limitsUpdate({ updatedAt: 'limits-time', refreshMs: 300000, providers: [] });
  await new Promise(setImmediate);
  assert.equal(delivered.length, 1);
  firstSend.resolve();
  await runtime.flush();

  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].today.totalTokens, 10);
  assert.equal(delivered[1].limits.updatedAt, 'limits-time');
  assert.equal(maxActive, 1);
  runtime.stop();
});

test('long-running agent reports one owned error for a failed delivery', async () => {
  const harness = runtimeHarness();
  const expected = new Error('post failed');
  const errors = [];
  const runtime = runAgent({
    envelope: { deviceId: 'device-1' },
    usageOptions: {},
    limitsOptions: {},
    deliver: async () => { throw expected; },
    onError: (...args) => errors.push(args)
  }, harness.deps);

  harness.usageUpdate(usageSummary(9));
  await runtime.flush();
  assert.deepEqual(errors, [[expected, 'sink']]);
  runtime.stop();
});

test('long-running agent batches limits uploads while keeping usage delivery immediate', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const harness = runtimeHarness();
  const delivered = [];
  const runtime = runAgent({ deliver: async (record) => delivered.push(record) }, harness.deps);
  t.after(() => runtime.stop());

  harness.usageUpdate(usageSummary(10));
  await runtime.flush();
  for (const time of ['first', 'middle', 'latest']) {
    harness.limitsUpdate({ updatedAt: time, providers: [] });
    await new Promise(setImmediate);
    t.mock.timers.tick(400);
  }
  assert.equal(delivered.length, 1);
  t.mock.timers.tick(600);
  await new Promise(setImmediate);
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].limits.updatedAt, 'latest');

  harness.limitsUpdate({ updatedAt: 'next', providers: [] });
  harness.usageUpdate(usageSummary(11));
  await new Promise(setImmediate);
  assert.equal(delivered.length, 3);
  assert.equal(delivered[2].today.totalTokens, 11);
  assert.equal(delivered[2].limits.updatedAt, 'next');
  t.mock.timers.tick(3000);
  await new Promise(setImmediate);
  assert.equal(delivered.length, 3);

  harness.limitsUpdate({ updatedAt: 'waiting', providers: [] });
  harness.limitsUpdate({ updatedAt: 'cleared', providers: [] }, false);
  await new Promise(setImmediate);
  assert.equal(delivered.length, 4);
  assert.equal(delivered[3].limits.updatedAt, 'cleared');
  t.mock.timers.tick(3000);
  await new Promise(setImmediate);
  assert.equal(delivered.length, 4);
});

test('normal once posts usage immediately and a changed limits record second', async () => {
  const harness = runtimeHarness();
  const delivered = [];
  const running = runAgentOnce({
    envelope: { deviceId: 'device-1' },
    usageOptions: {},
    limitsOptions: {},
    deliver: async (record) => delivered.push(record)
  }, harness.deps);

  harness.usageUpdate(usageSummary(11));
  await new Promise(setImmediate);
  assert.equal(delivered.length, 1);
  harness.limitsUpdate({ updatedAt: 'limits-time', refreshMs: 300000, providers: [] });
  harness.limitsRefresh.resolve();
  const final = await running;

  assert.equal(delivered.length, 2);
  assert.equal(delivered[0].today.totalTokens, 11);
  assert.equal(delivered[1].limits.updatedAt, 'limits-time');
  assert.deepEqual(final, delivered[1]);
});

test('dry-run once waits for bounded limits and emits one final JSON record', async () => {
  const harness = runtimeHarness();
  const delivered = [];
  const running = runAgentOnce({
    dryRun: true,
    envelope: { deviceId: 'device-1' },
    usageOptions: {},
    limitsOptions: {},
    deliver: async (record) => delivered.push(record)
  }, harness.deps);

  harness.usageUpdate(usageSummary(12));
  await new Promise(setImmediate);
  assert.deepEqual(delivered, []);
  harness.limitsUpdate({ updatedAt: 'limits-time', refreshMs: 300000, providers: [] });
  harness.limitsRefresh.resolve();
  await running;

  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].today.totalTokens, 12);
  assert.equal(delivered[0].limits.updatedAt, 'limits-time');
});

test('once does not duplicate when the initial limits pass has no new publish', async () => {
  const harness = runtimeHarness();
  const delivered = [];
  const running = runAgentOnce({
    envelope: { deviceId: 'device-1' },
    usageOptions: {},
    limitsOptions: {},
    deliver: async (record) => delivered.push(record)
  }, harness.deps);

  harness.usageUpdate(usageSummary(13));
  harness.limitsRefresh.resolve();
  await running;
  assert.equal(delivered.length, 1);
});

test('once rejects and stops when the initial usage collection fails', async () => {
  const harness = runtimeHarness();
  const running = runAgentOnce({
    envelope: { deviceId: 'device-1' },
    usageOptions: {},
    limitsOptions: {},
    deliver: async () => {}
  }, harness.deps);
  harness.usageError(new Error('usage failed'));
  await assert.rejects(running, /usage failed/);
});

test('headless runtime observes status with usage scans without a local activity heartbeat', () => {
  let configured;
  const runtime = runAgent({ usageOptions: { clients: 'claude,codex' } }, {
    createDeviceRuntime: options => { configured = options; return { stop() {} }; },
    createOrderedSink: () => ({})
  });
  assert.equal(configured.usageOptions.sessionActivityPolling, false);
  assert.equal(configured.usageOptions.clients, 'claude,codex');
  runtime.stop();
});

test('agent once waits for slow WSL usage before delivering its only snapshot', { timeout: 15000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = deferred(), release = deferred();
  const delivered = [];
  const agent = runAgentOnce({
    envelope: { deviceId: 'wsl-once' },
    usageOptions: {
      clients: 'gemini', deviceId: 'wsl-once', allTimeSince: '2020-01-01', historyEnabled: false,
      anchorPersistenceEnabled: false, wslScanEnabled: true, probeWslState: () => 'ok',
      runTokscale: async () => ({ entries: [] }),
      async collectWslUsage() {
        started.resolve();
        await release.promise;
        const period = { ...require('../../src/shared/usage').emptyPeriod(), totalTokens: 9, clients: { gemini: 9 } };
        return { bundle: { today: period, month: period, allTime: period }, detected: ['gemini'] };
      }
    },
    deliver: record => { delivered.push(record); }
  }, { deviceRuntimeDeps: {
    createUsageRuntime: startCollector,
    createLimitsRuntime: () => ({ refresh: () => null, stop() {} })
  } });
  try {
    await started.promise;
    t.mock.timers.tick(5000);
    await new Promise(setImmediate);
    assert.equal(delivered.length, 0);
  } finally {
    release.resolve();
    await agent;
  }
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].today.totalTokens, 9);
});

test('agent runtime preserves readOnlyPeriods through limits batching when opted in', async () => {
  const harness = runtimeHarness();
  const delivered = [];
  const observed = [];
  const runtime = runAgent({
    envelope: { deviceId: 'device-1' },
    readOnlyPeriods: true,
    onRecord: record => observed.push(record),
    deliver: async record => delivered.push(record)
  }, harness.deps);

  const summary = {
    ...usageSummary(10),
    history: { daily: [{ date: '2026-10-31', tokens: 10 }], monthly: [], summary: {} }
  };
  harness.usageUpdate(summary);
  await runtime.flush();
  harness.limitsUpdate({ updatedAt: 'limits-time', providers: [] }, false);
  await runtime.flush();

  assert.equal(delivered.length, 2);
  assert.equal(observed.length, 2);
  assert.equal(delivered[1].today, delivered[0].today);
  assert.equal(delivered[1].history, delivered[0].history);
  assert.ok(Object.isFrozen(delivered[0].today));
  assert.ok(Object.isFrozen(delivered[0].history));
  runtime.stop();

  // Default runAgent without readOnlyPeriods stays detached for callers that mutate records.
  const defaultHarness = runtimeHarness();
  const defaultDelivered = [];
  const defaultRuntime = runAgent({
    envelope: { deviceId: 'device-1' },
    deliver: async record => defaultDelivered.push(record)
  }, defaultHarness.deps);
  defaultHarness.usageUpdate(usageSummary(10));
  await defaultRuntime.flush();
  assert.equal(Object.isFrozen(defaultDelivered[0].today), false);
  defaultRuntime.stop();
});

test('runAgentOnce honors readOnlyPeriods across usage and limits publications', async () => {
  const harness = runtimeHarness();
  const delivered = [];
  const running = runAgentOnce({
    envelope: { deviceId: 'device-1' },
    readOnlyPeriods: true,
    deliver: async record => delivered.push(record)
  }, harness.deps);

  harness.usageUpdate(usageSummary(11));
  await new Promise(setImmediate);
  harness.limitsUpdate({ updatedAt: 'limits-time', providers: [] });
  harness.limitsRefresh.resolve();
  const final = await running;

  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].today, delivered[0].today);
  assert.equal(final.today, delivered[0].today);
  assert.ok(Object.isFrozen(final.today));
});
