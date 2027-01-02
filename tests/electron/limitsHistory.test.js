'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createLimitsHistoryStore } = require('../../src/electron/limits/historyStore');
const { historyAccountKey, historyRowKey } = require('../../src/electron/limits/historyIdentity');
const { LIMIT_PROVIDER_IDS } = require('../../src/shared/limits/providers');
const { distribution, segments, trendBounds, historyReadings } = require('../../src/electron/renderer/limits/historyModel');
const { historyBounds, createLimitsHistoryController } = require('../../src/electron/limits/historyController');
const { EventEmitter } = require('node:events');
const { normalizeLimitProvider } = require('../../src/shared/limits/core');
const { mapClaudeUsageToProvider } = require('../../src/shared/providers/claude/limits');

const at = (day, hour, minute = 0) => new Date(2026, 10, day, hour, minute).getTime();
const point = (time, value, reset = null) => ({ at: time, value, reset, interval: 300_000, balance: false, unit: 'pp' });
function provider(time, used = 20) {
  return { provider: 'codex', accountKey: 'account-a', accountEmail: 'private@example.com', status: 'ok', updatedAt: new Date(time).toISOString(),
    windows: [{ kind: 'weekly', label: 'Weekly', usedPercent: used, remainingPercent: 100 - used, resetsAt: new Date(at(8, 0)).toISOString() }] };
}

const { DatabaseSync } = require('node:sqlite');
const { createHistoryDatabase, retentionStart } = require('../../src/electron/limits/historyDatabase');
const { dayKey } = require('../../src/electron/renderer/limits/historyModel');

const streamA = 'a'.repeat(64), streamB = 'b'.repeat(64);
const accountA = 'c'.repeat(64), accountB = 'd'.repeat(64);
function action(time, value = 20, { id = streamA, account = accountA, source = '', reset = null, interval = 300_000 } = {}) {
  return { account, source, windows: [{ id, point: { ...point(time, value, reset), interval } }] };
}
function databaseFixture(t, clock = at(2, 12)) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-sqlite-'));
  const file = path.join(directory, 'history.sqlite');
  const errors = [];
  let database = createHistoryDatabase(file, { onError: error => errors.push(error) });
  const inspect = new DatabaseSync(file, { readOnly: true });
  const fixture = {
    file, errors, clock,
    record(actions) { return database.record(actions, fixture.clock); },
    query(range = { grain: 'day', day: dayKey(fixture.clock) }, id = streamA) {
      return database.query([{ id, key: 'weekly', window: { kind: 'weekly' } }], range, fixture.clock);
    },
    sql(query, ...args) { return inspect.prepare(query).all(...args).map(row => ({ ...row })); },
    reopen() { database.close(); database = createHistoryDatabase(file, { onError: error => errors.push(error) }); }
  };
  t.after(() => { inspect.close(); database.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return fixture;
}

test('trend axes show the complete advertised cycle regardless of when observation starts', () => {
  const weekly = { windowMinutes: 10080, resetsAt: new Date(at(6, 18)).toISOString() };
  for (const now of [at(1, 10), at(3, 11), at(6, 17)]) {
    assert.deepEqual(trendBounds(weekly, now), { start: at(6, 18) - 7 * 86400_000, end: at(6, 18), cycle: true });
  }
  assert.deepEqual(trendBounds({ windowMinutes: 300, resetsAt: new Date(at(3, 18)).toISOString() }, at(3, 14)),
    { start: at(3, 13), end: at(3, 18), cycle: true });
  const now = at(3, 11);
  assert.deepEqual(trendBounds({}, now), { start: now - 14 * 86400_000, end: now, cycle: false });
});

test('an advertised weekly cycle keeps missing early observations empty instead of fabricating a starting reading', t => {
  const f = databaseFixture(t, at(3, 12));
  f.record([action(at(3, 11), 20, { reset: at(6, 18) })]);
  const result = f.query().windows[0];
  assert.deepEqual(result.points.map(p => [p.at, p.value]), [[at(3, 11), 20]]);
  assert.equal(result.distribution.buckets.at(-1).value, null);
});

for (const source of ['oauth', 'web']) {
  test(`Claude ${source} mapped quota windows carry minutes matching their semantic cycle bounds`, () => {
    const row = mapClaudeUsageToProvider({
      five_hour: { utilization: 3, resets_at: new Date(at(3, 15)).toISOString() },
      seven_day: { utilization: 0, resets_at: new Date(at(6, 18)).toISOString() },
      limits: [{ kind: 'weekly_scoped', scope: { model: { display_name: 'Fable' } }, utilization: 4, resets_at: new Date(at(5, 18)).toISOString() }]
    }, { source, updatedAt: new Date(at(3, 11)).toISOString() });
    assert.equal(row.windows.length, 3);
    assert.deepEqual(row.windows.map(window => window.windowMinutes), [300, 10080, 10080]);
    assert.deepEqual(row.windows.map(window => trendBounds(window, at(3, 11), row.provider)), [
      { start: at(3, 10), end: at(3, 15), cycle: true },
      { start: at(6, 18) - 7 * 86400_000, end: at(6, 18), cycle: true },
      { start: at(5, 18) - 7 * 86400_000, end: at(5, 18), cycle: true }
    ]);
  });
}

test('semantic cycle durations never override explicit minutes or invent another provider session length', () => {
  const reset = new Date(at(3, 15)).toISOString();
  assert.deepEqual(trendBounds({ kind: 'weekly', windowMinutes: 60, resetsAt: reset }, at(3, 11)),
    { start: at(3, 14), end: at(3, 15), cycle: true });
  assert.deepEqual(trendBounds({ kind: 'daily', resetsAt: reset }, at(3, 11)),
    { start: at(2, 15), end: at(3, 15), cycle: true });
  assert.deepEqual(trendBounds({ kind: 'session', resetsAt: reset }, at(3, 11), 'other'),
    { start: at(3, 11) - 14 * 86400_000, end: at(3, 11), cycle: false });
});

test('SQLite queries use Claude semantic session bounds and retain only actual observations inside the cycle', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-claude-cycle-'));
  const store = createLimitsHistoryStore(path.join(directory, 'history.sqlite'), { now: () => at(3, 12) });
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  let row;
  for (const time of [at(-2, 12), at(3, 9), at(3, 11)]) {
    row = mapClaudeUsageToProvider({
      five_hour: { utilization: 3, resets_at: new Date(at(3, 15)).toISOString() },
      seven_day: { utilization: 0, resets_at: new Date(at(6, 18)).toISOString() }
    }, { accountKey: 'claude-cycle', source: 'oauth', updatedAt: new Date(time).toISOString() });
    await store.record('local', { providers: [row] });
  }
  const result = await store.query('local', row);
  assert.deepEqual(result.windows[0].points.map(p => p.at), [at(3, 11)]);
  assert.deepEqual(result.windows[1].points.map(p => p.at), [at(3, 9), at(3, 11)]);
});

test('SQLite stores one unchanged value across hours with only hourly coverage records', t => {
  const fixture = databaseFixture(t);
  const raw = [];
  const actions = [];
  for (let time = at(2, 8); time < at(2, 12); time += 60_000) {
    raw.push({ ...point(time, 20), interval: 60_000 });
    actions.push(action(time, 20, { interval: 60_000 }));
  }
  fixture.record(actions);
  assert.deepEqual(fixture.sql('SELECT at, until, value FROM runs'), [{ at: at(2, 8), until: at(2, 11, 59), value: 20 }]);
  const coverage = fixture.sql('SELECT samples, max_gap FROM coverage');
  assert.equal(coverage.length, 4);
  assert.ok(coverage.every(row => row.samples === 60 && row.max_gap === 60_000));
  for (const grain of ['hour', 'day']) {
    const range = { grain, day: dayKey(fixture.clock) };
    const result = fixture.query(range).windows[0];
    assert.deepEqual(result.distribution, distribution(raw, { ...range, now: fixture.clock }));
    assert.equal(segments(result.points).length, 1);
  }
  fixture.reopen();
  fixture.record([action(at(2, 12), 20, { interval: 60_000 })]);
  assert.equal(fixture.sql('SELECT id FROM runs').length, 1);
  fixture.clock += 60_000;
  fixture.record([action(fixture.clock, 21, { interval: 60_000 })]);
  assert.equal(fixture.sql('SELECT id FROM runs').length, 2);
});

test('mixed changes, midnight, resets, sampling cadence and outages preserve daily and hourly results', t => {
  const fixture = databaseFixture(t);
  const raw = [], actions = [];
  let value = 20, time = at(1, 22), reset = at(8, 0);
  for (let index = 0; index < 120; index++) {
    const interval = index < 65 ? 300_000 : 60_000;
    time += index === 30 ? 3600_000 : interval;
    if (index === 60) { value = 0; reset = at(9, 0); }
    else if (index % 9 === 0) value += 2;
    raw.push({ ...point(time, value, reset), interval });
    actions.push(action(time, value, { reset, interval }));
  }
  fixture.record(actions);
  for (const grain of ['day', 'hour']) {
    const range = { grain, day: dayKey(fixture.clock) };
    assert.deepEqual(fixture.query(range).windows[0].distribution, distribution(raw, { ...range, now: fixture.clock }));
  }
});

for (const scenario of [
  { name: 'unchanged deadline', values: [78, 80, 0, 3], after: 0 },
  { name: 'new deadline', values: [78, 80, 0, 3], after: 0, moved: true },
  { name: 'no advertised deadline', values: [78, 80, 0, 3], after: 0, missing: true },
  { name: 'partial refill before the deadline', values: [78, 80, 25, 28], after: 25 },
  { name: 'two unscheduled resets', values: [78, 80, 0, 3, 0, 4], after: 0, twice: true }
]) {
  test(`Codex unscheduled reset with ${scenario.name} survives restart and preserves consumption`, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-reset-'));
    const file = path.join(directory, 'history.sqlite');
    const errors = [];
    const options = { now: () => at(2, 12), onError: error => errors.push(error.message) };
    let store = createLimitsHistoryStore(file, options);
    t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
    let row;
    for (const [index, value] of scenario.values.entries()) {
      row = provider(at(2, 10, index * 5), value);
      row.windows[0].windowMinutes = 10080;
      row.windows[0].resetsAt = scenario.missing ? null
        : new Date(at(scenario.moved && index >= 2 ? 9 : 8, 0)).toISOString();
      await store.record('local', { refreshMs: 300_000, providers: [row] });
      if (index === 2) { await store.close(); store = createLimitsHistoryStore(file, options); }
    }
    const daily = await store.query('local', row);
    const hourly = await store.query('local', row, { grain: 'hour', day: '2026-11-02' });
    const expected = scenario.twice ? 9 : 5;
    assert.deepEqual(segments(daily.windows[0].points).map(run => run.map(p => p.value)),
      scenario.twice ? [[78, 80], [0, 3], [0, 4]] : [[78, 80], [scenario.after, scenario.after + 3]]);
    assert.equal(daily.windows[0].distribution.buckets.at(-1).value, expected);
    assert.equal(daily.windows[0].distribution.buckets.at(-1).uncertain, true);
    assert.equal(daily.windows[0].distribution.resets, scenario.twice ? 2 : 1);
    assert.equal(daily.windows[0].distribution.unallocated, 0);
    assert.equal(hourly.windows[0].distribution.buckets.find(bucket => new Date(bucket.at).getHours() === 10).value, expected);
    assert.deepEqual(errors, []);
  });
}

test('portable account identities merge devices for every provider while row handles and quota pools stay distinct', () => {
  for (const id of LIMIT_PROVIDER_IDS) {
    const a = { ...provider(at(2, 10)), provider: id, sourceDeviceId: 'mac', sourceDetail: 'MacBook' };
    const b = { ...a, sourceDeviceId: 'pc', sourceDetail: 'Desktop', accountLabel: 'Renamed plan' };
    assert.equal(historyAccountKey(a), historyAccountKey(b), id);
    assert.notEqual(historyRowKey(a), historyRowKey(b), id);
    for (const difference of [{ accountKey: 'other' }, { region: 'cn-personal' }, { workspaceKind: 'team' }, { adapterId: 'other-adapter' }]) {
      assert.notEqual(historyAccountKey(a), historyAccountKey({ ...a, ...difference }), `${id}: ${JSON.stringify(difference)}`);
      assert.notEqual(historyRowKey(a), historyRowKey({ ...a, ...difference }), id);
    }
  }
  for (const row of [
    { provider: 'codex', accountLabel: 'Pro' },
    { provider: 'antigravity', accountKey: 'local-rpc-id' },
    { provider: 'kiro', accountKey: 'default-id', source: 'cli' }
  ]) {
    assert.notEqual(historyAccountKey({ ...row, sourceDeviceId: 'a' }), historyAccountKey({ ...row, sourceDeviceId: 'b' }));
  }
  const muse = { ...provider(at(2, 10)), provider: 'muse' };
  assert.notEqual(historyAccountKey({ ...muse, source: 'cli' }), historyAccountKey({ ...muse, source: 'web' }));
});

test('all providers share one persisted account history when the reporting device changes', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-devices-'));
  const file = path.join(directory, 'history.sqlite');
  const options = { now: () => at(2, 12) };
  let store = createLimitsHistoryStore(file, options);
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  for (const [index, value] of [20, 22, 25].entries()) {
    await store.record('hub-a', { providers: LIMIT_PROVIDER_IDS.map(id => ({
      ...provider(at(2, 10, index * 5), value), provider: id,
      sourceDeviceId: index < 2 ? 'mac' : 'pc', sourceDetail: index < 2 ? 'MacBook' : 'Desktop'
    })) });
  }
  await store.close();
  store = createLimitsHistoryStore(file, options);
  for (const id of LIMIT_PROVIDER_IDS) {
    const row = { ...provider(at(2, 10, 10), 25), provider: id, sourceDeviceId: 'mac', sourceDetail: 'MacBook' };
    const a = await store.query('hub-a', row);
    const b = await store.query('hub-a', { ...row, sourceDeviceId: 'pc', sourceDetail: 'Desktop' });
    assert.deepEqual(a, b, id);
    assert.deepEqual(a.windows[0].points.map(p => p.value), [20, 22, 25], id);
    assert.equal(a.windows[0].distribution.buckets.at(-1).value, 5, id);
    assert.equal(a.windows[0].distribution.buckets.at(-1).observations, 3, id);
    const hourly = await store.query('hub-a', row, { grain: 'hour', day: '2026-11-02' });
    assert.equal(hourly.windows[0].distribution.buckets.find(b => new Date(b.at).getHours() === 10).value, 5, id);
    assert.deepEqual((await store.query('hub-b', row)).windows[0].points, a.windows[0].points, id);
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM streams').get().n, LIMIT_PROVIDER_IDS.length);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM history_origins').get().n, LIMIT_PROVIDER_IDS.length * 2);
  } finally { db.close(); }
  const bytes = fs.readFileSync(file);
  assert.equal(bytes.includes(Buffer.from('MacBook')), false);
  assert.equal(bytes.includes(Buffer.from('private@example.com')), false);
});

test('identical multi-device samples deduplicate without splitting a multi-hour flat run', t => {
  const f = databaseFixture(t);
  const actions = [];
  for (let time = at(2, 8); time <= at(2, 11); time += 300_000) {
    actions.push(action(time, 20, { source: 'a' }), action(time, 20, { source: 'b' }));
  }
  f.record(actions);
  f.reopen();
  f.record([action(at(2, 11), 20, { source: 'b' }), action(at(2, 11), 20, { source: 'a' })]);
  assert.equal(f.sql('SELECT COUNT(*) AS n FROM runs')[0].n, 1);
  assert.equal(f.sql('SELECT SUM(samples) AS n FROM coverage')[0].n, 37);
  assert.equal(f.sql('SELECT COUNT(*) AS n FROM history_run_sources')[0].n, 2);
  const daily = f.query().windows[0];
  assert.equal(daily.distribution.buckets.at(-1).observations, 37);
  assert.equal(daily.distribution.buckets.at(-1).value, 0);
  assert.equal(daily.distribution.buckets.at(-1).uncertain, false);
  assert.equal(segments(daily.points).length, 1);
});

test('delayed device readings and per-origin cached replays never rewrite a newer timeline', t => {
  const f = databaseFixture(t);
  f.record([action(at(2, 10), 20, { source: 'a' }), action(at(2, 10, 5), 22, { source: 'a' }),
    action(at(2, 10, 10), 25, { source: 'b' })]);
  f.reopen();
  f.record([action(at(2, 10, 5), 90, { source: 'a' }), action(at(2, 10, 8), 95, { source: 'c' }),
    action(at(2, 10, 10), 99, { source: 'b' }), action(at(2, 10, 15), 26, { source: 'b' })]);
  const result = f.query().windows[0];
  assert.deepEqual(result.points.map(p => p.value), [20, 22, 25, 26]);
  assert.equal(result.distribution.buckets.at(-1).value, 6);
  assert.equal(result.distribution.buckets.at(-1).observations, 4);
  assert.equal(result.distribution.resets, 0);
  assert.equal(result.distribution.buckets.at(-1).uncertain, false);
});

for (const conflicting of [{ value: 0, reset: null }, { value: 22, reset: at(9, 0) }]) {
  test(`a same-time reading from another device ${JSON.stringify(conflicting)} adds nothing`, t => {
    const f = databaseFixture(t);
    f.record([action(at(2, 10), 20, { source: 'a' }), action(at(2, 10, 5), 22, { source: 'a' }),
      action(at(2, 10, 5), conflicting.value, { source: 'b', reset: conflicting.reset })]);
    f.reopen();
    for (const grain of ['day', 'hour']) {
      const data = f.query({ grain, day: dayKey(f.clock) }).windows[0].distribution;
      const bucket = grain === 'day' ? data.buckets.at(-1) : data.buckets.find(b => new Date(b.at).getHours() === 10);
      assert.equal(bucket.value, 2);
      assert.equal(bucket.observations, 2);
      assert.equal(bucket.uncertain, false);
      assert.equal(data.resets, 0);
    }
    assert.equal(f.sql('SELECT COUNT(*) AS n FROM runs')[0].n, 2);
  });
}

test('a contradictory device is ignored while the timeline is current and only starts a baseline after it falls silent', t => {
  const f = databaseFixture(t);
  f.record([action(at(2, 10), 78, { source: 'a' }), action(at(2, 10, 5), 80, { source: 'a' }),
    action(at(2, 10, 10), 0, { source: 'b' })]);
  assert.deepEqual(f.query().windows[0].points.map(p => p.value), [78, 80]);
  f.reopen();
  f.record([action(at(2, 10, 15), 81, { source: 'a' }),
    action(at(2, 10, 20), 3, { source: 'b' }), // A is current: stale.
    action(at(2, 10, 35), 4, { source: 'b' }), // A fell silent; uncertain baseline.
    action(at(2, 10, 40), 7, { source: 'b' }),
    action(at(2, 10, 45), 85, { source: 'a' }), // Provider values are trusted once both report again.
    { account: accountA, source: 'a', failed: true },
    action(at(2, 10, 45), 8, { source: 'b' })]); // Same time: adds nothing.
  const daily = f.query().windows[0];
  const hourly = f.query({ grain: 'hour', day: dayKey(f.clock) }).windows[0];
  assert.deepEqual(daily.points.map(p => p.value), [78, 80, 81, 4, 7, 85]);
  assert.equal(daily.distribution.buckets.at(-1).value, 84);
  assert.equal(daily.distribution.buckets.at(-1).uncertain, true);
  assert.equal(daily.distribution.unallocated, 0);
  assert.equal(daily.distribution.resets, 0);
  assert.equal(daily.distribution.buckets.at(-1).observations, 6);
  assert.equal(hourly.distribution.buckets.find(b => new Date(b.at).getHours() === 10).value, 84);
  assert.equal(hourly.distribution.unallocated, 0);
  assert.equal(hourly.distribution.resets, 0);
  assert.deepEqual(segments(daily.points).map(s => s.map(p => p.value)), [[78, 80, 81], [4, 7, 85]]);
  const before = hourly.distribution;
  f.reopen();
  assert.deepEqual(f.query({ grain: 'hour', day: dayKey(f.clock) }).windows[0].distribution, before);
});

for (const failed of [false, true]) {
  test(`repeated compatible source handoffs retain same-day net changes after restart (failed: ${failed})`, t => {
    const f = databaseFixture(t, at(6, 12));
    const sample = (hour, minute, value, source) => action(at(6, hour, minute), value, { source, reset: at(9, 1, 57) });
    f.record([sample(10, 0, 54, 'a'), sample(10, 5, 55, 'a')]);
    if (failed) f.record([{ account: accountA, source: 'a', failed: true }]);
    f.record([sample(10, failed ? 10 : 40, 56, 'b')]);
    f.reopen();
    if (failed) f.record([{ account: accountA, source: 'b', failed: true }]);
    f.record([sample(failed ? 10 : 11, 15, 56, 'a')]);
    if (failed) f.record([{ account: accountA, source: 'a', failed: true }]);
    f.record([sample(failed ? 10 : 11, failed ? 20 : 50, 58, 'b')]);
    f.reopen();
    const daily = f.query().windows[0];
    assert.equal(daily.distribution.buckets.at(-1).value, 4);
    assert.equal(daily.distribution.unallocated, 0);
    assert.equal(daily.distribution.buckets.at(-1).uncertain, true);
    assert.equal(daily.distribution.resets, 0);
    assert.deepEqual(segments(daily.points).map(s => s.map(p => p.value)), [[54, 55, 56, 56, 58]]);
    const hourly = f.query({ grain: 'hour', day: dayKey(f.clock) }).windows[0].distribution;
    assert.equal(hourly.buckets.find(b => new Date(b.at).getHours() === 10).value, failed ? 4 : 2);
    assert.equal(hourly.buckets.find(b => new Date(b.at).getHours() === 11).value, failed ? null : 2);
    assert.equal(hourly.unallocated, 0);
  });
}

test('a contradictory reading leaves no lasting boundary for a later compatible takeover', t => {
  const f = databaseFixture(t);
  f.record([action(at(2, 10), 78, { source: 'a' }), action(at(2, 10, 5), 80, { source: 'a' }),
    action(at(2, 10, 10), 0, { source: 'b' }), action(at(2, 10, 15), 81, { source: 'a' })]);
  f.reopen();
  f.record([action(at(2, 10, 35), 85, { source: 'b' }), action(at(2, 10, 40), 86, { source: 'b' })]);
  f.reopen();
  for (const grain of ['day', 'hour']) {
    const entry = f.query({ grain, day: dayKey(f.clock) }).windows[0];
    const bucket = entry.distribution.buckets.find(b => grain === 'day' ? b.key === dayKey(f.clock) : new Date(b.at).getHours() === 10);
    assert.equal(bucket.value, 8, 'the ignored contradiction does not hold back the takeover');
    assert.equal(entry.distribution.unallocated, 0);
    assert.equal(entry.distribution.resets, 0);
    assert.deepEqual(segments(entry.points).map(s => s.map(p => p.value)), [[78, 80, 81, 85, 86]]);
  }
});

test('observers of one account merge by observation time without a lasting source guard', t => {
  const f = databaseFixture(t, at(3, 12));
  const sample = (time, value, source, reset) => action(time, value, { source, reset });
  const oldReset = at(3, 0), newReset = at(10, 0);
  f.record([sample(at(2, 23, 45), 90, 'a', oldReset), sample(at(2, 23, 50), 91, 'a', oldReset)]);
  f.record([sample(at(3, 0, 1), 0, 'b', newReset), // Another observer reports the new cycle first.
    sample(at(3, 0, 2), 91, 'a', oldReset), // A lagging observer still reports the passed deadline.
    sample(at(3, 0, 6), 1, 'a', newReset), { account: accountA, source: 'a', failed: true },
    sample(at(3, 0, 11), 2, 'b', newReset), sample(at(3, 0, 16), 3, 'b', newReset)]);
  f.reopen();
  const entry = f.query().windows[0];
  assert.equal(entry.distribution.buckets.at(-1).value, 3);
  assert.equal(f.sql('SELECT unallocated FROM daily WHERE day = ?', dayKey(at(3, 12)))[0].unallocated, 0);
  assert.deepEqual(segments(entry.points.filter(p => p.at > oldReset)).map(s => s.map(p => p.value)), [[0, 1, 2, 3]]);
});

test('a guard saved by an earlier version no longer interrupts compatible handoffs', t => {
  const f = databaseFixture(t);
  f.record([action(at(2, 10), 20, { source: 'a', reset: at(8, 0) })]);
  const writable = new DatabaseSync(f.file);
  writable.prepare('UPDATE streams SET guarded = 1').run();
  writable.close();
  f.reopen();
  f.record([{ account: accountA, source: 'a', failed: true },
    action(at(2, 10, 5), 22, { source: 'b', reset: at(8, 0) }), action(at(2, 10, 10), 25, { source: 'b', reset: at(8, 0) })]);
  const entry = f.query().windows[0];
  assert.equal(entry.distribution.buckets.at(-1).value, 5);
  assert.equal(entry.distribution.unallocated, 0);
  assert.equal(segments(entry.points).length, 1);
});

test('an unscheduled reset one observer saw keeps counting when another observer continues', t => {
  const f = databaseFixture(t);
  const reset = at(8, 0);
  f.record([action(at(2, 10), 80, { source: 'a', reset }), action(at(2, 10, 5), 81, { source: 'b', reset }),
    action(at(2, 10, 10), 2, { source: 'b', reset }), action(at(2, 10, 15), 3, { source: 'a', reset })]);
  const result = f.query().windows[0].distribution;
  assert.equal(result.resets, 1);
  assert.equal(result.unallocated, 0);
  assert.equal(result.buckets.at(-1).value, 2);
});

test('a reset after another observer\'s baseline lets the returning observer count again', t => {
  const f = databaseFixture(t);
  const reset = at(8, 0);
  f.record([action(at(2, 10), 80, { source: 'a', reset }), action(at(2, 10, 20), 4, { source: 'b', reset }),
    action(at(2, 10, 25), 7, { source: 'b', reset }), action(at(2, 10, 30), 2, { source: 'b', reset }),
    action(at(2, 10, 35), 3, { source: 'a', reset })]);
  const result = f.query().windows[0].distribution;
  assert.equal(result.buckets.at(-1).value, 4);
  assert.equal(result.unallocated, 0);
});

test('rounding readings keep their observer current for another device\'s contradiction', t => {
  const f = databaseFixture(t);
  const reset = at(8, 0);
  f.record([action(at(2, 10), 50, { source: 'a', reset }), action(at(2, 10, 5), 49.9, { source: 'a', reset }),
    action(at(2, 10, 10), 49.9, { source: 'a', reset }), action(at(2, 10, 15), 49.9, { source: 'a', reset }),
    action(at(2, 10, 16), 0, { source: 'b', reset }), action(at(2, 10, 20), 50.1, { source: 'a', reset })]);
  const entry = f.query().windows[0];
  assert.deepEqual(entry.points.map(p => p.value), [50, 50.1]);
  assert.ok(Math.abs(entry.distribution.buckets.at(-1).value - 0.1) < 1e-9);
});

test('rejected replacement observers cannot keep each other current', t => {
  const f = databaseFixture(t);
  const reset = at(8, 0);
  const actions = [action(at(2, 10), 50, { source: 'a', reset })];
  for (let minute = 5; minute <= 30; minute += 5) actions.push(action(at(2, 10, minute), 0, { source: minute % 10 ? 'b' : 'c', reset }));
  f.record(actions);
  const points = f.query().windows[0].points;
  assert.deepEqual([...new Set(points.map(p => p.value))], [50, 0]);
  assert.equal(points[1].at, at(2, 10, 15), 'the silent observer stops holding the timeline after the sampling gap');
});

test('rounding readings keep their observer current for another device\'s missing reading', t => {
  const f = databaseFixture(t);
  const reset = at(8, 0);
  const actions = [action(at(2, 10), 50, { source: 'a', reset })];
  for (let minute = 5; minute <= 20; minute += 5) actions.push(action(at(2, 10, minute), 49.9, { source: 'a', reset }));
  const missing = action(at(2, 10, 21), 0, { source: 'b', reset });
  missing.windows[0].point = { at: at(2, 10, 21), interval: 300_000, missing: true };
  actions.push(missing, { account: accountA, source: 'b', failed: true }, action(at(2, 10, 25), 51, { source: 'a', reset }));
  f.record(actions);
  const result = f.query().windows[0].distribution;
  assert.equal(result.buckets.at(-1).value, 1);
  assert.equal(result.unallocated, 0);
});

test('the owner\'s rounding reading after a failed refresh keeps it current for a missing reading', t => {
  const f = databaseFixture(t);
  const reset = at(8, 0);
  const missing = action(at(2, 10, 7), 0, { source: 'b', reset });
  missing.windows[0].point = { at: at(2, 10, 7), interval: 300_000, missing: true };
  f.record([action(at(2, 10), 50, { source: 'a', reset }), { account: accountA, source: 'a', failed: true },
    action(at(2, 10, 5), 49.9, { source: 'a', reset }), missing, action(at(2, 10, 10), 51, { source: 'a', reset })]);
  const result = f.query().windows[0].distribution;
  assert.equal(result.buckets.at(-1).value, 1);
  assert.equal(result.unallocated, 0);
});

test('a failed owner does not hold back another observer\'s contradiction', t => {
  const f = databaseFixture(t);
  const reset = at(8, 0);
  f.record([action(at(2, 10), 50, { source: 'a', reset }), { account: accountA, source: 'a', failed: true },
    action(at(2, 10, 5), 2, { source: 'b', reset }), action(at(2, 10, 10), 3, { source: 'b', reset })]);
  const entry = f.query().windows[0];
  assert.deepEqual(entry.points.map(p => p.value), [50, 2, 3]);
  assert.equal(entry.distribution.buckets.at(-1).value, 1);
});

test('a sub-point dip within one deadline is rounding jitter, not a reset', t => {
  const f = databaseFixture(t);
  f.record([action(at(2, 10), 2.04, { source: 'a', reset: at(8, 0) }), action(at(2, 10, 5), 1.08, { source: 'a', reset: at(8, 0) }),
    action(at(2, 10, 10), 3.04, { source: 'a', reset: at(8, 0) })]);
  const result = f.query().windows[0].distribution;
  assert.equal(result.resets, 0);
  assert.equal(result.buckets.at(-1).value, 1);
});

test('an idle rolling window reported by several observers stays continuous', t => {
  const f = databaseFixture(t);
  const actions = [];
  for (let minute = 0; minute <= 30; minute += 5) {
    const time = at(2, 10, minute);
    actions.push(action(time, 0, { source: minute % 10 ? 'b' : 'a', reset: time + 5 * 3600_000 + 1000 }));
  }
  f.record(actions);
  assert.equal(f.query().windows[0].distribution.unallocated, 0);
  // Each later deadline is a new rolling window, never a source disagreement.
  assert.equal(f.sql('SELECT COUNT(*) AS n FROM runs WHERE uncertain_until IS NOT NULL OR uncertain_before = 1')[0].n, 0);
});

test('inactive device failures do not interrupt an active observer; active failures permit compatible takeover', t => {
  const f = databaseFixture(t);
  f.record([action(at(2, 10), 20, { source: 'a' }), { account: accountA, source: 'b', failed: true },
    action(at(2, 10, 5), 22, { source: 'a' })]);
  assert.equal(f.query().windows[0].distribution.buckets.at(-1).uncertain, false);
  assert.equal(segments(f.query().windows[0].points).length, 1);
  f.record([{ account: accountA, source: 'a', failed: true }]);
  f.reopen();
  f.record([action(at(2, 10, 10), 25, { source: 'b' }), action(at(2, 10, 15), 26, { source: 'b' })]);
  f.reopen();
  f.record([action(at(2, 10, 20), 28, { source: 'a' }), action(at(2, 10, 20), 27, { source: 'b' })]);
  assert.equal(f.query().windows[0].distribution.buckets.at(-1).value, 8);
  f.reopen();
  for (const grain of ['day', 'hour']) {
    const data = f.query({ grain, day: dayKey(f.clock) }).windows[0].distribution;
    const bucket = grain === 'day' ? data.buckets.at(-1) : data.buckets.find(b => new Date(b.at).getHours() === 10);
    assert.equal(bucket.value, 8);
    assert.equal(bucket.uncertain, true);
    assert.equal(data.unallocated, 0);
    assert.equal(data.resets, 0);
  }
  assert.deepEqual(f.query().windows[0].points.map(p => p.value), [20, 22, 25, 26, 28]);
});

test('a stale reading and a handoff remain independent for different quota windows', t => {
  const f = databaseFixture(t);
  for (const [minute, a, b] of [[0, 20, 70], [5, 22, 72]]) {
    f.record([action(at(2, 10, minute), a, { source: 'a' }), action(at(2, 10, minute), b, { source: 'a', id: streamB })]);
  }
  f.record([action(at(2, 10, 10), 25, { source: 'b' }), action(at(2, 10, 10), 0, { source: 'b', id: streamB })]);
  assert.equal(f.query().windows[0].distribution.buckets.at(-1).value, 5);
  assert.equal(f.query().windows[0].distribution.buckets.at(-1).uncertain, false);
  const other = f.query(undefined, streamB).windows[0].distribution;
  assert.equal(other.buckets.at(-1).value, 2);
  assert.equal(other.buckets.at(-1).uncertain, false);
  assert.equal(other.resets, 0);
  assert.deepEqual(f.query(undefined, streamB).windows[0].points.map(p => p.value), [70, 72]);
});

test('cross-device balance observations count decreases once and ignore a stale foreign refill', t => {
  const f = databaseFixture(t);
  const credit = (minute, value, source) => {
    const next = action(at(2, 10, minute), value, { source });
    Object.assign(next.windows[0].point, { balance: true, unit: 'USD' });
    return next;
  };
  f.record([credit(0, 100, 'a'), credit(5, 98, 'a'), credit(10, 95, 'b'), credit(15, 100, 'a'), credit(20, 94, 'b')]);
  const result = f.query().windows[0].distribution;
  assert.equal(result.buckets.at(-1).value, 6);
  assert.equal(result.unallocated, 0);
  assert.equal(result.resets, 0);
  assert.deepEqual(f.query().windows[0].points.map(p => p.value), [100, 98, 95, 94]);
});

test('handoff across midnight leaves the intervening change unallocated and preserves daily/hourly parity', t => {
  const f = databaseFixture(t);
  f.record([action(at(1, 23, 50), 20, { source: 'a' }), action(at(1, 23, 55), 22, { source: 'a' }),
    action(at(2, 0, 30), 30, { source: 'b' }), action(at(2, 0, 35), 31, { source: 'b' }),
    action(at(2, 0, 40), 32, { source: 'a' }), action(at(2, 0, 40), 32, { source: 'b' })]);
  f.reopen();
  const daily = f.query().windows[0].distribution;
  assert.equal(daily.buckets.at(-2).value, 2);
  assert.equal(daily.buckets.at(-1).value, 2);
  assert.equal(daily.buckets.at(-1).uncertain, true);
  assert.equal(daily.unallocated, 8);
  assert.equal(daily.resets, 0);
  const hourly = f.query({ grain: 'hour', day: dayKey(f.clock) }).windows[0].distribution;
  assert.equal(hourly.buckets[0].value, 2);
  assert.equal(hourly.buckets[0].uncertain, true);
  assert.equal(hourly.unallocated, 8);
  assert.equal(hourly.resets, 0);
});

test('a stale device reading at the end of a flat run marks no hour uncertain', t => {
  const f = databaseFixture(t);
  const actions = [];
  for (let time = at(1, 12); time <= at(2, 10, 5); time += 300_000) actions.push(action(time, 20, { source: 'a' }));
  actions.push(action(at(2, 10, 10), 0, { source: 'b' }));
  f.record(actions);
  f.reopen();
  const oldHours = f.query({ grain: 'hour', day: dayKey(at(1, 12)) }).windows[0].distribution;
  assert.ok(oldHours.buckets.every(b => !b.uncertain));
  assert.equal(oldHours.buckets.at(-1).value, 0);
  const currentHours = f.query({ grain: 'hour', day: dayKey(f.clock) }).windows[0].distribution;
  assert.equal(currentHours.buckets.find(b => new Date(b.at).getHours() === 10).uncertain, false);
});

test('retention trims a long compressed handoff run without moving its uncertain boundary into recent hours', t => {
  const f = databaseFixture(t);
  const start = at(2, 0);
  f.record([action(start, 80, { source: 'a' }), action(start + 3 * 3600_000, 0, { source: 'b', interval: 3600_000 })]);
  assert.equal(f.sql('SELECT uncertain_before FROM runs ORDER BY until DESC LIMIT 1')[0].uncertain_before, 1);
  f.reopen();
  f.clock = start + 185 * 86400_000;
  const actions = [];
  for (let time = start + 4 * 3600_000; time <= f.clock; time += 3600_000) {
    actions.push(action(time, 0, { source: 'b', interval: 3600_000 }));
  }
  f.record(actions);
  assert.equal(f.sql('SELECT COUNT(*) AS n FROM runs')[0].n, 1);
  assert.equal(f.sql('SELECT uncertain_before FROM runs')[0].uncertain_before, 0);
  assert.equal(f.sql('SELECT COUNT(*) AS n FROM history_run_sources WHERE source = ?', 'a')[0].n, 0);
  const hourly = f.query({ grain: 'hour', day: dayKey(f.clock - 86400_000) }).windows[0].distribution;
  assert.ok(hourly.buckets.every(b => b.uncertain === false));
  assert.equal(hourly.resets, 0);
  const archived = f.query({ grain: 'day', day: dayKey(start) }).windows[0].distribution;
  assert.equal(archived.buckets.at(-1).uncertain, true);
  assert.equal(archived.resets, 0);
  f.clock = start + 731 * 86400_000;
  f.query();
  assert.deepEqual(f.sql('SELECT source FROM history_origins'), [{ source: 'b' }]);
  f.clock = start + (185 + 730) * 86400_000;
  f.query();
  assert.equal(f.sql('SELECT COUNT(*) AS n FROM history_origins')[0].n, 0);
});

test('a failed refresh interrupts accounting but reconnects a compatible flat trend after restarting SQLite', t => {
  const fixture = databaseFixture(t);
  const actions = [];
  for (let time = at(2, 8); time <= at(2, 10, 5); time += 300_000) actions.push(action(time));
  fixture.record([...actions, { account: accountA, failed: true }]);
  fixture.reopen();
  fixture.record([action(at(2, 10, 10)), action(at(2, 10, 15))]);
  assert.equal(fixture.sql('SELECT id FROM runs').length, 2);
  assert.equal(segments(fixture.query().windows[0].points).length, 1);
  assert.equal(fixture.query().windows[0].distribution.buckets.at(-1).uncertain, true);
});

test('180-day cleanup retains daily observations for two years without fabricating old hourly detail', t => {
  const fixture = databaseFixture(t);
  const oldDay = fixture.clock - 185 * 86400_000;
  fixture.record([action(oldDay, 20), action(oldDay + 300_000, 22),
    action(oldDay + 600_000, 0, { reset: oldDay + 86400_000 }),
    action(fixture.clock, 10)]);
  assert.equal(fixture.sql('SELECT COUNT(*) AS count FROM coverage')[0].count, 1);
  const range = { grain: 'day', day: dayKey(oldDay) };
  const archived = fixture.query(range).windows[0];
  const summary = archived.distribution.buckets.at(-1);
  assert.equal(summary.value, 2);
  assert.equal(summary.observations, 3);
  assert.equal(summary.uncertain, true);
  assert.equal(archived.distribution.resets, 1);
  assert.equal(archived.summaryOnly, true);
  assert.ok(fixture.query({ ...range, grain: 'hour' }).windows[0].distribution.buckets.every(b => b.value === null));
  fixture.reopen();
  assert.deepEqual(fixture.query(range).windows[0].distribution, archived.distribution);
});

test('late or future readings never overwrite newer data, and only cross-day changes stay unallocated', t => {
  const fixture = databaseFixture(t);
  fixture.record([action(at(1, 23, 55), 20), action(at(2, 0, 5), 25), action(at(2, 10), 30)]);
  fixture.record([action(at(2, 0), 90), action(fixture.clock + 120_000, 95)]);
  const result = fixture.query().windows[0].distribution;
  assert.equal(result.unallocated, 5);
  assert.equal(result.buckets.at(-1).value, 5);
  assert.equal(result.buckets.at(-1).observations, 2);
  assert.equal(result.buckets.at(-1).uncertain, true);
  assert.equal(fixture.sql('SELECT MAX(until) AS last FROM runs')[0].last, at(2, 10));
});

test('retention trims inside a long unchanged run and expires summaries only after 730 local days', t => {
  const fixture = databaseFixture(t);
  const start = fixture.clock;
  const actions = [];
  for (let time = start; time <= start + 185 * 86400_000; time += 300_000) actions.push(action(time));
  fixture.clock = start + 185 * 86400_000;
  fixture.record(actions);
  const runs = fixture.sql('SELECT at, until FROM runs');
  assert.equal(runs.length, 1);
  assert.equal(runs[0].at, retentionStart(fixture.clock, 180));
  assert.equal(runs[0].until, fixture.clock);
  const before = fixture.query({ grain: 'day', day: dayKey(start) }).windows[0].distribution;
  assert.equal(before.buckets.at(-1).value, 0);
  fixture.clock = start + 730 * 86400_000;
  fixture.query(); // Maintenance also runs when the app receives no new quota reads.
  assert.equal(fixture.sql('SELECT day FROM daily WHERE day = ?', dayKey(start)).length, 0);
  assert.ok(fixture.sql('SELECT day FROM daily').every(row => row.day >= dayKey(retentionStart(fixture.clock, 730))));
});

test('more than 100,000 detail records coexist without one account evicting another', t => {
  const fixture = databaseFixture(t);
  const start = fixture.clock - 50_001 * 60_000;
  const actions = [];
  for (let index = 0; index < 50_002; index++) {
    const time = start + index * 60_000;
    for (const [id, account] of [[streamA, accountA], [streamB, accountB]]) {
      actions.push(action(time, index % 90, { id, account, interval: 60_000 }));
    }
  }
  fixture.record(actions);
  assert.equal(fixture.sql('SELECT COUNT(*) AS count FROM coverage')[0].count, 100_004);
  assert.equal(fixture.sql('SELECT COUNT(*) AS count FROM streams')[0].count, 2);
  assert.deepEqual(fixture.sql('SELECT MIN(at) AS first FROM runs GROUP BY stream').map(row => row.first), [start, start]);
});

test('SQLite compaction preserves both occurrences of a daylight-saving hour', t => {
  const previous = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    const fixture = databaseFixture(t, Date.parse('2026-11-02T05:00:00Z'));
    const actions = [];
    for (let time = Date.parse('2026-11-01T05:00:00Z'); time < Date.parse('2026-11-01T07:00:00Z'); time += 300_000) actions.push(action(time));
    fixture.record(actions);
    assert.equal(fixture.sql('SELECT id FROM runs').length, 1);
    assert.equal(fixture.sql('SELECT hour FROM coverage').length, 2);
    const buckets = fixture.query({ grain: 'hour', day: '2026-11-01' }).windows[0].distribution.buckets;
    assert.equal(buckets.length, 25);
    const repeated = buckets.filter(bucket => new Date(bucket.at).getHours() === 1);
    assert.deepEqual(repeated.map(b => [b.value, b.observations, b.uncertain]), [[0, 12, false], [0, 12, false]]);
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test('a failed SQLite transaction rolls back daily and detailed changes together and retries', t => {
  const fixture = databaseFixture(t);
  fixture.record([action(at(2, 10))]);
  const connection = new DatabaseSync(fixture.file);
  connection.exec("CREATE TRIGGER fail_coverage BEFORE INSERT ON coverage BEGIN SELECT RAISE(ABORT, 'disk failure fixture'); END");
  assert.throws(() => fixture.record([action(at(2, 10, 5), 21)]), /disk failure fixture/);
  assert.equal(fixture.query().persistent, false);
  assert.equal(fixture.sql('SELECT observations FROM daily')[0].observations, 1);
  assert.equal(fixture.sql('SELECT id FROM runs').length, 1);
  connection.exec('DROP TRIGGER fail_coverage');
  connection.close();
  fixture.record([action(at(2, 10, 5), 21)]);
  assert.equal(fixture.query().persistent, true);
  assert.equal(fixture.sql('SELECT observations FROM daily')[0].observations, 2);
});

test('worker SQLite persists private hashed identities, deduplicates cached reads, and separates accounts and currency', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-worker-'));
  const file = path.join(directory, 'history.sqlite');
  const errors = [];
  const store = createLimitsHistoryStore(file, { now: () => at(2, 12), onError: error => errors.push(error) });
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const row = provider(at(2, 10));
  await store.record('local', { providers: [row] });
  await store.record('local', { providers: [row] });
  await store.record('local', { providers: [{ ...provider(at(2, 10, 5)), stale: true }] });
  await store.record('local', { providers: [provider(at(2, 10, 10))] });
  const data = await store.query('local', row);
  assert.equal(data.persistent, true);
  assert.equal(segments(data.windows[0].points).length, 1);
  assert.equal(data.windows[0].distribution.buckets.at(-1).observations, 2);
  assert.deepEqual((await store.query('other', row)).windows[0].points, data.windows[0].points);
  assert.equal((await store.query('local', { ...row, accountKey: 'other' })).windows[0].points.length, 0);
  const credit = { ...row, windows: [{ kind: 'billing', metric: 'credits', remaining: 80, currency: 'USD' }] };
  await store.record('local', { providers: [credit] });
  assert.equal((await store.query('local', { ...credit, windows: [{ ...credit.windows[0], currency: 'CNY' }] })).windows[0].points.length, 0);
  await store.flush();
  await store.close();
  const bytes = fs.readFileSync(file);
  assert.equal(bytes.subarray(0, 16).toString(), 'SQLite format 3\u0000');
  assert.equal(bytes.includes(Buffer.from('private@example.com')), false);
  assert.equal(bytes.includes(Buffer.from('account-a')), false);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const reopened = createLimitsHistoryStore(file, { now: () => at(2, 12) });
  try { assert.deepEqual(await reopened.query('local', row), data); }
  finally { await reopened.close(); }
  assert.deepEqual(errors, []);
});

test('unreadable database is preserved and the worker reports a persistence error with session-only observations', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-corrupt-'));
  const file = path.join(directory, 'history.sqlite');
  fs.writeFileSync(file, 'not a database');
  const errors = [];
  const store = createLimitsHistoryStore(file, { now: () => at(2, 12), onError: error => errors.push(error) });
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const row = provider(at(2, 10));
  await store.record('local', { providers: [row] });
  const result = await store.query('local', row);
  assert.equal(result.persistent, false);
  assert.equal(result.windows[0].points.length, 1);
  assert.ok(errors.length > 0);
  assert.equal(fs.readFileSync(file, 'utf8'), 'not a database');
});

test('shutdown drains queued worker writes without taking over the native quit flow', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-shutdown-'));
  const file = path.join(directory, 'history.sqlite');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const errors = [];
  const store = createLimitsHistoryStore(file, { now: () => at(2, 12), onError: error => errors.push(error) });
  // Start the worker first: a cold thread and SQLite open on a slow runner can
  // outlast closeSync()'s shutdown budget, which only has to cover the drain.
  await store.record('local', { providers: [provider(at(2, 9))] });
  const recording = store.record('local', { providers: [provider(at(2, 10))] });
  store.closeSync();
  await recording;
  assert.deepEqual(errors, []);
  const db = new DatabaseSync(file, { readOnly: true });
  try { assert.equal(db.prepare('SELECT SUM(samples) AS samples FROM coverage').get().samples, 2); }
  finally { db.close(); }
});

test('hourly deltas do not smear changes across hour boundaries', () => {
  const points = [point(at(2, 9, 50), 10), point(at(2, 9, 55), 12), point(at(2, 10), 15), point(at(2, 10, 5), 16), point(at(2, 11, 5), 21)];
  const hourly = distribution(points, { grain: 'hour', day: '2026-11-02', now: at(2, 12) });
  const hour9 = hourly.buckets.find(b => new Date(b.at).getHours() === 9);
  const hour10 = hourly.buckets.find(b => new Date(b.at).getHours() === 10);
  const hour8 = hourly.buckets.find(b => new Date(b.at).getHours() === 8);
  assert.equal(hour9.value, 2);
  assert.equal(hour10.value, 1);
  assert.equal(hour10.uncertain, true);
  assert.equal(hour8.value, null);
  assert.equal(hourly.unallocated, 8);
  const daily = distribution(points, { now: at(2, 12) });
  assert.equal(daily.buckets.at(-1).value, 11);
  assert.equal(daily.unallocated, 0);
});

test('resets, refills, and changing rolling deadlines break curves and consumption intervals', () => {
  const points = [point(at(2, 10), 80, at(2, 10, 5)), point(at(2, 10, 5), 0, at(3, 10, 5)), point(at(2, 10, 10), 3, at(3, 10, 5)), point(at(2, 10, 15), 1, at(3, 10, 5))];
  const result = distribution(points, { now: at(2, 12) });
  assert.equal(result.buckets.at(-1).value, 3);
  assert.equal(result.resets, 2);
  assert.equal(segments(points).length, 3);
  const rolling = [point(at(2, 10), 10, at(2, 15)), point(at(2, 10, 5), 12, at(2, 15, 5))];
  assert.equal(distribution(rolling, { now: at(2, 12) }).buckets.at(-1).value, null);
});

test('observed zero consumption differs from missing observations and future hours are omitted', () => {
  const result = distribution([point(at(2, 9), 10), point(at(2, 9, 5), 10)], { grain: 'hour', day: '2026-11-02', now: at(2, 10, 15) });
  assert.equal(result.buckets.find(b => new Date(b.at).getHours() === 9).value, 0);
  assert.equal(result.buckets.find(b => new Date(b.at).getHours() === 8).value, null);
  assert.equal(new Date(result.buckets.at(-1).at).getHours(), 10);
});

test('hourly history keeps both occurrences of a repeated daylight-saving hour', () => {
  const previous = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    const points = [
      point(Date.parse('2026-11-01T05:05:00Z'), 10), point(Date.parse('2026-11-01T05:10:00Z'), 11),
      point(Date.parse('2026-11-01T06:05:00Z'), 12), point(Date.parse('2026-11-01T06:10:00Z'), 13)
    ];
    const result = distribution(points, { grain: 'hour', day: '2026-11-01', now: Date.parse('2026-11-02T05:00:00Z') });
    const repeated = result.buckets.filter(b => new Date(b.at).getHours() === 1);
    assert.equal(result.buckets.length, 25);
    assert.equal(repeated.length, 2);
    assert.notEqual(repeated[0].key, repeated[1].key);
    assert.deepEqual(repeated.map(b => b.value), [1, 1]);
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test('history opens toward the display interior even when both sides fit', () => {
  const work = { x: 0, y: 0, width: 1600, height: 900 };
  const rect = { y: 50 };
  const leftOwner = { x: 400, y: 100, width: 300, height: 700 };
  const rightOwner = { ...leftOwner, x: 900 };
  assert.equal(historyBounds(leftOwner, rect, work).x, 708);
  assert.equal(historyBounds(rightOwner, rect, work).x, 582);
  assert.equal(historyBounds(rightOwner, rect, work).y, 128);
  assert.equal(historyBounds({ ...leftOwner, x: 650 }, rect, work).x, 332);
});

test('history uses the selected display centre with zoom and negative coordinates', () => {
  const work = { x: -1920, y: -200, width: 1920, height: 1080 };
  const owner = { x: -800, y: -100, width: 400, height: 700 };
  const bounds = historyBounds(owner, { y: 50 }, work, 1.5);
  assert.equal(bounds.x, -1273);
  assert.equal(bounds.y, -47);
  assert.equal(bounds.width, 465);
});

test('the side window opens inward and clamps onto the selected display', () => {
  const work = { x: -1600, y: 0, width: 1600, height: 900 };
  const owner = { x: -350, y: 700, width: 300, height: 180 };
  const bounds = historyBounds(owner, { y: 50 }, work);
  assert.equal(bounds.x, -668);
  assert.ok(bounds.y + bounds.height <= 892);
  const small = historyBounds({ x: 0, y: 0, width: 300, height: 200 }, { y: 0 }, { x: 0, y: 0, width: 340, height: 500 }, 1.5);
  assert.equal(small.width, 324);
  assert.equal(small.height, 484);
});

test('read-only history rejects date navigation, discards stale reads and closes on source changes', async () => {
  const owner = new EventEmitter();
  owner.webContents = { getZoomFactor: () => 1, send() {} };
  owner.getBounds = () => ({ x: 100, y: 100, width: 300, height: 700 });
  owner.isVisible = () => true;
  owner.isDestroyed = () => false;
  owner.isFocused = () => false;
  let ownerFocused = false;
  owner.focus = () => { ownerFocused = true; };
  const handlers = new Map();
  let window;
  const shown = () => window.visible && !window.ignoreMouse;
  let renderToken;
  class FakeWindow extends EventEmitter {
    constructor() { super(); this.bounds = { x: 0, y: 0, width: 310, height: 420 }; window = this; this.destroyed = false; this.visible = false; this.webContents = new EventEmitter(); this.webContents.focus = () => {}; this.webContents.isDestroyed = () => false; this.webContents.setWindowOpenHandler = () => {}; this.webContents.setZoomFactor = () => {}; this.webContents.getZoomFactor = () => 1; this.webContents.send = (channel, payload) => { if (channel === 'limitsHistory:render') { renderToken = payload.renderToken; handlers.get('limitsHistory:resize')({ sender: this.webContents }, 420, renderToken, false, false); } }; }
    static fromWebContents(sender) { return sender === owner.webContents ? owner : null; }
    isMinimized() { return false; }
    setVibrancy() {}
    setBackgroundMaterial() {}
    setBackgroundColor(color) { this.backgroundColors = [...(this.backgroundColors || []), color]; }
    getOpacity() { return this.opacity ?? 1; }
    setOpacity(value) { this.opacity = value; }
    setIgnoreMouseEvents(value) { this.ignoreMouse = value; }
    isDestroyed() { return this.destroyed; }
    loadFile() { return Promise.resolve(); }
    setBounds(bounds) { this.bounds = bounds; }
    getBounds() { return this.bounds; }
    isVisible() { return this.visible; }
    isFocused() { return false; }
    hide() { this.visible = false; }
    show() { this.visible = true; }
    showInactive() { this.visible = true; }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  let source = 'a';
  let timer = null;
  let pendingRead;
  const reads = [];
  const controller = createLimitsHistoryController({ BrowserWindow: FakeWindow, screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1600, height: 900 } }), getCursorScreenPoint: () => ({ x: 1500, y: 800 }) },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn), on: (name, fn) => handlers.set(name, fn) },
    setFadeTimer: () => 1, clearFadeTimer() {}, platform: 'win32',
    setTimer: fn => { timer = fn; return 1; }, clearTimer: () => { timer = null; },
    isOwner: win => win === owner, read: (_key, range) => { reads.push(range); return pendingRead || { source }; } });
  controller.register();
  const open = handlers.get('limitsHistory:open');
  const request = { key: 'account', rect: { x: 0, y: 50, width: 300, height: 100 } };
  assert.equal(await open({ sender: {} }, request), false);
  assert.equal(await open({ sender: owner.webContents }, request), true);
  window.webContents.emit('did-finish-load');
  assert.equal(shown(), true);
  assert.equal(controller.containsPoint({ x: 420, y: 150 }), true);
  handlers.get('limitsHistory:resize')({ sender: window.webContents }, 1000, renderToken, false, false);
  assert.equal(window.bounds.height, 884);
  owner.emit('blur');
  assert.equal(shown(), false, 'real owner blur dismisses the non-activating preview');
  await open({ sender: owner.webContents }, request);
  handlers.get('limitsHistory:close')({ sender: window.webContents });
  assert.equal(ownerFocused, false, 'closing a read-only preview never forces focus');
  await open({ sender: owner.webContents }, request);
  ownerFocused = false;
  handlers.get('limitsHistory:leave')({ sender: window.webContents });
  timer();
  assert.equal(ownerFocused, false, 'an untouched hover preview does not steal or restore focus');
  assert.equal(shown(), false);
  await open({ sender: owner.webContents }, request);
  assert.equal(handlers.has('limitsHistory:range'), false, 'preview IPC cannot request historical dates');
  assert.equal(reads.at(-1), undefined);
  let resolveRead;
  pendingRead = new Promise(resolve => { resolveRead = resolve; });
  const staleRefresh = controller.refresh();
  pendingRead = null;
  await controller.refresh();
  resolveRead({ source: 'obsolete-source' });
  await staleRefresh;
  assert.equal(shown(), true, 'an obsolete read cannot hide the current account');
  controller.hide();
  pendingRead = new Promise(resolve => { resolveRead = resolve; });
  const opening = open({ sender: owner.webContents }, request);
  handlers.get('limitsHistory:leave')({ sender: owner.webContents }, request.key);
  resolveRead({ source });
  assert.equal(await opening, false, 'leaving the row cancels an in-flight hover preview');
  assert.equal(shown(), false);
  pendingRead = null;
  await open({ sender: owner.webContents }, request);
  source = 'b';
  await controller.refresh();
  assert.equal(shown(), false);
  assert.equal(owner.listenerCount('hide'), 0);
  controller.dispose();
});

function previewFixture(t, { platform = 'win32', nativeRegions = false } = {}) {
  const f = { pointer: { x: 1500, y: 800 }, focused: false, ownerFocused: false, mode: 'hover', timer: null, reads: [], motions: [], materials: [] };
  const owner = new EventEmitter();
  owner.webContents = { getZoomFactor: () => 1, send() {} };
  owner.getBounds = () => ({ x: 100, y: 100, width: 300, height: 700 });
  owner.isVisible = () => true;
  owner.isDestroyed = () => false;
  owner.isFocused = () => f.ownerFocused;
  owner.focus = () => { f.ownerFocused = true; };
  class Preview extends EventEmitter {
    constructor(options) {
      super(); this.bounds = { x: 0, y: 0, width: options.width, height: options.height };
      if (nativeRegions) this.setShape = region => (f.regions ||= []).push(region);
      f.window = this; f.options = options; this.visible = options.show;
      this.webContents = new EventEmitter();
      Object.assign(this.webContents, { focus: () => { throw new Error('preview must not take keyboard focus'); }, isDestroyed: () => false,
        setWindowOpenHandler() {}, setZoomFactor() {}, getZoomFactor: () => 1, send(channel, payload) {
          if (f.destroyed) throw new Error('renderer already destroyed');
          if (channel === 'limitsHistory:cardMotion') f.motions.push(payload);
          if (channel === 'limitsHistory:shapeFrame') (f.shapes ||= []).push(payload);
          if (channel !== 'limitsHistory:render') return;
          f.lastPayload = payload;
          if (f.autoMeasure !== false) handlers.get('limitsHistory:resize')({ sender: f.window.webContents }, f.contentHeight || 420, payload.renderToken, false, false);
        } });
    }
    static fromWebContents(sender) { return sender === owner.webContents ? owner : null; }
    isMinimized() { return false; }
    setVibrancy() {}
    setBackgroundMaterial() {}
    setBackgroundColor(color) { this.backgroundColors = [...(this.backgroundColors || []), color]; }
    getOpacity() { return platform === 'linux' ? 1 : this.opacity ?? 1; }
    setOpacity(value) { if (platform !== 'linux') this.opacity = value; }
    setIgnoreMouseEvents(value) { this.ignoreMouse = value; }
    isDestroyed() { return f.destroyed === true; }
    loadFile() { return Promise.resolve(); }
    setBounds(bounds) { (f.boundsWrites ||= []).push(bounds); this.bounds = bounds; }
    getBounds() { return this.bounds; }
    isVisible() { return this.visible; }
    isFocused() { return f.focused; }
    hide() { this.visible = false; f.focused = false; }
    show() { throw new Error('preview must use showInactive'); }
    showInactive() { this.visible = true; }
    destroy() { f.destroyed = true; this.emit('closed'); }
  }
  const handlers = new Map();
  f.controller = createLimitsHistoryController({ BrowserWindow: Preview,
    screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1600, height: 900 } }), getCursorScreenPoint: () => f.pointer },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn), on: (name, fn) => handlers.set(name, fn) },
    setFadeTimer: () => 1, clearFadeTimer() {}, platform,
    setPointerTimer: fn => { f.pointerTick = fn; return 1; }, clearPointerTimer() { f.pointerTick = null; },
    applyShapeMask: () => f.maskFails !== true, readPrimaryButton: () => f.buttonDown === true,
    getMaterialOptions: () => f.material || { enabled: false },
    syncWindowsMaterial: (_win, options) => f.materials.push(options),
    getOpenMode: () => f.mode, now: () => f.clock || 0, setFrameTimer: fn => { f.frame = fn; return 1; }, clearFrameTimer: () => { f.frame = null; }, setTimer: fn => { f.timer = fn; return 1; }, clearTimer: () => { f.timer = null; },
    isOwner: win => win === owner, read: (key, range) => { f.reads.push({ key, range }); return f.pending || { source: 'a' }; },
    rememberWindow: (provider, windowKey) => { (f.remembered ||= []).push([provider, windowKey]); } });
  f.shown = () => f.window.visible && !f.window.ignoreMouse;
  f.controller.register();
  f.handlers = handlers;
  f.owner = owner;
  f.open = async (key = 'a', interactive = false, rect = { x: 0, y: 50, width: 300, height: 100 }, requestId) => {
    const result = await handlers.get('limitsHistory:open')({ sender: owner.webContents }, { key, interactive, rect, requestId });
    if (f.window && !f.loaded) { f.loaded = true; f.window.webContents.emit('did-finish-load'); }
    return result;
  };
  f.fromOwner = (event, key = 'a') => handlers.get(`limitsHistory:${event}`)({ sender: owner.webContents }, key);
  f.fromPanel = (event, value) => handlers.get(`limitsHistory:${event}`)({ sender: f.window.webContents }, value, f.lastPayload?.renderToken, false, false);
  f.fire = () => { const callback = f.timer; f.timer = null; assert.ok(callback); callback(); };
  t.after(() => f.controller.dispose());
  return f;
}

for (const event of ['keydown', 'pointerdown']) {
  test(`main renderer ${event} cancels an account switch after the old preview hides`, async t => {
    const f = previewFixture(t);
    const handlers = new Map();
    let closeMessages = 0;
    let queueClose = false;
    let deliverClose;
    const source = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
    const start = source.indexOf('let limitsHistoryOpen = false;');
    const end = source.indexOf('\n  t,', source.indexOf('const limitWindowsView =', start));
    const history = require('node:vm').runInNewContext(source.slice(start, end) + '}); limitWindowsView;', {
      document: { addEventListener: (type, handler) => handlers.set(type, handler), querySelectorAll: () => [] },
      window: {
        TokenMonitorLimitsHistoryIdentity: {},
        TokenMonitorLimitWindowsView: { createLimitWindowsView: options => options.history },
        tokenMonitor: { limits: {
          openHistory: (key, rect, interactive, requestId) => f.open(key, interactive, rect, requestId),
          closeHistory: requestId => {
            closeMessages++;
            if (queueClose) deliverClose = () => f.fromOwner('close', requestId);
            else f.fromOwner('close', requestId);
          },
          onHistoryState: callback => {
            f.owner.webContents.send = (channel, ...args) => {
              if (channel === 'limitsHistory:state') callback(...args);
            };
          }
        } }
      }
    });
    const rect = { x: 0, y: 50, width: 300, height: 100 };
    assert.equal(await history.open('a', rect, true), true);
    const readB = Promise.withResolvers();
    f.pending = readB.promise;
    const opening = history.open('b', rect, true);
    f.pending = Promise.resolve(null);
    await f.controller.refresh();
    assert.equal(history.activeKey(), '');

    const cancel = { key: 'Escape', target: { closest: () => null }, preventDefault() {} };
    handlers.get(event)(cancel);
    readB.resolve({ source: 'a', title: 'B' });
    assert.equal(await opening, false);
    assert.equal(f.shown(), false);
    assert.equal(closeMessages, 1);
    handlers.get(event)(cancel);
    assert.equal(closeMessages, 1, 'settled opens no longer consume dismissal');

    f.pending = Promise.resolve({ source: 'a', title: 'A' });
    assert.equal(await history.open('a', rect, true), true);
    const staleRead = Promise.withResolvers();
    f.pending = staleRead.promise;
    const staleOpen = history.open('b', rect, true);
    f.pending = Promise.resolve(null);
    await f.controller.refresh();
    assert.equal(await history.open('c', rect, false), false, 'hover cannot supersede an explicit switch');
    queueClose = true;
    handlers.get(event)(cancel);
    staleRead.resolve({ source: 'a', title: 'B' });
    assert.equal(await staleOpen, true, 'the read can complete before close reaches main');
    assert.equal(f.shown(), true);
    deliverClose();
    assert.equal(f.shown(), false, 'the targeted close still dismisses the committed card');

    const hoverRead = Promise.withResolvers();
    f.pending = hoverRead.promise;
    const hover = history.open('c', rect, false);
    deliverClose();
    hoverRead.resolve({ source: 'a', title: 'C' });
    assert.equal(await hover, true);
    assert.equal(f.lastPayload.title, 'C');
  });
}

test('refreshing the visible history does not cancel an in-flight account switch', async t => {
  const f = previewFixture(t);
  await f.open('a', true);
  assert.equal(f.shown(), true);
  const readB = Promise.withResolvers();
  f.pending = readB.promise;
  const switchToB = f.open('b', true);

  f.pending = Promise.resolve({ source: 'a', title: 'Refreshed A' });
  await f.controller.refresh();
  assert.equal(f.lastPayload.title, 'Refreshed A');
  assert.deepEqual(f.reads.map(({ key }) => key), ['a', 'b', 'a']);

  readB.resolve({ source: 'a', title: 'B' });
  assert.equal(await switchToB, true);
  assert.equal(f.lastPayload.title, 'B');
});

test('pinning the visible history supersedes an earlier explicit account switch', async t => {
  const f = previewFixture(t);
  f.pending = Promise.resolve({ source: 'a', title: 'A' });
  await f.open('a');
  assert.equal(f.shown(), true);
  const readB = Promise.withResolvers();
  f.pending = readB.promise;
  const switchToB = f.open('b', true);
  f.fromOwner('leave', 'b');

  assert.equal(await f.open('a', true), true);
  readB.resolve({ source: 'a', title: 'B' });

  assert.equal(await switchToB, false);
  assert.equal(f.lastPayload.title, 'A');
});

test('macOS and Linux quota history restores its transparent canvas after load before reveal', async t => {
  for (const platform of ['darwin', 'linux']) {
    const f = previewFixture(t, { platform });
    await f.open();
    assert.deepEqual(f.window.backgroundColors, ['#00000000'], `${platform} clears shared renderer background on load`);
  }
  const win32 = previewFixture(t, { platform: 'win32' });
  await win32.open();
  assert.equal(win32.window.backgroundColors, undefined, 'Windows material backdrop flow stays unchanged');
});

test('only the history card may set the provider window it remembers', async t => {
  const f = previewFixture(t);
  await f.open('a', true);
  assert.equal(f.shown(), true);
  const handler = f.handlers.get('limitsHistory:rememberWindow');

  handler({ sender: f.owner.webContents }, 'opencode', 'monthly');
  assert.deepEqual(f.remembered, undefined, 'the source widget cannot choose for the card');

  handler({ sender: {} }, 'opencode', 'monthly');
  assert.deepEqual(f.remembered, undefined, 'an unrelated sender cannot choose for the card');

  handler({ sender: f.window.webContents }, 'opencode', 'monthly');
  assert.deepEqual(f.remembered, [['opencode', 'monthly']], 'the card itself reports the window it shows');

  f.controller.hide();
  handler({ sender: f.window.webContents }, 'opencode', 'weekly');
  assert.deepEqual(f.remembered, [['opencode', 'monthly'], ['opencode', 'weekly']],
    'a hidden card still reports: the click that dismissed it was a choice');
});

test('a refresh finishing after an account switch cannot update the new history card', async t => {
  const f = previewFixture(t);
  await f.open('a', true);
  const readA = Promise.withResolvers();
  f.pending = readA.promise;
  const refreshA = f.controller.refresh();

  f.pending = Promise.resolve({ source: 'a', title: 'B' });
  assert.equal(await f.open('b', true), true);
  readA.resolve({ source: 'a', title: 'Refreshed A' });
  await refreshA;

  assert.equal(f.lastPayload.title, 'B');
});

test('invalidating the visible history preserves an in-flight switch to another account', async t => {
  const f = previewFixture(t);
  await f.open('a', true);
  const readB = Promise.withResolvers();
  f.pending = readB.promise;
  const switchToB = f.open('b', true);

  f.pending = Promise.resolve(null);
  await f.controller.refresh();
  assert.equal(f.shown(), false);

  readB.resolve({ source: 'a', title: 'B' });
  assert.equal(await switchToB, true);
  assert.equal(f.lastPayload.title, 'B');
  assert.equal(f.shown(), true);
});

test('dismissing a hovered history card preserves a slower explicit account switch', async t => {
  const f = previewFixture(t);
  await f.open('a');
  f.fromOwner('leave', 'a');
  const readB = Promise.withResolvers();
  f.pending = readB.promise;
  const switchToB = f.open('b', true);

  f.fire();
  assert.equal(f.shown(), false);

  readB.resolve({ source: 'a', title: 'B' });
  assert.equal(await switchToB, true);
  assert.equal(f.lastPayload.title, 'B');
});

for (const event of ['move', 'resize']) {
  test(`owner ${event} cancels a pending switch after the old history is hidden`, async t => {
    const f = previewFixture(t);
    await f.open('a', true);
    const readB = Promise.withResolvers();
    f.pending = readB.promise;
    const switchToB = f.open('b', true);

    f.pending = Promise.resolve(null);
    await f.controller.refresh();
    assert.equal(f.shown(), false);
    f.owner.emit(event);

    readB.resolve({ source: 'a', title: 'B' });
    assert.equal(await switchToB, false);
    assert.equal(f.shown(), false);
  });
}

test('invalidating the visible history cancels a pending hover preview', async t => {
  const f = previewFixture(t);
  await f.open('a');
  const readB = Promise.withResolvers();
  f.pending = readB.promise;
  const hoverB = f.open('b');

  f.pending = Promise.resolve(null);
  await f.controller.refresh();
  assert.equal(f.shown(), false);

  readB.resolve({ source: 'a', title: 'B' });
  assert.equal(await hoverB, false);
  assert.equal(f.shown(), false);
});

test('macOS history keeps its screenshot bounds fitted to the moving card', async t => {
  const f = previewFixture(t, { platform: 'darwin' });
  await f.open();
  assert.deepEqual(f.window.bounds, { x: 408, y: 128, width: 310, height: 420 });
  assert.deepEqual(f.shapes.at(-1), { y: 0, height: 420 });
  const writes = f.boundsWrites.length;
  f.contentHeight = 300;
  await f.open('b', false, { x: 0, y: 350, width: 300, height: 100 });
  assert.ok(f.frame);
  for (const time of [80, 160, 320]) { f.clock = time; f.frame(); }
  assert.ok(f.boundsWrites.length > writes, 'the native screenshot rectangle follows the spring');
  assert.deepEqual(f.shapes.at(-1), { y: 0, height: f.window.bounds.height });
  const painted = { ...f.window.bounds };
  await f.open('c', false, { x: 0, y: 150, width: 300, height: 100 });
  assert.deepEqual(f.window.bounds, painted, 'rapid switches retarget from the painted frame');
  f.clock = 1000; f.frame();
  assert.deepEqual(f.window.bounds, { x: 408, y: 228, width: 310, height: 300 });
  assert.deepEqual(f.shapes.at(-1), { y: 0, height: 300 });
  assert.equal(f.controller.containsPoint({ x: 420, y: 10 }), false);
  assert.equal(f.controller.containsPoint({ x: 420, y: 250 }), true);
});

test('macOS history forwards transparent canvas input and retains an active pointer press', async t => {
  const f = previewFixture(t, { platform: 'darwin' });
  await f.open();
  assert.equal(f.window.ignoreMouse, true);
  f.pointer = { x: 420, y: 200 }; f.pointerTick();
  assert.equal(f.window.ignoreMouse, false);
  f.buttonDown = true;
  f.pointer = { x: 420, y: 10 }; f.pointerTick();
  assert.equal(f.window.ignoreMouse, false, 'keep a pressed button/drag until release');
  f.buttonDown = false; f.pointerTick();
  assert.equal(f.window.ignoreMouse, true);
  f.fromPanel('close');
  assert.equal(f.pointerTick, null, 'a dismissed card has no pointer poll');
  assert.equal(f.window.ignoreMouse, true);
});

test('a failed macOS material mask returns to a small card instead of exposing a display-height backdrop', async t => {
  const f = previewFixture(t, { platform: 'darwin' });
  f.material = { enabled: true, liquidGlass: false };
  f.maskFails = true;
  await f.open();
  assert.deepEqual(f.window.bounds, { x: 408, y: 128, width: 310, height: 420 });
  assert.deepEqual(f.shapes.at(-1), { y: 0, height: 420 });
  await f.open('b', false, { x: 0, y: 200, width: 300, height: 100 });
  f.clock = 1000; f.frame();
  assert.deepEqual(f.window.bounds, { x: 408, y: 278, width: 310, height: 420 });
});

for (const backdrop of ['accent', 'acrylic', 'mica', 'mica-alt', 'transparent']) {
  test(`Windows ${backdrop} history keeps the native backdrop within the card even with setShape available`, async t => {
    const f = previewFixture(t, { nativeRegions: true });
    f.material = { enabled: backdrop !== 'transparent', windowsBackdrop: backdrop === 'transparent' ? 'accent' : backdrop };
    await f.open();
    assert.deepEqual(f.window.bounds, { x: 408, y: 128, width: 310, height: 420 });
    assert.deepEqual(f.shapes.at(-1), { y: 0, height: 420 });
    assert.equal(f.controller.containsPoint({ x: 420, y: 10 }), false);
    f.contentHeight = 300;
    await f.open('b', false, { x: 0, y: 300, width: 300, height: 100 });
    f.clock = 120; f.frame();
    assert.ok(f.window.bounds.y > 128 && f.window.bounds.y < 378);
    assert.ok(f.window.bounds.height < 420 && f.window.bounds.height > 300);
    assert.deepEqual(f.shapes.at(-1), { y: 0, height: f.window.bounds.height });
    f.clock = 1000; f.frame();
    assert.deepEqual(f.window.bounds, { x: 408, y: 378, width: 310, height: 300 });
    assert.deepEqual(f.shapes.at(-1), { y: 0, height: 300 });
    assert.equal(f.regions, undefined, 'DWM material must not rely on setShape clipping a taller canvas');
    f.fromPanel('close');
    f.contentHeight = 360;
    await f.open('c');
    assert.deepEqual(f.window.bounds, { x: 408, y: 128, width: 310, height: 360 });
    assert.equal(f.shown(), true);
    f.material = { enabled: true, windowsBackdrop: backdrop === 'accent' ? 'acrylic' : 'accent' };
    f.controller.syncMaterial();
    assert.equal(f.window.bounds.height, 360, 'changing material keeps the card-sized native window');
    assert.deepEqual(f.materials.at(-1), { enabled: true, mode: f.material.windowsBackdrop });
  });
}

test('read-only previews never request focus, even for explicit opens and close', async t => {
  const f = previewFixture(t);
  await f.open('a', true);
  assert.equal(f.options.focusable, false);
  assert.equal(f.focused, false);
  f.fromOwner('leave');
  assert.equal(f.timer, null, 'explicit visibility is independent of keyboard focus');
  f.fromPanel('close');
  assert.equal(f.ownerFocused, false);
  assert.equal(f.shown(), false);
});

test('late leave messages cannot close a read-only preview while the pointer is inside', async t => {
  const f = previewFixture(t);
  await f.open();
  f.fromPanel('enter');
  f.fromOwner('leave');
  f.pointer = { x: 420, y: 180 };
  f.fire();
  assert.equal(f.shown(), true);
  f.fromPanel('leave');
  f.pointer = { x: 1500, y: 800 };
  f.fire();
  assert.equal(f.shown(), false);
});

test('crossing the gap and returning to the source preserve the read-only preview without historical range IPC', async t => {
  const f = previewFixture(t);
  await f.open();
  assert.equal(f.handlers.has('limitsHistory:range'), false);
  f.fromOwner('leave');
  f.pointer = { x: 404, y: 200 };
  f.fire();
  assert.equal(f.shown(), true);
  assert.ok(f.timer, 'the gap is checked again if the pointer stops there');
  f.pointer = { x: 200, y: 180 };
  f.fire();
  assert.equal(f.shown(), true);
  const reads = f.reads.length;
  await f.open();
  assert.equal(f.reads.length, reads, 'returning to this account does not reset its selected quota');
  await f.controller.refresh();
  assert.equal(f.reads.at(-1).range, undefined);
  f.fromOwner('leave', 'other-account');
  assert.equal(f.timer, null, 'a different row cannot close this preview');
});

test('Linux Wayland/XWayland frozen cursor cannot keep a hovered preview stuck after pointerleave', async t => {
  const f = previewFixture(t, { platform: 'linux' });
  await f.open('a');
  // Frozen XWayland exit coordinate inside the owner anchor rect.
  f.pointer = { x: 200, y: 180 };
  f.fromOwner('leave', 'a');
  f.fire();
  assert.equal(f.shown(), false, 'frozen cursor inside anchor must not block dismissal on Linux');

  // Late owner leave while the pointer is actually hovering the panel still keeps it open.
  await f.open('a');
  f.fromPanel('enter');
  f.pointer = { x: 420, y: 180 };
  f.fromOwner('leave', 'a');
  f.fire();
  assert.equal(f.shown(), true, 'panelHovered preserves the preview across a late owner leave');

  // Leaving the panel onto a Wayland app leaves XWayland cursor frozen inside paintedFrame.
  f.fromPanel('leave');
  f.fire();
  assert.equal(f.shown(), false, 'frozen cursor inside panel must not block dismissal on Linux');

  // Returning from panel to owner survives duplicate/late panel leave messages.
  await f.open('a');
  f.fromPanel('enter');
  f.fromOwner('enter', 'a');
  f.fromPanel('leave');
  f.fromPanel('leave');
  f.fire();
  assert.equal(f.shown(), true, 'ownerHovered survives late/duplicate panel leave');
  f.fromOwner('leave', 'a');
  f.fire();
  assert.equal(f.shown(), false);

  // Panel leave without a prior panel enter still dismisses on Linux.
  await f.open('a');
  f.fromPanel('leave');
  f.fire();
  assert.equal(f.shown(), false);

  // Actively moving across the gap gets one extra grace tick, but a frozen gap cursor cannot loop forever.
  await f.open('a');
  f.pointer = { x: 398, y: 200 };
  f.fromOwner('leave', 'a');
  f.pointer = { x: 404, y: 200 };
  f.fire();
  assert.equal(f.shown(), true, 'actively moving into the gap extends the grace period once');
  assert.ok(f.timer, 're-armed while crossing the gap');
  f.fire();
  assert.equal(f.shown(), false, 'cursor frozen in the gap on Linux still dismisses instead of looping forever');
  assert.equal(f.timer, null);

  // Native Wayland reports (0, 0): opening and leaving must still behave cleanly.
  f.pointer = { x: 0, y: 0 };
  assert.equal(await f.open('a'), true);
  f.fromOwner('leave', 'a');
  f.fire();
  assert.equal(f.shown(), false);
});

test('limits renderer dismisses history on panel scroll, view switch, settings open, and document mouseleave', () => {
  const appSource = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  const historySource = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/limits/history.js'), 'utf8');
  assert.match(appSource, /els\.limitsPanel\?\.addEventListener\('scroll',[\s\S]*?dismissLimitsHistory\(\)/);
  assert.match(appSource, /state\.breakdown !== 'limits'[\s\S]*?dismissLimitsHistory\(\)/);
  assert.match(appSource, /function openSettingsPanel[\s\S]*?dismissLimitsHistory\(\)/);
  assert.match(appSource, /document\.documentElement\.addEventListener\('mouseleave',[\s\S]*?leaveHistory/);
  assert.match(historySource, /document\.documentElement\.addEventListener\('mouseleave',[\s\S]*?bridge\.leave\(\)/);
});

test('an explicit preview blocks automatic replacements without focus and closes when the owner loses focus', async t => {
  const f = previewFixture(t);
  await f.open('a', true);
  assert.equal(f.focused, false);
  assert.equal(await f.open('b'), false);
  assert.equal(f.reads.at(-1).key, 'a');
  f.pointer = { x: 420, y: 180 };
  f.owner.emit('blur');
  assert.equal(f.shown(), false);
  assert.equal(f.ownerFocused, false);
});

test('leaving a pending replacement or entering the active preview cancels only that hover request', async t => {
  const f = previewFixture(t);
  await f.open();
  let resolve;
  f.pending = new Promise(done => { resolve = done; });
  let opening = f.open('b');
  f.fromOwner('leave', 'b');
  resolve({ source: 'a' });
  assert.equal(await opening, false);
  assert.equal(f.shown(), true);
  f.pending = new Promise(done => { resolve = done; });
  opening = f.open('b');
  f.fromPanel('enter');
  resolve({ source: 'a' });
  assert.equal(await opening, false);
  assert.equal(f.shown(), true);
});

test('click-only mode disables automatic opens, while explicit click, toggle and Escape remain available', async t => {
  const f = previewFixture(t);
  f.mode = 'click';
  assert.equal(await f.open(), false);
  assert.equal(f.reads.length, 0);
  assert.equal(await f.open('a', true), true);
  f.pointer = { x: 420, y: 180 };
  f.fromOwner('leave');
  assert.equal(f.timer, null, 'an activated preview is not dismissed on mouse leave');
  f.focused = false;
  f.pointer = { x: 1500, y: 800 };
  assert.equal(await f.open('a', true), true);
  assert.equal(f.shown(), false, 'clicking the activated account again closes it');
  await f.open('b', true);
  f.fromPanel('close');
  assert.equal(f.shown(), false);
});

test('switching to click-only mode also cancels an automatic open already waiting on history', async t => {
  const f = previewFixture(t);
  let resolve;
  f.pending = new Promise(done => { resolve = done; });
  const opening = f.open();
  f.mode = 'click';
  resolve({ source: 'a' });
  assert.equal(await opening, false);
  assert.equal(f.shown(), false);
});

for (const exitCode of [0, 1]) test(`worker exit ${exitCode} during close distinguishes expected shutdown from failure`, async () => {
  const vm = require('node:vm');
  const { createRequire } = require('node:module');
  const filename = path.resolve(__dirname, '../../src/electron/limits/historyStore.js');
  const localRequire = createRequire(filename);
  class ClosingWorker extends EventEmitter {
    ref() {}
    unref() {}
    postMessage({ id, method }) {
      queueMicrotask(() => {
        if (method === 'close') this.emit('exit', exitCode);
        queueMicrotask(() => this.emit('message', { id, result: true }));
      });
    }
  }
  const exported = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module: exported, __dirname: path.dirname(filename),
    require: id => id === 'node:worker_threads' ? { Worker: ClosingWorker } : localRequire(id)
  }, { filename });
  const errors = [];
  const store = exported.exports.createLimitsHistoryStore(':memory:', { onError: error => errors.push(error.message) });
  await store.record('local', { providers: [provider(at(3, 11))] });
  if (exitCode === 0) {
    await store.close();
    assert.deepEqual(errors, []);
  } else {
    await assert.rejects(store.close(), /worker exited \(1\)/);
    assert.equal(errors.length, 1);
  }
});

function fundedProvider(time, remaining = 80, limit = 100, id = 'commandcode', currency = 'USD') {
  return normalizeLimitProvider({ ...provider(time), provider: id, windows: [{ kind: 'billing', label: 'Monthly', metric: 'credits',
    remaining, limit, used: limit === null ? null : Math.max(0, limit - remaining), currency, resetsAt: new Date(at(19, 0)).toISOString() }] });
}

test('every provider uses the same reliable percentage versus pure balance rules, including measured zero', () => {
  for (const id of LIMIT_PROVIDER_IDS) {
    const window = fundedProvider(at(2, 10), 58.3, 70, id).windows[0];
    const { primary, raw } = historyReadings(window);
    assert.equal(primary.unit, 'pp', id);
    assert.equal(primary.balance, false, id);
    assert.equal(primary.basis, '70', id);
    assert.ok(Math.abs(primary.value - (11.7 / 70 * 100)) < 1e-10, id);
    assert.equal(raw.value, 58.3, id);
    assert.equal(raw.unit, 'USD', id);
    assert.equal(raw.balance, true, id);
    const empty = historyReadings(fundedProvider(at(2, 10), 0, 70, id).windows[0]);
    assert.equal(empty.primary.value, 100, id);
    const full = historyReadings(fundedProvider(at(2, 10), 70, 70, id).windows[0]);
    assert.equal(full.primary.value, 0, id);
    const wallet = historyReadings({ ...window, limit: null, used: null, usedPercent: null, remainingPercent: null });
    assert.equal(wallet.primary.unit, 'USD', id);
    assert.equal(wallet.primary.value, 58.3, id);
    assert.equal(wallet.raw, null, id);
    assert.equal(historyReadings({ ...window, showMeter: false }).primary.unit, 'USD', id);
  }
  assert.equal(historyReadings({ metric: 'credits', remaining: 5, limit: 0 }).primary.unit, 'credits');
  assert.equal(historyReadings({ metric: 'credits', remaining: 0 }).primary.value, 0);
  assert.equal(historyReadings({ usedPercent: 0 }).primary.value, 0);
  assert.equal(historyReadings({ remainingPercent: 25 }).primary.value, 75);
  assert.equal(historyReadings({ metric: 'credits', remaining: NaN }).primary, null);
  assert.equal(historyReadings({ metric: 'credits', remaining: Infinity }).primary, null);
  assert.equal(historyReadings({}).primary, null);
  assert.equal(historyReadings({ metric: 'spend', used: 7, limit: 10, currency: 'CNY' }).primary.value, 70);
  assert.equal(historyReadings({ metric: 'spend', used: 7, limit: 10, currency: 'CNY' }).raw.balance, false);
  assert.equal(historyReadings({ metric: 'spend', used: 7, limit: 10, currency: 'CNY', showMeter: false }).primary.unit, 'CNY');
  assert.equal(historyReadings({ metric: 'credits', remaining: 5, usedPercent: 25 }).primary.value, 25);
});

test('all provider allowances preserve raw currency history beside percentage history without duplicate observations', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-percent-catalog-'));
  const file = path.join(directory, 'history.sqlite');
  const options = { now: () => at(2, 12) };
  let store = createLimitsHistoryStore(file, options);
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  for (const [index, remaining] of [80, 75].entries()) {
    await store.record('local', { providers: LIMIT_PROVIDER_IDS.map(id => ({ ...fundedProvider(at(2, 10, index * 5), remaining, 100, id), sourceDeviceId: index ? 'b' : 'a' })) });
  }
  await store.close();
  store = createLimitsHistoryStore(file, options);
  for (const id of LIMIT_PROVIDER_IDS) {
    const row = fundedProvider(at(2, 10, 5), 75, 100, id);
    const result = await store.query('local', row);
    const entry = result.windows[0];
    assert.equal(result.windows.length, 1, id);
    assert.equal(entry.unit, 'pp', id);
    assert.equal(entry.balance, false, id);
    assert.deepEqual(entry.points.map(p => [p.value, p.basis]), [[20, '100'], [25, '100']], id);
    assert.equal(entry.distribution.buckets.at(-1).value, 5, id);
    assert.equal(entry.distribution.buckets.at(-1).observations, 2, id);
    const rawRow = { ...row, windows: [{ ...row.windows[0], showMeter: false }] };
    const raw = (await store.query('local', rawRow)).windows[0];
    assert.equal(raw.unit, 'USD', id);
    assert.deepEqual(raw.points.map(p => p.value), [80, 75], id);
    assert.equal(raw.distribution.buckets.at(-1).value, 5, id);
    assert.equal(raw.distribution.buckets.at(-1).observations, 2, id);
    const otherCurrency = { ...row, windows: [{ ...row.windows[0], currency: 'CNY' }] };
    assert.equal((await store.query('local', otherCurrency)).windows[0].points.length, 0, id);
  }
});

test('allowance upgrades, downgrades and missing denominators break percent intervals without inventing consumption or resets', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-percent-basis-'));
  const file = path.join(directory, 'history.sqlite');
  let clock = at(2, 12);
  const options = { now: () => clock };
  let store = createLimitsHistoryStore(file, options);
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  let row;
  const records = [[0, 80, 100], [5, 70, 100], [10, 70, 200], [15, 60, 200], [20, 60, 100], [25, 50, 100]];
  for (const [minute, remaining, limit] of records) {
    row = fundedProvider(at(2, 10, minute), remaining, limit);
    await store.record('local', { providers: [row] });
  }
  await store.close(); store = createLimitsHistoryStore(file, options);
  const entry = (await store.query('local', row)).windows[0];
  assert.deepEqual(segments(entry.points).map(s => s.map(p => p.value)), [[20, 30], [65, 70], [40, 50]]);
  assert.equal(entry.distribution.buckets.at(-1).value, 25);
  assert.equal(entry.distribution.buckets.at(-1).uncertain, true);
  assert.equal(entry.distribution.resets, 0);
  assert.equal(entry.distribution.unallocated, 0);
  const hourly = (await store.query('local', row, { grain: 'hour', day: dayKey(clock) })).windows[0].distribution;
  assert.equal(hourly.buckets.find(b => new Date(b.at).getHours() === 10).value, 25);
  assert.equal(hourly.resets, 0);
  const differentCurrentTotal = { ...row, windows: [{ ...row.windows[0], limit: 1000 }] };
  assert.deepEqual((await store.query('local', differentCurrentTotal)).windows[0].points, entry.points);
  const db = new DatabaseSync(file, { readOnly: true });
  try { assert.deepEqual(db.prepare('SELECT DISTINCT basis FROM run_basis ORDER BY basis').all().map(r => r.basis), ['100', '200']); }
  finally { db.close(); }
  clock += 185 * 86400_000;
  const archived = (await store.query('local', row, { grain: 'day', day: '2026-11-02' })).windows[0];
  assert.equal(archived.summaryOnly, true);
  assert.equal(archived.distribution.buckets.at(-1).value, 25);
  assert.equal(archived.distribution.resets, 0);
});

test('raw-only history is never retroactively divided by a newly discovered allowance', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-percent-unknown-'));
  const store = createLimitsHistoryStore(path.join(directory, 'history.sqlite'), { now: () => at(2, 12) });
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  for (const [minute, remaining] of [[0, 80], [5, 75]]) {
    await store.record('local', { providers: [fundedProvider(at(2, 10, minute), remaining, null)] });
  }
  const known = fundedProvider(at(2, 10, 10), 70, 100);
  const before = (await store.query('local', known)).windows[0];
  assert.equal(before.unit, 'pp');
  assert.deepEqual(before.points, []);
  await store.record('local', { providers: [known] });
  const after = (await store.query('local', known)).windows[0];
  assert.deepEqual(after.points.map(p => p.value), [30]);
  assert.equal(after.distribution.buckets.at(-1).value, null);
  const raw = (await store.query('local', { ...known, windows: [{ ...known.windows[0], showMeter: false }] })).windows[0];
  assert.deepEqual(raw.points.map(p => p.value), [80, 75, 70]);
});

test('percentage allowances still recognize real refills and support provider-reported percentages without a total', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-percent-refill-'));
  const store = createLimitsHistoryStore(path.join(directory, 'history.sqlite'), { now: () => at(2, 12) });
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  let row;
  for (const [minute, remaining] of [[0, 80], [5, 75], [10, 100], [15, 95]]) {
    row = fundedProvider(at(2, 10, minute), remaining, 100);
    await store.record('local', { providers: [row] });
  }
  const result = (await store.query('local', row)).windows[0];
  assert.equal(result.distribution.buckets.at(-1).value, 10);
  assert.equal(result.distribution.resets, 1);
  const reported = { ...row, accountKey: 'reported-percent', windows: [{ ...row.windows[0], limit: null, used: null, usedPercent: 15, remainingPercent: 85 }] };
  await store.record('local', { providers: [reported] });
  assert.equal((await store.query('local', reported)).windows[0].unit, 'pp');
});

test('unknown billing durations use an explicitly recent history range rather than a fabricated billing-cycle start', () => {
  const now = at(3, 12);
  const window = { kind: 'billing', label: 'Monthly', resetsAt: new Date(at(19, 0)).toISOString() };
  assert.deepEqual(trendBounds(window, now, 'commandcode'), { start: now - 14 * 86400_000, end: now, cycle: false });
  assert.deepEqual(trendBounds({ ...window, windowMinutes: 43200 }, now), { start: at(19, 0) - 43200 * 60_000, end: at(19, 0), cycle: true });
});

test('all canonical daily, weekly and known five-hour windows have cycle bounds without relying on optional minutes', () => {
  const { FIVE_HOUR_WINDOW_PROVIDERS } = require('../../src/shared/limits/windowLabels');
  const now = at(3, 12), end = at(6, 18), resetsAt = new Date(end).toISOString();
  for (const id of LIMIT_PROVIDER_IDS) {
    for (const [kind, minutes] of [['daily', 1440], ['weekly', 10080]]) {
      assert.deepEqual(trendBounds({ kind, resetsAt }, now, id), { start: end - minutes * 60_000, end, cycle: true }, `${id}: ${kind}`);
    }
    const expected = id === 'claude' || FIVE_HOUR_WINDOW_PROVIDERS.has(id);
    const session = trendBounds({ kind: 'session', resetsAt }, now, id);
    assert.equal(session.cycle, expected, id);
    assert.equal(session.start, expected ? end - 300 * 60_000 : now - 14 * 86400_000, id);
  }
});

test('cumulative monetary spend keeps money units and counts increases, not remaining-balance decreases', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-money-spend-'));
  const store = createLimitsHistoryStore(path.join(directory, 'history.sqlite'), { now: () => at(2, 12) });
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  for (const id of LIMIT_PROVIDER_IDS) {
    let row;
    for (const [minute, used] of [[0, 5], [5, 7]]) {
      row = normalizeLimitProvider({ ...provider(at(2, 10, minute)), provider: id,
        windows: [{ kind: 'billing', metric: 'spend', label: 'Usage credits', used, currency: 'CNY' }] });
      await store.record('local', { providers: [row] });
    }
    const entry = (await store.query('local', row)).windows[0];
    assert.equal(entry.unit, 'CNY', id);
    assert.equal(entry.balance, false, id);
    assert.deepEqual(entry.points.map(p => p.value), [5, 7], id);
    assert.equal(entry.distribution.buckets.at(-1).value, 2, id);
    assert.equal(entry.distribution.resets, 0, id);
  }
});

test('inferred wallet display percentages never masquerade as a measured quota percentage', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-wallet-inferred-'));
  const store = createLimitsHistoryStore(path.join(directory, 'history.sqlite'), { now: () => at(2, 12) });
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const row = { ...fundedProvider(at(2, 10), 80, null, 'deepseek'), balance: { amount: 80, currency: 'USD', monthSpend: 20 } };
  const { creditsMeterPercent } = require('../../src/shared/limits/balanceDisplay');
  assert.equal(creditsMeterPercent(row, row.windows[0]), 80);
  await store.record('local', { providers: [row] });
  const entry = (await store.query('local', row)).windows[0];
  assert.equal(entry.unit, 'USD');
  assert.equal(entry.balance, true);
  assert.deepEqual(entry.points.map(p => p.value), [80]);
});

test('losing and recovering an allowance denominator cannot turn a reported percent jump into consumption', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-percent-availability-'));
  const store = createLimitsHistoryStore(path.join(directory, 'history.sqlite'), { now: () => at(2, 12) });
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  let row;
  for (const [minute, remaining, limit, usedPercent] of [[0, 80, 100, 20], [5, 80, null, 50], [10, 75, null, 55], [15, 75, 100, 25], [20, 70, 100, 30]]) {
    row = fundedProvider(at(2, 10, minute), remaining, limit);
    Object.assign(row.windows[0], { usedPercent, remainingPercent: 100 - usedPercent });
    await store.record('local', { providers: [row] });
  }
  const entry = (await store.query('local', row)).windows[0];
  assert.deepEqual(segments(entry.points).map(s => s.map(p => p.value)), [[20], [50, 55], [25, 30]]);
  assert.equal(entry.distribution.buckets.at(-1).value, 10);
  assert.equal(entry.distribution.buckets.at(-1).uncertain, true);
  assert.equal(entry.distribution.resets, 0);
});

test('a raw-money write failure rolls back percentage history and both summaries before retry', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-percent-atomic-'));
  const file = path.join(directory, 'history.sqlite');
  const errors = [];
  const store = createLimitsHistoryStore(file, { now: () => at(2, 12), onError: e => errors.push(e.message) });
  let db;
  t.after(async () => { db?.close(); await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  await store.record('local', { providers: [fundedProvider(at(2, 10))] });
  db = new DatabaseSync(file);
  db.exec("CREATE TRIGGER fail_raw BEFORE INSERT ON coverage WHEN (SELECT unit FROM runs WHERE id = NEW.run) = 'USD' BEGIN SELECT RAISE(ABORT, 'raw write fixture'); END");
  const next = fundedProvider(at(2, 10, 5), 75);
  await store.record('local', { providers: [next] });
  assert.ok(errors.some(e => e.includes('raw write fixture')));
  assert.deepEqual(db.prepare('SELECT observations FROM daily ORDER BY stream').all().map(r => r.observations), [1, 1]);
  assert.deepEqual((await store.query('local', next)).windows[0].points.map(p => p.value), [20]);
  db.exec('DROP TRIGGER fail_raw');
  await store.record('local', { providers: [next] });
  assert.deepEqual(db.prepare('SELECT observations FROM daily ORDER BY stream').all().map(r => r.observations), [2, 2]);
  assert.equal((await store.query('local', next)).windows[0].distribution.buckets.at(-1).value, 5);
});

test('owner focus loss while a preview read is pending prevents a late non-activating window from appearing', async t => {
  const f = previewFixture(t);
  let resolve;
  f.pending = new Promise(done => { resolve = done; });
  const opening = f.open();
  f.owner.emit('blur');
  resolve({ source: 'a' });
  assert.equal(await opening, false);
  assert.equal(f.shown(), false);
  assert.equal(f.owner.listenerCount('blur'), 0);
});

test('same-labelled currency pools retain distinct preview selection keys across percent and raw modes', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-preview-currencies-'));
  const store = createLimitsHistoryStore(path.join(directory, 'history.sqlite'), { now: () => at(2, 12) });
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const row = fundedProvider(at(2, 10));
  row.windows.push({ ...row.windows[0], currency: 'CNY', remaining: 60, used: 40, usedPercent: 40, remainingPercent: 60 });
  await store.record('local', { providers: [row] });
  const result = await store.query('local', row);
  assert.notEqual(result.windows[0].key, result.windows[1].key);
  assert.deepEqual(result.windows.map(w => w.points[0].value), [20, 40]);
  const raw = await store.query('local', { ...row, windows: row.windows.map(w => ({ ...w, showMeter: false })) });
  assert.deepEqual(raw.windows.map(w => w.key), result.windows.map(w => w.key));
  assert.deepEqual(raw.windows.map(w => w.points[0].value), [80, 60]);
});

test('Command Code billing boundaries survive normalization and history queries before observation starts', async t => {
  const { fetchCommandcodeLimits } = require('../../src/shared/providers/commandcode/limits');
  const start = Date.parse('2026-10-19T08:00:00Z'), end = Date.parse('2026-11-19T08:00:00Z');
  const now = Date.parse('2026-11-03T08:00:00Z');
  const row = await fetchCommandcodeLimits({ commandcodeCookie: ['__Secure-commandcode_prod_.session_token', 'synthetic'].join('=') }, {
    env: {}, now: () => now,
    fetch: async url => ({ ok: true, status: 200, json: async () => url.endsWith('/credits')
      ? { credits: { monthlyCredits: 58.3, purchasedCredits: 0 } }
      : { success: true, data: { planId: 'individual-goat', userId: 'synthetic', currentPeriodStart: new Date(start).toISOString(), currentPeriodEnd: new Date(end).toISOString() } } })
  });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-monthly-cycle-'));
  const store = createLimitsHistoryStore(path.join(directory, 'history.sqlite'), { now: () => now });
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const before = (await store.query('test', row)).windows.find(entry => entry.window.label === 'Monthly');
  assert.deepEqual(trendBounds(before.window, now, row.provider), { start, end, cycle: true });
  assert.deepEqual(before.points, []);
  await store.record('test', { providers: [row] });
  const after = (await store.query('test', row)).windows.find(entry => entry.window.label === 'Monthly');
  assert.deepEqual(trendBounds(after.window, now, row.provider), { start, end, cycle: true });
  assert.deepEqual(after.points.map(point => point.at), [now]);
});

test('cold preview loads alongside its read and reuses that payload without a second query', async t => {
  const f = previewFixture(t);
  let resolve;
  f.pending = new Promise(done => { resolve = done; });
  const opening = f.open();
  assert.ok(f.window, 'renderer is being prepared while SQLite is still pending');
  assert.equal(f.shown(), false);
  f.loaded = true;
  f.window.webContents.emit('did-finish-load');
  assert.equal(f.shown(), false, 'an empty page never opens before the payload');
  resolve({ source: 'a' });
  assert.equal(await opening, true);
  assert.equal(f.shown(), true);
  assert.equal(f.reads.length, 1);
});

test('cold preview keeps its successful read until the renderer is loaded', async t => {
  const f = previewFixture(t);
  const request = { key: 'a', rect: { x: 0, y: 50, width: 300, height: 100 } };
  await f.handlers.get('limitsHistory:open')({ sender: f.owner.webContents }, request);
  assert.equal(f.shown(), false);
  f.window.webContents.emit('did-finish-load');
  assert.equal(f.shown(), true);
  assert.equal(f.reads.length, 1, 'load completion must not repeat the initial query');
});

test('off mode blocks hover and explicit opens before loading history or creating a window', async t => {
  const f = previewFixture(t);
  f.mode = 'off';
  assert.equal(await f.open('a'), false);
  assert.equal(await f.open('a', true), false);
  assert.equal(f.reads.length, 0);
  assert.equal(f.window, undefined);
});

for (const interactive of [false, true]) test(`off mode cancels an in-flight ${interactive ? 'explicit' : 'hover'} open`, async t => {
  const f = previewFixture(t);
  let resolve;
  f.pending = new Promise(done => { resolve = done; });
  const opening = f.open('a', interactive);
  f.mode = 'off';
  resolve({ source: 'a' });
  assert.equal(await opening, false);
  assert.equal(f.shown(), false);
});

test('turning previews off dismisses the current card without another history query', async t => {
  const f = previewFixture(t);
  await f.open('a', true);
  const reads = f.reads.length;
  f.mode = 'off';
  await f.controller.refresh();
  assert.equal(f.shown(), false);
  assert.equal(f.reads.length, reads);
  f.mode = 'hover';
  assert.equal(await f.open(), true);
  assert.equal(f.shown(), true);
});

test('preview render messages distinguish opening, account switches and background updates', async t => {
  const f = previewFixture(t);
  await f.open();
  const renders = [];
  f.window.webContents.send = (channel, payload) => { if (channel === 'limitsHistory:render') renders.push(payload); };
  await f.controller.refresh();
  assert.equal(renders.at(-1).opening, false);
  await f.open('b');
  assert.equal(renders.at(-1).opening, false, 'switching the visible card is a content transition');
  f.fromPanel('close');
  await f.open('b');
  assert.equal(renders.at(-1).opening, true, 'reopening the hidden window plays its entrance');
});

test('a preview waits for a current rendered size before its first native reveal', async t => {
  const f = previewFixture(t);
  f.autoMeasure = false;
  await f.open();
  assert.equal(f.shown(), false);
  f.fromPanel('resize', 360);
  assert.equal(f.shown(), true);
  assert.equal(f.window.bounds.height, 360);
});

test('refreshing before the first size acknowledgement keeps hidden renders opening', async t => {
  const f = previewFixture(t);
  f.autoMeasure = false;
  await f.open();
  const firstToken = f.lastPayload.renderToken;
  await f.controller.refresh();
  assert.equal(f.shown(), false);
  assert.equal(f.lastPayload.opening, true, 'a hidden refresh must not wait for animation frames');
  assert.notEqual(f.lastPayload.renderToken, firstToken);
  f.handlers.get('limitsHistory:resize')({ sender: f.window.webContents }, 360, firstToken, false, false);
  assert.equal(f.shown(), false, 'the superseded opening cannot reveal stale content');
  f.fromPanel('resize', 420);
  assert.equal(f.shown(), true);
  await f.controller.refresh();
  assert.equal(f.lastPayload.opening, false, 'visible refreshes retain their paint handoff');
});

test('closing retains a transparent click-through window and reopening waits for its current measurement', async t => {
  const f = previewFixture(t);
  await f.open();
  f.fromPanel('close');
  assert.equal(f.window.visible, true, 'the native compositor surface is retained');
  assert.equal(f.window.ignoreMouse, true, 'a closed card cannot intercept other apps');
  f.autoMeasure = false;
  await f.open('b');
  assert.equal(f.lastPayload.opening, true);
  assert.equal(f.shown(), false);
  f.fromPanel('resize', 380);
  assert.equal(f.shown(), true);
  assert.equal(f.window.bounds.height, 380);
});

test('closing with reduced motion immediately clears the retained window', async t => {
  const f = previewFixture(t);
  f.pending = { source: 'a', appearance: { reduceMotion: 'on' } };
  await f.open();
  assert.equal(f.window.opacity, 1);
  f.fromPanel('close');
  assert.equal(f.window.opacity, 0);
  assert.equal(f.window.visible, true);
  assert.equal(f.window.ignoreMouse, true);
});

test('Linux closes the native preview when window opacity is unsupported and can reopen', async t => {
  const f = previewFixture(t, { platform: 'linux' });
  await f.open();
  assert.equal(f.window.visible, true);
  f.fromPanel('close');
  assert.equal(f.window.visible, false, 'Linux must hide rather than rely on native opacity');
  await f.open();
  assert.equal(f.shown(), true);
  assert.equal(f.lastPayload.opening, true);
});

test('history uses the main window backdrop mode and follows changes to that setting', async t => {
  const f = previewFixture(t);
  f.material = { enabled: true, windowsBackdrop: 'accent' };
  await f.open();
  assert.equal(f.options.transparent, true, 'the host supports the same transparent material path as main');
  assert.deepEqual(f.materials.at(-1), { enabled: true, mode: 'accent' });
  f.material = { enabled: true, windowsBackdrop: 'acrylic' };
  f.controller.syncMaterial();
  assert.deepEqual(f.materials.at(-1), { enabled: true, mode: 'acrylic' });
  f.material = { enabled: false, windowsBackdrop: 'accent' };
  f.controller.syncMaterial();
  assert.deepEqual(f.materials.at(-1), { enabled: false, mode: 'accent' });
});

test('Windows history switches follow renderer frames with stale-frame rejection and a timer fallback', async t => {
  const f = previewFixture(t);
  await f.open();
  await f.open('b', false, { x: 0, y: 350, width: 300, height: 100 });
  const first = f.motions.at(-1);
  assert.equal(first?.active, true);
  const start = { ...f.window.bounds };
  const frame = (sender, motionId) => f.handlers.get('limitsHistory:cardFrame')({ sender }, { motionId });
  f.clock = 16;
  frame(f.owner.webContents, first.motionId);
  frame(f.window.webContents, first.motionId - 1);
  assert.deepEqual(f.window.bounds, start);
  frame(f.window.webContents, first.motionId);
  const painted = { ...f.window.bounds };
  assert.notDeepEqual(painted, start);
  f.clock = 48; f.frame();
  assert.deepEqual(f.window.bounds, painted, 'the timer cannot double-paint while renderer frames arrive');
  await f.open('c', false, { x: 0, y: 150, width: 300, height: 100 });
  const second = f.motions.at(-1);
  assert.notEqual(second.motionId, first.motionId);
  const retargeted = { ...f.window.bounds };
  f.clock = 64; f.frame();
  assert.deepEqual(f.window.bounds, retargeted, 'retargeting preserves the last valid frame clock');
  f.clock = 81; f.frame();
  assert.notDeepEqual(f.window.bounds, retargeted, 'the fallback resumes after renderer delivery stops');
  f.clock = 800; f.frame();
  const settled = { ...f.window.bounds };
  frame(f.window.webContents, second.motionId);
  assert.deepEqual(f.window.bounds, settled);
  assert.equal(f.motions.at(-1).active, false);
});

test('destroying a moving preview cancels its driver without sending to the destroyed renderer', async t => {
  const f = previewFixture(t);
  await f.open();
  await f.open('b', false, { x: 0, y: 350, width: 300, height: 100 });
  assert.ok(f.frame);
  assert.doesNotThrow(() => f.window.destroy());
  assert.equal(f.frame, null);
});

test('account changes use the sidebar frame spring and retarget from the current frame', async t => {
  const f = previewFixture(t);
  await f.open();
  const start = { ...f.window.bounds };
  f.contentHeight = 520;
  await f.open('b', false, { x: 0, y: 350, width: 300, height: 100 });
  assert.deepEqual(f.window.bounds, start, 'the old frame must not jump to the destination');
  f.clock = 120; f.frame();
  const intermediate = { ...f.window.bounds };
  assert.ok(intermediate.y > start.y && intermediate.y < 372);
  assert.ok(intermediate.height > 420 && intermediate.height < 520);
  await f.open('c', false, { x: 0, y: 150, width: 300, height: 100 });
  assert.deepEqual(f.window.bounds, intermediate, 'a new selection starts from the painted frame');
  f.clock = 800; f.frame();
  assert.equal(f.window.bounds.y, 228);
  assert.equal(f.window.bounds.height, 520);
  assert.equal(f.frame, null);
});

test('a stale size acknowledgement cannot move a newer preview', async t => {
  const f = previewFixture(t);
  await f.open();
  const oldToken = f.lastPayload.renderToken;
  await f.open('b');
  const bounds = { ...f.window.bounds };
  f.handlers.get('limitsHistory:resize')({ sender: f.window.webContents }, 700, oldToken, true, false);
  assert.deepEqual(f.window.bounds, bounds);
  assert.equal(f.frame, null);
});

test('enabling reduced motion or closing cancels native frame playback', async t => {
  const f = previewFixture(t);
  await f.open();
  await f.open('b', false, { x: 0, y: 350, width: 300, height: 100 });
  assert.ok(f.frame);
  f.handlers.get('limitsHistory:resize')({ sender: f.window.webContents }, 420, f.lastPayload.renderToken, false, true);
  assert.equal(f.frame, null);
  assert.equal(f.window.bounds.y, 428);
  await f.open('c', false, { x: 0, y: 150, width: 300, height: 100 });
  assert.ok(f.frame);
  const tick = f.frame;
  f.fromPanel('close');
  assert.equal(f.frame, null);
  const bounds = { ...f.window.bounds };
  f.clock = 1000; tick();
  assert.deepEqual(f.window.bounds, bounds);
  assert.equal(f.shown(), false);
});

for (const sourceChange of [false, true]) test(`raw-only observations interrupt an existing percent stream across restart (source change: ${sourceChange})`, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-missing-percent-'));
  const file = path.join(directory, 'history.sqlite');
  const options = { now: () => at(2, 12) };
  let store = createLimitsHistoryStore(file, options);
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const row = (minute, remaining, limit, source = 'a') => ({
    ...fundedProvider(at(2, 10, minute), remaining, limit), sourceDeviceId: source
  });
  await store.record('local', { providers: [row(0, 80, 100)] });
  await store.record('local', { providers: [row(5, 70, null, sourceChange ? 'b' : 'a')] });
  await store.close();
  store = createLimitsHistoryStore(file, options);
  await store.record('local', { providers: [row(10, 60, 100, sourceChange ? 'b' : 'a')] });
  let entry = (await store.query('local', row(10, 60, 100))).windows[0];
  assert.equal(entry.distribution.buckets.at(-1).value, 20, 'matching same-day endpoints contribute their observed net quota change');
  assert.equal(entry.distribution.unallocated, 0);
  assert.equal(entry.distribution.buckets.at(-1).uncertain, !sourceChange);
  assert.equal(segments(entry.points).length, 1, 'the trend connects valid percentages across the raw-only observation');
  assert.deepEqual(segments(entry.points)[0].map(p => p.value), [20, 40]);
  await store.record('local', { providers: [row(15, 50, 100, sourceChange ? 'b' : 'a')] });
  entry = (await store.query('local', row(15, 50, 100))).windows[0];
  assert.equal(entry.distribution.buckets.at(-1).value, 30, 'the net change and later fully observed increment both count');
  assert.equal(entry.distribution.resets, 0);
  const hourly = (await store.query('local', row(15, 50, 100), { grain: 'hour', day: dayKey(at(2, 12)) })).windows[0];
  assert.equal(hourly.distribution.buckets.find(bucket => new Date(bucket.at).getHours() === 10).value, 30);
  if (!sourceChange) {
    const raw = row(15, 50, 100); raw.windows[0].showMeter = false;
    assert.deepEqual((await store.query('local', raw)).windows[0].points.map(point => point.value), [80, 70, 60, 50]);
  }
});

for (const change of ['activity', 'quota', 'removed', 'backend', 'dock-manual', 'dock-replaced', 'dock-generation']) test(`a pending history read distinguishes ${change} publications`, async () => {
  const vm = require('node:vm');
  const source = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const start = source.indexOf('async function limitsHistoryPayload(');
  const end = source.indexOf('\nfunction getLimitsHistoryController(', start);
  const row = provider(at(2, 10));
  const dock = change.startsWith('dock-');
  let manual = { limits: { providers: [row] } };
  const preferredWindow = require('../../src/shared/limits/usageItems').limitWindowKey(row.windows[0]);
  let complete;
  const context = {
    latestStats: { limits: { providers: dock ? [] : [row] } }, statsPushSource: null, hubModeGeneration: 0, scope: 'local',
    currentHubStatsIdentity: () => context.scope, electronPresentationStats: stats => stats,
    edgeDockHasCurrentManualStats: () => dock,
    edgeDockStats: () => manual,
    accountSlotService: undefined, applyAccountOrder: records => records,
    historyRowKey, getLimitsHistoryStore: () => ({ query: (_scope, queried) => {
      assert.equal(queried, row);
      return new Promise(resolve => { complete = resolve; });
    } }),
    limitsHistoryWindow: require('../../src/shared/limits/usageItems').limitsHistoryWindow,
    settings: { limitsHistoryWindows: { [row.provider]: preferredWindow } },
    historyWindowHidden: () => false, historyMaskEmail: value => value,
    historyProviderCatalog: [], historyVendorColors: () => ({}),
    fontSettingsApi: require('../../src/shared/fontSettings'),
    trayMenuLocale: () => 'zh-CN',
    windowsFontContext: locale => ({ platform: 'win32', locale, preferredLanguages: ['zh-CN'] }),
    crypto: require('node:crypto'), systemPreferences: {}
  };
  const read = vm.runInNewContext(source.slice(start, end) + '; limitsHistoryPayload;', context);
  if (dock) assert.equal(await read(historyRowKey(row)), null, 'the Limits popup keeps its own publication');
  const pending = read(historyRowKey(row), { dock });
  if (change === 'activity') {
    const previous = context.latestStats;
    context.latestStats = require('../../src/electron/syncDisplayStats').projectLocalActivity(previous, { observations: [], nativeSessions: {} });
    assert.notEqual(context.latestStats, previous, 'the real activity publisher produces another stats object');
  }
  if (change === 'quota') context.latestStats = { ...context.latestStats, limits: { providers: [provider(at(2, 10, 5), 25)] } };
  if (change === 'removed') context.latestStats = { ...context.latestStats, limits: { providers: [] } };
  if (change === 'backend') context.scope = 'other-backend';
  if (change === 'dock-replaced') manual = { limits: { providers: [provider(at(2, 10, 5), 25)] } };
  if (change === 'dock-generation') context.hubModeGeneration++;
  complete({ windows: [{ key: 'weekly', window: row.windows[0] }] });
  const result = await pending;
  if (change === 'activity' || change === 'dock-manual') {
    assert.ok(result);
    assert.equal(result.windows.length, 1);
    assert.equal(result.preferredWindow, preferredWindow, 'both history surfaces use the provider preference');
    assert.match(result.interfaceFont, /^"Token Monitor Noto Sans SC", "Token Monitor YaHei UI", /);
  } else assert.equal(result, change === 'quota' || change === 'dock-replaced' ? undefined : null);
});

test('open Edge Dock history refreshes when quota display settings change without a new snapshot', async t => {
  const vm = require('node:vm');
  const usageItems = require('../../src/shared/limits/usageItems');
  const electronDir = path.join(__dirname, '../../src/electron');
  const main = fs.readFileSync(path.join(electronDir, 'main.js'), 'utf8');
  const dock = fs.readFileSync(path.join(electronDir, 'renderer/edgeDock/dock.js'), 'utf8');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dock-history-settings-'));
  const row = provider(at(2, 10));
  const weekly = row.windows[0];
  const session = { ...weekly, kind: 'session', label: 'Session' };
  const additional = { ...weekly, additional: true, limitId: 'codex-other' };
  row.windows.push(session, additional);
  const key = historyRowKey(row);
  const limits = { providers: [row] };
  const settings = { showCodexAdditionalLimits: true };
  let onHistoryChanged;
  const notifyHistoryChanged = () => onHistoryChanged?.();
  const store = createLimitsHistoryStore(path.join(directory, 'history.sqlite'), {
    now: () => at(2, 12), onChange: notifyHistoryChanged
  });
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const mainContext = vm.createContext({
    latestStats: { limits }, statsPushSource: null, hubModeGeneration: 0, settings,
    currentHubStatsIdentity: () => 'local', electronPresentationStats: stats => stats,
    edgeDockHasCurrentManualStats: () => false, getLimitsHistoryStore: () => store,
    accountSlotService: undefined, applyAccountOrder: records => records,
    historyRowKey, historyWindowHidden: usageItems.isLimitWindowHidden,
    historyMaskEmail: () => 'masked', limitsHistoryWindow: usageItems.limitsHistoryWindow,
    historyProviderCatalog: [], historyVendorColors: () => ({}), trayMenuLocale: () => 'en',
    fontSettingsApi: require('../../src/shared/fontSettings'), windowsFontContext: () => undefined,
    crypto: require('node:crypto'), systemPreferences: {},
    syncSystemBinding() {}, settingsForRenderer: () => settings, limitsHistoryController: null, syncDockSurfaces() {},
    edgeDockController: { notifyHistoryChanged }, mainWindow: null, dashboardWindow: null
  });
  vm.runInContext(
    main.slice(main.indexOf('async function limitsHistoryPayload('), main.indexOf('\nfunction getLimitsHistoryController('))
    + main.slice(main.indexOf('function pushSettingsToRenderer('), main.indexOf('\nlet edgeDockController =')),
    mainContext
  );
  const reads = [];
  let holdRead;
  const dockContext = vm.createContext({
    bridge: {
      readLimitHistory(request) {
        const hold = holdRead;
        holdRead = undefined;
        const read = mainContext.limitsHistoryPayload(request.key, { dock: true }).then(data => {
          if (!hold) return data;
          const reply = Promise.withResolvers();
          hold.resolve(() => reply.resolve(data));
          return reply.promise;
        });
        reads.push(read);
        return read;
      },
      onLimitHistoryChanged: callback => { onHistoryChanged = callback; }
    },
    document: { addEventListener() {} }
  });
  vm.runInContext(`
    const surface = 'bubble', state = { payload: { cell: { id: 'codex' }, reveal: 1 } };
    let inlineHistory = null, pendingHistory = null;
    function openDockHistory() {}
    function renderBubble() {}
    ${dock.slice(dock.indexOf('const dockHistory ='), dock.indexOf('async function openDockHistory('))}
    ${dock.slice(dock.indexOf('if (dockHistory) {\n  bridge.onLimitHistoryChanged'), dock.indexOf('if (detachedSpendTooltip) root.addEventListener'))}
    const expanded = () => inlineHistory;
  `, dockContext);
  const expanded = vm.runInContext('expanded', dockContext);
  const windows = () => expanded().data.windows.map(entry => usageItems.limitWindowKey(entry.window));
  const keys = entries => entries.map(usageItems.limitWindowKey);
  async function settleReads() {
    while (reads.length) await reads.shift();
  }

  await store.record('local', limits);
  await dockContext.readDockHistory(key, true);
  const expansion = expanded();
  assert.deepEqual(windows(), keys([weekly, session, additional]));

  settings.showCodexAdditionalLimits = false;
  mainContext.pushSettingsToRenderer();
  await settleReads();
  assert.equal(expanded(), expansion, 'the same panel stays open');
  assert.deepEqual(windows(), keys([weekly, session]), 'the selector updates before another quota push');
  await store.record('local', structuredClone(limits));
  assert.equal(reads.length, 0, 'an identical quota push still skips the history refresh');

  // Hold a reply already built with the old preferences to exercise the IPC
  // race between a history read and a settings change.
  const held = holdRead = Promise.withResolvers();
  mainContext.pushSettingsToRenderer();
  assert.equal(reads.length, 1);
  const releaseRead = await held.promise;
  settings.limitProviderHiddenItems = usageItems.setUsageItemHidden({}, 'codex', usageItems.limitUsageItemId(session, 'codex'), true);
  mainContext.pushSettingsToRenderer();
  releaseRead();
  await settleReads();
  assert.equal(expanded(), expansion);
  assert.deepEqual(windows(), keys([weekly]), 'a pending read cannot leave a hidden usage item in the selector');
});

for (const interruption of ['allowance', 'reset', 'refill', 'failure']) {
  test(`a missing allowance does not hide a later ${interruption} boundary`, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-allowance-boundary-'));
    const store = createLimitsHistoryStore(path.join(directory, 'history.sqlite'), { now: () => at(2, 12) });
    t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
    const first = fundedProvider(at(2, 10), 80, 100);
    const missing = fundedProvider(at(2, 10, 5), 70, null);
    await store.record('local', { providers: [first] });
    await store.record('local', { providers: [missing] });
    if (interruption === 'failure') await store.record('local', { providers: [{ ...missing, status: 'error' }] });
    const recovered = fundedProvider(at(2, 10, 10), interruption === 'refill' ? 90 : 60, interruption === 'allowance' ? 200 : 100);
    if (interruption === 'reset') recovered.windows[0].resetsAt = new Date(at(10, 0)).toISOString();
    await store.record('local', { providers: [recovered] });
    const entry = (await store.query('local', recovered)).windows[0];
    assert.equal(segments(entry.points).length, 2, 'other discontinuities still split the trend');
    assert.equal(entry.distribution.buckets.at(-1).value, null, 'the boundary contributes no measured consumption');
    assert.equal(entry.distribution.buckets.at(-1).uncertain, true);
  });
}

for (const crossDay of [false, true]) test(`recovered allowance net changes are assigned only within their time bucket (cross day: ${crossDay})`, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-net-buckets-'));
  const clock = at(3, 12);
  const store = createLimitsHistoryStore(path.join(directory, 'history.sqlite'), { now: () => clock });
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const firstAt = crossDay ? at(2, 23, 50) : at(3, 10, 50);
  const recoveredAt = firstAt + 15 * 60000;
  const first = fundedProvider(firstAt, 80, 100);
  const missing = fundedProvider(firstAt + 5 * 60000, 70, null);
  const recovered = fundedProvider(recoveredAt, 60, 100);
  const next = fundedProvider(recoveredAt + 5 * 60000, 50, 100);
  for (const row of [first, missing, recovered, recovered, next]) await store.record('local', { providers: [row] });
  const daily = (await store.query('local', next)).windows[0].distribution;
  assert.equal(daily.buckets.at(-1).value, crossDay ? 10 : 30);
  assert.equal(daily.unallocated, crossDay ? 20 : 0);
  assert.equal(daily.buckets.at(-1).uncertain, true);
  assert.equal(daily.resets, 0);
  const hourly = (await store.query('local', next, { grain: 'hour', day: dayKey(clock) })).windows[0].distribution;
  assert.equal(hourly.buckets.find(b => new Date(b.at).getHours() === new Date(recoveredAt).getHours()).value, 10);
  assert.equal(hourly.unallocated, 20, 'an hourly view cannot assign a change that crosses hours even when the daily view can');
  assert.equal(hourly.resets, 0);
});

test('an unchanged percentage around a missing allowance is an observed net zero', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-net-zero-'));
  const store = createLimitsHistoryStore(path.join(directory, 'history.sqlite'), { now: () => at(2, 12) });
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const recovered = fundedProvider(at(2, 10, 10), 80, 100);
  for (const row of [fundedProvider(at(2, 10), 80, 100), fundedProvider(at(2, 10, 5), 80, null), recovered]) {
    await store.record('local', { providers: [row] });
  }
  for (const grain of ['day', 'hour']) {
    const distribution = (await store.query('local', recovered, { grain, day: dayKey(at(2, 12)) })).windows[0].distribution;
    const bucket = distribution.buckets.find(b => grain === 'day' ? b.key === dayKey(at(2, 12)) : new Date(b.at).getHours() === 10);
    assert.equal(bucket.value, 0);
    assert.equal(bucket.uncertain, true);
    assert.equal(distribution.unallocated, 0);
    assert.equal(distribution.resets, 0);
  }
});

for (const missingKind of ['absent window', 'empty percentage', 'empty monetary']) {
  test(`successful snapshots mark ${missingKind} coverage missing without affecting later valid intervals`, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-empty-snapshot-'));
    const file = path.join(directory, 'history.sqlite');
    const options = { now: () => at(2, 12) };
    let store = createLimitsHistoryStore(file, options);
    t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
    const reading = (minute, used) => ({ ...(missingKind === 'empty monetary'
      ? fundedProvider(at(2, 10, minute), 100 - used, 100) : provider(at(2, 10, minute), used)), sourceDeviceId: 'a' });
    const first = reading(0, 20);
    const missing = { ...reading(5, 20), windows: missingKind === 'absent window' ? [] : first.windows.map(w => ({
      ...w, usedPercent: null, remainingPercent: null, remaining: null, used: null
    })) };
    await store.record('local', { providers: [first] });
    await store.record('local', { providers: [missing] });
    assert.equal((await store.query('local', first)).windows[0].distribution.buckets.at(-1).uncertain, true,
      'a known missing observation is visible before the next valid reading');
    await store.record('local', { providers: [{ ...missing, updatedAt: new Date(at(2, 10, 3)).toISOString() }] });
    await store.record('local', { providers: [reading(4, 22)] });
    assert.deepEqual((await store.query('local', first)).windows[0].points.map(p => p.value), [20], 'older missing snapshots cannot roll back the observation fence');
    await store.close(); store = createLimitsHistoryStore(file, options);
    await store.record('local', { providers: [reading(10, 30)] });
    const recovered = (await store.query('local', reading(10, 30))).windows[0];
    assert.equal(recovered.distribution.buckets.at(-1).value, null);
    assert.equal(recovered.distribution.unallocated, 10);
    assert.equal(segments(recovered.points).length, 2);
    await store.record('local', { providers: [missing] });
    await store.record('local', { providers: [reading(15, 35)] });
    for (const grain of ['day', 'hour']) {
      const entry = (await store.query('local', reading(15, 35), { grain, day: dayKey(at(2, 12)) })).windows[0];
      const bucket = entry.distribution.buckets.find(b => grain === 'day' ? b.key === dayKey(at(2, 12)) : new Date(b.at).getHours() === 10);
      assert.equal(bucket.value, 5, 'a cached old missing snapshot cannot interrupt the recovered source');
      assert.equal(bucket.uncertain, true);
      assert.equal(entry.distribution.unallocated, 10);
      assert.equal(entry.distribution.resets, 0);
    }
  });
}

test('an omitted quota does not interrupt other windows still present in the same successful snapshot', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-partial-snapshot-'));
  const store = createLimitsHistoryStore(path.join(directory, 'history.sqlite'), { now: () => at(2, 12) });
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const first = provider(at(2, 10), 20);
  const session = { kind: 'session', usedPercent: 40, windowMinutes: 300, resetsAt: new Date(at(2, 14)).toISOString() };
  await store.record('local', { providers: [{ ...first, windows: [...first.windows, session] }] });
  await store.record('local', { providers: [provider(at(2, 10, 5), 25)] });
  const returned = { ...provider(at(2, 10, 10), 30), windows: [...provider(at(2, 10, 10), 30).windows, { ...session, usedPercent: 50 }] };
  await store.record('local', { providers: [returned] });
  const [weekly, restored] = (await store.query('local', returned)).windows;
  assert.equal(weekly.distribution.buckets.at(-1).value, 10);
  assert.equal(weekly.distribution.buckets.at(-1).uncertain, false);
  assert.equal(restored.distribution.buckets.at(-1).value, null);
  assert.equal(restored.distribution.unallocated, 10);
  assert.equal(restored.distribution.buckets.at(-1).uncertain, true);
});

test('an inactive source missing its allowance cannot guard a healthy observer or block later consistent reports', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-foreign-missing-'));
  const file = path.join(directory, 'history.sqlite');
  const options = { now: () => at(2, 12) };
  let store = createLimitsHistoryStore(file, options);
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const reading = (minute, remaining, limit, source) => ({ ...fundedProvider(at(2, 10, minute), remaining, limit), sourceDeviceId: source });
  await store.record('local', { providers: [reading(0, 80, 100, 'a')] });
  await store.record('local', { providers: [reading(5, 75, null, 'b')] });
  await store.close(); store = createLimitsHistoryStore(file, options);
  await store.record('local', { providers: [reading(10, 70, 100, 'a')] });
  const latest = reading(15, 65, 100, 'b');
  await store.record('local', { providers: [latest] });
  for (const raw of [false, true]) {
    const selected = raw ? { ...latest, windows: latest.windows.map(w => ({ ...w, showMeter: false })) } : latest;
    const entry = (await store.query('local', selected)).windows[0];
    assert.deepEqual(entry.points.map(p => p.value), raw ? [80, 70, 65] : [20, 30, 35]);
    assert.equal(entry.distribution.buckets.at(-1).value, 15);
    assert.equal(entry.distribution.buckets.at(-1).uncertain, false);
    assert.equal(entry.distribution.unallocated, 0);
  }
});

test('missing allowance from a replacement source still marks a gap when the previous observer expired', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-expired-observer-'));
  const store = createLimitsHistoryStore(path.join(directory, 'history.sqlite'), { now: () => at(2, 12) });
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const reading = (minute, remaining, limit, source) => ({ ...fundedProvider(at(2, 10, minute), remaining, limit), sourceDeviceId: source });
  for (const row of [reading(0, 80, 100, 'a'), reading(30, 70, null, 'b'), reading(35, 60, 100, 'b')]) await store.record('local', { providers: [row] });
  const entry = (await store.query('local', reading(35, 60, 100, 'b'))).windows[0];
  assert.equal(entry.distribution.buckets.at(-1).value, 20);
  assert.equal(entry.distribution.buckets.at(-1).uncertain, true);
});

for (const identified of [false, true]) test(`Claude CLI history scopes only the unidentified fallback to its device (identified: ${identified})`, async t => {
  const { mapClaudeCliUsageToProvider } = require('../../src/shared/providers/claude/limits');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-cli-identity-'));
  const store = createLimitsHistoryStore(path.join(directory, 'history.sqlite'), { now: () => at(2, 12) });
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const rows = [20, 50].map((used, index) => ({ ...mapClaudeCliUsageToProvider(`Current session\n${used}% used`, {
    now: new Date(at(2, 10, index * 5)), updatedAt: new Date(at(2, 10, index * 5)).toISOString()
  }), ...(identified ? { accountKey: 'verified-oauth-account-key' } : {}), sourceDeviceId: index ? 'b' : 'a' }));
  assert.equal(rows[0].accountEmail, '', 'a verified UUID may have no email');
  assert.equal(historyAccountKey(rows[0]) === historyAccountKey(rows[1]), identified);
  const context = {};
  vmForIdentity(context);
  for (const row of rows) assert.equal(context.TokenMonitorLimitsHistoryIdentity.historyRowKey(row), historyRowKey(row), 'main and browser agree on identity');
  for (const row of rows) await store.record('local', { providers: [row] });
  for (const [index, row] of rows.entries()) {
    const entry = (await store.query('local', row)).windows[0];
    assert.deepEqual(entry.points.map(p => p.value), identified ? [20, 50] : [index ? 50 : 20]);
    assert.equal(entry.distribution.buckets.at(-1).value, identified ? 30 : null);
    assert.equal(entry.distribution.buckets.at(-1).uncertain, false);
  }
});

function vmForIdentity(context) {
  require('node:vm').runInNewContext(fs.readFileSync(path.join(__dirname, '../../src/electron/limits/historyIdentity.js'), 'utf8'), context);
}

for (const snapshotAt of [at(2, 13), at(2, 12) - 731 * 86400_000]) {
  test(`out-of-horizon successful snapshots cannot interrupt current history (${snapshotAt})`, t => {
    const f = databaseFixture(t);
    f.record([action(at(2, 10), 20)]);
    f.record([{ account: accountA, snapshotAt, windows: [] }]);
    f.record([action(at(2, 10, 10), 30)]);
    const entry = f.query().windows[0];
    assert.equal(entry.distribution.buckets.at(-1).value, 10);
    assert.equal(entry.distribution.buckets.at(-1).uncertain, false);
    assert.equal(segments(entry.points).length, 1);
  });
}

for (const change of ['metadata only', 'reset', 'refill']) {
  test(`a foreign raw reading missing allowance ${change === 'metadata only' ? 'preserves healthy continuity' : change === 'refill' ? 'is stale while the series is current' : 'with a later deadline starts a new window'}`, t => {
    const f = databaseFixture(t);
    const raw = (minute, value, source, basis = null, reset = at(8, 0)) => {
      const entry = action(at(2, 10, minute), value, { source, reset });
      Object.assign(entry.windows[0].point, { unit: 'USD', balance: true, ...(basis ? { basis } : {}) });
      return entry;
    };
    f.record([raw(0, 80, 'a', '100')]);
    f.record([raw(change === 'metadata only' ? 0 : 5, change === 'refill' ? 90 : 80, 'b', null,
      change === 'reset' ? at(9, 0) : at(8, 0))]);
    f.record([raw(10, 70, 'a', '100')]);
    f.record([raw(15, 65, 'b', '100', change === 'reset' ? at(9, 0) : at(8, 0))]);
    const entry = f.query().windows[0];
    // The earlier deadline is stale once another observer reported a later one.
    assert.deepEqual(entry.points.map(p => p.value), change === 'reset' ? [80, 80, 65] : [80, 70, 65]);
    assert.equal(entry.distribution.buckets.at(-1).uncertain, change === 'reset');
  });
}

for (const missing of ['empty snapshot', 'unreadable window', 'failure']) {
  test(`a replacement observer's ${missing} interrupts an earlier allowance-only gap across restart`, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-replacement-gap-'));
    const file = path.join(directory, 'history.sqlite');
    const options = { now: () => at(2, 12) };
    let store = createLimitsHistoryStore(file, options);
    t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
    const reading = (minute, remaining, limit, source) => ({ ...normalizeLimitProvider(fundedProvider(at(2, 10, minute), remaining, limit)), sourceDeviceId: source });
    await store.record('local', { providers: [reading(0, 80, 100, 'a')] });
    await store.record('local', { providers: [reading(30, 70, null, 'b')] });
    await store.close(); store = createLimitsHistoryStore(file, options);
    const absent = reading(35, null, null, 'b');
    if (missing === 'empty snapshot') absent.windows = [];
    if (missing === 'failure') absent.status = 'error';
    await store.record('local', { providers: [absent] });
    const recovered = reading(40, 60, 100, 'b');
    await store.record('local', { providers: [recovered] });
    const entry = (await store.query('local', recovered)).windows[0];
    assert.equal(entry.distribution.buckets.at(-1).value, null, 'a missing observation cannot qualify as allowance-only');
    assert.equal(entry.distribution.unallocated, 20);
    assert.equal(entry.distribution.resets, 0);
    assert.equal(segments(entry.points).length, 2);
    await store.record('local', { providers: [reading(45, 50, 100, 'b')] });
    assert.equal((await store.query('local', recovered)).windows[0].distribution.buckets.at(-1).value, 10);
  });
}

for (const flat of [false, true]) for (const switched of [false, true]) {
  test(`compatible same-bucket endpoints count their net change across a sampling gap (flat: ${flat}, switched: ${switched})`, t => {
    const f = databaseFixture(t);
    const value = n => flat ? 0 : n;
    f.record([action(at(2, 10), value(20), { source: 'a' }), action(at(2, 10, 5), value(22), { source: 'a' })]);
    f.reopen();
    const source = switched ? 'b' : 'a';
    f.record([action(at(2, 10, 50), value(25), { source }), action(at(2, 10, 55), value(27), { source })]);
    f.reopen();
    for (const grain of ['day', 'hour']) {
      const entry = f.query({ grain, day: dayKey(f.clock) }).windows[0];
      assert.equal(segments(entry.points).length, 1, 'elapsed time or a compatible observer handoff alone cannot cut the visible line');
      const bucket = entry.distribution.buckets.find(b => grain === 'day' ? b.key === dayKey(f.clock) : new Date(b.at).getHours() === 10);
      assert.equal(bucket.value, flat ? 0 : 7, 'same-bucket compatible endpoints establish the net change');
      assert.equal(bucket.uncertain, true);
      assert.equal(entry.distribution.unallocated, 0, 'the same-bucket gap delta is attributed');
      assert.equal(entry.distribution.resets, 0);
    }
  });
}

test('connecting observed trend endpoints does not extrapolate before or after them', () => {
  const points = [point(at(2, 10), 20), { ...point(at(2, 10, 45), 25), uncertainBefore: true }];
  assert.deepEqual(segments(points), [points]);
  assert.equal(segments(points)[0][0].at, at(2, 10));
  assert.equal(segments(points)[0].at(-1).at, at(2, 10, 45));
  const result = distribution(points, { now: at(2, 12) });
  assert.equal(result.buckets.at(-1).value, 5);
  assert.equal(result.unallocated, 0);
});

for (const unit of ['percent', 'balance', 'spend']) {
  test(`every provider attributes compatible same-day ${unit} changes after a failed refresh`, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-recovered-curve-'));
    const file = path.join(directory, 'history.sqlite');
    const options = { now: () => at(2, 12) };
    let store = createLimitsHistoryStore(file, options);
    t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
    const reading = (id, minute, value, source) => {
      const used = id === 'codex' ? 100 : value;
      let row = unit === 'percent' ? { ...provider(at(2, 10, minute), used), provider: id }
        : unit === 'balance' ? fundedProvider(at(2, 10, minute), 100 - used, 100, id)
          : { ...provider(at(2, 10, minute), used), provider: id,
            windows: [{ kind: 'billing', metric: 'spend', used, currency: 'CNY', showMeter: false }] };
      if (unit === 'balance') row.windows[0].showMeter = false;
      return { ...normalizeLimitProvider(row), sourceDeviceId: source };
    };
    for (const [minute, used] of [[0, 20], [5, 22]]) {
      await store.record('local', { providers: LIMIT_PROVIDER_IDS.map(id => reading(id, minute, used, 'a')) });
    }
    await store.record('local', { providers: LIMIT_PROVIDER_IDS.map(id => ({ ...reading(id, 10, 22, 'a'), status: 'error', windows: [] })) });
    await store.close(); store = createLimitsHistoryStore(file, options);
    const returned = LIMIT_PROVIDER_IDS.map(id => reading(id, 15, 25, 'b'));
    await store.record('local', { providers: returned });
    for (const row of returned) {
      const entry = (await store.query('local', row)).windows[0];
      assert.equal(segments(entry.points).length, 1, row.provider);
      assert.equal(entry.distribution.buckets.at(-1).value, row.provider === 'codex' ? 0 : 5, row.provider);
      assert.equal(entry.distribution.unallocated, 0, row.provider);
      assert.equal(entry.distribution.buckets.at(-1).uncertain, true, row.provider);
    }
  });
}

for (const jitter of [-1001, -1000, 1000, 1001]) {
  test(`trend and accounting share the reset timestamp tolerance for ${jitter} milliseconds`, () => {
    const points = [point(at(2, 10), 100, at(8, 0)), point(at(2, 10, 5), 100, at(8, 0) + jitter)];
    assert.equal(segments(points).length, Math.abs(jitter) <= 1000 ? 1 : 2);
    assert.equal(require('../../src/electron/renderer/limits/historyModel').sameCycle(...points), Math.abs(jitter) <= 1000, 'accounting shares the same rounding boundary');
  });
}

test('trend deadline rounding never joins a crossed reset or an unknown deadline', () => {
  const previous = point(at(2, 10), 20, at(2, 10, 5));
  assert.equal(segments([previous, point(at(2, 10, 5), 20, at(2, 10, 5) + 1000)]).length, 2);
  assert.equal(segments([previous, point(at(2, 10, 1), 20, null)]).length, 2);
  assert.equal(segments([point(at(2, 10), 20, at(2, 10, 5) + 1000), point(at(2, 10, 5), 20, at(2, 10, 5))]).length, 2);
});


test('a superseded quota refresh keeps the visible history card and its frame until the next valid payload', async t => {
  const f = previewFixture(t);
  await f.open('a', true);
  const payload = f.lastPayload;
  const bounds = f.window.getBounds();
  f.pending = Promise.resolve(undefined);
  await f.controller.refresh();
  assert.equal(f.shown(), true);
  assert.equal(f.lastPayload, payload);
  assert.deepEqual(f.window.getBounds(), bounds);
  f.pending = Promise.resolve({ source: 'a', updatedAt: 'new' });
  await f.controller.refresh();
  assert.equal(f.lastPayload.updatedAt, 'new');
  f.pending = Promise.resolve(null);
  await f.controller.refresh();
  assert.equal(f.shown(), false, 'a genuinely removed account still closes its history');
});

for (const failed of [false, true]) test(`same-day compatible net changes belong to today despite a sampling interruption (failed: ${failed})`, t => {
  const f = databaseFixture(t);
  f.record([action(at(2, 10), 20), action(at(2, 10, 5), 29)]);
  if (failed) {
    f.record([{ account: accountA, source: '', failed: true }]);
    assert.equal(f.sql('SELECT break_after FROM runs ORDER BY until DESC LIMIT 1')[0].break_after, 1, 'the failed refresh interrupts the recorded stream');
  }
  f.record([action(at(2, 10, 50), 30)]);
  f.reopen();
  const entry = f.query().windows[0];
  assert.equal(entry.distribution.buckets.at(-1).value, 10);
  assert.equal(entry.distribution.unallocated, 0);
  assert.equal(entry.distribution.buckets.at(-1).uncertain, true);
  assert.equal(segments(entry.points).length, 1);
});

test('same-day net changes stay in the stored daily summary after detailed retention expires', t => {
  const f = databaseFixture(t);
  f.record([action(at(2, 10), 20), action(at(2, 10, 5), 29), action(at(2, 10, 50), 30)]);
  const originalDay = dayKey(f.clock);
  assert.equal(f.sql('SELECT value, unallocated FROM daily').at(-1).value, 10);
  f.clock += 181 * 86400_000;
  f.reopen();
  const result = f.query({ grain: 'day', day: originalDay }).windows[0];
  assert.equal(result.summaryOnly, true);
  assert.equal(result.distribution.buckets.at(-1).value, 10);
  assert.equal(result.distribution.unallocated, 0);
});

for (const drift of [-1000, 1000]) for (const source of ['a', 'b']) test(`reset rounding retains daily/hourly consumption (drift: ${drift}, source: ${source})`, t => {
  const f = databaseFixture(t);
  const reset = at(8, 10);
  f.record([action(at(2, 10), 20, { source: 'a', reset }), action(at(2, 10, 5), 21, { source, reset: reset + drift })]);
  f.reopen();
  for (const grain of ['day', 'hour']) {
    const result = f.query({ grain, day: dayKey(f.clock) }).windows[0].distribution;
    const bucket = grain === 'day' ? result.buckets.at(-1) : result.buckets.find(b => new Date(b.at).getHours() === 10);
    assert.equal(bucket.value, 1);
    assert.equal(result.unallocated, 0);
    assert.equal(result.resets, 0);
  }
});

for (const drift of [-1000, 1000]) test(`rounding cannot count through either crossed reset deadline (drift: ${drift})`, t => {
  const f = databaseFixture(t);
  const first = at(2, 10), second = at(2, 10, 5);
  const reset = second + (drift < 0 ? 1000 : 0);
  f.record([action(first, 20, { reset }), action(second, 21, { reset: reset + drift })]);
  assert.equal(f.query().windows[0].distribution.buckets.at(-1).value, null);
  assert.equal(f.query().windows[0].distribution.resets, 1);
});

test('daily summaries keep the collection date when the device changes timezone', t => {
  const previousTimezone = process.env.TZ;
  try {
    process.env.TZ = 'Asia/Hong_Kong';
    const start = Date.parse('2026-11-02T00:10:00+08:00');
    const f = databaseFixture(t, start + 3600_000);
    f.record([action(start, 20), action(start + 300000, 25)]);
    process.env.TZ = 'America/Los_Angeles';
    f.reopen();
    f.clock = Date.parse('2026-11-02T12:00:00-08:00');
    const result = f.query({ grain: 'day', day: '2026-11-02' }).windows[0].distribution;
    assert.equal(result.buckets.find(b => b.key === '2026-11-02').value, 5);
    assert.equal(result.buckets.find(b => b.key === '2026-11-01').value, null);
  } finally {
    if (previousTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimezone;
  }
});

test('verified quota history survives backend changes while unverified identities remain scoped', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-modes-'));
  const store = createLimitsHistoryStore(path.join(directory, 'history.sqlite'), { now: () => at(2, 12) });
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  for (const [index, scope] of ['local', 'hub-a', 'hub-b', 'icloud'].entries()) {
    await store.record(scope, { providers: [provider(at(2, 10, index * 5), 20 + index)] });
  }
  for (const scope of ['local', 'hub-a', 'hub-b', 'icloud']) {
    const result = await store.query(scope, provider(at(2, 10, 15), 23));
    assert.deepEqual(result.windows[0].points.map(p => p.value), [20, 21, 22, 23]);
    assert.equal(result.windows[0].distribution.buckets.at(-1).value, 3);
  }
  const anonymous = { ...provider(at(2, 11)), accountKey: null };
  await store.record('local', { providers: [anonymous] });
  assert.equal((await store.query('hub-a', anonymous)).windows[0].points.length, 0);
  for (const change of [{ accountKey: 'different' }, { workspaceKind: 'team' }, { region: 'other' }]) {
    assert.equal((await store.query('local', { ...provider(at(2, 11)), ...change })).windows[0].points.length, 0);
  }
});

test('legacy backend histories are adopted once, preserving compressed coverage and conflicting originals', async t => {
  const { createHash } = require('node:crypto');
  const { limitWindowKey } = require('../../src/shared/limits/usageItems');
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-adoption-'));
  const file = path.join(directory, 'history.sqlite');
  const row = provider(at(2, 11), 25);
  const legacyId = scope => hash([scope, historyAccountKey(row), limitWindowKey(row.windows[0]), 'pp']);
  const db = createHistoryDatabase(file);
  for (const [scope, time, value] of [['hub-a', at(2, 10), 20], ['hub-a', at(2, 10, 5), 20],
    ['local', at(2, 10, 10), 25]]) {
    db.record([{ account: hash([scope, historyAccountKey(row)]), source: 'device',
      windows: [{ id: legacyId(scope), point: point(time, value, at(8, 0)) }] }], at(2, 12));
  }
  db.close();
  const options = { now: () => at(2, 12), legacyScopes: () => ['hub-a', 'local'] };
  let store = createLimitsHistoryStore(file, options);
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const result = await store.query('local', row);
  assert.deepEqual(result.windows[0].points.map(p => [p.at, p.value]), [[at(2, 10), 20], [at(2, 10, 5), 20], [at(2, 10, 10), 25]]);
  assert.equal(result.windows[0].distribution.buckets.at(-1).value, 5);
  assert.equal(result.windows[0].distribution.buckets.at(-1).observations, 3);
  await store.record('hub-b', { providers: [row] });
  await store.close();
  store = createLimitsHistoryStore(file, options);
  assert.deepEqual((await store.query('hub-b', row)).windows[0].points.map(p => p.value), [20, 20, 25, 25]);
  const inspect = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(inspect.prepare('SELECT COUNT(*) AS n FROM history_adoptions').get().n, 2);
    assert.equal(inspect.prepare('SELECT COUNT(*) AS n FROM streams WHERE id IN (?, ?)').get(legacyId('local'), legacyId('hub-a')).n, 2);
    assert.equal(inspect.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally { inspect.close(); }
});

for (const conflicting of [false, true]) {
  test(`adoption reconciles overlapping backend snapshots without double counting (disagreeing: ${conflicting})`, async t => {
    const { createHash } = require('node:crypto');
    const { limitWindowKey } = require('../../src/shared/limits/usageItems');
    const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-overlap-'));
    const file = path.join(directory, 'history.sqlite');
    const row = provider(at(2, 10, 5), 22);
    const db = createHistoryDatabase(file);
    for (const scope of ['local', 'hub-a']) {
      for (const [time, value] of [[at(2, 10), 20], [at(2, 10, 5), scope === 'hub-a' && conflicting ? 90 : 22]]) {
        db.record([{ account: hash([scope, historyAccountKey(row)]), source: 'same-device', windows: [{
          id: hash([scope, historyAccountKey(row), limitWindowKey(row.windows[0]), 'pp']),
          point: point(time, value, at(8, 0)) }] }], at(2, 12));
      }
    }
    db.close();
    const store = createLimitsHistoryStore(file, { now: () => at(2, 12), legacyScopes: () => ['local', 'hub-a'] });
    t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
    const result = await store.query('local', row);
    // A different reading at the same observation time adds nothing.
    assert.equal(result.windows[0].distribution.buckets.at(-1).value, 2);
    assert.deepEqual(result.windows[0].points.map(p => p.value), [20, 22]);
    assert.deepEqual(await store.query('hub-a', row), result, 'adoption is idempotent');
  });
}

test('adoption rolls back the projection and marker together when persistence fails', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-rollback-'));
  const file = path.join(directory, 'history.sqlite');
  const db = createHistoryDatabase(file);
  const inspect = new DatabaseSync(file);
  t.after(() => { inspect.close(); db.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  for (let time = at(2, 8); time <= at(2, 11); time += 300_000) db.record([action(time, 20)], at(2, 12));
  const query = id => db.query([{ id, key: 'weekly', window: { kind: 'weekly' } }], { grain: 'hour', day: dayKey(at(2, 12)) }, at(2, 12));
  const before = query(streamA).windows;
  inspect.exec("CREATE TRIGGER reject_adoption BEFORE INSERT ON history_adoptions BEGIN SELECT RAISE(ABORT, 'test failure'); END");
  const mapping = [{ id: streamB, account: accountA, legacy: [streamA] }];
  assert.throws(() => db.adopt(mapping, at(2, 12)), /test failure/);
  assert.equal(inspect.prepare('SELECT COUNT(*) AS n FROM streams WHERE id = ?').get(streamB).n, 0);
  assert.equal(inspect.prepare('SELECT COUNT(*) AS n FROM history_adoptions').get().n, 0);
  assert.equal(inspect.prepare('SELECT SUM(samples) AS n FROM coverage').get().n, 37);
  inspect.exec('DROP TRIGGER reject_adoption');
  db.adopt(mapping, at(2, 12));
  assert.equal(inspect.prepare('SELECT SUM(c.samples) AS n FROM coverage c JOIN runs r ON r.id = c.run WHERE r.stream = ?').get(streamB).n, 37);
  assert.equal(inspect.prepare('SELECT observations FROM daily WHERE stream = ?').get(streamB).observations, 37);
  assert.deepEqual(query(streamB).windows, before, 'compressed hourly coverage survives adoption exactly');
});

const adoptedStream = 'e'.repeat(64);
function adoptionDatabase(t) {
  const db = createHistoryDatabase(':memory:');
  t.after(() => db.close());
  return db;
}
function adoptedDistribution(db, grain = 'day') {
  return db.query([{ id: adoptedStream, key: 'weekly', window: { kind: 'weekly' } }],
    { grain, day: dayKey(at(2, 12)) }, at(2, 12)).windows[0].distribution;
}

test('adoption keeps a failure from a pending interruption', t => {
  const db = adoptionDatabase(t);
  const reset = at(8, 0);
  db.record([action(at(2, 10), 50, { source: 'a', reset })], at(2, 10));
  db.record([{ account: accountB, source: 'live', failed: true, legacy: { account: accountA, source: 'a' } }], at(2, 10, 5));
  db.adopt([{ id: adoptedStream, account: accountA, legacy: [streamA], sources: [{ id: streamA, before: 'a', after: 'a' }] }], at(2, 10, 5));
  db.record([action(at(2, 10, 6), 2, { id: adoptedStream, source: 'b', reset }), action(at(2, 10, 11), 3, { id: adoptedStream, source: 'b', reset })], at(2, 12));
  const entry = db.query([{ id: adoptedStream, key: 'weekly', window: { kind: 'weekly' } }], { grain: 'day', day: dayKey(at(2, 12)) }, at(2, 12)).windows[0];
  assert.deepEqual(entry.points.map(p => p.value), [50, 2, 3]);
  assert.equal(entry.distribution.buckets.at(-1).value, 1);
});

test('a matching reading inside the accepted compressed interval cannot take it over during adoption', t => {
  const migrated = adoptionDatabase(t);
  const actions = [];
  for (let minute = 0; minute <= 30; minute += 5) actions.push(action(at(2, 10, minute), 20, { source: 'a' }));
  actions.push(action(at(2, 10, 35), 21, { source: 'a' }));
  actions.push(action(at(2, 10, 5), 20, { id: streamB, source: 'b' }), action(at(2, 10, 10), 22, { id: streamB, source: 'b' }));
  migrated.record(actions, at(2, 12));
  migrated.adopt([{ id: adoptedStream, account: accountA, legacy: [streamA, streamB],
    sources: [{ id: streamA, before: 'a', after: 'a' }, { id: streamB, before: 'b', after: 'b' }] }], at(2, 12));
  const result = adoptedDistribution(migrated);
  assert.equal(result.buckets.at(-1).value, 1);
  assert.equal(result.unallocated, 0);
});

test('adoption applies a saved failure only after replay, like live recording', t => {
  const reset = at(8, 0);
  const sequence = (b = streamA) => [action(at(2, 10), 50, { source: 'a', reset }), action(at(2, 10, 5), 50, { source: 'a', reset }),
    action(at(2, 10, 10), 2, { id: b, source: 'b', reset }), action(at(2, 10, 15), 40, { id: b, source: 'b', reset })];
  const reference = adoptionDatabase(t), migrated = adoptionDatabase(t);
  reference.record(sequence(), at(2, 12));
  migrated.record(sequence(streamB), at(2, 12));
  migrated.record([{ account: accountA, source: 'a', failed: true }], at(2, 12));
  migrated.adopt([{ id: adoptedStream, account: accountA, legacy: [streamA, streamB],
    sources: [{ id: streamA, before: 'a', after: 'a' }, { id: streamB, before: 'b', after: 'b' }] }], at(2, 12));
  const live = reference.query([{ id: streamA, key: 'weekly', window: { kind: 'weekly' } }], { grain: 'day', day: dayKey(at(2, 12)) }, at(2, 12)).windows[0].distribution;
  const adopted = adoptedDistribution(migrated);
  assert.deepEqual([adopted.buckets.at(-1).value, adopted.unallocated], [live.buckets.at(-1).value, live.unallocated]);
  assert.equal(adopted.buckets.at(-1).value, 0);
});

test('adoption detects disagreements inside overlapping compressed coverage before counting consumption', t => {
  const reference = adoptionDatabase(t), migrated = adoptionDatabase(t);
  for (const [minute, local, hub] of [[0, 20, 20], [5, 20, 25], [10, 20, 25]]) {
    reference.record([action(at(2, 10, minute), local, { id: adoptedStream, source: 'local' }),
      action(at(2, 10, minute), hub, { id: adoptedStream, source: 'hub' })], at(2, 12));
    migrated.record([action(at(2, 10, minute), local, { source: 'local' }),
      action(at(2, 10, minute), hub, { id: streamB, source: 'hub' })], at(2, 12));
  }
  migrated.adopt([{ id: adoptedStream, account: accountA, legacy: [streamA, streamB],
    sources: [{ id: streamA, before: 'local', after: 'local' }, { id: streamB, before: 'hub', after: 'hub' }] }], at(2, 12));
  for (const grain of ['day', 'hour']) {
    const expected = adoptedDistribution(reference, grain), actual = adoptedDistribution(migrated, grain);
    assert.deepEqual(actual.buckets.map(b => b.value), expected.buckets.map(b => b.value));
    assert.equal(actual.unallocated, expected.unallocated);
    assert.equal(actual.resets, expected.resets);
  }
});

test('adoption preserves ordinary failed-refresh recovery without manufacturing confirmed uncertainty', t => {
  const reference = adoptionDatabase(t), migrated = adoptionDatabase(t);
  for (const [db, id] of [[reference, adoptedStream], [migrated, streamA]]) {
    db.record([action(at(2, 10), 20, { id, source: 'local' }), { account: accountA, source: 'local', failed: true }], at(2, 12));
  }
  migrated.adopt([{ id: adoptedStream, account: accountA, legacy: [streamA],
    sources: [{ id: streamA, before: 'local', after: 'local' }] }], at(2, 12));
  for (const db of [reference, migrated]) db.record([action(at(2, 10, 5), 25, { id: adoptedStream, source: 'local' })], at(2, 12));
  for (const grain of ['day', 'hour']) assert.deepEqual(adoptedDistribution(migrated, grain), adoptedDistribution(reference, grain));
});

test('adoption preserves origin watermarks after a confirmed empty snapshot', t => {
  const db = adoptionDatabase(t);
  db.record([action(at(2, 9, 50), 20, { source: 'local' }), action(at(2, 10), 20, { id: adoptedStream, source: 'local' }),
    { account: accountA, source: 'local', snapshotAt: at(2, 10, 10), windows: [] }], at(2, 12));
  db.adopt([{ id: adoptedStream, account: accountA, legacy: [streamA],
    sources: [{ id: streamA, before: 'local', after: 'local' }] }], at(2, 12));
  const before = adoptedDistribution(db);
  db.record([action(at(2, 10, 5), 25, { id: adoptedStream, source: 'local' })], at(2, 12));
  assert.deepEqual(adoptedDistribution(db), before, 'cached numeric readings older than the empty snapshot stay rejected');
});

for (const [readopt, competing] of [[false, false], [true, false], [true, true]]) test(`adoption retains historical conflict without poisoning consumption after owner recovery (readopt: ${readopt}, competing: ${competing})`, t => {
  const reference = adoptionDatabase(t), migrated = adoptionDatabase(t);
  for (const minute of [0, 5, 10]) {
    const local = action(at(2, 10, minute), 20, { id: adoptedStream, source: 'local' });
    const hub = minute < 10 ? action(at(2, 10, minute), minute ? 25 : 20, { id: adoptedStream, source: 'hub' }) : null;
    reference.record([local, ...(hub ? [hub] : [])], at(2, 12));
    migrated.record([{ ...local, windows: local.windows.map(w => ({ ...w, id: streamA })) },
      ...(hub ? [{ ...hub, windows: hub.windows.map(w => ({ ...w, id: streamB })) }] : [])], at(2, 12));
  }
  migrated.adopt([{ id: adoptedStream, account: accountA, legacy: [streamA, streamB],
    sources: [{ id: streamA, before: 'local', after: 'local' }, { id: streamB, before: 'hub', after: 'hub' }] }], at(2, 12));
  if (readopt) {
    const discovered = 'f'.repeat(64);
    reference.record([action(at(2, 10), 20, { id: adoptedStream, source: 'hub-b' })], at(2, 12));
    migrated.record([action(at(2, 10), 20, { id: discovered, source: 'hub-b' })], at(2, 12));
    migrated.adopt([{ id: adoptedStream, account: accountA, legacy: [discovered],
      sources: [{ id: discovered, before: 'hub-b', after: 'hub-b' }] }], at(2, 12));
  }
  if (competing) for (const db of [reference, migrated]) db.record([action(at(2, 10, 11), 22, { id: adoptedStream, source: 'other' })], at(2, 12));
  for (const db of [reference, migrated]) db.record([action(at(2, 10, 15), 25, { id: adoptedStream, source: 'local' })], at(2, 12));
  for (const grain of ['day', 'hour']) {
    const expected = adoptedDistribution(reference, grain), actual = adoptedDistribution(migrated, grain);
    assert.deepEqual(actual.buckets.map(b => [b.value, b.uncertain]), expected.buckets.map(b => [b.value, b.uncertain]));
    assert.equal(actual.unallocated, expected.unallocated);
  }
});

for (const lastMinute of [10, 70]) test(`adoption preserves a recovered source across a multi-device flat run (last minute: ${lastMinute})`, t => {
  const reference = adoptionDatabase(t), migrated = adoptionDatabase(t);
  for (const [db, id] of [[reference, adoptedStream], [migrated, streamA]]) {
    db.record([action(at(2, 10), 20, { id, source: 'a' }), { account: accountA, source: 'a', failed: true },
      action(at(2, 10, 5), 21, { id, source: 'a' })], at(2, 12));
    for (let minute = 10; minute <= lastMinute; minute += 5) db.record([action(at(2, 10, minute), 21, { id, source: 'b' })], at(2, 12));
    db.record([action(at(2, 10, lastMinute + 5), 22, { id, source: 'a' })], at(2, 12));
  }
  migrated.adopt([{ id: adoptedStream, account: accountA, legacy: [streamA],
    sources: [{ id: streamA, before: 'a', after: 'a' }, { id: streamA, before: 'b', after: 'b' }] }], at(2, 12));
  for (const grain of ['day', 'hour']) {
    const expected = adoptedDistribution(reference, grain), actual = adoptedDistribution(migrated, grain);
    assert.deepEqual(actual.buckets.map(b => b.value), expected.buckets.map(b => b.value));
    assert.equal(actual.unallocated, expected.unallocated);
  }
  const windows = migrated.query([{ id: adoptedStream, key: 'weekly', window: { kind: 'weekly' } }],
    { grain: 'day', day: dayKey(at(2, 12)) }, at(2, 12)).windows;
  assert.equal(windows[0].points.at(-1).value, 22);
});

test('organization-only Claude CLI identities remain separate across backend modes', async t => {
  const { mapClaudeCliUsageToProvider } = require('../../src/shared/providers/claude/limits');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-organization-'));
  const store = createLimitsHistoryStore(path.join(directory, 'history.sqlite'), { now: () => at(2, 12) });
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const row = mapClaudeCliUsageToProvider('Organization: Shared display name\nCurrent session\n20% used', {
    now: new Date(at(2, 10)), updatedAt: new Date(at(2, 10)).toISOString()
  });
  assert.ok(row.accountName);
  assert.equal(row.accountEmail, '');
  await store.record('local', { providers: [row] });
  assert.equal((await store.query('local', row)).windows[0].points.length, 1);
  assert.equal((await store.query('hub-a', row)).windows[0].points.length, 0);
});

test('verified OAuth identity remains shared when Claude falls back to CLI without email', async t => {
  const { fetchClaudeLimits } = require('../../src/shared/providers/claude/limits');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-verified-cli-'));
  const store = createLimitsHistoryStore(path.join(directory, 'history.sqlite'), { now: () => at(2, 12) });
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  let fallback = false;
  const deps = { platform: 'linux', env: { CLAUDE_CODE_OAUTH_TOKEN: 'synthetic-history-token' }, providerRuntimeState: new Map(),
    now: () => at(2, 10, fallback ? 5 : 0), isClaudeCliAuthenticated: async () => true,
    runClaudeUsageCli: async () => 'Current session\n25% used',
    fetch: async url => fallback ? { ok: false, status: 503 } : { ok: true, json: async () => url.includes('/profile')
      ? { account: { uuid: 'verified-account', display_name: 'Verified name' }, organization: { uuid: 'verified-org' } }
      : { five_hour: { utilization: 20 } } }
  };
  const oauth = await fetchClaudeLimits({}, deps);
  fallback = true;
  const cli = await fetchClaudeLimits({}, deps);
  assert.equal(cli.source, 'cli');
  assert.equal(cli.accountKey, oauth.accountKey);
  assert.equal(cli.accountName, 'Verified name');
  assert.equal(cli.accountEmail, '');
  await store.record('local', { providers: [oauth] });
  await store.record('hub-a', { providers: [cli] });
  for (const scope of ['local', 'hub-a']) {
    assert.deepEqual((await store.query(scope, cli)).windows[0].points.map(p => p.value), [20, 25]);
  }
});

for (const crossDay of [false, true]) test(`recovered compressed conflicts retain uncertainty across buckets (cross day: ${crossDay})`, () => {
  const { observationPoints, hourStart } = require('../../src/electron/renderer/limits/historyModel');
  const start = crossDay ? at(1, 23, 55) : at(2, 9, 55);
  const conflictAt = start + 70 * 60_000, recovery = conflictAt + 5 * 60_000;
  const points = observationPoints([{ ...point(recovery, 20), uncertainUntil: conflictAt, breakAfter: true,
    coverage: [[start, start, 1], [start + 300_000, start + 3600_000, 12], [start + 3900_000, recovery, 3]]
      .map(([at, until, samples]) => ({ at, until, samples, hour: hourStart(at), maxGap: 300_000 })) }]);
  const result = distribution(points, { grain: crossDay ? 'day' : 'hour', day: dayKey(recovery), now: recovery });
  for (const bucket of result.buckets) {
    const affected = bucket.at <= conflictAt && bucket.end > start;
    assert.equal(bucket.uncertain, affected, bucket.key);
  }
  assert.equal(result.unallocated, 0);
});

test('adoption retains daily uncertainty after a saved missing quota', t => {
  const db = adoptionDatabase(t);
  const clock = at(2, 12);
  db.record([action(at(2, 10), 20, { source: 'a' }), action(at(2, 10, 5), 25, { source: 'a' }),
    { account: accountA, source: 'a', snapshotAt: at(2, 10, 10), windows: [] }], clock);
  const view = id => db.query([{ id, key: 'weekly', window: { kind: 'weekly' } }], { grain: 'day', day: dayKey(clock) }, clock).windows[0].distribution;
  const before = view(streamA);
  assert.equal(before.buckets.at(-1).value, 5);
  assert.equal(before.buckets.at(-1).uncertain, true);
  db.adopt([{ id: adoptedStream, account: accountA, legacy: [streamA] }], clock);
  assert.deepEqual(view(adoptedStream).buckets.map(b => [b.key, b.value, b.uncertain]), before.buckets.map(b => [b.key, b.value, b.uncertain]));
});

for (const canonical of [false, true]) for (const timezone of ['America/Los_Angeles', 'Asia/Hong_Kong']) {
  test(`adoption preserves collection dates after moving to ${timezone} (canonical: ${canonical})`, t => {
    const previous = process.env.TZ;
    t.after(() => { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous; });
    process.env.TZ = 'UTC';
    const db = adoptionDatabase(t), clock = Date.UTC(2026, 10, 3, 12);
    const first = timezone === 'America/Los_Angeles' ? Date.UTC(2026, 10, 2, 0, 5) : Date.UTC(2026, 10, 2, 23, 5);
    for (const id of canonical ? [streamA, adoptedStream] : [streamA]) {
      db.record([action(first, 20, { id, source: id }), action(first + 300_000, 25, { id, source: id })], clock);
    }
    const read = id => db.query([{ id, key: 'weekly', window: { kind: 'weekly' } }], { grain: 'day', day: '2026-11-03' }, clock).windows[0].distribution;
    const before = read(streamA);
    assert.equal(before.buckets.find(b => b.key === '2026-11-02').value, 5);
    process.env.TZ = timezone;
    db.adopt([{ id: adoptedStream, account: accountA, legacy: [streamA] }], clock);
    assert.deepEqual(read(adoptedStream).buckets.map(b => [b.key, b.value]), before.buckets.map(b => [b.key, b.value]));
  });
}

test('adoption keeps collection dates when interruption created the daily row before its first reading', t => {
  const previous = process.env.TZ;
  t.after(() => { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous; });
  process.env.TZ = 'UTC';
  const db = adoptionDatabase(t), clock = Date.UTC(2026, 10, 3, 12);
  const first = Date.UTC(2026, 10, 1, 23, 55);
  db.record([action(first, 20, { source: 'a' }),
    { account: accountA, source: 'a', snapshotAt: first + 300_000, windows: [] },
    action(first + 600_000, 25, { source: 'a' }), action(first + 900_000, 30, { source: 'a' })], clock);
  const read = id => db.query([{ id, key: 'weekly', window: { kind: 'weekly' } }], { grain: 'day', day: '2026-11-03' }, clock).windows[0].distribution;
  const before = read(streamA);
  assert.equal(before.buckets.find(b => b.key === '2026-11-02').value, 5);
  process.env.TZ = 'America/Los_Angeles';
  db.adopt([{ id: adoptedStream, account: accountA, legacy: [streamA] }], clock);
  assert.deepEqual(read(adoptedStream).buckets.map(b => [b.key, b.value, b.uncertain]), before.buckets.map(b => [b.key, b.value, b.uncertain]));
});

for (const operation of ['record', 'query']) test(`a failed adoption does not block the live ${operation} path and retries safely`, t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-adoption-availability-'));
  const file = path.join(directory, 'history.sqlite'), errors = [];
  const db = createHistoryDatabase(file, { onError: error => errors.push(error) });
  const inspect = new DatabaseSync(file), clock = at(2, 12);
  t.after(() => { inspect.close(); db.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  db.record([action(at(2, 10), 20), action(at(2, 10), 30, { id: streamB, account: accountB })], clock);
  const mappings = [{ id: adoptedStream, account: accountA, legacy: [streamA] }];
  const windows = [{ id: streamB, key: 'weekly', window: { kind: 'weekly' } }];
  const range = { grain: 'day', day: dayKey(clock) };
  inspect.exec("CREATE TRIGGER reject_adoption BEFORE INSERT ON history_adoptions BEGIN SELECT RAISE(ABORT, 'adoption failure'); END");
  const result = operation === 'record'
    ? db.record([action(at(2, 10, 5), 35, { id: streamB, account: accountB })], clock, mappings)
    : db.query(windows, range, clock, mappings);
  assert.equal(result.persistent, false, 'the adoption failure remains visible');
  const live = db.query(windows, range, clock);
  assert.equal(live.windows[0].points.at(-1).value, operation === 'record' ? 35 : 30);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /adoption failure/);
  assert.equal(inspect.prepare('SELECT count(*) AS n FROM history_adoptions').get().n, 0);
  assert.equal(inspect.prepare('SELECT value FROM runs WHERE stream = ?').get(streamA).value, 20);
  inspect.exec('DROP TRIGGER reject_adoption');
  assert.equal(db.record([action(at(2, 10, 10), 40, { id: streamB, account: accountB })], clock, mappings).persistent, true);
  assert.equal(inspect.prepare('SELECT count(*) AS n FROM history_adoptions').get().n, 1);
  assert.equal(inspect.prepare('SELECT value FROM runs WHERE stream = ?').get(adoptedStream).value, 20);
});

test('a first raw-only snapshot adopts the legacy percent stream before marking its allowance gap', async t => {
  const { createHash } = require('node:crypto');
  const { limitWindowKey } = require('../../src/shared/limits/usageItems');
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-adopt-raw-first-'));
  const file = path.join(directory, 'history.sqlite');
  const row = (minute, remaining, limit) => ({ ...fundedProvider(at(2, 10, minute), remaining, limit), sourceDeviceId: 'a', source: 'api' });
  const original = row(0, 80, 100), window = original.windows[0];
  const legacy = reading => hash(['local', historyAccountKey(original), limitWindowKey(window), reading.unit, ...(reading.unit === 'pp' ? ['USD'] : [])]);
  const readings = historyReadings(window);
  const db = createHistoryDatabase(file);
  db.record([{ account: hash(['local', historyAccountKey(original)]), source: hash(['a', 'api', '']),
    windows: [readings.primary, readings.raw].map(reading => ({ id: legacy(reading),
      point: { at: at(2, 10), ...reading, reset: Date.parse(window.resetsAt), interval: 300_000 } })) }], at(2, 12));
  db.close();
  const options = { now: () => at(2, 12), legacyScopes: () => ['local'] };
  let store = createLimitsHistoryStore(file, options);
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  await store.record('local', { providers: [row(5, 77, null)] });
  await store.close();
  store = createLimitsHistoryStore(file, options);
  const restored = row(10, 75, 100);
  await store.record('local', { providers: [restored] });
  for (const grain of ['day', 'hour']) {
    const entry = (await store.query('local', restored, { grain, day: dayKey(at(2, 12)) })).windows[0];
    const bucket = grain === 'day' ? entry.distribution.buckets.at(-1)
      : entry.distribution.buckets.find(b => new Date(b.at).getHours() === 10);
    assert.equal(bucket.value, 5);
    assert.equal(bucket.uncertain, true);
    assert.equal(entry.distribution.unallocated, 0);
  }
});

for (const mode of ['empty', 'omitted', 'failed', 'inactive', 'empty-then-failed', 'failed-then-empty']) test(`lazy adoption retains the first ${mode} account snapshot`, async t => {
  const { createHash } = require('node:crypto');
  const { limitWindowKey } = require('../../src/shared/limits/usageItems');
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-adopt-account-snapshot-'));
  const file = path.join(directory, 'history.sqlite');
  const row = (minute, used) => ({ ...provider(at(2, 10, minute), used), sourceDeviceId: 'a', source: 'api' });
  const original = row(0, 20);
  const secondary = { kind: 'session', label: 'Session', usedPercent: 40, remainingPercent: 60, resetsAt: new Date(at(2, 15)).toISOString() };
  if (mode === 'omitted') original.windows.push(secondary);
  const db = createHistoryDatabase(file);
  db.record([{ account: hash(['local', historyAccountKey(original)]), source: hash(['a', 'api', '']),
    windows: original.windows.map(window => ({ id: hash(['local', historyAccountKey(original), limitWindowKey(window), 'pp']),
      point: { at: at(2, 10), ...historyReadings(window).primary, reset: Date.parse(window.resetsAt), interval: 300_000 } })) }], at(2, 12));
  db.close();
  const originals = () => {
    const inspect = new DatabaseSync(file);
    const oldStreams = 'SELECT id FROM streams WHERE account = ?';
    const oldRuns = `SELECT id FROM runs WHERE stream IN (${oldStreams})`;
    try {
      return [
        ['streams', `id IN (${oldStreams})`], ['runs', `stream IN (${oldStreams})`],
        ['coverage', `run IN (${oldRuns})`], ['daily', `stream IN (${oldStreams})`],
        ['history_origins', `stream IN (${oldStreams})`], ['history_run_sources', `run IN (${oldRuns})`]
      ].map(([table, where]) => inspect.prepare(`SELECT * FROM ${table} WHERE ${where} ORDER BY 1, 2`)
        .all(hash(['local', historyAccountKey(original)])));
    } finally { inspect.close(); }
  };
  const before = originals();
  let clock = at(2, 10, 5);
  const options = { now: () => clock, legacyScopes: () => ['local'] };
  let store = createLimitsHistoryStore(file, options);
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  await store.record('local', { providers: [{ ...row(5, 20), status: mode === 'failed' || mode === 'failed-then-empty' ? 'error' : 'ok',
    sourceDeviceId: mode === 'inactive' ? 'b' : 'a',
    windows: mode === 'omitted' ? [{ ...secondary, usedPercent: 41, remainingPercent: 59 }] : [] }] });
  if (mode.includes('-then-')) {
    clock = at(2, 10, 7);
    await store.record('local', { providers: [{ ...row(7, 20), status: mode === 'empty-then-failed' ? 'error' : 'ok', windows: [] }] });
  }
  assert.deepEqual(originals(), before, 'saving an interruption preserves original history rows');
  await store.close();
  store = createLimitsHistoryStore(file, options);
  clock = at(2, 12);
  const restored = row(10, 25);
  if (mode === 'omitted') restored.windows.push({ ...secondary, usedPercent: 42, remainingPercent: 58 });
  await store.record('local', { providers: [restored] });
  const history = await store.query('local', restored);
  const entry = history.windows.find(w => w.window.kind === 'weekly');
  const bucket = entry.distribution.buckets.at(-1), confirmed = mode === 'empty' || mode === 'omitted' || mode.includes('-then-');
  assert.equal(bucket.value, confirmed ? null : 5);
  assert.equal(bucket.uncertain, mode !== 'inactive');
  assert.equal(entry.distribution.unallocated, confirmed ? 5 : 0);
  assert.equal(segments(entry.points).length, confirmed ? 2 : 1);
  if (mode === 'omitted') {
    const other = history.windows.find(w => w.window.kind === 'session').distribution;
    assert.equal(other.buckets.at(-1).value, 2);
    assert.equal(other.buckets.at(-1).uncertain, false);
  }
});

test('a healthy replacement in the same batch is not interrupted by an inactive legacy observer', async t => {
  const { createHash } = require('node:crypto');
  const { limitWindowKey } = require('../../src/shared/limits/usageItems');
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-adopt-batch-owner-'));
  const file = path.join(directory, 'history.sqlite');
  const row = (device, minute, value) => ({ ...provider(at(2, 10, minute), value), sourceDeviceId: device, source: 'api' });
  const original = row('a', 0, 20), window = original.windows[0];
  const db = createHistoryDatabase(file);
  db.record([{ account: hash(['local', historyAccountKey(original)]), source: hash(['a', 'api', '']),
    windows: [{ id: hash(['local', historyAccountKey(original), limitWindowKey(window), 'pp']),
      point: { at: at(2, 10), ...historyReadings(window).primary, reset: Date.parse(window.resetsAt), interval: 300_000 } }] }], at(2, 12));
  db.close();
  const store = createLimitsHistoryStore(file, { now: () => at(2, 12) });
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const active = row('b', 5, 25);
  await store.record('local', { providers: [active, { ...row('a', 5, 20), status: 'error', windows: [] }] });
  const entry = (await store.query('local', active)).windows[0];
  assert.equal(entry.distribution.buckets.at(-1).value, 5);
  assert.equal(entry.distribution.buckets.at(-1).uncertain, false);
  assert.equal(entry.distribution.unallocated, 0);
});

test('a saved omission from an inactive backend cannot interrupt a healthy shared owner during later adoption', async t => {
  const { createHash } = require('node:crypto');
  const { limitWindowKey } = require('../../src/shared/limits/usageItems');
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-adopt-inactive-backend-'));
  const file = path.join(directory, 'history.sqlite');
  const row = (device, minute, value) => ({ ...provider(at(2, 10, minute), value), sourceDeviceId: device, source: 'api' });
  const a = row('a', 0, 20), b = row('b', 4, 25), window = a.windows[0];
  const id = scope => hash([scope, historyAccountKey(a), limitWindowKey(window), 'pp']);
  const db = createHistoryDatabase(file);
  db.record([{ account: hash(['hub-a', historyAccountKey(a)]), source: hash(['a', 'api', '']),
    windows: [{ id: id('hub-a'), point: { at: at(2, 10), ...historyReadings(window).primary, reset: Date.parse(window.resetsAt), interval: 300_000 } }] },
  { account: hash(['account-v2', historyAccountKey(b)]), source: hash([hash('hub-b'), hash(['b', 'api', ''])]),
    windows: [{ id: id('account-v2'), point: { at: at(2, 10, 4), ...historyReadings(b.windows[0]).primary, reset: Date.parse(window.resetsAt), interval: 300_000 } }] }], at(2, 12));
  db.close();
  const store = createLimitsHistoryStore(file, { now: () => at(2, 12), legacyScopes: () => ['hub-a', 'hub-b'] });
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  await store.record('hub-a', { providers: [{ ...row('a', 5, 20), windows: [] }] });
  const restored = row('a', 10, 26);
  await store.record('hub-a', { providers: [restored] });
  const entry = (await store.query('hub-a', restored)).windows[0];
  assert.equal(entry.distribution.buckets.at(-1).value, 6);
  assert.equal(entry.distribution.buckets.at(-1).uncertain, false);
  assert.equal(entry.distribution.unallocated, 0);
});

for (const canonical of [false, true]) test(`adoption preserves accepted consumption after tied source confirmations, canonical=${canonical}`, t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-adopt-tied-source-'));
  const file = path.join(directory, 'history.sqlite'), clock = at(2, 12);
  let db = createHistoryDatabase(file);
  t.after(() => { db.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const id = canonical ? adoptedStream : streamA;
  const read = stream => db.query([{ id: stream, key: 'weekly', window: { kind: 'weekly' } }],
    { grain: 'day', day: dayKey(clock) }, clock).windows[0].distribution;
  db.record([
    action(at(2, 10, 15), 25, { id, source: 's1' }),
    action(at(2, 10, 15), 25, { id, source: 's0' }),
    action(at(2, 10, 45), 26, { id, source: 's1' }),
    action(at(2, 10, 55), 27, { id, source: 's0' })
  ], clock);
  const before = read(id);
  assert.equal(before.buckets.at(-1).value, 2);
  if (canonical) db.record([action(at(2, 10), 25, { source: 's1' })], clock);
  db.adopt([{ id: adoptedStream, account: accountA, legacy: [streamA],
    sources: ['s0', 's1'].map(source => ({ id: streamA, before: source, after: source })) }], clock);
  assert.equal(read(adoptedStream).buckets.at(-1).value, 2);
  assert.equal(read(adoptedStream).unallocated, before.unallocated);
  db.close(); db = createHistoryDatabase(file);
  db.record([action(at(2, 11), 28, { id: adoptedStream, source: 's0' })], clock);
  assert.equal(read(adoptedStream).buckets.at(-1).value, 3);
});

test('adoption retains the saved tail owner after equal-time confirmations', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-adopt-tied-tail-'));
  const db = createHistoryDatabase(path.join(directory, 'history.sqlite')), clock = at(2, 12);
  t.after(() => { db.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  db.record([action(at(2, 10, 15), 25, { source: 's1' }), action(at(2, 10, 15), 25, { source: 's0' })], clock);
  db.adopt([{ id: adoptedStream, account: accountA, legacy: [streamA],
    sources: ['s0', 's1'].map(source => ({ id: streamA, before: source, after: source })) }], clock);
  db.record([action(at(2, 10, 45), 26, { id: adoptedStream, source: 's1' }),
    action(at(2, 10, 55), 27, { id: adoptedStream, source: 's0' })], clock);
  const entry = db.query([{ id: adoptedStream, key: 'weekly', window: { kind: 'weekly' } }],
    { grain: 'day', day: dayKey(clock) }, clock).windows[0];
  assert.equal(entry.distribution.buckets.at(-1).value, 2);
  assert.equal(entry.distribution.unallocated, 0);
});

test('a rotated credential adopts the history recorded under the key it replaced', async t => {
  const { createHash } = require('node:crypto');
  const { limitWindowKey } = require('../../src/shared/limits/usageItems');
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-identity-'));
  const file = path.join(directory, 'history.sqlite');
  const reset = at(22, 11);
  const window = { kind: 'billing', label: 'Team credits', usedPercent: 63.38, remainingPercent: 36.62,
    resetsAt: new Date(reset).toISOString() };
  const cookieKeyed = { provider: 'qoder', source: 'web', status: 'ok', accountKey: 'sha256:cookie-hash',
    updatedAt: new Date(at(12, 22, 34)).toISOString(), windows: [window] };
  const userIdKeyed = { ...cookieKeyed, accountKey: 'sha256:user-id', accountKeyAliases: ['sha256:cookie-hash'],
    updatedAt: new Date(at(12, 22, 44)).toISOString(),
    windows: [{ ...window, usedPercent: 63.44, remainingPercent: 36.56 }] };
  const legacyId = hash(['account-v2', historyAccountKey(cookieKeyed), limitWindowKey(window), 'pp']);
  const canonicalId = hash(['account-v2', historyAccountKey(userIdKeyed), limitWindowKey(window), 'pp']);
  // The live source of a portable account: the backend scope composed with the
  // reporting device, identical before and after the key moved.
  const liveSource = hash([hash('local'), hash(['', 'web', ''])]);
  const db = createHistoryDatabase(file);
  for (const [time, value] of [[at(12, 22, 29), 63.35], [at(12, 22, 34), 63.38]]) {
    db.record([{ account: hash(['account-v2', historyAccountKey(cookieKeyed)]), source: liveSource,
      windows: [{ id: legacyId, point: point(time, value, reset) }] }], at(12, 22, 35));
  }
  db.close();
  const store = createLimitsHistoryStore(file, { now: () => at(12, 22, 46) });
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const adopted = await store.query('local', userIdKeyed);
  assert.deepEqual(adopted.windows[0].points.map(p => [p.at, p.value]),
    [[at(12, 22, 29), 63.35], [at(12, 22, 34), 63.38]], 'the pre-rotation readings stay on the timeline');
  await store.record('local', { providers: [userIdKeyed] });
  const result = await store.query('local', userIdKeyed);
  assert.deepEqual(result.windows[0].points.map(p => p.value), [63.35, 63.38, 63.44], 'later readings continue the adopted stream');
  const inspect = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(inspect.prepare('SELECT COUNT(*) AS n FROM history_adoptions WHERE legacy = ? AND canonical = ?')
      .get(legacyId, canonicalId).n, 1);
    // The legacy rows stay as a recovery archive; only their marker points at
    // the canonical stream, so nothing is counted twice.
    assert.equal(inspect.prepare('SELECT COUNT(*) AS n FROM streams WHERE id = ?').get(canonicalId).n, 1);
    assert.equal(inspect.prepare('SELECT COUNT(*) AS n FROM runs WHERE stream = ?').get(legacyId).n, 2);
    // The adopted readings keep the device's own source, so the next live
    // reading or failure from that device owns the adopted tail.
    assert.deepEqual(inspect.prepare(`SELECT DISTINCT s.source FROM history_run_sources s
      JOIN runs r ON r.id = s.run WHERE r.stream = ?`).all(canonicalId).map(row => row.source), [liveSource]);
  } finally { inspect.close(); }
});

test('live OpenCode aliases keep their own history', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-opencode-alias-'));
  const file = path.join(directory, 'history.sqlite');
  const reset = at(22, 11);
  const window = { kind: 'monthly', label: 'Monthly', usedPercent: 20, remainingPercent: 80,
    resetsAt: new Date(reset).toISOString() };
  // An API-only device reports the account under the key the web row aliases.
  const apiOnly = { provider: 'opencode', source: 'api', status: 'ok', accountKey: 'sha256:api-key',
    updatedAt: new Date(at(12, 10)).toISOString(), windows: [window] };
  const workspace = { ...apiOnly, source: 'web', accountKey: 'sha256:workspace', accountKeyAliases: ['sha256:api-key'],
    updatedAt: new Date(at(12, 10, 5)).toISOString(), windows: [{ ...window, usedPercent: 21, remainingPercent: 79 }] };
  const store = createLimitsHistoryStore(file, { now: () => at(12, 10, 6) });
  t.after(async () => { await store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  await store.record('local', { providers: [apiOnly] });
  await store.record('local', { providers: [workspace] });
  assert.deepEqual((await store.query('local', workspace)).windows[0].points.map(p => p.value), [21]);
  assert.deepEqual((await store.query('local', apiOnly)).windows[0].points.map(p => p.value), [20]);
});

test('unchanged quota snapshots skip duplicate pushes without losing metadata, concurrent or future records', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-noop-store-'));
  const file = path.join(dir, 'history.sqlite');
  let clock = at(3, 12), changes = 0;
  const store = createLimitsHistoryStore(file, { now: () => clock, onChange: () => { changes += 1; } });
  t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const failed = { ...provider(at(3, 11), 15), status: 'unavailable', stale: true };
  await store.record('local', { providers: [provider(at(3, 11), 15)] });
  await store.record('local', { providers: [failed] });
  await store.record('local', { providers: [{ ...failed }] });
  assert.equal(changes, 2);
  await store.record('local', { providers: [{ ...failed, accountName: 'Renamed' }] });
  await store.record('client', { providers: [failed] });
  clock = at(4, 0, 1);
  await store.record('client', { providers: [failed] });
  await store.record('client', { providers: [failed] });
  assert.equal(changes, 5);

  clock = at(4, 0, 2);
  await store.record('local', { providers: [failed] });
  const beforeOverlap = changes;
  const newer = store.record('local', { providers: [provider(clock, 30)] });
  // This matches the committed key, but it is queued behind the newer record.
  const replay = store.record('local', { providers: [failed] });
  await replay;
  assert.equal(changes, beforeOverlap + 2);
  await newer;
  const skewed = provider(at(4, 0, 4), 35);
  await store.record('local', { providers: [skewed] });
  clock = at(4, 0, 4);
  await store.record('local', { providers: [skewed] });
  const pts = (await store.query('local', skewed)).windows[0].points;
  assert.deepEqual(pts.map(p => p.value), [15, 30, 35]);
  assert.equal(pts.at(-1).breakBefore, true);

  const slightSkew = provider(clock + 30_000, 40);
  await store.record('local', { providers: [slightSkew] });
  assert.deepEqual((await store.query('local', slightSkew)).windows[0].points.map(p => p.value), [15, 30, 35]);
  const beforeCatchUp = changes;
  clock += 30_000;
  await store.record('local', { providers: [slightSkew] });
  assert.equal(changes, beforeCatchUp + 1);
  await store.record('local', { providers: [slightSkew] });
  assert.equal(changes, beforeCatchUp + 1);
  assert.deepEqual((await store.query('local', slightSkew)).windows[0].points.map(p => p.value), [15, 30, 35, 40]);
});
