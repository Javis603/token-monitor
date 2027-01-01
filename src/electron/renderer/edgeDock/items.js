'use strict';

// What the edge dock shows, as a persisted list. Shared by the main process
// (settings normalization, cell projection) and the settings composer, so the
// stored shape is validated by the same code that reads it.
//
// `edgeDockItems` is either null — the automatic default, which follows the
// connected limit providers — or an ordered list the user composed:
//   { type: 'limit', provider, hiddenAccounts: [accountKey], showUsage,
//     accountMode: 'active' | 'lowest' | 'specific', accountKey?,
//     windowKey: '' | limitWindowKey(window) | antigravityGroupKey(window) }
//   { type: 'stat', metric }   metric: a usage period, 'liveRate', 'sessions',
//                              'cacheHit', or a system metric
//                              (sessions and sysFleet carry display options)
//   { type: 'plugin', ref }    a plugin view (`<pluginId>/<viewId>`); kept when
//                              the plugin is missing so reinstalling restores it
(function exposeEdgeDockItems(root, factory) {
  const node = typeof module === 'object' && module.exports;
  const api = factory(
    node ? require('../../../shared/limits/providers') : root?.TokenMonitorLimitProviders,
    node ? require('../../../shared/limits/usageItems') : root?.TokenMonitorLimitUsageItems,
    node ? require('../../../shared/plugins/placements') : root?.TokenMonitorPluginPlacements,
    node ? require('../providers/antigravity/presentation') : root?.TokenMonitorProviderPresentationPolicies?.antigravity
  );
  if (node) module.exports = api;
  if (root) root.TokenMonitorEdgeDockItems = api;
})(typeof window !== 'undefined' ? window : null, function createEdgeDockItems(limitProviders, usageItems, pluginPlacements, antigravity) {
  // Usage readouts follow the widget's own period choices; each shows tokens
  // with its cost beneath, so tokens and cost are no longer separate items.
  const USAGE_PERIODS = Object.freeze(['today', 'yesterday', 'week', 'last7', 'last30', 'month', 'allTime']);
  // Fixed ranges need a calendar-validated snapshot before display.
  const DERIVED_PERIODS = Object.freeze(['yesterday', 'week', 'last7', 'last30']);
  // 'sessions' is a readout too, but of the tracked clients' own sessions rather
  // than of a usage period: it is the one item that lists work every client can
  // answer for, including the clients that have no limits provider at all.
  const SESSIONS_METRIC = 'sessions';
  const STAT_METRICS = Object.freeze([...USAGE_PERIODS, 'liveRate', SESSIONS_METRIC, 'cacheHit',
    'sysCpu', 'sysRam', 'sysGpu', 'sysNet', 'sysDisk', 'sysStorage', 'sysFleet']);
  const STAT_METRIC_SET = new Set(STAT_METRICS);
  // Earlier development builds split tokens and cost into separate metrics.
  const LEGACY_METRICS = Object.freeze({
    todayTokens: 'today',
    todayCost: 'today',
    monthTokens: 'month',
    monthCost: 'month'
  });
  // The resting column stays short: three covers the common Claude/Codex/Cursor
  // setup, and a fourth row pushed the rail tall enough to feel like a wall.
  const DEFAULT_LIMIT_COUNT = 3;
  const MAX_ITEMS = 24;
  const MAX_HIDDEN_ACCOUNTS = 32;
  const PROVIDER_IDS = new Set(limitProviders?.LIMIT_PROVIDER_IDS || []);

  // Providers whose CLI login on this device is one of the tracked accounts.
  const hasLocalLogin = (provider) => provider === 'codex' || provider === 'antigravity';

  function normalizedId(value) {
    return String(value || '').trim().toLowerCase();
  }

  // A pinned window and a hidden usage item name a row the same way.
  const { limitWindowKey, limitWindowKeys, normalizeWindowKey } = usageItems;

  function antigravityGroupKey(window) {
    const label = antigravity.antigravityQuotaWindow(window)?.groupLabel;
    return label ? JSON.stringify(['group', label]) : '';
  }

  function antigravityGroupLabel(key) {
    if (typeof key !== 'string' || key.length > 400 || !key.startsWith('["group",')) return '';
    try {
      const parts = JSON.parse(key);
      return parts.length === 2 && typeof parts[1] === 'string' ? parts[1].trim() : '';
    } catch (_) {
      return '';
    }
  }

  function selectableLimitWindows(provider, options = {}) {
    return (provider?.windows || []).filter((window) => (
      window && window.showMeter !== false
      && !(provider.provider === 'codex' && window.additional === true
        && options.showCodexAdditionalLimits === false)
    ));
  }

  function selectedLimitWindow(provider, key, options = {}) {
    const candidates = selectableLimitWindows(provider, options)
      .filter((window) => limitWindowKeys(window).includes(key));
    // Old label-based pins can migrate only when their identity is unambiguous.
    return candidates.length === 1 ? candidates[0] : null;
  }

  function itemId(item) {
    if (item?.type === 'limit') return `limit:${item.provider}`;
    if (item?.type === 'stat') return `stat:${item.metric}`;
    if (item?.type === 'plugin') return `plugin:${item.ref}`;
    return '';
  }

// What a sessions item can put on the rail cell's third line. `clients` draws the
// tools with work in flight; `rate` draws the live token rate instead. It is the
// item's own choice rather than a global one: a second sessions item may want the
// other reading, exactly as each limit item carries its own account mode.
const SESSION_CELL_DETAILS = Object.freeze(['clients', 'rate']);

  function normalizeFleetLayout(value) {
    return value === 'compact' ? 'compact' : 'detailed';
  }

  function normalizeItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (raw.type === 'plugin') {
      const ref = String(raw.ref || '').trim().toLowerCase();
      return pluginPlacements?.isRef(ref) ? { type: 'plugin', ref } : null;
    }
    if (raw.type === 'limit') {
      const provider = normalizedId(raw.provider);
      if (!provider || (PROVIDER_IDS.size && !PROVIDER_IDS.has(provider) && !limitProviders.isPluginLimitModuleId(provider))) return null;
      const groupLabel = provider === 'antigravity' ? antigravityGroupLabel(raw.windowKey) : '';
      const hiddenAccounts = Array.isArray(raw.hiddenAccounts)
        ? [...new Set(raw.hiddenAccounts.map((key) => String(key || '').trim()).filter((key) => key && key.length <= 200))]
          .slice(0, MAX_HIDDEN_ACCOUNTS)
        : [];
      return {
        type: 'limit',
        provider,
        hiddenAccounts,
        showUsage: raw.showUsage !== false,
        showSessions: raw.showSessions !== false,
        windowKey: groupLabel ? JSON.stringify(['group', groupLabel]) : normalizeWindowKey(raw.windowKey),
        // A provider with a local login follows that account unless the user
        // explicitly asks for the tightest visible account.
        accountMode: provider === 'thirdparty' && raw.accountMode === 'specific'
          ? 'specific'
          : hasLocalLogin(provider) && raw.accountMode !== 'lowest' ? 'active' : 'lowest',
        ...(provider === 'thirdparty' ? { accountKey: typeof raw.accountKey === 'string'
          ? raw.accountKey.trim().slice(0, 200) : '' } : {})
      };
    }
    if (raw.type === 'stat') {
      const rawMetric = String(raw.metric || '');
      const metric = LEGACY_METRICS[rawMetric] || rawMetric;
      if (!STAT_METRIC_SET.has(metric)) return null;
      if (metric === SESSIONS_METRIC) {
        // A plain item omits both: `runningOnly: false` keeps the timeline and
        // `groupBy: 'none'` keeps it in one list, which is what the item did
        // before either choice existed, so an older stored item loads unchanged.
        return {
          type: 'stat',
          metric,
          runningOnly: raw.runningOnly === true,
          groupBy: raw.groupBy === 'client' ? 'client' : 'none',
          cellDetail: raw.cellDetail === 'rate' ? 'rate' : 'clients'
        };
      }
      if (metric === 'sysFleet') return { type: 'stat', metric, fleetLayout: normalizeFleetLayout(raw.fleetLayout) };
      return { type: 'stat', metric };
    }
    return null;
  }

  // null stays null (automatic); anything else becomes a clean, de-duplicated
  // list. An empty list is a valid explicit choice and is kept as such.
  function normalizeEdgeDockItems(value) {
    if (value === null || value === undefined || value === '') return null;
    if (!Array.isArray(value)) return null;
    const seen = new Set();
    const items = [];
    for (const raw of value) {
      const item = normalizeItem(raw);
      const id = itemId(item);
      if (!item || seen.has(id)) continue;
      seen.add(id);
      items.push(item);
      if (items.length >= MAX_ITEMS) break;
    }
    return items;
  }

  function defaultEdgeDockItems(providerIds = []) {
    return providerIds.slice(0, DEFAULT_LIMIT_COUNT).map((provider) => ({
      type: 'limit',
      provider,
      hiddenAccounts: [],
      showUsage: true,
      showSessions: true,
      windowKey: '',
      accountMode: hasLocalLogin(provider) ? 'active' : 'lowest'
    }));
  }

  // Applies a drag order to the list. The shared drag sort hands ids back
  // lower-cased (it was written for provider ids) while usage metrics are
  // camelCase (`stat:liveRate`), so ids match case-insensitively; anything the
  // order does not name keeps its place at the end instead of being dropped.
  function reorderEdgeDockItems(items, order) {
    const list = Array.isArray(items) ? items : [];
    const byId = new Map(list.map((item) => [itemId(item).toLowerCase(), item]));
    const ordered = [];
    for (const id of Array.isArray(order) ? order : []) {
      const item = byId.get(String(id).toLowerCase());
      if (item && !ordered.includes(item)) ordered.push(item);
    }
    for (const item of list) if (!ordered.includes(item)) ordered.push(item);
    return ordered;
  }

  return {
    MAX_ITEMS,
    DEFAULT_LIMIT_COUNT,
    DERIVED_PERIODS,
    SESSIONS_METRIC,
    SESSION_CELL_DETAILS,
    STAT_METRICS,
    USAGE_PERIODS,
    defaultEdgeDockItems,
    hasLocalLogin,
    itemId,
    limitWindowKey,
    limitWindowKeys,
    antigravityGroupKey,
    antigravityGroupLabel,
    selectableLimitWindows,
    selectedLimitWindow,
    normalizeEdgeDockItems,
    normalizeFleetLayout,
    reorderEdgeDockItems
  };
});
