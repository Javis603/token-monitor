// Everything a visitor can read without signing in. Rows are built field by field:
// never spread an account row into a response.
import { HttpError } from './http.js';
import { BOARD_FORMAT, PERIODS, SORTS, trendColumn } from './boards.js';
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

// Check the format in the same D1 snapshot as the ranks. Only the scheduled
// job rebuilds them, so a burst of readers cannot start concurrent scans.
async function readRankings(db, statements) {
  const [{ results: [publication] }, ...answers] = await db.batch([
    db.prepare(`SELECT (SELECT value FROM meta WHERE key = 'board_format') AS format,
      (SELECT value FROM meta WHERE key = 'board_version') AS version, built_at
      FROM boards WHERE sort IN ('tokens', 'cost') LIMIT 1`),
    ...statements
  ]);
  if (publication && publication.format !== BOARD_FORMAT) {
    throw new HttpError(503, 'rebuilding', { retryAfter: 60 });
  }
  return { builtAt: publication?.built_at ?? null, version: Number(publication?.version ?? 0), boards: answers.map(answer => answer.results) };
}

// A removal shortens just its own part. Count the places actually left in earlier
// parts, including for pages and neighbourhoods that now straddle a boundary.
// Read the totals and matching parts in one snapshot, even across a rebuild.
function boardQuery(db, period, sort, { offset = 0, near, ids }) {
  const parts = `SELECT key, built_at, people AS n, tokens, cost
    FROM boards WHERE sort = ?2 AND key GLOB ?1`;
  const starts = `SELECT *, coalesce(sum(n) OVER (ORDER BY length(key), key
    ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS start FROM (${parts})`;
  const match = ids
    ? "EXISTS (SELECT 1 FROM json_each(b.data, '$.ids') WHERE value IN (SELECT value FROM json_each(?3)))"
    : 'p.start < target + ?4 AND p.start + p.n > target - ?5';
  const target = near
    ? `(SELECT start + j.key FROM positions JOIN boards AS r USING (key), json_each(r.data, '$.ids') AS j
        WHERE r.sort = ?2 AND j.value = ?3 LIMIT 1)`
    : '?3';
  const bounds = ids ? '' : `CROSS JOIN (SELECT ${target} AS target)`;
  const query = db.prepare(`SELECT * FROM (
    WITH positions AS (${starts})
    SELECT p.*, ${ids ? '' : 'target,'} CASE WHEN ${match} THEN b.data END AS data
    FROM positions AS p JOIN boards AS b ON b.key = p.key AND b.sort = ?2 ${bounds}
    ORDER BY p.start)`);
  const args = [`${period}:*`, sort];
  return ids ? query.bind(...args, JSON.stringify(ids))
    : query.bind(...args, near ?? offset, near ? NEAR + 1 : PAGE, near ? NEAR : 0);
}

function selectRows(parts, { near, ids } = {}) {
  const target = parts[0]?.target;
  const first = near ? target - NEAR : target;
  const end = near ? target + NEAR + 1 : target + PAGE;
  const rows = [];
  for (const { start, data } of parts) {
    if (!data) continue;
    const part = JSON.parse(data);
    const from = ids ? 0 : Math.max(0, first - start);
    const to = ids ? part.ids.length : Math.min(part.ids.length, end - start);
    for (let i = from; i < to; i++) {
      const id = part.ids[i];
      if (ids && !ids.has(id)) continue;
      const rank = start + i + 1;
      rows.push({ id, rank, tokens: part.t[i], cost: dollars(part.c[i]), unpricedTokens: part.u[i],
        ...(part.prev[i] ? { move: part.prev[i] - rank } : {}) });
    }
  }
  return rows;
}

const sum = (parts, key) => parts.reduce((total, part) => total + part[key], 0);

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

async function hydrate(db, rows, { period, sort }, now) {
  if (!rows.length) return [];
  const ids = rows.map(row => row.id);
  const { results } = await db.prepare(`SELECT ${PERSON}, trend FROM accounts WHERE status = 'ok' AND id IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(ids)).all();
  const people = new Map(results.map(row => [row.id, row]));
  return rows.flatMap((row) => {
    const account = people.get(row.id);
    if (!account) return [];
    const mix = summaryFor(account, period, now) || summarize([]);
    return [{
      ...identity(account, now), ...row,
      tools: byTokens(mix.c).slice(0, 4).map(([name, [tokens]]) => ({ name, tokens })),
      model: byTokens(mix.m)[0]?.[0] || OTHER,
      ...(PERIODS.indexOf(period) >= 2 ? { trend: trendOf(account.trend, sort, period, row.rank, now).slice(-14).map(([, rank]) => rank) } : {})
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
  const offset = Number(url.searchParams.get('offset') || 0);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new HttpError(400, 'invalid_offset');
  const login = url.searchParams.get('near');
  const account = login && await db.prepare(`SELECT id ${BY_LOGIN}`).bind(login.toLowerCase()).first();
  const near = account?.id;
  const { version, boards: [parts] } = await readRankings(db, [boardQuery(db, period, sort, { offset, near })]);
  if (!parts.length) return { period, sort, builtAt: null, version: 0, people: 0, rows: [] };
  if (login && (!near || parts[0].target === null)) throw new HttpError(404, 'not_ranked');
  const rows = selectRows(parts, { near });
  return {
    period, sort, builtAt: parts[0].built_at, version, people: sum(parts, 'n'),
    tokens: sum(parts, 'tokens'), cost: dollars(sum(parts, 'cost')),
    rows: await hydrate(db, rows, { period, sort }, now)
  };
}

// Following is kept on the reader's side, so it asks for a list of GitHub ids: a login can
// change hands. A board already holds the ids.
export async function getPeople(url, db, now) {
  const period = checkPeriod(url.searchParams.get('period') || 'month');
  const sort = checkSort(url.searchParams.get('sort') || 'tokens');
  const wanted = new Set((url.searchParams.get('ids') || '').split(',').slice(0, MOST_FOLLOWED).map(Number));
  const { builtAt, boards: [results] } = await readRankings(db, [boardQuery(db, period, sort, { ids: [...wanted] })]);
  const rows = selectRows(results, { ids: wanted });
  return { period, sort, builtAt, rows: await hydrate(db, rows, { period, sort }, now) };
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
  const { boards } = await readRankings(db, SORTS.flatMap(sort => PERIODS.map(period =>
    boardQuery(db, period, sort, { near: account.id }))));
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
    const parts = boards[SORTS.indexOf(sort) * PERIODS.length + index];
    const row = selectRows(parts, { near: account.id }).find(entry => entry.id === account.id);
    if (!row) return [];
    const { id, ...place } = row;
    return [[period, { ...place, people: sum(parts, 'n') }]];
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
