'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { prepareStatsPush } = require('../../src/electron/statsDelivery.mts');
const { createRendererSnapshots } = require('../../src/electron/statsPublisher');
const { applyStatsDelta } = require('../../src/shared/statsDelta');

function frame(total) {
  function statsWithTitle(title) {
    const today = { projects: { repo: {} }, sessions: { session: { total, title } } };
    return { periods: { today, allTime: today }, devices: [{ periods: { today } }] };
  }
  const payload = { event: 'stats', data: { stats: statsWithTitle('Private title'), reason: 'local', at: 'now', mode: 'client' } };
  return { payload, visibleStats: statsWithTitle(''), widget: true, dashboard: true, previous: null };
}

test('the widget delta and full Dashboard snapshot describe the same presentation and preserve metadata', () => {
  const snapshots = createRendererSnapshots({ source: () => 1 });
  const first = prepareStatsPush({ ...frame(1), snapshots });
  const input = frame(2);
  const original = input.payload.data.stats;
  const { widget, dashboard, fingerprint } = prepareStatsPush({ ...input, snapshots, previous: first.fingerprint });
  assert.equal('stats' in widget.data, false);
  assert.equal('statsDelta' in dashboard.data, false);
  assert.equal(input.payload.data.stats, original);
  assert.equal(widget.data.mode, 'client');
  assert.equal(widget.data.reason, 'local');
  assert.equal(widget.data.at, 'now');
  const next = applyStatsDelta(first.widget.data.stats, widget.data.statsDelta);
  assert.deepEqual(next.snapshot, dashboard.data.stats.snapshot);
  assert.deepEqual(next.snapshot, fingerprint.snapshot);
  assert.equal(snapshots.get(next.snapshot.id, 1), original);
  assert.equal(original.periods.today.sessions.session.title, 'Private title');
  assert.equal(next.devices[0].periods.today.projects, undefined);
  assert.deepEqual(dashboard.data.stats.devices[0].periods.today.projects, { repo: {} });
  for (const stats of [next, dashboard.data.stats]) {
    assert.deepEqual(stats.periods.today.sessions.session, { total: 2, title: '' });
    assert.equal(stats.periods.allTime.sessions, undefined);
    assert.equal(stats.devices[0].periods.today.sessions, undefined);
  }
});

test('hidden windows skip projection, and a Dashboard-only push projects once without hashing widget rows', () => {
  const snapshots = createRendererSnapshots({ source: () => 1 });
  const input = frame(1);
  let projections = 0;
  Object.defineProperty(input.visibleStats, 'revision', { enumerable: true, get() { return ++projections; } });
  const hidden = prepareStatsPush({ ...input, snapshots, widget: false, dashboard: false });
  assert.deepEqual(hidden, { widget: null, dashboard: null, fingerprint: null });
  assert.equal(projections, 0);
  const result = prepareStatsPush({ ...input, snapshots, widget: false });
  assert.equal(projections, 1);
  assert.equal(result.widget, null);
  assert.equal(result.fingerprint, null);
  assert.deepEqual(result.dashboard.data.stats.devices[0].periods.today.projects, { repo: {} });
});

test('a seed, a read, a presentation refresh and a source change each start with a full widget snapshot', () => {
  let source = 1;
  const snapshots = createRendererSnapshots({ source: () => source });
  const { fingerprint: previous } = prepareStatsPush({ ...frame(1), snapshots });
  for (const reason of ['anchor', 'read', 'presentation', 'local']) {
    const input = frame(2);
    input.payload.data.reason = reason;
    if (reason === 'local') source++;
    const deferred = reason === 'anchor';
    const result = prepareStatsPush({ ...input, snapshots, previous, deferred, widget: !deferred });
    assert.equal(result.widget.data.stats.snapshot.source, source);
    assert.equal('statsDelta' in result.widget.data, false);
    assert.equal(result.dashboard === null, deferred);
  }
});
