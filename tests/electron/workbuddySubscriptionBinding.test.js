'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const os = require('node:os');
const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
const { createWorkbuddyLocalAuth } = require('../../src/electron/providers/workbuddy/localAuth');
const accountIdentityApi = require('../../src/electron/renderer/accountIdentity');
const subscriptionApi = require('../../src/shared/subscriptionDisplay');
const limitProviderPresentationApi = require('../../src/electron/renderer/limits/providerPresentation');
const { fetchWorkbuddyLimits, workbuddyAccountKey } = require('../../src/shared/providers/workbuddy/limits');
const { fetchClineLimits, CLINE_API_BASE, USAGE_LIMITS_PATH, USERS_ME_PATH } = require('../../src/shared/providers/cline/limits');
test.beforeEach(t => t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-12T00:00:00Z') }));

const editorApi = require('../../src/electron/renderer/subscriptionEditor');
const currencyApi = { CURRENCY_CODES: ['USD'], normalizeCurrency: () => 'USD', currencyFractionDigits: () => 2 };

// The account choices the editor offers, by the rules both hosts share; `live`
// is the deduped limits readings, `saved` the stored records.
function harness(live, saved, managed = [], extraSettings = {}, accountSlotLists = {}) {
  const settings = { subscriptions: saved, workbuddyManagedAccounts: managed, ...extraSettings };
  const choices = () => editorApi.accountChoices({
    observed: accountIdentityApi.dedupeAccounts(live),
    configured: accountIdentityApi.configuredAccounts(settings, accountSlotLists),
    saved,
    isPlaceholder: (provider) => limitProviderPresentationApi.isWorkbuddyPlaceholder(provider)
  });
  // Opens a saved record and saves it unchanged, as the editor's form would.
  const resave = (id) => {
    const record = saved.find((entry) => entry.id === id);
    const offered = choices();
    const account = editorApi.boundChoice(record, offered);
    const result = editorApi.buildRecord({
      fields: { provider: record.provider, account, kind: record.kind, currency: record.currency, amount: String(record.amountMinor / 100), planName: record.planName, interval: record.interval, intervalCount: record.intervalCount, startDate: record.startDate, autoRenew: record.autoRenew },
      periods: subscriptionApi.periodDrafts(subscriptionApi.normalizeSubscription(record, { currencyApi })),
      editing: record,
      list: saved,
      choices: offered,
      currencyApi,
      today: '2026-10-12'
    });
    return { account, result };
  };
  const recordFor = (providerId, account) => editorApi.recordForAccount(saved, providerId, account, undefined, undefined, choices().map((choice) => choice.provider));
  return { choices, resave, recordFor };
}

const saved = { id: 'saved-sub', provider: 'workbuddy', kind: 'subscription', binding: { accountKey: 'missing-key', profileName: 'Saved C' }, planName: 'Old plan', amountMinor: 1000, currency: 'USD', interval: 'month', intervalCount: 1, startDate: '2026-01-01', autoRenew: true };

test('a healthy anonymous Cline reading remains selectable when its profile read fails', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-picker-cline-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.mkdirSync(path.join(directory, 'settings'));
  fs.writeFileSync(path.join(directory, 'settings/providers.json'), JSON.stringify({ providers: {
    cline: { settings: { auth: { accessToken: 'fixture-old-signin' } } }
  } }));
  const calls = [];
  const provider = await fetchClineLimits({}, {
    env: { CLINE_DATA_DIR: directory },
    fetch: async (url) => {
      calls.push(url);
      const usage = url === `${CLINE_API_BASE}${USAGE_LIMITS_PATH}`;
      return { ok: usage, status: usage ? 200 : 503, headers: { get: () => null },
        json: async () => usage ? { success: true, data: { limits: [{ type: 'weekly', percentUsed: 20 }] } } : {} };
    }
  });
  assert.deepEqual(calls, [`${CLINE_API_BASE}${USAGE_LIMITS_PATH}`, `${CLINE_API_BASE}${USERS_ME_PATH}`]);
  assert.equal(provider.status, 'ok');
  assert.equal(provider.accountKey, '');
  assert.equal(provider.accountEmail, '');
  const choices = harness([provider], []).choices();
  assert.equal(choices.length, 1);
  assert.equal(choices[0].provider.provider, 'cline');
  assert.ok(choices[0].value.startsWith('cline\0'));
});

test('MiniMax subscription choices stay distinct', () => {
  const live = [
    { provider: 'minimax', source: 'oauth', accountKey: `sha256:${'a'.repeat(64)}`, accountLabel: 'MiniMax Code', status: 'ok', windows: [] },
    { provider: 'minimax', source: 'api', accountKey: `sha256:${'b'.repeat(64)}`, accountLabel: 'Pay-as-you-go', status: 'ok', windows: [] },
    { provider: 'minimax', source: 'api', accountKey: `sha256:${'c'.repeat(64)}`, accountLabel: 'Pay-as-you-go', status: 'ok', windows: [] }
  ];
  const choices = harness(live, []).choices();
  assert.equal(choices.length, 3);
  assert.equal(new Set(choices.map(choice => choice.label)).size, 3);
  assert.equal(new Set(choices.map(choice => choice.value)).size, 3);
});

test('editing and saving a saved-only binding retains its exact account while siblings are live', async () => {
  const live = ['a', 'b'].map((key) => ({ provider: 'workbuddy', accountKey: 'live-' + key, accountName: 'Same nickname', status: 'ok', windows: [] }));
  const h = harness(live, [saved]);
  const { account, result } = h.resave('saved-sub');
  assert.equal(account, 'workbuddy\0missing-key');
  assert.equal(result.record.binding.accountKey, 'missing-key');
  assert.equal(h.recordFor('workbuddy', h.choices().at(-1).provider)?.id, 'saved-sub');
  assert.equal(h.recordFor('workbuddy', live[0]), null);
});

test('other providers heal rotated keys before saved-only choices and still reject duplicate live records', async () => {
  for (const kind of ['email', 'profile', 'sole']) {
    const account = { provider: 'cursor', accountKey: 'new-key', accountName: 'Work', accountEmail: 'work@example.com', status: 'ok', windows: [] };
    const binding = { accountKey: 'old-key', ...(kind === 'email' ? { accountEmail: 'work@example.com' }
      : kind === 'profile' ? { profileName: 'Work' } : {}) };
    const record = { ...saved, provider: 'cursor', binding };
    const siblings = kind === 'sole' ? [] : [{ ...account, accountKey: 'other', accountName: 'Other', accountEmail: 'other@example.com' }];
    const h = harness([account, ...siblings], [record]);
    const resaved = h.resave('saved-sub');
    assert.equal(resaved.account, 'cursor\0new-key', kind);
    assert.equal(resaved.result.record.binding.accountKey, 'new-key', kind);
    assert.equal(h.recordFor('cursor', account)?.id, 'saved-sub', kind);
    assert.equal(h.choices().some((choice) => choice.provider.accountKey === 'old-key'), false, kind);
    // A second record of the same kind on that account is refused.
    const duplicate = editorApi.buildRecord({
      fields: { provider: 'cursor', account: 'cursor\0new-key', kind: 'subscription', currency: 'USD', amount: '5', startDate: '2026-02-01' },
      list: [record], choices: h.choices(), currencyApi, today: '2026-10-12'
    });
    assert.equal(duplicate.error, 'settings.subscriptions.errorDuplicate', kind);
  }
  const unavailable = harness([], [{ ...saved, provider: 'cursor' }]);
  assert.equal(unavailable.choices()[0].provider.accountKey, 'missing-key');
});

test('actual unidentified local discovery rows are not choices, while known encrypted accounts and saved bindings remain', async () => {
  const placeholder = await fetchWorkbuddyLimits({ workbuddyDesktopSessionEnabled: true, workbuddyLocalSessionReason: 'encrypted' }, { env: {} });
  assert.equal(harness([placeholder], []).choices().length, 0);
  for (const realm of ['cn', 'ai']) {
    const key = workbuddyAccountKey('', '', '', '', realm);
    assert.equal(limitProviderPresentationApi.isWorkbuddyPlaceholder({ ...placeholder, region: realm, accountKey: key }), true);
    assert.equal(limitProviderPresentationApi.isWorkbuddyPlaceholder({ ...placeholder, accountKey: workbuddyAccountKey('', 'verified-user', '', '', realm) }), false);
  }
  const bound = harness([placeholder], [{ ...saved, binding: { accountKey: placeholder.accountKey, profileName: 'Previously saved' } }]);
  assert.equal(bound.choices()[0].provider.accountName, 'Previously saved');
  const known = harness([{ ...placeholder, accountKey: workbuddyAccountKey('', 'known-user'), accountName: 'Known account' }], []);
  assert.equal(known.choices().length, 1);
});

test('malformed discovery retains a known encrypted identity without successful quota until confirmed absence', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-known-encrypted-'));
  const file = path.join(directory, 'workbuddy-desktop.info');
  const now = Date.parse('2026-10-12T00:00:00Z');
  fs.writeFileSync(file, JSON.stringify({ auth: { accessToken: { $wbEncrypted: 1, envelope: 'fixture' } }, account: { uid: 'local-c', name: 'Known C' } }));
  const auth = createWorkbuddyLocalAuth({ platform: 'darwin', authDirectory: directory, env: {}, now: () => now });
  const managed = ['a', 'b'].map((id) => ({ id, realm: 'cn', userId: 'managed-' + id }));
  const runtime = createLimitsRuntime({ limitProviders: ['workbuddy'] }, {
    autoStart: false, autoRetry: false, env: {}, now: () => now, providerPhysicalBoundMs: () => 1000,
    resolveConfigSnapshot: () => ({ workbuddyManagedAccounts: managed, workbuddyDesktopSessionEnabled: true, workbuddyLocalSessions: auth.getSessionInfos() }),
    resolveWorkbuddyManagedCredential: async () => ({ accessToken: 'fixture' }), workbuddyFetch: auth.request,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ data: { Accounts: [{ Status: 0, CycleCapacitySizePrecise: 100, CycleCapacityRemainPrecise: 80 }] } }) })
  });
  t.after(() => { runtime.stop(); fs.rmSync(directory, { recursive: true, force: true }); });
  const key = workbuddyAccountKey('', 'local-c');
  await runtime.refresh({ provider: 'workbuddy' }, 'manual');
  assert.equal(runtime.getSnapshot().providers.find((row) => row.accountKey === key).status, 'notConfigured');
  fs.writeFileSync(file, '{');
  await runtime.refresh({ provider: 'workbuddy' }, 'manual');
  const retained = runtime.getSnapshot().providers.find((row) => row.accountKey === key);
  assert.ok(retained);
  assert.equal(retained.status, 'unavailable');
  assert.equal(retained.accountName, 'Known C');
  assert.deepEqual(retained.windows, []);
  assert.equal(harness(runtime.getSnapshot().providers, []).choices().some((choice) => choice.provider.accountKey === key), true);
  fs.unlinkSync(file);
  await runtime.refresh({ provider: 'workbuddy' }, 'manual');
  assert.equal(runtime.getSnapshot().providers.some((row) => row.accountKey === key), false);
});

test('one email on two services is not a collision, so neither label grows a hash', () => {
  const live = [
    { provider: 'codex', status: 'ok', accountKey: 'sha256:codex-key', accountEmail: 'same@example.com', windows: [] },
    { provider: 'grok', status: 'ok', accountKey: 'sha256:grok-key', accountEmail: 'same@example.com', windows: [] },
    { provider: 'codex', status: 'ok', accountKey: 'sha256:other-key', accountEmail: 'other@example.com', windows: [] }
  ];
  const labels = harness(live, []).choices().map((choice) => choice.label);
  assert.deepEqual(labels, ['same@example.com', 'same@example.com', 'other@example.com']);
});

test('paused accounts stay bindable: a managed Codex login and a paused credential slot', () => {
  const live = [{ provider: 'codex', status: 'ok', accountKey: 'sha256:active', accountEmail: 'active@example.com', windows: [] }];
  const codexManagedAccounts = [
    { id: 'a', accountKey: 'sha256:active', email: 'active@example.com', enabled: true },
    { id: 'p', accountKey: 'sha256:paused', email: 'paused@example.com', enabled: false }
  ];
  const slots = { openrouter: [
    { id: 's1', enabled: true, accountKey: 'sha256:running', label: 'Running' },
    { id: 's2', enabled: false, accountKey: 'sha256:resting', label: 'Resting' }
  ] };
  const choices = harness(live, [], [], { codexManagedAccounts }, slots).choices()
    .map((choice) => [choice.provider.provider, choice.label, choice.provider.paused === true]);
  // The live Codex reading is not duplicated by its managed entry; a running
  // slot reports through the collector, so only the paused one is added.
  assert.deepEqual(JSON.parse(JSON.stringify(choices)), [
    ['codex', 'active@example.com', false],
    ['codex', 'paused@example.com', true],
    ['openrouter', 'Resting', true]
  ]);
});
