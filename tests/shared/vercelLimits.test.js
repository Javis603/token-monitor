'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fetchVercelLimits } = require('../../src/shared/providers/vercel/limits');

const get = (body, key = 'fixture', status = 200) => fetchVercelLimits({ vercelApiKey: key }, {
  env: {}, fetch: async (url, init) => {
    assert.equal(url, 'https://ai-gateway.vercel.sh/v1/credits');
    assert.equal(init.method, 'GET');
    assert.equal(init.headers.Authorization, `Bearer ${key}`);
    return Response.json(body, { status });
  }
});
const standard = { balance: '7.25', token_pass: { remaining: '3.60', granted: '5', window: { used: '0.21', limit: '1' } } };

test('keeps wallet, monthly allowance and five-hour cap separate, scoped to the key', async () => {
  const a = await get(standard), b = await get(standard, 'another-fixture');
  assert.notEqual(a.accountKey, b.accountKey);
  assert.deepEqual(a.windows.map(w => [w.label, w.remaining, w.remainingPercent]), [
    ['5-hour', 0.79, 79], ['Token Pass', 3.6, 72], ['Gateway Credits', 7.25, null]]);
  assert.equal(a.windows[2].showMeter, false);
});
test('standard monthly allowance derives from the five-hour cap when the explicit grant is absent', async () => {
  for (const [pass, expected] of [
    [{ remaining: '12.34', window: { used: '1.25', limit: '4' } }, [20, 61.7]],
    [{ remaining: '0.45', window: { used: '0', limit: '0.09' } }, [0.45, 100]],
    [{ remaining: '3.6', granted: '6', window: { used: '0.21', limit: '1' } }, [6, 60]],
    [{ remaining: '3.6', granted: '3', window: { used: '0.21', limit: '1' } }, [null, null]]
  ]) {
    const row = await get({ balance: '7.25', token_pass: pass });
    const monthly = row.windows.find(w => w.label === 'Token Pass');
    assert.deepEqual([monthly.limit, monthly.remainingPercent], expected);
  }
});
test('absent grant and five-hour cap stay amount-only; explicit zero is exhausted, not unknown', async () => {
  const row = await get({ balance: 10, token_pass: { remaining: '0' } });
  assert.deepEqual([row.windows[0].remaining, row.windows[0].remainingPercent, row.windows[0].showMeter], [0, null, false]);
});
test('missing or unreadable Pass is not cancellation; explicit null is', async () => {
  for (const body of [{ balance: 99 }, { balance: 99, token_pass: { remaining: null } }])
    assert.equal((await get(body)).status, 'unavailable');
  const cancelled = await get({ balance: 0, token_pass: null });
  assert.deepEqual(cancelled.windows.map(w => [w.label, w.remaining]), [['Gateway Credits', 0]]);
});
test('not configured makes no request; 403 uses the standard unauthorized status', async () => {
  const missing = await fetchVercelLimits({}, { env: {}, fetch() { throw new Error('unexpected'); } });
  assert.equal(missing.status, 'notConfigured');
  assert.equal((await get({}, 'fixture', 403)).status, 'unauthorized');
});
