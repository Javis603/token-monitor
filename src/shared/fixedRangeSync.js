// @ts-check
'use strict';

const {
  mergePeriods,
  normalizeFixedRangeSessionEntry,
  normalizePeriod,
  normalizeProjectEntry,
  stripSessionTextFromPeriod
} = require('./usage');

const FIXED_RANGE_NAMES = Object.freeze(['yesterday', 'week', 'last7', 'last30']);
const DAILY_RANGE_DAYS = 31;
const encoder = new TextEncoder();
const DAY_MS = 86_400_000;
const FIXED_RANGE_HEADER = 'x-token-monitor-fixed-ranges';
const FIXED_RANGE_VERSION = '1';
const SYNC_WEEK_STARTS_ON = 1;
const FIXED_RANGE_PAGE_BYTES = 512 * 1024;
const MAX_FIXED_RANGE_PAGES = 32;
const MAX_DAILY_RANGE_PAGES = 64;

/** @typedef {Record<string, any>} JsonRecord */
/** @typedef {[string, string, string, JsonRecord]} DetailRow */

/** @param {string} left @param {string} right */
function compareKeys(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** @param {DetailRow} row */
function fixedRangeRowKey(row) {
  return JSON.stringify([row[0], row[1], row[2]]);
}

/** @param {DetailRow} left @param {DetailRow} right */
function compareFixedRangeRows(left, right) {
  return compareKeys(left[0], right[0]) || compareKeys(right[1], left[1])
    || compareKeys(left[2], right[2]);
}

/** @param {unknown} value */
function dateKey(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return '';
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : '';
}

/** @param {string} key @param {number} days */
function shiftDay(key, days) {
  return new Date(Date.parse(key) + days * DAY_MS).toISOString().slice(0, 10);
}

/** @param {string} name */
function detailRangeName(name) {
  return FIXED_RANGE_NAMES.includes(name) || Boolean(dateKey(name));
}

/**
 * Dates themselves key daily entries, so overlap between requested periods
 * does not require multiple copies of a session's contribution.
 * @param {{ start: string, end: string }} window
 */
function dailyRangeKeys(window) {
  const start = dateKey(window?.start);
  const end = dateKey(window?.end);
  const length = (Date.parse(end) - Date.parse(start)) / DAY_MS + 1;
  if (!Number.isInteger(length) || length < 1 || length > DAILY_RANGE_DAYS) return [];
  return Array.from({ length }, (_, i) => shiftDay(start, i));
}

/**
 * Only a tracked-client removal needs the previous revision's rows on ingest.
 * @param {JsonRecord | undefined} existing
 * @param {JsonRecord} incoming
 */
function removedPagedClients(existing, incoming) {
  if (!existing?.sessionDetailsOmitted || !existing.trackedClients || !Array.isArray(incoming.trackedClients)) return [];
  const active = new Set(incoming.trackedClients);
  return existing.trackedClients.filter((/** @type {string} */ client) => !active.has(client));
}

/**
 * Lift only sessions that normal ingest will preserve as untracked usage.
 * @param {JsonRecord} existing
 * @param {JsonRecord} index
 * @param {DetailRow[][]} pages
 * @param {string[]} removed
 */
function restorePagedClientSessions(existing, index, pages, removed) {
  const today = existing.periodWindows?.today?.key;
  if (!today || !Object.hasOwn(index, today)) return existing;
  const periods = { ...existing.periods };
  const removedSet = new Set(removed);
  for (const name of ['today', 'month']) {
    if (!existing.sessionDetailsOmitted?.[name]) continue;
    const start = name === 'month' ? today.slice(0, 7) + '-01' : today;
    const slices = [];
    for (const key of dailyRangeKeys({ start, end: today })) {
      const range = index[key];
      if (!range) continue;
      const period = decodeFixedRangePeriod(index, pages.slice(range.firstPage, range.firstPage + range.pageCount), key);
      if (period) slices.push({ sessions: Object.fromEntries(Object.entries(period.sessions)
        .filter(([, session]) => removedSet.has(session.client))) });
    }
    const retained = mergePeriods(...slices).sessions;
    periods[name] = { ...periods[name], sessions: { ...periods[name].sessions, ...retained } };
  }
  return { ...existing, periods };
}

/**
 * Keep the accounted rows while invalidating cached titles and the old revision.
 * @param {JsonRecord} snapshot
 * @param {string | undefined} day
 */
function redactDailyRangeSnapshot(snapshot, day) {
  if (!day || !Object.hasOwn(snapshot.ranges || {}, day) || !Array.isArray(snapshot.pages)) return null;
  const pages = snapshot.pages.map(page => admitFixedRangePage(page));
  if (pages.some(page => !page)) return null;
  const { titleGeneration: _revoked, ...rest } = snapshot;
  return {
    ...rest,
    pages,
    revision: globalThis.crypto.randomUUID(),
    retiredRevisions: [...(snapshot.retiredRevisions || []), snapshot.revision]
  };
}

/** @param {unknown} value @returns {boolean} */
const omittedJsonProperty = value => value === undefined || typeof value === 'function' || typeof value === 'symbol';
/** @param {any} value @returns {boolean} */
const isObjectValue = value => value !== null && typeof value === 'object';
/** @param {any} value @returns {boolean} */
const hasToJson = value => isObjectValue(value) && typeof value.toJSON === 'function';

/**
 * Structural JSON equality matching JSON.stringify wire semantics without
 * allocating intermediate JSON strings for unchanged fixed-range rows.
 * @param {any} left
 * @param {any} right
 * @returns {boolean}
 */
function sameFixedRangeValue(left, right) {
  if (left === right) return true;
  const leftObj = isObjectValue(left);
  const rightObj = isObjectValue(right);
  if (!leftObj || !rightObj) {
    if (typeof left === 'bigint' || typeof right === 'bigint') {
      return JSON.stringify(left) === JSON.stringify(right);
    }
    if (!leftObj && !rightObj) {
      if (omittedJsonProperty(left) && omittedJsonProperty(right)) return true;
      const leftNull = left === null || (typeof left === 'number' && !Number.isFinite(left));
      const rightNull = right === null || (typeof right === 'number' && !Number.isFinite(right));
      return leftNull && rightNull;
    }
    const obj = leftObj ? left : right;
    const proto = Object.getPrototypeOf(obj);
    if ((Array.isArray(obj) || proto === Object.prototype || proto === null) && obj.toJSON === undefined) return false;
    return JSON.stringify(left) === JSON.stringify(right);
  }
  const leftArray = Array.isArray(left);
  const rightArray = Array.isArray(right);
  if (leftArray !== rightArray) {
    if (left.toJSON === undefined && right.toJSON === undefined) {
      const lp = Object.getPrototypeOf(left);
      const rp = Object.getPrototypeOf(right);
      if ((leftArray || lp === Object.prototype || lp === null)
        && (rightArray || rp === Object.prototype || rp === null)) return false;
    }
    return JSON.stringify(left) === JSON.stringify(right);
  }
  if (leftArray) {
    if (/** @type {any} */ (left).toJSON !== undefined || /** @type {any} */ (right).toJSON !== undefined) {
      return JSON.stringify(left) === JSON.stringify(right);
    }
    const len = left.length;
    if (len !== right.length) return false;
    for (let i = 0; i < len; i += 1) {
      let lv = left[i];
      let rv = right[i];
      if (lv === rv) continue;
      if (hasToJson(lv) || hasToJson(rv)) return JSON.stringify(left) === JSON.stringify(right);
      if (omittedJsonProperty(lv)) lv = null;
      if (omittedJsonProperty(rv)) rv = null;
      if (!sameFixedRangeValue(lv, rv)) return false;
    }
    return true;
  }
  const leftProto = Object.getPrototypeOf(left);
  const rightProto = Object.getPrototypeOf(right);
  if ((leftProto !== Object.prototype && leftProto !== null)
    || (rightProto !== Object.prototype && rightProto !== null)
    || left.toJSON !== undefined || right.toJSON !== undefined) {
    return JSON.stringify(left) === JSON.stringify(right);
  }
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  const leftLen = leftKeys.length;
  const rightLen = rightKeys.length;
  if (leftLen === rightLen) {
    let ordered = true;
    for (let i = 0; i < leftLen; i += 1) {
      const key = leftKeys[i];
      if (rightKeys[i] !== key) { ordered = false; break; }
      const lv = left[key];
      const rv = right[key];
      if (lv === rv) {
        if (lv !== undefined && typeof lv !== 'function' && typeof lv !== 'symbol') continue;
        ordered = false;
        break;
      }
      if (omittedJsonProperty(lv) || omittedJsonProperty(rv)) { ordered = false; break; }
      if (hasToJson(lv) || hasToJson(rv)) return JSON.stringify(left) === JSON.stringify(right);
      if (!sameFixedRangeValue(lv, rv)) return false;
    }
    if (ordered) return true;
  }
  let leftCount = 0;
  for (let i = 0; i < leftLen; i += 1) {
    const key = leftKeys[i];
    const lv = left[key];
    if (omittedJsonProperty(lv)) continue;
    if (hasToJson(lv)) return JSON.stringify(left) === JSON.stringify(right);
    leftCount += 1;
    if (!Object.hasOwn(right, key)) return false;
    const rv = right[key];
    if (hasToJson(rv)) return JSON.stringify(left) === JSON.stringify(right);
    if (omittedJsonProperty(rv) || !sameFixedRangeValue(lv, rv)) return false;
  }
  let rightCount = 0;
  for (let i = 0; i < rightLen; i += 1) {
    const rv = right[rightKeys[i]];
    if (omittedJsonProperty(rv)) continue;
    if (hasToJson(rv)) return JSON.stringify(left) === JSON.stringify(right);
    rightCount += 1;
    if (rightCount > leftCount) return false;
  }
  return leftCount === rightCount;
}

/**
 * Verify an already-normalized session matches a previously encoded cached
 * session without holding references to mutable caller objects.
 * @param {any} raw
 * @param {JsonRecord} normalized
 * @param {boolean} preserveSessionTitles
 * @param {boolean} projectsEnabled
 */
function cachedSessionMatches(raw, normalized, preserveSessionTitles, projectsEnabled) {
  if (!isObject(raw)) return false;
  const rawKeys = Object.keys(raw);
  const normKeys = Object.keys(normalized);
  if (rawKeys.length !== normKeys.length) return false;
  for (let i = 0; i < rawKeys.length; i += 1) {
    const key = rawKeys[i];
    if (key === 'liveActivity' || !Object.hasOwn(normalized, key)) return false;
    const rv = raw[key];
    const nv = normalized[key];
    if (key === 'title') {
      if (!preserveSessionTitles) {
        if (nv !== '') return false;
        continue;
      }
      if (typeof rv !== 'string' || rv !== nv) return false;
      continue;
    }
    if (!projectsEnabled && (key === 'projectId' || key === 'projectLabel')) {
      if (nv !== '') return false;
      continue;
    }
    if (!sameFixedRangeValue(rv, nv)) return false;
  }
  return true;
}

/**
 * Check whether `period` would encode identically to an owned cached entry.
 * Any un-normalized alias key, live activity, or mutated counter falls back
 * cleanly to full normalization.
 * @param {any} period
 * @param {JsonRecord} cached
 * @param {boolean} preserveSessionTitles
 * @param {boolean} projectsEnabled
 */
function cachedPeriodMatches(period, cached, preserveSessionTitles, projectsEnabled) {
  if (!isObject(period) || Object.hasOwn(period, 'sessionActivity')) return false;
  const totalsKeys = cached.totalsKeys;
  let seenTotals = 0;
  for (const key of Object.keys(period)) {
    if (key === 'sessions' || key === 'projects') continue;
    if (!Object.hasOwn(cached.totals, key)) return false;
    if (!sameFixedRangeValue(period[key], cached.totals[key])) return false;
    seenTotals += 1;
  }
  if (seenTotals !== totalsKeys.length) return false;
  const rawSessions = period.sessions;
  if (cached.sessionCount === 0) {
    if (rawSessions && (!isObject(rawSessions) || Object.keys(rawSessions).length !== 0)) return false;
  } else {
    if (!isObject(rawSessions)) return false;
    const keys = Object.keys(rawSessions);
    if (keys.length !== cached.sessionCount) return false;
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (!Object.hasOwn(cached.sessions, key)) return false;
      if (!cachedSessionMatches(rawSessions[key], cached.sessions[key], preserveSessionTitles, projectsEnabled)) return false;
    }
  }
  if (projectsEnabled) {
    if (Object.hasOwn(period, 'projects')) {
      if (!sameFixedRangeValue(period.projects, cached.projects)) return false;
    } else if (!cached.projectsDerived) {
      return false;
    }
  }
  return true;
}

/**
 * Convert a device's scan to an upload index and bounded detail pages. The
 * index carries exact totals independently of how many pages the range needs.
 * @param {JsonRecord} record
 * @param {{ maxPageBytes: number, preserveSessionTitles?: boolean, cache?: Map<string, JsonRecord> | null }} options
 */
function encodeFixedRangeSnapshot(record, { maxPageBytes, preserveSessionTitles = false, cache = null }) {
  /** @type {JsonRecord} */
  const ranges = {};
  /** @type {DetailRow[][]} */
  const pages = [];
  const projectsEnabled = record.projectsEnabled !== false;
  const days = record.dailySessionPeriods;
  const names = days ? Object.keys(days).sort() : FIXED_RANGE_NAMES;
  for (const name of names) {
    const window = days ? { start: name, end: name } : record.nativeRangeWindows?.[name];
    const period = days ? days[name] : record.nativeRanges?.[name];
    const start = dateKey(window?.start);
    const end = dateKey(window?.end);
    if (!start || !end || end < start || !Number.isSafeInteger(period?.totalTokens)
      || period.totalTokens < 0) continue;
    const cached = cache?.get(name);
    if (cached
      && cached.start === start
      && cached.end === end
      && cached.maxPageBytes === maxPageBytes
      && cached.preserveSessionTitles === preserveSessionTitles
      && cached.projectsEnabled === projectsEnabled
      && cachedPeriodMatches(period, cached, preserveSessionTitles, projectsEnabled)) {
      const firstPage = pages.length;
      for (const cachedPage of cached.pages) pages.push(cachedPage);
      ranges[name] = {
        start, end, totals: cached.totals,
        sessions: cached.sessionCount,
        projects: cached.projectCount,
        firstPage,
        pageCount: cached.pages.length
      };
      continue;
    }
    const source = stripSessionTextFromPeriod(period, { preserveSessionTitles });
    const { sessions, projects, ...totals } = normalizePeriod(source, { projectsEnabled });
    const firstPage = pages.length;
    const sessionCount = Object.keys(sessions).length;
    const projectCount = Object.keys(projects).length;
    ranges[name] = {
      start, end, totals,
      sessions: sessionCount,
      projects: projectCount
    };
    /** @type {DetailRow[]} */
    let page = [];
    let pageBytes = 2;
    /** @type {DetailRow[][]} */
    const rangePages = [];
    for (const [kind, rows] of [['sessions', sessions], ['projects', projects]]) {
      for (const [key, value] of Object.entries(rows).sort(([a], [b]) => compareKeys(a, b))) {
        /** @type {DetailRow} */
        const row = [name, String(kind), key, value];
        const bytes = encoder.encode(JSON.stringify(row)).byteLength;
        if (bytes + 2 > maxPageBytes) throw new RangeError('fixed range detail row exceeds page budget');
        if (pageBytes + bytes + (page.length ? 1 : 0) > maxPageBytes) {
          rangePages.push(page);
          page = [];
          pageBytes = 2;
        }
        pageBytes += bytes + (page.length ? 1 : 0);
        page.push(row);
      }
    }
    if (page.length) rangePages.push(page);
    for (const builtPage of rangePages) pages.push(builtPage);
    ranges[name].firstPage = firstPage;
    ranges[name].pageCount = rangePages.length;
    if (cache) {
      cache.set(name, {
        start,
        end,
        maxPageBytes,
        preserveSessionTitles,
        projectsEnabled,
        totals,
        totalsKeys: Object.keys(totals),
        sessions,
        projects,
        sessionCount,
        projectCount,
        projectsDerived: !Object.hasOwn(period, 'projects'),
        pages: rangePages
      });
    }
  }
  if (cache) {
    for (const key of cache.keys()) {
      if (!Object.hasOwn(ranges, key)) cache.delete(key);
    }
  }
  return { ranges, pages };
}

/**
 * Reconstruct the selected range only after all its rows have arrived.
 * Transport callers validate the owning device and immutable snapshot
 * revision before passing the index and pages.
 * @param {JsonRecord} index
 * @param {DetailRow[][]} pages pages for the selected range, in index order
 * @param {string} name
 */
function decodeFixedRangePeriod(index, pages, name) {
  if (!detailRangeName(name) || !Object.hasOwn(index, name)) return null;
  const metadata = index[name];
  if (pages.length !== metadata.pageCount) return null;
  const details = { sessions: new Map(), projects: new Map() };
  for (const page of pages) {
    for (const [range, kind, key, row] of page) {
      if (range !== name) return null;
      if ((kind !== 'sessions' && kind !== 'projects') || details[kind].has(key)) return null;
      details[kind].set(key, row);
    }
  }
  if (details.sessions.size !== metadata.sessions || details.projects.size !== metadata.projects) return null;
  return {
    ...metadata.totals,
    sessions: Object.fromEntries(details.sessions),
    projects: Object.fromEntries(details.projects)
  };
}

/**
 * Project a daily publication into the four names understood by older readers.
 * The compatibility pages are derived in memory, never stored alongside it.
 * @param {JsonRecord} index
 * @param {DetailRow[][]} pages
 * @param {string} today
 */
function legacyFixedRangeView(index, pages, today) {
  const yesterday = shiftDay(today, -1);
  const weekday = new Date(today + 'T00:00:00Z').getUTCDay();
  const windows = {
    yesterday: { start: yesterday, end: yesterday },
    week: { start: shiftDay(today, -((weekday - SYNC_WEEK_STARTS_ON + 7) % 7)), end: today },
    last7: { start: shiftDay(today, -6), end: today },
    last30: { start: shiftDay(today, -29), end: today }
  };
  /** @type {JsonRecord} */
  const nativeRanges = {};
  const decoded = Object.fromEntries(Object.entries(index).map(([key, range]) => [
    key, decodeFixedRangePeriod(index, pages.slice(range.firstPage, range.firstPage + range.pageCount), key)
  ]));
  for (const [name, window] of Object.entries(windows)) {
    const days = dailyRangeKeys(window);
    if (days.length && days.every(key => decoded[key])) nativeRanges[name] = mergePeriods(...days.map(key => decoded[key]));
  }
  return encodeFixedRangeSnapshot({ nativeRanges, nativeRangeWindows: windows }, {
    maxPageBytes: FIXED_RANGE_PAGE_BYTES, preserveSessionTitles: true
  });
}

/** @param {unknown} value */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Check that the page index covers the upload exactly once. A zero-detail
 * range is valid and remains distinguishable from a missing range.
 * @param {JsonRecord} ranges
 * @param {number} totalPages
 */
function validFixedRangeIndex(ranges, totalPages) {
  if (!isObject(ranges)) return false;
  const names = Object.keys(ranges);
  const daily = names.every(name => Boolean(dateKey(name)));
  if (!names.length || names.length > (daily ? DAILY_RANGE_DAYS : FIXED_RANGE_NAMES.length)
    || !Number.isInteger(totalPages) || totalPages < 0 || totalPages > (daily ? MAX_DAILY_RANGE_PAGES : MAX_FIXED_RANGE_PAGES)
    || (!daily && names.some(name => !FIXED_RANGE_NAMES.includes(name)))) return false;
  let nextPage = 0;
  for (const name of daily ? names.sort() : FIXED_RANGE_NAMES) {
    if (!Object.hasOwn(ranges, name)) continue;
    const metadata = ranges[name];
    if (!isObject(metadata) || !dateKey(metadata.start) || !dateKey(metadata.end)
      || metadata.start > metadata.end || !isObject(metadata.totals)
      || !Number.isSafeInteger(metadata.totals.totalTokens) || metadata.totals.totalTokens < 0
      || !Number.isInteger(metadata.sessions) || metadata.sessions < 0
      || !Number.isInteger(metadata.projects) || metadata.projects < 0
      || metadata.firstPage !== nextPage || !Number.isInteger(metadata.pageCount) || metadata.pageCount < 0
      || (metadata.pageCount === 0) !== (metadata.sessions + metadata.projects === 0)) return false;
    nextPage += metadata.pageCount;
  }
  return nextPage === totalPages;
}

/**
 * @param {JsonRecord} ranges
 * @param {unknown} today
 */
function rangesMatchDeviceDay(ranges, today) {
  const key = dateKey(today);
  if (!key) return false;
  const todayMs = Date.parse(key);
  if (Object.keys(ranges).some(name => dateKey(name))) {
    const days = dailyRangeKeys({ start: shiftDay(key, 1 - DAILY_RANGE_DAYS), end: key });
    return Object.keys(ranges).length === days.length
      && days.every(day => ranges[day]?.start === day && ranges[day].end === day);
  }
  return Object.entries(ranges).every(([name, range]) => {
    const end = Date.parse(range.end);
    const start = Date.parse(range.start);
    const days = (end - start) / DAY_MS + 1;
    if (name === 'yesterday') return days === 1 && end === todayMs - DAY_MS;
    if (end !== todayMs) return false;
    return name === 'week' ? days >= 1 && days <= 7 : days === (name === 'last7' ? 7 : 30);
  });
}

/**
 * Admit one detail row directly without allocating an empty period wrapper.
 * @param {unknown} input
 * @param {{ preserveSessionTitles?: boolean, projectsEnabled?: boolean }} options
 * @returns {DetailRow | null}
 */
function admitFixedRangeRow(input, { preserveSessionTitles = false, projectsEnabled = true } = {}) {
  if (!Array.isArray(input) || input.length !== 4) return null;
  const [name, rawKind, key, row] = input;
  if (typeof name !== 'string' || !detailRangeName(name) || typeof key !== 'string' || !key || !isObject(row)) return null;
  if (rawKind === 'sessions') {
    const normalized = normalizeFixedRangeSessionEntry(key, row, { preserveSessionTitles, projectsEnabled });
    if (!normalized || normalized[0] !== key) return null;
    return [name, 'sessions', key, /** @type {JsonRecord} */ (normalized[1])];
  }
  if (rawKind === 'projects') {
    if (!projectsEnabled) return null;
    const normalized = normalizeProjectEntry(key, row);
    if (!normalized || normalized[0] !== key) return null;
    return [name, 'projects', key, /** @type {JsonRecord} */ (normalized[1])];
  }
  return null;
}

/**
 * Admit one page before staging it. Strip session text at the receiving
 * boundary as well as at the sender. A publish must recheck the policy before
 * persisting, since consent can change while another page is in transit.
 * @param {unknown} value
 * @param {{ preserveSessionTitles?: boolean, projectsEnabled?: boolean }} options
 * @returns {DetailRow[] | null}
 */
function admitFixedRangePage(value, { preserveSessionTitles = false, projectsEnabled = true } = {}) {
  if (!Array.isArray(value) || !value.length
    || encoder.encode(JSON.stringify(value)).byteLength > FIXED_RANGE_PAGE_BYTES) return null;
  /** @type {DetailRow[]} */
  const admitted = [];
  for (const input of value) {
    const row = admitFixedRangeRow(input, { preserveSessionTitles, projectsEnabled });
    if (!row) return null;
    admitted.push(row);
  }
  return admitted;
}

/**
 * @param {JsonRecord} ranges
 * @param {number} totalPages
 */
function admitFixedRangeIndex(ranges, totalPages) {
  if (!validFixedRangeIndex(ranges, totalPages)) return null;
  return Object.fromEntries(Object.entries(ranges).map(([name, entry]) => {
    const { sessions: _sessions, projects: _projects, ...totals } = normalizePeriod({
      ...entry.totals, sessions: {}, projects: {}
    });
    return [name, {
      start: entry.start, end: entry.end, firstPage: entry.firstPage,
      pageCount: entry.pageCount, sessions: entry.sessions, projects: entry.projects, totals
    }];
  }));
}

module.exports = {
  FIXED_RANGE_HEADER, FIXED_RANGE_VERSION, SYNC_WEEK_STARTS_ON, FIXED_RANGE_PAGE_BYTES, MAX_FIXED_RANGE_PAGES,
  MAX_DAILY_RANGE_PAGES, DAILY_RANGE_DAYS, dailyRangeKeys, encodeFixedRangeSnapshot, decodeFixedRangePeriod, legacyFixedRangeView,
  removedPagedClients, restorePagedClientSessions, redactDailyRangeSnapshot,
  admitFixedRangeIndex, admitFixedRangePage, admitFixedRangeRow, rangesMatchDeviceDay, fixedRangeRowKey, compareFixedRangeRows, sameFixedRangeValue
};
