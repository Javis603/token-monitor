'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  BillingItemsUnsupportedError,
  billingItemToUsageEvent,
  syncCursorBillingItems,
  syncCursorUsageWithBillingItems
} = require('../../src/shared/providers/cursor/billingItems');
const { runCursorSync } = require('../../src/shared/providers/cursor/auth');

const NOW = Date.parse('2026-11-30T07:30:00.000Z');
const ACCOUNT = { id: 'user_01ACCOUNT', sessionToken: 'user_01ACCOUNT%3A%3Atoken' };

function item(eventTime, overrides = {}) {
  return {
    billingItemId: `bi-${eventTime}`,
    eventTime,
    product: 'cursor',
    chargeCategory: 'usage',
    usageType: 'included',
    usage: {
      'prompt-text-tokens': '4',
      'cached-prompt-text-tokens': '27316',
      'cache-write-text-tokens': '31941',
      'completion-text-tokens': '865'
    },
    pricing: { currency: 'USD', contracted: '0.0000000000' },
    displayExtras: { model: 'grok-4.7-high-fast' },
    hasTokenMeters: true,
    totalTokens: '60126',
    ...overrides
  };
}

function legacyCache(dir) {
  const file = path.join(dir, 'usage.json');
  fs.writeFileSync(file, JSON.stringify({
    _owner: { generation: 'g', ownerHash: 'h', version: 1 },
    _tokscale: { accountId: ACCOUNT.id, version: 1 },
    totalUsageEventsCount: 1,
    usageEventsDisplay: [{ usageEventId: 'legacy-1', timestamp: String(Date.parse('2026-02-01T02:00:46.036Z')), model: 'default', tokenUsage: { outputTokens: 1739 } }],
    zzTokscaleOwner: { generation: 'g', version: 1 }
  }));
  return file;
}

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-billing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Answers like the v2 endpoint: items inside [startTime, endTime), paginated.
// The legacy endpoint answers with pre-merge events and their conversations.
function fakeEndpoint(items, { pageSize = 2, status = 200, legacy = [], legacyStatus = 200 } = {}) {
  const calls = [];
  const legacyCalls = [];
  const fetch = async (url, init = {}) => {
    if (url.endsWith('/api/dashboard/get-filtered-usage-events')) {
      const body = JSON.parse(init.body);
      legacyCalls.push(body);
      if (legacyStatus !== 200) return { status: legacyStatus, ok: false, json: async () => ({}) };
      const rows = legacy.slice((body.page - 1) * body.pageSize, body.page * body.pageSize);
      return { status: 200, ok: true, json: async () => ({ totalUsageEventsCount: legacy.length, usageEventsDisplay: rows }) };
    }
    const parsed = new URL(url);
    calls.push(Object.fromEntries(parsed.searchParams));
    if (status !== 200) return { status, ok: false, json: async () => ({}) };
    const start = Date.parse(parsed.searchParams.get('startTime'));
    const end = Date.parse(parsed.searchParams.get('endTime'));
    assert.ok(end - start <= 31 * 24 * 3600 * 1000, 'window must not exceed 31 days');
    assert.deepEqual(parsed.searchParams.getAll('product'), ['cursor']);
    const inRange = items.filter((it) => Date.parse(it.eventTime) >= start && Date.parse(it.eventTime) < end);
    const offset = Number(parsed.searchParams.get('cursor') || 0);
    const data = inRange.slice(offset, offset + pageSize);
    const more = offset + pageSize < inRange.length;
    return { status: 200, ok: true, json: async () => ({ data, pagination: { hasMore: more, nextCursor: more ? String(offset + pageSize) : null } }) };
  };
  return { fetch, calls, legacyCalls };
}

test('billing item maps to the legacy row tokscale parses, with the real event time', () => {
  const row = billingItemToUsageEvent(item('2026-11-30T07:26:00.000Z'));
  assert.equal(row.timestamp, String(Date.parse('2026-11-30T07:26:00.000Z')));
  assert.equal(new Date(Number(row.timestamp)).toISOString(), '2026-11-30T07:26:00.000Z');
  assert.equal(row.model, 'grok-4.7-high-fast');
  assert.deepEqual(row.tokenUsage, { inputTokens: 4, outputTokens: 865, cacheReadTokens: 27316, cacheWriteTokens: 31941 });
  const total = Object.values(row.tokenUsage).reduce((a, b) => a + b, 0);
  assert.equal(total, 60126, 'token meters sum to the dashboard total');
  assert.equal(row.chargedCents, undefined, '$0 included usage leaves pricing to tokscale');
  assert.equal(row.usageEventId, row.billingItemId);
});

test('only Cursor usage items become rows', () => {
  assert.equal(billingItemToUsageEvent(item('2026-11-30T07:26:00.000Z', { product: 'grok-bot' })), null);
  assert.equal(billingItemToUsageEvent(item('2026-11-30T07:26:00.000Z', { chargeCategory: 'credit' })), null);
  const charged = billingItemToUsageEvent(item('2026-11-30T07:26:00.000Z', { pricing: { contracted: '0.0123000000' } }));
  assert.equal(charged.chargedCents, 1.23);
  assert.equal(charged.tokenUsage.totalCents, 1.23);
});

test('cold sync backfills November usage, replaces frozen legacy rows and keeps owner fields', async (t) => {
  const dir = tmp(t);
  const file = legacyCache(dir);
  const items = [
    item('2026-11-30T07:26:00.000Z'), item('2026-11-23T10:00:00.000Z'), item('2026-11-19T01:00:00.000Z'),
    item('2026-10-20T01:00:00.000Z'), item('2026-01-31T18:00:46.036Z'),
    item('2026-11-29T01:00:00.000Z', { product: 'grok-bot', billingItemId: 'grok' })
  ];
  const { fetch } = fakeEndpoint(items);
  const result = await syncCursorBillingItems({ cacheDir: dir, fetch, now: () => NOW, readActiveAccount: () => ACCOUNT });
  assert.equal(result.synced, true);
  const cache = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(cache), ['_owner', '_tokscale', 'totalUsageEventsCount', 'usageEventsDisplay', '_tokenMonitorBillingV2', 'zzTokscaleOwner']);
  assert.equal(cache.totalUsageEventsCount, 5);
  const days = cache.usageEventsDisplay.map((row) => new Date(Number(row.timestamp)).toISOString().slice(0, 10));
  assert.deepEqual(days, ['2026-11-30', '2026-11-23', '2026-11-19', '2026-10-20', '2026-01-31']);
  assert.ok(!cache.usageEventsDisplay.some((row) => row.usageEventId === 'legacy-1'), 'legacy duplicate dropped');
  assert.equal(cache._tokenMonitorBillingV2.backfillComplete, true);
});

test('incremental sync only re-reads from the last covered time', async (t) => {
  const dir = tmp(t);
  legacyCache(dir);
  const items = [item('2026-11-23T10:00:00.000Z')];
  await syncCursorBillingItems({ cacheDir: dir, fetch: fakeEndpoint(items).fetch, now: () => NOW, readActiveAccount: () => ACCOUNT });
  const later = NOW + 10 * 60 * 1000;
  items.push(item('2026-11-30T07:35:00.000Z'));
  const second = fakeEndpoint(items);
  const result = await syncCursorBillingItems({ cacheDir: dir, fetch: second.fetch, now: () => later, readActiveAccount: () => ACCOUNT });
  assert.equal(result.rows, 2);
  assert.equal(second.calls.length, 1);
  assert.equal(Date.parse(second.calls[0].startTime), NOW - 60 * 60 * 1000);
});

test('pre-merge rows keep their legacy conversation so recorded sessions are not counted twice', async (t) => {
  const dir = tmp(t);
  const file = legacyCache(dir);
  const preMerge = '2026-02-01T02:00:46.036Z';
  const items = [item(preMerge), item('2026-11-23T10:00:00.000Z')];
  const legacy = [
    { usageEventId: 'legacy-1', timestamp: String(Date.parse(preMerge)), conversationId: 'conv-pre-merge' },
    { usageEventId: 'legacy-2', timestamp: String(Date.parse('2026-01-27T09:00:00.000Z')), conversationId: 'conv-unmatched' }
  ];
  const first = fakeEndpoint(items, { legacy });
  await syncCursorBillingItems({ cacheDir: dir, fetch: first.fetch, now: () => NOW, readActiveAccount: () => ACCOUNT });
  const cache = JSON.parse(fs.readFileSync(file, 'utf8'));
  const byDay = Object.fromEntries(cache.usageEventsDisplay.map((row) => [new Date(Number(row.timestamp)).toISOString().slice(0, 10), row]));
  assert.equal(byDay['2026-02-01'].conversationId, 'conv-pre-merge');
  assert.equal(byDay['2026-11-23'].conversationId, undefined, 'post-merge usage has no conversation');
  assert.equal(cache._tokenMonitorBillingV2.legacyLinked, true);
  assert.deepEqual(first.legacyCalls.map((call) => call.startDate), ['0']);

  const second = fakeEndpoint(items, { legacy });
  await syncCursorBillingItems({ cacheDir: dir, fetch: second.fetch, now: () => NOW + 60000, readActiveAccount: () => ACCOUNT });
  assert.equal(second.legacyCalls.length, 0, 'conversations are linked once');
  const again = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(again.usageEventsDisplay.find((row) => row.timestamp === String(Date.parse(preMerge))).conversationId, 'conv-pre-merge');
});

test('a failed legacy lookup still syncs and retries linking later', async (t) => {
  const dir = tmp(t);
  const file = legacyCache(dir);
  const preMerge = '2026-02-01T02:00:46.036Z';
  const failing = fakeEndpoint([item(preMerge)], { legacyStatus: 500 });
  const result = await syncCursorBillingItems({ cacheDir: dir, fetch: failing.fetch, now: () => NOW, readActiveAccount: () => ACCOUNT });
  assert.equal(result.synced, true);
  const cache = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(cache._tokenMonitorBillingV2.legacyLinked, false);
  const retry = fakeEndpoint([item(preMerge)], { legacy: [{ timestamp: String(Date.parse(preMerge)), conversationId: 'conv-pre-merge' }] });
  await syncCursorBillingItems({ cacheDir: dir, fetch: retry.fetch, now: () => NOW + 60000, readActiveAccount: () => ACCOUNT });
  assert.equal(retry.legacyCalls.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).usageEventsDisplay[0].conversationId, 'conv-pre-merge');
});

test('missing cache asks the caller to let tokscale create it', async (t) => {
  const dir = tmp(t);
  const result = await syncCursorBillingItems({ cacheDir: dir, fetch: fakeEndpoint([]).fetch, now: () => NOW, readActiveAccount: () => ACCOUNT });
  assert.deepEqual(result, { synced: false, reason: 'no-cache' });
});

test('accounts without billing items keep the tokscale legacy sync', async () => {
  let legacy = 0;
  await syncCursorUsageWithBillingItems({
    runLegacy: async () => { legacy += 1; return { synced: true, rows: 0 }; },
    sync: async () => { throw new BillingItemsUnsupportedError('none'); }
  });
  assert.equal(legacy, 1);
});

test('merged accounts skip the frozen legacy endpoint once billing items answer', async () => {
  let legacy = 0;
  const result = await syncCursorUsageWithBillingItems({
    runLegacy: async () => { legacy += 1; return { synced: true }; },
    sync: async () => ({ synced: true, rows: 3 })
  });
  assert.equal(legacy, 0);
  assert.deepEqual(result, { synced: true, rows: 3, error: null, notAuthenticated: false });
});

test('first sync runs tokscale to create the cache, then fills it from billing items', async () => {
  const order = [];
  let calls = 0;
  const result = await syncCursorUsageWithBillingItems({
    runLegacy: async () => { order.push('legacy'); return { synced: true, rows: 11, error: null, notAuthenticated: false }; },
    sync: async () => { order.push('billing'); calls += 1; return calls === 1 ? { synced: false, reason: 'no-cache' } : { synced: true, rows: 40 }; }
  });
  assert.deepEqual(order, ['billing', 'legacy', 'billing']);
  assert.equal(result.rows, 40);
});

test('runCursorSync routes through billing items before tokscale', async () => {
  const seen = [];
  const result = await runCursorSync({
    timeoutMs: 1000,
    billingSync: async ({ runLegacy, timeoutMs }) => { seen.push(timeoutMs); return { synced: true, rows: 2, viaLegacy: typeof runLegacy }; }
  });
  assert.deepEqual(seen, [1000]);
  assert.equal(result.viaLegacy, 'function');
});
