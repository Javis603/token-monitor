'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const png = require('../fixtures/subscriptionIcon');

const subscriptions = require('../../src/shared/subscriptionDisplay');
const currency = require('../../src/shared/currency');

const {
  activeSubscriptions,
  bindingFromAccount,
  coverageEndDate,
  daysUntilRenewal,
  elapsedPeriods,
  firstTopUpDate,
  intervalMonths,
  isBalanceOnlyAccount,
  lastTopUp,
  matchProviderAccount,
  monthlyAmountUsd,
  monthlyTotalUsd,
  needsRebinding,
  nextRenewalDate,
  normalizeSubscription,
  normalizeSubscriptions,
  paidToDateMinor,
  providerRollup,
  subscribedMonths,
  topUpMonthMinor,
  topUpProjection,
  topUpTotalMinor,
  valueMultiple
} = subscriptions;

function subscription(overrides = {}) {
  return normalizeSubscription({
    id: 'sub_test',
    provider: 'codex',
    amountMinor: 7500,
    currency: 'HKD',
    interval: 'month',
    intervalCount: 1,
    startDate: '2026-02-01',
    ...overrides
  }, { currencyApi: currency });
}

function topUp(overrides = {}) {
  return normalizeSubscription({
    id: 'top_test',
    provider: 'openrouter',
    kind: 'topup',
    currency: 'HKD',
    topUps: [{ date: '2026-07-08', amountMinor: 10000 }],
    ...overrides
  }, { currencyApi: currency });
}

test('normalizeSubscription rejects entries without a provider or start date', () => {
  assert.equal(normalizeSubscription(null), null);
  assert.equal(normalizeSubscription({ provider: 'codex' }), null);
  assert.equal(normalizeSubscription({ startDate: '2026-02-01' }), null);
  assert.equal(normalizeSubscription({ provider: 'codex', startDate: '2026-02-30' }), null);
  assert.equal(normalizeSubscription({ provider: 'codex', startDate: '02/01/2026' }), null);
});

test('normalizeSubscription clamps and defaults its fields', () => {
  const normalized = normalizeSubscription({
    provider: '  Codex ',
    startDate: '2026-02-01',
    amountMinor: -50,
    interval: 'week',
    intervalCount: 0,
    nextRenewalOverride: 'nope'
  });
  assert.equal(normalized.provider, 'codex');
  assert.equal(normalized.amountMinor, 0);
  assert.equal(normalized.interval, 'month');
  assert.equal(normalized.intervalCount, 1);
  assert.equal(normalized.nextRenewalOverride, null);
  assert.equal(normalized.autoRenew, true);
});

test('normalizeSubscriptions drops duplicates by id', () => {
  const list = normalizeSubscriptions([
    { id: 'a', provider: 'codex', startDate: '2026-02-01' },
    { id: 'a', provider: 'claude', startDate: '2026-03-01' },
    { id: 'b', provider: 'claude', startDate: '2026-03-01' }
  ]);
  assert.deepEqual(list.map((entry) => entry.id), ['a', 'b']);
  assert.equal(list[0].provider, 'codex');
});

test('intervalMonths folds yearly and multi-count intervals into months', () => {
  assert.equal(intervalMonths(subscription({ interval: 'month', intervalCount: 1 })), 1);
  assert.equal(intervalMonths(subscription({ interval: 'month', intervalCount: 3 })), 3);
  assert.equal(intervalMonths(subscription({ interval: 'year', intervalCount: 1 })), 12);
});

// The Stripe/Apple/Google anchoring rule: clamp into a short month, then return
// to the anchor day. Rolling "previous period + 1 month" would collapse to the
// 28th permanently after February.
test('nextRenewalDate clamps short months but returns to the anchor day', () => {
  const monthly = subscription({ startDate: '2026-01-31' });
  const expected = [
    ['2026-01-31', '2026-01-31'],
    ['2026-02-01', '2026-02-28'],
    ['2026-03-01', '2026-03-31'],
    ['2026-04-01', '2026-04-30'],
    ['2026-05-01', '2026-05-31'],
    ['2026-06-01', '2026-06-30'],
    ['2026-07-01', '2026-07-31']
  ];
  for (const [today, renewal] of expected) {
    assert.equal(nextRenewalDate(monthly, today), renewal, `renewal from ${today}`);
  }
});

test('nextRenewalDate returns the start date itself on the start date', () => {
  assert.equal(nextRenewalDate(subscription(), '2026-02-01'), '2026-02-01');
  assert.equal(nextRenewalDate(subscription(), '2026-01-15'), '2026-02-01');
});

test('nextRenewalDate handles leap-day yearly plans', () => {
  const yearly = subscription({ startDate: '2024-02-29', interval: 'year' });
  assert.equal(nextRenewalDate(yearly, '2025-01-01'), '2025-02-28');
  assert.equal(nextRenewalDate(yearly, '2027-01-01'), '2027-02-28');
  assert.equal(nextRenewalDate(yearly, '2028-01-01'), '2028-02-29');
});

test('nextRenewalDate handles quarterly plans', () => {
  const quarterly = subscription({ startDate: '2026-01-15', intervalCount: 3 });
  assert.equal(nextRenewalDate(quarterly, '2026-02-01'), '2026-04-15');
  assert.equal(nextRenewalDate(quarterly, '2026-04-16'), '2026-07-15');
});

test('nextRenewalOverride re-anchors later cycles to the moved date', () => {
  const shifted = subscription({ nextRenewalOverride: '2026-03-10' });
  assert.equal(nextRenewalDate(shifted, '2026-03-01'), '2026-03-10');
  // Once the moved date passes, later cycles step from it (like Stripe's
  // billing_cycle_anchor) instead of jumping back to the old day overnight.
  assert.equal(nextRenewalDate(shifted, '2026-03-11'), '2026-04-10');
  assert.equal(nextRenewalDate(shifted, '2026-04-11'), '2026-05-10');
});

test('daysUntilRenewal counts calendar days', () => {
  assert.equal(daysUntilRenewal(subscription(), '2026-02-20'), 9);
  assert.equal(daysUntilRenewal(subscription(), '2026-03-01'), 0);
});

test('coverageEndDate uses the end date once cancelled', () => {
  const cancelled = subscription({ autoRenew: false, endDate: '2026-09-01' });
  assert.equal(coverageEndDate(cancelled, '2026-08-01'), '2026-09-01');
});

test('elapsedPeriods counts the first charge and stops at the end date', () => {
  const monthly = subscription();
  assert.equal(elapsedPeriods(monthly, '2026-01-31'), 0);
  assert.equal(elapsedPeriods(monthly, '2026-02-01'), 1);
  assert.equal(elapsedPeriods(monthly, '2026-02-28'), 1);
  assert.equal(elapsedPeriods(monthly, '2026-03-01'), 2);
  assert.equal(elapsedPeriods(monthly, '2026-08-01'), 7);

  // The end date is a boundary, not a covered day: charges land on 02-01 and
  // 03-01, and the 04-01 renewal is precisely the one that was cancelled.
  const cancelled = subscription({ endDate: '2026-04-01' });
  assert.equal(elapsedPeriods(cancelled, '2026-08-01'), 2);
});

test('a plan that does not renew stops instead of rolling forward', () => {
  // One month bought on 2026-06-06 and never renewed, read two months later.
  const once = subscription({ startDate: '2026-06-06', autoRenew: false });
  const today = '2026-08-02';

  assert.equal(nextRenewalDate(once, today), '');
  assert.equal(coverageEndDate(once, today), '2026-07-06');
  assert.ok(daysUntilRenewal(once, today) < 0);
  // The charge that never happened is never billed: one period, once.
  assert.equal(elapsedPeriods(once, today), 1);
  assert.equal(paidToDateMinor(once, today), 7500);
  // And it stops counting against the monthly total the moment it lapses.
  assert.equal(activeSubscriptions([once], today).length, 0);
  assert.equal(activeSubscriptions([once], '2026-07-05').length, 1);

  // A yearly plan gets a year of coverage, not a month.
  const yearly = subscription({ startDate: '2026-06-06', autoRenew: false, interval: 'year' });
  assert.equal(coverageEndDate(yearly, today), '2027-06-06');
  assert.equal(elapsedPeriods(yearly, today), 1);
});

test('cancelling after several renewals keeps every charge that happened', () => {
  // Monthly from 2026-02-01, cancelled with coverage running out 2026-06-01:
  // charges on 02-01 through 05-01.
  const cancelled = subscription({ autoRenew: false, endDate: '2026-06-01' });
  assert.equal(coverageEndDate(cancelled, '2026-05-20'), '2026-06-01');
  assert.equal(elapsedPeriods(cancelled, '2026-05-20'), 4);
  assert.equal(elapsedPeriods(cancelled, '2026-08-01'), 4);
  assert.equal(activeSubscriptions([cancelled], '2026-05-20').length, 1);
  assert.equal(activeSubscriptions([cancelled], '2026-06-01').length, 0);
});

test('a renewing plan still rolls its schedule forward', () => {
  const renewing = subscription();
  assert.equal(nextRenewalDate(renewing, '2026-08-02'), '2026-09-01');
  assert.equal(coverageEndDate(renewing, '2026-08-02'), '2026-09-01');
  // The renewal that falls on today was charged today, so it counts.
  assert.equal(elapsedPeriods(renewing, '2026-03-01'), 2);
});

test('paidToDateMinor multiplies the price by real charges', () => {
  assert.equal(paidToDateMinor(subscription(), '2026-08-01'), 7500 * 7);
});

test('subscribedMonths reports whole months of coverage', () => {
  assert.equal(subscribedMonths(subscription(), '2026-08-01'), 6);
  assert.equal(subscribedMonths(subscription(), '2026-07-31'), 5);
});

test('monthlyAmountUsd normalizes intervals and currencies', () => {
  const usdMonthly = subscription({ currency: 'USD', amountMinor: 2000 });
  assert.equal(monthlyAmountUsd(usdMonthly, currency), 20);

  const usdYearly = subscription({ currency: 'USD', amountMinor: 24000, interval: 'year' });
  assert.equal(monthlyAmountUsd(usdYearly, currency), 20);

  // HK$78 at the built-in 7.8 rate is US$10.
  const hkdMonthly = subscription({ currency: 'HKD', amountMinor: 7800 });
  assert.equal(Math.round(monthlyAmountUsd(hkdMonthly, currency) * 100) / 100, 10);
});

test('monthlyTotalUsd sums mixed currencies and skips ended subscriptions', () => {
  const list = [
    subscription({ id: 'a', currency: 'USD', amountMinor: 2000 }),
    subscription({ id: 'b', currency: 'HKD', amountMinor: 7800 }),
    subscription({ id: 'c', currency: 'USD', amountMinor: 5000, endDate: '2026-05-01' })
  ];
  assert.equal(activeSubscriptions(list, '2026-08-01').length, 2);
  assert.equal(Math.round(monthlyTotalUsd(list, currency, '2026-08-01') * 100) / 100, 30);
});

test('matchProviderAccount prefers a named profile over a rotated key', () => {
  const sub = subscription({
    provider: 'openrouter',
    binding: { profileName: 'work', accountKey: 'sha256:old', accountEmail: '' }
  });
  const providers = [
    { provider: 'openrouter', accountName: 'personal', accountKey: 'sha256:p' },
    { provider: 'openrouter', accountName: 'work', accountKey: 'sha256:new' }
  ];
  assert.equal(matchProviderAccount(sub, providers).accountKey, 'sha256:new');
});

test('matchProviderAccount falls back to email when the key rotated', () => {
  const sub = subscription({
    provider: 'claude',
    binding: { accountKey: 'sha256:old', accountEmail: 'JAVIS@example.com' }
  });
  const providers = [
    { provider: 'claude', accountKey: 'sha256:other', accountEmail: 'someone@example.com' },
    { provider: 'claude', accountKey: 'sha256:new', accountEmail: 'javis@example.com' }
  ];
  assert.equal(matchProviderAccount(sub, providers).accountKey, 'sha256:new');
});

test('Devin subscriptions follow the organization when a login shares multiple orgs and a token rotates', () => {
  const alpha = { provider: 'devin', accountName: 'org_alpha', accountKey: 'sha256:old', accountEmail: 'same@example.com' };
  const beta = { ...alpha, accountName: 'org_beta', accountKey: 'sha256:beta' };
  const rotatedAlpha = { ...alpha, accountKey: 'sha256:new' };
  const sub = subscription({ provider: 'devin', binding: bindingFromAccount(alpha) });

  assert.equal(matchProviderAccount(sub, [beta, rotatedAlpha]), rotatedAlpha);
  assert.equal(matchProviderAccount(sub, [beta]), null);
});

// The self-healing case: qoder hashes the cookie, so re-pasting an expired one
// changes accountKey. With a single account there is no ambiguity to resolve.
test('matchProviderAccount claims the sole account when every candidate misses', () => {
  const sub = subscription({ provider: 'qoder', binding: { accountKey: 'sha256:stale' } });
  const providers = [{ provider: 'qoder', accountKey: 'sha256:fresh' }];
  assert.equal(matchProviderAccount(sub, providers).accountKey, 'sha256:fresh');
  assert.equal(needsRebinding(sub, providers), false);
});

test('WorkBuddy stable context bindings never heal onto a sibling with matching display metadata', () => {
  const sub = subscription({ provider: 'workbuddy', binding: { accountKey: 'saved-c', profileName: 'Same name', accountEmail: 'same@example.com' } });
  const sibling = { provider: 'workbuddy', accountKey: 'live-a', accountName: 'Same name', accountEmail: 'same@example.com' };
  assert.equal(matchProviderAccount(sub, [sibling]), null);
  const unavailable = { ...sibling, accountKey: 'saved-c', status: 'notConfigured' };
  assert.equal(matchProviderAccount(sub, [sibling, unavailable]), unavailable);
});

test('Antigravity subscriptions keep their saved identity when only a different account is live', () => {
  const old = { provider: 'antigravity', accountKey: 'saved', accountName: 'Work', accountEmail: 'work@example.com' };
  const sibling = { ...old, accountKey: 'different', accountEmail: 'other@example.com' };
  const sameEmail = { ...old, accountKey: 'legacy-key' };
  const sub = subscription({ provider: 'antigravity', binding: bindingFromAccount(old) });
  assert.equal(matchProviderAccount(sub, [sibling]), null);
  assert.equal(matchProviderAccount(sub, [sibling, old]), old);
  assert.equal(matchProviderAccount(sub, [sameEmail]), sameEmail);

  const keyOnly = subscription({ provider: 'antigravity', binding: { accountKey: old.accountKey } });
  const emailOnly = subscription({ provider: 'antigravity', binding: { accountEmail: old.accountEmail } });
  for (const saved of [keyOnly, emailOnly]) {
    assert.equal(matchProviderAccount(saved, [sibling]), null);
    assert.equal(matchProviderAccount(saved, [sibling, old]), old);
  }

  const profileOnly = subscription({ provider: 'antigravity', binding: { profileName: 'Work' } });
  assert.equal(matchProviderAccount(profileOnly, [{ ...sibling, accountName: 'Other' }]), null);
  assert.equal(matchProviderAccount(profileOnly, [old]), old);
  assert.equal(matchProviderAccount(profileOnly, [old, sibling]), null);
});

test('needsRebinding only fires on a genuine ambiguity', () => {
  const sub = subscription({ provider: 'qoder', binding: { accountKey: 'sha256:stale' } });

  // Provider not configured right now — keep the data, do not call it an orphan.
  assert.equal(needsRebinding(sub, []), false);

  const twoAccounts = [
    { provider: 'qoder', accountKey: 'sha256:a' },
    { provider: 'qoder', accountKey: 'sha256:b' }
  ];
  assert.equal(matchProviderAccount(sub, twoAccounts), null);
  assert.equal(needsRebinding(sub, twoAccounts), true);
});

test('bindingFromAccount captures every ladder rung', () => {
  assert.deepEqual(
    bindingFromAccount({ accountName: 'work', accountKey: 'sha256:k', email: 'A@B.com' }),
    { profileName: 'work', accountKey: 'sha256:k', accountEmail: 'a@b.com' }
  );
});

// A subscription that also carries a prepaid balance is still a subscription.
// Claude Pro reports session and weekly quotas alongside a top-up balance, and
// hiding it from the picker would hide one of the most likely accounts to record.
test('isBalanceOnlyAccount ignores a balance attached to a real plan', () => {
  const claudePro = {
    provider: 'claude',
    windows: [
      { kind: 'session', usedPercent: 57 },
      { kind: 'weekly', usedPercent: 40 },
      { kind: 'billing', metric: 'credits', remaining: 85.72, currency: 'USD' }
    ]
  };
  assert.equal(isBalanceOnlyAccount(claudePro), false);
});

test('isBalanceOnlyAccount catches accounts whose whole quota is money', () => {
  assert.equal(isBalanceOnlyAccount({
    provider: 'openrouter',
    windows: [{ metric: 'credits', remaining: 12.5, currency: 'USD' }]
  }), true);

  // A spend meter is the mirror of the credits one, not a quota of its own.
  assert.equal(isBalanceOnlyAccount({
    provider: 'openrouter',
    windows: [
      { metric: 'credits', remaining: 12.5, currency: 'USD' },
      { metric: 'spend', used: 40 }
    ]
  }), true);
});

test('isBalanceOnlyAccount stays false without any credits window', () => {
  assert.equal(isBalanceOnlyAccount({ provider: 'codex', windows: [{ kind: 'weekly', usedPercent: 10 }] }), false);
  assert.equal(isBalanceOnlyAccount({ provider: 'codex', windows: [] }), false);
  assert.equal(isBalanceOnlyAccount(null), false);
});

// tokscale never records which signed-in account produced the tokens, so three
// Codex logins share one usage figure. The rollup has to charge that figure
// once against the combined price, not once per account.
test('providerRollup aggregates every subscription for one provider', () => {
  const list = [
    subscription({ id: 'a', provider: 'codex', currency: 'USD', amountMinor: 2000 }),
    subscription({ id: 'b', provider: 'codex', currency: 'USD', amountMinor: 2000 }),
    subscription({ id: 'c', provider: 'codex', currency: 'USD', amountMinor: 2000 }),
    subscription({ id: 'd', provider: 'claude', currency: 'USD', amountMinor: 10000 })
  ];
  const rollup = providerRollup(list, 'codex', currency, '2026-08-01');
  assert.equal(rollup.count, 3);
  assert.equal(rollup.monthlyUsd, 60);

  // One account's price would have claimed 9x; the provider total is the truth.
  assert.equal(valueMultiple(rollup.monthlyUsd, 180), 3);
  assert.equal(valueMultiple(20, 180), 9);
});

test('valueMultiple refuses to divide by nothing', () => {
  assert.equal(valueMultiple(0, 180), null);
  assert.equal(valueMultiple(20, 0), null);
  assert.equal(valueMultiple(20, null), null);
});

test('a top-up record needs a ledger, and a subscription needs a start date', () => {
  assert.equal(normalizeSubscription({ provider: 'openrouter', kind: 'topup' }), null);
  assert.equal(normalizeSubscription({ provider: 'openrouter', kind: 'topup', topUps: [] }), null);
  // A start date is not what anchors a ledger, so it is not required for one.
  const ledger = topUp();
  assert.equal(ledger.kind, 'topup');
  assert.equal(ledger.startDate, null);
  // An unknown kind is a subscription, which is what every stored record from
  // before this field existed is.
  assert.equal(normalizeSubscription({ provider: 'codex', startDate: '2026-02-01', kind: 'nope' }).kind, 'subscription');
});

test('a ledger is stored newest first whatever order it arrives in', () => {
  const ledger = topUp({
    topUps: [
      { date: '2026-07-08', amountMinor: 10000 },
      { date: '2026-08-30', amountMinor: 5000 },
      { date: '2026-08-02', amountMinor: 2500 },
      { date: 'not a date', amountMinor: 999 }
    ]
  });
  assert.deepEqual(ledger.topUps.map((entry) => entry.date), ['2026-08-30', '2026-08-02', '2026-07-08']);
  assert.equal(lastTopUp(ledger).date, '2026-08-30');
  assert.equal(firstTopUpDate(ledger), '2026-07-08');
  assert.equal(topUpTotalMinor(ledger), 17500);
  // Only what landed in this calendar month, which is what a month's usage is
  // compared against.
  assert.equal(topUpMonthMinor(ledger, '2026-08-15'), 7500);
  assert.equal(topUpMonthMinor(ledger, '2026-07-15'), 10000);
  assert.equal(topUpMonthMinor(ledger, '2026-09-15'), 0);
});

test('a ledger contributes this month to the monthly total, a plan its cadence', () => {
  const list = [
    subscription({ id: 'plan', provider: 'codex', currency: 'USD', amountMinor: 2400, interval: 'year' }),
    topUp({ id: 'ledger', currency: 'USD', topUps: [{ date: '2026-08-02', amountMinor: 5000 }] })
  ];
  // US$24/year is US$2/month, plus US$50 put in during August.
  assert.equal(monthlyTotalUsd(list, currency, '2026-08-15'), 52);
  // Nothing was topped up in September, so only the plan is still costing.
  assert.equal(monthlyTotalUsd(list, currency, '2026-09-15'), 2);
});

test('a ledger has no renewal schedule to project', () => {
  const ledger = topUp();
  assert.equal(nextRenewalDate(ledger, '2026-08-15'), '');
  assert.equal(daysUntilRenewal(ledger, '2026-08-15'), null);
  assert.equal(elapsedPeriods(ledger, '2026-08-15'), 0);
  assert.equal(subscribedMonths(ledger, '2026-08-15'), 0);
});

test('topUpProjection measures burn across the whole ledger', () => {
  // US$200 in on 1 August, US$150 left ten days later: US$5/day, 30 days to go.
  const single = topUp({ currency: 'USD', topUps: [{ date: '2026-08-01', amountMinor: 20000 }] });
  const projection = topUpProjection(single, 150, '2026-08-11');
  assert.equal(projection.dailyBurn, 5);
  assert.equal(projection.daysRemaining, 30);
  assert.equal(projection.exhaustDate, '2026-09-10');

  // A second top-up used to break this: US$150 left is MORE than the US$100 last
  // put in, so "last top-up minus balance" went negative and reported no burn.
  const twice = topUp({
    currency: 'USD',
    topUps: [
      { date: '2026-08-01', amountMinor: 20000 },
      { date: '2026-08-06', amountMinor: 10000 }
    ]
  });
  const both = topUpProjection(twice, 150, '2026-08-11');
  // US$300 in, US$150 left, ten days since the first entry.
  assert.equal(both.dailyBurn, 15);
  assert.equal(both.daysRemaining, 10);
});

test('topUpProjection converts a ledger into the currency the balance is quoted in', () => {
  const ledger = topUp({ currency: 'HKD', topUps: [{ date: '2026-08-01', amountMinor: 78000 }] });
  // HK$780 is about US$100; against a US$50 balance that is US$5/day over ten days.
  const projection = topUpProjection(ledger, 50, '2026-08-11', {
    currencyApi: currency,
    balanceCurrency: 'USD'
  });
  assert.ok(Math.abs(projection.dailyBurn - 5) < 0.2, `dailyBurn was ${projection.dailyBurn}`);
  // Without the conversion the raw 780 − 50 would claim a burn 15x too large.
  assert.ok(projection.dailyBurn < 10);
});

test('topUpProjection stays quiet without enough information', () => {
  const ledger = topUp({ currency: 'USD', topUps: [{ date: '2026-08-01', amountMinor: 20000 }] });
  assert.equal(topUpProjection(ledger, null, '2026-08-11'), null);
  assert.equal(topUpProjection(ledger, 150, '2026-02-01'), null);
  assert.equal(topUpProjection(subscription(), 150, '2026-08-11'), null);
  // Untouched balance: no spend observed, so no forecast to make.
  const untouched = topUpProjection(ledger, 200, '2026-08-11');
  assert.equal(untouched.dailyBurn, 0);
  assert.equal(untouched.exhaustDate, '');
});

test('the shared document normalizes what it stores and dates every write', () => {
  const empty = subscriptions.emptySubscriptionDocument();
  assert.deepEqual(empty, { version: 2, updatedAt: '', subscriptions: [] });
  // A fresh object each call: both hubs assign it into a mutable store.
  assert.notEqual(subscriptions.emptySubscriptionDocument(), empty);

  const doc = subscriptions.subscriptionDocument([
    { id: 'a', provider: 'codex', startDate: '2026-05-31', amountMinor: 9000 },
    { provider: '' },
    null,
    'nope',
    { id: 'a', provider: 'claude', startDate: '2026-01-01' }
  ]);
  assert.equal(doc.version, 2);
  assert.match(doc.updatedAt, /^\d{4}-\d{2}-\d{2}T/);
  // Malformed records are dropped and duplicate ids collapse: this list arrived
  // over the network from another device.
  assert.deepEqual(doc.subscriptions.map((entry) => entry.provider), ['codex']);
  assert.equal(subscriptions.subscriptionDocument(null).subscriptions.length, 0);
});

test('a write from a stale copy is refused, and the first write never is', () => {
  const stored = subscriptions.subscriptionDocument([
    { id: 'a', provider: 'codex', startDate: '2026-05-31' }
  ]);
  // The device wrote from the copy it is holding.
  assert.equal(subscriptions.isStaleSubscriptionWrite(stored, stored.updatedAt), false);
  // It is holding an older copy, and blindly writing would erase whatever was
  // added elsewhere in between — records that exist nowhere else.
  assert.equal(subscriptions.isStaleSubscriptionWrite(stored, '2026-01-01T00:00:00.000Z'), true);
  assert.equal(subscriptions.isStaleSubscriptionWrite(stored, ''), true);
  assert.equal(subscriptions.isStaleSubscriptionWrite(stored, undefined), true);
  // Nothing stored yet: the first write cannot clobber anything.
  const empty = subscriptions.emptySubscriptionDocument();
  assert.equal(subscriptions.isStaleSubscriptionWrite(empty, ''), false);
  assert.equal(subscriptions.isStaleSubscriptionWrite(null, ''), false);
});

test('an exact identifier beats a shared profile name', () => {
  const accounts = [
    { provider: 'opencode', accountKey: 'k1', accountName: 'work', accountEmail: 'one@example.com' },
    { provider: 'opencode', accountKey: 'k2', accountName: 'work', accountEmail: 'two@example.com' }
  ];
  // Two accounts the user labelled the same. The binding names one of them
  // exactly, so the cost must land on that row and not on whichever came first.
  const byKey = subscriptions.matchProviderAccount(
    { provider: 'opencode', binding: { profileName: 'work', accountKey: 'k2' } }, accounts
  );
  assert.equal(byKey.accountKey, 'k2');
  const byEmail = subscriptions.matchProviderAccount(
    { provider: 'opencode', binding: { profileName: 'work', accountEmail: 'two@example.com' } }, accounts
  );
  assert.equal(byEmail.accountKey, 'k2');

  // Nothing but the ambiguous name: guessing would put the money on the wrong
  // account, so it stays unmatched and the rebind prompt asks.
  assert.equal(
    subscriptions.matchProviderAccount({ provider: 'opencode', binding: { profileName: 'work' } }, accounts),
    null
  );
  // A unique name still matches, which is the rung that survives a rotated key.
  assert.equal(
    subscriptions.matchProviderAccount(
      { provider: 'opencode', binding: { profileName: 'work', accountKey: 'expired' } },
      [accounts[0], { provider: 'opencode', accountKey: 'k9', accountName: 'personal' }]
    ).accountKey,
    'k1'
  );
});

test('an OpenCode subscription bound to a legacy account key follows its canonical workspace account', () => {
  const accounts = [
    {
      provider: 'opencode',
      accountKey: 'sha256:canonical',
      accountKeyAliases: ['sha256:legacy-go', 'sha256:legacy-zen'],
      accountName: 'work'
    },
    { provider: 'opencode', accountKey: 'sha256:other', accountName: 'personal' }
  ];
  const subscription = {
    provider: 'opencode',
    binding: { accountKey: 'sha256:legacy-go' }
  };

  assert.equal(subscriptions.matchProviderAccount(subscription, accounts).accountKey, 'sha256:canonical');
  assert.equal(subscriptions.needsRebinding(subscription, accounts), false);
});

test('two writes in the same millisecond cannot share a concurrency token', () => {
  const first = subscriptions.subscriptionDocument([], { updatedAt: '2026-08-02T09:00:00.000Z' });
  // updatedAt IS the token, so a second write landing in the same millisecond
  // must not reproduce it — the third write would then pass the staleness check
  // against a document it never read.
  const second = subscriptions.subscriptionDocument([], { previousUpdatedAt: first.updatedAt });
  assert.ok(second.updatedAt > first.updatedAt, `${second.updatedAt} should follow ${first.updatedAt}`);
  assert.equal(subscriptions.isStaleSubscriptionWrite(second, first.updatedAt), true);

  // A clock that has genuinely moved on is left alone.
  const later = subscriptions.subscriptionDocument([], { previousUpdatedAt: '2020-01-01T00:00:00.000Z' });
  assert.ok(later.updatedAt > '2020-01-01T00:00:00.000Z');
});

test('a currency with no exchange rate is not silently reinterpreted as USD', () => {
  const currencyApi = require('../../src/shared/currency');
  // The hubs validate against the same set the app can actually convert; storing
  // ZAR and later valuing it as USD would misreport the recorded cost.
  const stored = subscriptions.subscriptionDocument(
    [{ id: 'a', provider: 'codex', startDate: '2026-05-31', amountMinor: 1000, currency: 'ZAR' }],
    { currencyApi }
  );
  assert.equal(stored.subscriptions[0].currency, 'USD');
  assert.equal(
    subscriptions.subscriptionDocument(
      [{ id: 'a', provider: 'codex', startDate: '2026-05-31', currency: 'HKD' }],
      { currencyApi }
    ).subscriptions[0].currency,
    'HKD'
  );
});

test('custom service icons only accept bounded PNG thumbnails', () => {
  const record = { id: 'mosaic', provider: 'custom', customName: 'Mosaic', startDate: '2026-05-31' };
  for (const icon of ['', 'symbol:zap', 'emoji:🎨', 'data:image/svg+xml;base64,PHN2Zz4=', 'https://example.com/logo.png',
    png.replace('AAAEAAAABA', 'AAACAAAABA'), png + 'A'.repeat(24 * 1024),
    png.slice(0, 'data:image/png;base64,'.length + 48), png.slice(0, -16)]) {
    const normalized = normalizeSubscription({ ...record, customIcon: icon, customIconMonochrome: true });
    assert.equal(normalized.customIcon, undefined);
    assert.equal(normalized.customIconMonochrome, undefined);
  }
  assert.equal(normalizeSubscription({ ...record, provider: 'codex', customIcon: png }).customIcon, undefined);
  assert.equal(normalizeSubscription({ ...record, customIcon: png }).customIconMonochrome, undefined);
  assert.equal(normalizeSubscription({ ...record, customIcon: png, customIconMonochrome: 'true' }).customIconMonochrome, undefined);
  const stored = subscriptions.subscriptionDocument([{ ...record, customIcon: png, customIconMonochrome: true }]);
  assert.equal(stored.version, 2);
  assert.equal(stored.subscriptions[0].customIcon, png);
  assert.equal(stored.subscriptions[0].customIconMonochrome, true);
});

test('explicitly unbound subscriptions and custom services never hijack a sole provider account', () => {
  const unbound = subscription({
    provider: 'qoder',
    bindingMode: 'none',
    binding: { accountKey: 'sha256:ignored', profileName: 'ignored' }
  });
  assert.equal(unbound.bindingMode, 'none');
  assert.deepEqual(unbound.binding, { profileName: '', accountKey: '', accountEmail: '' });
  assert.equal(subscriptions.isBoundSubscription(unbound), false);
  const sole = [{ provider: 'qoder', accountKey: 'sha256:fresh' }];
  assert.equal(matchProviderAccount(unbound, sole), null);
  assert.equal(needsRebinding(unbound, [sole[0], { provider: 'qoder', accountKey: 'sha256:other' }]), false);

  const custom = normalizeSubscription({
    provider: 'custom',
    customName: 'Midjourney',
    customColor: '#10B981',
    planName: 'Standard',
    amountMinor: 3000,
    currency: 'USD',
    startDate: '2026-03-01'
  }, { currencyApi: currency });
  assert.equal(custom.provider, 'custom');
  assert.equal(custom.customName, 'Midjourney');
  assert.equal(custom.customColor, '#10b981');
  assert.equal(custom.bindingMode, 'none');
  assert.equal(subscriptions.isCustomProvider(custom.provider), true);
  assert.equal(matchProviderAccount(custom, [{ provider: 'custom', accountKey: 'k' }]), null);
});

test('multi-period subscriptions track cancel-gap-resubscribe and mid-stream plan upgrades accurately', () => {
  // Period 1: $20/mo Pro from 2026-01-01, cancelled ending 2026-03-01 (2 charges: Jan 1, Feb 1)
  // Gap in March 2026 ($0)
  // Period 2: $100/mo Max from 2026-04-01, auto-renewing (charges: Apr 1, May 1, Jun 1 as of 2026-06-15)
  const pro = { planName: 'Pro', currency: 'USD', amountMinor: 2000, interval: 'month', intervalCount: 1, startDate: '2026-01-01' };
  const cancelled = subscription({
    id: 'claude_multi',
    provider: 'claude',
    periods: [{ ...pro, autoRenew: false, endDate: '2026-03-01' }]
  });
  assert.equal(subscriptions.subscriptionStatus(cancelled, '2026-03-15'), 'ended');
  assert.equal(activeSubscriptions([cancelled], '2026-03-15').length, 0);

  const resumed = subscription({
    id: 'claude_multi',
    provider: 'claude',
    periods: [
      { ...pro, autoRenew: false, endDate: '2026-03-01' },
      { planName: 'Max', currency: 'USD', amountMinor: 10000, interval: 'month', intervalCount: 1, startDate: '2026-04-01', autoRenew: true }
    ]
  });

  assert.equal(resumed.periods.length, 2);
  // Top-level projections mirror the latest active period for backward compatibility.
  assert.equal(resumed.planName, 'Max');
  assert.equal(resumed.amountMinor, 10000);
  assert.equal(resumed.startDate, '2026-04-01');
  assert.equal(resumed.autoRenew, true);

  assert.equal(subscriptions.subscriptionStatus(resumed, '2026-06-15'), 'active');
  assert.equal(elapsedPeriods(resumed, '2026-06-15'), 5);
  assert.equal(paidToDateMinor(resumed, '2026-06-15'), (2 * 2000) + (3 * 10000));
  assert.equal(subscriptions.paidToDateUsd(resumed, currency, '2026-06-15'), 340);
  // Active coverage excludes the March gap: 2 months (Jan-Feb) + 2 months (Apr-Jun 15) = 4 whole months.
  assert.equal(subscribedMonths(resumed, '2026-06-15'), 4);

  // Monthly spend history reflects Jan=$20, Feb=$20, Mar=$0 (gap!), Apr=$100, May=$100, Jun=$100.
  const history = subscriptions.monthlySpendHistory([resumed], currency, 6, '2026-06-15');
  assert.deepEqual(
    history.map((b) => [b.month, b.totalUsd]),
    [
      ['2026-01', 20],
      ['2026-02', 20],
      ['2026-03', 0],
      ['2026-04', 100],
      ['2026-05', 100],
      ['2026-06', 100]
    ]
  );

  // Current billing cycle progress on 2026-06-16 (halfway through 30-day June cycle).
  const progress = subscriptions.currentCycleProgress(resumed, '2026-06-16');
  assert.equal(progress.cycleStart, '2026-06-01');
  assert.equal(progress.cycleEnd, '2026-07-01');
  assert.equal(progress.elapsedDays, 15);
  assert.equal(progress.totalDays, 30);
  assert.equal(progress.percent, 50);
});

test('top-up credit conversion separates actual paid spend from credited balance forecasts (#1382)', () => {
  // User paid ¥100 CNY on a relay and received $50 USD credit on 2026-08-01.
  const relay = topUp({
    currency: 'CNY',
    topUps: [{
      date: '2026-08-01',
      amountMinor: 10000,
      creditAmountMinor: 5000,
      creditCurrency: 'USD'
    }]
  });
  assert.equal(subscriptions.hasCreditConversion(relay), true);
  // Actual spend is ¥100 CNY (not $50 USD!).
  assert.equal(topUpTotalMinor(relay), 10000);
  assert.ok(monthlyAmountUsd(relay, currency, '2026-08-11') < 20);

  // Against a $30 USD live balance after 10 days: $50 credited - $30 left = $20 burned -> $2/day, 15 days left.
  const proj = topUpProjection(relay, 30, '2026-08-11', {
    currencyApi: currency,
    balanceCurrency: 'USD'
  });
  assert.equal(proj.dailyBurn, 2);
  assert.equal(proj.daysRemaining, 15);
  assert.equal(proj.exhaustDate, '2026-08-26');
});

test('findUnsupportedCurrency catches invalid currencies in top-level, nested periods and top-up credits', () => {
  assert.equal(subscriptions.findUnsupportedCurrency([
    { currency: 'USD', periods: [{ currency: 'EUR' }], topUps: [{ creditCurrency: 'CNY' }] }
  ], currency.CURRENCY_CODES), '');
  assert.equal(subscriptions.findUnsupportedCurrency([
    { currency: 'USD', periods: [{ currency: 'ZAR' }] }
  ], currency.CURRENCY_CODES), 'ZAR');
  assert.equal(subscriptions.findUnsupportedCurrency([
    { currency: 'USD', topUps: [{ creditCurrency: 'BTC' }] }
  ], currency.CURRENCY_CODES), 'BTC');
});

test('records group by service: accounts of one provider together, ended services last', () => {
  const today = '2026-07-20';
  const list = [
    subscription({ id: 'codex_plus', provider: 'codex', amountMinor: 15600, startDate: '2026-07-09' }),
    subscription({ id: 'codex_pro', provider: 'codex', amountMinor: 78800, startDate: '2026-07-06' }),
    subscription({ id: 'claude_pro', provider: 'claude', amountMinor: 14500, startDate: '2026-06-19' }),
    subscription({ id: 'zed_old', provider: 'zed', amountMinor: 4000, startDate: '2026-01-01', autoRenew: false, endDate: '2026-03-01' }),
    topUp({ id: 'or_ledger' }),
    subscription({ id: 'mj_a', provider: 'custom', customName: 'Midjourney', amountMinor: 8000 }),
    subscription({ id: 'mj_b', provider: 'custom', customName: 'midjourney ', amountMinor: 8000 })
  ];
  const groups = subscriptions.groupSubscriptionsByService(list, currency, today);

  assert.deepEqual(groups.map((group) => group.key), ['codex', 'custom:midjourney', 'claude', 'openrouter', 'zed']);
  const codex = groups[0];
  // Within a service the dearer plan leads.
  assert.deepEqual(codex.records.map((record) => record.subscription.id), ['codex_pro', 'codex_plus']);
  assert.equal(codex.activeCount, 2);
  const expected = list.slice(0, 2).reduce((sum, entry) => sum + monthlyAmountUsd(entry, currency, today), 0);
  assert.ok(expected > 0 && Math.abs(codex.monthlyUsd - expected) < 1e-9);
  // A custom service groups by name, whatever its case or padding.
  assert.equal(groups[1].records.length, 2);
  assert.equal(groups[3].topUpCount, 1);
  assert.equal(groups[3].ended, false);
  const zed = groups[4];
  assert.equal(zed.ended, true);
  assert.equal(zed.monthlyUsd, 0);
});

test('upcoming charges list the next renewals soonest first and flag plans that end', () => {
  const today = '2026-07-20';
  const list = [
    subscription({ id: 'later', provider: 'claude', amountMinor: 14500, startDate: '2026-06-15' }),
    subscription({ id: 'soon', provider: 'codex', amountMinor: 15600, startDate: '2026-06-22' }),
    subscription({ id: 'ending', provider: 'grok', amountMinor: 138900, interval: 'month', startDate: '2026-06-25', autoRenew: false, endDate: '2026-07-25' }),
    subscription({ id: 'yearly', provider: 'zed', amountMinor: 4000, interval: 'year', startDate: '2026-01-01' }),
    topUp({ id: 'ledger' })
  ];
  const items = subscriptions.upcomingCharges(list, today, 30);

  assert.deepEqual(items.map((item) => [item.subscription.id, item.date, item.days]), [
    ['soon', '2026-07-22', 2],
    ['ending', '2026-07-25', 5],
    ['later', '2026-08-15', 26]
  ]);
  assert.equal(items[0].amountMinor, 15600);
  assert.equal(items[0].currency, 'HKD');
  // A plan that ends charges nothing more; it is listed for its last day.
  assert.equal(items[1].ends, true);
  assert.equal(items[1].amountMinor, 0);
  assert.equal(subscriptions.upcomingCharges(list, today, 3).length, 1);

  // A plan switching later still pays before the switch, and one not started
  // yet lists its first payment, as the calendar does.
  const switching = subscription({ id: 'switching', provider: 'claude', periods: [
    { planName: 'Pro', currency: 'USD', amountMinor: 2000, interval: 'month', intervalCount: 1, startDate: '2026-01-01' },
    { planName: 'Max', currency: 'USD', amountMinor: 10000, interval: 'month', intervalCount: 1, startDate: '2026-04-01' }
  ] });
  assert.deepEqual(subscriptions.upcomingCharges([switching], '2026-01-15', 30).map((item) => [item.date, item.amountMinor, item.ends]), [['2026-02-01', 2000, false]]);
  // The total counts every payment in the window, not just each record's next.
  const twice = subscription({ id: 'twice', provider: 'claude', currency: 'USD', amountMinor: 2000, startDate: '2026-01-15' });
  assert.equal(subscriptions.upcomingCharges([twice], '2026-02-14', 30).length, 1);
  assert.equal(subscriptions.upcomingChargesUsd([twice], currency, '2026-02-14', 30), 40);
  // A free cycle does not stand in for the paid one after it.
  const freeFirst = subscription({ id: 'free', provider: 'claude', periods: [
    { planName: 'Free', currency: 'USD', amountMinor: 0, interval: 'month', intervalCount: 1, startDate: '2026-07-01' },
    { planName: 'Pro', currency: 'USD', amountMinor: 2000, interval: 'month', intervalCount: 1, startDate: '2026-08-10' }
  ] });
  assert.deepEqual(subscriptions.upcomingCharges([freeFirst], '2026-07-15', 30).map((item) => [item.date, item.amountMinor]), [['2026-08-10', 2000]]);
  const scheduled = subscription({ id: 'scheduled', provider: 'claude', amountMinor: 5000, startDate: '2026-12-15' });
  assert.deepEqual(subscriptions.upcomingCharges([scheduled], '2026-12-07', 30).map((item) => [item.date, item.days, item.amountMinor]), [['2026-12-15', 8, 5000]]);
});

test('charges between two dates cover billed, projected, ending and top-up events', () => {
  const today = '2026-07-20';
  const list = [
    subscription({ id: 'monthly', amountMinor: 15600, startDate: '2026-06-09' }),
    subscription({ id: 'stopping', provider: 'grok', amountMinor: 1000, startDate: '2026-06-25', autoRenew: false }),
    subscription({ id: 'moved', provider: 'claude', amountMinor: 14500, startDate: '2026-05-03', nextRenewalOverride: '2026-07-28' }),
    topUp({ id: 'ledger' })
  ];
  const events = subscriptions.chargesBetween(list, '2026-07-01', '2026-08-31', today);

  assert.deepEqual(events.map((event) => [event.subscription.id, event.date, event.kind, event.projected]), [
    ['moved', '2026-07-03', 'charge', false],
    ['ledger', '2026-07-08', 'topup', false],
    ['monthly', '2026-07-09', 'charge', false],
    ['stopping', '2026-07-25', 'ends', true],
    // The manual next-charge date wins, and later cycles step from it.
    ['moved', '2026-07-28', 'charge', true],
    ['monthly', '2026-08-09', 'charge', true],
    ['moved', '2026-08-28', 'charge', true]
  ]);
  assert.equal(events[1].amountMinor, 10000);
  assert.equal(events[3].amountMinor, 0);
  // A charge due today is counted once.
  const due = subscriptions.chargesBetween([list[0]], '2026-07-01', '2026-07-31', '2026-07-09');
  assert.deepEqual(due.map((event) => [event.date, event.projected]), [['2026-07-09', false]]);
  assert.deepEqual(subscriptions.chargesBetween(list, '2026-08-01', '2026-07-01', today), []);
});

test('a plan history edits as drafts: earlier plans run into the next unless they stopped first', () => {
  const currencyApi = currency;
  const record = subscriptions.normalizeSubscription({
    provider: 'codex',
    periods: [
      { id: 'plus', planName: 'Plus', amountMinor: 15600, currency: 'HKD', startDate: '2026-03-06', endDate: '2026-10-06', autoRenew: false },
      { id: 'pro', planName: 'Pro', amountMinor: 78800, currency: 'HKD', startDate: '2026-10-06' }
    ]
  });
  const drafts = subscriptions.periodDrafts(record);
  // Plus ran into Pro, so its draft keeps no end of its own.
  assert.deepEqual(drafts.map((period) => [period.id, period.endDate]), [['plus', null], ['pro', null]]);
  assert.equal(subscriptions.periodDraftError(drafts, { today: '2026-12-07', currencyApi }), null);

  // Moving Pro's start moves where Plus stops.
  const moved = drafts.map((period) => (period.id === 'pro' ? { ...period, startDate: '2026-10-20' } : period));
  const settled = subscriptions.settlePeriodDrafts(moved);
  assert.deepEqual(settled.map((period) => [period.id, period.endDate, period.autoRenew]), [['plus', '2026-10-20', false], ['pro', null, true]]);

  // An earlier plan slots in a cycle before the first, ending where it begins.
  const earlier = subscriptions.newPeriodDraft(drafts[0], 'earlier', '2026-12-07');
  assert.equal(earlier.startDate, '2026-02-06');
  assert.equal(earlier.endDate, null);
  assert.equal(subscriptions.periodDraftError([earlier, ...drafts], { today: '2026-12-07', currencyApi })?.code, 'amount');

  // A free plan is written as 0 on purpose; only a blank or negative amount is missing.
  assert.equal(subscriptions.periodDraftError([{ ...earlier, amountMinor: 0 }, ...drafts], { today: '2026-12-07', currencyApi }), null);
  assert.equal(subscriptions.periodDraftError([{ ...earlier, amountMinor: -100 }, ...drafts], { today: '2026-12-07', currencyApi })?.code, 'amount');
  assert.deepEqual(['', '  ', '0', '0.00', '12.5', '-1', 'abc'].map(subscriptions.amountMinorFromField), [null, null, 0, 0, 1250, null, null]);

  const check = (periods) => subscriptions.periodDraftError(periods, { today: '2026-12-07', currencyApi })?.code || null;
  assert.equal(check([{ ...drafts[0], endDate: '2026-11-01' }, drafts[1]]), 'overlap');
  assert.equal(check([{ ...drafts[0], endDate: '2026-03-01' }, drafts[1]]), 'endDate');
  assert.equal(check([drafts[0], { ...drafts[1], startDate: '2026-03-06' }]), 'sameStart');
  assert.equal(check([drafts[0], { ...drafts[1], startDate: '2027-01-01' }]), 'futureDate');
  assert.equal(check([drafts[0], { ...drafts[1], currency: 'JPY', amountMinor: 150050 }]), 'wholeAmount');
  // A gap is allowed: Plus stopped in June, Pro began in October.
  const gap = subscriptions.settlePeriodDrafts([{ ...drafts[0], endDate: '2026-06-06' }, drafts[1]]);
  assert.equal(gap[0].endDate, '2026-06-06');
  assert.equal(check([{ ...drafts[0], endDate: '2026-06-06' }, drafts[1]]), null);
});

test('paid to date counts every billed charge and top-up per service, from the first real payment', () => {
  const list = [
    // Plus from March, Pro from October: two plans, one service.
    { id: 'codex', provider: 'codex', kind: 'subscription', currency: 'USD', periods: [
      { id: 'p1', planName: 'Plus', amountMinor: 2000, currency: 'USD', interval: 'month', intervalCount: 1, startDate: '2026-03-06', autoRenew: false, endDate: '2026-10-06' },
      { id: 'p2', planName: 'Pro', amountMinor: 10000, currency: 'USD', interval: 'month', intervalCount: 1, startDate: '2026-10-06', autoRenew: true }
    ] },
    // A free seat started earlier is not where spending starts.
    { id: 'zed', provider: 'zed', kind: 'subscription', amountMinor: 0, currency: 'USD', interval: 'year', intervalCount: 1, startDate: '2025-09-01', autoRenew: true },
    { id: 'ds', provider: 'deepseek', kind: 'topup', currency: 'USD', topUps: [{ date: '2026-05-09', amountMinor: 500 }, { date: '2025-12-20', amountMinor: 300 }] }
  ].map((entry) => subscriptions.normalizeSubscription(entry, { currencyApi: currency }));
  const today = '2026-12-07';

  assert.equal(subscriptions.firstPaidDate(list), '2025-12-20');
  const all = subscriptions.paidBetween(list, currency, subscriptions.firstPaidDate(list), today, today);
  // Plus: Mar–Sep is seven charges; Pro: Oct, Nov, Dec is three.
  assert.equal(all.byGroup.codex, (7 * 20) + (3 * 100));
  assert.equal(all.byGroup.deepseek, 8);
  assert.equal(all.byGroup.zed, undefined);
  assert.equal(all.totalUsd, 440 + 8);
  assert.equal(all.count, 12);
  const year = subscriptions.paidBetween(list, currency, '2026-01-01', today, today);
  assert.equal(year.totalUsd, 440 + 5);
});

const monthly = (startDate, extra = {}) => ({
  id: 'sub_x', provider: 'codex', kind: 'subscription', planName: 'Plus', amountMinor: 2000, currency: 'USD',
  interval: 'month', intervalCount: 1, startDate, autoRenew: true, ...extra
});
const chargeDates = (list, from, to, today) => subscriptions.chargesBetween(list, from, to, today)
  .filter((event) => event.kind === 'charge').map((event) => `${event.date}${event.projected ? '*' : ''}`);

test('a plan that has not started is not paid for yet', () => {
  const later = monthly('2026-12-20');
  assert.deepEqual(subscriptions.activeSubscriptions([later], '2026-12-07'), []);
  assert.equal(subscriptions.monthlyTotalUsd([later], currency, '2026-12-07'), 0);
  // A resubscription after a lapse waits for its own start too.
  const resumed = monthly('2026-01-01', { periods: [
    { id: 'a', amountMinor: 2000, currency: 'USD', interval: 'month', startDate: '2026-01-01', endDate: '2026-06-01', autoRenew: false },
    { id: 'b', amountMinor: 2000, currency: 'USD', interval: 'month', startDate: '2026-12-20' }
  ] });
  assert.equal(subscriptions.monthlyTotalUsd([resumed], currency, '2026-12-07'), 0);
  assert.equal(subscriptions.monthlyTotalUsd([resumed], currency, '2026-12-21'), 20);
});

test('projected charges keep the anchor day and include a plan yet to start', () => {
  // The 31st comes back after February, as nextRenewalDate has it.
  assert.deepEqual(chargeDates([monthly('2026-01-31')], '2026-02-01', '2026-04-30', '2026-02-10'), ['2026-02-28*', '2026-03-31*', '2026-04-30*']);
  // A plan starting later shows its first charge.
  assert.deepEqual(chargeDates([monthly('2026-12-20')], '2026-12-01', '2026-12-31', '2026-12-07'), ['2026-12-20*']);
  // Raw periods without ids still find the running one.
  const raw = monthly('2026-01-05', { periods: [{ amountMinor: 2000, currency: 'USD', interval: 'month', startDate: '2026-01-05' }] });
  assert.deepEqual(chargeDates([raw], '2026-12-01', '2027-01-31', '2026-12-07'), ['2026-12-05', '2027-01-05*']);
  // A moved renewal stands in for the renewal it replaces, even on its day,
  // and never for the first payment.
  const moved = monthly('2026-07-20', { nextRenewalOverride: '2026-07-28' });
  assert.deepEqual(chargeDates([moved], '2026-07-01', '2026-08-31', '2026-07-20'), ['2026-07-20', '2026-07-28*', '2026-08-28*']);
  const movedLater = monthly('2026-06-20', { nextRenewalOverride: '2026-07-28' });
  assert.deepEqual(chargeDates([movedLater], '2026-07-01', '2026-08-31', '2026-07-20'), ['2026-07-28*', '2026-08-28*']);
  // The renewal it replaced stays replaced the next day and on the moved day,
  // and paid totals and cashflow read the same dates as the calendar.
  assert.deepEqual(chargeDates([movedLater], '2026-06-01', '2026-08-31', '2026-07-21'), ['2026-06-20', '2026-07-28*', '2026-08-28*']);
  assert.deepEqual(chargeDates([movedLater], '2026-06-01', '2026-08-31', '2026-07-28'), ['2026-06-20', '2026-07-28', '2026-08-28*']);
  for (const day of ['2026-07-20', '2026-07-21', '2026-07-27']) assert.equal(subscriptions.paidToDateMinor(movedLater, day), 2000, day);
  assert.equal(subscriptions.paidToDateMinor(movedLater, '2026-07-28'), 4000);
  const july = subscriptions.monthlySpendHistory([movedLater], currency, 2, '2026-07-21').find((bucket) => bucket.month === '2026-07');
  assert.equal(july.cashflowUsd, 0);
  // Renewals before the one a move replaces still come first.
  const movedFar = monthly('2026-06-01', { nextRenewalOverride: '2026-07-25' });
  assert.deepEqual(chargeDates([movedFar], '2026-06-01', '2026-08-31', '2026-06-30'), ['2026-06-01', '2026-07-01*', '2026-07-25*', '2026-08-25*']);
  assert.deepEqual(chargeDates([movedFar], '2026-06-01', '2026-08-31', '2026-07-01'), ['2026-06-01', '2026-07-01', '2026-07-25*', '2026-08-25*']);
  // A renewal on the start day is not a renewal.
  assert.equal(subscriptions.normalizeSubscription(monthly('2026-07-20', { nextRenewalOverride: '2026-07-20' })).nextRenewalOverride, null);
  // Cashflow reads the schedule as the calendar does: a passed move stays paid
  // on its own date, in place of the renewal it replaced.
  const expired = monthly('2026-06-20', { nextRenewalOverride: '2026-08-02' });
  assert.deepEqual(chargeDates([expired], '2026-07-01', '2026-08-10', '2026-08-03'), ['2026-08-02']);
  assert.equal(subscriptions.monthlySpendHistory([expired], currency, 3, '2026-08-03').find((bucket) => bucket.month === '2026-07').cashflowUsd, 0);
  // Past the moved date, later cycles stay anchored to it instead of jumping
  // back to the original start day overnight.
  assert.deepEqual(chargeDates([movedLater], '2026-06-01', '2026-08-31', '2026-07-29'), ['2026-06-20', '2026-07-28', '2026-08-28*']);
  assert.deepEqual(chargeDates([movedLater], '2026-06-01', '2026-09-30', '2026-08-29'), ['2026-06-20', '2026-07-28', '2026-08-28', '2026-09-28*']);
  // A renewal paid early stays paid: the total never steps back, and later
  // cycles continue on the moved anchor day without double-billing the old day.
  const early = monthly('2026-06-20', { nextRenewalOverride: '2026-07-10' });
  const paid = ['2026-07-09', '2026-07-10', '2026-07-11', '2026-07-20', '2026-08-10'].map((day) => subscriptions.paidToDateMinor(early, day));
  assert.deepEqual(paid, [2000, 4000, 4000, 4000, 6000]);
  assert.deepEqual(chargeDates([early], '2026-06-01', '2026-08-31', '2026-07-11'), ['2026-06-20', '2026-07-10', '2026-08-10*']);
  assert.equal(subscriptions.nextRenewalDate(early, '2026-07-11'), '2026-08-10');
  assert.equal(subscriptions.nextChargeDate(early, '2026-07-11'), '2026-08-10');
  // Stopping the plan keeps that payment: switching to another plan, through
  // the editor's drafts, or cancelling. A move on or after the stop never ran,
  // and a single non-renewing cycle (no explicit endDate) never bills twice.
  const switched = subscriptions.normalizeSubscription({
    id: 'sw', provider: 'x',
    periods: [{ ...early, id: 'p1' }, { ...monthly('2026-07-15'), id: 'p2', amountMinor: 10000 }]
  });
  assert.equal(subscriptions.paidToDateMinor(switched, '2026-07-15'), 14000);
  const settled = subscriptions.settlePeriodDrafts(subscriptions.periodDrafts(switched));
  assert.equal(settled[0].nextRenewalOverride, '2026-07-10');
  assert.equal(subscriptions.paidToDateMinor({ ...switched, periods: settled }, '2026-07-15'), 14000);
  assert.deepEqual(chargeDates([{ ...early, autoRenew: false, endDate: '2026-08-10' }], '2026-06-01', '2026-12-31', '2026-12-01'), ['2026-06-20', '2026-07-10']);
  assert.deepEqual(chargeDates([{ ...movedLater, autoRenew: false, endDate: '2026-08-28' }], '2026-06-01', '2026-12-31', '2026-12-01'), ['2026-06-20', '2026-07-28']);
  assert.deepEqual(chargeDates([{ ...early, autoRenew: false, endDate: '2026-07-10' }], '2026-06-01', '2026-12-31', '2026-12-01'), ['2026-06-20']);
  assert.equal(subscriptions.normalizeSubscription({ ...early, autoRenew: false, endDate: '2026-07-10' }).nextRenewalOverride, null);
  assert.deepEqual(chargeDates([{ ...early, autoRenew: false, endDate: null }], '2026-06-01', '2026-12-31', '2026-12-01'), ['2026-06-20']);
  assert.equal(subscriptions.normalizeSubscription({ ...early, autoRenew: false, endDate: null }).nextRenewalOverride, null);
  // An explicit coverage stop also blocks a later override even if autoRenew is true,
  // so a renewal strictly before the stop is never dropped.
  const stoppedWithLateMove = monthly('2026-06-01', { autoRenew: true, endDate: '2026-07-10', nextRenewalOverride: '2026-07-12' });
  assert.deepEqual(chargeDates([stoppedWithLateMove], '2026-06-01', '2026-07-31', '2026-07-31'), ['2026-06-01', '2026-07-01']);
  // A plan not started yet projects its move like a running one.
  assert.deepEqual(chargeDates([early], '2026-06-01', '2026-08-31', '2026-06-01'), ['2026-06-20*', '2026-07-10*', '2026-08-10*']);
});

test('the next renewal and its countdown read the calendar schedule around a move', () => {
  // A move replaces the renewal nearest it; the one before it still comes first.
  const movedFar = monthly('2026-06-01', { nextRenewalOverride: '2026-07-25' });
  assert.equal(subscriptions.nextRenewalDate(movedFar, '2026-06-30'), '2026-07-01');
  assert.equal(coverageEndDate(movedFar, '2026-06-30'), '2026-07-01');
  assert.equal(daysUntilRenewal(movedFar, '2026-06-30'), 1);
  assert.equal(subscriptions.upcomingCharges([movedFar], '2026-06-30')[0].date, '2026-07-01');
  assert.equal(subscriptions.nextRenewalDate(movedFar, '2026-07-02'), '2026-07-25');
  assert.equal(subscriptions.nextRenewalDate(movedFar, '2026-07-25'), '2026-07-25');
  // A move that replaces the very next renewal is that renewal.
  const movedNear = monthly('2026-06-20', { nextRenewalOverride: '2026-07-28' });
  assert.equal(subscriptions.nextRenewalDate(movedNear, '2026-07-01'), '2026-07-28');
});

test('the cycle ring starts at the latest payment, not a renewal a move replaced', () => {
  const cycle = (record, today) => {
    const progress = subscriptions.currentCycleProgress(record, today);
    return `${progress.cycleStart}→${progress.cycleEnd}`;
  };
  // 07-28 stands in for 07-20, so the cycle running on 07-21 began on 06-20,
  // and from 07-28 onward both the moved day and the next day stay anchored.
  const movedLater = monthly('2026-06-20', { nextRenewalOverride: '2026-07-28' });
  assert.equal(cycle(movedLater, '2026-07-21'), '2026-06-20→2026-07-28');
  assert.equal(cycle(movedLater, '2026-07-28'), '2026-07-28→2026-08-28');
  assert.equal(cycle(movedLater, '2026-07-29'), '2026-07-28→2026-08-28');
  const movedEarly = monthly('2026-06-20', { nextRenewalOverride: '2026-07-10' });
  assert.equal(cycle(movedEarly, '2026-07-10'), '2026-07-10→2026-08-10');
  assert.equal(cycle(movedEarly, '2026-07-11'), '2026-07-10→2026-08-10');
  // A renewal before the move still starts a cycle of its own.
  const movedFar = monthly('2026-06-01', { nextRenewalOverride: '2026-07-25' });
  assert.equal(cycle(movedFar, '2026-06-30'), '2026-06-01→2026-07-01');
  assert.equal(cycle(movedFar, '2026-07-02'), '2026-07-01→2026-07-25');
  // The anchor day comes back after a short month.
  assert.equal(cycle(monthly('2026-01-31'), '2026-03-15'), '2026-02-28→2026-03-31');
});

test('the next payment reads the billed schedule, and points are not money', () => {
  // Cancelled for 2027-01-10 but still billed on 2026-12-10.
  const cancelled = monthly('2026-01-10', { endDate: '2027-01-10', autoRenew: false, periods: [
    { id: 'a', amountMinor: 2000, currency: 'USD', interval: 'month', startDate: '2026-01-10', endDate: '2027-01-10', autoRenew: false }
  ] });
  assert.equal(coverageEndDate(cancelled, '2026-12-08'), '2027-01-10');
  assert.equal(subscriptions.nextChargeDate(cancelled, '2026-12-08'), '2026-12-10');
  assert.equal(subscriptions.nextChargeDate(cancelled, '2027-01-11'), '');
  const yearly = monthly('2026-03-01', { interval: 'year' });
  assert.equal(subscriptions.nextChargeDate(yearly, '2026-12-08'), '2027-03-01');
  // Cycles run up to 24 years, and a resumption can be scheduled further out still.
  const triennial = monthly('2026-12-07', { interval: 'year', intervalCount: 3 });
  assert.equal(subscriptions.nextChargeDate(triennial, '2026-12-08'), '2029-12-07');
  const longest = monthly('2026-12-07', { interval: 'year', intervalCount: 24 });
  assert.equal(subscriptions.nextChargeDate(longest, '2026-12-08'), '2050-12-07');
  const resumed = monthly('2026-01-01', { periods: [
    { id: 'a', amountMinor: 2000, currency: 'USD', interval: 'month', startDate: '2026-01-01', endDate: '2026-03-01', autoRenew: false },
    { id: 'b', amountMinor: 2000, currency: 'USD', interval: 'month', startDate: '2030-06-01' }
  ] });
  assert.equal(subscriptions.nextChargeDate(resumed, '2026-12-08'), '2030-06-01');
  // A move can stand in for a renewal beyond one cycle out.
  const movedYearly = monthly('2026-12-01', { interval: 'year', nextRenewalOverride: '2028-05-01' });
  assert.equal(subscriptions.nextChargeDate(movedYearly, '2026-12-08'), '2028-05-01');
  // A ledger is never set against a balance in provider points.
  const ledger = { id: 't', provider: 'trae', kind: 'topup', currency: 'USD', topUps: [{ date: '2026-11-01', amountMinor: 10000 }] };
  assert.equal(subscriptions.isMoneyCurrency('CREDITS', currency), false);
  assert.equal(subscriptions.isMoneyCurrency('usd', currency), true);
  assert.equal(subscriptions.topUpProjection(ledger, 50, '2026-12-01', { currencyApi: currency, balanceCurrency: 'CREDITS' }), null);
  assert.ok(subscriptions.topUpProjection(ledger, 50, '2026-12-01', { currencyApi: currency, balanceCurrency: 'USD' }));
});

test('a scheduled switch keeps the running plan in view and is not an end', () => {
  const record = subscriptions.normalizeSubscription(monthly('2026-05-01', { periods: [
    { id: 'a', planName: 'Pro', amountMinor: 2000, currency: 'USD', interval: 'month', startDate: '2026-05-01' },
    { id: 'b', planName: 'Max', amountMinor: 20000, currency: 'USD', interval: 'month', startDate: '2026-08-01' }
  ] }));
  const today = '2026-06-10';
  // The top-level fields are the latest plan; the plan it is on is the running one.
  assert.equal(record.planName, 'Max');
  assert.equal(subscriptions.currentPeriod(record, today).planName, 'Pro');
  assert.equal(subscriptions.currentPeriod(record, '2026-08-01').planName, 'Max');
  // It carries on: active, renewing on the old plan's cadence, then the new plan's first payment.
  assert.equal(subscriptions.subscriptionStatus(record, today), 'active');
  assert.equal(subscriptions.nextRenewalDate(record, today), '2026-07-01');
  assert.equal(coverageEndDate(record, today), '2026-07-01');
  assert.equal(subscriptions.nextRenewalDate(record, '2026-07-02'), '2026-08-01');
  // Each payment names the plan it bills, and the handover day is no end.
  const events = subscriptions.chargesBetween([record], today, '2026-08-31', today);
  assert.deepEqual(events.map((event) => `${event.kind}:${event.date}:${event.planName}`), ['charge:2026-07-01:Pro', 'charge:2026-08-01:Max']);
  assert.deepEqual(subscriptions.upcomingCharges([record], today).map((item) => [item.date, item.planName, item.amountMinor]), [['2026-07-01', 'Pro', 2000]]);
  // A plan that stops with a gap before the next one still ends.
  const gap = subscriptions.normalizeSubscription(monthly('2026-05-01', { periods: [
    { id: 'a', planName: 'Pro', amountMinor: 2000, currency: 'USD', interval: 'month', startDate: '2026-05-01', endDate: '2026-07-01', autoRenew: false },
    { id: 'b', planName: 'Max', amountMinor: 20000, currency: 'USD', interval: 'month', startDate: '2026-09-01' }
  ] }));
  assert.equal(subscriptions.subscriptionStatus(gap, today), 'cancelling');
  assert.ok(subscriptions.chargesBetween([gap], today, '2026-08-31', today).some((event) => event.kind === 'ends'));
});

test('a lapsed single plan stops counting months at its end', () => {
  const lapsed = monthly('2026-01-01', { autoRenew: false });
  assert.equal(subscriptions.subscribedMonths(lapsed, '2026-12-07'), 1);
});

test('plans that overlap are settled one after another, gaps kept', () => {
  const record = subscriptions.normalizeSubscription(monthly('2026-01-01', { periods: [
    { id: 'a', amountMinor: 2000, currency: 'USD', interval: 'month', startDate: '2026-01-01' },
    { id: 'b', amountMinor: 10000, currency: 'USD', interval: 'month', startDate: '2026-02-01' }
  ] }));
  assert.equal(record.periods[0].endDate, '2026-02-01');
  assert.equal(record.periods[0].autoRenew, false);
  assert.equal(subscriptions.paidBetween([record], currency, '2026-02-01', '2026-02-28', '2026-02-10').totalUsd, 100);
  const gap = subscriptions.normalizeSubscription(monthly('2026-01-01', { periods: [
    { id: 'a', amountMinor: 2000, currency: 'USD', interval: 'month', startDate: '2026-01-01', endDate: '2026-03-01', autoRenew: false },
    { id: 'b', amountMinor: 2000, currency: 'USD', interval: 'month', startDate: '2026-06-01' }
  ] }));
  assert.equal(gap.periods[0].endDate, '2026-03-01');
});

test('value over a year or the whole span sets paid against usage over the same stretch', () => {
  const list = [monthly('2026-10-01', { amountMinor: 10000 })];
  const monthlyHistory = [
    { month: '2026-09', perClient: { codex: { cost: 999 } } },
    { month: '2026-10', perClient: { codex: { cost: 300 } } },
    { month: '2026-11', perClient: { codex: { cost: 200 }, claude: { cost: 50 } } },
    { month: '2026-12', perClient: { codex: { cost: 1 } } }
  ];
  const usageUsd = (providerId, from) => subscriptions.providerUsageUsd({
    providerId, from, today: '2026-12-07', monthClientCosts: { codex: 100 }, monthly: monthlyHistory, providerOf: (client) => client
  });
  const value = (scope) => subscriptions.subscriptionValue(list, { scope, today: '2026-12-07', currencyApi: currency, usageUsd });
  assert.deepEqual(value('month'), { multiple: 1, usageUsd: 100, paidUsd: 100 });
  // From the first payment: Oct and Nov from history (the running month from
  // live stats, not history's stale copy), September before it left out.
  assert.deepEqual(value('all'), { multiple: 2, usageUsd: 600, paidUsd: 300 });
  assert.deepEqual(value('year'), value('all'));
});

test('a plan running until a scheduled switch keeps billing each cycle, named for its own plan', () => {
  const record = subscription({
    provider: 'claude',
    periods: [
      { planName: 'Pro', currency: 'USD', amountMinor: 2000, interval: 'month', intervalCount: 1, startDate: '2026-01-01' },
      { planName: 'Max', currency: 'USD', amountMinor: 10000, interval: 'month', intervalCount: 1, startDate: '2026-04-01', autoRenew: true }
    ]
  });
  const charges = subscriptions.chargesBetween([record], '2026-01-01', '2026-04-30', '2026-01-15')
    .filter((event) => event.kind === 'charge')
    .map((event) => [event.date, event.planName, event.projected]);
  assert.deepEqual(charges, [
    ['2026-01-01', 'Pro', false],
    ['2026-02-01', 'Pro', true],
    ['2026-03-01', 'Pro', true],
    ['2026-04-01', 'Max', true]
  ]);
});

test('usage before a mid-month first payment stays out of the value, when daily history has it', () => {
  const providerOf = (client) => client;
  const monthlyHistory = [{ month: '2026-10', perClient: { codex: { cost: 1000 } } }];
  const daily = [
    { date: '2026-10-05', perClient: { codex: { cost: 900 } } },
    { date: '2026-10-31', perClient: { codex: { cost: 100 } } }
  ];
  const usage = (from, rows) => subscriptions.providerUsageUsd({
    providerId: 'codex', from, today: '2026-11-03', monthClientCosts: { codex: 50 }, monthly: monthlyHistory, daily: rows, providerOf
  });
  assert.equal(usage('2026-10-31', daily), 150);
  // A sub-cent month is still usage, not nothing.
  assert.equal(subscriptions.providerUsageUsd({
    providerId: 'codex', from: '2026-11-01', today: '2026-11-03', monthClientCosts: { codex: 0.004 }, providerOf
  }), 0.004);
  // Without that month's days, the whole month stands in.
  assert.equal(usage('2026-10-31', []), 1050);
  // In the running month, the live total keeps today's latest usage.
  assert.equal(subscriptions.providerUsageUsd({
    providerId: 'codex', from: '2026-11-02', today: '2026-11-03', monthClientCosts: { codex: 80 },
    daily: [{ date: '2026-11-01', perClient: { codex: { cost: 30 } } }, { date: '2026-11-02', perClient: { codex: { cost: 20 } } }], providerOf
  }), 50);
});

test('two plans starting the same day bill once, and a resumption counts down to its own start', () => {
  const sameDay = subscription({ provider: 'claude', periods: [
    { id: 'a', planName: 'Pro', currency: 'USD', amountMinor: 2000, interval: 'month', intervalCount: 1, startDate: '2026-02-01' },
    { id: 'b', planName: 'Max', currency: 'USD', amountMinor: 10000, interval: 'month', intervalCount: 1, startDate: '2026-02-01' }
  ] });
  assert.deepEqual(subscriptions.chargesBetween([sameDay], '2026-02-01', '2026-03-31', '2026-03-15')
    .filter((event) => event.kind === 'charge').map((event) => [event.date, event.planName]), [['2026-02-01', 'Max'], ['2026-03-01', 'Max']]);
  // Paid to date agrees with the calendar: the earlier plan billed nothing.
  assert.equal(subscriptions.paidToDateMinor(sameDay, '2026-02-01'), 10000);
  assert.equal(subscriptions.paidToDateUsd(sameDay, currency, '2026-03-15'), 200);
  // A paid plan superseded by a free plan on its start day never billed either,
  // so firstPaidDate skips it instead of pulling earlier usage into ROI.
  const replacedByFree = subscription({ provider: 'claude', periods: [
    { id: 'a', planName: 'Pro', currency: 'USD', amountMinor: 2000, interval: 'month', intervalCount: 1, startDate: '2026-02-01' },
    { id: 'b', planName: 'Student', currency: 'USD', amountMinor: 0, interval: 'month', intervalCount: 1, startDate: '2026-02-01' }
  ] });
  assert.equal(subscriptions.firstPaidDate([replacedByFree]), '');
  const laterPaid = subscription({ provider: 'claude', periods: [
    ...replacedByFree.periods,
    { id: 'c', planName: 'Max', currency: 'USD', amountMinor: 10000, interval: 'month', intervalCount: 1, startDate: '2026-05-01' }
  ] });
  assert.equal(subscriptions.firstPaidDate([laterPaid]), '2026-05-01');
  // A plan scheduled in the future has not been paid yet when filtered by today.
  const futureOnly = subscription({ provider: 'claude', startDate: '2027-01-15', amountMinor: 2000 });
  assert.equal(subscriptions.firstPaidDate([futureOnly], '2026-12-08'), '');
  assert.equal(subscriptions.firstPaidDate([futureOnly], '2027-01-15'), '2027-01-15');

  const resumed = subscription({ provider: 'claude', periods: [
    { planName: 'Pro', currency: 'USD', amountMinor: 2000, interval: 'month', intervalCount: 1, startDate: '2026-01-01', endDate: '2026-06-01', autoRenew: false },
    { planName: 'Pro', currency: 'USD', amountMinor: 2000, interval: 'month', intervalCount: 1, startDate: '2026-12-20' }
  ] });
  assert.equal(subscriptions.subscriptionStatus(resumed, '2026-12-07'), 'scheduled');
  assert.equal(subscriptions.scheduledStartDate(resumed, '2026-12-07'), '2026-12-20');
});
