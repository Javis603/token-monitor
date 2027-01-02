'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { ORIGIN, createService, day, dayWithoutParts, device, load } = require('../helpers/leaderboard');

const TODAY = '2026-12-23';
const A = device('a');
const B = device('b');
const usage = (tokens, date = TODAY) => day(date, { codex: tokens }, { 'gpt-6.1-sol': tokens });
const source = (id, ...days) => ({ id, days });

async function board(service, query = 'period=month') {
  await service.rebuild();
  return (await service.call('GET', `/v1/board?${query}`)).body;
}

test('sending the same day again replaces it and an unchanged upload writes nothing', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'Ann', A);
  assert.equal((await service.upload(key, [source(A, usage(1000))])).body.changedDays, 1);

  const before = service.db.written.rows;
  const repeat = await service.upload(key, [source(A, usage(1000))]);
  assert.deepEqual(repeat.body, { changedDays: 0, status: 'ok', leftOut: [], signedIn: [], nextUploadAfter: 300 });
  assert.equal(service.db.written.rows, before);

  service.advance(900);
  await service.upload(key, [source(A, usage(1500))]);
  assert.equal(service.db.written.rows, before + 2, 'one account row and one usage row');
  assert.equal((await board(service)).rows[0].tokens, 1500);
});

test('replacing today transfers just that date and matches a full multi-device recount', async t => {
  const service = await createService(t);
  const { db } = service;
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [
    source(A, usage(100), usage(200, '2026-12-22'), usage(300, '2026-12-01')),
    source(B, day(TODAY, { claude: 400 }, { 'gpt-5': 400 }), usage(500, '2026-12-21'))
  ]);
  const batch = t.mock.method(db, 'batch');
  service.advance(300);
  const trips = db.roundTrips;
  assert.equal((await service.upload(key, [source(A, usage(600))])).body.changedDays, 1);
  assert.equal(db.roundTrips - trips, 3, 'authenticate, take the snapshot and commit');
  const snapshot = await batch.mock.calls[0].result;
  const rows = snapshot.flatMap(answer => answer.results).filter(row => row.month);
  assert.deepEqual(rows.map(row => Object.keys(JSON.parse(row.data))), [['23'], ['23']]);
  const figures = () => db.sqlite.prepare('SELECT by_month, recent, day_t, week_t, month_t, all_t FROM accounts').get();
  const saved = figures();
  assert.deepEqual([saved.day_t, saved.week_t, saved.month_t, saved.all_t], [1000, 1700, 2000, 2000]);
  const { refresh } = await load('boards.js');
  assert.deepEqual(await refresh(db, [1], Date.now()), []);
  assert.deepEqual(figures(), saved);
});

test('legacy summaries, backfills, new devices, clearing a day and rollover rebuild the correct totals', async t => {
  const service = await createService(t, { now: '2026-12-31T12:00:00Z' });
  const key = await service.join(1, 'ann', A);
  const { sqlite } = service.db;
  const send = async (sources, expected) => {
    service.advance(300);
    assert.equal((await service.upload(key, sources)).status, 200);
    const { day_t, week_t, month_t, all_t } = sqlite.prepare('SELECT day_t, week_t, month_t, all_t FROM accounts').get();
    assert.deepEqual([day_t, week_t, month_t, all_t], expected);
  };
  const today = tokens => usage(tokens, '2026-12-31');
  await send([source(A, usage(100, '2026-12-30'), today(200))], [200, 300, 300, 300]);
  sqlite.exec("UPDATE accounts SET recent = json_remove(recent, '$.before')");
  await send([source(A, today(300))], [300, 400, 400, 400]);
  await send([source(B, today(100))], [400, 500, 500, 500]);
  await send([source(A, usage(500, '2026-12-30'))], [400, 900, 900, 900]);
  await send([source(A, today(600))], [700, 1200, 1200, 1200]);
  await send([source(B, day('2026-12-31', {}, {}))], [600, 1100, 1100, 1100]);
  service.advance(5 * 3600);
  await send([source(A, usage(200, '2027-01-01'))], [200, 1300, 200, 1300]);
  await send([source(A, usage(300, '2027-01-01'))], [300, 1400, 300, 1400]);
});

test('devices add up, and a signed-in device outranks a relayed copy of itself', async (t) => {
  const service = await createService(t);
  const first = await service.join(1, 'ann', A);
  await service.upload(first, [source(A, usage(1000)), source(B, usage(500))]);
  assert.equal((await board(service)).rows[0].tokens, 1500);

  const second = await service.join(1, 'ann', B);
  await service.upload(second, [source(B, usage(700))]);
  service.advance(900);
  await service.upload(first, [source(A, usage(1100)), source(B, usage(500))]);
  const { people, rows } = await board(service);
  assert.equal(people, 1);
  assert.equal(rows[0].tokens, 1800);
});

test('an ordinary HTTP account check validates its key and reads device choices in one trip', async t => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.join(1, 'ann', B);
  const trips = service.db.roundTrips;
  const { body } = await service.call('GET', '/v1/me', { key });
  assert.equal(service.db.roundTrips - trips, 1);
  assert.deepEqual(body.signedIn, [B]);
  assert.equal(body.login, 'ann');
  assert.ok(!('choice' in body));
  await service.call('DELETE', '/v1/token', { key });
  assert.equal((await service.call('GET', '/v1/me', { key })).status, 401);
});

test('only eligible relays read older usage months', async t => {
  const service = await createService(t);
  const relay = await service.join(1, 'ann', A);
  const own = await service.join(1, 'ann', B);
  const past = usage(500, '2026-09-20');
  await service.upload(own, [source(B, past)]);
  const batch = t.mock.method(service.db, 'batch');
  const change = [source(B, usage(600, '2026-09-21'))];
  assert.equal((await service.upload(relay, change)).body.changedDays, 0);
  const snapshot = await batch.mock.calls[0].result;
  assert.ok(!snapshot.some(({ results }) => results.some(row => row.month === '2026-09')));
  await service.call('DELETE', '/v1/token', { key: own });
  assert.equal((await service.upload(relay, change)).body.changedDays, 1);
  assert.equal((await board(service, 'period=all')).rows[0].tokens, 1100);
});

test('signing out one device keeps its days, and another device can send for it again', async (t) => {
  const service = await createService(t);
  const relay = await service.join(1, 'ann', A);
  const own = await service.join(1, 'ann', B);
  await service.upload(own, [source(B, usage(500))]);
  const relayed = async (tokens) => {
    service.advance(900);
    return (await service.upload(relay, [source(A, usage(1000)), source(B, usage(tokens))])).body.signedIn;
  };
  assert.deepEqual(await relayed(900), [B]);
  assert.equal((await board(service)).rows[0].tokens, 1500);

  assert.deepEqual((await service.call('DELETE', '/v1/token', { key: own })).body, { signedOut: true });
  assert.equal((await service.call('GET', '/v1/me', { key: own })).status, 401);
  assert.equal((await service.call('DELETE', '/v1/token', { key: own })).status, 401);
  assert.deepEqual((await service.call('GET', '/v1/me', { key: relay })).body.signedIn, []);
  assert.equal((await board(service)).rows[0].tokens, 1500, 'its days stay');
  assert.deepEqual(await relayed(900), []);
  assert.equal((await board(service)).rows[0].tokens, 1900);
});

test('signing out with a key that was never used drops the choices that came with it', async (t) => {
  const service = await createService(t);
  const own = await service.join(1, 'ann', A);
  await service.upload(own, [source(A, usage(1000)), source(B, usage(500))]);
  const unused = await service.token(1, 'ann', A, '', { leaveOut: [B] });
  assert.equal((await service.call('DELETE', '/v1/token', { key: unused })).status, 200);
  assert.equal((await board(service)).rows[0].tokens, 1500);
  assert.equal((await service.call('GET', '/v1/me', { key: own })).status, 200, 'the key from before still works');
});

test('the full-history migration drops date limits and unfinished sign-ins without deleting usage', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const migrate = file => db.exec(readFileSync(path.join(__dirname, '../../leaderboard/migrations', file), 'utf8'));
  migrate('0001_init.sql');
  migrate('0002_starts.sql');
  migrate('0003_board_parts.sql');
  migrate('0004_rank_index.sql');
  db.exec(`INSERT INTO accounts (id, login, login_key, created_at, signed_in_at, starts) VALUES
    (1, 'ann', 'ann', 1, 1, '{"a":"2026-12-23"}'), (2, 'bob', 'bob', 1, 1, '{}'), (3, 'cat', 'cat', 1, 1, '{}');
    INSERT INTO keys (account_id, hash, source, created_at, choice) VALUES
    (1, 'own', 'a', 1, ''), (1, 'relay', 'b', 1, ''),
    (2, 'pending', 'c', 1, '{"since":"2026-12-23"}'), (2, 'other', 'd', 1, ''),
    (3, 'active', 'e', 1, ''), (3, 'full', 'f', 1, '{"since":""}');
    INSERT INTO usage VALUES (1, 'a', '2026-12', '{}')`);
  migrate('0005_full_history.sql');
  migrate('0006_replay_snapshots.sql');
  assert.equal(db.prepare('SELECT replay_snapshots FROM accounts WHERE id = 1').get().replay_snapshots, '[]');
  assert.equal(db.prepare("SELECT 1 FROM pragma_table_info('accounts') WHERE name = 'starts'").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'keys'").get(), undefined);
  assert.deepEqual(db.prepare('SELECT hash FROM keys ORDER BY hash').all().map(row => row.hash), ['active']);
  assert.equal(db.prepare('SELECT count(*) AS n FROM usage').get().n, 1);
});

test('an upload key with unsupported settings cannot activate a device', async (t) => {
  const service = await createService(t);
  const key = await service.token(1, 'ann', A);
  service.db.sqlite.exec(`UPDATE keys SET choice = json_set(choice, '$.since', '2026-12-23')`);
  assert.equal((await service.upload(key, [source(A, usage(100))])).status, 401);
  assert.equal(service.db.sqlite.prepare('SELECT count(*) AS n FROM usage').get().n, 0);
});

test('signing in on a previously synced device keeps its relayed history', async (t) => {
  const service = await createService(t);
  const relay = await service.join(1, 'ann', A);
  const past = dayWithoutParts(usage(1000, '2026-10-01'), 100);
  await service.upload(relay, [source(A, usage(100)), { ...source(B, past), allTime: [1000, 150, 600, 50, 0] }]);
  const key = await service.join(1, 'ann', B);
  assert.equal((await board(service, 'period=all')).rows[0].tokens, 1100);
  await service.upload(key, [source(B, usage(500))]);
  assert.equal((await board(service, 'period=all')).rows[0].tokens, 1600);
});

test('a device that signs in is not overwritten by a relayed copy already on its way', async (t) => {
  const service = await createService(t);
  const relay = await service.join(1, 'ann', A);
  await service.upload(relay, [source(A, usage(1000)), source(B, usage(500))]);
  service.advance(900);
  service.interrupt('after', () => service.join(1, 'ann', B));
  await service.upload(relay, [source(A, usage(1100)), source(B, usage(900))]);
  assert.equal((await board(service)).rows[0].tokens, 1600);
});

test('joining again after leaving never repeats a revision that a running job may still hold', async (t) => {
  const service = await createService(t);
  const revision = () => service.db.sqlite.prepare('SELECT rev FROM accounts WHERE id = 1').get().rev;
  const first = await service.join(1, 'ann', A);
  await service.upload(first, [source(A, usage(1000))]);
  const before = revision();
  await service.call('DELETE', '/v1/me', { key: first });
  service.advance(60);
  const second = await service.join(1, 'ann', A);
  await service.upload(second, [source(A, usage(10))]);
  assert.ok(revision() > before);
});

test('a failed count does not cost a device its new key, and is made up for within a minute', async (t) => {
  const service = await createService(t);
  const relay = await service.join(1, 'ann', A);
  await service.upload(relay, [source(A, usage(1000)), source(B, usage(500, '2026-12-01'))]);
  const { prepare } = service.db;
  t.mock.method(console, 'error', () => {});
  service.db.prepare = (sql) => { if (sql.startsWith('SELECT source, month, data')) throw new Error('D1 is busy'); return prepare(sql); };
  const key = await service.join(1, 'ann', A, '', { leaveOut: [B] });
  service.db.prepare = prepare;
  assert.match(key, /^[a-f0-9]{64}$/);
  await service.rebuild();
  assert.equal((await board(service)).rows[0].tokens, 1000);
});

test('a renamed device with identical numbers is counted once', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(1000)), source(B, usage(1000))]);
  assert.equal((await board(service)).rows[0].tokens, 1000);
});

test('a device with a new Device ID keeps its days, and what others sent for it does not add to them', async (t) => {
  const service = await createService(t);
  const C = device('c');
  const relay = await service.join(1, 'ann', A);
  const key = await service.join(1, 'ann', B);
  const lost = dayWithoutParts(usage(1000, '2026-10-01'), 100);
  await service.upload(key, [{ ...source(B, lost, usage(500)), allTime: [1500, 150, 1100, 50, 0] }]);
  await service.upload(relay, [source(A, usage(100)), { ...source(C, usage(450)), allTime: [450, 0, 0, 0, 0] }]);
  assert.equal((await board(service, 'period=all')).rows[0].tokens, 2050, 'counted under both names');
  const totals = (await service.call('GET', '/v1/profiles/1')).body.totals;

  const rename = (id) => service.call('PATCH', '/v1/me', { key, body: { source: id } });
  assert.deepEqual((await rename(C)).body, { leftOut: [B], signedIn: [A] });
  assert.deepEqual((await rename(C)).body, { leftOut: [B], signedIn: [A] }, 'asked again after a lost answer');
  assert.equal((await board(service, 'period=all')).rows[0].tokens, 1600);
  const { unclassified, output } = (await service.call('GET', '/v1/profiles/1')).body.totals;
  assert.deepEqual([unclassified, output], [0, totals.output - 45], 'its all-time total moved along');

  service.advance(900);
  await service.upload(relay, [source(A, usage(100)), source(B, usage(510)), source(C, usage(460))]);
  assert.equal((await board(service, 'period=all')).rows[0].tokens, 1600, 'late copies under either name');
  await service.upload(key, [source(C, usage(600))]);
  assert.equal((await board(service, 'period=all')).rows[0].tokens, 1700);

  assert.deepEqual((await rename(B)).body, { leftOut: [C], signedIn: [A] }, 'back to the first name');
  assert.equal((await board(service, 'period=all')).rows[0].tokens, 1700);
  assert.equal((await rename('desktop')).status, 400);
  assert.deepEqual((await service.call('PATCH', '/v1/me', { key: relay, body: { leaveOut: [B] } })).body, { leftOut: [B, C], signedIn: [] });
  assert.equal((await board(service, 'period=all')).rows[0].tokens, 100);
  assert.equal((await rename(C)).status, 401);
});

test('a device that takes the Device ID of another one replaces it, also when counting again fails', async (t) => {
  const service = await createService(t);
  const first = await service.join(1, 'ann', A);
  await service.upload(first, [source(A, usage(100))]);
  const key = await service.join(1, 'ann', B);
  await service.upload(key, [source(B, usage(300))]);
  const { prepare } = service.db;
  t.mock.method(console, 'error', () => {});
  service.db.prepare = (sql) => { if (sql.startsWith('SELECT source, month, data')) throw new Error('D1 is busy'); return prepare(sql); };
  assert.equal((await service.call('PATCH', '/v1/me', { key, body: { source: A } })).status, 200);
  service.db.prepare = prepare;
  assert.equal((await service.upload(first, [source(A, usage(200))])).status, 401);
  await service.rebuild();
  assert.equal((await board(service)).rows[0].tokens, 300);
});

test('a rename after authentication does not prefetch history for the old Device ID', async t => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(100, '2026-09-20'))]);
  service.interrupt('before', async () => {
    await service.call('PATCH', '/v1/me', { key, body: { source: B } });
  });
  const batch = t.mock.method(service.db, 'batch');
  const result = await service.upload(key, [source(A, usage(200, '2026-09-20'))]);
  assert.equal(result.body.changedDays, 0);
  const snapshot = await batch.mock.calls[0].result;
  assert.ok(!snapshot.some(({ results }) => results.some(row => row.month === '2026-09')));
});

test('an upload under way while its device gets a new Device ID adds nothing under the old one', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(100))]);
  service.advance(900);
  service.interrupt('after', () => service.call('PATCH', '/v1/me', { key, body: { source: B } }));
  await service.upload(key, [source(A, usage(200))]);
  assert.equal((await board(service)).rows[0].tokens, 100);
});

test('Cursor usage takes the largest device copy instead of adding them', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [
    source(A, day(TODAY, { cursor: 1000, codex: 300 }, { 'gpt-6.1-sol': 1300 })),
    source(B, day(TODAY, { cursor: 800, claude: 200 }, { 'claude-opus-5-5': 1000 }))
  ]);
  const { rows: [row] } = await board(service);
  assert.equal(row.tokens, 1500);
  assert.deepEqual(row.tools, [
    { name: 'cursor', tokens: 1000 }, { name: 'codex', tokens: 300 }, { name: 'claude', tokens: 200 }
  ]);
});

test('cost is what the App reported, up to the dearest public price, and the plain price without one', async (t) => {
  const service = await createService(t);
  const { priceFor } = await load('prices.js');
  const [, ...prices] = priceFor('gpt-6.1-sol');
  // 40% input, 10% output and 50% cache reads.
  const at = ([input, output, read]) => Math.round((4e7 * input + 1e7 * output + 5e7 * read) / 1e10) / 100;
  const [plain, most] = [at(prices), at(prices.slice(4))];
  assert.ok(most > plain * 2);
  const key = await service.join(1, 'ann', A);
  for (const [reported, cost] of [[0, plain], [31e6, 31], [plain * 2e6, plain * 2], [9e15, most]]) {
    const value = usage(1e8);
    value.tools.codex[5] = value.models['gpt-6.1-sol'][5] = Math.round(reported);
    service.advance(900);
    await service.upload(key, [source(A, value)]);
    const { rows: [row] } = await board(service);
    assert.deepEqual([row.cost, row.unpricedTokens], [Math.round(cost * 100) / 100, 0], `reported ${reported}`);
  }
});

test('a synced day costs the same before and after its token types arrive', async (t) => {
  const service = await createService(t);
  const { priceFor } = await load('prices.js');
  const [, , , , , input, output] = priceFor('gpt-6.1-sol');
  const most = Math.round(1e8 * (input + output) / 2 / 1e10) / 100;
  const key = await service.join(1, 'ann', A);
  const full = usage(1e8);
  full.tools.codex[5] = full.models['gpt-6.1-sol'][5] = 31e6;
  for (const [value, cost, unpricedTokens] of [
    [dayWithoutParts(usage(1e8), 0), 0, 1e8], [dayWithoutParts(usage(1e8), 9e15), most, 0],
    [dayWithoutParts(usage(1e8), 31e6), 31, 0], [full, 31, 0]
  ]) {
    service.advance(900);
    await service.upload(key, [source(B, value)]);
    const { rows: [row] } = await board(service);
    assert.deepEqual([row.tokens, row.cost, row.unpricedTokens], [1e8, cost, unpricedTokens]);
  }
});

test('a synced day that lost its token types neither replaces nor repeats the full one', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(B, usage(1000))]);
  const full = (await service.call('GET', '/v1/profiles/1')).body.totals;
  service.advance(900);
  assert.equal((await service.upload(key, [source(B, dayWithoutParts(usage(1000), 100))])).body.changedDays, 0);
  await service.upload(key, [source(device('c'), dayWithoutParts(usage(1000), 100))]);
  const renamed = (await service.call('GET', '/v1/profiles/1')).body.totals;
  assert.deepEqual([full.output, full.cacheRead, full.unclassified], [100, 500, 0]);
  assert.deepEqual(renamed, full);
});

test('a device whose days lost their token types takes them from its all-time total', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  const totals = async () => {
    const { input, output, cacheRead, cacheWrite, unclassified } = (await service.call('GET', '/v1/profiles/1')).body.totals;
    return [input, output, cacheRead, cacheWrite, unclassified];
  };
  const lost = [dayWithoutParts(usage(1000, '2026-10-01'), 100), dayWithoutParts(usage(1000, '2026-10-02'), 100)];
  const synced = { ...source(B, usage(1000), ...lost), allTime: [3000, 250, 2200, 50, 0] };
  await service.upload(key, [source(A, usage(500)), synced]);
  assert.deepEqual(await totals(), [200 + 500, 50 + 250, 250 + 2200, 50, 0]);

  service.advance(900);
  assert.equal((await service.upload(key, [{ ...source(device('c'), usage(1000), ...lost), allTime: synced.allTime }])).status, 200);
  assert.deepEqual(await totals(), [700, 300, 2450, 50, 0], 'a renamed device adds nothing');
  assert.equal((await service.upload(key, [{ ...synced, allTime: [10, 20, 0, 0, 0] }])).status, 400);

  service.advance(900);
  await service.upload(await service.join(1, 'ann', B), [source(B, usage(1000), usage(1000, '2026-10-01'), usage(1000, '2026-10-02'))]);
  assert.deepEqual(await totals(), [1400, 350, 1750, 0, 0], 'full days replace the total');
});

test('leaving out devices while signing in keeps the all-time total of the others', async (t) => {
  const service = await createService(t);
  const lost = (tokens) => [dayWithoutParts(usage(tokens, '2026-10-01'), 100), dayWithoutParts(usage(tokens, '2026-10-02'), 100)];
  const total = [2000, 250, 1200, 50, 0];
  await service.upload(await service.join(1, 'ann', A), [source(A, usage(500)), { ...source(B, ...lost(700)), allTime: [1400, 90, 900, 10, 0] },
    { ...source(device('c'), ...lost(1000)), allTime: total }, { ...source(device('d'), ...lost(800)), allTime: [1600, 90, 900, 10, 0] }]);
  const key = await service.join(1, 'ann', A, '', { leaveOut: [A, B, device('d')] });
  assert.equal((await service.call('GET', '/v1/me', { key })).status, 200, 'never the device that signs in');
  const { all_t: tokens, all_time: allTime } = service.db.sqlite.prepare('SELECT all_t, all_time FROM accounts').get();
  assert.deepEqual([tokens, JSON.parse(allTime)], [2500, { [device('c')]: total }]);
});

test('a model without a public price loses its name and takes the reported cost, up to a ceiling', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  // 40% input, 10% output and 50% cache reads of 100 million tokens at $15, $75 and $1.50.
  const most = 600 + 750 + 75;
  for (const [reported, cost, unpricedTokens] of [[0, 0, 1e8], [31e6, 31, 0], [9e15, most, 0]]) {
    const value = day(TODAY, { codex: 1e8 }, { 'acme-secret-model': 6e7, constructor: 4e7 });
    value.models['acme-secret-model'][5] = value.models.constructor[5] = reported / 2;
    service.advance(900);
    await service.upload(key, [source(A, value)]);
    const { rows: [row] } = await board(service);
    assert.deepEqual([row.tokens, row.cost, row.unpricedTokens, row.model], [1e8, cost, unpricedTokens, 'other'], `reported ${reported}`);
  }
  const person = await service.call('GET', '/v1/profiles/1');
  assert.doesNotMatch(person.text, /acme|constructor/);
});

test('a model that a tool names itself gets its own row, and the rest come last without a name', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  const days = (models) => ['2026-12-01', TODAY].map(date => day(date, { devin: 9e9 }, models));
  // An App that did not know the names yet sent them all as other.
  await service.upload(key, [{ id: A, days: days({ other: 9e9 }) }]);
  service.advance(900);
  const named = { 'acme-secret': 5e9, 'swe-2-1-medium': 1e9, 'devin/swe-2-1': 1e9, 'codex-auto-review': 1e9, 'grok-bot-cua': 5e8, 'grok-bot': 5e8 };
  assert.equal((await service.upload(key, [{ id: A, days: days(named) }])).body.status, 'ok', 'only the names changed');
  await service.rebuild();
  const expected = [['swe-2.1', 4e9], ['codex-auto-review', 2e9], ['grok-bot', 2e9], ['other', 10e9]];
  const { rows } = (await service.call('GET', '/v1/models?period=month')).body;
  assert.deepEqual(rows.map(({ name, tokens }) => [name, tokens]), expected);
  const { models } = (await service.call('GET', '/v1/profiles/1')).body;
  assert.deepEqual(models.map(row => row.name), ['other', 'swe-2.1', 'codex-auto-review', 'grok-bot'], 'the page picks the largest and puts other last itself');
  const { names } = (await service.call('GET', '/v1/model-names')).body;
  assert.equal(names['swe-2-1'], 'swe-2.1');
});

test('a large rest stays on a full list of models', async (t) => {
  const service = await createService(t);
  const { modelNames } = await load('prices.js');
  const names = [...new Set(Object.values(modelNames()))].slice(0, 101);
  const models = { 'acme-secret': 3e6, ...Object.fromEntries(names.map(name => [name, 100])) };
  await service.upload(await service.join(1, 'ann', A), [source(A, day(TODAY, { codex: 3e6 + names.length * 100 }, models))]);
  await service.rebuild();
  const { rows } = (await service.call('GET', '/v1/models?period=month')).body;
  assert.deepEqual([rows.length, rows.at(-1).name, rows.at(-1).tokens], [100, 'other', 3e6]);
});

test('model names resolve across provider paths, dates and effort suffixes', async () => {
  const { priceFor } = await load('prices.js');
  for (const [name, expected] of [
    ['command-code/deepseek-deepseek-v4.1-flash', 'deepseek-v4.1-flash'],
    ['gpt-5-mini-2025-08-07', 'gpt-5-mini'],
    ['gpt-oss-120b-medium', 'gpt-oss-120b'],
    ['Claude-Opus-5-5', 'claude-opus-5-5'],
    ['deepseek-3.2', 'deepseek-v3.2'],
    ['gemini-3.8-flash-n', 'gemini-3.8-flash']
  ]) assert.equal(priceFor(name)?.[0], expected, name);
  for (const name of ['constructor', 'acme-gemini-3.8-flash', 'gemini-3.8-flash-acme']) assert.equal(priceFor(name), null, name);
});

test('a Cursor copy is skipped on the device where that says least about other models', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [
    source(B, day(TODAY, { cursor: 1000 }, { 'gpt-6.1-sol': 1000 })),
    source(A, day(TODAY, { cursor: 1000, claude: 3000 }, { 'gpt-6.1-sol': 1000, 'claude-opus-5-5': 3000 }))
  ]);
  await service.rebuild();
  const { models } = (await service.call('GET', '/v1/profiles/1')).body;
  assert.deepEqual(models.map(({ name, tokens }) => [name, tokens]), [['claude-opus-5-5', 3000], ['gpt-6.1-sol', 1000]]);
});

test('what is left of a device without its Cursor copy still adds up', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  const zeros = [0, 0, 0, 0];
  await service.upload(key, [
    source(A, { date: TODAY, tools: { cursor: [3, 1, 1, 1, 0, 0, 1], codex: [3, 1, 1, 1, 0, 0, 1] }, models: { 'gpt-6.1-sol': [3, 1, 1, 1, 0, 0], 'claude-opus-5-5': [3, 1, 1, 1, 0, 0] } }),
    source(B, { date: TODAY, tools: { cursor: [4, 4, ...zeros, 1] }, models: { 'gpt-5.5': [4, 4, ...zeros] } })
  ]);
  const { totals, tools } = (await service.call('GET', '/v1/profiles/1')).body;
  assert.equal(totals.tokens, 7);
  assert.equal(tools.reduce((sum, row) => sum + row.tokens, 0), 7);
  assert.ok(totals.input >= 0);
});

test('impossible usage is refused', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  const changed = (edit) => { const value = usage(1000); edit(value); return [source(A, value)]; };
  const cases = {
    'future date': changed(value => { value.date = '2026-12-25'; }),
    'date that does not exist': changed(value => { value.date = '2026-02-30'; }),
    'negative tokens': changed(value => { value.tools.codex[0] = -1; }),
    'fractional tokens': changed(value => { value.tools.codex[1] = 0.5; }),
    'parts above the total': changed(value => { value.models['gpt-6.1-sol'][1] = 900; }),
    'tools and models that disagree': changed(value => { value.models['gpt-6.1-sol'][0] = 2000; }),
    'same date twice': [source(A, usage(1), usage(2))],
    'device name instead of a hash': [source('Javis-MacBook', usage(1))]
  };
  for (const [name, sources] of Object.entries(cases)) {
    assert.equal((await service.upload(key, sources)).status, 400, name);
  }
  assert.equal((await service.upload(key, changed(() => {}), { offset: 9000 })).status, 400);
  assert.equal((await service.call('POST', '/v1/usage', { key, body: '{' })).status, 400);
  assert.equal((await service.call('POST', '/v1/usage', { key, body: ' '.repeat(5e6) })).status, 413);
  assert.equal((await service.upload('wrong', [source(A, usage(1))])).status, 401);
});

test('uploads that come too quickly get a retry time', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  assert.equal((await service.upload(key, [source(A, usage(1000))])).status, 200);
  service.advance(20);
  const early = await service.upload(key, [source(A, usage(2000))]);
  assert.equal(early.status, 429);
  assert.equal(early.headers.get('retry-after'), '40');
  service.advance(40);
  assert.equal((await service.upload(key, [source(A, usage(2000))])).status, 200);
});

test('two uploads at the same moment both survive', async (t) => {
  const service = await createService(t);
  const first = await service.join(1, 'ann', A);
  const second = await service.join(1, 'ann', B);
  const results = await Promise.all([
    service.upload(first, [source(A, usage(1000))]), service.upload(second, [source(B, usage(300))])
  ]);
  assert.deepEqual(results.map(result => result.status), [200, 200]);
  assert.equal((await board(service)).rows[0].tokens, 1300);
});

test('periods follow each person\'s own date and Monday weeks', async (t) => {
  // 17:00 UTC on Sunday the 20th is already Monday the 21st in UTC+8.
  const service = await createService(t, { now: '2026-12-20T17:00:00Z' });
  const east = await service.join(1, 'east', A);
  const west = await service.join(2, 'west', B);
  const days = [usage(100, '2026-12-20'), usage(1000, '2026-11-30')];
  await service.upload(east, [source(A, ...days, usage(10, '2026-12-21'))]);
  await service.upload(west, [source(B, ...days)], { offset: -480 });
  const tokens = async (period) => Object.fromEntries((await board(service, `period=${period}`)).rows.map(row => [row.login, row.tokens]));
  assert.deepEqual(await tokens('day'), { west: 100, east: 10 });
  assert.deepEqual(await tokens('week'), { west: 100, east: 10 });
  assert.deepEqual(await tokens('month'), { east: 110, west: 100 });
  assert.deepEqual(await tokens('all'), { east: 1110, west: 1100 });
});

test('publication keeps all three figures aligned across periods and hourly samples', async t => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(100))]);
  // Distinct values reveal any shift in the positional D1 scan, including its optional last columns.
  service.db.sqlite.exec(`UPDATE accounts SET
    day_t = 101, day_c = 1000000, day_u = 11, yday_t = 202, yday_c = 2000000, yday_u = 22, week_t = 303, week_c = 3000000, week_u = 33,
    month_t = 404, month_c = 4000000, month_u = 44, all_t = 505, all_c = 5000000, all_u = 55`);
  for (let tick = 0; tick < 2; tick++) {
    await service.rebuild();
    for (const [i, period] of ['day', 'yesterday', 'week', 'month', 'all'].entries()) {
      const { rows: [row] } = (await service.call('GET', `/v1/board?period=${period}`)).body;
      const n = i + 1;
      assert.deepEqual([row.tokens, row.cost, row.unpricedTokens], [101 * n, n, 11 * n], period);
    }
    service.advance(60);
  }
});

test('token ties use account id and cost ties use tokens then account id', async t => {
  const service = await createService(t);
  for (const id of [4, 3, 2, 1]) {
    const key = await service.join(id, `user${id}`, A);
    await service.upload(key, [source(A, usage(id === 1 ? 100 : 200))]);
  }
  service.db.sqlite.exec('UPDATE accounts SET month_c = CASE id WHEN 2 THEN 0 ELSE 1000000 END');
  await service.rebuild();
  const order = async sort => (await service.call('GET', `/v1/board?period=month&sort=${sort}`)).body.rows.map(row => row.id);
  assert.deepEqual(await order('tokens'), [2, 3, 4, 1]);
  assert.deepEqual(await order('cost'), [3, 4, 1]);
});

test('the same monthly page selects each person’s tool mix on their side of midnight', async (t) => {
  const service = await createService(t, { now: '2026-12-31T16:00:00Z' });
  const east = await service.join(1, 'east', A);
  const west = await service.join(2, 'west', B);
  const days = [usage(100, '2026-12-31'), day('2027-01-01', { claude: 800 }, { 'gpt-6.1-sol': 800 })];
  await service.upload(east, [source(A, ...days)], { offset: 480 });
  await service.upload(west, [source(B, ...days)], { offset: -480 });
  const { rows } = await board(service);
  assert.deepEqual(rows.map(row => [row.login, row.tools]), [
    ['east', [{ name: 'claude', tokens: 800 }]],
    ['west', [{ name: 'codex', tokens: 100 }]]
  ]);
});

test('tomorrow, as a synced device further east has it, counts for the week and the month', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  const sent = await service.upload(key, [source(A, usage(100)), source(B, usage(800, '2026-12-24'))], { offset: -480 });
  assert.equal(sent.status, 200);
  const tokens = async (period) => (await board(service, `period=${period}`)).rows[0].tokens;
  assert.deepEqual([await tokens('day'), await tokens('week'), await tokens('month')], [100, 900, 900]);
});

test('usage a device further east sent early stays in the week and is ranked once its day begins', async (t) => {
  const service = await createService(t, { now: '2026-12-31T20:00:00Z' });
  const tokens = async (period) => (await board(service, `period=${period}`)).rows[0]?.tokens;
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(100, '2026-12-31')), source(B, usage(800, '2027-01-01'))], { offset: -480 });
  assert.equal(await tokens('week'), 900);

  // This upload does not touch January.
  service.advance(900);
  await service.upload(key, [source(A, usage(200, '2026-12-31'))], { offset: -480 });
  assert.equal(await tokens('week'), 1000);
  assert.equal(await tokens('month'), 200);

  // Midnight passes at UTC-8 and nothing is uploaded.
  service.advance(12 * 3600);
  await service.rebuild();
  assert.equal(await tokens('day'), 800);
  assert.equal(await tokens('month'), 800);
  assert.equal(await tokens('week'), 1000);

  const revision = () => service.db.sqlite.prepare('SELECT rev FROM accounts').get().rev;
  const before = revision();
  await service.rebuild();
  assert.equal(revision(), before, 'the account is refreshed once, not every minute');
});

test('yesterday is the last full day of each person, before and after they upload again', async (t) => {
  // 23:30 on the 22nd at UTC, the 23rd at UTC+8 and the 22nd at UTC-8.
  const service = await createService(t, { now: '2026-12-22T23:30:00Z' });
  const people = [['utc', 0], ['east', 480], ['west', -480]];
  const keys = {};
  for (const [i, [login, offset]] of people.entries()) {
    keys[login] = await service.join(i + 1, login, A);
    await service.upload(keys[login], [source(A, usage(10, '2026-12-21'), usage(20, '2026-12-22'), ...(login === 'east' ? [day('2026-12-23', { claude: 300 }, { 'gpt-6.1-sol': 300 })] : []))], { offset });
  }
  const tokens = async (period) => Object.fromEntries((await board(service, `period=${period}`)).rows.map(row => [row.login, row.tokens]));
  const highlights = async () => Object.fromEntries((await board(service, 'period=yesterday')).rows.map(row => [row.login, row.tools]));
  assert.deepEqual(await tokens('yesterday'), { utc: 10, east: 20, west: 10 });
  assert.deepEqual(await tokens('day'), { utc: 20, east: 300, west: 20 });

  // Midnight passes at UTC. Nobody uploads, and nothing is written to the account.
  const revision = () => service.db.sqlite.prepare('SELECT sum(rev) AS n FROM accounts').get().n;
  const before = revision();
  service.advance(3600);
  assert.deepEqual(await tokens('yesterday'), { utc: 20, east: 20, west: 10 });
  assert.deepEqual(await tokens('day'), { west: 20, east: 300 });
  assert.equal(revision(), before);

  // The first upload of the day moves it to its own columns, and the quick path keeps it there.
  for (const today of [4000, 5000]) {
    service.advance(300);
    await service.upload(keys.utc, [source(A, day('2026-12-23', { claude: today }, { 'gpt-6.1-sol': today }))], { offset: 0 });
    assert.deepEqual(await tokens('yesterday'), { utc: 20, east: 20, west: 10 });
    assert.deepEqual(await highlights(), Object.fromEntries(people.map(([login]) => [login, [{ name: 'codex', tokens: login === 'west' ? 10 : 20 }]])));
  }
  const { recent } = service.db.sqlite.prepare('SELECT recent FROM accounts WHERE id = 1').get();
  assert.equal(JSON.parse(recent).before.yesterday, undefined, 'yesterday is stored once');
  const { rows } = (await service.call('GET', '/v1/tools?period=yesterday')).body;
  assert.deepEqual(rows.map(row => [row.name, row.tokens, row.people]), [['codex', 50, 3]]);

  // A device that was offline can still add to it.
  service.advance(300);
  await service.upload(keys.utc, [source(A, usage(70, '2026-12-22'))], { offset: 0 });
  assert.deepEqual(await tokens('yesterday'), { utc: 70, east: 20, west: 10 });
  const { body } = await service.call('GET', '/v1/profiles/1');
  assert.deepEqual([body.periods.tokens.yesterday.rank, body.periods.cost.yesterday.rank, body.mixes.yesterday.totals.tokens, body.mixes.day.totals.tokens], [1, 1, 70, 5000]);
  assert.equal(body.periods.tokens.yesterday.move, undefined);
  assert.deepEqual(Object.keys(body.trend.tokens), ['week', 'month', 'all']);

  // Two days without an upload leave nothing to rank.
  service.advance(3 * 86400);
  assert.deepEqual(await tokens('yesterday'), {});
});

test('yesterday reaches into the month before', async (t) => {
  const service = await createService(t, { now: '2027-02-28T12:00:00Z' });
  const key = await service.join(1, 'ann', A);
  const yesterday = async () => (await board(service, 'period=yesterday')).rows[0]?.tokens;
  await service.upload(key, [source(A, usage(100, '2027-02-28'))]);
  // The 1st of March is a Monday, so the week does not reach back either.
  service.advance(86400);
  for (const tokens of [50, 60]) {
    await service.upload(key, [source(A, usage(tokens, '2027-03-01'))]);
    assert.equal(await yesterday(), 100);
    service.advance(300);
  }
  await service.upload(key, [source(A, day('2027-02-28', {}, {}))]);
  assert.equal(await yesterday(), undefined, 'a day taken back is not ranked');
});

test('accounts from a Worker that did not count yesterday are made up for once', async (t) => {
  const service = await createService(t);
  const days = [usage(50, '2026-12-22'), usage(100)];
  for (const id of [1, 2]) await service.upload(await service.join(id, `user${id}`, A), [source(A, ...days)]);
  const key = await service.join(3, 'late', A);
  await service.upload(key, [source(A, ...days)]);
  const { sqlite } = service.db;
  sqlite.exec("UPDATE accounts SET yday_key = '', yday_t = 0, yday_c = 0, recent = json_remove(recent, '$.yesterday', '$.board.yesterday')");
  // An upload of today alone must not skip the day it has no summary of.
  service.advance(300);
  await service.upload(key, [source(A, usage(200))]);
  assert.equal(sqlite.prepare('SELECT yday_t FROM accounts WHERE id = 3').get().yday_t, 50);
  await service.rebuild();
  const { body } = await service.call('GET', '/v1/board?period=yesterday');
  assert.deepEqual(body.rows.map(row => row.login), ['late']);
  const revisions = () => sqlite.prepare('SELECT rev FROM accounts ORDER BY id').all().map(row => row.rev);
  const counted = revisions();
  const { rows } = await board(service, 'period=yesterday');
  assert.deepEqual(rows.map(row => [row.id, row.tokens]), [[1, 50], [2, 50], [3, 50]]);
  await service.rebuild();
  assert.deepEqual(revisions(), counted);
});

test('a new month starts empty and late usage of the last one only counts in total', async (t) => {
  const service = await createService(t, { now: '2026-12-31T12:00:00Z' });
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(100, '2026-12-31'))]);
  assert.equal((await board(service, 'period=month')).rows[0].tokens, 100);
  service.advance(2 * 86400);
  await service.upload(key, [source(A, usage(150, '2026-12-31'))]);
  assert.equal((await board(service, 'period=month')).people, 0);
  assert.equal((await board(service, 'period=all')).rows[0].tokens, 150);
});

test('boards sort three ways, page by 50, and find neighbours, names and followed people', async (t) => {
  const service = await createService(t);
  for (let id = 1; id <= 60; id += 1) {
    const key = await service.join(id, `user${id}`, A, id === 7 ? 'Grace' : '');
    await service.upload(key, [source(A, usage(id * 100))]);
  }
  const cheap = await service.join(61, 'cheap', A);
  await service.upload(cheap, [source(A, day(TODAY, { claude: 6100 }, { 'claude-haiku-5-5': 6100 }))]);
  const first = await board(service);
  assert.deepEqual([first.people, first.rows.length, first.rows[0].login, first.rows[49].rank], [61, 50, 'cheap', 50]);
  assert.equal((await board(service, 'sort=cost')).rows[0].login, 'user60');
  assert.equal((await board(service, 'offset=50')).rows.length, 11);
  assert.deepEqual((await board(service, 'near=30')).rows.map(row => row.login),
    ['user33', 'user32', 'user31', 'user30', 'user29', 'user28', 'user27']);
  const get = async (path) => (await service.call('GET', path)).body.rows;
  assert.deepEqual((await get('/v1/search?q=gra')).map(row => row.login), ['user7']);
  assert.equal((await service.call('GET', '/v1/people?ids=999')).body.builtAt, first.builtAt);
  assert.deepEqual((await get('/v1/people?ids=3,50,999,nobody')).map(row => [row.login, row.rank]), [['user50', 12], ['user3', 59]]);
  assert.deepEqual((await get('/v1/tools')).map(row => [row.name, row.people]), [['codex', 60], ['claude', 1]]);
  assert.equal((await service.call('GET', '/v1/board?period=forever')).status, 400);
});

test('a public read uses one D1 snapshot for ranks, visibility and detail', async t => {
  const service = await createService(t);
  const key = await service.join(1, 'Ann', A);
  await service.upload(key, [source(A, usage(1000))]);
  await service.rebuild();
  for (const path of ['board', 'board?around=1&limit=100&tools=1', 'board?near=1', 'people?ids=1,2', 'profiles/1']) {
    const before = service.db.roundTrips;
    const { status, body } = await service.call('GET', '/v1/' + path);
    assert.equal(status, 200, path);
    assert.equal(body.rows?.[0].id ?? body.id, 1, path);
    assert.equal(service.db.roundTrips - before, 1, path);
  }
  service.db.sqlite.exec("UPDATE accounts SET status = 'review' WHERE id = 1");
  const hidden = await service.call('GET', '/v1/board?around=1');
  assert.deepEqual(hidden.body.rows, []);
  assert.equal(hidden.body.around, undefined);
  assert.deepEqual((await service.call('GET', '/v1/people?ids=1')).body.rows, []);
  service.db.sqlite.exec("UPDATE meta SET value = 'old' WHERE key = 'board_format'");
  assert.equal((await service.call('GET', '/v1/profiles/1')).status, 404);
  assert.equal((await service.call('GET', '/v1/profiles/2')).status, 404);
  service.db.sqlite.exec("UPDATE accounts SET status = 'ok' WHERE id = 1");
  assert.equal((await service.call('GET', '/v1/profiles/1')).status, 503);
});

test('pages, neighbours, follows and daily ranks stay global across ranking parts and removals', async (t) => {
  const { PART_SIZE: size, BOARD_FORMAT } = await load('boards.js');
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(1_000_000))]);
  const { sqlite } = service.db;
  // Tied scores rank by id. Include two boundaries so numeric ordering matters.
  const count = size * 2 + 3;
  sqlite.prepare(`WITH RECURSIVE ids(i) AS (SELECT 2 UNION ALL SELECT i+1 FROM ids WHERE i < ?)
    INSERT INTO accounts (id, login, login_key, created_at, signed_in_at, month_key, month_t,
      month_c, all_t, all_c, by_month, price_rev)
    SELECT i, 'user'||i, 'user'||i, created_at, signed_in_at, month_key, month_t,
      month_c, all_t, all_c, by_month, price_rev FROM ids, accounts WHERE id = 1`).run(count);
  const get = async path => {
    const result = await service.call('GET', '/v1/' + path);
    assert.equal(result.status, 200);
    return result.body;
  };
  const page = query => get('board?' + query);
  const parts = () => sqlite.prepare("SELECT count(*) AS n FROM boards WHERE sort='tokens' AND key GLOB 'month*'").get().n;
  await service.rebuild();
  const boundaries = () => sqlite.prepare('SELECT first_id FROM rank_index ORDER BY first_id').all().map(row => row.first_id);
  assert.equal(parts(), 3);
  const front = () => JSON.parse(sqlite.prepare("SELECT data FROM boards WHERE key='month:0' AND sort='tokens'").get().data).front;
  assert.equal(front(), undefined, 'page reads need no duplicate first 50 places');
  // Simulate a part published before the switch to selecting places in D1.
  sqlite.exec(`UPDATE boards SET data = json_set(data, '$.front', json_object('ids', json_array(1)))
    WHERE key = 'month:0' AND sort = 'tokens'`);
  sqlite.prepare("INSERT INTO meta (key, value) VALUES ('board_format', ?)").run(BOARD_FORMAT);
  assert.deepEqual(front().ids, [1]);
  const first = await page('offset=0&tools=1');
  assert.deepEqual(first.toolMix, await get('tools?period=month'));
  assert.deepEqual(first.rows, (await page('offset=0')).rows);
  assert.equal(first.rows.length, 50);
  assert.equal((await page('offset=50')).rows[0].id, 51);
  sqlite.prepare("UPDATE accounts SET status='review' WHERE id=2").run();
  assert.equal((await page('offset=0')).rows.some(row => row.id === 2), false);
  sqlite.prepare("UPDATE accounts SET status='ok' WHERE id=2").run();
  assert.deepEqual(boundaries(), [1, size + 1, 2 * size + 1]);
  assert.deepEqual((await page('offset=' + (size - 2))).rows.map(row => row.id),
    Array.from({ length: 50 }, (_, i) => size - 1 + i));
  const wide = await page(`offset=${size - 50}&limit=100&around=${size}`);
  assert.equal(wide.limit, 100);
  const selected = wide.rows.slice(25, 75);
  const replayPath = 'people?replay=1&period=month&ids=' + selected.map(row => row.id).join(',');
  const beforeReplay = service.db.roundTrips;
  const replay = await get(replayPath);
  assert.equal(service.db.roundTrips - beforeReplay, 1);
  assert.deepEqual(replay.rows.map(row => [row.id, row.history.at(-1)[1]]), selected.map(row => [row.id, row.rank]));
  assert.equal((await service.call('GET', '/v1/' + replayPath + ',1')).status, 400);
  assert.deepEqual(wide.rows, [...(await page('offset=' + (size - 50))).rows, ...(await page('offset=' + size)).rows]);
  assert.equal((await page('offset=0&limit=100')).rows.length, 100);
  assert.equal((await page('offset=0&limit=101')).rows.length, 50);
  const batch = t.mock.method(service.db, 'batch');
  const nearby = await page('near=' + size);
  const snapshot = await batch.mock.calls[0].result;
  const combined = await page(`offset=0&around=${size}&tools=1`);
  const bundled = await batch.mock.calls[1].result;
  batch.mock.restore();
  // Only the tool chart adds a statement. Page and pin share the ranking scan.
  assert.equal(bundled.length, snapshot.length + 1);
  assert.deepEqual(combined.rows, first.rows);
  assert.deepEqual(combined.around.rows, nearby.rows);
  assert.deepEqual(wide.around.rows, nearby.rows);
  assert.deepEqual(combined.toolMix, first.toolMix);
  // Crossing two parts should still transfer only seven places.
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) < 4096);
  assert.deepEqual((await page('near=1')).rows.map(row => row.id), [1, 2, 3, 4]);
  assert.deepEqual((await page('near=' + count)).rows.map(row => row.id), [count - 3, count - 2, count - 1, count]);
  assert.deepEqual(nearby.rows.map(row => row.rank),
    Array.from({ length: 7 }, (_, i) => size - 3 + i));
  for (const offset of [0, size - 2, size + 1]) {
    const paired = await page(`offset=${offset}&around=${size}`);
    assert.deepEqual(paired.rows, (await page('offset=' + offset)).rows);
    assert.deepEqual(paired.around, { id: size, version: paired.version, rows: nearby.rows });
  }
  assert.deepEqual((await page('around=' + (count + 1))).around.rows, []);
  sqlite.prepare("UPDATE accounts SET status = 'review' WHERE id = ?").run(size);
  assert.equal((await page('around=' + size)).around, undefined, 'an unpublished removal cannot certify absence');
  sqlite.prepare("UPDATE accounts SET status = 'ok' WHERE id = ?").run(size);
  const followed = await get(`people?ids=${count},${size},1,${size}`);
  assert.deepEqual(followed.rows.map(row => row.rank), [1, size, count]);
  assert.deepEqual(followed.rows.at(-1).trend, [count, count]);
  const profile = async () => (await get('profiles/' + count)).periods.cost.month;
  assert.equal((await profile()).rank, count);
  const { month_c: cost } = sqlite.prepare('SELECT month_c FROM accounts WHERE id = 1').get();
  assert.equal((await service.call('DELETE', '/v1/me', { key })).body.deleted, true);
  assert.equal(front(), undefined, 'leaving discards the first page projection in the same batch');
  assert.deepEqual((await page('offset=0&tools=1')).rows.map(row => row.id), Array.from({ length: 50 }, (_, i) => i + 2));
  await service.review(size + 1, 'hide');
  assert.deepEqual(boundaries(), [2, size + 2, 2 * size + 1]);
  const paired = await page(`offset=${size - 3}&around=${size}`);
  assert.deepEqual(paired.around.rows, (await page('near=' + size)).rows);
  assert.ok(!paired.rows.some(row => row.id === size + 1));
  const remaining = await get(`people?ids=1,${size + 1},${size + 2},${count}`);
  assert.deepEqual(remaining.rows.map(row => [row.id, row.rank]), [[size + 2, size], [count, count - 2]]);
  // Compare the full 200-id request with short indexed reads after two parts shrank.
  const ids = [count, 1, size + 1, size + 2, size, size, count + 1, ...Array.from({ length: 193 }, (_, i) => i + 2)];
  const list = group => get('people?sort=cost&ids=' + group.join(','));
  const bulk = await list(ids);
  const expected = new Map();
  for (let i = 0; i < ids.length; i += 20) {
    for (const row of (await list(ids.slice(i, i + 20))).rows) expected.set(row.id, row);
  }
  assert.equal(bulk.builtAt, followed.builtAt);
  assert.deepEqual(bulk.rows, [...expected.values()].sort((a, b) => a.rank - b.rank));
  const shifted = await page('sort=cost&offset=' + (size - 2));
  assert.deepEqual(shifted.rows.slice(0, 2).map(row => [row.id, row.rank]), [[size, size - 1], [size + 2, size]]);
  assert.equal(shifted.people, count - 2);
  assert.equal(shifted.tokens, (count - 2) * 1_000_000);
  assert.equal(shifted.cost, Math.round(cost * (count - 2) / 1e4) / 100);
  assert.equal((await profile()).rank, count - 2);
  assert.deepEqual((await page('near=' + (size + 2))).rows.map(row => row.rank),
    Array.from({ length: 7 }, (_, i) => size - 3 + i));
  sqlite.prepare("UPDATE accounts SET status='review' WHERE id > ?").run(size + 2);
  await service.rebuild();
  assert.equal(parts(), 1);
  assert.deepEqual(boundaries(), [2]);
  assert.equal((await page('')).people, size);
  assert.deepEqual((await page('offset=' + size)).rows, []);
  assert.equal((await service.call('GET', '/v1/board?near=' + count)).status, 404);
});

test('profile links normalize a single trailing slash and preserve the query', async (t) => {
  const service = await createService(t);
  service.env.SITE_URL = 'https://site.example/token-monitor/leaderboard/';
  const root = 'https://site.example/token-monitor/u/';
  for (const [method, login] of [['GET', 'User-3'], ['HEAD', '123']]) {
    const query = '?period=week&lang=zh-TW';
    const response = await service.appFetch(root + login + '/' + query, { method });
    assert.equal(response.status, 308);
    assert.equal(response.headers.get('location'), root + login + query);
    assert.equal(response.body, null);
  }
  for (const path of ['', '/', 'User3//', 'User3/more/', 'User3%2F/']) {
    assert.equal((await service.appFetch(root + path)).status, 404);
  }
});

test('profile pages resolve only unique public names on the website origin', async (t) => {
  const service = await createService(t);
  const visit = (path, init) => service.appFetch('https://site.example/u/' + path, init);
  const key = await service.join(3, 'User3', A);
  assert.equal((await visit('User3')).status, 404);
  await service.upload(key, [source(A, usage(12000))]);
  assert.equal((await visit('User3/more')).status, 404);
  assert.equal((await visit('missing')).status, 404);
  const rejected = await visit('User3', { method: 'POST' });
  assert.equal(rejected.status, 405);
  assert.equal(rejected.headers.get('allow'), 'GET, HEAD');
  assert.equal((await service.call('GET', '/u/User3')).status, 404);
  const other = await service.join(4, 'user3', B);
  await service.upload(other, [source(B, usage(100))]);
  assert.equal((await visit('User3')).status, 404);
  await service.review(4, 'hide');
  assert.equal((await visit('User3')).status, 404);
  await service.join(4, 'renamed', B);
  assert.equal((await visit('renamed')).status, 404);

  const origin = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  assert.equal((await visit('User3')).status, 502);
  origin.mock.mockImplementation(async () => Response.redirect('https://other.example/'));
  assert.equal((await visit('User3')).status, 502);
  origin.mock.mockImplementation(async () => new Response('<html></html>', {
    headers: { 'content-type': 'text/html', 'cache-control': 'max-age=600' }
  }));
  // Capture the handlers registered with the Workers HTMLRewriter in Node.
  const values = new Map();
  globalThis.HTMLRewriter = class {
    on(selector, handler) {
      handler.element({
        setAttribute: (name, value) => values.set(selector + '/' + name, value),
        setInnerContent: value => values.set(selector, value)
      });
      return this;
    }
    transform(response) { return response; }
  };
  t.after(() => { delete globalThis.HTMLRewriter; });
  const page = await visit('uSeR3?period=week', { headers: { cookie: 'private=1' } });
  assert.equal(page.status, 200);
  const [url, init] = origin.mock.calls.at(-1).arguments;
  assert.equal(url, service.env.SITE_URL);
  assert.equal(init.headers, undefined);
  assert.equal(init.redirect, 'manual');
  assert.match(page.headers.get('cache-control'), /public, max-age=30,/);
  assert.equal(values.get('html/data-profile-id'), '3');
  assert.equal(values.get('title'), '@User3 · Token Monitor');
  assert.equal(values.get('meta[property="og:url"]/content'), 'https://site.example/u/User3');
  assert.equal(values.get('meta[property="og:image"]/content'), 'https://site.example/u/User3/3.png');
  assert.ok([...values.values()].some(value => value.includes('12,000 total tokens')));
  const head = await visit('User3', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.body, null);
});

test('profile images stay bound to one visible account and one cache URL', async (t) => {
  const service = await createService(t);
  const visit = path => service.appFetch('https://site.example/u/' + path);
  const key = await service.join(3, 'User3', A);
  assert.equal((await visit('User3/3.png')).status, 404);
  await service.upload(key, [source(A, usage(12000))]);
  const canonical = await visit('user3/3.png?refresh=1');
  assert.equal(canonical.status, 308);
  assert.equal(canonical.headers.get('location'), 'https://site.example/u/User3/3.png');
  for (const path of ['User3/4.png', 'User3/03.png', 'User3/3.png/', 'User3/3.svg']) {
    assert.equal((await visit(path)).status, 404);
  }
  const other = await service.join(4, 'user3', B);
  await service.upload(other, [source(B, usage(100))]);
  assert.equal((await visit('User3/3.png')).status, 404);
  await service.join(4, 'renamed', B);
  await service.review(3, 'hide');
  const hidden = await visit('User3/3.png');
  assert.equal(hidden.status, 404);
  assert.equal(hidden.headers.get('cache-control'), 'no-store');
});

test('reassigned logins keep distinct profiles, neighbours and review targets by GitHub id', async (t) => {
  const service = await createService(t);
  for (let id = 1; id <= 10; id++) {
    const key = await service.join(id, id === 1 || id === 10 ? 'same' : 'dev' + id, A, 'Person ' + id);
    await service.upload(key, [source(A, usage(id * 100))]);
    service.advance(60);
  }
  await service.rebuild();
  const get = path => service.call('GET', '/v1/' + path);
  const [followed] = (await get('people?ids=1')).body.rows;
  const profile = (await get('profiles/' + followed.id)).body;
  assert.deepEqual([profile.id, profile.totals.tokens], [1, 100]);
  assert.deepEqual((await get('board?near=1')).body.rows.map(row => row.id), [4, 3, 2, 1]);
  assert.equal((await get('board?near=same')).status, 400);
  assert.equal((await get('people/same')).status, 404);
  assert.equal((await get('profiles/9007199254740993')).status, 404);
  assert.deepEqual((await get('search?q=same')).body.rows.map(row => row.id).sort(), [1, 10]);
  const { cookie } = await service.signIn('/review', { id: 99, login: 'maintainer' });
  const read = path => service.call('GET', path, { headers: { cookie } });
  assert.match((await read('/review/1')).text, /Person 1<\/h1>/);
  const found = await read('/review?login=same');
  assert.match(found.text, /href="\/review\/1"/);
  assert.match(found.text, /href="\/review\/10"/);
  const wrong = await service.call('POST', '/review/1', {
    headers: { cookie, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
    body: 'id=10&action=hide'
  });
  assert.equal(wrong.status, 400);
  await service.review(1, 'hide');
  assert.equal((await get('profiles/1')).status, 404);
  assert.equal((await get('profiles/10')).body.id, 10);
  assert.equal((await get('board?near=1')).status, 404);
});

test('older Apps open the public login by ID without contacting GitHub', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, '12345', A);
  const open = (id = 1) => service.call('GET', `/github/${id}`);
  const unshared = await open();
  await service.upload(key, [source(A, usage(1000))]);
  const lookup = t.mock.method(globalThis, 'fetch', async () => { throw new Error('GitHub unavailable'); });
  const result = await open();
  assert.equal(result.status, 302);
  assert.equal(result.headers.get('location'), 'https://github.com/12345');
  assert.equal(unshared.status, 404, 'no shared history');
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.equal((await open('old-name')).status, 404);
  assert.equal((await open(2)).status, 404);
  const update = service.db.sqlite.prepare('UPDATE accounts SET login = ?, status = ? WHERE id = 1');
  update.run('New-name', 'ok');
  assert.equal((await open()).headers.get('location'), 'https://github.com/New-name');
  for (const [login, status] of [['New-name', 'review'], ['New-name', 'hidden'], ['bad/name', 'ok']]) {
    update.run(login, status);
    const off = await open();
    assert.equal(off.status, 404);
    assert.equal(off.headers.get('location'), null);
    assert.equal(off.headers.get('cache-control'), 'no-store');
  }
  assert.equal(lookup.mock.callCount(), 0);
});

test('the review desk links directly to the displayed GitHub login while decisions use the account ID', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, '12345', A);
  await service.upload(key, [source(A, usage(600e9))]);
  const { opened } = await service.review(1);
  assert.ok(opened.text.includes('href="https://github.com/12345"'));
  assert.ok(opened.text.includes('name="id" value="1"'));
});

test('following keeps the board totals and rejects oversized lists instead of truncating them', async (t) => {
  const service = await createService(t);
  for (const id of [1, 200]) {
    const key = await service.join(id, 'dev' + id, A);
    await service.upload(key, [source(A, usage(id * 100))]);
  }
  const all = await board(service);
  const follow = ids => service.call('GET', '/v1/people?ids=' + ids.join(','));
  for (const ids of [[1], Array.from({ length: 200 }, (_, i) => i + 1)]) {
    const { body } = await follow(ids);
    assert.deepEqual([body.people, body.tokens, body.cost], [all.people, all.tokens, all.cost]);
    assert.equal(body.rows[0].id, ids.at(-1));
  }
  assert.equal((await follow(Array.from({ length: 201 }, (_, i) => i + 1))).status, 400);
});

test('the rank index follows new scores and removes the last page when nobody remains', async (t) => {
  const service = await createService(t);
  const { sqlite } = service.db;
  const ann = await service.join(7, 'ann', A);
  const bob = await service.join(424242, 'bob', B);
  await service.upload(ann, [source(A, usage(1000))]);
  await service.upload(bob, [source(B, usage(2000))]);
  const lookup = async () => (await service.call('GET', '/v1/people?ids=7,99,424242')).body.rows
    .map(row => [row.id, row.rank, row.tokens]);
  await service.rebuild();
  assert.deepEqual(await lookup(), [[424242, 1, 2000], [7, 2, 1000]]);
  // A parts-only publisher can replace the rankings without touching this index.
  sqlite.exec(`UPDATE meta SET value='parts-v1' WHERE key='board_format';
    UPDATE rank_index SET ranks = X'FFFF'`);
  for (const path of ['board', 'board?near=7', 'people?ids=7', 'profiles/7']) {
    assert.equal((await service.call('GET', '/v1/' + path)).status, 503, path);
  }
  await service.tick();
  assert.deepEqual(await lookup(), [[424242, 1, 2000], [7, 2, 1000]]);
  assert.equal((await service.call('GET', '/v1/profiles/7')).body.periods.tokens.day.rank, 2);
  service.advance(600);
  await service.upload(ann, [source(A, usage(3000))]);
  await service.rebuild();
  assert.deepEqual(await lookup(), [[7, 1, 3000], [424242, 2, 2000]]);
  await service.call('DELETE', '/v1/me', { key: bob });
  assert.equal(sqlite.prepare(`SELECT json_extract(ranks, '$."424242"') AS ranks FROM rank_index`).get().ranks, null);
  await service.call('DELETE', '/v1/me', { key: ann });
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM rank_index').get().n, 0);
  assert.deepEqual(await lookup(), []);
});

test('deleting an account without updating the index cannot leave its id in a page', async (t) => {
  const service = await createService(t);
  const { sqlite } = service.db;
  for (const id of [1, 2]) {
    const key = await service.join(id, 'user' + id, A);
    await service.upload(key, [source(A, usage(100 * id))]);
  }
  await service.rebuild();
  sqlite.exec('DELETE FROM accounts WHERE id = 1');
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM rank_index').get().n, 0);
  assert.equal((await service.call('GET', '/v1/people?ids=1,2')).status, 503);
  await service.tick();
  const { rows } = (await service.call('GET', '/v1/people?ids=1,2')).body;
  assert.deepEqual(rows.map(row => [row.id, row.rank]), [[2, 1]]);
});

for (const published of [false, true]) {
  test(`a direct deletion during the ${published ? 'next' : 'first'} build cannot republish the scanned id`, async (t) => {
    const service = await createService(t);
    const { sqlite, batch } = service.db;
    const key = await service.join(1, 'ann', A);
    await service.upload(key, [source(A, usage(100))]);
    if (published) await service.rebuild();
    // Delete after scanning accounts, just before the publication transaction.
    t.mock.method(service.db, 'batch', statements => {
      sqlite.exec('DELETE FROM accounts WHERE id = 1');
      return batch(statements);
    }, { times: 1 });
    await service.rebuild();
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM rank_index').get().n, 0);
    assert.equal((await service.call('GET', '/v1/board')).body.people, 0);
  });
}

test('only a complete scheduled publication makes rankings readable after a format change', async (t) => {
  const service = await createService(t);
  const { sqlite } = service.db;
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(100))]);
  const publishOldBoard = () => sqlite.prepare("INSERT INTO boards (key, sort, built_at, data) VALUES ('month','tokens',1,?)")
    .run(JSON.stringify({ ids: [1, 2], t: [100, 200], c: [10000, 20000], u: [0, 0], prev: [0, 0] }));
  const unavailable = async () => {
    for (const path of ['board', 'board?near=1', 'people?ids=1', 'profiles/1']) {
      const result = await service.call('GET', '/v1/' + path);
      assert.equal(result.status, 503, path);
      assert.equal(result.headers.get('cache-control'), 'no-store');
      assert.equal(result.headers.get('retry-after'), '60');
    }
  };
  const empty = await service.call('GET', '/v1/board');
  assert.equal(empty.status, 200);
  assert.equal(empty.body.builtAt, null);
  assert.equal(empty.headers.has('x-board-format'), false);
  publishOldBoard();
  await unavailable();
  await service.tick();
  const { BOARD_FORMAT } = await load('boards.js');
  assert.equal((await service.call('GET', '/v1/board')).headers.get('x-board-format'), BOARD_FORMAT);
  const page = async () => (await service.call('GET', '/v1/board')).body;
  assert.equal((await page()).people, 1);
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM boards WHERE key='month' AND sort='tokens'").get().n, 0);

  // A writer with no format marker can publish again or remove an id without fixing totals.
  publishOldBoard();
  await unavailable();
  await service.tick();
  sqlite.exec(`UPDATE boards SET data = json_remove(data, '$.ids[0]') WHERE key='month:0' AND sort='tokens'`);
  await unavailable();
  await service.tick();
  assert.equal((await page()).tokens, 100);
  sqlite.exec("UPDATE meta SET value='other' WHERE key='board_format'");
  service.interrupt('before', () => { throw new Error('stopped'); });
  await assert.rejects(service.rebuild(), /stopped/);
  await unavailable();
  await service.tick();
  assert.deepEqual((await page()).rows.map(row => [row.id, row.rank]), [[1, 1]]);
});

test('the scheduled job ranks people without anyone asking', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(100))]);
  await service.tick();
  assert.deepEqual((await service.call('GET', '/v1/board')).body.rows.map(row => row.login), ['ann']);
});

test('one account cannot fill the database', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  const others = (from, count) => Array.from({ length: count }, (_, index) => source((from + index).toString(16).padStart(32, '0'), usage(100 * (from + index))));
  for (const from of [1, 11]) {
    assert.equal((await service.upload(key, others(from, 10))).status, 200);
    service.advance(300);
  }
  const full = await service.upload(key, others(21, 11));
  assert.deepEqual([full.status, full.body], [413, { error: 'account_full' }]);
  assert.equal((await service.upload(key, others(11, 10).map(({ id }) => source(id, usage(9000))))).status, 200, 'known devices go on');

  // Real days are small; this fills the stored size with ones that are not.
  service.db.sqlite.prepare("UPDATE usage SET data = json_set(data, '$.pad', ?) WHERE source = ?").run('x'.repeat(20_000_000), others(1, 1)[0].id);
  service.advance(300);
  assert.equal((await service.upload(key, [source(A, usage(10, '2026-11-01'))])).body.error, 'account_full');
});

test('a withdrawn device leaves nothing behind, so it takes no place', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  const others = Array.from({ length: 30 }, (_, index) => source((index + 1).toString(16).padStart(32, '0'), usage(100 * (index + 1))));
  assert.equal((await service.upload(key, others)).status, 200);
  service.advance(300);
  await service.upload(key, others.map(({ id }) => source(id, { date: TODAY, tools: {}, models: {} })));
  assert.equal(service.db.sqlite.prepare('SELECT count(*) AS n FROM usage').get().n, 0);
  service.advance(300);
  assert.equal((await service.upload(key, [source(A, usage(100))])).status, 200);
});

test('an account has an hourly limit however many devices it signs in, and keeps the newest 30', async (t) => {
  const service = await createService(t);
  const devices = [];
  for (let index = 0; index < 31; index += 1) {
    const id = (index + 16).toString(16).repeat(16);
    // The last one signs in, but its App has not used the key yet.
    devices.push([id, await (index < 30 ? service.join : service.token)(1, 'ann', id)]);
    service.advance(1);
  }
  const works = async (index) => (await service.call('GET', '/v1/me', { key: devices[index][1] })).status === 200;
  await service.token(1, 'ann', 'f'.repeat(32));
  assert.ok(await works(0), 'a sign-in that broke off takes no place');
  assert.deepEqual([await works(30), await works(0), await works(1)], [true, false, true]);
  let accepted = 0;
  for (let round = 0; round < 3; round += 1) {
    for (const [id, key] of devices.slice(1)) accepted += (await service.upload(key, [source(id, usage(100 * (round + 1)))])).status === 200;
    service.advance(300);
  }
  assert.equal(accepted, 60);
});

test('a key no App has used goes after a month', async (t) => {
  const service = await createService(t);
  const used = await service.join(1, 'ann', A);
  await service.token(1, 'ann', B);
  service.advance(31 * 86_400);
  const recent = await service.token(1, 'ann', '3'.repeat(32));
  await service.rebuild();
  assert.deepEqual(service.db.sqlite.prepare('SELECT source FROM keys ORDER BY created_at').all().map(row => row.source), [A, '3'.repeat(32)]);
  for (const key of [used, recent]) assert.equal((await service.call('GET', '/v1/me', { key })).status, 200);
});

test('floods are counted by network and by account, not by address', async (t) => {
  const service = await createService(t);
  const counter = (limit, seen = new Map()) => ({ seen, async limit({ key }) { seen.set(key, (seen.get(key) || 0) + 1); return { success: seen.get(key) <= limit }; } });
  service.env.LIMITER = counter(3);
  const from = async (address) => (await service.call('GET', '/v1/model-names', { headers: { 'cf-connecting-ip': address } })).status;
  assert.deepEqual([await from('2001:db8:1:2::1'), await from('2001:db8:1:2:ffff::9'), await from('2001:0db8:0001:0002:1:2:3:4'), await from('2001:db8:1:2:5::')], [200, 200, 200, 429]);
  assert.deepEqual([await from('2001:db8:1:3::1'), await from('2001:db8::1'), await from('192.0.2.1')], [200, 200, 200]);

  service.env.LIMITER = undefined;
  service.env.ACCOUNT_LIMITER = counter(1);
  const { path } = service.startLogin(A);
  const { cookie } = await service.signIn(path, { id: 1, login: 'ann', name: 'A\u202enn' });
  const press = async () => (await service.call('POST', path, { headers: { cookie, origin: ORIGIN } })).status;
  assert.deepEqual([await press(), await press()], [303, 429]);
  assert.equal(service.db.sqlite.prepare('SELECT name FROM accounts').get().name, 'Ann');
});

test('a personal page has streaks, a daily series and rank history', async (t) => {
  const service = await createService(t);
  const ann = await service.join(1, 'ann', A);
  const bob = await service.join(2, 'bob', B);
  await service.upload(ann, [source(A, usage(100, '2026-12-10'), usage(700, '2026-12-22'), usage(200))]);
  await service.upload(bob, [source(B, usage(500))]);
  await service.rebuild();
  service.advance(86400);
  await service.rebuild();
  await service.upload(bob, [source(B, usage(5000, '2026-12-24'))]);
  await service.rebuild();
  const { body } = await service.call('GET', '/v1/profiles/1');
  assert.deepEqual(body.streak, { current: 2, longest: 2 });
  assert.deepEqual(body.peak, { date: '2026-12-22', tokens: 700 });
  assert.deepEqual([body.activeDays, body.totals.tokens, body.totals.messages], [3, 1000, 9]);
  assert.deepEqual(body.days.map(([date, tokens]) => [date, tokens]), [['2026-12-10', 100], ['2026-12-22', 700], ['2026-12-23', 200]]);
  // How each day ended, then the rank right now.
  assert.deepEqual(body.trend.tokens.all, [['2026-12-22', 1], ['2026-12-23', 1], ['2026-12-24', 2]]);
  assert.equal(body.periods.tokens.all.rank, 2);
});

test('a personal page tells what each day and each period was made of', async (t) => {
  const service = await createService(t);
  const ann = await service.join(1, 'ann', A);
  await service.upload(ann, [source(A,
    day('2026-11-30', { codex: 4000 }, { 'gpt-5': 4000 }),
    day('2026-12-02', { claude: 1000 }, { 'claude-opus-4-5': 1000 }),
    day('2026-12-22', { codex: 0 }, {}),
    day(TODAY, { claude: 300, codex: 500 }, { 'claude-opus-4-5': 300, 'my-secret-model': 500 }))]);
  await service.rebuild();
  const { body } = await service.call('GET', '/v1/profiles/1');
  const names = (rows) => rows.map(({ name, tokens }) => [name, tokens]);
  assert.equal(body.joined, '2026-12');
  assert.deepEqual(body.days.map(([date, tokens, , , tools, models]) => [date, tokens, tools.map(row => row.slice(0, 2)), models.map(row => row.slice(0, 2))]), [
    ['2026-11-30', 4000, [['codex', 4000]], [['gpt-5', 4000]]],
    ['2026-12-02', 1000, [['claude', 1000]], [['claude-opus-4-5', 1000]]],
    [TODAY, 800, [['codex', 500], ['claude', 300]], [['other', 500], ['claude-opus-4-5', 300]]]
  ]);
  const today = body.days.at(-1);
  assert.deepEqual(today[6], ['input', 'output', 'cacheRead', 'cacheWrite', 'unclassified'].map(type => body.mixes.day.totals[type]));
  assert.deepEqual(names(body.mixes.day.tools), [['codex', 500], ['claude', 300]]);
  assert.deepEqual(names(body.mixes.month.tools), [['claude', 1300], ['codex', 500]]);
  assert.deepEqual(names(body.tools), [['codex', 4500], ['claude', 1300]]);
  assert.deepEqual(['day', 'week', 'month'].map(period => body.mixes[period].totals.messages), [6, 9, 12], 'a day with messages and no tokens counts for its week and month');
  for (const { totals, models } of [...Object.values(body.mixes), body]) {
    assert.equal(totals.input + totals.output + totals.cacheRead + totals.cacheWrite + totals.unclassified, totals.tokens);
    assert.equal(models.reduce((sum, row) => sum + row.tokens, 0), totals.tokens);
  }
  assert.doesNotMatch(JSON.stringify(body), /secret/);

  service.advance(86_400);
  assert.deepEqual(Object.keys((await service.call('GET', '/v1/profiles/1')).body.mixes), ['yesterday', 'week', 'month'], 'nothing used today yet, also before the ranking is built again');
});

test('a tool that cost less than a cent in a day still has a cost', async (t) => {
  const service = await createService(t);
  const ann = await service.join(1, 'ann', A);
  await service.upload(ann, [source(A, day(TODAY, { claude: 1200, codex: 1200 }, { 'gpt-5': 2400 }))]);
  await service.rebuild();
  const [[, , cost, , tools]] = (await service.call('GET', '/v1/profiles/1')).body.days;
  assert.ok(tools.every(([, , part]) => part > 0 && part < 0.005), JSON.stringify(tools));
  assert.ok(Math.abs(tools.reduce((sum, [, , part]) => sum + part, 0) - cost) < 0.0002);
});

test('the history of someone new starts with today and makes a line after one night', async (t) => {
  const service = await createService(t);
  await service.rebuild();
  const ann = await service.join(1, 'ann', A);
  await service.upload(ann, [source(A, usage(100))]);
  await service.rebuild();
  assert.deepEqual((await board(service)).rows[0].trend, [1]);
  assert.equal('trend' in (await board(service, 'period=day')).rows[0], false);
  service.advance(86_400);
  await service.rebuild();
  assert.deepEqual((await board(service)).rows[0].trend, [1, 1]);
  assert.deepEqual((await board(service, 'period=week')).rows[0].trend, [1, 1]);
});

test('tokens and cost each have their own ranks, moves and history', async (t) => {
  const service = await createService(t);
  const priced = (date, tokens, model) => day(date, { claude: tokens }, { [model]: tokens });
  // Ann uses more tokens, Bob dearer ones.
  const ann = await service.join(1, 'ann', A);
  const bob = await service.join(2, 'bob', B);
  await service.upload(ann, [source(A, priced(TODAY, 2e6, 'claude-haiku-4-5'))]);
  await service.upload(bob, [source(B, priced(TODAY, 1e6, 'claude-opus-4-5'))]);
  const initial = (await board(service)).rows.find(row => row.id === 2);
  service.advance(86_400);
  await service.rebuild();
  await service.upload(bob, [source(B, priced('2026-12-24', 2e6, 'claude-haiku-4-5'))]);

  const ranking = async (sort, period) => (await board(service, `period=${period}&sort=${sort}`)).rows.map(row => [row.login, row.move, row.trend]);
  for (const period of ['week', 'month', 'all']) {
    assert.deepEqual(await ranking('tokens', period), [['bob', 1, [2, 2, 1]], ['ann', -1, [1, 1, 2]]], period);
    assert.deepEqual(await ranking('cost', period), [['bob', 0, [1, 1, 1]], ['ann', 0, [2, 2, 2]]], period);
  }
  const { body } = await service.call('GET', '/v1/profiles/2');
  assert.deepEqual([body.trend.tokens.month, body.trend.cost.month], [[['2026-12-22', 2], ['2026-12-23', 2], ['2026-12-24', 1]], [['2026-12-22', 1], ['2026-12-23', 1], ['2026-12-24', 1]]]);
  assert.deepEqual([body.periods.tokens.month.rank, body.periods.cost.month.rank, body.periods.cost.month.people], [1, 1, 2]);
  const replay = query => service.call('GET', '/v1/people?replay=1&' + query);
  for (const [sort, period] of [['tokens', 'month'], ['cost', 'month'], ['tokens', 'week'], ['cost', 'week']]) {
    const { body: batch } = await replay(`period=${period}&ids=1,2&sort=${sort}`);
    const history = batch.rows.find(row => row.id === 2).history;
    assert.deepEqual(history.map(([date, rank]) => [date, rank]), body.trend[sort][period]);
    assert.deepEqual(history.map(entry => entry.slice(2)), [
      [1e6, initial.cost], [1e6, initial.cost], [3e6, body.periods.tokens.month.cost]
    ]);
  }
  assert.equal((await replay('period=day&ids=2')).status, 400);
  assert.equal((await service.call('GET', '/v1/board?sort=output')).status, 400);
});

test('a new week or month starts its rank history and moves again', async t => {
  // A Wednesday. The next Monday is the 28th, and the month ends that Thursday.
  const service = await createService(t);
  const ann = await service.join(1, 'ann', A);
  const bob = await service.join(2, 'bob', B);
  await service.upload(ann, [source(A, usage(200))]);
  await service.upload(bob, [source(B, usage(100))]);
  await service.rebuild();
  const next = async (annTokens, bobTokens) => {
    service.advance(86_400);
    // The first ranking of a day, before anyone uploads, is how the day before ended.
    await service.rebuild();
    const date = new Date().toISOString().slice(0, 10);
    await service.upload(ann, [source(A, usage(annTokens, date))]);
    await service.upload(bob, [source(B, usage(bobTokens, date))]);
    await service.rebuild();
  };
  const of = async (period, id = 2) => (await board(service, 'period=' + period)).rows.find(row => row.id === id);
  const history = async period => (await service.call('GET', '/v1/profiles/2')).body.trend.tokens[period];
  const replay = async period => (await service.call('GET', `/v1/people?replay=1&ids=2&period=${period}`)).body.rows[0].history.map(([date]) => date);

  for (let day = 24; day < 28; day++) await next(1, 1);
  assert.deepEqual((await of('week')).trend, [2, 2, 2, 2, 2, 2], 'Tuesday closed before anyone joined, and holds the first ranking');
  await next(1, 50);
  const monday = await of('week');
  assert.deepEqual([monday.rank, monday.trend, 'move' in monday], [1, [1], false]);
  assert.deepEqual(await history('week'), [['2026-12-28', 1]]);
  assert.deepEqual(await replay('week'), ['2026-12-28']);
  assert.equal((await of('month')).trend.length, 7, 'the month goes on');
  await next(100, 1);
  const tuesday = await of('week');
  assert.deepEqual([tuesday.rank, tuesday.trend, tuesday.move], [2, [1, 2], -1]);
  assert.deepEqual(await replay('week'), ['2026-12-28', '2026-12-29']);

  for (let day = 30; day < 32; day++) await next(1, 1);
  await next(1, 50);
  const first = await of('month');
  assert.deepEqual([first.rank, first.trend, 'move' in first], [1, [1], false]);
  assert.deepEqual(await history('month'), [['2027-01-01', 1]]);
  assert.equal((await of('week')).trend.length, 5, 'the week goes on');
  assert.equal((await of('all')).trend.length, 11);
});

test('a week of ranks begins on each person\'s own Monday', async t => {
  const service = await createService(t, { now: '2026-12-19T17:00:00Z' });
  const east = await service.join(1, 'east', A);
  const west = await service.join(2, 'west', B);
  await service.upload(east, [source(A, usage(100, '2026-12-19'))]);
  await service.upload(west, [source(B, usage(200, '2026-12-19'))], { offset: -480 });
  await service.rebuild();
  const trends = async () => Object.fromEntries((await board(service, 'period=week')).rows.map(row => [row.login, row.trend]));
  assert.deepEqual(await trends(), { west: [1, 1], east: [2, 2] });
  // Sunday evening in UTC is Monday in UTC+8 and still Sunday in UTC-8.
  service.advance(86_400);
  await service.upload(east, [source(A, usage(10, '2026-12-21'))]);
  await service.rebuild();
  assert.deepEqual(await trends(), { west: [1, 1, 1], east: [2] });
});

test('closes from before the week was recorded still count for the other periods', async t => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(100))]);
  await service.rebuild();
  service.db.sqlite.prepare('UPDATE accounts SET trend = ?, replay_snapshots = ?')
    .run('2026-12-21,4,5,6,7;2026-12-22,3,4,5,6;', '[["2026-12-21",50,0,60,0],["2026-12-22",70,0,80,0]]');
  await service.rebuild();
  const trends = await Promise.all(['week', 'month', 'all'].map(async period => (await board(service, 'period=' + period)).rows[0]));
  assert.deepEqual(trends.map(row => [row.trend, row.move]), [[[1], undefined], [[4, 3, 1], 2], [[5, 4, 1], 3]]);
  const replay = async period => (await service.call('GET', '/v1/people?ids=1&replay=1&period=' + period)).body.rows[0].history;
  assert.deepEqual(await replay('week'), [['2026-12-23', 1, 100, 0]]);
  assert.deepEqual(await replay('month'), [['2026-12-21', 4, 50, 0], ['2026-12-22', 3, 70, 0], ['2026-12-23', 1, 100, 0]]);
});

test('replay keeps only the last fortnight and starts monthly ranks at the UTC month boundary', async t => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(100))]);
  await service.rebuild();
  service.advance(10 * 86400);
  await service.upload(key, [source(A, usage(100, '2027-01-02'))]);
  await service.rebuild();
  const replay = async period => (await service.call('GET', '/v1/people?ids=1&replay=1&period=' + period)).body.rows[0].history;
  assert.deepEqual(await replay('month'), [['2027-01-01', 1, 100, 0], ['2027-01-02', 1, 100, 0]]);
  assert.deepEqual((await replay('all')).slice(-2), [['2027-01-01', 1, 200, 0], ['2027-01-02', 1, 200, 0]]);
  service.db.sqlite.prepare("UPDATE accounts SET trend = ?, replay_snapshots = '[]'").run(
    '2026-12-19,8,9,1,1;2026-12-20,7,8,1,1;2026-12-31,6,7,1,1;2027-01-01,4,5,1,1;');
  assert.deepEqual(await replay('month'), [['2027-01-01', 4, null, null], ['2027-01-02', 1, 100, 0]]);
  assert.deepEqual(await replay('all'), [
    ['2026-12-20', 8, null, null], ['2026-12-31', 7, null, null], ['2027-01-01', 5, null, null], ['2027-01-02', 1, 200, 0]
  ]);
});

test('daily rank publication retains 13 closes plus the current ranking for replay', async t => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(100))]);
  for (let i = 0; i < 16; i++) {
    await service.rebuild();
    service.advance(60);
    await service.rebuild();
    service.advance(86400 - 60);
  }
  const { body } = await service.call('GET', '/v1/people?ids=1&replay=1&period=all');
  const history = body.rows[0].history;
  assert.equal(service.db.sqlite.prepare('SELECT json_array_length(replay_snapshots) AS n FROM accounts').get().n, 13);
  assert.equal(history.length, 14);
  assert.deepEqual(history[0], ['2026-12-25', 1, 100, 0]);
  assert.deepEqual(history.at(-1), ['2027-01-07', 1, 100, 0]);
});

test('nearby rankings require the target to stay visible between rebuilds', async (t) => {
  const service = await createService(t);
  const ann = await service.join(1, 'ann', A);
  const bob = await service.join(2, 'bob', A);
  await service.upload(ann, [source(A, usage(100))]);
  await service.upload(bob, [source(A, usage(200))]);
  await service.rebuild();
  const nearby = id => service.call('GET', '/v1/board?near=' + id);
  assert.deepEqual((await nearby(1)).body.rows.map(row => row.id), [2, 1]);

  service.advance(300);
  assert.equal((await service.upload(ann, [source(A, usage(600e9))])).body.status, 'review');
  const held = await nearby(1);
  assert.equal(held.status, 404);
  const replay = await service.call('GET', '/v1/people?ids=1,2&replay=1');
  assert.deepEqual(replay.body.rows.map(row => row.id), [2]);
  assert.deepEqual(held.body, { error: 'not_ranked' }, 'the published ranking still contains the hidden target');
  assert.equal(held.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await nearby(2)).body.rows.map(row => row.id), [2]);
});

test('suspicious usage waits for review, and approval brings it back', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  assert.equal((await service.upload(key, [source(A, usage(600e9))])).body.status, 'review');
  assert.equal((await board(service)).people, 0);
  assert.equal((await service.call('GET', '/v1/profiles/1')).status, 404);
  const me = (await service.call('GET', '/v1/me', { key })).body;
  assert.deepEqual([me.status, me.reasons], ['review', [`limit:${TODAY}:4`, `output:${TODAY}:4`]]);

  const { cookie, opened } = await service.review(1, 'approve');
  assert.match(opened.text, /用了 600B，超過單日上限 100B.*輸出 60B，超過單日上限 10B/);
  assert.match((await service.call('GET', '/review', { headers: { cookie } })).text, /沒有帳號等待審核/);
  assert.equal((await board(service)).people, 1);
  service.advance(900);
  assert.equal((await service.upload(key, [source(A, usage(610e9))])).body.status, 'ok');
});

test('an approved day is looked at again once it doubles', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  const send = async (tokens, output = tokens / 10) => {
    const day = usage(tokens);
    day.tools.codex[1] = day.models['gpt-6.1-sol'][1] = output;
    service.advance(300);
    return (await service.upload(key, [source(A, day)])).body.status;
  };
  await send(150e9);
  await service.review(1, 'approve');
  assert.deepEqual([await send(190e9), await send(210e9), await send(450e9)], ['ok', 'review', 'review']);
  assert.deepEqual((await service.call('GET', '/v1/me', { key })).body.reasons, [`limit:${TODAY}:4`, `output:${TODAY}:4`], 'each reason once, at its largest');
  await service.review(1, 'approve');
  assert.equal(await send(250e9), 'ok', 'a correction downwards is not');
  assert.equal(await send(450e9, 85e9), 'review', 'its output alone');
});

test('an approved rewrite is looked at again when it doubles, not on a later day', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  const first = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'];
  const second = ['2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08'];
  const old = (dates, tokens) => dates.map(date => usage(tokens, date));
  await service.upload(key, [source(A, ...old([...first, ...second], 1e9))]);
  service.advance(300);
  const rewrite = await service.upload(key, [source(A, ...old(first, 2.4e9))]);
  assert.equal(rewrite.body.status, 'review');
  assert.deepEqual((await service.call('GET', '/v1/me', { key })).body.reasons, [`rewrite:${TODAY}:1`]);
  await service.review(1, 'approve');

  service.advance(86400);
  const nextDay = await service.upload(key, [source(A, ...old(second, 2.4e9))]);
  assert.deepEqual([nextDay.body.status, (await service.call('GET', '/v1/me', { key })).body.reasons], ['ok', []], 'same size on a later day');

  service.advance(86400);
  const doubled = await service.upload(key, [source(A, ...old(second, 5.5e9))]);
  assert.equal(doubled.body.status, 'review');
  assert.deepEqual((await service.call('GET', '/v1/me', { key })).body.reasons, ['rewrite:2026-12-25:2']);
});

test('only the maintainer can open or use the review pages', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(600e9))]);
  const signedOut = await service.call('GET', '/review/1');
  assert.match(signedOut.headers.get('location'), /^https:\/\/github\.com/);
  const form = { 'content-type': 'application/x-www-form-urlencoded' };
  const approve = String(new URLSearchParams({ id: '1', action: 'approve', reasons: JSON.stringify([`limit:${TODAY}:4`, `output:${TODAY}:4`]) }));
  const post = (headers) => service.call('POST', '/review/1', { headers: { ...form, ...headers }, body: approve });
  const { cookie: member } = await service.signIn('/review', { id: 1, login: 'ann' });
  assert.equal((await service.call('GET', '/review', { headers: { cookie: member } })).status, 404);
  assert.equal((await post({ cookie: member, origin: ORIGIN })).status, 404);
  assert.equal((await post({ origin: ORIGIN })).status, 302);
  const { cookie, opened } = await service.review(1);
  assert.equal(opened.status, 200);
  assert.equal((await post({ cookie, origin: 'https://evil.example' })).status, 403);
  service.env.MAINTAINER_ID = undefined;
  assert.equal((await service.call('GET', '/review', { headers: { cookie } })).status, 404);
  assert.equal((await service.call('GET', '/v1/me', { key })).body.status, 'review');
});

test('a reason that arrives while the page is open is not approved unseen', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(600e9))]);
  for (const next of [usage(600e9, '2026-12-22'), usage(900e9)]) {
    const { press } = await service.review(1);
    service.advance(300);
    await service.upload(key, [source(A, next)]);
    const answer = await press('approve');
    assert.equal(answer.status, 409);
    assert.equal((await service.call('GET', '/v1/me', { key })).body.status, 'review');
  }
});

test('Discord hears once about each held account, again after a failure, and never loses one', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(600e9))]);
  await service.tick();
  assert.equal(service.discord.sent.length, 0, 'no webhook, no message');

  service.env.DISCORD_WEBHOOK_URL = 'https://discord.example/secret';
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));
  service.discord.status = 500;
  await service.tick();
  service.discord.status = 204;
  await service.tick();
  await service.tick();
  assert.equal(service.discord.sent.length, 2);
  assert.doesNotMatch(errors.join(), /discord\.example/);
  const [embed] = service.discord.sent[1].embeds;
  assert.match(embed.description, /\[ann\]\(https:\/\/board\.example\/review\/1\)\*\* · 600B tokens\n單日用量過高（12\/23）/);

  await service.review(1, 'approve');
  service.advance(300);
  await service.upload(key, [source(A, usage(600e9, '2026-12-22'))]);
  await service.tick();
  assert.equal(service.discord.sent.length, 3, 'held again for something new');

  service.advance(300);
  await service.upload(key, [source(A, usage(600e9, '2026-12-21'))]);
  service.db.sqlite.exec('UPDATE accounts SET reported = 0');
  // Approved while the message is on its way.
  service.discord.during = () => service.review(1, 'approve');
  await service.tick();
  service.advance(300);
  await service.upload(key, [source(A, usage(600e9, '2026-12-20'))]);
  await service.tick();
  assert.equal(service.discord.sent.length, 5);
});

test('a lifetime total above nearly everyone is looked at, once per doubling', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  const history = (tokens, month) => source(A, ...Array.from({ length: 25 }, (_, index) => usage(tokens, `2026-${month}-${String(index + 1).padStart(2, '0')}`)));
  const send = async (...args) => { service.advance(300); return (await service.upload(key, [history(...args)])).body.status; };
  assert.equal(await send(70e9, '10'), 'ok');
  assert.equal(await send(70e9, '09'), 'review');
  await service.review(1, 'approve');
  assert.equal(await send(10e9, '08'), 'ok');
  assert.equal(await send(70e9, '07'), 'review');
});

test('a daily upload reads the previous month only when a surge needs its history', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  const past = Array.from({ length: 8 }, (_, i) => usage(1000, `2026-11-${20 + i}`));
  await service.upload(key, [source(A, ...past)]);
  const batch = service.db.batch;
  const readMonths = [];
  service.db.batch = async statements => {
    const answers = await batch(statements);
    for (const answer of answers) {
      for (const row of answer.results) if (row.month) readMonths.push(row.month);
    }
    return answers;
  };
  service.advance(300);
  assert.equal((await service.upload(key, [source(A, usage(1000))])).body.status, 'ok');
  assert.ok(!readMonths.includes('2026-11'));
  service.advance(300);
  assert.equal((await service.upload(key, [source(A, usage(6e9))])).body.status, 'review');
});

test('a sudden jump at the start of a month is compared with the month before', async (t) => {
  const service = await createService(t, { now: '2026-06-01T12:00:00Z' });
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, ...Array.from({ length: 8 }, (_, index) => usage(1000, `2026-05-${20 + index}`)))]);
  service.advance(300);
  assert.equal((await service.upload(key, [source(A, usage(6e9, '2026-06-01'))])).body.status, 'review');
});

test('a growing account gets the same surge decision on a first import and a daily upload', async (t) => {
  const past = Array.from({ length: 90 }, (_, i) => usage(i < 60 ? 1e8 : 1e9,
    new Date(Date.UTC(2026, 11, 23 - 90 + i)).toISOString().slice(0, 10)));
  const service = await createService(t, { now: `${past[0].date}T12:00:00Z` });
  const daily = await service.join(2, 'bob', B);
  for (const day of past) {
    const { body } = await service.upload(daily, [source(B, day)]);
    assert.equal(body.status, 'ok', day.date);
    assert.equal(body.changedDays, 1, day.date);
    service.advance(86400);
  }

  const first = await service.join(1, 'ann', A);
  assert.equal((await service.upload(first, [source(A, ...past, usage(6e9))])).body.status, 'ok');
  assert.equal((await service.upload(daily, [source(B, usage(6e9))])).body.status, 'ok');

  service.advance(300);
  for (const [id, key, device] of [[1, first, A], [2, daily, B]]) {
    assert.equal((await service.upload(key, [source(device, usage(21e9))])).body.status, 'review');
    assert.match((await service.review(id)).opened.text, /用了 21B，約為平日 1B 的 21 倍/);
  }
});

test('surge history crosses idle months and skips message-only days', async (t) => {
  const service = await createService(t);
  const old = Array.from({ length: 7 }, (_, i) => usage(1e8, `2026-03-0${i + 1}`));
  const empty = Array.from({ length: 12 }, (_, i) => usage(0, `2026-12-${i + 10}`));
  for (const [id, device, count] of [[1, A, 6], [2, B, 7]]) {
    const key = await service.join(id, 'person' + id, device);
    await service.upload(key, [source(device, ...old.slice(0, count), ...empty)]);
    service.advance(300);
    const result = await service.upload(key, [source(device, usage(6e9))]);
    assert.equal(result.body.status, count === 7 ? 'review' : 'ok');
  }
  assert.match((await service.review(2)).opened.text, /用了 6B，約為平日 100M 的 60 倍/);
});

test('a surge must exceed both 5B and 20 times the median of preceding active days', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  const past = Array.from({ length: 7 }, (_, i) => usage(i < 4 ? 2e8 : 4e8, `2026-12-0${i + 1}`));
  const send = async (...days) => (await service.upload(key, [source(A, ...days)])).body.status;
  assert.equal(await send(...past, usage(5e9, '2026-12-08'), usage(6e9)), 'ok');
  service.advance(300);
  assert.equal(await send(usage(6e9 + 10)), 'review');
});

test('backfilling missing days in a known month counts usage without a rewrite hold', async t => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  const days = Array.from({ length: 25 }, (_, i) => usage(2.26e9, `2026-11-${String(i + 1).padStart(2, '0')}`));
  await service.upload(key, [source(A, usage(2e9, '2026-11-30'))]);
  service.advance(300);
  const result = await service.upload(key, [source(A, ...days)]);
  assert.equal(result.body.status, 'ok');
  assert.equal((await board(service, 'period=all')).rows[0].tokens, 58.5e9);

  // The newly stored days are now subject to the same checks as any other day.
  service.advance(300);
  await service.upload(key, [source(A, usage(9e9, days[0].date), usage(4e9, '2026-11-26'))]);
  assert.deepEqual((await service.call('GET', '/v1/me', { key })).body.reasons, [`rewrite:${TODAY}:1`]);
});

test('a missing day in an existing month can still trigger a surge review', async t => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  const past = Array.from({ length: 7 }, (_, i) => usage(1e8, `2026-11-0${i + 1}`));
  await service.upload(key, [source(A, ...past)]);
  service.advance(300);
  await service.upload(key, [source(A, usage(9e9, '2026-11-08'))]);
  assert.deepEqual((await service.call('GET', '/v1/me', { key })).body.reasons, ['surge:2026-11-08:1']);
});

test('restoring a large drop on existing days still requires review', async t => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  const send = async tokens => service.upload(key, [source(A, usage(tokens, '2026-11-01'))]);
  await send(38.05e9);
  service.advance(300);
  assert.equal((await send(1e9)).body.status, 'ok');
  service.advance(300);
  await send(38.08e9);
  assert.deepEqual((await service.call('GET', '/v1/me', { key })).body.reasons, [`rewrite:${TODAY}:4`]);
});

test('a sudden jump and rewritten old days are both held for review', async (t) => {
  const service = await createService(t);
  const normal = Array.from({ length: 10 }, (_, index) => usage(1e8, `2026-12-${String(index + 1).padStart(2, '0')}`));
  const ann = await service.join(1, 'ann', A);
  assert.equal((await service.upload(ann, [source(A, ...normal)])).body.status, 'ok');
  service.advance(900);
  await service.upload(ann, [source(A, usage(9e9))]);
  assert.deepEqual((await service.call('GET', '/v1/me', { key: ann })).body.reasons, [`surge:${TODAY}:1`]);

  const bob = await service.join(2, 'bob', B);
  await service.upload(bob, [source(B, ...normal)]);
  service.advance(900);
  await service.upload(bob, [source(B, ...normal.map(item => usage(1e9, item.date)))]);
  assert.deepEqual((await service.call('GET', '/v1/me', { key: bob })).body.reasons, [`rewrite:${TODAY}:1`]);
  assert.match((await service.review(1)).opened.text, /用了 9B，約為平日 100M 的 90 倍/);
  assert.match((await service.review(2)).opened.text, /這次上傳改動了超過 7 天的舊紀錄，這些紀錄的合計用量超過原來的兩倍/);
});

test('leaving removes every stored trace', async (t) => {
  const service = await createService(t, { now: '2027-01-02T00:00:00Z' });
  const ann = await service.join(424242, 'ann', A);
  const bob = await service.join(2, 'bob', B);
  await service.upload(ann, [source(A, usage(900, '2026-12-30'), usage(100, '2027-01-01'))]);
  await service.upload(bob, [source(B, usage(500, '2027-01-01'))]);
  await service.rebuild();
  assert.equal((await service.call('DELETE', '/v1/me', { key: ann })).body.deleted, true);

  const month = (await service.call('GET', '/v1/board?period=month')).body;
  assert.deepEqual([month.people, month.rows[0].login, month.rows[0].rank], [1, 'bob', 1]);
  assert.equal((await service.call('GET', '/v1/profiles/424242')).status, 404);
  assert.equal((await service.upload(ann, [source(A, usage(1))])).status, 401);
  for (const { name } of service.db.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
    assert.doesNotMatch(JSON.stringify(service.db.sqlite.prepare(`SELECT * FROM ${name}`).all()), /424242|"ann"/, name);
  }
});

test('a review decision made while an upload is under way stands', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(600e9, '2026-12-22'))]);
  for (const [action, status, tokens] of [['approve', 'ok', 1000], ['hide', 'hidden', 2000]]) {
    const { press } = await service.review(1);
    service.advance(300);
    service.interrupt('after', () => press(action));
    assert.equal((await service.upload(key, [source(A, usage(tokens))])).body.status, status);
    const me = (await service.call('GET', '/v1/me', { key })).body;
    assert.deepEqual([me.status, me.reasons], [status, []]);
  }
});

test('someone who leaves while the ranking is built is not put back', async (t) => {
  const service = await createService(t);
  const join = async (id, login) => {
    const key = await service.join(id, login, A);
    await service.upload(key, [source(A, usage(100 * id))]);
    return key;
  };
  const [ann, bob, cy] = [await join(1, 'ann'), await join(2, 'bob'), await join(3, 'cy')];
  const ranked = () => JSON.parse(service.db.sqlite.prepare("SELECT data FROM boards WHERE key = 'month:0' AND sort = 'tokens'").get().data).ids;
  service.interrupt('before', () => service.call('DELETE', '/v1/me', { key: ann }));
  await service.rebuild();
  assert.deepEqual(ranked(), [3, 2]);
  const indexed = service.db.sqlite.prepare('SELECT first_id, json(ranks) AS data FROM rank_index').get();
  assert.equal(indexed.first_id, 2);
  assert.deepEqual(Object.keys(JSON.parse(indexed.data)), ['2', '3']);
  await service.rebuild();
  await Promise.all([bob, cy].map(key => service.call('DELETE', '/v1/me', { key })));
  assert.deepEqual(ranked(), [], 'two people leaving at once');
});

test('a ranking built from before someone left is never stored, even when the job stops there', async (t) => {
  const service = await createService(t);
  const [ann, bob] = [await service.join(1, 'ann', A), await service.join(2, 'bob', B)];
  await service.upload(ann, [source(A, usage(100))]);
  await service.upload(bob, [source(B, usage(200))]);
  await service.rebuild();
  service.interrupt('before', async () => {
    await service.call('DELETE', '/v1/me', { key: ann });
    service.interrupt('before', () => { throw new Error('stopped'); });
  });
  await assert.rejects(service.rebuild(), /stopped/);
  assert.deepEqual(JSON.parse(service.db.sqlite.prepare("SELECT data FROM boards WHERE key = 'month:0' AND sort = 'tokens'").get().data).ids, [2]);
});

test('hiding an account survives deleting and joining again', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.review(1, 'hide');
  await service.call('DELETE', '/v1/me', { key });
  const again = await service.join(1, 'ann', A);
  assert.equal((await service.upload(again, [source(A, usage(100))])).body.status, 'hidden');
  assert.equal((await board(service)).people, 0);
});

test('sign-in returns to the App on this computer, and the code is useless to anyone else', async (t) => {
  const service = await createService(t);
  const { path, verifier } = service.startLogin(A);
  const start = await service.call('GET', path);
  const location = new URL(start.headers.get('location'));
  assert.equal(location.searchParams.get('scope'), null);
  const callback = `/auth/callback?code=x&state=${encodeURIComponent(location.searchParams.get('state'))}`;
  assert.equal((await service.call('GET', callback)).status, 410, 'state from another browser');

  const { cookie, back } = await service.signIn(path, { id: 1, login: 'ann', name: '<b>Ann</b>' });
  assert.equal(back.headers.get('location'), path);
  const confirm = await service.call('GET', path, { headers: { cookie, 'accept-language': 'zh-HK' } });
  assert.match(confirm.text, /加入排行榜/);
  assert.match(confirm.text, /每日用量與成本（含過往）/, 'the confirmation discloses past usage');
  assert.match(confirm.headers.get('content-security-policy'), /form-action 'self' http:\/\/127\.0\.0\.1:51004;/);
  assert.equal(confirm.headers.get('referrer-policy'), 'same-origin', 'no-referrer makes browsers send Origin: null');
  const post = (headers, target = path) => service.call('POST', target, { headers });
  assert.equal((await post({ cookie, origin: 'https://evil.example' })).status, 403);
  assert.match((await post({ cookie: `${cookie}0`, origin: ORIGIN })).headers.get('location'), /^https:\/\/github\.com/);
  assert.equal(service.db.sqlite.prepare('SELECT count(*) AS n FROM accounts').get().n, 0, 'nothing is stored before Continue');

  const redirect = async () => new URL((await post({ cookie, origin: ORIGIN })).headers.get('location'));
  const exchange = (code, secret) => service.call('POST', '/v1/token', { body: { code, verifier: secret } });
  const first = await redirect();
  assert.deepEqual([first.origin, first.pathname, first.searchParams.get('state')], ['http://127.0.0.1:51004', '/callback', 'app-state-0123456789']);
  assert.equal((await exchange(first.searchParams.get('code'), 'stolen')).status, 400);
  assert.equal((await exchange(first.searchParams.get('code'), verifier)).status, 400, 'one attempt per code');
  const second = await redirect();
  for (const since of ['', TODAY]) {
    const restricted = await service.call('POST', '/v1/token', { body: { code: second.searchParams.get('code'), verifier, since } });
    assert.equal(restricted.body.error, 'invalid_setting', 'only device choices are accepted');
  }
  assert.match((await exchange(second.searchParams.get('code'), verifier)).body.key, /^[a-f0-9]{64}$/);
  const late = await redirect();
  service.advance(61);
  assert.equal((await exchange(late.searchParams.get('code'), verifier)).status, 400);
});

test('signing out everywhere also stops a sign-in and an upload that are under way', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  const { path, verifier } = service.startLogin(B);
  const { cookie } = await service.signIn(path, { id: 1, login: 'ann', name: '' });
  const headers = { cookie, origin: ORIGIN };
  const code = new URL((await service.call('POST', path, { headers })).headers.get('location')).searchParams.get('code');
  service.interrupt('after', () => service.call('POST', '/account/sign-out', { headers }));
  assert.equal((await service.upload(key, [source(A, usage(100))])).status, 401);
  assert.equal((await service.call('POST', '/v1/token', { body: { code, verifier } })).status, 400);
  assert.deepEqual(['usage', 'keys'].map(name => service.db.sqlite.prepare(`SELECT count(*) AS n FROM ${name}`).get().n), [0, 0]);
});

test('an upload from before leaving does not reach the account of someone who joined again', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  service.interrupt('after', async () => {
    await service.call('DELETE', '/v1/me', { key });
    await service.join(1, 'ann', A);
  });
  assert.equal((await service.upload(key, [source(A, usage(100))])).status, 401);
  assert.equal(service.db.sqlite.prepare('SELECT count(*) AS n FROM usage').get().n, 0);
});

test('the page after joining shows who joined, and works without the login cookie', async (t) => {
  const service = await createService(t);
  const { cookie } = await service.signIn(service.startLogin(A).path, { id: 7, login: 'ann', name: 'Ann' });
  const page = await service.call('GET', '/joined?lang=ja', { headers: { cookie, 'accept-language': 'en' } });
  assert.match(page.text, /ランキングに参加しました[^]*@ann[^]*Token Monitor に戻って/);
  assert.match(page.text, /u\/7\?/);
  const bare = await service.call('GET', '/joined?lang=ja');
  assert.deepEqual([bare.status, /参加しました/.test(bare.text), /@/.test(bare.text.split('</style>')[1])], [200, true, false]);
});

test('the website learns who signed in and gets nothing else', async (t) => {
  const service = await createService(t);
  const state = 'site-state-0123456789';
  const { back, cookie } = await service.signIn(`/signin?state=${state}`, { id: 7, login: 'ann', name: 'Ann & Co' });
  const done = await service.call('GET', back.headers.get('location'), { headers: { cookie } });
  const [page, answer] = done.headers.get('location').split('#');
  assert.equal(page, service.env.SITE_URL);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(answer)), { state, id: '7', login: 'ann', name: 'Ann & Co' });
  assert.match(done.headers.get('set-cookie'), /^tm_session=; .*Max-Age=0/, 'signing out on the website leaves nothing here');
  assert.deepEqual(['accounts', 'keys', 'logins'].map(name => service.db.sqlite.prepare(`SELECT count(*) AS n FROM ${name}`).get().n), [0, 0, 0]);

  const start = await service.call('GET', `/signin?state=${state}`);
  const asked = new URL(start.headers.get('location')).searchParams.get('state');
  const cancelled = await service.call('GET', `/auth/callback?error=access_denied&state=${encodeURIComponent(asked)}`,
    { headers: { cookie: start.headers.get('set-cookie').split(';')[0] } });
  assert.equal(cancelled.headers.get('location'), `${service.env.SITE_URL}#state=${state}`);
  assert.equal((await service.call('GET', '/signin?state=%0d%0aevil')).status, 410);
});

test('a GitHub code from another sign-in is refused and reported without the code', async (t) => {
  const service = await createService(t);
  const errors = t.mock.method(console, 'error', () => {});
  await service.signIn('/account', { id: 1, login: 'ann', name: '' });
  // GitHub still holds the first challenge, as it would for a code from that sign-in.
  const other = await service.call('GET', '/account');
  const state = new URL(other.headers.get('location')).searchParams.get('state');
  const back = await service.call('GET', `/auth/callback?code=stolen&state=${encodeURIComponent(state)}`,
    { headers: { cookie: other.headers.get('set-cookie').split(';')[0] } });
  assert.equal(back.status, 400);
  assert.deepEqual(errors.mock.calls.map(call => call.arguments), [['GitHub token exchange failed:', 200, 'bad_verification_code']]);
});

test('a malformed sign-in link cannot redirect elsewhere', async (t) => {
  const service = await createService(t);
  const { path } = service.startLogin(A);
  for (const [from, to] of [['port=51004', 'port=80'], ['port=51004', 'port=51004@evil.example'], [A, 'my-laptop'], ['challenge=', 'x=']]) {
    assert.equal((await service.call('GET', path.replace(from, to))).status, 410, to);
  }
  const { cookie } = await service.signIn(`${path}&lang=%22%3E`, { id: 1, login: 'ann', name: '' });
  const unknown = await service.call('GET', `${path}&lang=%22%3E`, { headers: { cookie } });
  assert.match(unknown.text, /<html lang="en">/);
  assert.ok(!unknown.text.includes('lang=%22'), 'an unknown language is dropped');
});

test('the board version changes even for a same-time rebuild, a departure or a hide', async (t) => {
  const service = await createService(t);
  const ann = await service.join(1, 'ann', A);
  const bob = await service.join(2, 'bob', B);
  await service.upload(ann, [source(A, usage(100))]);
  await service.upload(bob, [source(B, usage(200))]);
  const read = async (query = '') => (await service.call('GET', '/v1/board' + query)).body;
  await service.rebuild();
  const first = await read();
  assert.ok(first.version > 0);
  assert.equal((await read('?offset=50')).version, first.version);
  assert.equal((await read('?near=1')).version, first.version);
  const following = async () => (await service.call('GET', '/v1/people?ids=2')).body;
  assert.equal((await following()).version, first.version);
  await service.rebuild();
  const again = await read();
  assert.ok(again.version > first.version);
  await service.call('DELETE', '/v1/me', { key: ann });
  const left = await read();
  assert.ok(left.version > again.version);
  const absent = await service.call('GET', '/v1/board?near=1');
  assert.equal(absent.status, 404);
  assert.equal(absent.headers.get('cache-control'), 'no-store');
  assert.deepEqual(absent.body, { error: 'not_ranked', version: left.version, builtAt: left.builtAt, people: left.people });
  assert.equal((await following()).version, left.version);
  assert.equal(left.people, 1);
  await service.review(2, 'hide');
  const hidden = await read();
  assert.ok(hidden.version > left.version);
  assert.equal(hidden.people, 0);
  assert.equal(hidden.builtAt, first.builtAt);
});

test('public answers are kept no longer than a ranking and cleared when someone leaves', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(100))]);
  await service.rebuild();
  const answer = await service.call('GET', '/v1/board');
  assert.match(answer.headers.get('access-control-expose-headers'), /\bage\b/i);
  for (const path of ['/v1/board', '/v1/profiles/1', '/v1/people?ids=1', '/v1/tools', '/v1/models', '/v1/search?q=ann']) {
    const { headers } = await service.call('GET', path);
    const expected = path.includes('profiles') || path.includes('search')
      ? 'public, max-age=30, stale-while-revalidate=30, stale-if-error=30'
      : 'public, max-age=60, stale-if-error=0';
    assert.equal(headers.get('cache-control'), expected, path);
    assert.equal(headers.get('cache-tag'), 'public');
  }
  assert.equal(answer.headers.get('cloudflare-cdn-cache-control'), null, 'nothing keeps it longer at the edge');
  assert.equal((await service.call('GET', '/v1/me', { key })).headers.get('cache-control'), 'no-store');
  assert.equal((await service.call('GET', '/v1/profiles/999')).headers.get('cache-control'), 'no-store');
  await service.call('DELETE', '/v1/me', { key });
  assert.deepEqual(service.cacheCalls, [{ tags: [answer.headers.get('cache-tag')] }]);
});

test('rankings cache briefly during late builds and stay within the removal budget', async (t) => {
  const service = await createService(t);
  const header = async path => (await service.call('GET', '/v1/' + path)).headers.get('cache-control');
  assert.equal(await header('board'), 'no-store');
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(100))]);
  await service.rebuild();
  service.advance(5);
  for (const path of ['board', 'board?near=1', 'people?ids=1']) {
    assert.equal(await header(path), 'public, max-age=55, stale-if-error=0');
  }
  service.advance(50);
  service.interrupt('after', () => service.advance(4));
  assert.equal(await header('board'), 'public, max-age=1, stale-if-error=0');
  service.advance(1);
  assert.equal(await header('board'), 'public, max-age=5, stale-if-error=0');
  assert.equal(await header('tools'), 'public, max-age=60, stale-if-error=0');
  service.advance(234);
  assert.equal(await header('models'), 'public, max-age=6, stale-if-error=0');
  await service.rebuild();
  assert.equal(await header('board'), 'public, max-age=60, stale-if-error=0');
  assert.equal(await header('board?tools=1'), 'public, max-age=6, stale-if-error=0');
  const bundled = (await service.call('GET', '/v1/board?tools=1')).body;
  assert.equal(bundled.servedAt - bundled.toolMix.builtAt, 294000);
  assert.equal(await header('board?tools=1&refresh=1'), 'no-store');
  service.advance(6);
  assert.equal(await header('tools'), 'public, max-age=5, stale-if-error=0');
  service.interrupt('after', () => service.advance(59));
  assert.equal(await header('board'), 'public, max-age=1, stale-if-error=0');
  service.interrupt('after', () => service.advance(60));
  assert.equal(await header('board'), 'no-store');
});

test('explicit return refreshes cannot cache a ranking from just before a rebuild', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(100))]);
  for (const path of ['/v1/board?refresh=1', '/v1/tools?refresh=1', '/v1/models?refresh=1', '/v1/people?ids=1&refresh=1', '/v1/profiles/1?refresh=1']) {
    assert.equal((await service.call('GET', path)).headers.get('cache-control'), 'no-store', path);
  }
  await service.rebuild();
  const answer = await service.call('GET', '/v1/board?near=1&refresh=1');
  assert.equal(answer.body.rows[0].login, 'ann');
  assert.equal(answer.headers.get('cache-control'), 'no-store');
});

test('time spent reading a profile counts towards the one-minute cache budget', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(100))]);
  for (const [seconds, expected] of [[4, 'public, max-age=30, stale-while-revalidate=26, stale-if-error=26'],
    [40, 'public, max-age=20, stale-if-error=0'], [61, 'no-store']]) {
    service.interrupt('after', () => service.advance(seconds));
    const response = await service.call('GET', '/v1/profiles/1');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), expected);
  }
});

test('leaving is confirmed even when the cache cannot be cleared', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  t.mock.method(console, 'error', () => {});
  t.mock.method(service.cache, 'purge', async () => { throw new Error('purge is down'); });
  assert.deepEqual((await service.call('DELETE', '/v1/me', { key })).body, { deleted: true });
});

test('a sign-in whose key never reached the App changes nothing', async (t) => {
  const service = await createService(t);
  const relay = await service.join(1, 'ann', A);
  const [C, past] = [device('c'), usage(1000, '2026-12-22')];
  await service.upload(relay, [source(A, usage(100)), source(B, past, usage(300)), source(C, usage(50))]);
  const key = await service.token(1, 'ann', B, '', { leaveOut: [C] });
  service.advance(300);
  await service.upload(relay, [source(B, usage(400)), source(C, usage(60))]);
  assert.equal((await board(service)).rows[0].tokens, 1560, 'the others still speak for it');

  assert.deepEqual((await service.call('GET', '/v1/me', { key })).body.leftOut, [C]);
  assert.equal((await board(service)).rows[0].tokens, 1500);
  service.advance(300);
  await service.upload(relay, [source(B, usage(999)), source(C, usage(70))]);
  assert.equal((await board(service)).rows[0].tokens, 1500);
});

test('signing in again on a device replaces its key once the App has the new one', async (t) => {
  const service = await createService(t);
  const relay = await service.join(1, 'ann', A);
  const old = await service.join(1, 'ann', B);
  await service.upload(old, [source(B, usage(1000))]);
  const key = await service.token(1, 'ann', B);
  await service.upload(relay, [source(A, usage(100)), source(B, usage(500))]);
  service.advance(300);
  assert.equal((await service.upload(old, [source(B, usage(1100))])).status, 200);
  assert.equal((await board(service)).rows[0].tokens, 1200, 'it still speaks for itself');
  assert.equal((await service.call('GET', '/v1/me', { key })).status, 200);
  assert.deepEqual([(await service.call('GET', '/v1/me', { key: old })).status, (await service.call('GET', '/v1/me', { key: relay })).status], [401, 200]);
});

test('two first requests with the same key apply device choices only once', async (t) => {
  const service = await createService(t);
  await service.upload(await service.join(1, 'ann', A), [source(A, usage(100)), source(B, usage(300, '2026-12-22'))]);
  const key = await service.token(1, 'ann', B, '', { leaveOut: [A] });
  service.interrupt('before', () => service.upload(key, [source(B, usage(70))]));
  assert.equal((await service.call('GET', '/v1/me', { key })).status, 200);
  assert.equal((await board(service)).rows[0].tokens, 370);
});

test('a device signed out while it leaves out another changes nothing', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(100)), source(B, usage(300))]);
  service.interrupt('before', () => service.db.sqlite.exec('DELETE FROM keys'));
  assert.equal((await service.call('PATCH', '/v1/me', { key, body: { leaveOut: [B] } })).status, 401);
  assert.equal((await board(service)).rows[0].tokens, 400);
  assert.equal((await service.call('PATCH', '/v1/me', { key: await service.join(1, 'ann', A), body: { leaveOut: ['desktop'] } })).status, 400);
});

test('a rename keeps the account, and a lost computer can be signed out or erased from the web', async (t) => {
  const service = await createService(t);
  const old = await service.join(1, 'ann', A);
  await service.upload(old, [source(A, usage(100))]);
  const current = await service.join(1, 'ann-new', B);
  const me = (await service.call('GET', '/v1/me', { key: current })).body;
  assert.equal(me.login, 'ann-new');

  const { cookie } = await service.signIn('/account', { id: 1, login: 'ann-new', name: '' });
  await service.call('POST', '/account/sign-out', { headers: { cookie, origin: ORIGIN } });
  for (const [key, id] of [[old, A], [current, B]]) assert.equal((await service.upload(key, [source(id, usage(200))])).status, 401);
  await service.rebuild();
  assert.equal((await service.call('GET', '/v1/profiles/1')).status, 200);
  await service.call('POST', '/account/delete', { headers: { cookie, origin: ORIGIN } });
  assert.equal((await service.call('GET', '/v1/profiles/1')).status, 404);
});

test('live status is off until the person turns it on', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(100))]);
  assert.equal('live' in (await board(service)).rows[0], false);
  await service.call('PATCH', '/v1/me', { key, body: { showLive: true } });
  service.advance(900);
  await service.upload(key, [source(A, usage(200))]);
  assert.equal((await board(service)).rows[0].live, 'codex');
  service.advance(3600);
  assert.equal('live' in (await board(service)).rows[0], false);
});

test('leaving a device out also ends what it says about right now', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  const other = await service.join(1, 'ann', B);
  await service.call('PATCH', '/v1/me', { key, body: { showLive: true } });
  await service.upload(key, [source(A, usage(10))]);
  await service.upload(other, [source(B, day(TODAY, { claude: 200 }, { 'gpt-6.1-sol': 200 }))]);
  assert.equal((await board(service)).rows[0].live, 'claude');
  await service.call('PATCH', '/v1/me', { key, body: { leaveOut: [B] } });
  const [row] = (await board(service)).rows;
  assert.deepEqual([row.tokens, 'live' in row], [10, false]);
});

test('HEAD answers like GET, and a wrong method or key gets the header that says what is right', async (t) => {
  const service = await createService(t);
  for (const [path, type] of [['/v1/board', 'application/json'], [service.startLogin(A).path, null]]) {
    const [get, head] = [await service.call('GET', path), await service.call('HEAD', path)];
    assert.deepEqual([head.status, head.headers.get('content-type')?.split(';')[0] ?? null, head.text], [get.status, type, '']);
  }
  for (const [method, path, allow] of [['POST', '/v1/board', 'GET, HEAD'], ['GET', '/v1/usage', 'POST'], ['POST', '/v1/me', 'GET, HEAD, PATCH, DELETE'], ['DELETE', '/login', 'GET, HEAD, POST']]) {
    const answer = await service.call(method, path);
    assert.deepEqual([answer.status, answer.headers.get('allow')], [405, allow], path);
  }
  assert.equal((await service.call('POST', '/v1/nothing')).status, 404);
  const refused = await service.call('GET', '/v1/me', { key: 'wrong' });
  assert.deepEqual([refused.status, refused.headers.get('www-authenticate')], [401, 'Bearer']);
});

test('a personal page never shows usage that is held back while it is read', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(100))]);
  service.advance(300);
  service.interrupt('before', () => service.upload(key, [source(A, usage(600e9))]));
  const page = await service.call('GET', '/v1/profiles/1');
  assert.equal(page.status, 404, page.text.slice(0, 200));
});

test('an upload that arrives while a device left out is taken off does not bring its days back', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(100)), source(B, usage(2400, '2026-10-05'))]);
  service.advance(300);
  const { prepare } = service.db;
  service.db.prepare = (sql) => {
    const statement = prepare(sql);
    if (!sql.startsWith('SELECT source, month, data')) return statement;
    return { bind: (...values) => ({ all: async () => {
      service.db.prepare = prepare;
      const read = await statement.bind(...values).all();
      assert.equal((await service.upload(key, [source(A, usage(700))])).status, 200);
      return read;
    } }) };
  };
  await service.call('PATCH', '/v1/me', { key, body: { leaveOut: [B] } });
  assert.equal(service.db.prepare, prepare);
  assert.equal((await service.call('GET', '/v1/profiles/1')).body.totals.tokens, 700);
});

test('rankings update each minute, tool and model totals every five, and upload pacing hourly', async (t) => {
  const service = await createService(t);
  await service.upload(await service.join(1, 'ann', A), [source(A, usage(100))]);
  service.advance(3); // The first tick arrives a few seconds later in its minute than the fifth.
  await service.tick();
  const first = Date.now();
  service.env.DAILY_WRITE_BUDGET = '1';
  const interval = () => Number(service.db.sqlite.prepare("SELECT value FROM meta WHERE key = 'interval'").get().value);
  await service.upload(await service.join(2, 'bob', B), [source(B, usage(200))]);
  for (let minute = 1; minute < 5; minute++) {
    service.advance(minute === 1 ? 57 : 60);
    await service.tick();
    const ranking = (await service.call('GET', '/v1/board')).body;
    assert.equal(ranking.builtAt, Date.now());
    assert.equal(ranking.people, 2);
    for (const kind of ['tools', 'models']) {
      const totals = (await service.call('GET', `/v1/${kind}?refresh=1`)).body;
      assert.equal(totals.builtAt, first);
      assert.equal(totals.rows[0].people, 1);
    }
  }
  service.advance(60);
  await service.tick();
  for (const period of ['day', 'week', 'month', 'all']) {
    const get = async kind => (await service.call('GET', `/v1/${kind}?period=${period}`)).body;
    const ranking = await get('board');
    assert.equal(ranking.people, 2);
    assert.equal(ranking.tokens, 300);
    for (const kind of ['tools', 'models']) {
      const totals = await get(kind);
      assert.equal(totals.builtAt, ranking.builtAt, `${period} ${kind}`);
      assert.equal(totals.rows[0].people, ranking.people);
      assert.equal(totals.rows[0].tokens, ranking.tokens);
    }
  }
  assert.equal(interval(), 300);
  service.advance(55 * 60 + 3);
  await service.tick();
  assert.equal(interval(), 600);
  service.advance(3600);
  await service.tick();
  assert.equal(interval(), 300, 'an earlier burst does not stretch a quiet hour');
});

test('pacing ignores incomparable samples after deletion or a Worker rollback', async (t) => {
  const service = await createService(t);
  const db = service.db.sqlite;
  service.env.DAILY_WRITE_BUDGET = '100';
  const ann = await service.join(1, 'ann', A);
  const bob = await service.join(2, 'bob', B);
  const nextHour = async () => {
    service.advance(3600);
    await service.tick();
    return Number(db.prepare("SELECT value FROM meta WHERE key = 'interval'").get().value);
  };
  await service.tick();
  await service.upload(ann, [source(A, usage(100))]);
  assert.equal(await nextHour(), 600);
  await service.call('DELETE', '/v1/me', { key: ann });
  await service.upload(bob, [source(B, usage(100))]);
  assert.equal(await nextHour(), 600, 'deletion offset a real upload');
  // An older Worker updates hourly_at without recording a matching counter.
  await service.upload(bob, [source(B, usage(200))]);
  service.advance(3600);
  db.prepare("UPDATE meta SET value = ? WHERE key = 'hourly_at'").run(String(Date.now()));
  assert.equal(await nextHour(), 600, 'do not charge an older upload to the last hour');
  assert.equal(await nextHour(), 300);
});

test('pacing ignores a scan that sees reset UTC counters and resumes on the new day', async (t) => {
  const { rebuildBoards } = await load('boards.js');
  const service = await createService(t, { now: '2026-12-23T21:59:59Z' });
  service.env.DAILY_WRITE_BUDGET = '100';
  const key = await service.join(1, 'ann', A);
  const other = await service.join(1, 'ann', B);
  const interval = () => Number(service.db.sqlite.prepare("SELECT value FROM meta WHERE key = 'interval'").get().value);
  await service.tick();
  await service.upload(key, [source(A, usage(100))]);
  service.advance(3600);
  await service.tick();
  assert.equal(interval(), 600);

  service.advance(1800);
  await service.upload(key, [source(A, usage(200))]);
  service.advance(1800);
  const started = Date.now(); // 23:59:59 UTC. The next upload commits before the scan reaches Ann.
  // Device B starts before midnight but reads the account after A's new-day write.
  service.interrupt('before', async () => {
    service.advance(2);
    assert.equal((await service.upload(key, [source(A, usage(300))])).body.changedDays, 1);
  });
  assert.equal((await service.upload(other, [source(B, usage(50))])).body.changedDays, 1);
  await rebuildBoards(service.env, started);
  assert.equal(interval(), 600, 'a reset counter cannot prove a quiet hour');
  const counter = service.db.sqlite.prepare('SELECT uploads_day, uploads_n FROM accounts WHERE id = 1').get();
  assert.deepEqual({ ...counter }, { uploads_day: '2026-12-24', uploads_n: 2 });

  service.advance(60);
  await service.tick();
  assert.equal(interval(), 600, 'the first sample of the new day only sets a baseline');
  service.advance(3600);
  await service.tick();
  assert.equal(interval(), 300);
});

test('list highlights match legacy accounts and trim only the list trend', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(100))]);
  await service.rebuild();
  const db = service.db.sqlite;
  const trend = Array.from({ length: 30 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')},${i + 1},${i % 2 ? i : 0},0,${i + 101}`);
  db.prepare('UPDATE accounts SET trend = ?').run('11-01,12,34,56,78;' + trend.join(';'));
  const history = (await service.call('GET', '/v1/profiles/1')).body.trend.tokens.all;
  assert.equal(history.length, 16);
  const list = async period => (await service.call('GET', '/v1/board?period=' + period)).body.rows[0];
  const periods = ['day', 'week', 'month', 'all'];
  const rows = await Promise.all(periods.map(list));
  assert.deepEqual(rows[2].trend, [1], 'nothing from last month');
  assert.deepEqual(rows[3].trend, history.slice(-14).map(([, rank]) => rank));
  const byCost = await board(service, 'period=all&sort=cost');
  assert.deepEqual(byCost.rows[0].trend, [...Array.from({ length: 13 }, (_, i) => 118 + i), 1]);
  assert.equal(db.prepare("SELECT json_extract(recent, '$.board.all.model') AS model FROM accounts").get().model, 'gpt-6.1-sol');
  db.exec("UPDATE accounts SET recent = json_remove(recent, '$.board')");
  assert.deepEqual(await Promise.all(periods.map(list)), rows);
});

test('old and new accounts contribute the same lifetime mix after a corrected month', async (t) => {
  const service = await createService(t);
  for (const [id, device] of [[1, A], [2, B]]) {
    const key = await service.join(id, 'person' + id, device);
    await service.upload(key, [source(device, usage(200, '2026-11-01'), usage(100))]);
    service.advance(300);
    await service.upload(key, [source(device, usage(400, '2026-11-01'))]);
  }
  const db = service.db.sqlite;
  assert.equal(db.prepare(`SELECT json_extract(recent, '$.all.c.codex[0]') AS tokens FROM accounts WHERE id = 1`).get().tokens, 500);
  db.exec(`UPDATE accounts SET recent = json_remove(recent, '$.all', '$.board') WHERE id = 2`);
  await service.tick();
  for (const [period, tokens] of [['month', 100], ['all', 500]]) {
    const { body } = await service.call('GET', `/v1/board?period=${period}`);
    assert.deepEqual(body.rows.map(row => row.tools), Array(2).fill([{ name: 'codex', tokens }]));
    for (const kind of ['tools', 'models']) {
      const [row] = (await service.call('GET', `/v1/${kind}?period=${period}`)).body.rows;
      assert.equal(row.tokens, tokens * 2);
      assert.equal(row.people, 2);
    }
  }
});

test('totals by tool that cannot be counted do not hold up the ranking', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(100))]);
  await service.rebuild();
  service.advance(3600);
  await service.upload(key, [source(A, usage(200))]);
  const { prepare } = service.db;
  const errors = t.mock.method(console, 'error', () => {});
  service.db.prepare = (sql) => { if (sql.includes(' AS monthly')) throw new Error('D1 is busy'); return prepare(sql); };
  assert.equal((await board(service)).rows[0].tokens, 200);
  service.db.prepare = prepare;
  assert.equal(errors.mock.callCount(), 1);
  assert.equal((await service.call('GET', '/v1/tools')).body.rows[0].tokens, 100, 'those of an hour ago');
  service.advance(60);
  await service.tick();
  assert.equal((await service.call('GET', '/v1/tools')).body.rows[0].tokens, 200, 'retries the next minute');
});

test('an upload that ends after its account was deleted is not reported as stored', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  // Delete between the upload's read snapshot and its conditional write.
  service.interrupt('after', () => service.call('DELETE', '/v1/me', { key }));
  assert.equal((await service.upload(key, [source(A, usage(100))])).status, 401);
  assert.equal(service.db.sqlite.prepare('SELECT count(*) AS n FROM usage').get().n, 0);
});

test('one account can change its devices only so often', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  const asked = [];
  service.env.ACCOUNT_LIMITER = { limit: async ({ key: account }) => { asked.push(account); return { success: asked.length < 2 }; } };
  const change = (body) => service.call('PATCH', '/v1/me', { key, body });
  assert.deepEqual([(await change({ leaveOut: [B] })).status, (await change({ source: device('c') })).status, (await change({ showLive: true })).status], [200, 429, 200]);
  assert.deepEqual(asked, ['1', '1']);
});

test('more than one page of followed people is found', async (t) => {
  const service = await createService(t);
  const ids = Array.from({ length: 60 }, (_, index) => index + 1);
  for (const id of ids) await service.upload(await service.join(id, `user${id}`, A), [source(A, usage(100 * id))]);
  await service.rebuild();
  assert.equal((await service.call('GET', `/v1/people?ids=${ids.join(',')}`)).body.rows.length, 60);
});

test('a followed person stays followed after a rename, and whoever takes the old name is not', async (t) => {
  const service = await createService(t);
  await service.upload(await service.join(1, 'ann', A), [source(A, usage(100))]);
  await service.join(1, 'ann-new', A);
  await service.upload(await service.join(2, 'ann', B), [source(B, usage(900))]);
  await service.rebuild();
  const { rows } = (await service.call('GET', '/v1/people?ids=1')).body;
  assert.deepEqual(rows.map(row => [row.id, row.login, row.rank]), [[1, 'ann-new', 2]]);
});

test('public answers never carry private account fields', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(100))]);
  await service.rebuild();
  for (const path of ['/v1/board', '/v1/profiles/1', '/v1/people?ids=1', '/v1/search?q=ann']) {
    const { text, status } = await service.call('GET', path);
    assert.equal(status, 200, path);
    assert.match(text, /ann/);
    assert.doesNotMatch(text, /offset|upload|source|reasons|cleared|status|signed|device|a{32}/i, path);
  }
});

test('a new price list reaches accounts that no longer upload', async (t) => {
  const service = await createService(t);
  const key = await service.join(1, 'ann', A);
  await service.upload(key, [source(A, usage(1e8))]);
  const { cost } = (await board(service)).rows[0];
  service.db.sqlite.exec(`UPDATE accounts SET price_rev = 'old', month_c = 0, all_c = 0, by_month = '{"2026-12":{"t":[1,0,0,0,0,0,0,0],"c":{},"m":{}}}'`);
  assert.equal((await board(service)).rows.length, 1);
  assert.equal((await board(service)).rows[0].cost, cost);
});

test('the upload interval stretches near the write budget and relaxes again', async () => {
  const { chooseInterval } = await load('boards.js');
  assert.equal(chooseInterval(300, 1000, 0.5, 100_000), 300);
  assert.equal(chooseInterval(300, 12_000, 0.5, 100_000), 600);
  assert.equal(chooseInterval(600, 8000, 0.5, 100_000), 600);
  assert.equal(chooseInterval(600, 1000, 0.5, 100_000), 300);
  assert.equal(chooseInterval(4800, 90_000, 0.5, 100_000), 4800);
});

test('profile image HEAD checks visibility and identity without loading usage or fetching an avatar', async (t) => {
  const service = await createService(t);
  const key = await service.join(3, 'User3', A);
  const head = path => service.appFetch('https://site.example/u/' + path, { method: 'HEAD' });
  assert.equal((await head('User3/3.png')).status, 404);
  await service.upload(key, [source(A, usage(12000))]);
  const batch = t.mock.method(service.db, 'batch');
  const calls = globalThis.fetch.mock.callCount();
  const image = await head('User3/3.png');
  assert.equal(batch.mock.callCount(), 0);
  assert.equal(globalThis.fetch.mock.callCount(), calls);
  assert.equal(image.status, 200);
  assert.equal(image.body, null);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.equal(image.headers.get('cache-tag'), 'public');
  assert.match(image.headers.get('cache-control'), /^public, max-age=30,/);
  assert.equal((await head('user3/3.png')).status, 308);
  assert.equal((await head('User3/4.png')).status, 404);
  await service.review(3, 'hide');
  assert.equal((await head('User3/3.png')).status, 404);
});
