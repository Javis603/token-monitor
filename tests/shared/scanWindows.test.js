'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { nativeRangeStart, planScanWindows, readScanWindows } = require('../../src/shared/usage/scanWindows');

const options = { nativeRangesEnabled: true, dailySessionSyncEnabled: true };
const full = planScanWindows('2024-03-01', '2020-01-01', options);

function emptyReports() {
  return Object.fromEntries(full.windows.map(({ name }) => [name, { entries: [] }]));
}

test('the captured date determines leap days and the extra day for daily sync', () => {
  assert.equal(full.windows.length, 33);
  assert.deepEqual(full.dayWindows[0], { name: 'd2024-02-29', since: '2024-02-29', until: '2024-02-29' });
  assert.equal(full.dayWindows.at(-1).since, '2024-01-31');
  const local = planScanWindows('2024-03-01', '2020-01-01', { nativeRangesEnabled: true });
  assert.equal(local.dayWindows.length, 29);
  assert.equal(local.dayWindows.at(-1).since, '2024-02-01');
  const basic = planScanWindows('2024-03-01', '2020-01-01', { dailySessionSyncEnabled: true });
  assert.equal(basic.windows.length, 3);
  assert.equal(readScanWindows(basic, emptyReports()).daysComplete, false);
  assert.equal(planScanWindows('2024-03-01', '2023-02-29', options), null);
  assert.equal(planScanWindows('2024-02-30', '2020-01-01', options), null);
});

test('week starts and rolling ranges follow calendar dates across year and DST boundaries', () => {
  assert.equal(nativeRangeStart('week', '2026-01-01'), '2025-12-29');
  assert.equal(nativeRangeStart('week', '2026-01-01', 0), '2025-12-28');
  assert.equal(nativeRangeStart('week', '2026-01-01', 4), '2026-01-01');
  assert.equal(nativeRangeStart('last7', '2026-03-09'), '2026-03-03');
  assert.equal(nativeRangeStart('yesterday', '2026-11-02'), '2026-11-01');
  assert.equal(nativeRangeStart('last30', '2026-01-01'), '2025-12-03');
});

test('required reports are checked by name, even with empty or out-of-order windows', () => {
  const plan = { ...full, windows: [...full.windows].reverse() };
  const reports = emptyReports();
  assert.equal(readScanWindows(plan, reports).periods.month, reports.month);
  for (const name of ['today', 'month', 'allTime']) {
    for (const value of [undefined, {}, { entries: null }]) {
      assert.throws(() => readScanWindows(plan, { ...reports, [name]: value }), new RegExp('missing the ' + name + ' window'));
    }
  }
});

test('partial Cursor cache days stay reusable but cannot fill gaps in either source', () => {
  const reports = emptyReports();
  delete reports['d2024-01-31'];
  const cached = readScanWindows(full, reports);
  assert.equal(cached.days.length, 29);
  assert.ok(cached.daysComplete);
  const cursor = { days: Object.fromEntries(cached.days.map(({ name, report }) => [name, report])) };
  const joined = readScanWindows(full, emptyReports(), cursor);
  assert.ok(joined.daysComplete);
  assert.equal(joined.days.length, 29);
  assert.equal(joined.days[0].cursorDay, reports['d2024-02-29']);
  delete cursor.days['d2024-02-01'];
  assert.equal(readScanWindows(full, emptyReports(), cursor).daysComplete, false);
  const malformed = readScanWindows(full, { ...emptyReports(), 'd2024-02-01': {} });
  assert.equal(malformed.daysComplete, false);
  assert.equal(malformed.days.length, 29);
  assert.equal(readScanWindows(full, reports, {}).days.length, 0);
});
