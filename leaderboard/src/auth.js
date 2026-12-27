// Browser sign-in for the App, the way RFC 8252 describes for desktop programs: the
// App listens on a loopback port and opens /login, the person signs in with GitHub
// and continues, and the browser hands the App a one-time code. The code only works
// together with the PKCE verifier the App kept, and buys an upload-only key. The App
// never sees a GitHub token.
import { HttpError, bearer, hmac, limitAccount, randomToken, readJson, sameSecret, sha256 } from './http.js';
import { chooseDevices, deleteAccount, deviceChoice, recount } from './account.js';
import { TEXT, page } from './pages.js';
import { isSource } from './usage.js';

const CODE_MS = 60_000;
// The device that signed in longest ago makes room for one beyond these.
const MAX_KEYS = 30;
// Control and text-direction characters, which could disguise a name or its neighbours.
const DISGUISE = /[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const SESSION_MS = 10 * 60_000;
const STATE_COOKIE = 'tm_state';
const SESSION_COOKIE = 'tm_session';
const WEB_SIGN_IN = '/signin?state=';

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

// The App's request, rebuilt from checked values so nothing else can ride along.
function parseLogin(url) {
  const value = (name) => url.searchParams.get(name) || '';
  if (url.searchParams.has('recover') && value('recover') !== '1') return null;
  const port = Number(value('port'));
  if (!Number.isInteger(port) || port < 1024 || port > 65_535 || !/^[\w-]{16,128}$/.test(value('state'))
    || !/^[\w-]{43}$/.test(value('challenge')) || !isSource(value('source'))) return null;
  const login = { port, state: value('state'), challenge: value('challenge'), source: value('source'),
    ...(value('recover') === '1' ? { recover: '1' } : {}),
    ...(Object.hasOwn(TEXT, value('lang')) ? { lang: value('lang') } : {}) };
  return { ...login, path: `/login?${new URLSearchParams(login)}` };
}

// Only device choices can be honored, both when issuing a key and on its first use.
const onlyDeviceChoices = settings => Object.keys(settings).every(key => key === 'leaveOut' || key === 'include');
const isMembership = value => typeof value === 'string' && /^\d+-\d+$/.test(value);

export async function exchangeCode(request, env, now) {
  const { code, verifier, retire, recoverAccount, ...devices } = await readJson(request, 8192);
  if (typeof code !== 'string' || typeof verifier !== 'string') throw new HttpError(400, 'invalid_code');
  if (!onlyDeviceChoices(devices)) throw new HttpError(400, 'invalid_setting');
  if (retire !== undefined && (!isSource(retire?.source) || !isMembership(retire.account))) throw new HttpError(400, 'invalid_setting');
  if (recoverAccount !== undefined && !isMembership(recoverAccount)) throw new HttpError(400, 'invalid_setting');
  const choice = JSON.stringify(deviceChoice(devices));
  const db = env.LEADERBOARD;
  const key = randomToken();
  const [codeHash, hash] = [await sha256(code), await sha256(key)];
  const fitting = `FROM logins JOIN accounts ON accounts.id = logins.account_id
    WHERE code_hash = ?1 AND challenge = ?2 AND expires_at >= ?3
    AND (?6 IS NULL OR accounts.id || '-' || accounts.created_at = ?6)`;
  const fits = [codeHash, await challengeFor(verifier), now];
  // One batch, so signing out everywhere cannot fall between the code and its key. The code
  // goes whether or not the verifier fits.
  const done = await db.batch([
    db.prepare(`INSERT INTO keys (hash, account_id, source, created_at, choice) SELECT ?4, account_id, source, ?3, ?5 ${fitting}`).bind(...fits, hash, choice, recoverAccount ?? null),
    // Only the same membership can retire this computer's previous ID. Queue
    // an ordinary exclusion so a lost response never deletes anyone's days.
    ...(retire ? [db.prepare(`UPDATE keys SET choice = json_insert(choice, '$.leaveOut[#]', ?2)
      WHERE hash = ?1 AND source <> ?2 AND EXISTS (
        SELECT 1 FROM accounts WHERE id = keys.account_id AND id || '-' || created_at = ?3
      )`).bind(hash, retire.source, retire.account)] : []),
    db.prepare('DELETE FROM logins WHERE code_hash = ?').bind(codeHash),
    db.prepare('SELECT id, created_at FROM accounts WHERE id = (SELECT account_id FROM keys WHERE hash = ?)').bind(hash)
  ]);
  const [account] = done.at(-1).results;
  if (!account) throw new HttpError(400, 'invalid_code');
  // Tells the App whether this is the membership it knew: joining again after leaving is a new one.
  return { key, account: `${account.id}-${account.created_at}` };
}

/**
 * The upload key a request carries. Its first use shows that the App received it. Only then the
 * choices made while signing in take effect, so a sign-in that broke off changes nothing.
 */
export async function requireKey(request, db, now) {
  const key = await db.prepare('SELECT hash, account_id, source, choice FROM keys WHERE hash = ?').bind(await sha256(bearer(request))).first();
  if (!key) throw new HttpError(401, 'signed_out');
  if (key.choice) await startUsing(db, key, now);
  return key;
}

/**
 * Ends one device's sign-in. Its days stay, and the account's other devices can send for it from
 * now on. A key that was never used goes without its choices taking effect.
 */
export async function signOut(request, db) {
  const { meta } = await db.prepare('DELETE FROM keys WHERE hash = ?').bind(await sha256(bearer(request))).run();
  if (!meta.changes) throw new HttpError(401, 'signed_out');
  return { signedOut: true };
}

async function startUsing(db, { hash, account_id: id, choice }, now) {
  const devices = JSON.parse(choice);
  if (!onlyDeviceChoices(devices)) throw new HttpError(401, 'signed_out');
  try {
    await db.batch([
      // Turns NULL when another request with this key got here first. The NOT NULL column then
      // fails the whole batch rather than applying the same device choices twice.
      db.prepare("UPDATE keys SET choice = CASE WHEN choice <> '' THEN '' END WHERE hash = ?").bind(hash),
      // Signing in again on a device replaces its key.
      db.prepare('DELETE FROM keys WHERE hash <> ?1 AND (account_id, source) = (SELECT account_id, source FROM keys WHERE hash = ?1)').bind(hash),
      // The devices that signed in longest ago make room.
      db.prepare(`DELETE FROM keys WHERE hash IN (SELECT hash FROM keys WHERE hash <> ?1 AND choice = ''
        AND account_id = (SELECT account_id FROM keys WHERE hash = ?1) ORDER BY created_at DESC LIMIT -1 OFFSET ?2)`).bind(hash, MAX_KEYS - 1),
      // This also raises rev, so a relayed copy already on its way notices that this device now
      // speaks for itself.
      ...chooseDevices(db, hash, devices)
    ]);
  } catch (error) {
    if (!/NOT NULL constraint failed: keys\.choice/.test(String(error?.message))) throw error;
    return;
  }
  if (devices.leaveOut.length) await recount(db, id, now);
}

async function challengeFor(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// GitHub's half of PKCE. Only the service can work the verifier out from the nonce,
// so nothing extra has to be stored or sent to the browser.
const gitHubVerifier = (env, nonce) => hmac(env.SESSION_SECRET, `pkce:${nonce}`);

export async function toGitHub(request, env, next, now, chooseAccount = false) {
  const nonce = randomToken(16);
  const state = await seal(env, 'state', { next, nonce, expires: now + SESSION_MS });
  const target = new URL('https://github.com/login/oauth/authorize');
  target.search = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID, redirect_uri: `${new URL(request.url).origin}/auth/callback`, state,
    code_challenge: await challengeFor(await gitHubVerifier(env, nonce)), code_challenge_method: 'S256',
    ...(chooseAccount ? { prompt: 'select_account' } : {})
  });
  return new Response(null, { status: 302, headers: { location: String(target), 'cache-control': 'no-store', 'set-cookie': cookie(STATE_COOKIE, nonce, SESSION_MS / 1000) } });
}

async function gitHubUser(env, code, verifier, redirect) {
  const token = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, code, code_verifier: verifier, redirect_uri: redirect })
  });
  // GitHub reports a refused code with status 200 and an `error` name.
  const { access_token: accessToken, error } = token.ok ? await token.json() : {};
  if (!accessToken) {
    console.error('GitHub token exchange failed:', token.status, error);
    return null;
  }
  const response = await fetch('https://api.github.com/user', {
    headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${accessToken}`, 'user-agent': 'token-monitor-leaderboard' }
  });
  const user = response.ok ? await response.json() : {};
  if (!Number.isSafeInteger(user.id) || typeof user.login !== 'string') {
    console.error('GitHub profile request failed:', response.status);
    return null;
  }
  return { id: user.id, login: user.login, name: String(user.name || '').replace(DISGUISE, '').trim().slice(0, 80) };
}

export async function gitHubCallback(request, env, now) {
  const url = new URL(request.url);
  const state = await unseal(env, 'state', url.searchParams.get('state'), now);
  if (!state || !await sameSecret(state.nonce, readCookie(request, STATE_COOKIE))) return expired(request);
  const code = url.searchParams.get('code');
  // Someone who cancels on GitHub's page returns to the website as they left it.
  if (!code && state.next.startsWith(WEB_SIGN_IN)) return toWebsite(env, { state: state.next.slice(WEB_SIGN_IN.length) });
  const user = code && await gitHubUser(env, code, await gitHubVerifier(env, state.nonce), `${url.origin}/auth/callback`);
  if (!user) return page(request, text => ({ title: text.failed, body: [text.expiredBody] }), { status: 400 });
  const session = await seal(env, 'session', { ...user, expires: now + SESSION_MS });
  const headers = new Headers({ location: state.next, 'cache-control': 'no-store' });
  headers.append('set-cookie', cookie(SESSION_COOKIE, session, SESSION_MS / 1000));
  headers.append('set-cookie', cookie(STATE_COOKIE, '', 0));
  return new Response(null, { status: 302, headers });
}

export const signedInUser = (request, env, now) => unseal(env, 'session', readCookie(request, SESSION_COOKIE), now);

export function requireSameOrigin(request) {
  if (request.headers.get('origin') !== new URL(request.url).origin) throw new HttpError(403, 'cross_site');
}

export async function loginPage(request, env, now) {
  const url = new URL(request.url);
  const login = parseLogin(url);
  if (!login) return expired(request);
  const user = await signedInUser(request, env, now);
  if (!user || url.searchParams.has('switch')) return toGitHub(request, env, login.path, now, Boolean(user));
  if (request.method === 'GET') {
    return page(request, text => ({
      title: text.confirmTitle, user, lists: true,
      actions: [{ path: login.path, label: text.confirm, kind: 'primary' }], link: { path: `${login.path}&switch=1`, label: text.switchAccount }
    }), { formTarget: `http://127.0.0.1:${login.port}` });
  }
  requireSameOrigin(request);
  await limitAccount(env, user.id);
  const code = randomToken();
  const db = env.LEADERBOARD;
  await db.batch([
    // `rev` starts at the time, so a job still working for a deleted account cannot match the new one.
    db.prepare(`INSERT INTO accounts (id, login, login_key, name, name_key, created_at, signed_in_at, rev, status)
      SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?6, ?6, CASE WHEN EXISTS (SELECT 1 FROM bans WHERE id = ?1) THEN 'hidden' ELSE 'ok' END
      WHERE ?7 = 0
      ON CONFLICT (id) DO UPDATE SET login = excluded.login, login_key = excluded.login_key,
        name = excluded.name, name_key = excluded.name_key, signed_in_at = excluded.signed_in_at`)
      .bind(user.id, user.login, user.login.toLowerCase(), user.name, user.name.toLowerCase(), now, login.recover ? 1 : 0),
    // Recovery never enrolls or edits a different account. For an unknown
    // account the callback still completes, but its code cannot be exchanged.
    db.prepare(`INSERT INTO logins (code_hash, account_id, source, challenge, expires_at)
      SELECT ?1, id, ?3, ?4, ?5 FROM accounts WHERE id = ?2`)
      .bind(await sha256(code), user.id, login.source, login.challenge, now + CODE_MS)
  ]);
  return new Response(null, { status: 303, headers: {
    location: `http://127.0.0.1:${login.port}/callback?${new URLSearchParams({ code, state: login.state })}`,
    'cache-control': 'no-store', 'referrer-policy': 'no-referrer'
  } });
}

const toWebsite = (env, answer) => new Response(null, { status: 302, headers: {
  location: `${env.SITE_URL}#${new URLSearchParams(answer)}`, 'cache-control': 'no-store', 'set-cookie': cookie(SESSION_COOKIE, '', 0)
} });

// Tells the website who is reading, so it can show their own place. It gets no key and
// nothing is stored: changing an account takes the App or /account. The website
// recognises its own request by `state`.
export async function webSignIn(request, env, now) {
  const state = new URL(request.url).searchParams.get('state') || '';
  if (!/^[\w-]{16,64}$/.test(state)) return expired(request);
  const user = await signedInUser(request, env, now);
  if (!user) return toGitHub(request, env, WEB_SIGN_IN + state, now);
  return toWebsite(env, { state, id: user.id, login: user.login, name: user.name });
}

// Where the App sends the browser once it holds its key.
export async function joinedPage(request, env, now) {
  const user = await signedInUser(request, env, now);
  return page(request, text => ({
    title: text.joined, user, done: true, body: [text.joinedBody], link: { path: '/account', label: text.manageTitle }
  }));
}

// Lets someone who no longer has the computer remove their data.
export async function accountPage(request, env, ctx, action, now) {
  const db = env.LEADERBOARD;
  const user = await signedInUser(request, env, now);
  if (!user) return toGitHub(request, env, '/account', now);
  if (request.method === 'POST') {
    requireSameOrigin(request);
    if (action === 'delete') {
      await deleteAccount(db, ctx, user.id);
      return page(request, text => ({ title: text.deleted }), { headers: { 'set-cookie': cookie(SESSION_COOKIE, '', 0) } });
    }
    if (action === 'sign-out') {
      await db.batch(['keys', 'logins'].map(table => db.prepare(`DELETE FROM ${table} WHERE account_id = ?`).bind(user.id)));
      return page(request, text => ({ title: text.signedOut }));
    }
    throw new HttpError(404, 'not_found');
  }
  return page(request, text => ({
    title: text.manageTitle, user, body: [text.manageBody],
    actions: [{ path: '/account/sign-out', label: text.signOut }, { path: '/account/delete', label: text.delete, kind: 'danger' }]
  }));
}
