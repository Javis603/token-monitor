// Everything a visitor can read without signing in. Rows are built field by field:
// never spread an account row into a response.
import githubProfileUrl from '../../src/shared/githubProfileUrl.js';
import { HttpError } from './http.js';
import { BOARD_FORMAT, MONTH_MIX, PAGE, PART_SIZE, PERIODS, RANKINGS, REPLAY_DAYS, SORTS, TREND_PERIODS, periodStart, rankSlot, trendColumn } from './boards.js';
import { priceQuery } from './prices.js';
import { parseRows } from './upload.js';
import { addDays, addSummaries, allTimeTypes, boardHighlights, byTokens, localDay, mergeRows, streaks, summarize, typesOf, weekStart } from './usage.js';

const MOST_FOLLOWED = 200;
// For long lists, parse each matching part once instead of seeking and
// extracting the same JSON columns for every id (see benchmark-leaderboard).
const INDEXED_FOLLOWS = 20;
const NEAR = 3;
const LIVE_MS = 30 * 60_000;
const HEATMAP_DAYS = 370;
const USD = 1e6;
const dollars = (micro) => Math.round(micro / USD * 100) / 100;
const PERSON = 'accounts.id, login, name, show_live, live_at, live_tool';

// Check the format in the same D1 snapshot as the ranks. Only the scheduled
// job rebuilds them, so a burst of readers cannot start concurrent scans.
function publicationQuery(db) {
  return db.prepare(`SELECT (SELECT value FROM meta WHERE key = 'board_format') AS format,
    (SELECT value FROM meta WHERE key = 'board_version') AS version, built_at
    FROM boards WHERE sort IN ('tokens', 'cost') LIMIT 1`);
}

function checkPublication(publication) {
  if (publication && publication.format !== BOARD_FORMAT) {
    throw new HttpError(503, 'rebuilding', { retryAfter: 60 });
  }
}

async function readRankings(db, statements) {
  const [{ results: [publication] }, ...answers] = await db.batch([publicationQuery(db), ...statements]);
  checkPublication(publication);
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

function indexedQuery(db, period, sort, ids, select, ...args) {
  return db.prepare(`SELECT * FROM (WITH positions AS (${POSITIONS}), ${LOCATIONS} ${select})`)
    .bind(`${period}:*`, sort, JSON.stringify(ids), rankSlot(sort, period), period, BOARD_FORMAT, ...args);
}

// Only visit slots in the requested page and/or the seven neighbouring
// places. Walking all 1,000 ids with json_each(data) bills the whole part.
const slots = length => JSON.stringify(Array.from({ length }, (_, i) => i));
const PAGE_SLOTS = { [PAGE]: slots(PAGE), [2 * PAGE]: slots(2 * PAGE) };
const NEAR_SLOTS = slots(2 * NEAR + 1);
const slotPath = name => `'$.${name}[' || (r.first + j.value - r.start) || ']'`;
const RANK_FIELDS = ['t', 'c', 'u', 'prev'].map(slotPath).join(', ');

function boardQuery(db, period, sort, offset, id, limit, now) {
  const first = id ? '?7' : '?3';
  const target = id ? '(SELECT start + place FROM locations JOIN positions USING (key))' : 'NULL';
  const { fields, params } = accountFields(period, now, id ? '?8' : '?4');
  // Keep each account in a separate D1 row since a page of older summaries
  // can exceed D1's single-row limit. A left join also keeps the headline
  // when the requested page is empty.
  const sql = `, headline AS MATERIALIZED (
      SELECT max(built_at) AS built_at, sum(n) AS people, sum(tokens) AS tokens, sum(cost) AS cost, ${target} AS target
      FROM positions
    ), ranges AS (
      SELECT p.key, p.start, p.n, CAST(${first} AS INTEGER) AS first, '${PAGE_SLOTS[limit]}' AS slots
      FROM positions p
      WHERE p.start + p.n > ${first} AND p.start < ${first} + ${limit}
      UNION ALL
      SELECT p.key, p.start, p.n, target - ${NEAR}, '${NEAR_SLOTS}'
      FROM positions p, headline
      WHERE p.start + p.n > target - ${NEAR} AND p.start <= target + ${NEAR}
    )
    SELECT headline.*, r.first + j.value AS pos, json_extract(b.data, ${RANK_FIELDS}) AS stats, ${fields}
    FROM headline
    LEFT JOIN ranges r ON 1
    LEFT JOIN boards b ON b.key = r.key AND b.sort = ?2
    LEFT JOIN json_each(r.slots) j ON r.first + j.value BETWEEN r.start AND r.start + r.n - 1
    LEFT JOIN accounts ON accounts.id = json_extract(b.data, ${slotPath('ids')}) AND status = 'ok'`;
  return id ? indexedQuery(db, period, sort, [id], sql, offset, ...params)
    : db.prepare(`SELECT * FROM (WITH positions AS (${POSITIONS}) ${sql})`).bind(`${period}:*`, sort, offset, ...params);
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

function followedRows(parts, followed) {
  const rows = [];
  for (const { start, data } of parts) {
    const part = JSON.parse(data);
    for (let i = 0; i < part.ids.length; i++) {
      const id = part.ids[i];
      if (followed.has(id)) rows.push({ id, ...figures(start + i + 1, [part.t[i], part.c[i], part.u[i], part.prev[i]]) });
    }
  }
  return rows;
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

// Older accounts get the compact list fields on their next update.
const boardSummary = {
  day: "coalesce(json_extract(recent, '$.board.day'), json_extract(recent, '$.day')) AS mix",
  yesterday: `CASE WHEN yday_key = date(?2 + utc_offset * 60 - 86400, 'unixepoch') THEN json_extract(recent, '$.board.yesterday')
    ELSE coalesce(json_extract(recent, '$.board.day'), json_extract(recent, '$.day')) END AS mix`,
  week: "coalesce(json_extract(recent, '$.board.week'), json_extract(recent, '$.week')) AS mix, trend",
  month: `coalesce(json_extract(recent, strftime('$.board."%Y-%m"', ?2 + utc_offset * 60, 'unixepoch')), ${MONTH_MIX}) AS mix, trend`,
  all: "coalesce(json_extract(recent, '$.board.all'), json_extract(recent, '$.all'), by_month) AS mix, trend"
};

function accountFields(period, now, clock = '?2') {
  const fields = `${PERSON}, utc_offset, ${boardSummary[period].replaceAll('?2', clock)}`;
  return { fields, params: fields.includes(clock) ? [Math.floor(now / 1000)] : [] };
}

function accountsQuery(db, ids, period, now, replay = false) {
  const { fields, params } = replay ? { fields: PERSON + ', trend, replay_snapshots', params: [] } : accountFields(period, now);
  return db.prepare(`SELECT ${fields} FROM accounts
    WHERE status = 'ok' AND id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(ids), ...params);
}

function publicRow(account, row, period, column, now) {
  const summary = JSON.parse(account.mix);
  const { tools, model } = summary?.tools ? summary : boardHighlights(
    period === 'all' && !summary.c ? addSummaries(Object.values(summary)) : summary || summarize([]));
  return {
    ...identity(account, now), ...row, tools, model,
    ...(column ? { trend: trendOf(account.trend, column, row.rank, periodStart(period, localDay(now, account.utc_offset))) } : {})
  };
}

// List sparklines only need the last 14 ranks. Profiles keep the dated series.
// Start at the newest end so a short line doesn't split the entire history.
function trendOf(text, column, rank, since, today, limit = today ? Infinity : 14) {
  const points = [];
  if (rank) points.push(today ? [today, rank] : rank);
  for (let end = text.length; end > 0 && points.length < limit;) {
    const separator = text.lastIndexOf(';', end - 1);
    const entry = text.slice(separator + 1, end);
    // Read just the requested rank after the YYYY-MM-DD field.
    if (entry.indexOf(',') === 10) {
      if (entry.slice(0, 10) < since) break;
      let start = 11;
      for (let i = 1; start && i < column; i++) start = entry.indexOf(',', start) + 1;
      const next = entry.indexOf(',', start);
      const value = start && Number(entry.slice(start, next < 0 ? undefined : next));
      if (value > 0) points.push(today ? [entry.slice(0, 10), value] : value);
    }
    end = separator;
  }
  return points.reverse();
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

const BY_ID = "FROM accounts WHERE id = ? AND status = 'ok'";

export async function getBoard(url, db, now) {
  const period = checkPeriod(url.searchParams.get('period') || 'month');
  const sort = checkSort(url.searchParams.get('sort') || 'tokens');
  const offset = Number(url.searchParams.get('offset') || 0);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new HttpError(400, 'invalid_offset');
  const near = url.searchParams.has('near');
  const value = url.searchParams.get(near ? 'near' : 'around');
  const id = value === null ? null : Number(value);
  if (value !== null && (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(id))) throw new HttpError(400, 'invalid_near');
  // A viewport can span two adjacent blocks. Keep the public default at 50
  // and never interpolate an untrusted limit into the query.
  const limit = !near && url.searchParams.get('limit') === String(2 * PAGE) ? 2 * PAGE : PAGE;
  const queries = [boardQuery(db, period, sort, near ? null : offset, id, limit, now)];
  const tools = url.searchParams.get('tools') === '1';
  if (tools) queries.push(mixQuery(db, period, 'tools'));
  const { version, boards } = await readRankings(db, queries);
  const mix = tools ? mixResult(period, boards.pop()[0]) : undefined;
  const [places] = boards;
  const { built_at: builtAt, people, target, tokens, cost } = places[0];
  if (builtAt === null) return { period, sort, builtAt: null, version: 0, people: 0, rows: [] };
  const publication = { builtAt, version, people };
  const column = trendColumn(sort, period);
  // Page and pin can overlap or span parts. Fill their bounded slots by
  // rank so D1 needn't materialize, deduplicate and sort the joined rows.
  const page = [];
  const neighbours = [];
  for (const account of places) {
    if (account.id === null) continue;
    const { pos, stats } = account;
    const inPage = !near && pos >= offset && pos < offset + limit;
    if (inPage && page[pos - offset]) continue;
    const row = publicRow(account, figures(pos + 1, JSON.parse(stats)), period, column, now);
    if (inPage) page[pos - offset] = row;
    if (target !== null && Math.abs(pos - target) <= NEAR) neighbours[pos - target + NEAR] = row;
  }
  const nearby = neighbours.filter(Boolean);
  const rows = near ? nearby : page.filter(Boolean);
  if (near && !rows.some(row => row.id === id)) {
    // A visibility change can hide a published rank. Only certify absence in the snapshot itself.
    throw new HttpError(404, 'not_ranked', target === null ? publication : {});
  }
  const around = !near && id && (target === null || nearby.some(row => row.id === id)) && { id, version, rows: nearby };
  return {
    period, sort, ...publication, ...(limit > PAGE && { limit }), ...(around && { around }), ...(mix && { toolMix: mix, servedAt: Date.now() }),
    tokens, cost: dollars(cost), rows
  };
}

// Following is kept on the reader's side, so it asks for a list of GitHub ids: a login can
// change hands. A board already holds the ids.
export async function getPeople(url, db, now) {
  const period = checkPeriod(url.searchParams.get('period') || 'month');
  const sort = checkSort(url.searchParams.get('sort') || 'tokens');
  const wanted = new Set((url.searchParams.get('ids') || '').split(',').map(Number).filter(id => Number.isSafeInteger(id) && id > 0));
  const replay = url.searchParams.get('replay') === '1';
  const column = trendColumn(sort, period);
  if (replay && !column) throw new HttpError(400, 'invalid_period');
  if (wanted.size > (replay ? PAGE : MOST_FOLLOWED)) throw new HttpError(400, 'too_many_ids');
  const ids = [...wanted];
  // Replay is bounded to one page. Look up those ranks without scanning unrelated boards.
  const bulk = !replay && ids.length > INDEXED_FOLLOWS;
  const query = bulk ? followedParts(db, period, sort, ids) : peopleQuery(db, period, sort, ids);
  // The headline describes the whole ranking, even when this reader has no nearby rank.
  const totals = db.prepare('SELECT sum(people) AS people, sum(tokens) AS tokens, sum(cost) AS cost FROM boards WHERE key GLOB ? AND sort = ?')
    .bind(period + ':*', sort);
  const { builtAt, version, boards: [results, [all], people] } = await readRankings(db, [
    query, totals, accountsQuery(db, ids, period, now, replay)
  ]);
  const ranked = bulk ? followedRows(results, wanted)
    : results.map(row => ({ id: row.id, ...figures(row.rank, JSON.parse(row.stats)) }));
  const byId = new Map(people.map(account => [account.id, account]));
  const day = replay ? localDay(builtAt, 0) : '';
  const start = replay ? addDays(day, 1 - REPLAY_DAYS) : '';
  const rows = ranked.filter(row => byId.has(row.id)).map(row => {
    const account = byId.get(row.id);
    if (!replay) return publicRow(account, row, period, column, now);
    const totals = new Map(JSON.parse(account.replay_snapshots).map(([date, monthT, monthC, allT, allC, weekT, weekC]) => {
      const [t, c] = { week: [weekT, weekC], month: [monthT, monthC], all: [allT, allC] }[period];
      // Older closes have no amounts for the week.
      return [date, t === undefined ? [null, null] : [t, dollars(c)]];
    }));
    totals.set(day, [row.tokens, row.cost]);
    const history = trendOf(account.trend, column, row.rank, periodStart(period, day), day, REPLAY_DAYS)
      .filter(([date]) => date >= start)
      .map(([date, rank]) => [date, rank, ...(totals.get(date) ?? [null, null])]);
    return { ...identity(account, now), history };
  });
  return { period, sort, builtAt, version, people: all.people ?? 0, tokens: all.tokens ?? 0, cost: dollars(all.cost ?? 0), rows };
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

function mixQuery(db, period, kind) {
  return db.prepare('SELECT built_at, data FROM boards WHERE key = ? AND sort = ?').bind(period, kind);
}

export async function getMix(url, db, kind) {
  const period = checkPeriod(url.searchParams.get('period') || 'month');
  return mixResult(period, await mixQuery(db, period, kind).first());
}

function mixResult(period, row) {
  return { period, builtAt: row?.built_at ?? null,
    rows: row ? JSON.parse(row.data).map(item => ({ ...item, cost: dollars(item.cost) })) : [] };
}

// Released Apps still open /github/:id. Only redirect for a public profile,
// and look up its saved login again on each visit in case it changes.
export async function githubProfile(id, db) {
  const account = await db.prepare(`SELECT login ${BY_ID} AND by_month <> '{}'`).bind(id).first();
  const location = githubProfileUrl(account?.login);
  if (!location) throw new HttpError(404, 'not_found');
  return new Response(null, { status: 302, headers: { location, 'cache-control': 'no-store' } });
}

export async function getPerson(id, db, now) {
  // One snapshot for the public account, its usage, all ranks and prices.
  // Absence still takes precedence over a pending ranking rebuild.
  const prices = priceQuery(db);
  const [{ results: [account] }, usage, { results: [publication] }, { results: [catalogue] }, ...boards] = await db.batch([
    db.prepare(`SELECT ${PERSON}, utc_offset, by_month, trend, all_time, created_at ${BY_ID}`).bind(id),
    db.prepare(`SELECT source, month, data FROM usage WHERE account_id = (SELECT id ${BY_ID})`).bind(id),
    publicationQuery(db), prices.statement,
    ...RANKINGS.map(([sort, period]) => peopleQuery(db, period, sort, [id]))
  ]);
  if (!account || account.by_month === '{}') throw new HttpError(404, 'not_found');
  checkPublication(publication);
  prices.apply(catalogue);
  const today = localDay(now, account.utc_offset);
  const rows = parseRows(usage.results);
  const merged = mergeRows(rows);
  // Some days hold messages and no tokens. They count for a period, but are not days of use.
  const resolved = new Map();
  const recorded = [...merged].map(([date, day]) => [date, summarize([day], resolved)]);
  const days = recorded.filter(([, { t }]) => t[0] > 0);
  const all = addSummaries(Object.values(JSON.parse(account.by_month)));
  const peak = days.reduce((best, [date, { t: [value] }]) => value > best.tokens ? { date, tokens: value } : best, { date: null, tokens: 0 });
  const bySort = (list) => Object.fromEntries(SORTS.map(sort => [sort, Object.fromEntries(list(sort))]));
  const periods = bySort(sort => PERIODS.flatMap(period => {
    const [row] = boards[rankSlot(sort, period)].results;
    return row ? [[period, { ...figures(row.rank, JSON.parse(row.stats)), people: row.people }]] : [];
  }));
  const since = addDays(today, -HEATMAP_DAYS);
  const short = (rows) => byTokens(rows).map(([name, [tokens, cost]]) => [name, tokens, fine(cost)]);
  const monday = weekStart(today);
  const lastDay = addDays(today, -1);
  const inPeriod = { day: date => date === today, yesterday: date => date === lastDay, week: date => date >= monday && date < addDays(monday, 7), month: date => date.slice(0, 7) === today.slice(0, 7) };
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
    trend: bySort(sort => TREND_PERIODS.map(period => [period,
      trendOf(account.trend, trendColumn(sort, period), periods[sort][period]?.rank, periodStart(period, today), localDay(now, 0))]))
  };
}
