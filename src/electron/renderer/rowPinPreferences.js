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

  /** @param {any} value @returns {string} */
  function trimmedText(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  /**
   * Collect known native and standalone session aliases per T3 thread within the current period and native sessions.
   * @param {{ sessions?: Record<string, any> } | null | undefined} period
   * @param {{ nativeSessions?: Record<string, any>, _t3Aliases?: Map<string, Set<string>> }} [options]
   * @returns {Map<string, Set<string>>}
   */
  function t3AliasesByThread(period, options = {}) {
    if (options._t3Aliases) return options._t3Aliases;
    /** @type {Map<string, Set<string>>} */
    const aliases = new Map();
    /** @param {Record<string, any> | null | undefined} map */
    const record = (map) => {
      if (!map || typeof map !== 'object') return;
      for (const [key, session] of Object.entries(map)) {
        const t3ThreadId = trimmedText(session?.t3ThreadId);
        if (!t3ThreadId) continue;
        const threadKey = `t3:${t3ThreadId}`;
        let set = aliases.get(threadKey);
        if (!set) {
          set = new Set();
          aliases.set(threadKey, set);
        }
        const client = trimmedText(session?.client) || key.split(':')[0];
        const nativeId = trimmedText(session?.nativeSessionId);
        if (client === 'codex' && nativeId) set.add(`session-group:subagents:codex:${nativeId}`);
        set.add(`session:${key}`);
      }
    };
    record(period?.sessions);
    record(options.nativeSessions);
    return aliases;
  }

  /**
   * Build stable pin identity fields for standalone sessions backed by T3 or Codex native conversations.
   * @param {string} rowKey
   * @param {string} client
   * @param {string} t3ThreadId
   * @param {string} nativeSessionId
   * @param {Map<string, Set<string>> | null | undefined} [t3Aliases]
   * @returns {{ pinKey: string, pinMatchKeys: string[] } | null}
   */
  function conversationPinFields(rowKey, client, t3ThreadId, nativeSessionId, t3Aliases) {
    const t3Key = t3ThreadId ? `session-group:subagents:t3:${t3ThreadId}` : '';
    const nativeKey = client === 'codex' && nativeSessionId ? `session-group:subagents:codex:${nativeSessionId}` : '';
    const pinKey = t3Key || nativeKey;
    if (!pinKey) return null;
    const knownAliases = t3ThreadId ? t3Aliases?.get(`t3:${t3ThreadId}`) : null;
    const pinMatchKeys = Array.from(new Set([pinKey, nativeKey, ...(knownAliases || []), rowKey].filter(Boolean)));
    return { pinKey, pinMatchKeys };
  }

  /**
   * Build stable pin identity fields for subagent/continuation conversation groups.
   * @param {{ groupKey: string, conversationId: string, main: Array<{ key?: string, client?: string, nativeSessionId?: string, t3ThreadId?: string, pinMatchKeys?: string[] }>, splitIdentity?: boolean }} params
   * @returns {{ pinKey: string, pinMatchKeys: string[] }}
   */
  function subagentGroupPinFields({ groupKey, conversationId, main, splitIdentity = false }) {
    const mainKeys = Array.from(new Set(main.map((row) => normalizePinKey(row?.key)).filter(Boolean)));
    const conversationPinKey = !splitIdentity && conversationId && conversationId !== mainKeys[0]
      ? `session-group:subagents:${conversationId.replace(/^session:/, '')}`
      : '';
    const aliasConversationKeys = !splitIdentity
      ? main.flatMap((row) => [
        row?.t3ThreadId ? `session-group:subagents:t3:${row.t3ThreadId}` : '',
        row?.client === 'codex' && row?.nativeSessionId ? `session-group:subagents:codex:${row.nativeSessionId}` : '',
        ...(Array.isArray(row?.pinMatchKeys) ? row.pinMatchKeys : [])
      ])
      : [];
    const pinKey = mainKeys.length > 1 || conversationPinKey ? (conversationPinKey || groupKey) : (mainKeys[0] || groupKey);
    const pinMatchKeys = Array.from(new Set([pinKey, groupKey, ...aliasConversationKeys, ...mainKeys].filter(Boolean)));
    return { pinKey, pinMatchKeys };
  }

  /**
   * Upgrade saved native or standalone pin keys to canonical group/conversation keys seen on rendered rows or fallback sessions.
   * @param {any} value
   * @param {Array<{ key?: string, pinKey?: string, pinMatchKeys?: string[] }>} rows
   * @param {number} [max]
   * @param {Record<string, any> | null | undefined} [extraSessions]
   * @returns {{ next: string[], changed: boolean }}
   */
  function migratePinnedRowKeys(value, rows, max = MAX_PINNED_ROWS, extraSessions = undefined) {
    const current = normalizePinnedRowKeys(value, max);
    const list = Array.isArray(rows) ? rows : [];
    if (current.length === 0 || (list.length === 0 && !extraSessions)) return { next: current, changed: false };
    /** @type {Map<string, string> | null} */
    let fallbackMap = null;
    const ensureFallbackMap = () => {
      if (fallbackMap !== null) return fallbackMap;
      fallbackMap = new Map();
      if (!extraSessions || typeof extraSessions !== 'object') return fallbackMap;
      for (const [key, session] of Object.entries(extraSessions)) {
        const t3ThreadId = trimmedText(session?.t3ThreadId);
        if (!t3ThreadId) continue;
        const canonical = `session-group:subagents:t3:${t3ThreadId}`;
        const client = trimmedText(session?.client) || key.split(':')[0];
        const nativeId = trimmedText(session?.nativeSessionId);
        if (client === 'codex' && nativeId) fallbackMap.set(`session-group:subagents:codex:${nativeId}`, canonical);
        fallbackMap.set(`session:${key}`, canonical);
      }
      return fallbackMap;
    };
    /** @type {string[]} */
    const migrated = [];
    let changed = false;
    for (const saved of current) {
      const match = list.find((row) => row?.pinKey && isRowPinned([saved], row));
      const canonical = normalizePinKey(match ? match.pinKey : (ensureFallbackMap().get(saved) || saved));
      if (canonical !== saved) changed = true;
      if (canonical && !migrated.includes(canonical)) migrated.push(canonical);
    }
    const next = normalizePinnedRowKeys(migrated, max);
    if (!changed && next.length === current.length && next.every((entry, index) => entry === current[index])) {
      return { next: current, changed: false };
    }
    return { next, changed: true };
  }

  return {
    MAX_PINNED_ROWS,
    conversationPinFields,
    isRowPinned,
    migratePinnedRowKeys,
    normalizePinnedRowKeys,
    orderRowsWithPins,
    rowPinKeys,
    subagentGroupPinFields,
    t3AliasesByThread,
    togglePinnedRowKey
  };
});
