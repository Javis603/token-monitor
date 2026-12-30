'use strict';

const fs = require('node:fs');

const { aggregateDevices, aggregateHistory, normalizeDeviceRecord } = require('../shared/usage');
const { deviceHistoryRevision, historyPreview, historyRevision } = require('../shared/history');

const DEFAULT_RECONCILE_MS = 60_000;
const DISCOVERY_WAIT_MS = 15_000;
const DEFAULT_DEBOUNCE_MS = 1_000;
const ICLOUD_DEVICE_PUBLISH_INTERVAL_MS = 60_000;

function callSafely(callback, value) {
  if (typeof callback !== 'function') return;
  try { callback(value); } catch (_) { /* observers must not stop reconciliation */ }
}

function mergeByDeviceId(records, localRecord, { includeLocalRecord = true } = {}) {
  const map = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    if (!record || typeof record !== 'object') continue;
    const id = String(record.deviceId || record.id || '').trim();
    if (id) map.set(id, record);
  }
  if (includeLocalRecord && localRecord) {
    const id = String(localRecord.deviceId || localRecord.id || '').trim();
    if (id) map.set(id, localRecord);
  }
  return [...map.values()];
}

function defaultWatchFactory(root, onChange, onError) {
  try {
    const watcher = fs.watch(root, { recursive: true }, () => onChange());
    watcher.on('error', onError);
    return watcher;
  } catch (error) {
    onError(error);
    return null;
  }
}

function createIcloudSyncRuntime(options = {}) {
  const store = options.store;
  if (!store || typeof store.discoverDevices !== 'function') {
    throw new TypeError('createIcloudSyncRuntime requires an iCloud sync store');
  }
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const setTimeoutFn = options.setTimeout || setTimeout;
  const clearTimeoutFn = options.clearTimeout || clearTimeout;
  const setIntervalFn = options.setInterval || setInterval;
  const clearIntervalFn = options.clearInterval || clearInterval;
  const debounceMs = Number.isFinite(options.debounceMs) ? Math.max(0, options.debounceMs) : DEFAULT_DEBOUNCE_MS;
  const reconcileMs = Number.isFinite(options.reconcileMs) ? Math.max(0, options.reconcileMs) : DEFAULT_RECONCILE_MS;
  const staleAfterMs = Number.isFinite(options.staleAfterMs) ? Math.max(0, options.staleAfterMs) : 0;
  const devicePublishIntervalMs = options.devicePublishIntervalMs ?? 0;
  const publishClock = typeof options.now === 'function' ? options.now : () => performance.now();
  const watchFactory = options.watchFactory || defaultWatchFactory;
  const aggregateDevicesFn = options.aggregateDevices || aggregateDevices;
  const aggregateHistoryFn = options.aggregateHistory || aggregateHistory;

  let active = false;
  let generation = 0;
  let watcher = null;
  let watcherState = 'inactive';
  let watcherFailed = false;
  let reconcileTimer = null;
  let debounceTimer = null;
  let reconcilePromise = null;
  let discoveryWait = null;
  let reconcileGeneration = null;
  let reconcileAgain = false;
  let localRecord = null;
  let pendingHandoff = null;
  let localRecordOverlayAllowed = true;
  let successfulDeviceWrites = 0;
  let lastDeviceWriteSettledAt = null;
  let deviceWriteTimer = null;
  let pendingDeviceWrite = null;
  let deviceWriteInFlight = null;
  let records = [];
  let stats = null;
  let subscriptionDocument = null;
  let lastSubscriptionRevision = null;
  let lastSuccessfulReconciliation = '';
  let lastWriteAt = '';
  let lastErrorCategory = '';
  let lastReconcileErrorCategory = '';
  let lastSubscriptionReconcileErrorCategory = '';
  let reconcileState = 'idle';
  let stopPromise = null;
  let needsTeardown = false;

  function storeStatus() {
    try { return typeof store.status === 'function' ? store.status() : {}; } catch (_) { return {}; }
  }

  function publicStatus() {
    const source = storeStatus();
    let state = source.state || (source.supported === false ? 'unavailable' : 'waiting');
    if (state === 'available') state = 'available';
    if (!active && state !== 'unsupported') state = 'stopped';
    return {
      state,
      availability: source.available === true ? 'available' : 'unavailable',
      supported: source.supported !== false,
      reason: source.reason || '',
      root: source.root || '[redacted]/Token Monitor/sync-v1',
      deviceCount: records.length,
      lastSuccessfulReconciliation,
      lastWriteAt,
      lastErrorCategory: lastErrorCategory || source.lastErrorCategory || '',
      lastReconcileErrorCategory,
      lastSubscriptionReconcileErrorCategory,
      watcher: watcherState,
      reconciliation: reconcileState,
      subscriptionRevision: lastSubscriptionRevision || ''
    };
  }

  function publishStatus() {
    callSafely(options.onStatus, publicStatus());
  }

  function publishStats() {
    if (!stats) return;
    callSafely(options.onStats, stats);
  }

  function buildStats(nextRecords) {
    const aggregate = aggregateDevicesFn(nextRecords, staleAfterMs, now());
    const historyEnabled = typeof options.historyEnabled === 'function'
      ? options.historyEnabled()
      : options.historyEnabled !== false;
    const history = historyEnabled ? aggregateHistoryFn(nextRecords) : aggregateHistoryFn([]);
    return {
      ...aggregate,
      historyPreview: historyPreview(history),
      historyRevision: historyRevision(history),
      deviceHistoryRevision: deviceHistoryRevision(nextRecords),
      fixedRangeRevisions: store.fixedRangeRevisions?.()
    };
  }

  function updateRecords(nextRecords, { publish = true, includeLocalRecord = localRecordOverlayAllowed } = {}) {
    records = mergeByDeviceId(nextRecords, localRecord, { includeLocalRecord });
    if (pendingHandoff) {
      const former = records.find((entry) => pendingHandoff.retiredIds.has(entry.deviceId));
      if (former) {
        // A partially completed handoff can leave several former IDs on disk.
        // Use one former record until cleanup succeeds, even across reconciles.
        records = records.filter((entry) => entry.deviceId === former.deviceId
          || (entry.deviceId !== pendingHandoff.newId && !pendingHandoff.retiredIds.has(entry.deviceId)));
      }
    }
    stats = buildStats(records);
    if (publish) publishStats();
    publishStatus();
  }

  function reportError(error, category) {
    lastErrorCategory = category || error?.code || 'icloud-sync-error';
    callSafely(options.onError, { error, category: lastErrorCategory });
    publishStatus();
  }

  function closeWatcher() {
    const currentWatcher = watcher;
    watcher = null;
    if (!currentWatcher || typeof currentWatcher.close !== 'function') return Promise.resolve();
    try {
      return Promise.resolve(currentWatcher.close()).catch((error) => {
        if (active) reportError(error, 'watcher-close-failed');
      });
    } catch (error) {
      if (active) reportError(error, 'watcher-close-failed');
      return Promise.resolve();
    }
  }

  function scheduleReconcile(reason = 'watch') {
    if (!active) return;
    if (debounceTimer !== null) clearTimeoutFn(debounceTimer);
    const expectedGeneration = generation;
    debounceTimer = setTimeoutFn(() => {
      debounceTimer = null;
      if (!active || expectedGeneration !== generation) return;
      void reconcile(reason);
    }, debounceMs);
  }

  function onWatcherError(error) {
    if (!active) return;
    // Watch descriptors are a shared per-user budget.  Once native watching has
    // failed, keep the process on reconciliation polling instead of repeatedly
    // rediscovering the same exhausted budget.
    watcherState = 'unavailable';
    watcherFailed = true;
    closeWatcher();
    reportError(error, /ENOSPC|EMFILE|ENFILE/.test(String(error?.code || ''))
      ? 'watcher-descriptor-exhausted'
      : 'watcher-failed');
    scheduleReconcile('watcher-error');
  }

  function startWatcher(expectedGeneration) {
    if (!active || expectedGeneration !== generation) return;
    const source = storeStatus();
    if (source.available !== true || (source.state && source.state !== 'available')) {
      watcherState = 'unavailable';
      return;
    }
    const root = store.paths?.()?.syncRoot;
    if (!root) {
      watcherState = 'unavailable';
      return;
    }
    try {
      watcher = watchFactory(root, () => scheduleReconcile('watch'), onWatcherError);
      watcherState = watcher ? 'active' : 'unavailable';
    } catch (error) {
      if (expectedGeneration !== generation || !active) return;
      onWatcherError(error);
    }
  }

  function startTimer(expectedGeneration) {
    if (reconcileMs <= 0) return;
    reconcileTimer = setIntervalFn(() => {
      if (!active || expectedGeneration !== generation) return;
      void reconcile('periodic');
    }, reconcileMs);
  }

  // iCloud may keep a file operation pending while it downloads a document.
  // Bound only the lifecycle wait. Keep the original discovery as the single
  // reader so retries cannot pile up and a late result can still update us.
  function waitForDiscovery() {
    if (!reconcilePromise) return Promise.resolve(true);
    if (discoveryWait) return discoveryWait;
    let timer;
    const deadline = new Promise(resolve => {
      timer = setTimeoutFn(() => resolve(false), DISCOVERY_WAIT_MS);
    });
    discoveryWait = Promise.race([reconcilePromise.then(() => true), deadline])
      .finally(() => clearTimeoutFn(timer));
    return discoveryWait;
  }

  async function reconcile(_reason = 'manual') {
    if (!active) return stats;
    if (reconcilePromise && reconcileGeneration === generation) {
      reconcileAgain = true;
      return reconcilePromise;
    }
    const expectedGeneration = generation;
    const writesAtStart = successfulDeviceWrites;
    reconcileState = 'running';
    publishStatus();
    let runPromise;
    runPromise = Promise.resolve().then(async () => {
      const discovered = await store.discoverDevices();
      if (!active || expectedGeneration !== generation) return;
      const subscriptions = typeof store.discoverSubscriptions === 'function'
        ? await store.discoverSubscriptions()
        : null;
      if (!active || expectedGeneration !== generation) return;
      if (!watcher && !watcherFailed && store.status?.()?.available === true) {
        startWatcher(expectedGeneration);
      }
      lastSubscriptionReconcileErrorCategory = subscriptions?.errors?.[0]?.category || '';
      lastReconcileErrorCategory = discovered.errors?.[0]?.category
        || lastSubscriptionReconcileErrorCategory;
      if (lastReconcileErrorCategory) {
        lastErrorCategory = lastReconcileErrorCategory;
      } else {
        // A successful, error-free reconciliation clears the current error.
        // Historical events remain in the diagnostic journal; the live status
        // must not continue to report a problem that has already recovered.
        lastErrorCategory = '';
        try { store.clearError?.(); } catch (_) { /* status cleanup is best effort */ }
      }
      const localDeviceId = String(localRecord?.deviceId || localRecord?.id || '').trim();
      const discoveredLocalRecord = localDeviceId
        && Array.isArray(discovered.records)
        && discovered.records.some((record) => String(record?.deviceId || record?.id || '').trim() === localDeviceId);
      const discoverySucceeded = discovered.status?.available !== false
        && Array.isArray(discovered.records)
        && Array.isArray(discovered.errors)
        && discovered.errors.length === 0;
      const localVisibility = localDeviceId ? store.isDeviceVisible?.(localDeviceId) : undefined;
      // A known tombstone stays authoritative during unrelated read errors.
      // A clean listing can also omit a device awaiting its first publication.
      if (localVisibility === false) localRecordOverlayAllowed = false;
      else if (localDeviceId && discoverySucceeded && !discoveredLocalRecord) {
        if (writesAtStart !== successfulDeviceWrites) reconcileAgain = true;
        else if (localVisibility === undefined) localRecordOverlayAllowed = false;
      }
      updateRecords(store.getLastGoodDevices?.() || discovered.records, { publish: false });
      const winnerToken = subscriptions?.revisionToken || '';
      if (winnerToken !== lastSubscriptionRevision) {
        lastSubscriptionRevision = winnerToken;
        subscriptionDocument = subscriptions?.winner
          ? { ...subscriptions.winner, revisionToken: winnerToken }
          : null;
        // An absent writer file is not an authoritative empty list. A real
        // clear is represented by a valid winner whose subscriptions array is
        // explicitly empty.
        if (subscriptions?.winner) {
          callSafely(options.onSubscriptions, subscriptionDocument);
        }
      }
      lastSuccessfulReconciliation = new Date(now()).toISOString();
      reconcileState = 'idle';
      publishStats();
      publishStatus();
      return stats;
    }).catch((error) => {
      if (active && expectedGeneration === generation) {
        reconcileState = 'idle';
        lastReconcileErrorCategory = error?.code || 'reconcile-failed';
        reportError(error, lastReconcileErrorCategory);
      }
      return stats;
    }).finally(() => {
      // A mode restart may have installed a newer reconciliation while this
      // read was still awaiting the old store. The old promise must not clear
      // or queue work against the new generation's promise.
      if (reconcilePromise !== runPromise) return;
      reconcilePromise = null;
      discoveryWait = null;
      reconcileGeneration = null;
      if (reconcileAgain && active && expectedGeneration === generation) {
        reconcileAgain = false;
        void reconcile('queued');
      } else {
        reconcileAgain = false;
      }
    });
    discoveryWait = null;
    reconcilePromise = runPromise;
    reconcileGeneration = expectedGeneration;
    return runPromise;
  }

  async function start() {
    if (stopPromise) await stopPromise;
    if (active) return publicStatus();
    needsTeardown = true;
    if (options.deviceId && options.retiredDeviceIds?.some((id) => id !== options.deviceId)) {
      pendingHandoff = {
        newId: options.deviceId,
        retiredIds: new Set(options.retiredDeviceIds.filter((id) => id !== options.deviceId))
      };
    }
    active = true;
    generation += 1;
    const expectedGeneration = generation;
    reconcileState = 'idle';
    lastErrorCategory = '';
    watcherFailed = false;
    const source = storeStatus();
    watcherState = source.available ? 'starting' : 'unavailable';
    startWatcher(expectedGeneration);
    startTimer(expectedGeneration);
    publishStatus();
    void reconcile('startup');
    if (!await waitForDiscovery() && active && expectedGeneration === generation) {
      lastReconcileErrorCategory = 'icloud-discovery-timeout';
      reportError(new Error('iCloud discovery timed out'), lastReconcileErrorCategory);
    }
    return publicStatus();
  }

  function stop() {
    if (stopPromise) return stopPromise;
    if (!active && !needsTeardown) return Promise.resolve();
    needsTeardown = false;
    const pendingReconcile = waitForDiscovery();
    const pendingPublication = deviceWriteInFlight;
    stopPromise = (async () => {
      active = false;
      generation += 1;
      if (debounceTimer !== null) clearTimeoutFn(debounceTimer);
      if (reconcileTimer !== null) clearIntervalFn(reconcileTimer);
      debounceTimer = null;
      reconcileTimer = null;
      reconcileAgain = false;
      clearDeviceWriteTimer();
      pendingDeviceWrite?.resolve(false);
      pendingDeviceWrite = null;
      lastDeviceWriteSettledAt = null;
      const watcherClose = closeWatcher();
      let storeIdle = Promise.resolve();
      try {
        if (typeof store.close === 'function') storeIdle = Promise.resolve(store.close());
        else if (typeof store.whenIdle === 'function') storeIdle = Promise.resolve(store.whenIdle());
      } catch (error) {
        storeIdle = Promise.reject(error);
      }
      watcherState = 'inactive';
      reconcileState = 'idle';
      // A late sink completion from the stopped generation must not be overlaid
      // on a later start of this runtime. Last-good discovered records remain in
      // `records`; only the in-memory writer overlay belongs to the old lifetime.
      localRecord = null;
      pendingHandoff = null;
      localRecordOverlayAllowed = true;
      publishStatus();
      // Only a generation-fenced read can outlive the deadline. Store close
      // still drains every accepted mutation, including subscription recovery.
      await Promise.allSettled([pendingReconcile, pendingPublication, watcherClose, storeIdle]);
    })();
    stopPromise = stopPromise.finally(() => { stopPromise = null; });
    return stopPromise;
  }

  function clearDeviceWriteTimer() {
    if (deviceWriteTimer !== null) clearTimeoutFn(deviceWriteTimer);
    deviceWriteTimer = null;
  }

  function drainDeviceWrite() {
    if (!active || !pendingDeviceWrite || deviceWriteInFlight) return;
    const delay = lastDeviceWriteSettledAt === null
      ? 0 : devicePublishIntervalMs - (publishClock() - lastDeviceWriteSettledAt);
    if (delay > 0) {
      // Keep the first deadline during continuous activity. This timer belongs
      // to publication only, so local collection and display still run live.
      deviceWriteTimer ??= setTimeoutFn(() => {
        deviceWriteTimer = null;
        drainDeviceWrite();
      }, delay);
      return;
    }
    clearDeviceWriteTimer();
    const entry = pendingDeviceWrite;
    pendingDeviceWrite = null;
    deviceWriteInFlight = publishDevice(entry.record, entry.options, generation).finally(() => {
      deviceWriteInFlight = null;
      if (!active) return;
      lastDeviceWriteSettledAt = publishClock();
      drainDeviceWrite();
    });
    deviceWriteInFlight.then(entry.resolve, entry.reject);
  }

  async function writeDevice(record, options = {}) {
    if (!active) return false;
    localRecord = normalizeDeviceRecord(record);
    const replacingIdentity = options.retiredDeviceIds?.some((id) => id !== localRecord.deviceId);
    // Until the handoff succeeds, the former published identity supplies usage.
    // Overlaying the new ID after a failed publish would count the same Mac twice.
    if (replacingIdentity) {
      localRecordOverlayAllowed = false;
      pendingHandoff = {
        newId: localRecord.deviceId,
        retiredIds: new Set(options.retiredDeviceIds.filter((id) => id !== localRecord.deviceId))
      };
    }
    if (!devicePublishIntervalMs) return publishDevice(record, options, generation);
    return new Promise((resolve, reject) => {
      pendingDeviceWrite?.resolve(false);
      pendingDeviceWrite = { record, options, resolve, reject };
      if (store.isDeviceVisible?.(localRecord.deviceId) === false) localRecordOverlayAllowed = false;
      updateRecords(store.getLastGoodDevices?.() || records);
      drainDeviceWrite();
    });
  }

  async function publishDevice(record, options, expectedGeneration) {
    const deviceId = localRecord.deviceId;
    try {
      const written = await Promise.resolve(store.writeDevice(record, options));
      if (!active || expectedGeneration !== generation) return false;
      const writeIsVisible = typeof store.isDeviceVisible === 'function'
        ? store.isDeviceVisible(deviceId, written?.revision)
        : written?.visible !== false;
      if (!writeIsVisible) localRecordOverlayAllowed = false;
      else if (options.retiredDeviceIds?.some(id => id !== deviceId)) localRecordOverlayAllowed = true;
      if (written?.skipped !== true) {
        // Only a successful, non-deduplicated publish may lift a tombstone's
        // suppression. A failed or heartbeat-skipped write must stay hidden.
        localRecordOverlayAllowed = writeIsVisible;
        lastWriteAt = new Date(now()).toISOString();
        if (writeIsVisible) successfulDeviceWrites += 1;
      }
      if (writeIsVisible && pendingHandoff?.newId === deviceId
        && [...pendingHandoff.retiredIds].every((id) => options.retiredDeviceIds?.includes(id))) {
        pendingHandoff = null;
      }
      // A device write does not revalidate remote files or subscriptions.
      lastErrorCategory = lastReconcileErrorCategory || lastSubscriptionReconcileErrorCategory;
      // The store has already cached this write and its known tombstones. Update
      // the local aggregate now; watcher and periodic reconciliation discover
      // remote records, subscriptions, and filesystem errors independently.
      const cachedRecords = store.getLastGoodDevices?.() || records;
      const nextRecords = localRecordOverlayAllowed
        ? cachedRecords
        : cachedRecords.filter((entry) => String(entry?.deviceId || entry?.id || '').trim() !== deviceId);
      updateRecords(nextRecords);
      return writeIsVisible;
    } catch (error) {
      if (!active || expectedGeneration !== generation) return false;
      reportError(error, error?.code || 'device-write-failed');
      // The just-collected local record remains visible while iCloud is down;
      // a failed write never turns the last good aggregate into zero.
      updateRecords(store.getLastGoodDevices?.() || records, { publish: true });
      return false;
    }
  }

  async function deleteDevice(deviceId) {
    if (!active) {
      const error = new Error('iCloud sync is stopped');
      error.code = 'icloud_stopped';
      throw error;
    }
    const expectedGeneration = generation;
    try {
      const result = await Promise.resolve(store.deleteDevice(deviceId, { onlyIfStale: true }));
      if (!active || expectedGeneration !== generation) {
        const error = new Error('iCloud sync is stopped');
        error.code = 'icloud_stopped';
        throw error;
      }
      if (String(localRecord?.deviceId || '') === String(deviceId)) {
        localRecord = null;
        localRecordOverlayAllowed = false;
      }
      await reconcile('delete');
      if (!active || expectedGeneration !== generation) {
        const error = new Error('iCloud sync is stopped');
        error.code = 'icloud_stopped';
        throw error;
      }
      return result;
    } catch (error) {
      if (!active || expectedGeneration !== generation) throw error;
      reportError(error, error?.code || 'device-delete-failed');
      throw error;
    }
  }

  async function saveSubscriptions(subscriptions, baseRevision = '') {
    if (!active) {
      const error = new Error('iCloud sync is stopped');
      error.code = 'icloud_stopped';
      throw error;
    }
    const expectedGeneration = generation;
    try {
      const result = await Promise.resolve(store.writeSubscriptions(subscriptions, { baseRevision }));
      if (!active || expectedGeneration !== generation) {
        const error = new Error('iCloud sync is stopped');
        error.code = 'icloud_stopped';
        throw error;
      }
      lastWriteAt = new Date(now()).toISOString();
      lastErrorCategory = '';
      await reconcile('subscription-write');
      if (!active || expectedGeneration !== generation) {
        const error = new Error('iCloud sync is stopped');
        error.code = 'icloud_stopped';
        throw error;
      }
      if (result?.winner) {
        lastSubscriptionRevision = result.revisionToken || '';
        subscriptionDocument = { ...result.winner, revisionToken: result.revisionToken || '' };
        callSafely(options.onSubscriptions, subscriptionDocument);
      }
      return result;
    } catch (error) {
      // A stale edit carries a useful current winner at the storage layer, but
      // the renderer will re-read settings after this IPC rejection. Reconcile
      // first so that re-read is anchored to the same deterministic document
      // rather than the version this writer opened earlier.
      if (!active || expectedGeneration !== generation) throw error;
      if (error?.code === 'stale_write' && active) {
        await reconcile('subscription-stale');
      }
      reportError(error, error?.code || 'subscription-write-failed');
      throw error;
    }
  }

  return {
    deleteDevice,
    getDevices({ omitPendingHandoff = false } = {}) {
      // The dashboard can display the former identity until cleanup succeeds.
      // Publishing it elsewhere would leave a second copy after the rename.
      if (!omitPendingHandoff || !pendingHandoff) return records.slice();
      return records.filter(row => row.deviceId !== pendingHandoff.newId && !pendingHandoff.retiredIds.has(row.deviceId));
    },
    readFixedRange: (...args) => store.readFixedRange?.(...args),
    getHistory: () => {
      const historyEnabled = typeof options.historyEnabled === 'function'
        ? options.historyEnabled()
        : options.historyEnabled !== false;
      return historyEnabled ? aggregateHistoryFn(records) : aggregateHistoryFn([]);
    },
    getStats: () => stats,
    getStatus: publicStatus,
    getSubscriptions: () => subscriptionDocument,
    reconcile,
    saveSubscriptions,
    start,
    stop,
    writeDevice,
    flush: () => reconcile('flush')
  };
}

module.exports = {
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_RECONCILE_MS,
  ICLOUD_DEVICE_PUBLISH_INTERVAL_MS,
  createIcloudSyncRuntime,
  mergeByDeviceId
};
