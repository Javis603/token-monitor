// @ts-check
'use strict';

/** @param {unknown} value */
function normalizeUsageTimeZone(value) {
  if (typeof value !== 'string' || value.length > 128) return '';
  const timeZone = value.trim();
  // UTC and IANA names, including named Etc/GMT offsets. Numeric offsets are
  // not scanner calendars.
  if (!/^[a-z][a-z0-9_+-]*(?:\/[a-z0-9_+-]+)*$/i.test(timeZone)) return '';
  try {
    return new Intl.DateTimeFormat('en', { timeZone }).resolvedOptions().timeZone || '';
  } catch (_) {
    return '';
  }
}

/** @type {Map<string, Intl.DateTimeFormat>} */
const dayFormatters = new Map();
/** @type {Map<string, Intl.DateTimeFormat>} */
const offsetFormatters = new Map();

/** @param {string} day */
function isUsageDayKey(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const date = new Date(`${day}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day;
}

/** @param {Date | number} instant @param {string} timeZone */
function zonedUsageDay(instant, timeZone) {
  let formatter = dayFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('sv-SE', {
      timeZone, calendar: 'iso8601', numberingSystem: 'latn',
      year: 'numeric', month: '2-digit', day: '2-digit'
    });
    dayFormatters.set(timeZone, formatter);
  }
  return formatter.format(instant);
}

/** @param {string} day @param {string} timeZone @param {number} afterInstant */
function zonedUsageDayStart(day, timeZone, afterInstant = -Infinity) {
  const utc = Date.parse(`${day}T00:00:00Z`);
  const margin = 36 * 60 * 60 * 1000;
  let before = utc - margin;
  let after = utc + margin;
  // An offset change can repeat midnight after the calendar has briefly
  // returned to yesterday. Resolve both offsets before searching for a gap.
  const offsets = new Set([before, after].map(at => zonedUsageOffset(new Date(at), timeZone)));
  const midnights = [...offsets].map(offset => Math.round(utc + offset * 60_000))
    .filter(at => at > afterInstant && Math.round(at - zonedUsageOffset(new Date(at), timeZone) * 60_000) === utc);
  if (midnights.length) return Math.min(...midnights);
  // With midnight skipped, the offset transition is the start of the day.
  while (after - before > 1) {
    const middle = before + Math.floor((after - before) / 2);
    if (zonedUsageDay(middle, timeZone) < day) before = middle;
    else after = middle;
  }
  return after;
}

/** @param {Date} instant @param {string} timeZone */
function zonedUsageOffset(instant, timeZone) {
  let formatter = offsetFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en', { timeZone, timeZoneName: 'longOffset' });
    offsetFormatters.set(timeZone, formatter);
  }
  const offset = formatter.formatToParts(instant).find(part => part.type === 'timeZoneName')?.value;
  const parts = /^GMT([+-])(\d\d):(\d\d)(?::(\d\d))?$/.exec(offset || '');
  if (!parts) return 0;
  return (parts[1] === '+' ? -1 : 1) * (Number(parts[2]) * 60 + Number(parts[3]) + Number(parts[4] || 0) / 60);
}

module.exports = { isUsageDayKey, normalizeUsageTimeZone, zonedUsageDay, zonedUsageDayStart, zonedUsageOffset };
