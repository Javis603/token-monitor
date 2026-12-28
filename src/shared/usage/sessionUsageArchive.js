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
const { filterReasonixSyntheticSessions, isReasonixSyntheticSession } = require('../providers/reasonix/sessionGuard');
const { isForkEraPromaSession } = require('../providers/proma/sessionGuard');
const { CLIENT_IDENTITY_GENERATION, isPreSplitEntry, splitClientIdFor } = require('../clientIdentitySplits');
const { resolveOmpForkParents } = require('../providers/omp/archiveReconciliation');
const { resolveAntigravityForkParents } = require('../providers/antigravity/archiveReconciliation');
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

function oldestRetainedDay(captureDate) {
  return dayKeyAddDays(localDay(captureDate), -(SESSION_DAY_RETENTION - 1));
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

function normalizeSessionUsageArchive(value) {
  const source = value?.sessions && typeof value.sessions === 'object' ? value.sessions : value;
  const normalized = { version: 1, sessions: {} };
  if (!source || typeof source !== 'object') return normalized;

  for (const [rawKey, rawEntry] of Object.entries(source)) {
    if (!rawEntry || typeof rawEntry !== 'object') continue;
    if (isReasonixSyntheticSession(rawEntry, rawKey)) continue;
    const rawPeriods = rawEntry.periods && typeof rawEntry.periods === 'object'
      ? rawEntry.periods
      : rawEntry;
    const entry = {
      client: '',
      sessionId: '',
      capturedAt: toDate(rawEntry.capturedAt).toISOString(),
      day: String(rawEntry.day || localDay(rawEntry.capturedAt)),
      month: String(rawEntry.month || localMonth(rawEntry.capturedAt)),
      ...(rawEntry.clientIdentityGeneration !== undefined
        ? { clientIdentityGeneration: numberValue(rawEntry.clientIdentityGeneration) }
        : {}),
      periodWindows: {},
      periods: {}
    };

    for (const [day, rawDay] of Object.entries(rawEntry.days && typeof rawEntry.days === 'object' ? rawEntry.days : {})) {
      const session = DAY_KEY_RE.test(day) ? normalizedSessionFrom(rawDay?.session, rawKey) : null;
      if (!session || !hasSessionUsage(session) || !sessionKey(session.client, session.sessionId)) continue;
      delete session.liveActivity;
      delete session.waitingForInput;
      entry.client = session.client;
      entry.sessionId = session.sessionId;
      (entry.days ||= {})[day] = { capturedAt: toDate(rawDay.capturedAt || rawEntry.capturedAt).toISOString(), session };
    }

    for (const periodName of PERIODS) {
      const session = normalizedSessionFrom(rawPeriods?.[periodName], rawKey);
      if (!session || isReasonixSyntheticSession(session, rawKey)
        || !hasSessionUsage(session) && rawPeriods?.[periodName]?.totalTokens !== 0) continue;
      delete session.liveActivity;
      delete session.waitingForInput;
      const key = sessionKey(session.client, session.sessionId);
      if (!key) continue;
      entry.client = session.client;
      entry.sessionId = session.sessionId;
      entry.periods[periodName] = session;
      const rawWindow = rawEntry.periodWindows?.[periodName] || {};
      entry.periodWindows[periodName] = {
        capturedAt: toDate(rawWindow.capturedAt || rawEntry.capturedAt).toISOString()
      };
      if (periodName === 'today') entry.periodWindows[periodName].day = String(rawWindow.day || rawEntry.day || localDay(rawEntry.capturedAt));
      if (periodName === 'month') entry.periodWindows[periodName].month = String(rawWindow.month || rawEntry.month || localMonth(rawEntry.capturedAt));
    }

    if (!entry.client || !entry.sessionId || Object.keys(entry.periods).length === 0 && !entry.days) continue;
    const supersededBy = sessionKey('cursor', String(rawEntry.supersededBy || '').replace(/^cursor:/, ''));
    if (rawEntry.supersededBy && supersededBy && isLegacyCursorEntry(entry)) entry.supersededBy = supersededBy;
    if (entry.client === 'pi' && isPreSplitEntry(entry) && typeof rawEntry.supersededBy === 'string'
      && rawEntry.supersededBy.startsWith('omp:')) {
      const parent = sessionKey('omp', rawEntry.supersededBy.slice(4));
      if (parent) entry.supersededBy = parent;
    }
    if (entry.client === 'antigravity' && typeof rawEntry.supersededBy === 'string'
      && rawEntry.supersededBy.startsWith('antigravity:')) {
      const fork = sessionKey('antigravity', rawEntry.supersededBy.slice('antigravity:'.length));
      if (fork) entry.supersededBy = fork;
    }
    if (entry.client !== 'claude' && rawEntry.supersededBy === `claude:${entry.sessionId}`) {
      entry.supersededBy = rawEntry.supersededBy;
    }
    const key = `${entry.client}:${entry.sessionId}`;
    const previous = normalized.sessions[key];
    if (!previous) normalized.sessions[key] = entry;
    else {
      // A released client alias may share its ID with the renamed client.
      // Keep whole period observations, including a newer explicit zero.
      for (const name of Object.keys(entry.periods)) {
        const before = Date.parse(previous.periodWindows[name]?.capturedAt || previous.capturedAt) || 0;
        const after = Date.parse(entry.periodWindows[name]?.capturedAt || entry.capturedAt) || 0;
        if (previous.periods[name] && (before > after || before === after && rawKey !== key)) continue;
        previous.periods[name] = entry.periods[name];
        previous.periodWindows[name] = entry.periodWindows[name];
      }
      for (const [day, value] of Object.entries(entry.days || {})) {
        const kept = previous.days?.[day];
        if (kept && (kept.capturedAt > value.capturedAt || kept.capturedAt === value.capturedAt && rawKey !== key)) continue;
        (previous.days ||= {})[day] = value;
      }
      if (entry.capturedAt > previous.capturedAt) {
        previous.capturedAt = entry.capturedAt;
        previous.day = entry.day;
        previous.month = entry.month;
      }
    }
  }

  return normalized;
}

function canonicalSessionUsageArchive(value) {
  if (value?.version === 1 && value.sessions && typeof value.sessions === 'object') return value;
  return normalizeSessionUsageArchive(value);
}

function pruneExpiredSessionUsagePeriods(archive, capturedAt, changedKeys) {
  const day = localDay(capturedAt);
  const month = localMonth(capturedAt);
  // Collector snapshots can finish out of order across processes. A stale
  // snapshot must never move the pruning frontier backwards.
  const pruneDay = !archive.prunedDay || archive.prunedDay < day;
  const pruneMonth = !archive.prunedMonth || archive.prunedMonth < month;
  if (!pruneDay && !pruneMonth) return;

  const oldestDay = oldestRetainedDay(capturedAt);
  for (const [key, entry] of Object.entries(archive.sessions)) {
    let changed = false;
    if (pruneDay && entry.days) {
      for (const day of Object.keys(entry.days)) {
        if (day >= oldestDay) continue;
        delete entry.days[day];
        changed = true;
      }
      if (!Object.keys(entry.days).length) delete entry.days;
    }
    entry.periodWindows = entry.periodWindows || {};
    const todayWindow = entry.periodWindows?.today;
    const retainedDay = todayWindow?.day || entry.day;
    if (pruneDay && entry.periods?.today && (!retainedDay || retainedDay < day)) {
      // An ended Today becomes that session's retained day, so a session whose
      // source was deleted the day it was used stays in the native ranges.
      // A later full tick's scan of that day still replaces or drops it.
      if (retainedDay && retainedDay >= oldestDay && hasSessionUsage(entry.periods.today)) {
        const observedAt = todayWindow?.capturedAt || entry.capturedAt;
        const kept = entry.days?.[retainedDay];
        if (!kept || Date.parse(kept.capturedAt) < Date.parse(observedAt)) {
          (entry.days ||= {})[retainedDay] = { capturedAt: observedAt, session: entry.periods.today };
        }
      }
      delete entry.periods.today;
      delete entry.periodWindows.today;
      changed = true;
    }
    const monthWindow = entry.periodWindows?.month;
    const retainedMonth = monthWindow?.month || entry.month;
    if (pruneMonth && entry.periods?.month && (!retainedMonth || retainedMonth < month)) {
      delete entry.periods.month;
      delete entry.periodWindows.month;
      changed = true;
    }
    if (changed) changedKeys.add(key);
  }
  if (pruneDay) archive.prunedDay = day;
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

function antigravityForkParents(archive, deviceRecord, options) {
  const fullScan = isFullSessionScan(deviceRecord);
  const periodName = fullScan ? 'allTime' : 'today';
  const live = (deviceRecord.periods?.[periodName] || deviceRecord[periodName])?.sessions || {};
  const candidates = Object.values(archive.sessions).filter(entry => entry.client === 'antigravity'
    && (fullScan || entry.periods?.today)
    && !live[`antigravity:${entry.sessionId}`] && !live[entry.supersededBy]);
  const liveIds = Object.values(live).filter(session => session.client === 'antigravity').map(session => session.sessionId);
  if (!candidates.length || !liveIds.length) return new Map();
  return resolveAntigravityForkParents(candidates.map(entry => entry.sessionId), liveIds, options);
}

function updateSessionUsageArchive(existingArchive, deviceRecord, capturedAt = new Date(), options = {}) {
  const archive = canonicalSessionUsageArchive(existingArchive);
  const changedKeys = new Set();
  const confirmedZeroKeys = new Set();
  const captureDate = toDate(capturedAt);
  const captureTime = captureDate.getTime();
  pruneExpiredSessionUsagePeriods(archive, captureDate, changedKeys);
  if (!deviceRecord || typeof deviceRecord !== 'object') return { archive, changedKeys, confirmedZeroKeys };

  const capturedAtIso = captureDate.toISOString();
  const day = localDay(captureDate);
  const month = localMonth(captureDate);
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
  // A matching ID across products alone is not evidence. Require the raw
  // mirror scan to predict this exact legacy key, and retain any live peer.
  if (fullScan && deviceRecord.ccMirrorAliases instanceof Map) {
    for (const [key, id] of deviceRecord.ccMirrorAliases) {
      const entry = archive.sessions[key];
      const replacement = `claude:${id}`;
      // Link only on the first Claude capture. If both identities were
      // already archived, losing a real peer later must not hide its history.
      if (!entry || entry.supersededBy || archive.sessions[replacement]
        || liveKeys.has(key) || !liveKeys.has(replacement)
        || Date.parse(entry.capturedAt) > captureTime) continue;
      const prior = entry.periods.allTime;
      const current = allTime.sessions[replacement];
      if (!current || (prior?.startedAt && current.startedAt && prior.startedAt !== current.startedAt)) continue;
      entry.supersededBy = replacement;
      changedKeys.add(key);
    }
  }
  // Resolve forks before capture, so a watch tick can save the parent's earlier
  // days once Today belongs to the fork.
  for (const [id, fork] of antigravityForkParents(archive, deviceRecord, options)) {
    const key = sessionKey('antigravity', id);
    const entry = archive.sessions[key];
    const liveUsage = name => hasSessionUsage((deviceRecord.periods?.[name] || deviceRecord[name])?.sessions?.[key] || {});
    if (!fullScan && liveUsage('allTime')) {
      // Only Today moved. The anchor still counts earlier days under the parent,
      // so a full scan must assign those to the fork before it covers the parent.
      if (Date.parse(entry.periodWindows?.today?.capturedAt || entry.capturedAt) > captureTime) continue;
      for (const name of liveUsage('month') ? ['today'] : ['today', 'month']) {
        delete entry.periods[name];
        delete entry.periodWindows?.[name];
      }
      changedKeys.add(key);
      continue;
    }
    const supersededBy = sessionKey('antigravity', fork);
    if (entry.supersededBy === supersededBy) continue;
    entry.supersededBy = supersededBy;
    changedKeys.add(key);
  }
  for (const periodName of PERIODS) {
    if (periodName === 'today' && archive.prunedDay && day < archive.prunedDay) continue;
    if (periodName === 'month' && archive.prunedMonth && month < archive.prunedMonth) continue;
    const rawPeriod = deviceRecord?.periods?.[periodName] || deviceRecord?.[periodName];
    const period = options.canonicalSummary === true
      ? (rawPeriod && typeof rawPeriod === 'object' ? rawPeriod : { sessions: {} })
      : periodFor(deviceRecord, periodName);
    const observations = Object.values(period.sessions || {});
    if (liveKeys && periodName !== 'allTime') {
      for (const [key, entry] of Object.entries(archive.sessions)) {
        const identity = sessionKey(entry.client, entry.sessionId);
        if (!entry.periods?.[periodName] || !liveKeys.has(identity)
          || period.sessions?.[identity] || sourceArchivedKeys.has(key)) continue;
        const cleared = normalizedSessionFrom({ client: entry.client, sessionId: entry.sessionId, totalTokens: 0, costUsd: 0 }, identity);
        if (cleared) observations.push(cleared);
      }
    }
    for (const observation of observations) {
      const hasUsage = hasSessionUsage(observation);
      if (isReasonixSyntheticSession(observation) || !hasUsage && observation.totalTokens !== 0) continue;
      const archiveKey = sessionKey(observation.client, observation.sessionId);
      if (!archiveKey) continue;
      if (sourceArchivedKeys.has(archiveKey)) continue;
      const retained = archive.sessions[archiveKey];
      // When Today drops a session, the anchor delta leaves only its earlier
      // days (possibly zero). That remainder cannot replace a whole period.
      if (watchToday && periodName !== 'today' && !watchToday.sessions?.[archiveKey]) {
        if (!hasUsage) continue;
        const priorToday = retained?.periods?.today;
        if (priorToday && hasSessionUsage(priorToday) && shouldApplyPeriod('today', retained, day)) continue;
      }
      const session = sessionWithRetainedSettings(observation, retained?.periods?.[periodName]);
      const entry = retained || {
        client: session.client,
        sessionId: session.sessionId,
        capturedAt: capturedAtIso,
        day,
        month,
        clientIdentityGeneration: CLIENT_IDENTITY_GENERATION,
        periodWindows: {},
        periods: {}
      };
      const window = entry.periodWindows?.[periodName] || {};
      const retainedCaptureTime = Date.parse(window.capturedAt || '');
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
      if (hasUsage && entry.supersededBy && (entry.client === 'antigravity' || entry.supersededBy.startsWith('claude:'))
        && (fullScan || periodName === 'today')) {
        delete entry.supersededBy;
        changedKeys.add(archiveKey);
      }
      const sameWindow = periodName === 'today'
        ? window.day === day
        : periodName === 'month'
          ? window.month === month
          : true;
      // Every tick carries every session of all three periods, and nearly all of
      // them are unchanged, so compare before copying. A session equal to the
      // stored copy would also be equal after the round-trip; one that differs
      // only in what the round-trip drops is caught by the second comparison.
      const previous = entry.periods[periodName];
      let nextSession;
      if (!sameWindow || !sameJson(previous, session)) {
        const copy = cloneJson(session);
        delete copy.liveActivity;
        delete copy.waitingForInput;
        if (!sameWindow || !sameJson(previous, copy)) nextSession = copy;
      }
      if (!nextSession) {
        // A later confirmation is ordering evidence even when the saved zero
        // is unchanged. Persist its clock without rewriting the session payload.
        if (periodName !== 'allTime' && !hasUsage && window.capturedAt !== capturedAtIso) {
          window.capturedAt = capturedAtIso;
          confirmedZeroKeys.add(archiveKey);
        }
        continue;
      }
      entry.client = session.client;
      entry.sessionId = session.sessionId;
      entry.capturedAt = capturedAtIso;
      entry.day = day;
      entry.month = month;
      entry.periods[periodName] = nextSession;
      entry.periodWindows = entry.periodWindows || {};
      entry.periodWindows[periodName] = { capturedAt: capturedAtIso };
      if (periodName === 'today') entry.periodWindows[periodName].day = day;
      if (periodName === 'month') entry.periodWindows[periodName].month = month;
      archive.sessions[archiveKey] = entry;
      changedKeys.add(archiveKey);
    }
  }

  captureSessionDays(archive, deviceRecord, captureDate, { liveKeys, sourceArchivedKeys, changedKeys });
  if (options.cursorUsageEvents) linkLegacyCursorEvents(archive, changedKeys, options.cursorUsageEvents);
  for (const [id, parent] of legacyPiForkParents(archive, deviceRecord, { ...options, now: captureDate })) {
    const key = sessionKey('pi', id);
    archive.sessions[key].supersededBy = parent;
    changedKeys.add(key);
  }
  return { archive, changedKeys, confirmedZeroKeys };
}

// A full tick of a collector that shows native ranges carries each past day's
// sessions. A day keeps the newest observation of every session on it, so a
// session whose source files are later deleted still counts on its days. A
// session the scan still reports, but no longer on that day, has no usage left
// there. Today stays with the `today` period.
function captureSessionDays(archive, deviceRecord, captureDate, { liveKeys, sourceArchivedKeys, changedKeys }) {
  const days = deviceRecord?.nativeRangeDays;
  if (!days || typeof days !== 'object') return;
  const capturedAt = captureDate.toISOString();
  const captureTime = captureDate.getTime();
  const oldestDay = oldestRetainedDay(captureDate);
  const today = localDay(captureDate);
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
      const previous = archive.sessions[key]?.days?.[day];
      if (previous && Date.parse(previous.capturedAt) > captureTime) continue;
      // Nearly every past day is unchanged, so compare before copying, as the
      // period capture does; the second comparison sees what the copy drops.
      if (previous && sameJson(previous.session, observation)) continue;
      const session = cloneJson(observation);
      delete session.liveActivity;
      delete session.waitingForInput;
      if (previous && sameJson(previous.session, session)) continue;
      const entry = archive.sessions[key] || {
        client: session.client,
        sessionId: session.sessionId,
        capturedAt,
        day: today,
        month: localMonth(captureDate),
        clientIdentityGeneration: CLIENT_IDENTITY_GENERATION,
        periodWindows: {},
        periods: {}
      };
      (entry.days ||= {})[day] = { capturedAt, session };
      archive.sessions[key] = entry;
      changedKeys.add(key);
    }
  }
  if (!liveKeys) return;
  for (const [key, entry] of Object.entries(archive.sessions)) {
    if (!entry.days || !liveKeys.has(sessionKey(entry.client, entry.sessionId))) continue;
    for (const day of scannedDays) {
      const kept = entry.days[day];
      if (!kept || seen.get(day).has(key) || Date.parse(kept.capturedAt) > captureTime) continue;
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
  addArchivedUsage(period, archived);
}

function addArchivedUsage(period, archived) {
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

// An anchored row already contributes every day before Today. Restore only
// the missing slice, using the same breakdown accounting as whole-row replay.
function restoreWatchToday(period, key, today) {
  const past = period.sessions[key];
  const merged = mergePeriods({ sessions: { [key]: past } }, { sessions: { [key]: today } });
  period.sessions[key] = { ...merged.sessions[key], archived: true };
  addArchivedUsage(period, today);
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

function shouldApplyPeriod(periodName, entry, todayKey, monthKey) {
  const window = entry?.periodWindows?.[periodName] || {};
  if (periodName === 'today') return (window.day || entry.day) === todayKey;
  if (periodName === 'month') return (window.month || entry.month) === monthKey;
  return periodName === 'allTime';
}

function applySessionUsageArchive(summary, archive, options = {}) {
  const normalizedArchive = options.canonical === true
    ? canonicalSessionUsageArchive(archive)
    : normalizeSessionUsageArchive(archive);
  const forkParents = legacyPiForkParents(normalizedArchive, summary, options);
  const now = toDate(options.now);
  let todayKey = null;
  let monthKey = null;
  const shouldApply = (periodName, entry) => {
    if (periodName === 'today') return shouldApplyPeriod(periodName, entry, todayKey ??= localDay(now));
    if (periodName === 'month') return shouldApplyPeriod(periodName, entry, undefined, monthKey ??= localMonth(now));
    return periodName === 'allTime';
  };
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
    for (const periodName of PERIODS) {
      const session = entry.periods?.[periodName];
      if (!session || !shouldApply(periodName, entry)) continue;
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
      const observedAt = Date.parse(entry.periodWindows?.[periodName]?.capturedAt || entry.capturedAt || '') || 0;
      selectRetainedRow(retainedRows, { periodName, period, key, entry, session, observedAt, archiveKey });
    }
  }
  replayRetainedRows(retainedRows, forkParents, normalizedArchive.sessions, options.shareSessions === true);
  if (next.sessionUsageArchiveFullScan === false) {
    // Use only Today rows that survived alias and fork reconciliation. Absent
    // broader rows already received their whole archived period above.
    for (const { periodName, period, key } of retainedRows.values()) {
      if (periodName !== 'today' || !period.sessions[key]?.archived) continue;
      for (const name of ['month', 'allTime']) {
        const past = periodContainer[name]?.sessions?.[key];
        if (past && !past.archived) restoreWatchToday(targetFor(name), key, period.sessions[key]);
      }
    }
  }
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

function isCoveredByReplacement(period, waiting, archivedSessions, archiveKey, supersededBy) {
  const seen = new Set([archiveKey]);
  for (let key = supersededBy; key && !seen.has(key); key = archivedSessions[key]?.supersededBy) {
    if (period.sessions[key] || waiting.has(key)) return true;
    seen.add(key);
  }
  return false;
}

function replayRetainedRows(retainedRows, forkParents, archivedSessions, shareSessions = false) {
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
  const waitingByPeriod = new Map();
  for (const [period, archiveKey] of supersededRows) {
    if (!waitingByPeriod.has(period)) waitingByPeriod.set(period, new Set());
    waitingByPeriod.get(period).add(archiveKey);
  }
  for (const [period, archiveKey, session, supersededBy] of supersededRows) {
    const waiting = waitingByPeriod.get(period);
    waiting.delete(archiveKey);
    if (!isCoveredByReplacement(period, waiting, archivedSessions, archiveKey, supersededBy)) {
      addArchivedSession(period, session, archiveKey, shareSessions);
    }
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
function sessionForRange(entry, window, today, key) {
  const single = window.start === window.end && window.start < today ? entry.days?.[window.start] : null;
  const days = window.start === window.end
    ? (single ? [[window.start, single]] : [])
    : Object.entries(entry.days || {}).filter(([day]) => day >= window.start && day <= window.end && day < today);
  const rows = days.map(([, value]) => value.session);
  const captures = days.map(([, value]) => Date.parse(value.capturedAt) || 0);
  if (window.start <= today && today <= window.end && entry.periods?.today && shouldApplyPeriod('today', entry, today)) {
    rows.push(entry.periods.today);
    captures.push(Date.parse(entry.periodWindows?.today?.capturedAt || entry.capturedAt || '') || 0);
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
// All Time take it from their retained periods. An anchored past row can
// still need the Today contribution restored by applySessionUsageArchive.
function applySessionDayArchive(summary, archive, options = {}) {
  const ranges = summary?.nativeRanges;
  const windows = summary?.nativeRangeWindows;
  if (!ranges || typeof ranges !== 'object' || !windows || typeof windows !== 'object') return summary;
  const normalizedArchive = options.canonical === true ? canonicalSessionUsageArchive(archive) : normalizeSessionUsageArchive(archive);
  const now = toDate(options.now);
  const today = localDay(now);
  // A client that is no longer tracked keeps its own archive; its retained
  // days never fill the ranges.
  const tracked = new Set(String(options.activeClients || '').split(',').map(normalizeClientName).filter(Boolean));
  // Only entries with retained days or a retained Today can add to a range.
  const candidates = [];
  for (const [archiveKey, entry] of Object.entries(normalizedArchive.sessions)) {
    if (!entry.days && !entry.periods?.today) continue;
    if (tracked.size && !tracked.has(normalizeClientName(entry.client))) continue;
    if (isForkEraPromaSession(entry.client, entry.sessionId)) continue;
    candidates.push([sessionKey(entry.client, entry.sessionId) || archiveKey, entry, archiveKey]);
  }
  if (!candidates.length) return summary;
  const dayCandidates = new Map();
  for (const window of Object.values(windows)) {
    if (window?.start && window.start === window.end) dayCandidates.set(window.start, []);
  }
  if (dayCandidates.size) {
    for (const candidate of candidates) {
      const [, entry] = candidate;
      for (const day of Object.keys(entry.days || {})) {
        if (day < today) dayCandidates.get(day)?.push(candidate);
      }
      if (entry.periods?.today) dayCandidates.get(today)?.push(candidate);
    }
  }
  const retainedRows = new Map();
  const targets = new Map();
  for (const [name, range] of Object.entries(ranges)) {
    const window = windows[name];
    if (!range || typeof range !== 'object' || !window?.start || !window?.end) continue;
    const relevant = window.start === window.end ? dayCandidates.get(window.start) : candidates;
    const watchSessions = summary.sessionUsageArchiveFullScan === false && window.end === today
      ? summary.today?.sessions : null;
    for (const [key, entry, archiveKey] of relevant) {
      if (range.sessions?.[key]) {
        if (!watchSessions?.[key]?.archived) continue;
        if (!targets.has(name)) targets.set(name, writablePeriod(range));
        const target = targets.get(name);
        if (!target.sessions[key].archived) restoreWatchToday(target, key, watchSessions[key]);
        continue;
      }
      const restored = sessionForRange(entry, window, today, key);
      if (!restored) continue;
      // Copied only once a row can reach the range, never written in place.
      if (!targets.has(name)) targets.set(name, writablePeriod(range));
      selectRetainedRow(retainedRows, { periodName: name, period: targets.get(name), key, entry, archiveKey, ...restored });
    }
  }
  if (!targets.size) return summary;
  replayRetainedRows(retainedRows, legacyPiForkParents(normalizedArchive, summary, options), normalizedArchive.sessions, true);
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
