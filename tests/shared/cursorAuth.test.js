'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { referencedTerminationOptions } = require('../helpers/referencedTerminationTimers');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  CURSOR_EXPLICIT_SYNC_TIMEOUT_MS,
  CURSOR_BACKGROUND_SYNC_TIMEOUT_MS,
  keychainConsent,
  isKeychainEnabled,
  setKeychainEnabled,
  canonicalCursorUserId,
  listAccounts,
  normalizeCursorSessionToken,
  readActiveAccount,
  readCursorDesktopSignIn,
  runCursorDiscover,
  runCursorLogin,
  runCursorLogout,
  runCursorSync
} = require('../../src/shared/providers/cursor/auth');
const { isCursorDetectedAccountCurrent } = require('../../src/shared/providers/cursor/account');

async function waitFor(predicate, timeoutMs = 2000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt >= timeoutMs) throw new Error('Timed out waiting for Cursor subprocess state');
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function withTempHome(payload) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cursorauth-'));
  const credPath = path.join(tmp, '.config', 'tokscale', 'cursor-credentials.json');
  fs.mkdirSync(path.dirname(credPath), { recursive: true });
  if (payload !== undefined) fs.writeFileSync(credPath, JSON.stringify(payload));
  return { home: tmp, credPath, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

function sqliteReturning(value) {
  return {
    DatabaseSync: class {
      prepare() { return { get: () => ({ value }) }; }
      close() {}
    }
  };
}

test('readActiveAccount returns null when file is missing', () => {
  const { home, cleanup } = withTempHome(undefined);
  try {
    assert.equal(readActiveAccount({ home }), null);
  } finally { cleanup(); }
});

test('readActiveAccount returns active account when present', () => {
  const payload = {
    version: 1,
    activeAccountId: 'a1',
    accounts: {
      a1: { sessionToken: 'tok-a1', userId: 'u1', createdAt: '2026-05-26T00:00:00Z', label: 'work' },
      a2: { sessionToken: 'tok-a2', userId: 'u2', createdAt: '2026-05-25T00:00:00Z' }
    }
  };
  const { home, cleanup } = withTempHome(payload);
  try {
    const acct = readActiveAccount({ home });
    assert.equal(acct.id, 'a1');
    assert.equal(acct.sessionToken, 'tok-a1');
    assert.equal(acct.userId, 'u1');
    assert.equal(acct.label, 'work');
  } finally { cleanup(); }
});

test('listAccounts returns every account with the Tokscale active account first', () => {
  const payload = {
    version: 1,
    activeAccountId: 'desktop',
    accounts: {
      desktop: { sessionToken: 'tok-desktop', userId: 'desktop' },
      pinned: { sessionToken: 'tok-pinned', userId: 'pinned', label: 'work' }
    }
  };
  const { home, credPath, cleanup } = withTempHome(payload);
  try {
    assert.equal(JSON.parse(fs.readFileSync(credPath, 'utf8')).activeAccountId, 'desktop');
    assert.deepEqual(listAccounts({ home }).map((account) => account.id), ['desktop', 'pinned']);
  } finally { cleanup(); }
});

test('readActiveAccount returns null when activeAccountId is missing from accounts map', () => {
  const payload = { version: 1, activeAccountId: 'ghost', accounts: { a1: { sessionToken: 't' } } };
  const { home, cleanup } = withTempHome(payload);
  try {
    assert.equal(readActiveAccount({ home }), null);
  } finally { cleanup(); }
});

test('readActiveAccount returns null on malformed JSON', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cursorauth-'));
  const credPath = path.join(tmp, '.config', 'tokscale', 'cursor-credentials.json');
  fs.mkdirSync(path.dirname(credPath), { recursive: true });
  fs.writeFileSync(credPath, '{not json');
  try {
    assert.equal(readActiveAccount({ home: tmp }), null);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('readActiveAccount returns null on empty accounts map', () => {
  const { home, cleanup } = withTempHome({ version: 1, activeAccountId: '', accounts: {} });
  try {
    assert.equal(readActiveAccount({ home }), null);
  } finally { cleanup(); }
});

test('runCursorLogin writes credentials file with extracted user id from "::" delimiter', async () => {
  const { home, cleanup } = withTempHome(undefined);
  try {
    await runCursorLogin('user_01HXYZ::tok-value-here', { home });
    const acct = readActiveAccount({ home });
    assert.equal(acct.id, 'user_01HXYZ');
    assert.equal(acct.sessionToken, 'user_01HXYZ%3A%3Atok-value-here');
    assert.equal(acct.userId, 'user_01HXYZ');
  } finally { cleanup(); }
});

test('runCursorLogin derives anon-* account id when no delimiter', async () => {
  const { home, cleanup } = withTempHome(undefined);
  try {
    await runCursorLogin('plain-token-no-delimiter', { home });
    const acct = readActiveAccount({ home });
    assert.match(acct.id, /^anon-[0-9a-f]{12}$/);
    assert.equal(acct.userId, null);
  } finally { cleanup(); }
});

test('runCursorLogin handles URL-encoded :: delimiter (%3A%3A)', async () => {
  const { home, cleanup } = withTempHome(undefined);
  try {
    await runCursorLogin('user_01ABC%3A%3Aopaque-token', { home });
    const acct = readActiveAccount({ home });
    assert.equal(acct.id, 'user_01ABC');
    assert.equal(acct.userId, 'user_01ABC');
  } finally { cleanup(); }
});

test('normalizeCursorSessionToken accepts a full cookie header and canonicalizes separators', () => {
  assert.equal(
    normalizeCursorSessionToken('Cookie: other=x; WorkosCursorSessionToken=user_01ABC::opaque; next=y'),
    'user_01ABC%3A%3Aopaque'
  );
});

test('normalizeCursorSessionToken converts a local Cursor access-token JWT', () => {
  const payload = Buffer.from(JSON.stringify({ sub: 'auth0|user_01LOCAL' })).toString('base64url');
  const jwt = `header.${payload}.signature`;
  assert.equal(normalizeCursorSessionToken(jwt), `user_01LOCAL%3A%3A${jwt}`);
});

test('runCursorDiscover imports the local desktop account without syncing usage', async () => {
  const { home, cleanup } = withTempHome(undefined);
  const dbPath = path.join(home, '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.writeFileSync(dbPath, 'fixture');
  const payload = Buffer.from(JSON.stringify({ sub: 'auth0|user_01DESKTOP' })).toString('base64url');
  const accessToken = `header.${payload}.signature`;
  let closed = false;
  const sqlite = {
    DatabaseSync: class {
      prepare() { return { get: () => ({ value: accessToken }) }; }
      close() { closed = true; }
    }
  };

  try {
    const result = await runCursorDiscover({ home, platform: 'linux', sqlite });
    assert.deepEqual(result, { discovered: true, accountId: 'user_01DESKTOP' });
    assert.equal(readActiveAccount({ home }).sessionToken, `user_01DESKTOP%3A%3A${accessToken}`);
    assert.equal(closed, true);
    assert.equal(fs.existsSync(path.join(home, '.config', 'tokscale', 'cursor-cache')), false);
  } finally { cleanup(); }
});

test('runCursorDiscover reports a signed-out desktop without mutating credentials', async () => {
  const { home, cleanup } = withTempHome(undefined);
  let loginCalls = 0;
  try {
    const result = await runCursorDiscover({
      home,
      platform: 'linux',
      runLogin: async () => { loginCalls += 1; }
    });
    assert.deepEqual(result, { discovered: false, reason: 'not-signed-in' });
    assert.equal(loginCalls, 0);
    assert.equal(readActiveAccount({ home }), null);
  } finally { cleanup(); }
});

test('runCursorDiscover and readCursorDesktopSignIn classify Safe Storage v1 encrypted tokens without calling login', async () => {
  const { home, cleanup } = withTempHome(undefined);
  const dbPath = path.join(home, '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.writeFileSync(dbPath, 'fixture');
  let loginCalls = 0;
  const sqlite = sqliteReturning('cursor-safe-storage:v1:non-secret-fixture');

  try {
    const signIn = readCursorDesktopSignIn({ home, platform: 'linux', sqlite });
    assert.deepEqual(signIn, { state: 'unknown', reason: 'encrypted-storage' });
    const result = await runCursorDiscover({
      home,
      platform: 'linux',
      sqlite,
      runLogin: async () => { loginCalls += 1; }
    });
    assert.deepEqual(result, { discovered: false, reason: 'encrypted-storage' });
    assert.equal(loginCalls, 0);
    assert.equal(readActiveAccount({ home }), null);
  } finally { cleanup(); }
});

test('runCursorDiscover keeps an existing valid active account', async () => {
  const { home, cleanup } = withTempHome(undefined);
  const dbPath = path.join(home, '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.writeFileSync(dbPath, 'fixture');
  const payload = Buffer.from(JSON.stringify({ sub: 'auth0|user_01DESKTOP_B' })).toString('base64url');
  const accessToken = `header.${payload}.signature`;

  try {
    await runCursorLogin('user_01ACTIVE_A%3A%3Atoken-a', { home });
    await runCursorDiscover({ home, platform: 'linux', sqlite: sqliteReturning(accessToken) });
    assert.equal(readActiveAccount({ home }).id, 'user_01ACTIVE_A');
    assert.deepEqual(
      listAccounts({ home }).map((account) => account.id),
      ['user_01ACTIVE_A', 'user_01DESKTOP_B']
    );
  } finally { cleanup(); }
});

test('runCursorDiscover refreshes a token without replacing account metadata', async () => {
  const createdAt = '2026-01-02T03:04:05.000Z';
  const accountId = 'user_01DESKTOP';
  const { home, credPath, cleanup } = withTempHome({
    version: 1,
    activeAccountId: accountId,
    accounts: {
      [accountId]: {
        sessionToken: `${accountId}%3A%3Aold-token`,
        userId: accountId,
        createdAt,
        expiresAt: null,
        label: 'work'
      }
    }
  });
  const dbPath = path.join(home, '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.writeFileSync(dbPath, 'fixture');
  const payload = Buffer.from(JSON.stringify({ sub: `auth0|${accountId}` })).toString('base64url');
  const accessToken = `header.${payload}.refreshed`;

  try {
    await runCursorDiscover({ home, platform: 'linux', sqlite: sqliteReturning(accessToken) });
    const account = JSON.parse(fs.readFileSync(credPath, 'utf8')).accounts[accountId];
    assert.equal(account.sessionToken, `${accountId}%3A%3A${accessToken}`);
    assert.equal(account.label, 'work');
    assert.equal(account.createdAt, createdAt);
  } finally { cleanup(); }
});

test('canonicalCursorUserId normalizes Cursor API and stored identities', () => {
  assert.equal(canonicalCursorUserId('auth0|user_01ABC'), 'user_01ABC');
  assert.equal(canonicalCursorUserId('user_01ABC'), 'user_01ABC');
  assert.equal(canonicalCursorUserId('auth0|other'), '');
});

test('runCursorLogout delegates account and cache reconciliation to Tokscale', async () => {
  const calls = [];
  await runCursorLogout({
    accountId: 'user_a',
    timeoutMs: 1234,
    runSubcommand: async (args, options) => { calls.push({ args, timeoutMs: options.timeoutMs }); }
  });
  assert.deepEqual(calls, [{ args: ['logout', '--name', 'user_a'], timeoutMs: 1234 }]);
});

test('Cursor sync, logout, and login share one lifecycle lane', async () => {
  const { home, cleanup } = withTempHome(undefined);
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.end = () => {};
  child.kill = () => true;
  const events = [];
  let releaseLogout;
  const logoutGate = new Promise((resolve) => { releaseLogout = resolve; });

  try {
    const sync = runCursorSync({
      spawn: () => {
        events.push('sync');
        return child;
      },
      tokscaleCommand: () => ({ bin: 'tokscale', prefixArgs: [], env: {} }),
      timeoutMs: 60_000
    });
    await waitFor(() => events.includes('sync'));

    const logout = runCursorLogout({
      accountId: 'user_b',
      runSubcommand: async () => {
        events.push('logout');
        await logoutGate;
      }
    });
    const login = runCursorLogin('user_a::token-a', { home });

    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(events, ['sync']);
    assert.equal(readActiveAccount({ home }), null, 'login waits behind the active sync');

    child.stdout.emit('data', Buffer.from('{"synced":true,"rows":0,"error":null}'));
    child.emit('close', 0);
    await waitFor(() => events.includes('logout'));
    assert.equal(readActiveAccount({ home }), null, 'login waits behind the active logout');

    releaseLogout();
    await Promise.all([sync, logout, login]);
    assert.deepEqual(events, ['sync', 'logout']);
    assert.equal(readActiveAccount({ home }).id, 'user_a');
  } finally {
    releaseLogout?.();
    cleanup();
  }
});

test('an aborted Cursor lifecycle waiter leaves the local queue immediately', async () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.end = () => {};
  child.kill = () => true;
  const controller = new AbortController();
  const reason = new Error('collector stopped');
  let logoutStarted = false;

  const sync = runCursorSync({
    spawn: () => child,
    tokscaleCommand: () => ({ bin: 'tokscale', prefixArgs: [], env: {} }),
    timeoutMs: 60_000
  });
  const logout = runCursorLogout({
    accountId: 'user_b',
    signal: controller.signal,
    runSubcommand: async () => { logoutStarted = true; }
  });

  controller.abort(reason);
  await assert.rejects(logout, (error) => error === reason);
  assert.equal(logoutStarted, false);

  child.stdout.emit('data', Buffer.from('{"synced":true,"rows":0,"error":null}'));
  child.emit('close', 0);
  await sync;
});

test('Cursor lifecycle lane continues after an operation fails', async () => {
  const { home, cleanup } = withTempHome(undefined);
  try {
    await assert.rejects(
      runCursorLogout({ runSubcommand: async () => { throw new Error('logout failed'); } }),
      /logout failed/
    );
    await runCursorLogin('user_after_failure::token', { home });
    assert.equal(readActiveAccount({ home }).id, 'user_after_failure');
  } finally { cleanup(); }
});

test('runCursorLogin throws on empty token', async () => {
  const { home, cleanup } = withTempHome(undefined);
  try {
    await assert.rejects(() => runCursorLogin('', { home }), /token/i);
  } finally { cleanup(); }
});

test('Cursor sync requests migration history by default and older history on full scan with a custom budget', async () => {
  const calls = [];
  const runSubcommand = async (args, options) => {
    calls.push({ args, timeoutMs: options.timeoutMs });
    return JSON.stringify({ synced: true, rows: 1 });
  };
  await runCursorSync({ runSubcommand });
  await runCursorSync({ runSubcommand, timeoutMs: 1234, backfill: true });
  assert.equal(CURSOR_EXPLICIT_SYNC_TIMEOUT_MS, 1_830_000);
  assert.deepEqual(calls.map(call => call.args), [
    ['sync', '--json', '--stored-only', '--billing-since', '2026-10-01'],
    ['sync', '--json', '--stored-only', '--billing-since', '2022-01-01']
  ]);
  assert.ok(calls[0].timeoutMs > CURSOR_BACKGROUND_SYNC_TIMEOUT_MS && calls[0].timeoutMs <= 1_830_000);
  assert.ok(calls[1].timeoutMs > 0 && calls[1].timeoutMs <= 1234);
});

test('Cursor self-sync applies the explicit budget only to forced refresh and preserves overrides', async t => {
  const auth = require('../../src/shared/providers/cursor/auth');
  const { createCursorSelfSync } = require('../../src/shared/providers/cursor/selfSync');
  const { createSelfSyncThrottle } = require('../../src/shared/selfSyncThrottle');
  const calls = [];
  t.mock.method(auth, 'runCursorSync', async options => calls.push(options.timeoutMs));
  for (const options of [{}, { explicit: true }, { timeoutMs: 4321 }, { explicit: true, timeoutMs: 1234 }]) {
    const sync = createCursorSelfSync({ selfSyncThrottle: createSelfSyncThrottle() });
    await sync.maybeSyncCursor('cursor', undefined, options);
  }
  assert.equal(CURSOR_BACKGROUND_SYNC_TIMEOUT_MS, 150_000);
  assert.deepEqual(calls, [150_000, 1_830_000, 4321, 1234]);
});

test('runCursorSync distinguishes no account from transient JSON failures', async () => {
  const signedOut = await runCursorSync({
    runSubcommand: async () => JSON.stringify({ synced: false, rows: 0, error: 'Not authenticated' })
  });
  assert.equal(signedOut.notAuthenticated, true);

  await assert.rejects(
    runCursorSync({
      runSubcommand: async () => JSON.stringify({ synced: false, rows: 0, error: 'network request timed out' })
    }),
    (error) => {
      assert.equal(error.syncFailureStage, 'unknown');
      assert.equal(error.syncDetailCode, 'network-timeout');
      return true;
    }
  );
});

test('runCursorSync rejects when the tokscale stdin pipe breaks', async () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.end = () => {};
  let killed = false;
  child.kill = () => { killed = true; };
  const pending = runCursorSync({
    spawn: () => child,
    tokscaleCommand: () => ({ bin: 'tokscale', prefixArgs: [], env: {} }),
    timeoutMs: 60_000
  });
  const error = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });

  child.stdin.emit('error', error);
  let settled = false;
  pending.catch(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, 'stdin failure waits for physical process close');
  child.emit('close', 1);

  await assert.rejects(pending, (caught) => {
    assert.match(caught.message, /write EPIPE/);
    assert.equal(caught.syncFailureStage, 'process-exit');
    return true;
  });
  assert.equal(killed, true);
});

test('runCursorSync timeout requests termination and waits for child close', async () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.end = () => {};
  const signals = [];
  child.kill = (signal) => { signals.push(signal); return true; };
  const pending = runCursorSync({
    spawn: () => child,
    tokscaleCommand: () => ({ bin: 'tokscale', prefixArgs: [], env: {} }),
    timeoutMs: 1
  });
  let settled = false;
  pending.catch(() => { settled = true; });

  await waitFor(() => signals.includes('SIGTERM'));
  assert.equal(settled, false, 'timeout delivery is not physical process exit');
  child.emit('close', null, 'SIGTERM');

  await assert.rejects(pending, (caught) => {
    assert.match(caught.message, /timed out after 1ms/);
    assert.equal(caught.syncFailureStage, 'timeout');
    return true;
  });
});

test('runCursorSync stops waiting when forced termination never reports close', async () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.end = () => {};
  const signals = [];
  const diagnostics = [];
  child.kill = (signal) => { signals.push(signal); return true; };
  const pending = runCursorSync({
    spawn: () => child,
    tokscaleCommand: () => ({ bin: 'tokscale', prefixArgs: [], env: {} }),
    timeoutMs: 1,
    terminationOptions: referencedTerminationOptions({ graceMs: 1, closeGraceMs: 1 }),
    onTerminationUnconfirmed: (error) => diagnostics.push(error.code)
  });

  await assert.rejects(pending, (error) => {
    assert.equal(error.code, 'termination-unconfirmed');
    assert.match(error.cause?.message || '', /timed out after 1ms/);
    assert.equal(error.syncFailureStage, 'timeout');
    return true;
  });
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.deepEqual(diagnostics, ['termination-unconfirmed']);

  child.emit('close', null, 'SIGKILL');
});

test('runCursorSync kills the child and keeps the abort error when superseded', async () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.end = () => {};
  let killed = 0;
  child.kill = () => { killed += 1; };
  const controller = new AbortController();
  const reason = new Error('collector stopped');
  const pending = runCursorSync({
    signal: controller.signal,
    spawn: () => child,
    tokscaleCommand: () => ({ bin: 'tokscale', prefixArgs: [], env: {} }),
    timeoutMs: 60_000
  });
  let settled = false;
  pending.catch(() => { settled = true; });

  controller.abort(reason);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, 'SIGTERM delivery is not physical process exit');
  child.emit('close', 143);

  await assert.rejects(pending, (caught) => caught === reason);
  assert.equal(killed, 1);
});

function withDesktopState(home) {
  const dbPath = path.join(home, '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.writeFileSync(dbPath, 'fixture');
}

test('readCursorDesktopSignIn reports the desktop user, a signed-out desktop, and unknown state', () => {
  const { home, cleanup } = withTempHome(undefined);
  try {
    assert.deepEqual(readCursorDesktopSignIn({ home, platform: 'linux', sqlite: sqliteReturning('x') }), { state: 'unknown' });
    withDesktopState(home);
    const payload = Buffer.from(JSON.stringify({ sub: 'auth0|user_01DESKTOP' })).toString('base64url');
    assert.deepEqual(
      readCursorDesktopSignIn({ home, platform: 'linux', sqlite: sqliteReturning(`header.${payload}.signature`) }),
      { state: 'signed-in', userId: 'user_01DESKTOP' }
    );
    assert.deepEqual(readCursorDesktopSignIn({ home, platform: 'linux', sqlite: sqliteReturning('') }), { state: 'signed-out' });
    assert.deepEqual(readCursorDesktopSignIn({ home, platform: 'linux', sqlite: null }), { state: 'unknown' });
    const broken = { DatabaseSync: class { constructor() { throw new Error('locked'); } } };
    assert.deepEqual(readCursorDesktopSignIn({ home, platform: 'linux', sqlite: broken }), { state: 'unknown' });
  } finally { cleanup(); }
});

test('desktop-detected Cursor accounts follow the desktop sign-in state', () => {
  const signedIn = { state: 'signed-in', userId: 'user_A' };
  assert.equal(isCursorDetectedAccountCurrent({ desktop: signedIn, userId: 'user_A' }), true);
  assert.equal(isCursorDetectedAccountCurrent({ desktop: signedIn, userId: 'user_A', unauthorized: true }), false);
  assert.equal(isCursorDetectedAccountCurrent({ desktop: signedIn, userId: 'user_B' }), false);
  assert.equal(isCursorDetectedAccountCurrent({ desktop: { state: 'signed-out' }, userId: 'user_A' }), false);
  // A temporary probe failure or an unreadable desktop state keeps the account listed.
  assert.equal(isCursorDetectedAccountCurrent({ desktop: { state: 'unknown' }, userId: 'user_A' }), true);
  assert.equal(isCursorDetectedAccountCurrent({ desktop: { state: 'unknown' }, userId: 'user_A', unauthorized: true }), false);
  assert.equal(isCursorDetectedAccountCurrent({ desktop: signedIn, userId: '' }), true);
});

test('macOS encrypted discovery asks only on opt-in and rotation, then stops after denial', async t => {
  const { home, credPath, cleanup } = withTempHome();
  t.after(cleanup);
  const file = path.join(home, 'Library/Application Support/Cursor/User/globalStorage/state.vscdb');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  let calls = 0;
  const opts = {
    home, platform: 'darwin', sqlite: sqliteReturning('cursor-safe-storage:v1:opaque'),
    runSubcommand: async args => {
      assert.deepEqual(args, ['import-desktop']);
      calls++;
      if (calls === 2) throw new Error('denied');
      return JSON.stringify({ accountId: 'user_TEST' });
    }
  };
  await runCursorLogin('user_TEST::fixture', { home });
  assert.equal((await runCursorDiscover(opts)).reason, 'encrypted-storage');
  assert.equal(calls, 0);
  assert.equal(await setKeychainEnabled(true, opts), true);
  assert.equal((await runCursorDiscover(opts)).accountId, 'user_TEST');
  assert.deepEqual(readCursorDesktopSignIn(opts), { state: 'signed-in', userId: 'user_TEST' });
  assert.equal(calls, 1);
  assert.ok(!JSON.stringify(keychainConsent(opts)).includes('opaque'));
  opts.sqlite = sqliteReturning('cursor-safe-storage:v1:changed');
  await assert.rejects(runCursorDiscover(opts), /denied/);
  assert.equal(keychainConsent(opts), null);
  assert.equal((await runCursorDiscover(opts)).reason, 'encrypted-storage');
  assert.equal(calls, 2);
  assert.equal(await setKeychainEnabled(true, opts), true);
  assert.equal(await setKeychainEnabled(false, opts), false);
  assert.equal(keychainConsent(opts), null);
  assert.equal((await runCursorDiscover(opts)).reason, 'encrypted-storage');
  assert.equal(readActiveAccount({ home }).id, 'user_TEST');
  assert.equal(calls, 3);
  await setKeychainEnabled(true, opts);
  fs.unlinkSync(credPath);
  assert.equal(keychainConsent(opts), null);
  assert.equal((await runCursorDiscover(opts)).reason, 'encrypted-storage');
  assert.equal(calls, 4, 'a removed account requires explicit consent to import again');
  await assert.rejects(setKeychainEnabled(true, {
    ...opts, runSubcommand: async () => { throw new Error('denied'); }
  }), /denied/);
  await runCursorLogin('user_TEST::fixture', { home });
  assert.equal(keychainConsent(opts), null, 'restoring a cookie cannot revive a denied grant');
});

test('cancelling queued plaintext discovery prevents a later credential write', async t => {
  const { home, credPath, cleanup } = withTempHome();
  t.after(cleanup);
  const file = path.join(home, 'Library/Application Support/Cursor/User/globalStorage/state.vscdb');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  const payload = Buffer.from(JSON.stringify({ sub: 'auth0|user_TEST' })).toString('base64url');
  const { withCursorLifecycle } = require('../../src/shared/providers/cursor/lifecycle');
  const gate = Promise.withResolvers();
  const pending = withCursorLifecycle(() => gate.promise);
  const controller = new AbortController();
  const discovery = runCursorDiscover({
    home, platform: 'darwin', sqlite: sqliteReturning(`header.${payload}.signature`), signal: controller.signal
  });
  controller.abort();
  gate.resolve();
  await pending;
  await assert.rejects(discovery, { name: 'AbortError' });
  assert.equal(fs.existsSync(credPath), false);
});

test('Keychain imports recheck queued sign-ins and discard unstable desktop identity', async t => {
  const { home, cleanup } = withTempHome();
  t.after(cleanup);
  const file = path.join(home, 'Library/Application Support/Cursor/User/globalStorage/state.vscdb');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  await runCursorLogin('user_TEST::fixture', { home });
  let calls = 0;
  const opts = {
    home, platform: 'darwin', sqlite: sqliteReturning('cursor-safe-storage:v1:A'),
    runSubcommand: async () => {
      calls++;
      return JSON.stringify({ accountId: 'user_TEST' });
    }
  };
  assert.equal(await setKeychainEnabled(true, opts), true);
  const { withCursorLifecycle } = require('../../src/shared/providers/cursor/lifecycle');
  const gate = Promise.withResolvers();
  const pending = withCursorLifecycle(() => gate.promise);
  opts.sqlite = sqliteReturning('cursor-safe-storage:v1:B');
  const queued = runCursorDiscover(opts);
  opts.sqlite = sqliteReturning('cursor-safe-storage:v1:C');
  gate.resolve();
  await pending;
  assert.equal((await queued).accountId, 'user_TEST');
  assert.equal(readCursorDesktopSignIn(opts).state, 'signed-in');
  await runCursorDiscover(opts);
  assert.equal(calls, 2, 'the queued import already covered C');

  await setKeychainEnabled(false, opts);
  const rotate = async () => {
    opts.sqlite = sqliteReturning('cursor-safe-storage:v1:D');
    return JSON.stringify({ accountId: 'user_TEST' });
  };
  opts.runSubcommand = rotate;
  assert.equal(await setKeychainEnabled(true, opts), false);
  assert.equal(keychainConsent(opts), null);
  assert.equal((await runCursorDiscover(opts)).reason, 'encrypted-storage');
});

test('stale discovery reuses a grant refreshed by another runtime before consumption', async t => {
  const { home, credPath, cleanup } = withTempHome();
  t.after(cleanup);
  const file = path.join(home, 'Library/Application Support/Cursor/User/globalStorage/state.vscdb');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  await runCursorLogin('user_TEST::fixture', { home });
  let calls = 0;
  const opts = {
    home, platform: 'darwin', sqlite: sqliteReturning('cursor-safe-storage:v1:A'),
    runSubcommand: async () => {
      calls++;
      return JSON.stringify({ accountId: 'user_TEST' });
    }
  };
  await setKeychainEnabled(true, opts);
  const token = 'cursor-safe-storage:v1:B';
  opts.sqlite = sqliteReturning(token);
  const grant = path.join(path.dirname(credPath), 'token-monitor-cursor-keychain.json.' + keychainConsent(opts).generation);
  const read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', (name, ...args) => {
    const contents = read(name, ...args);
    // The other runtime completes B immediately after the in-lane read of A.
    if (name === grant && ++reads === 2) {
      const digest = require('node:crypto').createHash('sha256').update(token).digest('hex');
      fs.writeFileSync(grant, JSON.stringify({ accountId: 'user_TEST', digest }));
    }
    return contents;
  });
  assert.equal((await runCursorDiscover(opts)).accountId, 'user_TEST');
  assert.equal(calls, 1, 'no second Keychain request for B');
  assert.equal(readCursorDesktopSignIn(opts).state, 'signed-in');
});

test('disabling Keychain from another process wins over a pending desktop import', async t => {
  const { home, cleanup } = withTempHome();
  t.after(cleanup);
  const file = path.join(home, 'Library/Application Support/Cursor/User/globalStorage/state.vscdb');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  await runCursorLogin('user_TEST::fixture', { home });
  let calls = 0;
  const opts = {
    home, platform: 'darwin', sqlite: sqliteReturning('cursor-safe-storage:v1:initial'),
    runSubcommand: async () => {
      if (++calls === 2) {
        require('node:child_process').execFileSync(process.execPath, ['-e',
          "require(process.argv[1]).setKeychainEnabled(false, { home: process.argv[2], platform: 'darwin' })",
          require.resolve('../../src/shared/providers/cursor/auth'), home]);
      }
      return JSON.stringify({ accountId: 'user_TEST' });
    }
  };
  assert.equal(await setKeychainEnabled(true, opts), true);
  opts.sqlite = sqliteReturning('cursor-safe-storage:v1:rotated');
  await runCursorDiscover(opts);
  assert.equal(keychainConsent(opts), null);
  opts.sqlite = sqliteReturning('cursor-safe-storage:v1:later');
  assert.equal((await runCursorDiscover(opts)).reason, 'encrypted-storage');
  assert.equal(calls, 2);
  assert.equal(await setKeychainEnabled(true, opts), true);
  assert.equal(calls, 3);
});

test('Windows and Linux keep the browser-cookie path without a Keychain subprocess', async t => {
  const { home, cleanup } = withTempHome();
  t.after(cleanup);
  for (const platform of ['win32', 'linux']) {
    const opts = { home, platform, env: {}, sqlite: sqliteReturning('cursor-safe-storage:v1:fixture'),
      runSubcommand: async () => assert.fail('unexpected import') };
    const [file] = require('../../src/shared/providers/cursor/desktopState').cursorDesktopStateCandidates(opts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    assert.equal(await setKeychainEnabled(true, opts), false);
    assert.equal((await runCursorDiscover(opts)).reason, 'encrypted-storage');
  }
});

async function rotatingDesktop(t) {
  const { home, credPath, cleanup } = withTempHome();
  t.after(cleanup);
  const file = path.join(home, 'Library/Application Support/Cursor/User/globalStorage/state.vscdb');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  await runCursorLogin('user_TEST::fixture', { home });
  const options = {
    home, platform: 'darwin', sqlite: sqliteReturning('cursor-safe-storage:v1:A'),
    runSubcommand: async () => JSON.stringify({ accountId: 'user_TEST' })
  };
  await setKeychainEnabled(true, options);
  options.sqlite = sqliteReturning('cursor-safe-storage:v1:B');
  return { options, credPath };
}

test('background rotation stays checked but cannot start another import', async t => {
  const { options } = await rotatingDesktop(t);
  let calls = 0;
  options.runSubcommand = async () => {
    calls++;
    assert.equal(isKeychainEnabled(options), true);
    assert.equal(keychainConsent(options), null);
    assert.equal((await runCursorDiscover(options)).discovered, false);
    throw new Error('denied');
  };
  await assert.rejects(runCursorDiscover(options), /denied/);
  assert.equal(isKeychainEnabled(options), false);
  assert.equal(calls, 1);
});

test('logout revokes just the linked grant before the same account is re-added', async t => {
  const { options, credPath } = await rotatingDesktop(t);
  const grant = keychainConsent(options);
  await runCursorLogout({ ...options, accountId: 'other', runSubcommand: async () => {} });
  assert.deepEqual(keychainConsent(options), grant);
  await runCursorLogout({ ...options, accountId: 'user_TEST', runSubcommand: async () => fs.unlinkSync(credPath) });
  assert.equal(fs.existsSync(path.join(path.dirname(credPath), 'token-monitor-cursor-keychain.json')), false);
  await runCursorLogin('user_TEST::new', options);
  assert.equal(keychainConsent(options), null);
});

test('a manual login after external removal cannot revive the old grant', async t => {
  const { options, credPath } = await rotatingDesktop(t);
  fs.unlinkSync(credPath);
  await runCursorLogin('user_TEST::new', options);
  assert.equal(keychainConsent(options), null);
});

test('Cursor sync shares its budget with desktop import and lifecycle queueing', async t => {
  const { options } = await rotatingDesktop(t);
  const budgets = [];
  await runCursorSync({ ...options, discover: true, timeoutMs: 5000, runSubcommand: async ([cmd], opts) => {
    budgets.push(opts.timeoutMs);
    if (cmd === 'import-desktop') {
      await new Promise(resolve => setTimeout(resolve, 20));
      return JSON.stringify({ accountId: 'user_TEST' });
    }
    return JSON.stringify({ synced: true });
  } });
  assert.equal(budgets.length, 2);
  assert.ok(budgets[0] <= 5000 && budgets[1] < budgets[0]);
  const blocked = runCursorLogout({ ...options, runSubcommand: () => new Promise(resolve => setTimeout(resolve, 40)) });
  await assert.rejects(runCursorSync({ ...options, discover: true, timeoutMs: 5 }), { syncFailureStage: 'timeout' });
  await blocked;
});

test('logout in another runtime revokes a claimed grant even if the CLI saves the account again', async t => {
  const { options, credPath } = await rotatingDesktop(t);
  const saved = fs.readFileSync(credPath);
  options.runSubcommand = async () => {
    require('node:child_process').execFileSync(process.execPath, ['-e', `
      const auth = require(process.argv[1]);
      const opts = { home: process.argv[2], platform: 'darwin' };
      require('node:assert/strict').equal(auth.isKeychainEnabled(opts), true);
      auth.runCursorLogout({ ...opts, accountId: 'user_TEST',
        runSubcommand: async () => require('node:fs').unlinkSync(auth.credentialsPath(opts.home)) });
    `, require.resolve('../../src/shared/providers/cursor/auth'), options.home]);
    fs.writeFileSync(credPath, saved);
    return JSON.stringify({ accountId: 'user_TEST' });
  };
  assert.equal((await runCursorDiscover(options)).discovered, false);
  assert.equal(isKeychainEnabled(options), false);
  assert.equal(keychainConsent(options), null);
});

test('a second runtime sees the first manual Keychain prompt and cannot replace it', async t => {
  const { home, cleanup } = withTempHome();
  t.after(cleanup);
  const file = path.join(home, 'Library/Application Support/Cursor/User/globalStorage/state.vscdb');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  const token = 'cursor-safe-storage:v1:first';
  const options = { home, platform: 'darwin', sqlite: sqliteReturning(token) };
  const attempt = async () => {
    const auth = require(process.argv[1]);
    let prompts = 0;
    const opts = {
      home: process.argv[2], platform: 'darwin', sqlite: sqliteReturning(process.argv[3]),
      runSubcommand: async () => {
        prompts++;
        return JSON.stringify({ accountId: 'user_TEST' });
      }
    };
    const enabled = auth.isKeychainEnabled(opts);
    const usable = Boolean(auth.keychainConsent(opts));
    await auth.setKeychainEnabled(true, opts);
    process.stdout.write(JSON.stringify({ enabled, usable, prompts }));
  };
  options.runSubcommand = async () => {
    const result = require('node:child_process').execFileSync(process.execPath, ['-e',
      `${sqliteReturning.toString()}; (${attempt.toString()})()`,
      require.resolve('../../src/shared/providers/cursor/auth'), home, token]);
    assert.deepEqual(JSON.parse(result), { enabled: true, usable: false, prompts: 0 });
    return JSON.stringify({ accountId: 'user_TEST' });
  };
  await runCursorLogin('user_TEST::fixture', { home });
  assert.equal(await setKeychainEnabled(true, options), true);
  assert.equal(keychainConsent(options).accountId, 'user_TEST');
});

test('manual Keychain prompts release their claim on failure or revocation and allow retry', async t => {
  const { options } = await rotatingDesktop(t);
  await setKeychainEnabled(false, options);
  await assert.rejects(setKeychainEnabled(true, {
    ...options, runSubcommand: async () => { throw new Error('timed out'); }
  }), /timed out/);
  assert.equal(isKeychainEnabled(options), false);
  assert.equal(await setKeychainEnabled(true, {
    ...options,
    runSubcommand: async () => {
      require('node:child_process').execFileSync(process.execPath, ['-e',
        "require(process.argv[1]).setKeychainEnabled(false, { home: process.argv[2], platform: 'darwin' })",
        require.resolve('../../src/shared/providers/cursor/auth'), options.home]);
      return JSON.stringify({ accountId: 'user_TEST' });
    }
  }), false);
  assert.equal(isKeychainEnabled(options), false);
  assert.equal(keychainConsent(options), null);
  assert.equal(await setKeychainEnabled(true, options), true);
});
