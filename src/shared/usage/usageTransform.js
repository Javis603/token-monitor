'use strict';

const { applyArchivedClientUsage } = require('./clientUsageArchive');
const {
  applySessionDayArchive,
  applySessionUsageArchive,
  normalizeSessionUsageArchive,
  sessionUsageArchiveDate
} = require('./sessionUsageArchive');
const { readSessionUsageArchiveSnapshot } = require('./sessionUsageArchiveStore');
const { applyProjectRollups, projectRollupFromSessions } = require('../usage');

// Every setting project() and transform() read. A transform running on another
// thread is handed exactly these (see usageTransformSettings).
const USAGE_TRANSFORM_SETTING_KEYS = Object.freeze([
  'archivedClientUsage',
  'clients',
  'claudeDesktopSplitEnabled',
  'projectsEnabled',
  'sessionUsageArchiveEnabled'
]);

function usageTransformSettings(settings = {}) {
  const picked = {};
  for (const key of USAGE_TRANSFORM_SETTING_KEYS) {
    if (settings?.[key] !== undefined) picked[key] = settings[key];
  }
  return picked;
}

// Retained legacy data can contain a Month total without exact daily slices.
// Keep publishing the ordinary record if day rows cannot reconstruct its usage.
function dailySessionsCoverSummary(days, summary) {
  const today = summary.periodWindows?.today?.key;
  const windows = {
    ...summary.nativeRangeWindows,
    today: { start: today, end: today },
    month: { start: today?.slice(0, 7) + '-01', end: today }
  };
  // Hub aggregates expose USD to six decimal places. Allow sub-resolution
  // noise from summing the same observations in different orders.
  const costsMatch = (left, right) => Math.abs((left || 0) - (right || 0)) <= 0.0000005;
  for (const [name, window] of Object.entries(windows)) {
    const expected = name === 'today' || name === 'month' ? summary[name] : summary.nativeRanges?.[name];
    if (!expected || !window.end) return false;
    const totals = new Map();
    let tokens = 0;
    let cost = 0;
    for (const [day, period] of Object.entries(days)) {
      if (day < window.start || day > window.end) continue;
      tokens += period.totalTokens;
      cost += period.costUsd || 0;
      for (const [key, row] of Object.entries(period.sessions || {})) {
        const total = totals.get(key) || { tokens: 0, cost: 0 };
        total.tokens += row.totalTokens;
        total.cost += row.costUsd || 0;
        totals.set(key, total);
      }
    }
    const sessions = Object.entries(expected.sessions || {});
    if (tokens !== expected.totalTokens || !costsMatch(cost, expected.costUsd) || totals.size !== sessions.length
      || sessions.some(([key, row]) => {
        const total = totals.get(key);
        return !total || total.tokens !== row.totalTokens || !costsMatch(total.cost, row.costUsd);
      })) return false;
  }
  return true;
}

function projectDailySessionPeriods(days, summary, archive, { projectsEnabled, ...archiveOptions }) {
  if (!days) return;
  const windows = Object.fromEntries(Object.keys(days).map(day => [day, { start: day, end: day }]));
  const restored = archive
    ? applySessionDayArchive({ nativeRanges: days, nativeRangeWindows: windows }, archive, archiveOptions).nativeRanges
    : days;
  if (dailySessionsCoverSummary(restored, summary)) {
    summary.dailySessionPeriods = Object.fromEntries(Object.entries(restored).map(([day, period]) => [day, {
      ...period,
      projects: projectsEnabled === false ? {} : projectRollupFromSessions(period.sessions)
    }]));
  } else {
    delete summary.dailySessionPeriods;
  }
}

// The widget's usage transform: every collected summary passes through here on
// its way to DeviceState. It owns the in-memory session archive and reads the
// settings it depends on through `getSettings()` at call time, so it holds no
// reference into the main process and can run wherever the collector runs.
function createUsageTransform(options = {}) {
  const store = options.store;
  const getSettings = options.getSettings || (() => ({}));
  const isExternalAgentActive = options.isExternalAgentActive || (() => false);
  const readSnapshot = options.readSnapshot || store?.snapshot || readSessionUsageArchiveSnapshot;
  const onCaptureFailure = options.onCaptureFailure || (() => {});
  const log = options.log || ((message) => console.log(message));
  let sessionArchive = null;
  let lastUpdate = {
    at: null,
    durationMs: null,
    failureCode: null
  };

  function ensureLoaded() {
    if (sessionArchive) return sessionArchive;
    try {
      // The headless agent owns migration and pruning while its PID is active.
      // Anchor projection must not turn Electron into a second archive writer.
      sessionArchive = isExternalAgentActive()
        ? readSnapshot({ strict: true })
        : store.read();
    } catch (error) {
      log(`[session-archive] read failed: ${error.message}`);
      throw error;
    }
    return sessionArchive;
  }

  function capture(summary, now) {
    const startedAt = Date.now();
    const finish = (failureCode = null) => {
      lastUpdate = {
        at: new Date().toISOString(),
        durationMs: Math.max(0, Date.now() - startedAt),
        failureCode
      };
    };
    try {
      const result = store.capture(summary, now);
      if (result.error) throw result.error;
      sessionArchive = result.archive;
    } catch (error) {
      finish('archive-write-failed');
      onCaptureFailure(error);
      log(`[session-archive] write failed: ${error.message}`);
      // A loaded object may be stale or contain an uncommitted mutation. Do
      // not project it as a successful tick; DeviceState keeps its usagePart.
      throw error;
    }
    finish();
    return sessionArchive;
  }

  // Read-only projection of both archives onto a summary. Un-tracked clients and
  // retained sessions add to the period totals, not just to the breakdowns, so
  // anything rendered without this reads low. Takes the session archive as an
  // argument because capturing into it is a separate decision, see below.
  function projectSummary(summary, archive, now, live = false) {
    const settings = getSettings() || {};
    const archiveOptions = {
      now,
      canonical: true,
      activeClients: settings.clients,
      claudeDesktopSplitEnabled: settings.claudeDesktopSplitEnabled !== false
    };
    // Past-day sessions are capture input only; dailySessionPeriods is rebuilt below.
    const { nativeRangeDays: _days, dailySessionPeriods: days, ...published } = summary;
    const withArchivedClients = applyArchivedClientUsage(published, settings.archivedClientUsage, {
      activeClients: settings.clients,
      ...archiveOptions,
      shareSessions: true,
      canonicalSummary: live
    });
    const visibleSummary = settings.sessionUsageArchiveEnabled === false
      ? withArchivedClients
      : applySessionDayArchive(applySessionUsageArchive(withArchivedClients, archive, {
          ...archiveOptions,
          canonical: true,
          canonicalSummary: true,
          mutate: true,
          shareSessions: live
        }), archive, archiveOptions);
    delete visibleSummary.sessionUsageArchiveFullScan;
    projectDailySessionPeriods(days, visibleSummary,
      settings.sessionUsageArchiveEnabled === false ? null : archive,
      { ...archiveOptions, projectsEnabled: settings.projectsEnabled });
    return settings.projectsEnabled === false ? visibleSummary : applyProjectRollups(visibleSummary);
  }

  // Public project() may receive disk-loaded anchors and hand its return value
  // outside DeviceState, so only live transform() opts into canonical sharing.
  const project = (summary, archive, now) => projectSummary(summary, archive, now, false);

  function transform(summary, _reason, meta = {}) {
    const now = sessionUsageArchiveDate(summary);
    if (getSettings()?.sessionUsageArchiveEnabled === false) return projectSummary(summary, null, now, meta.preview !== true);
    if (meta.preview === true) return projectSummary(summary, readSnapshot({ strict: true }), now, false);
    if (isExternalAgentActive()) {
      try {
        sessionArchive = store.refresh(now, { strict: true });
      } catch (error) {
        log(`[session-archive] refresh failed: ${error.message}`);
        throw error;
      }
      return projectSummary(summary, sessionArchive, now, true);
    }
    return projectSummary(summary, capture(summary, now), now, true);
  }

  return {
    ensureLoaded,
    project,
    transform,
    // Drops the in-memory copy, so the next use reads the store again.
    forget() {
      sessionArchive = null;
    },
    // Unlike forget(), also drops the store's owning reference and connection.
    // The same transform can safely load again if collection falls back here.
    release() {
      sessionArchive = null;
      store.release();
    },
    // For a store that was just cleared: the empty archive is what it now holds.
    reset() {
      sessionArchive = normalizeSessionUsageArchive({});
    },
    getState() {
      return {
        loaded: sessionArchive !== null,
        sessionCount: sessionArchive !== null ? Object.keys(sessionArchive?.sessions || {}).length : null,
        lastUpdate
      };
    }
  };
}

module.exports = {
  USAGE_TRANSFORM_SETTING_KEYS,
  createUsageTransform,
  projectDailySessionPeriods,
  usageTransformSettings
};
