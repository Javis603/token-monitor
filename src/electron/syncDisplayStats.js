// @ts-check
'use strict';

const { aggregateDevices, normalizeDeviceRecord, normalizePeriod } = require('../shared/usage');
const { isSharedPeriod } = require('../shared/usage/deviceState');
const { dayKeyAddDays, deviceHistoryRevision, localDayKey } = require('../shared/history');
const { pickRecentUsageActivity } = require('../shared/trayText');
// sessionRows exposes itself through a UMD factory, so its export shape is
// only visible to the type checker through this annotation.
const { grokBotSessionIdsForMaps } = /** @type {{ grokBotSessionIdsForMaps: (visibleMaps: Array<Record<string, unknown> | undefined>, historyMaps?: Array<Record<string, unknown> | undefined>) => string[] }} */ (require('./renderer/sessionRows'));

// Display snapshots are loose records assembled across the collector, History
// and the aggregate; their members are read defensively everywhere.
/** @typedef {Record<string, any>} DisplayRecord */
// One daily detail period as the wire normalizes it: sessions keyed by
// `client:sessionId`, each carrying a non-negative totalTokens.
/** @typedef {{ sessions?: Record<string, { totalTokens?: number } | undefined> | undefined, [key: string]: unknown }} DailyDetailPeriod */

/** @param {Record<string, unknown> | null | undefined} object @param {string} key */
function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object || {}, key);
}

// The retained display record keeps this device's daily session detail: the
// connected-mode composition re-attaches it for the Trends entry split, and
// the map is a frozen shared view, so retention costs one reference — local
// mode's record already retains it. The copy leaves the destination-bound
// summary unstamped and unaliased; uploads serialize the raw summary and
// never pass through here.
/** @param {DisplayRecord} record @returns {DisplayRecord} */
function localDisplayRecord(record) {
  return { ...record, receivedAt: new Date().toISOString() };
}

/** @param {unknown} value @returns {number | null} */
function nonNegativeNumber(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : null;
}

// Local mode only: this machine's native Yesterday / Week / Last 7 days / Last 30 days are
// periods of the same stats, so every presentation step and the session deltas
// treat them like Today and Month. A Hub aggregate spans devices, so ranges
// there use synchronized fixed-range revisions when available.
// there keep coming from History.
// Retained daily session detail rides the device record but Hub aggregates
// discard it, so the local display snapshot carries the current device's copy
// forward for the renderer's entry controls. Only well-formed day entries
// survive; when detail is genuinely unavailable the field stays absent and
// the renderer keeps its Unknown fallback.
/**
 * @param {DisplayRecord | null | undefined} stats
 * @param {{ dailySessionPeriods?: unknown } | null | undefined} localDevice
 * @returns {DisplayRecord | null | undefined}
 */
function attachLocalDailySessions(stats, localDevice) {
  if (!stats || typeof stats !== 'object') return stats;
  delete stats.dailySessionPeriods;
  delete stats.dailySessionPeriodsWithheld;
  const days = localDevice?.dailySessionPeriods;
  if (!days || typeof days !== 'object' || Array.isArray(days)) return stats;
  /** @type {Record<string, DailyDetailPeriod>} */
  const carried = {};
  for (const [key, period] of Object.entries(/** @type {Record<string, DailyDetailPeriod>} */ (days))) {
    if (typeof key === 'string' && period && typeof period === 'object'
      && period.sessions && typeof period.sessions === 'object' && !Array.isArray(period.sessions)) {
      carried[key] = period;
    }
  }
  if (Object.keys(carried).length) stats.dailySessionPeriods = carried;
  // The finish chain attaches the history preview before this helper in every
  // mode, so the same displayed-point contract as the synced path applies here:
  // detail is checked against the points the charts actually plot, and only
  // the days that would outcount such a point stay withheld until matching
  // history arrives instead of rendering an entry above the total curve.
  const compatible = compatibleDailyDetail(stats, stats.dailySessionPeriods);
  if (compatible !== stats.dailySessionPeriods) {
    // Tell a day the guard withheld from a day whose attribution is genuinely
    // gone: a Trends selection whose entry vanished only because its days are
    // withheld must survive until the detail returns (see renderTrends).
    stats.dailySessionPeriodsWithheld = true;
    if (Object.keys(compatible).length) stats.dailySessionPeriods = compatible;
    else delete stats.dailySessionPeriods;
  }
  return stats;
}

/** @param {DisplayRecord | null | undefined} stats @param {DisplayRecord | null | undefined} localDevice @returns {DisplayRecord | null | undefined} */
function attachLocalNativeRanges(stats, localDevice) {
  if (!stats || typeof stats !== 'object') return stats;
  const ranges = localDevice?.nativeRanges;
  const windows = localDevice?.nativeRangeWindows;
  if (!ranges || typeof ranges !== 'object' || !windows || typeof windows !== 'object') return stats;
  stats.periods = { ...stats.periods };
  for (const [name, period] of Object.entries(ranges)) {
    if (period && typeof period === 'object' && windows[name]) stats.periods[name] = period;
  }
  stats.nativeRangeWindows = windows;
  return stats;
}

/** @param {DisplayRecord | null | undefined} stats @param {DisplayRecord | null | undefined} localDevice @returns {DisplayRecord | null | undefined} */
function attachLocalNativeViews(stats, localDevice) {
  if (!stats || typeof stats !== 'object') return stats;
  // Hub aggregates intentionally discard these fields. Remove any accidental
  // legacy copy before overlaying the current local device, so native session
  // data can never look like it came from another device.
  delete stats.nativeSessions;
  delete stats.nativeProjects;
  delete stats.localRecentUsageActivity;
  // Electron-only identity evidence travels with this snapshot, not with the
  // device/Hub record. Look up only current DAY/MONTH ids in captured history;
  // completing the full summary here would defeat lazy all-time composition.
  stats.grokBotSessionIds = grokBotSessionIdsForMaps([
    stats.periods?.today?.sessions, stats.periods?.month?.sessions
  ], [localDevice && rawAllTime(localDevice)?.sessions, stats.periods?.allTime?.sessions]);
  if (hasOwn(localDevice, 'nativeSessions')) stats.nativeSessions = localDevice?.nativeSessions;
  if (hasOwn(localDevice, 'nativeProjects')) stats.nativeProjects = localDevice?.nativeProjects;
  // The tray's recent provider is a local-only presentation projection. Build
  // it here, before the renderer sees cross-device aggregate sessions, and
  // never add it to the device record or Hub payload.
  const activity = pickRecentUsageActivity({
    periods: localDevice?.periods || {
      today: localDevice?.today,
      month: localDevice?.month,
      allTime: localDevice?.allTime
    },
    nativeSessions: localDevice?.nativeSessions
  });
  if (activity) stats.localRecentUsageActivity = activity;
  return stats;
}

/** @param {DisplayRecord | null | undefined} stats @param {{ lastCollectedDevice?: unknown, mode?: unknown, seededLocalDevice?: unknown } | undefined} [options] @returns {DisplayRecord | null | undefined} */
function attachLocalPresentationNativeViews(stats, options = {}) {
  // The anchor is a presentation fallback, not a completed observation. Once
  // collection succeeds, the live record always owns the overlay.
  const localDevice = /** @type {DisplayRecord | null | undefined} */ (
    options.lastCollectedDevice || (options.mode === 'local' ? options.seededLocalDevice : null)
  );
  return attachLocalNativeViews(stats, localDevice);
}

// Each local collection replaces the record rather than mutating it, and every
// Hub event in between recomposes it again. Normalizing it once per record takes
// the largest share of a recompose off the main thread. A summary normalizes the
// record with its all-time session list already emptied: those sessions are
// most of the normalization, and a summary would only drop them afterwards. The
// full normalization then adds just the all-time period to the summary's, so a
// view that completes every summary does not normalize today and month twice.
const normalizedLocalSummaries = new WeakMap();
const normalizedLocalRecords = new WeakMap();

// A local record carries its periods at the top level, a wire record under
// `periods`; normalizeDeviceRecord() reads either, preferring the top level.
/** @param {DisplayRecord | null | undefined} record @returns {DisplayRecord | undefined} */
function rawAllTime(record) {
  return record?.allTime || record?.periods?.allTime;
}

/** @param {DisplayRecord} record @returns {DisplayRecord} */
function withoutRawAllTimeSessions(record) {
  const stripped = { ...record };
  if (record.allTime?.sessions) stripped.allTime = { ...record.allTime, sessions: {} };
  if (record.periods?.allTime?.sessions) {
    stripped.periods = { ...record.periods, allTime: { ...record.periods.allTime, sessions: {} } };
  }
  return stripped;
}

/** @param {Record<string, unknown> | null | undefined} period @param {{ projectsEnabled?: boolean } | undefined} options */
function normalizeLocalPeriod(period, options) {
  return isSharedPeriod(period) ? cachedPeriod(period, options) : normalizePeriod(period, options);
}

/** @param {DisplayRecord} localDevice @returns {DisplayRecord} */
function normalizedLocalSummary(localDevice) {
  let normalized = normalizedLocalSummaries.get(localDevice);
  if (!normalized) {
    normalized = normalizeDeviceRecord(withoutRawAllTimeSessions(localDevice), { normalizePeriod: normalizeLocalPeriod });
    normalizedLocalSummaries.set(localDevice, normalized);
  }
  return normalized;
}

/** @param {DisplayRecord} localDevice @returns {DisplayRecord} */
function normalizedLocalRecord(localDevice) {
  let normalized = normalizedLocalRecords.get(localDevice);
  if (!normalized) {
    const summary = normalizedLocalSummary(localDevice);
    const allTime = normalizeLocalPeriod(rawAllTime(localDevice), { projectsEnabled: summary.projectsEnabled !== false });
    normalized = { ...summary, periods: { ...summary.periods, allTime } };
    normalizedLocalRecords.set(localDevice, normalized);
  }
  return normalized;
}

// The Hub re-sends every device on each event, if only for its new ageMs, so a
// Hub device record is a new object every time. Its periods are not: a delta
// copies only the containers it touches and a freshness event keeps the periods
// it does not re-stamp. Normalizing the periods is most of normalizing a record,
// so reuse it for unchanged Hub periods and read-only local periods alike.
const normalizedPeriods = new WeakMap();

// Normalization judges live-activity observations against a clock: one from a
// peer clock that is ahead counts only once it is no longer in the future. A
// period normalized at one sample therefore matches any clock between that
// sample and the earliest observation it found in the future.
/** @param {DisplayRecord} period @param {number} nowMs */
function futureActivityAt(period, nowMs) {
  let earliest = Infinity;
  /** @param {{ observedAt?: unknown } | undefined} observation */
  const consider = (observation) => {
    const at = Date.parse(String(observation?.observedAt || ''));
    if (at > nowMs && at < earliest) earliest = at;
  };
  for (const session of Object.values(period.sessions || {})) consider(session?.liveActivity);
  for (const observation of Object.values(period.sessionActivity || {})) consider(observation);
  return earliest;
}

/** @param {Record<string, unknown> | null | undefined} period @param {{ projectsEnabled?: boolean } | undefined} options */
function cachedPeriod(period, options) {
  if (!period || typeof period !== 'object') return normalizePeriod(period, options);
  const projects = options?.projectsEnabled !== false ? 'withProjects' : 'withoutProjects';
  let cached = normalizedPeriods.get(period);
  if (!cached) {
    cached = {};
    normalizedPeriods.set(period, cached);
  }
  const nowMs = Date.now();
  const entry = cached[projects];
  if (!entry || nowMs < entry.filledAt || nowMs >= entry.refreshAt) {
    cached[projects] = {
      normalized: normalizePeriod(period, { ...options, nowMs }),
      filledAt: nowMs,
      refreshAt: futureActivityAt(period, nowMs)
    };
  }
  return cached[projects].normalized;
}

/** @param {DisplayRecord} record @returns {DisplayRecord} */
function normalizedHubRecord(record) {
  return normalizeDeviceRecord(record, { normalizePeriod: cachedPeriod });
}

const summaryRecords = new WeakMap();

/** @param {DisplayRecord | undefined} record @returns {DisplayRecord | undefined} */
function withoutAllTimeSessions(record) {
  const allTime = record?.periods?.allTime;
  if (!record || !allTime?.sessions) return record;
  let summary = summaryRecords.get(record);
  if (!summary) {
    summary = { ...record, periods: { ...record.periods, allTime: { ...allTime, sessions: {} } } };
    summaryRecords.set(record, summary);
  }
  return summary;
}

// The attached detail is this device's freshest copy, while the history
// preview it splits still describes the Hub's earlier upload. Detail that
// outcounts a displayed point would render an entry above the untouched total
// curve — a difference the unknown bucket cannot reconcile — so only the days
// that would outcount such a point stay withheld until matching history
// arrives; their compatible neighbours keep their attribution. The points are
// the ones the charts actually plot: the Today chart live-overrides Today with
// the aggregate's current total and zero-fills the window days the preview has
// not reached yet, the month view plots the preview's own daily rows of its
// latest month, and the long-range view plots the monthly rows. A day two
// charts plot at different ages is checked against the freshest of them, and
// the monthly row of the month holding Today is corrected by the same live
// delta, so a stale archive point cannot withhold detail the live chart holds.
// A month whose kept detail still outcounts its corrected row loses the days
// whose own detail exceeds the preview's row for them — or that have no row to
// check against — which are the only ones that can push the month above a row
// its remaining days fit under. Only displayed points can be contradicted:
// detail for a day or month no chart plots never renders, so the preview
// truncating the daily curve below the detail's oldest covered day withholds
// nothing by itself.
/**
 * @param {DisplayRecord | null | undefined} stats
 * @param {Record<string, DailyDetailPeriod> | undefined} days
 * @returns {Record<string, DailyDetailPeriod>}
 */
function compatibleDailyDetail(stats, days) {
  const preview = /** @type {{ daily?: unknown, monthly?: unknown } | null | undefined} */ (stats?.historyPreview);
  if (!days || !preview || typeof preview !== 'object') return days || {};
  /** @type {Map<string, number>} */
  const previewDaily = new Map();
  const dailyRows = Array.isArray(preview.daily) ? preview.daily : [];
  for (const point of dailyRows) {
    const key = String(/** @type {{ date?: unknown }} */ (point)?.date || '');
    if (/^\d{4}-\d{2}-\d{2}$/.test(key)) previewDaily.set(key, Math.max(0, Number(/** @type {{ tokens?: unknown }} */ (point)?.tokens) || 0));
  }
  /** @type {Map<string, number>} */
  const monthly = new Map();
  for (const point of (Array.isArray(preview.monthly) ? preview.monthly : [])) {
    const key = String(/** @type {{ month?: unknown }} */ (point)?.month || '');
    if (/^\d{4}-\d{2}$/.test(key)) monthly.set(key, Math.max(0, Number(/** @type {{ tokens?: unknown }} */ (point)?.tokens) || 0));
  }
  // The Today chart's rolling window (usageCharts' patchTodayBar): Today from
  // the aggregate's live total, every other window day from the preview or
  // zero-filled when the preview has not reached it yet.
  const nowMs = Date.parse(String(stats?.updatedAt || '')) || Date.now();
  const todayKey = localDayKey(new Date(nowMs));
  const periods = /** @type {{ today?: { totalTokens?: unknown } } | undefined} */ (stats?.periods);
  const liveToday = Math.max(0, Number(periods?.today?.totalTokens) || 0);
  const windowPoints = new Map();
  for (let offset = -6; offset <= 0; offset += 1) {
    const key = dayKeyAddDays(todayKey, offset);
    windowPoints.set(key, key === todayKey ? liveToday : (previewDaily.get(key) ?? 0));
  }
  // The month view plots the preview's own daily rows of the preview's latest
  // month, as they are.
  const latestMonth = String(dailyRows[dailyRows.length - 1]?.date || '').slice(0, 7);
  const liveDelta = Math.max(0, liveToday - (previewDaily.get(todayKey) ?? 0));

  /** @type {Record<string, DailyDetailPeriod>} */
  const kept = {};
  /** @type {Map<string, number>} */
  const daySums = new Map();
  /** @type {Map<string, number>} */
  const monthKept = new Map();
  let dropped = false;
  for (const [key, period] of Object.entries(days)) {
    let sum = 0;
    for (const row of Object.values(period?.sessions || {})) {
      sum += Math.max(0, Number(row?.totalTokens) || 0);
    }
    daySums.set(key, sum);
    const point = windowPoints.has(key) ? windowPoints.get(key)
      : (key.slice(0, 7) === latestMonth ? previewDaily.get(key) : undefined);
    if (point !== undefined && sum > point) {
      dropped = true;
      continue;
    }
    kept[key] = period;
    const month = key.slice(0, 7);
    monthKept.set(month, (monthKept.get(month) || 0) + sum);
  }
  // The monthly rows the long-range view plots: a month's kept detail must fit
  // its corrected row. A day whose own detail exceeds the preview's row for it
  // — or that has no row to check against — is the only kind that can push the
  // month above a row its remaining days fit under, so the month loses those.
  for (const [month, sum] of monthKept) {
    const row = monthly.get(month);
    if (row === undefined) continue;
    const allowance = row + (month === todayKey.slice(0, 7) ? liveDelta : 0);
    if (sum <= allowance) continue;
    dropped = true;
    let remaining = sum;
    for (const [key] of Object.entries(days)) {
      if (key.slice(0, 7) !== month || kept[key] === undefined) continue;
      const daySum = daySums.get(key) || 0;
      const previewRow = previewDaily.get(key);
      if (previewRow === undefined || daySum > previewRow) {
        delete kept[key];
        remaining -= daySum;
      }
    }
    if (remaining > allowance) {
      for (const key of Object.keys(kept)) {
        if (key.slice(0, 7) === month) delete kept[key];
      }
    }
  }
  return dropped ? kept : days;
}

/** @param {DisplayRecord | null | undefined} hubStats @param {DisplayRecord | null | undefined} localDevice @param {{ nowMs?: number, allTimeSessions?: boolean } | undefined} [options] @returns {DisplayRecord | null | undefined} */
function composeLocalSyncStats(hubStats, localDevice, options = {}) {
  if (!localDevice?.deviceId) return hubStats;
  if (hubStats && !Array.isArray(hubStats.devices)) return hubStats;

  const hubDevices = /** @type {DisplayRecord[]} */ (Array.isArray(hubStats?.devices) ? hubStats.devices : []);
  const localDeviceId = String(localDevice.deviceId);
  const previousDevices = new Map(hubDevices.map((device) => [String(device?.deviceId || ''), device]));
  const devices = hubDevices
    .filter((device) => String(device?.deviceId || '') !== localDeviceId)
    .concat(localDevice);
  const hubStaleAfterMs = nonNegativeNumber(hubStats?.staleAfterMs);
  const hasHubStaleAfterMs = hubStaleAfterMs !== null;
  /** @param {DisplayRecord} record */
  const normalize = (record) => (record === localDevice ? normalizedLocalRecord(localDevice) : normalizedHubRecord(record));
  /** @param {DisplayRecord} record */
  const summarize = (record) => (record === localDevice
    ? normalizedLocalSummary(localDevice)
    : withoutAllTimeSessions(normalizedHubRecord(record)));
  const nowMs = options.nowMs ?? Date.now();
  // aggregateDevices' inferred shape keeps its containers loose on purpose.
  const aggregate = /** @type {DisplayRecord} */ (aggregateDevices(devices, hubStaleAfterMs ?? 0, nowMs, {
    normalizeRecord: options.allTimeSessions === false ? summarize : normalize,
    copyNormalizedMonthSessions: true
  }));

  aggregate.devices = aggregate.devices.map(/** @param {DisplayRecord} device */ (device) => {
    const previous = previousDevices.get(device.deviceId);
    // The live record replaces this device's receivedAt with the collection
    // time; the Hub's copy is the only proof an upload landed, so it travels
    // alongside for the sync settings panel (null until the Hub has one).
    if (device.deviceId === localDeviceId) {
      /** @type {DisplayRecord} */
      const merged = { ...previous, ...device, hubReceivedAt: previous?.receivedAt || null };
      for (const flag of ['sessionDetailsOmitted', 'allTimeProjectsOmitted', 'allTimeProjectsIncomplete']) {
        if (!hasOwn(device, flag)) delete merged[flag];
      }
      return merged;
    }
    if (!previous) return device;
    if (hasHubStaleAfterMs) return { ...previous, ...device };
    return {
      ...previous,
      ...device,
      stale: previous.stale,
      ageMs: previous.ageMs
    };
  });

  const displayStats = /** @type {DisplayRecord} */ ({
    ...(hubStats || {}),
    updatedAt: new Date(nowMs).toISOString(),
    periods: aggregate.periods,
    devices: aggregate.devices,
    projectsIncomplete: aggregate.projectsIncomplete,
    limits: hasHubStaleAfterMs || !hasOwn(hubStats, 'limits') ? aggregate.limits : hubStats?.limits
  });
  // The local collector can own fresher History than the Hub copy currently
  // represented by its revision. Include that overlay in the display cache key
  // so fixed ranges refetch immediately instead of waiting for the next upload.
  displayStats.deviceHistoryRevision = `${String(
    hubStats?.deviceHistoryRevision || hubStats?.historyRevision || ''
  )}:${deviceHistoryRevision([localDevice])}`;
  attachLocalNativeViews(displayStats, localDevice);
  // The hub-connected modes still collect daily session detail on the local
  // device (the aggregate discards it), so carry this device's copy forward
  // or the Trends entry split has nothing to derive from.
  attachLocalDailySessions(displayStats, localDevice);

  for (const key of ['sessionDetailsOmitted', 'periodProjectsOmitted']) {
    if (hasOwn(aggregate, key)) displayStats[key] = aggregate[key];
    else delete displayStats[key];
  }

  return displayStats;
}

// Most of a recompose is merging this machine's all-time sessions, which no
// per-publish reader needs: the Hub strips them from uploads (#118), so the list
// is only ever shown whole, on request. A publish composes without them, and the
// exporter and the renderer's session list complete that same snapshot when
// they ask. The completion is composed from the publish's own inputs and clock,
// so it agrees with the summary it completes.
const completions = new WeakMap();
const { applyActivityPatch, materializeActivity } = require('../shared/sessionActivityProjection');
const localActivity = new WeakMap();

// Keep this closure separate from the completion that caches the full
// aggregate. A retained heartbeat needs only the base recipe and latest patch.
/** @param {() => DisplayRecord | null | undefined} replay @param {{ observations?: Array<{ liveActivity?: { observedAt?: unknown }, client?: unknown, sessionId?: unknown }> }} patch @param {number} now */
function replayWithActivity(replay, patch, now) {
  return () => projectLocalActivity(replay(), patch, now);
}

// Keep lazy all-time completion tied to the same accounting snapshot while
// refreshing its small local metadata overlay. No aggregation on a heartbeat.
/** @param {DisplayRecord | null | undefined} stats @param {{ observations?: Array<{ liveActivity?: { observedAt?: unknown }, client?: unknown, sessionId?: unknown }> }} patch @param {number} [now] @returns {DisplayRecord | null | undefined} */
function projectLocalActivity(stats, patch, now = Date.now()) {
  if (!stats) return stats;
  const prior = /** @type {{ patch?: { observations?: Array<{ liveActivity?: { observedAt?: unknown }, client?: unknown, sessionId?: unknown }> }, base?: { compose: () => DisplayRecord, replay?: () => DisplayRecord | null | undefined, complete?: DisplayRecord | null } } | undefined} */ (localActivity.get(stats));
  const observations = new Map((prior?.patch?.observations || []).filter((row) =>
    now - Date.parse(String(row.liveActivity?.observedAt || '')) < 30_000).map((row) => [`${row.client}:${row.sessionId}`, row]));
  for (const row of patch.observations || []) observations.set(`${row.client}:${row.sessionId}`, row);
  const merged = { ...patch, observations: [...observations.values()] };
  const next = applyActivityPatch(stats, patch);
  const base = prior?.base || completions.get(stats);
  localActivity.set(next, { base, patch: merged });
  if (base) {
    completions.set(next, {
      compose: () => applyActivityPatch(base.complete ||= base.compose(), merged),
      replay: base.replay && replayWithActivity(base.replay, merged, now),
      complete: null
    });
  }
  return next;
}

/** @param {DisplayRecord | null | undefined} stats @returns {{ observations?: unknown[] } | undefined} */
function localActivityPatch(stats) { return stats ? localActivity.get(stats)?.patch : undefined; }

/** @param {DisplayRecord | null | undefined} hubStats @param {DisplayRecord | null | undefined} localDevice @param {{ nowMs?: number } | undefined} [options] @returns {DisplayRecord | null | undefined} */
function composeLocalSyncSummary(hubStats, localDevice, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const summary = composeLocalSyncStats(hubStats, localDevice, { nowMs, allTimeSessions: false });
  if (summary && summary !== hubStats) {
    completions.set(summary, { compose: () => composeLocalSyncStats(hubStats, localDevice, { nowMs }), complete: null });
  }
  return summary;
}

// Local mode's publish: this machine's record alone, summarised the same way.
// `finish` adds what main layers on top of the aggregate, to the summary now and
// to its completion when that is asked for.
/** @param {DisplayRecord | null | undefined} localDevice @param {(stats: DisplayRecord) => DisplayRecord | null | undefined} finish @param {{ nowMs?: number } | undefined} [options] @returns {DisplayRecord | null | undefined} */
function composeLocalOnlySummary(localDevice, finish, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  /** @param {(record: DisplayRecord) => DisplayRecord} normalizeRecord */
  const compose = (normalizeRecord) => {
    const aggregate = aggregateDevices([localDevice], 0, nowMs, {
      normalizeRecord, copyNormalizedMonthSessions: true
    });
    aggregate.updatedAt = new Date(nowMs).toISOString();
    return finish(aggregate);
  };
  const summary = compose(normalizedLocalSummary);
  if (summary) {
    completions.set(summary, {
      compose: () => compose(normalizedLocalRecord),
      replay: () => composeLocalOnlySummary(localDevice, finish, { nowMs }),
      complete: null
    });
  }
  return summary;
}

// Only standalone local publications have all inputs to reproduce a pull.
// Hub records and cold previews keep their original snapshot and identity.
/** @param {DisplayRecord | null | undefined} stats @returns {(() => DisplayRecord | null | undefined) | undefined} */
function localSnapshotReplay(stats) {
  return stats ? completions.get(stats)?.replay : undefined;
}

// Any other stats object is already complete and comes back as it is.
/** @param {DisplayRecord | null | undefined} stats @returns {DisplayRecord | null | undefined} */
function completeLocalSyncStats(stats) {
  const entry = stats && typeof stats === 'object' ? completions.get(stats) : null;
  if (!entry) return materializeActivity(stats);
  if (!entry.complete) entry.complete = materializeActivity(entry.compose());
  return entry.complete;
}

module.exports = {
  attachLocalDailySessions,
  attachLocalNativeRanges,
  attachLocalNativeViews,
  attachLocalPresentationNativeViews,
  completeLocalSyncStats,
  composeLocalOnlySummary,
  composeLocalSyncStats,
  composeLocalSyncSummary,
  projectLocalActivity,
  localActivityPatch,
  localSnapshotReplay,
  localDisplayRecord
};
