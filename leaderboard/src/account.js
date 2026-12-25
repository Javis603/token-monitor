// What the signed-in person can do with their account.
import { HttpError, readJson } from './http.js';
import { PUBLIC_TAG, refresh, removeFromBoards } from './boards.js';
import { loadPrices } from './prices.js';
import { requireKey } from './upload.js';
import { isSource } from './usage.js';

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
    db.prepare('DELETE FROM accounts WHERE id = ?').bind(id),
    ...removeFromBoards(db, id)
  ]);
  await purgePublic(ctx);
}

// Statements that remove everything stored for some devices of one account, whichever device sent
// it. `which` selects their account_id and source, with numbered parameters as it is used twice.
export const dropDevices = (db, which, ...values) => [
  db.prepare(`DELETE FROM usage WHERE (account_id, source) IN (${which})`).bind(...values),
  db.prepare(`UPDATE accounts SET rev = rev + 1, price_rev = '', all_time = (SELECT json_group_object(kept.key, json(kept.value))
    FROM json_each(accounts.all_time) AS kept WHERE (accounts.id, kept.key) NOT IN (${which}))
    WHERE id IN (SELECT account_id FROM (${which}))`).bind(...values)
];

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

/** Counts again after dropDevices(). If this fails, the job that runs every minute does it. */
export async function recount(db, id, now) {
  try {
    await loadPrices(db);
    await refresh(db, [id], now);
  } catch (error) {
    console.error('Counting again failed:', error);
  }
}

export async function handleMe(request, env, ctx, path) {
  const db = env.LEADERBOARD;
  const { account_id: id, hash } = await requireKey(request, db);
  if (path === '' && request.method === 'GET') {
    const account = await db.prepare('SELECT login, name, status, reasons, show_live, left_out FROM accounts WHERE id = ?').bind(id).first();
    if (!account) throw new HttpError(401, 'signed_out');
    return { login: account.login, name: account.name, status: account.status, reasons: JSON.parse(account.reasons), showLive: Boolean(account.show_live), leftOut: JSON.parse(account.left_out) };
  }
  if (path === '' && request.method === 'PATCH') {
    const { showLive, ...devices } = await readJson(request, 8192);
    if (showLive === undefined) {
      const choice = deviceChoice(devices);
      const done = await db.batch([...chooseDevices(db, hash, choice),
        db.prepare('SELECT left_out FROM accounts WHERE id = (SELECT account_id FROM keys WHERE hash = ?)').bind(hash)]);
      const [account] = done.at(-1).results;
      if (!account) throw new HttpError(401, 'signed_out');
      if (choice.leaveOut.length) await recount(db, id, Date.now());
      return { leftOut: JSON.parse(account.left_out) };
    }
    if (typeof showLive !== 'boolean') throw new HttpError(400, 'invalid_setting');
    await db.prepare('UPDATE accounts SET show_live = ?, live_at = 0 WHERE id = ?').bind(Number(showLive), id).run();
    return { showLive };
  }
  if (path === '' && request.method === 'DELETE') {
    await deleteAccount(db, ctx, id);
    return { deleted: true };
  }
  throw new HttpError(404, 'not_found');
}
