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

test('Antigravity settings manage linked quota accounts and expose CLI account switching separately', () => {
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
  assert.doesNotMatch(html, /antigravitySaveCliAccount|cliAccountHelp/);
  assert.match(preload, /antigravity:addCliAccount/);
  assert.match(preload, /antigravity:cancelCliLogin/);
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
  assert.match(antigravityRenderer, /window\.tokenMonitor\.antigravity\.removeAccount\(account\.id\)/);
  const panel = read('src/electron/renderer/limits/accountSlotsPanel.js');
  assert.match(panel, /let confirmingRemove = false/);
  assert.match(panel, /if \(!confirmingRemove\)/);
  assert.match(antigravitySetup, /refreshStats\(\{ force: true \}\)\.catch\(\(\) => \{\}\)/);
  assert.doesNotMatch(antigravitySetup, /await refreshStats\(\{ force: true \}\);/);
  assert.doesNotMatch(antigravityRenderer, /managed-account-remove-label/);
  assert.match(app, /window\.tokenMonitor\.antigravity\.switchCliAccount\(id\)/);
  assert.match(preload, /switchCliAccount: \(id\) => ipcRenderer\.invoke\('antigravity:switchCliAccount', id\)/);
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
  assert.equal(context.LIMIT_PROVIDER_SETTINGS.antigravity, undefined);

  // Initial unset card defaults to CLI (Recommended) inside the Connection card with no duplicate description.
  renderCurrent();
  const initialSelect = byId.get('antigravityQuotaSourceSelect');
  assert.ok(initialSelect);
  assert.equal(initialSelect.value, 'cli');
  assert.deepEqual(initialSelect.children.map(o => o.value), ['cli', 'auto', 'oauth']);
  assert.deepEqual(initialSelect.children.map(o => o.textContent), [
    'CLI (Recommended)', 'Hybrid (RPC & OAuth)', 'Linked accounts only (OAuth)'
  ]);
  assert.deepEqual(initialSelect.children.map(o => o.dataset.selectDescription), [
    'settings.limits.antigravityQuotaSource.cliDesc',
    'settings.limits.antigravityQuotaSource.autoDesc',
    'settings.limits.antigravityQuotaSource.oauthDesc'
  ]);
  assert.equal(findNodes(renderedPanel, node => node.className === 'settings-item-desc').length, 0);
  assert.equal(byId.get('antigravityQuotaSourceConfirmButton'), undefined);

  // CLI -> Hybrid does not save yet; opens inline confirmation and Cancel reverts cleanly.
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

  // OAuth -> Hybrid saves immediately without confirmation.
  byId.get('antigravityQuotaSourceSelect').value = 'auto';
  byId.get('antigravityQuotaSourceSelect').listeners.change();
  await new Promise(setImmediate);
  assert.deepEqual(saved.at(-1), { antigravityQuotaSource: 'auto' });

  // Hybrid -> OAuth requires confirmation before persisting, and live source updates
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

  // Hybrid -> CLI saves immediately without confirmation and clears pending confirmation.
  selectBefore.value = 'cli';
  selectBefore.listeners.change();
  await new Promise(setImmediate);
  assert.deepEqual(saved.at(-1), { antigravityQuotaSource: 'cli' });
  assert.equal(state.antigravityQuotaSourcePending, '');
  assert.equal(byId.get('antigravityQuotaSourceConfirmButton'), undefined);
  assert.equal(byId.get('antigravityQuotaSourceSelect').value, 'cli');
  assert.equal(findNodes(renderedPanel, node => node.className === 'settings-item-desc').length, 0);
});

test('Antigravity quota source names match their confirmations in every locale', () => {
  const { MESSAGES } = require('../../src/electron/renderer/i18n');
  const expected = {
    en: ['CLI (Recommended)', 'Hybrid (RPC & OAuth)', 'Linked accounts only (OAuth)'],
    'zh-TW': ['CLI（推薦）', '混合模式（RPC／OAuth）', '只用已連結帳戶（OAuth）'],
    'zh-CN': ['CLI（推荐）', '混合模式（RPC / OAuth）', '仅使用已关联账号（OAuth）'],
    ko: ['CLI (권장)', '하이브리드 (RPC 및 OAuth)', '연결된 계정만 사용 (OAuth)'],
    ja: ['CLI（推奨）', 'ハイブリッド（RPC / OAuth）', '連携済みアカウントのみ（OAuth）'],
    es: ['CLI (recomendado)', 'Híbrido (RPC y OAuth)', 'Solo cuentas vinculadas (OAuth)'],
    'pt-BR': ['CLI (recomendado)', 'Híbrido (RPC e OAuth)', 'Apenas contas vinculadas (OAuth)']
  };
  assert.deepEqual(Object.keys(MESSAGES).sort(), Object.keys(expected).sort());
  for (const [locale, labels] of Object.entries(expected)) {
    const message = key => MESSAGES[locale][`settings.limits.antigravityQuotaSource.${key}`];
    assert.deepEqual(['cli', 'auto', 'oauth'].map(message), labels, locale);
    // The confirmation has to name the mode the user just picked.
    assert.ok(message('confirmAuto').includes(labels[1]), `${locale}: confirmAuto`);
    assert.ok(message('confirmOauth').includes(labels[2]), `${locale}: confirmOauth`);
  }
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
