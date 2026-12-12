'use strict';

const { archivedHistory, collectorAnchorTrust, composeNativeRanges, computePeriodWindows, matchingNativePastRanges } = require('./collector');
const { composeRolling24h } = require('./usage/rolling24h');
const { mergePeriods } = require('./usage');
const { filterReasonixSyntheticSessions } = require('./providers/reasonix/sessionGuard');

// The collector persists every full scan to collector-anchor.json so it can
// derive month/allTime from a `--today` scan after a restart. A widget cold
// start reuses that same file for a second purpose: putting real numbers on
// screen immediately instead of zeros for the length of the first full scan
// (today + month + `--since allTimeSince`, run serially to avoid the CPU spike
// from issue #15).
//
// Whether the anchor may be reused at all is collectorAnchorTrust's call, shared
// with startCollector so the two cannot drift: an anchor the collector is about
// to discard would otherwise show the previous configuration's totals for a
// minute and then drop them, which reads as a counting bug rather than a seed
// being replaced. Seeding then adds one rule of its own, below. Unlike the
// collector, the seed also takes an anchor from an earlier day: the record keeps
// that day's windows, so aggregation drops a Today (and a Month) that has since
// ended, the way it does for any device that last reported before midnight. It
// also takes one from before a pricing or tokscale binary change (every app
// update is one): the tokens are last-known values like the rest, and the
// costs are the previous prices' until the first scan reprices them.
// Returns a device record, or null when the anchor cannot be used.
function deviceRecordFromAnchor(saved, options = {}) {
  const {
    envelope = {},
    clients = '',
    allTimeSince = '',
    projectsEnabled = true,
    customScanPaths = null,
    sourcePlatform,
    wslScanEnabled = false,
    wslSupported = false,
    hostname = '',
    platform = '',
    nativeRangesEnabled = false,
    weekStartsOn = 1,
    codexDotsVisible = true,
    historyEnabled = true,
    dailyHistoryArchiveEnabled = false,
    dailyHistoryArchiveOptions = {},
    now = new Date()
  } = options;
  const trust = collectorAnchorTrust(saved, { ...options, platform: sourcePlatform || process.platform, clients, allTimeSince, projectsEnabled, customScanPaths, now, allowEarlierDay: true, allowRepricing: true });
  if (!trust) return null;
  const anchorDay = /^(\d{4})-(\d{2})-(\d{2})$/.exec(saved.dateKey);
  if (!anchorDay) return null;
  const anchorWindows = computePeriodWindows(new Date(Number(anchorDay[1]), Number(anchorDay[2]) - 1, Number(anchorDay[3])));
  // Native views are shown per window with no date of their own, so an ended
  // window's views are dropped here rather than left to aggregation.
  const currentWindows = computePeriodWindows(now);
  const ended = ['today', 'month'].filter(period => anchorWindows[period].key !== currentWindows[period].key);
  // Upgrades can reopen an anchor with Reasonix's retired native rows.
  // Their Tokscale totals are already in the ordinary periods.
  const nativeView = (view, cleanMap) => {
    if (!view || typeof view !== 'object') return view;
    const periods = Object.fromEntries(Object.entries(view).map(([period, rows]) => [period, cleanMap(rows)]));
    for (const period of ended) periods[period] = {};
    return periods;
  };
  const cleanNativeProjects = rows => (rows && typeof rows === 'object'
    ? Object.fromEntries(Object.entries(rows).filter(([, project]) => !Object.hasOwn(project?.clients || {}, 'reasonix')))
    : rows);
  // The seed's own rule, and the one place it is stricter than the collector.
  // A capture time the collector cannot trust only costs it a full scan, but
  // here that timestamp becomes the record's updatedAt and the instant the
  // archive projection is evaluated at, so a snapshot of unknown age must not
  // be presented as one taken now.
  if (trust.capturedAtMs === null) return null;
  // The anchor keeps host periods and the WSL bundle apart, the way
  // collectUsageOnce does before summing them. Both were written by the same
  // full scan, so all three windows are safe to merge.
  const wsl = wslScanEnabled === true ? saved.wslBundle : null;
  const cleanPeriod = (period) => {
    if (!period || typeof period !== 'object' || !Object.prototype.hasOwnProperty.call(period, 'sessions')) return period;
    const sessions = filterReasonixSyntheticSessions(period.sessions);
    return sessions === period.sessions ? period : { ...period, sessions };
  };
  const withWsl = (period, wslPeriod) => cleanPeriod(wslPeriod ? mergePeriods(period, wslPeriod) : period);
  // Mirrors collectUsageOnce: a non-Windows host reports no WSL status at all,
  // a Windows host with scanning off reports it as disabled rather than absent,
  // and otherwise the anchor's own snapshot stands until the first scan. Absent
  // and disabled are different states downstream, so the distinction is kept.
  const wslStatus = !wslSupported
    ? null
    : wslScanEnabled !== true
      ? { state: 'disabled', detected: [], withData: [] }
      : (saved.wslStatus || null);
  const trackedClients = String(clients || '').split(',').filter(Boolean);
  // An empty WSL bundle captured with scanning disabled does not establish
  // coverage after the setting is enabled. The regular seed still stands.
  const wslCoverageKnown = !wslSupported || !wslScanEnabled
    || Boolean(wsl?.allTime && wslStatus?.state && wslStatus.state !== 'disabled');
  const pastRanges = nativeRangesEnabled && wslCoverageKnown
    ? matchingNativePastRanges(saved.nativePastRanges, currentWindows.today.key, weekStartsOn)
    : null;
  const nativeRangeSnapshot = composeNativeRanges(pastRanges, saved.today, {
    allTimeSince,
    wslAllTime: wsl?.allTime,
    // Legacy anchors do not say whether the last scan included Dots usage.
    codexDotsUsage: codexDotsVisible && trackedClients.includes('codex') && pastRanges?.codexDotsUsage !== false
  });
  for (const [name, period] of Object.entries(nativeRangeSnapshot?.nativeRanges || {})) {
    nativeRangeSnapshot.nativeRanges[name] = cleanPeriod(period);
  }
  const rolling24hSnapshot = pastRanges?.periods?.yesterday
    ? composeRolling24h({
      yesterday: pastRanges.periods.yesterday,
      yesterdayHourly: saved.yesterdayHourly || null,
      today: saved.today,
      now,
      allTimeSince,
      wslAllTime: wsl?.allTime,
      codexDotsUsage: codexDotsVisible && trackedClients.includes('codex') && pastRanges?.codexDotsUsage !== false,
      projectsEnabled
    }) : null;
  if (rolling24hSnapshot?.rolling24hPeriod) {
    rolling24hSnapshot.rolling24hPeriod = cleanPeriod(rolling24hSnapshot.rolling24hPeriod);
  }
  const at = new Date(trust.capturedAtMs).toISOString();
  // History waits for `tokscale graph`, which runs after all three windows. The
  // daily archive already holds every day the last graphs saw, so show that in
  // the meantime. It is read for today's calendar, not the anchor's. An archive
  // that cannot be read leaves History to the first scan, as before.
  let history = null;
  if (historyEnabled !== false && dailyHistoryArchiveEnabled === true) {
    try {
      history = archivedHistory({
        ...dailyHistoryArchiveOptions,
        timeZone: currentWindows.timeZone,
        todayKey: currentWindows.today.key
      });
    } catch (_) {
      history = null;
    }
  }
  return {
    ...envelope,
    hostname,
    platform,
    updatedAt: at,
    receivedAt: at,
    trackedClients,
    // Both drive UI beyond the totals: projectsEnabled decides whether the
    // all-time project breakdown is flagged incomplete, wslStatus feeds the
    // attribution panel. Leaving them off makes the seed a record that looks
    // subtly unlike the one replacing it.
    projectsEnabled,
    ...(wslStatus ? { wslStatus } : {}),
    // Required, not decorative. Without them aggregateDevices falls back to
    // comparing UTC days, and anywhere ahead of UTC a local day that has not
    // rolled over in UTC yet reads as an expired window: today's tokens get
    // dropped and the card shows the zero this whole path exists to avoid.
    // They are the anchor's own day, not now: an earlier day's Today must read
    // as ended rather than as today's.
    periodWindows: anchorWindows,
    today: withWsl(saved.today, wsl?.today),
    month: withWsl(saved.month, wsl?.month),
    allTime: withWsl(saved.allTime, wsl?.allTime),
    ...(Object.prototype.hasOwnProperty.call(saved, 'nativeSessions') ? { nativeSessions: nativeView(saved.nativeSessions, filterReasonixSyntheticSessions) } : {}),
    ...(Object.prototype.hasOwnProperty.call(saved, 'nativeProjects') ? { nativeProjects: nativeView(saved.nativeProjects, cleanNativeProjects) } : {}),
    ...nativeRangeSnapshot,
    ...rolling24hSnapshot,
    ...(history ? { historyAvailable: true, history } : {})
  };
}

// The first scan of a run publishes nothing until all three windows are in, so
// a Today-only preview would otherwise wait behind the much slower all-time
// scan. Each window the preview has replaces the seed's, with the window the
// scan collected it in, and the rest stay the seed's last known values until the
// complete record replaces the lot. Limits fetched meanwhile come along. Without
// a seed, pass the preview as its own base. Display only; the seed's windows are
// never summed with the preview's.
function seedWithColdPreview(seed, preview, now = new Date()) {
  const windows = preview?.periodWindows || computePeriodWindows(now);
  const record = { ...seed, periodWindows: { ...seed.periodWindows } };
  if (Object.prototype.hasOwnProperty.call(preview || {}, 'limits')) record.limits = preview.limits;
  for (const period of ['today', 'month', 'allTime']) {
    if (!Object.prototype.hasOwnProperty.call(preview || {}, period)) continue;
    record[period] = preview[period];
    if (windows[period]) record.periodWindows[period] = windows[period];
  }
  return record;
}

module.exports = {
  deviceRecordFromAnchor,
  seedWithColdPreview
};
