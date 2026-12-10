'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let sqlite = null;
try { sqlite = require('node:sqlite'); } catch (_) { sqlite = null; }
const maybeSqlite = sqlite ? test : test.skip;

const {
  GO_USAGE_URL,
  readGoApiKeyFromDb,
  readGoApiKey,
  goApiIdentity,
  parseGoUsage,
  fetchGoApi,
  collectGoApi
} = require('../../src/shared/providers/opencode/goApi');
const { fetchOpenCodeLimits } = require('../../src/shared/providers/opencode/limits');
const { hashKey } = require('../../src/shared/hashKey');
const { aggregateLimits } = require('../../src/shared/limits/core');
const { scheduledRefreshScope } = require('../../src/shared/limits/accountScope');
const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
const { createOpencodeAccountService } = require('../../src/electron/providers/opencode/accountService');

// A verbatim 200 body from https://opencode.ai/zen/go/v1/usage.
const LIVE_PAYLOAD = {
  usage: {
    rolling: { status: 'ok', percent: 0, resetsAt: '2026-08-13T15:11:49.412Z' },
    weekly: { status: 'ok', percent: 57, resetsAt: '2026-08-17T00:00:00.412Z' },
    monthly: { status: 'ok', percent: 30, resetsAt: '2026-09-04T11:42:50.412Z' }
  }
};

const tmpDirs = [];
test.after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function withDataDir(contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-api-'));
  tmpDirs.push(dir);
  const dataDir = path.join(dir, 'opencode');
  fs.mkdirSync(dataDir, { recursive: true });
  if (contents !== null) fs.writeFileSync(path.join(dataDir, 'auth.json'), contents);
  return { env: { XDG_DATA_HOME: dir }, dir, dataDir };
}

function writeCredentialDb(dataDir, rows, { filename = 'opencode.db', includeTable = true } = {}) {
  const dbPath = path.join(dataDir, filename);
  const db = new sqlite.DatabaseSync(dbPath);
  try {
    if (includeTable) {
      db.exec(
        'CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, active INTEGER, time_created INTEGER, value TEXT)'
      );
      const insert = db.prepare(
        'INSERT INTO credential (id, integration_id, active, time_created, value) VALUES (?, ?, ?, ?, ?)'
      );
      rows.forEach((row, index) => {
        insert.run(
          row.id || `cred-${index}`,
          row.integration_id ?? 'opencode-go',
          row.active === undefined ? 1 : row.active,
          row.time_created ?? index + 1,
          typeof row.value === 'string' ? row.value : JSON.stringify(row.value)
        );
      });
    } else {
      db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT)');
    }
  } finally {
    db.close();
  }
  return dbPath;
}

function jsonResponse(status, body) {
  return { status, json: async () => body };
}

function oauthRow({ accountID = 'account_fixture', orgID = 'org_fixture', access = 'fixture-access', expires = 0, server = 'https://opencode.ai/console' } = {}) {
  return {
    integration_id: 'opencode',
    value: { type: 'oauth', access, expires, refresh: 'fixture-refresh', metadata: { accountID, orgID, server } }
  };
}

maybeSqlite('OpenCode OAuth quota follows the selected Console login and stays separate from saved keys', async () => {
  const { env, dataDir } = withDataDir('{"opencode-go":{"type":"api","key":"stale-legacy"}}');
  writeCredentialDb(dataDir, [
    { ...oauthRow({ access: 'inactive-access' }), active: 0 },
    { ...oauthRow({ access: 'legacy-access' }), active: null },
    oauthRow()
  ]);
  const requests = [];
  const deps = { env, sqlite, fetch: async (url, init) => {
    requests.push([url, init]);
    return jsonResponse(200, LIVE_PAYLOAD);
  } };
  const options = { opencodeProfiles: { Saved: { apiKey: 'saved-key', enabled: true } } };
  const rows = await fetchOpenCodeLimits(options, deps);
  assert.deepEqual(rows.map(({ accountName, source, status }) => [accountName, source, status]), [
    ['Saved', 'api', 'ok'], ['Auto-detected', 'oauth', 'ok']
  ]);
  const reading = rows[1];
  assert.notEqual(reading.accountKey, rows[0].accountKey);
  assert.deepEqual(reading.windows.map(({ kind, usedPercent }) => [kind, usedPercent]), [
    ['session', 0], ['weekly', 57], ['billing', 30]
  ]);
  assert.equal(reading.balanceUsd, null);
  assert.doesNotMatch(JSON.stringify(reading), /fixture-access|fixture-refresh|org_fixture|account_fixture/);
  assert.equal(requests.length, 2);
  const [url, init] = requests.find(([, request]) => request.headers['x-opencode-org-id']);
  assert.equal(url, GO_USAGE_URL);
  assert.deepEqual(init.headers, {
    Authorization: 'Bearer fixture-access',
    Accept: 'application/json',
    'x-opencode-org-id': 'org_fixture'
  });
  assert.equal(init.credentials, 'omit');
  assert.equal(init.redirect, 'error');

  let enabled = true;
  const service = createOpencodeAccountService({
    env,
    getOpencodeProfiles: () => ({}),
    getOpencodeAmbientEnabled: () => enabled,
    setOpencodeAmbientEnabled: value => { enabled = value; },
    saveSettings() {},
    queueLimitInvalidation: async () => {},
    electronLimitsFetch: () => deps.fetch
  });
  const dto = await service.getProfiles();
  assert.equal(dto.ambientKind, 'oauth');
  assert.equal(dto.ambientAccountKey, reading.accountKey);
  assert.equal(dto.hasAmbientKey, false);
  assert.doesNotMatch(JSON.stringify(dto), /fixture-access|fixture-refresh|org_fixture|account_fixture/);
  assert.equal((await service.status()).ambient.linked, true);

  await service.setAmbientEnabled(false);
  requests.length = 0;
  assert.equal((await service.getProfiles()).ambientEnabled, false);
  assert.equal((await service.status()).ambient.disabled, true);
  const paused = await fetchOpenCodeLimits({ ...options, opencodeAmbientEnabled: enabled }, deps);
  assert.equal(paused.accountName, 'Saved');
  assert.deepEqual(requests.map(([, { headers }]) => headers.Authorization), ['Bearer saved-key']);
});

maybeSqlite('expiry and token renewal keep the same OAuth account, and sign-out retires it among saved accounts', async () => {
  const { env, dataDir } = withDataDir(null);
  const now = 1_800_000_000_000;
  const filename = writeCredentialDb(dataDir, [oauthRow({ expires: now })]);
  const tokens = [];
  const deps = {
    env, sqlite, now: () => now,
    opencodeCollectGo: () => ({
      status: 'ok', identity: 'device-ledger', windows: [{ kind: 'session', usedPercent: 84 }]
    }),
    fetch: async (_url, init) => {
      tokens.push(init.headers.Authorization);
      return jsonResponse(200, LIVE_PAYLOAD);
    }
  };
  const options = { opencodeLocalLimitsEnabled: true };
  const expired = await fetchOpenCodeLimits(options, deps);
  assert.equal(expired.status, 'unauthorized');
  assert.equal(expired.source, 'oauth');
  assert.deepEqual(expired.windows, []);
  assert.equal(tokens.length, 0);
  const db = new sqlite.DatabaseSync(filename);
  try {
    const update = db.prepare('UPDATE credential SET value = ?');
    update.run(JSON.stringify(oauthRow({ expires: now + 60_000, access: 'renewed-access' }).value));
    const renewed = await fetchOpenCodeLimits(options, deps);
    assert.equal(renewed.status, 'ok');
    assert.equal(renewed.accountKey, expired.accountKey);
    assert.deepEqual(tokens, ['Bearer renewed-access']);

    update.run(JSON.stringify(oauthRow({ accountID: 'another_member' }).value));
    const otherMember = await fetchOpenCodeLimits({}, deps);
    assert.notEqual(otherMember.accountKey, renewed.accountKey);
    update.run(JSON.stringify(oauthRow({ orgID: 'org_other' }).value));
    const otherWorkspace = await fetchOpenCodeLimits({ ...options, previousLimits: { providers: [renewed] } }, deps);
    assert.notEqual(otherWorkspace[0].accountKey, renewed.accountKey);
    assert.deepEqual(otherWorkspace[1], { provider: 'opencode', accountKey: renewed.accountKey, removed: true });

    db.exec('DELETE FROM credential');
    const rows = await fetchOpenCodeLimits({
      opencodeProfiles: { Saved: { apiKey: 'saved-key', enabled: true } },
      previousLimits: { providers: [otherWorkspace[0]] }
    }, deps);
    assert.equal(rows[0].accountName, 'Saved');
    assert.deepEqual(rows[1], { provider: 'opencode', accountKey: otherWorkspace[0].accountKey, removed: true });
  } finally {
    db.close();
  }
});

maybeSqlite('OAuth takes over from a removed detected key without retiring a saved account with the same name', async () => {
  const { env, dataDir } = withDataDir(null);
  const filename = writeCredentialDb(dataDir, [
    oauthRow(),
    { value: { type: 'key', key: 'detected-key' } }
  ]);
  const runtime = createLimitsRuntime({
    limitProviders: ['opencode'],
    opencodeProfiles: { 'Auto-detected': { apiKey: 'saved-key', enabled: true } }
  }, { env, sqlite, autoStart: false, autoRetry: false, fetch: async () => jsonResponse(200, LIVE_PAYLOAD) });
  const db = new sqlite.DatabaseSync(filename);
  try {
    const refresh = () => runtime.refresh({ provider: 'opencode' }, 'credential-change');
    const rows = () => runtime.getSnapshot().providers;
    const apiKeyHash = key => hashKey('opencode', goApiIdentity(key));
    await refresh();
    assert.deepEqual(rows().map(row => row.accountKey).sort(), [apiKeyHash('detected-key'), apiKeyHash('saved-key')].sort());

    db.exec("DELETE FROM credential WHERE integration_id = 'opencode-go'");
    await refresh();
    assert.equal(rows().length, 2);
    assert.equal(rows().find(row => row.source === 'api')?.accountKey, apiKeyHash('saved-key'));
    assert.equal(rows().find(row => row.source === 'oauth')?.status, 'ok');
  } finally {
    runtime.stop();
    db.close();
  }
});

maybeSqlite('aggregation preserves OAuth as the source of the winning Go quota windows', async () => {
  const { env, dataDir } = withDataDir(null);
  writeCredentialDb(dataDir, [oauthRow()]);
  const now = 1_800_000_000_000;
  const oauth = await fetchOpenCodeLimits({}, {
    env, sqlite, now: () => now, fetch: async () => jsonResponse(200, LIVE_PAYLOAD)
  });
  const summary = aggregateLimits([{ deviceId: 'fixture', limits: { providers: [oauth] } }], 0, now);
  assert.equal(summary.providers[0].source, 'oauth');
  assert.equal(summary.providers[0].windows.length, 3);
});

maybeSqlite('OAuth retires an estimate previously shown for the detected API key', async () => {
  const { env, dataDir } = withDataDir(null);
  const filename = writeCredentialDb(dataDir, [
    oauthRow(),
    { value: { type: 'key', key: 'expired-key' } }
  ]);
  const runtime = createLimitsRuntime({
    limitProviders: ['opencode'], opencodeLocalLimitsEnabled: true
  }, {
    env, sqlite, autoStart: false, autoRetry: false,
    opencodeCollectGo: () => ({
      status: 'ok', identity: 'device-ledger', windows: [{ kind: 'session', usedPercent: 84 }]
    }),
    fetch: async (_url, { headers }) => headers.Authorization === 'Bearer expired-key'
      ? jsonResponse(401, {})
      : jsonResponse(200, LIVE_PAYLOAD)
  });
  const db = new sqlite.DatabaseSync(filename);
  try {
    const refresh = () => runtime.refresh({ provider: 'opencode' }, 'credential-change');
    const sources = () => runtime.getSnapshot().providers.map(row => row.source);
    await refresh();
    assert.deepEqual(sources(), ['local']);

    db.exec("DELETE FROM credential WHERE integration_id = 'opencode-go'");
    await refresh();
    assert.deepEqual(sources(), ['oauth']);
  } finally {
    runtime.stop();
    db.close();
  }
});

maybeSqlite('an OAuth reset refresh files a workspace switch under the new identity', async () => {
  const { env, dataDir } = withDataDir(null);
  const filename = writeCredentialDb(dataDir, [oauthRow()]);
  const runtime = createLimitsRuntime({ limitProviders: ['opencode'] }, {
    env, sqlite, autoStart: false, autoRetry: false,
    fetch: async () => jsonResponse(200, LIVE_PAYLOAD)
  });
  const db = new sqlite.DatabaseSync(filename);
  try {
    const scope = { provider: 'opencode' };
    await runtime.refresh(scope, 'credential-change');
    const [old] = runtime.getSnapshot().providers;

    db.prepare('UPDATE credential SET value = ?').run(JSON.stringify(oauthRow({ orgID: 'org_other' }).value));
    await runtime.refresh(scheduledRefreshScope(old), 'reset-boundary');
    const [selected] = runtime.getSnapshot().providers;
    assert.notEqual(selected.accountKey, old.accountKey);
    await runtime.refresh(scope, 'interval');
    assert.deepEqual(runtime.getSnapshot().providers.map(row => [row.accountKey, row.status]), [
      [selected.accountKey, 'ok']
    ]);
  } finally {
    runtime.stop();
    db.close();
  }
});

maybeSqlite('first OAuth sign-in retires the standalone estimate through expiry and renewal', async () => {
  const { env, dataDir } = withDataDir(null);
  const filename = writeCredentialDb(dataDir, []);
  const now = 1_800_000_000_000;
  const runtime = createLimitsRuntime({
    limitProviders: ['opencode'], opencodeLocalLimitsEnabled: true
  }, {
    env, sqlite, now: () => now, autoStart: false, autoRetry: false,
    opencodeCollectGo: () => ({
      status: 'ok', identity: 'device-ledger', windows: [{ kind: 'session', usedPercent: 84 }]
    }),
    fetch: async () => jsonResponse(200, LIVE_PAYLOAD)
  });
  const db = new sqlite.DatabaseSync(filename);
  try {
    const refresh = () => runtime.refresh({ provider: 'opencode' }, 'credential-change');
    const sources = () => runtime.getSnapshot().providers.map(row => row.source);
    await refresh();
    assert.deepEqual(sources(), ['local']);
    const [estimate] = runtime.getSnapshot().providers;
    assert.equal(estimate.accountName, '');

    const insert = db.prepare("INSERT OR REPLACE INTO credential VALUES ('oauth', 'opencode', 1, 1, ?)");
    insert.run(JSON.stringify(oauthRow({ expires: now + 30_000 }).value));
    await runtime.refresh(scheduledRefreshScope(estimate), 'reset-boundary');
    assert.deepEqual(sources(), ['local']);

    for (const expires of [now + 30_000, now, now + 60_000]) {
      insert.run(JSON.stringify(oauthRow({ expires }).value));
      await refresh();
      assert.deepEqual(sources(), ['oauth']);
    }
    const summary = aggregateLimits([{ deviceId: 'fixture', limits: runtime.getSnapshot() }], 0, now);
    assert.deepEqual(summary.providers.map(row => [row.source, row.status]), [['oauth', 'ok']]);
  } finally {
    runtime.stop();
    db.close();
  }
});

maybeSqlite('OpenCode OAuth honors database, environment and active-credential boundaries', async () => {
  const { env, dataDir } = withDataDir(null);
  writeCredentialDb(dataDir, [oauthRow({ access: 'dev-access' })], { filename: 'opencode-local.db' });
  const deps = { env, sqlite, fetch: async (_url, init) => {
    assert.equal(init.headers.Authorization, 'Bearer dev-access');
    return jsonResponse(200, LIVE_PAYLOAD);
  } };
  assert.equal((await fetchOpenCodeLimits({}, deps)).status, 'ok', 'development-only install');
  writeCredentialDb(dataDir, [
    { ...oauthRow(), active: null },
    { integration_id: 'opencode', value: { type: 'key', key: 'zen-only' } }
  ]);
  const noProbe = { ...deps, fetch: async () => assert.fail('no OAuth request expected') };
  for (const settings of [
    env,
    { ...env, OPENCODE_DB: ':memory:' },
    { ...env, OPENCODE_DB: 'opencode-local.db', OPENCODE_AUTH_CONTENT: '{}' }
  ]) {
    assert.equal((await fetchOpenCodeLimits({}, { ...noProbe, env: settings })).status, 'notConfigured');
  }
  assert.equal((await fetchOpenCodeLimits({}, {
    ...deps, env: { ...env, OPENCODE_DB: 'opencode-local.db' }
  })).source, 'oauth');
  assert.equal((await fetchOpenCodeLimits({}, {
    ...deps, env: { ...env, OPENCODE_DB: 'opencode-local.db', TOKEN_MONITOR_OPENCODE_API_KEY: 'override' },
    fetch: async (_url, init) => {
      assert.equal(init.headers.Authorization, 'Bearer override');
      assert.equal(init.headers['x-opencode-org-id'], undefined);
      return jsonResponse(200, LIVE_PAYLOAD);
    }
  })).source, 'api');
});

maybeSqlite('OpenCode only sends a production Console access token to the Go quota endpoint', async () => {
  const { env, dataDir } = withDataDir(null);
  writeCredentialDb(dataDir, [
    oauthRow({ server: 'https://dev.opencode.ai/console' })
  ]);
  const reading = await fetchOpenCodeLimits({}, { env, sqlite, fetch: async () => {
    assert.fail('credentials issued for a different origin must stay local');
  } });
  assert.equal(reading.status, 'notConfigured');
});

test('readGoApiKey reads the opencode-go entry from auth.json', () => {
  const { env } = withDataDir(JSON.stringify({
    'opencode-go': { type: 'api', key: 'go-key-123' }
  }));
  assert.strictEqual(readGoApiKey(env), 'go-key-123');
});

test('readGoApiKey ignores a Zen-only auth.json', () => {
  // The `opencode` provider id is the Zen key. This endpoint returns no
  // balance, so a Zen-only account must not be probed at all.
  const { env } = withDataDir(JSON.stringify({ opencode: { type: 'api', key: 'zen-key' } }));
  assert.strictEqual(readGoApiKey(env), '');
});

test('readGoApiKey survives a missing or corrupt auth.json', () => {
  assert.strictEqual(readGoApiKey(withDataDir(null).env), '');
  assert.strictEqual(readGoApiKey(withDataDir('{not json').env), '');
  assert.strictEqual(readGoApiKey(withDataDir('null').env), '');
  assert.strictEqual(readGoApiKey(withDataDir('{"opencode-go":{"type":"oauth"}}').env), '');
});

// OpenCode reads its own credentials from OPENCODE_AUTH_CONTENT before
// auth.json, and sets that variable itself when it spawns a workspace child
// process. It is also how credentials arrive in a container or a CI runner,
// which is where the headless agent runs and where there is no auth.json — so
// discovery has to mirror upstream rather than assume the file.
// Upstream decodes auth.json through a union discriminated on `type` and drops
// what does not match, so an entry OpenCode itself would ignore is not a
// credential the user configured — and sending an unconfirmed secret to the API
// as a Bearer token is the thing worth not doing.
test('auth.json entries OpenCode would drop are not probed', () => {
  const reject = [
    { 'opencode-go': { key: 'no-type' } },
    { 'opencode-go': { type: 'API', key: 'wrong-case' } },
    { 'opencode-go': { type: 'api', key: 12345 } },
    { 'opencode-go': { type: 'oauth', access: 'tok' } }
  ];
  for (const doc of reject) {
    assert.strictEqual(readGoApiKey(withDataDir(JSON.stringify(doc)).env), '', JSON.stringify(doc));
  }
  assert.strictEqual(
    readGoApiKey(withDataDir(JSON.stringify({ 'opencode-go': { type: 'api', key: 'good' } })).env),
    'good'
  );
});

// The variable keeps upstream's looser handling on purpose: `Auth.all()` returns
// it straight from JSON.parse with no schema pass. Validating it here would
// reintroduce the bug the variable was added to fix — a credential OpenCode uses
// that we do not.
test('the inline credential set keeps upstream\'s unvalidated handling', () => {
  const { env } = withDataDir(null);
  const inline = JSON.stringify({ 'opencode-go': { key: 'no-type-inline' } });
  assert.strictEqual(readGoApiKey({ ...env, OPENCODE_AUTH_CONTENT: inline }), 'no-type-inline');
  // A type that is present and is not an API key is still refused either way.
  assert.strictEqual(
    readGoApiKey({ ...env, OPENCODE_AUTH_CONTENT: JSON.stringify({ 'opencode-go': { type: 'oauth', key: 'x' } }) }),
    ''
  );
});

test('readGoApiKey reads the credential set OpenCode passes in the environment', () => {
  const { env } = withDataDir(null);
  const inline = JSON.stringify({ 'opencode-go': { type: 'api', key: 'from-inline' } });
  assert.strictEqual(readGoApiKey({ ...env, OPENCODE_AUTH_CONTENT: inline }), 'from-inline');
});

test('the inline credential set replaces auth.json rather than merging with it', () => {
  const { env } = withDataDir(JSON.stringify({ 'opencode-go': { type: 'api', key: 'from-file' } }));
  const inline = JSON.stringify({ 'opencode-go': { type: 'api', key: 'from-inline' } });
  assert.strictEqual(readGoApiKey({ ...env, OPENCODE_AUTH_CONTENT: inline }), 'from-inline');

  // A restricted set that simply has no Go key must not fall back to the fuller
  // one on disk: upstream returns the parsed variable and never reads the file.
  assert.strictEqual(
    readGoApiKey({ ...env, OPENCODE_AUTH_CONTENT: JSON.stringify({ opencode: { type: 'api', key: 'zen' } }) }),
    ''
  );
});

test('unparseable inline credentials fall back to auth.json, as upstream does', () => {
  const { env } = withDataDir(JSON.stringify({ 'opencode-go': { type: 'api', key: 'from-file' } }));
  for (const broken of ['{not json', '', '   ']) {
    assert.strictEqual(readGoApiKey({ ...env, OPENCODE_AUTH_CONTENT: broken }), 'from-file', broken);
  }
  // Parseable but useless shapes are still the answer, not a fallback.
  assert.strictEqual(readGoApiKey({ ...env, OPENCODE_AUTH_CONTENT: 'null' }), '');
  assert.strictEqual(readGoApiKey({ ...env, OPENCODE_AUTH_CONTENT: '{}' }), '');
  assert.strictEqual(
    readGoApiKey({ ...env, OPENCODE_AUTH_CONTENT: JSON.stringify({ 'opencode-go': { type: 'oauth' } }) }),
    ''
  );
});

test('our own override outranks both of OpenCode\'s credential sources', () => {
  const { env } = withDataDir(JSON.stringify({ 'opencode-go': { type: 'api', key: 'from-file' } }));
  const inline = JSON.stringify({ 'opencode-go': { type: 'api', key: 'from-inline' } });
  assert.strictEqual(
    readGoApiKey({ ...env, OPENCODE_AUTH_CONTENT: inline, TOKEN_MONITOR_OPENCODE_API_KEY: 'from-setting' }),
    'from-setting'
  );
});

test('readGoApiKey lets the env override win over auth.json', () => {
  const { env } = withDataDir(JSON.stringify({ 'opencode-go': { type: 'api', key: 'from-file' } }));
  assert.strictEqual(
    readGoApiKey({ ...env, TOKEN_MONITOR_OPENCODE_API_KEY: 'from-env' }),
    'from-env'
  );
});

test('parseGoUsage maps rolling/weekly/monthly onto our window kinds', () => {
  const windows = parseGoUsage(LIVE_PAYLOAD);
  assert.deepStrictEqual(windows.map((w) => w.kind), ['session', 'weekly', 'monthly']);
  assert.deepStrictEqual(windows.map((w) => w.usedPercent), [0, 57, 30]);
  assert.strictEqual(windows[1].resetsAt, '2026-08-17T00:00:00.412Z');
  assert.strictEqual(windows[1].windowMinutes, 10080);
  // The dollar limits behind these percentages are server-side only.
  assert.strictEqual(windows[1].used, null);
  assert.strictEqual(windows[1].limit, null);
});

test('parseGoUsage treats rate-limited as a full window', () => {
  const [session] = parseGoUsage({
    usage: {
      rolling: { status: 'rate-limited', resetsAt: '2026-08-13T15:11:49.412Z' },
      weekly: { status: 'ok', percent: 4, resetsAt: '2026-08-17T00:00:00.412Z' }
    }
  });
  assert.strictEqual(session.usedPercent, 100);
});

test('parseGoUsage reports nothing when the payload shape changes', () => {
  assert.deepStrictEqual(parseGoUsage({}), []);
  assert.deepStrictEqual(parseGoUsage({ usage: {} }), []);
  // monthly alone is a shape change, not a partial account.
  assert.deepStrictEqual(parseGoUsage({ usage: { monthly: { status: 'ok', percent: 3 } } }), []);
  // The pre-release shape documented in issue #403 is not what shipped.
  assert.deepStrictEqual(parseGoUsage({ rollingUsage: { usagePercent: 12 } }), []);
});

test('fetchGoApi sends a bearer token to the official endpoint', async () => {
  const calls = [];
  const result = await fetchGoApi('go-key-123', {
    fetch: async (url, init) => {
      calls.push({ url, init });
      return jsonResponse(200, LIVE_PAYLOAD);
    }
  });
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].url, GO_USAGE_URL);
  assert.strictEqual(calls[0].init.headers.Authorization, 'Bearer go-key-123');
  assert.strictEqual(result.status, 'ok');
  assert.strictEqual(result.windows.length, 3);
});

// The body upstream actually returns for a workspace with no Go subscription.
const ENTITLEMENT_ERROR = {
  type: 'error',
  error: { type: 'EntitlementError', message: 'OpenCode Go subscription required.' }
};

test('fetchGoApi maps HTTP codes onto provider statuses', async () => {
  const statusFor = async (code, body = { type: 'error' }) => (await fetchGoApi('k', {
    fetch: async () => jsonResponse(code, body)
  })).status;

  // EntitlementError — no Go subscription. Not an error: it has to fall through
  // to the cookie and local paths quietly.
  assert.strictEqual(await statusFor(403, ENTITLEMENT_ERROR), 'notConfigured');
  assert.strictEqual(await statusFor(401), 'unauthorized');
  assert.strictEqual(await statusFor(429), 'sourceRateLimited');
  assert.strictEqual(await statusFor(500), 'unavailable');
});

// `entitled: false` is the server saying this account has no Go plan, and it
// also stops the local estimate taking over. Drawing that from the status code
// alone would let a proxy, a WAF or an edge policy in front of the endpoint —
// none of which know anything about the account — report "no subscription" and
// suppress the estimate that would have covered the outage.
test('only the upstream EntitlementError concludes the account has no Go plan', async () => {
  const entitlement = await fetchGoApi('k', {
    fetch: async () => jsonResponse(403, ENTITLEMENT_ERROR)
  });
  assert.strictEqual(entitlement.status, 'notConfigured');
  assert.strictEqual(entitlement.entitled, false);

  for (const body of [{ type: 'error' }, { error: { type: 'AuthError' } }, {}, null]) {
    const other = await fetchGoApi('k', { fetch: async () => jsonResponse(403, body) });
    assert.strictEqual(other.status, 'unavailable', `403 body ${JSON.stringify(body)}`);
    assert.strictEqual(other.entitled, undefined);
  }

  // A 403 that is not JSON at all, which is what an edge block usually is.
  const html = await fetchGoApi('k', {
    fetch: async () => ({ status: 403, json: async () => { throw new SyntaxError('Unexpected token <'); } })
  });
  assert.strictEqual(html.status, 'unavailable');
  assert.strictEqual(html.entitled, undefined);
});

test('fetchGoApi reports unavailable when the request throws', async () => {
  const result = await fetchGoApi('k', {
    fetch: async () => { throw new Error('network down'); }
  });
  assert.strictEqual(result.status, 'unavailable');
});

test('fetchGoApi rethrows an abort instead of publishing a status row', async () => {
  // The limits lane is latest-wins; swallowing the abort would let a cancelled
  // probe overwrite the answer that superseded it.
  const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
  await assert.rejects(
    () => fetchGoApi('k', { fetch: async () => { throw abort; } }),
    /aborted/
  );
});

test('fetchGoApi treats a 200 with an unusable body as unavailable', async () => {
  const bad = await fetchGoApi('k', {
    fetch: async () => ({ status: 200, json: async () => { throw new Error('not json'); } })
  });
  assert.strictEqual(bad.status, 'unavailable');

  const empty = await fetchGoApi('k', { fetch: async () => jsonResponse(200, { usage: {} }) });
  assert.strictEqual(empty.status, 'unavailable');
});

test('collectGoApi is notConfigured without a key and never calls out', async () => {
  let called = false;
  const result = await collectGoApi({
    env: withDataDir(null).env,
    fetch: async () => { called = true; return jsonResponse(200, LIVE_PAYLOAD); }
  });
  assert.strictEqual(result.status, 'notConfigured');
  assert.strictEqual(called, false);
});

test('collectGoApi keeps the identity across a failed probe', async () => {
  // The key names the account, so a 401 must not blank the identity: an empty
  // accountKey matches nothing already stored on the Hub.
  const ok = await collectGoApi({
    apiKey: 'go-key-123',
    fetch: async () => jsonResponse(200, LIVE_PAYLOAD)
  });
  assert.strictEqual(ok.identity, goApiIdentity('go-key-123'));

  const failed = await collectGoApi({
    apiKey: 'go-key-123',
    fetch: async () => jsonResponse(401, {})
  });
  assert.strictEqual(failed.status, 'unauthorized');
  assert.strictEqual(failed.identity, ok.identity);
});

test('an empty apiKey suppresses the ambient lookup instead of reading auth.json', async () => {
  const { env } = withDataDir(JSON.stringify({ 'opencode-go': { type: 'api', key: 'ambient' } }));
  let called = false;
  const result = await collectGoApi({
    env,
    apiKey: '',
    fetch: async () => { called = true; return jsonResponse(200, LIVE_PAYLOAD); }
  });
  assert.strictEqual(result.status, 'notConfigured');
  assert.strictEqual(called, false);
});

test('goApiIdentity is stable per key and distinct across keys', () => {
  assert.strictEqual(goApiIdentity('a'), goApiIdentity('a'));
  assert.notStrictEqual(goApiIdentity('a'), goApiIdentity('b'));
  // Full digest: truncating only narrows the space two accounts could collide in.
  assert.match(goApiIdentity('a'), /^go-api:[0-9a-f]{64}$/);
});

test('a runtime cancellation propagates even though it is a plain Error', async () => {
  // LimitsRuntime cancels with controller.abort(new Error('superseded')), and
  // fetch rejects with that exact object: no AbortError name, no ABORT_ERR
  // code. Matching on the error shape alone misses every real cancellation, so
  // the signal is what decides.
  const controller = new AbortController();
  const superseded = new Error('superseded');
  await assert.rejects(
    () => fetchGoApi('k', {
      signal: controller.signal,
      fetch: async () => {
        controller.abort(superseded);
        throw superseded;
      }
    }),
    /superseded/
  );
});

test('a plain failure with an untouched signal is still just unavailable', async () => {
  const controller = new AbortController();
  const result = await fetchGoApi('k', {
    signal: controller.signal,
    fetch: async () => { throw new Error('network down'); }
  });
  assert.strictEqual(result.status, 'unavailable');
});

maybeSqlite('readGoApiKey reads an active opencode-go key from the v2 credential table', async () => {
  const { env, dataDir } = withDataDir(null);
  writeCredentialDb(dataDir, [
    { id: 'older', time_created: 100, value: { type: 'api', key: 'old-key' } },
    { id: 'newer', time_created: 200, value: { type: 'key', key: '  v2-key-trimmed  ' } },
    { id: 'zen', integration_id: 'opencode', time_created: 300, value: { type: 'api', key: 'zen-key' } }
  ]);

  assert.strictEqual(readGoApiKey(env, { sqlite }), 'v2-key-trimmed');

  const calls = [];
  const collected = await collectGoApi({
    env,
    sqlite,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return jsonResponse(200, LIVE_PAYLOAD);
    }
  });
  assert.strictEqual(collected.status, 'ok');
  assert.strictEqual(collected.identity, goApiIdentity('v2-key-trimmed'));
  assert.strictEqual(calls[0].init.headers.Authorization, 'Bearer v2-key-trimmed');
});

maybeSqlite('readGoApiKey accepts type "api" in credential table when no auth.json exists', () => {
  const { env, dataDir } = withDataDir(null);
  writeCredentialDb(dataDir, [
    { time_created: 100, value: { type: 'api', key: 'v2-api-type-key' } }
  ]);
  assert.strictEqual(readGoApiKey(env, { sqlite }), 'v2-api-type-key');
});

maybeSqlite('OpenCode selects the release DB by default and honours absolute and relative OPENCODE_DB', () => {
  const { env, dataDir } = withDataDir(null);
  writeCredentialDb(dataDir, [{ value: { type: 'key', key: 'release-key' } }]);
  const filename = 'opencode-local.db';
  const localPath = writeCredentialDb(
    dataDir, [{ value: { type: 'key', key: 'development-key' } }], { filename }
  );

  assert.strictEqual(readGoApiKey(env, { sqlite }), 'release-key');
  assert.strictEqual(readGoApiKey({ ...env, OPENCODE_DB: localPath }, { sqlite }), 'development-key');
  assert.strictEqual(readGoApiKey({ ...env, OPENCODE_DB: filename }, { sqlite }), 'development-key');
});

maybeSqlite('OpenCode selects a development-only DB when the release DB is absent', () => {
  const { env, dataDir } = withDataDir(JSON.stringify({
    'opencode-go': { type: 'api', key: 'stale-auth-json' }
  }));
  writeCredentialDb(dataDir, [{ value: { type: 'key', key: 'development-key' } }], {
    filename: 'opencode-local.db'
  });
  assert.strictEqual(readGoApiKey(env, { sqlite }), 'development-key');
});

test('an explicit in-memory OpenCode DB skips the legacy key even without SQLite', async () => {
  const { env } = withDataDir(JSON.stringify({ 'opencode-go': { type: 'api', key: 'stale-key' } }));
  const memoryEnv = { ...env, OPENCODE_DB: ':memory:' };
  const probes = [];
  const result = await collectGoApi({
    env: memoryEnv,
    sqlite: null,
    fetch: async (_url, init) => {
      probes.push(init.headers.Authorization);
      return jsonResponse(401, {});
    }
  });
  assert.strictEqual(result.status, 'notConfigured');
  assert.deepStrictEqual(probes, []);
  assert.strictEqual(readGoApiKey({ ...memoryEnv, TOKEN_MONITOR_OPENCODE_API_KEY: 'explicit-key' }, { sqlite: null }), 'explicit-key');
});

maybeSqlite('OpenCode selects a migrated Go key unless an active Go key takes precedence', () => {
  const { env, dataDir } = withDataDir(null);
  const migrated = { active: null, time_created: 200, value: { type: 'key', key: 'migrated-key' } };
  const dbPath = writeCredentialDb(dataDir, [
    migrated,
    { active: 0, time_created: 300, value: { type: 'key', key: 'inactive-key' } }
  ]);
  assert.strictEqual(readGoApiKey(env, { sqlite }), 'migrated-key');

  const db = new sqlite.DatabaseSync(dbPath);
  try {
    db.prepare('INSERT INTO credential VALUES (?, ?, ?, ?, ?)').run(
      'active', 'opencode-go', 1, 100, JSON.stringify({ type: 'key', key: 'active-key' })
    );
  } finally {
    db.close();
  }
  assert.strictEqual(readGoApiKey(env, { sqlite }), 'active-key');
});

maybeSqlite('opencode.db overrides stale auth.json, while env overrides still win', () => {
  const { env, dataDir } = withDataDir(JSON.stringify({
    'opencode-go': { type: 'api', key: 'stale-auth-json' }
  }));
  writeCredentialDb(dataDir, [
    { time_created: 100, value: { type: 'key', key: 'fresh-db-key' } }
  ]);

  assert.strictEqual(readGoApiKey(env, { sqlite }), 'fresh-db-key');
  assert.strictEqual(
    readGoApiKey({ ...env, TOKEN_MONITOR_OPENCODE_API_KEY: 'explicit-override' }, { sqlite }),
    'explicit-override'
  );
  assert.strictEqual(
    readGoApiKey(
      { ...env, OPENCODE_AUTH_CONTENT: JSON.stringify({ 'opencode-go': { type: 'api', key: 'inline-override' } }) },
      { sqlite }
    ),
    'inline-override'
  );
  // A valid restricted inline credential set must not fall back to opencode.db.
  assert.strictEqual(
    readGoApiKey(
      { ...env, OPENCODE_AUTH_CONTENT: JSON.stringify({ opencode: { type: 'api', key: 'zen' } }) },
      { sqlite }
    ),
    ''
  );
});

maybeSqlite('missing credential table or missing DB falls back to auth.json', () => {
  const missingDb = withDataDir(JSON.stringify({
    'opencode-go': { type: 'api', key: 'fallback-missing-db' }
  }));
  assert.strictEqual(readGoApiKey(missingDb.env, { sqlite }), 'fallback-missing-db');

  const v1Db = withDataDir(JSON.stringify({
    'opencode-go': { type: 'api', key: 'fallback-v1-db' }
  }));
  writeCredentialDb(v1Db.dataDir, [], { includeTable: false });
  assert.strictEqual(readGoApiKey(v1Db.env, { sqlite }), 'fallback-v1-db');
});

test('SQLite errors and unavailable sqlite fall back to auth.json and close DB handles', () => {
  const { env, dataDir } = withDataDir(JSON.stringify({
    'opencode-go': { type: 'api', key: 'fallback-on-error' }
  }));
  const fakeDbPath = path.join(dataDir, 'opencode.db');
  fs.writeFileSync(fakeDbPath, 'not-a-real-db');

  let closes = 0;
  let openedReadOnly = false;
  const throwingSqlite = {
    DatabaseSync: class {
      constructor(_file, options) {
        openedReadOnly = Boolean(options?.readOnly);
      }
      exec() {}
      prepare() {
        return {
          get() { throw new Error('SQLITE_BUSY: database is locked'); }
        };
      }
      close() { closes++; }
    }
  };

  assert.strictEqual(readGoApiKeyFromDb({ env, sqlite: throwingSqlite }), null);
  assert.strictEqual(openedReadOnly, true);
  assert.strictEqual(closes, 1);
  assert.strictEqual(readGoApiKey(env, { sqlite: throwingSqlite }), 'fallback-on-error');
  assert.strictEqual(closes, 2);

  assert.strictEqual(readGoApiKey(env, { sqlite: null }), 'fallback-on-error');
});

maybeSqlite('the selected v2 store does not revive auth.json after sign-out', async () => {
  const { env, dataDir } = withDataDir(JSON.stringify({ 'opencode-go': { type: 'api', key: 'stale-key' } }));
  writeCredentialDb(dataDir, []);
  writeCredentialDb(dataDir, [{ value: { type: 'key', key: 'development-key' } }], {
    filename: 'opencode-local.db'
  });
  const result = await collectGoApi({
    env,
    sqlite,
    fetch: async () => assert.fail('should not probe a different credential')
  });
  assert.strictEqual(result.status, 'notConfigured');
});

for (const [name, row] of [
  ['inactive', { active: 0, value: { type: 'key', key: 'inactive-key' } }],
  ['OAuth', { value: { type: 'oauth', access: 'tok' } }],
  ['blank', { value: { type: 'api', key: '   ' } }],
  ['malformed JSON', { value: '{broken' }]
]) {
  maybeSqlite(`an ${name} v2 entry does not fall back to auth.json`, () => {
    const legacy = JSON.stringify({ 'opencode-go': { type: 'api', key: 'stale-key' } });
    const { env, dataDir } = withDataDir(legacy);
    writeCredentialDb(dataDir, [row]);
    assert.strictEqual(readGoApiKeyFromDb({ env, sqlite }), '');
    assert.strictEqual(readGoApiKey(env, { sqlite }), '');
  });
}
