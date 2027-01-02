"use strict";
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createDocument } = require('./accountOwnerDom.fixture.cjs');
const legacyList = require('../../src/electron/renderer/limits/legacyAccountList');
const accountShellApi = require('../../src/electron/renderer/limits/accountShell');
const accountIdentityApi = require('../../src/electron/renderer/accountIdentity');
const { createAccountControl } = require('../../src/electron/renderer/limits/accountControl');
const { translate } = require('../../src/electron/renderer/i18n');
const renderer = path.resolve(__dirname, '../../src/electron/renderer');
const flush = () => new Promise(resolve => setImmediate(resolve));
function harness(provider, overrides = {}, context = {}, localReadings = [], hostOverrides = {}) {
  const document = createDocument();
  const source = fs.readFileSync(path.join(renderer, `limits/providerOwners/${provider}.js`), 'utf8');
  const nodes = {};
  const ids = new Set([...source.matchAll(/getElementById\('([^']+)'\)/g)].map(match => match[1]));
  ids.add(`${provider}ProfileList`); ids.add(`${provider}Status`);
  for (const id of ids) {
    const node = document.createElement('div'); node.id = id; node.options = []; nodes[id] = node;
    node.before = child => node.parentElement.insertBefore(child, node);
    node.appendChild = child => { node.append(child); return child; };
    if (/Details$/.test(id)) node.classList.add('hidden');
    document.root.append(node);
  }
  if (provider === 'minimax') {
    const html = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8');
    assert.match(html, /id="minimaxAddDetails"[^>]*>\s*<div class="settings-actions">\s*<button id="minimaxOpenBrowser"/);
    nodes.minimaxAddDetails.append(nodes.minimaxOpenBrowser);
  }
  const originalCreate = document.createElement;
  document.createElement = tag => { const node = originalCreate(tag); node.appendChild = child => { node.append(child); return child; }; node.before = child => node.parentElement.insertBefore(child, node); return node; };
  const originalQuery = document.querySelectorAll;
  document.querySelectorAll = selector => selector.startsWith('[data-managed-profile-') ? [] : originalQuery(selector);
  const settings = {};
  const calls = [];
  const api = { accounts: async () => [], onAccounts() {}, onLoginStatus() {}, getKeys: async () => [],
    getProfiles: async () => ({ profiles: {} }), status: async () => ({ profiles: {}, accounts: [] }),
    addAccount: async (...args) => { calls.push(args); return { ok: false, errorCode: 'cancelled', outcome: 'cancelled' }; },
    cancelLogin: async () => ({ ok: true, cancelled: true }), ...overrides };
  let owner;
  let activeAccount;
  const host = {
    document, providerLabel: `Display ${provider}`, initial: { cursorAccount: { status: { accounts: [] }, busy: false }, codexWorkspaceChoices: [] },
    getSettings: () => settings, getAccountContext: () => ({ settings, ...context }), preserveScroll: fn => fn(),
    t: (key, params) => key === 'settings.slots.add' ? `＋ Add ${params.provider} account` : key === 'settings.slots.connectedCount' ? `${params.linked}/${params.total}` : key,
    window: { TokenMonitorLegacyAccountList: legacyList, tokenMonitor: { [provider]: api } },
    isSettingsSurfaceVisible: () => true, localProviderStatuses: () => localReadings,
    strictLocalProviderStatuses: () => localReadings, limitProviderEnabled: () => true,
    accountShellApi, setCursorStatusText(element, text) { element.textContent = text; }, setCursorCheckboxesEnabled() {}, setSettingsSectionExpanded() {}, accountShellErrors: {},
    accountIdentityApi, getActiveAccount: () => activeAccount,
    accountControl: createAccountControl({
      providerLabel: 'Codex',
      switchAccount: id => api.switchSystemAccount(id),
      requestRender: () => owner.renderCodexAccounts(),
      onSwitchSuccess: result => { activeAccount = result.activeAccount; }
    }),
    accountProfileRequests: { begin: () => () => true }, accountProfileStatuses: { begin: () => () => true, retire() {} },
    accountProfileSaves: accountShellApi.createBusyGuard(),
    renderAccountShellError() {}, renderSettingsSummaries() {}, renderSubscriptionSettings() {}, setAccountShellError() {},
    setAccountGroupExpanded() {}, setAccountPanelMessage() {}, encodeURIComponent,
    renderExternalProviderStatus() { owner.renderClaudeWebAccounts(); }, refreshStats: async () => {},
    limitProviderPresentationApi: { limitProviderSettingsRecord: () => null },
    ...hostOverrides,
  };
  owner = require(path.join(renderer, `limits/providerOwners/${provider}`)).create(host);
  const render = { codex: 'renderCodexAccounts', claude: 'renderClaudeWebAccounts', cursor: 'renderCursorStatus', antigravity: 'renderAntigravityStatus',
    mimo: 'renderMimoStatus', workbuddy: 'renderWorkbuddyStatus', minimax: 'renderMinimaxApiKeys', opencode: 'renderOpenCodeProfiles', thirdparty: 'renderThirdPartyProfiles' }[provider];
  return { document, host, nodes, owner, api, calls, settings, bridge: host.window.tokenMonitor,
    async render() { await owner[render](); await flush(); },
    add: () => document.root.querySelector('.slot-add'), setActiveAccount: account => { activeAccount = account; } };
}
// The header counts the rows the list shows, so an account read on another
// device is counted, and is connected only when its own reading is healthy.
const headerStatus = {
  codex: h => h.nodes.codexAccountStatus.textContent,
  claude: h => h.owner.claudeAccountStatusText('fallback'),
  cursor: h => h.nodes.cursorAccountStatus.textContent,
  antigravity: h => h.nodes.antigravityAccountStatus.textContent,
  mimo: h => h.nodes.mimoAccountStatus.textContent,
  workbuddy: h => h.nodes.workbuddyAccountStatus.textContent,
  opencode: h => h.nodes.opencodeCookieStatus.textContent,
  thirdparty: h => h.nodes.thirdpartyStatus.textContent
};

for (const [provider, source, sourceDetail, settingsKey] of [
  ['codex', 'oauth', '', 'codexManagedAccounts'],
  ['workbuddy', 'local', 'app', 'workbuddyManagedAccounts']
]) {
  test(`${provider}: a local app login updates the account list and connection count`, async () => {
    const readings = [];
    const records = [];
    const h = harness(provider, { switchSystemAccount() { assert.fail('automatic accounts cannot replace the system login'); } },
      { records, localDeviceId: 'local' }, readings);
    const rows = () => h.document.root.querySelectorAll('.slot-row');
    const action = (row, name) => [...row.walk()].find(node => node.dataset.slotAction === name);
    const reading = { provider, source, sourceDetail, sourceDeviceId: 'local',
      accountKey: 'local-account', accountEmail: 'local@example.invalid', status: 'ok' };
    await h.render();
    assert.equal(headerStatus[provider](h), `settings.${provider}.notConfigured`);

    readings.push(reading);
    h.owner.refreshReadings();
    assert.equal(headerStatus[provider](h), '1/1');
    assert.equal(rows()[0].querySelector('.slot-name').textContent, reading.accountEmail);
    assert.match(rows()[0].querySelector('.slot-status').className, /slot-connected/);
    assert.ok(action(rows()[0], 'pause').classList.contains('hidden'));
    assert.ok(action(rows()[0], 'remove').classList.contains('hidden'));
    if (provider === 'codex') assert.equal(rows()[0].querySelector('.slot-inline-action').hidden, true);

    records.push({ ...reading, sourceDeviceId: 'peer' });
    h.owner.refreshReadings();
    assert.equal(headerStatus[provider](h), '1/1', 'the same account on another device belongs to the local row');

    readings[0] = { ...reading, stale: true };
    h.owner.refreshReadings();
    assert.equal(headerStatus[provider](h), '0/1', 'a healthy peer does not make the local login healthy');

    readings[0] = { ...reading, accountKeyAliases: ['saved-alias'] };
    h.settings[settingsKey] = [{ id: 'saved', accountKey: 'another-account', enabled: true }];
    await h.render();
    assert.equal(headerStatus[provider](h), '1/2', 'a distinct local login stays visible alongside a saved account');

    h.settings[settingsKey][0].accountKey = 'saved-alias';
    await h.render();
    assert.equal(headerStatus[provider](h), '1/1', 'a saved alias and its local reading are one account');
    assert.deepEqual(rows().map(row => row.dataset.slotId), ['saved']);

    records.length = 0;
    h.settings[settingsKey][0].enabled = false;
    if (provider === 'workbuddy') readings.length = 0; // Its collector suppresses the saved identity's desktop lane.
    await h.render();
    assert.equal(headerStatus[provider](h), provider === 'codex' ? '1/1' : '0/1');
    assert.equal(action(rows()[0], 'resume').classList.contains('hidden'), false);
    if (provider === 'codex') assert.equal(rows()[0].querySelector('.slot-inline-action').hidden, true);
  });
}

test('a paused Codex account needs a fresh successful system reading to show connected', async () => {
  const live = { provider: 'codex', source: 'oauth', sourceDeviceId: 'local', accountKey: 'same-account', status: 'ok' };
  const readings = [live];
  const h = harness('codex', {}, { localDeviceId: 'local' }, readings);
  h.settings.codexManagedAccounts = [{ id: 'saved', accountKey: live.accountKey, enabled: false }];
  await h.render();
  assert.equal(headerStatus.codex(h), '1/1');

  for (const [scenario, patch] of [
    ['stale', { stale: true }], ['rate-limited', { status: 'rateLimited' }],
    ['unauthorized', { status: 'unauthorized' }], ['unavailable', { status: 'unavailable' }]
  ]) {
    readings[0] = { ...live, ...patch };
    h.owner.refreshReadings();
    const row = h.document.root.querySelector('.slot-row');
    assert.equal(row.querySelector('.slot-status').textContent, 'settings.slots.paused', scenario);
    assert.equal(headerStatus.codex(h), '0/1', scenario);
  }

  readings[0] = live;
  h.owner.refreshReadings();
  assert.equal(headerStatus.codex(h), '1/1');
});

test('WorkBuddy does not count a failed desktop probe without an account identity', async () => {
  const readings = [{ provider: 'workbuddy', source: 'local', sourceDetail: 'app', status: 'unauthorized',
    accountKey: 'sha256:6ff2121c4f5c0196427ef836a66871994d1208557ff71d282c5ada1964378185' }];
  const h = harness('workbuddy', {}, {}, readings);
  await h.render();
  assert.equal(headerStatus.workbuddy(h), 'settings.workbuddy.notConfigured');
  assert.equal(h.document.root.querySelectorAll('.slot-row').length, 0);
});

test('Settings applies local Codex and WorkBuddy quota pushes without adopting Hub-only accounts', async () => {
  const app = fs.readFileSync(path.join(renderer, 'app.js'), 'utf8');
  const records = [
    { provider: 'codex', source: 'oauth', accountKey: 'codex-account', status: 'ok' },
    { provider: 'workbuddy', source: 'local', sourceDetail: 'app', accountKey: 'workbuddy-account', status: 'ok' }
  ];
  const localDeviceId = 'here';
  const rendererContext = vm.createContext({
    state: { mode: 'sync', settings: { deviceId: localDeviceId, hubMode: 'client' }, stats: { limits: { providers: records } } },
    accountIdentityApi, settingsLocalLimits: null, limitProbes: [],
    isSettingsSurfaceVisible: () => true, preserveSettingsPanelScroll: render => render(),
    limitWindowsView: { syncLimitRefreshButtons() {} },
    accountSlotPanels: new Map(), automaticAccountPanels: new Map(), legacyAccountOwners: {}
  });
  vm.runInContext(app.slice(app.indexOf('function localDeviceLimitsProviders('), app.indexOf('function renderWorkbuddyStatus(')), rendererContext);
  vm.runInContext(app.slice(app.indexOf('function setLimitProbes('), app.indexOf('let limitProbesPushed')), rendererContext);
  const { localProviderStatuses, strictLocalProviderStatuses, setLimitProbes } = rendererContext;
  const fixtures = new Map();
  for (const { provider } of records) {
    const h = harness(provider, {}, { records, localDeviceId }, [], { localProviderStatuses, strictLocalProviderStatuses });
    rendererContext.legacyAccountOwners[provider] = h.owner;
    await h.render();
    assert.equal(localProviderStatuses(provider).length, 1, 'the legacy reader sees the aggregate');
    assert.equal(headerStatus[provider](h), `settings.${provider}.notConfigured`);
    fixtures.set(provider, h);
  }

  setLimitProbes([], { deviceId: localDeviceId, revision: 1, limits: { providers: records } });
  for (const [provider, h] of fixtures) assert.equal(headerStatus[provider](h), '1/1', provider);

  const stale = records.map(row => ({ ...row, stale: true }));
  setLimitProbes([], { deviceId: localDeviceId, revision: 2, limits: { providers: stale } });
  for (const [provider, h] of fixtures) assert.equal(headerStatus[provider](h), '0/1', provider);

  setLimitProbes([], null);
  for (const [provider, h] of fixtures) {
    assert.equal(headerStatus[provider](h), `settings.${provider}.notConfigured`);
    assert.equal(h.document.root.querySelectorAll('.slot-row').length, 0);
  }
});

for (const [provider, read] of Object.entries(headerStatus)) {
  test(`${provider}: the account header counts connected accounts from other devices`, async () => {
    const records = [
      { provider, sourceDeviceId: 'peer', accountKey: `remote-${provider}`, status: 'ok' },
      { provider, sourceDeviceId: 'peer', accountKey: `failing-${provider}`, status: 'unavailable' }
    ];
    const h = harness(provider, {}, { records, localDeviceId: 'local' });
    await h.render();
    assert.equal(read(h), '1/2');
  });
}

test('OpenCode counts an account configured only through the environment cookie', async () => {
  const h = harness('opencode', { getProfiles: async () => ({ profiles: {}, hasEnvVar: true, environmentAccountKey: 'env-key' }) });
  await h.render();
  assert.equal(headerStatus.opencode(h), '0/1');
  assert.equal(h.document.root.querySelector('.slot-row').dataset.slotId, 'environment');
});

test('OpenCode keeps a profile load error through quota pushes until profiles reload', async () => {
  let loadFailed = false;
  const records = [{ provider: 'opencode', sourceDeviceId: 'peer', accountKey: 'remote', status: 'unavailable' }];
  const h = harness('opencode', { getProfiles: async () => {
    if (loadFailed) throw new Error('profile read failed');
    return { profiles: {} };
  } }, { records, localDeviceId: 'local' });
  await h.render();
  assert.equal(headerStatus.opencode(h), '0/1');

  loadFailed = true;
  await h.render();
  assert.equal(headerStatus.opencode(h), 'settings.opencode.connectFailed');
  records[0] = { ...records[0], status: 'ok' };
  h.owner.refreshReadings();
  assert.equal(headerStatus.opencode(h), 'settings.opencode.connectFailed');
  assert.match(h.document.root.querySelector('.slot-status').className, /slot-connected/);

  loadFailed = false;
  await h.render();
  assert.equal(headerStatus.opencode(h), '1/1');
});

// Claude's rows are derived from the readings themselves, so it is rebuilt with
// its header by renderExternalProviderStatus('claude') rather than this hook.
const refreshedWithStatus = new Set(['claude']);
test('every account owner takes quota pushes through refreshReadings', () => {
  const owners = fs.readdirSync(path.join(renderer, 'limits/providerOwners')).map(file => path.basename(file, '.js'));
  assert.ok(owners.length >= 9);
  for (const provider of owners) {
    const owner = harness(provider).owner;
    assert.equal(typeof owner.refreshReadings === 'function', !refreshedWithStatus.has(provider), provider);
  }
});

for (const provider of Object.keys(headerStatus).filter(provider => !refreshedWithStatus.has(provider))) {
  test(`${provider}: a quota push updates the rows and header without a settings push`, async () => {
    const records = [{ provider, sourceDeviceId: 'peer', accountKey: `remote-${provider}`, status: 'unavailable' }];
    const h = harness(provider, {}, { records, localDeviceId: 'local' });
    await h.render();
    assert.equal(headerStatus[provider](h), '0/1');
    records[0] = { ...records[0], status: 'ok' };
    h.owner.refreshReadings();
    assert.equal(headerStatus[provider](h), '1/1');
    assert.match(h.document.root.querySelector('.slot-status').className, /slot-connected/);
  });
}

test('WorkBuddy quota pushes prefer a canonical reading over a stale fallback', async () => {
  const fallback = { provider: 'workbuddy', accountKey: 'fallback', status: 'unavailable' };
  const readings = [fallback];
  const h = harness('workbuddy', {}, {}, readings);
  h.settings.workbuddyManagedAccounts = [{ id: 'saved', accountKey: fallback.accountKey }];
  await h.render();
  assert.equal(headerStatus.workbuddy(h), '0/1');

  readings.push({ provider: 'workbuddy', accountKey: 'canonical', accountKeyAliases: ['fallback'], status: 'ok' });
  h.owner.refreshReadings();
  assert.equal(headerStatus.workbuddy(h), '1/1');
  assert.match(h.document.root.querySelector('.slot-status').className, /slot-connected/);

  readings.splice(0, readings.length, { ...fallback, status: 'ok' },
    { provider: 'workbuddy', accountKey: 'canonical', status: 'unavailable' });
  h.owner.refreshReadings();
  assert.equal(headerStatus.workbuddy(h), '1/1');
});

for (const provider of ['codex', 'claude', 'cursor', 'antigravity', 'mimo', 'workbuddy', 'minimax', 'opencode', 'thirdparty']) {
  test(`${provider}: the first account uses the visible common add footer and provider display label`, async () => {
    const h = harness(provider);
    if (provider === 'antigravity') h.settings.antigravityQuotaSource = 'auto';
    await h.render();
    const add = h.add();
    assert.ok(add, 'zero accounts must still mount a footer');
    assert.equal(add.classList.contains('hidden'), false);
    assert.equal(add.textContent, `＋ Add Display ${provider} account`);
    assert.equal(h.document.root.querySelector('.slot-row'), undefined);
    await add.click();
    if (['codex', 'antigravity'].includes(provider)) assert.equal(h.calls.length, 1);
    else if (provider === 'claude') {
      assert.equal(h.owner.editor.open, true);
      const revision = h.owner.editor.revision;
      h.nodes.claudeWebCookieInput.value = '草稿';
      await add.click();
      assert.equal(h.document.root.querySelector('.legacy-editor-reveal').inert, true);
      await add.click();
      assert.equal(h.owner.editor.revision, revision);
      assert.equal(h.nodes.claudeWebCookieInput.value, '草稿');
      h.owner.cancelClaudeWebAccountEdit();
      await add.click();
      assert.equal(h.owner.editor.open, true);
    } else if (provider === 'workbuddy') {
      assert.equal(h.nodes.workbuddyAddCnAccountButton.classList.contains('hidden'), false);
      assert.equal(h.nodes.workbuddyAddAiAccountButton.classList.contains('hidden'), false);
    } else {
      const id = { cursor: 'cursorManualDetails', mimo: 'mimoAddDetails', minimax: 'minimaxAddDetails', opencode: 'opencodeAddDetails', thirdparty: 'thirdpartyAddDetails' }[provider];
      assert.equal(h.nodes[id].classList.contains('hidden'), false);
      const reveal = h.document.root.querySelector('.legacy-editor-reveal');
      const input = Object.values(h.nodes).find(node => /Input$/.test(node.id));
      if (input) { input.value = '草稿 draft'; input.selectionStart = 2; }
      await add.click();
      assert.equal(reveal.inert, true);
      await h.render();
      assert.equal(reveal.inert, true);
      await add.click();
      assert.equal(reveal.inert, false);
      assert.equal(h.nodes[id].classList.contains('hidden'), false);
      if (input) { assert.equal(input.value, '草稿 draft'); assert.equal(input.selectionStart, 2); }
    }
  });
}
test('Codex common add remains a toggle during login, then cancellation permits retry before the old result settles', async () => {
  const pending = [];
  const h = harness('codex', { addAccount: () => new Promise(resolve => pending.push(resolve)) });
  h.owner.setup(); await flush();
  const first = h.add().click();
  assert.equal(pending.length, 1);
  assert.equal(h.add().disabled, false);
  assert.equal(h.nodes.codexCancelLoginButton.classList.contains('hidden'), false);
  await h.add().click();
  assert.equal(pending.length, 1, 'folding a busy login cannot launch another request');
  assert.equal(h.document.root.querySelector('.legacy-editor-reveal').inert, true);
  await h.add().click();
  assert.equal(h.document.root.querySelector('.legacy-editor-reveal').inert, false);
  assert.equal(pending.length, 1);
  await h.nodes.codexCancelLoginButton.click();
  assert.equal(h.add().disabled, false);
  const second = h.add().click();
  assert.equal(pending.length, 2);
  pending[0]({ ok: false, outcome: 'cancelled' }); await first;
  assert.equal(h.owner.state.codexSignInBusy, true, 'late result cannot settle the new login');
  pending[1]({ ok: false, outcome: 'cancelled' }); await second;
  assert.equal(h.add().disabled, false);
});
test('WorkBuddy footer retains both realm protocols and cancel/retry', async () => {
  const realms = [];
  const pending = [];
  const h = harness('workbuddy', { addAccount: realm => { realms.push(realm); return new Promise(resolve => pending.push(resolve)); } });
  h.owner.setup(); await flush();
  assert.equal(h.nodes.workbuddyAddCnAccountButton.classList.contains('hidden'), true);
  await h.add().click();
  const first = h.nodes.workbuddyAddAiAccountButton.click();
  assert.deepEqual(realms, ['ai']);
  assert.equal(h.add().disabled, false);
  assert.equal(h.nodes.workbuddyCancelLoginButton.classList.contains('hidden'), false);
  await h.nodes.workbuddyCancelLoginButton.click();
  assert.equal(h.add().disabled, false);
  await h.add().click();
  const second = h.nodes.workbuddyAddCnAccountButton.click();
  assert.deepEqual(realms, ['ai', 'cn']);
  pending[0]({ ok: true, accounts: [{ id: 'stale' }] }); await first;
  assert.equal(h.owner.state.workbuddySignInBusy, true);
  pending[1]({ ok: false, errorCode: 'cancelled' }); await second;
  assert.equal(h.add().disabled, false);
});
test('third-party editing clears another profile draft credentials and restores only selected metadata', async () => {
  const h = harness('thirdparty', { getProfiles: async () => ({ profiles: { selected: { adapter: 'sub2api', baseUrl: 'http://selected.example', canonicalAccountKey: 'selected-key' } } }) });
  await h.render();
  for (const field of ['AccessToken', 'RefreshToken', 'ApiKey', 'UserId']) h.nodes[`thirdparty${field}Input`].value = 'other-profile-draft';
  await [...h.document.root.walk()].find(node => node.dataset.slotAction === 'replaceKey').click();
  for (const field of ['AccessToken', 'RefreshToken', 'ApiKey', 'UserId']) assert.equal(h.nodes[`thirdparty${field}Input`].value, '', field);
  assert.equal(h.nodes.thirdpartyBaseUrlInput.value, 'http://selected.example');
  assert.equal(h.nodes.thirdpartyHttpWarning.classList.contains('hidden'), false);
});
test('a pending third-party save preserves changes in the relocated editor', async () => {
  let finishSave;
  const h = harness('thirdparty', { saveProfile: () => new Promise(resolve => { finishSave = resolve; }) });
  const { thirdpartyAddForm: original, thirdpartyAddDetails: editor, thirdpartyProfileSubmit: submit,
    thirdpartyProfileName: name, thirdpartyAccessTokenInput: token, thirdpartyPlatformInput: platform } = h.nodes;
  const inputs = [name, token, platform];
  inputs[0].tagName = 'input';
  inputs[1].tagName = 'input';
  inputs[2].tagName = 'select';
  editor.append(...inputs, submit);
  original.append(editor);
  editor.querySelectorAll = selector => [...editor.walk()].filter(node => node.matches(selector));
  const query = h.document.querySelectorAll;
  h.document.querySelectorAll = selector => selector.startsWith('#thirdpartyAddForm ')
    ? inputs.filter(input => original.contains(input)) : query(selector);
  h.owner.setup();
  await h.render();
  await h.add().click();
  assert.ok(h.nodes.thirdpartyProfileList.contains(editor));
  assert.ok(!original.contains(editor));
  name.value = 'Original';
  token.value = 'submitted-fixture-token';
  const pending = submit.click();
  token.value = 'newer-fixture-token';
  platform.value = 'sub2api';
  finishSave({ ok: true });
  await pending;
  assert.equal(token.value, 'newer-fixture-token');
  assert.equal(platform.value, 'sub2api');
  assert.equal(name.value, 'Original');

  const unchanged = submit.click();
  finishSave({ ok: true });
  await unchanged;
  assert.equal(token.value, '');
  assert.equal(name.value, '');
});

test('Cursor discovery response cannot replace a newer successful manual login', async () => {
  let finish;
  const h = harness('cursor', { status: () => new Promise(resolve => { finish = resolve; }), loginManual: async () => ({ ok: true, status: { accounts: [{ id: 'fresh', accountKey: 'fresh' }] } }) });
  h.owner.start(); h.owner.setup();
  h.nodes.cursorManualInput.value = 'new-login';
  await h.nodes.cursorManualSubmit.click();
  finish({ accounts: [{ id: 'stale', accountKey: 'stale' }] }); await flush();
  assert.equal(h.owner.state.cursorAccount.status.accounts[0].id, 'fresh');
});
test('Antigravity cancel waits for the original add request before permitting a retry', async () => {
  let finish;
  const h = harness('antigravity', { addAccount: () => new Promise(resolve => { finish = resolve; }) });
  h.settings.antigravityQuotaSource = 'auto';
  h.owner.setup(); await flush();
  const pending = h.add().click();
  await h.nodes.antigravityCancelLoginButton.click();
  assert.equal(h.add().disabled, false);
  await h.add().click();
  assert.equal(h.owner.state.antigravitySignInBusy, true);
  finish({ ok: false, errorCode: 'cancelled' }); await pending;
  assert.equal(h.add().disabled, false);
});
test('Antigravity shows the live CLI once and keeps controls on the matching saved Google account', async () => {
  const saved = { id: 'saved-a', accountKey: 'key-a', accountEmail: 'a@example.test', enabled: false };
  const readings = [{ provider: 'antigravity', source: 'cli', status: 'ok', accountKey: saved.accountKey, accountEmail: saved.accountEmail }];
  const calls = [];
  const h = harness('antigravity', {
    setAccountEnabled: async (id, enabled) => {
      calls.push([id, enabled]);
      return { ok: true, accounts: [{ ...saved, enabled }] };
    },
    removeAccount: async id => {
      calls.push([id]);
      return { ok: true, accounts: [] };
    }
  }, {}, readings);
  h.settings.antigravityManagedAccounts = [saved];
  const rows = () => h.document.root.querySelectorAll('.slot-row');
  const action = key => [...rows()[0].walk()].find(node => node.dataset.slotAction === key);
  await h.render();
  assert.equal(headerStatus.antigravity(h), '1/1');
  assert.equal(rows()[0].dataset.slotId, saved.id);
  assert.equal(rows()[0].querySelector('.slot-status').textContent, 'settings.limits.sources.cli');
  await action('resume').click();
  assert.deepEqual(calls, [['saved-a', true]]);
  assert.equal(headerStatus.antigravity(h), '1/1');
  readings[0] = { ...readings[0], accountKey: 'key-b', accountEmail: 'b@example.test' };
  h.owner.refreshReadings();
  assert.equal(headerStatus.antigravity(h), '1/2');
  readings[0] = { ...readings[0], accountKey: saved.accountKey, accountEmail: saved.accountEmail };
  h.owner.refreshReadings();
  assert.equal(headerStatus.antigravity(h), '1/1');
  assert.equal(action('remove').classList.contains('hidden'), true);
  h.settings.antigravityQuotaSource = 'auto';
  await h.render();
  await action('remove').click();
  await action('remove').click();
  assert.deepEqual(calls.at(-1), ['saved-a']);
  assert.equal(rows()[0].dataset.slotId, 'local-cli');
  assert.equal(headerStatus.antigravity(h), '1/1');
});

test('Antigravity uses the shared Add button for isolated CLI login and keeps linked login separate', async () => {
  let added = 0;
  const h = harness('antigravity', {
    addCliAccount: async () => {
      added++;
      return { ok: true, accounts: [{ id: 'bob', accountKey: 'b', source: 'saved-cli',
        accountEmail: 'bob@example.test', enabled: true }], activeId: null };
    }
  });
  h.owner.start();
  h.owner.setup();
  await flush();
  for (const mode of [undefined, 'cli', 'auto', 'oauth']) {
    h.settings.antigravityQuotaSource = mode;
    await h.render();
    assert.equal(h.add().classList.contains('hidden'), false);
    await h.add().click();
    await flush();
    if (!mode) {
      assert.equal(h.document.root.querySelectorAll('.slot-row').length, 1);
      assert.deepEqual(h.settings.antigravityManagedAccounts, []);
    }
  }
  assert.equal(added, 2);
  assert.equal(h.calls.length, 2);
});

test('Antigravity reloads the saved list after a CLI sign-in was only partly applied', async () => {
  const saved = { id: 'alice', accountKey: 'key-a', accountEmail: 'alice@example.test', source: 'saved-cli', enabled: true };
  for (const [errorCode, message] of [['cliLoginChanged', 'settings.antigravity.cliLoginChanged'], ['cancelled', '']]) {
    let accounts = [];
    const h = harness('antigravity', {
      cliAccounts: async () => ({ ok: true, accounts, activeId: 'alice', activeAccountKey: 'key-a', activeEmail: 'alice@example.test' }),
      addCliAccount: async () => { accounts = [saved]; return { ok: false, errorCode }; }
    });
    h.owner.setup();
    await flush();
    await h.add().click();
    await flush();
    assert.equal(h.owner.state.antigravityAccountError, message);
    assert.deepEqual(h.owner.cli.accounts, [saved]);
  }
});

test('Antigravity offers the CLI sign-in address only while that sign-in runs', async () => {
  let finish;
  let send;
  const h = harness('antigravity', {
    onCliLoginUrl: callback => { send = callback; },
    addCliAccount: () => new Promise(resolve => { finish = resolve; })
  });
  const opened = [];
  const copied = [];
  h.bridge.openExternal = async url => { opened.push(url); return { ok: false }; };
  h.host.copyToClipboard = url => copied.push(url);
  h.owner.start();
  h.owner.setup();
  await flush();
  const actions = h.nodes.antigravityLoginUrlActions;
  const hidden = () => actions.classList.contains('hidden');
  send('stale');
  h.owner.renderAntigravityStatus();
  assert.equal(hidden(), true);
  const pending = h.add().click();
  await flush();
  assert.equal(hidden(), true);
  send('https://accounts.google.com/o/oauth2/auth?fixture');
  assert.equal(hidden(), false);
  await h.nodes.antigravityOpenLoginUrlButton.click();
  h.nodes.antigravityCopyLoginUrlButton.click();
  assert.deepEqual([opened, copied], [['https://accounts.google.com/o/oauth2/auth?fixture'], ['https://accounts.google.com/o/oauth2/auth?fixture']]);
  assert.equal(h.owner.state.antigravityAccountError, 'settings.codex.openLoginUrlFailed');
  finish({ ok: true, accounts: [], activeId: null });
  await pending;
  await flush();
  assert.equal(hidden(), true);
  assert.equal(h.owner.state.antigravityAccountError, '');
});

test('Antigravity ignores a browser failure from an earlier CLI sign-in', async () => {
  let finish;
  let send;
  let failOpen;
  const h = harness('antigravity', {
    onCliLoginUrl: callback => { send = callback; },
    addCliAccount: () => new Promise(resolve => { finish = resolve; })
  });
  h.bridge.openExternal = () => new Promise(resolve => { failOpen = () => resolve({ ok: false }); });
  h.owner.start();
  h.owner.setup();
  await flush();
  const first = h.add().click();
  await flush();
  send('first');
  const opening = h.nodes.antigravityOpenLoginUrlButton.click();
  finish({ ok: false, errorCode: 'cancelled' });
  await first;
  await flush();
  const second = h.add().click();
  await flush();
  send('second');
  failOpen();
  await opening;
  assert.equal(h.owner.state.antigravityAccountError, '');
  finish({ ok: true, accounts: [], activeId: null });
  await second;
});

test('Antigravity cancels the running CLI login even after the quota mode changed', async () => {
  let finish;
  let cancelled = 0;
  const h = harness('antigravity', {
    addCliAccount: () => new Promise(resolve => { finish = resolve; }),
    cancelCliLogin: async () => { cancelled++; }
  });
  h.owner.setup();
  await flush();
  const pending = h.add().click();
  await flush();
  h.settings.antigravityQuotaSource = 'auto';
  await h.nodes.antigravityCancelLoginButton.click();
  assert.equal(cancelled, 1);
  assert.equal(h.owner.state.antigravitySignInBusy, true);
  finish({ ok: false, errorCode: 'cancelled' });
  await pending;
  await flush();
  assert.equal(h.owner.state.antigravitySignInBusy, false);
  assert.equal(h.owner.state.antigravityAccountError, '');
});

test('Antigravity switches saved CLI accounts while linked-account sign-in is hidden', async () => {
  const accounts = ['alice', 'bob'].map(id => ({ id, accountKey: id, accountEmail: `${id}@example.test`,
    source: 'saved-cli', enabled: true }));
  const switched = [];
  const h = harness('antigravity', {
    cliAccounts: async () => ({ ok: true, accounts, activeId: 'alice' }),
    switchCliAccount: async id => { switched.push(id); return { ok: true, accounts, activeId: id }; }
  }, {}, [{ provider: 'antigravity', accountKey: 'anonymous-device', source: 'cli', status: 'ok' }]);
  h.owner.setup();
  h.owner.setAntigravityAccountExpanded(true);
  await flush();
  const rows = h.document.root.querySelectorAll('.slot-row');
  assert.equal(rows.length, 2);
  assert.equal(h.add().classList.contains('hidden'), false);
  assert.equal(rows[0].classList.contains('is-current'), true);
  assert.equal(rows[1].querySelector('.slot-status').hidden, true);
  await rows[1].querySelector('.slot-inline-action').click();
  assert.deepEqual(switched, ['bob']);
  assert.equal(rows[0].classList.contains('is-current'), false);
  assert.equal(rows[1].classList.contains('is-current'), true);
});

test('Antigravity follows a CLI switch made from the tray, Edge Dock or Notch', async () => {
  let notify;
  const accounts = ['alice', 'bob'].map(id => ({ id, accountKey: id, accountEmail: `${id}@example.test`,
    source: 'saved-cli', enabled: true }));
  const h = harness('antigravity', {
    cliAccounts: async () => ({ ok: true, accounts, activeId: 'alice' }),
    onCliAccounts(handler) { notify = handler; }
  });
  h.owner.start();
  h.owner.setup();
  h.owner.setAntigravityAccountExpanded(true);
  await flush();
  notify({ ok: true, accounts, activeId: 'bob' });
  const current = h.document.root.querySelectorAll('.slot-row').map(row => row.classList.contains('is-current'));
  assert.deepEqual(current, [false, true]);
  assert.equal(h.owner.cli.activeId, 'bob');
});

test('Antigravity pauses a saved CLI account and keeps showing the login in use', async () => {
  const names = ['alice', 'bob'];
  const paused = new Set();
  const calls = [];
  const state = () => ({ ok: true, activeId: 'alice', activeAccountKey: 'alice', activeEmail: 'alice@example.test',
    accounts: names.map(id => ({ id, accountKey: id, accountEmail: `${id}@example.test`, source: 'saved-cli', enabled: !paused.has(id) })) });
  const h = harness('antigravity', {
    cliAccounts: async () => state(),
    setCliAccountEnabled: async (id, enabled) => { calls.push([id, enabled]); paused[enabled ? 'delete' : 'add'](id); return state(); },
    setAccountEnabled: async () => assert.fail('the linked account was changed')
  }, {}, names.map(id => ({ provider: 'antigravity', accountKey: id, accountEmail: `${id}@example.test`, source: 'cli', status: 'ok' })));
  h.owner.setup();
  h.owner.setAntigravityAccountExpanded(true);
  await flush();
  const row = index => h.document.root.querySelectorAll('.slot-row')[index];
  const toggle = index => [...row(index).walk()].find(node => ['pause', 'resume'].includes(node.dataset.slotAction));
  assert.equal(toggle(1).dataset.slotAction, 'pause');
  await toggle(1).click();
  assert.equal(row(1).classList.contains('slot-paused'), true);
  assert.equal(row(1).querySelector('.slot-status').hidden, false);
  assert.equal(row(1).querySelector('.slot-inline-action').hidden, true);
  await toggle(0).click();
  assert.equal(row(0).classList.contains('slot-paused'), false);
  assert.equal(row(0).classList.contains('is-current'), true);
  assert.equal(toggle(0).dataset.slotAction, 'resume');
  await toggle(1).click();
  assert.equal(row(1).classList.contains('slot-paused'), false);
  assert.deepEqual(calls, [['bob', false], ['alice', false], ['bob', true]]);
});

test('Antigravity switches a shared row by CLI id and removes only the selected sign-in type', async () => {
  const shared = { accountKey: 'a', accountEmail: 'a@example.test', enabled: true };
  const accounts = [{ ...shared, id: 'cli-a', source: 'saved-cli', enabled: true }];
  const calls = [];
  const h = harness('antigravity', {
    cliAccounts: async () => ({ ok: true, accounts, activeId: null }),
    switchCliAccount: async id => {
      calls.push(['switch', id]);
      return { ok: true, accounts, activeId: id, activeEmail: shared.accountEmail, activeAccountKey: 'a' };
    },
    removeCliAccount: async id => { calls.push(['cli', id]); return { ok: true, accounts: [] }; },
    removeAccount: async id => { calls.push(['oauth', id]); return { ok: true, accounts: [] }; }
  });
  h.owner.setup();
  await flush();
  h.settings.antigravityManagedAccounts = [{ ...shared, id: 'oauth-a' }];
  h.settings.antigravityQuotaSource = 'auto';
  h.owner.setAntigravityAccountExpanded(true);
  await flush();
  const row = () => {
    const rows = h.document.root.querySelectorAll('.slot-row');
    assert.equal(rows.length, 1);
    return rows[0];
  };
  const remove = () => [...row().walk()].find(node => node.dataset.slotAction === 'remove').click();
  assert.equal(row().dataset.slotId, 'oauth-a');
  await row().querySelector('.slot-inline-action').click();
  assert.equal(row().classList.contains('is-current'), true);
  h.settings.antigravityQuotaSource = 'cli';
  await h.render();
  assert.equal(row().dataset.slotId, 'cli-a');
  await remove();
  await remove();
  assert.equal(row().dataset.slotId, 'oauth-a');
  h.settings.antigravityQuotaSource = 'auto';
  await h.render();
  await remove();
  await remove();
  assert.deepEqual(calls, [['switch', 'cli-a'], ['cli', 'cli-a'], ['oauth', 'oauth-a']]);
});

test('MiMo preserves a newer draft entered while refreshing saved accounts', async () => {
  let refresh;
  const h = harness('mimo', { addAccount: async () => ({ ok: true }) });
  h.owner.setup(); await flush();
  h.api.accounts = () => new Promise(resolve => { refresh = resolve; });
  await h.add().click();
  h.nodes.mimoCookieInput.value = 'draft-a';
  const saving = h.nodes.mimoSaveAccountButton.click(); await flush();
  h.nodes.mimoCookieInput.value = 'draft-b';
  refresh([]); await saving;
  assert.equal(h.nodes.mimoCookieInput.value, 'draft-b');
  assert.equal(h.nodes.mimoAddDetails.classList.contains('hidden'), false);
});
test('WorkBuddy shared row mutation blocks sign-in until the account update settles', async () => {
  let finish;
  const h = harness('workbuddy', { setAccountEnabled: () => new Promise(resolve => { finish = resolve; }) });
  h.settings.workbuddyManagedAccounts = [{ id: 'a', accountKey: 'a', enabled: true }];
  await h.render();
  const pause = [...h.document.root.walk()].find(node => node.dataset.slotAction === 'pause').click(); await flush();
  await h.owner.startWorkbuddyLogin('cn');
  assert.equal(h.calls.length, 0);
  finish({ ok: true, accounts: [{ id: 'a', accountKey: 'a', enabled: false }] }); await pause;
  assert.equal(h.settings.workbuddyManagedAccounts[0].enabled, false);
});
for (const name of ['ambient', 'ambient:', 'remote:work']) {
  test(`OpenCode saved profile named ${name} keeps the saved account actions`, async () => {
    const toggles = [];
    const h = harness('opencode', {
      getProfiles: async () => ({ profiles: { [name]: { accountKey: 'saved', enabled: true } },
        hasAmbientKey: true, ambientAccountKey: 'detected' }),
      setProfileEnabled: async (id, enabled) => { toggles.push(['saved', id, enabled]); return { ok: true }; },
      setAmbientEnabled: async enabled => { toggles.push(['ambient', enabled]); return { ok: true }; }
    });
    await h.render();
    const rows = [...h.document.root.walk()].filter(node => node.classList.contains('slot-row'));
    assert.equal(rows.length, 2);
    const saved = rows.find(row => row.dataset.slotId === `profile:${name}`);
    assert.ok(saved);
    const actions = [...saved.walk()].filter(node => node.dataset.slotAction);
    for (const action of [/^pause$/, /^replace/, /^remove$/]) {
      assert.ok(actions.some(node => action.test(node.dataset.slotAction) && !node.classList.contains('hidden')), String(action));
    }
    await actions.find(node => node.dataset.slotAction === 'pause').click();
    assert.deepEqual(toggles, [['saved', name, false]]);
  });
}

test('Codex cancelled add result clears progress before a delayed cancel reply', async () => {
  let finishAdd, finishCancel;
  const h = harness('codex', {
    addAccount: () => new Promise(resolve => { finishAdd = resolve; }),
    cancelLogin: () => new Promise(resolve => { finishCancel = resolve; })
  });
  h.owner.setup(); await flush();
  const adding = h.add().click();
  h.owner.state.codexLoginOutput = 'Waiting for browser';
  h.owner.state.codexAccountError = 'Previous error';
  h.nodes.codexLoginDetails.open = true;
  const cancelling = h.nodes.codexCancelLoginButton.click();
  finishAdd({ ok: false, outcome: 'cancelled' }); await adding;
  assert.equal(h.nodes.codexLoginStatus.textContent, '');
  assert.equal(h.nodes.codexLoginOutput.textContent, '');
  assert.equal(h.owner.state.codexAccountError, '');
  assert.equal(h.nodes.codexLoginDetails.open, false);
  assert.equal(h.add().disabled, false);
  const retry = h.add().click();
  const retryFlow = h.owner.state.codexSignInFlowId;
  finishCancel({ ok: true, cancelled: true }); await cancelling;
  assert.equal(h.owner.state.codexSignInFlowId, retryFlow);
  assert.equal(h.add().disabled, false);
  assert.equal(h.owner.state.codexSignInBusy, true);
  finishAdd({ ok: false, outcome: 'cancelled' }); await retry;
});

test('Cursor initial discovery failure keeps the shared manual-login footer reachable', async () => {
  const h = harness('cursor', { status: async () => { throw new Error('discovery unavailable'); } });
  h.owner.start(); h.owner.setup(); await flush();
  assert.ok(h.add());
  assert.equal(h.add().disabled, false);
  await h.add().click();
  assert.equal(h.nodes.cursorManualDetails.classList.contains('hidden'), false);
});

for (const removeLast of [false, true]) test(`MiniMax billing is in the Add account form, removeLast=${removeLast}`, async () => {
  let keys = removeLast ? [{ id: 'last', accountKey: 'wallet', billingMode: 'api', apiRegion: 'cn' }] : [];
  const h = harness('minimax', { getKeys: async () => keys, removeKey: async () => { keys = []; return { ok: true }; } });
  const opened = [];
  h.bridge.openExternal = url => opened.push(url);
  h.owner.setup();
  await h.render();
  if (removeLast) {
    const remove = [...h.document.root.walk()].find(node => node.dataset.slotAction === 'remove');
    await remove.click(); await remove.click();
    assert.equal(keys.length, 0);
    assert.equal(h.document.root.querySelector('.slot-row'), undefined);
  }
  const browser = h.nodes.minimaxOpenBrowser;
  const editor = h.document.root.querySelector('.legacy-editor-reveal');
  assert.ok(browser.closest('.legacy-editor-reveal') === editor);
  assert.equal(editor.inert, true);
  assert.ok(browser.closest('.hidden'));
  await h.add().click();
  assert.equal(Boolean(browser.closest('.hidden')), false);
  for (let node = browser; node; node = node.parentElement) assert.notEqual(node.inert, true, 'billing must not be inert');
  for (const [billingMode, apiRegion, expected] of [
    ['token-plan', 'cn', 'https://platform.minimaxi.com/user-center/payment/token-plan'],
    ['api', 'intl', 'https://platform.minimax.io/user-center/payment/balance'],
    ['api', 'auto', 'https://platform.minimax.io/user-center/payment/balance']
  ]) {
    h.nodes.minimaxBillingModeInput.value = billingMode;
    h.nodes.minimaxApiRegionInput.value = apiRegion;
    browser.click();
    assert.equal(opened.at(-1), expected);
  }
  await h.add().click();
  assert.equal(editor.inert, true);
});

for (const masked of [false, true]) test(`Codex titles retain emails and custom names separately from plans (masked=${masked})`, async () => {
  const h = harness('codex');
  h.settings.maskLimitAccountEmails = masked;
  h.settings.codexManagedAccounts = [
    { id: 'a', accountKey: 'ka', email: 'alice@example.com', accountLabel: 'plus', enabled: true },
    { id: 'b', accountKey: 'kb', email: 'bob@example.com', accountLabel: 'free', enabled: false }
  ];
  const rows = () => [...h.document.root.walk()].filter(node => node.classList.contains('slot-row'));
  await h.render();
  assert.deepEqual(rows().map(row => row.querySelector('.slot-name').textContent),
    masked ? ['a***e@example.com', 'b***b@example.com'] : ['alice@example.com', 'bob@example.com']);
  assert.deepEqual(rows().map(row => row.querySelector('.slot-detail').textContent),
    ['Plus · settings.limits.sources.oauth', 'Free · settings.limits.sources.oauth']);
  h.settings.limitAccountPresentation = { codex: { labels: { ka: 'Work', kb: '' } } };
  await h.render();
  assert.equal(rows()[0].querySelector('.slot-name').textContent, 'Work');
  assert.match(rows()[0].querySelector('.slot-detail').textContent, /^Plus/);
  assert.equal(rows()[1].querySelector('.slot-name').textContent, masked ? 'b***b@example.com' : 'bob@example.com');
});

test('Codex settings switch the chosen workspace and preserve the active account on failure', async () => {
  let finishSwitch;
  const calls = [];
  const personal = { id: 'personal', accountKey: 'personal', email: 'same@example.com', workspaceKind: 'personal' };
  const team = { id: 'team', accountKey: 'team', email: personal.email, workspaceLabel: 'Team' };
  const paused = { id: 'paused', accountKey: 'paused', enabled: false };
  const h = harness('codex', {
    switchSystemAccount: id => {
      calls.push(id);
      return new Promise(resolve => { finishSwitch = resolve; });
    }
  }, {
    localDeviceId: 'local',
    records: [{ provider: 'codex', sourceDeviceId: 'other', accountKey: 'remote', status: 'ok' }]
  });
  h.settings.codexManagedAccounts = [personal, team, paused];
  h.settings.maskLimitAccountEmails = true;
  h.setActiveAccount(personal);
  await h.render();

  const row = id => [...h.document.root.walk()].find(node => node.dataset.slotId === id);
  const action = id => row(id).querySelector('.slot-inline-action');
  const badge = id => row(id).querySelector('.slot-current-label');
  assert.equal(action('personal').hidden, true);
  assert.equal(badge('personal').hidden, false);
  assert.equal(row('personal').classList.contains('is-current'), true);
  assert.equal(badge('personal').textContent, 'settings.codex.currentAccount');
  assert.equal(badge('team').hidden, true);
  assert.equal(badge('personal').parentElement.classList.contains('slot-meta'), true);
  assert.equal(action('team').parentElement.classList.contains('slot-actions'), true);
  assert.equal(row('paused').querySelector('.slot-source-icon').dataset.kind, 'oauth');
  assert.equal(row('paused').querySelector('.slot-source-icon').classList.contains('is-live'), false);
  assert.equal(action('paused').hidden, true);
  assert.equal(action('remote:other:remote').hidden, true);
  assert.equal(action('team').hidden, false);
  assert.match(action('team').getAttribute('aria-label'), /^limits\.account\.switchAccount · s\*\*\*e@example\.com/);

  const failed = action('team').click();
  assert.equal(action('team').classList.contains('is-pending'), true);
  assert.equal(action('team').getAttribute('aria-disabled'), 'true');
  await action('team').click();
  finishSwitch({ ok: false, error: 'Switch failed' });
  await failed;
  assert.equal(h.nodes.codexAccountSwitchError.textContent, 'Switch failed');
  assert.equal(h.nodes.codexAccountErrorMessage.classList.contains('hidden'), true);
  assert.equal(action('personal').hidden, true);

  const retried = action('team').click();
  finishSwitch({ ok: true, activeAccount: team });
  await retried;
  assert.deepEqual(calls, ['team', 'team']);
  assert.equal(action('personal').hidden, false);
  assert.equal(action('team').hidden, true);
  assert.equal(badge('team').hidden, false);
  assert.equal(badge('personal').hidden, true);
  assert.equal(row('personal').classList.contains('is-current'), false);
  assert.doesNotMatch(row('team').querySelector('.slot-detail').textContent, /currentAccount/);
  assert.equal(h.nodes.codexAccountSwitchError.classList.contains('hidden'), true);
});

test('Cursor shows the encrypted-storage hint instead of the desktop fallback only while storage is encrypted', async () => {
  let discoveryNotice = 'encrypted-storage';
  const h = harness('cursor', { status: async () => ({ accounts: [], discoveryNotice }) });
  h.owner.start(); h.owner.setup();
  await flush();
  const { cursorDiscoveryNotice: hint, cursorCookieMissing: fallback } = h.nodes;
  assert.equal(hint.classList.contains('hidden'), false);
  assert.equal(fallback.classList.contains('hidden'), true);
  discoveryNotice = '';
  await h.owner.refreshCursorStatus({ force: true });
  assert.equal(hint.classList.contains('hidden'), true);
  assert.equal(fallback.classList.contains('hidden'), false);
});

test('Cursor binds the Windows desktop import switch when Settings mounts and shows the browser hint on unsupported platforms', async () => {
  let enabled = false;
  let available = true;
  let fail = true;
  const changes = [];
  const h = harness('cursor', {
    isKeychainEnabled: async () => enabled,
    status: async () => ({ accounts: [], keychainAvailable: available, keychainEnabled: enabled,
      discoveryNotice: enabled ? '' : 'encrypted-storage' }),
    setKeychainEnabled: async value => {
      if (fail) return { ok: false };
      changes.push(value);
      enabled = value;
      return { ok: true };
    }
  }, {}, [], {
    t: (key, params) => translate('en', key, params, 'win32'),
    setAccountShellError(id, message) { h.host.accountShellErrors[id] = message; }
  });
  const { getElementById } = h.document;
  h.document.getElementById = () => null;
  h.owner.start();
  await flush();
  const { cursorKeychainInput: input, cursorKeychainRow: row, cursorDiscoveryNotice: notice } = h.nodes;
  assert.equal(input.listeners.change, undefined);
  h.document.getElementById = getElementById;
  h.owner.setup();
  h.owner.renderCursorStatus();
  assert.equal(row.classList.contains('hidden'), false);
  assert.equal(input.checked, false);
  assert.equal(notice.classList.contains('hidden'), true);
  assert.deepEqual(changes, []);
  input.checked = true;
  await input.listeners.change({ target: input });
  assert.equal(input.checked, false);
  assert.equal(h.nodes.cursorErrorMessage.textContent, translate('en', 'settings.cursor.keychainFailed', {}, 'win32'));
  fail = false;
  for (const value of [true, false]) {
    input.checked = value;
    await input.listeners.change({ target: input });
    assert.equal(input.checked, value);
    assert.equal(h.nodes.cursorCookieMissing.classList.contains('hidden'), true);
    assert.equal(input.disabled, false);
  }
  assert.deepEqual(changes, [true, false]);
  available = false;
  await h.owner.refreshCursorStatus({ force: true });
  assert.equal(row.classList.contains('hidden'), true);
  assert.equal(notice.classList.contains('hidden'), false);
});

test('Cursor leaves Keychain off after denial and accepts a manual retry', async () => {
  let attempts = 0;
  const h = harness('cursor', {
    status: async () => ({ accounts: [], keychainAvailable: true, keychainEnabled: attempts === 2,
      discoveryNotice: attempts === 2 ? '' : 'encrypted-storage' }),
    setKeychainEnabled: async () => ({ ok: ++attempts === 2 })
  });
  h.owner.setup();
  await flush();
  const { cursorKeychainInput: input, cursorKeychainRow: row } = h.nodes;
  input.checked = true;
  const pending = input.listeners.change({ target: input });
  h.owner.renderCursorStatus();
  assert.equal(input.disabled, true);
  assert.equal(input.checked, true);
  await pending;
  assert.equal(input.checked, false);
  assert.equal(input.disabled, false);
  assert.equal(row.classList.contains('hidden'), false);
  await h.owner.refreshCursorStatus({ force: true });
  assert.equal(attempts, 1);
  input.checked = true;
  await input.listeners.change({ target: input });
  assert.equal(attempts, 2);
  assert.equal(input.checked, true);
});

for (const startup of [false, true]) {
test(`Cursor allows revoking Keychain during ${startup ? 'startup' : 'expansion'} discovery`, async () => {
  const discovery = Promise.withResolvers();
  const refresh = Promise.withResolvers();
  const enabled = { accounts: [], keychainAvailable: true, keychainEnabled: true };
  const changes = [];
  let initial = !startup;
  const h = harness('cursor', {
    isKeychainEnabled: async () => true,
    status: async ({ discover }) => {
      if (initial) return enabled;
      return discover ? discovery.promise : refresh.promise;
    },
    setKeychainEnabled: async value => { changes.push(value); return { ok: true }; }
  });
  if (startup) h.owner.state.cursorAccount.status = null;
  h.owner.start(); h.owner.setup();
  await flush();
  initial = false;
  const { cursorKeychainInput: input, cursorSettingsToggle: toggle } = h.nodes;
  toggle.listeners.click();
  assert.equal(h.owner.state.cursorAccount.busy, true);
  assert.equal(h.nodes.cursorKeychainRow.classList.contains('hidden'), false);
  assert.equal(input.checked, true);
  assert.equal(input.disabled, false);

  input.checked = false;
  const revoking = input.listeners.change({ target: input });
  await flush();
  assert.deepEqual(changes, [false]);
  assert.equal(input.checked, false);
  assert.equal(input.disabled, true);
  refresh.resolve({ ...enabled, keychainEnabled: false, discoveryNotice: 'encrypted-storage' });
  await revoking;
  discovery.resolve(enabled);
  await flush();
  assert.equal(input.checked, false);
  assert.equal(input.disabled, false);
});
}

test('Cursor discovers the desktop login at startup, before Settings binds its controls', async () => {
  const requests = [];
  const h = harness('cursor', { status: async options => { requests.push(options); return { accounts: [{ id: 'desktop', accountKey: 'desktop' }] }; } });
  const { getElementById } = h.document;
  h.document.getElementById = () => null;
  h.owner.start(); await flush();
  assert.deepEqual(requests, [{ force: false, discover: true }]);
  h.document.getElementById = getElementById;
  h.owner.setup(); await flush();
  assert.equal(requests.length, 1);
  assert.equal(h.owner.state.cursorAccount.status.accounts[0].id, 'desktop');
});

test('Cursor refreshes the switch after a worker-triggered denial without rediscovery', async () => {
  let notify;
  const requests = [];
  const h = harness('cursor', {
    onAccounts(handler) { notify = handler; },
    status: async options => {
      requests.push(options);
      return { accounts: [], keychainAvailable: true, keychainEnabled: requests.length === 1,
        discoveryNotice: 'encrypted-storage' };
    }
  });
  h.owner.start(); h.owner.setup();
  await flush();
  const input = h.nodes.cursorKeychainInput;
  assert.equal(input.checked, true);
  notify();
  await flush();
  assert.deepEqual(requests.at(-1), { force: true, discover: false });
  assert.equal(input.checked, false);
  assert.equal(input.disabled, false);
});

test('Antigravity marks an unsaved CLI login before quota arrives and updates after external login', async () => {
  let activeId = 'first';
  const h = harness('antigravity', {
    cliAccounts: async () => ({ ok: true, accounts: [], activeId, activeAccountKey: activeId && 'key-' + activeId, activeEmail: activeId && activeId + '@example.test' })
  });
  h.owner.setup();
  for (activeId of ['first', 'second', null]) {
    h.owner.setAntigravityAccountExpanded(true);
    await flush();
    const rows = h.document.root.querySelectorAll('.slot-row');
    assert.equal(rows.length, activeId ? 1 : 0);
    if (activeId) {
      assert.equal(rows[0].classList.contains('is-current'), true);
      assert.equal(rows[0].querySelector('.slot-inline-action').hidden, true);
    }
  }
});

test('Antigravity recovers the current account after a storage error and matches anonymous CLI status', async () => {
  const h = harness('antigravity', {
    cliAccounts: async () => ({ ok: false, errorCode: 'credentialStorageUnavailable' })
  }, {}, [{ provider: 'antigravity', source: 'cli', accountKey: 'device', status: 'ok' }]);
  h.owner.setup();
  h.owner.setAntigravityAccountExpanded(true);
  await flush();
  assert.match(h.nodes.antigravityCliAccountError.textContent, /credentialStorageUnavailable/);
  h.api.cliAccounts = async () => ({ ok: true, accounts: [], activeId: 'login-id',
    activeEmail: 'alice@example.test', activeAccountKey: 'email-key' });
  h.owner.setAntigravityAccountExpanded(true);
  await flush();
  assert.equal(h.nodes.antigravityCliAccountError.textContent, '');
  const rows = h.document.root.querySelectorAll('.slot-row');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].classList.contains('is-current'), true);
  assert.equal(h.nodes.antigravityAccountStatus.textContent, '1/1');
});

test('Cursor browser sign-in shows progress, cancels from the shared shell, and keeps the cookie path', async () => {
  let finish;
  const calls = [];
  const h = harness('cursor', {
    loginBrowser: () => { calls.push('login'); return new Promise(resolve => { finish = resolve; }); },
    cancelBrowserLogin: async () => { calls.push('cancel'); return { ok: true }; }
  });
  await h.render();
  h.owner.setup();
  await flush();
  const { cursorBrowserLoginButton: signIn, cursorBrowserLoginStatus: status, cursorCookieToggle: cookie,
    cursorCookieDetails: details, cursorManualSubmit: save, cursorManualDetails: panel } = h.nodes;
  assert.equal(details.classList.contains('hidden'), true);
  await cookie.click();
  assert.equal(details.classList.contains('hidden'), false);
  assert.equal(save.classList.contains('hidden'), false);

  await h.add().click();
  signIn.click();
  assert.equal(signIn.disabled, true);
  assert.equal(status.classList.contains('hidden'), false);
  assert.equal(details.classList.contains('hidden'), true);
  await h.render();
  const cancel = h.document.root.querySelectorAll('button').find(button => button.dataset.i18n === 'settings.common.cancel');
  assert.equal(cancel.disabled, false, 'a pending sign-in stays cancellable');
  await h.document.root.querySelectorAll('button').find(button => button.dataset.i18n === 'settings.common.cancel').click();
  assert.deepEqual(calls, ['login', 'cancel']);
  finish({ ok: false, errorCode: 'CANCELLED' });
  await flush();
  assert.equal(signIn.disabled, false);

  await h.add().click();
  signIn.click();
  finish({ ok: true, status: { accounts: [{ id: 'fresh', accountKey: 'fresh' }] } });
  await flush();
  assert.equal(h.owner.state.cursorAccount.status.accounts[0].id, 'fresh');
  assert.equal(panel.classList.contains('hidden'), true);
});
