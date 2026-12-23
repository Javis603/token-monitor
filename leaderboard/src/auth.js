// GitHub sign-in. The App never sees a GitHub token: it opens a browser, the person
// confirms the code both sides show, and the App then collects an upload-only key.
import { HttpError, bearer, hmac, json, randomToken, readJson, sameSecret, sha256 } from './http.js';
import { deleteAccount } from './account.js';
import { page } from './pages.js';

const PAIR_MS = 10 * 60_000;
const SESSION_MS = 10 * 60_000;
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const STATE_COOKIE = 'tm_state';
const SESSION_COOKIE = 'tm_session';

const encode = (value) => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value))))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const decode = (text) => JSON.parse(new TextDecoder().decode(
  Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0))));

async function seal(env, kind, value) {
  const body = encode(value);
  return `${body}.${await hmac(env.SESSION_SECRET, `${kind}:${body}`)}`;
}

async function unseal(env, kind, text, now) {
  const [body, signature] = String(text || '').split('.');
  if (!body || !await sameSecret(signature, await hmac(env.SESSION_SECRET, `${kind}:${body}`))) return null;
  const value = decode(body);
  return value.expires > now ? value : null;
}

const readCookie = (request, name) => (request.headers.get('cookie') || '').split(/;\s*/)
  .find(item => item.startsWith(`${name}=`))?.slice(name.length + 1);
const cookie = (name, value, seconds) => `${name}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Lax`;

const expired = (request) => page(request, text => ({ title: text.expired, body: [text.expiredBody] }), { status: 410 });

export async function startPairing(request, env, now) {
  const { source } = await readJson(request, 1024);
  if (!/^[a-f0-9]{32}$/.test(source || '')) throw new HttpError(400, 'invalid_source');
  const id = randomToken(16);
  const pollToken = randomToken();
  const letters = [...crypto.getRandomValues(new Uint8Array(6))].map(byte => CODE_LETTERS[byte % CODE_LETTERS.length]).join('');
  const code = `${letters.slice(0, 3)}-${letters.slice(3)}`;
  await env.LEADERBOARD.prepare('INSERT INTO pairings (id, poll_hash, code, source, expires_at) VALUES (?, ?, ?, ?, ?)')
    .bind(id, await sha256(pollToken), code, source, now + PAIR_MS).run();
  return { id, code, pollToken, url: `${new URL(request.url).origin}/pair/${id}`, expiresIn: PAIR_MS / 1000, pollEvery: 3 };
}

export async function claimPairing(request, env, id, now) {
  const db = env.LEADERBOARD;
  const pairing = await db.prepare('SELECT poll_hash, source, account_id FROM pairings WHERE id = ? AND expires_at > ?').bind(id, now).first();
  if (!pairing || await sha256(bearer(request)) !== pairing.poll_hash) throw new HttpError(404, 'expired');
  if (!pairing.account_id) return json(202, { pending: true });
  const key = randomToken();
  const hash = await sha256(key);
  // Deleting the pairing decides which of two simultaneous claims gets the key.
  const { meta } = await db.prepare('DELETE FROM pairings WHERE id = ?').bind(id).run();
  if (!meta.changes) throw new HttpError(404, 'expired');
  await db.batch([
    db.prepare('DELETE FROM keys WHERE account_id = ? AND source = ?').bind(pairing.account_id, pairing.source),
    db.prepare('INSERT INTO keys (hash, account_id, source, created_at) SELECT ?, id, ?, ? FROM accounts WHERE id = ?')
      .bind(hash, pairing.source, now, pairing.account_id)
  ]);
  return json(200, { key });
}

async function toGitHub(request, env, next, now) {
  const nonce = randomToken(16);
  const state = await seal(env, 'state', { next, nonce, expires: now + SESSION_MS });
  const target = new URL('https://github.com/login/oauth/authorize');
  target.search = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID, redirect_uri: `${new URL(request.url).origin}/auth/callback`, state
  });
  return new Response(null, { status: 302, headers: { location: String(target), 'cache-control': 'no-store', 'set-cookie': cookie(STATE_COOKIE, nonce, SESSION_MS / 1000) } });
}

async function gitHubUser(env, code, redirect) {
  const token = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, code, redirect_uri: redirect })
  });
  const { access_token: accessToken } = token.ok ? await token.json() : {};
  if (!accessToken) return null;
  const response = await fetch('https://api.github.com/user', {
    headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${accessToken}`, 'user-agent': 'token-monitor-leaderboard' }
  });
  const user = response.ok ? await response.json() : {};
  if (!Number.isSafeInteger(user.id) || typeof user.login !== 'string') return null;
  return { id: user.id, login: user.login, name: String(user.name || '').slice(0, 80) };
}

export async function gitHubCallback(request, env, now) {
  const url = new URL(request.url);
  const state = await unseal(env, 'state', url.searchParams.get('state'), now);
  if (!state || !await sameSecret(state.nonce, readCookie(request, STATE_COOKIE))) return expired(request);
  const code = url.searchParams.get('code');
  const user = code && await gitHubUser(env, code, `${url.origin}/auth/callback`);
  if (!user) return page(request, text => ({ title: text.failed, body: [text.expiredBody] }), { status: 400 });
  const session = await seal(env, 'session', { ...user, expires: now + SESSION_MS });
  const headers = new Headers({ location: state.next, 'cache-control': 'no-store' });
  headers.append('set-cookie', cookie(SESSION_COOKIE, session, SESSION_MS / 1000));
  headers.append('set-cookie', cookie(STATE_COOKIE, '', 0));
  return new Response(null, { status: 302, headers });
}

const signedInUser = (request, env, now) => unseal(env, 'session', readCookie(request, SESSION_COOKIE), now);

function requireSameOrigin(request) {
  if (request.headers.get('origin') !== new URL(request.url).origin) throw new HttpError(403, 'cross_site');
}

async function join(db, id, user, now) {
  const [updated] = await db.batch([
    db.prepare('UPDATE pairings SET account_id = ? WHERE id = ? AND account_id IS NULL AND expires_at > ?').bind(user.id, id, now),
    db.prepare(`INSERT INTO accounts (id, login, login_key, name, name_key, created_at, signed_in_at, status)
      SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?6, CASE WHEN EXISTS (SELECT 1 FROM bans WHERE id = ?1) THEN 'hidden' ELSE 'ok' END
      WHERE EXISTS (SELECT 1 FROM pairings WHERE id = ?7 AND account_id = ?1)
      ON CONFLICT (id) DO UPDATE SET login = excluded.login, login_key = excluded.login_key,
        name = excluded.name, name_key = excluded.name_key, signed_in_at = excluded.signed_in_at`)
      .bind(user.id, user.login, user.login.toLowerCase(), user.name, user.name.toLowerCase(), now, id)
  ]);
  return updated.meta.changes > 0;
}

export async function pairPage(request, env, id, now) {
  const db = env.LEADERBOARD;
  const pairing = await db.prepare('SELECT code FROM pairings WHERE id = ? AND account_id IS NULL AND expires_at > ?').bind(id, now).first();
  if (!pairing) return expired(request);
  const user = await signedInUser(request, env, now);
  if (!user) return toGitHub(request, env, `/pair/${id}`, now);
  if (request.method === 'POST') {
    requireSameOrigin(request);
    if (!await join(db, id, user, now)) return expired(request);
    return page(request, text => ({ title: text.done, body: [text.doneBody] }));
  }
  return page(request, text => ({
    title: text.confirmTitle, code: pairing.code,
    body: [text.sameCode, text.shares, text.signedInAs.replace('{login}', user.login)],
    actions: [{ path: `/pair/${id}`, label: text.confirm }]
  }));
}

// Lets someone who no longer has the computer remove their data.
export async function accountPage(request, env, action, now) {
  const db = env.LEADERBOARD;
  const user = await signedInUser(request, env, now);
  if (!user) return toGitHub(request, env, '/account', now);
  if (request.method === 'POST') {
    requireSameOrigin(request);
    if (action === 'delete') {
      await deleteAccount(db, user.id);
      return page(request, text => ({ title: text.deleted }), { headers: { 'set-cookie': cookie(SESSION_COOKIE, '', 0) } });
    }
    if (action === 'sign-out') {
      await db.prepare('DELETE FROM keys WHERE account_id = ?').bind(user.id).run();
      return page(request, text => ({ title: text.signedOut }));
    }
    throw new HttpError(404, 'not_found');
  }
  return page(request, text => ({
    title: text.manageTitle, body: [text.signedInAs.replace('{login}', user.login), text.manageBody],
    actions: [{ path: '/account/sign-out', label: text.signOut }, { path: '/account/delete', label: text.delete, danger: true }]
  }));
}
