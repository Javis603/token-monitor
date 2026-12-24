// What the signed-in person can do with their account.
import { HttpError, readJson } from './http.js';
import { PUBLIC_TAG, refresh, removeFromBoards } from './boards.js';
import { loadPrices } from './prices.js';
import { requireKey } from './upload.js';

export async function purgePublic(ctx) {
  const cleared = await ctx.cache?.purge({ tags: [PUBLIC_TAG] });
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

// Statements that remove everything stored for one device, whichever device sent it. `which`
// selects its account_id and source.
export const dropDevice = (db, which, ...values) => [
  db.prepare(`DELETE FROM usage WHERE (account_id, source) IN (${which})`).bind(...values),
  db.prepare(`UPDATE accounts SET rev = rev + 1, price_rev = '', all_time = json_remove(all_time, '$."' || gone.source || '"')
    FROM (${which}) AS gone WHERE accounts.id = gone.account_id`).bind(...values)
];

/** Counts again after dropDevice(). If this fails, the job that runs every minute does it. */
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
  const { account_id: id, source: own } = await requireKey(request, db);
  if (path === '' && request.method === 'GET') {
    const account = await db.prepare('SELECT login, name, status, reasons, show_live FROM accounts WHERE id = ?').bind(id).first();
    if (!account) throw new HttpError(401, 'signed_out');
    return { login: account.login, name: account.name, status: account.status, reasons: JSON.parse(account.reasons), showLive: Boolean(account.show_live) };
  }
  if (path === '' && request.method === 'PATCH') {
    const { showLive, leaveOut } = await readJson(request, 1024);
    if (leaveOut !== undefined) {
      if (!/^[a-f0-9]{32}$/.test(leaveOut) || leaveOut === own) throw new HttpError(400, 'invalid_setting');
      // Signed out as well: a device that uploads for itself would bring its usage back.
      await db.batch([db.prepare('DELETE FROM keys WHERE account_id = ? AND source = ?').bind(id, leaveOut),
        ...dropDevice(db, 'SELECT ? AS account_id, ? AS source', id, leaveOut)]);
      await recount(db, id, Date.now());
      return { leaveOut };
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
