// @ts-check
'use strict';

const { deviceLabel } = require('./renderer/deviceBreakdown');

/**
 * @typedef {Record<string, unknown> & { sourceDevice?: object }} Session
 * @typedef {Record<string, Session>} Sessions
 * @typedef {{ sessions?: Sessions }} Period
 * @typedef {{deviceId: string, platform?: string, deviceKind?: string, periods?: Record<string, Period>} & Record<string, unknown>} Device
 */

// A source label belongs to the device, not each of its thousands of sessions.
/** @param {Device} device */
function sourceLabel(device) {
  return Object.freeze({
    deviceId: device.deviceId, name: deviceLabel(device),
    platform: device.platform || '', deviceKind: device.deviceKind || 'computer'
  });
}

// Presentation only: keep provenance out of the accounting/wire session shape.
// Resolve against the captured snapshot before IPC drops device session maps.
/**
 * @param {Sessions} sessions
 * @param {Device[]} devices
 * @param {string[]} periodNames
 */
function projectSessionDeviceSessions(sessions, devices, periodNames, { resetSource = false } = {}) {
  if (!sessions) return sessions;
  /** @type {Map<string, ReturnType<typeof sourceLabel> | null>} */
  const owners = new Map();
  for (const device of devices || []) {
    const source = sourceLabel(device);
    for (const name of periodNames) {
      const period = /** @type {Period | undefined} */ (device[name] || device.periods?.[name]);
      for (const key of Object.keys(period?.sessions || {})) {
        if (!Object.hasOwn(sessions, key)) continue;
        const previous = owners.get(key);
        if (previous === null) continue;
        owners.set(key, previous && previous.deviceId !== device.deviceId ? null : source);
      }
    }
  }
  const result = { ...sessions };
  for (const key of Object.keys(result)) {
    const sourceDevice = owners.get(key);
    if (sourceDevice) result[key] = { ...result[key], sourceDevice };
    else if (resetSource && Object.hasOwn(result[key], 'sourceDevice')) {
      // A pulled list may already carry labels from an earlier projection.
      const { sourceDevice: _owner, ...session } = result[key];
      result[key] = session;
    }
  }
  return result;
}

/**
 * @param {{ devices?: Device[], periods?: Record<string, Period>, nativeSessions?: Record<string, Sessions> }} stats
 * @param {string} localDeviceId
 */
function projectSessionDeviceStats(stats, localDeviceId) {
  if (!stats) return stats;
  const devices = stats.devices || [];
  const periods = Object.fromEntries(Object.entries(stats.periods || {}).map(([name, period]) => [name,
    period.sessions ? { ...period, sessions: projectSessionDeviceSessions(period.sessions, devices, [name]) } : period
  ]));
  const local = devices.find(device => device.deviceId === localDeviceId);
  const sourceDevice = local && sourceLabel(local);
  const nativeSessions = local && stats.nativeSessions
    ? Object.fromEntries(Object.entries(stats.nativeSessions).map(([name, sessions]) => [name,
      Object.fromEntries(Object.entries(sessions).map(([key, session]) => [key, {
        ...session, sourceDevice
      }]))
    ])) : stats.nativeSessions;
  return { ...stats, periods, ...(nativeSessions ? { nativeSessions } : {}) };
}

module.exports = { projectSessionDeviceSessions, projectSessionDeviceStats };
