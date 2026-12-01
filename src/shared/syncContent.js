'use strict';

const SHARED_SYNC_KINDS = Object.freeze(['modelAliases', 'customPricing', 'limitAccountPresentation', 'limitAccountLinks']);
const RATE_KEYS = Object.freeze(['inputPerM', 'outputPerM', 'cacheReadPerM', 'cacheWritePerM', 'cacheWrite1hPerM']);
const MAX_ENTRIES = 4096;
const MAX_MODEL_LENGTH = 256;

function badRequest(message) {
  const error = new Error(message);
  error.code = 'bad_request';
  return error;
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function onlyKeys(value, keys) {
  if (!object(value) || Object.keys(value).some((key) => !keys.includes(key))) {
    throw badRequest(`expected an object containing only ${keys.join(', ')}`);
  }
}

function modelText(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > MAX_MODEL_LENGTH) {
    throw badRequest(`model names must be non-empty strings of at most ${MAX_MODEL_LENGTH} characters`);
  }
  return value.trim();
}

function aliasKey(value) {
  return value.toLowerCase().replace(/[._\s]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
}

// Refuse malformed replacements rather than filtering them into successful
// clears. This whitelist is intentionally independent of settings.json.
function normalizeSharedSyncValue(kind, value) {
  if (kind === 'limitAccountLinks') {
    const { LIMIT_PROVIDER_IDS } = require('./limits/providers');
    if (!Array.isArray(value) || value.length > 100) throw badRequest('invalid limit account links');
    const seen = new Set();
    return value.map(pair => {
      onlyKeys(pair, ['provider', 'scope', 'keys']);
      const { provider, scope, keys } = pair;
      if (!LIMIT_PROVIDER_IDS.includes(provider) || typeof scope !== 'string' || !scope || scope.length > 1024
        || !Array.isArray(keys) || keys.length !== 2
        || !keys.every(key => typeof key === 'string' && /^sha256:[a-f0-9]{64}$/.test(key))) throw badRequest('invalid limit account pair');
      for (const key of keys) {
        const member = JSON.stringify([provider, scope, key]);
        if (seen.has(member)) throw badRequest('a limit account already belongs to a pair');
        seen.add(member);
      }
      return { provider, scope, keys: [...keys].sort() };
    });
  }
  if (kind === 'limitAccountPresentation') {
    const { LIMIT_PROVIDER_IDS } = require('./limits/providers');
    const { normalizeLimitProvider } = require('./limits/core');
    if (!object(value) || Object.keys(value).length > LIMIT_PROVIDER_IDS.length) throw badRequest('invalid account presentation');
    const validKey = key => typeof key === 'string' && key.length > 0 && key.length <= 256 && key.trim() === key;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([id, group]) => {
      if (!LIMIT_PROVIDER_IDS.includes(id)) throw badRequest('unknown provider');
      onlyKeys(group, ['labels', 'order']);
      if (!object(group.labels) || Object.keys(group.labels).length > 200 || !Array.isArray(group.order)
        || group.order.length > 200 || !group.order.every(validKey) || new Set(group.order).size !== group.order.length) throw badRequest('invalid account presentation entries');
      const labels = Object.fromEntries(Object.entries(group.labels).map(([key, label]) => {
        if (!validKey(key) || typeof label !== 'string' || label.length > 256) throw badRequest('invalid account label');
        const clean = normalizeLimitProvider({ provider: id, accountLabel: label })?.accountLabel || '';
        if (label.trim() && !clean) throw badRequest('invalid account label');
        return [key, clean];
      }));
      return [id, { labels, order: [...group.order] }];
    }));
  }
  if (kind === 'modelAliases') {
    onlyKeys(value, ['modelAliases', 'modelAliasGrouping']);
    if (!object(value.modelAliases) || !['off', 'duplicates', 'prefix'].includes(value.modelAliasGrouping)) {
      throw badRequest('modelAliases must be a map and modelAliasGrouping must be off, duplicates or prefix');
    }
    const entries = Object.entries(value.modelAliases);
    if (entries.length > MAX_ENTRIES) throw badRequest('too many model aliases');
    const seen = new Set();
    const aliases = entries.map(([source, target]) => {
      const alias = modelText(source);
      const canonical = modelText(target);
      const key = aliasKey(alias);
      if (!key || key === aliasKey(canonical) || seen.has(key)) throw badRequest('duplicate or self-referencing model alias');
      seen.add(key);
      return [alias, canonical];
    }).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return { modelAliases: Object.fromEntries(aliases), modelAliasGrouping: value.modelAliasGrouping };
  }
  if (kind === 'customPricing') {
    if (!Array.isArray(value) || value.length > MAX_ENTRIES) throw badRequest('customPricing must be a bounded array');
    const seen = new Set();
    return value.map((raw) => {
      onlyKeys(raw, ['modelId', ...RATE_KEYS]);
      const modelId = modelText(raw.modelId);
      if (seen.has(modelId)) throw badRequest('duplicate custom pricing model');
      seen.add(modelId);
      const entry = { modelId };
      for (const key of RATE_KEYS) {
        const rate = raw[key];
        // Existing Tokscale semantics: blank/null/omitted is unknown; 0 is free.
        if (rate === '' || rate === null || rate === undefined) continue;
        if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0) throw badRequest(`invalid ${key}`);
        entry[key] = rate;
      }
      if (entry.inputPerM === undefined && entry.outputPerM === undefined) {
        throw badRequest('custom pricing needs an input or output rate');
      }
      return entry;
    }).sort((a, b) => a.modelId < b.modelId ? -1 : a.modelId > b.modelId ? 1 : 0);
  }
  throw badRequest('unknown shared settings kind');
}

function emptySharedSyncDocument() {
  return { version: 1, revision: 0, updatedAt: '', value: null };
}

function nextSharedSyncDocument(kind, stored, payload) {
  onlyKeys(payload, ['baseRevision', 'value']);
  if (!Number.isSafeInteger(payload.baseRevision) || payload.baseRevision < 0) throw badRequest('baseRevision must be a non-negative integer');
  const value = normalizeSharedSyncValue(kind, payload.value);
  if (payload.baseRevision !== stored.revision) {
    const error = new Error('stale_write');
    error.code = 'stale_write';
    error.current = stored;
    throw error;
  }
  if (stored.revision >= Number.MAX_SAFE_INTEGER) throw new Error('shared settings revision exhausted');
  return { version: 1, revision: stored.revision + 1, updatedAt: new Date().toISOString(), value };
}

function syncContentCapability(enabled = false) {
  return { ok: true, version: 1, sessionTitles: { enabled: enabled === true, scopedCleanup: true }, sharedSettings: true };
}

function syncSessionTitlesEnabled(value) {
  return value === true || ['1', 'true', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase());
}

function normalizeTitlePolicy(policy) {
  return {
    enabled: policy?.enabled === true,
    generation: Number.isSafeInteger(policy?.generation) && policy.generation >= 0 ? policy.generation : 0
  };
}

function nextTitlePolicy(policy, enabled) {
  if (typeof enabled !== 'boolean') throw badRequest('enabled must be a boolean');
  const previous = normalizeTitlePolicy(policy);
  if (enabled && previous.enabled) return previous;
  if (previous.generation >= Number.MAX_SAFE_INTEGER) throw new Error('session title generation exhausted');
  return { enabled, generation: previous.generation + 1 };
}

function suspendTitlePolicy(policy) {
  const next = nextTitlePolicy(policy, false);
  return validTitleOwner(policy?.owner) ? { ...next, owner: policy.owner } : next;
}

function validTitleOwner(value) {
  return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
}

function parseTitlePolicyRequest(payload) {
  onlyKeys(payload, ['enabled', 'owner', 'claim']);
  const { enabled, owner, claim } = payload;
  if (typeof enabled !== 'boolean' || (owner !== undefined && !validTitleOwner(owner))
    || (claim !== undefined && (claim !== true || !owner || !enabled))) throw badRequest('invalid title policy');
  return { enabled, owner, claim };
}

function updateTitlePolicy(previous, enabled, owner, claim) {
  const current = normalizeTitlePolicy(previous);
  if (owner && !enabled && previous?.owner !== owner) return { current, changed: false };
  if (owner && enabled && !claim && previous?.owner !== owner) {
    const error = new Error('title policy ownership changed');
    error.code = 'title_owner_changed';
    throw error;
  }
  if (enabled && current.enabled && (!owner || previous?.owner === owner)) return { current: previous, changed: false };
  // A different admission invalidates uploads carrying the previous generation.
  const next = nextTitlePolicy({ ...current, enabled: false }, enabled);
  return { current: owner && enabled ? { ...next, owner } : next, changed: true };
}

function acceptsSessionTitles(serverEnabled, policy, generation) {
  const current = normalizeTitlePolicy(policy);
  return serverEnabled === true && current.enabled && Number.isSafeInteger(generation) && generation === current.generation;
}

// One negotiator per agent, keyed by destination, credentials, device and consent.
// Never send text to a legacy/failed capability probe. Periodic revalidation
// catches server reconfiguration without adding GET+PUT to every collector tick.
function createSessionTitleSyncNegotiator({ fetchFn, now = Date.now, refreshMs = 60000, timeoutMs = 5000 } = {}) {
  const cache = new Map();
  let destinationKey;
  let consent;
  let negotiationVersion = 0;
  async function negotiate({ hubUrl, headers = {}, deviceId, enabled = false }) {
    const key = JSON.stringify([hubUrl, headers, deviceId]);
    if (destinationKey !== key || consent !== enabled) {
      cache.clear();
      destinationKey = key;
      consent = enabled;
      negotiationVersion += 1;
    }
    const version = negotiationVersion;
    const cached = cache.get(key);
    if (cached && cached.enabled === enabled && now() < cached.expiresAt) return cached.result;
    cache.delete(key);
    const disabled = { syncSessionTitles: false };
    let result = disabled;
    let acknowledged = false;
    try {
      const response = await fetchFn(`${hubUrl}/api/sync/content`, { headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
      const capability = response.ok ? await response.json() : null;
      if (capability?.ok === true && capability.version === 1 && capability.sharedSettings === true && typeof capability.sessionTitles?.enabled === 'boolean') {
        const desired = enabled === true && capability.sessionTitles.enabled;
        const policyResponse = await fetchFn(`${hubUrl}/api/sync/titles/${encodeURIComponent(deviceId)}`, {
          method: 'PUT', headers: { ...headers, 'content-type': 'application/json' },
          redirect: 'error', signal: AbortSignal.timeout(timeoutMs), body: JSON.stringify({ enabled: desired })
        });
        const policy = policyResponse.ok ? await policyResponse.json() : null;
        acknowledged = policy?.ok === true && policy.enabled === desired
          && Number.isSafeInteger(policy.generation) && policy.generation > 0;
        if (desired && acknowledged) {
          result = { syncSessionTitles: true, sessionTitleSyncGeneration: policy.generation };
        }
      }
    } catch (_) { /* A failed negotiation still permits a text-free usage upload. */ }
    // Only an acknowledged local OFF survives the TTL. Failed revocations retry
    // on the next upload; local ON keeps probing for server permission changes.
    if (acknowledged && negotiationVersion === version) {
      cache.set(key, { enabled, result, expiresAt: enabled === false ? Infinity : now() + refreshMs });
    }
    return negotiationVersion === version ? result : disabled;
  }
  return { negotiate, invalidate: () => { cache.clear(); destinationKey = undefined; negotiationVersion += 1; } };
}

module.exports = {
  SHARED_SYNC_KINDS, normalizeSharedSyncValue, emptySharedSyncDocument, nextSharedSyncDocument,
  syncContentCapability, syncSessionTitlesEnabled, normalizeTitlePolicy, nextTitlePolicy, suspendTitlePolicy, validTitleOwner, parseTitlePolicyRequest, updateTitlePolicy,
  acceptsSessionTitles, createSessionTitleSyncNegotiator
};
