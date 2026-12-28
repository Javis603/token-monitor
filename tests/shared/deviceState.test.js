'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createDeviceState } = require('../../src/shared/usage/deviceState');
const { seedWithColdPreview } = require('../../src/shared/anchorSeed');
const { isPeriodExpired } = require('../../src/shared/usage');

function usage(updatedAt = '2026-07-21T01:00:00.000Z', extra = {}) {
  return {
    deviceId: 'producer-device',
    updatedAt,
    today: { totalTokens: 10 },
    month: { totalTokens: 20 },
    allTime: { totalTokens: 30 },
    history: { daily: [{ date: '2026-07-21', tokens: 10 }], monthly: [], summary: {} },
    clientStatus: { codex: 'active' },
    clientHealth: { version: 1, clients: { codex: { overall: 'healthy' } } },
    wslStatus: { state: 'active' },
    ...extra
  };
}

function limits(updatedAt = '2026-07-21T01:00:05.000Z', status = 'ok') {
  return {
    updatedAt,
    refreshMs: 300000,
    providers: [{ provider: 'codex', status, updatedAt, windows: [] }]
  };
}

test('buffers limits until usage exists instead of emitting a zero-period record', () => {
  const emitted = [];
  const state = createDeviceState({
    epoch: 7,
    envelope: { deviceId: 'configured-device', hostname: 'macbook.local' },
    onRecord: (record, meta) => emitted.push({ record, meta })
  });

  assert.equal(state.updateLimits(limits(), 'startup', { epoch: 7 }), null);
  assert.equal(state.getSnapshot(), null);
  assert.equal(emitted.length, 0);

  const record = state.updateUsage(usage(), 'startup', { epoch: 7 });
  assert.equal(record.deviceId, 'configured-device');
  assert.equal(record.today.totalTokens, 10);
  assert.equal(record.limits.providers[0].provider, 'codex');
  assert.equal(emitted.length, 1);
  assert.deepEqual(emitted[0].meta, { revision: 1, source: 'usage', reason: 'startup', epoch: 7 });
});

test('usage emits immediately and a later limits update emits a second full record', () => {
  const emitted = [];
  const state = createDeviceState({ onRecord: (record, meta) => emitted.push({ record, meta }) });

  const usageRecord = state.updateUsage(usage(), 'interval');
  assert.equal(Object.hasOwn(usageRecord, 'limits'), false);

  const limitsRecord = state.updateLimits(limits(), 'scheduled');
  assert.equal(limitsRecord.today.totalTokens, 10);
  assert.equal(limitsRecord.month.totalTokens, 20);
  assert.equal(limitsRecord.limits.providers[0].status, 'ok');
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1].meta.revision, 2);
  assert.equal(emitted[1].meta.source, 'limits');
});

test('initial limits seed waits for first usage and is copied defensively', () => {
  const initialLimits = limits();
  const state = createDeviceState({ initialLimits });
  initialLimits.providers[0].status = 'mutated';

  assert.equal(state.getSnapshot(), null);
  const record = state.updateUsage(usage(), 'startup');
  assert.equal(record.limits.providers[0].status, 'ok');
});

test('limits-only updates preserve usage updatedAt and usage metadata', () => {
  const state = createDeviceState();
  state.updateUsage(usage('2026-07-21T01:00:00.000Z'), 'interval');

  const record = state.updateLimits(limits('2026-07-21T01:05:00.000Z', 'timeout'), 'timeout');
  assert.equal(record.updatedAt, '2026-07-21T01:00:00.000Z');
  assert.equal(record.history.daily[0].tokens, 10);
  assert.equal(record.clientStatus.codex, 'active');
  assert.equal(record.wslStatus.state, 'active');
  assert.equal(record.limits.updatedAt, '2026-07-21T01:05:00.000Z');

  record.today.totalTokens = 999;
  assert.equal(state.getSnapshot().today.totalTokens, 10);
});

// Carried fields are shared between successive usage parts rather than copied
// on every tick, so this pins that nothing handed in or out can reach them: the
// observer keeps what it is given (the Hub queue does), and the input stays the
// caller's.
test('published records and inputs never reach the state later records carry forward', () => {
  const emitted = [];
  const state = createDeviceState({ onRecord: (record) => emitted.push(record) });
  const summary = usage();
  const limitsInput = limits();
  state.updateUsage(summary, 'interval');
  state.updateLimits(limitsInput, 'scheduled');

  for (const record of emitted) {
    record.month.totalTokens = 999;
    record.allTime.totalTokens = 999;
    record.history.daily[0].tokens = 999;
    record.clientStatus.codex = 'missing';
  }
  emitted[1].limits.providers[0].status = 'mutated';
  summary.month.totalTokens = 888;
  summary.history.daily[0].tokens = 888;
  limitsInput.providers[0].status = 'mutated';

  const preview = state.updateUsage({
    updatedAt: '2026-07-21T01:00:01.000Z',
    today: { totalTokens: 11 }
  }, 'progress', { preview: true });
  assert.equal(preview.month.totalTokens, 20);
  assert.equal(preview.allTime.totalTokens, 30);
  assert.equal(preview.history.daily[0].tokens, 10);
  assert.equal(preview.clientStatus.codex, 'active');
  assert.equal(preview.limits.providers[0].status, 'ok');
  assert.equal(emitted[2], preview);

  preview.month.totalTokens = 777;
  preview.history.daily[0].tokens = 777;
  const snapshot = state.getSnapshot();
  assert.equal(snapshot.today.totalTokens, 11);
  assert.equal(snapshot.month.totalTokens, 20);
  assert.equal(snapshot.history.daily[0].tokens, 10);
  assert.notEqual(snapshot.history, preview.history);
});

test('partial usage previews carry broader periods and optional usage state', () => {
  const state = createDeviceState();
  state.updateUsage(usage('2026-07-21T01:00:00.000Z', {
    periodWindows: { today: { startsAt: '2026-07-21T00:00:00.000Z', endsAt: '2026-07-22T00:00:00.000Z' } },
    historyAvailable: true,
    allTimeProjectsIncomplete: true
  }), 'interval');

  const preview = state.updateUsage({
    updatedAt: '2026-07-21T01:00:01.000Z',
    today: { totalTokens: 11 }
  }, 'progress', { preview: true });

  assert.equal(preview.today.totalTokens, 11);
  assert.equal(preview.month.totalTokens, 20);
  assert.equal(preview.allTime.totalTokens, 30);
  assert.equal(preview.history.daily[0].tokens, 10);
  assert.equal(preview.historyAvailable, true);
  assert.equal(preview.clientStatus.codex, 'active');
  // Status and health carry together. They are what the tool rows and the
  // diagnostics panel are drawn from, and a preview that kept one but dropped
  // the other would close the panel on every full scan.
  assert.equal(preview.clientHealth.clients.codex.overall, 'healthy');
  assert.equal(preview.wslStatus.state, 'active');
  assert.equal(preview.periodWindows.today.endsAt, '2026-07-22T00:00:00.000Z');
  assert.equal(preview.allTimeProjectsIncomplete, true);
});

test('a partial preview applies its windows only to the periods it carries', () => {
  // Across a month boundary the Today-stage preview brings the new month's
  // windows while Month is still last month's total.
  const october = {
    timeZone: 'UTC',
    today: { key: '2026-10-31', endsAt: '2026-11-01T00:00:00.000Z' },
    month: { key: '2026-10', endsAt: '2026-11-01T00:00:00.000Z' }
  };
  const november = {
    timeZone: 'UTC',
    today: { key: '2026-11-01', endsAt: '2026-11-02T00:00:00.000Z' },
    month: { key: '2026-11', endsAt: '2026-12-01T00:00:00.000Z' }
  };
  const state = createDeviceState();
  state.updateUsage(usage('2026-10-31T23:00:00.000Z', { periodWindows: october }), 'interval');
  const preview = state.updateUsage({ updatedAt: '2026-11-01T00:00:05.000Z', periodWindows: november, today: { totalTokens: 3 } }, 'progress', { preview: true });
  assert.equal(preview.today.totalTokens, 3);
  assert.deepEqual(preview.periodWindows.today, november.today);
  assert.equal(preview.month.totalTokens, 20);
  assert.deepEqual(preview.periodWindows.month, october.month, 'the carried Month keeps its own window');

  const monthStage = state.updateUsage({ updatedAt: '2026-11-01T00:00:20.000Z', periodWindows: november, today: { totalTokens: 3 }, month: { totalTokens: 3 } }, 'progress', { preview: true });
  assert.deepEqual(monthStage.periodWindows.month, november.month);
});

test('a cold Today preview keeps its scan window when limits land after midnight', () => {
  const cold = [];
  const state = createDeviceState({ onColdPreview: (record) => cold.push(record) });
  const windows = { timeZone: 'UTC', today: { key: '2026-11-12', endsAt: '2026-11-13T00:00:00.000Z' } };
  state.updateUsage({ updatedAt: '2026-11-12T23:59:55.000Z', periodWindows: windows, today: { totalTokens: 250 } }, 'progress', { preview: true });
  state.updateLimits(limits('2026-11-13T00:00:05.000Z'));
  assert.equal(cold.length, 2);
  assert.deepEqual(cold[1].periodWindows.today, windows.today, 'the observer can tell the usage belongs to the scan day');
  // Shown after midnight, yesterday's 250 tokens are an ended Today, not today's.
  const now = new Date('2026-11-13T00:00:05.000Z');
  const shown = seedWithColdPreview({ deviceId: 'seed', periodWindows: {} }, cold[1], now);
  assert.equal(isPeriodExpired(shown, 'today', now.getTime()), true);
});

test('cold-start partial previews wait for a complete usage baseline', () => {
  const emitted = [];
  const state = createDeviceState({ onRecord: (record) => emitted.push(record) });

  assert.equal(state.updateUsage({
    updatedAt: '2026-07-21T01:00:00.000Z',
    today: { totalTokens: 10 }
  }, 'progress', { preview: true }), null);
  assert.equal(state.getSnapshot(), null);
  assert.equal(emitted.length, 0);

  const record = state.updateUsage(usage(), 'startup', { preview: false });
  assert.equal(record.month.totalTokens, 20);
  assert.equal(record.allTime.totalTokens, 30);
  assert.equal(emitted.length, 1);
});

test('a limits update during a cold start does not publish the held-back preview', () => {
  // Limits probes land within seconds while all-time can take minutes. The
  // Today-only preview must not ride out on the limits publish: downstream that
  // record reads as a device whose month and all-time are zero.
  const emitted = [];
  const cold = [];
  const state = createDeviceState({
    onRecord: (record) => emitted.push(record),
    onColdPreview: (record, meta) => cold.push({ record, meta })
  });
  state.updateUsage({ updatedAt: '2026-07-21T01:00:00.000Z', today: { totalTokens: 10 } }, 'progress', { preview: true });
  assert.equal(state.updateLimits(limits()), null);
  assert.equal(emitted.length, 0);
  assert.equal(state.getSnapshot(), null);

  // The observer shows the limits with the held-back usage instead.
  assert.equal(cold.length, 2);
  assert.equal(cold[1].meta.source, 'limits');
  assert.equal(cold[1].record.today.totalTokens, 10);
  assert.equal(cold[1].record.limits.providers[0].status, 'ok');

  // The next preview builds on the first and keeps the limits.
  state.updateUsage({ updatedAt: '2026-07-21T01:00:01.000Z', today: { totalTokens: 11 }, month: { totalTokens: 21 } }, 'progress', { preview: true });
  assert.equal(cold.length, 3);
  assert.equal(cold[2].record.today.totalTokens, 11);
  assert.equal(cold[2].record.month.totalTokens, 21);
  assert.equal(cold[2].record.limits.providers[0].status, 'ok');
  assert.equal(cold[2].meta.reason, 'progress');

  const record = state.updateUsage(usage(), 'startup', { preview: false });
  assert.equal(record.allTime.totalTokens, 30);
  assert.equal(record.limits.providers[0].status, 'ok');
  assert.equal(emitted.length, 1);
  // Once complete, limits publish as records again.
  state.updateLimits(limits('2026-07-21T01:00:09.000Z'));
  assert.equal(cold.length, 3);
  assert.equal(emitted.length, 2);
});

test('limits that land before any usage reach the cold-preview observer', () => {
  const cold = [];
  const state = createDeviceState({ onColdPreview: (record) => cold.push(record) });
  assert.equal(state.updateLimits(limits()), null, 'still no record');
  assert.equal(cold.length, 1);
  assert.equal(cold[0].limits.providers[0].status, 'ok');
  assert.equal(Object.prototype.hasOwnProperty.call(cold[0], 'today'), false);
});

test('rejects stale epoch updates and stops publishing synchronously', () => {
  const emitted = [];
  const state = createDeviceState({ epoch: 4, onRecord: (record) => emitted.push(record) });

  assert.equal(state.updateUsage(usage(), 'stale', { epoch: 3 }), null);
  assert.equal(emitted.length, 0);
  state.updateUsage(usage(), 'current', { epoch: 4 });
  assert.equal(emitted.length, 1);

  state.stop();
  assert.equal(state.updateLimits(limits(), 'late', { epoch: 4 }), null);
  assert.equal(state.updateUsage(usage(), 'late', { epoch: 4 }), null);
  assert.equal(emitted.length, 1);
});

test('readOnlyPeriods shares history and reuses unchanged frozen rows on in-process updates', () => {
  const mkSession = (id, tokens, extra = {}) => ({
    client: 'codex',
    sessionId: id,
    totalTokens: tokens,
    modelTokenComponents: Object.assign(Object.create(null), { 'gpt-5': { totalTokens: tokens } }),
    ...extra
  });
  const mkSummary = (todayTokens, extraSessions = {}) => ({
    updatedAt: `2026-10-31T10:00:0${todayTokens % 10}.000Z`,
    today: {
      totalTokens: todayTokens + 10,
      sessions: {
        'codex:active': mkSession('active', todayTokens),
        'codex:stable': mkSession('stable', 10),
        ...extraSessions
      }
    },
    month: {
      totalTokens: todayTokens + 100,
      sessions: {
        'codex:active': mkSession('active', todayTokens),
        'codex:stable': mkSession('stable', 100)
      }
    },
    allTime: {
      totalTokens: todayTokens + 100,
      sessions: {
        'codex:active': mkSession('active', todayTokens),
        'codex:stable': mkSession('stable', 100)
      }
    },
    dailySessionPeriods: {
      '2026-10-30': { totalTokens: 50, sessions: { 'codex:past': mkSession('past', 50) } },
      '2026-10-31': { totalTokens: todayTokens + 10, sessions: { 'codex:active': mkSession('active', todayTokens), 'codex:stable': mkSession('stable', 10) } }
    },
    history: {
      daily: [{ date: '2026-10-30', tokens: 50 }],
      monthly: [],
      summary: { activeDays: 1 }
    }
  });

  const state = createDeviceState({ readOnlyPeriods: true });
  const firstInput = mkSummary(10);
  const first = state.updateUsage(firstInput, 'startup');
  assert.ok(Object.isFrozen(first.history));
  assert.ok(Object.isFrozen(first.history.daily[0]));
  assert.equal(Object.getPrototypeOf(first.today.sessions['codex:stable'].modelTokenComponents), null);

  // Caller mutating the original input cannot reach the published record.
  firstInput.today.sessions['codex:stable'].totalTokens = 999;
  firstInput.history.daily[0].tokens = 999;
  assert.equal(first.today.sessions['codex:stable'].totalTokens, 10);
  assert.equal(first.history.daily[0].tokens, 50);

  // Limits publish reuses frozen periods, daily ranges, and history directly.
  const afterLimits = state.updateLimits(limits(), 'limits');
  assert.equal(afterLimits.today, first.today);
  assert.equal(afterLimits.history, first.history);
  assert.equal(afterLimits.dailySessionPeriods, first.dailySessionPeriods);

  // Next in-process usage update reuses unchanged frozen rows and past days,
  // clones changed rows, and still filters Reasonix synthetic sessions.
  const secondInput = mkSummary(15, { 'reasonix:synthetic': { client: 'reasonix', sessionId: 'synthetic', totalTokens: 5 } });
  const second = state.updateUsage(secondInput, 'watch');
  assert.equal(second.today.sessions['codex:stable'], first.today.sessions['codex:stable']);
  assert.notEqual(second.today.sessions['codex:active'], first.today.sessions['codex:active']);
  assert.equal(second.today.sessions['codex:active'].totalTokens, 15);
  assert.equal(Object.hasOwn(second.today.sessions, 'reasonix:synthetic'), false);
  assert.equal(second.dailySessionPeriods['2026-10-30'], first.dailySessionPeriods['2026-10-30']);
  assert.notEqual(second.dailySessionPeriods['2026-10-31'], first.dailySessionPeriods['2026-10-31']);
  assert.equal(second.dailySessionPeriods['2026-10-31'].sessions['codex:stable'], first.dailySessionPeriods['2026-10-31'].sessions['codex:stable']);
  assert.equal(second.history, first.history);

  // Property-order and prototype differences prevent false row reuse.
  const reordered = mkSummary(15);
  const { totalTokens, ...rest } = reordered.allTime.sessions['codex:stable'];
  reordered.allTime.sessions['codex:stable'] = { totalTokens, ...rest };
  reordered.month.sessions['codex:stable'].modelTokenComponents = { 'gpt-5': { totalTokens: 100 } };
  const third = state.updateUsage(reordered, 'watch');
  assert.notEqual(third.allTime.sessions['codex:stable'], second.allTime.sessions['codex:stable']);
  assert.deepEqual(Object.keys(third.allTime.sessions['codex:stable']), Object.keys(reordered.allTime.sessions['codex:stable']));
  assert.equal(Object.getPrototypeOf(third.month.sessions['codex:stable'].modelTokenComponents), Object.prototype);

  // getSnapshot() remains detached and mutable even when usagePart is frozen.
  const snapshot = state.getSnapshot();
  snapshot.history.daily[0].tokens = 1234;
  snapshot.today.sessions['codex:stable'].totalTokens = 1234;
  assert.equal(second.history.daily[0].tokens, 50);
  assert.equal(second.today.sessions['codex:stable'].totalTokens, 10);
});

test('deviceState defensive cloning preserves cyclic topology and handles branching cycles', () => {
  const cyclic = { name: 'root' };
  cyclic.self = cyclic;
  const branching = { name: 'branch' };
  branching.left = branching;
  branching.right = branching;
  const state = createDeviceState();
  const record = state.updateUsage(
    usage('2026-07-21T01:00:00.000Z', { debugCyclic: cyclic, debugBranch: branching }),
    'startup'
  );
  assert.equal(record.debugCyclic.name, 'root');
  assert.notEqual(record.debugCyclic, cyclic);
  assert.equal(record.debugCyclic.self, record.debugCyclic);
  assert.equal(record.debugBranch.name, 'branch');
  assert.notEqual(record.debugBranch, branching);
  assert.equal(record.debugBranch.left, record.debugBranch);
  assert.equal(record.debugBranch.right, record.debugBranch);
});

test('readOnlyPeriods handles repeated updates with cyclic history, period metadata, and session rows', () => {
  const state = createDeviceState({ readOnlyPeriods: true });
  const mkCyclicSummary = (updatedAt, tokens) => {
    const historyDebug = { name: 'history-root' };
    historyDebug.self = historyDebug;
    const periodDebug = { name: 'period-root' };
    periodDebug.left = periodDebug;
    periodDebug.right = periodDebug;
    const rowDebug = { name: 'row-root' };
    rowDebug.self = rowDebug;
    return {
      updatedAt,
      today: {
        totalTokens: tokens,
        debugMeta: periodDebug,
        sessions: { 'codex:c1': { client: 'codex', sessionId: 'c1', totalTokens: tokens, debugRow: rowDebug } },
        projects: {}
      },
      month: { totalTokens: tokens, sessions: {}, projects: {} },
      allTime: { totalTokens: tokens, sessions: {}, projects: {} },
      history: { daily: [{ date: '2026-07-21', tokens }], debug: historyDebug }
    };
  };

  const first = state.updateUsage(mkCyclicSummary('2026-07-21T01:00:00.000Z', 10), 'startup');
  const second = state.updateUsage(mkCyclicSummary('2026-07-21T01:01:00.000Z', 10), 'watch');
  assert.equal(first.history.debug.self, first.history.debug);
  assert.equal(second.history.debug.self, second.history.debug);
  assert.equal(second.today.debugMeta.left, second.today.debugMeta);
  assert.equal(second.today.debugMeta.right, second.today.debugMeta);
  assert.equal(second.today.sessions['codex:c1'].debugRow.self, second.today.sessions['codex:c1'].debugRow);
});

test('readOnlyPeriods preserves reference topology across history reuse, period self-refs, and publication fields', () => {
  const state = createDeviceState({ readOnlyPeriods: true });
  const shared = { n: 1 };
  const sharedField = { tag: 'same' };
  const first = state.updateUsage({
    updatedAt: '2026-07-21T01:00:00.000Z',
    today: { totalTokens: 10, sessions: {}, projects: {} },
    month: { totalTokens: 10, sessions: {}, projects: {} },
    allTime: { totalTokens: 10, sessions: {}, projects: {} },
    history: { daily: [{ date: '2026-07-21', tokens: 10 }], debug: { left: shared, right: shared } },
    debugA: sharedField,
    debugB: sharedField
  }, 'startup');
  // Publication-wide seen map preserves sharing across top-level fields.
  assert.equal(first.debugA, first.debugB);
  assert.equal(first.history.debug.left, first.history.debug.right);

  // Separate incoming objects must not reuse previously shared history topology,
  // and period self-references on subsequent updates must preserve today.self === today.
  const secondToday = { totalTokens: 10, sessions: {}, projects: {} };
  secondToday.self = secondToday;
  const second = state.updateUsage({
    updatedAt: '2026-07-21T01:01:00.000Z',
    today: secondToday,
    month: { totalTokens: 10, sessions: {}, projects: {} },
    allTime: { totalTokens: 10, sessions: {}, projects: {} },
    history: { daily: [{ date: '2026-07-21', tokens: 10 }], debug: { left: { n: 1 }, right: { n: 1 } } },
    debugA: sharedField,
    debugB: sharedField
  }, 'watch');
  assert.notEqual(second.history, first.history);
  assert.notEqual(second.history.debug.left, second.history.debug.right);
  const snap2 = state.getSnapshot();
  assert.notEqual(snap2.history.debug.left, snap2.history.debug.right);
  assert.equal(second.today.self, second.today);
  assert.equal(snap2.today.self, snap2.today);
  assert.equal(second.debugA, second.debugB);

  // Reverse transition (separate -> shared) must also decline reuse and preserve sharing.
  const sharedAgain = { n: 1 };
  const third = state.updateUsage({
    updatedAt: '2026-07-21T01:02:00.000Z',
    today: { totalTokens: 10, sessions: {}, projects: {} },
    month: { totalTokens: 10, sessions: {}, projects: {} },
    allTime: { totalTokens: 10, sessions: {}, projects: {} },
    history: { daily: [{ date: '2026-07-21', tokens: 10 }], debug: { left: sharedAgain, right: sharedAgain } }
  }, 'watch');
  assert.notEqual(third.history, second.history);
  assert.equal(third.history.debug.left, third.history.debug.right);
  const snap3 = state.getSnapshot();
  assert.equal(snap3.history.debug.left, snap3.history.debug.right);
});

test('readOnlyPeriods preserves shared accounting periods and row-map/cross-period reference topology', () => {
  const state = createDeviceState({ readOnlyPeriods: true });

  // Shared accounting period (today === month) across repeated updates.
  const mkSharedPeriod = () => ({
    totalTokens: 20,
    sessions: {
      'codex:a': { client: 'codex', sessionId: 'a', totalTokens: 10 },
      'codex:b': { client: 'codex', sessionId: 'b', totalTokens: 10 }
    },
    projects: {}
  });
  const p1 = mkSharedPeriod();
  const r1 = state.updateUsage({
    updatedAt: '2026-07-21T02:00:00.000Z',
    today: p1,
    month: p1,
    allTime: { totalTokens: 20, sessions: {}, projects: {} }
  }, 'startup');
  assert.equal(r1.today, r1.month);
  const s1 = state.getSnapshot();
  assert.equal(s1.today, s1.month);

  const p2 = mkSharedPeriod();
  const r2 = state.updateUsage({
    updatedAt: '2026-07-21T02:01:00.000Z',
    today: p2,
    month: p2,
    allTime: { totalTokens: 20, sessions: {}, projects: {} }
  }, 'watch');
  assert.equal(r2.today, r2.month);
  const s2 = state.getSnapshot();
  assert.equal(s2.today, s2.month);

  // Row-map & cross-period transitions: shared -> separate -> shared.
  const sharedRow = { client: 'codex', sessionId: 'a', totalTokens: 10 };
  const r3 = state.updateUsage({
    updatedAt: '2026-07-21T02:02:00.000Z',
    today: { totalTokens: 20, sessions: { 'codex:a': sharedRow, 'codex:b': sharedRow }, projects: {} },
    month: { totalTokens: 20, sessions: { 'codex:a': sharedRow }, projects: {} },
    allTime: { totalTokens: 20, sessions: {}, projects: {} }
  }, 'watch');
  assert.equal(r3.today.sessions['codex:a'], r3.today.sessions['codex:b']);
  assert.equal(r3.today.sessions['codex:a'], r3.month.sessions['codex:a']);
  const s3 = state.getSnapshot();
  assert.equal(s3.today.sessions['codex:a'], s3.today.sessions['codex:b']);
  assert.equal(s3.today.sessions['codex:a'], s3.month.sessions['codex:a']);

  // Separate equal incoming rows must not collapse onto the previously shared row.
  const r4 = state.updateUsage({
    updatedAt: '2026-07-21T02:03:00.000Z',
    today: {
      totalTokens: 20,
      sessions: {
        'codex:a': { client: 'codex', sessionId: 'a', totalTokens: 10 },
        'codex:b': { client: 'codex', sessionId: 'a', totalTokens: 10 }
      },
      projects: {}
    },
    month: {
      totalTokens: 20,
      sessions: {
        'codex:a': { client: 'codex', sessionId: 'a', totalTokens: 10 }
      },
      projects: {}
    },
    allTime: { totalTokens: 20, sessions: {}, projects: {} }
  }, 'watch');
  assert.notEqual(r4.today.sessions['codex:a'], r4.today.sessions['codex:b']);
  assert.notEqual(r4.today.sessions['codex:a'], r4.month.sessions['codex:a']);
  const s4 = state.getSnapshot();
  assert.notEqual(s4.today.sessions['codex:a'], s4.today.sessions['codex:b']);
  assert.notEqual(s4.today.sessions['codex:a'], s4.month.sessions['codex:a']);

  // Reverse transition (separate -> shared) must preserve shared identity again.
  const sharedAgain = { client: 'codex', sessionId: 'a', totalTokens: 10 };
  const r5 = state.updateUsage({
    updatedAt: '2026-07-21T02:04:00.000Z',
    today: { totalTokens: 20, sessions: { 'codex:a': sharedAgain, 'codex:b': sharedAgain }, projects: {} },
    month: { totalTokens: 20, sessions: { 'codex:a': sharedAgain }, projects: {} },
    allTime: { totalTokens: 20, sessions: {}, projects: {} }
  }, 'watch');
  assert.equal(r5.today.sessions['codex:a'], r5.today.sessions['codex:b']);
  assert.equal(r5.today.sessions['codex:a'], r5.month.sessions['codex:a']);
  const s5 = state.getSnapshot();
  assert.equal(s5.today.sessions['codex:a'], s5.today.sessions['codex:b']);
  assert.equal(s5.today.sessions['codex:a'], s5.month.sessions['codex:a']);
});

test('readOnlyPeriods preserves aliases to shared history and indirect back-references to pending containers', () => {
  const state = createDeviceState({ readOnlyPeriods: true });

  // Shared history descendant aliased in a non-shared field regardless of property order.
  const x1 = { n: 1 };
  const r1 = state.updateUsage({
    updatedAt: '2026-07-21T03:00:00.000Z',
    debugBefore: x1,
    today: { totalTokens: 0, sessions: {}, projects: {} },
    month: { totalTokens: 0, sessions: {}, projects: {} },
    allTime: { totalTokens: 0, sessions: {}, projects: {} },
    history: { daily: [], x: x1 },
    debugAfter: { nested: x1 }
  }, 'startup');
  assert.equal(r1.debugBefore, r1.history.x);
  assert.equal(r1.debugAfter.nested, r1.history.x);
  const s1 = state.getSnapshot();
  assert.equal(s1.debugBefore, s1.history.x);
  assert.equal(s1.debugAfter.nested, s1.history.x);

  const x2 = { n: 1 };
  const r2 = state.updateUsage({
    updatedAt: '2026-07-21T03:00:30.000Z',
    debugBefore: x2,
    today: { totalTokens: 0, sessions: {}, projects: {} },
    month: { totalTokens: 0, sessions: {}, projects: {} },
    allTime: { totalTokens: 0, sessions: {}, projects: {} },
    history: { daily: [], x: x2 },
    debugAfter: { nested: x2 }
  }, 'watch');
  assert.equal(r2.debugBefore, r2.history.x);
  assert.equal(r2.debugAfter.nested, r2.history.x);
  const s2 = state.getSnapshot();
  assert.equal(s2.debugBefore, s2.history.x);
  assert.equal(s2.debugAfter.nested, s2.history.x);

  // Indirect back-reference from session row to enclosing period (nativeRanges.day).
  const mkPeriodBackref = (updatedAt) => {
    const day = { totalTokens: 10, sessions: {}, projects: {} };
    day.sessions.a = { client: 'codex', sessionId: 'a', totalTokens: 10, parent: day };
    return {
      updatedAt,
      today: { totalTokens: 10, sessions: {}, projects: {} },
      month: { totalTokens: 10, sessions: {}, projects: {} },
      allTime: { totalTokens: 10, sessions: {}, projects: {} },
      nativeRanges: { day }
    };
  };
  const pState = createDeviceState({ readOnlyPeriods: true });
  const pr1 = pState.updateUsage(mkPeriodBackref('2026-07-21T03:01:00.000Z'), 'startup');
  const pr2 = pState.updateUsage(mkPeriodBackref('2026-07-21T03:02:00.000Z'), 'watch');
  assert.equal(pr1.nativeRanges.day.sessions.a.parent, pr1.nativeRanges.day);
  assert.equal(pr2.nativeRanges.day.sessions.a.parent, pr2.nativeRanges.day);
  const ps2 = pState.getSnapshot();
  assert.equal(ps2.nativeRanges.day.sessions.a.parent, ps2.nativeRanges.day);

  // Indirect back-reference from session row to enclosing period map (nativeRanges).
  const mkMapBackref = (updatedAt) => {
    const ranges = {};
    ranges.day = { totalTokens: 10, sessions: { a: { client: 'codex', sessionId: 'a', totalTokens: 10, parent: ranges } }, projects: {} };
    return {
      updatedAt,
      today: { totalTokens: 10, sessions: {}, projects: {} },
      month: { totalTokens: 10, sessions: {}, projects: {} },
      allTime: { totalTokens: 10, sessions: {}, projects: {} },
      nativeRanges: ranges
    };
  };
  const mState = createDeviceState({ readOnlyPeriods: true });
  const mr1 = mState.updateUsage(mkMapBackref('2026-07-21T03:03:00.000Z'), 'startup');
  const mr2 = mState.updateUsage(mkMapBackref('2026-07-21T03:04:00.000Z'), 'watch');
  assert.equal(mr1.nativeRanges.day.sessions.a.parent, mr1.nativeRanges);
  assert.equal(mr2.nativeRanges.day.sessions.a.parent, mr2.nativeRanges);
  const ms2 = mState.getSnapshot();
  assert.equal(ms2.nativeRanges.day.sessions.a.parent, ms2.nativeRanges);
});
