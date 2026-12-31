'use strict';

// Per-provider "visible usage items": which rows of a provider's limits card
// the user has hidden.
//
// The rows themselves are not listed here. The card renderer
// (renderer/limits/windowsView.js) tags every row it draws with the item id
// below, and the settings checklist is read off an unfiltered render, so the
// list can never name a row the card does not draw or miss one it does. This
// module only owns the identity of a row and the stored selection.
//
// `settings.limitProviderHiddenItems` stores the hidden half —
// `{ providerId: [itemId, ...] }` — so a row that appears later is shown by
// default instead of silently missing on upgraded installs.
//
// Pure data and pure functions, no DOM and no Node built-ins: the renderers
// load it as a plain <script>, the main process requires it to normalize the
// setting, and node:test can require it.
(function exposeLimitUsageItems(root, factory) {
  const node = typeof module === 'object' && module.exports;
  const api = factory(
    node ? require('./providers') : root?.TokenMonitorLimitProviders,
    node ? require('./windowLabels') : root?.TokenMonitorLimitWindowLabels
  );
  if (node) module.exports = api;
  if (root) root.TokenMonitorLimitUsageItems = api;
})(typeof window !== 'undefined' ? window : globalThis, function createLimitUsageItemsApi(limitProviders, windowLabels) {
  // Rows that keep one identity whichever way the payload carries them: the
  // money balance ('credits' — a credits window, a provider-level balance, or
  // Cline's credits row with its spend folded in), the spend line ('spend' — a
  // spend window or the note built from balance spend fields) and the
  // reset-credit line ('resets'). Every other row is keyed by its window.
  const USAGE_ITEM_IDS = Object.freeze(['credits', 'spend', 'resets']);
  const USAGE_ITEM_ID_SET = new Set(USAGE_ITEM_IDS);
  // Their names on the settings checklist, in the card's own fixed English so
  // the list reads like the rows it controls.
  const USAGE_ITEM_LABELS = Object.freeze({ credits: 'Balance', spend: 'Spend', resets: 'Resets' });
  const MAX_HIDDEN_ITEMS = 64;
  // Vercel has two independent USD balances. Older settings hid both as
  // "credits", so expand that selection before either toggle can be edited.
  const vercelWallets = new Map([
    ['vercel-token-pass', 'Token Pass'],
    ['vercel-gateway-balance', 'Gateway Credits']
  ].map(([limitId, label]) => [limitWindowKey({ kind: 'billing', metric: 'credits', limitId }), label]));

  function normalizedId(value) {
    return String(value || '').trim().toLowerCase();
  }

  function legacyLimitWindowKey(window) {
    if (!window || typeof window !== 'object' || !window.kind) return '';
    return JSON.stringify([
      String(window.kind), String(window.label || ''),
      String(window.metric || ''), window.additional === true
    ]);
  }

  // Backend ids survive display-name changes. Cadence separates primary and
  // secondary windows belonging to the same metered feature.
  function limitWindowKey(window) {
    const legacy = legacyLimitWindowKey(window);
    if (!legacy) return '';
    const limitId = String(window.limitId || '').trim();
    if (!limitId) return legacy;
    const minutes = Number(window.windowMinutes);
    return JSON.stringify([
      'id', limitId, String(window.kind), String(window.metric || ''),
      window.additional === true,
      Number.isFinite(minutes) && minutes > 0 ? minutes : null
    ]);
  }

  function limitWindowKeys(window) {
    return [...new Set([limitWindowKey(window), legacyLimitWindowKey(window)])].filter(Boolean);
  }

  function parseWindowKey(value) {
    if (typeof value !== 'string' || value.length > 400) return null;
    try {
      const parts = JSON.parse(value);
      if (!Array.isArray(parts)) return null;
      if (parts.length === 6 && parts[0] === 'id') {
        const [, limitId, kind, metric, additional, windowMinutes] = parts;
        if (typeof limitId !== 'string' || !limitId.trim() || typeof kind !== 'string' || !kind
          || typeof metric !== 'string' || typeof additional !== 'boolean'
          || !(windowMinutes === null || (typeof windowMinutes === 'number' && windowMinutes > 0))) return null;
        return { limitId, kind, metric, additional, windowMinutes };
      }
      if (parts.length !== 4) return null;
      const [kind, label, metric, additional] = parts;
      if (typeof kind !== 'string' || !kind || typeof label !== 'string'
        || typeof metric !== 'string' || typeof additional !== 'boolean') return null;
      return { kind, label, metric, additional };
    } catch (_) { return null; }
  }

  // A stored key in canonical form, or '' when `limitWindowKey` could not have
  // produced it.
  function normalizeWindowKey(value) {
    const window = parseWindowKey(value);
    return window ? limitWindowKey(window) : '';
  }

  // A quota-history window key: the same identity the history card shows. Money
  // windows carry their currency beside the window key, so that pair is admitted
  // too. The stored value is always the canonical serialization, never the
  // caller's spelling, so a hand-edited file cannot make two equal keys differ.
  function normalizeHistoryWindowKey(value) {
    const key = typeof value === 'string' ? value.trim() : '';
    if (!key || key.length > 400) return '';
    const window = normalizeWindowKey(key);
    if (window) return window;
    try {
      const parts = JSON.parse(key);
      if (!Array.isArray(parts) || parts.length !== 2) return '';
      const [windowKey, rawCurrency] = parts;
      const currency = typeof rawCurrency === 'string' ? rawCurrency.trim() : '';
      if (!currency || currency.length > 16) return '';
      const inner = normalizeWindowKey(windowKey);
      return inner ? JSON.stringify([inner, currency]) : '';
    } catch (_) { return ''; }
  }

  // The item a window's row belongs to. `providerId` covers the rows the card
  // draws from a window under another item: Cline folds its spend into the
  // credits row, and older hubs send Claude's spend window and OpenRouter's
  // balance window without a metric. TrustedRouter's card is OpenRouter's.
  function limitUsageItemId(window, providerId = '') {
    const provider = normalizedId(providerId);
    const metric = normalizedId(window?.metric);
    if (provider === 'cline' && metric === 'spend') return 'credits';
    if (provider === 'claude' && !metric && window?.kind === 'billing' && window?.label === 'Usage credits') {
      return 'spend';
    }
    if ((provider === 'openrouter' || provider === 'trustedrouter') && !metric && window?.label === 'Credits') {
      return 'credits';
    }
    if (provider === 'vercel' && metric === 'credits') return limitWindowKey(window);
    if (metric === 'credits' || metric === 'spend') return metric;
    return limitWindowKey(window);
  }

  function normalizeUsageItemId(value) {
    const id = typeof value === 'string' ? value.trim() : '';
    return USAGE_ITEM_ID_SET.has(id) ? id : normalizeWindowKey(id);
  }

  // What an item is called when its row gives no name, or while nothing in
  // the payload draws it, so it can still be listed and shown again. Window
  // keys name themselves from their kind.
  function usageItemFallbackLabel(providerId, itemId) {
    if (normalizedId(providerId) === 'vercel' && vercelWallets.has(itemId)) return vercelWallets.get(itemId);
    if (USAGE_ITEM_ID_SET.has(itemId)) return USAGE_ITEM_LABELS[itemId];
    const window = parseWindowKey(itemId);
    if (!window) return '';
    const label = windowLabels?.limitWindowLabel(normalizedId(providerId), window) || String(window.kind);
    // An additional pool's key keeps its backend id but not its name, and its
    // period alone would read like the provider's main window.
    return window.additional && window.limitId ? `${window.limitId} · ${label}` : label;
  }

  function hiddenItemList(raw, provider) {
    if (!Array.isArray(raw)) return [];
    const ids = raw.map(normalizeUsageItemId).filter(Boolean);
    const items = provider === 'vercel' ? ids.flatMap(id => id === 'credits' ? [...vercelWallets.keys()] : id) : ids;
    return [...new Set(items)].slice(0, MAX_HIDDEN_ITEMS);
  }

  // The whole setting. Unknown providers, malformed ids and empty selections
  // are dropped, so a provider with nothing hidden has no entry at all.
  function normalizeLimitProviderHiddenItems(value) {
    const result = {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
    const providerIds = new Set((limitProviders?.LIMIT_PROVIDER_IDS || []).map(normalizedId));
    for (const [key, raw] of Object.entries(value)) {
      const provider = normalizedId(key);
      if (!providerIds.has(provider) && !limitProviders.isPluginLimitModuleId(provider)) continue;
      const items = hiddenItemList(raw, provider);
      if (items.length) result[provider] = items;
    }
    return result;
  }

  function hiddenUsageItemSet(value, providerId) {
    const provider = normalizedId(providerId);
    const raw = value && typeof value === 'object' && !Array.isArray(value)
      ? value[provider]
      : null;
    return new Set(hiddenItemList(raw, provider));
  }

  // The next setting value with one item shown or hidden.
  function setUsageItemHidden(value, providerId, itemId, hidden) {
    const provider = normalizedId(providerId);
    const items = hiddenUsageItemSet(value, provider);
    if (hidden) items.add(itemId);
    else items.delete(itemId);
    return normalizeLimitProviderHiddenItems({ ...(value || {}), [provider]: [...items] });
  }

  function restoreUsageItemDefaults(value, providerId) {
    return normalizeLimitProviderHiddenItems({ ...(value || {}), [normalizedId(providerId)]: [] });
  }

  // The quota-history card remembers the window the user last read, per
  // provider, so reopening it on another account does not fall back to Weekly.
  // Unknown providers and keys are dropped for the same reason the hidden-item
  // list drops them: a stored key is a preference, never data the card reads.
  function normalizeLimitsHistoryWindows(value) {
    const result = {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
    const providerIds = new Set((limitProviders?.LIMIT_PROVIDER_IDS || []).map(normalizedId));
    for (const [key, raw] of Object.entries(value)) {
      const provider = normalizedId(key);
      if (!providerIds.has(provider) && !limitProviders.isPluginLimitModuleId(provider)) continue;
      const window = normalizeHistoryWindowKey(raw);
      if (window) result[provider] = window;
    }
    return result;
  }

  // The remembered window for one provider, or '' when it has none.
  function limitsHistoryWindow(value, providerId) {
    const raw = value && typeof value === 'object' && !Array.isArray(value) ? value[normalizedId(providerId)] : null;
    return normalizeHistoryWindowKey(raw);
  }

  // The next setting value with one provider's remembered window replaced, or
  // removed when no usable key remains.
  function setLimitsHistoryWindow(value, providerId, windowKey) {
    const provider = normalizedId(providerId);
    const next = { ...(value || {}) };
    const window = normalizeHistoryWindowKey(windowKey);
    if (window) next[provider] = window;
    else delete next[provider];
    return normalizeLimitsHistoryWindows(next);
  }

  // For surfaces that list a provider's windows rather than its card rows (the
  // Home module, the dock's pinned-window picker).
  function isLimitWindowHidden(value, providerId, window) {
    const hidden = hiddenUsageItemSet(value, providerId);
    return hidden.size > 0 && hidden.has(limitUsageItemId(window, providerId));
  }

  return {
    USAGE_ITEM_IDS,
    hiddenUsageItemSet,
    isLimitWindowHidden,
    legacyLimitWindowKey,
    limitUsageItemId,
    limitWindowKey,
    limitWindowKeys,
    limitsHistoryWindow,
    normalizeHistoryWindowKey,
    normalizeLimitProviderHiddenItems,
    normalizeLimitsHistoryWindows,
    normalizeWindowKey,
    restoreUsageItemDefaults,
    setLimitsHistoryWindow,
    setUsageItemHidden,
    usageItemFallbackLabel
  };
});
