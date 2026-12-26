// What the signed-in person can do with their account.
import { HttpError, limitAccount, readJson } from './http.js';
import { PUBLIC_TAG, refresh, removeFromBoards } from './boards.js';
import { loadPrices } from './prices.js';
import { isSource } from './usage.js';

// What the App with the key ?1 has to know about its account's devices: those left out, and the
// others that upload for themselves.
const DEVICES = `left_out, (SELECT json_group_array(source) FROM keys WHERE account_id = accounts.id AND hash <> ?1 AND choice = '') AS signed_in
  FROM accounts WHERE id = (SELECT account_id FROM keys WHERE hash = ?1)`;
const devicesIn = (row) => ({ leftOut: JSON.parse(row.left_out), signedIn: JSON.parse(row.signed_in) });

export async function purgePublic(ctx) {
  // What was asked for is done by now, so a failure here is no reason to answer with an error.
  const cleared = await ctx.cache?.purge({ tags: [PUBLIC_TAG] }).catch(error => ({ success: false, errors: [String(error)] }));
  if (cleared && !cleared.success) console.error('Clearing public answers failed:', JSON.stringify(cleared.errors));
}

export async function deleteAccount(db, ctx, id) {
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO bans (id, created_at) SELECT id, ? FROM accounts WHERE id = ? AND status = 'hidden'").bind(Date.now(), id),
    db.prepare('DELETE FROM keys WHERE account_id = ?').bind(id),
    db.prepare('DELETE FROM logins WHERE account_id = ?').bind(id),
    db.prepare('DELETE FROM usage WHERE account_id = ?').bind(id),
    // Remove the index entry before deleting its owner (see invalidate_orphaned_ranks).
    ...removeFromBoards(db, id),
    db.prepare('DELETE FROM accounts WHERE id = ?').bind(id)
  ]);
  await purgePublic(ctx);
}

// Statements that remove everything stored for some devices of one account, whichever device sent
// it. `which` selects their account_id and source, with numbered parameters as it is used twice.
const dropDevices = (db, which, ...values) => [
  db.prepare(`DELETE FROM usage WHERE (account_id, source) IN (${which})`).bind(...values),
  db.prepare(`UPDATE accounts SET rev = rev + 1, price_rev = '', live_at = 0, all_time = (SELECT json_group_object(kept.key, json(kept.value))
    FROM json_each(accounts.all_time) AS kept WHERE (accounts.id, kept.key) NOT IN (${which}))
    WHERE id IN (SELECT account_id FROM (${which}))`).bind(...values)
];

// The device may no longer have every day it shared. Keep the eligible days
// in place, including any that another device sent on its behalf.
export function trimHistory(db, hash, since) {
  const mine = '(account_id, source) = (SELECT account_id, source FROM keys WHERE hash = ?1)';
  const month = since.slice(0, 7);
  return [
    db.prepare(`UPDATE usage SET data = (SELECT json_group_object(key, json(value))
        FROM json_each(usage.data) WHERE key >= ?3)
      WHERE ${mine} AND month = ?2 AND EXISTS (SELECT 1 FROM json_each(usage.data) WHERE key < ?3)`)
      .bind(hash, month, since.slice(8)),
    db.prepare(`DELETE FROM usage WHERE ${mine} AND (month < ?2 OR (month = ?2 AND data = '{}'))`).bind(hash, month),
    // All-time types can include days before the cutoff. Recount the summaries
    // even if the App has nothing new to upload.
    db.prepare(`UPDATE accounts SET price_rev = '', live_at = 0,
        all_time = json_remove(all_time, '$."' || mine.source || '"')
      FROM keys AS mine WHERE mine.hash = ? AND accounts.id = mine.account_id`).bind(hash)
  ];
}

/** The devices a request leaves out of the account, and those it includes again. */
export function deviceChoice({ leaveOut = [], include = [] }) {
  if (![leaveOut, include].every(list => Array.isArray(list) && list.every(isSource))) throw new HttpError(400, 'invalid_setting');
  return { leaveOut, include };
}

/**
 * Statements that store this choice for the account the key `hash` belongs to, and nothing once
 * that key is gone. A device left out loses its days and its key, and upload.js ignores what the
 * others send for it. The device with this key always counts.
 */
export function chooseDevices(db, hash, { leaveOut, include }) {
  const out = JSON.stringify(leaveOut);
  const which = 'SELECT mine.account_id, value AS source FROM keys AS mine, json_each(?2) WHERE mine.hash = ?1 AND value <> mine.source';
  return [
    db.prepare(`UPDATE accounts SET rev = rev + 1, left_out = (SELECT json_group_array(value)
        FROM (SELECT value FROM json_each(accounts.left_out) UNION SELECT value FROM json_each(?2))
        WHERE value NOT IN (SELECT value FROM json_each(?3) UNION SELECT source FROM keys WHERE hash = ?1))
      WHERE id = (SELECT account_id FROM keys WHERE hash = ?1)`).bind(hash, out, JSON.stringify(include)),
    ...(leaveOut.length ? [
      db.prepare(`DELETE FROM keys WHERE (account_id, source) IN (${which})`).bind(hash, out),
      ...dropDevices(db, which, hash, out)
    ] : [])
  ];
}

/**
 * Statements that give the device with the key `hash` another source, with everything stored for it.
 * The other devices know it by that one from now on, so what they already sent for it goes, and its
 * old name is left out. Asked again after a lost answer, they change nothing.
 */
function renameDevice(db, hash, source) {
  const mine = 'SELECT account_id, source FROM keys WHERE hash = ?1 AND source <> ?2';
  const account = `SELECT account_id FROM (${mine})`;
  return [
    ...['usage', 'keys'].map(table => `DELETE FROM ${table} WHERE source = ?2 AND account_id = (${account})`),
    `UPDATE usage SET source = ?2 WHERE (account_id, source) = (${mine})`,
    `UPDATE accounts SET rev = rev + 1, price_rev = '',
      all_time = (SELECT json_group_object(iif(key = mine.source, ?2, key), json(value)) FROM json_each(accounts.all_time) WHERE key <> ?2),
      left_out = (SELECT json_group_array(value) FROM (SELECT value FROM json_each(accounts.left_out) UNION SELECT mine.source) WHERE value <> ?2),
      starts = json_patch(starts, json_object(mine.source, NULL, ?2, json_extract(starts, '$."' || mine.source || '"')))
      FROM (${mine}) AS mine WHERE id = mine.account_id`,
    'UPDATE keys SET source = ?2 WHERE hash = ?1'
  ].map(sql => db.prepare(sql).bind(hash, source));
}

/** Counts again after the days of a device went. If this fails, the job that runs every minute does it. */
export async function recount(db, id, now) {
  try {
    await loadPrices(db);
    // An upload that got in between has only counted its own months.
    for (let attempt = 1, ids = [id]; attempt <= 4 && ids.length; attempt += 1) ids = await refresh(db, ids, now);
  } catch (error) {
    console.error('Counting again failed:', error);
  }
}

export async function handleMe(request, env, ctx, { account_id: id, hash }) {
  const db = env.LEADERBOARD;
  if (request.method === 'GET') {
    const account = await db.prepare(`SELECT login, name, status, reasons, show_live, starts, ${DEVICES}`).bind(hash).first();
    if (!account) throw new HttpError(401, 'signed_out');
    return { login: account.login, name: account.name, status: account.status, reasons: JSON.parse(account.reasons), showLive: Boolean(account.show_live), starts: JSON.parse(account.starts), ...devicesIn(account) };
  }
  if (request.method === 'PATCH') {
    const { showLive, source, ...devices } = await readJson(request, 8192);
    if (showLive === undefined) {
      if (source !== undefined && !isSource(source)) throw new HttpError(400, 'invalid_setting');
      const choice = deviceChoice(devices);
      await limitAccount(env, id);
      const done = await db.batch([...(source ? renameDevice(db, hash, source) : chooseDevices(db, hash, choice)),
        db.prepare(`SELECT ${DEVICES}`).bind(hash)]);
      const [account] = done.at(-1).results;
      if (!account) throw new HttpError(401, 'signed_out');
      if (source || choice.leaveOut.length) await recount(db, id, Date.now());
      return devicesIn(account);
    }
    if (typeof showLive !== 'boolean') throw new HttpError(400, 'invalid_setting');
    await db.prepare('UPDATE accounts SET show_live = ?, live_at = 0 WHERE id = ?').bind(Number(showLive), id).run();
    return { showLive };
  }
  await deleteAccount(db, ctx, id);
  return { deleted: true };
}
