'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { LIMIT_PROVIDER_ACCOUNTS, limitAccountRefreshScope } = require('../../src/shared/limits/accounts');
const accountScope = require('../../src/shared/limits/accountScope');

const providersDir = path.join(__dirname, '..', '..', 'src', 'shared', 'providers');

test('a row refresh names the account only where the provider filters by it', () => {
  const row = {
    accountKey: ' key-1 ', accountEmail: 'Me@Example.com', accountName: '', accountLabel: 'Pro', sourceDetail: 'managed'
  };
  assert.deepEqual(limitAccountRefreshScope('codex', row), {
    provider: 'codex', accountKey: 'key-1', accountEmail: 'me@example.com', accountLabel: 'Pro', sourceDetail: 'managed'
  });
  // Cursor's probe ignores the scope and answers for every account, which the
  // runtime would file under the one scoped identity.
  assert.deepEqual(limitAccountRefreshScope('cursor', row), { provider: 'cursor' });
  assert.deepEqual(limitAccountRefreshScope('volcengine', { accountKey: 'k' }), { provider: 'volcengine', accountKey: 'k' });
  // Only an account key names one account precisely enough: a provider's
  // name- or email-only path can fall back to reading every account.
  assert.deepEqual(limitAccountRefreshScope('codex', { accountLabel: 'Pro' }), { provider: 'codex' });
  assert.deepEqual(limitAccountRefreshScope('minimax', { accountName: 'Work', accountEmail: 'a@b.c' }), { provider: 'minimax' });
  assert.deepEqual(limitAccountRefreshScope('codex', { accountKey: 42 }), { provider: 'codex' });
});

test('providers with a source that answers for every account refresh as a whole', () => {
  // Antigravity's local RPC answers for whichever account is signed
  // in now, OpenCode's scoped collection leaves out its auto-detected key, and a
  // WorkBuddy local session without a user id is keyed by an id its scoped
  // matcher never computes: narrowing would file another account's row under
  // the clicked one, replace a healthy reading with notConfigured, or probe
  // nothing.
  // MiMo's desktop fallback answers with an unattributed placeholder whatever
  // the scope names.
  for (const provider of ['antigravity', 'opencode', 'workbuddy', 'mimo']) {
    assert.deepEqual(limitAccountRefreshScope(provider, { accountKey: 'k', accountName: 'Work' }), { provider });
  }
});

// A smoke check only: it catches a declaration on a provider that never looks
// at the scope, not one with a path that ignores it. Volcengine, OpenCode,
// WorkBuddy, Antigravity and MiMo all passed it while unsafe; whether every
// source path filters is for the provider's own tests and review to show.
test('every provider declaring accountRefresh at least reads the refresh scope', () => {
  const declared = LIMIT_PROVIDER_ACCOUNTS.filter((decl) => decl.accountRefresh).map((decl) => decl.id);
  assert.ok(declared.length > 0);
  for (const id of declared) {
    const source = fs.readFileSync(path.join(providersDir, id, 'limits.js'), 'utf8');
    assert.match(source, /limitRefreshScope/, `${id} declares accountRefresh but never reads limitRefreshScope`);
  }
});

test('a probe in flight covers the rows the runtime would file its answer under', () => {
  const row = { provider: 'codex', accountKey: 'K-1', accountEmail: 'Me@Example.com', accountName: 'Work' };
  // The runtime names a probe by the strongest identity its scope carries…
  const probe = (scope) => ({ provider: scope.provider, account: accountScope.probeAccount(scope) });
  assert.ok(accountScope.probeCoversRow(probe({ provider: 'codex', accountKey: 'k-1', accountEmail: 'x@y.z' }), row));
  assert.ok(accountScope.probeCoversRow(probe({ provider: 'codex', accountEmail: 'me@example.com' }), row));
  assert.equal(accountScope.probeCoversRow(probe({ provider: 'codex', accountKey: 'k-2' }), row), false);
  // …and a credential-only scope names no row at all.
  assert.equal(accountScope.probeCoversRow(probe({ provider: 'codex', credential: 'secret' }), row), false);
  assert.ok(accountScope.probeCoversRow({ provider: 'codex', account: null }, row));
  assert.equal(accountScope.probeCoversRow({ provider: 'claude', account: null }, row), false);
  // Exactly the runtime's own scope match, from the same module.
  assert.ok(accountScope.rowMatchesScope(row, { accountKey: ' k-1 ' }));
});

test('the Limits renderer refreshes only the selected Alibaba plan for a shared UID', async () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const { alibabaAccountSlotsForScope } = require('../../src/shared/providers/alibaba/runtimeIdentity');
  const app = fs.readFileSync(require.resolve('../../src/electron/renderer/app.js'), 'utf8');
  const handler = app.slice(app.indexOf('async function refreshLimitAccount('), app.indexOf('async function clearAccountCredential('));
  const slots = ['cn', 'cn-personal'].map(region => ({
    accountKey: 'same-uid', accountKeyAliases: [], values: { alibabaVariant: region }
  }));
  const rows = [];
  const refreshLimitAccount = vm.runInNewContext(handler + ';refreshLimitAccount', {
    window: { tokenMonitor: { limits: { refresh(provider, row) {
      rows.push(...alibabaAccountSlotsForScope(slots, limitAccountRefreshScope(provider, row)));
      return { ok: true };
    } } } },
    refreshStats() {}
  });
  assert.equal((await refreshLimitAccount({ provider: 'alibaba', accountKey: 'same-uid', region: 'cn-personal' })).ok, true);
  assert.deepEqual(rows, [slots[1]]);
});

test('a sole third-party account is titled by rename, then Custom profile name, then the provider', () => {
  const { soleAccountTitle } = accountScope;
  const row = (adapterId, extra = {}) => ({ provider: 'thirdparty', adapterId, accountName: 'work', ...extra });
  assert.equal(soleAccountTitle(row('custom', { accountName: 'Kimi' })), 'Kimi');
  assert.equal(soleAccountTitle(row('custom', { accountName: 'Kimi', accountDisplayName: 'Moonshot' })), 'Moonshot');
  for (const adapterId of ['newapi-account', 'newapi-token', 'sub2api', '']) {
    assert.equal(soleAccountTitle(row(adapterId)), '', `${adapterId} profile names keep the provider name`);
    assert.equal(soleAccountTitle(row(adapterId, { accountDisplayName: 'Relay' })), 'Relay');
  }
  assert.equal(soleAccountTitle(row('custom', { accountName: 'environment' })), '');
  assert.equal(soleAccountTitle(row('newapi-token', { accountName: 'environment' })), '');
  assert.equal(soleAccountTitle({ provider: 'thirdparty', status: 'notConfigured' }), '');
  assert.equal(soleAccountTitle({ ...row('custom'), provider: 'openrouter', accountDisplayName: 'Work' }), '');
  assert.equal(soleAccountTitle(null), '');
});
