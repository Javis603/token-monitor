// @ts-check
'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');
const { runCursorBrowserLogin, isCursorSessionRenewalDue, renewCursorSession } = require('../../src/electron/providers/cursor/browserSession');
const { createCursorAccountService } = require('../../src/electron/providers/cursor/accountService');
const cursorAuth = require('../../src/shared/providers/cursor/auth');

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 23);

/** @param {{user?: string, issued?: number, expires?: number, type?: string}} [claims] */
function jwt({ user = 'user_01A', issued = NOW, expires = NOW + 60 * DAY, type = 'session' } = {}) {
  const payload = { sub: `auth0|${user}`, time: String(issued / 1000), exp: expires / 1000, type };
  return `header.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.signature`;
}
/** @param {string} token */
const stored = token => cursorAuth.normalizeCursorSessionToken(token);
/** @param {number} status @param {unknown} [body] */
const reply = (status, body = {}) => new Response(JSON.stringify(body), { status });
/** @param {(url: URL, init?: RequestInit) => Response | Promise<Response>} handler */
const fetchWith = handler => /** @type {typeof fetch} */ (async (url, init) => handler(new URL(String(url)), init));

test('browser sign-in waits for approval with a matching PKCE verifier', async () => {
  let opened = new URL('https://invalid');
  const replies = [reply(404), reply(503), reply(200, { accessToken: jwt(), refreshToken: jwt() })];
  const token = await runCursorBrowserLogin({
    pollIntervalMs: 1,
    openExternal: url => { opened = new URL(url); },
    fetch: fetchWith((url, init) => {
      assert.equal(url.origin + url.pathname, 'https://api2.cursor.sh/auth/poll');
      assert.equal(init?.credentials, 'omit');
      assert.equal(url.searchParams.get('uuid'), opened.searchParams.get('uuid'));
      const verifier = url.searchParams.get('verifier') || '';
      assert.equal(crypto.createHash('sha256').update(verifier).digest('base64url'), opened.searchParams.get('challenge'));
      assert.ok(!opened.toString().includes(verifier));
      return /** @type {Response} */ (replies.shift());
    })
  });
  assert.equal(token, jwt());
  assert.equal(opened.origin + opened.pathname, 'https://cursor.com/loginDeepControl');
});

test('browser sign-in reports fixed codes without exposing the poll URL', async t => {
  // Deadline timers are unref'd, and a browser launch that never settles leaves nothing else to wait on.
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const pending = fetchWith(() => reply(404));
  const open = () => {};
  const cancelled = new AbortController();
  const cases = [
    ['BROWSER_UNAVAILABLE', { fetch: pending, openExternal: () => { throw new Error('no browser'); } }],
    ['LOGIN_FAILED', { fetch: fetchWith(() => reply(403)), openExternal: open }],
    ['LOGIN_FAILED', { fetch: fetchWith(() => reply(200, { accessToken: 'opaque' })), openExternal: open }],
    ['NETWORK', { fetch: fetchWith(url => { throw new Error(url.toString()); }), openExternal: open }],
    ['TIMEOUT', { fetch: pending, openExternal: open, timeoutMs: 30 }],
    ['CANCELLED', { fetch: pending, openExternal: () => { cancelled.abort(); }, signal: cancelled.signal }],
    ['TIMEOUT', { fetch: pending, openExternal: () => new Promise(() => {}), timeoutMs: 30 }]
  ];
  for (const [code, options] of cases) {
    await assert.rejects(runCursorBrowserLogin({ pollIntervalMs: 1, .../** @type {any} */ (options) }),
      error => error instanceof Error && error.message === code && /** @type {any} */ (error).code === code);
  }
});

test('renewal is due a week early, at half-life for short sessions, and never for browser cookies', () => {
  const due = (/** @type {Parameters<typeof jwt>[0]} */ claims, /** @type {number} */ now) => isCursorSessionRenewalDue(stored(jwt(claims)), now);
  assert.equal(due({}, NOW + 52 * DAY), false);
  assert.equal(due({}, NOW + 53 * DAY), true);
  assert.equal(due({ expires: NOW + HOUR }, NOW + 0.4 * HOUR), false);
  assert.equal(due({ expires: NOW + HOUR }, NOW + 0.5 * HOUR), true);
  assert.equal(due({ type: 'web' }, NOW + 59 * DAY), false);
  assert.equal(isCursorSessionRenewalDue('opaque', NOW), false);
});

test('renewal accepts only a longer session for the same user', async () => {
  const current = jwt({ expires: NOW + DAY });
  const run = (/** @type {Response} */ response) => renewCursorSession(stored(current), { fetch: fetchWith((url, init) => {
    assert.equal(url.toString(), 'https://api2.cursor.sh/oauth/token');
    assert.equal(JSON.parse(String(init?.body)).refresh_token, current);
    return response;
  }) });
  assert.deepEqual(await run(reply(200, { access_token: jwt() })), { status: 'renewed', accessToken: jwt() });
  assert.deepEqual(await run(reply(200, { access_token: '', shouldLogout: true })), { status: 'ended' });
  for (const response of [reply(500), reply(200), reply(200, { access_token: current }), reply(200, { access_token: jwt({ user: 'user_01B' }) })]) {
    assert.deepEqual(await run(response), { status: 'unavailable' });
  }
});

/** @param {{accounts?: {id: string, sessionToken: string}[], manual?: string[], desktopToken?: string, browserSession?: object, probe?: object, logout?: () => Promise<void>}} options */
function service({ accounts = [], manual = [], desktopToken = '', browserSession = {}, probe, logout }) {
  /** @type {string[]} */
  const events = [];
  const owner = createCursorAccountService({
    getCursorDisabledAccountIds: () => [], getCursorManualAccountIds: () => manual,
    setCursorDisabledAccountIds() {}, setCursorManualAccountIds: ids => { manual = ids; },
    saveSettings() {}, reconfigureLimits() {}, queueLimitInvalidation: () => events.push('limits'), refreshUsage: () => { events.push('usage'); },
    keychain: /** @type {any} */ ({ enabled: () => false, available: false, disable() {} }),
    browserSession: /** @type {any} */ ({ isCursorSessionRenewalDue, ...browserSession }),
    auth: /** @type {any} */ ({ ...cursorAuth, listAccounts: () => accounts,
      readCursorDesktopAccessToken: () => desktopToken, readCursorDesktopSignIn: () => ({ state: 'unknown' }),
      runCursorLogout: logout,
      runCursorLogin: async (/** @type {string} */ sessionToken) => { accounts.push({ id: 'user_01A', sessionToken }); return 'user_01A'; },
      replaceCursorSession: async (/** @type {string} */ id, /** @type {string} */ previous, /** @type {string} */ next) => {
        const account = accounts.find(row => row.id === id && row.sessionToken === previous);
        if (account) account.sessionToken = stored(next);
        return Boolean(account);
      } }),
    probe: /** @type {any} */ (probe || { probe: async () => ({ ok: true, user: { email: 'a@example.com', sub: 'user_01A' }, usage: {} }) })
  });
  return { owner, events, accounts, manual: () => manual };
}

test('browser sign-in saves a validated manual account and refreshes quota and usage', async () => {
  const h = service({ browserSession: { runCursorBrowserLogin: async () => jwt() } });
  const result = await h.owner.loginBrowser();
  assert.equal(result.ok, true);
  assert.deepEqual(h.manual(), ['user_01A']);
  assert.equal(h.accounts[0].sessionToken, stored(jwt()));
  assert.equal(/** @type {any} */ (result).status.accounts[0].source, 'oauth');
  assert.deepEqual(h.events, ['limits', 'usage']);
  assert.ok(!JSON.stringify(result).includes(jwt()));
});

test('browser sign-in runs once, cancels, and saves nothing Cursor rejects', async () => {
  const h = service({ browserSession: { runCursorBrowserLogin: (/** @type {{signal: AbortSignal}} */ { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error('stopped')));
  }) } });
  const first = h.owner.loginBrowser();
  assert.deepEqual(await h.owner.loginBrowser(), { ok: false, errorCode: 'IN_PROGRESS' });
  await h.owner.cancelBrowserLogin();
  assert.deepEqual(await first, { ok: false, errorCode: 'CANCELLED' });

  const rejected = service({
    browserSession: { runCursorBrowserLogin: async () => jwt() },
    probe: { probe: async () => ({ ok: false, error: { kind: 'unauthorized', message: 'HTTP 401' } }) }
  });
  assert.deepEqual(await rejected.owner.loginBrowser(), { ok: false, errorCode: 'LOGIN_FAILED' });
  assert.deepEqual(rejected.accounts, []);
});

test('session renewal covers only due accounts Token Monitor owns, retries failures and stops once ended', async () => {
  const expiring = (/** @type {string} */ user) => stored(jwt({ user, issued: NOW - 59 * DAY, expires: NOW + DAY }));
  const accounts = ['user_01A', 'user_01B', 'user_01C'].map(id => ({ id, sessionToken: expiring(id) }));
  /** @type {string[]} */
  const renewed = [];
  let result = /** @type {object} */ ({ status: 'unavailable' });
  const h = service({
    accounts, manual: ['user_01A', 'user_01B'], desktopToken: jwt({ user: 'user_01B', issued: NOW - 59 * DAY, expires: NOW + DAY }),
    browserSession: { renewCursorSession: async (/** @type {string} */ token) => { renewed.push(token); return result; } }
  });
  await h.owner.renewSessions(() => NOW);
  assert.deepEqual(renewed, [expiring('user_01A')], 'desktop-owned sessions stay untouched');
  result = { status: 'renewed', accessToken: jwt() };
  await h.owner.renewSessions(() => NOW);
  assert.equal(accounts[0].sessionToken, stored(jwt()));
  assert.deepEqual(h.events, [], 'a renewal before expiry needs no refresh');
  await h.owner.renewSessions(() => NOW);
  assert.equal(renewed.length, 2, 'a renewed session is no longer due');

  accounts[0].sessionToken = expiring('user_01A');
  result = { status: 'ended' };
  await h.owner.renewSessions(() => NOW);
  await h.owner.renewSessions(() => NOW);
  assert.equal(renewed.length, 3, 'an ended session is not retried');
});

test('a session that expires while it is being renewed refreshes quota and usage', async () => {
  let now = NOW;
  const accounts = [{ id: 'user_01A', sessionToken: stored(jwt({ issued: NOW - 60 * DAY, expires: NOW + 1000 })) }];
  const h = service({ accounts, manual: ['user_01A'], browserSession: { renewCursorSession: async () => {
    now = NOW + 2000;
    return { status: 'renewed', accessToken: jwt() };
  } } });
  await h.owner.renewSessions(() => now);
  assert.deepEqual(h.events, ['limits', 'usage']);
});

test('removing an account keeps one that signs in during the removal', async () => {
  const accounts = [{ id: 'user_01B', sessionToken: stored(jwt({ user: 'user_01B' })) }];
  const h = service({ accounts, manual: ['user_01B'], browserSession: { runCursorBrowserLogin: async () => jwt() },
    logout: async () => { assert.equal((await h.owner.loginBrowser()).ok, true); accounts.shift(); } });
  assert.equal((await h.owner.logout('user_01B')).ok, true);
  assert.deepEqual(h.manual(), ['user_01A']);
});
