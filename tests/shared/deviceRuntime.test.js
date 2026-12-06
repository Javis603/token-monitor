'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createDeviceRuntime } = require('../../src/shared/usage/deviceRuntime');

function harness(options = {}) {
  const {
    createUsageRuntime: injectedCreateUsageRuntime,
    limitsDeps: injectedLimitsDeps = {},
    ...runtimeOptions
  } = options;
  let usageOptions;
  let limitsConfig;
  const usageOptionsHistory = [];
  let limitsDeps;
  const calls = [];
  const usageHandle = {
    getDiagnostics: () => ({ state: 'idle', lastTickSuccessAt: 'usage-time' }),
    refreshClient: (...args) => { calls.push(['refreshClient', ...args]); return 'client'; },
    stop: () => calls.push(['usageStop']),
    tick: (...args) => { calls.push(['tick', ...args]); return 'tick'; }
  };
  const limitsHandle = {
    clear: (...args) => { calls.push(['clear', ...args]); return 'clear'; },
    getDiagnostics: () => ({ enabled: true, providers: [] }),
    reconfigure: (...args) => { calls.push(['reconfigure', ...args]); return 'reconfigure'; },
    refresh: (...args) => { calls.push(['refresh', ...args]); return 'refresh'; },
    stop: () => calls.push(['limitsStop'])
  };
  const records = [];
  const runtime = createDeviceRuntime({
    envelope: { deviceId: 'device-1', hostname: 'host' },
    onRecord: (record, meta) => records.push({ record, meta }),
    ...runtimeOptions
  }, {
    createUsageRuntime(next) {
      usageOptions = next;
      usageOptionsHistory.push(next);
      if (injectedCreateUsageRuntime) return injectedCreateUsageRuntime(next, usageHandle, calls);
      return usageHandle;
    },
    createLimitsRuntime(config, nextDeps) {
      limitsConfig = config;
      limitsDeps = nextDeps;
      return limitsHandle;
    },
    limitsDeps: injectedLimitsDeps
  });
  return { calls, limitsConfig, limitsDeps, records, runtime, usageOptions, usageOptionsHistory };
}

test('usage publishes immediately without waiting for limits and late limits emit a second full record', () => {
  const { limitsConfig, limitsDeps, records, usageOptions } = harness();
  assert.equal(limitsConfig.deviceId, 'device-1');
  usageOptions.onUpdate({ updatedAt: 'usage-time', today: { totalTokens: 10 } }, 'startup');
  assert.equal(records.length, 1);
  assert.equal(records[0].record.today.totalTokens, 10);
  assert.equal(Object.hasOwn(records[0].record, 'limits'), false);

  limitsDeps.onUpdate({ updatedAt: 'limits-time', refreshMs: 300000, providers: [] });
  assert.equal(records.length, 2);
  assert.equal(records[1].record.today.totalTokens, 10);
  assert.equal(records[1].record.limits.updatedAt, 'limits-time');
});

test('limits arriving before first usage are buffered without fabricating a zero record', () => {
  const updates = [];
  const { limitsDeps, records, usageOptions } = harness({ limitsDeps: { onUpdate: limits => updates.push(limits) } });
  limitsDeps.onUpdate({ updatedAt: 'limits-time', refreshMs: 300000, providers: [] });
  assert.equal(updates[0].updatedAt, 'limits-time', 'local limits observers do not need a usage baseline');
  assert.equal(records.length, 0);
  usageOptions.onUpdate({ updatedAt: 'usage-time', today: { totalTokens: 7 } }, 'startup');
  assert.equal(records.length, 1);
  assert.equal(records[0].record.limits.updatedAt, 'limits-time');
});

test('initial limits seed composes with the first usage record', () => {
  const initialLimits = { updatedAt: 'seed-time', refreshMs: 300000, providers: [] };
  const { records, usageOptions } = harness({ initialLimits });
  usageOptions.onUpdate({ updatedAt: 'usage-time', today: { totalTokens: 4 } }, 'startup');
  assert.equal(records[0].record.limits.updatedAt, 'seed-time');
});

test('a throwing limits observer cannot block record delivery', () => {
  const failure = new Error('observer failed');
  const errors = [];
  const { limitsDeps, records, usageOptions } = harness({
    limitsDeps: { onUpdate() { throw failure; } },
    onError: (...args) => errors.push(args)
  });
  usageOptions.onUpdate({ today: { totalTokens: 1 } });
  limitsDeps.onUpdate({ providers: [{ provider: 'grok', status: 'ok' }] });
  assert.equal(records.at(-1).record.limits.providers[0].status, 'ok');
  assert.deepEqual(errors, [[failure, 'limits-observer']]);
});

test('usage transforms run only for usage events, not limits-only publishes', () => {
  const transformed = [];
  const { limitsDeps, records, usageOptions } = harness({
    transformUsage(summary, reason, meta) {
      transformed.push({ reason, preview: meta.preview });
      return { ...summary, transformed: true };
    }
  });
  const visible = usageOptions.onUpdate({ updatedAt: 'usage-time', today: { totalTokens: 4 } }, 'startup');
  limitsDeps.onUpdate({ updatedAt: 'limits-time', refreshMs: 300000, providers: [] });

  assert.deepEqual(transformed, [{ reason: 'startup', preview: false }]);
  assert.equal(visible.transformed, true);
  assert.equal(records.length, 2);
  assert.equal(records[1].record.transformed, true);
});

test('summaries a worker-hosted runtime already transformed are not transformed again', () => {
  const transformed = [];
  const { records, usageOptions } = harness({
    progressive: true,
    transformUsage(summary, reason) {
      transformed.push(reason);
      return { ...summary, transformedHere: true };
    }
  });
  usageOptions.onPreview({ updatedAt: 'preview-time', today: { totalTokens: 2 } }, 'progress', { transformed: true });
  const visible = usageOptions.onUpdate({ updatedAt: 'usage-time', today: { totalTokens: 4 } }, 'startup', { transformed: true });
  usageOptions.onUpdate({ updatedAt: 'usage-time-2', today: { totalTokens: 5 } }, 'watch');

  assert.deepEqual(transformed, ['watch']);
  assert.equal(visible.transformedHere, undefined);
  assert.equal(records[0].record.transformedHere, undefined);
  assert.equal(records.at(-1).record.transformedHere, true);
});

test('worker-owned usage is sanitized on intake and outgoing records stay isolated', () => {
  const { records, runtime, usageOptions } = harness();
  const summary = structuredClone({
    today: { sessions: { 'reasonix:private': { client: 'reasonix' } } },
    month: { totalTokens: 20 },
    allTime: { totalTokens: 30 }
  });
  usageOptions.onUpdate(summary, 'watch', { transformed: true, ownsSummary: true });

  assert.deepEqual(summary.today.sessions, {}, 'sanitation uses the deserialized graph');
  assert.deepEqual(records[0].record.today.sessions, {});
  records[0].record.month.totalTokens = 99;
  assert.equal(runtime.getSnapshot().month.totalTokens, 20);
  usageOptions.onUpdate({ today: { totalTokens: 10 } }, 'watch');
  assert.equal(records[1].record.month.totalTokens, 20);
});

test('progressive cold-start previews wait for the first complete usage record', () => {
  const { records, usageOptions } = harness({ progressive: true });
  usageOptions.onPreview({ updatedAt: 'preview-time', today: { totalTokens: 2 } });
  assert.equal(records.length, 0);

  usageOptions.onUpdate({
    updatedAt: 'usage-time',
    today: { totalTokens: 3 },
    month: { totalTokens: 4 },
    allTime: { totalTokens: 5 }
  }, 'startup');
  assert.equal(records.length, 1);
  assert.equal(records[0].record.allTime.totalTokens, 5);
});

test('warm previews wait for a complete record when the usage timezone changes twice before publication', () => {
  const { records, runtime, usageOptions, usageOptionsHistory } = harness({
    progressive: true, usageOptions: { usageTimeZone: 'America/Los_Angeles' }
  });
  const initial = { today: { totalTokens: 10 }, month: { totalTokens: 100 }, allTime: { totalTokens: 1000 } };
  usageOptions.onUpdate(initial);
  runtime.reconfigureUsage({ usageTimeZone: 'Asia/Shanghai', intervalMs: 300000 });
  runtime.reconfigureUsage({ usageTimeZone: 'Asia/Shanghai', intervalMs: 900000 });

  const current = usageOptionsHistory.at(-1);
  current.onPreview({ today: { totalTokens: 20 } });
  assert.equal(records.length, 1);
  current.onUpdate({ ...initial, today: { totalTokens: 20 } });
  assert.equal(records.length, 2);

  current.onPreview({ today: { totalTokens: 25 } });
  assert.equal(records.at(-1).record.today.totalTokens, 25);
});

test('Follow system holds back warm previews after changes in zone and offset', () => {
  const { records, usageOptions } = harness({ progressive: true });
  const before = { today: { totalTokens: 10 }, month: { totalTokens: 100 }, allTime: { totalTokens: 1000 },
    updatedAt: '2026-11-01T08:00:00Z', periodWindows: { timeZone: 'Asia/Shanghai' } };
  usageOptions.onUpdate(before);
  const after = { updatedAt: '2026-11-01T08:00:00Z', periodWindows: { timeZone: 'America/Los_Angeles' } };
  usageOptions.onPreview({ ...after, today: { totalTokens: 20 } });
  assert.equal(records.length, 1);
  usageOptions.onUpdate({ ...before, ...after });
  const afterDst = { ...after, updatedAt: '2026-11-01T10:00:00Z' };
  usageOptions.onPreview({ ...afterDst, today: { totalTokens: 30 } });
  assert.equal(records.length, 2);
  usageOptions.onUpdate({ ...before, ...afterDst });
  usageOptions.onPreview({ ...afterDst, today: { totalTokens: 40 } });
  assert.equal(records.length, 4);
  assert.equal(records.at(-1).record.today.totalTokens, 40);
});

test('changing the usage timezone before startup completes holds back replacement previews', () => {
  const cold = [];
  const { records, runtime, usageOptions, usageOptionsHistory } = harness({
    progressive: true, usageOptions: { usageTimeZone: 'America/Los_Angeles' },
    onColdPreview: record => cold.push(record)
  });
  usageOptions.onPreview({ today: { totalTokens: 10 }, periodWindows: { timeZone: 'America/Los_Angeles' } });
  runtime.reconfigureUsage({ usageTimeZone: 'Asia/Shanghai' });
  const current = usageOptionsHistory.at(-1);
  const replacement = { today: { totalTokens: 20 }, periodWindows: { timeZone: 'Asia/Shanghai' } };
  current.onPreview(replacement);
  assert.equal(cold.length, 1);
  assert.equal(records.length, 0);
  current.onUpdate({ ...replacement, month: { totalTokens: 30 }, allTime: { totalTokens: 40 } });
  assert.equal(records[0].record.periodWindows.timeZone, 'Asia/Shanghai');
  assert.equal(records[0].record.month.totalTokens, 30);
});

test('held-back cold previews reach the cold-preview observer, not the record path', () => {
  const cold = [];
  const { records, usageOptions } = harness({
    progressive: true,
    sink: { enqueue: (record) => records.push({ record, sunk: true }) },
    onColdPreview: (record, meta) => cold.push({ record, meta })
  });
  usageOptions.onPreview({ updatedAt: 'preview-time', today: { totalTokens: 2 } }, 'progress');
  usageOptions.onPreview({ updatedAt: 'preview-time', today: { totalTokens: 2 }, month: { totalTokens: 9 } }, 'progress');

  assert.equal(records.length, 0, 'neither published nor handed to the sink');
  assert.equal(cold.length, 2);
  assert.equal(cold[0].record.deviceId, 'device-1');
  assert.equal(cold[0].record.today.totalTokens, 2);
  assert.equal(Object.prototype.hasOwnProperty.call(cold[0].record, 'month'), false);
  assert.equal(cold[1].record.month.totalTokens, 9);
  assert.equal(cold[1].meta.reason, 'progress');

  usageOptions.onUpdate({
    updatedAt: 'usage-time',
    today: { totalTokens: 3 },
    month: { totalTokens: 4 },
    allTime: { totalTokens: 5 }
  }, 'startup');
  usageOptions.onPreview({ updatedAt: 'preview-time-2', today: { totalTokens: 6 } }, 'progress');
  // Warm previews publish as records again; the observer is for cold ones.
  assert.equal(cold.length, 2);
  assert.equal(records.filter(entry => !entry.sunk).at(-1).record.today.totalTokens, 6);
});

test('a throwing cold-preview observer is reported, not thrown into the collector', () => {
  const errors = [];
  const { usageOptions } = harness({
    progressive: true,
    onColdPreview: () => { throw new Error('observer failed'); },
    onError: (error, reason) => errors.push(reason)
  });
  assert.doesNotThrow(() => usageOptions.onPreview({ updatedAt: 'preview-time', today: { totalTokens: 2 } }, 'progress'));
  assert.deepEqual(errors, ['cold-preview']);
});

test('a throwing record observer cannot block the ordered sink', () => {
  const error = new Error('observer failed');
  const delivered = [];
  const errors = [];
  const { usageOptions } = harness({
    onRecord() { throw error; },
    onError: (...args) => errors.push(args),
    sink: { enqueue: (...args) => delivered.push(args) }
  });

  usageOptions.onUpdate({ updatedAt: 'usage-time', today: { totalTokens: 1 } }, 'startup');
  assert.equal(delivered.length, 1);
  assert.deepEqual(errors, [[error, 'record']]);
});

test('stop invalidates both producer callbacks before stopping handles', () => {
  const { calls, limitsDeps, records, runtime, usageOptions } = harness();
  runtime.stop();
  usageOptions.onUpdate({ today: { totalTokens: 99 } }, 'late');
  limitsDeps.onUpdate({ providers: [] });
  assert.deepEqual(records, []);
  assert.deepEqual(calls, [['usageStop'], ['limitsStop']]);
});

test('usage reconfigure replaces only usage and rejects callbacks from the superseded runtime', () => {
  const { calls, limitsDeps, records, runtime, usageOptionsHistory } = harness();
  const firstUsage = usageOptionsHistory[0];

  assert.equal(runtime.reconfigureUsage({ clients: 'codex' }), true);
  assert.equal(usageOptionsHistory.length, 2);
  assert.equal(usageOptionsHistory[1].clients, 'codex');
  assert.deepEqual(calls, [['usageStop']]);

  firstUsage.onUpdate({ updatedAt: 'stale', today: { totalTokens: 99 } }, 'late');
  usageOptionsHistory[1].onUpdate({ updatedAt: 'fresh', today: { totalTokens: 7 } }, 'startup');
  limitsDeps.onUpdate({ updatedAt: 'limits-time', refreshMs: 300000, providers: [] });

  assert.equal(records.length, 2);
  assert.equal(records[0].record.today.totalTokens, 7);
  assert.equal(records[1].record.limits.updatedAt, 'limits-time');
  assert.ok(!calls.some(([name]) => name === 'limitsStop'));
});

test('usage reconfigure restores the last known-good config when replacement startup throws', () => {
  const startupError = new Error('replacement startup failed');
  let attempt = 0;
  const startedClients = [];
  const rollbackCalls = [];
  const { calls, runtime } = harness({
    usageOptions: { clients: 'claude' },
    createUsageRuntime(next, defaultHandle) {
      attempt += 1;
      startedClients.push(next.clients);
      if (attempt === 2) throw startupError;
      if (attempt === 3) {
        return {
          ...defaultHandle,
          tick: (...args) => { rollbackCalls.push(args); return 'rollback-tick'; }
        };
      }
      return defaultHandle;
    }
  });

  assert.throws(() => runtime.reconfigureUsage({ clients: 'codex' }), startupError);
  assert.deepEqual(startedClients, ['claude', 'codex', 'claude']);
  assert.deepEqual(calls, [['usageStop']]);
  assert.equal(runtime.tick('manual'), 'rollback-tick');
  assert.deepEqual(rollbackCalls, [['manual', undefined]]);

  assert.equal(runtime.reconfigureUsage({ clients: 'codex' }), true);
  assert.deepEqual(startedClients, ['claude', 'codex', 'claude', 'codex']);
  assert.deepEqual(calls, [['usageStop'], ['usageStop']]);
});

test('stop suppresses delegated diagnostic callbacks from late producer events', () => {
  const usageEvents = [];
  const limitsEvents = [];
  const forwardedEvents = [];
  const { limitsDeps, runtime, usageOptions } = harness({
    usageOptions: {
      onDiagnosticEvent: (event) => usageEvents.push(event)
    },
    limitsDeps: {
      onEvent: (event) => limitsEvents.push(event)
    },
    onDiagnosticEvent: (event) => forwardedEvents.push(event)
  });

  const usageEvent = { subsystem: 'collector', code: 'before-stop' };
  const limitsEvent = { type: 'retry-scheduled', provider: 'kimi' };
  usageOptions.onDiagnosticEvent(usageEvent);
  limitsDeps.onEvent(limitsEvent);
  runtime.stop();

  usageOptions.onDiagnosticEvent({ subsystem: 'collector', code: 'late' });
  limitsDeps.onEvent({ type: 'retry-scheduled', provider: 'zai' });

  assert.deepEqual(usageEvents, [usageEvent]);
  assert.deepEqual(limitsEvents, [limitsEvent]);
  assert.deepEqual(forwardedEvents, [
    usageEvent,
    { subsystem: 'limits', code: 'limits-retry-scheduled', provider: 'kimi' }
  ]);
});

test('a superseded runtime may still report unconfirmed physical termination', () => {
  const forwardedEvents = [];
  const { runtime, usageOptionsHistory } = harness({
    usageOptions: {},
    onDiagnosticEvent: (event) => forwardedEvents.push(event)
  });
  const firstUsage = usageOptionsHistory[0];

  runtime.reconfigureUsage({ clients: 'codex' });
  firstUsage.onDiagnosticEvent({ subsystem: 'collector', code: 'late-ordinary-event' });
  firstUsage.onDiagnosticEvent({
    subsystem: 'collector',
    code: 'subprocess-termination-unconfirmed',
    operation: 'tokscale-scan'
  });

  assert.deepEqual(forwardedEvents, [{
    subsystem: 'collector',
    code: 'subprocess-termination-unconfirmed',
    operation: 'tokscale-scan'
  }]);
  runtime.stop();
});

test('runtime control methods delegate to the precise producer', () => {
  const { calls, runtime } = harness();
  assert.equal(runtime.tick('manual', { forceHistory: true }), 'tick');
  assert.equal(runtime.refreshClient('cursor', { forceSync: true }), 'client');
  assert.equal(runtime.refreshLimits({ provider: 'kimi' }, 'credential'), 'refresh');
  assert.equal(runtime.reconfigureLimits({ limitsRefreshMs: 60000 }), 'reconfigure');
  assert.equal(runtime.clearLimits({ provider: 'kimi' }, 'logout'), 'clear');
  assert.deepEqual(calls, [
    ['tick', 'manual', { forceHistory: true }],
    ['refreshClient', 'cursor', { forceSync: true }],
    ['refresh', { provider: 'kimi' }, 'credential'],
    ['reconfigure', { limitsRefreshMs: 60000 }],
    ['clear', { provider: 'kimi' }, 'logout']
  ]);
  runtime.stop();
});

test('runtime diagnostics proxy keeps usage and limits ownership separate', () => {
  const { runtime } = harness();
  assert.deepEqual(runtime.getDiagnostics(), {
    usage: { state: 'idle', lastTickSuccessAt: 'usage-time' },
    limits: { enabled: true, providers: [] }
  });
  runtime.stop();
});

test('runtime control wrappers do not delegate after stop', async () => {
  const { calls, runtime } = harness();
  runtime.stop();

  assert.equal(await runtime.tick('late'), false);
  assert.equal(await runtime.refreshClient('cursor'), false);
  assert.equal(await runtime.refreshLimits({ provider: 'kimi' }, 'late'), false);
  assert.equal(runtime.reconfigureLimits({ limitsRefreshMs: 60000 }), null);
  assert.equal(runtime.reconfigureUsage({ clients: 'codex' }), null);
  assert.equal(runtime.clearLimits({ provider: 'kimi' }, 'late'), null);
  await runtime.flush();

  assert.deepEqual(calls, [['usageStop'], ['limitsStop']]);
});

test('Dots visibility delegates to the active producer without stopping it', async () => {
  const { runtime, calls, usageOptionsHistory } = harness({
    createUsageRuntime(_options, handle) {
      handle.setCodexDotsVisible = (value) => { calls.push(['dotsVisibility', value]); return Promise.resolve(true); };
      return handle;
    }
  });
  assert.equal(await runtime.setCodexDotsVisible(false), true);
  assert.equal(usageOptionsHistory.length, 1);
  assert.deepEqual(calls, [['dotsVisibility', false]]);
  runtime.stop();
  assert.equal(await runtime.setCodexDotsVisible(true), false);
});
