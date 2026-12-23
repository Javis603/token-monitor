'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { hashKey } = require('../../src/shared/hashKey');
const { creditsAmount } = require('../../src/shared/limits/balanceDisplay');
const { limitWindowLabel } = require('../../src/shared/limits/windowLabels');
const { limitUsageItemId, limitWindowKey } = require('../../src/shared/limits/usageItems');
const trayText = require('../../src/shared/trayText');
const { fetchVercelLimits, vercelApiKey } = require('../../src/shared/providers/vercel/limits');

const NOW = Date.parse('2030-01-15T12:01:00.000Z');
const KEY = 'vck_test_key';
// Synthetic values with the field shape and precision of the observed reply.
const SAMPLE = {
  balance: '5',
  token_pass: {
    granted: '5',
    remaining: '4.9961234567',
    resets_at: '2030-02-01T00:00:00.000Z',
    window: {
      limit: '1',
      resets_at: '2030-01-15T17:00:00.000Z',
      started_at: '2030-01-15T12:00:00.000Z',
      used: '0.0038765433'
    }
  },
  total_used: '9'
};

const clone = (value = SAMPLE) => JSON.parse(JSON.stringify(value));
const near = (actual, expected, epsilon = 1e-9) => assert.ok(Math.abs(actual - expected) < epsilon, `${actual} != ${expected}`);

function reply(body, status = 200) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return Response.json(body, { status });
  };
  return { calls, fetch };
}

async function fetchRow(body, { status = 200, options = { vercelApiKey: KEY }, env = {}, now = NOW } = {}) {
  const server = reply(body, status);
  const row = await fetchVercelLimits(options, { env, fetch: server.fetch, now: () => now });
  return { row, calls: server.calls };
}

test('the standard-plan /v1/credits reply becomes the Pass allowance, 5-hour window and Gateway wallet', async () => {
  const { row, calls } = await fetchRow(clone());
  assert.equal(row.provider, 'vercel');
  assert.equal(row.status, 'ok');
  assert.equal(row.source, 'api');
  assert.equal(row.accountKey, hashKey('vercel', KEY));
  assert.equal(row.updatedAt, new Date(NOW).toISOString());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://ai-gateway.vercel.sh/v1/credits');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(calls[0].init.redirect, 'manual');
  assert.deepEqual(row.windows.map((window) => window.limitId), [
    'vercel-token-pass-5h', 'vercel-token-pass', 'vercel-gateway-balance'
  ]);
  const [fiveHour, pass, wallet] = row.windows;
  assert.equal(fiveHour.kind, 'session');
  assert.equal(fiveHour.label, '5-hour');
  assert.equal(limitWindowLabel('vercel', { kind: 'session' }), '5-hour');
  assert.equal(fiveHour.kind === 'session' && fiveHour.limit, 1);
  assert.equal(fiveHour.used, 0.0038765433);
  assert.equal(fiveHour.remaining, 0.9961234567);
  assert.equal(fiveHour.windowMinutes, 300);
  assert.equal(fiveHour.resetsAt, '2030-01-15T17:00:00.000Z');
  near(fiveHour.usedPercent, 0.38765433);
  assert.equal(pass.kind, 'billing');
  // Only the ordinary wallet is a credits window. The monthly Pass is a
  // quota so it never assumes the wallet's identity or widget slot.
  assert.equal(pass.metric, undefined);
  assert.equal(pass.label, 'Token Pass');
  assert.equal(pass.limit, 5);
  assert.equal(pass.remaining, 4.9961234567);
  near(pass.used, 0.0038765433);
  near(pass.usedPercent, 0.077530866);
  assert.equal(pass.resetsAt, '2030-02-01T00:00:00.000Z');
  assert.equal(pass.showMeter, true);
  assert.equal(wallet.metric, 'credits');
  assert.equal(wallet.label, 'Gateway balance');
  assert.equal(wallet.remaining, 5);
  assert.equal(wallet.currency, 'USD');
  assert.equal(wallet.showMeter, false);
  assert.equal(wallet.usedPercent, null);
  assert.equal(wallet.limit, null);
});

test('without a positive granted allowance the Pass shows its remaining amount and no meter', async () => {
  for (const granted of [undefined, '0', '3', 'not-a-number']) {
    const body = clone();
    if (granted === undefined) delete body.token_pass.granted;
    else body.token_pass.granted = granted;
    const { row } = await fetchRow(body);
    const pass = row.windows.find((window) => window.limitId === 'vercel-token-pass');
    assert.equal(pass.remaining, 4.9961234567, String(granted));
    assert.equal(pass.limit, null, String(granted));
    assert.equal(pass.usedPercent, null, String(granted));
    assert.equal(pass.showMeter, false, String(granted));
  }
});

test('the Gateway wallet keeps a zero or negative balance and never invents a meter', async () => {
  for (const balance of ['0', '-1.5']) {
    const body = clone();
    body.balance = balance;
    body.token_pass = null;
    const { row } = await fetchRow(body);
    assert.equal(row.status, 'ok');
    assert.equal(row.windows.length, 1);
    const [wallet] = row.windows;
    assert.equal(wallet.metric, 'credits');
    assert.equal(wallet.remaining, Number(balance));
    assert.equal(wallet.showMeter, false);
    assert.equal(wallet.usedPercent, null);
    assert.equal(wallet.remainingPercent, null);
  }
});

test('a zero remaining amount is exhausted and a null remaining amount is unknown', async () => {
  const zero = clone();
  zero.token_pass.remaining = '0';
  zero.token_pass.window = null;
  const zeroPass = (await fetchRow(zero)).row.windows.find((window) => window.limitId === 'vercel-token-pass');
  assert.equal(zeroPass.remaining, 0);
  assert.equal(zeroPass.usedPercent, 100);
  assert.equal(zeroPass.showMeter, true);

  const unreadable = clone();
  unreadable.token_pass.remaining = null;
  const { row } = await fetchRow(unreadable);
  const pass = row.windows.find((window) => window.limitId === 'vercel-token-pass');
  assert.equal(pass.remaining, null);
  assert.equal(pass.usedPercent, null);
  assert.equal(pass.showMeter, false);
  assert.equal(pass.detail, '', 'unknown must not carry an English wire detail');
  // A null Pass amount must not borrow the ordinary wallet amount through
  // balanceDisplay's fallback path.
  assert.equal(creditsAmount(row, pass), null);
  assert.ok(row.windows.some((window) => window.limitId === 'vercel-token-pass-5h'));
  assert.ok(row.windows.some((window) => window.limitId === 'vercel-gateway-balance'));
});

test('an inactive Pass is null and leaves only the ordinary wallet', async () => {
  const body = clone();
  body.token_pass = null;
  const { row } = await fetchRow(body);
  assert.equal(row.status, 'ok');
  assert.deepEqual(row.windows.map((window) => window.limitId), ['vercel-gateway-balance']);
  assert.equal(row.windows[0].remaining, 5);
  assert.equal(row.windows[0].showMeter, false);
});

test('an absent token_pass field is unavailable, not a cancelled Pass', async () => {
  const body = clone();
  delete body.token_pass;
  const { row } = await fetchRow(body);
  assert.equal(row.status, 'unavailable');
  assert.deepEqual(row.windows, []);
  assert.equal(row.accountKey, hashKey('vercel', KEY));
});

test('invalid shapes and empty readings are unavailable', async () => {
  for (const body of [null, { balance: '5', token_pass: [] }, { balance: null, token_pass: null }]) {
    const { row } = await fetchRow(body);
    assert.equal(row.status, 'unavailable');
    assert.deepEqual(row.windows, []);
  }
});

test('malformed credits JSON keeps a response-stage failure diagnostic', async () => {
  const { limitFailureDetail } = require('../../src/shared/limits/failureDetail');
  const failures = [];
  const row = await fetchVercelLimits({ vercelApiKey: KEY }, {
    env: {},
    fetch: async () => new Response('invalid JSON'),
    noteLimitFailure(error, metadata) { failures.push(limitFailureDetail(error, metadata)); }
  });
  assert.equal(row.status, 'unavailable');
  assert.deepEqual(failures, [{ kind: 'response', stage: 'credits', source: 'api' }]);
});

test('the HTTP failure statuses map to the shared provider statuses', async () => {
  for (const [status, expected] of [[401, 'unauthorized'], [403, 'unauthorized'], [429, 'sourceRateLimited'], [500, 'unavailable'], [402, 'unavailable']]) {
    const { row, calls } = await fetchRow({ error: 'request failed' }, { status });
    assert.equal(row.status, expected, String(status));
    assert.equal(row.windows.length, 0, String(status));
    assert.equal(calls.length, 1, String(status));
    assert.equal(row.accountKey, hashKey('vercel', KEY), `HTTP ${status} stays on the configured key's account`);
  }
});

test('a 402 carrying a usable Token Pass is kept (source-derived; not yet observed live)', async () => {
  const body = clone();
  body.balance = '0';
  const { row } = await fetchRow(body, { status: 402 });
  assert.equal(row.status, 'ok');
  assert.ok(row.windows.some((window) => window.limitId === 'vercel-token-pass'));
  assert.ok(row.windows.some((window) => window.limitId === 'vercel-token-pass-5h'));

  const noPass = clone();
  noPass.token_pass = null;
  assert.equal((await fetchRow(noPass, { status: 402 })).row.status, 'unavailable');

  // The ordinary wallet must not rescue a 402 on its own: this exception is
  // specifically for a body that still carries a usable Token Pass.
  const emptyPass = clone();
  emptyPass.token_pass = {};
  assert.equal((await fetchRow(emptyPass, { status: 402 })).row.status, 'unavailable');
  const unknownPass = clone();
  unknownPass.token_pass.remaining = null;
  assert.equal((await fetchRow(unknownPass, { status: 402 })).row.status, 'unavailable');
});

test('malformed 5-hour fields drop only that window; the rest of the reading survives', async () => {
  for (const bad of [{ limit: 0 }, { limit: 'nope' }, { used: -1 }, { used: 'nope' }]) {
    const body = clone();
    Object.assign(body.token_pass.window, bad);
    const { row } = await fetchRow(body);
    assert.equal(row.status, 'ok');
    assert.equal(row.windows.some((window) => window.limitId === 'vercel-token-pass-5h'), false, JSON.stringify(bad));
    assert.ok(row.windows.some((window) => window.limitId === 'vercel-token-pass'));
    assert.ok(row.windows.some((window) => window.limitId === 'vercel-gateway-balance'));
  }
  const noWindow = clone();
  noWindow.token_pass.window = null;
  assert.equal((await fetchRow(noWindow)).row.windows.some((window) => window.kind === 'session'), false);
});

test('no credential configures nothing and never calls the network', async () => {
  let called = false;
  const row = await fetchVercelLimits({}, { env: {}, now: () => NOW, fetch: async () => { called = true; } });
  assert.equal(row.status, 'notConfigured');
  assert.deepEqual(row.windows, []);
  assert.equal(called, false);
  assert.equal(vercelApiKey({}, '  vck_explicit  '), 'vck_explicit');
  assert.equal(vercelApiKey({ TOKEN_MONITOR_VERCEL_API_KEY: 'a', VERCEL_AI_GATEWAY_API_KEY: 'b', AI_GATEWAY_API_KEY: 'c' }, ''), 'a');
  assert.equal(vercelApiKey({ VERCEL_AI_GATEWAY_API_KEY: 'b', AI_GATEWAY_API_KEY: 'c' }, ''), 'b');
  assert.equal(vercelApiKey({ AI_GATEWAY_API_KEY: 'c' }, ''), 'c');
});

test('the account key distinguishes configured keys and never exposes the key in the reading', async () => {
  const a = (await fetchRow(clone(), { options: { vercelApiKey: 'vck_a' } })).row;
  const b = (await fetchRow(clone(), { options: { vercelApiKey: 'vck_b' } })).row;
  assert.equal(a.accountKey, hashKey('vercel', 'vck_a'));
  assert.equal(b.accountKey, hashKey('vercel', 'vck_b'));
  assert.notEqual(a.accountKey, b.accountKey);
  assert.equal(JSON.stringify(a).includes('vck_a'), false);
});

test('window and usage-item identities survive a cycle reset and keep the wallet separate', async () => {
  const first = (await fetchRow(clone())).row.windows;
  const next = clone();
  next.token_pass.remaining = '3';
  next.token_pass.resets_at = '2030-03-01T00:00:00.000Z';
  next.token_pass.window.resets_at = '2030-01-15T22:00:00.000Z';
  next.token_pass.window.used = '0.2';
  next.balance = '2';
  const second = (await fetchRow(next)).row.windows;

  for (let index = 0; index < first.length; index += 1) {
    assert.equal(limitWindowKey(first[index]), limitWindowKey(second[index]));
  }
  assert.equal(limitUsageItemId(first[0], 'vercel'), limitWindowKey(first[0]));
  assert.equal(limitUsageItemId(first[1], 'vercel'), limitWindowKey(first[1]));
  assert.equal(limitUsageItemId(first[2], 'vercel'), 'credits');
  assert.equal(new Set(first.map((window) => limitUsageItemId(window, 'vercel'))).size, 3);
  assert.notEqual(limitWindowKey(first[1]), limitWindowKey(first[2]));
});

test('runtime retains a Vercel account\'s last good windows on a transient failure', async () => {
  const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
  const good = (await fetchRow(clone())).row;
  const failed = (await fetchRow({ error: 'request failed' }, { status: 500, now: NOW + 60_000 })).row;
  assert.equal(failed.status, 'unavailable');
  const sequence = [good, failed];
  const runtime = createLimitsRuntime({ limitProviders: ['vercel'] }, {
    autoStart: false,
    cleanupGraceMs: 0,
    maxConcurrency: 1,
    providerPhysicalBoundMs: () => 100,
    probeProvider: async () => [sequence.shift()]
  });
  try {
    await runtime.refresh({ provider: 'vercel', accountKey: good.accountKey }, 'startup');
    await runtime.refresh({ provider: 'vercel', accountKey: good.accountKey }, 'interval');
    const row = runtime.getSnapshot().providers.find((provider) => provider.accountKey === good.accountKey);
    assert.equal(row.status, 'unavailable');
    assert.equal(row.updatedAt, good.updatedAt, 'the retained reading keeps its old timestamp');
    assert.notEqual(row.updatedAt, failed.updatedAt);
    assert.deepEqual(row.windows.map((window) => window.limitId), [
      'vercel-token-pass-5h', 'vercel-token-pass', 'vercel-gateway-balance'
    ]);
    assert.equal(row.windows.length, good.windows.length);
  } finally {
    runtime.stop();
  }
});

test('compact quota selection prefers 5-hour and leaves unmetered amounts out of percentage picks', async () => {
  const { row } = await fetchRow(clone());
  assert.equal(trayText.compactLimitSelection(row).primaryWindow.limitId, 'vercel-token-pass-5h');
  const { row: noGrant } = await fetchRow({ balance: '5', token_pass: { remaining: '4.25' } });
  assert.equal(trayText.compactLimitSelection(noGrant), null);
});

test('a newly unreadable Pass keeps its previous value at the old timestamp while fresh windows update', async () => {
  const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
  const good = (await fetchRow(clone())).row;
  const body = clone();
  body.balance = '3';
  body.token_pass.remaining = null;
  body.token_pass.window = { limit: '2', used: '0.5', resets_at: '2030-01-15T22:00:00.000Z' };
  const runtime = createLimitsRuntime({
    limitProviders: ['vercel'],
    previousLimits: { providers: [good] },
    vercelAccountSlots: [{ id: 'saved-slot', values: { vercelApiKey: 'other-fixture-key' } }]
  }, {
    autoStart: false,
    cleanupGraceMs: 0,
    maxConcurrency: 1,
    providerPhysicalBoundMs: () => 100,
    now: () => NOW + 300_000,
    env: { TOKEN_MONITOR_VERCEL_API_KEY: KEY },
    fetch: async (_url, init) => Response.json(init.headers.Authorization === `Bearer ${KEY}` ? body : clone())
  });
  try {
    await runtime.refresh({ provider: 'vercel' }, 'interval');
    const row = runtime.getSnapshot().providers.find(provider => provider.accountKey === good.accountKey);
    assert.equal(row.status, 'unavailable');
    assert.equal(row.updatedAt, good.updatedAt, 'the partial row must not mark old data fresh');
    const pass = row.windows.find((window) => window.limitId === 'vercel-token-pass');
    assert.equal(pass.remaining, good.windows.find((window) => window.limitId === 'vercel-token-pass').remaining);
    assert.equal(row.windows.find((window) => window.limitId === 'vercel-token-pass-5h').limit, 2);
    assert.equal(row.windows.find((window) => window.limitId === 'vercel-gateway-balance').remaining, 3);
  } finally {
    runtime.stop();
  }
});

test('an explicit cancellation clears cached Pass windows even when the wallet is unavailable', async () => {
  const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
  const good = (await fetchRow(clone())).row;
  const cancelled = (await fetchRow({ balance: null, token_pass: null }, { now: NOW + 300_000 })).row;
  const runtime = createLimitsRuntime({ limitProviders: ['vercel'], previousLimits: { providers: [good] } }, {
    autoStart: false,
    cleanupGraceMs: 0,
    maxConcurrency: 1,
    providerPhysicalBoundMs: () => 100,
    probeProvider: async () => [cancelled]
  });
  try {
    await runtime.refresh({ provider: 'vercel', accountKey: good.accountKey }, 'interval');
    const row = runtime.getSnapshot().providers[0];
    assert.equal(row.status, 'unavailable');
    assert.equal(row.updatedAt, good.updatedAt);
    assert.deepEqual(row.windows.map((window) => window.limitId), ['vercel-gateway-balance']);
  } finally {
    runtime.stop();
  }
});
