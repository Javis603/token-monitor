// What the signed-in person, and the maintainer, can do with an account.
import { HttpError, bearer, readJson, sameSecret } from './http.js';
import { PUBLIC_TAG, removeFromBoards } from './boards.js';
import { requireKey, uploadInterval } from './upload.js';

async function unpublish(db, ctx, id) {
  await removeFromBoards(db, id);
  await ctx.cache?.purge({ tags: [PUBLIC_TAG] });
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

export async function handleAdmin(request, env, ctx, path) {
  if (!await sameSecret(bearer(request), env.ADMIN_TOKEN)) throw new HttpError(401, 'unauthorized');
  const db = env.LEADERBOARD;
  if (path === '/review' && request.method === 'GET') {
    const { results } = await db.prepare(`SELECT id, login, status, reasons, all_t, updated_at, upload_log
      FROM accounts WHERE status <> 'ok' ORDER BY updated_at DESC LIMIT 100`).all();
    return { rows: results.map(row => ({ id: row.id, login: row.login, status: row.status, reasons: JSON.parse(row.reasons),
      tokens: row.all_t, updatedAt: row.updated_at, uploads: JSON.parse(row.upload_log) })) };
  }
  const id = Number(/^\/accounts\/(\d+)$/.exec(path)?.[1]);
  if (id && request.method === 'POST') {
    const { action } = await readJson(request, 1024);
    // Approving clears the reasons seen so far; new ones can still hold the account.
    const sql = {
      approve: `UPDATE accounts SET status = 'ok', cleared = (SELECT json_group_array(value) FROM
        (SELECT value FROM json_each(cleared) UNION SELECT value FROM json_each(reasons))), reasons = '[]' WHERE id = ?`,
      hide: "UPDATE accounts SET status = 'hidden' WHERE id = ?"
    }[action];
    if (!sql) throw new HttpError(400, 'invalid_action');
    const statements = [db.prepare(sql).bind(id)];
    if (action === 'approve') statements.push(db.prepare('DELETE FROM bans WHERE id = ?').bind(id));
    const [result] = await db.batch(statements);
    if (!result.meta.changes) throw new HttpError(404, 'not_found');
    if (action === 'hide') await unpublish(db, ctx, id);
    return { id, action };
  }
  throw new HttpError(404, 'not_found');
}
