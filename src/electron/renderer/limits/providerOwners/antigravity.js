'use strict';
(function expose(root, factory) {
 if (typeof module === 'object' && module.exports) module.exports = { create: factory };
 if (root) root.TokenMonitorAntigravityAccountOwner = { create: factory };
})(typeof window !== 'undefined' ? window : null, /**
 * @param {{document: Document, window: Window & any, initial: object,
 * getSettings: () => object, getAccountContext: () => object,
 * preserveScroll: Function, localProviderStatuses: Function, [capability: string]: any}} host
 * Named host callbacks compose provider state with shared settings publication.
 * The owner retains login/cancellation and editor generations across repaints.
 */ function create(host) {
 let accountList;
 // Host exposes named capabilities, never the application state object.
 const { document, window, setAccountGroupExpanded, isSettingsSurfaceVisible, accountShellApi, t, renderSettingsSummaries, refreshStats } = host;
 const state = {antigravityAccountError: host.initial.antigravityAccountError, antigravitySignInBusy: host.initial.antigravitySignInBusy, antigravityAccountExpanded: host.initial.antigravityAccountExpanded};
 let cli = { accounts: [], activeId: null };
 let cliPending = '';
 let cliError = '';
 let cliStorageError = false;
 let cliSigningIn = false;
 let cliLoginUrl = '';
 let cliRequest = 0;
 Object.defineProperty(state, 'settings', { get: host.getSettings });
 const isCliOnly = () => (state.settings?.antigravityQuotaSource || 'cli') === 'cli';
function setAntigravityAccountExpanded(expanded) {
  setAccountGroupExpanded('antigravity', expanded, 'antigravityAccountExpanded');
  if (expanded && !cliPending && !cliSigningIn) void refreshCliAccounts();
}

async function refreshCliAccounts(savedOnly = false) {
  if (savedOnly && (cliPending || cliSigningIn || (isSettingsSurfaceVisible() && state.antigravityAccountExpanded))) return;
  const request = ++cliRequest;
  const result = await window.tokenMonitor.antigravity.cliAccounts?.(savedOnly).catch(() => null);
  if (request !== cliRequest) return;
  if (savedOnly && result?.ok && !result.accounts.length && !cli.accounts.length) return;
  cli = result?.ok ? result : { accounts: [], activeId: null };
  cliStorageError = result?.errorCode === 'credentialStorageUnavailable';
  renderAntigravityStatus();
  host.renderLimits?.();
}

function switchCli(id) {
  return cliAction(id, () => window.tokenMonitor.antigravity.switchCliAccount(id));
}

async function cliAction(pending, action) {
  if (cliPending || state.antigravitySignInBusy) return { ok: false };
  ++cliRequest;
  cliPending = pending;
  cliError = '';
  renderAntigravityStatus();
  try {
    const result = await action();
    if (result?.ok) {
      cliStorageError = false;
      cli = result;
      return { ok: true };
    }
    const errorKey = {
      cliNoLogin: 'settings.antigravity.cliNoLogin',
      cliSignedOut: 'settings.limits.status.signInAgain',
      cliStoreUnavailable: 'settings.antigravity.cliStoreUnavailable',
      cliLoginChanged: 'settings.antigravity.cliLoginChanged',
      credentialStorageUnavailable: 'settings.antigravity.credentialStorageUnavailable'
    }[result?.errorCode];
    cliError = t(errorKey || 'settings.slots.failed');
    await refreshCliAccounts();
    return { ok: false };
  } catch (_) {
    cliError = t('settings.slots.failed');
    return { ok: false };
  } finally {
    cliPending = '';
    renderAntigravityStatus();
    host.renderLimits?.();
  }
}

function renderAntigravityStatus() {
  if (!isSettingsSurfaceVisible()) return;
  const statusEl = document.getElementById('antigravityAccountStatus');
  const listEl = document.getElementById('antigravityAccountList');
  const errorEl = document.getElementById('antigravityAccountErrorMessage');
  const statusMessage = document.getElementById('antigravityLoginStatus');
  const addButton = document.getElementById('antigravityAddAccountButton');
  const cancelButton = document.getElementById('antigravityCancelLoginButton');
  if (!statusEl || !listEl || !errorEl || !addButton || !cancelButton) return;
  accountShellApi.render({ error: document.getElementById('antigravityCliAccountError'),
    errorText: cliError || (cliStorageError ? t('settings.antigravity.credentialStorageUnavailable') : '') });
  accountShellApi.render({
    error: errorEl,
    errorText: state.antigravityAccountError,
    progress: statusMessage,
    progressText: state.antigravitySignInBusy ? t('settings.antigravity.loginStatus') : ''
  });
  document.getElementById('antigravityLoginUrlActions')?.classList.toggle('hidden', !cliLoginUrl);
  addButton.classList.add('hidden');
  addButton.disabled = state.antigravitySignInBusy;
  addButton.textContent = t(state.antigravitySignInBusy
    ? 'settings.antigravity.waitingForGoogle'
    : 'settings.antigravity.addAccount');
  cancelButton.classList.toggle('hidden', !state.antigravitySignInBusy);

  if (!accountList) accountList = window.TokenMonitorLegacyAccountList.create({
      sourceLabel: account => t(['local-cli', 'saved-cli'].includes(account.source) ? 'settings.limits.sources.cli' : 'settings.limits.sources.oauth'),
      editor: { retryAvailable: () => Boolean(state.antigravityAccountError), isOpen: () => state.antigravitySignInBusy || Boolean(state.antigravityAccountError), allowBusyCancel: true, nodes: ['antigravityLoginStatus', 'antigravityLoginUrlActions', 'antigravityAccountErrorMessage', 'antigravityCancelLoginButton'], cancel: () => { if (state.antigravitySignInBusy) document.getElementById('antigravityCancelLoginButton')?.click(); else { state.antigravityAccountError = ''; renderAntigravityStatus(); } } },
    document, provider: 'antigravity', label: host.providerLabel || 'Antigravity', add: startAntigravityLogin, container: listEl, t, bridge: window.tokenMonitor,
    getContext: host.getAccountContext, preserveScroll: host.preserveScroll,
    enabled: (account, value) => account.source === 'saved-cli'
      ? cliAction('pause', () => window.tokenMonitor.antigravity.setCliAccountEnabled(account.id, value))
      : window.tokenMonitor.antigravity.setAccountEnabled(account.id, value),
    remove: account => account.source === 'saved-cli'
      ? cliAction('remove', () => window.tokenMonitor.antigravity.removeCliAccount(account.id))
      : window.tokenMonitor.antigravity.removeAccount(account.id),
    inlineAction: (account, name) => {
      const id = account.cliId || account.id;
      if (id === cli.activeId && (account.cliId || ['saved-cli', 'local-cli'].includes(account.source))) return { current: true, label: t('settings.codex.currentAccount') };
      if (!account.savedCli && !(account.source === 'saved-cli' && account.enabled)) return null;
      const pending = cliPending === id;
      const label = t(pending ? 'limits.account.switching' : 'limits.account.switchAccount');
      return { label, ariaLabel: `${label} · ${name}`, pending,
        run: () => switchCli(id) };
    },
    setTooltip: host.setDetailTooltip && ((element, entries) => host.setDetailTooltip(element, entries, { centered: true })),
    changed: result => { if (result.accounts) state.settings.antigravityManagedAccounts = result.accounts; }, refresh: renderAntigravityStatus, busy: () => Boolean(cliPending || state.antigravitySignInBusy),
    statusReading: (account, reading) => {
      return !['local-cli', 'saved-cli', 'remote'].includes(account.source) && isCliOnly()
        ? { status: 'disabled' } : reading;
    },
    status: { element: () => document.getElementById('antigravityAccountStatus'), empty: () => t('settings.antigravity.notConfigured') }
  });
  refreshReadings();
  renderSettingsSummaries();
}

function refreshReadings() {
  if (!accountList) return;
  const accounts = (state.settings?.antigravityManagedAccounts || []).map(account => ({ ...account, defaultSourceIconKind: 'oauth' }));
  const readings = state.settings?.antigravityQuotaSource === 'oauth' ? []
    : host.strictLocalProviderStatuses('antigravity').filter(row => row.source === 'cli' && row.accountKey);
  const reading = readings.find(row => !row.accountEmail || (cli.activeEmail
    ? row.accountEmail === cli.activeEmail : !cli.accounts.length));
  const readingAliases = reading && !reading.accountEmail ? [reading.accountKey] : [];
  const rows = cli.accounts.map(account => {
    // Pausing never hides the login the CLI is using.
    const active = account.id === cli.activeId;
    const enabled = active || account.enabled;
    return {
      ...account, sourceIconKind: 'cli', enabled, managedEnabled: account.enabled,
      hideStatus: enabled && !readings.some(row => row.accountKey === account.accountKey) && !(active && reading),
      accountKeyAliases: active ? readingAliases : []
    };
  });
  if ((cli.activeEmail || reading) && !rows.some(account => account.id === cli.activeId)) rows.push({
    id: cli.activeId || 'local-cli', source: 'local-cli', accountKey: cli.activeAccountKey || reading?.accountKey,
    accountKeyAliases: cli.activeAccountKey ? readingAliases : [],
    accountEmail: cli.activeEmail || reading?.accountEmail, accountName: t('settings.sync.panel.thisDevice'),
    sourceIconKind: 'cli', enabled: true, canPause: false, removable: false, hideStatus: !reading
  });
  for (const row of rows) {
    const index = accounts.findIndex(saved => saved.accountKey === row.accountKey);
    if (index < 0) {
      accounts.push(row);
      continue;
    }
    // In CLI mode, Remove never reaches the linked OAuth account behind a shared row.
    if (row.source === 'saved-cli' && isCliOnly()) {
      accounts[index] = row;
      continue;
    }
    const saved = accounts[index];
    const active = row.id === cli.activeId || row.source === 'local-cli';
    accounts[index] = {
      ...saved, cliId: row.id, savedCli: row.source === 'saved-cli' && row.enabled,
      ...(isCliOnly() && { removable: false }),
      ...(active && reading && { source: 'local-cli', enabled: true, managedEnabled: saved.enabled !== false,
        accountKeyAliases: row.accountKeyAliases, hideStatus: row.hideStatus })
    };
  }
  accountList.update(accounts, host.localProviderStatuses('antigravity'));
}
async function startAntigravityLogin() {
  if (cliPending || state.antigravitySignInBusy) return;
  const useCli = isCliOnly();
  cliSigningIn = useCli;
  if (useCli) {
    ++cliRequest;
    cliError = '';
  }
  state.antigravitySignInBusy = true;
  state.antigravityAccountError = '';
  renderAntigravityStatus();
  let result;
  try {
    result = useCli ? await window.tokenMonitor.antigravity.addCliAccount()
      : await window.tokenMonitor.antigravity.addAccount();
  } catch (error) {
    result = { ok: false, error: error.message };
  } finally {
    cliSigningIn = false;
    cliLoginUrl = '';
    state.antigravitySignInBusy = false;
    state.antigravityAccountError = '';
  }
  if (useCli && result?.ok) {
    cli = result;
    cliStorageError = false;
    host.renderLimits?.();
    refreshStats({ force: true }).catch(() => {});
  } else if (useCli) {
    // The copy can be saved even if renewing the live login failed or was cancelled.
    void refreshCliAccounts();
  }
  if (!result?.ok && result?.errorCode !== 'cancelled') {
    const errorKeys = {
      cliMissing: 'settings.antigravity.cliMissing',
      cliStoreUnavailable: 'settings.antigravity.cliStoreUnavailable',
      cliLoginChanged: 'settings.antigravity.cliLoginChanged',
      OAUTH_CLIENT_NOT_FOUND: 'settings.antigravity.oauthClientMissing',
      TIMEOUT: 'settings.antigravity.loginTimeout',
      STATE_MISMATCH: 'settings.antigravity.loginStateMismatch',
      credentialStorageUnavailable: 'settings.antigravity.credentialStorageUnavailable',
      loginInProgress: 'settings.antigravity.loginInProgress'
    };
    state.antigravityAccountError = errorKeys[result?.errorCode]
      ? t(errorKeys[result.errorCode])
      : result?.error || t('settings.antigravity.loginFailed');
  } else if (result?.ok && !useCli) {
    state.settings.antigravityManagedAccounts = result.accounts || [];
    // Match the Codex account flow: the account is connected as soon as its
    // credential is stored. Quota onboarding and refresh continue in the
    // background instead of leaving the login button visually busy.
    refreshStats({ force: true }).catch(() => {});
  }
  renderAntigravityStatus();

}
// Account data other views read. Runs at startup; setup binds Settings later.
function start() {
  if (!window.tokenMonitor.antigravity) return;
  window.tokenMonitor.antigravity.onAccounts((accounts) => {
    state.settings.antigravityManagedAccounts = accounts || [];
    renderAntigravityStatus();
  });
  window.tokenMonitor.antigravity.accounts().then((accounts) => {
    state.settings.antigravityManagedAccounts = accounts || [];
    renderAntigravityStatus();
  }).catch(() => {});
  document.defaultView?.addEventListener('focus', () => {
    if (host.limitsVisible?.()) void refreshCliAccounts(true);
    if (isSettingsSurfaceVisible() && state.antigravityAccountExpanded && !cliPending && !cliSigningIn) void refreshCliAccounts();
  });
  void refreshCliAccounts(true);
  // The tray, Edge Dock and Notch switch accounts too.
  window.tokenMonitor.antigravity.onCliAccounts?.(next => {
    ++cliRequest;
    cliStorageError = false;
    cli = next;
    renderAntigravityStatus();
    host.renderLimits?.();
  });
  window.tokenMonitor.antigravity.onCliLoginUrl?.(url => {
    if (!cliSigningIn) return;
    cliLoginUrl = url;
    renderAntigravityStatus();
  });
}
function setup() {
  const antigravityToggle = document.getElementById('antigravitySettingsToggle');
  if (antigravityToggle && window.tokenMonitor.antigravity) {
    antigravityToggle.addEventListener('click', () => {
      setAntigravityAccountExpanded(!state.antigravityAccountExpanded);
    });
    setAntigravityAccountExpanded(false);
    renderAntigravityStatus();
    document.getElementById('antigravityOpenLoginUrlButton').addEventListener('click', async () => {
      const url = cliLoginUrl;
      const result = await window.tokenMonitor.openExternal(url);
      // The address is unique to one sign-in and cleared when it ends.
      if (result?.ok || url !== cliLoginUrl) return;
      state.antigravityAccountError = t('settings.codex.openLoginUrlFailed');
      renderAntigravityStatus();
    });
    document.getElementById('antigravityCopyLoginUrlButton').addEventListener('click', event => {
      host.copyToClipboard(cliLoginUrl, event.currentTarget);
    });
    document.getElementById('antigravityCancelLoginButton').addEventListener('click', async () => {
      if (cliSigningIn) await window.tokenMonitor.antigravity.cancelCliLogin();
      else await window.tokenMonitor.antigravity.cancelLogin();
      // The add request owns busy until its cancellation and cleanup settle.
      renderAntigravityStatus();
    });
  }


}
 return { state, refreshCliAccounts, switchCli, get cli() { return cli; }, setAntigravityAccountExpanded, renderAntigravityStatus, refreshReadings, startAntigravityLogin, start, setup };
});
