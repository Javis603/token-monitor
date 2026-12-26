'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fetchVercelLimits } = require('../../src/shared/providers/vercel/limits');

const get = (body, key = 'fixture', status = 200, deps = {}) => fetchVercelLimits({ vercelApiKey: key }, {
  env: {}, fetch: async (url, init) => {
    assert.equal(url, 'https://ai-gateway.vercel.sh/v1/credits');
    assert.equal(init.method, 'GET');
    assert.equal(init.headers.Authorization, `Bearer ${key}`);
    return typeof body === 'string' ? new Response(body, { status }) : Response.json(body, { status });
  }, ...deps
});
const standard = { balance: '7.25', token_pass: { remaining: '3.60', granted: '5', window: { used: '0.21', limit: '1' } } };

test('keeps wallet, monthly allowance and five-hour cap separate, scoped to the key', async () => {
  const a = await get(standard), b = await get(standard, 'another-fixture');
  assert.notEqual(a.accountKey, b.accountKey);
  assert.deepEqual(a.windows.map(w => [w.label, w.metric || null, w.remaining, w.used, w.remainingPercent, w.showMeter]), [
    ['5-hour', null, 0.79, 0.21, 79, true],
    ['Token Pass', 'credits', 3.6, 1.4, 72, true],
    ['Gateway Credits', 'credits', 7.25, null, null, false]
  ]);
});
test('standard monthly allowance derives from the five-hour cap when the explicit grant is omitted', async () => {
  for (const [pass, expected] of [
    [{ remaining: '12.34', window: { used: '1.25', limit: '4' } }, [20, 61.7, true]],
    [{ remaining: '0.45', window: { used: '0', limit: '0.09' } }, [0.45, 100, true]],
    [{ remaining: '3.6', granted: '6', window: { used: '0.21', limit: '1' } }, [6, 60, true]],
    [{ remaining: '3.6', granted: '3', window: { used: '0.21', limit: '1' } }, [null, null, false]],
    [{ remaining: '3.6', granted: '0', window: { used: '0.21', limit: '1' } }, [null, null, false]]
  ]) {
    const monthly = (await get({ balance: '7.25', token_pass: pass })).windows.find(w => w.label === 'Token Pass');
    assert.deepEqual([monthly.limit, monthly.remainingPercent, monthly.showMeter], expected);
  }
});
test('unmetered Pass stays an amount-only credits window; explicit zero and negative wallet are preserved', async () => {
  const row = await get({ balance: '-2.50', token_pass: { remaining: '0' } });
  assert.deepEqual(row.windows.map(w => [w.label, w.metric, w.remaining, w.remainingPercent, w.showMeter]), [
    ['Token Pass', 'credits', 0, null, false],
    ['Gateway Credits', 'credits', -2.5, null, false]
  ]);
});
test('missing or unreadable Pass is not cancellation; explicit null is', async () => {
  for (const body of [{ balance: 99 }, { balance: 99, token_pass: { remaining: null } }])
    assert.equal((await get(body)).status, 'unavailable');
  assert.deepEqual((await get({ balance: 0, token_pass: null })).windows.map(w => [w.label, w.remaining]), [['Gateway Credits', 0]]);
  const cancelledNoWallet = await get({ balance: null, token_pass: null });
  assert.deepEqual([cancelledNoWallet.status, cancelledNoWallet.invalidateCachedWindowLabels], ['unavailable', ['Token Pass', '5-hour']]);
});
test('HTTP 402 rescues valid Pass readings and preserves httpStatus 402 on invalid or non-JSON replies', async () => {
  assert.equal((await get({ balance: '-1', token_pass: { remaining: '4.5' } }, 'fixture', 402)).status, 'ok');
  for (const bad of [{ error: 'Payment required' }, { token_pass: { remaining: '-1' } }, 'Payment Required']) {
    const failures = [];
    assert.equal((await get(bad, 'fixture', 402, { noteLimitFailure: err => failures.push(err) })).status, 'unavailable');
    assert.equal(failures[0]?.httpStatus, 402);
  }
});
test('not configured makes no request; 403 uses the standard unauthorized status', async () => {
  assert.equal((await fetchVercelLimits({}, { env: {}, fetch() { throw new Error('unexpected'); } })).status, 'notConfigured');
  assert.equal((await get({}, 'fixture', 403)).status, 'unauthorized');
});

test('Vercel retains a missing or malformed Gateway wallet while updating Token Pass', async t => {
  const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
  let clock = Date.parse('2026-11-01T00:00:00Z');
  let body;
  const now = () => clock;
  const runtime = createLimitsRuntime({ limitProviders: ['vercel'] }, {
    autoStart: false, now, probeProvider: async () => [await get(body, 'fixture', 200, { now })]
  });
  t.after(() => runtime.stop());
  async function refresh(payload) {
    body = payload;
    clock += 60_000;
    await runtime.refresh({ provider: 'vercel' }, 'credential-edit');
    return runtime.getSnapshot().providers[0];
  }
  const before = await refresh(standard);
  const wallet = row => row.windows.find(w => w.limitId === 'vercel-gateway-balance');
  assert.equal(wallet(before).remaining, 7.25);
  for (const [remaining, balance] of [[3, undefined], [2, null], [1, 'invalid'], [0, false]]) {
    const after = await refresh({ balance, token_pass: { remaining } });
    assert.deepEqual(wallet(after), wallet(before));
    assert.equal(after.windows.find(w => w.limitId === 'vercel-token-pass').remaining, remaining);
    assert.equal(after.windows.some(w => w.kind === 'session'), false);
    assert.equal(after.status, 'unavailable');
    assert.equal(after.updatedAt, before.updatedAt);
    assert.equal(Object.hasOwn(after, 'invalidateCachedWindowLabels'), false);
  }
  const cancelled = await refresh({ token_pass: null });
  assert.deepEqual(cancelled.windows, [wallet(before)]);
  const recovered = await refresh({ balance: 0, token_pass: null });
  assert.equal(recovered.status, 'ok');
  assert.equal(wallet(recovered).remaining, 0);
});
