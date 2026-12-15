'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  createMimoManagedAccount,
  fetchMimoLimits: fetchMimoLimitsWithLocalSource,
  normalizeMimoCookieHeader,
  parseMimoBalance,
  parseMimoPlanDetail,
  parseMimoPlanUsage,
  parseMimoProfile
} = require('../../src/shared/providers/mimo/limits');

// These cases predate the local Desktop source and are about the console lane,
// so the reader is declared absent unless a case asks for it: on a machine with
// MiMo Desktop signed in, discovery would add an account and change the request
// and row counts these cases assert.
const noDesktopSession = () => {
  throw Object.assign(new Error('no MiMo Desktop session'), { status: 'notConfigured' });
};
const fetchMimoLimits = (options = {}, deps = {}) => fetchMimoLimitsWithLocalSource(options, {
  readMimoDesktopAccount: noDesktopSession,
  ...deps
});
const { createLimitsCollector } = require('../../src/shared/limits/collector');

const COOKIE = 'unrelated=drop; userId=123; mimo-mi-st_serviceToken=secret; mimo-mi-st_ph=optional';

function response(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function managed(cookieHeader = COOKIE, overrides = {}) {
  return {
    id: 'mimo-1',
    accountKey: 'sha256:mimo-1',
    cookieHeader,
    enabled: true,
    ...overrides
  };
}

// Every funded MiMo account ships a `credits` balance window. The Token Plan
// assertions below are about metered quota only, so they look past it.
function planWindows(provider) {
  return (provider.windows || []).filter((window) => window.metric !== 'credits');
}

test('normalizeMimoCookieHeader keeps only the required MiMo allowlist', () => {
  assert.equal(
    normalizeMimoCookieHeader(COOKIE),
    'mimo-mi-st_ph=optional; mimo-mi-st_serviceToken=secret; userId=123'
  );
  assert.equal(normalizeMimoCookieHeader('userId=123'), '');
  assert.equal(normalizeMimoCookieHeader('mimo-mi-st_serviceToken=secret'), '');
});

test('createMimoManagedAccount rejects incomplete cookies and never preserves unrelated cookies', () => {
  const unnamed = createMimoManagedAccount(COOKIE);
  assert.equal(unnamed.ok, true);
  assert.deepEqual(createMimoManagedAccount('userId=123'), {
    ok: false,
    errorCode: 'missingRequiredCookies',
    missingCookies: ['mimo-mi-st_serviceToken']
  });
  assert.deepEqual(createMimoManagedAccount('mimo-mi-st_serviceToken=secret'), {
    ok: false,
    errorCode: 'missingRequiredCookies',
    missingCookies: ['userId']
  });
  const result = createMimoManagedAccount(COOKIE);
  assert.equal(result.ok, true);
  assert.doesNotMatch(result.account.cookieHeader, /unrelated/);
  assert.match(result.account.accountKey, /^sha256:/);
});

test('createMimoManagedAccount preserves identity when reimported', () => {
  const first = createMimoManagedAccount(COOKIE).account;
  const second = createMimoManagedAccount(
    'mimo-mi-st_serviceToken=other; userId=456', [first]
  );
  assert.equal(second.ok, true);
  const reimported = createMimoManagedAccount(COOKIE, [first]);
  assert.equal(reimported.ok, true);
  assert.equal(reimported.account.id, first.id);
});

// The console moved from platform.xiaomimimo.com (`api-platform_*`) to
// mimo.mi.com (`mimo-mi-st_*`), and the old host now redirects every request.
const LEGACY_COOKIE = 'userId=123; api-platform_serviceToken=old; api-platform_ph=old-ph';

test('a Cookie saved before the console moved keeps its account but needs a new paste', async () => {
  assert.equal(normalizeMimoCookieHeader(LEGACY_COOKIE), 'api-platform_ph=old-ph; api-platform_serviceToken=old; userId=123');
  // A paste from the current console drops any stale names beside it.
  assert.equal(
    normalizeMimoCookieHeader(`${LEGACY_COOKIE}; mimo-mi-st_serviceToken=new`),
    'mimo-mi-st_serviceToken=new; userId=123'
  );
  assert.deepEqual(createMimoManagedAccount(LEGACY_COOKIE), {
    ok: false,
    errorCode: 'missingRequiredCookies',
    missingCookies: ['mimo-mi-st_serviceToken']
  });

  const calls = [];
  const [row] = await fetchMimoLimits({ mimoManagedAccounts: [managed(LEGACY_COOKIE)] }, {
    fetch: async (url) => {
      calls.push(String(url));
      return response({ code: 0, data: { balance: '1' } });
    }
  });
  assert.equal(row.status, 'unauthorized');
  assert.equal(row.accountKey, 'sha256:mimo-1');
  assert.deepEqual(calls, [], 'the old credential is never sent to the new host');
});

test('MiMo parsers match the official balance and Token Plan shapes', () => {
  assert.deepEqual(parseMimoBalance({ data: {
    balance: '25.51', currency: 'usd', cashBalance: '20', giftBalance: '5.51'
  } }), { amount: 25.51, currency: 'USD', cashBalance: 20, giftBalance: 5.51 });
  assert.deepEqual(parseMimoPlanUsage({ data: { monthUsage: { items: [{
    name: 'month_total_token', used: 10, limit: 100, percent: 0.1
  }] } } }), { used: 10, limit: 100, usedPercent: 10 });
  const detail = parseMimoPlanDetail({ data: {
    planCode: 'standard', currentPeriodEnd: '2099-01-01 00:00:00', expired: false
  } }, 0);
  assert.equal(detail.label, 'standard');
  assert.equal(detail.expired, false);
  assert.equal(detail.active, true);
  assert.match(detail.resetsAt, /^2099-01-01T00:00:00/);
  // The profile parse carries the display name beside the address now.
  assert.deepEqual(parseMimoProfile({ data: { email: 'user@example.com' } }), {
    email: 'user@example.com',
    name: ''
  });
});

test('MiMo usage parser reads an over-consumed plan as fully used', () => {
  // MiMo reports `percent` as a 0-1 ratio, and a spent plan overshoots it: the
  // request that exhausts the quota pushes used past limit, so percent lands at
  // 1.005. Reading that as "1% used" rendered an empty plan as 99% left (#292).
  assert.deepEqual(parseMimoPlanUsage({ data: { monthUsage: { items: [{
    name: 'month_total_token', used: 10_050_000, limit: 10_000_000, percent: 1.005
  }] } } }), { used: 10_050_000, limit: 10_000_000, usedPercent: 100 });
  // Same overshoot with no `used` to fall back on.
  assert.deepEqual(parseMimoPlanUsage({ data: { monthUsage: { items: [{
    name: 'month_total_token', limit: 10_000_000, percent: 1.02
  }] } } }), { used: null, limit: 10_000_000, usedPercent: 100 });
});

test('MiMo usage parser prefers used/limit over the reported ratio', () => {
  assert.deepEqual(parseMimoPlanUsage({ data: { monthUsage: { items: [{
    name: 'month_total_token', used: 25, limit: 100, percent: 0.9
  }] } } }), { used: 25, limit: 100, usedPercent: 25 });
});

test('MiMo usage parser selects only the exact month_total_token item', () => {
  assert.deepEqual(parseMimoPlanUsage({ data: { monthUsage: { items: [
    { name: 'model_a', used: 10, limit: 100 },
    { name: 'MONTH_TOTAL_TOKEN', used: 30, limit: 1000 },
    { name: 'model_b', used: 20, limit: 200 }
  ] } } }), { used: 30, limit: 1000, usedPercent: 3 });
});

test('MiMo plan detail requires explicit activation evidence', () => {
  const now = Date.parse('2026-07-12T00:00:00Z');
  const defaultPlan = parseMimoPlanDetail({ data: {
    planCode: 'default', currentPeriodEnd: '2099-01-01 00:00:00'
  } }, now);
  assert.equal(defaultPlan.active, false);
  assert.equal(defaultPlan.expired, false);

  const labelOnly = parseMimoPlanDetail({ data: { planCode: 'standard' } }, now);
  assert.equal(labelOnly.active, false);

  assert.equal(parseMimoPlanDetail({ data: { status: 'active', planCode: 'standard' } }, now).active, true);
  assert.equal(parseMimoPlanDetail({ data: {
    planCode: 'standard', currentPeriodEnd: '2099-01-01 00:00:00'
  } }, now).active, true);
});

test('MiMo negative statuses never become active', () => {
  for (const status of ['not_active', 'not_available', 'not_valid', 'unknown']) {
    const detail = parseMimoPlanDetail({ data: {
      status,
      planCode: 'standard',
      currentPeriodEnd: '2099-01-01 00:00:00'
    } });
    assert.equal(detail.active, false);
    assert.equal(detail.expired, false);
  }
});

test('MiMo boolean inactive flag blocks future-period activation', () => {
  const detail = parseMimoPlanDetail({ data: {
    planCode: 'standard',
    active: false,
    currentPeriodEnd: '2099-01-01 00:00:00'
  } });
  assert.equal(detail.active, false);
  assert.equal(detail.expired, false);
});

test('fetchMimoLimits requests fixed official endpoints concurrently with minimized cookies', async () => {
  const calls = [];
  const result = await fetchMimoLimits({ mimoManagedAccounts: [managed()] }, {
    now: () => Date.parse('2026-07-11T00:00:00Z'),
    fetch: async (url, init) => {
      calls.push({ url, cookie: init.headers.Cookie });
      assert.equal(init.redirect, 'manual');
      if (url.endsWith('/balance')) return response({ code: 0, data: { balance: '25.51', currency: 'USD' } });
      if (url.endsWith('/userProfile')) return response({ code: 0, data: { email: 'user@example.com' } });
      if (url.endsWith('/tokenPlan/detail')) return response({ code: 0, data: { planCode: 'standard', currentPeriodEnd: '2099-01-01 00:00:00', expired: false } });
      return response({ code: 0, data: { monthUsage: { items: [{ name: 'month_total_token', used: 10, limit: 100, percent: 0.1 }] } } });
    }
  });
  assert.equal(result.length, 1);
  assert.equal(result[0].status, 'ok');
  assert.equal(planWindows(result[0])[0].usedPercent, 10);
  // `/api/v1/usage` joins the fixed set: the wallet row states what the console
  // reports as spent, and the ledger derives the two periods it cannot.
  assert.deepEqual(calls.map(({ url }) => `${new URL(url).origin}${new URL(url).pathname}`).sort(), [
    'balance', 'tokenPlan/detail', 'tokenPlan/usage', 'usage', 'userProfile'
  ].map((endpoint) => `https://mimo.mi.com/platform/api/v1/${endpoint}`));
  assert.equal(result[0].accountEmail, 'user@example.com');
  // The row is named by the account's own key, so two accounts of one provider
  // stay distinguishable without an address to name them by.
  assert.equal(result[0].accountName, 'MiMo mimo1');
  for (const call of calls) {
    assert.equal(call.cookie, 'mimo-mi-st_ph=optional; mimo-mi-st_serviceToken=secret; userId=123');
  }
});

test('fetchMimoLimits reports an exhausted Token Plan as 0% left', async () => {
  const [provider] = await fetchMimoLimits({ mimoManagedAccounts: [managed()] }, {
    fetch: async (url) => {
      if (url.endsWith('/balance')) return response({ code: 0, data: { balance: '0.34', currency: 'USD' } });
      if (url.endsWith('/tokenPlan/detail')) return response({ code: 0, data: {
        planCode: 'MiMo Lite', status: 'active', currentPeriodEnd: '2099-01-01 00:00:00'
      } });
      if (url.endsWith('/tokenPlan/usage')) return response({ code: 0, data: {
        monthUsage: { items: [{
          name: 'month_total_token', used: 10_050_000, limit: 10_000_000, percent: 1.005
        }] }
      } });
      return response({ code: 0, data: {} });
    }
  });
  const [plan] = planWindows(provider);
  assert.equal(plan.usedPercent, 100);
  assert.equal(plan.remainingPercent, 0);
  assert.equal(plan.remaining, 0);
  assert.equal(provider.balance.planPercent, 100);
});

test('fetchMimoLimits keeps balance when optional Token Plan endpoints fail', async () => {
  const [provider] = await fetchMimoLimits({ mimoManagedAccounts: [managed()] }, {
    fetch: async (url) => url.endsWith('/balance')
      ? response({ code: 0, data: { balance: '7.51', currency: 'CNY' } })
      : response({}, 500)
  });
  assert.equal(provider.status, 'ok');
  assert.equal(provider.balance.amount, 7.51);
  assert.deepEqual(planWindows(provider), []);
});

test('fetchMimoLimits does not synthesize a Token Plan from zero-valued no-plan responses', async () => {
  const [provider] = await fetchMimoLimits({ mimoManagedAccounts: [managed()] }, {
    fetch: async (url) => {
      if (url.endsWith('/balance')) return response({ code: 0, data: { balance: '0', currency: 'USD' } });
      if (url.endsWith('/tokenPlan/detail')) return response({ code: 0, data: { expired: false } });
      return response({ code: 0, data: { monthUsage: { items: [{ used: 0, limit: 0, percent: 0 }] } } });
    }
  });
  assert.equal(provider.status, 'ok');
  assert.deepEqual(planWindows(provider), []);
  assert.equal(provider.balance.amount, 0);
  assert.equal(provider.balance.planUsed, null);
  assert.equal(provider.balance.planLimit, null);
  assert.equal(provider.balance.planPercent, null);
  assert.equal(provider.balance.planStatus, null);
});

test('fetchMimoLimits does not activate a default plan with positive quota', async () => {
  const [provider] = await fetchMimoLimits({ mimoManagedAccounts: [managed()] }, {
    fetch: async (url) => {
      if (url.endsWith('/balance')) return response({ code: 0, data: { balance: '9.73', currency: 'CNY' } });
      if (url.endsWith('/tokenPlan/detail')) return response({ code: 0, data: {
        planCode: 'default', status: 'active', currentPeriodEnd: '2099-01-01 00:00:00'
      } });
      if (url.endsWith('/tokenPlan/usage')) return response({ code: 0, data: {
        monthUsage: { items: [{ name: 'month_total_token', used: 1000, limit: 1000, percent: 1 }] }
      } });
      return response({ code: 0, data: {} });
    }
  });
  assert.equal(planWindows(provider).length, 0);
  assert.equal(provider.balance.planUsed, null);
  assert.equal(provider.balance.planLimit, null);
  assert.equal(provider.balance.planPercent, null);
  assert.equal(provider.balance.planStatus, null);
  assert.equal(provider.accountLabel, 'Console');
});

test('MiMo no-plan code takes priority over active status', () => {
  const detail = parseMimoPlanDetail({ data: {
    planCode: 'default',
    status: 'active',
    currentPeriodEnd: '2099-01-01 00:00:00'
  } });
  assert.equal(detail.active, false);
  assert.equal(detail.expired, false);
});

test('fetchMimoLimits does not infer a Token Plan from quota without detail evidence', async () => {
  const [provider] = await fetchMimoLimits({ mimoManagedAccounts: [managed()] }, {
    fetch: async (url) => {
      if (url.endsWith('/balance')) return response({ code: 0, data: { balance: '9.73', currency: 'CNY' } });
      if (url.endsWith('/tokenPlan/detail')) return response({ code: 0, data: {} });
      if (url.endsWith('/tokenPlan/usage')) return response({ code: 0, data: {
        monthUsage: { items: [{ name: 'month_total_token', used: 0, limit: 1000, percent: 0 }] }
      } });
      return response({ code: 0, data: {} });
    }
  });
  assert.equal(planWindows(provider).length, 0);
});

test('fetchMimoLimits activates an explicitly active Token Plan', async () => {
  const [provider] = await fetchMimoLimits({ mimoManagedAccounts: [managed()] }, {
    fetch: async (url) => {
      if (url.endsWith('/balance')) return response({ code: 0, data: { balance: '9.73', currency: 'CNY' } });
      if (url.endsWith('/tokenPlan/detail')) return response({ code: 0, data: {
        status: 'active', planCode: 'standard'
      } });
      if (url.endsWith('/tokenPlan/usage')) return response({ code: 0, data: {
        monthUsage: { items: [{ name: 'month_total_token', used: 100, limit: 1000, percent: 0.1 }] }
      } });
      return response({ code: 0, data: {} });
    }
  });
  assert.equal(planWindows(provider).length, 1);
  assert.equal(planWindows(provider)[0].remainingPercent, 90);
  assert.equal(provider.balance.planUsed, 100);
  assert.equal(provider.balance.planLimit, 1000);
});

test('fetchMimoLimits keeps an explicitly active exhausted plan at zero remaining', async () => {
  const [provider] = await fetchMimoLimits({ mimoManagedAccounts: [managed()] }, {
    fetch: async (url) => {
      if (url.endsWith('/balance')) return response({ code: 0, data: { balance: '9.73', currency: 'CNY' } });
      if (url.endsWith('/tokenPlan/detail')) return response({ code: 0, data: {
        status: 'subscribed', planCode: 'standard'
      } });
      if (url.endsWith('/tokenPlan/usage')) return response({ code: 0, data: {
        monthUsage: { items: [{ name: 'month_total_token', used: 1000, limit: 1000, percent: 1 }] }
      } });
      return response({ code: 0, data: {} });
    }
  });
  assert.equal(planWindows(provider)[0].remaining, 0);
  assert.equal(planWindows(provider)[0].remainingPercent, 0);
});

test('fetchMimoLimits keeps expired Token Plan behavior', async () => {
  const [provider] = await fetchMimoLimits({ mimoManagedAccounts: [managed()] }, {
    fetch: async (url) => {
      if (url.endsWith('/balance')) return response({ code: 0, data: { balance: '9.73', currency: 'CNY' } });
      if (url.endsWith('/tokenPlan/detail')) return response({ code: 0, data: {
        planCode: 'standard', currentPeriodEnd: '2020-01-01 00:00:00'
      } });
      if (url.endsWith('/tokenPlan/usage')) return response({ code: 0, data: {
        monthUsage: { items: [{ name: 'month_total_token', used: 1000, limit: 1000, percent: 1 }] }
      } });
      return response({ code: 0, data: {} });
    }
  });
  assert.equal(planWindows(provider).length, 0);
  assert.equal(provider.balance.planStatus, 'expired');
});

test('MiMo no-plan code never becomes expired', () => {
  const detail = parseMimoPlanDetail({ data: {
    planCode: 'default',
    status: 'expired',
    currentPeriodEnd: '2020-01-01 00:00:00'
  } });
  assert.equal(detail.active, false);
  assert.equal(detail.expired, false);
});

test('MiMo no-plan status fields override a historical plan label', () => {
  for (const field of ['status', 'state', 'subscriptionStatus']) {
    const detail = parseMimoPlanDetail({ data: {
      planCode: 'standard',
      [field]: 'default',
      currentPeriodEnd: '2020-01-01 00:00:00'
    } });
    assert.equal(detail.active, false);
    assert.equal(detail.expired, false);
  }
});

test('MiMo usage parser returns empty quota when total item is absent', () => {
  assert.deepEqual(parseMimoPlanUsage({ data: { monthUsage: {
    percent: 0.5,
    items: [
      { name: 'model_a', used: 10, limit: 100 },
      { name: 'model_b', used: 20, limit: 200 }
    ]
  } } }), { used: null, limit: null, usedPercent: null });
});

test('MiMo usage parser preserves direct month quota compatibility', () => {
  assert.deepEqual(parseMimoPlanUsage({ data: { monthUsage: {
    used: 20,
    limit: 200,
    percent: 0.1,
    items: []
  } } }), { used: 20, limit: 200, usedPercent: 10 });
});

test('fetchMimoLimits rejects a successful-looking response without a balance', async () => {
  const [provider] = await fetchMimoLimits({ mimoManagedAccounts: [managed()] }, {
    fetch: async () => response({ code: 0, data: {} })
  });
  assert.equal(provider.status, 'unavailable');
});

test('fetchMimoLimits maps an expired browser session to unauthorized', async () => {
  const [provider] = await fetchMimoLimits({ mimoManagedAccounts: [managed()] }, {
    fetch: async () => response({}, 401)
  });
  assert.equal(provider.status, 'unauthorized');
  assert.equal(provider.accountLabel, 'Console');
});

test('fetchMimoLimits maps string auth codes to unauthorized', async () => {
  const [provider] = await fetchMimoLimits({ mimoManagedAccounts: [managed()] }, {
    fetch: async () => response({ code: '401', message: 'expired' })
  });
  assert.equal(provider.status, 'unauthorized');
});

test('fetchMimoLimits returns one row per enabled account and skips disabled accounts', async () => {
  const accounts = [managed(COOKIE), managed('userId=456; mimo-mi-st_serviceToken=second', {
    id: 'mimo-2', accountKey: 'sha256:mimo-2', enabled: false
  })];
  const result = await fetchMimoLimits({ mimoManagedAccounts: accounts }, {
    fetch: async (url) => url.endsWith('/balance')
      ? response({ code: 0, data: { balance: '1', currency: 'USD' } })
      : response({ code: 0, data: {} })
  });
  assert.equal(result.length, 1);
  assert.equal(result[0].accountKey, 'sha256:mimo-1');
});

test('fetchMimoLimits refresh scope probes only the requested account', async () => {
  const accounts = [
    managed(COOKIE),
    managed('userId=456; mimo-mi-st_serviceToken=second', {
      id: 'mimo-2', accountKey: 'sha256:mimo-2'
    })
  ];
  const cookies = [];
  const result = await fetchMimoLimits({
    mimoManagedAccounts: accounts,
    limitRefreshScope: { provider: 'mimo', accountKey: 'sha256:mimo-2' }
  }, {
    fetch: async (url, init) => {
      cookies.push(init.headers.Cookie);
      return url.endsWith('/balance')
        ? response({ code: 0, data: { balance: '1', currency: 'USD' } })
        : response({ code: 0, data: {} });
    }
  });

  assert.equal(result.length, 1);
  assert.equal(result[0].accountKey, 'sha256:mimo-2');
  assert.ok(cookies.length > 0);
  assert.ok(cookies.every((cookie) => cookie.includes('userId=456')));
});

test('fetchMimoLimits fails closed for a provider-only scope with multiple accounts', async () => {
  const accounts = [
    managed(COOKIE),
    managed('userId=456; mimo-mi-st_serviceToken=second', {
      id: 'mimo-2', accountKey: 'sha256:mimo-2'
    })
  ];
  let fetchCalls = 0;

  await assert.rejects(fetchMimoLimits({
    mimoManagedAccounts: accounts,
    limitRefreshScope: { provider: 'mimo' }
  }, {
    fetch: async () => {
      fetchCalls += 1;
      return response({ code: 0, data: {} });
    }
  }), /requires an account identifier/);

  assert.equal(fetchCalls, 0);
});

test('LimitsRuntime compatibility distinguishes provider-wide and account-scoped MiMo refreshes', async () => {
  const accounts = [
    managed(COOKIE),
    managed('userId=456; mimo-mi-st_serviceToken=second', {
      id: 'mimo-2', accountKey: 'sha256:mimo-2'
    })
  ];
  let fetchCalls = 0;
  const cookies = [];
  const oldAt = '2026-07-20T00:00:00.000Z';
  const collector = createLimitsCollector({
    limitsEnabled: true,
    limitProviders: 'mimo',
    mimoManagedAccounts: accounts,
    previousLimits: {
      updatedAt: oldAt,
      refreshMs: 300000,
      providers: accounts.map((account) => ({
        provider: 'mimo',
        accountKey: account.accountKey,
        status: 'ok',
        updatedAt: oldAt,
        windows: []
      }))
    }
  }, {
    // This path builds its own deps through the collector, so the absent reader
    // is declared here too; otherwise a machine with MiMo Desktop signed in adds
    // its own account to every assertion below.
    readMimoDesktopAccount: noDesktopSession,
    fetch: async (url, init) => {
      fetchCalls += 1;
      cookies.push(init.headers.Cookie);
      return url.endsWith('/balance')
        ? response({ code: 0, data: { balance: '1', currency: 'USD' } })
        : response({ code: 0, data: {} });
    }
  });

  const full = await collector.refreshScope({ provider: 'mimo' });
  assert.deepEqual(
    full.providers.map((provider) => provider.accountKey),
    ['sha256:mimo-1', 'sha256:mimo-2']
  );
  assert.ok(fetchCalls > 0);
  assert.ok(cookies.some((cookie) => cookie.includes('userId=123')));
  assert.ok(cookies.some((cookie) => cookie.includes('userId=456')));
  const firstAccountUpdatedAt = full.providers[0].updatedAt;
  cookies.length = 0;

  const summary = await collector.refreshScope({
    provider: 'mimo',
    accountKey: 'sha256:mimo-2'
  });
  assert.deepEqual(
    summary.providers.map((provider) => provider.accountKey),
    ['sha256:mimo-1', 'sha256:mimo-2']
  );
  assert.equal(summary.providers[0].updatedAt, firstAccountUpdatedAt);
  assert.ok(cookies.length > 0);
  assert.ok(cookies.every((cookie) => cookie.includes('userId=456')));
});

test('fetchMimoLimits starts managed accounts in parallel', async () => {
  const accounts = [
    managed(COOKIE),
    managed('userId=456; mimo-mi-st_serviceToken=second', {
      id: 'mimo-2', accountKey: 'sha256:mimo-2'
    })
  ];
  let balanceStarts = 0;
  let releaseBalances;
  const balanceGate = new Promise((resolve) => { releaseBalances = resolve; });
  const pending = fetchMimoLimits({ mimoManagedAccounts: accounts }, {
    fetch: async (url) => {
      if (url.endsWith('/balance')) {
        balanceStarts += 1;
        await balanceGate;
        return response({ code: 0, data: { balance: '1', currency: 'USD' } });
      }
      return response({ code: 0, data: {} });
    }
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(balanceStarts, 2);
  releaseBalances();
  const result = await pending;
  assert.equal(result.length, 2);
});

test('fetchMimoLimits times out one account without blocking the others', async () => {
  const accounts = [
    managed(COOKIE),
    managed('userId=456; mimo-mi-st_serviceToken=second', {
      id: 'mimo-2', accountKey: 'sha256:mimo-2'
    })
  ];
  let timerCount = 0;
  const result = await fetchMimoLimits({ mimoManagedAccounts: accounts }, {
    accountTimeoutMs: 10,
    setTimeout: (callback) => {
      timerCount += 1;
      if (timerCount === 1) queueMicrotask(callback);
      return timerCount;
    },
    clearTimeout: () => {},
    fetch: async (_url, init) => {
      if (init.headers.Cookie.includes('userId=123')) return new Promise(() => {});
      return response({ code: 0, data: { balance: '2', currency: 'USD' } });
    }
  });
  assert.equal(result.length, 2);
  assert.equal(result.find((provider) => provider.accountKey === 'sha256:mimo-1').status, 'unavailable');
  assert.equal(result.find((provider) => provider.accountKey === 'sha256:mimo-2').status, 'ok');
});

test('MiMo exposes the balance as a credits window alongside the token plan', async () => {
  const [provider] = await fetchMimoLimits({ mimoManagedAccounts: [managed()] }, {
    now: () => Date.parse('2026-07-26T00:00:00Z'),
    fetch: async (url) => {
      if (url.endsWith('/balance')) return response({ code: 0, data: { balance: '12.50', currency: 'CNY' } });
      if (url.endsWith('/userProfile')) return response({ code: 0, data: { email: 'user@example.com' } });
      if (url.endsWith('/tokenPlan/detail')) return response({ code: 0, data: { planCode: 'standard', currentPeriodEnd: '2099-01-01 00:00:00', expired: false } });
      return response({ code: 0, data: { monthUsage: { items: [{ name: 'month_total_token', used: 22, limit: 100, percent: 0.22 }] } } });
    }
  });

  const plan = provider.windows.find((window) => window.label === 'Token Plan');
  const balance = provider.windows.find((window) => window.metric === 'credits');

  // The token plan is a real metered quota and keeps its percentage.
  assert.ok(plan);
  assert.equal(plan.usedPercent, 22);

  // The balance is money and carries no wire percentage.
  assert.ok(balance);
  assert.equal(balance.kind, 'billing');
  assert.equal(balance.label, 'Balance');
  assert.equal(balance.remaining, provider.balance.amount);
  assert.equal(balance.currency, provider.balance.currency);
  assert.equal(balance.usedPercent, null);
  assert.equal(balance.remainingPercent, null);
});

test('MiMo without a token plan still exposes the balance window', async () => {
  const [provider] = await fetchMimoLimits({ mimoManagedAccounts: [managed()] }, {
    fetch: async (url) => url.endsWith('/balance')
      ? response({ code: 0, data: { balance: '7.51', currency: 'CNY' } })
      : response({}, 500)
  });

  assert.equal(provider.windows.length, 1);
  assert.equal(provider.windows[0].metric, 'credits');
  assert.equal(provider.windows[0].remaining, 7.51);
});
