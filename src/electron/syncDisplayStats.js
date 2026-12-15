'use strict';

const { aggregateDevices, normalizeDeviceRecord, normalizePeriod } = require('../shared/usage');
const { isSharedPeriod } = require('../shared/usage/deviceState');
const { deviceHistoryRevision } = require('../shared/history');
const { pickRecentUsageActivity } = require('../shared/trayText');
const { grokBotSessionIdsForMaps } = require('./renderer/sessionRows');

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object || {}, key);
}

// Only the upload needs the daily breakdown. Retained renderer snapshots
// read this device's fixed ranges directly, including their session rows.
function localDisplayRecord({ dailySessionPeriods: _days, ...record }) {
  record.receivedAt = new Date().toISOString();
  return record;
}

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
function attachLocalDailySessions(stats, localDevice) {
  if (!stats || typeof stats !== 'object') return stats;
  delete stats.dailySessionPeriods;
  const days = localDevice?.dailySessionPeriods;
  if (!days || typeof days !== 'object' || Array.isArray(days)) return stats;
  const carried = {};
  for (const [key, period] of Object.entries(days)) {
    if (typeof key === 'string' && period && typeof period === 'object'
      && period.sessions && typeof period.sessions === 'object' && !Array.isArray(period.sessions)) {
      carried[key] = period;
    }
  }
  if (Object.keys(carried).length) stats.dailySessionPeriods = carried;
  // The finish chain attaches the history preview before this helper in every
  // mode, so the same displayed-point contract as the synced path applies here:
  // detail that outcounts its point stays withheld until matching history
  // arrives instead of rendering an entry above the total curve.
  if (!dailyDetailFitsHistory(stats)) delete stats.dailySessionPeriods;
  return stats;
}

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
  if (hasOwn(localDevice, 'nativeSessions')) stats.nativeSessions = localDevice.nativeSessions;
  if (hasOwn(localDevice, 'nativeProjects')) stats.nativeProjects = localDevice.nativeProjects;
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

function attachLocalPresentationNativeViews(stats, options = {}) {
  // The anchor is a presentation fallback, not a completed observation. Once
  // collection succeeds, the live record always owns the overlay.
  const localDevice = options.lastCollectedDevice
    || (options.mode === 'local' ? options.seededLocalDevice : null);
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
function rawAllTime(record) {
  return record.allTime || record.periods?.allTime;
}

function withoutRawAllTimeSessions(record) {
  const stripped = { ...record };
  if (record.allTime?.sessions) stripped.allTime = { ...record.allTime, sessions: {} };
  if (record.periods?.allTime?.sessions) {
    stripped.periods = { ...record.periods, allTime: { ...record.periods.allTime, sessions: {} } };
  }
  return stripped;
}

function normalizeLocalPeriod(period, options) {
  return isSharedPeriod(period) ? cachedPeriod(period, options) : normalizePeriod(period, options);
}

function normalizedLocalSummary(localDevice) {
  let normalized = normalizedLocalSummaries.get(localDevice);
  if (!normalized) {
    normalized = normalizeDeviceRecord(withoutRawAllTimeSessions(localDevice), { normalizePeriod: normalizeLocalPeriod });
    normalizedLocalSummaries.set(localDevice, normalized);
  }
  return normalized;
}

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
function futureActivityAt(period, nowMs) {
  let earliest = Infinity;
  const consider = (observation) => {
    const at = Date.parse(String(observation?.observedAt || ''));
    if (at > nowMs && at < earliest) earliest = at;
  };
  for (const session of Object.values(period.sessions || {})) consider(session?.liveActivity);
  for (const observation of Object.values(period.sessionActivity || {})) consider(observation);
  return earliest;
}

function cachedPeriod(period, options) {
  if (!period || typeof period !== 'object') return normalizePeriod(period, options);
  const projects = options.projectsEnabled !== false ? 'withProjects' : 'withoutProjects';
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

function normalizedHubRecord(record) {
  return normalizeDeviceRecord(record, { normalizePeriod: cachedPeriod });
}

const summaryRecords = new WeakMap();

function withoutAllTimeSessions(record) {
  const allTime = record?.periods?.allTime;
  if (!allTime?.sessions) return record;
  let summary = summaryRecords.get(record);
  if (!summary) {
    summary = { ...record, periods: { ...record.periods, allTime: { ...allTime, sessions: {} } } };
    summaryRecords.set(record, summary);
  }
  return summary;
}

// The attached detail is this device's freshest copy, while the history
// preview it splits still describes the Hub's earlier upload. Detail that
// outcounts its point would render an entry above the untouched total curve —
// a difference the unknown bucket cannot reconcile — so incompatible detail
// stays withheld until matching history arrives. Detail the observations agree
// on (equal or undercounting, which the unknown bucket absorbs) stays attached.
// Only displayed points can be contradicted: the preview truncates the daily
// curve to its most recent rows while the detail covers one day more, so the
// oldest covered day has no point to compare against, and the renderer never
// reads detail for a day or month it does not plot.
function dailyDetailFitsHistory(stats) {
  const days = stats?.dailySessionPeriods;
  const preview = stats?.historyPreview;
  if (!days || !preview) return true;
  const pointTokens = (points, keyPattern, keyField) => {
    const map = new Map();
    for (const point of (Array.isArray(points) ? points : [])) {
      const key = String(point?.[keyField] || '');
      if (keyPattern.test(key)) map.set(key, Math.max(0, Number(point?.tokens) || 0));
    }
    return map;
  };
  const daily = pointTokens(preview.daily, /^\d{4}-\d{2}-\d{2}$/, 'date');
  const monthly = pointTokens(preview.monthly, /^\d{4}-\d{2}$/, 'month');
  const monthDetail = new Map();
  for (const [key, period] of Object.entries(days)) {
    let sum = 0;
    for (const row of Object.values(period?.sessions || {})) {
      sum += Math.max(0, Number(row?.totalTokens) || 0);
    }
    if (daily.has(key) && sum > daily.get(key)) return false;
    const month = key.slice(0, 7);
    monthDetail.set(month, (monthDetail.get(month) || 0) + sum);
  }
  for (const [month, sum] of monthDetail) {
    if (monthly.has(month) && sum > monthly.get(month)) return false;
  }
  return true;
}

function composeLocalSyncStats(hubStats, localDevice, options = {}) {
  if (!localDevice?.deviceId) return hubStats;
  if (hubStats && !Array.isArray(hubStats.devices)) return hubStats;

  const hubDevices = Array.isArray(hubStats?.devices) ? hubStats.devices : [];
  const localDeviceId = String(localDevice.deviceId);
  const previousDevices = new Map(hubDevices.map((device) => [String(device?.deviceId || ''), device]));
  const devices = hubDevices
    .filter((device) => String(device?.deviceId || '') !== localDeviceId)
    .concat(localDevice);
  const hubStaleAfterMs = nonNegativeNumber(hubStats?.staleAfterMs);
  const hasHubStaleAfterMs = hubStaleAfterMs !== null;
  const normalize = (record) => (record === localDevice ? normalizedLocalRecord(localDevice) : normalizedHubRecord(record));
  const summarize = (record) => (record === localDevice
    ? normalizedLocalSummary(localDevice)
    : withoutAllTimeSessions(normalizedHubRecord(record)));
  const nowMs = options.nowMs ?? Date.now();
  const aggregate = aggregateDevices(devices, hubStaleAfterMs ?? 0, nowMs, {
    normalizeRecord: options.allTimeSessions === false ? summarize : normalize,
    copyNormalizedMonthSessions: true
  });

  aggregate.devices = aggregate.devices.map((device) => {
    const previous = previousDevices.get(device.deviceId);
    // The live record replaces this device's receivedAt with the collection
    // time; the Hub's copy is the only proof an upload landed, so it travels
    // alongside for the sync settings panel (null until the Hub has one).
    if (device.deviceId === localDeviceId) {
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

  const displayStats = {
    ...(hubStats || {}),
    updatedAt: new Date(nowMs).toISOString(),
    periods: aggregate.periods,
    devices: aggregate.devices,
    projectsIncomplete: aggregate.projectsIncomplete,
    limits: hasHubStaleAfterMs || !hasOwn(hubStats, 'limits') ? aggregate.limits : hubStats.limits
  };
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
function replayWithActivity(replay, patch, now) {
  return () => projectLocalActivity(replay(), patch, now);
}

// Keep lazy all-time completion tied to the same accounting snapshot while
// refreshing its small local metadata overlay. No aggregation on a heartbeat.
function projectLocalActivity(stats, patch, now = Date.now()) {
  if (!stats) return stats;
  const prior = localActivity.get(stats);
  const observations = new Map((prior?.patch.observations || []).filter((row) =>
    now - Date.parse(row.liveActivity.observedAt) < 30_000).map((row) => [`${row.client}:${row.sessionId}`, row]));
  for (const row of patch.observations) observations.set(`${row.client}:${row.sessionId}`, row);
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

function localActivityPatch(stats) { return localActivity.get(stats)?.patch; }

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
function composeLocalOnlySummary(localDevice, finish, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const compose = (normalizeRecord) => {
    const aggregate = aggregateDevices([localDevice], 0, nowMs, {
      normalizeRecord, copyNormalizedMonthSessions: true
    });
    aggregate.updatedAt = new Date(nowMs).toISOString();
    return finish(aggregate);
  };
  const summary = compose(normalizedLocalSummary);
  completions.set(summary, {
    compose: () => compose(normalizedLocalRecord),
    replay: () => composeLocalOnlySummary(localDevice, finish, { nowMs }),
    complete: null
  });
  return summary;
}

// Only standalone local publications have all inputs to reproduce a pull.
// Hub records and cold previews keep their original snapshot and identity.
function localSnapshotReplay(stats) {
  return completions.get(stats)?.replay;
}

// Any other stats object is already complete and comes back as it is.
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
