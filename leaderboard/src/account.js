// What the signed-in person can do with their account.
import { HttpError, readJson } from './http.js';
import { PUBLIC_TAG, removeFromBoards } from './boards.js';
import { requireKey } from './upload.js';

export async function unpublish(db, ctx, id) {
  await removeFromBoards(db, id);
  const cleared = await ctx.cache?.purge({ tags: [PUBLIC_TAG] });
  if (cleared && !cleared.success) console.error('Clearing public answers failed:', JSON.stringify(cleared.errors));
}

export async function deleteAccount(db, ctx, id) {
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO bans (id, created_at) SELECT id, ? FROM accounts WHERE id = ? AND status = 'hidden'").bind(Date.now(), id),
    db.prepare('DELETE FROM keys WHERE account_id = ?').bind(id),
    db.prepare('DELETE FROM logins WHERE account_id = ?').bind(id),
    db.prepare('DELETE FROM usage WHERE account_id = ?').bind(id),
    db.prepare('DELETE FROM accounts WHERE id = ?').bind(id)
  ]);
  await unpublish(db, ctx, id);
}

export async function handleMe(request, env, ctx, path) {
  const db = env.LEADERBOARD;
  const { account_id: id } = await requireKey(request, db);
  if (path === '' && request.method === 'GET') {
    const account = await db.prepare('SELECT login, name, status, reasons, show_live FROM accounts WHERE id = ?').bind(id).first();
    if (!account) throw new HttpError(401, 'signed_out');
    return { login: account.login, name: account.name, status: account.status, reasons: JSON.parse(account.reasons), showLive: Boolean(account.show_live) };
  }
  if (path === '' && request.method === 'PATCH') {
    const { showLive } = await readJson(request, 1024);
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
