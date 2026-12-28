'use strict';

const { coerceHistory } = require('../shared/history');

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object || {}, key);
}

function parseCompleteHistory(payload) {
  return coerceHistory(payload);
}

function parseDeviceHistories(payload) {
  const records = Array.isArray(payload) ? payload : payload?.devices;
  if (!Array.isArray(records)) return [];
  return records.map((record) => {
    const deviceId = String(record?.deviceId || record?.id || '').trim();
    if (!deviceId) return null;
    const historyAvailable = record?.historyAvailable === true
      && hasOwn(record, 'history')
      && record.history !== null;
    return {
      deviceId,
      displayName: String(record?.displayName || '').trim(),
      hostname: String(record?.hostname || '').trim(),
      platform: String(record?.platform || '').trim(),
      updatedAt: record?.updatedAt || record?.receivedAt || '',
      agentVersion: String(record?.agentVersion || '').trim(),
      agentRuntime: String(record?.agentRuntime || '').trim(),
      periodWindows: record?.periodWindows || null,
      periods: {
        today: record?.periods?.today || record?.today || null,
        month: record?.periods?.month || record?.month || null,
        allTime: record?.periods?.allTime || record?.allTime || null
      },
      historyAvailable,
      history: historyAvailable ? parseCompleteHistory(record.history) : null
    };
  }).filter(Boolean);
}

// The local collector can finalize History before its throttled sync upload reaches
// the Hub. Mirror composeLocalSyncStats' local-wins display contract here so a
// fixed range cannot refetch on the local revision and then render the older Hub
// copy. An absent local History means "no update in this snapshot", so retain a
// Hub last-good History only when the Hub record carries the producer's explicit
// capability with it; an explicit local null remains authoritative.
function devicesWithLocalHistory(records, localDevice) {
  const devices = Array.isArray(records) ? records.slice() : [];
  const localId = String(localDevice?.deviceId || '').trim();
  if (!localId) return devices;
  const index = devices.findIndex((record) => String(record?.deviceId || record?.id || '').trim() === localId);
  if (index < 0) return devices.concat(localDevice);
  const existing = devices[index] || {};
  const localUpdatedAt = Date.parse(localDevice?.updatedAt || localDevice?.receivedAt || '');
  const existingUpdatedAt = Date.parse(existing?.updatedAt || existing?.receivedAt || '');
  if (
    Number.isFinite(existingUpdatedAt)
    && (!Number.isFinite(localUpdatedAt) || localUpdatedAt < existingUpdatedAt)
  ) {
    return devices;
  }
  const merged = { ...existing, ...localDevice };
  if (!hasOwn(localDevice, 'history')) {
    if (existing?.historyAvailable === true && hasOwn(existing, 'history')) {
      merged.history = existing.history;
    } else {
      delete merged.history;
    }
  }
  devices[index] = merged;
  return devices;
}

// Which of the five resolutions below a configuration selects. Callers that need
// to know how expensive a history read will be ask this rather than re-deriving
// the branches, so the cost model cannot drift from the resolver: only 'remote'
// is a network round trip, and the other four are in-process.
function completeHistorySource(options = {}) {
  const { embeddedHub, hubMode, hubUrl, icloudSync, mode, historyEnabled = true } = options;
  if (historyEnabled === false) return 'empty';
  if (mode === 'local') return 'local';
  if (hubMode === 'host' && embeddedHub) return 'embedded';
  if (hubMode === 'icloud' && icloudSync) return 'icloud';
  if (!hubUrl) return 'empty';
  return 'remote';
}

async function resolveCompleteHistory(options = {}) {
  const {
    aggregateHistory,
    embeddedHub,
    fetchImpl = globalThis.fetch,
    hubUrl,
    icloudSync,
    localDevice,
    secret,
    timeoutMs = 15_000
  } = options;
  const aggregate = typeof aggregateHistory === 'function' ? aggregateHistory : () => parseCompleteHistory(null);
  switch (completeHistorySource(options)) {
    case 'empty':
      return parseCompleteHistory(aggregate([]));
    case 'local':
      return parseCompleteHistory(aggregate(localDevice ? [localDevice] : []));
    case 'embedded':
      return parseCompleteHistory(await embeddedHub.hub.getHistory());
    case 'icloud':
      return parseCompleteHistory(await icloudSync.getHistory());
    default:
      break;
  }
  if (typeof fetchImpl !== 'function') throw new Error('History fetch is unavailable');

  const url = `${String(hubUrl).replace(/\/$/, '')}/api/history`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      headers: secret ? { authorization: `Bearer ${secret}` } : {},
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`Hub ${response.status}: ${(await response.text()).slice(0, 200)}`);
    return parseCompleteHistory(await response.json());
  } finally {
    clearTimeout(timeout);
  }
}

// Fixed-range device rows need the same retained V1 History, but before the Hub
// merges away device identity. This is a read-side projection only: producers keep
// posting the existing device record and Hubs expose /api/devices. Fixed ranges
// still require the current producer's explicit History capability, so an older
// Hub that strips it fails closed instead of turning disabled History into zero.
async function resolveDeviceRecords(options) {
  const {
    embeddedHub,
    fetchImpl = globalThis.fetch,
    hubUrl,
    icloudSync,
    localDevice,
    secret,
    // False asks the Hub to leave sessions out, which are most of its answer.
    sessions = true,
    timeoutMs = 15_000
  } = options;
  let records;
  switch (completeHistorySource(options)) {
    case 'empty':
      records = [];
      break;
    case 'local':
      records = localDevice ? [localDevice] : [];
      break;
    case 'embedded':
      records = devicesWithLocalHistory(await embeddedHub.hub.getDevices(), localDevice);
      break;
    case 'icloud':
      // iCloud is itself the source of truth for every device view. Overlaying
      // the local producer here would make History disagree with the aggregate
      // that the dashboard and Widget read, especially while a write is queued.
      records = await icloudSync.getDevices();
      break;
    default: {
      if (typeof fetchImpl !== 'function') throw new Error('Device History fetch is unavailable');
      const url = `${String(hubUrl).replace(/\/$/, '')}/api/devices${sessions ? '' : '?sessions=0'}`;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImpl(url, {
          headers: secret ? { authorization: `Bearer ${secret}` } : {},
          signal: controller.signal
        });
        if (!response.ok) throw new Error(`Hub ${response.status}: ${(await response.text()).slice(0, 200)}`);
        const payload = await response.json();
        records = devicesWithLocalHistory(
          Array.isArray(payload) ? payload : payload?.devices,
          localDevice
        );
      } finally {
        clearTimeout(timeout);
      }
      break;
    }
  }
  return Array.isArray(records) ? records : [];
}

async function resolveCompleteHistoryWithDevices(options = {}) {
  const devices = await resolveDeviceRecords(options);
  const aggregate = typeof options.aggregateHistory === 'function' ? options.aggregateHistory : () => parseCompleteHistory(null);
  return {
    history: parseCompleteHistory(aggregate(devices)),
    deviceHistories: parseDeviceHistories(devices)
  };
}

function leaderboardLocalDevice({ localDevice: local, historyScan }, localDeviceId) {
  if (local?.deviceId !== localDeviceId || local.historyAvailable !== true) return null;
  if (local.history?.summary?.activeDaysComplete === true) return local;
  // Successful empty scans omit history to preserve the last synced snapshot.
  // Show this computer for consent without inventing any days to upload.
  if (local.history === undefined && local.allTime?.totalTokens === 0
    && historyScan?.lastHistorySuccessAt && historyScan.lastHistoryFailureCode === null) {
    return { ...local, history: { daily: [] } };
  }
  return null;
}

// A hint for the join screen. Never fetch the Hub or build a preview on a stats push.
function leaderboardHistoryState(options, localDeviceId) {
  if (options.historyEnabled === false) return 'disabled';
  if (!leaderboardLocalDevice(options, localDeviceId)) return 'loading';
  const source = completeHistorySource(options);
  if (source === 'icloud' && !options.icloudSync.getDevices({ omitPendingHandoff: true })
    .some(row => row.deviceId === localDeviceId)) return 'loading';
  return source === 'empty' ? 'unavailable' : 'ready';
}

async function resolveLeaderboardDevices(options, localDeviceId) {
  const source = completeHistorySource(options);
  if (source === 'empty') return [];
  // Synced copies can lag behind what this computer already uploaded. Sending
  // one and then restoring the full scan looks like a rewrite of old days.
  const records = source === 'icloud'
    ? await options.icloudSync.getDevices({ omitPendingHandoff: true })
    : await resolveDeviceRecords({ ...options, localDevice: null, sessions: false });
  const devices = parseDeviceHistories(records);
  // Respect iCloud's visibility decision even when a local scan has finished.
  if (source === 'icloud' && !devices.some(row => row.deviceId === localDeviceId)) return devices;
  const peers = devices.filter(row => row.deviceId !== localDeviceId);
  // Only the local collector can vouch for completeness. A peer can lose its
  // lifetime totals to the sync size limit while its daily rows remain usable.
  const local = leaderboardLocalDevice(options, localDeviceId);
  if (!local) return peers;
  return [...parseDeviceHistories([local]), ...peers];
}

module.exports = {
  leaderboardHistoryState,
  resolveLeaderboardDevices,
  completeHistorySource,
  devicesWithLocalHistory,
  parseDeviceHistories,
  parseCompleteHistory,
  resolveCompleteHistory,
  resolveCompleteHistoryWithDevices
};
