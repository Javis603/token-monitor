'use strict';

const { aggregateLimits, projectLimitPlanLabels, projectLimitProviderAt } = require('../../shared/limits/core');
const { providerPolicies } = require('../../shared/limits/providerPolicies');
const { DEFAULT_STALE_AFTER_MS } = require('../../shared/syncUploadInterval');
const { normalizeAntigravityQuotaSource, antigravityQuotaSourceAllows } = require('../../shared/providers/antigravity/quotaSource');

const OPENCODE_COMPONENT_PROVENANCE_DETAIL = 'managed';

function normalizeEnumId(value) {
  return String(value || '').trim().toLowerCase();
}

function normalizeDeviceId(value) {
  return String(value || '').trim();
}

function hasQuotaEstimate(provider) {
  return (Array.isArray(provider?.windows) && provider.windows.length > 0)
    || provider?.balance !== null && provider?.balance !== undefined
    || provider?.balanceUsd !== null && provider?.balanceUsd !== undefined;
}

function hasLocalQuotaEstimate(provider) {
  if (!hasQuotaEstimate(provider)) return false;
  if (normalizeEnumId(provider?.source) === 'local') return true;
  return (provider.windows || []).some((window) => normalizeEnumId(window?.source) === 'local');
}

function isLocalDeviceProvider(provider, options = {}) {
  if (typeof options.localDeviceProvider === 'boolean') return options.localDeviceProvider;
  const sourceDeviceId = normalizeDeviceId(provider?.sourceDeviceId);
  const localDeviceId = normalizeDeviceId(options.localDeviceId);
  if (sourceDeviceId) return Boolean(localDeviceId && sourceDeviceId === localDeviceId);
  // Older aggregate snapshots have no provenance. Preserve them in sync mode
  // rather than claiming they came from this device and hiding remote data.
  return options.syncActive !== true;
}

function isOpenCodeRemoteQuotaSource(value) {
  const source = normalizeEnumId(value);
  return source === 'web' || source === 'api' || source === 'oauth';
}

function windowIsLocalOrUnknown(window, provider) {
  const source = normalizeEnumId(window?.source);
  if (source) return source !== 'web';
  // Hubs released before component provenance preserve the provider source but
  // strip windows[].source. Only collectors carrying the compatibility marker
  // may use that envelope: pre-marker collectors emitted source:web for mixed
  // local/Web rows, so trusting their source would leak the local estimate.
  const hasCompatibilityMarker = normalizeEnumId(provider?.sourceDetail)
    === OPENCODE_COMPONENT_PROVENANCE_DETAIL;
  return !hasCompatibilityMarker || !isOpenCodeRemoteQuotaSource(provider?.source);
}

function projectLimitProviderForDisplay(provider, options = {}) {
  if (normalizeEnumId(provider?.provider) !== 'opencode'
    || options.opencodeLocalLimitsEnabled === true
    || !isLocalDeviceProvider(provider, options)
    || !hasQuotaEstimate(provider)) {
    return provider;
  }

  // New collectors identify every OpenCode window as Web or local. Older Hubs
  // strip that component provenance, so untagged windows fall back to the
  // provider-level source retained by the legacy schema.
  const windows = (provider.windows || []).filter((window) => !windowIsLocalOrUnknown(window, provider));
  const hasWebBalance = provider?.balance !== null && provider?.balance !== undefined
    || provider?.balanceUsd !== null && provider?.balanceUsd !== undefined;
  if (windows.length > 0 || hasWebBalance) {
    // Preserve the source and identity of an entirely remote reading.
    // Go API key and OAuth reads carry their own accountKey without a cookie.
    if (windows.length === (provider.windows || []).length
      && isOpenCodeRemoteQuotaSource(provider.source)) {
      return provider;
    }
    return {
      ...provider,
      // Once the local component is gone, its DB-path hash is not a valid Web
      // identity. Modern collectors preserve the Web identity independently;
      // legacy mixed snapshots fail closed instead of mislabelling that hash.
      accountKey: String(provider.webAccountKey || ''),
      source: 'web',
      windows
    };
  }

  return {
    ...provider,
    status: 'disabled',
    stale: false,
    windows: [],
    balance: null,
    balanceUsd: null
  };
}

function isLocalDeviceRecord(device, options = {}) {
  const localDeviceId = normalizeDeviceId(options.localDeviceId);
  if (localDeviceId) return normalizeDeviceId(device?.deviceId) === localDeviceId;
  return options.syncActive !== true;
}

function hidesLocalAntigravityReading(provider, options) {
  return normalizeEnumId(provider?.provider) === 'antigravity'
    && !antigravityQuotaSourceAllows(normalizeAntigravityQuotaSource(options.antigravityQuotaSource), normalizeEnumId(provider?.source))
    && isLocalDeviceProvider(provider, options);
}

function projectProviders(providers, options, changedProviders) {
  let changed = false;
  const visible = providers.flatMap((provider) => {
    if (hidesLocalAntigravityReading(provider, options)) {
      changed = true;
      changedProviders?.add('antigravity');
      return [];
    }
    const projected = projectLimitProviderAt(projectLimitProviderForDisplay(provider, options), options.expiryNowMs);
    if (projected !== provider) {
      changed = true;
      changedProviders?.add(normalizeEnumId(provider.provider));
    }
    return [projected];
  });
  return changed ? visible : providers;
}

function projectDeviceForDisplay(device, options, changedProviders) {
  const providers = device?.limits?.providers;
  if (!Array.isArray(providers)) return device;
  const visibleProviders = projectProviders(providers, {
    ...options, localDeviceProvider: isLocalDeviceRecord(device, options)
  }, changedProviders);
  if (visibleProviders === providers) return device;
  return { ...device, limits: { ...device.limits, providers: visibleProviders } };
}

function projectionNowMs(stats, options = {}) {
  if (Number.isFinite(options.nowMs)) return options.nowMs;
  const timestamp = Date.parse(stats?.limits?.updatedAt || stats?.updatedAt || '');
  return Number.isFinite(timestamp) ? timestamp : Date.now();
}

function projectionStaleAfterMs(stats) {
  if (Number.isFinite(stats?.staleAfterMs)) return stats.staleAfterMs;
  // Old Hubs do not publish their threshold. Reuse the shared Hub default so
  // re-aggregation cannot stale a candidate sooner than the Hub that supplied
  // it; interval-synced devices can still extend this floor independently.
  return DEFAULT_STALE_AFTER_MS;
}

function replaceProviders(currentProviders, aggregateProviders, providerId, preserveAccounts) {
  const matchesProvider = row => normalizeEnumId(row?.provider) === providerId;
  const replacements = (aggregateProviders || [])
    .filter(matchesProvider);
  if (preserveAccounts && currentProviders.some(matchesProvider)) {
    const byAccount = new Map(replacements.filter(row => row.accountKey).map(row => [row.accountKey, row]));
    return currentProviders.map(row => matchesProvider(row) ? byAccount.get(row.accountKey) ?? row : row);
  }
  const providers = [];
  let inserted = false;
  for (const provider of currentProviders) {
    if (!matchesProvider(provider)) {
      providers.push(provider);
      continue;
    }
    if (!inserted) providers.push(...replacements);
    inserted = true;
  }
  if (!inserted) providers.push(...replacements);
  return providers;
}

function projectAggregateProviders(stats, options, changedProviders) {
  const providers = stats?.limits?.providers;
  if (!Array.isArray(providers)) return stats;
  const visibleProviders = projectProviders(providers, options, changedProviders);
  if (visibleProviders === providers) return stats;
  return { ...stats, limits: { ...stats.limits, providers: visibleProviders } };
}

function projectQuotaSources(stats, options) {
  if (!Array.isArray(stats?.devices)) return projectAggregateProviders(stats, options);

  const changedProviders = new Set();
  const visibleDevices = stats.devices.map(device => projectDeviceForDisplay(device, options, changedProviders));
  const changedAggregates = new Set();
  // Source preferences apply to individual devices first. Expiry also applies
  // to aggregate rows supplied without a matching device observation.
  const projected = projectAggregateProviders(stats, { ...options, localDeviceProvider: false }, changedAggregates);
  for (const id of changedAggregates) {
    if (visibleDevices.some(device => device.limits?.providers?.some(row => row.provider === id))) changedProviders.add(id);
  }
  // A Hub snapshot can still carry an aggregate from the previous source mode.
  if (stats.limits?.providers?.some(provider => hidesLocalAntigravityReading(provider, options))) {
    changedProviders.add('antigravity');
  }
  if (changedProviders.size === 0) return projected;

  const limits = aggregateLimits(
    visibleDevices,
    projectionStaleAfterMs(stats),
    projectionNowMs(stats, options)
  );
  let providers = projected.limits?.providers ?? [];
  for (const providerId of changedProviders) {
    // Legacy Hub aggregates can still reflect an account the local device has switched away from.
    const preserveAccounts = providerId === 'zai' && options.syncActive === true && !Number.isFinite(stats.staleAfterMs);
    providers = replaceProviders(providers, limits.providers, providerId, preserveAccounts);
  }
  return {
    ...projected,
    devices: visibleDevices,
    limits: {
      ...projected.limits,
      updatedAt: limits.updatedAt,
      providers
    }
  };
}

function nextLimitPresentationExpiry(stats) {
  let earliest = Infinity;
  for (const limits of [stats?.limits, ...(stats?.devices || []).map(device => device.limits)]) {
    for (const row of limits?.providers || []) {
      const expiry = providerPolicies[row.provider]?.windowExpiry;
      if (!expiry) continue;
      for (const window of row.windows || []) {
        const time = expiry(window);
        if (Number.isFinite(time)) earliest = Math.min(earliest, time);
      }
    }
  }
  return earliest;
}

function projectLimitStatsForDisplay(stats, options = {}) {
  const projected = projectQuotaSources(stats, { ...options, expiryNowMs: options.expiryNowMs ?? Date.now() });
  return projectLimitPlanLabels(projected, options.accountPresentation);
}

module.exports = {
  hasLocalQuotaEstimate,
  isLocalDeviceProvider,
  nextLimitPresentationExpiry,
  projectLimitProviderForDisplay,
  projectLimitStatsForDisplay
};
