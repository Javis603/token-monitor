'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { PERIODS, mergePeriods, normalizeClientName, normalizePeriod } = require('../usage');
const { isSessionReasoningEffortClient } = require('../sessionLive');
const {
  archivedSessionInput,
  cloneJson,
  hasSummaryPeriod,
  localDay,
  localMonth,
  numberValue,
  periodFor,
  targetPeriod,
  toDate
} = require('../archiveHelpers');
const { readJson, sharedDataDir, writeJsonAtomic } = require('../config');
const { normalizeUsageTimeZone, zonedUsageDay } = require('../usageCalendar');
const { filterReasonixSyntheticSessions, isReasonixSyntheticSession } = require('../providers/reasonix/sessionGuard');
const { isForkEraPromaSession } = require('../providers/proma/sessionGuard');
const { CLIENT_IDENTITY_GENERATION, isPreSplitEntry, splitClientIdFor } = require('../clientIdentitySplits');
const { resolveOmpForkParents } = require('../providers/omp/archiveReconciliation');
const {
  isLegacyCursorEntry,
  legacyCursorLookup,
  supersedingCursorSessionId
} = require('../providers/cursor/sessionGuard');

// Daily Hub detail includes the 30th day before Today for 31-day months.
const SESSION_DAY_RETENTION = 31;
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function dayKeyAddDays(key, delta) {
  const date = new Date(`${key}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

function oldestRetainedDay(day) {
  return dayKeyAddDays(day, -(SESSION_DAY_RETENTION - 1));
}

function reportingCalendar(record, now) {
  const systemTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return {
    day: record?.periodWindows?.today?.key || localDay(now),
    timeZone: record?.periodWindows?.timeZone || systemTimeZone,
    systemTimeZone
  };
}

function sessionUsageArchiveDate(deviceRecord, fallback = new Date()) {
  const collectedAt = new Date(deviceRecord?.updatedAt || '');
  return Number.isNaN(collectedAt.getTime()) ? toDate(fallback) : collectedAt;
}

// A capture asks for the key of every session in the tick, and building it
// means normalizing a one-session period. The answer depends on nothing but the
// two strings, so it is kept; the bound only matters to a process that runs for
// months without restarting.
const SESSION_KEY_CACHE_LIMIT = 50000;
const sessionKeyCache = new Map();

function sessionKey(client, sessionId) {
  if (typeof client !== 'string' || typeof sessionId !== 'string') return computeSessionKey(client, sessionId);
  const cacheKey = `${client}\u0000${sessionId}`;
  if (sessionKeyCache.has(cacheKey)) return sessionKeyCache.get(cacheKey);
  const key = computeSessionKey(client, sessionId);
  if (sessionKeyCache.size >= SESSION_KEY_CACHE_LIMIT) sessionKeyCache.clear();
  sessionKeyCache.set(cacheKey, key);
  return key;
}

function computeSessionKey(client, sessionId) {
  const normalized = normalizePeriod({
    sessions: {
      candidate: { client, sessionId, totalTokens: 1 }
    }
  });
  const session = Object.values(normalized.sessions)[0];
  return session ? `${session.client}:${session.sessionId}` : null;
}

function isPlainRecord(value) {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Compare persisted session shapes structurally rather than by prototype:
// normalized sessions carry null-prototype maps (such as modelTokenComponents),
// whereas JSON-cloned and anchor-loaded rows carry Object.prototype.
function sameJsonValue(left, right) {
  if (left === right) return true;
  if (typeof left === 'number' && typeof right === 'number') return Number.isNaN(left) && Number.isNaN(right);
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  const leftArray = Array.isArray(left);
  if (leftArray !== Array.isArray(right)) return false;
  if (leftArray) {
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) {
      if (!sameJsonValue(left[i], right[i])) return false;
    }
    return true;
  }
  if (!isPlainRecord(left) || !isPlainRecord(right)) return isDeepStrictEqual(left, right);
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (!Object.hasOwn(right, key) || !sameJsonValue(left[key], right[key])) return false;
  }
  return true;
}

function sameJson(left, right) {
  return sameJsonValue(left || null, right || null);
}

function normalizedSessionFrom(value, fallbackKey) {
  if (isReasonixSyntheticSession(value, fallbackKey)) return null;
  const period = normalizePeriod({ sessions: { [fallbackKey || 'session']: value } });
  return Object.values(period.sessions)[0] || null;
}

function hasSessionUsage(session) {
  return numberValue(session?.totalTokens) > 0 || numberValue(session?.costUsd) > 0;
}

// A title/catalog miss on an unchanged observation is not a new turn. Keep
// its saved setting, but never fill an explicit clear or a newer observation.
function sessionWithRetainedSettings(session, previous) {
  const timestamp = Date.parse(session.lastUsedAt);
  if (!previous || !Number.isFinite(timestamp) || timestamp !== Date.parse(previous.lastUsedAt)) return session;
  const retained = {};
  for (const field of ['latestModel', ...(isSessionReasoningEffortClient(session.client) ? ['reasoningEffort'] : [])]) {
    if (!Object.hasOwn(session, field) && Object.hasOwn(previous, field)) retained[field] = previous[field];
  }
  return Object.keys(retained).length ? { ...session, ...retained } : session;
}

function normalizeObservations(rawEntry, rawKey, identity, periodNames = PERIODS) {
  const rawPeriods = rawEntry.periods && typeof rawEntry.periods === 'object' ? rawEntry.periods : rawEntry;
  const entry = {
    capturedAt: toDate(rawEntry.capturedAt).toISOString(),
    day: String(rawEntry.day || localDay(rawEntry.capturedAt)),
    month: String(rawEntry.month || localMonth(rawEntry.capturedAt)),
    ...(typeof rawEntry.timeZone === 'string' && rawEntry.timeZone ? { timeZone: rawEntry.timeZone } : {}),
    periodWindows: {},
    periods: {}
  };
  for (const [day, rawDay] of Object.entries(rawEntry.days && typeof rawEntry.days === 'object' ? rawEntry.days : {})) {
    const session = DAY_KEY_RE.test(day) ? normalizedSessionFrom(rawDay?.session, rawKey) : null;
    if (!session || (!hasSessionUsage(session) && rawDay.session?.totalTokens !== 0) || !sessionKey(session.client, session.sessionId)) continue;
    delete session.liveActivity;
    delete session.waitingForInput;
    identity.client = session.client;
    identity.sessionId = session.sessionId;
    (entry.days ||= {})[day] = {
      capturedAt: toDate(rawDay.capturedAt || rawEntry.capturedAt).toISOString(), session,
      ...(rawDay.timeZone ? { timeZone: rawDay.timeZone } : {})
    };
  }

  for (const periodName of periodNames) {
    const session = normalizedSessionFrom(rawPeriods?.[periodName], rawKey);
    if (!session || isReasonixSyntheticSession(session, rawKey)
      || !hasSessionUsage(session) && rawPeriods?.[periodName]?.totalTokens !== 0) continue;
    delete session.liveActivity;
    delete session.waitingForInput;
    const key = sessionKey(session.client, session.sessionId);
    if (!key) continue;
    identity.client = session.client;
    identity.sessionId = session.sessionId;
    entry.periods[periodName] = session;
    const rawWindow = rawEntry.periodWindows?.[periodName] || {};
    entry.periodWindows[periodName] = {
      capturedAt: toDate(rawWindow.capturedAt || rawEntry.capturedAt).toISOString(),
      ...(rawWindow.timeZone ? { timeZone: rawWindow.timeZone, endsAt: rawWindow.endsAt } : {})
    };
    if (periodName === 'today') entry.periodWindows[periodName].day = String(rawWindow.day || rawEntry.day || localDay(rawEntry.capturedAt));
    if (periodName === 'month') entry.periodWindows[periodName].month = String(rawWindow.month || rawEntry.month || localMonth(rawEntry.capturedAt));
  }
  return entry;
}

function mergePeriodObservation(previous, entry, name, preferIncoming) {
  if (!entry.periods[name]) return;
  const before = Date.parse(previous.periodWindows[name]?.capturedAt || previous.capturedAt) || 0;
  const after = Date.parse(entry.periodWindows[name]?.capturedAt || entry.capturedAt) || 0;
  if (previous.periods[name] && (before > after || before === after && !preferIncoming)) return;
  previous.periods[name] = entry.periods[name];
  previous.periodWindows[name] = entry.periodWindows[name];
}

function mergeCalendarObservations(previous, entry, preferIncoming) {
  for (const name of ['today', 'month']) mergePeriodObservation(previous, entry, name, preferIncoming);
  for (const [day, value] of Object.entries(entry.days || {})) {
    const kept = previous.days?.[day];
    if (kept && (kept.capturedAt > value.capturedAt || kept.capturedAt === value.capturedAt && !preferIncoming)) continue;
    (previous.days ||= {})[day] = value;
  }
}

function normalizeSessionUsageArchive(value) {
  const source = value?.sessions && typeof value.sessions === 'object' ? value.sessions : value;
  const normalized = { version: 1, sessions: {} };
  if (!source || typeof source !== 'object') return normalized;
  for (const [rawKey, rawEntry] of Object.entries(source)) {
    if (!rawEntry || typeof rawEntry !== 'object' || isReasonixSyntheticSession(rawEntry, rawKey)) continue;
    const entry = { client: '', sessionId: '' };
    Object.assign(entry, normalizeObservations(rawEntry, rawKey, entry));
    if (rawEntry.clientIdentityGeneration !== undefined) entry.clientIdentityGeneration = numberValue(rawEntry.clientIdentityGeneration);
    for (const [zone, rawScope] of Object.entries(rawEntry.calendars || {})) {
      if (!zone || !rawScope || typeof rawScope !== 'object') continue;
      const scope = normalizeObservations({ ...rawScope, timeZone: zone }, rawKey, entry, ['today', 'month']);
      if (!scope.days && !Object.keys(scope.periods).length) continue;
      (entry.calendars ||= Object.create(null))[zone] = scope;
    }
    if (!entry.client || !entry.sessionId) continue;
    const supersededBy = sessionKey('cursor', String(rawEntry.supersededBy || '').replace(/^cursor:/, ''));
    if (rawEntry.supersededBy && supersededBy && isLegacyCursorEntry(entry)) entry.supersededBy = supersededBy;
    if (entry.client === 'pi' && isPreSplitEntry(entry) && typeof rawEntry.supersededBy === 'string'
      && rawEntry.supersededBy.startsWith('omp:')) {
      const parent = sessionKey('omp', rawEntry.supersededBy.slice(4));
      if (parent) entry.supersededBy = parent;
    }
    const key = `${entry.client}:${entry.sessionId}`;
    const previous = normalized.sessions[key];
    if (!previous) {
      normalized.sessions[key] = entry;
      continue;
    }
    // Released aliases can share an identity. Resolve timestamps in each calendar.
    const preferIncoming = rawKey === key;
    const systemTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    mergePeriodObservation(previous, entry, 'allTime', preferIncoming);
    if (entry.days || entry.periods.today || entry.periods.month) {
      const rootZone = entry.timeZone || systemTimeZone;
      mergeCalendarObservations(calendarObservations(previous, rootZone, systemTimeZone, true), entry, preferIncoming);
    }
    for (const [zone, scope] of Object.entries(entry.calendars || {})) {
      mergeCalendarObservations(calendarObservations(previous, zone, systemTimeZone, true), scope, preferIncoming);
    }
    if (entry.capturedAt > previous.capturedAt) previous.capturedAt = entry.capturedAt;
  }
  return normalized;
}

function canonicalSessionUsageArchive(value) {
  if (value?.version === 1 && value.sessions && typeof value.sessions === 'object') return value;
  return normalizeSessionUsageArchive(value);
}

// One SQLite row per session. Its original calendar and All Time stay at the
// root, and a different calendar gets its own rolling periods and dated rows.
function calendarObservations(entry, timeZone, systemTimeZone, write = false) {
  if (!entry) return undefined;
  const scoped = entry.calendars?.[timeZone];
  if (scoped) return scoped;
  if (write && !entry.timeZone) entry.timeZone = systemTimeZone;
  if ((entry.timeZone || systemTimeZone) === timeZone) return entry;
  if (!write) return undefined;
  const calendars = entry.calendars ||= Object.create(null);
  return calendars[timeZone] ||= { timeZone, periods: {}, periodWindows: {} };
}

function rollingObservation(entry, scoped, periodName, timeZone) {
  if (scoped?.periods?.[periodName]) return scoped;
  // A legacy writer can leave a tagged window at the root while a new scope fills in.
  return entry.periodWindows?.[periodName]?.timeZone === timeZone ? entry : undefined;
}

function retainEndedToday(entry, oldestDay, systemTimeZone) {
  const window = entry.periodWindows.today;
  const day = window?.day || entry.day;
  if (!day || day < oldestDay || !entry.periods.today) return;
  const capturedAt = window?.capturedAt || entry.capturedAt;
  const kept = entry.days?.[day];
  const fallbackZone = entry.timeZone || systemTimeZone;
  const sameCalendar = kept && (kept.timeZone || fallbackZone) === (window?.timeZone || fallbackZone);
  if (sameCalendar && kept.capturedAt >= capturedAt) return;
  if (kept && !sameCalendar && !hasSessionUsage(entry.periods.today)) return;
  (entry.days ||= {})[day] = {
    capturedAt, session: entry.periods.today, ...(window?.timeZone ? { timeZone: window.timeZone } : {})
  };
}

function pruneExpiredSessionUsagePeriods(archive, capturedAt, changedKeys) {
  const day = localDay(capturedAt);
  const month = day.slice(0, 7);
  const midnight = new Date(capturedAt);
  midnight.setHours(0, 0, 0, 0);
  const boundary = midnight.toISOString();
  const advancesDay = !archive.prunedDay || archive.prunedDay < day;
  const advancesBoundary = !archive.prunedBefore || archive.prunedBefore < boundary;
  // Collector snapshots can finish out of order across processes. A stale
  // snapshot must never move the pruning frontier backwards.
  const pruneDay = advancesDay || advancesBoundary;
  const pruneMonth = !archive.prunedMonth || archive.prunedMonth < month;
  if (!pruneDay && !pruneMonth) return;

  const systemTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const days = new Map([[systemTimeZone, day]]);
  const cutoffs = new Map([[systemTimeZone, oldestRetainedDay(day)]]);
  const dayFor = (zone) => {
    // An observation ages out in the same calendar that wrote its date.
    if (!days.has(zone)) {
      const valid = normalizeUsageTimeZone(zone);
      days.set(zone, valid ? zonedUsageDay(capturedAt, valid) : day);
    }
    return days.get(zone);
  };
  const cutoffFor = (zone) => {
    if (!cutoffs.has(zone)) cutoffs.set(zone, oldestRetainedDay(dayFor(zone)));
    return cutoffs.get(zone);
  };
  function pruneObservations(entry) {
    let changed = false;
    const zone = entry.timeZone || systemTimeZone;
    const calendarDay = dayFor(zone);
    if (pruneDay && entry.days) {
      for (const [day, observation] of Object.entries(entry.days)) {
        if (day >= cutoffFor(observation.timeZone || zone)) continue;
        delete entry.days[day];
        changed = true;
      }
      if (!Object.keys(entry.days).length) delete entry.days;
    }
    entry.periodWindows = entry.periodWindows || {};
    const todayWindow = entry.periodWindows?.today;
    const retainedDay = todayWindow?.day || entry.day;
    if (entry.periods?.today && (todayWindow?.endsAt
      ? Date.parse(todayWindow.endsAt) <= capturedAt.getTime() : pruneDay && (!retainedDay || retainedDay < calendarDay))) {
      retainEndedToday(entry, cutoffFor(todayWindow?.timeZone || zone), systemTimeZone);
      delete entry.periods.today;
      delete entry.periodWindows.today;
      changed = true;
    }
    const monthWindow = entry.periodWindows?.month;
    const retainedMonth = monthWindow?.month || entry.month;
    if (entry.periods?.month && (monthWindow?.endsAt
      ? Date.parse(monthWindow.endsAt) <= capturedAt.getTime() : pruneMonth && (!retainedMonth || retainedMonth < calendarDay.slice(0, 7)))) {
      delete entry.periods.month;
      delete entry.periodWindows.month;
      changed = true;
    }
    return changed;
  }
  for (const [key, entry] of Object.entries(archive.sessions)) {
    if (pruneObservations(entry)) changedKeys.add(key);
    for (const [zone, observations] of Object.entries(entry.calendars || {})) {
      if (!pruneObservations(observations)) continue;
      if (!observations.days && !Object.keys(observations.periods).length) delete entry.calendars[zone];
      changedKeys.add(key);
    }
  }
  if (advancesDay) archive.prunedDay = day;
  if (advancesBoundary) archive.prunedBefore = boundary;
  if (pruneMonth) archive.prunedMonth = month;
}

// The caller owns the canonical in-memory archive. Updating it in place keeps a
// watch tick proportional to the sessions in that tick instead of cloning and
// normalizing every retained session. Persistence receives only changed keys.
function isFullSessionScan(deviceRecord) {
  return deviceRecord?.sessionUsageArchiveFullScan === true
    && PERIODS.every(name => {
      const value = deviceRecord.periods?.[name] || deviceRecord[name];
      return value && typeof value === 'object' && value.sessions && typeof value.sessions === 'object';
    });
}

function legacyPiForkParents(archive, deviceRecord, options) {
  if (!isFullSessionScan(deviceRecord)) return new Map();
  const live = (deviceRecord.periods?.allTime || deviceRecord.allTime).sessions;
  const scanTime = sessionUsageArchiveDate(deviceRecord, options.now).getTime();
  const candidates = Object.values(archive.sessions).filter(entry => entry.client === 'pi'
    && isPreSplitEntry(entry) && !entry.supersededBy
    && !(Date.parse(entry.periodWindows?.allTime?.capturedAt || entry.capturedAt) > scanTime)
    && !live[`pi:${entry.sessionId}`] && !live[`omp:${entry.sessionId}`]);
  if (!candidates.length || !Object.values(live).some(session => session.client === 'omp')) return new Map();
  return resolveOmpForkParents(candidates.map(entry => entry.sessionId), live, options);
}

function updateSessionUsageArchive(existingArchive, deviceRecord, capturedAt = new Date(), options = {}) {
  const archive = canonicalSessionUsageArchive(existingArchive);
  const changedKeys = new Set();
  const captureDate = toDate(capturedAt);
  const captureTime = captureDate.getTime();
  pruneExpiredSessionUsagePeriods(archive, captureDate, changedKeys);
  if (!deviceRecord || typeof deviceRecord !== 'object') return { archive, changedKeys };

  const capturedAtIso = captureDate.toISOString();
  const { day, timeZone, systemTimeZone } = reportingCalendar(deviceRecord, captureDate);
  const month = day.slice(0, 7);
  const windows = deviceRecord.periodWindows;
  const systemDay = localDay(captureDate);
  // Old writers only persist a date. UTC+14 is the earliest possible midnight
  // for it, so this bound never mistakes an open window for expired usage.
  const legacyFrontier = Date.parse(`${archive.prunedDay}T00:00:00Z`) - 14 * 60 * 60 * 1000;
  const systemFrontier = Math.max(Date.parse(archive.prunedBefore) || -Infinity, legacyFrontier || -Infinity);
  const sourceArchivedKeys = new Set(deviceRecord.codexLocalSessionKeys || []);
  // This marks completed App report requests, not parser completeness. A
  // Today-only tick and a progressive preview cannot clear other observations.
  const fullScan = isFullSessionScan(deviceRecord);
  const allTime = options.canonicalSummary === true
    ? (deviceRecord.periods?.allTime || deviceRecord.allTime) : fullScan && periodFor(deviceRecord, 'allTime');
  const liveKeys = fullScan ? new Set(Object.values(allTime.sessions || {})
    .map(session => sessionKey(session.client, session.sessionId)).filter(Boolean)) : null;
  const watchToday = deviceRecord.sessionUsageArchiveFullScan === false
    ? (options.canonicalSummary === true
      ? deviceRecord.periods?.today || deviceRecord.today || {}
      : periodFor(deviceRecord, 'today')) : null;
  for (const periodName of PERIODS) {
    const endsAt = Date.parse(windows?.[periodName]?.endsAt);
    if (Number.isFinite(endsAt) ? endsAt <= systemFrontier
      : (periodName === 'today' && systemDay < archive.prunedDay)
        || (periodName === 'month' && systemDay.slice(0, 7) < archive.prunedMonth)) continue;
    const rawPeriod = deviceRecord?.periods?.[periodName] || deviceRecord?.[periodName];
    const period = options.canonicalSummary === true
      ? (rawPeriod && typeof rawPeriod === 'object' ? rawPeriod : { sessions: {} })
      : periodFor(deviceRecord, periodName);
    const observations = Object.values(period.sessions || {});
    if (liveKeys && periodName !== 'allTime') {
      for (const [key, root] of Object.entries(archive.sessions)) {
        const scoped = calendarObservations(root, timeZone, systemTimeZone);
        const entry = rollingObservation(root, scoped, periodName, timeZone);
        if (!entry?.periods?.[periodName] || (entry.periodWindows?.[periodName]?.timeZone || entry.timeZone || systemTimeZone) !== timeZone) continue;
        const identity = sessionKey(root.client, root.sessionId);
        if (!liveKeys.has(identity) || period.sessions?.[identity] || sourceArchivedKeys.has(key)) continue;
        observations.push({ client: root.client, sessionId: root.sessionId, totalTokens: 0, costUsd: 0 });
      }
    }
    for (const observation of observations) {
      const hasUsage = hasSessionUsage(observation);
      if (isReasonixSyntheticSession(observation) || !hasUsage && observation.totalTokens !== 0) continue;
      const archiveKey = sessionKey(observation.client, observation.sessionId);
      if (!archiveKey) continue;
      if (sourceArchivedKeys.has(archiveKey)) continue;
      // An empty Today scan can leave zero rows in broader anchor deltas.
      // Only a still-identified Today row proves a watch zero was observed.
      if (watchToday && periodName !== 'today' && !hasUsage && !watchToday.sessions?.[archiveKey]) continue;
      const root = archive.sessions[archiveKey] || {
        client: observation.client,
        sessionId: observation.sessionId,
        capturedAt: capturedAtIso,
        day,
        month,
        clientIdentityGeneration: CLIENT_IDENTITY_GENERATION,
        periodWindows: {},
        periods: {}
      };
      const entry = periodName === 'allTime' ? root : calendarObservations(root, timeZone, systemTimeZone, true);
      const session = sessionWithRetainedSettings(observation, entry.periods[periodName]);
      const window = entry.periodWindows?.[periodName] || {};
      const retained = periodName === 'allTime' ? root : rollingObservation(root, entry, periodName, timeZone);
      const retainedCaptureTime = Date.parse(retained?.periodWindows?.[periodName]?.capturedAt || '');
      // SQLite serializes commits, not collection time. Keep the newest event
      // for each period when two collectors finish in the opposite order.
      if (Number.isFinite(retainedCaptureTime) && retainedCaptureTime > captureTime) continue;
      // A live all-time observation replaces the old identity's complete usage.
      // A Today-only observation must not relabel retained broader periods.
      if (periodName === 'allTime' && entry.client === 'pi' && isPreSplitEntry(entry)) {
        entry.clientIdentityGeneration = CLIENT_IDENTITY_GENERATION;
        if (entry.supersededBy?.startsWith('omp:')) delete entry.supersededBy;
        changedKeys.add(archiveKey);
      }
      const sameDate = periodName === 'today'
        ? window.day === day
        : periodName === 'month'
          ? window.month === month
          : true;
      const sameWindow = sameDate && (periodName === 'allTime' || window.timeZone === windows?.timeZone);
      // Every tick carries every session of all three periods, and nearly all of
      // them are unchanged, so compare before copying. A session equal to the
      // stored copy would also be equal after the round-trip; one that differs
      // only in what the round-trip drops is caught by the second comparison.
      if (sameWindow && sameJson(entry.periods[periodName], session)) continue;
      const nextSession = cloneJson(session);
      delete nextSession.liveActivity;
      delete nextSession.waitingForInput;
      if (sameWindow && sameJson(entry.periods[periodName], nextSession)) continue;
      if (periodName === 'today' && Date.parse(window.endsAt) <= captureTime) {
        const zone = normalizeUsageTimeZone(window.timeZone);
        retainEndedToday(entry, oldestRetainedDay(zone ? zonedUsageDay(captureDate, zone) : systemDay), systemTimeZone);
      }
      root.client = session.client;
      root.sessionId = session.sessionId;
      if (root.capturedAt < capturedAtIso) root.capturedAt = capturedAtIso;
      entry.capturedAt = capturedAtIso;
      entry.day = day;
      entry.month = month;
      entry.periods[periodName] = nextSession;
      entry.periodWindows = entry.periodWindows || {};
      entry.periodWindows[periodName] = { capturedAt: capturedAtIso };
      if (periodName !== 'allTime' && windows?.timeZone) {
        Object.assign(entry.periodWindows[periodName], { timeZone, endsAt: windows[periodName]?.endsAt });
      }
      if (periodName === 'today') entry.periodWindows[periodName].day = day;
      if (periodName === 'month') entry.periodWindows[periodName].month = month;
      archive.sessions[archiveKey] = root;
      changedKeys.add(archiveKey);
    }
  }

  captureSessionDays(archive, deviceRecord, captureDate, { liveKeys, sourceArchivedKeys, changedKeys, timeZone, systemTimeZone, today: day });
  if (options.cursorUsageEvents) linkLegacyCursorEvents(archive, changedKeys, options.cursorUsageEvents);
  for (const [id, parent] of legacyPiForkParents(archive, deviceRecord, { ...options, now: captureDate })) {
    const key = sessionKey('pi', id);
    archive.sessions[key].supersededBy = parent;
    changedKeys.add(key);
  }
  return { archive, changedKeys };
}

// A full tick of a collector that shows native ranges carries each past day's
// sessions. A day keeps the newest observation of every session on it, so a
// session whose source files are later deleted still counts on its days. A
// session the scan still reports, but no longer on that day, has no usage left
// there. Today stays with the `today` period.
function captureSessionDays(archive, deviceRecord, captureDate, { liveKeys, sourceArchivedKeys, changedKeys, timeZone, systemTimeZone, today }) {
  const days = deviceRecord?.nativeRangeDays;
  if (!days || typeof days !== 'object') return;
  const capturedAt = captureDate.toISOString();
  const captureTime = captureDate.getTime();
  const oldestDay = oldestRetainedDay(today);
  const scannedDays = Object.keys(days).filter((day) => DAY_KEY_RE.test(day) && day >= oldestDay && day < today);
  const seen = new Map(scannedDays.map((day) => [day, new Set()]));
  for (const day of scannedDays) {
    for (const observation of Object.values(days[day]?.sessions || {})) {
      if (isReasonixSyntheticSession(observation) || !hasSessionUsage(observation)) continue;
      const key = sessionKey(observation.client, observation.sessionId);
      if (!key) continue;
      // The source's own ledger owns its rows; a reported day is still seen.
      seen.get(day).add(key);
      if (sourceArchivedKeys.has(key)) continue;
      const root = archive.sessions[key];
      const current = calendarObservations(root, timeZone, systemTimeZone);
      const previous = current?.days?.[day];
      if (previous && Date.parse(previous.capturedAt) > captureTime) continue;
      const sameCalendar = previous && (previous.timeZone || current.timeZone || systemTimeZone) === timeZone;
      // Nearly every past day is unchanged, so compare before copying, as the
      // period capture does; the second comparison sees what the copy drops.
      if (sameCalendar && sameJson(previous.session, observation)) continue;
      const session = cloneJson(observation);
      delete session.liveActivity;
      delete session.waitingForInput;
      if (sameCalendar && sameJson(previous.session, session)) continue;
      const owner = root || {
        client: session.client,
        sessionId: session.sessionId,
        capturedAt,
        day: today,
        month: today.slice(0, 7),
        clientIdentityGeneration: CLIENT_IDENTITY_GENERATION,
        periodWindows: {},
        periods: {}
      };
      const entry = calendarObservations(owner, timeZone, systemTimeZone, true);
      entry.capturedAt ??= capturedAt;
      entry.day ??= today;
      entry.month ??= today.slice(0, 7);
      (entry.days ||= {})[day] = { capturedAt, session, ...(deviceRecord.periodWindows?.timeZone ? { timeZone } : {}) };
      archive.sessions[key] = owner;
      changedKeys.add(key);
    }
  }
  if (!liveKeys) return;
  for (const [key, root] of Object.entries(archive.sessions)) {
    const entry = calendarObservations(root, timeZone, systemTimeZone);
    if (!entry?.days || !liveKeys.has(sessionKey(root.client, root.sessionId))) continue;
    for (const day of scannedDays) {
      const kept = entry.days[day];
      if (!kept || (kept.timeZone || entry.timeZone || systemTimeZone) !== timeZone || seen.get(day).has(key) || Date.parse(kept.capturedAt) > captureTime) continue;
      delete entry.days[day];
      changedKeys.add(key);
    }
    if (!Object.keys(entry.days).length) delete entry.days;
  }
}

// Every capture asks the Cursor JSON cache about the legacy rows that still
// have no link, and a link, once written, is never revisited. A legacy row is
// one CSV event, keyed on that event's full timestamp, so its tokens can only
// change if tokscale folds a second event carrying the very same timestamp into
// it: that event is either in the conversation the link already names, or in a
// second one, in which case no single event ever matched the row and there was
// no link to invalidate. Deriving the work from the archive on each pass is
// also what makes a row another writer added arrive on its own.
function linkLegacyCursorEvents(archive, changedKeys, readCursorUsageEvents) {
  const pending = [];
  for (const [key, entry] of Object.entries(archive.sessions)) {
    if (entry.supersededBy || !isLegacyCursorEntry(entry)) continue;
    const lookup = legacyCursorLookup(entry);
    if (lookup) pending.push([key, entry, lookup]);
  }
  if (pending.length === 0) return;

  const usageEvents = readCursorUsageEvents();
  if (!usageEvents) return;
  for (const [key, entry, lookup] of pending) {
    const sessionId = supersedingCursorSessionId(lookup, usageEvents);
    if (!sessionId) continue;
    entry.supersededBy = sessionKey('cursor', sessionId);
    changedKeys.add(key);
  }
}

function captureSessionUsageArchive(existingArchive, deviceRecord, capturedAt = new Date(), options = {}) {
  const archive = normalizeSessionUsageArchive(existingArchive);
  return updateSessionUsageArchive(archive, deviceRecord, capturedAt, options).archive;
}

function addSessionBreakdown(period, session) {
  const client = session.client;
  const cacheRead = Math.max(0, Math.round(numberValue(session.cacheReadTokens)));
  const cacheWrite = Math.max(0, Math.round(numberValue(session.cacheWriteTokens)));
  const output = Math.max(0, Math.round(numberValue(session.outputTokens)));

  if (cacheRead > 0) period.clientCacheReads[client] = (period.clientCacheReads[client] || 0) + cacheRead;
  if (cacheWrite > 0) period.clientCacheWrites[client] = (period.clientCacheWrites[client] || 0) + cacheWrite;
  if (output > 0) period.clientOutputs[client] = (period.clientOutputs[client] || 0) + output;

  const modelTokens = Object.entries(session.models || {})
    .map(([model, tokens]) => [model, numberValue(tokens)])
    .filter(([, tokens]) => tokens > 0);
  const totalModelTokens = modelTokens.reduce((sum, [, tokens]) => sum + tokens, 0);
  if (totalModelTokens === 0) return;
  for (const [model, tokens] of modelTokens) {
    const single = modelTokens.length === 1;
    const observed = single ? null : session.modelTokenComponents?.[model];
    const cr = observed ? observed.cacheReadTokens : single ? Math.min(tokens, cacheRead) : 0;
    const cw = observed ? observed.cacheWriteTokens : single ? Math.min(tokens - cr, cacheWrite) : 0;
    const ou = observed ? observed.outputTokens : single ? Math.min(tokens - cr - cw, output) : 0;
    const input = observed ? observed.inputTokens : single ? archivedSessionInput(session) : 0;
    if (cr > 0) period.modelCacheReads[model] = (period.modelCacheReads[model] || 0) + cr;
    if (cw > 0) period.modelCacheWrites[model] = (period.modelCacheWrites[model] || 0) + cw;
    if (ou > 0) period.modelOutputs[model] = (period.modelOutputs[model] || 0) + ou;
    const unclassified = Math.max(0, tokens - cr - cw - ou - input);
    if (unclassified > 0) {
      period.modelUnclassifiedTokens[model] = (period.modelUnclassifiedTokens[model] || 0) + unclassified;
      period.capabilities.tokenComponents = false;
    }
  }
}

function addArchivedSession(period, session, archiveKey = null, shareSessions = false) {
  if (isReasonixSyntheticSession(session)) return;
  const key = archiveKey || sessionKey(session.client, session.sessionId);
  if (!key || period.sessions[key]) return;

  const archived = shareSessions ? { ...session, archived: true } : { ...cloneJson(session), archived: true };
  period.sessions[key] = archived;
  const tokens = Math.max(0, Math.round(numberValue(archived.totalTokens)));
  const cost = numberValue(archived.costUsd);
  const cacheRead = Math.max(0, Math.round(numberValue(archived.cacheReadTokens)));
  const cacheWrite = Math.max(0, Math.round(numberValue(archived.cacheWriteTokens)));
  const output = Math.max(0, Math.round(numberValue(archived.outputTokens)));

  period.totalTokens += tokens;
  period.costUsd += cost;
  period.cacheReadTokens += cacheRead;
  period.cacheWriteTokens += cacheWrite;
  period.outputTokens += output;
  const unclassified = Math.max(0, tokens - cacheRead - cacheWrite - output - archivedSessionInput(archived));
  if (unclassified > 0) {
    period.unclassifiedTokens += unclassified;
    period.clientUnclassifiedTokens[archived.client] = (period.clientUnclassifiedTokens[archived.client] || 0) + unclassified;
    period.capabilities.tokenComponents = false;
  }
  if (tokens > 0) period.clients[archived.client] = (period.clients[archived.client] || 0) + tokens;
  if (cost > 0) period.clientCosts[archived.client] = (period.clientCosts[archived.client] || 0) + cost;

  for (const [model, modelTokens] of Object.entries(archived.models || {})) {
    const next = Math.max(0, Math.round(numberValue(modelTokens)));
    if (next <= 0) continue;
    period.models[model] = (period.models[model] || 0) + next;
    if (!period.clientModels[archived.client]) period.clientModels[archived.client] = {};
    period.clientModels[archived.client][model] = (period.clientModels[archived.client][model] || 0) + next;
  }
  for (const [model, modelCost] of Object.entries(archived.modelCosts || {})) {
    const next = numberValue(modelCost);
    if (next <= 0) continue;
    period.modelCosts[model] = (period.modelCosts[model] || 0) + next;
    if (!period.clientModelCosts[archived.client]) period.clientModelCosts[archived.client] = {};
    period.clientModelCosts[archived.client][model] = (period.clientModelCosts[archived.client][model] || 0) + next;
  }

  addSessionBreakdown(period, archived);
}

// The session id is product-owned: the Pi-format header id is written by the
// client that produced the file, so one id belongs to exactly one product. That
// is what makes this an identity question rather than a heuristic.
function isLiveUnderSplitId(period, entry, session) {
  const split = splitClientIdFor(session?.client);
  if (!split) return false;
  const sessionId = String(session?.sessionId || entry?.sessionId || '').trim();
  if (!sessionId) return false;
  return Boolean(period?.sessions?.[`${split}:${sessionId}`]);
}

function shouldApplyPeriod(periodName, entry, { day, timeZone, systemTimeZone }) {
  if (periodName === 'allTime') return true;
  const window = entry?.periodWindows?.[periodName] || {};
  if ((window.timeZone || entry.timeZone || systemTimeZone) !== timeZone) return false;
  if (periodName === 'today') return (window.day || entry.day) === day;
  return (window.month || entry.month) === day.slice(0, 7);
}

function applySessionUsageArchive(summary, archive, options = {}) {
  const normalizedArchive = options.canonical === true
    ? canonicalSessionUsageArchive(archive)
    : normalizeSessionUsageArchive(archive);
  const forkParents = legacyPiForkParents(normalizedArchive, summary, options);
  const calendar = reportingCalendar(summary, toDate(options.now));
  const next = options.mutate === true ? summary : cloneJson(summary);
  const periodContainer = next.periods && typeof next.periods === 'object' ? next.periods : next;
  for (const periodName of PERIODS) {
    const period = periodContainer?.[periodName];
    if (period && typeof period === 'object' && Object.prototype.hasOwnProperty.call(period, 'sessions')) {
      period.sessions = filterReasonixSyntheticSessions(period.sessions);
    }
  }
  const targetPeriods = new Map();
  const targetFor = (periodName) => {
    if (!targetPeriods.has(periodName)) {
      const period = options.canonicalSummary === true
        ? (next.periods && typeof next.periods === 'object' ? next.periods[periodName] : next[periodName])
        : targetPeriod(next, periodName);
      targetPeriods.set(periodName, period);
    }
    return targetPeriods.get(periodName);
  };

  // SQLite may still hold a released literal alias beside its canonical peer.
  // Pick one whole latest observation per period; never add the same ID twice.
  // Select zeros too, so a newer zero cannot resurrect an older alias's usage.
  const retainedRows = new Map();
  for (const [archiveKey, entry] of Object.entries(normalizedArchive.sessions)) {
    // Retained, not replayed: see providers/proma/sessionGuard.js.
    if (isForkEraPromaSession(entry.client, entry.sessionId)) continue;
    const scoped = calendarObservations(entry, calendar.timeZone, calendar.systemTimeZone);
    for (const periodName of PERIODS) {
      const observations = periodName === 'allTime' ? entry : rollingObservation(entry, scoped, periodName, calendar.timeZone);
      const session = observations?.periods?.[periodName];
      if (!session || !shouldApplyPeriod(periodName, observations, calendar)) continue;
      // Same rule as the client archive: never create a period the summary does
      // not have. A progressive preview is marked partial by the periods it
      // omits, and a partial that looks complete loses the attribution fields
      // deviceState would otherwise carry forward.
      if (!hasSummaryPeriod(next, periodName)) continue;
      const period = targetFor(periodName);
      const key = sessionKey(session.client || entry.client, session.sessionId || entry.sessionId) || archiveKey;
      if (period.sessions[key]) {
        period.sessions[key] = sessionWithRetainedSettings(period.sessions[key], session);
        continue;
      }
      const observedAt = Date.parse(observations.periodWindows?.[periodName]?.capturedAt || observations.capturedAt || '') || 0;
      selectRetainedRow(retainedRows, { periodName, period, key, entry, session, observedAt, archiveKey });
    }
  }
  replayRetainedRows(retainedRows, forkParents, options.shareSessions === true);
  return next;
}

// Every archive replay picks one whole latest observation per period and
// session key, then adds them in this order. Shared by the native ranges, so
// a retained row reaches every period the same way.
function selectRetainedRow(retainedRows, row) {
  const selectionKey = `${row.periodName}:${row.key}`;
  const previous = retainedRows.get(selectionKey);
  if (previous && (previous.observedAt > row.observedAt
    || previous.observedAt === row.observedAt && previous.archiveKey === row.key)) return;
  retainedRows.set(selectionKey, row);
}

function replayRetainedRows(retainedRows, forkParents, shareSessions = false) {
  const supersededRows = [];
  const mergedRows = [];
  for (const { period, key: archiveKey, entry, session } of retainedRows.values()) {
    if (!hasSessionUsage(session)) continue;
    // A row keyed under a merged id replays only after every other row: an
    // archived split-id copy of the same session is the same usage twice, and
    // the merged row can only see that overlap once the split row is already
    // in the period. Insertion order puts the older merged row first, so
    // deferring by identity is what makes the replay order-independent.
    if (splitClientIdFor(session.client || entry.client)) {
      mergedRows.push([period, archiveKey, entry, session]);
      continue;
    }
    if (entry.supersededBy) {
      supersededRows.push([period, archiveKey, session, entry.supersededBy]);
      continue;
    }
    addArchivedSession(period, session, archiveKey, shareSessions);
  }

  for (const [period, archiveKey, entry, session] of mergedRows) {
    if (period.sessions[archiveKey]) continue;
    // An archived session captured while two clients shared one row is keyed
    // under the merged id, so the live split-id copy of the same session is a
    // different key. The split id's own scan is the authoritative source now —
    // it reports the same bytes the merged row was built from — so skip the
    // archived copy rather than adding it on top. The check runs late enough to
    // also see the split id's *archived* rows, which the first pass applied.
    if (isLiveUnderSplitId(period, entry, session)) continue;
    const supersededBy = entry.supersededBy || forkParents.get(entry.sessionId);
    if (supersededBy) {
      supersededRows.push([period, archiveKey, session, supersededBy]);
      continue;
    }
    addArchivedSession(period, session, archiveKey, shareSessions);
  }

  // Legacy Cursor events and inherited Pi fork copies are judged after every
  // other row has replayed. Without the replacement, retain the only record.
  for (const [period, archiveKey, session, supersededBy] of supersededRows) {
    if (!period.sessions[supersededBy]) addArchivedSession(period, session, archiveKey, shareSessions);
  }
}

// The decorated identity of a session: titles, projects and links resolved by
// the full scan. Raw day rows carry only the transcript's own metadata.
const RANGE_IDENTITY_FIELDS = Object.freeze(['title', 'sessionKind', 'nativeSessionId', 't3ThreadId', 'parentSessionId', 'parentClient']);
const RANGE_PROJECT_FIELDS = Object.freeze(['projectId', 'projectLabel']);

// An archived session's usage in a native range is the sum of its retained
// days in that range, plus its retained Today when the range ends today. Its
// title, project and links come from its All Time row; every count comes from
// the days themselves.
function sessionForRange(entry, scoped, window, { day: today, timeZone, systemTimeZone }, key) {
  const single = window.start === window.end && window.start < today ? scoped.days?.[window.start] : null;
  const days = window.start === window.end
    ? (single ? [[window.start, single]] : [])
    : Object.entries(scoped.days || {}).filter(([day]) => day >= window.start && day <= window.end && day < today);
  const fallbackZone = scoped.timeZone || systemTimeZone;
  const observations = days.filter(([, value]) => (value.timeZone || fallbackZone) === timeZone);
  const rows = observations.map(([, value]) => value.session);
  const captures = observations.map(([, value]) => Date.parse(value.capturedAt) || 0);
  const lastToday = scoped.periodWindows?.today;
  const day = lastToday?.day || scoped.day;
  if (window.start <= day && day <= window.end && day <= today && scoped.periods?.today
    && (lastToday?.timeZone || fallbackZone) === timeZone && !observations.some(([recorded]) => recorded === day)) {
    rows.push(scoped.periods.today);
    captures.push(Date.parse(lastToday?.capturedAt || scoped.capturedAt || '') || 0);
  }
  if (!rows.length) return null;
  const usage = Object.values(mergePeriods(...rows.map((row) => ({ sessions: { [key]: row } }))).sessions)[0];
  if (!usage) return null;
  const session = { ...usage };
  const observedAt = Math.max(...captures);
  const allTime = entry.periods?.allTime;
  if (!allTime) return { session, observedAt };
  for (const [field, value] of Object.entries(allTime)) {
    if ((typeof value === 'string' || typeof value === 'boolean') && (session[field] === undefined || session[field] === '')) session[field] = value;
  }
  for (const field of RANGE_IDENTITY_FIELDS) if (allTime[field]) session[field] = allTime[field];
  // All Time's project is authoritative, including no project.
  for (const field of RANGE_PROJECT_FIELDS) {
    if (allTime[field]) session[field] = allTime[field];
    else delete session[field];
  }
  return { session, observedAt };
}

// The maps addArchivedSession() adds into. A range can be the collector's own
// object (an anchored past part), so it is copied, never written in place.
function writablePeriod(period) {
  const next = { ...period, capabilities: { ...period.capabilities }, sessions: { ...period.sessions } };
  for (const field of ['clients', 'clientCosts', 'clientCacheReads', 'clientCacheWrites', 'clientOutputs', 'clientUnclassifiedTokens',
    'models', 'modelCosts', 'modelCacheReads', 'modelCacheWrites', 'modelOutputs', 'modelUnclassifiedTokens']) {
    next[field] = { ...period[field] };
  }
  for (const field of ['clientModels', 'clientModelCosts']) {
    next[field] = Object.fromEntries(Object.entries(period[field] || {}).map(([client, models]) => [client, { ...models }]));
  }
  return next;
}

// Native ranges hold only what the scan still finds, so a session whose source
// files are gone is added back from its retained days, like Today, Month and
// All Time take it from their retained periods. A session the range already
// lists keeps its scanned row.
function applySessionDayArchive(summary, archive, options = {}) {
  const ranges = summary?.nativeRanges;
  const windows = summary?.nativeRangeWindows;
  if (!ranges || typeof ranges !== 'object' || !windows || typeof windows !== 'object') return summary;
  const normalizedArchive = options.canonical === true ? canonicalSessionUsageArchive(archive) : normalizeSessionUsageArchive(archive);
  const calendar = reportingCalendar(summary, toDate(options.now));
  const today = calendar.day;
  // A client that is no longer tracked keeps its own archive; its retained
  // days never fill the ranges.
  const tracked = new Set(String(options.activeClients || '').split(',').map(normalizeClientName).filter(Boolean));
  // Only entries with retained days or a retained Today can add to a range.
  const candidates = [];
  for (const [archiveKey, entry] of Object.entries(normalizedArchive.sessions)) {
    const scoped = calendarObservations(entry, calendar.timeZone, calendar.systemTimeZone);
    if (!scoped?.days && !scoped?.periods?.today) continue;
    if (tracked.size && !tracked.has(normalizeClientName(entry.client))) continue;
    if (isForkEraPromaSession(entry.client, entry.sessionId)) continue;
    candidates.push([sessionKey(entry.client, entry.sessionId) || archiveKey, entry, archiveKey, scoped]);
  }
  if (!candidates.length) return summary;
  const dayCandidates = new Map();
  for (const window of Object.values(windows)) {
    if (window?.start && window.start === window.end) dayCandidates.set(window.start, new Set());
  }
  if (dayCandidates.size) {
    for (const candidate of candidates) {
      const [, , , scoped] = candidate;
      for (const day of Object.keys(scoped.days || {})) {
        if (day < today) dayCandidates.get(day)?.add(candidate);
      }
      if (scoped.periods?.today) dayCandidates.get(scoped.periodWindows?.today?.day || scoped.day)?.add(candidate);
    }
  }
  const retainedRows = new Map();
  const targets = new Map();
  for (const [name, range] of Object.entries(ranges)) {
    const window = windows[name];
    if (!range || typeof range !== 'object' || !window?.start || !window?.end) continue;
    const relevant = window.start === window.end ? dayCandidates.get(window.start) : candidates;
    for (const [key, entry, archiveKey, scoped] of relevant) {
      if (range.sessions?.[key]) continue;
      const restored = sessionForRange(entry, scoped, window, calendar, key);
      if (!restored) continue;
      // Copied only once a row can reach the range, never written in place.
      if (!targets.has(name)) targets.set(name, writablePeriod(range));
      selectRetainedRow(retainedRows, { periodName: name, period: targets.get(name), key, entry, archiveKey, ...restored });
    }
  }
  if (!targets.size) return summary;
  replayRetainedRows(retainedRows, legacyPiForkParents(normalizedArchive, summary, options), true);
  const nextRanges = { ...ranges };
  for (const [name, target] of targets) nextRanges[name] = target;
  return { ...summary, nativeRanges: nextRanges };
}

function sessionUsageArchivePath(options = {}) {
  return options.path || path.join(sharedDataDir(options), 'session-usage-archive.json');
}

function readSessionUsageArchive(options = {}) {
  const read = options.readJson || readJson;
  return normalizeSessionUsageArchive(read(sessionUsageArchivePath(options), {}));
}

function writeSessionUsageArchive(archive, options = {}) {
  const write = options.writeJsonAtomic || writeJsonAtomic;
  write(sessionUsageArchivePath(options), normalizeSessionUsageArchive(archive));
}

function clearSessionUsageArchive(options = {}) {
  const unlink = options.unlinkSync || fs.unlinkSync;
  try {
    unlink(sessionUsageArchivePath(options));
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

module.exports = {
  applySessionDayArchive,
  applySessionUsageArchive,
  captureSessionUsageArchive,
  clearSessionUsageArchive,
  normalizeSessionUsageArchive,
  readSessionUsageArchive,
  sessionUsageArchiveDate,
  sessionUsageArchivePath,
  updateSessionUsageArchive,
  writeSessionUsageArchive
};
