'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const renderer = path.resolve(__dirname, '../../src/electron/renderer');
function adapterHarness(settings = {}) {
  let config, update;
  const window = { TokenMonitorAccountIdentity: require(path.join(renderer, 'accountIdentity.js')),
    TokenMonitorAccountSlotsPanel: { createPanel(options) { config = options; return { element: {}, update(...args) { update = args; } }; } } };
  vm.runInNewContext(fs.readFileSync(path.join(renderer, 'limits/legacyAccountList.js'), 'utf8'), { window });
  const calls = [];
  const list = window.TokenMonitorLegacyAccountList.create({ document: {}, provider: 'codex', container: { replaceChildren() {} }, t: key => key,
    bridge: { limits: { accountSlots: { presentation: async (...args) => { calls.push(args); return { ok: true }; } } } },
    getContext: () => ({ settings: { limitAccountPresentation: { codex: { order: ['canonical'] } }, ...settings } }), preserveScroll: fn => fn(),
    refresh() {}, changed() {}, enabled: async (account, value) => { calls.push(['enabled', account.id, value]); return { ok: true }; },
    remove: async account => { calls.push(['remove', account.id]); return { ok: true }; }
  });
  return { list, calls, config: () => config, update: () => update, api: window.TokenMonitorLegacyAccountList };
}
test('legacy account lists use the shared email mask and respect the setting', () => {
  const settings = { maskLimitAccountEmails: true };
  const { config } = adapterHarness(settings);
  assert.equal(config().maskEmail('jordan@example.com'), 'j***n@example.com');
  assert.equal(config().maskEmail('j@example.com'), 'j***@example.com');
  settings.maskLimitAccountEmails = false;
  assert.equal(config().maskEmail('jordan@example.com'), 'jordan@example.com');
});
test('legacy commands retain authority id and use canonical history key only for presentation', async () => {
  const h = adapterHarness();
  h.list.update([{ id: 'managed-home', accountKey: 'canonical', accountKeyAliases: ['old'], email: 'user@example.com' }], []);
  await h.config().ipc.rename('codex', 'managed-home', 'Work');
  await h.config().ipc.setEnabled('codex', 'managed-home', false);
  assert.deepEqual(h.calls[0], ['codex', 'canonical', 'rename', 'Work']);
  assert.deepEqual(h.calls[1], ['enabled', 'managed-home', false]);
  assert.equal(h.update()[0][0].accountKeyAliases[0], 'old');
});
test('reorder keeps a paused owner account’s email without a quota reading', async () => {
  const { createDocument } = require('./accountOwnerDom.fixture.cjs');
  const document = createDocument();
  const accounts = [
    { id: 'paused', accountKey: 'paused-key', enabled: false, accountEmail: 'fixture3@example.test' },
    { id: 'active', accountKey: 'active-key', enabled: true, accountEmail: 'fixturee@example.test' }
  ];
  const settings = { maskLimitAccountEmails: true };
  const calls = [];
  const list = require(path.join(renderer, 'limits/legacyAccountList.js')).create({
    document, provider: 'antigravity', container: document.root,
    t: (key, params) => key === 'settings.slots.account' ? `Account #${params.fingerprint}` : key,
    bridge: { limits: { accountSlots: { presentation: async (...args) => {
      calls.push(args);
      return {
        ok: true,
        // The generic slot projection does not have the provider owner's email.
        accounts: accounts.map(({ id, accountKey, enabled }) => ({ id, accountKey, enabled, fingerprint: '9ee588ba2521' })),
        presentation: { antigravity: { order: args[3] } }
      };
    } } } },
    getContext: () => ({ settings }), preserveScroll: fn => fn(), refresh() {}, changed() {}
  });
  list.update(accounts, []);
  const rows = () => document.root.querySelectorAll('.slot-row');
  assert.equal(rows()[0].querySelector('.slot-name').textContent, 'f***3@example.test');
  rows()[0].key('ArrowDown', true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [['antigravity', 'paused-key', 'order', ['active-key', 'paused-key']]]);
  assert.deepEqual(rows().map(row => row.dataset.slotId), ['active', 'paused']);
  assert.equal(rows()[1].querySelector('.slot-name').textContent, 'f***3@example.test');
});
test('ambiguous email never lends an identity from another workspace', () => {
  const h = adapterHarness();
  h.list.update([{ id: 'home', email: 'same@example.com' }], [{ accountEmail: 'same@example.com', accountKey: 'one' }, { accountEmail: 'same@example.com', accountKey: 'two' }]);
  const row = h.update()[0][0];
  assert.equal(row.accountKey, undefined);
  assert.equal(h.config().capabilities(row).rename, false);
});
test('detected and external accounts expose only supported command capabilities', () => {
  const h = adapterHarness();
  h.list.update([{ id: 'desktop', accountKey: 'canonical', canPause: false, removable: false }], []);
  const permissions = h.config().capabilities(h.update()[0][0]);
  assert.equal(permissions.setEnabled, false);
  assert.equal(permissions.remove, false);
  assert.equal(permissions.rename, true);
});
test('owner boundaries retain provider-specific flows without receiving global state', () => {
  for (const name of ['claude','codex','opencode','cursor','antigravity','mimo','workbuddy','minimax','thirdparty']) {
    const source = fs.readFileSync(path.join(renderer, `limits/providerOwners/${name}.js`), 'utf8');
    assert.match(source, /TokenMonitorLegacyAccountList\.create/);
    assert.doesNotMatch(source, /state\s*=\s*host\.state/);
    assert.match(source, /get: host.getSettings/);
  }
  const codex = fs.readFileSync(path.join(renderer, 'limits/providerOwners/codex.js'), 'utf8');
  assert.match(codex, /isCurrentCodexSignInFlow/);
  assert.match(codex, /selectWorkspace/);
  const opencode = fs.readFileSync(path.join(renderer, 'limits/providerOwners/opencode.js'), 'utf8');
  assert.match(opencode, /offer\.stale\(at\)/);
  assert.match(opencode, /moveCredential/);
});
test('WorkBuddy delayed result cannot settle a cancelled attempt', async () => {
  const { create } = require(path.join(renderer, 'limits/providerOwners/workbuddy.js'));
  let settle;
  const pending = new Promise(resolve => { settle = resolve; });
  const owner = create({ initial: {}, getSettings: () => ({}), document: { getElementById: () => null }, t: x => x,
    window: { tokenMonitor: { workbuddy: { addAccount: () => pending, cancelLogin: async () => ({ ok: true }) } } },
    refreshStats: async () => {}, renderSettingsSummaries() {}, renderSubscriptionSettings() {} });
  const login = owner.startWorkbuddyLogin('cn');
  await owner.cancelWorkbuddyLogin();
  settle({ ok: true, accounts: [{ id: 'stale' }] });
  await login;
  assert.equal(owner.state.workbuddySignInBusy, false);
  assert.equal(owner.state.workbuddyLoginStatusKey, 'loginCancelled');
});

test('MiMo pending success retains a newly typed cookie draft', async () => {
  const { create } = require(path.join(renderer, 'limits/providerOwners/mimo.js'));
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, { value: '', listeners: {}, addEventListener(key, fn) { this.listeners[key] = fn; }, setAttribute() {},
      classList: { toggle() {}, contains() { return false; } } });
    return nodes.get(id);
  };
  let resolve;
  const pending = new Promise(done => { resolve = done; });
  const settings = {};
  const owner = create({ initial: {}, document: { getElementById: node }, getSettings: () => settings,
    window: { tokenMonitor: { mimo: { accounts: async () => [], onAccounts() {}, addAccount: () => pending } } },
    isSettingsSurfaceVisible: () => false, setAccountGroupExpanded() {}, t: x => x, refreshStats: async () => {} });
  owner.setup();
  node('mimoCookieInput').value = 'submitted';
  const save = node('mimoSaveAccountButton').listeners.click();
  node('mimoCookieInput').value = 'new draft';
  resolve({ ok: true });
  await save;
  assert.equal(node('mimoCookieInput').value, 'new draft');
});

test('owner-backed Claude keeps its editor outside generic saved-slot panels', () => {
  const { limitAccountFormsForRenderer } = require('../../src/electron/limits/accountSettings');
  const forms = limitAccountFormsForRenderer();
  const claude = forms.find(form => form.id === 'claude');
  assert.equal(claude.accountSlotOwner, true);
  assert.equal(claude.multipleAccounts, true);
  assert.ok(!forms.filter(form => form.accountSlots && !form.accountSlotOwner).some(form => form.id === 'claude'));
  const app = fs.readFileSync(path.join(renderer, 'app.js'), 'utf8');
  assert.match(app, /if \(form.accountSlots && !form.accountSlotOwner\)/);
});

for (const field of ['accountEmail', 'accountName']) test(`a single mismatched ${field} reading cannot lend identity or aliases`, () => {
  const h = adapterHarness();
  h.list.update([{ id: 'local', [field]: 'same' }], [{ [field]: 'same', accountKey: 'other-workspace', accountKeyAliases: ['other-product'], stale: true }]);
  const row = h.update()[0][0];
  assert.equal(row.accountKey, undefined);
  assert.equal(row.accountKeyAliases, undefined);
  assert.equal(h.config().capabilities(row).rename, false);
  assert.equal(h.config().capabilities(row).move, false);
});
test('explicit canonical DTO never borrows identity from a matching display name', () => {
  const h = adapterHarness();
  h.list.update([{ id: 'local', accountKey: 'canonical', accountName: 'same' }], [{ accountName: 'same', accountKey: 'other', accountKeyAliases: ['wrong'] }]);
  assert.equal(h.update()[0][0].accountKey, 'canonical');
  assert.equal(h.update()[0][0].accountKeyAliases, undefined);
});
test('explicit key aliases resolve the canonical reading without changing authority id', async () => {
  const h = adapterHarness();
  h.list.update([{ id: 'profile', accountKey: 'api-key', accountName: 'Personal' }], [{ accountKey: 'workspace', accountKeyAliases: ['api-key', 'old-workspace'], accountName: 'Old name' }]);
  const row = h.update()[0][0];
  assert.equal(row.accountKey, 'workspace');
  assert.ok(row.accountKeyAliases.includes('api-key'));
  assert.equal(row.accountName, 'Personal');
  assert.equal(h.config().capabilities(row).move, true);
  await h.config().ipc.rename('codex', 'profile', 'Work');
  await h.config().ipc.setEnabled('codex', 'profile', false);
  assert.deepEqual(h.calls[0], ['codex', 'workspace', 'rename', 'Work']);
  assert.deepEqual(h.calls[1], ['enabled', 'profile', false]);
});

test('OpenCode DTO derives quota identity from owned keys and preserves pinned ambient authority', async () => {
  const { createOpencodeAccountService } = require('../../src/electron/providers/opencode/accountService');
  const goApi = require('../../src/shared/providers/opencode/goApi');
  const { hashKey } = require('../../src/shared/hashKey');
  let ambientKey = 'machine-key';
  let profiles = {
    paired: { apiKey: 'profile-key', cookie: 'private-cookie', enabled: true },
    pinned: { useAmbientKey: true, ambientKeyIdentity: goApi.goApiIdentity(ambientKey), enabled: false },
    cookieOnly: { cookie: 'another-private-cookie', enabled: true }
  };
  const service = createOpencodeAccountService({ getOpencodeProfiles: () => profiles, env: {},
    getOpencodeAmbientEnabled: () => false,
    goApi: { ...goApi, readGoApiKey: () => ambientKey }
  });
  const before = await service.getProfiles();
  assert.equal(before.profiles.paired.accountKey, hashKey('opencode', goApi.goApiIdentity('profile-key')));
  assert.equal(before.profiles.pinned.accountKey, hashKey('opencode', goApi.goApiIdentity('machine-key')));
  assert.equal(before.hasAmbientKey, false, 'disabled pinned owner still claims its key');
  assert.equal(before.ambientAccountKey, '');
  assert.equal(before.profiles.cookieOnly.accountKey, require('../../src/shared/providers/opencode/identity').openCodeCookieAccountKey('another-private-cookie'), 'unknown workspace uses credential-local fallback, never name');
  assert.doesNotMatch(JSON.stringify(before), /private-cookie|profile-key|machine-key/);
  ambientKey = 'rotated-machine-key';
  const rotated = await service.getProfiles();
  assert.equal(rotated.profiles.pinned.accountKey, '');
  assert.equal(rotated.profiles.pinned.ambientStale, true);
  assert.equal(rotated.hasAmbientKey, true);
  assert.equal(rotated.ambientAccountKey, hashKey('opencode', goApi.goApiIdentity(ambientKey)));
  assert.equal(rotated.ambientEnabled, false);
  profiles = { renamed: profiles.paired };
  assert.equal((await service.getProfiles()).profiles.renamed.accountKey, before.profiles.paired.accountKey);
});
test('verified OpenCode pairing retains canonical name/order and provider command routing', async () => {
  const { createOpencodeAccountService } = require('../../src/electron/providers/opencode/accountService');
  const { fetchOpenCodeProfile } = require('../../src/shared/providers/opencode/limits');
  const panel = require('../../src/electron/renderer/limits/accountSlotsPanel');
  const service = createOpencodeAccountService({ env: {},
    getOpencodeProfiles: () => ({ Work: { apiKey: 'paired-key', cookie: 'paired-cookie', enabled: true } }),
    getOpencodeAmbientEnabled: () => true,
    goApi: { ...require('../../src/shared/providers/opencode/goApi'), readGoApiKey: () => '' }
  });
  const dto = (await service.getProfiles()).profiles.Work;
  const reading = await fetchOpenCodeProfile('Work', 'paired-cookie',
    async () => ({ status: 'ok', workspaceId: 'org_WORK', windows: [] }),
    async () => ({ status: 'ok', workspaceId: 'org_WORK', windows: [], balanceUsd: 1 }),
    Date.now(), new Date().toISOString(), { apiKey: 'paired-key', deps: { env: {} },
      collectGoApi: async () => ({ status: 'ok', windows: [] }) });
  const h = adapterHarness();
  h.list.update([{ ...dto, id: 'Work', accountName: 'Work' }], [reading]);
  const row = h.update()[0][0];
  assert.equal(row.accountKey, reading.accountKey);
  assert.ok(row.accountKeyAliases.includes(dto.accountKey));
  const records = panel.applyAccountOrder([
    { provider: 'opencode', accountKey: 'other' }, { ...reading, provider: 'opencode' }
  ], { opencode: [row] }, '', { opencode: { order: [reading.accountKey], labels: { [reading.accountKey]: 'Office' } } });
  assert.equal(records[0].accountKey, reading.accountKey);
  assert.equal(records[0].accountDisplayName, 'Office');
  await h.config().ipc.setEnabled('codex', 'Work', false);
  assert.deepEqual(h.calls[0], ['enabled', 'Work', false]);
});
test('OpenCode owner forwards saved and paused detected accounts with their quota identities', async () => {
  const { create } = require(path.join(renderer, 'limits/providerOwners/opencode'));
  const node = () => ({ children: [], dataset: {}, classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {}, addEventListener() {}, append(...items) { this.children.push(...items); },
    appendChild(item) { this.children.push(item); }, replaceChildren() { this.children = []; }, before() {} });
  const list = node();
  let saved;
  const api = { getProfiles: async () => ({ profiles: { Work: { accountKey: 'canonical', accountKeyAliases: ['old'], enabled: true } },
    hasAmbientKey: true, ambientAccountKey: 'ambient-key', ambientEnabled: false }),
  };
  const owner = create({ initial: {}, getSettings: () => ({}), document: {
    getElementById: id => id === 'opencodeProfileList' ? list : null, createElement: node },
    window: { tokenMonitor: { opencode: api }, TokenMonitorLegacyAccountList: { create: () => ({ update(rows) { saved = rows; }, summary: () => ({ total: saved?.length || 0, linked: 0 }) }) } },
    isSettingsSurfaceVisible: () => true, renderAccountShellError() {},
    accountProfileRequests: { begin: () => () => true },
    t: key => key, renderSettingsSummaries() {}, localProviderStatuses: () => [] });
  owner.renderOpenCodeProfiles();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(saved, 'owner must finish rendering and update the list');
  assert.equal(saved[0].id, 'ambient:');
  assert.equal(saved[0].accountKey, 'ambient-key');
  assert.equal(saved[0].removable, false);
  assert.equal(saved[0].enabled, false);
  assert.equal(saved[1].id, 'profile:Work');
  assert.equal(saved[1].profileName, 'Work');
  assert.equal(saved[1].accountKey, 'canonical');
  assert.deepEqual(saved[1].accountKeyAliases, ['old']);
  assert.equal(owner.state.opencodeProfileCount, 2);
});
test('forward aliases keep authoritative DTO key and ambiguous reverse aliases cannot select a workspace', () => {
  const h = adapterHarness();
  h.list.update([{ id: 'profile', accountKey: 'canonical', accountKeyAliases: ['old'] }], [{ accountKey: 'old' }]);
  assert.equal(h.update()[0][0].accountKey, 'canonical');
  h.list.update([{ id: 'profile', accountKey: 'api' }], [
    { accountKey: 'workspace-a', accountKeyAliases: ['api'] }, { accountKey: 'workspace-b', accountKeyAliases: ['api'] }
  ]);
  assert.equal(h.update()[0][0].accountKey, 'api');
});


function liveOwnerHarness(provider, apiOverrides = {}) {
  const { createDocument } = require('./accountOwnerDom.fixture.cjs');
  const document = createDocument();
  const createElement = document.createElement;
  document.createElement = tag => {
    const node = createElement(tag);
    node.appendChild = child => { node.append(child); return child; };
    node.before = child => node.parentElement.insertBefore(child, node);
    return node;
  };
  const querySelectorAll = document.querySelectorAll;
  document.querySelectorAll = selector => selector.startsWith('[data-managed-profile-') ? [] : querySelectorAll(selector);
  const nodes = {};
  const make = (id, tag = 'div', parent = document.root) => {
    const node = document.createElement(tag);
    node.id = id;
    nodes[id] = node;
    parent.append(node);
    return node;
  };
  make(`${provider}ProfileList`);
  if (provider === 'opencode') {
    make('opencodeSettingsToggle', 'button');
    const form = make('opencodeAddDetails');
    form.className = 'hidden';
    for (const id of ['opencodeAccountsNote', 'opencodeApiFields', 'opencodeCookieFields',
      'opencodeDetectedKeyNote', 'opencodeApiHint', 'opencodeErrorMessage']) make(id, 'div', form);
    make('opencodeProfileName', 'input', form);
    const kind = make('opencodeCredentialKind', 'select', make('opencodeCredentialKindRow', 'div', form));
    for (const value of ['api', 'cookie', 'ambient']) {
      const option = document.createElement('option');
      option.value = value;
      kind.append(option);
    }
    make('opencodeApiKeyInput', 'input', nodes.opencodeApiFields);
    make('opencodeCookieInput', 'textarea', nodes.opencodeCookieFields);
    make('opencodeOpenBrowser', 'button', make('opencodeBrowserActions', 'div', form));
    make('opencodeCredentialRows', 'div', make('opencodeCredentialManagement', 'details', form));
    const actions = make('opencodeTestActions', 'div', form);
    actions.className = 'settings-actions';
    make('opencodeCookieSubmit', 'button', actions);
    make('opencodeCredentialMerge', 'button', actions);
  } else {
    for (const id of ['thirdpartyProfileName', 'thirdpartyBaseUrlInput', 'thirdpartyAccessTokenInput',
      'thirdpartyRefreshTokenInput', 'thirdpartyApiKeyInput', 'thirdpartyUserIdInput', 'thirdpartyPlatformInput',
      'thirdpartyModeInput', 'thirdpartyAddDetails', 'thirdpartyAddToggle']) make(id);
  }
  let profiles = {}, readings = [];
  const settings = {};
  const api = {
    getProfiles: async () => ({ profiles }), status: async () => ({ profiles: {} }),
    deleteProfile: async id => { delete profiles[id]; return { ok: true }; },
    ...apiOverrides
  };
  const accountShellApi = require(path.join(renderer, 'limits/accountShell'));
  const owner = require(path.join(renderer, `limits/providerOwners/${provider}.js`)).create({
    document, initial: {}, getSettings: () => settings, getAccountContext: () => ({ settings }),
    preserveScroll: fn => fn(), t: key => key, encodeURIComponent,
    isSettingsSurfaceVisible: () => true, localProviderStatuses: () => readings, limitProviderEnabled: () => true,
    accountProfileRequests: { begin: () => () => true },
    renderAccountShellError() {}, renderSettingsSummaries() {}, accountShellApi: { render() {} },
    accountProfileSaves: accountShellApi.createBusyGuard(),
    setAccountShellError(_id, message) { if (nodes.opencodeErrorMessage) nodes.opencodeErrorMessage.textContent = message; },
    window: { TokenMonitorLegacyAccountList: require('../../src/electron/renderer/limits/legacyAccountList'), tokenMonitor: { [provider]: api } }
  });
  if (provider === 'opencode') owner.setup();
  const flush = () => new Promise(resolve => setImmediate(resolve));
  return { document, nodes, owner, flush,
    rows: () => [...document.root.walk()].filter(node => node.classList.contains('slot-row')),
    async render(next) { profiles = next; owner[provider === 'opencode' ? 'renderOpenCodeProfiles' : 'renderThirdPartyProfiles'](); await flush(); },
    push(next) { readings = next; owner.refreshReadings(); }
  };
}
const rowAction = (row, action) => [...row.walk()].find(node => action === 'replace'
  ? node.dataset.slotAction?.startsWith('replace') : node.dataset.slotAction === action);

test('third-party editing uses refreshed metadata and supports profiles added after initial render', async () => {
  const h = liveOwnerHarness('thirdparty');
  const profile = baseUrl => ({ baseUrl, adapter: 'newapi-token', canonicalAccountKey: 'key' });
  await h.render({ Work: profile('https://old.example') });
  await h.render({ Work: profile('https://new.example'), Personal: profile('https://personal.example') });
  rowAction(h.rows().find(row => row.dataset.slotId === 'Work'), 'replace').click();
  assert.equal(h.nodes.thirdpartyBaseUrlInput.value, 'https://new.example');
  rowAction(h.rows().find(row => row.dataset.slotId === 'Personal'), 'replace').click();
  assert.equal(h.nodes.thirdpartyBaseUrlInput.value, 'https://personal.example');
});

test('third-party quota pushes update common row health in both directions', async () => {
  const h = liveOwnerHarness('thirdparty');
  await h.render({ Work: { baseUrl: 'https://example.test', adapter: 'newapi-token', canonicalAccountKey: 'key' } });
  const status = () => h.rows()[0].querySelector('.slot-status').className;
  assert.match(status(), /slot-unavailable/);
  h.push([{ id: 'thirdparty', accountKey: 'key', status: 'ok' }]);
  assert.match(status(), /slot-connected/);
  h.push([{ id: 'thirdparty', accountKey: 'key', status: 'unauthorized' }]);
  assert.match(status(), /slot-invalid/);
});

test('OpenCode removing the final profile clears the common list and exposes the empty state', async () => {
  const h = liveOwnerHarness('opencode');
  await h.render({});
  const add = h.document.root.querySelector('.slot-add');
  assert.equal(add.classList.contains('hidden'), false);
  assert.equal(h.rows().length, 0);
  add.click();
  assert.equal(h.nodes.opencodeAddDetails.classList.contains('hidden'), false);
  h.nodes.opencodeTestActions.children.at(-1).click();
  await h.render({ Work: { accountKey: 'key', apiKey: 'set', enabled: true } });
  assert.equal(h.rows().length, 1);
  const old = h.rows()[0];
  const remove = rowAction(old, 'remove');
  await remove.click(); await remove.click(); await h.flush();
  assert.equal(h.rows().length, 0);
  assert.equal(old.isConnected, false);
  assert.equal(h.nodes.opencodeProfileList.classList.contains('hidden'), false);
  assert.equal(h.nodes.opencodeProfileList.textContent, 'settings.opencode.emptyList');
});

test('OpenCode replacement uses the shared form, keeps a rejected draft and saves the selected account', async () => {
  const calls = [];
  const h = liveOwnerHarness('opencode', {
    async saveProfile(...args) {
      calls.push(args);
      return calls.length === 1 ? { ok: false, error: 'Rejected fixture key' } : { ok: true };
    }
  });
  await h.render({ Work: { accountKey: 'work', hasApiKey: true }, Personal: { accountKey: 'personal', hasApiKey: true } });
  const row = h.rows().find(node => node.dataset.slotId === 'profile:Personal');
  const { opencodeAddDetails: form, opencodeProfileName: name, opencodeApiKeyInput: key,
    opencodeCookieSubmit: save, opencodeErrorMessage: error, opencodeTestActions: actions } = h.nodes;
  rowAction(row, 'replace').click();
  assert.equal(form.closest('.legacy-slot-editor').children[0].textContent, 'settings.slots.replaceTitle');
  assert.equal(h.document.activeElement, key);
  assert.equal(name.value, 'Personal');
  assert.equal(name.readOnly, true);
  assert.equal(key.value, '');
  key.value = 'invalid-fixture-key';
  await save.click();
  assert.equal(error.textContent, 'Rejected fixture key');
  assert.equal(key.value, 'invalid-fixture-key');
  key.value = 'updated-fixture-key';
  await save.click();
  assert.deepEqual(calls[1], ['Personal', 'updated-fixture-key', 'api', { merge: false, replace: true }]);
  assert.ok(form.classList.contains('hidden'));
  assert.equal(key.value, '');
  h.document.root.querySelector('.slot-add').click();
  assert.equal(form.closest('.legacy-slot-editor').children[0].textContent, 'settings.slots.addTitle');
  assert.equal(name.readOnly, false);
  assert.equal(name.value, '');
  assert.equal(actions.children.at(-1).textContent, 'settings.common.cancel');
});

test('OpenCode replacement of one credential in a pair asks before committing the pairing', async () => {
  const calls = [];
  const h = liveOwnerHarness('opencode', {
    async saveProfile(...args) {
      calls.push(args);
      return args[3].merge ? { ok: true } : { ok: false, nameTaken: true, mergeTarget: 'work-revision' };
    }
  });
  await h.render({
    Work: { accountKey: 'work', hasApiKey: true, hasCookie: true },
    Console: { accountKey: 'console', hasCookie: true }
  });
  rowAction(h.rows().find(node => node.dataset.slotId === 'profile:Work'), 'replace').click();
  const { opencodeCredentialKind: kind, opencodeCookieInput: cookie, opencodeCookieSubmit: save,
    opencodeCredentialMerge: merge, opencodeCredentialRows: management } = h.nodes;
  assert.deepEqual(kind.options.map(option => option.value), ['api', 'cookie']);
  assert.equal(management.children.length, 3);
  kind.value = 'cookie';
  kind.listeners.change();
  cookie.value = 'fixture-cookie';
  await save.click();
  assert.equal(merge.classList.contains('hidden'), false);
  cookie.value = 'edited-cookie';
  cookie.listeners.input();
  assert.equal(merge.classList.contains('hidden'), true);
  await save.click();
  merge.click();
  await h.flush();
  assert.deepEqual(calls, [
    ['Work', 'fixture-cookie', 'cookie', { merge: false, replace: true }],
    ['Work', 'edited-cookie', 'cookie', { merge: false, replace: true }],
    ['Work', 'edited-cookie', 'cookie', { merge: true, mergeTarget: 'work-revision', replace: true }]
  ]);
  const replace = rowAction(h.rows().find(node => node.dataset.slotId === 'profile:Console'), 'replace');
  assert.equal(replace.disabled, false);
  replace.click();
  assert.deepEqual(kind.options.map(option => option.value), ['cookie']);
  assert.equal(h.document.activeElement, cookie);
});

test('OpenCode naming a detected key shares the form and saves a reference instead of a credential', async () => {
  const calls = [];
  const h = liveOwnerHarness('opencode', {
    getProfiles: async () => ({ profiles: {}, hasAmbientKey: true, ambientAccountKey: 'detected' }),
    async saveProfile(...args) { calls.push(args); return { ok: true }; }
  });
  await h.render({});
  const action = rowAction(h.rows()[0], 'replace');
  assert.equal(action.textContent, 'settings.opencode.nameAmbient');
  action.click();
  const { opencodeAddDetails: form, opencodeProfileName: name, opencodeApiFields: key,
    opencodeCookieFields: cookie, opencodeCookieSubmit: save } = h.nodes;
  assert.equal(form.closest('.legacy-slot-editor').children[0].textContent, 'settings.opencode.nameAmbient');
  assert.equal(name.readOnly, false);
  assert.equal(key.classList.contains('hidden'), true);
  assert.equal(cookie.classList.contains('hidden'), true);
  name.value = 'Work';
  await save.click();
  assert.deepEqual(calls, [['Work', '', 'ambient', { merge: false, replace: false, expectedAmbientAccountKey: 'detected' }]]);
});

test('OpenCode detected credentials are managed through their saved account and bound from the detected row', async () => {
  const h = liveOwnerHarness('opencode');
  await h.render({
    Linked: { accountKey: 'bound', usesAmbientKey: true, ambientStale: true },
    Paired: { accountKey: 'paired', hasCookie: true, usesAmbientKey: true, ambientStale: true }
  });
  const { opencodeCredentialKind: kind, opencodeCookieSubmit: submit,
    opencodeCredentialManagement: management, opencodeCredentialRows: rows } = h.nodes;
  const manage = rowAction(h.rows().find(node => node.dataset.slotId === 'profile:Linked'), 'replace');
  assert.equal(manage.textContent, 'settings.opencode.showCredentials');
  manage.click();
  assert.deepEqual(kind.options, []);
  assert.equal(submit.classList.contains('hidden'), true);
  assert.equal(management.open, true);

  rowAction(h.rows().find(node => node.dataset.slotId === 'profile:Paired'), 'replace').click();
  assert.deepEqual(kind.options.map(option => option.value), ['cookie']);
  assert.equal(rows.children.length, 3, 'The paired detected reference remains manageable');
  assert.equal(submit.classList.contains('hidden'), false);
});

test('OpenCode editing a credential move waits for Save and discards the change on Cancel', async () => {
  const moves = [];
  const h = liveOwnerHarness('opencode', {
    async moveCredential(...args) { moves.push(args); return { ok: true }; }
  });
  await h.render({ Work: { accountKey: 'work', hasApiKey: true, hasCookie: true } });
  const open = () => rowAction(h.rows()[0], 'replace').click();
  const { opencodeCredentialRows: rows, opencodeAddDetails: form, opencodeTestActions: actions } = h.nodes;
  const draft = () => {
    const move = rows.children[1];
    const input = move.querySelector('.credential-name-input');
    input.value = 'Personal';
    input.listeners.input();
    input.listeners.blur?.();
    return move.querySelector('.credential-name-save');
  };

  open();
  draft();
  actions.children.at(-1).click();
  await h.flush();
  assert.deepEqual(moves, []);
  assert.equal(form.classList.contains('hidden'), true);

  open();
  await draft().click();
  assert.deepEqual(moves, [['Work', 'api', 'Personal', { merge: false }]]);
  assert.equal(form.classList.contains('hidden'), true);
});

for (const focusWhileSaving of ['save', 'input', 'elsewhere']) {
  test(`OpenCode handles merge confirmation with focus on ${focusWhileSaving}`, async () => {
    let resolve;
    const response = new Promise(settle => { resolve = settle; });
    const h = liveOwnerHarness('opencode', { moveCredential: () => response });
    h.document.body = h.document.root;
    await h.render({ Work: { accountKey: 'work', hasApiKey: true, hasCookie: true } });
    rowAction(h.rows()[0], 'replace').click();
    const move = h.nodes.opencodeCredentialRows.children[1];
    const input = move.querySelector('.credential-name-input');
    const save = move.querySelector('.credential-name-save');
    const merge = move.querySelector('.credential-merge-btn');
    input.value = 'Personal';
    input.listeners.input();
    save.focus();
    const saving = save.click();
    input.listeners.keydown({ key: 'Escape', stopPropagation() {} });
    assert.equal(input.value, 'Personal');
    assert.equal(h.nodes.opencodeApiKeyInput.readOnly, true);
    assert.equal(h.nodes.opencodeCookieInput.readOnly, true);
    assert.equal(h.nodes.opencodeCredentialKind.disabled, true);
    assert.equal(save.getAttribute('aria-disabled'), 'true');
    if (focusWhileSaving !== 'save') input.focus();
    if (focusWhileSaving === 'elsewhere') h.document.body.focus();
    resolve({ ok: false, nameTaken: true, mergeTarget: 'personal-revision' });
    await saving;
    assert.equal(h.nodes.opencodeApiKeyInput.readOnly, false);
    assert.equal(h.nodes.opencodeCookieInput.readOnly, false);
    assert.equal(h.nodes.opencodeCredentialKind.disabled, false);
    assert.equal(save.classList.contains('hidden'), true);
    assert.equal(save.getAttribute('aria-disabled'), null);
    assert.equal(merge.classList.contains('hidden'), false);
    const expectedFocus = { save: merge, input, elsewhere: h.document.body };
    assert.equal(h.document.activeElement, expectedFocus[focusWhileSaving]);
  });
}


test('OpenCode withdraws a stale move confirmation and restores explicit Save', async () => {
  const calls = [];
  const h = liveOwnerHarness('opencode', {
    async moveCredential(...args) {
      calls.push(args);
      return args[3].merge ? { ok: false, code: 'mergeTargetChanged' }
        : { ok: false, nameTaken: true, mergeTarget: 'personal-revision' };
    }
  });
  await h.render({ Work: { accountKey: 'work', hasApiKey: true, hasCookie: true } });
  rowAction(h.rows()[0], 'replace').click();
  const move = h.nodes.opencodeCredentialRows.children[1];
  const input = move.querySelector('.credential-name-input');
  const save = move.querySelector('.credential-name-save');
  const merge = move.querySelector('.credential-merge-btn');
  input.value = 'Personal';
  input.listeners.input();
  await save.click();
  merge.focus();
  merge.click();
  await h.flush();
  assert.deepEqual(calls[1], ['Work', 'api', 'Personal', { merge: true, mergeTarget: 'personal-revision' }]);
  assert.equal(merge.classList.contains('hidden'), true);
  assert.equal(save.classList.contains('hidden'), false);
  assert.equal(h.document.activeElement, save);
  assert.equal(h.nodes.opencodeErrorMessage.textContent, 'settings.opencode.mergeTargetChanged');
});


test('OpenCode keeps focus on Remove and localizes a missing credential', async () => {
  let resolve;
  const response = new Promise(settle => { resolve = settle; });
  const h = liveOwnerHarness('opencode', { removeCredential: () => response });
  await h.render({ Work: { accountKey: 'work', hasApiKey: true, hasCookie: true } });
  rowAction(h.rows()[0], 'replace').click();
  const remove = h.nodes.opencodeCredentialRows.children[1].querySelector('.profile-delete');
  remove.focus();
  remove.click();
  const deleting = remove.click();
  assert.equal(remove.getAttribute('aria-disabled'), 'true');
  assert.equal(Boolean(remove.disabled), false);
  resolve({ ok: false, code: 'credentialMissing', error: 'Credential not found' });
  await deleting;
  assert.equal(remove.getAttribute('aria-disabled'), null);
  assert.equal(h.document.activeElement, remove);
  assert.equal(h.nodes.opencodeErrorMessage.textContent, 'settings.opencode.credentialMissing');
});
