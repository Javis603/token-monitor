// Everything a visitor can read without signing in. Rows are built field by field:
// never spread an account row into a response.
import { HttpError } from './http.js';
import { BOARD_FORMAT, PART_SIZE, PERIODS, SORTS, rankSlot, trendColumn } from './boards.js';
import { loadPrices } from './prices.js';
import { parseRows } from './upload.js';
import { OTHER, addDays, addSummaries, allTimeTypes, byTokens, localDay, mergeRows, streaks, summarize, typesOf, weekStart } from './usage.js';

const PAGE = 50;
const MOST_FOLLOWED = 200;
// For long lists, parse each matching part once instead of seeking and
// extracting the same JSON columns for every id (see benchmark-leaderboard).
const INDEXED_FOLLOWS = 20;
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

// People leaving can shorten any part. Count actual places before it, even
// when a page or a neighbourhood straddles a boundary.
const POSITIONS = `SELECT *, coalesce(sum(n) OVER (ORDER BY length(key), key
  ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS start FROM (
    SELECT key, built_at, people AS n, tokens, cost
    FROM boards WHERE sort = ?2 AND key GLOB ?1)`;

// Seek the page by GitHub id. The original rank still identifies the right
// part after a removal. Only search that part if the person's slot shifted.
const LOCATIONS = `wanted AS MATERIALIZED (
    SELECT value AS id, (SELECT json_extract(ranks, '$."' || value || '"[' || CAST(?4 AS INTEGER) || ']')
      FROM rank_index WHERE first_id <= value ORDER BY first_id DESC LIMIT 1) AS rank
    FROM json_each(?3) WHERE (SELECT value FROM meta WHERE key = 'board_format') = ?6
  ), slots AS (
    SELECT id, (rank - 1) % ${PART_SIZE} AS slot,
      ?5 || ':' || (((rank - 1) / ${PART_SIZE}) * ${PART_SIZE}) AS key
    FROM wanted WHERE rank > 0
  ), locations AS MATERIALIZED (
    SELECT id, key, CASE WHEN json_extract(data, '$.ids[' || slot || ']') = id THEN slot
      ELSE (SELECT j.key FROM json_each(data, '$.ids') j WHERE j.value = slots.id) END AS place
    FROM slots JOIN boards USING (key) WHERE sort = ?2
  )`;

function indexedQuery(db, period, sort, ids, select) {
  return db.prepare(`SELECT * FROM (WITH positions AS (${POSITIONS}), ${LOCATIONS} ${select})`)
    .bind(`${period}:*`, sort, JSON.stringify(ids), rankSlot(sort, period), period, BOARD_FORMAT);
}

function boardQuery(db, period, sort, offset, near) {
  const before = near ? NEAR : 0;
  const after = near ? NEAR + 1 : PAGE;
  const target = near ? '(SELECT start + place FROM locations JOIN positions USING (key))' : '?3';
  const select = `SELECT p.*, target, CASE WHEN p.start + p.n > target - ${before} AND p.start < target + ${after} THEN b.data END AS data
    FROM positions AS p JOIN boards AS b ON b.key = p.key AND b.sort = ?2
    CROSS JOIN (SELECT ${target} AS target) ORDER BY p.start`;
  if (near) return indexedQuery(db, period, sort, [near], select);
  return db.prepare(`SELECT * FROM (WITH positions AS (${POSITIONS}) ${select})`)
    .bind(`${period}:*`, sort, offset);
}

function followedParts(db, period, sort, ids) {
  return db.prepare(`SELECT p.start, b.data FROM (${POSITIONS}) AS p
    JOIN boards AS b ON b.key = p.key AND b.sort = ?2
    WHERE EXISTS (SELECT 1 FROM json_each(b.data, '$.ids') WHERE value IN (SELECT value FROM json_each(?3)))
    ORDER BY p.start`).bind(`${period}:*`, sort, JSON.stringify(ids));
}

function peopleQuery(db, period, sort, ids) {
  return indexedQuery(db, period, sort, ids, `SELECT id, start + place + 1 AS rank,
      (SELECT sum(n) FROM positions) AS people,
      json_extract(data, '$.t[' || place || ']', '$.c[' || place || ']', '$.u[' || place || ']', '$.prev[' || place || ']') AS stats
    FROM locations JOIN positions USING (key) JOIN boards USING (key)
    WHERE sort = ?2 AND place IS NOT NULL ORDER BY rank`);
}

const figures = (rank, [t, c, u, prev]) => ({
  rank, tokens: t, cost: dollars(c), unpricedTokens: u, ...(prev ? { move: prev - rank } : {})
});

function selectRows(parts, { first = 0, end = Infinity, followed }) {
  const rows = [];
  for (const { start, data } of parts) {
    if (!data) continue;
    const part = JSON.parse(data);
    const from = Math.max(0, first - start);
    const to = Math.min(part.ids.length, end - start);
    for (let i = from; i < to; i++) {
      if (followed && !followed.has(part.ids[i])) continue;
      rows.push({ id: part.ids[i], ...figures(start + i + 1, [part.t[i], part.c[i], part.u[i], part.prev[i]]) });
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

export async function getBoard(url, db, now) {
  const period = checkPeriod(url.searchParams.get('period') || 'month');
  const sort = checkSort(url.searchParams.get('sort') || 'tokens');
  const offset = Number(url.searchParams.get('offset') || 0);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new HttpError(400, 'invalid_offset');
  const value = url.searchParams.get('near');
  const near = value === null ? null : Number(value);
  if (value !== null && (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(near))) throw new HttpError(400, 'invalid_near');
  const { version, boards: [parts] } = await readRankings(db, [boardQuery(db, period, sort, offset, near)]);
  if (!parts.length) return { period, sort, builtAt: null, version: 0, people: 0, rows: [] };
  const target = parts[0].target;
  const selected = target === null ? [] : selectRows(parts, near ? { first: target - NEAR, end: target + NEAR + 1 }
    : { first: target, end: target + PAGE });
  const rows = await hydrate(db, selected, { period, sort }, now);
  // An upload can put the target in review while its rank is still published.
  if (near && !rows.some(row => row.id === near)) throw new HttpError(404, 'not_ranked');
  return {
    period, sort, builtAt: parts[0].built_at, version, people: sum(parts, 'n'),
    tokens: sum(parts, 'tokens'), cost: dollars(sum(parts, 'cost')), rows
  };
}

// Following is kept on the reader's side, so it asks for a list of GitHub ids: a login can
// change hands. A board already holds the ids.
export async function getPeople(url, db, now) {
  const period = checkPeriod(url.searchParams.get('period') || 'month');
  const sort = checkSort(url.searchParams.get('sort') || 'tokens');
  const wanted = new Set((url.searchParams.get('ids') || '').split(',').map(Number).filter(id => Number.isSafeInteger(id) && id > 0));
  if (wanted.size > MOST_FOLLOWED) throw new HttpError(400, 'too_many_ids');
  const ids = [...wanted];
  const bulk = ids.length > INDEXED_FOLLOWS;
  const query = bulk ? followedParts(db, period, sort, ids) : peopleQuery(db, period, sort, ids);
  // The headline describes the whole ranking, even when this reader has no nearby rank.
  const totals = db.prepare('SELECT sum(people) AS people, sum(tokens) AS tokens, sum(cost) AS cost FROM boards WHERE key GLOB ? AND sort = ?')
    .bind(period + ':*', sort);
  const { builtAt, boards: [results, [all]] } = await readRankings(db, [query, totals]);
  const rows = bulk ? selectRows(results, { followed: wanted })
    : results.map(row => ({ id: row.id, ...figures(row.rank, JSON.parse(row.stats)) }));
  return { period, sort, builtAt, people: all.people ?? 0, tokens: all.tokens ?? 0, cost: dollars(all.cost ?? 0),
    rows: await hydrate(db, rows, { period, sort }, now) };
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

// Resolve only when someone follows the external link. A saved login may now
// belong to a different GitHub account. Never redirect to a URL supplied by an API.
export async function githubProfile(id) {
  const response = await fetch(`https://api.github.com/user/${id}`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'token-monitor-leaderboard' },
    redirect: 'error', signal: AbortSignal.timeout(10_000)
  }).catch(() => null);
  if (response?.status === 404) throw new HttpError(404, 'not_found');
  if (!response?.ok) throw new HttpError(502, 'github_unavailable');
  const user = await response.json().catch(() => null);
  if (user?.id !== id || typeof user.login !== 'string' || !/^[a-z\d][a-z\d_-]{0,49}$/i.test(user.login)) throw new HttpError(502, 'github_unavailable');
  return new Response(null, { status: 302, headers: { location: `https://github.com/${user.login}`, 'cache-control': 'no-store' } });
}

export async function getPerson(target, db, now) {
  // Only shared links start with a login. Never guess between accounts
  // that still have the same saved login, even if one is hidden.
  const id = typeof target === 'number' ? '?' : '(SELECT MIN(id) FROM accounts WHERE login_key = ? HAVING COUNT(*) = 1)';
  const match = `FROM accounts WHERE id = ${id} AND status = 'ok'`;
  // Resolve both reads in the same snapshot, including the login lookup.
  const [{ results: [account] }, usage] = await db.batch([`${PERSON}, trend, all_time, created_at ${match}`,
    `source, month, data FROM usage WHERE account_id = (SELECT id ${match})`]
    .map(query => db.prepare(`SELECT ${query}`).bind(target)));
  if (!account || account.by_month === '{}') throw new HttpError(404, 'not_found');
  const { boards } = await readRankings(db, SORTS.flatMap(sort => PERIODS.map(period =>
    peopleQuery(db, period, sort, [account.id]))));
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
  const periods = bySort(sort => PERIODS.flatMap(period => {
    const [row] = boards[rankSlot(sort, period)];
    return row ? [[period, { ...figures(row.rank, JSON.parse(row.stats)), people: row.people }]] : [];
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
