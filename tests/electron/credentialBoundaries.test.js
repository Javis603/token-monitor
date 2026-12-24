// @ts-check
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { limitProviderEntry } = require('../../src/shared/limits/registry');
const { accountKey: antigravityAccountKey } = require('../../src/shared/providers/antigravity/oauth');
const { CREDENTIAL_SETTING_PATHS } = require('../../src/shared/credentialStore');
const { connectDesktopSubscriptions } = require('../../src/electron/subscriptions/desktop.mts');
const { projectRendererSettings } = require('../../src/electron/settings/renderer.mts');
const { rendererSettings } = require('../fixtures/rendererSettings');
const { limitAccountFormsForRenderer, limitConnectionSourcesForRenderer, rendererOmittedAccountKeys } = require('../../src/electron/limits/accountSettings');

test('the main settings IPC projection hides provider secrets while retaining configured state', () => {
  const secrets = [];
  /** @type {Record<string, unknown>} */
  const settings = { language: 'en', hubHostSecret: 'allowed-host-secret', secret: 'allowed-client-secret' };
  for (const key of Object.keys(CREDENTIAL_SETTING_PATHS)) {
    if (key === 'hubHostSecret' || key === 'secret') continue;
    const value = `private-${key}-sentinel`;
    secrets.push(value);
    if (key === 'hubProfiles') {
      settings[key] = [{ id: 'home', name: 'Home', hubUrl: 'https://home.example/private?token=hidden', secret: value, deviceId: 'laptop' }];
    } else if (key.endsWith('AccountSlots')) {
      const entry = limitProviderEntry(key.replace(/AccountSlots$/, ''));
      /** @type {{kind: string, key: string}[]} */
      const fields = entry?.fields || [];
      settings[key] = [entry?.accountSlotOwner
        ? { id: 'saved', owner: { credential: { apiKey: value }, metadata: {} } }
        : { id: 'saved', values: Object.fromEntries(fields.filter(field => field.kind === 'credential').map(field => [field.key, value])) }];
    } else if (key.endsWith('Profiles')) {
      settings[key] = { work: { enabled: true, cookie: value, apiKey: value, accessToken: value, futureSecret: value } };
    } else {
      settings[key] = value;
    }
  }
  for (const [key, slots] of Object.entries(settings)) {
    if (key.endsWith('AccountSlots')) assert.ok(JSON.stringify(slots).includes(`private-${key}-sentinel`), `${key} fixture contains its credential`);
  }
  for (const key of rendererOmittedAccountKeys()) {
    const value = `private-${key}-sentinel`;
    secrets.push(value);
    settings[key] = value;
  }
  settings.deepseekAccountSlots = [{ id: 'migrated', values: { deepseekApiKey: 'fixture' } }];
  settings.icloudWriterId = 'private-writer-id';
  settings.icloudRetiredDeviceIds = ['private-retired-device'];
  settings.syncContentState = { privateCleanupState: true };
  settings.limitProviders = 'antigravity';
  settings.antigravityQuotaSource = 'auto';
  settings.antigravityLocalAccount = { accountEmail: ' Local@Example.com ', seenAt: '2026-11-25T00:00:00.000Z' };
  settings.archivedClientUsage = { version: 1, clients: { retired: { privateSentinel: 'private-archive-sentinel' } } };
  Object.assign(settings, { edgeDockAllDisplays: true, edgeDockSide: 'right', edgeDockAllDisplaysSide: 'left' });
  settings.edgeDockDisplayPlacements = { 1: { side: 'right', offset: 0.25, floatingX: null } };
  const snapshot = structuredClone(settings);
  const project = () => rendererSettings(settings);
  const projected = structuredClone(project());
  assert.equal(projected.edgeDockSide, 'left');
  assert.equal(projected.edgeDockAllDisplaysSide, undefined);
  assert.equal(projected.edgeDockDisplayPlacements, undefined);
  const encoded = JSON.stringify(projected);
  for (const secret of secrets) assert.ok(!encoded.includes(secret), secret);
  assert.equal(projected.hubHostSecret, settings.hubHostSecret);
  assert.equal(projected.secret, settings.secret);
  assert.deepEqual(projected.hubProfiles, [{ id: 'home', name: 'Home', endpoint: 'home.example' }]);
  assert.equal(projected.deepseekApiKeyConfigured, true);
  assert.equal(projected.deepseekApiKey, '');
  assert.deepEqual(projected.opencodeProfiles, { work: { enabled: true, cookie: 'set', apiKey: 'set' } });
  assert.equal(projected.icloudWriterId, undefined);
  assert.equal(projected.icloudRetiredDeviceIds, undefined);
  assert.equal(projected.syncContentState, undefined);
  assert.deepEqual(projected.antigravityLocalAccount, {
    provider: 'antigravity', accountEmail: 'local@example.com', accountKey: antigravityAccountKey('local@example.com')
  });
  assert.equal(projected.archivedClientUsage, undefined);
  for (const form of Object.values(projected.limitAccountForms)) {
    for (const field of form.fields || []) {
      assert.equal(field.storePath, undefined);
      assert.equal(field.resolve, undefined);
    }
  }
  assert.equal(projected.language, 'en');
  assert.deepEqual(settings, snapshot);
  settings.antigravityQuotaSource = 'cli';
  assert.equal(project().antigravityLocalAccount, null);
  settings.antigravityQuotaSource = 'oauth';
  assert.equal(project().antigravityLocalAccount, null);
  settings.antigravityQuotaSource = 'auto';
  settings.limitsEnabled = false;
  assert.equal(project().antigravityLocalAccount, null);
  settings.limitsEnabled = true;
  settings.limitProviders = 'codex';
  assert.equal(project().antigravityLocalAccount, null);
});

test('only detached immutable registry data is reused between renderer reads', () => {
  const first = rendererSettings({ currency: 'USD' });
  const second = rendererSettings({ currency: 'EUR' }, {
    windowsAppliedBackdrop: 'mica', windowsBackdropFallback: true,
    effectiveRates: { EUR: 0.9 }, rateCache: { rates: { EUR: 0.9 }, date: '2026-12-01', source: 'demo', fetchedAt: 1 }
  }, { FACTORY_API_KEY: 'private-env' });
  assert.notEqual(first, second);
  assert.equal(first.limitAccountForms, second.limitAccountForms);
  assert.equal(first.limitConnectionSources, second.limitConnectionSources);
  const sources = limitConnectionSourcesForRenderer();
  assert.deepEqual(second.limitConnectionSources, sources);
  assert.notEqual(second.limitConnectionSources[0].sources, sources[0].sources);
  assert.ok(Object.isFrozen(first.limitAccountForms[0].fields));
  assert.ok(Object.isFrozen(first.limitConnectionSources[0].sources));
  const copy = structuredClone(first);
  copy.limitAccountForms[0].fields.length = 0;
  copy.limitConnectionSources.length = 0;
  assert.deepEqual(second.limitAccountForms, limitAccountFormsForRenderer());
  assert.ok(second.limitConnectionSources.length > 0);
  assert.equal(second.windowsAppliedBackdrop, 'mica');
  assert.equal(second.windowsBackdropFallback, true);
  assert.deepEqual(second.currencyRatesEffective, { EUR: 0.9 });
  assert.equal(second.currencyRateInfo?.source, 'demo');
  assert.notEqual(first.factoryCredentialSource, 'env');
  assert.equal(second.factoryCredentialSource, 'env');
  assert.ok(!JSON.stringify(second).includes('private-env'));
});

test('main projects the current Hub, locale and accounts for settings reads and subscription IPC', async () => {
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const start = main.indexOf('function settingsForRenderer(');
  const end = main.indexOf('function systemDarkTrayUi(', start);
  assert.ok(start >= 0 && end > start);
  let hub = '';
  let id = 'first';
  let locale = 'en';
  const settings = {
    hubMode: 'local', claudeWebCookie: 'private-cookie', subscriptions: [{ id: 'cached' }],
    subscriptionsCacheHub: '', subscriptionsOrphaned: []
  };
  const init = main.indexOf('const desktopSubscriptions =');
  const stop = main.indexOf('function stopSyncCollector(', init);
  const register = main.match(/desktopSubscriptions\.registerIpc\(ipcMain\);/);
  assert.ok(init >= 0 && stop > init && register);
  /** @typedef {ReturnType<typeof rendererSettings>} Payload */
  /** @typedef {(event: {sender: object}, list: object[], base: {hub: string, updatedAt: string}) => Promise<Payload>} Save */
  /** @type {Map<string, Save>} */
  const handlers = new Map();
  /** @type {Payload[]} */
  const dock = [];
  /** @type {{ project(): Payload, refresh(): Promise<boolean> }} */
  const { project, refresh } = vm.runInNewContext(`
    ${main.slice(init, stop)}
    ${main.slice(start, end)}
    ${register[0]}
    ({ project: settingsForRenderer, refresh: desktopSubscriptions.refresh })
  `, {
    connectDesktopSubscriptions, ipcMain: { handle: handlers.set.bind(handlers) },
    saveSettings: () => true, effectiveHubConfig: () => ({ url: hub }),
    fetchFromHub: async (/** @type {string} */ _url, /** @type {RequestInit} */ init) => Response.json(init.method
      ? { updatedAt: 'edited', subscriptions: JSON.parse(String(init.body)).subscriptions }
      : { updatedAt: hub + '/version', subscriptions: [{ id }] }),
    embeddedHub: null, icloudRuntimeHandle: null, pluginRuntime: null, dashboardWindow: null,
    pushSettingsToRenderer: () => assert.fail(), syncDockSurfaces: (/** @type {Payload} */ data) => dock.push(data),
    settings, projectRendererSettings, process: { env: {} },
    mainWindow: null, windowsAppliedBackdrop: () => 'transparent', windowsBackdropFallback: () => false,
    getSyncContentRuntime: () => ({ status: () => ({ enabled: {} }) }),
    trayMenuLocale: () => locale, collectorCalendarLocale: () => 'en-GB', windowsFontContext: () => undefined,
    codexAccountsForRenderer: () => [], antigravityAccountsForRenderer: () => [],
    getLocalAccountSnapshotsStore: () => ({ list: () => [] }),
    workbuddyAccountsForRenderer: () => [], mimoAccountsForRenderer: () => [],
    claudeAccountService: () => ({ accounts: () => [{ id }], legacyAccount: () => null, loginStatuses: () => ({ [id]: 'ok' }) }),
    effectiveRates: {}, rateCache: null, currentWindowToggleShortcutStatus: () => ({})
  });
  const local = project();
  assert.equal(local.deviceIconScope, 'local');
  assert.equal(local.claudeWebCookie, 'set');
  assert.equal(local.locale, 'en');
  hub = 'https://hub.example';
  id = 'next';
  locale = 'zh-TW';
  settings.claudeWebCookie = '';
  settings.hubMode = 'client';
  await refresh();
  const remote = project();
  assert.equal(remote.subscriptionsHub, hub);
  assert.equal(remote.deviceIconScope, hub);
  assert.equal(remote.subscriptionsUpdatedAt, hub + '/version');
  assert.equal(remote.subscriptionsShared, true);
  assert.deepEqual(remote.subscriptions, [{ id }]);
  assert.equal(remote.locale, locale);
  assert.deepEqual(remote.claudeManagedAccounts, [{ id }]);
  assert.deepEqual(remote.claudeWebLoginStatuses, { next: 'ok' });
  assert.equal(remote.claudeWebCookie, '');
  const save = handlers.get('subscriptions:save');
  assert.ok(save);
  const base = { hub, updatedAt: remote.subscriptionsUpdatedAt };
  const saved = await save({ sender: {} }, [], base);
  assert.equal(saved.subscriptionsUpdatedAt, 'edited');
  assert.deepEqual(saved.subscriptions, []);
  assert.equal(dock[0], saved);
  assert.equal(project().subscriptionsUpdatedAt, 'edited');
  hub = 'https://other.example';
  await assert.rejects(save({ sender: {} }, [], base), /hub_changed/);
});
