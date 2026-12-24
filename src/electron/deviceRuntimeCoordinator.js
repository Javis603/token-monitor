'use strict';

function settingsLimitInvalidationPlan(runtimeChange = {}, ensureProvider = '') {
  const scopes = Array.isArray(runtimeChange.limitScopes) ? [...runtimeChange.limitScopes] : [];
  if (ensureProvider && !scopes.some((scope) => scope.provider === ensureProvider)) {
    scopes.push({ provider: ensureProvider });
  }
  return scopes.map(({ preserveReadings, ...scope }) => ({
    // MiniMax API and Muse Web settings do not own their local CLI logins.
    scope: scope.provider === 'minimax' ? { ...scope, source: 'api' }
      : scope.provider === 'muse' ? { ...scope, source: 'web' } : scope,
    reason: 'settings-change',
    options: { clear: preserveReadings !== true }
  }));
}

async function runLimitInvalidation(runtime, scope, reason = 'credential-change', options = {}) {
  if (options.clear === true) runtime.clearLimits(scope, reason);
  if (options.refresh === false) return { cleared: true };
  return runtime.refreshLimits(scope, reason);
}

// What a user-started limits refresh came to, from LimitsRuntime's answer.
// `reason` says why nothing new will arrive, for a button that would
// otherwise just stop: 'cooldown' (the provider asked us to back off),
// 'unavailable' (the runtime is stopped or the provider is off) or 'failed'
// (the probe itself threw).
function limitRefreshOutcome(result) {
  if (result === false) return { ok: false, reason: 'unavailable' };
  if (result?.deferred) return { ok: false, reason: 'cooldown', retryAt: result.retryAt || '' };
  if (result?.superseded && result.reason === 'disabled') return { ok: false, reason: 'unavailable' };
  // Superseded by a newer refresh of the row, whose answer stands for this one
  // (an aborted probe reports an error too, so this check comes first).
  if (result?.superseded) return { ok: true };
  if (result?.error) return { ok: false, reason: 'failed', error: result.error.message || String(result.error) };
  return { ok: true };
}

async function runManualDeviceRefresh(runtime, options = {}) {
  if (!runtime) return;
  const limitsTask = Promise.resolve(runtime.refreshLimits({ all: true }, 'manual'));
  limitsTask.catch((error) => options.onLimitsError?.(error));
  if (options.refreshUsage === false) {
    await limitsTask.catch(() => {});
    return;
  }
  return runtime.tick('manual', {
    ...(options.todayOnly === true && options.forceHistory !== true
      ? { todayOnly: true, refreshTodayHistory: true, refreshWsl: true }
      : {}),
    forceHistory: options.forceHistory === true,
    ...(options.reportHistoryOutcome ? { reportHistoryOutcome: true } : {}),
    // The separate full-history action can bypass source sync throttling.
    forceSelfSync: options.forceSelfSync === true
  });
}

function drainPendingUsageClientRefreshes(pendingRefreshes, runtime, onError) {
  const pending = [...pendingRefreshes.values()];
  pendingRefreshes.clear();
  for (const entry of pending) {
    void Promise.resolve()
      .then(() => runtime.refreshClient(entry.clientId, entry.options))
      .catch((error) => onError?.(error));
  }
}

function limitInvalidationKey(scope) {
  const provider = String(scope?.provider || '').trim().toLowerCase();
  const account = String(
    scope?.accountKey
    || scope?.accountId
    || scope?.id
    || scope?.accountName
    || scope?.accountEmail
    || scope?.accountLabel
    || ''
  ).trim();
  // Different sources may own independent credentials for the same account.
  if (account) return JSON.stringify([provider, scope.source || '', account]);
  return provider === 'minimax' && scope?.source === 'api' ? `${provider}:source:api` : `${provider}:*`;
}

function createLimitInvalidationQueue(getRuntime) {
  const pendingLimitInvalidations = new Map();

  function rememberPendingLimitInvalidation(scope, reason, options = {}) {
    const refresh = options.refresh !== false;
    const normalized = { ...scope, provider: String(scope?.provider || '').trim().toLowerCase() };
    let key = limitInvalidationKey(normalized);
    const broadKey = `${normalized.provider}:*`;
    const broad = pendingLimitInvalidations.get(broadKey);
    if (normalized.provider === 'minimax' && normalized.source === 'api' && broad?.clear) {
      broad.refresh ||= refresh;
      return;
    }
    if (key !== broadKey && options.clear === true && !refresh) {
      // Removing or disabling an account cancels its pending refresh. Keep
      // the clear independent so re-enabling cannot widen it or lose its guard.
      pendingLimitInvalidations.delete(key);
      key = `clear:${key}`;
    }
    let clear = options.clear === true || pendingLimitInvalidations.get(key)?.clear === true;
    if (key === broadKey) {
      for (const [pendingKey, pending] of pendingLimitInvalidations) {
        if (pending.scope.provider !== normalized.provider) continue;
        // A broad refresh replaces narrower refreshes, not standalone clears.
        if (pendingKey !== broadKey && pending.clear && !pending.refresh) continue;
        clear ||= pending.clear;
        pendingLimitInvalidations.delete(pendingKey);
      }
    }
    pendingLimitInvalidations.set(key, { scope: normalized, reason, clear, refresh, shouldReplay: options.shouldReplay });
  }

  function queueLimitInvalidation(scope, reason = 'credential-change', options = {}) {
    const clear = options.clear === true;
    const refresh = options.refresh !== false;
    const deviceRuntimeHandle = getRuntime();
    if (!deviceRuntimeHandle) {
      rememberPendingLimitInvalidation(scope, reason, options);
      return Promise.resolve({ queued: true });
    }
    return runLimitInvalidation(deviceRuntimeHandle, scope, reason, { clear, refresh });
  }

  async function drainPendingLimitInvalidations(runtime) {
    const batch = [...pendingLimitInvalidations];
    async function apply([key, entry]) {
      try {
        // Leave guarded entries visible until the active runtime finishes
        // checking them. A successor can then start its own fresh check.
        const replay = entry.shouldReplay ? await entry.shouldReplay() : true;
        if (entry.shouldReplay && getRuntime() !== runtime) return;
        if (pendingLimitInvalidations.get(key) !== entry) return;
        pendingLimitInvalidations.delete(key);
        if (replay) await runLimitInvalidation(runtime, entry.scope, entry.reason, entry);
      } catch (error) {
        console.log(`[limits-runtime] pending refresh failed: ${error.message}`);
      }
    }
    await Promise.all(batch.map(apply));
    if (getRuntime() !== runtime) return;
    // A rejected check leaves its entry pending. Retry once after refresh,
    // without replaying completed work or touching a replacement entry.
    const retry = batch.filter(([key, entry]) => entry.shouldReplay && pendingLimitInvalidations.get(key) === entry);
    await Promise.all(retry.map(apply));
  }

  return { queueLimitInvalidation, rememberPendingLimitInvalidation, drainPendingLimitInvalidations };
}

module.exports = {
  createLimitInvalidationQueue,
  drainPendingUsageClientRefreshes,
  limitRefreshOutcome,
  runLimitInvalidation,
  runManualDeviceRefresh,
  settingsLimitInvalidationPlan
};
