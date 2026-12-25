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


const electronDir = path.join(__dirname, '..', '..', 'src', 'electron');
const rendererDir = path.join(electronDir, 'renderer');

function read(filePath) {
  return fs.readFileSync(filePath, 'utf8');
}

test('Codex account login exposes browser, copy, and cancel controls', () => {
  const html = read(path.join(rendererDir, 'index.html'));
  const details = html.match(/<div id="codexSettingsDetails"[\s\S]*?<div id="codexAccountErrorMessage" class="settings-note error hidden" role="alert"><\/div>/)?.[0] || '';

  assert.match(details, /<button id="codexCancelLoginButton"[\s\S]*class="hidden"[\s\S]*data-i18n="settings\.common\.cancel">/);
  assert.match(details, /<div id="codexLoginUrlActions" class="settings-actions hidden">[\s\S]*codexOpenLoginUrlButton[\s\S]*codexCopyLoginUrlButton[\s\S]*codexCancelLoginButton/);
  assert.match(details, /<button id="codexOpenLoginUrlButton"[\s\S]*data-i18n="settings\.codex\.openLoginUrl">/);
  assert.match(details, /<button id="codexCopyLoginUrlButton"[\s\S]*data-i18n="settings\.codex\.copyLoginUrl">/);
  assert.match(details, /<div id="codexLoginStatus" class="settings-note hidden" role="status" aria-live="polite"><\/div>/);
  assert.match(details, /<details id="codexLoginDetails" class="codex-login-details hidden">/);
});

test('Codex login IPC owns cancellation per flow and sends an allowlisted URL', () => {
  const main = readAccountOwnersAndMain();
  const preload = read(path.join(electronDir, 'preload.js'));
  const addHandler = main.slice(
    main.indexOf('async function login('),
    main.indexOf('function cancelLogin(')
  );
  const cancelHandler = main.slice(
    main.indexOf('function cancelLogin('),
    main.indexOf('async function switchSystemAccount(')
  );

  assert.match(main, /let codexLoginController = null;/);
  assert.match(main, /let codexLoginFlowId = '';/);
  assert.match(main, /let codexLoginCanCancel = false;/);
  assert.ok(
    addHandler.indexOf("const flowId = String(request?.flowId || '').trim();")
      < addHandler.indexOf('if (codexLoginController)'),
    'the request flow id should be captured before rejecting a duplicate request'
  );
  assert.match(addHandler, /if \(codexLoginController\) return \{ ok: false, error: '[^']+', flowId \};/);
  assert.match(addHandler, /const controller = new AbortController\(\);/);
  assert.match(addHandler, /codexLoginController = controller;/);
  assert.match(addHandler, /codexLoginFlowId = flowId;/);
  assert.match(addHandler, /signal: controller\.signal/);
  assert.match(addHandler, /onCommit: \(\) => \{[\s\S]*codexLoginCanCancel = false;/);
  assert.match(addHandler, /codexLoginUrlFromOutput\(streamed\)/);
  assert.match(addHandler, /onStatus\(\{[\s\S]*flowId/);
  assert.match(cancelHandler, /controller\?\.abort\(\);/);
  assert.match(cancelHandler, /if \(!codexLoginCanCancel\) return \{ ok: false, cancelled: false, tooLate: true \};/);
  assert.doesNotMatch(cancelHandler, /codexLoginController = null/);
  assert.match(preload, /addAccount: \(options = \{\}\) => ipcRenderer\.invoke\('codex:addAccount', options\)/);
  assert.match(preload, /cancelLogin: \(options = \{\}\) => ipcRenderer\.invoke\('codex:cancelLogin', options\)/);
  assert.match(preload, /ipcRenderer\.on\('codex:loginStatus', handler\)/);
});

test('Codex account persistence remains cancellable until settings commit', () => {
  const main = readAccountOwnersAndMain();
  const addAccount = main.slice(
    main.indexOf('async function addCodexManagedAccount'),
    main.indexOf('async function removeCodexManagedAccount')
  );
  const abortChecks = addAccount.match(/options\.signal\?\.aborted/g) || [];

  assert.ok(abortChecks.length >= 3, 'expected cancellation checks across post-login persistence');
  assert.match(addAccount, /backupHomePath/);
  assert.match(addAccount, /rollbackCodexManagedHome/);
  assert.match(addAccount, /options\.onCommit\?\.\(\);/);
  assert.match(addAccount, /commitCodexManagedAccount\([\s\S]*\{ restart: false \}\)/);
  assert.match(addAccount, /await removeManagedHomeIfSafe\(backupHomePath\);[\s\S]*accountCommitted = true;/);
  assert.match(addAccount, /catch \(error\) \{[\s\S]*setCodexManagedAccounts\(previousAccounts\);[\s\S]*rollbackCodexManagedHome/);
  assert.match(addAccount, /accountCommitted = true;[\s\S]*if \(!accountCommitted\) await removeManagedHomeIfSafe\(tempHome\)/);
  assert.ok(
    addAccount.lastIndexOf('options.signal?.aborted') < addAccount.indexOf('commitCodexManagedAccount'),
    'the final cancellation check should happen before committing settings'
  );
});

test('Codex managed home paths reject traversal outside the managed root', () => {
  const main = readAccountOwnersAndMain();
  const helper = main.slice(
    main.indexOf('function codexManagedHomePath'),
    main.indexOf('function findExistingCodexAccount')
  );
  const addAccount = main.slice(
    main.indexOf('async function addCodexManagedAccount'),
    main.indexOf('async function removeCodexManagedAccount')
  );

  assert.match(helper, /path\.resolve\(resolvedRoot, String\(accountId \|\| ''\)\)/);
  assert.match(helper, /resolvedHome === resolvedRoot/);
  assert.match(helper, /resolvedHome\.startsWith\(`\$\{resolvedRoot\}\$\{path\.sep\}`\)/);
  assert.match(addAccount, /const homePath = codexManagedHomePath\(codexAccountId\(identity, existing\)\);/);
  assert.match(addAccount, /if \(!homePath\) return \{ ok: false, error:/);
});

test('Codex managed login stores workspace metadata without rewriting CLI auth before account commit', () => {
  const main = readAccountOwnersAndMain();
  const preload = read(path.join(electronDir, 'preload.js'));
  const html = read(path.join(rendererDir, 'index.html'));
  const app = read(path.join(rendererDir, 'limits/providerOwners/codex.js'));
  const resolver = main.slice(
    main.indexOf('async function resolveCodexWorkspaceAfterLogin'),
    main.indexOf('async function addCodexManagedAccount')
  );
  const addAccount = main.slice(
    main.indexOf('async function addCodexManagedAccount'),
    main.indexOf('async function removeCodexManagedAccount')
  );

  assert.match(resolver, /listWorkspaces\(auth/);
  assert.match(resolver, /options\.selectWorkspace/);
  assert.match(resolver, /workspaceAccountId = normalizeWorkspaceId\(selected\.id\)/);
  assert.match(resolver, /accountKey: codexAccountKey\(initialIdentity\.email, workspaceAccountId\)/);
  assert.doesNotMatch(resolver, /workspaceIsFedramp|workspaceFedrampChecked/);
  assert.doesNotMatch(resolver, /writeCodexAuthFile/);
  const workspaceIndex = addAccount.indexOf('resolveCodexWorkspaceAfterLogin');
  const matchingIndex = addAccount.indexOf('findExistingCodexAccount');
  assert.ok(
    workspaceIndex !== -1 && matchingIndex !== -1 && workspaceIndex < matchingIndex,
    'workspace identity must be resolved before account matching'
  );
  assert.match(main, /ipcMain\.handle\('codex:selectWorkspace'/);
  assert.match(preload, /selectWorkspace: \(options = \{\}\) => ipcRenderer\.invoke\('codex:selectWorkspace', options\)/);
  assert.match(html, /id="codexWorkspaceSelection"/);
  assert.match(html, /id="codexWorkspaceSelect"/);
  assert.match(app, /status\.phase === 'workspaceSelection'/);
  assert.match(app, /window\.tokenMonitor\.codex\.selectWorkspace\(\{ flowId, workspaceId \}\)/);
});

test('Codex startup hydrates missing managed workspace labels without blocking startup', () => {
  const main = readAccountOwnersAndMain();
  const hydration = main.slice(
    main.indexOf('function hydrateCodexManagedWorkspaceLabels'),
    main.indexOf('function codexAccountsForRenderer')
  );
  const ready = main.slice(
    main.indexOf('app.whenReady().then'),
    main.indexOf("ipcMain.handle('settings:get'")
  );

  assert.match(hydration, /!isEnabled\(\)/);
  assert.match(main, /isEnabled: \(\) => settings\?\.limitsEnabled !== false/);
  assert.match(hydration, /account\.enabled !== false/);
  assert.match(hydration, /!account\.workspaceLabel/);
  assert.match(hydration, /!account\.workspaceKind/);
  assert.doesNotMatch(hydration, /workspaceLabel === 'Personal'|legacyPersonalLabel/);
  assert.match(hydration, /CODEX_WORKSPACE_LABEL_HYDRATION_CONCURRENCY/);
  assert.match(hydration, /mapWithConcurrency/);
  assert.match(hydration, /listWorkspaces\(auth, electronProviderDeps\(\{ env: env \}\)\)/);
  assert.match(hydration, /workspaceAccountId !== resolved\.workspaceAccountId/);
  assert.match(hydration, /account\.enabled === false/);
  assert.match(hydration, /workspaceLabel: resolved\.label/);
  assert.match(hydration, /workspaceKind: resolved\.workspaceKind/);
  assert.doesNotMatch(hydration, /workspaceIsFedramp|workspaceFedrampChecked/);
  assert.match(hydration, /queueLimitInvalidation\(\{ provider: 'codex' \}, 'workspace-label-hydrated'\)/);
  assert.match(ready, /void hydrateCodexManagedWorkspaceLabels\(\);/);
});

test('Codex login renderer ignores stale flows and exposes explicit URL actions', () => {
  const app = read(path.join(rendererDir, 'limits/providerOwners/codex.js'));
  const setup = app.slice(
    app.indexOf('async function startCodexLogin()'),
    app.length
  );

  assert.match(setup, /const flowId = nextCodexSignInFlowId\(\);/);
  assert.match(setup, /window\.tokenMonitor\.codex\.addAccount\(\{ flowId \}\)/);
  assert.match(setup, /window\.tokenMonitor\.codex\.cancelLogin\(\{ flowId \}\)/);
  assert.match(setup, /const result = await window\.tokenMonitor\.codex\.cancelLogin\(\{ flowId \}\);[\s\S]*if \(!result\?\.cancelled \|\| !isCurrentCodexSignInFlow\(flowId\)\) return;[\s\S]*state\.codexSignInFlowId = '';/);
  assert.match(setup, /isCurrentCodexSignInFlow\(status\.flowId\)/);
  assert.match(setup, /window\.tokenMonitor\.openExternal\(state\.codexLoginUrl\)/);
  assert.match(setup, /copyToClipboard\(state\.codexLoginUrl, codexCopyUrlButton\)/);
});

test('Codex login owner settles waiting state immediately without blocking on refreshStats', async () => {
  const { create } = require(path.join(rendererDir, 'limits/providerOwners/codex.js'));
  const accountShellApi = require(path.join(rendererDir, 'limits/accountShell.js'));

  const makeEl = (id) => {
    const classes = new Set();
    return {
      id,
      textContent: '',
      value: '',
      open: false,
      disabled: false,
      children: [],
      attributes: new Map(),
      listeners: new Map(),
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        toggle: (name, force) => {
          if (force === undefined) {
            if (classes.has(name)) classes.delete(name);
            else classes.add(name);
          } else if (force) {
            classes.add(name);
          } else {
            classes.delete(name);
          }
        },
        contains: (name) => classes.has(name)
      },
      setAttribute(name, value) { this.attributes.set(name, String(value)); },
      getAttribute(name) { return this.attributes.get(name) ?? null; },
      replaceChildren(...items) { this.children = items; },
      addEventListener(type, fn) { this.listeners.set(type, fn); }
    };
  };

  const ids = [
    'codexSettingsToggle',
    'codexAddAccountButton',
    'codexCancelLoginButton',
    'codexOpenLoginUrlButton',
    'codexCopyLoginUrlButton',
    'codexLoginStatus',
    'codexWorkspaceSelection',
    'codexWorkspaceSelect',
    'codexConfirmWorkspaceButton',
    'codexLoginUrlActions',
    'codexLoginDetails',
    'codexLoginOutput',
    'codexAccountStatus',
    'codexAccountList',
    'codexAccountErrorMessage',
    'codexAccountSwitchError'
  ];
  const elements = new Map(ids.map((id) => [id, makeEl(id)]));
  const document = {
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => makeEl(tag)
  };

  let onLoginStatusHandler = null;
  let updatedAccounts = null;
  let refreshStatsCalled = 0;
  const savedAccount = {
    id: 'codex-123456789abc',
    email: 'user@example.com',
    accountKey: 'sha256:abc',
    workspaceKind: 'personal',
    enabled: true
  };
  const settings = { codexManagedAccounts: [] };

  const windowStub = {
    TokenMonitorLegacyAccountList: {
      create: () => ({
        update: (accounts) => { updatedAccounts = accounts; },
        refreshReadings: () => {}
      })
    },
    tokenMonitor: {
      codex: {
        addAccount: async ({ flowId }) => {
          onLoginStatusHandler?.({
            flowId,
            phase: 'output',
            text: 'Opening browser...',
            loginUrl: 'https://auth.openai.com/oauth/authorize?client_id=test'
          });
          return { ok: true, flowId, account: savedAccount, accounts: [savedAccount] };
        },
        accounts: async () => [savedAccount],
        cancelLogin: async () => ({ ok: true, cancelled: true }),
        selectWorkspace: async () => ({ ok: true }),
        onLoginStatus: (cb) => { onLoginStatusHandler = cb; }
      },
      openExternal: async () => ({ ok: true })
    }
  };

  const owner = create({
    document,
    window: windowStub,
    providerLabel: 'Codex',
    initial: {
      codexSignInBusy: false,
      codexLoginStatus: '',
      codexWorkspaceChoices: [],
      codexWorkspaceId: '',
      codexLoginUrl: '',
      codexLoginOutput: '',
      codexAccountError: '',
      codexSignInFlowId: '',
      codexAccountExpanded: false
    },
    getSettings: () => settings,
    getAccountContext: () => ({ settings }),
    accountControl: { stateSignature: () => ['', '', ''], switchTo: () => {} },
    getActiveAccount: () => null,
    preserveScroll: (fn) => fn(),
    localProviderStatuses: () => [],
    setAccountGroupExpanded: () => {},
    accountShellApi,
    t: (key) => key,
    isSettingsSurfaceVisible: () => true,
    renderSettingsSummaries: () => {},
    accountIdentityApi: { maskEmailAddress: (v) => v, codexAccountMatchesProvider: () => false },
    // Intentionally never resolves to prove login completion does not hang on stats refresh.
    refreshStats: () => {
      refreshStatsCalled += 1;
      return new Promise(() => {});
    },
    copyToClipboard: () => {}
  });

  owner.setup();
  const outcome = await Promise.race([
    owner.startCodexLogin().then(() => 'settled'),
    new Promise((resolve) => setTimeout(() => resolve('timedOut'), 100))
  ]);
  assert.equal(outcome, 'settled', 'startCodexLogin should settle without waiting for refreshStats');

  assert.equal(owner.state.codexSignInBusy, false);
  assert.equal(owner.state.codexLoginStatus, '');
  assert.equal(owner.state.codexLoginUrl, '');
  assert.equal(elements.get('codexLoginStatus').classList.contains('hidden'), true);
  assert.equal(elements.get('codexLoginUrlActions').classList.contains('hidden'), true);
  assert.equal(settings.codexManagedAccounts.length, 1);
  assert.equal(settings.codexManagedAccounts[0].id, savedAccount.id);
  assert.equal(updatedAccounts?.length, 1);
  assert.equal(refreshStatsCalled, 1);
});

test('Codex addCodexManagedAccount pushes settings and returns committed accounts list', () => {
  const service = read(path.join(electronDir, 'providers/codex/accountService.js'));
  const addAccount = service.slice(
    service.indexOf('async function addCodexManagedAccount'),
    service.indexOf('async function removeCodexManagedAccount')
  );

  assert.match(addAccount, /accountCommitted = true;[\s\S]*pushSettingsToRenderer\?\.\(\);[\s\S]*queueLimitInvalidation/);
  assert.match(addAccount, /return \{ ok: true, account, accounts: codexAccountsForRenderer\(\) \};/);
});
