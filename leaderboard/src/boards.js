// The job that runs every minute: one scan of the accounts table becomes ready-made boards, so
// a page view only needs the parts covering its 50 places.
import { DEFAULT_INTERVAL, accountFigures, isRaceLost, parseRows, updateAccount } from './upload.js';
import { loadPrices, priceRev } from './prices.js';
import { OTHER, addDays, addSummaries, byTokens, localDay, mergeRows, weekStart } from './usage.js';

// Cache tag on every public answer.
export const PUBLIC_TAG = 'public';
export const PERIODS = ['day', 'yesterday', 'week', 'month', 'all'];
export const SORTS = ['tokens', 'cost'];
// Slots in rank_index are in this order. Zero means absent from that ranking.
// Published pages keep their order, so only append here.
export const RANKINGS = [
  ...SORTS.flatMap(sort => ['day', 'week', 'month', 'all'].map(period => [sort, period])), ...SORTS.map(sort => [sort, 'yesterday'])
];
export const rankSlot = (sort, period) => RANKINGS.findIndex(([a, b]) => a === sort && b === period);
export const BOARD_FORMAT = 'indexed-v2';
const SCAN_PAGE = 5000;
// Bound the transfer for a 50-place page without writing a D1 row per page.
export const PART_SIZE = 1000;
export const PAGE = 50;
export const REPLAY_DAYS = 14;
// Small enough for a page of the longest summaries: D1 answers at most 50 MB at once.
const MIX_PAGE = 100;
const MIX_INTERVAL_MINUTES = 5;
const REFRESH_PER_RUN = 100;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const UNUSED_KEY_MS = 30 * DAY_MS;
// About half a year of closes.
const TREND_CHARS = 6500;
const ROWS_PER_UPLOAD = 3;
// Doubling keeps a stretched interval above the point where it would relax again.
const INTERVALS = [DEFAULT_INTERVAL, 600, 1200, 2400, 4800];

// Accounts in the same time zone use the same calendar throughout a build.
function calendarAt(now) {
  const offsets = new Map();
  return offset => {
    if (!offsets.has(offset)) {
      const day = localDay(now, offset);
      offsets.set(offset, { day, yesterday: addDays(day, -1), week: weekStart(day), month: day.slice(0, 7) });
    }
    return offsets.get(offset);
  };
}

// Columns of a `trend` entry after its date. Stored entries keep their order, so only append here.
// A day is too short for one close a day, and everyone's begins at another hour.
const RANKED = [...SORTS.flatMap(sort => ['month', 'all'].map(period => [sort, period])), ...SORTS.map(sort => [sort, 'week'])];
export const TREND_PERIODS = ['week', 'month', 'all'];
export const trendColumn = (sort, period) => RANKED.findIndex(([a, b]) => a === sort && b === period) + 1;
// Long enough for the newest entry of `trend`, which holds the ranks of the last day.
const NEWEST_CHARS = 64;
const lastRanks = (text) => text.split(';').at(-2)?.split(',') || [];
// Ranks start over with their period: closes dated before this belong to an earlier one.
export const periodStart = (period, day) => period === 'week' ? weekStart(day) : period === 'month' ? day.slice(0, 7) : '';

// Number even the first part so a single-row reader cannot mistake it for a whole ranking.
// Each part carries its own totals so a page need not download the other parts.
function writeRanking(db, period, sort, now, entries, writes) {
  const before = trendColumn(sort, period);
  const slot = rankSlot(sort, period);
  const ranked = sort === 'tokens'
    ? entries.filter(row => row.tokens > 0).sort((a, b) => b.tokens - a.tokens || a.id - b.id)
    : entries.filter(row => row.cost > 0).sort((a, b) => b.cost - a.cost || b.tokens - a.tokens || a.id - b.id);
  // An empty first part still publishes the new build time.
  for (let start = 0; start === 0 || start < ranked.length; start += PART_SIZE) {
    // Fill the columns, totals and rank index in one pass over the sorted entries.
    const n = Math.min(PART_SIZE, ranked.length - start);
    const data = { ids: Array(n), t: Array(n), c: Array(n), u: Array(n), prev: Array(n) };
    let tokens = 0, cost = 0;
    for (let i = 0; i < n; i++) {
      const row = ranked[start + i];
      row.ranks[slot] = start + i + 1;
      data.ids[i] = row.id;
      data.t[i] = row.tokens;
      data.c[i] = row.cost;
      data.u[i] = row.unpriced;
      data.prev[i] = Number(row.previous[before]) || 0;
      tokens += row.tokens;
      cost += row.cost;
    }
    writes.push(putBoard(db, `${period}:${start}`, sort, now, data, tokens, cost));
  }
  // Only discard parts left over from a longer ranking, even if rebuilt at the same time.
  writes.push(db.prepare(`DELETE FROM boards WHERE sort = ? AND key GLOB ?
    AND CAST(substr(key, instr(key, ':') + 1) AS INTEGER) >= ?`).bind(sort, `${period}:*`, Math.max(1, ranked.length)));
}

// The account scan supplies ascending ids, independent of every ranking's order.
// Keep unchanged pages and remove obsolete boundaries in the publication batch.
function writeRankIndex(db, index, writes, trendDay) {
  const columns = RANKED.map(([sort, period]) => rankSlot(sort, period));
  const ranked = index.filter(([, ranks]) => ranks.some(Boolean));
  const starts = [];
  for (let i = 0; i < ranked.length; i += PART_SIZE) {
    const page = ranked.slice(i, i + PART_SIZE);
    const first = page[0][0];
    starts.push(first);
    writes.push(db.prepare(`INSERT INTO rank_index (first_id, ranks) VALUES (?, jsonb(?))
      ON CONFLICT (first_id) DO UPDATE SET ranks = excluded.ranks WHERE ranks <> excluded.ranks`)
      .bind(first, JSON.stringify(Object.fromEntries(page))));
    if (!trendDay) continue;
    // The first ranking of a day is how the day before ended.
    const lines = Object.fromEntries(page.filter(([, ranks]) => columns.some(slot => ranks[slot]))
      .map(([id, ranks, snapshot]) => [id, [columns.map(slot => ranks[slot]).join(), snapshot]]));
    writes.push(db.prepare(`UPDATE accounts SET
      trend = substr(trend || ?1 || ',' || json_extract(j.value, '$[0]') || ';', -${TREND_CHARS}),
      replay_snapshots = json_insert(
        CASE WHEN json_array_length(replay_snapshots) >= ${REPLAY_DAYS - 1}
          THEN json_remove(replay_snapshots, '$[0]') ELSE replay_snapshots END,
        '$[#]', json_extract(j.value, '$[1]'))
      FROM json_each(?2) AS j WHERE accounts.id = CAST(j.key AS INTEGER)
        AND json_extract(replay_snapshots, '$[#-1][0]') IS NOT ?1`).bind(trendDay, JSON.stringify(lines)));
  }
  writes.push(db.prepare('DELETE FROM rank_index WHERE first_id NOT IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(starts)));
}

const putBoard = (db, key, sort, now, data, tokens = null, cost = null) => db.prepare(`INSERT INTO boards (key, sort, built_at, data, people, tokens, cost)
  VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (key, sort) DO UPDATE SET built_at = excluded.built_at,
  data = excluded.data, people = excluded.people, tokens = excluded.tokens, cost = excluded.cost`)
  .bind(key, sort, now, JSON.stringify(data), data.ids?.length ?? null, tokens, cost);

const putMeta = (db, key, value) => db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(key, String(value));

async function scan(db, columns, pageSize, visit, ...args) {
  for (let after = 0; ;) {
    // Both scans consume each row once. Keep D1's column order instead of
    // constructing a named object for every account on every publication.
    const rows = await db.prepare(`SELECT id, ${columns} FROM accounts WHERE id > ?1 ORDER BY id LIMIT ${pageSize}`)
      .bind(after, ...args).raw();
    rows.forEach(visit);
    if (rows.length < pageSize) return;
    after = rows.at(-1)[0];
  }
}

// Use projected upload writes as a proxy for CPU and request volume.
export function chooseInterval(current, uploads, elapsedDays, budget) {
  const load = uploads * ROWS_PER_UPLOAD / elapsedDays / budget;
  const step = Math.max(0, INTERVALS.indexOf(current));
  if (load >= 0.7) return INTERVALS[Math.min(step + 1, INTERVALS.length - 1)];
  if (load < 0.3) return INTERVALS[Math.max(step - 1, 0)];
  return INTERVALS[step];
}

// ?2 is the request or publication time in Unix seconds. Each account rolls
// over at local midnight even if no device has uploaded in the new month.
export const MONTH_MIX = `json_extract(by_month, strftime('$."%Y-%m"', ?2 + utc_offset * 60, 'unixepoch'))`;

// Tools and models people use, per period. Read the larger summaries in small pages.
async function buildMixes(db, now, calendar) {
  const mixes = Object.fromEntries(PERIODS.map(period => [period, { tools: Object.create(null), models: Object.create(null) }]));
  const add = (rows, source) => {
    for (const name of Object.keys(source)) {
      const [tokens, cost] = source[name];
      if (!tokens) continue;
      const row = rows[name] ??= [0, 0, 0];
      row[0] += tokens;
      row[1] += cost;
      row[2] += 1;
    }
  };
  const count = (mix, tools, models) => {
    add(mix.tools, tools);
    add(mix.models, models);
  };
  // Only transfer tool and model counts from the recent summaries.
  // Older accounts acquire the all-time mix with their next update.
  await scan(db, `status, utc_offset, day_key, yday_key, week_key,
    json_extract(recent, '$.day.c', '$.day.m', '$.yesterday.c', '$.yesterday.m', '$.week.c', '$.week.m', '$.all') AS recent,
    CASE WHEN json_type(recent, '$.all') IS NULL THEN by_month
      ELSE ${MONTH_MIX} END AS monthly`, MIX_PAGE, ([, status, offset, dayKey, ydayKey, weekKey, recentText, monthlyText]) => {
    if (status !== 'ok') return;
    const [dayTools, dayModels, ydayTools, ydayModels, weekTools, weekModels, all] = JSON.parse(recentText);
    const monthly = JSON.parse(monthlyText);
    const { day, yesterday, week, month } = calendar(offset);
    if (dayKey === day && dayTools) count(mixes.day, dayTools, dayModels);
    if (ydayKey === yesterday && ydayTools) count(mixes.yesterday, ydayTools, ydayModels);
    else if (dayKey === yesterday && dayTools) count(mixes.yesterday, dayTools, dayModels);
    if (weekKey === week && weekTools) count(mixes.week, weekTools, weekModels);
    const current = all ? monthly : monthly[month];
    if (current) count(mixes.month, current.c, current.m);
    const lifetime = all || addSummaries(Object.values(monthly));
    count(mixes.all, lifetime.c, lifetime.m);
  }, Math.floor(now / 1000));
  return PERIODS.flatMap(period => ['tools', 'models'].map(kind => putBoard(db, period, kind, now,
    // What has no public name is many things at once, so it has no place among the others.
    byTokens(mixes[period][kind]).slice(0, 100).sort(([a], [b]) => (a === OTHER) - (b === OTHER))
      .map(([name, [tokens, cost, people]]) => ({ name, tokens, cost, people })))));
}

// Works out the figures of accounts again without an upload: after a new price list, once a day
// that a device further east already sent begins, when a device starts over, or while yesterday is
// not counted yet. Returns the accounts that changed meanwhile and still have to be done.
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
  const calendar = calendarAt(now);
  const utcDay = calendar(0).day;
  const trendDay = meta.trend_day !== utcDay ? addDays(utcDay, -1) : null;

  const entries = Object.fromEntries(PERIODS.map(period => [period, []]));
  const index = [];
  const outdated = [];
  const lastHour = Number(meta.hourly_at) || 0;
  let sampleUploads = now - lastHour >= HOUR_MS;
  let uploadsToday = 0;
  await scan(db, `status, utc_offset, day_key, yday_key, week_key, month_key, price_rev <> ?2 AS stale_price,
    substr(trend, -${NEWEST_CHARS}), json_extract(recent, '$.ahead'),
    day_t, day_c, day_u, yday_t, yday_c, yday_u, week_t, week_c, week_u, month_t, month_c, month_u, all_t, all_c, all_u
    ${sampleUploads ? ', uploads_day, uploads_n' : ''}`, SCAN_PAGE, ([
    id, status, offset, day, yday, week, month, stalePrice, newest, ahead,
    dayT, dayC, dayU, ydayT, ydayC, ydayU, weekT, weekC, weekU, monthT, monthC, monthU, allT, allC, allU, uploadsDay, uploads
  ]) => {
    if (sampleUploads) {
      // A new-day upload has already replaced this counter. Retry sampling on the next tick.
      if (uploadsDay > utcDay) sampleUploads = false;
      else if (uploadsDay === utcDay) uploadsToday += uploads;
    }
    const current = calendar(offset);
    const newDay = ahead && day !== current.day;
    // An earlier Worker began this day without counting the one before.
    const noYesterday = day === current.day && yday !== current.yesterday;
    if ((stalePrice || newDay || noYesterday) && allT && outdated.length < REFRESH_PER_RUN) outdated.push(id);
    if (status !== 'ok') return;
    const ranks = Array(RANKINGS.length).fill(0);
    // Only the first two fields enter rank_index. Keep amounts with the same scan as their ranks.
    index.push([id, ranks, trendDay && [trendDay, monthT, monthC, allT, allC, weekT, weekC]]);
    const last = lastRanks(newest);
    // No move on the first day of a week or month, when the last close ranked another one.
    const since = start => last[0] >= start ? last : [];
    if (day === current.day && (dayT || dayC)) entries.day.push({ id, ranks, previous: [], tokens: dayT, cost: dayC, unpriced: dayU });
    // Until the first upload of a new day, the day columns still hold yesterday.
    const [lastT, lastC, lastU] = yday === current.yesterday ? [ydayT, ydayC, ydayU] : day === current.yesterday ? [dayT, dayC, dayU] : [0, 0, 0];
    if (lastT || lastC) entries.yesterday.push({ id, ranks, previous: [], tokens: lastT, cost: lastC, unpriced: lastU });
    if (week === current.week && (weekT || weekC)) entries.week.push({ id, ranks, previous: since(current.week), tokens: weekT, cost: weekC, unpriced: weekU });
    if (month === current.month && (monthT || monthC)) entries.month.push({ id, ranks, previous: since(current.month), tokens: monthT, cost: monthC, unpriced: monthU });
    if (allT || allC) entries.all.push({ id, ranks, previous: last, tokens: allT, cost: allC, unpriced: allU });
  }, rev);

  // Discard incompatible rankings in the publication batch. A different writer
  // may have published since the account scan, so check the marker again here.
  const incompatible = "(SELECT value FROM meta WHERE key = 'board_format') IS NOT ?";
  const writes = [
    db.prepare(`DELETE FROM boards WHERE sort IN ('tokens', 'cost') AND ${incompatible}`).bind(BOARD_FORMAT),
    db.prepare(`DELETE FROM rank_index WHERE ${incompatible}`).bind(BOARD_FORMAT)
  ];
  for (const period of PERIODS) {
    for (const sort of SORTS) writeRanking(db, period, sort, now, entries[period], writes);
    delete entries[period];
  }

  // Count cron minutes so a few seconds of scheduling jitter cannot skip the fifth tick.
  const minute = Math.floor(now / 60_000);
  if (!meta.mix_minute || minute - Number(meta.mix_minute) >= MIX_INTERVAL_MINUTES) {
    try {
      const mixes = await buildMixes(db, now, calendar);
      writes.push(...mixes, putMeta(db, 'mix_minute', minute));
    } catch (error) {
      // Keep the last successful minute so the next tick retries the totals.
      console.error('Totals by tool and model failed:', error);
    }
  }

  // Step at most hourly so one busy moment does not jump to the longest interval.
  if (sampleUploads) {
    // Older Workers update hourly_at alone. Daily counters reset at UTC midnight.
    const previous = meta.hourly_sample && JSON.parse(meta.hourly_sample);
    const removals = Number(meta.removals) || 0;
    let interval = Number(meta.interval) || DEFAULT_INTERVAL;
    if (previous?.at === lastHour && localDay(lastHour, 0) === utcDay) {
      const next = chooseInterval(interval, uploadsToday - previous.uploads,
        (now - lastHour) / DAY_MS, Number(env.DAILY_WRITE_BUDGET) || 600_000);
      // Deletions can only lower the delta. It can still prove a busy hour, never a quiet one.
      if (next > interval || previous.removals === removals) interval = next;
    }
    writes.push(putMeta(db, 'interval', interval), putMeta(db, 'hourly_at', now),
      putMeta(db, 'hourly_sample', JSON.stringify({ at: now, uploads: uploadsToday, removals })));
  }

  writeRankIndex(db, index, writes, trendDay);
  if (trendDay) {
    writes.push(putMeta(db, 'trend_day', utcDay),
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
  writes.push(putMeta(db, 'board_format', BOARD_FORMAT));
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
    // Erase both the entry and, when it was the first member, the page key.
    db.prepare(`UPDATE rank_index SET ranks = jsonb_remove(ranks, '$."' || CAST(?1 AS INTEGER) || '"'),
        first_id = CASE WHEN first_id = ?1 THEN coalesce(
          (SELECT min(CAST(key AS INTEGER)) FROM json_each(ranks) WHERE CAST(key AS INTEGER) <> ?1), first_id)
          ELSE first_id END
      WHERE first_id = (SELECT max(first_id) FROM rank_index WHERE first_id <= ?1)`).bind(id),
    db.prepare("DELETE FROM rank_index WHERE first_id = ? AND ranks = jsonb('{}')").bind(id),
    // Existing publications can still have the old first-page projection.
    // Drop it on removal so a rollback cannot serve the withdrawn rank.
    db.prepare(`UPDATE boards SET people = people - 1,
        tokens = tokens - json_extract(data, '$.t[' || found.place || ']'),
        cost = cost - json_extract(data, '$.c[' || found.place || ']'),
        data = json_remove(data, '$.front', ${columns})
      FROM (SELECT boards.key AS period, boards.sort AS kind, ids.key AS place FROM boards, json_each(boards.data, '$.ids') AS ids
        WHERE boards.sort IN ('tokens', 'cost') AND ids.value = ?) AS found
      WHERE boards.key = found.period AND boards.sort = found.kind`).bind(id)
  ];
}
