import { HttpError, readJson } from './http.js';
import { priceQuery, priceRev } from './prices.js';
import { holdFor, reviewReasons } from './review.js';
import { MAX_SOURCES, addDays, addSummaries, boardHighlights, localDay, mergeRows, parseUpload, saysLess, summarize, weekStart } from './usage.js';

export const DEFAULT_INTERVAL = 300;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
// Far above real use (a year of one device is about 150 KB), so nobody can fill the database alone.
const MAX_STORED_CHARS = 20_000_000;
const MIN_SPACING_SECONDS = 60;
const MAX_PER_HOUR = 12;
const MAX_ACCOUNT_PER_HOUR = 60;
const LOG_ENTRIES = MAX_ACCOUNT_PER_HOUR;
const MAX_REASONS = 50;
const OLD_DAY = 7;
const HOUR_MS = 3_600_000;

function checkSpacing(log, tag, now) {
  const own = log.filter(entry => entry[1] === tag);
  const last = own.at(-1)?.[0] || 0;
  let wait = last + MIN_SPACING_SECONDS * 1000 - now;
  for (const [entries, most] of [[own, MAX_PER_HOUR], [log, MAX_ACCOUNT_PER_HOUR]]) {
    if (entries.length >= most) wait = Math.max(wait, entries.at(-most)[0] + HOUR_MS - now);
  }
  if (wait > 0) throw new HttpError(429, 'too_often', { retryAfter: Math.ceil(wait / 1000) });
}

export const parseRows = (results) => results.map(row => ({ ...row, data: JSON.parse(row.data) }));

// A backfill, a recount or the first change on a new day rebuilds the
// summaries through yesterday. Only today's devices need merging after that.
// Keep chronological order even on ties. When another device is in tomorrow,
// count all days together until the local calendar catches up.
// `before` also brings yesterday itself, which is stored beside it for the next upload.
export function accountFigures(byMonth, merged, months, today, before) {
  const next = { ...byMonth };
  const resolved = new Map();
  const monday = weekStart(today);
  const month = today.slice(0, 7);
  const day = summarize(merged.has(today) ? [merged.get(today)] : [], resolved);
  const lastDay = addDays(today, -1);
  const ahead = [...merged.keys()].some(date => date > today);
  let yesterday;
  let week;
  if (before) ({ yesterday, ...before } = before);
  else yesterday = summarize(merged.has(lastDay) ? [merged.get(lastDay)] : [], resolved);
  if (!before) {
    const split = !ahead && months.has(month) && merged.has(today);
    const nextMonday = addDays(monday, 7);
    const weekly = [];
    const groups = new Map();
    for (const [date, value] of merged) {
      if (split && date === today) continue;
      if (date >= monday && date < nextMonday) weekly.push(value);
      const key = date.slice(0, 7);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(value);
    }
    week = summarize(weekly, resolved);
    for (const key of months) {
      const days = groups.get(key) || [];
      if (split && key === month) {
        before = { week, month: summarize(days, resolved), days: days.length };
        // Preserve month insertion order for tied all-time model totals.
        next[key] = before.month;
      } else if (days.length) next[key] = { ...summarize(days, resolved), d: days.length };
      else delete next[key];
    }
  }
  if (before) {
    next[month] = { ...addSummaries([before.month, day]), d: before.days + 1 };
    week = addSummaries([before.week, day]);
  }
  const all = addSummaries(Object.values(next));
  const current = next[month] || summarize([]);
  // Key the month by local date so a rollover cannot serve last month's tools.
  const board = { day: boardHighlights(day), yesterday: boardHighlights(yesterday), week: boardHighlights(week), [month]: boardHighlights(current), all: boardHighlights(all) };
  const recent = JSON.stringify({ day, yesterday, week, ahead, all: { c: all.c, m: all.m }, board, before });
  const figures = { by_month: JSON.stringify(next), recent, price_rev: priceRev() };
  for (const [prefix, key, { t }] of [['day', today, day], ['yday', lastDay, yesterday], ['week', monday, week], ['month', month, current], ['all', null, all]]) {
    if (key) figures[`${prefix}_key`] = key;
    [figures[`${prefix}_t`], figures[`${prefix}_c`], , figures[`${prefix}_u`]] = t;
  }
  return figures;
}

// `rev` turns NULL when another upload or a review decision got in first, or when the
// upload `key` was signed out meanwhile. The NOT NULL column then fails the statement, and
// D1 rolls the whole batch back.
export function updateAccount(db, account, columns, key = null) {
  const names = Object.keys(columns);
  return db.prepare(`UPDATE accounts SET rev = CASE WHEN rev = ? AND (? IS NULL OR EXISTS (SELECT 1 FROM keys WHERE hash = ?)) THEN rev + 1 END, ${
    names.map(name => `${name} = ?`).join(', ')} WHERE id = ?`)
    .bind(account.rev, key, key, ...Object.values(columns), account.id);
}

export const isRaceLost = (error) => /NOT NULL constraint failed: accounts\.rev/.test(String(error?.message));

const tokensOf = (day) => day ? Object.values(day[1]).reduce((sum, row) => sum + row[0], 0) : 0;

async function store(db, key, upload, now) {
  // Batch current totals with the account read. A key's device can change
  // after authentication, so only this snapshot can authorize backfills.
  const today = localDay(now, upload.offset);
  // A device further east can already hold days up to two dates ahead of this one.
  const currentMonths = [today, addDays(today, -1), weekStart(today), addDays(today, 2)].map(date => date.slice(0, 7));
  const months = new Set(currentMonths);
  const readMonths = selected => db.prepare(`SELECT source, month, data FROM usage
    WHERE account_id = ? AND month IN (SELECT value FROM json_each(?))`).bind(key.account_id, JSON.stringify([...selected]));
  // A cleared day can remove the last day of a month. Use the full path for it.
  const todayOnly = [...upload.sources.values()].every(days =>
    days.size === 1 && days.has(today) && Object.keys(days.get(today)[0]).length);
  // Use the same predicate in both statements of the snapshot. A first
  // upload after midnight or a missing summary still gets the full months
  // without an extra round trip.
  const base = `CASE WHEN day_key = ?2 AND price_rev = ?3 AND json_type(recent, '$.yesterday') IS NOT NULL
    THEN json_set(json_extract(recent, '$.before'), '$.yesterday', json_extract(recent, '$.yesterday')) END`;
  const args = [key.account_id, todayOnly ? today : null, priceRev()];
  const readChanges = () => db.prepare(`SELECT source, month,
      CASE WHEN (SELECT ${base} FROM accounts WHERE id = ?1) IS NULL THEN data
        WHEN month = ?4 AND json_type(data, ?8) IS NOT NULL THEN json_object(?9, json_extract(data, ?8)) END AS data
    FROM usage WHERE account_id = ?1 AND month IN (?4, ?5, ?6, ?7)`)
    .bind(...args, ...currentMonths, `$."${today.slice(8)}"`, today.slice(8));
  const catalogue = priceQuery(db);
  const [accounts, keys, prices, usage, { results: [storage] }] = await db.batch([
    db.prepare(`SELECT id, rev, price_rev, status, reasons, cleared, by_month, all_time, upload_log, uploads_day, uploads_n, show_live, left_out,
      ${base} AS base,
      (SELECT value FROM meta WHERE key = 'interval') AS interval
      FROM accounts WHERE id = ?1`).bind(...args),
    // Without keys no App has used yet: that device may never have received its own.
    db.prepare("SELECT hash, source FROM keys WHERE account_id = ? AND choice = ''").bind(key.account_id),
    catalogue.statement,
    todayOnly ? readChanges() : readMonths(months),
    // Validated usage JSON is ASCII. Count bytes from SQLite's record headers
    // and deduplicate only device IDs, without sorting historical payloads.
    db.prepare(`SELECT total(octet_length(data)) AS chars, json_group_array(DISTINCT source) AS devices
      FROM usage WHERE account_id = ?`).bind(key.account_id)
  ]);
  const account = accounts.results[0];
  const own = keys.results.find(row => row.hash === key.hash)?.source;
  if (!account || !own) throw new HttpError(401, 'signed_out');

  // A device that uploads for itself is the authority on its own usage, and one left out does not count.
  const leftOut = JSON.parse(account.left_out);
  const signedIn = keys.results.map(row => row.source).filter(source => source !== own);
  const ignored = new Set([...signedIn, ...leftOut]);
  const sources = [...upload.sources].filter(([source]) => source === own || !ignored.has(source));

  catalogue.apply(prices.results[0]);
  // Replace only existing date keys. Their byte delta is identical in the
  // full month and its projection. New devices and price changes need all days.
  let results = usage.results;
  const partial = account.base && account.price_rev === priceRev()
    && sources.every(([source]) => results.some(row => row.source === source && row.data));
  if (partial) results = results.filter(row => row.data);
  else if (account.base) results = (await readMonths(months).all()).results;
  const extra = new Set();
  for (const [, days] of sources) for (const date of days.keys()) {
    const month = date.slice(0, 7);
    if (!months.has(month)) extra.add(month);
  }
  if (extra.size) {
    results.push(...(await readMonths(extra).all()).results);
    for (const month of extra) months.add(month);
  }
  const rows = parseRows(results);

  const changedRows = new Set();
  const changedDates = new Set();
  const rewritten = { before: 0, after: 0 };
  const oldBefore = addDays(today, -OLD_DAY);
  let growth = 0;
  for (const [source, days] of sources) {
    for (const [date, day] of days) {
      const month = date.slice(0, 7);
      const dayOfMonth = date.slice(8);
      let row = rows.find(item => item.source === source && item.month === month);
      const before = row?.data[dayOfMonth];
      const empty = !Object.keys(day[0]).length;
      if (empty ? !before : before && (JSON.stringify(before) === JSON.stringify(day) || saysLess(day, before))) continue;
      if (!row) rows.push(row = { source, month, data: {} });
      if (empty) delete row.data[dayOfMonth];
      else row.data[dayOfMonth] = day;
      changedRows.add(row);
      changedDates.add(date);
      growth += tokensOf(day) - tokensOf(before);
      if (before && date < oldBefore) {
        rewritten.before += tokensOf(before);
        rewritten.after += tokensOf(day);
      }
    }
  }
  const nextUploadAfter = Number(account.interval) || DEFAULT_INTERVAL;
  if (!changedRows.size) return { changedDays: 0, status: account.status, leftOut, signedIn, nextUploadAfter };

  const log = JSON.parse(account.upload_log);
  const tag = own.slice(0, 8);
  checkSpacing(log, tag, now);
  log.push([now, tag, changedDates.size, growth]);

  const written = [...changedRows].map(({ source, month, data }) => ({ source, month, text: JSON.stringify(data) }));
  const stored = storage.chars + written.reduce((sum, row) => sum + row.text.length, 0)
    - results.reduce((sum, row) => sum + (written.some(next => next.source === row.source && next.month === row.month) ? row.data.length : 0), 0);
  const devices = new Set(JSON.parse(storage.devices));
  for (const row of written) devices.add(row.source);
  if (stored > MAX_STORED_CHARS || devices.size > MAX_SOURCES) {
    throw new HttpError(413, 'account_full');
  }

  const merged = mergeRows(rows);
  const changedMonths = new Set([...changedDates].map(date => date.slice(0, 7)));
  const byMonth = JSON.parse(account.by_month);
  const figures = accountFigures(byMonth, merged, changedMonths, today, partial && JSON.parse(account.base));

  const allTime = JSON.parse(account.all_time);
  for (const [source] of sources) {
    if (upload.allTime.has(source)) allTime[source] = upload.allTime.get(source);
    else delete allTime[source];
  }

  const found = await reviewReasons({
    merged, changed: changedDates, rewritten, today, total: figures.all_t,
    missingMonths: Object.keys(byMonth).filter(month => (partial || !months.has(month)) && byMonth[month].t[0] > 0),
    async readMonth(month) {
      const { results } = await db.prepare('SELECT source, month, data FROM usage WHERE account_id = ? AND month = ?')
        .bind(account.id, month).all();
      return mergeRows(parseRows(results));
    }
  });
  const reasons = holdFor(JSON.parse(account.reasons), JSON.parse(account.cleared), found);
  const status = account.status === 'ok' && reasons.length ? 'review' : account.status;

  // Another device may have rolled the counter forward while this upload was in flight.
  const requestDay = localDay(now, 0);
  const utcDay = account.uploads_day > requestDay ? account.uploads_day : requestDay;
  const usedToday = changedDates.has(today);
  const topTool = Object.entries(merged.get(today)?.[0] || {}).sort((a, b) => b[1][0] - a[1][0])[0]?.[0] || '';
  const [{ meta }] = await db.batch([
    updateAccount(db, account, {
      ...figures,
      // Months this upload did not touch may have other prices; '' has refresh() do them all.
      price_rev: account.price_rev === figures.price_rev || account.by_month === '{}' ? figures.price_rev : '',
      all_time: JSON.stringify(allTime), status, reasons: JSON.stringify(reasons.slice(-MAX_REASONS)),
      utc_offset: upload.offset, updated_at: now,
      ...(account.show_live && usedToday ? { live_at: now, live_tool: topTool } : {}),
      upload_log: JSON.stringify(log.slice(-LOG_ENTRIES)),
      uploads_day: utcDay, uploads_n: account.uploads_day === utcDay ? account.uploads_n + 1 : 1
    }, key.hash),
    // The account may have been deleted since it was read; leave nothing behind.
    ...written.map(({ source, month, text }) => text === '{}'
      ? db.prepare('DELETE FROM usage WHERE account_id = ? AND source = ? AND month = ?').bind(account.id, source, month)
      : db.prepare(`INSERT INTO usage (account_id, source, month, data)
      SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM accounts WHERE id = ?1)
      ON CONFLICT (account_id, month, source) DO UPDATE SET data = ${partial ? 'json_patch(usage.data, excluded.data)' : 'excluded.data'}`)
      .bind(account.id, source, month, text))
  ]);
  if (!meta.changes) throw new HttpError(401, 'signed_out');
  return { changedDays: changedDates.size, status, leftOut, signedIn, nextUploadAfter };
}

export async function handleUpload(request, env, key, now) {
  const db = env.LEADERBOARD;
  const upload = parseUpload(await readJson(request, MAX_BODY_BYTES), now);
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await store(db, key, upload, now);
    } catch (error) {
      if (!isRaceLost(error)) throw error;
      if (attempt === 4) throw new HttpError(503, 'busy', { retryAfter: 30 });
    }
  }
}
