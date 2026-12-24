'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { desktopSettings } = require('../fixtures/desktopSettings');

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
  assert.match(app, /if \(sources.length\) connection = limitProviderConnectionDetail\(/);
  assert.match(app, /moveLimitProviderLiveNode\(optionsInner, connection\)/);
  assert.match(app, /window\.tokenMonitor\.antigravity\.setAccountEnabled/);
  assert.match(app, /window\.tokenMonitor\.antigravity\.removeAccount/);
  // Several Antigravity accounts render as the shared group, by account count
  // rather than by a wrapper of their own — the page has no per-provider group
  // builders left, so the count phrase is the catalog's own.
  assert.match(app, /nodes\.push\(renderLimitProviderGroup\(id, label, visibleProviders, color\)\)/);
  assert.equal(require('../../src/electron/renderer/providers/volcengine/windows')({}).groupCountKey, 'settings.volcengine.nPlans');
  assert.match(antigravityRenderer, /TokenMonitorLegacyAccountList\.create/);
  assert.match(antigravityRenderer, /accountList\.update\(accounts, host\.localProviderStatuses\('antigravity'\)\)/);
  assert.match(antigravityRenderer, /remove: async account => \{[\s\S]*forgetRememberedAccount\(account\.accountKey\)[\s\S]*removeAccount\(account\.id\)/);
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
    for (const suffix of ['auto', 'autoDesc', 'cli', 'cliDesc', 'oauth', 'oauthDesc', 'confirmAuto', 'confirmOauth', 'confirmAction']) {
      const key = `settings.limits.antigravityQuotaSource.${suffix}`;
      assert.ok(String(MESSAGES[locale][key] || '').trim(), `${locale} missing ${key}`);
    }
    for (const key of [
      'settings.antigravity.forgetCachedSnapshot',
      'settings.limits.antigravityRememberSignedOut',
      'settings.limits.antigravityRememberSignedOutDesc',
      'limits.antigravity.activeAccountHint',
      'limits.remembered.signedOutBadge',
      'limits.remembered.lastSeen',
      'limits.remembered.resetPassedReady',
      'limits.remembered.lastSeenPercent'
    ]) {
      assert.ok(String(MESSAGES[locale][key] || '').trim(), `${locale} missing ${key}`);
    }
    const desc = String(MESSAGES[locale]['settings.limits.antigravityRememberSignedOutDesc'] || '');
    assert.ok(
      desc.includes(MESSAGES[locale]['settings.limits.antigravityQuotaSource.cli'])
      && desc.includes(MESSAGES[locale]['settings.limits.antigravityQuotaSource.auto']),
      `${locale} description must name CLI and Auto modes: ${desc}`
    );
  }
});

test('Antigravity quota source defaults to CLI on fresh installs and upgrades', () => {
  const main = read('src/electron/main.js');
  const readFn = main.slice(main.indexOf('function readSettings('), main.indexOf('function writeSettingsToDisk('));
  const { normalizeAntigravityQuotaSource } = require('../../src/shared/providers/antigravity/quotaSource');

  assert.equal(desktopSettings().antigravityQuotaSource, 'cli');
  assert.match(readFn, /merged\.antigravityQuotaSource\s*=\s*normalizeAntigravityQuotaSource\(saved\.antigravityQuotaSource\);/);
  assert.match(readFn, /delete merged\.antigravityLocalLimitsEnabled;/);
  assert.doesNotMatch(readFn, /normalizeAntigravityQuotaSource\([^)]*,/);
  assert.equal(normalizeAntigravityQuotaSource(undefined), 'cli');
});

test('Antigravity Connection card embeds the quota source selector and confirms higher-risk switches inline', async () => {
  const vm = require('node:vm');
  const { LIMIT_PROVIDER_ACCOUNTS } = require('../../src/shared/limits/accounts');
  const { limitConnectionSourcesForRenderer } = require('../../src/electron/limits/accountSettings');
  const presentation = require('../../src/electron/renderer/limits/providerPresentation');
  const connectionPresentation = require('../../src/electron/renderer/limits/connectionPresentation');
  const { translate } = require('../../src/electron/renderer/i18n');
  const app = read('src/electron/renderer/app.js');
  const settingsDef = app.slice(
    app.indexOf('const LIMIT_PROVIDER_SETTINGS = {'),
    app.indexOf('function limitProviderSettingsRenderSignature(')
  );
  const connectionDef = app.slice(
    app.indexOf('function limitProviderConnectionDetail('),
    app.indexOf('// Single entry point for the provider options')
  );
  const byId = new Map();
  let focusedNode = null;
  const makeNode = (tag) => ({
    tag, className: '', children: [], dataset: {}, attributes: {}, textContent: '', value: '',
    listeners: {},
    set id(v) { this._id = v; if (v) byId.set(v, this); },
    get id() { return this._id || ''; },
    append(...children) { this.children.push(...children); },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    addEventListener(event, cb) { this.listeners[event] = cb; },
    querySelector(selector) {
      const cls = selector.startsWith('.') ? selector.slice(1) : '';
      const queue = [...this.children];
      while (queue.length) {
        const next = queue.shift();
        if (cls && String(next.className || '').split(/\s+/).includes(cls)) return next;
        if (Array.isArray(next.children)) queue.push(...next.children);
      }
      return null;
    },
    replaceWith() {},
    focus() { focusedNode = this; }
  });
  const saved = [];
  let localReadings = [];
  let liveLanes = new Set();
  let liveChangeHandler = null;
  let renderedPanel = null;
  const antigravitySources = LIMIT_PROVIDER_ACCOUNTS.find(entry => entry.id === 'antigravity').sources;
  const state = {
    settings: { limitConnectionSources: limitConnectionSourcesForRenderer() },
    antigravityQuotaSourcePending: ''
  };
  const renderCurrent = () => {
    byId.clear();
    renderedPanel = context.limitProviderConnectionDetail('antigravity', antigravitySources, localReadings);
    return renderedPanel;
  };
  const findNodes = (root, predicate) => {
    const out = [];
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (predicate(node)) out.push(node);
      if (Array.isArray(node.children)) node.children.forEach(walk);
    };
    walk(root);
    return out;
  };
  const context = {
    state,
    currentLocale: () => 'en',
    t: (key, params) => translate('en', key, params),
    els: {
      limitProviderCheckboxes: {
        querySelector: (selector) => selector.includes('data-provider="antigravity"') ? renderedPanel : null
      }
    },
    enabledLimitProviderSet: () => new Set(['antigravity']),
    strictLocalProviderStatuses: () => localReadings,
    limitProviderPresentationApi: presentation,
    document: {
      body: { id: 'body' },
      get activeElement() { return focusedNode || this.body; },
      getElementById: (id) => byId.get(id) || null,
      createElement: makeNode
    },
    window: {
      TokenMonitorConnectionPresentation: connectionPresentation,
      TokenMonitorAccountSlotsPanel: {
        liveSourceIds: () => liveLanes,
        onLiveSourcesChange: (fn) => { liveChangeHandler = fn; }
      }
    },
    saveSettings: async (patch) => {
      saved.push({ ...patch });
      Object.assign(state.settings, patch);
      renderCurrent();
    },
    renderLimitProviderCheckboxes: () => renderCurrent()
  };
  vm.runInNewContext(`${settingsDef}\n${connectionDef}\nthis.LIMIT_PROVIDER_SETTINGS = LIMIT_PROVIDER_SETTINGS;\nthis.limitProviderConnectionDetail = limitProviderConnectionDetail;`, context);
  assert.deepEqual(JSON.parse(JSON.stringify(context.LIMIT_PROVIDER_SETTINGS.antigravity)), [{
    key: 'antigravityRememberSignedOutAccounts',
    titleKey: 'settings.limits.antigravityRememberSignedOut',
    descKey: 'settings.limits.antigravityRememberSignedOutDesc',
    defaultValue: false
  }]);
  assert.equal(context.LIMIT_PROVIDER_SETTINGS.antigravity[0].isAvailable?.({}), true);
  assert.equal(context.LIMIT_PROVIDER_SETTINGS.antigravity[0].isAvailable?.({ antigravityQuotaSource: 'cli' }), true);
  assert.equal(context.LIMIT_PROVIDER_SETTINGS.antigravity[0].isAvailable?.({ antigravityQuotaSource: 'auto' }), true);
  assert.equal(context.LIMIT_PROVIDER_SETTINGS.antigravity[0].isAvailable?.({ antigravityQuotaSource: 'oauth' }), false);

  // Initial unset card defaults to CLI only inside the Connection card with no duplicate description.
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
  assert.equal(findNodes(renderedPanel, node => node.className === 'settings-item-desc').length, 0);
  assert.equal(byId.get('antigravityQuotaSourceConfirmButton'), undefined);

  // CLI -> Auto does not save yet; opens inline confirmation and Cancel reverts cleanly.
  initialSelect.value = 'auto';
  initialSelect.listeners.change();
  assert.equal(saved.length, 0);
  assert.equal(state.antigravityQuotaSourcePending, 'auto');
  assert.equal(byId.get('antigravityQuotaSourceSelect').value, 'cli');
  assert.ok(byId.get('antigravityQuotaSourceConfirmButton'));
  assert.ok(byId.get('antigravityQuotaSourceCancelButton'));
  assert.equal(findNodes(renderedPanel, node => node.className === 'limit-provider-confirm-notice')[0]?.attributes.role, 'alert');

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

  // OAuth -> Auto saves immediately without confirmation.
  byId.get('antigravityQuotaSourceSelect').value = 'auto';
  byId.get('antigravityQuotaSourceSelect').listeners.change();
  await new Promise(setImmediate);
  assert.deepEqual(saved.at(-1), { antigravityQuotaSource: 'auto' });

  // Auto -> OAuth requires confirmation before persisting, and live source updates
  // keep the selector and confirmation notice intact while swapping only the badge list.
  byId.get('antigravityQuotaSourceSelect').value = 'oauth';
  byId.get('antigravityQuotaSourceSelect').listeners.change();
  assert.equal(state.antigravityQuotaSourcePending, 'oauth');
  assert.equal(saved.length, 2);
  const noticeBefore = findNodes(renderedPanel, node => node.className === 'limit-provider-confirm-notice')[0];
  const selectBefore = byId.get('antigravityQuotaSourceSelect');
  let replacedListWith = null;
  const oldList = renderedPanel.querySelector('.connection-source-list');
  oldList.replaceWith = (nextList) => { replacedListWith = nextList; };
  liveLanes = new Set(['oauth']);
  liveChangeHandler('antigravity');
  assert.ok(replacedListWith);
  assert.equal(byId.get('antigravityQuotaSourceConfirmButton')?.textContent, translate('en', 'settings.limits.antigravityQuotaSource.confirmAction'));
  assert.equal(findNodes(renderedPanel, node => node.className === 'limit-provider-confirm-notice')[0], noticeBefore);
  assert.equal(findNodes(renderedPanel, node => node.id === 'antigravityQuotaSourceSelect')[0], selectBefore);
  assert.equal(context.limitProviderConnectionDetail('antigravity', antigravitySources, localReadings, renderedPanel), renderedPanel);

  // Auto -> CLI saves immediately without confirmation and clears pending confirmation.
  selectBefore.value = 'cli';
  selectBefore.listeners.change();
  await new Promise(setImmediate);
  assert.deepEqual(saved.at(-1), { antigravityQuotaSource: 'cli' });
  assert.equal(state.antigravityQuotaSourcePending, '');
  assert.equal(byId.get('antigravityQuotaSourceConfirmButton'), undefined);
  assert.equal(byId.get('antigravityQuotaSourceSelect').value, 'cli');
  assert.equal(findNodes(renderedPanel, node => node.className === 'settings-item-desc').length, 0);
});

test('leaving Antigravity disarms confirmation and reselecting the same mode restores it', async () => {
  const vm = require('node:vm');
  const { LIMIT_PROVIDER_ACCOUNTS } = require('../../src/shared/limits/accounts');
  const { limitConnectionSourcesForRenderer } = require('../../src/electron/limits/accountSettings');
  const connectionPresentation = require('../../src/electron/renderer/limits/connectionPresentation');
  const { translate } = require('../../src/electron/renderer/i18n');
  const app = read('src/electron/renderer/app.js');
  const expandDef = app.slice(
    app.indexOf('function setLimitProviderSettingsExpanded('),
    app.indexOf('// Provider-scoped options, rendered under their own row')
  );
  const connectionDef = app.slice(
    app.indexOf('function limitProviderConnectionDetail('),
    app.indexOf('// Single entry point for the provider options')
  );
  const signatureDef = app.slice(
    app.indexOf('const LIMIT_PROVIDER_SETTINGS = {'),
    app.indexOf('function limitProviderSettingsList(')
  );
  const byId = new Map();
  let removedNodes = 0;
  let renderedPanel = null;
  const antigravitySources = LIMIT_PROVIDER_ACCOUNTS.find(entry => entry.id === 'antigravity').sources;
  const makeNode = (tag) => ({
    tag, className: '', children: [], dataset: {}, attributes: {}, textContent: '', value: '',
    listeners: {},
    set id(v) { this._id = v; if (v) byId.set(v, this); },
    get id() { return this._id || ''; },
    append(...children) { this.children.push(...children); },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    addEventListener(event, cb) { this.listeners[event] = cb; },
    querySelector(selector) { return findNode(this, selector); },
    replaceWith() {},
    remove() { this.removed = true; removedNodes++; },
    focus() {}
  });
  const saved = [];
  const state = {
    settings: { limitConnectionSources: limitConnectionSourcesForRenderer() },
    antigravityQuotaSourcePending: '',
    limitProviderSettingsExpanded: 'antigravity'
  };
  const findNode = (root, selector) => {
    const queue = root ? [root] : [];
    while (queue.length) {
      const node = queue.shift();
      if (node.removed) continue;
      if (node.className.split(' ').includes(selector.slice(1))) return node;
      if (Array.isArray(node.children)) queue.push(...node.children);
    }
    return null;
  };
  const context = {
    state,
    currentLocale: () => 'en',
    t: (key, params) => translate('en', key, params),
    els: {
      limitProviderCheckboxes: {
        querySelector: (selector) => selector.endsWith('.limit-provider-confirm-notice')
          ? findNode(renderedPanel, '.limit-provider-confirm-notice') : renderedPanel,
        querySelectorAll: () => []
      }
    },
    accountShellApi: { setDisclosureBody() {} },
    enabledLimitProviderSet: () => new Set(['antigravity']),
    desktopLimitProviders: () => [{ id: 'antigravity' }],
    limitProviderOrderApi: { orderedLimitProviders: providers => providers },
    limitProviderUsageItemRows: () => [],
    strictLocalProviderStatuses: () => [],
    limitProviderQuery: () => '',
    document: {
      body: { id: 'body' },
      activeElement: null,
      getElementById: (id) => byId.get(id) || null,
      createElement: makeNode
    },
    window: {
      TokenMonitorConnectionPresentation: connectionPresentation,
      TokenMonitorAccountSlotsPanel: { liveSourceIds: () => new Set(), onLiveSourcesChange() {} }
    },
    saveSettings: async (patch) => {
      saved.push({ ...patch });
      Object.assign(state.settings, patch);
    },
    renderLimitProviderCheckboxes: () => {
      const signature = context.limitProviderSettingsRenderSignature({});
      if (state.limitProviderRenderSignature === signature) return;
      renderedPanel = context.limitProviderConnectionDetail('antigravity', antigravitySources, [], renderedPanel);
      state.limitProviderRenderSignature = signature;
    }
  };
  vm.runInNewContext(
    `${expandDef}\n${connectionDef}\n${signatureDef}`,
    context
  );

  for (const [nextTarget, pendingMode] of [['', 'auto'], ['codex', 'oauth']]) {
    state.limitProviderSettingsExpanded = 'antigravity';
    context.renderLimitProviderCheckboxes();
    byId.get('antigravityQuotaSourceSelect').value = pendingMode;
    byId.get('antigravityQuotaSourceSelect').listeners.change();
    assert.equal(state.antigravityQuotaSourcePending, pendingMode);
    const staleConfirm = byId.get('antigravityQuotaSourceConfirmButton');
    assert.ok(staleConfirm);
    const priorRemovals = removedNodes;

    context.setLimitProviderSettingsExpanded(nextTarget);
    assert.equal(state.antigravityQuotaSourcePending, '');
    assert.equal(removedNodes, priorRemovals + 1);

    staleConfirm.listeners.click();
    await new Promise(setImmediate);
    assert.equal(saved.length, 0);

    context.setLimitProviderSettingsExpanded('antigravity');
    byId.get('antigravityQuotaSourceSelect').value = pendingMode;
    byId.get('antigravityQuotaSourceSelect').listeners.change();
    const notice = findNode(renderedPanel, '.limit-provider-confirm-notice');
    assert.ok(notice, 'the confirmation should reappear without a readings update');
    assert.notEqual(byId.get('antigravityQuotaSourceConfirmButton'), staleConfirm);
    byId.get('antigravityQuotaSourceCancelButton').listeners.click();
  }
});

test('Antigravity settings use the device-specific key to rename and reorder the local CLI row', () => {
  const { create } = require('../../src/electron/renderer/limits/providerOwners/antigravity');
  const node = { classList: { add() {}, toggle() {} } };
  const settings = {};
  const cli = { source: 'cli', accountKey: 'cli-key', status: 'ok' };
  let local = [];
  let list, rows;
  const owner = create({
    initial: {}, document: { getElementById: () => node },
    window: { tokenMonitor: {}, TokenMonitorLegacyAccountList: {
      create(options) {
        list = options;
        return { update(accounts) { rows = accounts; } };
      }
    } },
    getSettings: () => settings, isSettingsSurfaceVisible: () => true,
    getAccountContext: () => ({}),
    accountShellApi: { render() {} }, renderSettingsSummaries() {},
    localProviderStatuses: () => [cli], strictLocalProviderStatuses: () => local,
    t: key => key
  });
  owner.renderAntigravityStatus();
  owner.refreshReadings();
  assert.deepEqual(rows, []);
  local = [cli];
  owner.refreshReadings();
  const [row] = rows;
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
  owner.refreshReadings();
  assert.deepEqual(rows, []);
});

test('Antigravity settings list, deduplicate, label, and forget remembered signed-out accounts', async () => {
  const { create } = require('../../src/electron/renderer/limits/providerOwners/antigravity');
  const { accountStatus } = require('../../src/electron/renderer/limits/accountSlotsPanel');
  const node = { classList: { add() {}, toggle() {} } };
  const forgotten = [];
  let refreshed = 0;
  const managedInitial = [{ id: 'oauth-1', accountKey: 'oauth-active-key', enabled: true }];
  const settings = {
    antigravityQuotaSource: 'cli',
    antigravityRememberSignedOutAccounts: false,
    antigravityManagedAccounts: [...managedInitial],
    antigravityRememberedAccounts: [
      { id: 'cli-key', accountKey: 'cli-key', accountEmail: 'work@gmail.com', source: 'cli' },
      { id: 'oauth-active-key', accountKey: 'oauth-active-key', accountEmail: 'managed@gmail.com', source: 'cli' },
      { id: 'parked-cli', accountKey: 'parked-cli', accountEmail: 'personal@gmail.com', source: 'cli' },
      { id: 'parked-rpc', accountKey: 'parked-rpc', accountEmail: 'backup@gmail.com', source: 'rpc' }
    ]
  };
  const cli = { source: 'cli', accountKey: 'cli-key', status: 'ok' };
  let list, rows;
  const owner = create({
    initial: {},
    document: { getElementById: () => node },
    window: {
      tokenMonitor: {
        antigravity: {
          forgetRememberedAccount: async (accountKey) => {
            forgotten.push(accountKey);
            return {
              ok: true,
              removed: true,
              accounts: settings.antigravityRememberedAccounts.filter(item => item.accountKey !== accountKey)
            };
          },
          removeAccount: async () => { throw new Error('should not remove managed account'); }
        }
      },
      TokenMonitorLegacyAccountList: {
        create(options) {
          list = options;
          return { update(accounts) { rows = accounts; } };
        }
      }
    },
    getSettings: () => settings,
    isSettingsSurfaceVisible: () => true,
    getAccountContext: () => ({}),
    accountShellApi: { render() {} },
    renderSettingsSummaries() {},
    refreshStats: async () => { refreshed += 1; },
    localProviderStatuses: () => [cli],
    strictLocalProviderStatuses: () => [cli],
    t: key => key
  });

  owner.renderAntigravityStatus();
  assert.deepEqual(rows.filter(r => r.source === 'remembered-local'), []);

  // Enabled in CLI mode: includes parked accounts, dedupes live CLI and enabled OAuth.
  settings.antigravityRememberSignedOutAccounts = true;
  owner.refreshReadings();
  const rememberedCli = rows.filter(r => r.source === 'remembered-local');
  assert.deepEqual(rememberedCli.map(r => r.id), ['remembered:parked-cli', 'remembered:parked-rpc']);
  assert.equal(list.sourceLabel(rememberedCli[0]), 'settings.limits.sources.cli');
  assert.equal(list.sourceLabel(rememberedCli[1]), 'settings.limits.sources.desktop');
  assert.equal(rememberedCli[0].canPause, false);
  assert.equal(rememberedCli[0].canReplace, false);
  assert.equal(rememberedCli[0].removable, true);

  // Cached reading passes through instead of becoming disabled in CLI mode.
  const cachedReading = { status: 'ok', rememberedLocal: true, windows: [] };
  assert.equal(list.statusReading(rememberedCli[0], cachedReading), cachedReading);
  assert.deepEqual(list.statusReading(rememberedCli[0], undefined), { status: 'ok', rememberedLocal: true });
  assert.equal(accountStatus({ enabled: true }, cachedReading, true, false), 'cached');

  // Enabled in Auto mode: still lists remembered accounts.
  settings.antigravityQuotaSource = 'auto';
  owner.refreshReadings();
  assert.equal(rows.filter(r => r.source === 'remembered-local').length, 2);

  // Disabled in OAuth-only mode: hides remembered accounts.
  settings.antigravityQuotaSource = 'oauth';
  owner.refreshReadings();
  assert.equal(rows.filter(r => r.source === 'remembered-local').length, 0);

  // Forgetting a remembered account removes only from remembered list, never managed OAuth.
  settings.antigravityQuotaSource = 'cli';
  owner.refreshReadings();
  const removeResult = await list.remove(rememberedCli[0]);
  await list.changed(removeResult);
  assert.deepEqual(forgotten, ['parked-cli']);
  assert.equal(refreshed, 1);
  assert.deepEqual(settings.antigravityManagedAccounts, managedInitial);
  assert.deepEqual(settings.antigravityRememberedAccounts.map(item => item.accountKey), ['cli-key', 'oauth-active-key', 'parked-rpc']);
});

test('Antigravity settings recognize live RPC as connected, skip remembered rows as live, and merge paused managed accounts', async () => {
  const { create } = require('../../src/electron/renderer/limits/providerOwners/antigravity');
  const { accountStatus } = require('../../src/electron/renderer/limits/accountSlotsPanel');
  const node = { classList: { add() {}, toggle() {} } };
  const forgotten = [];
  let refreshed = 0;
  const managedPaused = { id: 'oauth-paused', accountKey: 'paused-key', accountEmail: 'paused@gmail.com', enabled: false };
  const settings = {
    antigravityQuotaSource: 'auto',
    antigravityRememberSignedOutAccounts: true,
    antigravityManagedAccounts: [managedPaused],
    antigravityRememberedAccounts: [
      { id: 'rpc-live-key', accountKey: 'rpc-live-key', accountEmail: 'live-rpc@gmail.com', source: 'rpc' },
      { id: 'paused-key', accountKey: 'paused-key', accountEmail: 'paused@gmail.com', source: 'cli' },
      { id: 'rem-only', accountKey: 'rem-only', accountEmail: 'rem@gmail.com', source: 'cli' }
    ]
  };
  let localRows = [
    { source: 'rpc', accountKey: 'rpc-live-key', accountEmail: 'live-rpc@gmail.com', status: 'ok', stale: false },
    { source: 'cli', accountKey: 'rem-only', accountEmail: 'rem@gmail.com', status: 'ok', rememberedLocal: true }
  ];
  let list, rows;
  const owner = create({
    initial: {},
    document: { getElementById: () => node },
    window: {
      tokenMonitor: {
        antigravity: {
          forgetRememberedAccount: async (accountKey) => {
            forgotten.push(accountKey);
            return {
              ok: true,
              removed: true,
              accounts: settings.antigravityRememberedAccounts.filter(item => item.accountKey !== accountKey)
            };
          },
          removeAccount: async () => { throw new Error('should not remove managed account'); }
        }
      },
      TokenMonitorLegacyAccountList: {
        create(options) {
          list = options;
          return { update(accounts) { rows = accounts; } };
        }
      }
    },
    getSettings: () => settings,
    isSettingsSurfaceVisible: () => true,
    getAccountContext: () => ({}),
    accountShellApi: { render() {} },
    renderSettingsSummaries() {},
    refreshStats: async () => { refreshed += 1; },
    localProviderStatuses: () => localRows,
    strictLocalProviderStatuses: () => localRows,
    t: key => key
  });

  owner.renderAntigravityStatus();

  // Live RPC row appears as connected local-rpc, never as remembered-local.
  const rpcRows = rows.filter(r => r.accountKey === 'rpc-live-key');
  assert.equal(rpcRows.length, 1);
  assert.equal(rpcRows[0].source, 'local-rpc');
  assert.equal(list.sourceLabel(rpcRows[0]), 'settings.limits.sources.desktop');
  assert.equal(accountStatus(rpcRows[0], list.statusReading(rpcRows[0], localRows[0]), true, false), 'connected');

  // Remembered row in strictLocalProviderStatuses must never be promoted to live local-cli.
  const remOnlyRows = rows.filter(r => r.accountKey === 'rem-only');
  assert.equal(remOnlyRows.length, 1);
  assert.equal(remOnlyRows[0].source, 'remembered-local');

  // Paused managed OAuth account merges into a single row with preserved controls + separate forget action.
  const pausedRows = rows.filter(r => r.accountKey === 'paused-key');
  assert.equal(pausedRows.length, 1);
  assert.equal(pausedRows[0].id, 'oauth-paused');
  assert.equal(pausedRows[0].managedEnabled, false);
  assert.equal(pausedRows[0].hasRememberedSnapshot, true);
  assert.equal(list.detailText(pausedRows[0]), 'settings.slots.paused');
  assert.equal(accountStatus(pausedRows[0], list.statusReading(pausedRows[0], undefined), true, false), 'cached');

  const actions = list.actions();
  assert.equal(actions.length, 1);
  assert.equal(actions[0].labelKey, 'settings.antigravity.forgetCachedSnapshot');
  assert.equal(actions[0].visible(pausedRows[0]), true);
  assert.equal(actions[0].visible(remOnlyRows[0]), false);
  assert.equal(actions[0].visible(rpcRows[0]), false);

  await actions[0].run(pausedRows[0]);
  assert.deepEqual(forgotten, ['paused-key']);
  assert.equal(refreshed, 1);
  assert.equal(owner.state.antigravityAccountError, '');
  assert.deepEqual(settings.antigravityManagedAccounts, [managedPaused]);
  assert.equal(rows.filter(r => r.accountKey === 'paused-key').length, 1);
  assert.equal(rows.find(r => r.accountKey === 'paused-key').hasRememberedSnapshot, undefined);

  // Failed forget (ok: false or rejection) surfaces an error; successful retry clears it.
  let forgetMode = 'false';
  settings.antigravityRememberedAccounts = [
    { id: 'paused-key', accountKey: 'paused-key', accountEmail: 'paused@gmail.com', source: 'cli' }
  ];
  const origForget = owner.renderAntigravityStatus;
  let errorRefreshes = 0;
  const errOwner = create({
    initial: {},
    document: { getElementById: () => node },
    window: {
      tokenMonitor: {
        antigravity: {
          forgetRememberedAccount: async () => {
            if (forgetMode === 'false') return { ok: false };
            if (forgetMode === 'throw') throw new Error('disk full');
            return { ok: true, removed: true, accounts: [] };
          },
          removeAccount: async () => { throw new Error('should not remove managed account'); }
        }
      },
      TokenMonitorLegacyAccountList: {
        create(options) {
          list = options;
          return { update(accounts) { rows = accounts; } };
        }
      }
    },
    getSettings: () => settings,
    isSettingsSurfaceVisible: () => true,
    getAccountContext: () => ({}),
    accountShellApi: { render() {} },
    renderSettingsSummaries() {},
    refreshStats: async () => { errorRefreshes += 1; },
    localProviderStatuses: () => [],
    strictLocalProviderStatuses: () => [],
    t: key => key
  });
  errOwner.renderAntigravityStatus();
  const errActions = list.actions();
  await errActions[0].run(rows.find(r => r.accountKey === 'paused-key'));
  assert.equal(errOwner.state.antigravityAccountError, 'settings.slots.failed');
  assert.equal(errorRefreshes, 0);

  forgetMode = 'throw';
  await errActions[0].run(rows.find(r => r.accountKey === 'paused-key'));
  assert.equal(errOwner.state.antigravityAccountError, 'settings.slots.failed');
  assert.equal(errorRefreshes, 0);

  forgetMode = 'ok';
  await errActions[0].run(rows.find(r => r.accountKey === 'paused-key'));
  assert.equal(errOwner.state.antigravityAccountError, '');
  assert.equal(errorRefreshes, 1);
  assert.ok(origForget);
});
