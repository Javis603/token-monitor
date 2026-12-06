'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { withoutWindowedScan } = require('../helpers/tokscaleWithoutWindows');
const { collectUsageOnce, collectionCalendarKey, collectorAnchorTrust, computePeriodWindows, configFingerprint, localTodayKey, startCollector } = require('../../src/shared/collector');
const { normalizeUsageTimeZone, zonedUsageDayStart } = require('../../src/shared/usageCalendar');
const { aggregateDevices, emptyPeriod } = require('../../src/shared/usage');

function inZone(t, zone) {
  const previous = process.env.TZ;
  process.env.TZ = zone;
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });
}

function fixture(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-calendar-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  return { homeDir, clients: 'claude', allTimeSince: '2026-01-01', deviceId: 'calendar-test', limitsEnabled: false,
    codexLocalUsageEnabled: false, wslScanEnabled: false, projectsEnabled: false };
}

const usage = () => ({ entries: [{ client: 'claude', model: 'opus', input: 10 }] });

test('a Shanghai override uses its day and month in one windowed scan on a Los Angeles host', async t => {
  inZone(t, 'America/Los_Angeles');
  const scans = [];
  const graphs = [];
  const now = new Date('2026-11-30T18:00:00Z');
  const summary = await collectUsageOnce({
    ...fixture(t), now, usageTimeZone: 'Asia/Shanghai', includeHistory: true,
    runTokscaleWindows: async input => {
      scans.push(input);
      return { today: usage(), month: usage(), allTime: usage() };
    },
    runGraph: async input => { graphs.push(input); return { contributions: [] }; }
  });
  assert.equal(scans.length, 1);
  assert.equal(scans[0].timeZone, 'Asia/Shanghai');
  assert.deepEqual(scans[0].windows.slice(0, 2), [
    { name: 'today', since: '2026-12-01', until: '2026-12-01' },
    { name: 'month', since: '2026-12-01', until: '2026-12-01' }
  ]);
  assert.equal(graphs[0].timeZone, 'Asia/Shanghai');
  assert.deepEqual(summary.periodWindows, {
    timeZone: 'Asia/Shanghai',
    today: { key: '2026-12-01', endsAt: '2026-12-01T16:00:00.000Z' },
    month: { key: '2026-12', endsAt: '2026-12-31T16:00:00.000Z' }
  });
  assert.equal(computePeriodWindows(now).today.key, '2026-11-30');
  assert.equal(process.env.TZ, 'America/Los_Angeles');
});

test('named calendar windows honor the DST transition of the selected zone', t => {
  inZone(t, 'UTC');
  const before = new Date('2026-03-08T05:00:00Z');
  const after = new Date('2026-03-09T04:00:00Z');
  const zone = 'America/New_York';
  assert.equal(computePeriodWindows(before, zone).today.endsAt, after.toISOString());
  assert.equal(computePeriodWindows(after, zone).today.key, '2026-03-09');
  assert.equal(collectionCalendarKey(before, zone), 'America/New_York|300');
  assert.equal(collectionCalendarKey(after, zone), 'America/New_York|240');
  assert.equal(normalizeUsageTimeZone(' Asia/Shanghai '), 'Asia/Shanghai');
  assert.equal(normalizeUsageTimeZone('Asia/NoSuchCity'), '');
  assert.equal(normalizeUsageTimeZone('+08:00'), '');
});

test('a backward transition just after midnight preserves the first start of the day', () => {
  const zone = 'America/St_Johns';
  const start = '2009-11-01T02:30:00.000Z';
  assert.equal(new Date(zonedUsageDayStart('2009-11-01', zone)).toISOString(), start);
  assert.equal(computePeriodWindows(new Date('2009-10-31T22:00:00Z'), zone).today.endsAt, start);
});

test('a scan during the reopened October 31 keeps Today and Month until the second midnight', t => {
  const zone = 'America/St_Johns';
  inZone(t, zone);
  const now = new Date('2009-11-01T03:00:00Z');
  const periodWindows = computePeriodWindows(now, zone);
  assert.deepEqual(periodWindows.today, { key: '2009-10-31', endsAt: '2009-11-01T03:30:00.000Z' });
  assert.deepEqual(periodWindows.month, { key: '2009-10', endsAt: '2009-11-01T03:30:00.000Z' });
  assert.deepEqual(computePeriodWindows(now), periodWindows);
  const usage = { totalTokens: 10 };
  const stats = aggregateDevices([{
    deviceId: 'reopened-calendar', periodWindows: computePeriodWindows(now),
    updatedAt: now.toISOString(), today: usage, month: usage
  }], 0, now.getTime());
  assert.equal(stats.periods.today.totalTokens, 10);
  assert.equal(stats.periods.month.totalTokens, 10);
});

test('Follow system schedules the second midnight while the previous date is reopened', async t => {
  inZone(t, 'America/St_Johns');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = '2009-11-01T03:29:59Z';
  const dates = [];
  const runtime = startCollector({
    ...fixture(t), now: () => now, allTimeSince: '2009-01-01',
    historyEnabled: false, anchorPersistenceEnabled: false, sessionActivityPolling: false,
    intervalMs: 600_000, watchEnabled: false, intervalRequiresActivity: true,
    runTokscale: async () => usage(),
    onUpdate: summary => { dates.push(summary.periodWindows.today.key); }
  });
  t.after(() => runtime.stop());
  await runtime.whenIdle();
  assert.deepEqual(dates, ['2009-10-31']);

  now = '2009-11-01T03:30:00Z';
  t.mock.timers.tick(1000);
  await runtime.whenIdle();
  assert.deepEqual(dates, ['2009-10-31', '2009-11-01']);
});

test('an idle collector scans at the selected midnight before its regular interval', async t => {
  inZone(t, 'America/Los_Angeles');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = new Date('2026-11-07T15:59:59Z');
  const updates = [];
  const runtime = startCollector({
    ...fixture(t), now: () => now, usageTimeZone: 'Asia/Shanghai',
    historyEnabled: false, anchorPersistenceEnabled: false, sessionActivityPolling: false,
    intervalMs: 600_000, watchEnabled: false, intervalRequiresActivity: true,
    runTokscale: async () => usage(),
    onUpdate: summary => { updates.push(summary.periodWindows.today.key); }
  });
  t.after(() => runtime.stop());
  await runtime.whenIdle();
  assert.deepEqual(updates, ['2026-11-07']);

  now = new Date('2026-11-07T16:00:00Z');
  t.mock.timers.tick(1000);
  await runtime.whenIdle();
  assert.deepEqual(updates, ['2026-11-07', '2026-11-08']);
});

test('usage and graph scans receive one calendar, including explicit WSL home scans', async t => {
  inZone(t, 'Asia/Taipei');
  const scans = [];
  let graphZone;
  const summary = await collectUsageOnce({
    ...fixture(t), now: '2026-11-07T18:00:00Z', includeHistory: true,
    runTokscale: async input => { scans.push(input); return usage(); },
    runGraph: async input => { graphZone = input.timeZone; return { contributions: [] }; },
    collectWslUsage: async ({ runTokscale }) => {
      await runTokscale({ clients: 'claude', flags: ['--today', '--home', '/fixture-wsl-home'] });
      return { bundle: { today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() }, detected: [] };
    },
    wslScanEnabled: true
  });
  assert.equal(scans.length, 4);
  assert.ok(scans.every(input => input.timeZone === 'Asia/Taipei'));
  assert.equal(graphZone, 'Asia/Taipei');
  assert.equal(summary.periodWindows.today.key, '2026-11-08');
  assert.equal(summary.periodWindows.today.endsAt, '2026-11-08T16:00:00.000Z');
});

test('serial, WSL and watch reports use the captured calendar when Tokscale starts after midnight', async t => {
  inZone(t, 'America/Los_Angeles');
  const calls = [];
  t.mock.method(require('node:child_process'), 'spawn', withoutWindowedScan((_bin, args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      // Relative ranges at process startup include the next day's 80 tokens.
      const report = usage();
      if (args[args.indexOf('--until') + 1] !== '2026-11-30') report.entries[0].input = 80;
      child.stdout.emit('data', JSON.stringify(report));
      child.emit('close', 0);
    });
    return child;
  }));
  const collectorPath = require.resolve('../../src/shared/collector');
  delete require.cache[collectorPath];
  t.after(() => { delete require.cache[collectorPath]; });
  const { collectUsageOnce: scan } = require(collectorPath);
  let anchor;
  const options = {
    ...fixture(t), now: '2026-11-30T15:59:59Z', usageTimeZone: 'Asia/Shanghai',
    commandTimeoutMs: 1000, wslScanEnabled: true,
    collectWslUsage: async ({ runTokscale, commandTimeoutMs }) => {
      const report = await runTokscale({ clients: 'claude', flags: ['--today', '--home', '/fixture-wsl-home'], commandTimeoutMs });
      assert.equal(report.entries[0].input, 10);
      return { bundle: { today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() }, detected: [] };
    },
    onAnchorComputed: result => {
      anchor = { ...result, ...result.windowsPeriods, dateKey: '2026-11-30' };
    }
  };
  const full = await scan(options);
  assert.equal(full.periodWindows.today.key, '2026-11-30');
  assert.equal(full.today.totalTokens, 10);
  assert.equal(full.month.totalTokens, 10);
  assert.equal(full.allTime.totalTokens, 80);
  assert.deepEqual(calls[1].slice(-4), ['--since', '2026-11-01', '--until', '2026-11-30']);
  assert.deepEqual(calls[3].slice(-6), ['--since', '2026-11-30', '--until', '2026-11-30', '--home', '/fixture-wsl-home']);

  const watch = await scan({ ...options, todayOnlyAnchor: anchor });
  assert.equal(watch.today.totalTokens, 10);
  assert.equal(watch.month.totalTokens, 10);
  assert.equal(calls.length, 5, 'the watch tick uses one captured-day report');
  assert.deepEqual(calls[4].slice(-4), ['--since', '2026-11-30', '--until', '2026-11-30']);
});

test('a timezone change during serial scans cannot write a mixed-calendar live archive', async t => {
  inZone(t, 'America/Los_Angeles');
  const options = fixture(t);
  const file = path.join(options.homeDir, 'history.json');
  let scans = 0;
  await assert.rejects(collectUsageOnce({ ...options, dailyHistoryArchiveEnabled: true,
    dailyHistoryArchiveOptions: { path: file }, now: '2026-11-07T18:00:00Z',
    runTokscale: async () => { scans += 1; process.env.TZ = 'Asia/Taipei'; return usage(); }
  }), /timezone changed/);
  assert.equal(scans, 1);
  assert.equal(fs.existsSync(file), false);
});

test('persisted anchor trust requires the calendar even when the date key is unchanged', t => {
  inZone(t, 'America/Los_Angeles');
  const now = new Date('2026-11-07T12:00:00Z');
  const options = { clients: 'claude', allTimeSince: '2026-01-01', now };
  const saved = { dateKey: localTodayKey(now), calendarKey: collectionCalendarKey(now),
    today: {}, month: {}, allTime: {}, configFingerprint: configFingerprint(options.clients, options.allTimeSince) };
  assert.ok(collectorAnchorTrust(saved, options));
  assert.equal(collectorAnchorTrust({ ...saved, calendarKey: undefined }, options), null);
  process.env.TZ = 'Asia/Taipei';
  assert.equal(saved.dateKey, localTodayKey(now));
  assert.equal(collectorAnchorTrust(saved, options), null);
});

test('same-zone DST offset changes also invalidate anchors', t => {
  inZone(t, 'America/New_York');
  assert.notEqual(collectionCalendarKey(new Date('2026-11-01T05:00:00Z')),
    collectionCalendarKey(new Date('2026-11-01T07:00:00Z')));
});

test('a resident collector rebuilds all periods on a timezone change, then resumes exact watch deltas', async t => {
  inZone(t, 'America/Los_Angeles');
  const options = fixture(t);
  const scans = [];
  const updates = [];
  let ready;
  const first = new Promise(resolve => { ready = resolve; });
  const runtime = startCollector({ ...options, now: '2026-11-07T12:00:00Z',
    historyEnabled: false, anchorPersistenceEnabled: false, sessionActivityPolling: false,
    intervalMs: 600_000, watchEnabled: false,
    runTokscale: async input => { scans.push(input); return usage(); },
    onUpdate: summary => { updates.push(summary); ready(); }
  });
  t.after(() => runtime.stop());
  await first;
  await runtime.whenIdle();
  assert.equal(scans.length, 3);
  await runtime.tick('watch', { todayOnly: true });
  assert.equal(scans.length, 4);
  process.env.TZ = 'Asia/Taipei';
  await runtime.tick('watch', { todayOnly: true });
  assert.equal(scans.length, 7);
  assert.ok(scans.slice(4).every(input => input.timeZone === 'Asia/Taipei'));
  assert.equal(updates.at(-1).periodWindows.timeZone, 'Asia/Taipei');
  await runtime.tick('watch', { todayOnly: true });
  assert.equal(scans.length, 8);
});

test('Smart interval collection notices a calendar change without a usage event', async t => {
  inZone(t, 'America/Los_Angeles');
  const options = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let scans = 0;
  const runtime = startCollector({ ...options, now: '2026-11-07T12:00:00Z',
    historyEnabled: false, anchorPersistenceEnabled: false, sessionActivityPolling: false,
    intervalMs: 1000, watchDebounceMs: 1, watchEnabled: false, intervalRequiresActivity: true,
    runTokscale: async () => { scans += 1; return usage(); }
  });
  t.after(() => runtime.stop());
  await runtime.whenIdle();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(scans, 3);
  t.mock.timers.tick(1000);
  await runtime.whenIdle();
  assert.equal(scans, 3, 'unchanged calendar remains activity-gated');
  process.env.TZ = 'Asia/Taipei';
  t.mock.timers.tick(1000);
  await runtime.whenIdle();
  assert.equal(scans, 6, 'a calendar change bypasses activity gating and rescans serially');
});

test('a queued collection cannot carry the old calendar live overlay into a new calendar', async t => {
  inZone(t, 'America/Los_Angeles');
  const now = new Date('2026-11-07T12:00:00Z');
  const expectedCalendarKey = collectionCalendarKey(now);
  process.env.TZ = 'Asia/Taipei';
  let scans = 0;
  await assert.rejects(collectUsageOnce({ ...fixture(t), now, expectedCalendarKey,
    runTokscale: async () => { scans += 1; return usage(); }
  }), /timezone changed/);
  assert.equal(scans, 0);
});

test('timezone changes during History fallback still reject the collected snapshot', async t => {
  inZone(t, 'America/Los_Angeles');
  await assert.rejects(collectUsageOnce({ ...fixture(t), now: '2026-11-07T20:00:00Z',
    includeHistory: true, runTokscale: async () => usage(),
    runGraph: async () => { process.env.TZ = 'Asia/Taipei'; return { contributions: [] }; }
  }), /timezone changed/);
});

test('a timezone change during the publication transform cannot re-date the retained Today', async t => {
  inZone(t, 'America/Los_Angeles');
  const options = fixture(t);
  const file = path.join(options.homeDir, 'history.json');
  const runtime = startCollector({ ...options, now: '2026-11-07T20:00:00Z',
    anchorPersistenceEnabled: false, sessionActivityPolling: false, intervalMs: 600_000, watchEnabled: false,
    dailyHistoryArchiveEnabled: true, dailyHistoryArchiveOptions: { path: file },
    runTokscale: async () => usage(), runGraph: async () => ({ contributions: [] }),
    onUpdate: async summary => { process.env.TZ = 'Asia/Taipei'; return summary; }
  });
  t.after(() => runtime.stop());
  await runtime.whenIdle();
  const retained = JSON.parse(fs.readFileSync(file, 'utf8')).calendars['America/Los_Angeles'].liveDays;
  assert.ok(retained['2026-11-07']);
  assert.equal(retained['2026-11-08'], undefined);
});
