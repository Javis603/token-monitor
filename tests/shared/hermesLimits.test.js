'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { hashKey } = require('../../src/shared/hashKey');
const {
  HERMES_PORTAL_URL,
  fetchHermesLimits: fetchHermesRows,
  parseHermesGauges
} = require('../../src/shared/providers/hermes/limits');

// A healthy reading also carries removal markers; most tests only need the reading itself.
const fetchHermesLimits = async (...args) => {
  const result = await fetchHermesRows(...args);
  return Array.isArray(result) ? result[0] : result;
};

// Account bodies follow the `/api/oauth/account` fields Hermes Agent reads
// (hermes_cli/nous_account.py, agent/account_usage_nous.py); values are invented.
const NOW = Date.parse('2026-12-17T08:00:00.000Z');
const HOUR = 60 * 60 * 1000;

function jwt(claims) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part(claims)}.sig`;
}

const TOKEN = jwt({ sub: 'user-1', org_id: 'org-1', exp: (NOW + HOUR) / 1000 });

function hermesHome(store) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-hermes-'));
  if (store !== undefined) fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify(store));
  return dir;
}

function nousStore(state = {}) {
  return {
    version: 1,
    providers: {
      nous: {
        access_token: TOKEN,
        refresh_token: 'refresh-must-stay-unused',
        expires_at: new Date(NOW + HOUR).toISOString(),
        portal_base_url: HERMES_PORTAL_URL,
        ...state
      }
    }
  };
}

const windowAccount = {
  user: { email: 'Dev@Example.com' },
  organisation: { id: 'org-1', name: 'Dev Org' },
  subscription: { plan: 'Ultra', monthly_credits: 0, credits_remaining: 0, current_period_end: '2027-01-01T00:00:00Z' },
  paid_service_access: { purchased_credits_remaining: 12.5, total_usable_credits: 12.5 },
  usage_window: {
    gauges: [
      { id: 'day', scope: 'all', label: 'Today', used_bp: 1250, resets_at_ms: NOW + 4 * HOUR },
      { id: 'week', scope: 'all', label: 'This week', used_bp: 4000, resets_at_ms: NOW + 72 * HOUR },
      { id: 'month', scope: 'all', label: 'This month', used_bp: 10_000, resets_at_ms: NOW + 300 * HOUR },
      { id: 'top_tier', scope: 'top_tier', label: 'Large models (monthly)', used_bp: 9000, resets_at_ms: NOW + 300 * HOUR }
    ]
  }
};

function portal(body, status = 200) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { calls, fetch };
}

async function run(store, body, { status, env = {} } = {}) {
  const home = hermesHome(store);
  const server = portal(body, status);
  const row = await fetchHermesLimits({}, { env: { HERMES_HOME: home, ...env }, now: () => NOW, fetch: server.fetch });
  return { row, calls: server.calls };
}

const windowSummary = (row) => row.windows.map(({ kind, label, usedPercent, remaining, resetsAt, metric }) => ({
  kind, label, usedPercent, ...(metric ? { metric, remaining } : {}), ...(resetsAt ? { resetsAt } : {})
}));

test('a usage-window plan reports its allowances and top-up balance with the stored token', async () => {
  const { row, calls } = await run(nousStore(), windowAccount);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${HERMES_PORTAL_URL}/api/oauth/account`);
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(row.status, 'ok');
  assert.equal(row.source, 'oauth');
  assert.equal(row.planLabel, 'Ultra');
  assert.equal(row.accountEmail, 'dev@example.com');
  assert.equal(row.accountName, 'Dev Org');
  assert.equal(row.accountKey, hashKey('hermes', 'user-1', 'org-1'));
  assert.deepEqual(windowSummary(row), [
    { kind: 'daily', label: 'Daily', usedPercent: 12.5, resetsAt: new Date(NOW + 4 * HOUR).toISOString() },
    { kind: 'weekly', label: 'Weekly', usedPercent: 40, resetsAt: new Date(NOW + 72 * HOUR).toISOString() },
    { kind: 'billing', label: 'Monthly', usedPercent: 100, resetsAt: new Date(NOW + 300 * HOUR).toISOString() },
    { kind: 'billing', label: 'Large models', usedPercent: 90, resetsAt: new Date(NOW + 300 * HOUR).toISOString() },
    { kind: 'billing', label: 'Top-up credits', usedPercent: null, metric: 'credits', remaining: 12.5 }
  ]);
});

test('the account key survives the hourly token rotation', async () => {
  const rotated = jwt({ sub: 'user-1', org_id: 'org-1', exp: (NOW + 2 * HOUR) / 1000, jti: 'next' });
  const first = await run(nousStore(), windowAccount);
  const second = await run(nousStore({ access_token: rotated }), windowAccount);
  assert.equal(second.row.accountKey, first.row.accountKey);
});

test('a monthly-credit plan shows its grant as a meter and the usable balance', async () => {
  const { row } = await run(nousStore(), {
    subscription: { plan: 'plus', monthly_credits: 20, credits_remaining: 5, current_period_end: '2027-01-01T00:00:00Z' },
    paid_service_access: { purchased_credits_remaining: 3, total_usable_credits: 8 }
  });
  assert.equal(row.status, 'ok');
  assert.equal(row.planLabel, 'Plus');
  assert.deepEqual(windowSummary(row), [
    { kind: 'billing', label: 'Monthly credits', usedPercent: 75, resetsAt: '2027-01-01T00:00:00.000Z' },
    { kind: 'billing', label: 'Credits', usedPercent: null, metric: 'credits', remaining: 8 }
  ]);
});

test('a grant smaller than the remaining amount is not drawn as a meter', async () => {
  const { row } = await run(nousStore(), {
    subscription: { monthly_credits: 20, credits_remaining: 25 },
    paid_service_access: { total_usable_credits: 25 }
  });
  assert.deepEqual(row.windows.map((window) => window.label), ['Credits']);
});

test('gauges follow Hermes: bad entries are dropped and a top-tier gauge alone is not a plan', () => {
  assert.deepEqual(parseHermesGauges([
    { id: 'day', scope: 'all', used_bp: 500 },
    { id: 'day', scope: 'all', used_bp: 900 },
    { id: 'week', scope: 'team', used_bp: 100 },
    { id: 'month', scope: 'all', used_bp: 10_001 },
    { id: 'hour', scope: 'all', used_bp: 1.5 },
    { id: 'sprint', scope: 'all', label: 'Sprint', used_bp: 2500, resets_at_ms: NOW + 400 * 86_400_000 }
  ], NOW), [
    { kind: 'daily', label: 'Daily', limitId: 'hermes-day', usedPercent: 5, windowMinutes: 1440 },
    { kind: 'billing', label: 'Sprint', limitId: 'hermes-sprint', usedPercent: 25 }
  ]);
  assert.deepEqual(parseHermesGauges([{ id: 'top_tier', scope: 'top_tier', used_bp: 100 }], NOW), []);
});

test('the bearer only goes to the production portal', async () => {
  const { row, calls } = await run(nousStore({ portal_base_url: 'https://evil.example.com' }), windowAccount);
  assert.equal(row.status, 'ok');
  assert.equal(calls[0].url, `${HERMES_PORTAL_URL}/api/oauth/account`);
  const http = await run(nousStore({ portal_base_url: 'http://portal.nousresearch.com' }), windowAccount);
  assert.equal(http.calls[0].url, `${HERMES_PORTAL_URL}/api/oauth/account`);
});

test('an expiring token waits for Hermes instead of being refreshed', async () => {
  const { row, calls } = await run(nousStore({ expires_at: new Date(NOW + 30_000).toISOString() }), windowAccount);
  assert.equal(row.status, 'unauthorized');
  assert.equal(calls.length, 0);
});

test('a token without a stored expiry falls back to its JWT expiry', async () => {
  const expired = jwt({ sub: 'user-1', exp: (NOW - HOUR) / 1000 });
  const { row, calls } = await run(nousStore({ access_token: expired, expires_at: undefined }), windowAccount);
  assert.equal(row.status, 'unauthorized');
  assert.equal(calls.length, 0);
});

test('a rejected token reads as a sign-in problem', async () => {
  const { row } = await run(nousStore(), { error: 'unauthorized' }, { status: 401 });
  assert.equal(row.status, 'unauthorized');
  const limited = await run(nousStore(), {}, { status: 429 });
  assert.equal(limited.row.status, 'sourceRateLimited');
});

test('an account error body or a plan with nothing to show is unavailable', async () => {
  assert.equal((await run(nousStore(), { error: 'account_lookup_failed' })).row.status, 'unavailable');
  assert.equal((await run(nousStore(), { subscription: { plan: 'Free' } })).row.status, 'unavailable');
});

test('no Hermes login, or a guest login, is not configured', async () => {
  for (const store of [undefined, { version: 1, providers: {} }, nousStore({ auth_method: 'anonymous' })]) {
    const { row, calls } = await run(store, windowAccount);
    assert.equal(row.status, 'notConfigured');
    assert.equal(calls.length, 0);
  }
});

test('an OAuth credential-pool entry stands in when the profile has no Nous login', async () => {
  const pooled = jwt({ sub: 'user-2', org_id: 'org-2', exp: (NOW + HOUR) / 1000 });
  const older = jwt({ sub: 'user-3', exp: (NOW + HOUR) / 1000 });
  const { row, calls } = await run({
    version: 1,
    providers: {},
    credential_pool: {
      nous: [
        { auth_type: 'api_key', access_token: 'opaque-key', agent_key_expires_at: '2027-06-01T00:00:00Z' },
        { auth_type: 'oauth', access_token: older, agent_key_expires_at: '2026-12-18T00:00:00Z' },
        { auth_type: 'oauth', access_token: pooled, agent_key_expires_at: '2026-12-20T00:00:00Z' }
      ]
    }
  }, windowAccount);
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${pooled}`);
  assert.equal(row.accountKey, hashKey('hermes', 'user-2', 'org-2'));
});

test('a profile without its own Nous login reads the root login, and its own login wins', async () => {
  const root = hermesHome(nousStore());
  const profile = path.join(root, 'profiles', 'work');
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'auth.json'), JSON.stringify({ version: 1, providers: {} }));
  const inherited = portal(windowAccount);
  const row = await fetchHermesLimits({}, { env: { HERMES_HOME: profile }, now: () => NOW, fetch: inherited.fetch });
  assert.equal(row.status, 'ok');
  assert.equal(inherited.calls[0].init.headers.Authorization, `Bearer ${TOKEN}`);

  const own = jwt({ sub: 'user-4', org_id: 'org-4', exp: (NOW + HOUR) / 1000 });
  fs.writeFileSync(path.join(profile, 'auth.json'), JSON.stringify(nousStore({ access_token: own })));
  const explicit = portal(windowAccount);
  await fetchHermesLimits({}, { env: { HERMES_HOME: profile }, now: () => NOW, fetch: explicit.fetch });
  assert.equal(explicit.calls[0].init.headers.Authorization, `Bearer ${own}`);

  fs.writeFileSync(path.join(profile, 'auth.json'), JSON.stringify({
    version: 1, providers: { nous: { auth_method: 'anonymous', anon_token: 'guest-token' } }
  }));
  const guest = portal(windowAccount);
  const guestRow = await fetchHermesLimits({}, { env: { HERMES_HOME: profile }, now: () => NOW, fetch: guest.fetch });
  assert.equal(guestRow.status, 'notConfigured');
  assert.equal(guest.calls.length, 0);
});

test('on Windows the native root login is read first, even before Hermes creates state.db', async () => {
  const userHome = hermesHome();
  // A stale login left in ~/.hermes must not shadow the native one.
  fs.mkdirSync(path.join(userHome, '.hermes'));
  fs.writeFileSync(path.join(userHome, '.hermes', 'auth.json'), JSON.stringify(nousStore({ expires_at: new Date(NOW - HOUR).toISOString() })));
  const localAppData = path.join(userHome, 'AppData', 'Local');
  fs.mkdirSync(path.join(localAppData, 'hermes'), { recursive: true });
  fs.writeFileSync(path.join(localAppData, 'hermes', 'auth.json'), JSON.stringify(nousStore()));
  const server = portal(windowAccount);
  const row = await fetchHermesLimits({}, {
    env: { LOCALAPPDATA: localAppData }, homeDir: userHome, platform: 'win32', now: () => NOW, fetch: server.fetch
  });
  assert.equal(row.status, 'ok');
  assert.equal(server.calls.length, 1);

  // A guest shared copy in the native root does not hide the shared login under ~/.hermes.
  const guestHome = hermesHome();
  const guestLocal = path.join(guestHome, 'AppData', 'Local');
  fs.mkdirSync(path.join(guestLocal, 'hermes', 'shared'), { recursive: true });
  fs.writeFileSync(path.join(guestLocal, 'hermes', 'shared', 'nous_auth.json'), JSON.stringify({ auth_method: 'anonymous', anon_token: 'anon_1' }));
  fs.mkdirSync(path.join(guestHome, '.hermes', 'shared'), { recursive: true });
  fs.writeFileSync(path.join(guestHome, '.hermes', 'shared', 'nous_auth.json'), JSON.stringify(nousStore().providers.nous));
  const viaShared = await fetchHermesLimits({}, {
    env: { LOCALAPPDATA: guestLocal }, homeDir: guestHome, platform: 'win32', now: () => NOW, fetch: portal(windowAccount).fetch
  });
  assert.equal(viaShared.status, 'ok');
});

test('the shared Nous copy fills in a missing login and renews the same account only', async () => {
  const issued = (sub, hours) => jwt({ sub, org_id: 'org-1', iat: (NOW + hours * HOUR) / 1000, exp: (NOW + (hours + 1) * HOUR) / 1000 });
  const login = (token, expiresInHours) => ({ access_token: token, refresh_token: 'r', expires_at: new Date(NOW + expiresInHours * HOUR).toISOString() });
  const stale = issued('user-1', -2);
  const fresh = issued('user-1', 0);
  const other = issued('user-9', 0);
  const bearer = async (own, shared) => {
    const root = hermesHome(own);
    fs.mkdirSync(path.join(root, 'shared'));
    fs.writeFileSync(path.join(root, 'shared', 'nous_auth.json'), JSON.stringify(shared));
    const server = portal(windowAccount);
    const row = await fetchHermesLimits({}, { env: { HERMES_HOME: root }, now: () => NOW, fetch: server.fetch });
    return server.calls[0]?.init.headers.Authorization.slice('Bearer '.length) ?? row.status;
  };
  // A login made in another profile only.
  assert.equal(await bearer({ version: 1, providers: {} }, login(fresh, 1)), fresh);
  // A sibling profile renewed this account; Hermes adopts the later-issued token.
  assert.equal(await bearer({ providers: { nous: login(stale, -1) } }, login(fresh, 1)), fresh);
  assert.equal(await bearer({ providers: { nous: login(stale, -1) } }, { ...login(other, 1), renewal: login(fresh, 1) }), fresh);
  // Another account, or a guest, never stands in for this home's own login.
  assert.equal(await bearer({ providers: { nous: login(stale, -1) } }, login(other, 1)), 'unauthorized');
  assert.equal(await bearer(undefined, { auth_method: 'anonymous', anon_token: 'anon_1' }), 'notConfigured');
});

test('a HERMES_HOME inside ~/.hermes reads the shared login from ~/.hermes', async () => {
  const userHome = hermesHome();
  const work = path.join(userHome, '.hermes', 'work');
  fs.mkdirSync(path.join(userHome, '.hermes', 'shared'), { recursive: true });
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(userHome, '.hermes', 'shared', 'nous_auth.json'), JSON.stringify(nousStore().providers.nous));
  const server = portal(windowAccount);
  const row = await fetchHermesLimits({}, {
    env: { HERMES_HOME: work }, homeDir: userHome, platform: 'darwin', now: () => NOW, fetch: server.fetch
  });
  assert.equal(row.status, 'ok');
  assert.equal(server.calls[0].init.headers.Authorization, `Bearer ${TOKEN}`);

  // A symlink into ~/.hermes is inside it; a sibling folder named `..work` is too.
  const link = path.join(userHome, 'work-link');
  fs.symlinkSync(work, link, 'junction');
  fs.mkdirSync(path.join(userHome, '.hermes', '..work'));
  for (const home of [link, path.join(userHome, '.hermes', '..work')]) {
    const viaHome = await fetchHermesLimits({}, {
      env: { HERMES_HOME: home }, homeDir: userHome, platform: 'darwin', now: () => NOW, fetch: portal(windowAccount).fetch
    });
    assert.equal(viaHome.status, 'ok', home);
  }

  // A link inside ~/.hermes that points elsewhere keeps its own root, as Hermes resolves it.
  const elsewhere = hermesHome();
  fs.mkdirSync(path.join(elsewhere, 'shared'));
  const own = jwt({ sub: 'user-7', org_id: 'org-7', exp: (NOW + HOUR) / 1000 });
  fs.writeFileSync(path.join(elsewhere, 'shared', 'nous_auth.json'), JSON.stringify(nousStore({ access_token: own }).providers.nous));
  const inner = path.join(userHome, '.hermes', 'elsewhere');
  fs.symlinkSync(elsewhere, inner, 'junction');
  // A literal `~` in HERMES_HOME means the user's home, as Hermes expands it.
  const tilde = await fetchHermesLimits({}, {
    env: { HERMES_HOME: '~/.hermes/work' }, homeDir: userHome, platform: 'darwin', now: () => NOW, fetch: portal(windowAccount).fetch
  });
  assert.equal(tilde.status, 'ok');

  const linked = portal(windowAccount);
  await fetchHermesLimits({}, { env: { HERMES_HOME: inner }, homeDir: userHome, platform: 'darwin', now: () => NOW, fetch: linked.fetch });
  assert.equal(linked.calls[0].init.headers.Authorization, `Bearer ${own}`);
});

test('a healthy reading retires the signed-out placeholder and accounts this device read before', async () => {
  const home = hermesHome(nousStore());
  const current = hashKey('hermes', 'user-1', 'org-1');
  const previousLimits = { providers: [
    { provider: 'hermes', status: 'notConfigured' },
    { provider: 'hermes', accountKey: current, status: 'ok' },
    { provider: 'hermes', accountKey: 'sha256:old-account', status: 'ok' },
    { provider: 'kiro', accountKey: 'sha256:other-provider', status: 'ok' }
  ] };
  const rows = await fetchHermesRows({ previousLimits }, { env: { HERMES_HOME: home }, now: () => NOW, fetch: portal(windowAccount).fetch });
  assert.equal(rows[0].accountKey, current);
  assert.deepEqual(rows.slice(1), [
    { provider: 'hermes', removed: true },
    { provider: 'hermes', accountKey: 'sha256:old-account', removed: true }
  ]);
  // A credential probe or a failed reading retires nothing.
  const probe = await fetchHermesRows({ previousLimits }, { env: { HERMES_HOME: home }, now: () => NOW, probe: true, fetch: portal(windowAccount).fetch });
  assert.equal(Array.isArray(probe), false);
  const failed = await fetchHermesRows({ previousLimits }, { env: { HERMES_HOME: home }, now: () => NOW, fetch: portal({}, 503).fetch });
  assert.equal(Array.isArray(failed), false);
});

test('a malformed auth file is unavailable rather than signed out', async () => {
  const home = hermesHome();
  fs.writeFileSync(path.join(home, 'auth.json'), '{not json');
  const row = await fetchHermesLimits({}, { env: { HERMES_HOME: home }, now: () => NOW, fetch: portal(windowAccount).fetch });
  assert.equal(row.status, 'unavailable');
});
