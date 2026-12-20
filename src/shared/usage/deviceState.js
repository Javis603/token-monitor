'use strict';

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);
const { filterReasonixSyntheticSessions } = require('../providers/reasonix/sessionGuard');
const { applyActivityPatch, materializeActivity } = require('../sessionActivityProjection');

const PARTIAL_USAGE_CARRY_FIELDS = Object.freeze([
  'month',
  'allTime',
  'clientStatus',
  'clientHealth',
  'wslStatus',
  'periodWindows',
  'historyAvailable',
  'projectsEnabled',
  'allTimeProjectsOmitted',
  'allTimeProjectsIncomplete',
  'sessionDetailsOmitted',
  'periodProjectsOmitted',
  'nativeSessions',
  'nativeProjects',
  // A Today/Month preview keeps the last native ranges until the full result
  // replaces or drops them, instead of flashing the History fallback.
  'nativeRanges',
  'nativeRangeWindows',
  'syncUploadIntervalMs'
]);

function cloneValue(value, seen = new Map()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const copy = [];
    seen.set(value, copy);
    for (const entry of value) copy.push(cloneValue(entry, seen));
    return copy;
  }
  const copy = Object.create(Object.getPrototypeOf(value) === null ? null : Object.prototype);
  seen.set(value, copy);
  for (const key of Object.keys(value)) copy[key] = cloneValue(value[key], seen);
  return copy;
}

function captureCodexOllamaTokens(period) {
  const fromRows = period.codexOllamaTokens;
  delete period.codexOllamaTokens;
  const codex = period.clients?.codex;
  if (!Number.isSafeInteger(codex) || codex <= 0) {
    delete period.codexOllamaModels;
    return;
  }
  let tokens = 0;
  for (const session of Object.values(period.sessions || {})) {
    if (session?.client !== 'codex') continue;
    const reported = session.providers?.ollama;
    if (Number.isSafeInteger(reported) && Number.isSafeInteger(session.totalTokens)) {
      tokens += Math.max(0, Math.min(reported, session.totalTokens));
    }
  }
  // Older collectors only carry session summaries. This is an alternate
  // observation of the same usage and must not be added to the row count.
  const count = Math.min(Math.max(tokens, Number.isSafeInteger(fromRows) ? fromRows : 0), codex);
  if (count > 0) period.codexOllamaTokens = count;
  else delete period.codexOllamaModels;
}

function sanitizeUsagePeriods(value, ownsSummary) {
  const next = ownsSummary && value ? value : cloneValue(value || {});
  const periods = next?.periods && typeof next.periods === 'object' ? next.periods : next;
  for (const periodName of ['today', 'month', 'allTime']) {
    const period = periods?.[periodName];
    if (period && typeof period === 'object' && hasOwn(period, 'sessions')) {
      period.sessions = filterReasonixSyntheticSessions(period.sessions);
      // Host and agent uploads discard All Time sessions. Capture the known
      // provider subset from this scan before those rows are removed.
      captureCodexOllamaTokens(period);
    }
  }
  return next;
}

function normalizedEnvelope(value) {
  const envelope = {};
  for (const [key, entry] of Object.entries(value || {})) {
    if (entry !== undefined) envelope[key] = cloneValue(entry);
  }
  return envelope;
}

// Take ownership of a freshly deserialized worker summary. Other producers
// may retain their input, so copy it before sanitizing. After sanitation, the
// parts are immutable and carried fields can be shared across usage parts.
function mergeUsagePart(previous, incoming, ownsSummary) {
  const next = sanitizeUsagePeriods(incoming, ownsSummary);
  delete next.limits;
  if (!previous) return next;

  if (!hasOwn(next, 'history') && hasOwn(previous, 'history')) {
    next.history = previous.history;
  }

  const partial = !hasOwn(next, 'month') || !hasOwn(next, 'allTime');
  if (partial) {
    // A carried period keeps the window it was collected under; only the
    // periods this update scanned take its windows. Otherwise last month's
    // total would read as this month's after a month boundary.
    if (hasOwn(next, 'periodWindows') && hasOwn(previous, 'periodWindows')) {
      const windows = { ...previous.periodWindows };
      for (const period of ['today', 'month', 'allTime']) {
        if (hasOwn(next, period) && next.periodWindows?.[period]) windows[period] = next.periodWindows[period];
      }
      next.periodWindows = windows;
    }
    for (const field of PARTIAL_USAGE_CARRY_FIELDS) {
      if (!hasOwn(next, field) && hasOwn(previous, field)) {
        next[field] = previous[field];
      }
    }
  }
  return next;
}

// Desktop readers can retain these periods for many limits publications.
// Mark only trees we own and have frozen, never arbitrary caller-frozen input.
const sharedPeriods = new WeakSet();

function freezeTree(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const key of Object.keys(value)) freezeTree(value[key]);
}

const accountingPeriods = new Set(['today', 'month', 'allTime']);
const sharedViews = new Set(['nativeRanges', 'nativeSessions', 'nativeProjects', 'dailySessionPeriods']);

// Worker messages are structured clones of plain accounting data. Preserve
// field order too: both row fingerprints and serialized uploads observe it.
function sameRowValue(a, b) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
  } else if (Object.getPrototypeOf(a) !== Object.prototype || Object.getPrototypeOf(b) !== Object.prototype) return false;
  const keys = Object.keys(a);
  const previous = Object.keys(b);
  if (keys.length !== previous.length) return false;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (key !== previous[i] || !sameRowValue(a[key], b[key])) return false;
  }
  return true;
}

// Older renderer snapshots can still be pulled after the next scan. Reuse
// identical rows only from the previous immutable publication. Incoming
// membership, ordering and metadata always come from the new scan.
function reuseSessionRows(period, previous) {
  const rows = period?.sessions;
  const before = previous?.sessions;
  if (!rows || !before || rows === before || !Object.isFrozen(before)) return;
  for (const key of Object.keys(rows)) {
    if (Object.hasOwn(before, key) && sameRowValue(rows[key], before[key])) rows[key] = before[key];
  }
}

function sharePeriods(usage) {
  // Preserve field order for serialized uploads. Only the three accounting
  // periods participate in the period normalization cache.
  const copy = { ...usage };
  const seen = new Map();
  for (const [name, value] of Object.entries(usage)) {
    if (accountingPeriods.has(name)) {
      if (value && typeof value === 'object') {
        freezeTree(value);
        sharedPeriods.add(value);
      }
    } else if (sharedViews.has(name)) {
      freezeTree(value);
    } else {
      copy[name] = cloneValue(value, seen);
    }
  }
  return copy;
}

function createDeviceState(options = {}) {
  const epoch = options.epoch ?? 0;
  const envelope = normalizedEnvelope(options.envelope);
  const onRecord = typeof options.onRecord === 'function' ? options.onRecord : null;
  const onColdPreview = typeof options.onColdPreview === 'function' ? options.onColdPreview : null;
  let usagePart = null;
  // Previews received before the first complete baseline. Kept out of usagePart
  // because every publish, limits-only ones included, sends usagePart, and a
  // record is taken as complete by everything downstream (display, exports,
  // archive capture, uploads): a Today-only part there reads as a device whose
  // month and all-time are zero.
  let coldUsagePart = null;
  let limitsPart = hasOwn(options, 'initialLimits') ? cloneValue(options.initialLimits) : undefined;
  // The parts as of the last publish. The parts are never mutated in place, so
  // holding them is enough to rebuild that record on demand.
  let published = null;
  let hasCompleteUsageBaseline = false;
  let revision = 0;
  let stopped = false;

  function accepts(meta) {
    if (stopped) return false;
    return !hasOwn(meta, 'epoch') || meta.epoch === epoch;
  }

  function recordFrom(parts, copyUsage = cloneValue) {
    const record = { ...copyUsage(materializeActivity(parts.usagePart)), ...cloneValue(envelope) };
    if (parts.limitsPart !== undefined) record.limits = cloneValue(parts.limitsPart);
    return record;
  }

  // Snapshots and cold previews stay detached even for read-only consumers.
  const copyPublishedUsage = options.readOnlyPeriods === true ? sharePeriods : cloneValue;
  function publish(source, reason, deferUpload = false) {
    if (!usagePart || stopped) return null;
    published = { usagePart, limitsPart };
    const record = recordFrom(published, copyPublishedUsage);
    revision += 1;
    const meta = { revision, source, reason, epoch, ...(deferUpload ? { deferUpload: true } : {}) };
    if (onRecord) onRecord(record, meta);
    return record;
  }

  function updateUsage(summary, reason = 'usage', meta = {}) {
    if (!accepts(meta)) return null;
    const cold = meta.preview === true && !hasCompleteUsageBaseline;
    const next = mergeUsagePart(cold ? coldUsagePart : usagePart, summary, meta.ownsSummary === true);
    if (hasOwn(next, 'month') && hasOwn(next, 'allTime')) {
      hasCompleteUsageBaseline = true;
    }
    if (cold && !hasCompleteUsageBaseline) {
      coldUsagePart = next;
      // Not a record, for the same reason. A caller holding last-known values
      // for the missing windows can still show the fresh ones, unexported.
      if (onColdPreview) onColdPreview(recordFrom({ usagePart: next, limitsPart }), { source: 'usage', reason, epoch });
      return null;
    }
    if (usagePart && options.readOnlyPeriods === true && meta.ownsSummary === true && options.hasRetainedSnapshots?.()) {
      for (const name of accountingPeriods) reuseSessionRows(next[name], usagePart[name]);
      for (const name of Object.keys(next.nativeRanges || {})) {
        reuseSessionRows(next.nativeRanges[name], usagePart.nativeRanges?.[name]);
      }
    }
    coldUsagePart = null;
    usagePart = next;
    return publish('usage', reason);
  }

  function updateLimits(limits, reason = 'limits', meta = {}) {
    if (!accepts(meta)) return null;
    limitsPart = cloneValue(limits);
    // Limits often land long before the first complete usage. They cannot ride
    // a record yet, but the cold-preview observer can show them.
    if (!hasCompleteUsageBaseline && onColdPreview) {
      onColdPreview(recordFrom({ usagePart: coldUsagePart || {}, limitsPart }), { source: 'limits', reason, epoch });
    }
    return publish('limits', reason, meta.deferUpload);
  }

  function updateActivity(patch, meta = {}) {
    if (!accepts(meta) || !usagePart || !hasCompleteUsageBaseline) return false;
    // Copy only the bounded patch. Accounting maps remain shared; ordinary
    // session rows are materialized only for a real publish/snapshot request.
    usagePart = applyActivityPatch(usagePart, cloneValue(patch));
    if (published) published = { usagePart, limitsPart: published.limitsPart };
    return true;
  }

  function getSnapshot() {
    return published ? recordFrom(published) : null;
  }

  function stop() {
    stopped = true;
  }

  return {
    getSnapshot,
    stop,
    updateLimits,
    updateActivity,
    updateUsage
  };
}

module.exports = {
  createDeviceState,
  isSharedPeriod: (period) => sharedPeriods.has(period)
};
