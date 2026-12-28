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
   * @returns {{ pinKey: string, pinMatchKeys: string[] } | null}
   */
  function conversationPinFields(rowKey, client, t3ThreadId, nativeSessionId) {
    const t3Key = t3ThreadId ? `session-group:subagents:t3:${t3ThreadId}` : '';
    const nativeKey = client === 'codex' && nativeSessionId ? `session-group:subagents:codex:${nativeSessionId}` : '';
    if (!t3Key && !nativeKey) return null;
    // A single standalone T3 rollout may split under conflicting parents in another period,
    // so persist the clicked rollout identity while keeping only this row's own shared aliases.
    const pinKey = t3Key ? rowKey : nativeKey;
    const pinMatchKeys = Array.from(new Set([pinKey, t3Key, nativeKey, rowKey].filter(Boolean)));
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
    const promoteSharedT3 = !conversationId.startsWith('t3:') || mainKeys.length > 1;
    const pinKey = splitIdentity
      ? (mainKeys[0] || groupKey)
      : (mainKeys.length > 1 || (conversationPinKey && promoteSharedT3) ? (conversationPinKey || groupKey) : (mainKeys[0] || groupKey));
    const pinMatchKeys = Array.from(new Set([pinKey, conversationPinKey, groupKey, ...aliasConversationKeys, ...mainKeys].filter(Boolean)));
    return { pinKey, pinMatchKeys };
  }

  /** @param {string} key @returns {boolean} */
  function isRolloutPinKey(key) {
    return typeof key === 'string' && key.startsWith('session:');
  }

  /** @param {string} key @returns {boolean} */
  function isPersistentNativePinKey(key) {
    return typeof key === 'string' && (key.startsWith('session:') || key.startsWith('session-group:subagents:codex:'));
  }

  /**
   * Resolve canonical alias candidate across primary and reference rows when every match accepts it.
   * @param {string} saved
   * @param {Array<{ key?: string, pinKey?: string, pinMatchKeys?: string[] }>} list
   * @param {Array<{ key?: string, pinKey?: string, pinMatchKeys?: string[] }>} extra
   * @returns {string}
   */
  function resolveCanonicalAlias(saved, list, extra) {
    const primaryMatches = list.filter((row) => row?.pinKey && isRowPinned([saved], row));
    const extraMatches = extra.filter((row) => row?.pinKey && isRowPinned([saved], row));
    const allMatches = [...primaryMatches, ...extraMatches];
    const matchKeys = allMatches.map((row) => row.pinKey);
    const candidates = [...matchKeys.filter((key) => key && !isRolloutPinKey(key)), ...matchKeys, saved]
      .map(normalizePinKey)
      .filter((candidate) => Boolean(candidate) && (candidate === saved || !isRolloutPinKey(candidate)));
    return candidates.find((candidate) => (
      allMatches.length === 0 || allMatches.every((row) => isRowPinned([candidate], row))
    )) || saved;
  }

  /**
   * Upgrade saved native conversation keys to canonical group/conversation keys seen on rendered rows.
   * Rollout keys (`session:...`) remain preserved in persisted settings so later split periods restore pins cleanly.
   * @param {any} value
   * @param {Array<{ key?: string, pinKey?: string, pinMatchKeys?: string[] }>} rows
   * @param {number} [max]
   * @param {Array<{ key?: string, pinKey?: string, pinMatchKeys?: string[] }>} [referenceRows]
   * @returns {{ next: string[], changed: boolean }}
   */
  function migratePinnedRowKeys(value, rows, max = MAX_PINNED_ROWS, referenceRows = undefined) {
    const current = normalizePinnedRowKeys(value, max);
    const list = Array.isArray(rows) ? rows : [];
    const extra = Array.isArray(referenceRows) ? referenceRows : [];
    if (current.length === 0 || (list.length === 0 && extra.length === 0)) return { next: current, changed: false };
    /** @type {string[]} */
    const migrated = [];
    let changed = false;
    for (const saved of current) {
      const canonical = isPersistentNativePinKey(saved) ? saved : resolveCanonicalAlias(saved, list, extra);
      if (canonical !== saved) changed = true;
      if (canonical && !migrated.includes(canonical)) migrated.push(canonical);
    }
    const next = normalizePinnedRowKeys(migrated, max);
    if (!changed && next.length === current.length && next.every((entry, index) => entry === current[index])) {
      return { next: current, changed: false };
    }
    return { next, changed: true };
  }

  /**
   * Expand saved pin keys with verified shared display aliases without discarding original rollout keys.
   * @param {any} value
   * @param {Array<{ key?: string, pinKey?: string, pinMatchKeys?: string[] }>} rows
   * @param {number} [max]
   * @param {Array<{ key?: string, pinKey?: string, pinMatchKeys?: string[] }>} [referenceRows]
   * @returns {string[]}
   */
  function displayPinnedRowKeys(value, rows, max = MAX_PINNED_ROWS, referenceRows = undefined) {
    const current = normalizePinnedRowKeys(value, max);
    const list = Array.isArray(rows) ? rows : [];
    const extra = Array.isArray(referenceRows) ? referenceRows : [];
    if (current.length === 0 || (list.length === 0 && extra.length === 0)) return current;
    const out = [...current];
    for (const saved of current) {
      const canonical = resolveCanonicalAlias(saved, list, extra);
      if (canonical && !out.includes(canonical)) out.push(canonical);
    }
    return out;
  }

  /**
   * Read effective pinned keys by overlaying pending settings patches over persisted settings.
   * @param {Record<string, any> | null | undefined} settings
   * @param {Iterable<Record<string, any>> | null | undefined} pendingPatches
   * @param {'pinnedProjects' | 'pinnedSessions' | string} field
   * @returns {string[]}
   */
  function effectivePinnedKeysFromSettings(settings, pendingPatches, field) {
    if (field !== 'pinnedProjects' && field !== 'pinnedSessions') return [];
    const merged = Object.assign({}, settings, ...(pendingPatches ? Array.from(pendingPatches) : []));
    return normalizePinnedRowKeys(merged[field]);
  }

  /**
   * Toggle a session row pin while also clearing any other saved keys whose resolved shared alias matches it.
   * @param {string[]} saved
   * @param {{ key?: string, pinKey?: string, pinMatchKeys?: string[] }} target
   * @param {Array<{ key?: string, pinKey?: string, pinMatchKeys?: string[] }>} [referenceRows]
   * @param {number} [max]
   * @returns {string[]}
   */
  function togglePinnedSessionWithAliases(saved, target, referenceRows = [], max = MAX_PINNED_ROWS) {
    const list = Array.isArray(saved) ? saved : [];
    const matchedSaved = list.filter((entry) => isRowPinned(
      displayPinnedRowKeys([entry], [target], max, referenceRows),
      target
    ));
    const toggleTarget = matchedSaved.length > 0
      ? {
        ...target,
        pinMatchKeys: Array.from(new Set([
          ...(Array.isArray(target?.pinMatchKeys) ? target.pinMatchKeys : []),
          ...matchedSaved
        ]))
      }
      : target;
    return togglePinnedRowKey(list, toggleTarget, max);
  }

  return {
    MAX_PINNED_ROWS,
    conversationPinFields,
    displayPinnedRowKeys,
    effectivePinnedKeysFromSettings,
    isRowPinned,
    migratePinnedRowKeys,
    normalizePinnedRowKeys,
    orderRowsWithPins,
    rowPinKeys,
    subagentGroupPinFields,
    t3AliasesByThread,
    togglePinnedRowKey,
    togglePinnedSessionWithAliases
  };
});
