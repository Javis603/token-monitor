'use strict';

// Cursor accounts merged into the unified (xAI) plan record usage as v2
// billing items. The legacy `get-filtered-usage-events` endpoint that tokscale
// syncs stops at the merge, so a merged account's cache froze on its last
// pre-merge events. This module reads the dashboard's own source,
// `/api/dashboard/v2/query-billing-items`, and writes those items into the
// active account's tokscale cache (`usage.json`) in the legacy row shape that
// tokscale's Cursor reader already parses, keeping tokscale's owner fields so
// the cache stays verified.

const fs = require('node:fs');
const path = require('node:path');
const { throwIfAborted } = require('../../abortSignal');
const { withCursorLifecycle } = require('./lifecycle');
const { cursorCacheDir } = require('./usageEvents');

const BILLING_ITEMS_URL = 'https://cursor.com/api/dashboard/v2/query-billing-items';
const LEGACY_EVENTS_URL = 'https://cursor.com/api/dashboard/get-filtered-usage-events';
const LEGACY_PAGE_LIMIT = 50;
const DAY_MS = 24 * 60 * 60 * 1000;
// The endpoint rejects ranges over 31 days.
const WINDOW_MS = 30 * DAY_MS;
const PAGE_SIZE = 500;
const MAX_PAGES_PER_WINDOW = 400;
// Late billing items may land after newer ones; re-read this much overlap.
const CORRECTION_WINDOW_MS = 60 * 60 * 1000;
// How far back a cold backfill looks for history.
const BACKFILL_HORIZON_MS = 400 * DAY_MS;
const META_KEY = '_tokenMonitorBillingV2';
const META_VERSION = 1;

class BillingItemsUnsupportedError extends Error {}

function tokenCount(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.trunc(number)) : 0;
}

function cents(pricing) {
  const usd = Number(pricing?.contracted);
  return Number.isFinite(usd) && usd > 0 ? usd * 100 : null;
}

// One billing item as a legacy `usageEventsDisplay` row, or null when the item
// carries no usage (credits and adjustments). Included usage is contracted at
// $0, so cents are only written when Cursor charged something; otherwise
// tokscale prices the tokens itself, as it does for any unpriced event.
function billingItemToUsageEvent(item) {
  if (!item || typeof item !== 'object') return null;
  if (item.product !== 'cursor' || item.chargeCategory !== 'usage') return null;
  const id = typeof item.billingItemId === 'string' ? item.billingItemId.trim() : '';
  const time = Date.parse(item.eventTime);
  if (!id || !Number.isFinite(time) || time <= 0) return null;
  const usage = item.usage && typeof item.usage === 'object' ? item.usage : {};
  const model = String(item.displayExtras?.model || '').trim() || 'unknown';
  const charged = cents(item.pricing);
  const tokenUsage = {
    inputTokens: tokenCount(usage['prompt-text-tokens']),
    outputTokens: tokenCount(usage['completion-text-tokens']),
    cacheReadTokens: tokenCount(usage['cached-prompt-text-tokens']),
    cacheWriteTokens: tokenCount(usage['cache-write-text-tokens'])
  };
  if (charged !== null) tokenUsage.totalCents = charged;
  const event = {
    billingItemId: id,
    isTokenBasedCall: item.hasTokenMeters === true,
    kind: `USAGE_EVENT_KIND_${String(item.usageType || 'included').toUpperCase()}`,
    model,
    timestamp: String(time),
    tokenUsage,
    usageEventId: id
  };
  if (charged !== null) event.chargedCents = charged;
  return event;
}

function defaultFetch(...args) {
  return globalThis.fetch(...args);
}

function cursorHeaders(sessionToken, extra = {}) {
  return {
    Accept: 'application/json',
    ...extra,
    Origin: 'https://cursor.com',
    Referer: 'https://cursor.com/dashboard',
    Cookie: `WorkosCursorSessionToken=${sessionToken}`
  };
}

// Pre-merge events keep their conversation ids on the legacy endpoint, and
// sessions already recorded under those ids must keep them: a session that
// vanishes is archived and then counted again beside its replacement. Billing
// items carry no conversation, so ids are matched back by event time.
async function fetchLegacyConversations({ sessionToken, endMs, fetchImpl, signal }) {
  const byTime = new Map();
  for (let page = 1; page <= LEGACY_PAGE_LIMIT; page += 1) {
    throwIfAborted(signal);
    const response = await fetchImpl(LEGACY_EVENTS_URL, {
      method: 'POST',
      headers: cursorHeaders(sessionToken, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ startDate: '0', endDate: String(endMs), page, pageSize: PAGE_SIZE }),
      signal
    });
    if (!response.ok) throw new Error(`Cursor legacy events returned HTTP ${response.status}`);
    const body = await response.json();
    const rows = Array.isArray(body?.usageEventsDisplay) ? body.usageEventsDisplay : [];
    addConversations(byTime, rows);
    const total = Number(body?.totalUsageEventsCount);
    if (rows.length < PAGE_SIZE || (Number.isFinite(total) && page * PAGE_SIZE >= total)) break;
  }
  return byTime;
}

function addConversations(byTime, rows) {
  for (const row of rows) {
    const conversationId = String(row?.conversationId ?? '').trim();
    const time = String(row?.timestamp ?? '').trim();
    if (conversationId && /^\d+$/.test(time) && !byTime.has(time)) byTime.set(time, conversationId);
  }
}

async function fetchWindow({ sessionToken, startMs, endMs, fetchImpl, signal }) {
  const items = [];
  let cursor;
  for (let page = 0; page < MAX_PAGES_PER_WINDOW; page += 1) {
    throwIfAborted(signal);
    const query = new URLSearchParams({
      scope: 'user',
      startTime: new Date(startMs).toISOString(),
      endTime: new Date(endMs).toISOString(),
      pageSize: String(PAGE_SIZE)
    });
    query.append('product', 'cursor');
    if (cursor) query.set('cursor', cursor);
    const response = await fetchImpl(`${BILLING_ITEMS_URL}?${query}`, {
      method: 'GET',
      headers: cursorHeaders(sessionToken),
      signal
    });
    if (response.status === 404) throw new BillingItemsUnsupportedError('Cursor billing items are unavailable for this account');
    if (response.status === 401 || response.status === 403) {
      const error = new Error('Cursor session expired or was rejected');
      error.syncDetailCode = 'auth';
      throw error;
    }
    if (!response.ok) throw new Error(`Cursor billing items returned HTTP ${response.status}`);
    const body = await response.json();
    if (!body || !Array.isArray(body.data)) throw new Error('Cursor billing items returned an invalid response');
    items.push(...body.data);
    const next = body.pagination?.hasMore === true ? body.pagination.nextCursor : null;
    if (!next) return items;
    cursor = String(next);
  }
  throw new Error('Cursor billing items exceeded the page limit for one window');
}

function readCache(file, fsImpl) {
  let raw;
  try { raw = fsImpl.readFileSync(file, 'utf8'); } catch (_) { return null; }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (_) {
    return null;
  }
}

// Replace the rows but keep tokscale's owner fields (and their order) intact.
function writeCache(file, cache, rows, meta, fsImpl) {
  const next = {};
  for (const [key, value] of Object.entries(cache)) {
    if (key === 'usageEventsDisplay') next.usageEventsDisplay = rows;
    else if (key === 'totalUsageEventsCount') next.totalUsageEventsCount = rows.length;
    else if (key !== META_KEY && !key.startsWith('zz')) next[key] = value;
  }
  if (!('totalUsageEventsCount' in next)) next.totalUsageEventsCount = rows.length;
  if (!('usageEventsDisplay' in next)) next.usageEventsDisplay = rows;
  next[META_KEY] = meta;
  for (const [key, value] of Object.entries(cache)) {
    if (key.startsWith('zz')) next[key] = value;
  }
  const tmp = `${file}.billing-v2.tmp`;
  fsImpl.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
  fsImpl.renameSync(tmp, file);
}

function windowsBetween(startMs, endMs) {
  const windows = [];
  for (let start = startMs; start < endMs; start += WINDOW_MS) {
    windows.push([start, Math.min(endMs, start + WINDOW_MS)]);
  }
  return windows;
}

// Brings the active account's cache up to date from billing items. Returns
// `{ synced: true, rows, added }`, or `{ synced: false, reason }` when there is
// no verified cache yet ('no-cache') or no saved account ('no-account'), so the
// caller can let tokscale create it first. Throws BillingItemsUnsupportedError
// when the account has no v2 billing data; any other failure throws.
async function syncCursorBillingItems(options = {}) {
  const fsImpl = options.fs || fs;
  const fetchImpl = options.fetch || defaultFetch;
  const clock = options.now || Date.now;
  const now = Number(clock());
  const deadline = Number.isFinite(options.timeoutMs) ? now + options.timeoutMs : Infinity;
  const signal = options.signal;
  const account = (options.readActiveAccount || require('./auth').readActiveAccount)({ home: options.home });
  if (!account?.sessionToken) return { synced: false, reason: 'no-account' };
  const file = path.join(options.cacheDir || cursorCacheDir(options), 'usage.json');
  const initial = readCache(file, fsImpl);
  if (!initial) return { synced: false, reason: 'no-cache' };

  const meta = initial[META_KEY]?.version === META_VERSION && initial[META_KEY]?.accountId === account.id
    ? { ...initial[META_KEY] } : null;
  const floor = now - BACKFILL_HORIZON_MS;
  const ranges = [];
  if (meta && Number.isFinite(meta.coveredToMs)) {
    ranges.push(...windowsBetween(Math.max(floor, meta.coveredToMs - CORRECTION_WINDOW_MS), now));
  } else {
    ranges.push(...windowsBetween(now - WINDOW_MS, now));
  }
  // Older history continues from where the last backfill stopped, newest first.
  let backfillFrom = meta && Number.isFinite(meta.coveredFromMs) ? meta.coveredFromMs : now - WINDOW_MS;
  const fetched = [];
  for (const [startMs, endMs] of ranges) {
    fetched.push(...await fetchWindow({ sessionToken: account.sessionToken, startMs, endMs, fetchImpl, signal }));
  }
  // Linking legacy conversations is best effort; a failure retries next sync.
  let legacyConversations = null;
  if (meta?.legacyLinked !== true) {
    try {
      legacyConversations = await fetchLegacyConversations({ sessionToken: account.sessionToken, endMs: now, fetchImpl, signal });
    } catch (_) {
      throwIfAborted(signal);
    }
  }
  const backfilled = [];
  while (backfillFrom > floor && Number(clock()) < deadline) {
    throwIfAborted(signal);
    const startMs = Math.max(floor, backfillFrom - WINDOW_MS);
    backfilled.push(...await fetchWindow({ sessionToken: account.sessionToken, startMs, endMs: backfillFrom, fetchImpl, signal }));
    backfillFrom = startMs;
  }

  return withCursorLifecycle(() => {
    // Re-read: tokscale may have rewritten the cache while we fetched.
    const cache = readCache(file, fsImpl);
    if (!cache) return { synced: false, reason: 'no-cache' };
    const byId = new Map();
    const existing = Array.isArray(cache.usageEventsDisplay) ? cache.usageEventsDisplay : [];
    const conversations = new Map(legacyConversations || []);
    addConversations(conversations, existing);
    // Once billing items own the cache, legacy rows (no billingItemId) are
    // superseded: the v2 history includes the same pre-merge events.
    for (const row of existing) {
      if (row && typeof row.billingItemId === 'string') byId.set(row.billingItemId, row);
    }
    const before = byId.size;
    for (const item of [...backfilled, ...fetched]) {
      const row = billingItemToUsageEvent(item);
      if (row) byId.set(row.billingItemId, row);
    }
    for (const row of byId.values()) {
      const conversationId = conversations.get(row.timestamp);
      if (conversationId && !row.conversationId) row.conversationId = conversationId;
    }
    const rows = [...byId.values()].sort((a, b) => Number(b.timestamp) - Number(a.timestamp));
    const nextMeta = {
      version: META_VERSION,
      accountId: account.id,
      coveredFromMs: Math.max(floor, Math.min(backfillFrom, meta?.coveredFromMs ?? backfillFrom)),
      coveredToMs: now,
      backfillComplete: backfillFrom <= floor,
      legacyLinked: meta?.legacyLinked === true || legacyConversations !== null
    };
    writeCache(file, cache, rows, nextMeta, fsImpl);
    return { synced: true, rows: rows.length, added: rows.length - before };
  }, { signal });
}

// Merged (unified plan) accounts record usage only as billing items, so they
// own a cache once they answer. Tokscale still creates the verified cache on
// first sync and stays the source for accounts without billing items.
// `runLegacy` runs `tokscale cursor sync` and returns its parsed result.
async function syncCursorUsageWithBillingItems({ runLegacy, sync = syncCursorBillingItems, ...options }) {
  const runBilling = () => sync(options);
  let result;
  try {
    result = await runBilling();
  } catch (err) {
    if (err instanceof BillingItemsUnsupportedError) return runLegacy();
    throw err;
  }
  if (result.synced) return { synced: true, rows: result.rows, error: null, notAuthenticated: false };
  if (result.reason === 'no-account') return runLegacy();
  const legacy = await runLegacy();
  try {
    const filled = await runBilling();
    return filled.synced ? { ...legacy, synced: true, rows: filled.rows } : legacy;
  } catch (err) {
    if (err instanceof BillingItemsUnsupportedError) return legacy;
    throw err;
  }
}

module.exports = {
  BILLING_ITEMS_URL,
  BillingItemsUnsupportedError,
  billingItemToUsageEvent,
  syncCursorBillingItems,
  syncCursorUsageWithBillingItems
};
