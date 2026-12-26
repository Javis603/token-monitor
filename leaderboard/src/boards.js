// The job that runs every minute: one scan of the accounts table becomes ready-made boards, so
// a page view reads a board row and the 50 people on it instead of ranking anyone.
import { DEFAULT_INTERVAL, accountFigures, isRaceLost, parseRows, updateAccount } from './upload.js';
import { loadPrices, priceRev } from './prices.js';
import { OTHER, addDays, addSummaries, byTokens, localDay, mergeRows, weekStart } from './usage.js';

// Cache tag on every public answer.
export const PUBLIC_TAG = 'public';
export const PERIODS = ['day', 'week', 'month', 'all'];
export const SORTS = ['tokens', 'cost'];
const SCAN_PAGE = 5000;
// Small enough for a page of the longest summaries: D1 answers at most 50 MB at once.
const MIX_PAGE = 100;
const REFRESH_PER_RUN = 100;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const UNUSED_KEY_MS = 30 * DAY_MS;
const TREND_CHARS = 5000;
const ROWS_PER_UPLOAD = 3;
// Doubling keeps a stretched interval above the point where it would relax again.
const INTERVALS = [DEFAULT_INTERVAL, 600, 1200, 2400, 4800];

// Figures of a period, or zeros when the account's last upload belongs to an earlier one.
function figuresFor(row, period, now) {
  if (period !== 'all') {
    const today = localDay(now, row.utc_offset);
    const current = { day: today, week: weekStart(today), month: today.slice(0, 7) }[period];
    if (row[`${period}_key`] !== current) return [0, 0, 0];
  }
  return ['t', 'c', 'u'].map(suffix => row[`${period}_${suffix}`]);
}

// Trends exist for the month and for all time, by each figure people are ranked by.
const RANKED = SORTS.flatMap(sort => ['month', 'all'].map(period => [sort, period]));
export const trendColumn = (sort, period) => RANKED.findIndex(([a, b]) => a === sort && b === period) + 1;
// Long enough for the newest entry of `trend`, which holds the ranks of the last day.
const NEWEST_CHARS = 48;
const lastRanks = (text) => text.split(';').at(-2)?.split(',') || [];

// entries: [{ id, ranks, figures }], with the ranks of the last day. Columns are parallel arrays to keep the row small.
function buildBoard(entries, sort, period) {
  const index = SORTS.indexOf(sort);
  const before = trendColumn(sort, period);
  const ranked = entries.filter(entry => entry.figures[index] > 0)
    .sort((a, b) => b.figures[index] - a.figures[index] || b.figures[0] - a.figures[0] || a.id - b.id);
  const column = (position) => ranked.map(entry => entry.figures[position]);
  return { ids: ranked.map(entry => entry.id), t: column(0), c: column(1), u: column(2),
    prev: ranked.map(entry => Number(entry.ranks[before]) || 0) };
}

const putBoard = (db, key, sort, now, data) => db.prepare(`INSERT INTO boards (key, sort, built_at, data) VALUES (?, ?, ?, ?)
  ON CONFLICT (key, sort) DO UPDATE SET built_at = excluded.built_at, data = excluded.data`)
  .bind(key, sort, now, JSON.stringify(data));

const putMeta = (db, key, value) => db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(key, String(value));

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
    // What has no public name is many things at once, so it has no place among the others.
    byTokens(mixes[period][kind]).slice(0, 100).sort(([a], [b]) => (a === OTHER) - (b === OTHER))
      .map(([name, [tokens, cost, people]]) => ({ name, tokens, cost, people })))));
}

// Works out the figures of accounts again without an upload: after a new price list, once a day
// that a device further east already sent begins, or when a device starts over. Returns the
// accounts that changed meanwhile and still have to be done.
export async function refresh(db, ids, now) {
  const missed = [];
  for (const id of ids) {
    const account = await db.prepare('SELECT id, rev, utc_offset FROM accounts WHERE id = ?').bind(id).first();
    if (!account) continue;
    const { results } = await db.prepare('SELECT source, month, data FROM usage WHERE account_id = ?').bind(id).all();
    const merged = mergeRows(parseRows(results));
    const months = new Set([...merged.keys()].map(date => date.slice(0, 7)));
    const figures = accountFigures({}, merged, months, localDay(now, account.utc_offset));
    await updateAccount(db, account, figures).run().catch((error) => {
      missed.push(id);
      if (!isRaceLost(error)) console.error(`Counting account ${id} again failed:`, error);
    });
  }
  return missed;
}

// One version for the whole publication. Leaving changes positions without
// changing built_at, and two scheduled builds can share a timestamp.
const advanceVersion = db => db.prepare(`INSERT INTO meta (key, value) VALUES ('board_version', 1)
  ON CONFLICT (key) DO UPDATE SET value = value + 1`);

export async function rebuildBoards(env, now) {
  const db = env.LEADERBOARD;
  await loadPrices(db);
  const rev = priceRev();
  const meta = Object.fromEntries((await db.prepare('SELECT key, value FROM meta').all()).results
    .map(row => [row.key, row.value]));
  const utcDay = localDay(now, 0);

  const entries = Object.fromEntries(PERIODS.map(period => [period, []]));
  const outdated = [];
  let uploadsToday = 0;
  await scan(db, `status, utc_offset, day_key, week_key, month_key, price_rev, uploads_day, uploads_n, substr(trend, -${NEWEST_CHARS}) AS newest, json_extract(recent, '$.ahead') AS ahead,
    ${PERIODS.flatMap(period => ['t', 'c', 'u'].map(suffix => `${period}_${suffix}`)).join(', ')}`,
  SCAN_PAGE, (row) => {
    if (row.uploads_day === utcDay) uploadsToday += row.uploads_n;
    const newDay = row.ahead && row.day_key !== localDay(now, row.utc_offset);
    if ((row.price_rev !== rev || newDay) && row.all_t && outdated.length < REFRESH_PER_RUN) outdated.push(row.id);
    if (row.status !== 'ok') return;
    const ranks = lastRanks(row.newest);
    for (const period of PERIODS) entries[period].push({ id: row.id, ranks, figures: figuresFor(row, period, now) });
  });

  const boards = Object.fromEntries(PERIODS.map(period => [period, SORTS.map(sort => buildBoard(entries[period], sort, period))]));
  const writes = PERIODS.flatMap(period => SORTS.map((sort, index) => putBoard(db, period, sort, now, boards[period][index])));

  const interval = chooseInterval(Number(meta.interval) || DEFAULT_INTERVAL, uploadsToday,
    (now % DAY_MS) / DAY_MS, Number(env.DAILY_WRITE_BUDGET) || 600_000);
  // Step at most hourly so one busy moment does not jump to the longest interval.
  const hourly = now - (Number(meta.hourly_at) || 0) >= HOUR_MS;
  if (hourly) {
    // The totals of an hour ago are better than no new ranking.
    const mixes = await buildMixes(db, now).catch((error) => { console.error('Totals by tool and model failed:', error); return []; });
    writes.push(...mixes, putMeta(db, 'interval', interval), putMeta(db, 'hourly_at', now));
  }

  if (meta.trend_day !== utcDay) {
    const ranks = {};
    RANKED.forEach(([sort, period], column) => boards[period][SORTS.indexOf(sort)].ids.forEach((id, index) => {
      (ranks[id] ||= RANKED.map(() => 0))[column] = index + 1;
    }));
    const lines = Object.fromEntries(Object.entries(ranks).map(([id, list]) => [id, list.join()]));
    // The first ranking of a day is how the day before ended.
    writes.push(db.prepare(`UPDATE accounts SET trend = substr(trend || ?1 || ',' || j.value || ';', -${TREND_CHARS})
      FROM json_each(?2) AS j WHERE accounts.id = CAST(j.key AS INTEGER)`).bind(addDays(utcDay, -1), JSON.stringify(lines)),
    putMeta(db, 'trend_day', utcDay),
    db.prepare('DELETE FROM logins WHERE expires_at < ?').bind(now),
    // Keys no App has ever used, from sign-ins that broke off.
    db.prepare("DELETE FROM keys WHERE choice <> '' AND created_at < ?").bind(now - UNUSED_KEY_MS));
  }
  writes.push(advanceVersion(db));
  // Turns NULL when someone was removed since the scan. The NOT NULL column then fails the whole
  // batch, so nobody who is gone gets published again.
  writes.push(db.prepare(`INSERT INTO meta (key, value)
    VALUES ('removals', CASE WHEN (SELECT value FROM meta WHERE key = 'removals') IS ?1 THEN coalesce(?1, '0') END)
    ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(meta.removals ?? null));
  try {
    await db.batch(writes);
  } catch (error) {
    if (!/NOT NULL constraint failed: meta\.value/.test(String(error?.message))) throw error;
    return rebuildBoards(env, now);
  }
  await refresh(db, outdated, now);
}

// Boards keep account ids, so leaving has to edit them as well. In SQL, so that two people
// leaving at once both go. Returns statements for the batch that takes the account off the
// ranking, so neither happens alone.
export function removeFromBoards(db, id) {
  const columns = ['ids', 't', 'c', 'u', 'prev'].map(name => `'$.${name}[' || found.place || ']'`).join(', ');
  return [
    advanceVersion(db),
    db.prepare("INSERT INTO meta (key, value) VALUES ('removals', 1) ON CONFLICT (key) DO UPDATE SET value = value + 1"),
    db.prepare(`UPDATE boards SET data = json_remove(data, ${columns})
      FROM (SELECT boards.key AS period, boards.sort AS kind, ids.key AS place FROM boards, json_each(boards.data, '$.ids') AS ids
        WHERE boards.sort IN ('tokens', 'cost') AND ids.value = ?) AS found
      WHERE boards.key = found.period AND boards.sort = found.kind`).bind(id)
  ];
}
