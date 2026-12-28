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

function cloneValue(value, seen) {
  if (value === null || typeof value !== 'object') return value;
  const map = seen || new Map();
  const existing = map.get(value);
  if (existing !== undefined) return existing;
  if (Array.isArray(value)) {
    const len = value.length;
    const copy = new Array(len);
    map.set(value, copy);
    for (let i = 0; i < len; i += 1) {
      const entry = value[i];
      copy[i] = entry !== null && typeof entry === 'object' ? cloneValue(entry, map) : entry;
    }
    return copy;
  }
  const copy = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
  map.set(value, copy);
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const child = value[key];
    copy[key] = child !== null && typeof child === 'object' ? cloneValue(child, map) : child;
  }
  return copy;
}

function sanitizeUsagePeriods(value, ownsSummary, previous, reuseFrozen) {
  const next = ownsSummary && value
    ? value
    : (reuseFrozen && previous ? cloneUsageWithReuse(value || {}, previous) : cloneValue(value || {}));
  const periods = next?.periods && typeof next.periods === 'object' ? next.periods : next;
  for (const periodName of ['today', 'month', 'allTime']) {
    const period = periods?.[periodName];
    if (period && typeof period === 'object' && hasOwn(period, 'sessions')) {
      period.sessions = filterReasonixSyntheticSessions(period.sessions);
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
function mergeUsagePart(previous, incoming, ownsSummary, reuseFrozen = false) {
  const next = sanitizeUsagePeriods(incoming, ownsSummary, previous, reuseFrozen);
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
const frozenSubtrees = new WeakSet();

function freezeTree(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const entry = value[i];
      if (entry && typeof entry === 'object' && !Object.isFrozen(entry)) freezeTree(entry);
    }
    return;
  }
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i += 1) {
    const child = value[keys[i]];
    if (child && typeof child === 'object' && !Object.isFrozen(child)) freezeTree(child);
  }
}

function markFrozenTree(value) {
  if (!value || typeof value !== 'object') return;
  freezeTree(value);
  frozenSubtrees.add(value);
}

const accountingPeriods = new Set(['today', 'month', 'allTime']);
const sharedViews = new Set(['nativeRanges', 'nativeSessions', 'nativeProjects', 'dailySessionPeriods', 'history']);

// Worker messages are structured clones of plain accounting data. Preserve
// field order too: both row fingerprints and serialized uploads observe it.
// Lazily tracks active ancestors and bidirectional object mappings when
// recursing into nested objects so flat rows allocate nothing, cycles safely
// decline reuse, and shared-reference topology must match in both directions.
function sameRowValue(a, b, activeA, activeB, mapAtoB, mapBtoA) {
  if (Object.is(a, b)) {
    if (a && typeof a === 'object' && mapAtoB) {
      if ((mapAtoB.has(a) && mapAtoB.get(a) !== a) || (mapBtoA.has(a) && mapBtoA.get(a) !== a)) return false;
      mapAtoB.set(a, a);
      mapBtoA.set(a, a);
    }
    return true;
  }
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (activeA?.has(a) || activeB?.has(b)) return false;
  if (mapAtoB?.has(a)) return mapAtoB.get(a) === b;
  if (mapBtoA?.has(b)) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    let entered = false;
    for (let i = 0; i < a.length; i += 1) {
      const av = a[i];
      const bv = b[i];
      if (av === null || typeof av !== 'object') {
        if (Object.is(av, bv)) continue;
        if (entered) { activeA.delete(a); activeB.delete(b); }
        return false;
      }
      if (bv === null || typeof bv !== 'object') {
        if (entered) { activeA.delete(a); activeB.delete(b); }
        return false;
      }
      if (!entered) {
        if (!activeA) { activeA = new Set(); activeB = new Set(); mapAtoB = new Map(); mapBtoA = new Map(); }
        activeA.add(a);
        activeB.add(b);
        entered = true;
      }
      if (!sameRowValue(av, bv, activeA, activeB, mapAtoB, mapBtoA)) {
        activeA.delete(a);
        activeB.delete(b);
        return false;
      }
    }
    if (entered) {
      activeA.delete(a);
      activeB.delete(b);
    }
    if (mapAtoB) {
      mapAtoB.set(a, b);
      mapBtoA.set(b, a);
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const protoA = Object.getPrototypeOf(a);
  const protoB = Object.getPrototypeOf(b);
  if (protoA !== protoB || (protoA !== Object.prototype && protoA !== null)) return false;
  const keys = Object.keys(a);
  const previous = Object.keys(b);
  if (keys.length !== previous.length) return false;
  let entered = false;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key !== previous[i]) {
      if (entered) { activeA.delete(a); activeB.delete(b); }
      return false;
    }
    const av = a[key];
    const bv = b[key];
    if (av === null || typeof av !== 'object') {
      if (Object.is(av, bv)) continue;
      if (entered) { activeA.delete(a); activeB.delete(b); }
      return false;
    }
    if (bv === null || typeof bv !== 'object') {
      if (entered) { activeA.delete(a); activeB.delete(b); }
      return false;
    }
    if (!entered) {
      if (!activeA) { activeA = new Set(); activeB = new Set(); mapAtoB = new Map(); mapBtoA = new Map(); }
      activeA.add(a);
      activeB.add(b);
      entered = true;
    }
    if (!sameRowValue(av, bv, activeA, activeB, mapAtoB, mapBtoA)) {
      activeA.delete(a);
      activeB.delete(b);
      return false;
    }
  }
  if (entered) {
    activeA.delete(a);
    activeB.delete(b);
  }
  if (mapAtoB) {
    mapAtoB.set(a, b);
    mapBtoA.set(b, a);
  }
  return true;
}

function isPlainRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Reuse deeply-frozen rows from a previous immutable publication when cloning
// an in-process collector summary for a read-only consumer. Single-pass lazy
// copy avoids double-walking maps when a single session or day changes.
function cloneRowMapWithReuse(rows, previousRows, seen) {
  if (!isPlainRecord(rows) || !isPlainRecord(previousRows)) return cloneValue(rows, seen);
  const proto = Object.getPrototypeOf(rows);
  const prevKeys = Object.keys(previousRows);
  const keys = Object.keys(rows);
  let copy = proto === Object.getPrototypeOf(previousRows) && keys.length === prevKeys.length
    ? null
    : (proto === null ? Object.create(null) : {});
  if (copy && seen) seen.set(rows, copy);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const entry = rows[key];
    const prevEntry = Object.hasOwn(previousRows, key) ? previousRows[key] : undefined;
    const reused = prevEntry !== undefined && sameRowValue(entry, prevEntry);
    if (!copy && (!reused || prevKeys[i] !== key)) {
      copy = proto === null ? Object.create(null) : {};
      if (seen) seen.set(rows, copy);
      for (let j = 0; j < i; j += 1) copy[keys[j]] = previousRows[keys[j]];
    }
    const nextEntry = reused ? prevEntry : cloneValue(entry, seen);
    if (copy) copy[key] = nextEntry;
  }
  return copy || previousRows;
}

function clonePeriodWithReuse(period, previousPeriod, allowWholeReuse, seen) {
  if (!isPlainRecord(period) || !isPlainRecord(previousPeriod)) return cloneValue(period, seen);
  const proto = Object.getPrototypeOf(period);
  const prevKeys = Object.keys(previousPeriod);
  const keys = Object.keys(period);
  let copy = allowWholeReuse && proto === Object.getPrototypeOf(previousPeriod) && keys.length === prevKeys.length
    ? null
    : (proto === null ? Object.create(null) : {});
  if (copy && seen) seen.set(period, copy);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const child = period[key];
    const hasPrev = Object.hasOwn(previousPeriod, key);
    const prevChild = hasPrev ? previousPeriod[key] : undefined;
    let nextChild;
    let identical = false;
    if ((key === 'sessions' || key === 'projects') && hasPrev) {
      nextChild = cloneRowMapWithReuse(child, prevChild, seen);
      identical = nextChild === prevChild;
    } else if (child !== null && typeof child === 'object') {
      if (hasPrev && sameRowValue(child, prevChild)) {
        nextChild = prevChild;
        identical = true;
      } else {
        if (!copy) {
          copy = proto === null ? Object.create(null) : {};
          if (seen) seen.set(period, copy);
          for (let j = 0; j < i; j += 1) copy[keys[j]] = previousPeriod[keys[j]];
        }
        nextChild = cloneValue(child, seen);
      }
    } else {
      nextChild = child;
      identical = hasPrev && Object.is(child, prevChild);
    }
    if (!copy && (!identical || prevKeys[i] !== key)) {
      copy = proto === null ? Object.create(null) : {};
      if (seen) seen.set(period, copy);
      for (let j = 0; j < i; j += 1) copy[keys[j]] = previousPeriod[keys[j]];
    }
    if (copy) copy[key] = nextChild;
  }
  return copy || previousPeriod;
}

function clonePeriodMapWithReuse(periodMap, previousMap, seen) {
  if (!isPlainRecord(periodMap) || !isPlainRecord(previousMap)) return cloneValue(periodMap, seen);
  const proto = Object.getPrototypeOf(periodMap);
  const prevKeys = Object.keys(previousMap);
  const keys = Object.keys(periodMap);
  let copy = proto === Object.getPrototypeOf(previousMap) && keys.length === prevKeys.length
    ? null
    : (proto === null ? Object.create(null) : {});
  if (copy && seen) seen.set(periodMap, copy);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const period = periodMap[key];
    const prevPeriod = Object.hasOwn(previousMap, key) ? previousMap[key] : undefined;
    if (prevPeriod === undefined && !copy) {
      copy = proto === null ? Object.create(null) : {};
      if (seen) seen.set(periodMap, copy);
      for (let j = 0; j < i; j += 1) copy[keys[j]] = previousMap[keys[j]];
    }
    const nextPeriod = prevPeriod !== undefined ? clonePeriodWithReuse(period, prevPeriod, true, seen) : cloneValue(period, seen);
    if (!copy && (nextPeriod !== prevPeriod || prevKeys[i] !== key)) {
      copy = proto === null ? Object.create(null) : {};
      if (seen) seen.set(periodMap, copy);
      for (let j = 0; j < i; j += 1) copy[keys[j]] = previousMap[keys[j]];
    }
    if (copy) copy[key] = nextPeriod;
  }
  return copy || previousMap;
}

function cloneUsageWithReuse(incoming, previous) {
  if (!isPlainRecord(incoming) || !isPlainRecord(previous)) return cloneValue(incoming);
  const copy = Object.getPrototypeOf(incoming) === null ? Object.create(null) : {};
  const seen = new Map([[incoming, copy]]);
  const keys = Object.keys(incoming);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const value = incoming[key];
    if (value === null || typeof value !== 'object') {
      copy[key] = value;
      continue;
    }
    const prevValue = Object.hasOwn(previous, key) ? previous[key] : undefined;
    if (prevValue && frozenSubtrees.has(prevValue)) {
      if (accountingPeriods.has(key)) {
        // Keep the top-level period container mutable for Reasonix filtering
        // while reusing identical deeply-frozen session and project rows.
        copy[key] = clonePeriodWithReuse(value, prevValue, false, seen);
        continue;
      }
      if (key === 'nativeRanges' || key === 'dailySessionPeriods') {
        copy[key] = clonePeriodMapWithReuse(value, prevValue, seen);
        continue;
      }
      if (sharedViews.has(key) && sameRowValue(value, prevValue)) {
        copy[key] = prevValue;
        continue;
      }
    }
    copy[key] = cloneValue(value, seen);
  }
  return copy;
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
  let seen;
  const keys = Object.keys(usage);
  for (let i = 0; i < keys.length; i += 1) {
    const name = keys[i];
    const value = usage[name];
    if (accountingPeriods.has(name)) {
      if (value && typeof value === 'object') {
        markFrozenTree(value);
        sharedPeriods.add(value);
      }
    } else if (sharedViews.has(name)) {
      markFrozenTree(value);
    } else if (value !== null && typeof value === 'object') {
      if (!seen) seen = new Map([[usage, copy]]);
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
    const next = mergeUsagePart(
      cold ? coldUsagePart : usagePart,
      summary,
      meta.ownsSummary === true,
      !cold && options.readOnlyPeriods === true
    );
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
