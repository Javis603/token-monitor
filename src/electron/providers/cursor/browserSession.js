// @ts-check
'use strict';

const crypto = require('node:crypto');
const { cursorSessionClaims } = require('../../../shared/providers/cursor/auth');

// Cursor's own CLI sign-in. These are internal client endpoints without a
// published contract, so the pasted browser cookie stays available beside it.
const LOGIN_URL = 'https://cursor.com/loginDeepControl';
const POLL_URL = 'https://api2.cursor.sh/auth/poll';
const TOKEN_URL = 'https://api2.cursor.sh/oauth/token';
// Public client id shared by Cursor's own clients, not a secret.
const CLIENT_ID = 'KbZUR41cY7W6zRSdpSUJ7I7mLYBKOCmB';
const RENEWAL_LEAD_MS = 7 * 24 * 60 * 60_000;
const MAX_POLL_FAILURES = 5;

/** @param {'CANCELLED' | 'TIMEOUT' | 'BROWSER_UNAVAILABLE' | 'NETWORK' | 'LOGIN_FAILED'} code */
function loginError(code) {
  return Object.assign(new Error(code), { code });
}

/** @param {number} ms @param {AbortSignal} signal */
function pause(ms, signal) {
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve(undefined);
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
  });
}

/**
 * Sign in on Cursor's website and return the access token it approves. Errors
 * carry a fixed code only: the poll URL contains the PKCE verifier.
 * @param {{fetch: typeof globalThis.fetch, openExternal: (url: string) => Promise<unknown> | unknown, signal?: AbortSignal,
 * timeoutMs?: number, pollIntervalMs?: number, requestTimeoutMs?: number}} options
 * @returns {Promise<string>}
 */
async function runCursorBrowserLogin({ fetch, openExternal, signal, timeoutMs = 5 * 60_000, pollIntervalMs = 2_000, requestTimeoutMs = 15_000 }) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const throwIfStopped = () => {
    if (signal?.aborted) throw loginError('CANCELLED');
    if (deadline.aborted) throw loginError('TIMEOUT');
  };
  throwIfStopped();
  const uuid = crypto.randomUUID();
  const verifier = crypto.randomBytes(32).toString('base64url');
  const loginUrl = new URL(LOGIN_URL);
  loginUrl.search = new URLSearchParams({
    challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    uuid, mode: 'login', redirectTarget: 'cli'
  }).toString();
  // Windows can keep this pending while it asks which app opens links.
  /** @type {() => void} */
  let stop = () => {};
  const stopped = new Promise(resolve => { stop = () => resolve(undefined); });
  active.addEventListener('abort', stop, { once: true });
  try { await Promise.race([openExternal(loginUrl.toString()), stopped]); }
  catch { throw loginError('BROWSER_UNAVAILABLE'); }
  finally { active.removeEventListener('abort', stop); }
  throwIfStopped();

  const pollUrl = `${POLL_URL}?${new URLSearchParams({ uuid, verifier })}`;
  let failures = 0;
  for (;;) {
    await pause(pollIntervalMs, active);
    throwIfStopped();
    let response;
    let body;
    try {
      response = await fetch(pollUrl, {
        headers: { Accept: 'application/json' }, credentials: 'omit', redirect: 'error',
        signal: AbortSignal.any([active, AbortSignal.timeout(requestTimeoutMs)])
      });
      if (response.ok && response.status !== 202) body = await response.json();
    } catch {
      throwIfStopped();
    }
    throwIfStopped();
    // Cursor answers 404 until the user approves the sign-in.
    if (response?.status === 404 || response?.status === 202) { failures = 0; continue; }
    if (body !== undefined) {
      if (typeof body?.accessToken !== 'string' || !cursorSessionClaims(body.accessToken)) throw loginError('LOGIN_FAILED');
      return body.accessToken;
    }
    if (response && !response.ok && response.status < 500 && response.status !== 429) throw loginError('LOGIN_FAILED');
    if (++failures >= MAX_POLL_FAILURES) throw loginError('NETWORK');
  }
}

/**
 * Browser cookies belong to the browser's session and cannot be renewed here.
 * Short sessions renew at half-life so one missed attempt does not lose them.
 * @param {string} sessionToken @param {number} now
 */
function isCursorSessionRenewalDue(sessionToken, now) {
  const claims = cursorSessionClaims(sessionToken);
  if (!claims?.expiresAt || claims.type === 'web') return false;
  const lifetime = claims.issuedAt ? claims.expiresAt - claims.issuedAt : Infinity;
  return claims.expiresAt - now <= Math.min(RENEWAL_LEAD_MS, lifetime / 2);
}

/**
 * Cursor's access token doubles as its refresh token; renewal returns only a
 * new access token. An ended session is reported in a 200 body.
 * @param {string} sessionToken
 * @param {{fetch: typeof globalThis.fetch, requestTimeoutMs?: number}} options
 * @returns {Promise<{status: 'renewed', accessToken: string} | {status: 'ended' | 'unavailable'}>}
 */
async function renewCursorSession(sessionToken, { fetch, requestTimeoutMs = 15_000 }) {
  const current = cursorSessionClaims(sessionToken);
  if (!current) return { status: 'unavailable' };
  try {
    const response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_type: 'refresh_token', client_id: CLIENT_ID, refresh_token: current.accessToken }),
      credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(requestTimeoutMs)
    });
    if (!response.ok) return { status: 'unavailable' };
    const body = await response.json();
    if (body?.shouldLogout === true) return { status: 'ended' };
    const next = cursorSessionClaims(body?.access_token);
    if (!next?.expiresAt || next.userId !== current.userId || next.expiresAt <= (current.expiresAt || 0)) return { status: 'unavailable' };
    return { status: 'renewed', accessToken: next.accessToken };
  } catch {
    return { status: 'unavailable' };
  }
}

module.exports = { runCursorBrowserLogin, isCursorSessionRenewalDue, renewCursorSession };
