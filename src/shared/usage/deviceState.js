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

const PENDING_CONTAINER_CYCLE = Symbol('pendingContainerCycle');

function cloneValue(value, seen, pending) {
  if (value === null || typeof value !== 'object') return value;
  if (pending?.has(value)) throw PENDING_CONTAINER_CYCLE;
  const map = seen || new Map();
  const existing = map.get(value);
  if (existing !== undefined) return existing;
  if (Array.isArray(value)) {
    const len = value.length;
    const copy = new Array(len);
    map.set(value, copy);
    for (let i = 0; i < len; i += 1) {
      const entry = value[i];
      copy[i] = entry !== null && typeof entry === 'object' ? cloneValue(entry, map, pending) : entry;
    }
    return copy;
  }
  const copy = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
  map.set(value, copy);
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const child = value[key];
    copy[key] = child !== null && typeof child === 'object' ? cloneValue(child, map, pending) : child;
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
const frozenNodes = new WeakSet();

function freezeTree(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
  Object.freeze(value);
  frozenNodes.add(value);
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
// decline reuse, and shared-reference topology matches across the whole graph.
function sameRowValue(a, b, seen, usedPrev, state, pending) {
  if (a === null || typeof a !== 'object' || b === null || typeof b !== 'object') {
    return Object.is(a, b);
  }
  if (pending?.has(a)) throw PENDING_CONTAINER_CYCLE;
  if (!seen && Object.is(a, b)) return true;
  if (state?.activeA?.has(a) || state?.activeB?.has(b)) return false;
  if (seen?.has(a)) return seen.get(a) === b;
  if (usedPrev?.has(b)) return false;
  if (state?.localAtoB?.has(a)) return state.localAtoB.get(a) === b;
  if (state?.localBtoA?.has(b)) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    let entered = false;
    for (let i = 0; i < a.length; i += 1) {
      const av = a[i];
      const bv = b[i];
      if (av === null || typeof av !== 'object') {
        if (Object.is(av, bv)) continue;
        if (entered) { state.activeA.delete(a); state.activeB.delete(b); }
        return false;
      }
      if (bv === null || typeof bv !== 'object') {
        if (entered) { state.activeA.delete(a); state.activeB.delete(b); }
        return false;
      }
      if (!entered) {
        if (!state) state = { activeA: null, activeB: null, localAtoB: null, localBtoA: null };
        if (!state.activeA) {
          state.activeA = new Set();
          state.activeB = new Set();
          state.localAtoB = new Map();
          state.localBtoA = new Map();
        }
        state.activeA.add(a);
        state.activeB.add(b);
        entered = true;
      }
      if (!sameRowValue(av, bv, seen, usedPrev, state, pending)) {
        state.activeA.delete(a);
        state.activeB.delete(b);
        return false;
      }
    }
    if (entered) {
      state.activeA.delete(a);
      state.activeB.delete(b);
    }
    if (state?.localAtoB) {
      state.localAtoB.set(a, b);
      state.localBtoA.set(b, a);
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
      if (entered) { state.activeA.delete(a); state.activeB.delete(b); }
      return false;
    }
    const av = a[key];
    const bv = b[key];
    if (av === null || typeof av !== 'object') {
      if (Object.is(av, bv)) continue;
      if (entered) { state.activeA.delete(a); state.activeB.delete(b); }
      return false;
    }
    if (bv === null || typeof bv !== 'object') {
      if (entered) { state.activeA.delete(a); state.activeB.delete(b); }
      return false;
    }
    if (!entered) {
      if (!state) state = { activeA: null, activeB: null, localAtoB: null, localBtoA: null };
      if (!state.activeA) {
        state.activeA = new Set();
        state.activeB = new Set();
        state.localAtoB = new Map();
        state.localBtoA = new Map();
      }
      state.activeA.add(a);
      state.activeB.add(b);
      entered = true;
    }
    if (!sameRowValue(av, bv, seen, usedPrev, state, pending)) {
      state.activeA.delete(a);
      state.activeB.delete(b);
      return false;
    }
  }
  if (entered) {
    state.activeA.delete(a);
    state.activeB.delete(b);
  }
  if (state?.localAtoB) {
    state.localAtoB.set(a, b);
    state.localBtoA.set(b, a);
  }
  return true;
}

// Verify an incoming subtree matches a previously frozen subtree without
// violating traversal-wide bijection, then commit its object correspondences.
function tryReuseSubtree(a, b, seen, usedPrev, pending) {
  if (a === null || typeof a !== 'object' || b === null || typeof b !== 'object') {
    return Object.is(a, b);
  }
  if (pending?.has(a)) throw PENDING_CONTAINER_CYCLE;
  if (seen.has(a)) return seen.get(a) === b;
  if (usedPrev.has(b)) return false;
  const state = { activeA: null, activeB: null, localAtoB: null, localBtoA: null };
  if (!sameRowValue(a, b, seen, usedPrev, state, pending)) return false;
  seen.set(a, b);
  usedPrev.add(b);
  if (state.localAtoB) {
    for (const [src, dst] of state.localAtoB) {
      seen.set(src, dst);
      usedPrev.add(dst);
    }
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
function cloneRowMapWithReuse(rows, previousRows, seen, usedPrev, pending) {
  if (rows && typeof rows === 'object') {
    if (pending.has(rows)) throw PENDING_CONTAINER_CYCLE;
    if (seen.has(rows)) return seen.get(rows);
  }
  if (!isPlainRecord(rows) || !isPlainRecord(previousRows)) return cloneValue(rows, seen, pending);
  const proto = Object.getPrototypeOf(rows);
  const prevKeys = Object.keys(previousRows);
  const keys = Object.keys(rows);
  let copy = !usedPrev.has(previousRows) && proto === Object.getPrototypeOf(previousRows) && keys.length === prevKeys.length
    ? null
    : (proto === null ? Object.create(null) : {});
  if (copy) seen.set(rows, copy);
  else pending.add(rows);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const entry = rows[key];
    const hasPrev = Object.hasOwn(previousRows, key);
    const prevEntry = hasPrev ? previousRows[key] : undefined;
    let nextEntry;
    let reused = false;
    if (entry !== null && typeof entry === 'object') {
      if (entry === rows) {
        if (!copy) {
          copy = proto === null ? Object.create(null) : {};
          pending.delete(rows);
          seen.set(rows, copy);
          for (let j = 0; j < i; j += 1) copy[keys[j]] = previousRows[keys[j]];
        }
        nextEntry = copy;
      } else if (pending.has(entry)) {
        throw PENDING_CONTAINER_CYCLE;
      } else if (seen.has(entry)) {
        nextEntry = seen.get(entry);
        reused = hasPrev && nextEntry === prevEntry;
      } else if (hasPrev && tryReuseSubtree(entry, prevEntry, seen, usedPrev, pending)) {
        nextEntry = prevEntry;
        reused = true;
      } else {
        if (!copy) {
          copy = proto === null ? Object.create(null) : {};
          pending.delete(rows);
          seen.set(rows, copy);
          for (let j = 0; j < i; j += 1) copy[keys[j]] = previousRows[keys[j]];
        }
        nextEntry = cloneValue(entry, seen, pending);
      }
    } else {
      nextEntry = entry;
      reused = hasPrev && Object.is(entry, prevEntry);
    }
    if (!copy && (!reused || prevKeys[i] !== key)) {
      copy = proto === null ? Object.create(null) : {};
      pending.delete(rows);
      seen.set(rows, copy);
      for (let j = 0; j < i; j += 1) copy[keys[j]] = previousRows[keys[j]];
    }
    if (copy) copy[key] = nextEntry;
  }
  if (!copy) {
    pending.delete(rows);
    seen.set(rows, previousRows);
    usedPrev.add(previousRows);
    return previousRows;
  }
  return copy;
}

function clonePeriodWithReuse(period, previousPeriod, allowWholeReuse, seen, usedPrev, pending) {
  if (period && typeof period === 'object') {
    if (pending.has(period)) throw PENDING_CONTAINER_CYCLE;
    if (seen.has(period)) return seen.get(period);
  }
  if (!isPlainRecord(period) || !isPlainRecord(previousPeriod)) return cloneValue(period, seen, pending);
  const proto = Object.getPrototypeOf(period);
  const prevKeys = Object.keys(previousPeriod);
  const keys = Object.keys(period);
  let copy = allowWholeReuse && !usedPrev.has(previousPeriod)
    && proto === Object.getPrototypeOf(previousPeriod) && keys.length === prevKeys.length
    ? null
    : (proto === null ? Object.create(null) : {});
  if (copy) seen.set(period, copy);
  else pending.add(period);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const child = period[key];
    const hasPrev = Object.hasOwn(previousPeriod, key);
    const prevChild = hasPrev ? previousPeriod[key] : undefined;
    let nextChild;
    let identical = false;
    if (child === period) {
      if (!copy) {
        copy = proto === null ? Object.create(null) : {};
        pending.delete(period);
        seen.set(period, copy);
        for (let j = 0; j < i; j += 1) copy[keys[j]] = previousPeriod[keys[j]];
      }
      nextChild = copy;
    } else if ((key === 'sessions' || key === 'projects') && hasPrev) {
      nextChild = cloneRowMapWithReuse(child, prevChild, seen, usedPrev, pending);
      identical = nextChild === prevChild;
    } else if (child !== null && typeof child === 'object') {
      if (pending.has(child)) {
        throw PENDING_CONTAINER_CYCLE;
      } else if (seen.has(child)) {
        nextChild = seen.get(child);
        identical = hasPrev && nextChild === prevChild;
      } else if (hasPrev && tryReuseSubtree(child, prevChild, seen, usedPrev, pending)) {
        nextChild = prevChild;
        identical = true;
      } else {
        if (!copy) {
          copy = proto === null ? Object.create(null) : {};
          pending.delete(period);
          seen.set(period, copy);
          for (let j = 0; j < i; j += 1) copy[keys[j]] = previousPeriod[keys[j]];
        }
        nextChild = cloneValue(child, seen, pending);
      }
    } else {
      nextChild = child;
      identical = hasPrev && Object.is(child, prevChild);
    }
    if (!copy && (!identical || prevKeys[i] !== key)) {
      copy = proto === null ? Object.create(null) : {};
      pending.delete(period);
      seen.set(period, copy);
      for (let j = 0; j < i; j += 1) copy[keys[j]] = previousPeriod[keys[j]];
    }
    if (copy) copy[key] = nextChild;
  }
  if (!copy) {
    pending.delete(period);
    seen.set(period, previousPeriod);
    usedPrev.add(previousPeriod);
    return previousPeriod;
  }
  return copy;
}

function clonePeriodMapWithReuse(periodMap, previousMap, seen, usedPrev, pending) {
  if (periodMap && typeof periodMap === 'object') {
    if (pending.has(periodMap)) throw PENDING_CONTAINER_CYCLE;
    if (seen.has(periodMap)) return seen.get(periodMap);
  }
  if (!isPlainRecord(periodMap) || !isPlainRecord(previousMap)) return cloneValue(periodMap, seen, pending);
  const proto = Object.getPrototypeOf(periodMap);
  const prevKeys = Object.keys(previousMap);
  const keys = Object.keys(periodMap);
  let copy = !usedPrev.has(previousMap) && proto === Object.getPrototypeOf(previousMap) && keys.length === prevKeys.length
    ? null
    : (proto === null ? Object.create(null) : {});
  if (copy) seen.set(periodMap, copy);
  else pending.add(periodMap);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const period = periodMap[key];
    const hasPrev = Object.hasOwn(previousMap, key);
    const prevPeriod = hasPrev ? previousMap[key] : undefined;
    let nextPeriod;
    if (period === periodMap) {
      if (!copy) {
        copy = proto === null ? Object.create(null) : {};
        pending.delete(periodMap);
        seen.set(periodMap, copy);
        for (let j = 0; j < i; j += 1) copy[keys[j]] = previousMap[keys[j]];
      }
      nextPeriod = copy;
    } else if (hasPrev) {
      nextPeriod = clonePeriodWithReuse(period, prevPeriod, true, seen, usedPrev, pending);
    } else {
      if (!copy) {
        copy = proto === null ? Object.create(null) : {};
        pending.delete(periodMap);
        seen.set(periodMap, copy);
        for (let j = 0; j < i; j += 1) copy[keys[j]] = previousMap[keys[j]];
      }
      nextPeriod = cloneValue(period, seen, pending);
    }
    if (!copy && (!hasPrev || nextPeriod !== prevPeriod || prevKeys[i] !== key)) {
      copy = proto === null ? Object.create(null) : {};
      pending.delete(periodMap);
      seen.set(periodMap, copy);
      for (let j = 0; j < i; j += 1) copy[keys[j]] = previousMap[keys[j]];
    }
    if (copy) copy[key] = nextPeriod;
  }
  if (!copy) {
    pending.delete(periodMap);
    seen.set(periodMap, previousMap);
    usedPrev.add(previousMap);
    return previousMap;
  }
  return copy;
}

function cloneUsageWithReuse(incoming, previous) {
  if (!isPlainRecord(incoming) || !isPlainRecord(previous)) return cloneValue(incoming);
  const copy = Object.getPrototypeOf(incoming) === null ? Object.create(null) : {};
  const seen = new Map([[incoming, copy]]);
  const usedPrev = new Set();
  const pending = new Set();
  const keys = Object.keys(incoming);
  try {
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      const value = incoming[key];
      if (value === null || typeof value !== 'object') {
        copy[key] = value;
        continue;
      }
      if (seen.has(value)) {
        const existing = seen.get(value);
        if (accountingPeriods.has(key) && Object.isFrozen(existing)) {
          // An earlier non-accounting key reused a frozen object that is also
          // referenced as an accounting period requiring mutable Reasonix filtering.
          return cloneValue(incoming);
        }
        copy[key] = existing;
        continue;
      }
      const prevValue = Object.hasOwn(previous, key) ? previous[key] : undefined;
      if (prevValue && frozenSubtrees.has(prevValue)) {
        if (accountingPeriods.has(key)) {
          // Keep the top-level period container mutable for Reasonix filtering
          // while reusing identical deeply-frozen session and project rows.
          copy[key] = clonePeriodWithReuse(value, prevValue, false, seen, usedPrev, pending);
          continue;
        }
        if (key === 'nativeRanges' || key === 'dailySessionPeriods') {
          copy[key] = clonePeriodMapWithReuse(value, prevValue, seen, usedPrev, pending);
          continue;
        }
        if (sharedViews.has(key) && tryReuseSubtree(value, prevValue, seen, usedPrev, pending)) {
          copy[key] = prevValue;
          continue;
        }
      }
      copy[key] = cloneValue(value, seen, pending);
    }
    return copy;
  } catch (error) {
    if (error === PENDING_CONTAINER_CYCLE) return cloneValue(incoming);
    throw error;
  }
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

function clonePublicationValue(value, seen) {
  if (value === null || typeof value !== 'object') return value;
  const existing = seen.get(value);
  if (existing !== undefined) return existing;
  if (frozenNodes.has(value)) return value;
  if (Array.isArray(value)) {
    const len = value.length;
    const copy = new Array(len);
    seen.set(value, copy);
    for (let i = 0; i < len; i += 1) {
      const entry = value[i];
      copy[i] = entry !== null && typeof entry === 'object' ? clonePublicationValue(entry, seen) : entry;
    }
    return copy;
  }
  const copy = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
  seen.set(value, copy);
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const child = value[key];
    copy[key] = child !== null && typeof child === 'object' ? clonePublicationValue(child, seen) : child;
  }
  return copy;
}

function sharePeriods(usage) {
  // Preserve field order for serialized uploads. Freeze all shared accounting
  // periods and views first so non-shared fields can preserve aliases to any
  // frozen descendant regardless of property order, without re-walking trees.
  const copy = { ...usage };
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
    }
  }
  let seen;
  for (let i = 0; i < keys.length; i += 1) {
    const name = keys[i];
    if (accountingPeriods.has(name) || sharedViews.has(name)) continue;
    const value = usage[name];
    if (value !== null && typeof value === 'object') {
      if (!seen) seen = new Map([[usage, copy]]);
      copy[name] = clonePublicationValue(value, seen);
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
