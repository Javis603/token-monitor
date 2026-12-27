'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const { fetchFixedRange } = require('../../src/shared/fixedRangeClient');
const { encodeFixedRangeSnapshot } = require('../../src/shared/fixedRangeSync');
const { mergeSyncDeviceRecord, normalizePeriod } = require('../../src/shared/usage');
const { createDesktopHubFetch } = require('../../src/electron/networkProxy');
const fixedPeriodRangesApi = require('../../src/electron/renderer/fixedPeriodRanges');
const { createFixedRangeReadCache, historyFallbackForDevices, resolveSyncedFixedPeriod } = require('../../src/electron/syncedFixedPeriod');

const day = '2026-11-25';
const windows = {
  yesterday: { start: '2026-11-24', end: '2026-11-24' },
  week: { start: '2026-11-23', end: day },
  last7: { start: '2026-11-19', end: day },
  last30: { start: '2026-10-27', end: day }
};
const options = { now: Date.parse(day + 'T10:00:00Z'), locale: 'en-GB' };

function device(name, today = day) {
  const updatedAt = day + 'T09:00:00.000Z';
  return {
    deviceId: name, displayName: name, updatedAt,
    periodWindows: { today: { key: today, endsAt: day + 'T23:59:00.000Z' }, timeZone: 'UTC' },
    periods: { today: { totalTokens: 10 }, allTime: { totalTokens: 120 } }
  };
}

function period(name, tokens) {
  return normalizePeriod({
    totalTokens: tokens,
    clients: { claude: tokens },
    sessions: { ['claude:' + name]: {
      client: 'claude', sessionId: name, totalTokens: tokens,
      projectId: 'project', projectLabel: 'Shared'
    } }
  });
}

test('desktop Client reads the fixed-range index and page through the Hub proxy', async () => {
  const source = fs.readFileSync(require.resolve('../../src/electron/main'), 'utf8');
  const start = source.indexOf('async function resolveSyncedPeriodForStats(');
  const end = source.indexOf('\n}\n', start) + 3;
  const hubUrl = 'https://proxy-only.invalid';
  const remoteDevice = device('remote');
  const revision = 'rev';
  const { ranges, pages } = encodeFixedRangeSnapshot({
    ...remoteDevice,
    nativeRangeWindows: { week: windows.week },
    nativeRanges: { week: period('remote', 42) }
  }, { maxPageBytes: 1600 });
  const requests = [];
  const directFetch = async () => { throw new Error('Hub requires a proxy'); };
  const fetchFromHub = createDesktopHubFetch(async (input, init) => {
    const url = new URL(input);
    requests.push({ url, init });
    const page = url.searchParams.get('page');
    return Response.json(page === null ? { revision, ranges } : { rows: pages[Number(page)] });
  }, directFetch);
  const resolve = vm.runInNewContext(source.slice(start, end) + '\nresolveSyncedPeriodForStats;', {
    AbortSignal,
    Date: { now: () => options.now },
    mode: 'sync',
    hubModeGeneration: 1,
    SYNC_WEEK_STARTS_ON: 1,
    settings: {},
    historyResolverOptions: () => ({ hubMode: 'client', hubUrl, secret: 'fixture' }),
    currentHubStatsIdentity: () => hubUrl,
    currentHubStatsCache: () => null,
    fixedRangeReads: createFixedRangeReadCache(),
    fixedPeriodRangesApi,
    resolveSyncedFixedPeriod,
    fetchFixedRange,
    projectModelAliasStats: stats => stats,
    fetch: directFetch,
    fetchFromHub
  });

  const result = await resolve({ devices: [remoteDevice], fixedRangeRevisions: { remote: revision } }, 1, 'week');
  assert.deepEqual(requests.map(({ url }) => url.searchParams.get('page')), [null, '0']);
  for (const { url, init } of requests) {
    assert.equal(url.origin, hubUrl);
    assert.equal(url.pathname, '/api/fixed-ranges');
    assert.equal(url.searchParams.get('deviceId'), 'remote');
    assert.equal(init.headers.authorization, 'Bearer fixture');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
  }
  assert.equal(result.detailsAvailable, true);
  assert.equal(result.period.totalTokens, 42);
  assert.equal(Object.values(result.devices[0].period.projects)[0].tokens, 42);
  assert.equal(result.period.sessions['claude:remote'].sourceDevice.deviceId, 'remote');

  const mixed = { devices:[remoteDevice,device('legacy')], fixedRangeRevisions:{remote:revision} };
  const scoped = await resolve(mixed, 1, 'week', { accountingOnly:true,deviceId:'remote' });
  assert.equal(scoped.period.totalTokens,42);
  assert.deepEqual(Object.keys(scoped.period.sessions),[]);
  assert.equal(await resolve(mixed, 1, 'week', { accountingOnly:true }),null);
  assert.equal(requests.length,2,'accounting reuses cached pages for the selected revision');
});

test('all four synchronized windows use the same totals for device rows, sessions and projects', async () => {
  for (const [i, [selection, window]] of Object.entries(Object.entries(windows))) {
    const result = await resolveSyncedFixedPeriod(selection, [device('a'), device('b')], { a: 'rev-a', b: 'rev-b' }, {
      ...options,
      read(id, name, range, revision) {
        assert.equal(name, selection);
        assert.equal(revision, 'rev-' + id);
        assert.deepEqual(range, window);
        return period(id, (id === 'a' ? 20 : 50) + Number(i));
      },
      history() { assert.fail('exact coverage needs no History'); }
    });
    assert.equal(result.status, 'ready');
    assert.equal(result.period.totalTokens, 70 + 2 * Number(i));
    assert.equal(result.detailsAvailable, true);
    assert.deepEqual(result.devices.map(row => row.period.totalTokens), [20 + Number(i), 50 + Number(i)]);
    assert.deepEqual(Object.values(result.period.sessions).map(row => row.sourceDevice.deviceId), ['a', 'b']);
    assert.equal(result.period.projects.shared.tokens, result.period.totalTokens);
  }
});

test('a legacy device contributes its own History once and makes detailed views unavailable', async () => {
  const [a, b] = [device('a'), device('b')];
  const result = await resolveSyncedFixedPeriod('yesterday', [a, b], { a: 'rev-a' }, {
    ...options,
    read: () => period('a', 20),
    history(devices) {
      assert.deepEqual(devices, [b]);
      return historyFallbackForDevices('yesterday', devices, [{
        ...b, historyAvailable: true, history: { daily: [{ date: '2026-11-24', tokens: 12 }] }
      }], options);
    }
  });
  assert.equal(result.detailsAvailable, false);
  assert.equal(result.period.totalTokens, 32);
  assert.deepEqual(result.devices.map(row => row.period.totalTokens), [20, 12]);
});

test('each device resolves its own calendar and a shared session ID cannot open a local transcript', async () => {
  const result = await resolveSyncedFixedPeriod('yesterday', [device('a'), device('b', '2026-11-24')], { a: 'a', b: 'b' }, {
    ...options,
    read(id, _name, range) {
      const expected = id === 'a' ? '2026-11-24' : '2026-11-23';
      assert.deepEqual(range, { start: expected, end: expected });
      return period('shared', 10);
    }
  });
  assert.deepEqual(result.range, { start: '2026-11-23', end: '2026-11-24' });
  assert.equal(result.period.totalTokens, 20);
  assert.deepEqual(result.period.sessions['claude:shared'].sourceDevice, { ambiguous: true });
});

test('the captured local scan contributes immediately, even when its upload is throttled', async () => {
  const a = device('a');
  const b = device('b');
  const localDevice = {
    ...a, nativeRangeWindows: windows, nativeRanges: { week: period('a', 35) }
  };
  const result = await resolveSyncedFixedPeriod('week', [a, b], { a: 'old', b: 'remote' }, {
    ...options, locale: 'en-US', weekStartsOn: 1, localDevice,
    read(id, _name, range) {
      assert.equal(id, 'b');
      assert.deepEqual(range, windows.week);
      return period('b', 50);
    },
    history() { assert.fail('matching scan data covers both devices'); }
  });
  assert.equal(result.period.totalTokens, 85);
  assert.deepEqual(result.devices.map(row => row.period.totalTokens), [35, 50]);
  assert.equal(result.period.sessions['claude:a'].sourceDevice.deviceId, 'a');
});

test('an idle legacy device with empty History leaves the exact range and details available', async () => {
  const a = device('a');
  const b = { ...device('b'), periods: {} };
  const result = await resolveSyncedFixedPeriod('yesterday', [a, b], { a: 'rev' }, {
    ...options,
    read: () => period('a', 20),
    history: devices => historyFallbackForDevices('yesterday', devices, [{
      ...b, historyAvailable: true, history: { daily: [] }
    }], options)
  });
  assert.equal(result.period.totalTokens, 20);
  assert.equal(result.detailsAvailable, true);
  assert.deepEqual(result.devices.map(row => row.deviceId), ['a']);
});

test('a failed published range is reported even when empty History preserves detail coverage', async () => {
  const a = device('a');
  const b = { ...device('b'), periods: {} };
  const legacy = { ...device('legacy'), periods: {} };
  let misses = 0;
  const result = await resolveSyncedFixedPeriod('yesterday', [a, b, legacy], { a: 'rev-a', b: 'rev-b' }, {
    ...options,
    read: id => id === 'a' ? period('a', 20) : null,
    onRangeReadMiss: () => { misses++; },
    history: devices => historyFallbackForDevices('yesterday', devices, [b, legacy].map(row => ({
      ...row, historyAvailable: true, history: { daily: [] }
    })), options)
  });
  assert.equal(result.detailsAvailable, true);
  assert.equal(result.period.totalTokens, 20);
  assert.equal(misses, 1, 'only the failed published range can be retried');
});

test('a stale device with History usage only outside Week does not hide exact Week details', async () => {
  const a = device('a');
  const b = device('b', '2026-11-24');
  b.periodWindows.today.endsAt = day + 'T00:00:00.000Z';
  b.periods.today.totalTokens = 0;
  const histories = [{
    ...b, historyAvailable: true, history: { daily: [{ date: '2026-11-22', tokens: 120 }] }
  }];
  const result = await resolveSyncedFixedPeriod('week', [a, b], { a: 'rev-a', b: 'rev-b' }, {
    ...options,
    read: id => id === 'a' ? period('a', 20) : null,
    history: devices => historyFallbackForDevices('week', devices, histories, options)
  });
  assert.equal(result.detailsAvailable, true);
  assert.equal(result.period.totalTokens, 20);
  assert.equal(result.period.sessions['claude:a'].totalTokens, 20);
  assert.equal(result.period.projects.shared.tokens, 20);
  assert.deepEqual(result.devices.map(row => [row.deviceId, row.period.totalTokens]), [['a', 20], ['b', 0]]);
});

test('a History-only device with cost but zero tokens still leaves Week details incomplete', async () => {
  const [a, b] = [device('a'), device('b')];
  b.periods.today.totalTokens = 0;
  const histories = [{
    ...b, historyAvailable: true, history: { daily: [{ date: '2026-11-24', tokens: 0, cost: 1 }] }
  }];
  const result = await resolveSyncedFixedPeriod('week', [a, b], { a: 'rev-a' }, {
    ...options,
    read: () => period('a', 20),
    history: devices => historyFallbackForDevices('week', devices, histories, options)
  });
  assert.equal(result.detailsAvailable, false);
  assert.equal(result.period.costUsd, 1);
});

test('mismatched History cannot make a missing device contribution look like zero', () => {
  const b = { ...device('b'), historyAvailable: true };
  const fetched = { ...b, updatedAt: day + 'T08:00:00.000Z',
    history: { daily: [{ date: windows.yesterday.start, tokens: 9 }] } };
  assert.equal(historyFallbackForDevices('yesterday', [b], [fetched], options), null);

  const owned = { ...b, history: { daily: [{ date: windows.yesterday.start, tokens: 12 }] } };
  const result = historyFallbackForDevices('yesterday', [owned], [fetched], options);
  assert.equal(result[0].period.totalTokens, 12);
});

test('overlapping refreshes share a slow remote read and reuse the result', async () => {
  const cache = createFixedRangeReadCache(1);
  let finish;
  let reads = 0;
  const load = () => {
    reads++;
    return new Promise(resolve => { finish = resolve; });
  };
  const first = cache.read('device-and-revision', load);
  const latest = cache.read('device-and-revision', load);
  assert.equal(first, latest);

  await Promise.resolve();
  finish({ totalTokens: 25 });
  assert.deepEqual(await latest, { totalTokens: 25 });
  assert.deepEqual(cache.read('device-and-revision', load), { totalTokens: 25 });
  assert.equal(reads, 1);

  let aborted;
  const stale = cache.read('old-source', signal => {
    aborted = signal;
    return new Promise(resolve => { finish = resolve; });
  });
  await Promise.resolve();
  const queued = cache.read('queued', () => assert.fail('a cleared queued read must not start'));
  cache.clear();
  assert.equal(await queued, null);
  assert.equal(aborted.aborted, true);
  finish({ totalTokens: 30 });
  assert.equal(await stale, null);
  assert.equal(await cache.read('old-source', () => null), null, 'a revoked read cannot repopulate the cache');
});


test('all 17 devices contribute exact ranges when only 16 reads can run at once', async () => {
  const cache = createFixedRangeReadCache();
  const period = normalizePeriod({ totalTokens: 10 });
  const devices = Array.from({ length: 17 }, (_, i) => ({
    deviceId: `device-${i}`,
    periodWindows: { timeZone: 'UTC', today: { key: day, endsAt: '2026-11-26T00:00:00.000Z' } }
  }));
  const revisions = Object.fromEntries(devices.map(device => [device.deviceId, 'rev']));
  const loads = [];
  const result = resolveSyncedFixedPeriod('last7', devices, revisions, {
    now: Date.parse(day + 'T12:00:00Z'),
    history: () => assert.fail('a queued read must not trigger History fallback'),
    read: id => cache.read(id, () => new Promise(resolve => loads.push(resolve)))
  });
  await new Promise(setImmediate);
  assert.equal(loads.length, 16);
  assert.equal(cache.read('device-16', () => assert.fail('queued reads must coalesce')),
    cache.read('device-16', () => assert.fail('queued reads must coalesce')));
  loads[0](period);
  await new Promise(setImmediate);
  assert.equal(loads.length, 17);
  for (const finish of loads.slice(1)) finish(period);
  const snapshot = await result;
  assert.equal(snapshot.period.totalTokens, 170);
  assert.equal(snapshot.devices.length, 17);
  assert.equal(snapshot.detailsAvailable, true);
});

test('paged Month sessions keep accepted totals and retained inline rows', async () => {
  const { resolveSyncedSessionPeriod } = require('../../src/electron/syncedFixedPeriod');
  const device = {
    deviceId: 'device',
    periodWindows: { today: { key: '2026-10-31' }, month: { endsAt: '2026-11-01T00:00:00.000Z' } },
    sessionDetailsOmitted: { month: 1 },
    periods: { month: { totalTokens: 30, sessions: { 'codex:retained': {
      client: 'codex', sessionId: 'retained', totalTokens: 20, title: 'Inline title'
    } } } }
  };
  const result = await resolveSyncedSessionPeriod('month', [device], { device: 'revision' }, {
    now: Date.parse('2026-10-31T12:00:00Z'),
    read: () => ({ totalTokens: 10, sessions: { 'claude:paged': {
      client: 'claude', sessionId: 'paged', totalTokens: 10
    }, 'codex:retained': { client: 'codex', sessionId: 'retained', totalTokens: 20 } } })
  });
  assert.equal(result.period.totalTokens, 30);
  assert.equal(result.period.sessions['codex:retained'].totalTokens, 20);
  assert.equal(result.period.sessions['codex:retained'].title, 'Inline title');
  assert.equal(result.period.sessions['claude:paged'].totalTokens, 10);
  assert.equal(result.detailsAvailable, true);
});

test('plugin fixed accounting sums scanned models without session detail or a History fallback', async () => {
  const settings = { ...options, accountingOnly:true, read:async id => normalizePeriod({
    totalTokens: id === 'a' ? 40 : 2, models:{gpt:id === 'a' ? 40 : 2}, clients:{codex:id === 'a' ? 40 : 2},
    sessions:period(id,1).sessions
  }), history:() => assert.fail('unexpected history read') };
  const devices = [device('a'),device('b')];
  const result = await resolveSyncedFixedPeriod('week',devices,{a:'r',b:'s'},settings);
  assert.equal(result.period.totalTokens,42);
  assert.equal(result.period.models.gpt,42);
  assert.equal(result.period.clients.codex,42);
  assert.deepEqual(Object.keys(result.period.sessions),[]);
  assert.equal(await resolveSyncedFixedPeriod('week',devices,{a:'r'},settings),null);
});

// Shortly after midnight on `day`, a device can still hold yesterday's snapshot.
const lastDay = '2026-11-24';
const afterMidnight = Date.parse(day + 'T00:42:00Z');
const shiftDay = fixedPeriodRangesApi.dayKeyAddDays;

function publishedDevice(id, key, { legacy = false, missingDay, timeZone = 'UTC', endsAt = shiftDay(key, 1) + 'T00:00:00.000Z' } = {}) {
  const dates = Array.from({ length: 31 }, (_, i) => shiftDay(key, i - 30));
  const nativeRangeWindows = Object.fromEntries(Object.keys(windows).map(name => [
    name, fixedPeriodRangesApi.rangeForSelection(name, { todayKey: key, weekStartsOn: 1 })
  ]));
  const nativeRanges = Object.fromEntries(Object.entries(nativeRangeWindows).map(([name, { start, end }]) => [
    name, period(id, 10 * dates.filter(date => date >= start && date <= end).length)
  ]));
  const { ranges, pages } = encodeFixedRangeSnapshot(legacy ? { nativeRanges, nativeRangeWindows } : {
    dailySessionPeriods: Object.fromEntries(dates.filter(date => date !== missingDay).map(date => [date, period(id, 10)]))
  }, { maxPageBytes: 1600 });
  return {
    device: {
      ...device(id, key), periodWindows: { today: { key, endsAt }, timeZone },
      historyAvailable: true, history: { daily: dates.map(date => ({ date, tokens: 10 })) }
    },
    index: { revision: id + ':' + key, ranges }, pages, nativeRanges, nativeRangeWindows
  };
}

async function resolvePublished(selection, sources, overrides = {}) {
  const settings = { now: afterMidnight, weekStartsOn: 1 };
  const published = new Map(sources.map(source => [source.device.deviceId, source]));
  const reads = [];
  let misses = 0;
  const fetch = async input => {
    const query = new URL(input).searchParams;
    const { index, pages } = published.get(query.get('deviceId'));
    return Response.json(query.has('page') ? { rows: pages[Number(query.get('page'))] } : index);
  };
  const result = await resolveSyncedFixedPeriod(selection, sources.map(source => source.device),
    Object.fromEntries(sources.filter(source => source.index).map(source => [source.device.deviceId, source.index.revision])), {
      ...settings,
      read(id, name, range, revision) {
        reads.push([id, range.start, range.end, revision]);
        return fetchFixedRange(fetch, 'https://hub.invalid', id, name, range, {}, revision);
      },
      history: async devices => historyFallbackForDevices(selection, devices, [], settings),
      onRangeReadMiss: () => { misses++; },
      ...overrides
    });
  return { result, reads, misses };
}

test('a device asleep since yesterday keeps its published sessions in ranges ending today', async () => {
  const sources = [publishedDevice('awake', day), publishedDevice('asleep', lastDay)];
  for (const selection of ['week', 'last7', 'last30']) {
    const { result, reads, misses } = await resolvePublished(selection, sources);
    const { start } = windows[selection];
    assert.equal(result.detailsAvailable, true, selection);
    assert.deepEqual(Object.keys(result.period.sessions).sort(), ['claude:asleep', 'claude:awake']);
    assert.equal(misses, 0);
    assert.deepEqual(reads.map(read => read.slice(0, 3)), [['awake', start, day], ['asleep', start, lastDay]]);
    const history = historyFallbackForDevices(selection, sources.map(source => source.device), [], { now: afterMidnight, weekStartsOn: 1 });
    assert.deepEqual(result.devices.map(row => row.period.totalTokens), history.map(row => row.period.totalTokens));
    assert.deepEqual(result.devices.map(row => row.range), [windows[selection], windows[selection]],
      'device rows keep the displayed calendar range');
  }
});

test('a date missing before the snapshot day still makes details unavailable', async () => {
  const sources = [publishedDevice('awake', day), publishedDevice('asleep', lastDay, { missingDay: '2026-11-23' })];
  for (const selection of ['week', 'last7', 'last30']) {
    const { result, misses } = await resolvePublished(selection, sources);
    assert.equal(result.detailsAvailable, false, selection);
    assert.equal(misses, 1);
  }
});

test('a snapshot older than the range contributes nothing without a read, revision or History', async () => {
  const awake = publishedDevice('awake', day);
  const retired = publishedDevice('retired', '2026-10-01');
  const withoutHistory = { device: { ...retired.device, historyAvailable: false, history: null } };
  for (const source of [retired, { ...retired, ...withoutHistory }, withoutHistory]) {
    for (const [selection, tokens] of [['yesterday', 10], ['week', 30], ['last7', 70], ['last30', 300]]) {
      const { result, reads, misses } = await resolvePublished(selection, [awake, source]);
      assert.equal(result.detailsAvailable, true, selection);
      assert.deepEqual(result.devices.map(row => row.period.totalTokens), [tokens, 0]);
      assert.deepEqual(reads.map(([id]) => id), ['awake']);
      assert.equal(misses, 0);
    }
  }
});

test('an unpublished snapshot with usage in the range still makes details unavailable', async () => {
  const { device: asleep } = publishedDevice('asleep', lastDay);
  const { result } = await resolvePublished('week', [publishedDevice('awake', day), { device: asleep }]);
  assert.equal(result.detailsAvailable, false);
  assert.deepEqual(result.devices.map(row => row.period.totalTokens), [30, 20]);
});

test('accounting queries still require the full range from a device asleep since yesterday', async () => {
  const awake = publishedDevice('awake', day);
  for (const key of [lastDay, '2026-10-01']) {
    const { result, reads } = await resolvePublished('week', [awake, publishedDevice('asleep', key)], {
      accountingOnly: true, history: () => assert.fail('accounting never reads History')
    });
    assert.equal(result, null);
    assert.deepEqual(reads.map(read => read.slice(1, 3)), [[windows.week.start, day], [windows.week.start, day]]);
  }
});

test('a device before its own midnight reads its full local range', async () => {
  const west = publishedDevice('west', lastDay, { timeZone: 'America/Los_Angeles', endsAt: day + 'T08:00:00.000Z' });
  const { result, reads } = await resolvePublished('last7', [publishedDevice('awake', day), west]);
  assert.equal(result.detailsAvailable, true);
  assert.deepEqual(reads[1].slice(0, 3), ['west', '2026-11-18', lastDay]);
  assert.deepEqual(result.devices[1].range, { start: '2026-11-18', end: lastDay });
});

test('a legacy snapshot covers the clamped Week but not a shifted rolling range', async () => {
  const sources = [publishedDevice('awake', day), publishedDevice('asleep', lastDay, { legacy: true })];
  const week = (await resolvePublished('week', sources)).result;
  assert.equal(week.detailsAvailable, true);
  assert.deepEqual(week.devices.map(row => row.period.totalTokens), [30, 20]);
  const last7 = (await resolvePublished('last7', sources)).result;
  assert.equal(last7.detailsAvailable, false);
});

test('the local scan from yesterday covers Week before the first scan of the new day', async () => {
  const local = publishedDevice('local', lastDay);
  const { result, reads } = await resolvePublished('week', [local, publishedDevice('awake', day)], {
    localDevice: { ...local.device, nativeRanges: local.nativeRanges, nativeRangeWindows: local.nativeRangeWindows }
  });
  assert.equal(result.detailsAvailable, true);
  assert.deepEqual(reads.map(([id]) => id), ['awake']);
  assert.deepEqual(result.devices.map(row => [row.period.totalTokens, row.range]), [[20, windows.week], [30, windows.week]]);
});

test('the first upload of the new day replaces the clamped read with the full range', async () => {
  const awake = publishedDevice('awake', day);
  const before = await resolvePublished('week', [awake, publishedDevice('asleep', lastDay)]);
  const after = await resolvePublished('week', [awake, publishedDevice('asleep', day)]);
  assert.deepEqual([before, after].map(({ reads }) => reads[1]), [
    ['asleep', windows.week.start, lastDay, 'asleep:' + lastDay],
    ['asleep', windows.week.start, day, 'asleep:' + day]
  ]);
  assert.deepEqual([before, after].map(({ result }) => [result.detailsAvailable, result.period.totalTokens]), [[true, 50], [true, 60]]);
});

test('History newer than the snapshot supplies totals and makes details unavailable', async () => {
  const awake = publishedDevice('awake', day);
  const withLaterUsage = (source, usage) => {
    // Both Hubs keep the snapshot calendar and replace History on this ingest.
    const history = { daily: [...source.device.history.daily, { date: day, ...usage }], monthly: [], summary: {} };
    const stored = mergeSyncDeviceRecord(source.device, { deviceId: source.device.deviceId, limitsOnly: true, history });
    return { ...source, device: { ...source.device, updatedAt: stored.updatedAt, periodWindows: stored.periodWindows, history: stored.history } };
  };
  // [snapshot day, tokens through that day by selection]
  for (const [key, expected] of [[lastDay, { week: 20, last7: 60, last30: 290 }], ['2026-10-01', { week: 0, last7: 0, last30: 0 }]]) {
    for (const [selection, tokens] of Object.entries(expected)) {
      const { result, misses } = await resolvePublished(selection, [awake, withLaterUsage(publishedDevice('asleep', key), { tokens: 7 })]);
      assert.equal(result.detailsAvailable, false, selection);
      assert.equal(result.devices[1].period.totalTokens, tokens + 7);
      assert.equal(misses, 0, 'a successful read is not retried');
    }
    const priced = await resolvePublished('week', [awake, withLaterUsage(publishedDevice('asleep', key), { tokens: 0, cost: 1 })]);
    assert.equal(priced.result.detailsAvailable, false);
    assert.equal(priced.result.period.costUsd, 1);
  }

  const local = withLaterUsage(publishedDevice('local', lastDay), { tokens: 7 });
  const { result } = await resolvePublished('week', [local, awake], {
    localDevice: { ...local.device, nativeRanges: local.nativeRanges, nativeRangeWindows: local.nativeRangeWindows }
  });
  assert.equal(result.detailsAvailable, false);
  assert.equal(result.devices[0].period.totalTokens, 27);
});

test('unavailable History does not discard sessions read through the snapshot day', async () => {
  const { result } = await resolvePublished('week', [publishedDevice('awake', day), publishedDevice('asleep', lastDay)], {
    history: async () => null
  });
  assert.equal(result.detailsAvailable, true);
  assert.equal(result.period.totalTokens, 50);
});

test('one range resolution reads Device History once for several sleeping devices', async () => {
  const source = fs.readFileSync(require.resolve('../../src/electron/main'), 'utf8');
  const start = source.indexOf('async function resolveSyncedPeriodForStats(');
  const devices = ['a', 'b'].map(id => publishedDevice(id, '2026-10-01').device);
  let loads = 0;
  const resolve = vm.runInNewContext(source.slice(start, source.indexOf('\n}\n', start) + 3) + '\nresolveSyncedPeriodForStats;', {
    Date: { now: () => afterMidnight }, mode: 'sync', hubModeGeneration: 1, SYNC_WEEK_STARTS_ON: 1, settings: {},
    historyResolverOptions: () => ({ hubMode: 'client', historyEnabled: true }),
    resolveCompleteHistoryWithDevices: async () => { loads++; return { deviceHistories: devices }; },
    currentHubStatsCache: () => null, fixedPeriodRangesApi, resolveSyncedFixedPeriod, historyFallbackForDevices,
    projectModelAliasStats: stats => stats
  });
  const result = await resolve({ devices, fixedRangeRevisions: { a: 'a', b: 'b' } }, 1, 'week');
  assert.equal(result.detailsAvailable, true);
  assert.equal(loads, 1);
});

test('an unready Cursor device cannot erase exact Dashboard pages or establish fleet coverage', async () => {
  const { collectUsageOnce } = require('../../src/shared/collector');
  const empty = { entries: [] };
  const summary = await collectUsageOnce({
    clients: 'claude,cursor', allTimeSince: '2024-01-01', deviceId: 'pending', agentVersion: 'test',
    now: new Date(2026, 10, 25, 12), projectsEnabled: false, nativeRangesEnabled: true,
    dailySessionSyncEnabled: true, weekStartsOn: 1, includeHistory: true, historyEnabled: true,
    cursorSnapshot: { revision: 0, today: empty, month: empty, allTime: empty, graph: null },
    runGraph: async () => assert.fail('a native-only graph must not displace retained History'),
    runTokscaleWindows: async ({ windows }) => Object.fromEntries(windows.map(({ name }) => [name, empty]))
  });
  assert.equal(summary.history, undefined);
  assert.equal(summary.nativeRanges, undefined);
  assert.equal(summary.dailySessionPeriods, undefined);
  const pending = { ...device(summary.deviceId), periods: {}, historyAvailable: summary.historyAvailable };
  const devices = [device('ready'), pending];
  for (const selection of Object.keys(windows)) {
    const resolve = overrides => resolveSyncedFixedPeriod(selection, devices, { ready: 'rev' }, {
      ...options, read: () => period('new', 42),
      history: missing => historyFallbackForDevices(selection, missing, [], options),
      ...overrides
    });
    assert.equal(await resolve({}), null);
    assert.equal(await resolve({ accountingOnly: true, includeDevicePeriods: true }), null);
    const isolated = await resolve({ includeDevicePeriods: true });
    assert.equal(isolated.status, 'devicesOnly');
    assert.equal(isolated.detailsAvailable, false);
    assert.equal(isolated.period.totalTokens, undefined);
    assert.deepEqual(isolated.devices.map(row => row.deviceId), ['ready']);
    assert.equal(isolated.devices[0].period.totalTokens, 42);
    assert.equal(isolated.period.sessions['claude:new'].sourceDevice.deviceId, 'ready');
    assert.equal((await resolve({ includeDevicePeriods: true, history: () => [] })).status, 'ready');
  }
});

test('only an opted-in Dashboard gets revision-checked, redacted device-only sessions over IPC', async () => {
  const source = fs.readFileSync(require.resolve('../../src/electron/main'), 'utf8');
  const start = source.indexOf('async function getSyncedFixedPeriod(');
  const end = source.indexOf('async function getDashboardHistory(', start);
  const stats = { devices: [device('ready'), device('pending')], fixedRangeRevisions: { ready: 'rev' } };
  let current = stats;
  const scan = period('s', 17);
  scan.sessions['claude:s'].title = 'private';
  const read = vm.runInNewContext(source.slice(start, end) + '\ngetSyncedFixedPeriod;', {
    Date: { now: () => options.now }, mode: 'sync', hubModeGeneration: 1, SYNC_WEEK_STARTS_ON: 1,
    settings: { sessionTitlesEnabled: false },
    rendererSnapshots: { get: () => stats },
    historyResolverOptions: () => ({
      hubMode: 'host', historyEnabled: false, embeddedHub: { hub: { readFixedRange: () => scan } }
    }),
    currentHubStatsCache: () => current, fixedPeriodRangesApi, resolveSyncedFixedPeriod,
    withoutSessionTitleStats: require('../../src/electron/sessionTitleDisplay').withoutSessionTitleStats,
    projectModelAliasStats: require('../../src/electron/modelAliasPresentation').projectModelAliasStats
  });
  assert.equal(await read(1, 1, 'yesterday'), null);
  const request = { includeDevicePeriods: true };
  const result = await read(1, 1, 'yesterday', request);
  assert.equal(result.status, 'devicesOnly');
  assert.equal(result.period.totalTokens, undefined);
  assert.equal(result.period.sessions['claude:s'].sourceDevice.deviceId, 'ready');
  assert.equal(JSON.stringify(result).includes('private'), false);
  assert.equal(scan.sessions['claude:s'].title, 'private');
  current = { ...stats, fixedRangeRevisions: { ready: 'new' } };
  assert.equal(await read(1, 1, 'yesterday', request), null);
});

test('shared sessions leave both scanned devices incomplete when a peer has no History', async () => {
  const { buildScopedOverview } = require('../../src/electron/renderer/dashboard/dashboardModel');
  const devices = [device('a'), device('b'), device('pending')];
  const result = await resolveSyncedFixedPeriod('yesterday', devices, { a: '1', b: '2' }, {
    ...options, includeDevicePeriods: true, history: () => null,
    read: id => period('shared', id === 'a' ? 10 : 20)
  });
  assert.equal(result.status, 'devicesOnly');
  assert.deepEqual(result.period.sessions['claude:shared'].sourceDevice, { ambiguous: true });
  const stats = {
    mode: 'sync',
    devices: devices.map(row => ({
      ...row, periods: { yesterday: result.devices.find(d => d.deviceId === row.deviceId)?.period }
    })),
    syncedFixedPeriodDeviceSessions: { yesterday: result.period.sessions },
    syncedFixedPeriodDetailDeviceIds: { yesterday: result.detailDeviceIds },
    syncedFixedPeriodDetailsAvailable: { yesterday: result.detailsAvailable }
  };
  for (const selectedDeviceId of ['a', 'b']) {
    const view = buildScopedOverview({ stats, selectedDeviceId, periodKey: 'yesterday', nowMs: options.now });
    assert.equal(view.hero.tokens, selectedDeviceId === 'a' ? 10 : 20);
    assert.equal(view.sessions.length, 0);
    assert.equal(view.sessionsIncomplete, true);
  }
});

test('a selected day requests one published slice per device across a midnight rollover', async () => {
  const sources = [publishedDevice('awake', day), publishedDevice('asleep', lastDay)];
  const { result, reads } = await resolvePublished(lastDay, sources);
  assert.equal(result.detailsAvailable, true);
  assert.equal(result.period.totalTokens, 20);
  assert.equal(result.period.sessions['claude:awake'].totalTokens, 10);
  assert.equal(result.period.sessions['claude:asleep'].totalTokens, 10);
  assert.deepEqual(reads.map(read => read.slice(1, 3)), [[lastDay, lastDay], [lastDay, lastDay]]);
});

test('local day IPC reads only the requested snapshot slice and respects title privacy', async () => {
  const source = fs.readFileSync(require.resolve('../../src/electron/main'), 'utf8');
  const stats = { periods: {} };
  const slice = period('local', 12);
  slice.sessions['claude:local'].title = 'private';
  const read = vm.runInNewContext(source.slice(source.indexOf('async function getSyncedFixedPeriod('),
    source.indexOf('async function resolveAllTimeProjects(')) + '\ngetSyncedFixedPeriod;', {
    mode: 'local', hubModeGeneration: 1, fixedPeriodRangesApi, localStats: stats,
    localDevice: { dailySessionPeriods: { [lastDay]: slice } },
    settings: { sessionTitlesEnabled: false },
    rendererSnapshots: { get: id => id === 1 ? stats : null },
    withoutSessionTitleStats: require('../../src/electron/sessionTitleDisplay').withoutSessionTitleStats,
    projectModelAliasStats: require('../../src/electron/modelAliasPresentation').projectModelAliasStats
  });
  const result = await read(1, 1, lastDay);
  assert.equal(result.sessions['claude:local'].totalTokens, 12);
  assert.equal(JSON.stringify(result).includes('private'), false);
  assert.equal(await read(2, 1, lastDay), undefined);
  assert.equal(await read(1, 1, '2020-01-01'), null);
});

test('a warm local restart replays only matching archived days without borrowing lifetime usage', async () => {
  const source = fs.readFileSync(require.resolve('../../src/electron/main'), 'utf8');
  const stats = {};
  const settings = { clients: 'claude', sessionTitlesEnabled: false };
  const date = '2024-12-24';
  const row = { date, tokens: 12, cost: 0 };
  const localDevice = { history: { daily: [row] } };
  const key = 'claude:local';
  const slice = { ...period('local', 12).sessions[key], title: 'private' };
  const archive = { sessions: { [key]: {
    days: { [date]: { session: slice } }, periods: { allTime: period('local', 999).sessions[key] }
  } } };
  let reads = 0;
  const read = vm.runInNewContext(source.slice(source.indexOf('const archivedDayByRuntime'),
    source.indexOf('async function resolveAllTimeProjects(')) + '\ngetSyncedFixedPeriod;', {
    ...require('../../src/shared/usage'),
    ...require('../../src/shared/usage/sessionUsageArchive'),
    mode: 'local', settings, localDevice, deviceRuntimeHandle: {}, hubModeGeneration: 1,
    fixedPeriodRangesApi, localStats: stats, rendererSnapshots: { get: () => stats },
    sessionUsageArchiveStore: { snapshot() { reads++; return archive; } },
    withoutSessionTitleStats: require('../../src/electron/sessionTitleDisplay').withoutSessionTitleStats,
    projectModelAliasStats: require('../../src/electron/modelAliasPresentation').projectModelAliasStats
  });
  const result = await read(1, 1, date);
  assert.equal(result.sessions[key].totalTokens, 12);
  assert.equal(JSON.stringify(result).includes('private'), false);
  localDevice.history = { daily: [{ ...row }] };
  await read(2, 1, date);
  assert.equal(reads, 1);
  localDevice.history.daily[0].tokens++;
  assert.equal(await read(3, 1, date), null);
  // Later snapshots of the same mismatched day reuse the cached miss.
  assert.equal(await read(31, 1, date), null);
  assert.equal(reads, 2);
  localDevice.history.daily = [{ ...row, cost: 1 }];
  assert.equal(await read(4, 1, date), null);
  localDevice.history.daily = [{ ...row, date: '2024-12-23' }];
  assert.equal(await read(5, 1, '2024-12-23'), null);
  settings.sessionUsageArchiveEnabled = false;
  localDevice.history.daily = [row];
  assert.equal(await read(6, 1, date), null);
});

test('an unreadable session archive leaves a warm local day unavailable and logs the failure', async () => {
  const source = fs.readFileSync(require.resolve('../../src/electron/main'), 'utf8');
  const stats = {};
  const date = '2024-12-24';
  const logs = [];
  const read = vm.runInNewContext(source.slice(source.indexOf('const archivedDayByRuntime'),
    source.indexOf('async function resolveAllTimeProjects(')) + '\ngetSyncedFixedPeriod;', {
    ...require('../../src/shared/usage'),
    ...require('../../src/shared/usage/sessionUsageArchive'),
    mode: 'local', settings: { clients: 'claude' }, localDevice: { history: { daily: [{ date, tokens: 12, cost: 0 }] } },
    deviceRuntimeHandle: {}, hubModeGeneration: 1, fixedPeriodRangesApi, localStats: stats, rendererSnapshots: { get: () => stats },
    sessionUsageArchiveStore: { snapshot() { throw new Error('database is locked'); } },
    console: { log: message => logs.push(message) }
  });
  assert.equal(await read(1, 1, date), null);
  assert.deepEqual(logs, ['[dashboard] archived day read failed: database is locked']);
});
