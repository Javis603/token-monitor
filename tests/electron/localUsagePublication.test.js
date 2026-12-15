// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createDeviceState } = require('../../src/shared/usage/deviceState');
const { createDeviceRuntime } = require('../../src/shared/usage/deviceRuntime');
const { composeLocalOnlySummary, completeLocalSyncStats } = require('../../src/electron/syncDisplayStats');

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

/** @param {object} record */
function display(record) {
  return composeLocalOnlySummary(record, (/** @type {object} */ stats) => stats, { nowMs: Date.parse(at) });
}

test('local usage and limits share only read-only periods and keep mutable snapshots detached', () => {
  const state = createDeviceState({ readOnlyPeriods: true });
  const input = usage();
  const initial = state.updateUsage(input);
  const before = display(initial);
  input.month.sessions[key].models.opus = 4;
  assert.equal(initial.month.sessions[key].models.opus, 10);
  assert.throws(() => { initial.month.sessions[key].models.opus = 5; }, TypeError);
  initial.nativeRanges.week.totalTokens = 1;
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
  assert.equal(completeLocalSyncStats(before).devices[0].periods.allTime,
    completeLocalSyncStats(after).devices[0].periods.allTime);
  next.limits.updatedAt = 'edited';
  assert.equal(state.getSnapshot().limits.updatedAt, at);
});

test('owned worker updates, cold previews, partial updates and activity preserve independent accounting', () => {
  /** @type {ReturnType<typeof usage>[]} */
  const previews = [];
  const state = createDeviceState({ readOnlyPeriods: true,
    onColdPreview: (/** @type {ReturnType<typeof usage>} */ row) => previews.push(row) });
  state.updateUsage({ today: period(2) }, 'preview', { preview: true });
  previews[0].today.totalTokens = 99;
  assert.equal(state.getSnapshot(), null);
  const input = usage();
  const first = state.updateUsage(input, 'start', { ownsSummary: true });
  assert.equal(first.month, input.month);
  const preview = state.updateUsage({ today: period(12) }, 'preview', { preview: true });
  assert.equal(preview.month, first.month);
  assert.equal(preview.today.totalTokens, 12);
  assert.equal(first.today.totalTokens, 10);
  const liveActivity = { state: 'waiting', observedAt: at };
  state.updateActivity({ observations: [{ client: 'claude', sessionId: 'example', liveActivity }] });
  const next = state.updateLimits({ providers: [] });
  assert.deepEqual(next.month.sessions[key].liveActivity, liveActivity);
  assert.equal(first.month.sessions[key].liveActivity, undefined);
  assert.deepEqual(next, state.getSnapshot());
  const replaced = state.updateUsage({ ...usage(), month: period(18) });
  assert.equal(display(replaced).periods.month.totalTokens, 18);
});

test('default consumers and runtimes with an upload sink always receive detached periods', () => {
  for (const upload of [false, true]) {
    /** @type {ReturnType<typeof usage>[]} */
    const records = [];
    const runtime = createDeviceRuntime({
      ...(upload ? { readOnlyPeriods: true, sink: { enqueue: (/** @type {ReturnType<typeof usage>} */ row) => records.push(row) } }
        : { onRecord: (/** @type {ReturnType<typeof usage>} */ row) => records.push(row) })
    }, {
      createUsageRuntime(/** @type {{onUpdate: (data: object, reason: string) => void}} */ options) {
        options.onUpdate(usage(), 'start');
        return { stop() {} };
      },
      createLimitsRuntime: () => ({ stop() {} })
    });
    records[0].month.totalTokens = 99;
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
  const expected = completeLocalSyncStats(active);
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
