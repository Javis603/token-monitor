// Everything a visitor can read without signing in. Rows are built field by field:
// never spread an account row into a response.
import { HttpError } from './http.js';
import { PERIODS, SORTS, trendColumn } from './boards.js';
import { loadPrices } from './prices.js';
import { parseRows } from './upload.js';
import { OTHER, addDays, addSummaries, allTimeTypes, byTokens, localDay, mergeRows, streaks, summarize, typesOf, weekStart } from './usage.js';

const PAGE = 50;
const MOST_FOLLOWED = 200;
const NEAR = 3;
const LIVE_MS = 30 * 60_000;
const HEATMAP_DAYS = 370;
const USD = 1e6;
const dollars = (micro) => Math.round(micro / USD * 100) / 100;
const PERSON = 'id, login, name, status, utc_offset, by_month, recent, show_live, live_at, live_tool, day_key, week_key';

async function readBoard(db, key, sort) {
  const row = await db.prepare('SELECT built_at, data FROM boards WHERE key = ? AND sort = ?').bind(key, sort).first();
  return row && { builtAt: row.built_at, ...JSON.parse(row.data) };
}

function checkPeriod(value) {
  if (PERIODS.includes(value)) return value;
  throw new HttpError(400, 'invalid_period');
}

function checkSort(value) {
  if (SORTS.includes(value)) return value;
  throw new HttpError(400, 'invalid_sort');
}


function identity(account, now) {
  const live = Boolean(account.show_live) && now - account.live_at < LIVE_MS;
  return { id: account.id, login: account.login, name: account.name, ...(live ? { live: account.live_tool } : {}) };
}

function summaryFor(account, period, now) {
  const byMonth = JSON.parse(account.by_month);
  if (period === 'all') return addSummaries(Object.values(byMonth));
  if (period === 'day' || period === 'week') return JSON.parse(account.recent)[period];
  return byMonth[localDay(now, account.utc_offset).slice(0, 7)];
}

const figures = (board, index) => ({
  rank: index + 1, tokens: board.t[index], cost: dollars(board.c[index]), unpricedTokens: board.u[index],
  ...(board.prev[index] ? { move: board.prev[index] - index - 1 } : {})
});

// positions: where on the board the wanted people are, best first.
async function hydrate(db, board, positions, { period, sort }, now) {
  if (!positions.length) return [];
  const ids = positions.map(position => board.ids[position]);
  const { results } = await db.prepare(`SELECT ${PERSON}, trend FROM accounts WHERE status = 'ok' AND id IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(ids)).all();
  const people = new Map(results.map(row => [row.id, row]));
  return positions.flatMap((position) => {
    const account = people.get(board.ids[position]);
    if (!account) return [];
    const mix = summaryFor(account, period, now) || summarize([]);
    return [{
      ...identity(account, now), ...figures(board, position),
      tools: byTokens(mix.c).slice(0, 4).map(([name, [tokens]]) => ({ name, tokens })),
      model: byTokens(mix.m)[0]?.[0] || OTHER,
      ...(PERIODS.indexOf(period) >= 2 ? { trend: trendOf(account.trend, sort, period, position + 1, now).slice(-14).map(([, rank]) => rank) } : {})
    }];
  });
}

// How each day ended, then the rank right now, so a line starts the day after joining.
// The oldest entry may be cut short.
function trendOf(text, sort, period, rank, now) {
  const column = trendColumn(sort, period);
  const ended = text.split(';').map(entry => entry.split(','))
    .filter(entry => entry[0].length === 10 && Number(entry[column]) > 0)
    .map(entry => [entry[0], Number(entry[column])]);
  return rank ? [...ended, [localDay(now, 0), rank]] : ended;
}

// A tool or model can cost less than a cent in a day, and still has a place in its chart.
const fine = (micro) => Math.round(micro / USD * 1e4) / 1e4;

const list = (rows) => byTokens(rows).map(([name, [tokens, cost]]) => ({ name, tokens, cost: dollars(cost) }));
// [input, output, cache read, cache write, unclassified]
const summaryTypes = (t) => [...typesOf([t[0], t[2], t[4], t[5], t[6]]), t[6]];
// What a summary holds, with the tokens by type.
function usageOf({ t, c, m }, [input, output, cacheRead, cacheWrite, unclassified] = summaryTypes(t)) {
  return {
    totals: { tokens: t[0], cost: dollars(t[1]), unpricedTokens: t[3], input, output, cacheRead, cacheWrite, unclassified, messages: t[7] },
    tools: list(c), models: list(m)
  };
}

const BY_LOGIN = "FROM accounts WHERE login_key = ? AND status = 'ok' ORDER BY signed_in_at DESC LIMIT 1";

export async function getBoard(url, db, now) {
  const period = checkPeriod(url.searchParams.get('period') || 'month');
  const sort = checkSort(url.searchParams.get('sort') || 'tokens');
  const board = await readBoard(db, period, sort);
  if (!board) return { period, sort, builtAt: null, people: 0, rows: [] };
  let from = Number(url.searchParams.get('offset') || 0);
  if (!Number.isInteger(from) || from < 0) throw new HttpError(400, 'invalid_offset');
  let to = from + PAGE;
  const near = url.searchParams.get('near');
  if (near) {
    const account = await db.prepare(`SELECT id ${BY_LOGIN}`).bind(near.toLowerCase()).first();
    const index = account ? board.ids.indexOf(account.id) : -1;
    if (index < 0) throw new HttpError(404, 'not_ranked');
    [from, to] = [Math.max(0, index - NEAR), index + NEAR + 1];
  }
  const sum = (column) => column.reduce((total, value) => total + value, 0);
  return {
    period, sort, builtAt: board.builtAt, people: board.ids.length,
    tokens: sum(board.t), cost: dollars(sum(board.c)),
    rows: await hydrate(db, board, board.ids.slice(from, to).map((_, index) => from + index), { period, sort }, now)
  };
}

// Following is kept on the reader's side, so it asks for a list of names.
export async function getPeople(url, db, now) {
  const period = checkPeriod(url.searchParams.get('period') || 'month');
  const sort = checkSort(url.searchParams.get('sort') || 'tokens');
  const logins = [...new Set((url.searchParams.get('logins') || '').toLowerCase().split(',').filter(Boolean))].slice(0, MOST_FOLLOWED);
  const board = await readBoard(db, period, sort);
  if (!board || !logins.length) return { period, sort, rows: [] };
  const { results } = await db.prepare(`SELECT id FROM accounts WHERE status = 'ok' AND login_key IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(logins)).all();
  const wanted = new Set(results.map(row => row.id));
  const pick = board.ids.flatMap((id, index) => wanted.has(id) ? [index] : []);
  return { period, sort, rows: await hydrate(db, board, pick, { period, sort }, now) };
}

export async function search(url, db) {
  const query = (url.searchParams.get('q') || '').trim().toLowerCase().slice(0, 40);
  if (!query) return { rows: [] };
  // A range on the indexed key: LIKE with a bound value would scan the table.
  const end = `${query}\u{10ffff}`;
  const { results } = await db.prepare(`SELECT id, login, name FROM accounts WHERE status = 'ok' AND all_t > 0
    AND (login_key >= ?1 AND login_key < ?2 OR name_key >= ?1 AND name_key < ?2) LIMIT 20`).bind(query, end).all();
  return { rows: results.map(({ id, login, name }) => ({ id, login, name })) };
}

export async function getMix(url, db, kind) {
  const period = checkPeriod(url.searchParams.get('period') || 'month');
  const row = await db.prepare('SELECT built_at, data FROM boards WHERE key = ? AND sort = ?').bind(period, kind).first();
  return { period, builtAt: row?.built_at ?? null,
    rows: row ? JSON.parse(row.data).map(item => ({ ...item, cost: dollars(item.cost) })) : [] };
}

export async function getPerson(login, db, now) {
  // Together, so usage that is held back meanwhile does not show.
  const [{ results: [account] }, usage] = await db.batch([`${PERSON}, trend, all_time, created_at ${BY_LOGIN}`,
    `source, month, data FROM usage WHERE account_id = (SELECT id ${BY_LOGIN})`]
    .map(query => db.prepare(`SELECT ${query}`).bind(login.toLowerCase())));
  if (!account || account.by_month === '{}') throw new HttpError(404, 'not_found');
  const boards = await db.batch(SORTS.flatMap(sort => PERIODS.map(period =>
    db.prepare('SELECT data FROM boards WHERE key = ? AND sort = ?').bind(period, sort))));
  await loadPrices(db);
  const today = localDay(now, account.utc_offset);
  const rows = parseRows(usage.results);
  const merged = mergeRows(rows);
  // Some days hold messages and no tokens. They count for a period, but are not days of use.
  const recorded = [...merged].map(([date, day]) => [date, summarize([day])]);
  const days = recorded.filter(([, { t }]) => t[0] > 0);
  const all = summaryFor(account, 'all', now);
  const peak = days.reduce((best, [date, { t: [value] }]) => value > best.tokens ? { date, tokens: value } : best, { date: null, tokens: 0 });
  const bySort = (list) => Object.fromEntries(SORTS.map(sort => [sort, Object.fromEntries(list(sort))]));
  const periods = bySort(sort => PERIODS.flatMap((period, index) => {
    const row = boards[SORTS.indexOf(sort) * PERIODS.length + index].results[0];
    const board = row && JSON.parse(row.data);
    const position = board ? board.ids.indexOf(account.id) : -1;
    return position < 0 ? [] : [[period, { ...figures(board, position), people: board.ids.length }]];
  }));
  const since = addDays(today, -HEATMAP_DAYS);
  const short = (rows) => byTokens(rows).map(([name, [tokens, cost]]) => [name, tokens, fine(cost)]);
  const monday = weekStart(today);
  const inPeriod = { day: date => date === today, week: date => date >= monday && date < addDays(monday, 7), month: date => date.slice(0, 7) === today.slice(0, 7) };
  return {
    ...identity(account, now), today, joined: localDay(account.created_at, account.utc_offset).slice(0, 7), periods,
    ...usageOf(all, allTimeTypes(all, rows, JSON.parse(account.all_time))),
    // From the days themselves, so they agree with the calendar also when midnight passes or a device is taken out.
    mixes: Object.fromEntries(Object.entries(inPeriod).flatMap(([period, holds]) => {
      const held = recorded.filter(([date]) => holds(date)).map(([, day]) => day);
      return held.some(({ t }) => t[0] > 0) ? [[period, usageOf(addSummaries(held))]] : [];
    })),
    activeDays: days.length, streak: streaks(days.map(([date]) => date), today), peak,
    // [date, tokens, cost, messages, tools, models, types], with tools and models as [name, tokens, cost]
    days: days.filter(([date]) => date > since).map(([date, { t, c, m }]) => [date, t[0], fine(t[1]), t[7], short(c), short(m), summaryTypes(t)]),
    trend: bySort(sort => ['month', 'all'].map(period => [period, trendOf(account.trend, sort, period, periods[sort][period]?.rank, now)]))
  };
}
