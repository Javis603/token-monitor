import { HttpError, bearer, readJson, sha256 } from './http.js';
import { PRICE_REV } from './prices.js';
import { reviewReasons } from './review.js';
import { addDays, addSummaries, localDay, mergeRows, parseUpload, summarize, weekStart } from './usage.js';

export const DEFAULT_INTERVAL = 900;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MIN_SPACING_SECONDS = 60;
const MAX_PER_HOUR = 12;
const LOG_ENTRIES = 40;
const MAX_REASONS = 50;
const OLD_DAY = 7;
const HOUR_MS = 3_600_000;

export async function requireKey(request, db) {
  const hash = await sha256(bearer(request));
  const key = await db.prepare('SELECT hash, account_id, source FROM keys WHERE hash = ?').bind(hash).first();
  if (!key) throw new HttpError(401, 'signed_out');
  return key;
}

export async function uploadInterval(db) {
  const row = await db.prepare("SELECT value FROM meta WHERE key = 'interval'").first();
  return Number(row?.value) || DEFAULT_INTERVAL;
}

export const putMeta = (db, key, value) => db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(key, String(value));

// Asks the next run of the rebuild job to rank someone new without delay.
export const announceMember = (db, now) => putMeta(db, 'joined_at', now);

function checkSpacing(log, tag, now) {
  const own = log.filter(entry => entry[1] === tag);
  const last = own.at(-1)?.[0] || 0;
  let wait = last + MIN_SPACING_SECONDS * 1000 - now;
  const lastHour = own.filter(entry => entry[0] > now - HOUR_MS);
  if (lastHour.length >= MAX_PER_HOUR) wait = Math.max(wait, lastHour.at(-MAX_PER_HOUR)[0] + HOUR_MS - now);
  if (wait > 0) throw new HttpError(429, 'too_often', { retryAfter: Math.ceil(wait / 1000) });
}

export const parseRows = (results) => results.map(row => ({ ...row, data: JSON.parse(row.data) }));

// Everything on the account row that follows from its usage rows. `merged` must
// cover the current month and week plus every month listed in `months`.
export function accountFigures(byMonth, merged, months, today) {
  const next = { ...byMonth };
  for (const month of months) {
    const days = [...merged].filter(([date]) => date.startsWith(month)).map(([, day]) => day);
    if (days.length) next[month] = { ...summarize(days), d: days.length };
    else delete next[month];
  }
  const monday = weekStart(today);
  const month = today.slice(0, 7);
  const day = summarize(merged.has(today) ? [merged.get(today)] : []);
  const week = summarize([...merged].filter(([date]) => date >= monday && date <= today).map(([, value]) => value));
  const all = addSummaries(Object.values(next));
  const current = next[month] || summarize([]);
  const figures = { by_month: JSON.stringify(next), recent: JSON.stringify({ day, week }), price_rev: PRICE_REV };
  for (const [prefix, key, { t }] of [['day', today, day], ['week', monday, week], ['month', month, current], ['all', null, all]]) {
    if (key) figures[`${prefix}_key`] = key;
    [figures[`${prefix}_t`], figures[`${prefix}_c`], figures[`${prefix}_o`], figures[`${prefix}_u`]] = t;
  }
  return figures;
}

// `rev` turns NULL when another upload got in first. The NOT NULL column then fails
// the statement, and D1 rolls the whole batch back.
export function updateAccount(db, account, columns) {
  const names = Object.keys(columns);
  return db.prepare(`UPDATE accounts SET rev = CASE WHEN rev = ? THEN rev + 1 END, ${
    names.map(name => `${name} = ?`).join(', ')} WHERE id = ?`)
    .bind(account.rev, ...Object.values(columns), account.id);
}

const tokensOf = (day) => day ? Object.values(day[1]).reduce((sum, row) => sum + row[0], 0) : 0;

async function store(db, key, upload, now) {
  const [accounts, keys] = await db.batch([
    db.prepare(`SELECT id, rev, status, reasons, cleared, by_month, upload_log, uploads_day, uploads_n, show_live, day_key, utc_offset, updated_at
      FROM accounts WHERE id = ?`).bind(key.account_id),
    db.prepare('SELECT source FROM keys WHERE account_id = ?').bind(key.account_id)
  ]);
  const account = accounts.results[0];
  if (!account) throw new HttpError(401, 'signed_out');

  // A device that uploads for itself is the authority on its own usage.
  const signedIn = new Set(keys.results.map(row => row.source));
  const sources = [...upload.sources].filter(([source]) => source === key.source || !signedIn.has(source));

  const today = localDay(now, upload.offset);
  const touched = new Set(sources.flatMap(([, days]) => [...days.keys()].map(date => date.slice(0, 7))));
  const months = [...new Set([...touched, today.slice(0, 7), weekStart(today).slice(0, 7)])];
  const { results } = await db.prepare(`SELECT source, month, data FROM usage
    WHERE account_id = ? AND month IN (${months.map(() => '?').join(',')})`).bind(account.id, ...months).all();
  const rows = parseRows(results);

  const changedRows = new Set();
  const changedDates = new Set();
  const rewritten = { before: 0, after: 0 };
  const oldBefore = addDays(today, -OLD_DAY);
  let growth = 0;
  for (const [source, days] of sources) {
    const known = new Set(rows.filter(row => row.source === source).map(row => row.month));
    for (const [date, day] of days) {
      const month = date.slice(0, 7);
      const dayOfMonth = date.slice(8);
      let row = rows.find(item => item.source === source && item.month === month);
      const before = row?.data[dayOfMonth];
      const empty = !Object.keys(day[0]).length;
      if (empty ? !before : JSON.stringify(before) === JSON.stringify(day)) continue;
      if (!row) rows.push(row = { source, month, data: {} });
      if (empty) delete row.data[dayOfMonth];
      else row.data[dayOfMonth] = day;
      changedRows.add(row);
      changedDates.add(date);
      growth += tokensOf(day) - tokensOf(before);
      if (known.has(month) && date < oldBefore) {
        rewritten.before += tokensOf(before);
        rewritten.after += tokensOf(day);
      }
    }
  }
  if (!changedRows.size) return { changedDays: 0, status: account.status };

  const log = JSON.parse(account.upload_log);
  const tag = key.source.slice(0, 8);
  checkSpacing(log, tag, now);
  log.push([now, tag, changedDates.size, growth]);

  const merged = mergeRows(rows);
  const changedMonths = new Set([...changedDates].map(date => date.slice(0, 7)));
  const figures = accountFigures(JSON.parse(account.by_month), merged, changedMonths, today);

  const cleared = new Set(JSON.parse(account.cleared));
  const reasons = new Set(JSON.parse(account.reasons));
  for (const reason of reviewReasons({ merged, changed: changedDates, rewritten, today })) {
    if (!cleared.has(reason)) reasons.add(reason);
  }
  const status = account.status === 'ok' && reasons.size ? 'review' : account.status;

  const utcDay = localDay(now, 0);
  const usedToday = changedDates.has(today);
  const topTool = Object.entries(merged.get(today)?.[0] || {}).sort((a, b) => b[1][0] - a[1][0])[0]?.[0] || '';
  await db.batch([
    updateAccount(db, account, {
      ...figures, status, reasons: JSON.stringify([...reasons].slice(-MAX_REASONS)),
      utc_offset: upload.offset, updated_at: now,
      ...(account.show_live && usedToday ? { live_at: now, live_tool: topTool } : {}),
      upload_log: JSON.stringify(log.slice(-LOG_ENTRIES)),
      uploads_day: utcDay, uploads_n: account.uploads_day === utcDay ? account.uploads_n + 1 : 1
    }),
    ...(!account.updated_at && status === 'ok' ? [announceMember(db, now)] : []),
    // The account may have been deleted since it was read; leave nothing behind.
    ...[...changedRows].map(({ source, month, data }) => db.prepare(`INSERT INTO usage (account_id, source, month, data)
      SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM accounts WHERE id = ?1)
      ON CONFLICT (account_id, month, source) DO UPDATE SET data = excluded.data`)
      .bind(account.id, source, month, JSON.stringify(data)))
  ]);
  return { changedDays: changedDates.size, status };
}

export async function handleUpload(request, env, now) {
  const db = env.LEADERBOARD;
  const key = await requireKey(request, db);
  const upload = parseUpload(await readJson(request, MAX_BODY_BYTES), now);
  for (let attempt = 1; ; attempt += 1) {
    try {
      const result = await store(db, key, upload, now);
      return { ...result, nextUploadAfter: await uploadInterval(db) };
    } catch (error) {
      if (!/NOT NULL constraint failed: accounts\.rev/.test(String(error?.message))) throw error;
      if (attempt === 4) throw new HttpError(503, 'busy', { retryAfter: 30 });
    }
  }
}
