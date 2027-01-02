'use strict';

// Desktop-only registry. These records never enter DeviceRecord or Hub history.
const { normalizeLimitWindow } = require('../../shared/limits/core');
const { createLimitsRuntime } = require('../../shared/limits/runtime');
const { normalizeLimitsRefreshMs } = require('../../shared/limits/collector');
const { windowDetails, normalizeNotes } = require('./quotaDetails');
const { PLUGIN_LIMIT_MODULE_ID: MODULE_ID } = require('../../shared/limits/providers');
const identity = (plugin, module) => `plugin:${plugin}:${module}`;
function desktopProviderPreference(value, builtins) {
  const native = builtins(value), allowed = new Set(native);
  if (value === undefined || value === null) return native.join(',');
  const raw = Array.isArray(value) ? value : String(value).split(',');
  return [...new Set(raw.map(id => String(id).trim().toLowerCase()).filter(id => allowed.has(id) || MODULE_ID.test(id)))].join(',');
}
function normalizeReading(input, provider) {
  if (!input || !['ok', 'notConfigured', 'unauthorized', 'rateLimited', 'unavailable', 'error'].includes(input.status)
    || !Array.isArray(input.windows) || input.windows.length > 16) throw Error('Invalid plugin limits reading');
  const windows = input.windows.map(window => {
    const normalized = normalizeLimitWindow(window);
    // Desktop presentation only; do not extend the shared Hub window shape.
    if (normalized?.metric === 'credits' && ['percent', 'balance'].includes(window.creditsDisplay)) {
      normalized.creditsDisplay = window.creditsDisplay;
      // Native display derives percentage mode from remaining/limit and ignores
      // author-supplied percentages; keep the derived percentages for custom
      // Tray/Bubble percentage sources while history reads creditsDisplay directly.
      normalized.usedPercent = null;
      normalized.remainingPercent = null;
      const { limit, remaining } = normalized;
      if (normalized.showMeter !== false && Number.isFinite(limit) && limit > 0
        && Number.isFinite(remaining) && remaining >= 0 && remaining <= limit) {
        const usedPercent = Math.max(0, Math.min(100, (1 - remaining / limit) * 100));
        normalized.usedPercent = usedPercent;
        normalized.remainingPercent = Number((100 - usedPercent).toFixed(3));
      }
    }
    if (normalized) Object.assign(normalized, windowDetails(window));
    return normalized;
  });
  if (windows.some(window => !window)) throw Error('Invalid plugin limits window');
  const plan = typeof input.plan === 'string' ? input.plan.slice(0, 80) : '';
  const notes = normalizeNotes(input.notes);
  const accountKey = typeof input.accountKey === 'string' ? input.accountKey.trim().slice(0, 120) : '';
  return { provider, status: input.status, windows, ...(accountKey ? { accountKey } : {}), ...(notes === undefined ? {} : { notes }), plan, planLabel: plan, updatedAt: Number.isFinite(Date.parse(input.updatedAt)) ? new Date(input.updatedAt).toISOString() : new Date().toISOString() };
}
function createPluginLimits({ manager, getSettings, changed, cancelModule = () => {}, credentialRevision = () => null, credentialState = () => null, onReading = () => {} }) {
  let runtime = null, disposed = false;
  let byId = new Map(), retained = [];
  const demands = new Map();
  function catalog() {
    return manager.list().plugins.filter(plugin => plugin.status === 'active').flatMap(plugin => (plugin.limits || []).map(module => ({
      ...module, presentation: { ...plugin.presentation, ...module.presentation }, identityIcon: plugin.identityIcon, id: identity(plugin.id, module.id), moduleId: module.id, pluginId: plugin.id, label: module.name,
      settingsLabel: module.name, revision: plugin.revision, sampling: runtime !== null && byId.has(identity(plugin.id, module.id)),
      ...(module.credentials ? { credentialState: credentialState(plugin.id, module.id, module.credentials) } : {})
    })));
  }
  function reconcile() {
    if (disposed) return;
    const settings = getSettings(), modules = catalog();
    const enabled = modules.filter(module => settings.limitsEnabled !== false && String(settings.limitProviders || '').split(',').includes(module.id));
    const current = runtime?.getSnapshot().providers || retained;
    retained = current.filter(row => enabled.some(module => module.id === row.provider
      && (!byId.has(module.id) || byId.get(module.id).revision === module.revision)));
    const selected = demands.size > 0 ? enabled : [];
    // Temporary row-refresh leases create the sampler without a native demand
    // owner. Do not start its interval/startup sweep for every selected module:
    // the caller then refreshes only the requested provider.
    const nativeDemand = [...demands.keys()].some(owner => !String(owner).startsWith('manual.row-refresh:'));
    const previous = byId;
    byId = new Map(enabled.map(module => [module.id, module]));
    if (!selected.length) { runtime?.stop(); runtime = null; return; }
    const options = { limitsEnabled: true, limitProviders: selected.map(module => module.id), limitsRefreshMs: settings.limitsRefreshMs, limitsRefreshMode: settings.limitsRefreshMode };
    if (runtime) {
      const revisions = selected.filter(module => previous.has(module.id) && previous.get(module.id).revision !== module.revision);
      for (const module of revisions) runtime.clear({ provider: module.id }, 'plugin revision changed');
      runtime.reconfigure(options);
      if (nativeDemand) runtime.start();
      for (const module of revisions) void runtime.refresh({ provider: module.id }, 'settings-change');
      return;
    }
    runtime = createLimitsRuntime({ ...options, previousLimits: { providers: retained } }, {
      autoStart: false,
      parseProviders: value => (Array.isArray(value) ? value : String(value || '').split(',')).filter(id => byId.has(id)),
      normalizeProvider: value => {
        if (!byId.has(value?.provider)) return null;
        try { return normalizeReading(value, value.provider); } catch { return null; }
      },
      normalizeSummary: value => ({ ...value, providers: value.providers || [] }),
      providerPhysicalBoundMs: () => 30000,
      probeProvider: async (id, _options, { signal }) => {
        const module = byId.get(id);
        if (signal.aborted) return [];
        const savedRevision = module.credentials ? credentialRevision(module.pluginId, module.moduleId, module.credentials) : null;
        const cancel = () => cancelModule(module.pluginId, module.moduleId);
        signal.addEventListener('abort', cancel, { once: true });
        try {
          const value = await manager.call(module.pluginId, 'limits.collect', { moduleId: module.moduleId });
          if (signal.aborted) return [];
          const reading = normalizeReading(value, id);
          onReading(module.pluginId, module.moduleId, module.credentials, savedRevision, reading);
          return [reading];
        } finally { signal.removeEventListener('abort', cancel); }
      }
    });
    runtime.subscribe(changed);
    if (nativeDemand) runtime.start();
  }
  return { catalog, records: () => runtime?.getSnapshot().providers || retained, reconcile,
    demand(value, owner = 'main.limits') {
      if (demands.has(owner) === (value === true)) return;
      if (value === true) demands.set(owner, true); else demands.delete(owner);
      reconcile();
      changed();
    },
    invalidateCredentials(pluginId, moduleId) {
      const modules = catalog().filter(module => module.pluginId === pluginId && module.credentials
        && (moduleId === undefined || module.moduleId === moduleId));
      for (const module of modules) runtime?.clear({ provider: module.id }, 'credentials changed');
      const ids = new Set(modules.map(module => module.id));
      retained = retained.filter(row => !ids.has(row.provider));
      changed();
    },
    refresh(id, reason = 'credential-change') {
      if (!runtime) return Promise.resolve({ superseded: true, reason: 'disabled' });
      return runtime.refresh(id ? { provider: id } : {}, reason);
    },
    refreshMs() {
      return runtime?.getSnapshot().refreshMs || normalizeLimitsRefreshMs(getSettings().limitsRefreshMs);
    },
    diagnostics() {
      return runtime?.getDiagnostics?.() || { enabled: false, active: false, queued: 0, providers: [] };
    },
    dispose() { disposed = true; runtime?.stop(); runtime = null; retained = []; } };
}
module.exports = { MODULE_ID, identity, desktopProviderPreference, normalizeReading, createPluginLimits };
