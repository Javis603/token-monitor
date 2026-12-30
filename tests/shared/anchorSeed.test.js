'use strict';

// UTC+8 with no DST. The timezone matters: the whole point of the periodWindows
// assertion below is a local day that has not rolled over in UTC yet, which only
// exists ahead of UTC.
process.env.TZ = 'Asia/Shanghai';

const assert = require('node:assert/strict');
const test = require('node:test');

const { deviceRecordFromAnchor, seedWithColdPreview } = require('../../src/shared/anchorSeed');
const { collectorAnchorTrust, configFingerprint, collectionCalendarKey } = require('../../src/shared/collector');
const { attachLocalNativeRanges } = require('../../src/electron/syncDisplayStats');
const { nativeRangeSnapshot } = require('../../src/electron/renderer/fixedPeriodRanges');
const { aggregateDevices, emptyPeriod, normalizePeriod } = require('../../src/shared/usage');

const CLIENTS = 'claude,codex';
const ALL_TIME_SINCE = '2024-01-01';

function periodWith(totalTokens) {
  const period = emptyPeriod();
  period.totalTokens = totalTokens;
  return period;
}

// Local 2026-08-08 02:00 (UTC 2026-08-07T18:00), so the anchor lands on a local
// day whose UTC day is still the one before.
const FULL_SCAN_AT = '2026-08-07T18:00:00.000Z';
const NOW = new Date(2026, 7, 8, 10, 0, 0); // local 2026-08-08 10:00, UTC 02:00

function anchorFixture(overrides = {}) {
  return {
    dateKey: '2026-08-08',
    calendarKey: collectionCalendarKey(NOW),
    today: periodWith(1_000),
    month: periodWith(30_000),
    allTime: periodWith(900_000),
    configFingerprint: configFingerprint(CLIENTS, ALL_TIME_SINCE, true),
    fullScanAt: FULL_SCAN_AT,
    ...overrides
  };
}

function seedOptions(overrides = {}) {
  return {
    envelope: { deviceId: 'device-a', agentVersion: '9.9.9', agentRuntime: 'electron-widget' },
    clients: CLIENTS,
    allTimeSince: ALL_TIME_SINCE,
    projectsEnabled: true,
    wslScanEnabled: true,
    hostname: 'host-a',
    platform: 'darwin-arm64',
    now: NOW,
    ...overrides
  };
}

test('a matching anchor seeds a full device record', () => {
  const record = deviceRecordFromAnchor(anchorFixture(), seedOptions());

  assert.equal(record.deviceId, 'device-a');
  // Straight from the envelope. A record without them reaches the renderer as an
  // unidentified device, which is worse than the zeros this path replaces.
  assert.equal(record.agentVersion, '9.9.9');
  assert.equal(record.agentRuntime, 'electron-widget');
  assert.equal(record.hostname, 'host-a');
  assert.deepEqual(record.trackedClients, ['claude', 'codex']);
  assert.equal(record.updatedAt, FULL_SCAN_AT);
  assert.equal(record.today.totalTokens, 1_000);
  assert.equal(record.month.totalTokens, 30_000);
  assert.equal(record.allTime.totalTokens, 900_000);
  // Drives whether the all-time project breakdown is flagged incomplete, so a
  // seed without it renders differently from the record that replaces it.
  assert.equal(record.projectsEnabled, true);
  // Not a Windows host, so no WSL status at all rather than an empty one.
  assert.equal(Object.prototype.hasOwnProperty.call(record, 'wslStatus'), false);
});

test('WSL status follows the platform and the toggle, the way a collected record does', () => {
  const wslStatus = { state: 'active', detected: ['claude'], withData: ['claude'] };

  const restored = deviceRecordFromAnchor(
    anchorFixture({ wslStatus }),
    seedOptions({ wslSupported: true, platform: 'win32-x64' })
  );
  assert.deepEqual(restored.wslStatus, wslStatus);

  // Disabled is a state the panel renders, not the same as not knowing yet.
  const off = deviceRecordFromAnchor(
    anchorFixture({ wslStatus }),
    seedOptions({ wslSupported: true, wslScanEnabled: false, platform: 'win32-x64' })
  );
  assert.deepEqual(off.wslStatus, { state: 'disabled', detected: [], withData: [] });

  const noSnapshot = deviceRecordFromAnchor(
    anchorFixture(),
    seedOptions({ wslSupported: true, platform: 'win32-x64' })
  );
  assert.equal(Object.prototype.hasOwnProperty.call(noSnapshot, 'wslStatus'), false);
});

test('the seed reports the project setting it was built under', () => {
  const off = deviceRecordFromAnchor(
    anchorFixture({ configFingerprint: configFingerprint(CLIENTS, ALL_TIME_SINCE, false) }),
    seedOptions({ projectsEnabled: false })
  );
  assert.equal(off.projectsEnabled, false);
});

test('an omitted WSL setting does not restore WSL usage or active status', () => {
  const record = deviceRecordFromAnchor(anchorFixture({
    wslBundle: { today: periodWith(9), month: periodWith(9), allTime: periodWith(9) },
    wslStatus: { state: 'active', detected: ['claude'], withData: ['claude'] }
  }), seedOptions({ wslSupported: true, wslScanEnabled: undefined }));
  assert.equal(record.today.totalTokens, 1_000);
  assert.deepEqual(record.wslStatus, { state: 'disabled', detected: [], withData: [] });
});

test('the cold-start seed accepts a JSONL-only Qoder CN anchor', () => {
  const homeDir = '/tmp/token-monitor-qodercn-home';
  const clients = 'claude,qodercn';
  const options = { clients, homeDir, env: {} };
  const anchor = anchorFixture({
    configFingerprint: configFingerprint(clients, ALL_TIME_SINCE, true, null, undefined, options)
  });
  const record = deviceRecordFromAnchor(anchor, seedOptions(options));
  assert.equal(record.today.totalTokens, 1_000);
  assert.deepEqual(record.trackedClients, ['claude', 'qodercn']);
});

test('the seed refuses a Qoder CN anchor that includes the retired SQLite source', () => {
  const homeDir = '/tmp/token-monitor-qodercn-home';
  const clients = 'claude,qodercn';
  const options = { clients, homeDir, env: {} };
  const fingerprint = configFingerprint(clients, ALL_TIME_SINCE, true, null, undefined, options)
    .replace('|qodercnProjects:', '|qodercn:/retired/local.db|qodercnProjects:');
  const legacyAnchor = anchorFixture({ configFingerprint: fingerprint });
  assert.equal(deviceRecordFromAnchor(legacyAnchor, seedOptions(options)), null);
});

test('the seed carries local-only native views when the anchor has them', () => {
  const nativeSessions = { today: { 'codex:session': { client: 'codex', totalTokens: 0, tokenDataUnavailable: true } }, month: {}, allTime: {} };
  const nativeProjects = { today: { 'token monitor': { label: 'Token Monitor', tokens: 12, clients: { codex: 12 } } }, month: {}, allTime: {} };
  const record = deviceRecordFromAnchor(anchorFixture({ nativeSessions, nativeProjects }), seedOptions());

  assert.deepEqual(record.nativeSessions, nativeSessions);
  assert.deepEqual(record.nativeProjects, nativeProjects);
});

test('an upgrade seed removes Reasonix native views while keeping aggregate usage and Codex rows', () => {
  const codex = { client: 'codex', sessionId: 'pre-token', tokenDataUnavailable: true };
  const codexProject = { label: 'Codex project', tokens: 12, clients: { codex: 12 } };
  const today = periodWith(140);
  today.clients.reasonix = 140;
  today.clientCosts.reasonix = 0.12;
  const saved = anchorFixture({
    today,
    nativeSessions: { today: {
      'reasonix:old': { client: 'reasonix', sessionId: 'reasonix:old' },
      'codex:pre-token': codex
    } },
    nativeProjects: { today: {
      old: { label: 'Reasonix project', tokens: 140, clients: { reasonix: 140 }, sessionIds: ['reasonix:old'] },
      codex: codexProject
    } }
  });
  const record = deviceRecordFromAnchor(saved, seedOptions());

  assert.equal(record.today.clients.reasonix, 140);
  assert.equal(record.today.clientCosts.reasonix, 0.12);
  assert.deepEqual(record.nativeSessions.today, { 'codex:pre-token': codex });
  assert.deepEqual(record.nativeProjects.today, { codex: codexProject });
});

test('the seed removes legacy Reasonix stats paths from ordinary period sessions', () => {
  const leaked = 'reasonix:reasonix-stats:/Users/test/.reasonix/stats/2026-08-09.jsonl';
  const month = periodWith(10);
  month.sessions = {
    [leaked]: { client: 'reasonix', sessionId: leaked, totalTokens: 10 }
  };
  const record = deviceRecordFromAnchor(anchorFixture({ month }), seedOptions());

  assert.deepEqual(record.month.sessions, {});
});

test('an unusable anchor is refused', () => {
  assert.equal(deviceRecordFromAnchor(null, seedOptions()), null);
  assert.equal(deviceRecordFromAnchor(anchorFixture({ month: null }), seedOptions()), null);
  // From a later day than now: a clock that went backwards, not a snapshot.
  assert.equal(deviceRecordFromAnchor(anchorFixture({ dateKey: '2026-08-09' }), seedOptions()), null);
  assert.equal(deviceRecordFromAnchor(anchorFixture({ dateKey: 'yesterday' }), seedOptions()), null);
});

// Local 2026-08-07 20:00: the last full scan before the app was closed.
const YESTERDAY_SCAN_AT = '2026-08-07T12:00:00.000Z';

test('an anchor from an earlier day seeds, and only the windows still open count', () => {
  const record = deviceRecordFromAnchor(
    anchorFixture({ dateKey: '2026-08-07', fullScanAt: YESTERDAY_SCAN_AT }),
    seedOptions()
  );
  assert.equal(record.updatedAt, YESTERDAY_SCAN_AT);
  // The anchor's own day, so yesterday's Today cannot pass for today's.
  assert.equal(record.periodWindows.today.key, '2026-08-07');

  const seeded = aggregateDevices([record], 0, NOW.getTime());
  assert.equal(seeded.periods.today.totalTokens, 0);
  assert.equal(seeded.periods.month.totalTokens, 30_000);
  assert.equal(seeded.periods.allTime.totalTokens, 900_000);
});

test('an anchor from an earlier month keeps only all-time', () => {
  const record = deviceRecordFromAnchor(
    anchorFixture({ dateKey: '2026-07-31', fullScanAt: '2026-07-31T12:00:00.000Z' }),
    seedOptions()
  );
  const seeded = aggregateDevices([record], 0, NOW.getTime());
  assert.equal(seeded.periods.today.totalTokens, 0);
  assert.equal(seeded.periods.month.totalTokens, 0);
  assert.equal(seeded.periods.allTime.totalTokens, 900_000);
});

test('the collector itself still refuses an anchor from an earlier day', () => {
  // It adds a fresh Today to the anchor's month and all-time, which is only
  // exact on the anchor's own day. The seed opts in; nothing else does.
  const anchor = anchorFixture({ dateKey: '2026-08-07', fullScanAt: YESTERDAY_SCAN_AT });
  const options = { clients: CLIENTS, allTimeSince: ALL_TIME_SINCE, projectsEnabled: true, now: NOW };
  assert.equal(collectorAnchorTrust(anchor, options), null);
  assert.ok(collectorAnchorTrust(anchor, { ...options, allowEarlierDay: true }));
});

test('first-scan previews replace the windows they carry and keep the seed for the rest', () => {
  const seed = deviceRecordFromAnchor(
    anchorFixture({ dateKey: '2026-08-07', fullScanAt: YESTERDAY_SCAN_AT }),
    seedOptions()
  );

  const todayOnly = seedWithColdPreview(seed, { deviceId: 'device-a', today: periodWith(250) }, NOW);
  assert.equal(todayOnly.periodWindows.today.key, '2026-08-08');
  // Still the seed's: the preview has not scanned month yet.
  assert.equal(todayOnly.periodWindows.month.key, '2026-08');
  assert.equal(todayOnly.updatedAt, YESTERDAY_SCAN_AT);
  let shown = aggregateDevices([todayOnly], 0, NOW.getTime());
  assert.equal(shown.periods.today.totalTokens, 250);
  assert.equal(shown.periods.month.totalTokens, 30_000);
  assert.equal(shown.periods.allTime.totalTokens, 900_000);

  const withMonth = seedWithColdPreview(seed, { today: periodWith(250), month: periodWith(41_000) }, NOW);
  shown = aggregateDevices([withMonth], 0, NOW.getTime());
  assert.equal(shown.periods.month.totalTokens, 41_000);
  assert.equal(shown.periods.allTime.totalTokens, 900_000);

  // Composed onto a copy; the seed stays what the next preview is laid over.
  assert.equal(seed.today.totalTokens, 1_000);
  assert.equal(seed.periodWindows.today.key, '2026-08-07');
});

test('a fresh month window replaces an ended one from an earlier month', () => {
  const seed = deviceRecordFromAnchor(
    anchorFixture({ dateKey: '2026-07-31', fullScanAt: '2026-07-31T12:00:00.000Z' }),
    seedOptions()
  );
  const shown = aggregateDevices([
    seedWithColdPreview(seed, { today: periodWith(250), month: periodWith(3_000) }, NOW)
  ], 0, NOW.getTime());
  assert.equal(shown.periods.today.totalTokens, 250);
  assert.equal(shown.periods.month.totalTokens, 3_000);
});

test('an anchor whose capture time cannot be trusted is refused', () => {
  // The timestamp becomes updatedAt and the instant the archive projection is
  // evaluated at, so a snapshot of unknown age must not pass as one taken now.
  assert.equal(deviceRecordFromAnchor(anchorFixture({ fullScanAt: undefined }), seedOptions()), null);
  assert.equal(deviceRecordFromAnchor(anchorFixture({ fullScanAt: 'not-a-timestamp' }), seedOptions()), null);

  const future = new Date(NOW.getTime() + 60_000).toISOString();
  assert.equal(deviceRecordFromAnchor(anchorFixture({ fullScanAt: future }), seedOptions()), null);

  // Old but trustworthy still seeds, and keeps its own timestamp rather than
  // being restamped as fresh.
  const earlier = new Date(NOW.getTime() - 6 * 60 * 60 * 1000).toISOString();
  const record = deviceRecordFromAnchor(anchorFixture({ fullScanAt: earlier }), seedOptions());
  assert.equal(record.updatedAt, earlier);
  assert.equal(record.receivedAt, earlier);
});

test('an anchor the collector would discard is refused here too', () => {
  // Same day, but the config moved. The collector drops this anchor on load, so
  // seeding from it would put the old client set's totals on screen for the
  // length of the first scan and then silently drop them.
  const dropped = deviceRecordFromAnchor(anchorFixture(), seedOptions({ clients: 'claude' }));
  assert.equal(dropped, null);

  const rescoped = deviceRecordFromAnchor(anchorFixture(), seedOptions({ allTimeSince: '2025-01-01' }));
  assert.equal(rescoped, null);

  const reprojected = deviceRecordFromAnchor(anchorFixture(), seedOptions({ projectsEnabled: false }));
  assert.equal(reprojected, null);
});

test('the WSL bundle is summed in, and only while WSL scanning is on', () => {
  // The anchor stores host periods and WSL separately, so a seed that forgot the
  // bundle would read low on Windows and then jump when the first scan lands.
  const wslBundle = { today: periodWith(400), month: periodWith(9_000), allTime: periodWith(100_000) };

  const merged = deviceRecordFromAnchor(anchorFixture({ wslBundle }), seedOptions());
  assert.equal(merged.today.totalTokens, 1_400);
  assert.equal(merged.month.totalTokens, 39_000);
  assert.equal(merged.allTime.totalTokens, 1_000_000);

  const hostOnly = deviceRecordFromAnchor(anchorFixture({ wslBundle }), seedOptions({ wslScanEnabled: false }));
  assert.equal(hostOnly.today.totalTokens, 1_000);
  assert.equal(hostOnly.allTime.totalTokens, 900_000);
});

test('the seeded totals survive aggregation once the UTC day has rolled over', () => {
  // Local 2026-08-08 is still 2026-08-07 in UTC when the anchor is written, so
  // aggregateDevices' fallback comparison would call today's window expired and
  // drop the period entirely, leaving exactly the zero this seeding exists to
  // avoid. periodWindows is what keeps that comparison off the fallback.
  const record = deviceRecordFromAnchor(anchorFixture(), seedOptions());
  assert.equal(record.periodWindows.today.key, '2026-08-08');

  const seeded = aggregateDevices([record], 0, NOW.getTime());
  assert.equal(seeded.periods.today.totalTokens, 1_000);
  assert.equal(seeded.periods.month.totalTokens, 30_000);

  const withoutWindows = { ...record };
  delete withoutWindows.periodWindows;
  const bare = aggregateDevices([withoutWindows], 0, NOW.getTime());
  assert.equal(bare.periods.today.totalTokens, 0, 'guards the fallback this test exists for');
});

test('without a seed, a preview stands alone with windows that start now', () => {
  const preview = { deviceId: 'device-a', updatedAt: NOW.toISOString(), today: periodWith(250) };
  const shown = seedWithColdPreview(preview, preview, NOW);
  assert.equal(shown.periodWindows.today.key, '2026-08-08');
  const aggregate = aggregateDevices([shown], 0, NOW.getTime());
  assert.equal(aggregate.periods.today.totalTokens, 250);
  assert.equal(aggregate.periods.allTime.totalTokens, 0);
});


test('a pricing or tokscale binary change still seeds, but nothing else that moved does', () => {
  const repriced = anchorFixture({
    configFingerprint: configFingerprint(CLIENTS, ALL_TIME_SINCE, true, null, 'deadbeef')
  });
  assert.equal(deviceRecordFromAnchor(repriced, seedOptions()).allTime.totalTokens, 900_000);
  const options = { clients: CLIENTS, allTimeSince: ALL_TIME_SINCE, projectsEnabled: true, now: NOW };
  assert.equal(collectorAnchorTrust(repriced, options), null, 'the collector itself rescans');

  assert.equal(deviceRecordFromAnchor(repriced, seedOptions({ clients: 'claude' })), null);
  assert.equal(deviceRecordFromAnchor(repriced, seedOptions({ projectsEnabled: false })), null);
  // A fingerprint without a pricing revision cannot prove the rest matches.
  assert.equal(deviceRecordFromAnchor(anchorFixture({ configFingerprint: 'claude,codex|2024-01-01|projects:on' }), seedOptions()), null);
});

test('native views of windows that have ended are dropped from an earlier-day seed', () => {
  // The renderer shows these per window without a date of their own.
  const nativeSessions = { today: { 'codex:a': { client: 'codex', totalTokens: 0 } }, month: { 'codex:a': { client: 'codex', totalTokens: 0 } }, allTime: { 'codex:a': { client: 'codex', totalTokens: 0 } } };
  const nativeProjects = { today: { p: { tokens: 12 } }, month: { p: { tokens: 40 } }, allTime: { p: { tokens: 90 } } };

  const yesterday = deviceRecordFromAnchor(
    anchorFixture({ dateKey: '2026-08-07', fullScanAt: YESTERDAY_SCAN_AT, nativeSessions, nativeProjects }),
    seedOptions()
  );
  assert.deepEqual(yesterday.nativeSessions.today, {});
  assert.deepEqual(yesterday.nativeSessions.month, nativeSessions.month);
  assert.deepEqual(yesterday.nativeProjects.today, {});
  assert.deepEqual(yesterday.nativeProjects.allTime, nativeProjects.allTime);

  const lastMonth = deviceRecordFromAnchor(
    anchorFixture({ dateKey: '2026-07-31', fullScanAt: '2026-07-31T12:00:00.000Z', nativeSessions }),
    seedOptions()
  );
  assert.deepEqual(lastMonth.nativeSessions.month, {});
  assert.deepEqual(lastMonth.nativeSessions.allTime, nativeSessions.allTime);
});

test('a cold preview keeps the windows its scan collected in, and brings its limits', () => {
  const seed = deviceRecordFromAnchor(anchorFixture({ dateKey: '2026-08-07', fullScanAt: YESTERDAY_SCAN_AT }), seedOptions());
  const limits = { updatedAt: NOW.toISOString(), providers: [{ provider: 'codex', status: 'ok', windows: [] }] };
  // A scan that started before midnight reports that day even when the preview
  // is shown after it.
  const scanWindows = { today: { key: '2026-08-07', endsAt: new Date(2026, 7, 8).toISOString() }, month: seed.periodWindows.month };
  const shown = seedWithColdPreview(seed, { today: periodWith(250), periodWindows: scanWindows, limits }, NOW);
  assert.equal(shown.periodWindows.today.key, '2026-08-07');
  assert.deepEqual(shown.limits, limits);
  assert.equal(aggregateDevices([shown], 0, NOW.getTime()).periods.today.totalTokens, 0);
});

function withArchive(callback) {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { retainDailyHistory } = require('../../src/shared/dailyHistoryArchive');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anchor-seed-history-'));
  const archivePath = path.join(dir, 'daily-history-calendars.json');
  const day = (date, tokens) => ({
    date,
    activeTimeMs: 0,
    clients: [{ client: 'claude', modelId: 'opus', tokens: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, cost: 1, messages: 1 }]
  });
  try {
    // What the last session's graphs left behind, written the way the collector writes it.
    retainDailyHistory([{ contributions: [day('2026-08-05', 300), day('2026-08-06', 400), day('2026-08-07', 500)] }],
      { path: archivePath, timeZone: 'Asia/Shanghai', todayKey: '2026-08-07' });
    return callback(archivePath, fs);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the seed shows History from the daily archive until the first graph lands', () => {
  withArchive((archivePath, fs) => {
    const before = fs.readFileSync(archivePath, 'utf8');
    const record = deviceRecordFromAnchor(anchorFixture({ dateKey: '2026-08-07' }), seedOptions({
      dailyHistoryArchiveEnabled: true,
      dailyHistoryArchiveOptions: { path: archivePath }
    }));

    assert.equal(record.historyAvailable, true);
    assert.deepEqual(record.history.daily.filter(day => day.tokens > 0).map(day => [day.date, day.tokens]),
      [['2026-08-05', 300], ['2026-08-06', 400], ['2026-08-07', 500]]);
    // Without a fresh graph the archive cannot vouch for every active day.
    assert.equal(record.history.summary.activeDaysComplete, false);
    // What Trends and Home read in local mode.
    const { aggregateHistory } = require('../../src/shared/usage');
    assert.equal(aggregateHistory([record]).daily.reduce((sum, day) => sum + day.tokens, 0), 1_200);
    // Read-only: a seed is not an observation.
    assert.equal(fs.readFileSync(archivePath, 'utf8'), before);
  });
});

test('the seed leaves History to the first scan when History or the archive is off, or the archive is unreadable', () => {
  withArchive((archivePath, fs) => {
    const options = { dailyHistoryArchiveOptions: { path: archivePath } };
    for (const overrides of [
      { ...options },
      { ...options, dailyHistoryArchiveEnabled: true, historyEnabled: false }
    ]) {
      const record = deviceRecordFromAnchor(anchorFixture(), seedOptions(overrides));
      assert.equal(Object.prototype.hasOwnProperty.call(record, 'history'), false);
    }
    fs.writeFileSync(archivePath, '{ not json');
    const record = deviceRecordFromAnchor(anchorFixture(), seedOptions({ ...options, dailyHistoryArchiveEnabled: true }));
    assert.equal(record.today.totalTokens, 1_000, 'an unreadable archive still seeds the totals');
    assert.equal(Object.prototype.hasOwnProperty.call(record, 'history'), false);
  });
});

test('first-scan previews keep the seeded History', () => {
  withArchive((archivePath) => {
    const seed = deviceRecordFromAnchor(anchorFixture(), seedOptions({
      dailyHistoryArchiveEnabled: true,
      dailyHistoryArchiveOptions: { path: archivePath }
    }));
    const record = seedWithColdPreview(seed, { today: periodWith(2_000) }, NOW);
    assert.equal(record.today.totalTokens, 2_000);
    assert.equal(record.history, seed.history);
  });
});

test('a local cold start restores matching native ranges and keeps them through previews', () => {
  const week = normalizePeriod({
    ...periodWith(40),
    sessions: { 'claude:past': { client: 'claude', sessionId: 'past', totalTokens: 40, title: 'Past session' } }
  });
  const nativePastRanges = {
    todayKey: '2026-08-08',
    weekStartsOn: 1,
    starts: { yesterday: '2026-08-07', week: '2026-08-03', last7: '2026-08-02', last30: '2026-07-10' },
    periods: { yesterday: periodWith(10), week, last7: periodWith(60), last30: periodWith(90) },
    codexDotsUsage: false
  };
  const saved = anchorFixture({ nativePastRanges });
  const options = seedOptions({ nativeRangesEnabled: true, weekStartsOn: 1 });
  const record = deviceRecordFromAnchor(saved, options);

  assert.equal(record.nativeRanges?.yesterday?.totalTokens, 10);
  assert.equal(record.nativeRanges?.week?.totalTokens, 1_040);
  assert.equal(record.nativeRanges?.last7?.totalTokens, 1_060);
  assert.equal(record.nativeRanges?.last30?.totalTokens, 1_090);
  assert.deepEqual(record.nativeRangeWindows.yesterday, { start: '2026-08-07', end: '2026-08-07' });
  assert.deepEqual(record.nativeRangeWindows.week, { start: '2026-08-03', end: '2026-08-08' });

  const stats = attachLocalNativeRanges(aggregateDevices([record], 0, NOW.getTime()), record);
  const snapshot = nativeRangeSnapshot('week', stats, { todayKey: '2026-08-08', locale: 'en-GB' });
  assert.equal(snapshot.period.totalTokens, 1_040);
  assert.equal(snapshot.period.sessions['claude:past'].title, 'Past session');

  const preview = seedWithColdPreview(record, { today: periodWith(2_000), periodWindows: record.periodWindows });
  assert.equal(preview.today.totalTokens, 2_000);
  assert.equal(preview.nativeRanges.week.totalTokens, 1_040);

  assert.equal(deviceRecordFromAnchor(saved, { ...options, nativeRangesEnabled: false }).nativeRanges, undefined);
  assert.equal(deviceRecordFromAnchor(saved, { ...options, now: new Date(2026, 7, 9, 10) }).nativeRanges, undefined);
  assert.equal(deviceRecordFromAnchor(saved, { ...options, weekStartsOn: 0 }).nativeRanges, undefined);
  assert.equal(deviceRecordFromAnchor({ ...saved, wslBundle: { allTime: periodWith(5) } }, options).nativeRanges, undefined);
  const windows = { ...options, wslSupported: true };
  const emptyWsl = { today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() };
  const withoutWsl = { ...saved, wslBundle: emptyWsl, wslStatus: { state: 'disabled' } };
  const withoutCoverage = deviceRecordFromAnchor(withoutWsl, windows);
  assert.equal(withoutCoverage.nativeRanges, undefined);
  assert.equal(withoutCoverage.today.totalTokens, 1_000);
  assert.ok(deviceRecordFromAnchor(withoutWsl, { ...windows, wslScanEnabled: false }).nativeRanges);
  const noData = { ...withoutWsl, wslStatus: { state: 'no-data' } };
  assert.ok(deviceRecordFromAnchor(noData, windows).nativeRanges);
  assert.equal(deviceRecordFromAnchor({ ...noData, wslCoverageIncomplete: true }, windows).nativeRanges, undefined);
  const withDots = { ...saved, nativePastRanges: { ...nativePastRanges, codexDotsUsage: true } };
  assert.equal(deviceRecordFromAnchor(withDots, options).nativeRanges, undefined);
  assert.ok(deviceRecordFromAnchor(withDots, { ...options, codexDotsVisible: false }).nativeRanges);
  const legacy = { ...saved, nativePastRanges: { ...nativePastRanges, codexDotsUsage: undefined } };
  assert.equal(deviceRecordFromAnchor(legacy, options).nativeRanges, undefined);
});
