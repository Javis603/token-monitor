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

  /** @param {any} value @param {any} key @param {number} [max] @returns {string[]} */
  function togglePinnedRowKey(value, key, max = MAX_PINNED_ROWS) {
    const normalizedKey = normalizePinKey(key);
    const current = normalizePinnedRowKeys(value, max);
    if (!normalizedKey) return current;
    const index = current.indexOf(normalizedKey);
    if (index >= 0) {
      current.splice(index, 1);
      return current;
    }
    const limit = Number.isFinite(Number(max)) ? Math.max(0, Math.trunc(Number(max))) : MAX_PINNED_ROWS;
    if (limit === 0) return [];
    current.push(normalizedKey);
    return current.length > limit ? current.slice(-limit) : current;
  }

  /** @param {any} pinnedKeys @param {any} key @returns {boolean} */
  function isRowPinned(pinnedKeys, key) {
    const normalizedKey = normalizePinKey(key);
    if (!normalizedKey) return false;
    if (pinnedKeys instanceof Set) return pinnedKeys.has(normalizedKey);
    return Array.isArray(pinnedKeys) && pinnedKeys.some((entry) => normalizePinKey(entry) === normalizedKey);
  }

  /**
   * @template {{ key?: string }} T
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
      const key = normalizePinKey(row?.key);
      if (key && pinnedSet.has(key)) pinned.push(row);
      else unpinned.push(row);
    }
    return [...pinned, ...unpinned];
  }

  return {
    MAX_PINNED_ROWS,
    isRowPinned,
    normalizePinnedRowKeys,
    orderRowsWithPins,
    togglePinnedRowKey
  };
});
