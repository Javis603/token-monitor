'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createService, day, device, load } = require('../helpers/leaderboard');

const ROOT = path.resolve(__dirname, '../../leaderboard');
const deployed = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/prices.json'), 'utf8'));
const DAILY = '40 19 * * *';
const SOL = 'gpt-6-1-sol';
// Just after the deployed list was made, whenever that was.
const START = new Date(Date.parse(deployed.updated) + 3_600_000).toISOString();

const listing = (input, output, cacheRead, cacheWrite) => ({
  mode: 'chat', litellm_provider: 'azure', input_cost_per_token: input / 1e12, output_cost_per_token: output / 1e12,
  cache_read_input_token_cost: cacheRead / 1e12, cache_creation_input_token_cost: cacheWrite / 1e12
});
const TIERED = ['input_cost_per_token', 'output_cost_per_token', 'cache_read_input_token_cost', 'cache_creation_input_token_cost'];
const withDearest = (entry, dearest) => ({ ...entry,
  ...Object.fromEntries(TIERED.map((field, index) => [`${field}_above_272k_tokens`, dearest[index] / 1e12])) });
// LiteLLM's list as it would look with the deployed prices.
const catalog = () => Object.fromEntries(Object.values(deployed.models).map(([name, ...prices]) =>
  [name, withDearest(listing(...prices), prices.slice(4))]));
const times = (factor) => {
  const prices = deployed.models[SOL].slice(1).map(price => price * factor);
  return withDearest(listing(...prices), prices.slice(4));
};

async function start(t) {
  const service = await createService(t, { now: START });
  const { loadPrices, priceFor, priceRev } = await load('prices.js');
  service.prices.catalog = catalog();
  // Forgets the list an earlier test stored.
  await loadPrices(service.db);
  return {
    service, priceRev,
    // The input price in use, as a multiple of the deployed one.
    async price(name = SOL) {
      await loadPrices(service.db);
      return priceFor(name)?.[1] / deployed.models[SOL][1];
    },
    async nextDay() {
      service.advance(86_400);
      await service.tick(DAILY);
    }
  };
}

test('a new daily list names new models and prices everyone again', async (t) => {
  const { service, nextDay } = await start(t);
  const names = async () => (await service.call('GET', '/v1/model-names')).body.names;
  const cost = async () => (await service.call('GET', '/v1/board?period=all&sort=tokens')).body.rows[0].cost;
  const key = await service.join(1, 'ann', device('a'));
  await service.upload(key, [{ id: device('a'), days: [day(START.slice(0, 10), { codex: 1e8 }, { [SOL]: 1e8 })] }]);
  await service.tick();
  const before = await cost();
  assert.equal((await names())['brand-new-1'], undefined);

  service.prices.catalog['azure/brand-new.1'] = listing(1e6, 2e6, 1e5, 1e6);
  service.prices.catalog['gpt-6.1-sol'] = times(2);
  await nextDay();
  assert.equal((await names())['brand-new-1'], 'brand-new.1');
  await service.tick();
  await service.tick();
  assert.ok(Math.abs(await cost() - before * 2) < 0.02);
});

test('the daily schedule only updates prices, and the service knows its name', async (t) => {
  const { service } = await start(t);
  await service.tick(DAILY);
  assert.equal(service.db.sqlite.prepare('SELECT count(*) AS n FROM boards').get().n, 0);
  assert.equal(service.db.sqlite.prepare('SELECT count(*) AS n FROM prices').get().n, 1);
  assert.ok(fs.readFileSync(path.join(ROOT, 'wrangler.toml'), 'utf8').includes(`"${DAILY}"`));
});

test('everything that prices usage first looks for a newer list', async (t) => {
  const { service, nextDay } = await start(t);
  const { priceFor } = await load('prices.js');
  const key = await service.join(1, 'ann', device('a'));
  const upload = (tokens) => service.upload(key, [{ id: device('a'), days: [day(START.slice(0, 10), { codex: tokens }, { [SOL]: tokens })] }]);
  await upload(1000);
  let factor = 1;
  for (const [name, read] of Object.entries({
    boards: () => service.tick(),
    upload: () => upload(2000),
    names: () => service.call('GET', '/v1/model-names'),
    person: () => service.call('GET', '/v1/profiles/1'),
    review: () => service.review(1)
  })) {
    factor = 3 - factor;
    service.prices.catalog['gpt-6.1-sol'] = times(factor);
    await nextDay();
    await read();
    assert.equal(priceFor(SOL)[1], deployed.models[SOL][1] * factor, name);
  }
});

test('a delayed history upload does not replace prices already refreshed by another request', async t => {
  const { service, nextDay, price, priceRev } = await start(t);
  const key = await service.join(1, 'ann', device('a'));
  service.prices.catalog['gpt-6.1-sol'] = times(2);
  await nextDay();
  let latest;
  service.interrupt('after', async () => {
    service.prices.catalog['gpt-6.1-sol'] = times(3);
    await nextDay();
    assert.equal(await price(), 3);
    latest = priceRev();
  });
  const older = new Date(Date.parse(START) - 60 * 86_400_000).toISOString().slice(0, 10);
  const result = await service.upload(key, [{ id: device('a'), days: [day(older, { codex: 1e8 }, { [SOL]: 1e8 })] }]);
  assert.equal(result.body.changedDays, 1);
  assert.equal(priceRev(), latest);
  assert.equal(service.db.sqlite.prepare('SELECT price_rev FROM accounts').get().price_rev, latest);
});

test('an upload right after a price change does not leave older months at the old price', async (t) => {
  const { service, nextDay } = await start(t);
  const today = START.slice(0, 10);
  const older = new Date(Date.parse(today) - 60 * 86_400_000).toISOString().slice(0, 10);
  const key = await service.join(1, 'ann', device('a'));
  const upload = (...days) => service.upload(key, [{ id: device('a'), days: days.map(([date, tokens]) => day(date, { codex: tokens }, { [SOL]: tokens })) }]);
  const cost = () => service.db.sqlite.prepare('SELECT all_c FROM accounts').get().all_c;
  await upload([older, 1e8], [today, 1e8]);
  await service.tick();
  const before = cost();
  service.prices.catalog['gpt-6.1-sol'] = times(2);
  await nextDay();
  assert.equal((await upload([today, 2e8])).body.changedDays, 1);
  await service.tick();
  assert.equal(cost(), before * 3);

  // The job priced the account from a newer list while this upload still used the last one.
  service.db.sqlite.exec("UPDATE accounts SET price_rev = 'newer'");
  service.advance(900);
  await upload([today, 3e8]);
  assert.equal(service.db.sqlite.prepare('SELECT price_rev FROM accounts').get().price_rev, '');
});

test('an unchanged list keeps its revision, so nobody is priced again', async (t) => {
  const { price, priceRev, nextDay } = await start(t);
  const before = priceRev();
  await nextDay();
  assert.equal(await price(), 1);
  assert.equal(priceRev(), before);
});

test('a failed or broken list changes nothing', async (t) => {
  const { service, price, nextDay } = await start(t);
  service.prices.catalog['gpt-6.1-sol'] = times(2);
  service.prices.status = 500;
  await assert.rejects(nextDay(), /HTTP 500/);
  service.prices.status = 200;
  const full = service.prices.catalog;
  service.prices.catalog = Object.fromEntries(Object.entries(full).slice(0, 100));
  await assert.rejects(nextDay(), /most models are missing/);
  assert.equal(await price(), 1);
  service.prices.catalog = full;
  await nextDay();
  assert.equal(await price(), 2);
});

test('a model that left the list keeps its last price', async (t) => {
  const { service, price, nextDay } = await start(t);
  delete service.prices.catalog['gpt-6.1-sol'];
  await nextDay();
  await nextDay();
  assert.equal(await price(), 1);
});

test('a price that jumps counts once three lists in a row have it', async (t) => {
  const { service, price, nextDay } = await start(t);
  const sol = service.prices.catalog['gpt-6.1-sol'];
  const seen = [];
  for (const next of [times(10), times(10), sol, times(0.1), times(0.1), times(0.1), times(0.1)]) {
    service.prices.catalog['gpt-6.1-sol'] = next;
    await nextDay();
    seen.push(await price());
  }
  assert.deepEqual(seen, [1, 1, 1, 1, 1, 0.1, 0.1]);
});

test('losing the dearer prices of a model waits like any other jump', async (t) => {
  const { service, nextDay } = await start(t);
  const { loadPrices, priceFor } = await load('prices.js');
  const dearest = async () => { await loadPrices(service.db); return priceFor(SOL)[5]; };
  const before = await dearest();
  service.prices.catalog['gpt-6.1-sol'] = listing(...deployed.models[SOL].slice(1, 5));
  assert.ok(before > 3 * deployed.models[SOL][1]);
  await nextDay();
  assert.equal(await dearest(), before);
  await nextDay();
  await nextDay();
  assert.equal(await dearest(), deployed.models[SOL][1]);
});

test('a price that keeps jumping is never confirmed by the days before it', async (t) => {
  const { service, price, nextDay } = await start(t);
  const seen = [];
  for (const factor of [10, 0.1, 20, 21, 20]) {
    service.prices.catalog['gpt-6.1-sol'] = times(factor);
    await nextDay();
    seen.push(await price());
  }
  assert.deepEqual(seen, [1, 1, 1, 1, 20]);
});

test('values that cannot be a price are left out', async (t) => {
  const { service, price, nextDay } = await start(t);
  const good = listing(1e6, 2e6, 1e5, 1e6);
  Object.assign(service.prices.catalog, {
    'per-million': { ...good, output_cost_per_token: 2 },
    'text-price': { ...good, input_cost_per_token: '0.000001' },
    'free-model': { ...good, input_cost_per_token: 0 },
    '<b>name': good,
    'odd-cache': { ...good, cache_read_input_token_cost: -1, cache_creation_input_token_cost: 'none' }
  });
  await nextDay();
  for (const name of ['per-million', 'text-price', 'free-model', '<b>name', 'b>name']) assert.ok(Number.isNaN(await price(name)), name);
  const { priceFor } = await load('prices.js');
  assert.deepEqual(priceFor('odd-cache'), ['odd-cache', 1e6, 2e6, 1e6, 1e6, 1e6, 2e6, 1e6, 1e6]);
});

test('the dearest price covers long requests, faster service and longer caches', async (t) => {
  const { service, nextDay } = await start(t);
  service.prices.catalog['tiered-1'] = { ...listing(1e6, 2e6, 1e5, 1e6), provider_specific_entry: { fast: 2, us: 1.1 },
    input_cost_per_token_above_272k_tokens: 2e-6, input_cost_per_token_batches: 5e-7, output_cost_per_token_priority: 5e-6,
    cache_creation_input_token_cost_above_1hr: 3e-6, cache_read_input_token_cost_priority: 'none' };
  await nextDay();
  const { loadPrices, priceFor } = await load('prices.js');
  await loadPrices(service.db);
  assert.deepEqual(priceFor('tiered-1').slice(5), [4e6, 1e7, 2e5, 6e6]);
});

test('a list deployed later replaces the stored one, and so does removing that', async (t) => {
  const { service, price, nextDay } = await start(t);
  service.prices.catalog['gpt-6.1-sol'] = times(2);
  await nextDay();
  assert.equal(await price(), 2);
  service.db.sqlite.exec("UPDATE prices SET updated = '2026-01-01T00:00:00.000Z'");
  assert.equal(await price(), 1);
  await nextDay();
  assert.equal(await price(), 2);
  service.db.sqlite.exec('DELETE FROM prices');
  assert.equal(await price(), 1);
});
