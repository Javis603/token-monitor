'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { limitProviderEntry } = require('../../src/shared/limits/registry');
const { parseLimitProviders } = require('../../src/shared/limits/collector');
const { accountKey: antigravityAccountKey } = require('../../src/shared/providers/antigravity/oauth');
const { normalizePluginAuthorSkin } = require('../../src/electron/plugins/runtime');
const { networkProxySource } = require('../../src/electron/networkProxy');
const { hubProfilesForRenderer } = require('../../src/electron/hubProfiles');
const { CREDENTIAL_SETTING_PATHS, credentialSettingsForRenderer } = require('../../src/shared/credentialStore');
const { normalizeCurrency } = require('../../src/shared/currency');
const { cachedRateInfo } = require('../../src/shared/exchangeRates');
const {
  accountFieldProjection,
  accountStatusProjection,
  limitAccountFormsForRenderer,
  limitConnectionSourcesForRenderer,
  rendererOmittedAccountKeys
} = require('../../src/electron/limits/accountSettings');

test('the main settings IPC projection hides provider secrets while retaining configured state', () => {
  const secrets = [];
  const settings = { language: 'en', hubHostSecret: 'allowed-host-secret', secret: 'allowed-client-secret' };
  for (const key of Object.keys(CREDENTIAL_SETTING_PATHS)) {
    if (key === 'hubHostSecret' || key === 'secret') continue;
    const value = `private-${key}-sentinel`;
    secrets.push(value);
    settings[key] = key === 'hubProfiles'
      ? [{ id: 'home', name: 'Home', hubUrl: 'https://home.example/private?token=hidden', secret: value, deviceId: 'laptop' }]
      : key.endsWith('AccountSlots')
      ? [limitProviderEntry(key.replace(/AccountSlots$/, ''))?.accountSlotOwner
        ? { id: 'saved', owner: { credential: { apiKey: value }, metadata: {} } }
        : { id: 'saved', values: Object.fromEntries((limitProviderEntry(key.replace(/AccountSlots$/, ''))?.fields || [])
          .filter(field => field.kind === 'credential').map(field => [field.key, value])) }]
      : key.endsWith('Profiles')
      ? { work: { enabled: true, cookie: value, apiKey: value, accessToken: value, futureSecret: value } }
      : value;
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
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const start = main.indexOf('function settingsForRenderer(');
  const end = main.indexOf('function systemDarkTrayUi(', start);
  assert.ok(start >= 0 && end > start);

  // Execute the production projection with real registry redactors. App services
  // are fixtures; this is not an Electron runtime test. The extracted source has
  // no source map and deliberately receives no credit against main.js coverage.
  const project = vm.runInNewContext(`${main.slice(start, end)}; settingsForRenderer`, {
    settings, parseLimitProviders, antigravityAccountKey, mainWindow: null, windowsAppliedBackdrop: () => 'transparent', windowsBackdropFallback: () => false,
    edgeDockSideForMode: require('../../src/electron/edgeDock/geometry').edgeDockSideForMode,
    networkProxySource, normalizePluginAuthorSkin, credentialSettingsForRenderer, hubProfilesForRenderer, accountFieldProjection, accountStatusProjection,
    limitAccountFormsForRenderer,
  limitConnectionSourcesForRenderer, rendererOmittedAccountKeys, process: { env: {} },
    getSyncContentRuntime: () => ({ status: () => ({ enabled: {} }) }),
    trayMenuLocale: () => 'en', collectorCalendarLocale: () => 'en-GB', SYNC_WEEK_STARTS_ON: 1, windowsFontContext: () => undefined,
    effectiveSubscriptions: () => [], subscriptionsAreShared: () => false,
    currentHubIdentity: () => 'local', subscriptionDocumentVersion: () => 0,
    subscriptionsDocumentFor: () => null, pendingOrphanedSubscriptions: () => [],
    codexAccountsForRenderer: () => [], antigravityAccountsForRenderer: () => [],
    workbuddyAccountsForRenderer: () => [], mimoAccountsForRenderer: () => [],
    claudeAccountService: () => ({ accounts: () => [], legacyAccount: () => null, loginStatuses: () => [] }),
    normalizeCurrency, cachedRateInfo, effectiveRates: {}, rateCache: null,
    currentWindowToggleShortcutStatus: () => ({})
  });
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
  assert.equal(projected.opencodeProfiles.work.cookie, 'set');
  assert.equal(projected.opencodeProfiles.work.apiKey, 'set');
  assert.equal(projected.opencodeProfiles.work.futureSecret, undefined);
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
