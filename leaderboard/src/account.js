// What the signed-in person can do with their account.
import { HttpError, readJson } from './http.js';
import { PUBLIC_TAG, removeFromBoards } from './boards.js';
import { requireKey, uploadInterval } from './upload.js';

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

const deviceId = (hash) => hash.slice(0, 16);

export async function handleMe(request, env, ctx, path) {
  const db = env.LEADERBOARD;
  const key = await requireKey(request, db);
  const id = key.account_id;
  if (path === '' && request.method === 'GET') {
    const [accounts, keys] = await db.batch([
      db.prepare('SELECT login, name, status, reasons, show_live, updated_at, created_at FROM accounts WHERE id = ?').bind(id),
      db.prepare('SELECT hash, source, created_at FROM keys WHERE account_id = ? ORDER BY created_at').bind(id)
    ]);
    const account = accounts.results[0];
    if (!account) throw new HttpError(401, 'signed_out');
    return {
      id, login: account.login, name: account.name, joinedAt: account.created_at, lastUploadAt: account.updated_at || null,
      status: account.status, reasons: JSON.parse(account.reasons), showLive: Boolean(account.show_live),
      devices: keys.results.map(row => ({ id: deviceId(row.hash), source: row.source, signedInAt: row.created_at, current: row.hash === key.hash })),
      nextUploadAfter: await uploadInterval(db)
    };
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
  const device = /^\/devices\/([a-f0-9]{16})$/.exec(path)?.[1];
  if (device && request.method === 'DELETE') {
    await db.prepare('DELETE FROM keys WHERE account_id = ? AND substr(hash, 1, 16) = ?').bind(id, device).run();
    return { signedOut: true };
  }
  throw new HttpError(404, 'not_found');
}
