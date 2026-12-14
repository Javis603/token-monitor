// @ts-check
'use strict';

/** @param {any} root @param {() => any} factory */
(function exposeRowPinPreferences(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) /** @type {any} */ (root).TokenMonitorRowPinPreferences = api;
})(typeof window !== 'undefined' ? window : null, function createRowPinPreferencesApi() {
  const MAX_PINNED_ROWS = 10;

  /** @param {any} value @returns {string} */
  function normalizePinKey(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  /** @param {any} rowOrKey @returns {string[]} */
  function rowPinKeys(rowOrKey) {
    if (typeof rowOrKey === 'string') {
      const single = normalizePinKey(rowOrKey);
      return single ? [single] : [];
    }
    if (!rowOrKey || typeof rowOrKey !== 'object') return [];
    const candidates = [
      rowOrKey.pinKey,
      rowOrKey.key,
      ...(Array.isArray(rowOrKey.pinMatchKeys) ? rowOrKey.pinMatchKeys : [])
    ];
    /** @type {string[]} */
    const keys = [];
    for (const candidate of candidates) {
      const normalized = normalizePinKey(candidate);
      if (normalized && !keys.includes(normalized)) keys.push(normalized);
    }
    return keys;
  }

  /** @param {any} value @param {number} [max] @returns {string[]} */
  function normalizePinnedRowKeys(value, max = MAX_PINNED_ROWS) {
    if (!Array.isArray(value)) return [];
    const limit = Number.isFinite(Number(max)) ? Math.max(0, Math.trunc(Number(max))) : MAX_PINNED_ROWS;
    if (limit === 0) return [];
    /** @type {string[]} */
    const out = [];
    const seen = new Set();
    for (const entry of value) {
      const key = normalizePinKey(entry);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(key);
    }
    return out.length > limit ? out.slice(-limit) : out;
  }

  /** @param {any} value @param {any} rowOrKey @param {number} [max] @returns {string[]} */
  function togglePinnedRowKey(value, rowOrKey, max = MAX_PINNED_ROWS) {
    const candidates = rowPinKeys(rowOrKey);
    const primaryKey = candidates[0] || '';
    const current = normalizePinnedRowKeys(value, max);
    if (!primaryKey) return current;
    const candidateSet = new Set(candidates);
    const remaining = current.filter((entry) => !candidateSet.has(entry));
    if (remaining.length < current.length) return remaining;
    const limit = Number.isFinite(Number(max)) ? Math.max(0, Math.trunc(Number(max))) : MAX_PINNED_ROWS;
    if (limit === 0) return [];
    current.push(primaryKey);
    return current.length > limit ? current.slice(-limit) : current;
  }

  /** @param {any} pinnedKeys @param {any} rowOrKey @returns {boolean} */
  function isRowPinned(pinnedKeys, rowOrKey) {
    const candidates = rowPinKeys(rowOrKey);
    if (candidates.length === 0) return false;
    if (pinnedKeys instanceof Set) return candidates.some((key) => pinnedKeys.has(key));
    return Array.isArray(pinnedKeys) && pinnedKeys.some((entry) => candidates.includes(normalizePinKey(entry)));
  }

  /**
   * @template {{ key?: string, pinKey?: string, pinMatchKeys?: string[] }} T
   * @param {T[]} rows
   * @param {any} pinnedKeys
   * @returns {T[]}
   */
  function orderRowsWithPins(rows, pinnedKeys) {
    const list = Array.isArray(rows) ? rows : [];
    const pinnedSet = new Set(
      (pinnedKeys instanceof Set ? Array.from(pinnedKeys) : Array.isArray(pinnedKeys) ? pinnedKeys : [])
        .map(normalizePinKey)
        .filter(Boolean)
    );
    if (pinnedSet.size === 0 || list.length <= 1) return list;
    /** @type {T[]} */
    const pinned = [];
    /** @type {T[]} */
    const unpinned = [];
    for (const row of list) {
      const keys = rowPinKeys(row);
      if (keys.some((key) => pinnedSet.has(key))) pinned.push(row);
      else unpinned.push(row);
    }
    return [...pinned, ...unpinned];
  }

  return {
    MAX_PINNED_ROWS,
    isRowPinned,
    normalizePinnedRowKeys,
    orderRowsWithPins,
    rowPinKeys,
    togglePinnedRowKey
  };
});
