'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { hashKey } = require('../../src/shared/hashKey');
const { limitFailureDetail } = require('../../src/shared/limits/failureDetail');
const {
  TRUSTEDROUTER_CREDITS_URL,
  TRUSTEDROUTER_KEY_URL,
  fetchTrustedRouterLimits,
  trustedrouterToken
} = require('../../src/shared/providers/trustedrouter/limits');

const NOW = Date.parse('2026-12-28T12:00:00.000Z');
const API_KEY = 'sk-tr-fixture';

function setup(answers) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, headers: init.headers });
    const answer = answers[url];
    if (answer instanceof Error) throw answer;
    const [status, body] = answer || [404, {}];
    return { ok: status === 200, status, json: async () => body, headers: { get: () => null } };
  };
  return { calls, read: (options = { trustedrouterApiKey: API_KEY }, env = {}) =>
    fetchTrustedRouterLimits(options, { env, fetch, now: () => NOW }) };
}

const windowsOf = (provider) => provider.windows.map(({ kind, label, used, limit, remaining, resetsAt }) =>
  [kind, label, used, limit, remaining, resetsAt]);

test('trustedrouterToken prefers explicit, then Token Monitor env, then standard env', () => {
  const env = { TOKEN_MONITOR_TRUSTEDROUTER_API_KEY: 'tm', TRUSTEDROUTER_API_KEY: 'std' };
  assert.equal(trustedrouterToken(env, '"explicit"'), 'explicit');
  assert.equal(trustedrouterToken(env), 'tm');
  assert.equal(trustedrouterToken({ TRUSTEDROUTER_API_KEY: "'std'" }), 'std');
  assert.equal(trustedrouterToken({ OPENROUTER_API_KEY: 'other' }), '');
});

test('each cap a key has is a window of its own and an ordinary key never asks for credits', async () => {
  const { calls, read } = setup({
    [TRUSTEDROUTER_KEY_URL]: [200, { data: {
      management: false,
      limit: 200, limit_remaining: 148, usage: 50, usage_daily: 3, usage_weekly: 12, usage_monthly: 40,
      limit_daily: 10, limit_daily_remaining: 7, limit_daily_resets_at: '2026-12-29T00:00:00Z',
      limit_weekly: 30, limit_weekly_remaining: null, limit_weekly_resets_at: '2027-01-04T00:00:00Z',
      limit_monthly: null
    } }]
  });
  const provider = await read();
  assert.equal(provider.status, 'ok');
  assert.equal(provider.accountKey, hashKey('trustedrouter', API_KEY));
  assert.deepEqual(windowsOf(provider), [
    ['session', 'Daily limit', 3, 10, 7, '2026-12-29T00:00:00.000Z'],
    // No remaining figure: the period's spend stands in for it.
    ['weekly', 'Weekly limit', 12, 30, 18, '2027-01-04T00:00:00.000Z'],
    // Two dollars are reserved by running requests, so used is above `usage`.
    ['billing', 'API key limit', 52, 200, 148, null]
  ]);
  const { amount, currency, todaySpend, weekSpend, monthSpend, allTimeSpend } = provider.balance;
  assert.deepEqual([amount, currency, todaySpend, weekSpend, monthSpend, allTimeSpend], [null, 'USD', 3, 12, 40, 50]);
  assert.deepEqual(calls.map(({ url }) => url), [TRUSTEDROUTER_KEY_URL]);
  assert.equal(calls[0].headers.Authorization, `Bearer ${API_KEY}`);
  assert.equal(calls[0].headers['X-Title'], 'Token Monitor');
});

test('a key without caps reports its spend and no window', async () => {
  const provider = await setup({ [TRUSTEDROUTER_KEY_URL]: [200, { data: { limit: null, usage: 1.5 } }] }).read();
  assert.equal(provider.status, 'ok');
  assert.deepEqual(provider.windows, []);
  assert.equal(provider.balance.allTimeSpend, 1.5);
});

test('a management key also shows the credits that running requests have not reserved', async () => {
  const { calls, read } = setup({
    [TRUSTEDROUTER_KEY_URL]: [200, { data: { management: true, usage: 0 } }],
    [TRUSTEDROUTER_CREDITS_URL]: [200, { data: { total_credits: 100, total_usage: 60, reserved: 10, available: 30 } }]
  });
  const provider = await read();
  assert.equal(provider.planLabel, 'Management');
  assert.equal(provider.balance.amount, 30);
  assert.equal(provider.windows.length, 1);
  const [credits] = provider.windows;
  assert.deepEqual([credits.metric, credits.used, credits.limit, credits.remaining, credits.usedPercent], ['credits', 70, 100, 30, 70]);
  assert.deepEqual(calls.map(({ url }) => url), [TRUSTEDROUTER_KEY_URL, TRUSTEDROUTER_CREDITS_URL]);
});

test('the key reading survives credits that cannot be read', async () => {
  for (const answer of [[403, {}], [500, {}], [200, {}], new Error('offline')]) {
    const provider = await setup({
      [TRUSTEDROUTER_KEY_URL]: [200, { data: { management: true, usage: 2, limit: 5, limit_remaining: 3 } }],
      [TRUSTEDROUTER_CREDITS_URL]: answer
    }).read();
    assert.equal(provider.status, 'ok');
    assert.deepEqual(provider.windows.map(({ label }) => label), ['API key limit']);
    assert.equal(provider.balance.amount, null);
  }
});

test('the key reading survives credits that never answer', async () => {
  const failures = [];
  const fetch = (url, { signal }) => (url === TRUSTEDROUTER_KEY_URL
    ? Promise.resolve({ ok: true, status: 200, headers: { get: () => null },
      json: async () => ({ data: { management: true, limit: 20, limit_remaining: 5 } }) })
    : new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
  const provider = await fetchTrustedRouterLimits({ trustedrouterApiKey: API_KEY },
    {
      env: {},
      fetch,
      now: () => NOW,
      trustedrouterCreditsTimeoutMs: 20,
      noteLimitFailure: (error, meta) => failures.push(limitFailureDetail(error, meta))
    });
  assert.equal(provider.status, 'ok');
  assert.deepEqual(provider.windows.map(({ label }) => label), ['API key limit']);
  assert.deepEqual(failures, [{ source: 'api', stage: 'credits', kind: 'timeout' }]);
});

test('failures of the key endpoint keep the account and name the reason', async () => {
  for (const [answer, status] of [
    [[401, {}], 'unauthorized'], [[429, {}], 'sourceRateLimited'], [[503, {}], 'unavailable'],
    [[200, {}], 'unavailable'], [new Error('offline'), 'unavailable']
  ]) {
    const provider = await setup({ [TRUSTEDROUTER_KEY_URL]: answer }).read();
    assert.equal(provider.status, status);
    assert.equal(provider.accountKey, hashKey('trustedrouter', API_KEY));
    assert.deepEqual(provider.windows, []);
  }
});

test('no key means no request', async () => {
  const { calls, read } = setup({});
  assert.equal((await read({}, { OPENROUTER_API_KEY: 'other' })).status, 'notConfigured');
  assert.deepEqual(calls, []);
});
