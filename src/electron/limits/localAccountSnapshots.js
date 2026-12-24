// @ts-check
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseLimitProviders } = require('../../shared/limits/collector');
const { normalizeAntigravityQuotaSource } = require('../../shared/providers/antigravity/quotaSource');
const {
  evaluateRememberedWindow,
  nextRememberedResetBoundaryMs
} = require('../renderer/limits/providerPresentation');

const STORE_VERSION = 1;
const LAST_SEEN_WRITE_COALESCE_MS = 60_000;

/**
 * @typedef {{
 *   settingKey: string,
 *   allowedSources: ReadonlySet<string>,
 *   requiresEmail: boolean,
 *   maxAccounts: number,
 *   isEnabled: (settings: any) => boolean
 * }} RememberedPolicy
 */

/**
 * @typedef {{
 *   provider: string,
 *   accountKey: string,
 *   accountEmail: string,
 *   accountLabel: string,
 *   source: string,
 *   sourceDetail: string,
 *   updatedAt: string,
 *   lastSeenAt: string,
 *   windows: any[],
 *   resetCredits: any
 * }} StoredSnapshot
 */

/** @type {Record<string, RememberedPolicy>} */
const REMEMBERED_LOCAL_ACCOUNT_POLICIES = {
  antigravity: {
    settingKey: 'antigravityRememberSignedOutAccounts',
    allowedSources: new Set(['cli', 'rpc']),
    requiresEmail: true,
    maxAccounts: 21,
    isEnabled: (settings) => settings?.antigravityRememberSignedOutAccounts === true
      && normalizeAntigravityQuotaSource(settings?.antigravityQuotaSource) !== 'oauth'
  }
};

/** @param {StoredSnapshot} entry @param {string} activeAccountKey */
function toSafeMetadata(entry, activeAccountKey) {
  return {
    id: entry.accountKey,
    provider: entry.provider,
    accountKey: entry.accountKey,
    accountEmail: entry.accountEmail,
    accountLabel: entry.accountLabel,
    source: entry.source,
    sourceDetail: entry.sourceDetail,
    lastSeenAt: entry.lastSeenAt,
    active: entry.accountKey === activeAccountKey
  };
}

/** @param {string} filePath */
function isRegularFile(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    return !stat.isSymbolicLink() && stat.isFile();
  } catch {
    return false;
  }
}

/** @param {string} filePath */
function isSymlink(filePath) {
  try {
    return fs.lstatSync(filePath).isSymbolicLink();
  } catch {
    return false;
  }
}

/** @param {StoredSnapshot[]} entries */
function sortNewestFirst(entries) {
  return entries.slice().sort((a, b) => (Date.parse(b.lastSeenAt || '') || 0) - (Date.parse(a.lastSeenAt || '') || 0));
}

/** @param {string} provider @param {any} raw */
function normalizeStoredEntry(provider, raw) {
  if (!raw || typeof raw !== 'object') return null;
  const accountKey = String(raw.accountKey || '').trim();
  const source = String(raw.source || '').trim();
  if (!accountKey || !source || !Array.isArray(raw.windows)) return null;
  return {
    provider,
    accountKey,
    accountEmail: String(raw.accountEmail || '').trim(),
    accountLabel: String(raw.accountLabel || '').trim(),
    source,
    sourceDetail: String(raw.sourceDetail || '').trim(),
    updatedAt: String(raw.updatedAt || '').trim(),
    lastSeenAt: String(raw.lastSeenAt || '').trim(),
    windows: structuredClone(raw.windows),
    resetCredits: raw.resetCredits ? structuredClone(raw.resetCredits) : null
  };
}

/** @param {string} filePath */
function loadStore(filePath) {
  /** @type {Record<string, { activeAccountKey: string, accounts: Record<string, StoredSnapshot> }>} */
  const providers = {};
  if (!isRegularFile(filePath)) return { version: STORE_VERSION, providers };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || parsed.version !== STORE_VERSION) {
      return { version: STORE_VERSION, providers };
    }
    const rawProviders = parsed.providers && typeof parsed.providers === 'object' ? parsed.providers : {};
    for (const [provider, bucket] of Object.entries(rawProviders)) {
      if (!Object.hasOwn(REMEMBERED_LOCAL_ACCOUNT_POLICIES, provider)) continue;
      if (!bucket || typeof bucket !== 'object') continue;
      /** @type {Record<string, StoredSnapshot>} */
      const accounts = {};
      const rawAccounts = bucket.accounts && typeof bucket.accounts === 'object' ? bucket.accounts : {};
      for (const [key, entry] of Object.entries(rawAccounts)) {
        const normalized = normalizeStoredEntry(provider, entry);
        if (normalized && normalized.accountKey === key) accounts[key] = normalized;
      }
      const activeAccountKey = String(bucket.activeAccountKey || '').trim();
      providers[provider] = {
        activeAccountKey: Object.hasOwn(accounts, activeAccountKey) ? activeAccountKey : '',
        accounts
      };
    }
  } catch {
    return { version: STORE_VERSION, providers: {} };
  }
  return { version: STORE_VERSION, providers };
}

/** @param {string} filePath @param {unknown} data */
function writeStoreAtomic(filePath, data) {
  if (isSymlink(filePath)) return false;
  const dir = path.dirname(filePath);
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (isSymlink(filePath)) return false;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
    return true;
  } catch {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore cleanup failure */ }
    return false;
  }
}

/** @param {StoredSnapshot} a @param {StoredSnapshot} b */
function snapshotDataChanged(a, b) {
  return JSON.stringify([a.accountEmail, a.accountLabel, a.source, a.sourceDetail, a.updatedAt, a.windows, a.resetCredits])
    !== JSON.stringify([b.accountEmail, b.accountLabel, b.source, b.sourceDetail, b.updatedAt, b.windows, b.resetCredits]);
}

/**
 * @param {{ filePath: string, now?: () => number }} options
 */
function createLocalAccountSnapshotsStore({ filePath, now = Date.now }) {
  const state = loadStore(filePath);
  let revision = 0;

  /** @param {string} provider */
  function bucketFor(provider) {
    if (!state.providers[provider]) state.providers[provider] = { activeAccountKey: '', accounts: {} };
    return state.providers[provider];
  }

  /**
   * @param {any} limitsSummary
   * @param {any} settings
   * @param {{ localDeviceId?: string }} [options]
   */
  function recordLiveLimits(limitsSummary, settings, { localDeviceId } = {}) {
    const rows = Array.isArray(limitsSummary?.providers) ? limitsSummary.providers : [];
    if (!rows.length) return false;
    const localId = String(localDeviceId || settings?.deviceId || '').trim();
    const nowMs = now();
    const seenIso = new Date(nowMs).toISOString();
    let changed = false;
    /** @type {Array<() => void>} */
    const rollbacks = [];

    for (const [provider, policy] of Object.entries(REMEMBERED_LOCAL_ACCOUNT_POLICIES)) {
      if (!policy.isEnabled(settings)) continue;
      const matches = rows.filter((/** @type {any} */ row) => (
        row?.provider === provider
        && row.status === 'ok'
        && !row.stale
        && !row.rememberedLocal
        && policy.allowedSources.has(row.source)
        && (!localId || !row.sourceDeviceId || String(row.sourceDeviceId).trim() === localId)
        && typeof row.accountKey === 'string'
        && row.accountKey.trim().length > 0
        && (!policy.requiresEmail || Boolean(String(row.accountEmail || '').trim()))
        && Array.isArray(row.windows)
        && row.windows.length > 0
      ));
      if (!matches.length) continue;

      const bucket = bucketFor(provider);
      const previousActive = bucket.activeAccountKey;
      /** @type {Map<string, StoredSnapshot | undefined>} */
      const previousEntries = new Map();
      const savePrevious = (/** @type {string} */ key) => {
        if (!previousEntries.has(key)) previousEntries.set(key, bucket.accounts[key]);
      };
      const finalActiveKey = matches[matches.length - 1].accountKey.trim();
      const activeChanged = previousActive !== finalActiveKey;
      let bucketChanged = false;
      for (const row of matches) {
        const accountKey = row.accountKey.trim();
        /** @type {StoredSnapshot} */
        const nextEntry = {
          provider,
          accountKey,
          accountEmail: String(row.accountEmail || '').trim(),
          accountLabel: String(row.accountLabel || '').trim(),
          source: String(row.source || '').trim(),
          sourceDetail: String(row.sourceDetail || '').trim(),
          updatedAt: String(row.updatedAt || '').trim() || seenIso,
          lastSeenAt: seenIso,
          windows: structuredClone(row.windows),
          resetCredits: row.resetCredits ? structuredClone(row.resetCredits) : null
        };
        const previous = bucket.accounts[accountKey];
        const previousSeenMs = previous ? (Date.parse(previous.lastSeenAt || '') || 0) : 0;
        const shouldUpdate = !previous
          || (activeChanged && accountKey === finalActiveKey)
          || snapshotDataChanged(previous, nextEntry)
          || (nowMs - previousSeenMs) >= LAST_SEEN_WRITE_COALESCE_MS;
        if (!shouldUpdate) continue;
        savePrevious(accountKey);
        bucket.accounts[accountKey] = nextEntry;
        bucketChanged = true;
      }
      if (activeChanged) {
        bucket.activeAccountKey = finalActiveKey;
        bucketChanged = true;
      }

      const entries = Object.values(bucket.accounts);
      if (entries.length > policy.maxAccounts) {
        const evictable = entries
          .filter((entry) => entry.accountKey !== bucket.activeAccountKey)
          .sort((a, b) => (Date.parse(a.lastSeenAt || '') || 0) - (Date.parse(b.lastSeenAt || '') || 0));
        let excess = entries.length - policy.maxAccounts;
        for (const entry of evictable) {
          if (excess <= 0) break;
          savePrevious(entry.accountKey);
          delete bucket.accounts[entry.accountKey];
          excess -= 1;
          bucketChanged = true;
        }
      }
      if (bucketChanged) {
        changed = true;
        rollbacks.push(() => {
          bucket.activeAccountKey = previousActive;
          for (const [key, prev] of previousEntries) {
            if (prev === undefined) delete bucket.accounts[key];
            else bucket.accounts[key] = prev;
          }
        });
      }
    }

    if (!changed) return false;
    if (!writeStoreAtomic(filePath, state)) {
      for (const rollback of rollbacks) rollback();
      return false;
    }
    revision += 1;
    return true;
  }

  /** @param {string} provider @param {any} settings */
  function list(provider, settings) {
    const policy = Object.hasOwn(REMEMBERED_LOCAL_ACCOUNT_POLICIES, provider)
      ? REMEMBERED_LOCAL_ACCOUNT_POLICIES[provider]
      : null;
    if (!policy || !policy.isEnabled(settings)) return [];
    const bucket = state.providers[provider];
    if (!bucket) return [];
    return sortNewestFirst(Object.values(bucket.accounts)).map((entry) => toSafeMetadata(entry, bucket.activeAccountKey));
  }

  /** @param {string} provider @param {string} accountKey */
  function forget(provider, accountKey) {
    if (!Object.hasOwn(REMEMBERED_LOCAL_ACCOUNT_POLICIES, provider) || typeof accountKey !== 'string' || !accountKey.trim()) {
      return { ok: false, removed: false, accounts: [] };
    }
    const key = accountKey.trim();
    const bucket = state.providers[provider];
    if (!bucket) return { ok: true, removed: false, accounts: [] };
    const removed = Object.hasOwn(bucket.accounts, key);
    if (removed) {
      const previousEntry = bucket.accounts[key];
      const previousActive = bucket.activeAccountKey;
      delete bucket.accounts[key];
      if (bucket.activeAccountKey === key) bucket.activeAccountKey = '';
      if (!writeStoreAtomic(filePath, state)) {
        bucket.accounts[key] = previousEntry;
        bucket.activeAccountKey = previousActive;
        return {
          ok: false,
          removed: false,
          accounts: sortNewestFirst(Object.values(bucket.accounts)).map((entry) => toSafeMetadata(entry, bucket.activeAccountKey))
        };
      }
      revision += 1;
    }
    return {
      ok: true,
      removed,
      accounts: sortNewestFirst(Object.values(bucket.accounts)).map((entry) => toSafeMetadata(entry, bucket.activeAccountKey))
    };
  }

  /**
   * @param {any} stats
   * @param {any} settings
   * @param {{ localDeviceId?: string, nowMs?: number }} [options]
   */
  function projectStats(stats, settings, { localDeviceId, nowMs = now() } = {}) {
    if (!stats?.limits || !Array.isArray(stats.limits.providers) || settings?.limitsEnabled === false) {
      return stats;
    }
    const enabledProviders = new Set(parseLimitProviders(settings?.limitProviders));
    /** @type {any[] | null} */
    let nextProviders = null;

    for (const [provider, policy] of Object.entries(REMEMBERED_LOCAL_ACCOUNT_POLICIES)) {
      if (!policy.isEnabled(settings) || !enabledProviders.has(provider)) continue;
      const bucket = state.providers[provider];
      const storedEntries = bucket ? sortNewestFirst(Object.values(bucket.accounts)) : [];
      const storedByKey = new Map(storedEntries.map((entry) => [entry.accountKey, entry]));
      /** @type {any[]} */
      const current = nextProviders || stats.limits.providers;
      const providerRows = current.filter((/** @type {any} */ row) => row?.provider === provider);
      const isLocalRow = (/** @type {any} */ row) => !row?.sourceDeviceId || (Boolean(localDeviceId) && row.sourceDeviceId === localDeviceId);
      const isRetainedUnavailableLocal = (/** @type {any} */ row) => Boolean(
        row?.accountKey
        && isLocalRow(row)
        && policy.allowedSources.has(row.source)
        && !row.rememberedLocal
        && row.status === 'unavailable'
        && storedByKey.has(row.accountKey)
      );
      const toRememberedRow = (/** @type {StoredSnapshot} */ entry) => ({
        provider,
        accountKey: entry.accountKey,
        accountEmail: entry.accountEmail,
        accountLabel: entry.accountLabel,
        source: entry.source,
        sourceDetail: entry.sourceDetail,
        sourceDeviceId: localDeviceId || '',
        status: 'ok',
        stale: false,
        rememberedLocal: true,
        rememberedAt: entry.lastSeenAt,
        updatedAt: entry.updatedAt,
        windows: entry.windows.map((window) => evaluateRememberedWindow(window, entry.windows, nowMs)),
        resetCredits: entry.resetCredits ? structuredClone(entry.resetCredits) : null
      });
      const existingKeys = new Set(
        providerRows
          .filter((/** @type {any} */ row) => row?.accountKey
            && !isRetainedUnavailableLocal(row)
            && (row.status === 'ok' || (Array.isArray(row.windows) && row.windows.length > 0)))
          .map((/** @type {any} */ row) => row.accountKey)
      );
      const liveKeys = new Set(
        providerRows
          .filter((/** @type {any} */ row) => row?.accountKey
            && !isRetainedUnavailableLocal(row)
            && row.status === 'ok')
          .map((/** @type {any} */ row) => row.accountKey)
      );
      /** @type {Set<string>} */
      const replacedKeys = new Set();

      const dropPlaceholder = storedEntries.some((entry) => !existingKeys.has(entry.accountKey))
        && providerRows.length === 1
        && !providerRows[0].accountKey
        && (!Array.isArray(providerRows[0].windows) || providerRows[0].windows.length === 0)
        && (providerRows[0].status === 'notConfigured' || providerRows[0].status === 'unavailable');

      let mutated = false;
      const tagged = current.map((/** @type {any} */ row) => {
        if (row?.provider !== provider) return row;
        if (dropPlaceholder && row === providerRows[0]) return null;
        if (isRetainedUnavailableLocal(row)) {
          if (liveKeys.has(row.accountKey) || replacedKeys.has(row.accountKey)) {
            mutated = true;
            return null;
          }
          replacedKeys.add(row.accountKey);
          mutated = true;
          const entry = /** @type {StoredSnapshot} */ (storedByKey.get(row.accountKey));
          return toRememberedRow(entry);
        }
        if (isLocalRow(row) && policy.allowedSources.has(row.source) && row.status === 'ok' && !row.stale && !row.localActive) {
          mutated = true;
          return { ...row, localActive: true };
        }
        return row;
      });
      const rememberedRows = storedEntries
        .filter((entry) => !existingKeys.has(entry.accountKey) && !replacedKeys.has(entry.accountKey))
        .map(toRememberedRow);
      if (rememberedRows.length > 0) mutated = true;
      if (!mutated) continue;

      const rebuilt = [];
      let inserted = false;
      let lastProviderIndex = -1;
      for (let i = 0; i < tagged.length; i++) {
        if (tagged[i]?.provider === provider || (dropPlaceholder && current[i] === providerRows[0])) {
          lastProviderIndex = i;
        }
      }
      for (let i = 0; i < tagged.length; i++) {
        if (tagged[i] !== null) rebuilt.push(tagged[i]);
        if (!inserted && i === lastProviderIndex && rememberedRows.length > 0) {
          rebuilt.push(...rememberedRows);
          inserted = true;
        }
      }
      if (!inserted && rememberedRows.length > 0) {
        rebuilt.push(...rememberedRows);
      }
      nextProviders = rebuilt;
    }

    if (!nextProviders) return stats;
    return {
      ...stats,
      limits: {
        ...stats.limits,
        providers: nextProviders
      }
    };
  }

  /** @param {any} settings @param {number} [nowMs] */
  function nextResetBoundaryMs(settings, nowMs = now()) {
    if (settings?.limitsEnabled === false) return null;
    const enabledProviders = new Set(parseLimitProviders(settings?.limitProviders));
    const candidates = [];
    for (const [provider, policy] of Object.entries(REMEMBERED_LOCAL_ACCOUNT_POLICIES)) {
      if (!policy.isEnabled(settings) || !enabledProviders.has(provider)) continue;
      const bucket = state.providers[provider];
      if (!bucket) continue;
      for (const entry of Object.values(bucket.accounts)) {
        candidates.push({ rememberedLocal: true, windows: entry.windows });
      }
    }
    return nextRememberedResetBoundaryMs(candidates, nowMs);
  }

  function getRevision() {
    return revision;
  }

  return {
    recordLiveLimits,
    list,
    forget,
    projectStats,
    nextResetBoundaryMs,
    getRevision
  };
}

module.exports = {
  REMEMBERED_LOCAL_ACCOUNT_POLICIES,
  createLocalAccountSnapshotsStore
};
