'use strict';

const { normalizePeriod } = require('./usage');

// Primitives shared by the two usage archives (`clientUsageArchive.js` and
// `sessionUsageArchive.js`). They lived in both files in identical copies, which
// is the kind of duplication that silently diverges: the pair below that decides
// which day/month bucket an entry belongs to is compared against a freshly
// computed one on every restore, so one copy drifting by a timezone would make
// archived usage disappear rather than fail loudly.
//
// Deliberately not in `usage.js`, even though that is where period shapes live.
// `usage.js` answers the same question in UTC — `utcDayKey`/`utcMonthKey` — because
// the hub aggregates devices across timezones and needs a key that does not depend
// on which one, while an archive is device-local and cuts on the user's own midnight.
// One home for both would mean four near-identically named functions with opposite
// timezone behaviour in one file. Its `asNumber` and `validDate` are not `numberValue`
// and `toDate` either: one parses currency strings, and the two disagree on what an
// unusable value becomes. Growing `usage.js` also moves the Hub build marker.

function numberValue(value) {
  const parsed = Number(value || 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

// Session archives retain explicit input separately from cache/output. Only
// classify the bounded amount actually saved; legacy missing input stays unknown.
function archivedSessionInput(session) {
  const value = key => Math.max(0, Math.round(numberValue(session?.[key])));
  return Math.min(value('inputTokens'), Math.max(0,
    value('totalTokens') - value('cacheReadTokens') - value('cacheWriteTokens') - value('outputTokens')));
}

function toDate(value) {
  const date = value instanceof Date ? value : new Date(value || Date.now());
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

// Local calendar components on purpose, not `toISOString()`. These strings are
// the archive's bucket keys, and they are compared against the same functions
// applied to `now` at restore time, so they have to name the day the user is
// having rather than the one UTC is having.
function localDay(dateValue) {
  const date = toDate(dateValue);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function localMonth(dateValue) {
  const date = toDate(dateValue);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}`;
}

// Structural clone with JSON round-trip semantics: drops undefined/function/symbol
// properties, converts non-finite numbers and omitted array slots to null, invokes
// toJSON() at most once per serialization position, preserves own `__proto__` data
// properties, and returns detached Object.prototype containers without serializing
// and re-parsing large objects through JSON strings.
function cloneJsonPlain(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'object') return undefined;
  if (Array.isArray(value)) {
    const copy = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      const item = cloneJsonValue(value[i], String(i));
      copy[i] = item === undefined ? null : item;
    }
    return copy;
  }
  const copy = {};
  for (const key in value) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    const cloned = cloneJsonValue(value[key], key);
    if (cloned !== undefined) {
      if (key === '__proto__') {
        Object.defineProperty(copy, key, { value: cloned, writable: true, enumerable: true, configurable: true });
      } else {
        copy[key] = cloned;
      }
    }
  }
  return copy;
}

function cloneJsonValue(value, key = '') {
  const resolved = value !== null && typeof value === 'object' && typeof value.toJSON === 'function'
    ? value.toJSON(key)
    : value;
  return cloneJsonPlain(resolved);
}

// A JSON-equivalent detached copy: undefined keys and non-plain values are
// dropped rather than aliased.
function cloneJson(value) {
  return cloneJsonValue(value || {});
}

// Collector summaries contain canonical JSON session rows. Archive replay only
// reads or replaces live rows, so its intermediate projection can share them;
// DeviceState detaches the published record afterwards. Keep every mutable map
// and other field on the ordinary JSON-copy path.
function detachPeriodMapSessions(map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
  const detached = new Map();
  const shell = { ...map };
  for (const [key, period] of Object.entries(map)) {
    if (!period || typeof period !== 'object' || !period.sessions
      || typeof period.sessions !== 'object' || Array.isArray(period.sessions)) continue;
    detached.set(key, period.sessions);
    shell[key] = { ...period, sessions: null };
  }
  return detached.size ? { shell, detached } : null;
}

function cloneSummaryWithSharedSessions(summary, shareNativeRanges = false) {
  const shallow = { ...summary };
  const nested = summary?.periods && typeof summary.periods === 'object';
  const source = nested ? summary.periods : summary;
  const target = nested ? (shallow.periods = { ...source }) : shallow;
  const sessions = new Map();
  for (const name of ['today', 'month', 'allTime']) {
    const period = source?.[name];
    if (!period || !Object.hasOwn(period, 'sessions')) continue;
    sessions.set(name, period.sessions);
    target[name] = { ...period, sessions: null };
  }
  const nativeRanges = shareNativeRanges ? detachPeriodMapSessions(summary?.nativeRanges) : null;
  if (nativeRanges) shallow.nativeRanges = nativeRanges.shell;
  const next = cloneJson(shallow);
  const periods = nested ? next.periods : next;
  for (const [name, rows] of sessions) periods[name].sessions = { ...rows };
  if (nativeRanges) {
    for (const [name, rows] of nativeRanges.detached) next.nativeRanges[name].sessions = { ...rows };
  }
  return next;
}

function periodFor(record, periodName) {
  return normalizePeriod(record?.periods?.[periodName] || record?.[periodName]);
}

function targetPeriod(summary, periodName) {
  if (summary.periods && typeof summary.periods === 'object') {
    summary.periods[periodName] = normalizePeriod(summary.periods[periodName]);
    return summary.periods[periodName];
  }
  summary[periodName] = normalizePeriod(summary[periodName]);
  return summary[periodName];
}

// A progressive collection preview omits periods it has not scanned yet. Archive
// restoration must preserve that absence: materializing one would make the
// preview look complete and stop DeviceState from carrying attribution forward.
function hasSummaryPeriod(summary, periodName) {
  const container = summary.periods && typeof summary.periods === 'object'
    ? summary.periods
    : summary;
  return Object.prototype.hasOwnProperty.call(container, periodName);
}

module.exports = {
  archivedSessionInput,
  cloneJson,
  cloneSummaryWithSharedSessions,
  hasSummaryPeriod,
  localDay,
  localMonth,
  numberValue,
  periodFor,
  targetPeriod,
  toDate
};
