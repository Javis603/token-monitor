'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createWidgetModel } = require('../../src/electron/renderer/subscriptions/widgetModel');
const subscriptions = require('../../src/shared/subscriptionDisplay');
const currency = require('../../src/shared/currency');
const { limitProviderForClient } = require('../../src/shared/limits/providers');

const plan = { id: 'plan', provider: 'codex', startDate: '2025-12-05', amountMinor: 1000, currency: 'USD' };
const today = '2026-02-10';
const usage = { monthClientCosts: { codex: 25, claude: 400 } };

test('the hero compares the same spending and usage range, waiting for history beyond this month', () => {
  const model = createWidgetModel(subscriptions, currency, limitProviderForClient);
  const list = subscriptions.normalizeSubscriptions([plan], { currencyApi: currency });
  const month = model.overview(list, today, 'month', usage);
  assert.deepEqual(month.roi, { paidUsd: 10, usageUsd: 25, multiple: 2.5 });
  assert.equal(month.totalUsd, 10);
  assert.equal(month.all.byGroup.codex, 30);
  assert.equal(model.overview(list, today, 'year', usage).roi, null);
  assert.equal(model.overview(list, today, 'all', { ...usage, monthly: [] }).roi, null);
  const history = {
    ...usage,
    monthly: [
      { month: '2025-12', perClient: { codex: { cost: 20 } } },
      { month: '2026-01', perClient: { codex: { cost: 10 } } },
      { month: '2026-02', perClient: { codex: { cost: 25 } } }
    ],
    daily: [{ date: '2025-12-02', perClient: { codex: { cost: 3 } } }]
  };
  const year = model.overview(list, today, 'year', history);
  assert.equal(year.totalUsd, 20);
  assert.equal(year.roi.usageUsd, 35);
  assert.equal(year.groupUsd(year.groups[0]), 20);
  assert.equal(year.all.byGroup.codex, 30, 'cards still show lifetime totals');
  const all = model.overview(list, today, 'all', history);
  assert.equal(all.totalUsd, 30);
  assert.equal(all.roi.usageUsd, 52, 'daily history excludes usage before the first payment');
  assert.equal(model.overview(list, '2026-03-05', 'all', history).totalUsd, 40);
});

test('the same widget rereads exchange rates and omits comparisons for zero or unknown usage', () => {
  const model = createWidgetModel(subscriptions, currency, limitProviderForClient);
  const list = subscriptions.normalizeSubscriptions([{ ...plan, currency: 'HKD', amountMinor: 7800 }], { currencyApi: currency });
  try {
    currency.configureRates({ HKD: 7.8 });
    assert.equal(model.overview(list, today, 'month', usage).totalUsd, 10);
    currency.configureRates({ HKD: 6 });
    const current = model.overview(list, today, 'month', { monthClientCosts: {} });
    assert.equal(current.totalUsd, 13);
    assert.equal(current.roi, null);
    assert.equal(model.monthUsage('codex', { monthClientCosts: { codex: 0 } }, today), null);
    assert.equal(model.monthUsage('custom', usage, today), null);
    assert.equal(model.monthUsage('codex', usage, today), 25);
    const empty = model.overview([], today, 'year', usage);
    assert.equal(empty.totalUsd, 0);
    assert.deepEqual(empty.paying, []);
    assert.equal(empty.roi, null);
  } finally {
    currency.configureRates({});
  }
});

test('subscription comparisons use live Hermes DeepSeek model costs when the range includes the full month', () => {
  const model = createWidgetModel(subscriptions, currency, limitProviderForClient);
  const costs = {
    monthClientCosts: { hermes: 12, codex: 2 },
    monthClientModelCosts: { hermes: { 'deepseek-v4-flash': 3, 'gpt-6.2-sol': 9 } },
    monthly: [{ month: '2026-01', perClient: { hermes: { cost: 30 } }, perModel: { 'deepseek-v4-flash': { cost: 30 } } }]
  };
  assert.equal(model.monthUsage('deepseek', costs, today), 3);
  assert.equal(model.monthUsage('codex', costs, today), 2);
  const compare = startDate => model.overview(
    subscriptions.normalizeSubscriptions([{ ...plan, provider: 'deepseek', startDate }], { currencyApi: currency }),
    today, 'all', costs
  ).roi;
  assert.equal(compare('2026-01-01').usageUsd, 3);
  assert.equal(compare('2026-02-05'), null);
});

test('upcoming charges and service cards share one account resolution per group per render', () => {
  const accounts = [{ accountKey: 'a' }];
  const records = ['plan', 'ledger'].map(id => ({ subscription: { ...plan, id, binding: { accountKey: 'a' } } }));
  const group = { key: 'codex', records };
  let calls = 0;
  const model = createWidgetModel(subscriptions, currency, limitProviderForClient, (service, observed) => {
    assert.equal(service, group);
    assert.equal(observed, accounts);
    calls++;
    return { peers: accounts, bySubId: new Map() };
  });
  const first = model.indexAccounts([group], accounts);
  assert.equal(calls, 1);
  assert.equal(first.services[0].accountCount, 1);
  assert.equal(first.multiIds.size, 0);
  for (const id of ['plan', 'ledger']) assert.equal(first.peersBySubId.get(id), first.services[0].peers);
  records.push({ subscription: { ...plan, id: 'manual', bindingMode: 'none' } });
  const next = model.indexAccounts([group], accounts);
  assert.equal(calls, 2);
  assert.equal(next.services[0].accountCount, 2);
  assert.deepEqual([...next.multiIds], ['plan', 'ledger', 'manual']);
});
