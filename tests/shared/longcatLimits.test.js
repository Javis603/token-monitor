'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  fetchLongCatLimits,
  longcatToken,
  parseIsoDateTime,
  parseTokenPack
} = require('../../src/shared/providers/longcat/limits');

const TOKEN = 'test-passport-token';

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

// Shapes captured from the live console on 2026-12-23 (pay-as-you-go balance
// exhausted, one 10M gift token pack expiring 2027-01-21).
const USER_BODY = {
  code: 0,
  message: 'success',
  data: { userId: 1234512345, uid: 6789067890, name: 'Test User', email: '', loginStatus: 1, token: TOKEN }
};

const USAGE_BODY = {
  code: 0,
  msg: 'success',
  data: {
    paygoBalanceCent: 0,
    paygoStatus: 'NORMAL',
    rechargeEnabled: true,
    statusTip: '账户余额已耗尽，请及时充值以确保 API 正常使用',
    paygoBalance: { primary: { currency: 'CNY', amount: '0.00' }, secondary: null },
    exchangeRate: 6.8
  }
};

const PACKS_BODY = {
  code: 0,
  msg: 'success',
  data: {
    currentLot: {
      lotId: 1001,
      grantCategory: 'GIFT',
      source: 'FREE_PACK',
      modelScope: '{"models":["ALL"],"skuCode":"test-sku"}',
      bizOrderNo: 'CEP-TEST-ORDER',
      remainingToken: 10000000,
      consumedToken: 0,
      selectedConsumedToken: 0,
      frozenToken: 0,
      totalToken: 10000000,
      consumedRatio: 0.0,
      effectiveTime: '2026-12-22 11:45:13',
      expireTime: '2027-01-21 11:45:13',
      neverExpires: null,
      remainSeconds: 2513196,
      consumeOrder: 1,
      status: 'ACTIVE'
    },
    otherLots: []
  }
};

function stubFetch({ user = USER_BODY, usage = USAGE_BODY, packs = PACKS_BODY, status = {} } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, init });
    if (url.endsWith('/api/v1/user-current')) {
      return jsonResponse(user, status.user ?? 200);
    }
    if (url.endsWith('/api-usage/summary')) {
      return jsonResponse(usage, status.usage ?? 200);
    }
    if (url.endsWith('/token-packs/summary')) {
      return jsonResponse(packs, status.packs ?? 200);
    }
    return jsonResponse({}, 404);
  };
  return { fetch, calls };
}

test('longcatToken accepts a bare token, a cookie fragment, or a full header', () => {
  assert.equal(longcatToken({}, TOKEN), TOKEN);
  assert.equal(longcatToken({}, `passport_token_key=${TOKEN}`), TOKEN);
  assert.equal(longcatToken({}, `a=1; passport_token_key=${TOKEN}; b=2`), TOKEN);
  assert.equal(longcatToken({}, `cookie: passport_token_key=${TOKEN}`), TOKEN);
  assert.equal(longcatToken({}, { longcatToken: TOKEN }), TOKEN);
  assert.equal(longcatToken({ LONGCAT_TOKEN: TOKEN }, ''), TOKEN);
  assert.equal(longcatToken({ TOKEN_MONITOR_LONGCAT_TOKEN: `passport_token_key=${TOKEN}` }, ''), TOKEN);
  assert.equal(longcatToken({}, ''), '');
});

test('parseIsoDateTime reads the console UTC+8 wall clock', () => {
  assert.equal(parseIsoDateTime('2027-01-21 11:45:13'), '2027-01-21T03:45:13.000Z');
  assert.equal(parseIsoDateTime('2027-01-21T11:45:13'), '2027-01-21T03:45:13.000Z');
  assert.equal(parseIsoDateTime(''), null);
  assert.equal(parseIsoDateTime('not a date'), null);
});

test('parseTokenPack maps remaining/total and the expiry', () => {
  const pack = parseTokenPack(PACKS_BODY.data.currentLot, 'Gift tokens');
  assert.equal(pack.remaining, 10000000);
  assert.equal(pack.limit, 10000000);
  assert.equal(pack.usedPercent, 0);
  assert.equal(pack.resetsAt, '2027-01-21T03:45:13.000Z');
  assert.equal(parseTokenPack({ totalToken: 5 }, 'x'), null);
});

test('fetchLongCatLimits maps pay-as-you-go balance and token packs', async () => {
  const { fetch, calls } = stubFetch();
  const row = await fetchLongCatLimits(
    { longcatToken: TOKEN },
    { fetch, now: () => Date.parse('2026-12-23T00:00:00Z') }
  );

  assert.equal(row.provider, 'longcat');
  assert.equal(row.source, 'web');
  assert.equal(row.status, 'ok');
  assert.equal(row.accountKey, 'sha256:' + row.accountKey.split(':')[1]);
  assert.ok(row.accountKey.startsWith('sha256:'));
  assert.equal(row.accountLabel, 'Test User');

  const balance = row.windows.find((window) => window.metric === 'credits');
  assert.ok(balance, 'missing credits window');
  assert.equal(balance.kind, 'billing');
  assert.equal(balance.remaining, 0);
  assert.equal(balance.currency, 'CNY');
  assert.equal(balance.detail, USAGE_BODY.data.statusTip);

  const pack = row.windows.find((window) => window.remaining === 10000000);
  assert.ok(pack, 'missing token-pack window');
  assert.equal(pack.limit, 10000000);
  assert.equal(pack.resetsAt, '2027-01-21T03:45:13.000Z');

  assert.equal(row.balance.amount, 0);
  assert.equal(row.balance.currency, 'CNY');

  // The console only needs the passport cookie; the token-pack call carries the
  // account id the console itself would filter by.
  const userCall = calls.find((call) => call.url.endsWith('/api/v1/user-current'));
  assert.equal(userCall.init.headers.Cookie, `passport_token_key=${TOKEN}`);
  const packsCall = calls.find((call) => call.url.endsWith('/token-packs/summary'));
  assert.deepEqual(JSON.parse(packsCall.init.body), {});
});

test('fetchLongCatLimits reports unauthorized when the session is invalid', async () => {
  const { fetch } = stubFetch({ user: { code: 0, data: { userId: null, loginStatus: 0 } } });
  const row = await fetchLongCatLimits({ longcatToken: TOKEN }, { fetch });
  assert.equal(row.status, 'unauthorized');
  assert.deepEqual(row.windows, []);
});

test('fetchLongCatLimits reports notConfigured without a token', async () => {
  let called = false;
  const fetch = async () => { called = true; return jsonResponse({}); };
  const row = await fetchLongCatLimits({}, { fetch });
  assert.equal(row.status, 'notConfigured');
  assert.deepEqual(row.windows, []);
  assert.equal(called, false);
});

test('fetchLongCatLimits keeps the balance when the token-pack call fails', async () => {
  const { fetch } = stubFetch({ status: { packs: 500 } });
  const row = await fetchLongCatLimits({ longcatToken: TOKEN }, { fetch });
  assert.equal(row.status, 'ok');
  assert.ok(row.windows.some((window) => window.metric === 'credits'));
  assert.equal(row.windows.some((window) => window.remaining === 10000000), false);
});

test('fetchLongCatLimits surfaces a 401 as unauthorized', async () => {
  const { fetch } = stubFetch({ status: { user: 401 } });
  const row = await fetchLongCatLimits({ longcatToken: TOKEN }, { fetch });
  assert.equal(row.status, 'unauthorized');
});