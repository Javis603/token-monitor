'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

function readAccountOwnersAndMain() {
  const owners = ['codex', 'antigravity', 'mimo', 'cursor', 'opencode', 'thirdparty'];
  return owners.map(id => fs.readFileSync(path.join(__dirname, '../../src/electron/providers', id, 'accountService.js'), 'utf8')).join('\n')
    + '\n' + fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
}


const root = path.join(__dirname, '..', '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('Antigravity settings manage quota accounts without exposing a local account switch', () => {
  const html = read('src/electron/renderer/index.html');
  const app = read('src/electron/renderer/limits/providerOwners/antigravity.js') + '\n' + read('src/electron/renderer/app.js');
  const preload = read('src/electron/preload.js');
  const antigravityRenderer = app.slice(
    app.indexOf('function renderAntigravityStatus()'),
    app.indexOf('function setup()')
  );
  const antigravitySetup = app.slice(
    app.indexOf('async function startAntigravityLogin()'),
    app.indexOf(' return { state')
  );

  assert.match(html, /id="antigravityAccountGroup"/);
  assert.match(html, /id="antigravityAccountList" class="managed-account-list"/);
  assert.doesNotMatch(html, /id="antigravityAccountEmpty"/);
  assert.match(html, /id="antigravityAddAccountButton"/);
  assert.match(html, /id="antigravityCancelLoginButton"/);
  assert.doesNotMatch(html, /settings\.antigravity\.(?:description|localAccountNote)/);
  assert.match(app, /function renderAntigravityStatus\(\)/);
  assert.match(app, /t\('settings\.antigravity\.notConfigured'\)/);
  assert.match(app, /sources.length\) optionsInner.append\(limitProviderConnectionDetail/);
  assert.match(app, /window\.tokenMonitor\.antigravity\.setAccountEnabled/);
  assert.match(app, /window\.tokenMonitor\.antigravity\.removeAccount/);
  // Several Antigravity accounts render as the shared group, by account count
  // rather than by a wrapper of their own — the page has no per-provider group
  // builders left, so the count phrase is the catalog's own.
  assert.match(app, /nodes\.push\(renderLimitProviderGroup\(id, label, visibleProviders, color\)\)/);
  assert.equal(require('../../src/electron/renderer/providers/volcengine/windows')({}).groupCountKey, 'settings.volcengine.nPlans');
  assert.match(antigravityRenderer, /TokenMonitorLegacyAccountList\.create/);
  assert.match(antigravityRenderer, /accountList\.update\(accounts, host\.localProviderStatuses\('antigravity'\)\)/);
  assert.match(antigravityRenderer, /remove: account => window\.tokenMonitor\.antigravity\.removeAccount\(account\.id\)/);
  const panel = read('src/electron/renderer/limits/accountSlotsPanel.js');
  assert.match(panel, /let confirmingRemove = false/);
  assert.match(panel, /if \(!confirmingRemove\)/);
  assert.match(antigravitySetup, /refreshStats\(\{ force: true \}\)\.catch\(\(\) => \{\}\)/);
  assert.doesNotMatch(antigravitySetup, /await refreshStats\(\{ force: true \}\);/);
  assert.doesNotMatch(antigravityRenderer, /managed-account-remove-label/);
  assert.doesNotMatch(app, /antigravitySystemSwitch|switchAntigravityAccount/);
  assert.match(preload, /addAccount: \(\) => ipcRenderer\.invoke\('antigravity:addAccount'\)/);
  assert.match(preload, /cancelLogin: \(\) => ipcRenderer\.invoke\('antigravity:cancelLogin'\)/);
});

test('Antigravity OAuth credentials remain in the main-process credential store', () => {
  const main = readAccountOwnersAndMain();
  const credentials = read('src/shared/credentialStore.js');

  assert.match(credentials, /readAntigravityCredential\(id/);
  assert.match(credentials, /\['providers', 'antigravity', 'accounts', accountId, 'credentials'\]/);
  assert.match(main, /antigravityManagedAccountsForCollector\(\)/);
  assert.match(main, /antigravityOAuth\.managedAccountsForCollector/);
  assert.match(main, /antigravityManagedAccounts: antigravityAccountsForRenderer\(\)/);
  assert.match(main, /normalizeAccountPatch\(patch, normalizedPatch\)/);
  const { normalizeAccountPatch } = require('../../src/electron/limits/accountSettings');
  const patch = { antigravityManagedAccounts: [{ id: 'private' }] };
  normalizeAccountPatch(patch, patch);
  assert.equal(Object.hasOwn(patch, 'antigravityManagedAccounts'), false);
  const app = read('src/electron/renderer/limits/providerOwners/antigravity.js') + '\n' + read('src/electron/renderer/app.js');
  const antigravityRenderer = app.slice(
    app.indexOf('function renderAntigravityStatus()'),
    app.indexOf('function setup()')
  );
  assert.doesNotMatch(antigravityRenderer, /accessToken|refreshToken|clientSecret|credentials/);
});

test('Antigravity account mutations rely on centralized settings rollback', () => {
  const main = readAccountOwnersAndMain();
  const antigravityHandlers = main.slice(
    main.indexOf('async function addAntigravityManagedAccount()'),
    main.indexOf('function normalizeMimoManagedAccounts(value)')
  );

  assert.doesNotMatch(antigravityHandlers, /previousAccounts/);
  assert.match(main, /catch \(error\) \{\s+settings = previousSettings;/);
  assert.match(antigravityHandlers, /if \(previousCredential\) writeAntigravityCredential/);
  assert.match(antigravityHandlers, /else removeAntigravityCredential/);
});

test('Antigravity account copy is complete in every locale', () => {
  const i18n = read('src/electron/renderer/i18n.js');
  const { MESSAGES } = require('../../src/electron/renderer/i18n');
  for (const key of [
    'settings.antigravity.title',
    'settings.antigravity.notConfigured',
    'settings.antigravity.addAccount',
    'settings.antigravity.loginFailed',
    'settings.antigravity.verificationRequired',
    'settings.antigravity.verificationRequiredDetail'
  ]) {
    assert.equal(i18n.split(`'${key}'`).length - 1, 6, `${key} should exist in all bundled locales`);
  }
  for (const locale of Object.keys(MESSAGES)) {
    assert.ok(String(MESSAGES[locale]['settings.limits.antigravityQuotaSource'] || '').trim(), `${locale} missing settings.limits.antigravityQuotaSource`);
    for (const suffix of ['auto', 'autoDesc', 'cli', 'cliDesc', 'oauth', 'oauthDesc', 'confirmAuto', 'confirmOauth', 'confirmAction']) {
      const key = `settings.limits.antigravityQuotaSource.${suffix}`;
      assert.ok(String(MESSAGES[locale][key] || '').trim(), `${locale} missing ${key}`);
    }
  }
});

test('Antigravity quota source defaults to CLI on fresh installs and upgrades', () => {
  const main = read('src/electron/main.js');
  const defaults = main.slice(main.indexOf('function defaultSettings('), main.indexOf('function normalizeDashboardStageView('));
  const readFn = main.slice(main.indexOf('function readSettings('), main.indexOf('function writeSettingsToDisk('));
  const { normalizeAntigravityQuotaSource } = require('../../src/shared/providers/antigravity/quotaSource');

  assert.match(defaults, /antigravityQuotaSource:\s*'cli'/);
  assert.match(readFn, /merged\.antigravityQuotaSource\s*=\s*normalizeAntigravityQuotaSource\(saved\.antigravityQuotaSource\);/);
  assert.match(readFn, /delete merged\.antigravityLocalLimitsEnabled;/);
  assert.doesNotMatch(readFn, /normalizeAntigravityQuotaSource\([^)]*,/);
  assert.equal(normalizeAntigravityQuotaSource(undefined), 'cli');
});

test('Antigravity quota source card shows active risk description and confirms higher-risk switches inline', async () => {
  const vm = require('node:vm');
  const { translate } = require('../../src/electron/renderer/i18n');
  const app = read('src/electron/renderer/app.js');
  const settingsDef = app.slice(
    app.indexOf('const LIMIT_PROVIDER_SETTINGS = {'),
    app.indexOf('function limitProviderSettingsRenderSignature(')
  );
  const renderDef = app.slice(
    app.indexOf('function antigravityQuotaSourceNeedsConfirmation('),
    app.indexOf('// The checklist of what a provider\'s card draws')
  );
  const byId = new Map();
  let focusedNode = null;
  const makeNode = (tag) => {
    const node = {
      tag, className: '', children: [], dataset: {}, attributes: {}, textContent: '', value: '',
      listeners: {},
      set id(v) { this._id = v; if (v) byId.set(v, this); },
      get id() { return this._id || ''; },
      append(...children) { this.children.push(...children); },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      addEventListener(event, cb) { this.listeners[event] = cb; },
      focus() { focusedNode = this; }
    };
    return node;
  };
  const saved = [];
  const state = { settings: {}, antigravityQuotaSourcePending: '' };
  let renderedList = null;
  const renderCurrent = () => {
    byId.clear();
    renderedList = context.limitProviderSettingsList('antigravity', context.LIMIT_PROVIDER_SETTINGS.antigravity);
    return renderedList;
  };
  const context = {
    state,
    t: (key) => translate('en', key),
    document: {
      body: { id: 'body' },
      get activeElement() { return focusedNode || this.body; },
      getElementById: (id) => byId.get(id) || null,
      createElement: makeNode
    },
    saveSettings: async (patch) => {
      saved.push({ ...patch });
      Object.assign(state.settings, patch);
      renderCurrent();
    },
    renderLimitProviderCheckboxes: () => renderCurrent()
  };
  vm.runInNewContext(`${settingsDef}\n${renderDef}\nthis.LIMIT_PROVIDER_SETTINGS = LIMIT_PROVIDER_SETTINGS;\nthis.limitProviderSettingsList = limitProviderSettingsList;`, context);

  // Initial unset card defaults to CLI only + description without confirmation notice.
  renderCurrent();
  const initialSelect = byId.get('antigravityQuotaSourceSelect');
  assert.ok(initialSelect);
  assert.equal(initialSelect.value, 'cli');
  assert.deepEqual(initialSelect.children.map(o => o.value), ['cli', 'auto', 'oauth']);
  assert.deepEqual(initialSelect.children.map(o => o.dataset.selectDescription), [
    'settings.limits.antigravityQuotaSource.cliDesc',
    'settings.limits.antigravityQuotaSource.autoDesc',
    'settings.limits.antigravityQuotaSource.oauthDesc'
  ]);
  assert.equal(byId.get('antigravityQuotaSourceSelectDesc').textContent, translate('en', 'settings.limits.antigravityQuotaSource.cliDesc'));
  assert.equal(byId.get('antigravityQuotaSourceConfirmButton'), undefined);

  // CLI -> Auto does not save yet; opens inline confirmation and Cancel reverts cleanly.
  initialSelect.value = 'auto';
  initialSelect.listeners.change();
  assert.equal(saved.length, 0);
  assert.equal(state.antigravityQuotaSourcePending, 'auto');
  assert.equal(byId.get('antigravityQuotaSourceSelect').value, 'cli');
  assert.ok(byId.get('antigravityQuotaSourceConfirmButton'));
  assert.ok(byId.get('antigravityQuotaSourceCancelButton'));
  assert.equal(renderedList.children[0].children.at(-1).attributes.role, 'alert');

  byId.get('antigravityQuotaSourceCancelButton').listeners.click();
  assert.equal(saved.length, 0);
  assert.equal(state.antigravityQuotaSourcePending, '');
  assert.equal(byId.get('antigravityQuotaSourceConfirmButton'), undefined);
  assert.equal(focusedNode, byId.get('antigravityQuotaSourceSelect'));

  // CLI -> Linked accounts only requires confirmation, and Confirm persists it.
  byId.get('antigravityQuotaSourceSelect').value = 'oauth';
  byId.get('antigravityQuotaSourceSelect').listeners.change();
  assert.equal(state.antigravityQuotaSourcePending, 'oauth');
  assert.equal(saved.length, 0);
  const confirmBtn = byId.get('antigravityQuotaSourceConfirmButton');
  focusedNode = confirmBtn;
  confirmBtn.listeners.click();
  await new Promise(setImmediate);
  assert.deepEqual(saved, [{ antigravityQuotaSource: 'oauth' }]);
  assert.equal(state.antigravityQuotaSourcePending, '');
  assert.equal(byId.get('antigravityQuotaSourceSelect').value, 'oauth');
  assert.equal(byId.get('antigravityQuotaSourceSelectDesc').textContent, translate('en', 'settings.limits.antigravityQuotaSource.oauthDesc'));

  // OAuth -> Auto saves immediately without confirmation.
  byId.get('antigravityQuotaSourceSelect').value = 'auto';
  byId.get('antigravityQuotaSourceSelect').listeners.change();
  await new Promise(setImmediate);
  assert.deepEqual(saved.at(-1), { antigravityQuotaSource: 'auto' });

  // Auto -> OAuth requires confirmation before persisting.
  byId.get('antigravityQuotaSourceSelect').value = 'oauth';
  byId.get('antigravityQuotaSourceSelect').listeners.change();
  assert.equal(state.antigravityQuotaSourcePending, 'oauth');
  assert.equal(saved.length, 2);
  assert.ok(byId.get('antigravityQuotaSourceConfirmButton'));

  // Auto -> CLI saves immediately without confirmation and clears pending confirmation.
  byId.get('antigravityQuotaSourceSelect').value = 'cli';
  byId.get('antigravityQuotaSourceSelect').listeners.change();
  await new Promise(setImmediate);
  assert.deepEqual(saved.at(-1), { antigravityQuotaSource: 'cli' });
  assert.equal(state.antigravityQuotaSourcePending, '');
  assert.equal(byId.get('antigravityQuotaSourceConfirmButton'), undefined);
  assert.equal(byId.get('antigravityQuotaSourceSelect').value, 'cli');
  assert.equal(byId.get('antigravityQuotaSourceSelectDesc').textContent, translate('en', 'settings.limits.antigravityQuotaSource.cliDesc'));
});

test('Antigravity settings use the device-specific key to rename and reorder the local CLI row', () => {
  const { create } = require('../../src/electron/renderer/limits/providerOwners/antigravity');
  const node = { classList: { add() {}, toggle() {} } };
  const settings = {};
  const cli = { source: 'cli', accountKey: 'cli-key', status: 'ok' };
  let local = [];
  let list;
  const owner = create({
    initial: {}, document: { getElementById: () => node },
    window: { tokenMonitor: {}, TokenMonitorLegacyAccountList: {
      create(options) {
        list = options;
        return { update() {} };
      }
    } },
    getSettings: () => settings, isSettingsSurfaceVisible: () => true,
    getAccountContext: () => ({}),
    accountShellApi: { render() {} }, renderSettingsSummaries() {},
    localProviderStatuses: () => [cli], strictLocalProviderStatuses: () => local,
    t: key => key
  });
  owner.renderAntigravityStatus();
  assert.deepEqual(list.localAccounts(), []);
  local = [cli];
  const [row] = list.localAccounts();
  assert.equal(row.accountKey, cli.accountKey);
  assert.equal(row.canPause, false);
  assert.equal(list.sourceLabel(row), 'settings.limits.sources.cli');

  assert.deepEqual(list.statusReading({ id: 'a', source: 'oauth' }, { status: 'ok' }), { status: 'disabled' });
  assert.deepEqual(list.statusReading({ id: 'local-cli', source: 'local-cli' }, { status: 'ok' }), { status: 'ok' });
  assert.deepEqual(list.statusReading({ id: 'r', source: 'remote' }, { status: 'ok' }), { status: 'ok' });

  settings.antigravityQuotaSource = 'cli';
  assert.deepEqual(list.statusReading({ id: 'a', source: 'oauth' }, undefined), { status: 'disabled' });
  assert.deepEqual(list.statusReading({ id: 'local-cli', source: 'local-cli' }, { status: 'ok' }), { status: 'ok' });
  assert.deepEqual(list.statusReading({ id: 'r', source: 'remote' }, { status: 'ok' }), { status: 'ok' });

  for (const mode of ['auto', 'oauth']) {
    settings.antigravityQuotaSource = mode;
    assert.equal(list.statusReading({ id: 'a', source: 'oauth' }, undefined), undefined);
    const unavailable = { status: 'unavailable' };
    assert.equal(list.statusReading({ id: 'a', source: 'oauth' }, unavailable), unavailable);
  }

  settings.antigravityQuotaSource = 'oauth';
  assert.deepEqual(list.localAccounts(), []);
});
