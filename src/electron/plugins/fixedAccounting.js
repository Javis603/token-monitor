// @ts-check
'use strict';

const ranges = require('../renderer/fixedPeriodRanges');

/**
 * @typedef {'yesterday'|'week'|'last7'|'last30'} FixedPeriod
 * @typedef {{updatedAt?: string, stale?: boolean}} Freshness
 * @typedef {{models?: Record<string, number>, clients?: Record<string, number>, totalTokens?: number}} Accounting
 * @typedef {Freshness & {
 *   devices?: Array<Freshness & {deviceId: string, periodWindows?: object}>,
 *   periods?: Record<string, Accounting>,
 *   nativeRangeWindows?: Record<string, {start: string, end: string}>,
 *   localFixedRangeRevision?: string, fixedRangeRevisions?: Record<string, string>
 * }} Stats
 * @typedef {(stats: Stats, selection: FixedPeriod, deviceId: string|null) => Promise<{period: Accounting}|null>} LoadSyncedRange
 * @typedef {{stats: Stats|null, extras: {calendarLocale?: string, preferences?: {locale?: string}}}} Capture
 */

// A device may cross midnight without publishing a new range revision.
/** @param {Capture} captured @param {FixedPeriod} period @param {number} at @param {(value: unknown) => unknown} ref */
function fixedDependencies({ stats, extras }, period, at, ref) {
  return [
    ranges.localDayKey(new Date(at)), extras.calendarLocale ?? extras.preferences?.locale,
    stats?.updatedAt, stats?.stale, ref(stats?.nativeRangeWindows?.[period]),
    ref(stats?.periods?.[period]), stats?.localFixedRangeRevision,
    stats?.devices?.map(d => [d.deviceId, d.updatedAt, d.stale,
      stats.fixedRangeRevisions?.[d.deviceId], ranges.deviceDayState(d, { now: at })?.currentKey])
  ];
}

/**
 * @param {Capture} captured
 * @param {FixedPeriod} selection
 * @param {string|null|undefined} deviceId
 * @param {number} at
 * @param {LoadSyncedRange|undefined} loadSyncedRange
 */
async function fixedAccounting({ stats, extras }, selection, deviceId, at, loadSyncedRange) {
  const device = deviceId === null ? null : stats?.devices?.find(d => d.deviceId === deviceId);
  if (deviceId !== null && !device) throw new Error('scopeUnavailable');
  if (!stats) return null;
  let snapshot;
  if (stats.nativeRangeWindows) {
    // A local scan stores its fixed periods on the aggregate only.
    if (device && stats.devices?.length !== 1) throw new Error('scopeUnavailable');
    snapshot = ranges.nativeRangeSnapshot(selection, stats, {
      todayKey: ranges.localDayKey(new Date(at)), locale: extras.calendarLocale ?? extras.preferences?.locale
    });
  } else if (loadSyncedRange && (stats.localFixedRangeRevision || stats.fixedRangeRevisions)) {
    snapshot = await loadSyncedRange(stats, selection, device?.deviceId ?? null);
  }
  if (!snapshot?.period) return null;
  const periods = { [selection]: snapshot.period };
  if (!device) return { updatedAt: stats.updatedAt, stale: stats.stale, periods };
  return { devices: [{ deviceId: device.deviceId, updatedAt: device.updatedAt, stale: device.stale, periods }] };
}

module.exports = { fixedAccounting, fixedDependencies };
