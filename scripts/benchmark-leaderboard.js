#!/usr/bin/env node
// @ts-check
'use strict';

// Run with node scripts/benchmark-leaderboard.js [people ...]. No network or upload keys.
// In-memory SQLite does not enforce D1's row size limit, so check it here.
const assert = require('node:assert/strict');
const { ORIGIN, createD1, load } = require('../tests/helpers/leaderboard');

const today = '2026-12-23';
const now = Date.parse(today + 'T12:00:00Z');
const D1_ROW_BYTES = 2_000_000;

/**
 * All ten rankings have the same active population, with nine-digit GitHub ids,
 * different token prices, and a mix of priced and unpriced tokens.
 * @param {import('node:sqlite').DatabaseSync} sqlite
 * @param {number} people
 * @param {string} revision
 */
function seed(sqlite, people, revision) {
  const insert = sqlite.prepare(`INSERT INTO accounts (id, login, login_key, created_at, signed_in_at,
    day_key, yday_key, week_key, month_key, price_rev, day_t, day_c, day_u, yday_t, yday_c, yday_u, week_t, week_c, week_u,
    month_t, month_c, month_u, all_t, all_c, all_u, recent, by_month)
    VALUES (?, ?, ?, ?, ?, ?, '2026-12-22', '2026-12-21', '2026-12', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  sqlite.exec('BEGIN');
  for (let i = 0; i < people; i++) {
    const tokens = 1_000_000 + (i * 7919 % 99001) * 1000;
    const cost = Math.round(tokens * (0.2 + (i % 101) / 100));
    const unpriced = i % 5 ? 0 : tokens / 10;
    const figures = (/** @type {number} */ days) => [tokens * days, cost * days, unpriced * days];
    const summary = (/** @type {number} */ days) => ({
      t: [tokens * days, cost * days, 0, unpriced * days, 0, 0, 0, days],
      c: { codex: [tokens * days, cost * days] }, m: { 'gpt-6.1-sol': [tokens * days, cost * days] }
    });
    const login = 'dev-' + i;
    insert.run(100_000_000 + i, login, login, now, now, today, revision,
      ...figures(1), ...figures(1), ...figures(3), ...figures(23), ...figures(53),
      JSON.stringify({ day: summary(1), yesterday: summary(1), week: summary(3) }),
      JSON.stringify({ '2026-11': summary(30), '2026-12': summary(23) }));
  }
  sqlite.exec('COMMIT');
}

/** @param {number} count @param {() => Promise<unknown>} run */
async function measure(count, run) {
  const times = [];
  for (let i = 0; i < count; i++) {
    const start = performance.now();
    await run();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  const ms = (/** @type {number} */ p) => +times[Math.ceil(p * count) - 1].toFixed(1);
  return count === 1 ? ms(1) : { median: ms(0.5), p95: ms(0.95) };
}

/** @param {number} people */
async function benchmark(people) {
  const [{ rebuildBoards, PART_SIZE }, { default: worker }, { priceRev }] = await Promise.all(
    ['boards.js', 'index.js', 'prices.js'].map(load));
  const db = createD1();
  const env = { LEADERBOARD: db };
  try {
    seed(db.sqlite, people, priceRev());
    const rebuild = () => rebuildBoards(env, now);
    const dailyMs = await measure(1, rebuild);
    const index = db.sqlite.prepare('SELECT count(*) AS pages, max(length(ranks)) AS largestBytes, sum(length(ranks)) AS bytes FROM rank_index').get();
    assert.equal(index.pages, Math.ceil(people / PART_SIZE));
    assert.ok(Number(index.largestBytes) < D1_ROW_BYTES);
    const before = db.written.rows;
    const minuteMs = await measure(5, rebuild);
    const minuteWrites = (db.written.rows - before) / 5;
    db.sqlite.exec("DELETE FROM meta WHERE key='mix_minute'");
    const fiveMinuteMs = await measure(1, rebuild);
    db.sqlite.exec("DELETE FROM meta WHERE key IN ('mix_minute', 'hourly_at')");
    const hourlyMs = await measure(1, rebuild);
    const sizes = db.sqlite.prepare(`SELECT key, sort, length(CAST(data AS BLOB)) AS bytes FROM boards
      WHERE sort IN ('tokens','cost') ORDER BY bytes DESC`).all();
    assert.equal(sizes.length, 10 * Math.ceil(people / PART_SIZE));
    assert.ok(Number(sizes[0].bytes) < D1_ROW_BYTES);
    assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM accounts WHERE trend <> ''").get().n, people);
    const read = async (/** @type {string} */ path) => {
      const response = await worker.fetch(new Request(ORIGIN + path), env, {});
      assert.equal(response.status, 200);
      return response.json();
    };
    const board = async (/** @type {number} */ offset) => {
      const page = await read('/v1/board?period=all&sort=tokens&offset=' + offset);
      assert.equal(page.people, people);
      assert.equal(page.rows.length, 50);
      assert.equal(page.rows[0].rank, offset + 1);
    };
    await board(people - 50);
    if (people > PART_SIZE) await board(PART_SIZE - 49);
    const pageMs = await measure(50, () => board(0));
    // Distinct pages bypass request coalescing. This is one process with synchronous SQLite.
    const burst20Ms = await measure(1, () => Promise.all(Array.from({ length: 20 }, (_, i) =>
      board(i * 50 % (Math.floor(people / 50) * 50)))));
    const nearMs = await measure(10, async () => {
      const page = await read('/v1/board?period=all&near=100000000');
      assert.ok(page.rows.some((/** @type {{ id: number }} */ row) => row.id === 100_000_000));
    });
    const follows = (/** @type {number} */ count) => {
      const ids = Array.from({ length: count }, (_, i) => 100_000_000 + Math.floor(i * people / count));
      return measure(10, async () => {
        const list = await read('/v1/people?ids=' + ids.join(','));
        assert.equal(list.rows.length, count);
      });
    };
    const followsMs = await follows(20);
    const follows200Ms = people >= 200 ? await follows(200) : null;
    // No usage history: isolate the cost of finding one person's ranks on all ten boards.
    const profileMs = await measure(10, async () => {
      const person = await read('/v1/profiles/100000000');
      assert.equal(person.periods.tokens.all.people, people);
    });
    console.log(JSON.stringify({ people, parts: sizes.length, largest: sizes[0], overLimit: sizes.filter(row => Number(row.bytes) > D1_ROW_BYTES).length,
      index, dailyMs, minuteMs, minuteWrites, fiveMinuteMs, hourlyMs, pageMs, burst20Ms, profileMs, nearMs, followsMs, follows200Ms }));
  } finally {
    db.sqlite.close();
  }
}

async function main() {
  const sizes = process.argv.slice(2).map(Number);
  for (const people of sizes.length ? sizes : [10_000, 40_000, 50_000, 100_000]) {
    assert.ok(Number.isSafeInteger(people) && people >= 50);
    await benchmark(people);
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
