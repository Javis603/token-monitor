// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createDeviceState } = require('../../src/shared/usage/deviceState');
const { serializeSyncPayload } = require('../../src/shared/syncPayload');
const { encodeFixedRangeSnapshot } = require('../../src/shared/fixedRangeSync');
const { createDeviceRuntime } = require('../../src/shared/usage/deviceRuntime');
const { composeLocalOnlySummary, completeLocalSyncStats } = require('../../src/electron/syncDisplayStats');
const { createRendererSnapshots } = require('../../src/electron/statsPublisher');

const at = '2026-01-01T00:00:00.000Z';
const key = 'claude:example';

function period(totalTokens = 10) {
  const row = { client: 'claude', sessionId: 'example', totalTokens, lastUsedAt: at, models: { opus: totalTokens } };
  return { totalTokens, clients: { claude: totalTokens }, sessions: { [key]: row } };
}

function usage() {
  return { deviceId: 'local', updatedAt: at, today: period(), month: period(), allTime: period(),
    nativeRanges: { week: period() } };
}

/** @param {object} record @returns {NonNullable<ReturnType<typeof composeLocalOnlySummary>>} */
function display(record) {
  // The finish passes the aggregate through unchanged, so the summary is set.
  return /** @type {NonNullable<ReturnType<typeof composeLocalOnlySummary>>} */ (
    composeLocalOnlySummary(record, (/** @type {object} */ stats) => stats, { nowMs: Date.parse(at) })
  );
}

test('successive worker publications reuse only identical frozen rows and keep the old snapshot readable', () => {
  const snapshots = createRendererSnapshots({ source: () => 1 });
  const state = createDeviceState({ readOnlyPeriods: true, hasRetainedSnapshots: snapshots.hasSnapshots });
  const worker = { ownsSummary: true };
  const initial = state.updateUsage(usage(), 'full', worker);
  const first = state.updateUsage(usage(), 'full', worker);
  assert.notEqual(initial.allTime.sessions[key], first.allTime.sessions[key], 'no comparison before the first reader');
  const tag = snapshots.stamp(first, {}).snapshot;
  const changed = usage();
  changed.month.sessions[key].models = { opus: 9 };
  changed.today.sessions[key].lastUsedAt = '2026-01-01T01:00:00.000Z';
  const second = state.updateUsage(changed, 'watch', worker);
  assert.equal(second.allTime.sessions[key], first.allTime.sessions[key]);
  assert.equal(second.nativeRanges.week.sessions[key], first.nativeRanges.week.sessions[key]);
  assert.notEqual(second.month.sessions[key], first.month.sessions[key]);
  assert.equal(first.month.sessions[key].models.opus, 10);
  assert.equal(second.month.sessions[key].models.opus, 9);
  assert.equal(first.today.sessions[key].lastUsedAt, at);
  assert.equal(second.today.sessions[key].lastUsedAt, changed.today.sessions[key].lastUsedAt);
  assert.throws(() => { second.allTime.sessions[key].models.opus = 1; }, TypeError);

  const next = usage();
  const { models, ...other } = next.allTime.sessions[key];
  const reordered = { models, ...other };
  next.allTime.sessions[key] = reordered;
  const third = state.updateUsage(next, 'full', worker);
  assert.deepEqual(Object.keys(third.allTime.sessions[key]), Object.keys(reordered));
  const removed = state.updateUsage({ ...usage(), allTime: { sessions: {} } }, 'full', worker);
  assert.deepEqual(removed.allTime.sessions, {});
  assert.equal(snapshots.get(tag.id, tag.source).allTime.sessions[key].totalTokens, 10);
  snapshots.clear(removed);
  const asleep = state.updateUsage(usage(), 'watch', worker);
  assert.notEqual(asleep.month.sessions[key], removed.month.sessions[key], 'release stops reconciliation');
});

test('local usage and limits share only read-only periods and keep mutable snapshots detached', () => {
  const state = createDeviceState({ readOnlyPeriods: true });
  const input = usage();
  const initial = state.updateUsage(input);
  const before = display(initial);
  input.month.sessions[key].models.opus = 4;
  assert.equal(initial.month.sessions[key].models.opus, 10);
  assert.throws(() => { initial.month.sessions[key].models.opus = 5; }, TypeError);
  assert.throws(() => { initial.nativeRanges.week.totalTokens = 1; }, TypeError);
  const snapshot = state.getSnapshot();
  snapshot.allTime.sessions[key].models.opus = 1;
  const next = state.updateLimits({ updatedAt: at, providers: [] });
  assert.notEqual(initial, next);
  assert.equal(next.nativeRanges.week.totalTokens, 10);
  assert.equal(next.allTime.sessions[key].models.opus, 10);
  assert.equal(next.month, initial.month);
  assert.equal(next.allTime, initial.allTime);
  const after = display(next);
  assert.equal(after.devices[0].periods.month, before.devices[0].periods.month);
  assert.notEqual(after.periods.month.sessions[key], before.periods.month.sessions[key]);
  assert.deepEqual(after.periods.allTime.sessions, {});
  assert.equal(/** @type {NonNullable<ReturnType<typeof completeLocalSyncStats>>} */ (completeLocalSyncStats(before)).devices[0].periods.allTime,
    /** @type {NonNullable<ReturnType<typeof completeLocalSyncStats>>} */ (completeLocalSyncStats(after)).devices[0].periods.allTime);
  next.limits.updatedAt = 'edited';
  assert.equal(state.getSnapshot().limits.updatedAt, at);
});

test('local quota refreshes and partial scans reuse immutable native views until replaced', () => {
  const state = createDeviceState({ readOnlyPeriods: true });
  const input = {
    ...usage(),
    nativeRangeWindows: { week: { start: '2025-12-29', end: '2026-01-01' } },
    nativeSessions: { today: period().sessions },
    nativeProjects: { today: { example: { tokens: 10 } } }
  };
  const first = state.updateUsage(input);
  first.nativeRangeWindows.week.start = 'changed';
  input.nativeRanges.week.sessions[key].models.opus = 99;
  input.nativeSessions.today[key].totalTokens = 99;
  input.nativeProjects.today.example.tokens = 99;
  const snapshot = state.getSnapshot();
  snapshot.nativeRanges.week.sessions[key].models.opus = 1;
  snapshot.nativeSessions.today[key].totalTokens = 1;
  snapshot.nativeProjects.today.example.tokens = 1;
  for (const next of [state.updateLimits({ providers: [] }), state.updateUsage({ today: period(12) })]) {
    assert.equal(next.nativeRangeWindows.week.start, '2025-12-29');
    assert.equal(next.nativeRanges, first.nativeRanges);
    assert.equal(next.nativeSessions, first.nativeSessions);
    assert.equal(next.nativeProjects, first.nativeProjects);
    assert.equal(next.nativeRanges.week.sessions[key].models.opus, 10);
    assert.equal(next.nativeSessions.today[key].totalTokens, 10);
    assert.equal(next.nativeProjects.today.example.tokens, 10);
    assert.ok(Object.isFrozen(next.nativeRanges.week.sessions[key].models));
    assert.ok(Object.isFrozen(next.nativeSessions.today[key]));
    assert.ok(Object.isFrozen(next.nativeProjects.today.example));
  }
  state.updateActivity({ nativeSessions: { today: period(15).sessions } });
  const active = state.updateLimits({ providers: [] });
  assert.equal(active.nativeSessions.today[key].totalTokens, 15);
  assert.equal(first.nativeSessions.today[key].totalTokens, 10);
  assert.equal(active.nativeRanges, first.nativeRanges);
  const refreshed = state.updateUsage({ ...usage(), nativeRanges: { week: period(30) } });
  assert.equal(refreshed.nativeRanges.week.totalTokens, 30);
  assert.equal(first.nativeRanges.week.totalTokens, 10);
  assert.equal(Object.hasOwn(refreshed, 'nativeSessions'), false);
  assert.equal(Object.hasOwn(refreshed, 'nativeProjects'), false);
});

test('owned worker updates, cold previews, partial updates and activity preserve independent accounting', () => {
  /** @type {ReturnType<typeof usage>[]} */
  const previews = [];
  const state = createDeviceState({ readOnlyPeriods: true,
    onColdPreview: (/** @type {ReturnType<typeof usage>} */ row) => previews.push(row) });
  state.updateUsage({ today: period(2), nativeRanges: { week: period(2) } }, 'preview', { preview: true });
  previews[0].today.totalTokens = 99;
  previews[0].nativeRanges.week.totalTokens = 99;
  state.updateLimits({ providers: [] });
  assert.equal(previews[1].nativeRanges.week.totalTokens, 2);
  assert.equal(state.getSnapshot(), null);
  const input = usage();
  const first = state.updateUsage(input, 'start', { ownsSummary: true });
  assert.equal(first.month, input.month);
  assert.equal(first.nativeRanges, input.nativeRanges);
  const preview = state.updateUsage({ today: period(12) }, 'preview', { preview: true });
  assert.equal(preview.month, first.month);
  assert.equal(preview.today.totalTokens, 12);
  assert.equal(first.today.totalTokens, 10);
  const liveActivity = { state: 'waiting', observedAt: at };
  state.updateActivity({ observations: [{ client: 'claude', sessionId: 'example', liveActivity }] });
  const next = state.updateLimits({ providers: [] });
  assert.deepEqual(next.month.sessions[key].liveActivity, liveActivity);
  assert.deepEqual(next.nativeRanges.week.sessions[key].liveActivity, liveActivity);
  assert.equal(first.nativeRanges.week.sessions[key].liveActivity, undefined);
  assert.equal(first.month.sessions[key].liveActivity, undefined);
  assert.deepEqual(next, state.getSnapshot());
  const replaced = state.updateUsage({ ...usage(), month: period(18) });
  assert.equal(display(replaced).periods.month.totalTokens, 18);
});

test('a read-only sync sink can retain immutable accounting while later publications replace it', async () => {
  const day = '2026-01-01';
  const input = { ...usage(), dailySessionPeriods: { [day]: period() }, projectsEnabled: true };
  const original = structuredClone(input);
  /** @type {(typeof input)[]} */
  const records = [];
  const runtime = createDeviceRuntime({
    sink: { readOnlyPeriods: true, enqueue: (/** @type {typeof input} */ row) => records.push(row) }
  }, {
    createUsageRuntime(/** @type {{onUpdate: (data: object, reason: string) => void}} */ options) {
      options.onUpdate(input, 'start');
      return {
        tick: () => options.onUpdate({ ...usage(), month: period(18) }, 'refresh'),
        stop() {}
      };
    },
    createLimitsRuntime(/** @type {object} */ _options, /** @type {{onUpdate: (limits: object) => void}} */ deps) {
      deps.onUpdate({ providers: [] });
      return { stop() {} };
    }
  });

  const [pending, refreshed] = records;
  for (const name of /** @type {const} */ (['today', 'month', 'allTime', 'nativeRanges', 'dailySessionPeriods'])) {
    assert.equal(refreshed[name], pending[name]);
  }
  assert.ok(Object.isFrozen(pending.dailySessionPeriods[day].sessions[key].models));
  input.dailySessionPeriods[day].sessions[key].totalTokens = 88;
  runtime.getSnapshot().dailySessionPeriods[day].sessions[key].totalTokens = 99;
  await runtime.tick('refresh');
  assert.equal(records[2].month.totalTokens, 18);
  assert.equal(Object.hasOwn(records[2], 'dailySessionPeriods'), false);
  assert.deepEqual(pending, original);
  // A delayed upload must still encode the captured revision, including its
  // range pages, even after a new scan has replaced the live record.
  assert.equal(serializeSyncPayload(pending).body, serializeSyncPayload(original).body);
  const options = { maxPageBytes: 4096 };
  const encoded = encodeFixedRangeSnapshot(pending, options);
  assert.ok(encoded.pages.length > 0);
  assert.deepEqual(encoded, encodeFixedRangeSnapshot(original, options));
  runtime.stop();
});

test('ordinary sinks and mutable observers always receive detached periods', () => {
  for (const mode of ['observer', 'sink', 'both']) {
    /** @type {ReturnType<typeof usage>[]} */
    const records = [];
    const receive = (/** @type {ReturnType<typeof usage>} */ row) => records.push(row);
    const runtime = createDeviceRuntime({
      ...(mode === 'sink' ? { readOnlyPeriods: true } : { onRecord: receive }),
      ...(mode === 'observer' ? {} : { sink: { readOnlyPeriods: mode === 'both', enqueue: receive } })
    }, {
      createUsageRuntime(/** @type {{onUpdate: (data: object, reason: string) => void}} */ options) {
        options.onUpdate(usage(), 'start');
        return { stop() {} };
      },
      createLimitsRuntime: () => ({ stop() {} })
    });
    records[0].month.totalTokens = 99;
    records[0].nativeRanges.week.totalTokens = 99;
    assert.equal(runtime.getSnapshot().nativeRanges.week.totalTokens, 10);
    assert.equal(runtime.getSnapshot().month.totalTokens, 10);
    runtime.stop();
  }
});

test('a shallow freeze on a caller period cannot opt mutable rows into the shared cache', () => {
  const device = usage();
  Object.freeze(device.month);
  const first = display(device);
  device.month.sessions[key].sessionId = 'changed';
  const second = display({ ...device });
  assert.notEqual(first.devices[0].periods.month, second.devices[0].periods.month);
  assert.ok(second.periods.month.sessions['claude:changed']);
});

test('limits publications reconsider future activity and partial previews respect the projects setting', t => {
  let clock = Date.parse(at);
  t.mock.method(Date, 'now', () => clock);
  const state = createDeviceState({ readOnlyPeriods: true });
  const input = usage();
  const liveActivity = { state: 'running', observedAt: new Date(clock + 3000).toISOString() };
  Object.assign(input.month.sessions[key], { liveActivity, projectId: 'workspace', projectLabel: 'Project' });
  const first = state.updateUsage(input);
  assert.equal(display(first).periods.month.sessions[key].liveActivity, undefined);
  clock += 4000;
  const fresh = display(state.updateLimits({ providers: [] }));
  assert.deepEqual(fresh.periods.month.sessions[key].liveActivity, liveActivity);
  assert.equal(Object.keys(fresh.periods.month.projects).length, 1);
  clock -= 4000;
  assert.equal(display(state.updateLimits({ providers: [] })).periods.month.sessions[key].liveActivity, undefined);
  const disabled = state.updateUsage({ updatedAt: at, today: period(), projectsEnabled: false }, 'preview', { preview: true });
  assert.equal(disabled.month, first.month);
  const month = display(disabled).periods.month;
  assert.equal(month.sessions[key].projectLabel, '');
  assert.equal(Object.keys(month.projects).length, 0);
});

test('retired local snapshots recover the captured accounting clock and activity after collection', (t) => {
  const { createRendererSnapshots } = require('../../src/electron/statsPublisher');
  const { localSnapshotReplay, projectLocalActivity } = require('../../src/electron/syncDisplayStats');
  let restores = 0;
  const snapshots = createRendererSnapshots({
    source: () => 1,
    replayFor(/** @type {object} */ stats) {
      const replay = localSnapshotReplay(stats);
      return replay && (() => { restores++; return replay(); });
    }
  });
  const first = display(usage());
  const { id } = snapshots.stamp(first, {}).snapshot;
  const now = Date.now();
  const patch = { observations: [{ client: 'claude', sessionId: 'example',
    liveActivity: { state: 'waiting', observedAt: new Date(now - 1000).toISOString() } }] };
  const active = projectLocalActivity(first, patch, now);
  snapshots.updateActivity(first, active);
  const expected = /** @type {NonNullable<ReturnType<typeof completeLocalSyncStats>>} */ (completeLocalSyncStats(active));
  assert.equal(expected.periods.allTime.sessions[key].liveActivity.state, 'waiting');
  const second = display({ ...usage(), allTime: period(44) });
  snapshots.stamp(second, {});
  assert.equal(snapshots.get(id, 1), active);
  assert.equal(restores, 0);

  // Simulate GC for one reference without depending on V8's scheduling.
  const deref = WeakRef.prototype.deref;
  t.mock.method(WeakRef.prototype, 'deref', /** @this {WeakRef<object>} */ function () {
    const value = deref.call(this);
    return value === active ? undefined : value;
  });
  assert.equal(snapshots.get(id, 2), null);
  assert.equal(restores, 0, 'check the generation before rebuilding');
  const recovered = snapshots.get(id, 1);
  assert.notEqual(recovered, active);
  assert.deepEqual(completeLocalSyncStats(recovered), expected);
  assert.equal(snapshots.get(id, 1), recovered);
  assert.equal(restores, 1);
  snapshots.stamp({}, {});
  snapshots.stamp({}, {});
  assert.equal(snapshots.get(id, 1), null, 'recovery does not extend the retention window');
});
