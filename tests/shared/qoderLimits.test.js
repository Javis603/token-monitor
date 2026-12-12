'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  qoderCookie,
  qoderSite,
  qoderUsageUrl,
  qoderUserPlanUrl,
  parseQoderPlanLabel,
  parseQoderUsage,
  fetchQoderLimits
} = require('../../src/shared/providers/qoder/limits');

test('qoderCookie reads settings before env and trims quoted cookies', () => {
  assert.equal(qoderCookie({ QODER_COOKIE: 'env-cookie' }, { qoderCookie: '  "settings-cookie"  ' }), 'settings-cookie');
  assert.equal(qoderCookie({ QODER_COOKIE: '  "env-cookie"  ' }), 'env-cookie');
  assert.equal(qoderCookie({ TOKEN_MONITOR_QODER_COOKIE: 'tm-cookie' }), 'tm-cookie');
  assert.equal(qoderCookie({}), '');
});

test('qoderSite maps global and China dashboard hosts', () => {
  assert.equal(qoderSite({ qoderSite: 'cn' }), 'cn');
  assert.equal(qoderSite({ qoderSite: 'china' }), 'cn');
  assert.equal(qoderSite({ qoderSite: 'https://qoder.com.cn/account/usage' }), 'cn');
  assert.equal(qoderSite({ qoderSite: 'global' }), 'global');
  assert.equal(qoderUsageUrl('cn'), 'https://qoder.com.cn/api/v2/me/usages/big_model_credits');
  assert.equal(qoderUserPlanUrl('cn'), 'https://qoder.com.cn/api/v1/me/userplan');
});

test('parseQoderPlanLabel maps official plan tiers to display labels', () => {
  assert.equal(parseQoderPlanLabel({ data: { plan_tier: 'PLAN_TIER_PRO_PLUS' } }), 'Pro+');
  assert.equal(parseQoderPlanLabel({ data: { subscription: { planTier: 'PLAN_TIER_ULTRA' } } }), 'Ultra');
  assert.equal(parseQoderPlanLabel({ plan_tier: 'PLAN_TIER_FREE' }), 'Community Edition');
  assert.equal(parseQoderPlanLabel({ data: { current_plan: { plan_tier: 'ORGANIZATION_PLAN_TIER_ENTERPRISE' } } }), 'Enterprise');
});

test('parseQoderUsage emits personal and team credits as separate windows', () => {
  const usage = parseQoderUsage({
    totalQuota: {
      quotaSummary: {
        usedValue: 25,
        limitValue: 100,
        remainingValue: 75,
        unit: 'credits'
      }
    },
    sharedQuota: {
      quotaSummary: {
        usedValue: 10,
        limitValue: 50,
        remainingValue: 40,
        unit: 'credits'
      }
    },
    nextResetAt: '2026-08-01T00:00:00Z'
  }, undefined, { planResetsAt: '2026-09-01T00:00:00.000Z' });

  assert.deepEqual(
    usage.windows.map(({ label, used, limit, remaining, resetsAt }) => ({
      label, used, limit, remaining, resetsAt
    })),
    [
      { label: 'Credits', used: 25, limit: 100, remaining: 75, resetsAt: '2026-08-01T00:00:00.000Z' },
      { label: 'Team credits', used: 10, limit: 50, remaining: 40, resetsAt: '2026-09-01T00:00:00.000Z' }
    ]
  );
  assert.equal(usage.windows[0].remainingPercent, 75);
  assert.equal(usage.windows[1].remainingPercent, 80);
});

test('parseQoderUsage accepts data-wrapped usage payloads', () => {
  const usage = parseQoderUsage({
    data: {
      total_quota: {
        quota_summary: {
          used_value: 42,
          limit_value: 100,
          remaining_value: 58,
          unit: 'credits'
        }
      },
      next_reset_at: 1780272000
    }
  });

  assert.deepEqual(
    usage.windows.map(({ label, used, limit, remaining, resetsAt }) => ({
      label, used, limit, remaining, resetsAt
    })),
    [{ label: 'Credits', used: 42, limit: 100, remaining: 58, resetsAt: '2026-06-01T00:00:00.000Z' }]
  );
});

test('parseQoderUsage omits allowances with no limit', () => {
  const usage = parseQoderUsage({
    totalQuota: { quotaSummary: { usedValue: 0, limitValue: 0, remainingValue: 0, unit: 'credits' } },
    sharedQuota: { quotaSummary: { usedValue: 0, limitValue: 0, remainingValue: 0, unit: 'credits' } }
  });
  assert.deepEqual(usage.windows, []);
});

test('fetchQoderLimits returns notConfigured without a cookie', async () => {
  const provider = await fetchQoderLimits({}, { env: {}, now: () => Date.parse('2026-07-06T00:00:00Z') });
  assert.equal(provider.provider, 'qoder');
  assert.equal(provider.source, 'web');
  assert.equal(provider.status, 'notConfigured');
});

const QODER_TEST_COOKIE = 'session=test-cookie';
const quota = (used, limit, remaining) => ({
  quota_summary: { used_value: used, limit_value: limit, remaining_value: remaining, unit: 'credits' }
});

for (const scenario of [
  {
    name: 'keeps personal and team credits as separate windows',
    personal: {
      data: {
        total_quota: quota(25, 100, 75),
        shared_quota: quota(9, 50, 41),
        next_reset_at: '2026-11-22T16:00:00Z'
      }
    },
    shared: { data: { shared_quota: quota(10, 50, 40), next_reset_at: '2026-12-01T00:00:00Z' } },
    expectedWindows: [
      { label: 'Credits', used: 25, limit: 100, remaining: 75, resetsAt: '2026-11-22T16:00:00.000Z' },
      { label: 'Team credits', used: 10, limit: 50, remaining: 40, resetsAt: '2026-12-01T00:00:00.000Z' }
    ]
  },
  {
    name: 'includes the member shared cap instead of the whole organization pool',
    personal: { total_quota: quota(0, 0, 0), nextResetAt: '2026-09-22T16:00:00Z' },
    shared: {
      shared_quota: quota(4478, 20000, 15522),
      organization_pool: { used_value: 7252788, limit_value: 300000000, remaining_value: 292747212 }
    },
    expectedWindows: [
      { label: 'Team credits', used: 4478, limit: 20000, remaining: 15522, resetsAt: null }
    ]
  },
  {
    name: 'accepts matching aliases for a team allowance',
    personal: { total_quota: quota(0, 0, 0) },
    shared: { organizationId: 'org-1', organization_id: 'org-1', sharedQuota: quota(10, 50, 40), shared_quota: quota(10, 50, 40) },
    expectedWindows: [
      { label: 'Team credits', used: 10, limit: 50, remaining: 40, resetsAt: null }
    ]
  },
  {
    name: 'preserves personal credits when no organization quota exists',
    personal: { total_quota: quota(20, 100, 80), nextResetAt: '2026-11-01T00:00:00Z' },
    sharedStatus: 404,
    expectedWindows: [
      { label: 'Credits', used: 20, limit: 100, remaining: 80, resetsAt: '2026-11-01T00:00:00.000Z' }
    ]
  },
  {
    name: 'keeps personal credits when the shared endpoint explicitly reports no organization',
    personal: { total_quota: quota(20, 100, 80) },
    shared: { organization_id: '', shared_quota: null },
    expectedWindows: [
      { label: 'Credits', used: 20, limit: 100, remaining: 80, resetsAt: null }
    ]
  },
  {
    name: 'treats a forbidden shared quota as a personal account',
    personal: { total_quota: quota(20, 100, 80), nextResetAt: '2026-11-01T00:00:00Z' },
    sharedStatus: 403,
    expectedWindows: [
      { label: 'Credits', used: 20, limit: 100, remaining: 80, resetsAt: '2026-11-01T00:00:00.000Z' }
    ]
  },
  {
    name: 'uses the plan renewal date when team credits carry no reset',
    personal: { total_quota: quota(0, 0, 0), nextResetAt: '2026-09-22T16:00:00Z' },
    shared: { shared_quota: quota(4478, 20000, 15522) },
    planResetAt: 1795363200000,
    expectedWindows: [
      { label: 'Team credits', used: 4478, limit: 20000, remaining: 15522, resetsAt: '2026-11-22T16:00:00.000Z' }
    ]
  },
  {
    name: 'does not report full remaining credits when the shared quota service fails',
    personal: { total_quota: quota(0, 0, 0) },
    sharedStatus: 503,
    expectedStatus: 'unavailable'
  },
  {
    name: 'retains last-good credits when the shared quota rejects the session',
    personal: { total_quota: quota(0, 0, 0) },
    sharedStatus: 401,
    expectedStatus: 'unavailable'
  },
  {
    name: 'keeps personal credits when the shared quota rejects the session',
    personal: { total_quota: quota(20, 100, 80), nextResetAt: '2026-11-01T00:00:00Z' },
    sharedStatus: 401,
    expectedWindows: [
      { label: 'Credits', used: 20, limit: 100, remaining: 80, resetsAt: '2026-11-01T00:00:00.000Z' }
    ]
  },
  {
    name: 'omits allowances with no limit',
    personal: { total_quota: quota(0, 0, 0) },
    shared: { shared_quota: quota(0, 0, 0) },
    expectedWindows: []
  },
]) {
  test(`fetchQoderLimits ${scenario.name}`, async () => {
    const provider = await fetchQoderLimits(
      { qoderCookie: QODER_TEST_COOKIE, qoderSite: 'cn' },
      {
        env: {},
        fetch: async (url, init) => {
          assert.equal(init.headers.Cookie, QODER_TEST_COOKIE);
          assert.equal(init.headers.Origin, 'https://qoder.com.cn');
          switch (String(url)) {
            case 'https://qoder.com.cn/api/v2/me/usages/big_model_credits':
              return new Response(JSON.stringify(scenario.personal));
            case 'https://qoder.com.cn/api/v1/me/organization-shared-usages/big_model_credits':
              return new Response(JSON.stringify(scenario.shared || {}), { status: scenario.sharedStatus || 200 });
            case 'https://qoder.com.cn/api/v1/me/userplan':
              return new Response(JSON.stringify({
                plan_tier: 'PLAN_TIER_TEAM',
                ...(scenario.planResetAt ? { next_refresh_date: scenario.planResetAt } : {})
              }));
            default:
              throw new Error(`Unexpected quota URL: ${url}`);
          }
        }
      }
    );
    assert.equal(provider.status, scenario.expectedStatus || 'ok');
    if (scenario.expectedStatus) {
      assert.deepEqual(provider.windows, []);
      return;
    }
    assert.deepEqual(
      provider.windows.map(({ label, used, limit, remaining, resetsAt }) => ({
        label, used, limit, remaining, resetsAt
      })),
      scenario.expectedWindows
    );
    for (const window of provider.windows) {
      assert.equal(window.remainingPercent, Number((100 - window.used / window.limit * 100).toFixed(3)));
    }
  });
}

test('fetchQoderLimits physically aborts a hung request within its configured bound', async () => {
  let signal;
  const provider = await fetchQoderLimits(
    { qoderCookie: 'session=hung' },
    {
      env: {},
      qoderFetchTimeoutMs: 5,
      fetch: async (_url, init) => {
        signal = init.signal;
        return new Promise(() => {});
      }
    }
  );

  assert.equal(provider.status, 'unavailable');
  assert.equal(signal.aborted, true);
});

test('fetchQoderLimits keeps the response body read inside the deadline', async () => {
  let signal;
  const provider = await fetchQoderLimits(
    { qoderCookie: 'session=hung-body' },
    {
      env: {},
      qoderFetchTimeoutMs: 5,
      fetch: async (_url, init) => {
        signal = init.signal;
        return {
          ok: true,
          status: 200,
          json: () => new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          })
        };
      }
    }
  );

  assert.equal(provider.status, 'unavailable');
  assert.equal(signal.aborted, true);
});

// Exercise provider results through the runtime: a single fetch cannot prove
// that an incomplete reading preserves previously displayed quota windows.
for (const scenario of [
  { name: '401', status: 401, partialPersonal: true },
  { name: '401 with inline shared quota', status: 401, partialPersonal: true, inlineShared: true },
  { name: 'missing quota', body: {} },
  { name: 'missing quota with empty organization ID', body: { organization_id: '' } },
  { name: 'null quota without an organization ID field', body: { shared_quota: null } },
  { name: 'null quota for an organization', body: { organization_id: 'org-1', shared_quota: null } },
  { name: 'conflicting organization IDs', body: { organizationId: '', organization_id: 'org-1', sharedQuota: null } },
  { name: 'conflicting organization IDs in a wrapper', body: { data: { organizationId: 'org-1', organization_id: '', shared_quota: null } } },
  { name: 'null and malformed quota aliases', body: { organization_id: '', sharedQuota: null, shared_quota: {} } },
  { name: 'member quota and null aliases', body: { organizationId: '', sharedQuota: quota(5, 50, 45), shared_quota: null } },
  { name: 'conflicting member quotas', body: { sharedQuota: quota(5, 50, 45), shared_quota: quota(10, 50, 40) } },
  { name: 'invalid quota', body: { shared_quota: { quota_summary: { used_value: 'invalid', limit_value: 50 } } } },
  { name: 'null payload', body: null },
  { name: 'explicit zero quota', body: { shared_quota: quota(0, 0, 0) }, clearsTeam: true },
  { name: 'explicitly absent organization', body: { data: { organizationId: '', sharedQuota: null } }, clearsTeam: true },
  { name: 'matching personal aliases', body: { organizationId: '', organization_id: '', sharedQuota: null, shared_quota: null }, clearsTeam: true },
  { name: 'personal-only account', status: 404, clearsTeam: true }
]) {
  test(`Qoder runtime handles ${scenario.name} after a successful team reading`, async () => {
    const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
    let attempt = 0;
    let clock = Date.parse('2026-11-01T00:00:00Z');
    const runtime = createLimitsRuntime({ limitProviders: ['qoder'] }, {
      autoStart: false,
      now: () => clock,
      probeProvider: async () => {
        attempt += 1;
        return [await fetchQoderLimits({ qoderCookie: QODER_TEST_COOKIE }, {
          env: {},
          now: () => clock,
          fetch: async (url) => {
            if (url.includes('/organization-shared-usages/')) {
              return new Response(JSON.stringify(attempt === 1
                ? { shared_quota: quota(10, 50, 40) } : scenario.body ?? null),
              { status: attempt === 1 ? 200 : scenario.status || 200 });
            }
            if (url.endsWith('/userplan')) return new Response(JSON.stringify({ plan_tier: 'PLAN_TIER_TEAM' }));
            return new Response(JSON.stringify({
              total_quota: quota(attempt === 1 ? 20 : 30, 100, attempt === 1 ? 80 : 70),
              ...(scenario.inlineShared ? { shared_quota: quota(0, 50, 50) } : {})
            }));
          }
        })];
      }
    });
    try {
      await runtime.refresh({ provider: 'qoder' }, 'credential-edit');
      const before = runtime.getSnapshot().providers[0];
      assert.deepEqual(before.windows.map((window) => window.label), ['Credits', 'Team credits']);
      clock += 60_000;
      await runtime.refresh({ provider: 'qoder' }, 'credential-edit');
      const after = runtime.getSnapshot().providers[0];
      assert.equal(after.status, scenario.clearsTeam ? 'ok' : 'unavailable');
      assert.equal(after.updatedAt, scenario.clearsTeam ? new Date(clock).toISOString() : before.updatedAt);
      assert.equal(after.windows.find((window) => window.label === 'Credits').used,
        scenario.partialPersonal || scenario.clearsTeam ? 30 : 20);
      if (scenario.clearsTeam) {
        assert.deepEqual(after.windows.map((window) => window.label), ['Credits']);
      } else {
        assert.deepEqual(after.windows.find((window) => window.label === 'Team credits'),
          before.windows.find((window) => window.label === 'Team credits'));
      }
      assert.equal(Object.hasOwn(after, 'invalidateCachedWindowLabels'), false);
    } finally {
      runtime.stop();
    }
  });
}

test('fetchQoderLimits keys the account by its server id across cookie rotations', async () => {
  const { hashKey } = require('../../src/shared/hashKey');
  const fetchWith = (cookie) => fetchQoderLimits({ qoderCookie: cookie }, {
    env: {},
    fetch: async (url) => {
      if (url.includes('/organization-shared-usages/')) {
        return new Response(JSON.stringify({ user_id: 'user-1', shared_quota: quota(10, 50, 40) }));
      }
      if (url.endsWith('/userplan')) return new Response(JSON.stringify({ plan_tier: 'PLAN_TIER_TEAMS' }));
      return new Response(JSON.stringify({ user_id: 'user-1', total_quota: quota(25, 100, 75) }));
    }
  });
  // Only the analytics/session part of the jar rotates on re-login; the account
  // is the same, so its history streams have to stay the same as well.
  const first = await fetchWith('qoderuid=user-1; qoder_session_cookie=first-session');
  const second = await fetchWith('qoderuid=user-1; qoder_session_cookie=second-session');
  assert.equal(first.accountKey, hashKey('qoder', 'global', 'user:user-1'));
  assert.equal(second.accountKey, first.accountKey);
  assert.deepEqual(first.accountKeyAliases, [hashKey('qoder', 'qoderuid=user-1; qoder_session_cookie=first-session')]);
  assert.deepEqual(second.accountKeyAliases, [hashKey('qoder', 'qoderuid=user-1; qoder_session_cookie=second-session')]);
});

test('fetchQoderLimits keeps the same server id apart on the global and China sites', async () => {
  const { hashKey } = require('../../src/shared/hashKey');
  const fetchOn = (site) => fetchQoderLimits({ qoderCookie: 'qoderuid=user-1', qoderSite: site }, {
    env: {},
    fetch: async (url) => {
      if (url.includes('/organization-shared-usages/')) return new Response(null, { status: 404 });
      if (url.endsWith('/userplan')) return new Response(JSON.stringify({}));
      return new Response(JSON.stringify({ user_id: 'user-1', total_quota: quota(25, 100, 75) }));
    }
  });
  const global = await fetchOn('global');
  const china = await fetchOn('cn');
  assert.equal(global.accountKey, hashKey('qoder', 'global', 'user:user-1'));
  assert.equal(china.accountKey, hashKey('qoder', 'cn', 'user:user-1'));
});

test('fetchQoderLimits falls back to the cookie id, then to the cookie hash', async () => {
  const { hashKey } = require('../../src/shared/hashKey');
  const fetchWith = (cookie, body) => fetchQoderLimits({ qoderCookie: cookie }, {
    env: {},
    fetch: async (url) => {
      if (url.includes('/organization-shared-usages/')) return new Response(null, { status: 404 });
      if (url.endsWith('/userplan')) return new Response(JSON.stringify({}));
      return new Response(JSON.stringify({ ...body, total_quota: quota(25, 100, 75) }));
    }
  });
  // A payload without the id still leaves the cookie's own qoderuid.
  const cookieOnly = await fetchWith('qoderuid=user-2; qoder_visitor_id=visitor', {});
  assert.equal(cookieOnly.accountKey, hashKey('qoder', 'global', 'user:user-2'));
  assert.deepEqual(cookieOnly.accountKeyAliases, [hashKey('qoder', 'qoderuid=user-2; qoder_visitor_id=visitor')]);
  // Without either, the whole cookie stays the identity: the historical shape.
  const bare = await fetchWith('qoder_session_cookie=only-session', {});
  assert.equal(bare.accountKey, hashKey('qoder', 'qoder_session_cookie=only-session'));
  assert.equal(Object.hasOwn(bare, 'accountKeyAliases'), false);
});

test('synced Qoder quotas group by site and stable user ID while preserving cookie-only fallback', async () => {
  const { aggregateLimits, publicLimits, syncLimits } = require('../../src/shared/limits/core');
  const now = Date.parse('2026-11-20T10:00:00Z');
  const probe = (userId, session, site = 'global') => fetchQoderLimits({
    qoderCookie: `qoder_session_cookie=${session}`, qoderSite: site
  }, {
    env: {}, now: () => now,
    fetch: async (url) => {
      if (url.includes('/organization-shared-usages/')) return new Response(null, { status: 404 });
      if (url.endsWith('/userplan')) return Response.json({});
      return Response.json({ user_id: userId, total_quota: quota(25, 100, 75) });
    }
  });
  const [a, b, aRelogin, aCn, cookieOnly, otherCookie] = await Promise.all([
    probe('a', 'one'), probe('b', 'two'), probe('a', 'three'), probe('a', 'four', 'cn'),
    probe(undefined, 'five'), probe(undefined, 'six')
  ]);
  const keys = (rows, core = { aggregateLimits, syncLimits }) =>
    core.aggregateLimits(rows.map((row, i) => ({
      deviceId: String(i), limits: core.syncLimits({ providers: [row] })
    })), 0, now).providers.map(row => row.accountKey).sort();

  assert.deepEqual(keys([a, b]), [a.accountKey, b.accountKey].sort());
  assert.deepEqual(keys([a, aRelogin]), [a.accountKey]);
  assert.deepEqual(keys([a, aCn]), [a.accountKey, aCn.accountKey].sort());
  const separateFallbacks = [cookieOnly.accountKey, otherCookie.accountKey].sort();
  assert.deepEqual(keys([
    { ...cookieOnly, accountName: 'Work' }, { ...otherCookie, accountName: 'Personal' }
  ]), separateFallbacks);
  assert.deepEqual(keys([
    { ...cookieOnly, accountName: 'Work' }, { ...otherCookie, accountName: 'Work' }
  ]), separateFallbacks);
  assert.deepEqual(keys([cookieOnly, otherCookie]), separateFallbacks);
  assert.deepEqual(keys([cookieOnly, a]), [cookieOnly.accountKey, a.accountKey].sort());
  assert.deepEqual(keys([{ ...a, updatedAt: new Date(now - 3600000).toISOString() }, cookieOnly]),
    [a.accountKey, cookieOnly.accountKey].sort());

  const { accountKeyPortable: _portable, ...legacyA } = aRelogin;
  assert.deepEqual(keys([legacyA, cookieOnly]), [legacyA.accountKey, cookieOnly.accountKey].sort());
  assert.deepEqual(keys([a, legacyA, b]), [a.accountKey, b.accountKey].sort());
  assert.equal(syncLimits({ providers: [a] }).providers[0].accountKeyPortable, true);
  assert.equal(Object.hasOwn(syncLimits({ providers: [cookieOnly] }).providers[0], 'accountKeyPortable'), false);
  assert.equal(Object.hasOwn(publicLimits({ providers: [a] }).providers[0], 'accountKeyPortable'), false);

  const workerCore = require('../../worker/src/shared/limits/core');
  assert.deepEqual(keys([a, b], workerCore), [a.accountKey, b.accountKey].sort());
  assert.deepEqual(keys([cookieOnly, a], workerCore), [a.accountKey, cookieOnly.accountKey].sort());
  assert.deepEqual(keys([cookieOnly, otherCookie], workerCore), separateFallbacks);
});

for (const [hub, core] of [
  ['Node Hub', require('../../src/shared/limits/core')],
  ['Worker', require('../../worker/src/shared/limits/core')]
]) {
  test(`${hub} keeps unrelated Qoder readings and only hides a uniquely matched cookie alias`, () => {
    const { hashKey } = require('../../src/shared/hashKey');
    const now = Date.parse('2026-11-20T10:00:00Z');
    const base = { provider: 'qoder', source: 'web', region: 'global', status: 'ok',
      updatedAt: new Date(now).toISOString(), windows: [] };
    const fallback = { ...base, accountKey: 'cookie' };
    const portable = { ...base, accountKey: 'portable', accountKeyPortable: true, accountKeyAliases: ['cookie'] };
    const keys = (rows) => core.aggregateLimits(rows.map((row, i) => ({
      deviceId: String(i), limits: core.syncLimits({ providers: [row] })
    })), 0, now).providers.map(row => row.accountKey).sort();

    assert.deepEqual(keys([fallback, fallback]), ['cookie']);
    assert.deepEqual(keys([fallback, { ...fallback, region: 'cn' }]), ['cookie', 'cookie']);
    assert.deepEqual(keys([fallback, portable]), ['portable']);
    assert.deepEqual(keys([fallback, { ...portable, region: 'cn' }]), ['cookie', 'portable']);
    assert.deepEqual(keys([fallback, portable, { ...portable, accountKey: 'another' }]),
      ['another', 'cookie', 'portable']);

    const provisional = hashKey('qoder', 'account-slot', 'default');
    const unresolved = { ...fallback, accountKey: provisional };
    assert.deepEqual(keys([unresolved, unresolved]), [provisional, provisional]);
    assert.deepEqual(keys([unresolved, { ...portable, accountKeyAliases: [provisional] }]),
      [provisional, 'portable'].sort());
  });

  test(`${hub} deduplicates a uniquely matched Qoder alias in multi-account mode`, () => {
    const now = Date.parse('2026-11-21T10:00:00Z');
    const base = { provider: 'qoder', source: 'web', region: 'global', status: 'ok',
      updatedAt: new Date(now).toISOString(), windows: [] };
    const known = { ...base, accountKey: 'K1', accountKeyPortable: true, accountKeyAliases: ['C1'] };
    const peer = { ...base, accountKey: 'K2', accountKeyPortable: true };
    const cookie = { ...base, accountKey: 'C1' };
    const keys = (first, second = peer) => core.aggregateLimits([
      { deviceId: 'new', limits: core.syncLimits({ multiAccountProviders: ['qoder'], providers: [first, second] }) },
      { deviceId: 'old', limits: core.syncLimits({ providers: [cookie] }) }
    ], 0, now).providers.map(row => row.accountKey);

    assert.deepEqual(keys(known), ['K1', 'K2']);
    assert.deepEqual(keys({ ...known, status: 'unavailable' }), ['C1', 'K1', 'K2']);
    assert.deepEqual(keys({ ...known, region: 'cn' }), ['C1', 'K1', 'K2']);
    assert.deepEqual(keys({ ...known, updatedAt: new Date(now - 3600000).toISOString() }), ['C1', 'K1', 'K2']);
    assert.deepEqual(keys(known, { ...peer, accountKeyAliases: ['C1'] }), ['C1', 'K1', 'K2']);
  });

  test(`${hub} retains Qoder aliases across readings of the same account`, () => {
    const now = Date.parse('2026-11-20T10:00:00Z');
    const base = { provider: 'qoder', source: 'web', region: 'global', status: 'ok',
      updatedAt: new Date(now).toISOString(), windows: [] };
    const older = new Date(now - 3600000).toISOString();
    const readings = [
      { ...base, accountKey: 'portable', accountKeyPortable: true, accountKeyAliases: ['cookie-1'], updatedAt: older },
      { ...base, accountKey: 'portable', accountKeyPortable: true, accountKeyAliases: ['cookie-2'] },
      { ...base, accountKey: 'cookie-1', updatedAt: older }
    ];
    const providers = core.aggregateLimits(readings.map((row, i) => ({
      deviceId: String(i), limits: core.syncLimits({ providers: [row] })
    })), 0, now).providers;
    assert.deepEqual(providers.map(row => row.accountKey), ['portable']);
    assert.deepEqual(providers[0].accountKeyAliases, ['cookie-1', 'cookie-2']);
    assert.equal(providers[0].sourceDeviceId, '1');
  });

  test(`${hub} keeps healthy Qoder fallback visible beside a fresh unavailable account`, () => {
    const now = Date.parse('2026-11-20T10:00:00Z');
    const base = {
      provider: 'qoder', source: 'web', region: 'global',
      updatedAt: new Date(now - 60000).toISOString(), windows: []
    };
    const portable = { ...base, accountKey: 'portable', accountKeyPortable: true, accountKeyAliases: ['cookie'], status: 'unavailable' };
    const fallback = { ...base, accountKey: 'cookie', status: 'ok' };
    const rows = (account) => core.aggregateLimits([account, fallback].map((row, i) => ({
      deviceId: String(i), limits: core.syncLimits({ providers: [row] })
    })), 0, now).providers.map(({ accountKey, status, stale }) => ({ accountKey, status, stale }));

    assert.deepEqual(rows(portable), [
      { accountKey: 'cookie', status: 'ok', stale: false },
      { accountKey: 'portable', status: 'unavailable', stale: false }
    ]);
    assert.deepEqual(rows({ ...portable, status: 'ok' }), [
      { accountKey: 'portable', status: 'ok', stale: false }
    ]);
  });
}
