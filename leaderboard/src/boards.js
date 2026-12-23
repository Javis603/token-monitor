// The rebuild job: one scan of the accounts table becomes ready-made boards, so
// a page view reads a board row and the 50 people on it instead of ranking anyone.
import { DEFAULT_INTERVAL, accountFigures, parseRows, putMeta, updateAccount } from './upload.js';
import { PRICE_REV } from './prices.js';
import { addDays, addSummaries, localDay, mergeRows, weekStart } from './usage.js';

// Cache tag on every public answer.
export const PUBLIC_TAG = 'public';
export const PERIODS = ['day', 'week', 'month', 'all'];
export const SORTS = ['tokens', 'cost', 'output'];
const SCAN_PAGE = 5000;
const MIX_PAGE = 500;
const REPRICE_PER_RUN = 20;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
// The last time zone ends its month 12 hours after UTC; allow 48 more for late uploads.
const MONTH_CLOSE_MS = 60 * HOUR_MS;
const TREND_CHARS = 5000;
// A run may start a little early or late.
const REBUILD_MS = 5 * 60_000 - 30_000;
const ROWS_PER_UPLOAD = 3;
const INTERVALS = [DEFAULT_INTERVAL, 1800, 3600, 7200];

// Figures of a period, or zeros when the account's last upload belongs to an earlier one.
function figuresFor(row, period, now) {
  if (period !== 'all') {
    const today = localDay(now, row.utc_offset);
    const current = { day: today, week: weekStart(today), month: today.slice(0, 7) }[period];
    if (row[`${period}_key`] !== current) return [0, 0, 0, 0];
  }
  return ['t', 'c', 'o', 'u'].map(suffix => row[`${period}_${suffix}`]);
}

const VALUE = { tokens: 0, cost: 1, output: 2 };

// entries: [{ id, prev, figures }]. Columns are parallel arrays to keep the row small.
function buildBoard(entries, sort) {
  const index = VALUE[sort];
  const ranked = entries.filter(entry => entry.figures[index] > 0)
    .sort((a, b) => b.figures[index] - a.figures[index] || b.figures[0] - a.figures[0] || a.id - b.id);
  const column = (position) => ranked.map(entry => entry.figures[position]);
  return { ids: ranked.map(entry => entry.id), t: column(0), c: column(1), o: column(2), u: column(3),
    prev: ranked.map(entry => entry.prev) };
}

const putBoard = (db, key, sort, now, data) => db.prepare(`INSERT INTO boards (key, sort, built_at, data) VALUES (?, ?, ?, ?)
  ON CONFLICT (key, sort) DO UPDATE SET built_at = excluded.built_at, data = excluded.data`)
  .bind(key, sort, now, JSON.stringify(data));

async function scan(db, columns, pageSize, visit) {
  for (let after = 0; ;) {
    const { results } = await db.prepare(`SELECT id, ${columns} FROM accounts WHERE id > ? ORDER BY id LIMIT ${pageSize}`)
      .bind(after).all();
    results.forEach(visit);
    if (results.length < pageSize) return;
    after = results.at(-1).id;
  }
}

// Stretches the upload interval as the day's projected writes near the plan's limit.
export function chooseInterval(current, uploadsToday, dayFraction, budget) {
  const load = uploadsToday * ROWS_PER_UPLOAD / Math.max(dayFraction, 0.1) / budget;
  const step = Math.max(0, INTERVALS.indexOf(current));
  if (load >= 0.7) return INTERVALS[Math.min(step + 1, INTERVALS.length - 1)];
  if (load < 0.3) return INTERVALS[Math.max(step - 1, 0)];
  return INTERVALS[step];
}

// Tools and models people use, per period. Rebuilt hourly: it parses every account.
async function buildMixes(db, now) {
  const mixes = Object.fromEntries(PERIODS.map(period => [period, { tools: {}, models: {} }]));
  const add = (rows, source) => {
    for (const [name, [tokens, cost]] of Object.entries(source)) {
      if (!tokens) continue;
      const row = Object.hasOwn(rows, name) ? rows[name] : rows[name] = [0, 0, 0];
      row[0] += tokens;
      row[1] += cost;
      row[2] += 1;
    }
  };
  await scan(db, 'status, utc_offset, day_key, week_key, month_key, by_month, recent', MIX_PAGE, (row) => {
    if (row.status !== 'ok') return;
    const byMonth = JSON.parse(row.by_month);
    const recent = JSON.parse(row.recent);
    const today = localDay(now, row.utc_offset);
    const summaries = {
      day: row.day_key === today && recent.day,
      week: row.week_key === weekStart(today) && recent.week,
      month: byMonth[today.slice(0, 7)],
      all: addSummaries(Object.values(byMonth))
    };
    for (const period of PERIODS) {
      if (!summaries[period]) continue;
      add(mixes[period].tools, summaries[period].c);
      add(mixes[period].models, summaries[period].m);
    }
  });
  return PERIODS.flatMap(period => ['tools', 'models'].map(kind => putBoard(db, period, kind, now,
    Object.entries(mixes[period][kind]).sort((a, b) => b[1][0] - a[1][0]).slice(0, 100)
      .map(([name, [tokens, cost, people]]) => ({ name, tokens, cost, people })))));
}

// Applies a new price list to accounts that have not uploaded since it changed.
async function reprice(db, ids, now) {
  for (const id of ids) {
    const account = await db.prepare('SELECT id, rev, utc_offset FROM accounts WHERE id = ?').bind(id).first();
    if (!account) continue;
    const { results } = await db.prepare('SELECT source, month, data FROM usage WHERE account_id = ?').bind(id).all();
    const merged = mergeRows(parseRows(results));
    const months = new Set([...merged.keys()].map(date => date.slice(0, 7)));
    const figures = accountFigures({}, merged, months, localDay(now, account.utc_offset));
    // Losing a race is fine: the upload that won has already used the new prices
    // for its months, and the next run picks the account up again if needed.
    await updateAccount(db, account, figures).run().catch(() => {});
  }
}

// Runs every minute, so a new member is ranked within one. Otherwise the boards are
// rebuilt every five minutes and the run costs a single read.
export async function rebuildWhenDue(env, ctx, now) {
  const { built, joined } = await env.LEADERBOARD.prepare(`SELECT
    (SELECT built_at FROM boards WHERE key = 'all' AND sort = 'tokens') AS built,
    (SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'joined_at') AS joined`).first();
  const newMember = joined >= built;
  if (newMember || now - built >= REBUILD_MS) await rebuildBoards(env, ctx, now, newMember);
}

export async function rebuildBoards(env, ctx, now, newMember = false) {
  const db = env.LEADERBOARD;
  const meta = Object.fromEntries((await db.prepare('SELECT key, value FROM meta').all()).results
    .map(row => [row.key, row.value]));
  const utcDay = localDay(now, 0);
  const previousMonth = addDays(`${utcDay.slice(0, 7)}-01`, -1).slice(0, 7);
  const closing = now < Date.parse(`${utcDay.slice(0, 7)}-01`) + MONTH_CLOSE_MS;

  const entries = Object.fromEntries([...PERIODS, 'closing'].map(period => [period, []]));
  const outdated = [];
  let uploadsToday = 0;
  const closingColumn = closing ? `, json_extract(by_month, '$."${previousMonth}".t') AS closing` : '';
  await scan(db, `status, utc_offset, day_key, week_key, month_key, price_rev, uploads_day, uploads_n, prev_month_rank, prev_all_rank,
    ${PERIODS.flatMap(period => ['t', 'c', 'o', 'u'].map(suffix => `${period}_${suffix}`)).join(', ')}${closingColumn}`,
  SCAN_PAGE, (row) => {
    if (row.uploads_day === utcDay) uploadsToday += row.uploads_n;
    if (row.price_rev !== PRICE_REV && row.all_t && outdated.length < REPRICE_PER_RUN) outdated.push(row.id);
    if (row.status !== 'ok') return;
    for (const period of PERIODS) {
      entries[period].push({ id: row.id, prev: row[`prev_${period}_rank`] || 0, figures: figuresFor(row, period, now) });
    }
    if (row.closing) entries.closing.push({ id: row.id, prev: 0, figures: JSON.parse(row.closing).slice(0, 4) });
  });

  const boards = Object.fromEntries(PERIODS.map(period => [period, SORTS.map(sort => buildBoard(entries[period], sort))]));
  const writes = PERIODS.flatMap(period => SORTS.map((sort, index) => putBoard(db, period, sort, now, boards[period][index])));
  if (closing) writes.push(...SORTS.map(sort => putBoard(db, previousMonth, sort, now, buildBoard(entries.closing, sort))));

  const interval = chooseInterval(Number(meta.interval) || DEFAULT_INTERVAL, uploadsToday,
    (now % DAY_MS) / DAY_MS, Number(env.DAILY_WRITE_BUDGET) || 100_000);
  // Step at most hourly so one busy moment does not jump to the longest interval.
  const hourly = now - (Number(meta.hourly_at) || 0) >= HOUR_MS;
  if (hourly) writes.push(...await buildMixes(db, now), putMeta(db, 'interval', interval), putMeta(db, 'hourly_at', now));

  if (meta.trend_day !== utcDay) {
    const ranks = {};
    boards.month[0].ids.forEach((id, index) => { ranks[id] = [index + 1, 0]; });
    boards.all[0].ids.forEach((id, index) => { (ranks[id] ||= [0, 0])[1] = index + 1; });
    writes.push(db.prepare(`UPDATE accounts SET prev_month_rank = json_extract(j.value, '$[0]'),
        prev_all_rank = json_extract(j.value, '$[1]'),
        trend = substr(trend || ?1 || ',' || json_extract(j.value, '$[0]') || ',' || json_extract(j.value, '$[1]') || ';', -${TREND_CHARS})
      FROM json_each(?2) AS j WHERE accounts.id = CAST(j.key AS INTEGER)`).bind(utcDay, JSON.stringify(ranks)),
    putMeta(db, 'trend_day', utcDay),
    db.prepare('DELETE FROM logins WHERE expires_at < ?').bind(now));
  }
  await db.batch(writes);
  // Visitors keep getting the old copy while the first of them refreshes it. A new
  // member is likely that first visitor, so then the old copy goes at once.
  await ctx.cache?.[newMember ? 'purge' : 'invalidate']({ tags: [PUBLIC_TAG] });
  await reprice(db, outdated, now);
}

// Boards keep account ids, including months that are closed for good, so leaving
// has to edit them as well.
export async function removeFromBoards(db, id) {
  const { results } = await db.prepare(`SELECT key, sort, data FROM boards WHERE sort IN ('tokens', 'cost', 'output')`).all();
  const writes = [];
  for (const { key, sort, data } of results) {
    const board = JSON.parse(data);
    const index = board.ids.indexOf(id);
    if (index < 0) continue;
    for (const column of Object.values(board)) column.splice(index, 1);
    writes.push(db.prepare('UPDATE boards SET data = ? WHERE key = ? AND sort = ?').bind(JSON.stringify(board), key, sort));
  }
  if (writes.length) await db.batch(writes);
}
