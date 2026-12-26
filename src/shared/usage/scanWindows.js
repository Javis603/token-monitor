// @ts-check
'use strict';

const { dayKeyAddDays } = require('../history');

const NATIVE_RANGE_NAMES = Object.freeze(['yesterday', 'week', 'last7', 'last30']);
const NATIVE_RANGE_PAST_DAYS = 29;

class TokscaleWindowReportError extends Error {}

// A key is a calendar date already captured in the producer's time zone.
// UTC arithmetic on the key avoids crossing a DST boundary in elapsed hours.
/** @param {string} name @param {string} todayKey @param {number} [weekStartsOn] */
function nativeRangeStart(name, todayKey, weekStartsOn = 1) {
  if (name === 'yesterday') return dayKeyAddDays(todayKey, -1);
  if (name === 'last7') return dayKeyAddDays(todayKey, -6);
  if (name === 'last30') return dayKeyAddDays(todayKey, -NATIVE_RANGE_PAST_DAYS);
  const weekday = new Date(`${todayKey}T00:00:00Z`).getUTCDay();
  return dayKeyAddDays(todayKey, -((weekday - weekStartsOn + 7) % 7));
}

/** @param {string} todayKey @param {boolean} dailySync */
function nativeRangePastDays(todayKey, dailySync) {
  const count = NATIVE_RANGE_PAST_DAYS + Number(dailySync);
  return Array.from({ length: count }, (_, i) => dayKeyAddDays(todayKey, -i - 1));
}

/** @param {string} key */
function isWindowDay(key) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return false;
  const date = new Date(`${key}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === key;
}

/**
 * Both the local scan and the offline Cursor scan use the captured calendar.
 * A legacy --since string can be valid for serial scans but invalid for --window.
 * @param {string} todayKey
 * @param {string} allTimeSince
 * @param {{nativeRangesEnabled?: boolean, dailySessionSyncEnabled?: boolean}} options
 */
function planScanWindows(todayKey, allTimeSince, options) {
  if (!isWindowDay(todayKey) || !isWindowDay(String(allTimeSince))) return null;
  const dayWindows = options.nativeRangesEnabled === true
    ? nativeRangePastDays(todayKey, options.dailySessionSyncEnabled === true)
      .map(key => ({ name: `d${key}`, since: key, until: key }))
    : [];
  const windows = [
    { name: 'today', since: todayKey, until: todayKey },
    { name: 'month', since: `${todayKey.slice(0, 7)}-01`, until: todayKey },
    { name: 'allTime', since: String(allTimeSince), until: '' },
    ...dayWindows
  ];
  const rangeStart = dayWindows.length ? nativeRangeStart('last30', todayKey) : null;
  return { windows, dayWindows, rangeStart };
}

/** @typedef {{entries: unknown[]}} Report */

/**
 * Validate the three accounting periods before decorating or publishing any.
 * Cursor retains available days even when coverage is partial. The combined
 * scan needs all 29 past days for native ranges, plus one more for daily sync.
 * @param {NonNullable<ReturnType<typeof planScanWindows>>} plan
 * @param {Record<string, Report | undefined>} reports
 * @param {{days?: Record<string, Report>} | null} [cursorSnapshot]
 */
function readScanWindows(plan, reports, cursorSnapshot) {
  /** @param {string} name */
  function required(name) {
    const report = reports[name];
    if (!Array.isArray(report?.entries)) {
      throw new TokscaleWindowReportError(`tokscale --window output is missing the ${name} window`);
    }
    return report;
  }
  const periods = { today: required('today'), month: required('month'), allTime: required('allTime') };
  const days = [];
  let daysComplete = plan.rangeStart !== null;
  for (const { name, since } of plan.dayWindows) {
    const report = reports[name];
    const cursorDay = cursorSnapshot?.days?.[name];
    if (!Array.isArray(report?.entries) || (cursorSnapshot && !cursorDay)) {
      if (plan.rangeStart && since >= plan.rangeStart) daysComplete = false;
      continue;
    }
    days.push({ name, key: since, report, cursorDay });
  }
  return { periods, days, daysComplete };
}

module.exports = { NATIVE_RANGE_NAMES, TokscaleWindowReportError, nativeRangeStart, nativeRangePastDays, planScanWindows, readScanWindows };
