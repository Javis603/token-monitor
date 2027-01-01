// @ts-check
'use strict';
(function expose(root, factory) {
 if (typeof module === 'object' && module.exports) module.exports = { create: factory };
 if (root) /** @type {Window & {TokenMonitorCursorAccountOwner?: {create: typeof factory}}} */ (root).TokenMonitorCursorAccountOwner = { create: factory };
})(typeof window !== 'undefined' ? window : null, /**
 * @typedef {ReturnType<typeof import('../../../providers/cursor/accountService').createCursorAccountService>} CursorService
 * @typedef {Awaited<ReturnType<CursorService['status']>>} CursorStatus
 * @typedef {CursorStatus['accounts'][number]} Account
 * @param {{document: Document, window: {tokenMonitor: {cursor: Pick<CursorService, 'status' | 'isKeychainEnabled' | 'setKeychainEnabled' | 'loginManual' | 'loginBrowser' | 'cancelBrowserLogin' | 'logout' | 'setAccountEnabled'> & {onAccounts: (callback: () => void) => void}, openExternal: (url: string) => void},
 * TokenMonitorLegacyAccountList: typeof import('../legacyAccountList')},
 * initial: {cursorAccount: {status: CursorStatus | null, busy: boolean, error: string}, cursorAccountExpanded: boolean},
 * getSettings: () => object, getAccountContext: () => object,
 * preserveScroll: Function, localProviderStatuses: Function, [capability: string]: any}} host
 * Named host callbacks compose provider state with shared settings publication.
 * The owner retains login/cancellation and editor generations across repaints.
 */ function create(host) {
 /** @type {ReturnType<typeof window.TokenMonitorLegacyAccountList.create> | undefined} */
 let accountList;
 let statusRevision = 0;
 let keychainBusy = false;
 let initialKeychainEnabled = false;
 /** @type {boolean | undefined} Unknown until an account status settles. */
 let loginUsable;
 let trackToggleRevision = 0;
 let browserLoginBusy = false;
 // Host exposes named capabilities, never the application state object.
 const { document, window, setAccountGroupExpanded, isSettingsSurfaceVisible, accountShellApi, t, accountShellErrors, setCursorStatusText, setSettingsSectionExpanded, renderSettingsSummaries, refreshStats, setAccountShellError, accountProfileSaves } = host;
 const state = {cursorAccount: host.initial.cursorAccount, cursorAccountExpanded: host.initial.cursorAccountExpanded};
 Object.defineProperty(state, 'settings', { get: host.getSettings });
/** @param {boolean} expanded */
function setCursorAccountExpanded(expanded) {
  setAccountGroupExpanded('cursor', expanded, 'cursorAccountExpanded');
}

function renderCursorStatus() {
  if (!isSettingsSurfaceVisible()) return;
  const statusEl = document.getElementById('cursorAccountStatus');
  const listEl = document.getElementById('cursorAccountList');
  const errorEl = document.getElementById('cursorErrorMessage');
  if (!statusEl || !listEl || !errorEl) return;

  accountShellApi.render({
    error: errorEl,
    errorText: state.cursorAccount.error
      ? t('settings.cursor.statusCheckFailed', { message: state.cursorAccount.error })
      : accountShellErrors.cursor || ''
  });

  const status = state.cursorAccount.status;
  const encrypted = status?.discoveryNotice === 'encrypted-storage';
  const enabled = status?.keychainEnabled ?? initialKeychainEnabled;
  const showKeychain = enabled || Boolean(status?.keychainAvailable && encrypted);
  const hideDesktopFallback = encrypted || showKeychain;
  document.getElementById('cursorCookieMissing')?.classList.toggle('hidden', hideDesktopFallback);
  document.getElementById('cursorDiscoveryNotice')?.classList.toggle('hidden', !encrypted || status.keychainAvailable);
  const input = /** @type {HTMLInputElement | null} */ (document.getElementById('cursorKeychainInput'));
  document.getElementById('cursorKeychainRow')?.classList.toggle('hidden', !showKeychain);
  if (input) {
    if (!keychainBusy) input.checked = enabled;
    // Discovery may itself be waiting for Keychain. Keep revocation reachable.
    input.disabled = keychainBusy || (state.cursorAccount.busy && !input.checked);
  }
  const accounts = Array.isArray(status?.accounts) ? status.accounts : [];
  if (!accountList) accountList = window.TokenMonitorLegacyAccountList.create({
      sourceLabel: /** @param {{sourceName: string}} account */ account => account.sourceName,
      editor: { allowBusyCancel: true, submit: 'cursorManualSubmit', nodes: ['cursorManualDetails'], visibility: 'cursorManualDetails', cancel: () => {
        if (browserLoginBusy) void window.tokenMonitor.cursor.cancelBrowserLogin();
        setCursorManualExpanded(false);
      } },
    document, provider: 'cursor', label: host.providerLabel || 'Cursor',
    add: () => setCursorManualExpanded(document.getElementById('cursorManualDetails')?.classList.contains('hidden')), container: listEl, t, bridge: window.tokenMonitor,
    getContext: host.getAccountContext, preserveScroll: host.preserveScroll,
    enabled: /** @param {Account} account @param {boolean} value */ (account, value) => window.tokenMonitor.cursor.setAccountEnabled(account.id, value),
    remove: /** @param {Account} account */ account => window.tokenMonitor.cursor.logout(account.id),
    changed: /** @param {{status?: CursorStatus}} result */ result => { if (result.status) { statusRevision++; state.cursorAccount = { status: result.status, error: "", busy: false }; } }, refresh: refreshCursorStatus, busy: () => state.cursorAccount.busy || browserLoginBusy,
    readings: () => host.localProviderStatuses('cursor'),
    // A failed or pending status check says so in place of the count.
    status: { element: () => document.getElementById('cursorAccountStatus'), empty: () => t('settings.cursor.notLoggedIn'),
      active: () => !state.cursorAccount.error && Boolean(state.cursorAccount.status) }
  });
  accountList.update(accounts.map(account => ({ ...account, sourceId: account.source === 'web' ? 'manual' : account.source, sourceName: t(`settings.limits.sources.${account.source}`), canPause: true, removable: account.removable === true })), host.localProviderStatuses('cursor'));

  if (state.cursorAccount.error) {
    setCursorStatusText(statusEl, t('settings.common.error'));
    setCursorCheckboxesEnabled(Boolean(state.cursorAccount.status?.accounts?.length));
    setSettingsSectionExpanded('limits', true);
    setCursorAccountExpanded(true);
    renderSettingsSummaries();
    return;
  }

  if (!status) {
    setCursorStatusText(statusEl, t('settings.common.checking'));
    renderSettingsSummaries();
    return;
  }

  setCursorCheckboxesEnabled(accounts.some((account) => !account.expired && !account.error));
  renderSettingsSummaries();
}

async function refreshCursorStatus({ force = false, discover = false } = {}) {
  const revision = ++statusRevision;
  setAccountShellError('cursor', '');
  state.cursorAccount = { ...state.cursorAccount, error: '', busy: true };
  renderCursorStatus();
  try {
    // The first discovery can wait on a Keychain prompt before any account
    // status exists. Show the local opt-out before starting that request.
    if (discover && !state.cursorAccount.status) {
      const enabled = await window.tokenMonitor.cursor.isKeychainEnabled();
      if (revision !== statusRevision) return;
      initialKeychainEnabled = enabled;
      renderCursorStatus();
    }
    const status = await window.tokenMonitor.cursor.status({ force, discover });
    if (revision !== statusRevision) return;
    state.cursorAccount = { status, error: '', busy: false };
  } catch (err) {
    if (revision !== statusRevision) return;
    state.cursorAccount = { ...state.cursorAccount, error: err instanceof Error ? err.message : String(err), busy: false };
  }
  renderCursorStatus();
}

/** @param {boolean} enabled */
function setCursorCheckboxesEnabled(enabled) {
  loginUsable = enabled;
  const row = document.querySelector('#clientDisplayList .tool-preference-row[data-client="cursor"]');
  const input = /** @type {HTMLInputElement | null | undefined} */ (row?.querySelector('input[data-preference="track"]'));
  // Login is only needed to turn tracking on. Keep opting out reachable.
  const locked = !enabled && !input?.checked;
  row?.classList.toggle('disabled', locked);
  if (input) {
    input.disabled = locked;
    input.setAttribute('aria-description', locked ? t('settings.cursor.loginRequired') : '');
  }
}
function refreshTrackLock() {
  if (loginUsable !== undefined) setCursorCheckboxesEnabled(loginUsable);
}
/**
 * The row is repainted only once the save settles, so the lock follows the
 * switch here, and a rejected save puts the switch back.
 * @param {HTMLInputElement} input
 * @param {() => Promise<unknown>} save
 */
async function onTrackToggle(input, save) {
  const revision = ++trackToggleRevision;
  const saved = save();
  refreshTrackLock();
  try {
    await saved;
  } catch (error) {
    // A newer toggle owns the switch; otherwise show what is actually saved.
    if (revision === trackToggleRevision) {
      const { clients } = /** @type {{ clients?: string }} */ (host.getSettings());
      input.checked = String(clients || '').split(',').includes('cursor');
      refreshTrackLock();
    }
    throw error;
  }
}
/** @param {boolean | undefined} expanded */
function setCursorManualExpanded(expanded) {
  const next = Boolean(expanded);
  document.getElementById('cursorAddAccountButton')?.setAttribute('aria-expanded', String(next));
  document.getElementById('cursorManualDetails')?.classList.toggle('hidden', !next);
  document.getElementById('cursorManualPanel')?.classList.toggle('expanded', next);
}
/** @param {boolean} open */
function setCursorCookieOpen(open) {
  document.getElementById('cursorCookieDetails')?.classList.toggle('hidden', !open);
  document.getElementById('cursorManualSubmit')?.classList.toggle('hidden', !open);
  const toggle = document.getElementById('cursorCookieToggle');
  toggle?.classList.toggle('hidden', open);
  toggle?.setAttribute('aria-expanded', String(open));
}
/** @param {boolean} busy */
function setBrowserLoginBusy(busy) {
  browserLoginBusy = busy;
  document.getElementById('cursorBrowserLoginStatus')?.classList.toggle('hidden', !busy);
  for (const id of ['cursorBrowserLoginButton', 'cursorCookieToggle']) {
    const button = /** @type {HTMLButtonElement | null} */ (document.getElementById(id));
    if (button) button.disabled = busy;
  }
  // Account rows stay locked until the sign-in settles.
  renderCursorStatus();
}
async function startBrowserLogin() {
  if (browserLoginBusy) return;
  setAccountShellError('cursor', '');
  setCursorCookieOpen(false);
  setBrowserLoginBusy(true);
  /** @type {Awaited<ReturnType<CursorService['loginBrowser']>>} */
  let result;
  try { result = await window.tokenMonitor.cursor.loginBrowser(); }
  catch { result = { ok: false, errorCode: 'LOGIN_FAILED' }; }
  finally { setBrowserLoginBusy(false); }
  if (!('status' in result)) {
    if (result.errorCode !== 'CANCELLED') setAccountShellError('cursor', t(result.errorCode === 'TIMEOUT' ? 'settings.cursor.browserLoginTimeout' : 'settings.cursor.browserLoginFailed'));
    return;
  }
  statusRevision++;
  state.cursorAccount = { status: result.status, error: '', busy: false };
  renderCursorStatus();
  setCursorManualExpanded(false);
  await refreshStats({ force: true });
}
function start() {
  window.tokenMonitor.cursor.onAccounts(() => {
    if (!keychainBusy) void refreshCursorStatus({ force: true });
  });
  // Discovery also lets the main process pick up the desktop login for Limits.
  void refreshCursorStatus({ discover: true });
}
function setup() {
  const keychain = /** @type {HTMLInputElement | null} */ (document.getElementById('cursorKeychainInput'));
  keychain?.addEventListener('change', async () => {
    const enabled = keychain.checked;
    keychainBusy = true;
    setAccountShellError('cursor', '');
    renderCursorStatus();
    let ok = false;
    try {
      ok = (await window.tokenMonitor.cursor.setKeychainEnabled(enabled)).ok;
      if (ok) initialKeychainEnabled = enabled;
    }
    catch { /* Show the localized error below. */ }
    try {
      await refreshCursorStatus({ force: true });
      if (!ok) setAccountShellError('cursor', t('settings.cursor.keychainFailed'));
    } finally {
      keychainBusy = false;
      renderCursorStatus();
    }
  });
  document.getElementById('cursorSettingsToggle')?.addEventListener('click', () => {
    const expanding = !state.cursorAccountExpanded;
    setCursorAccountExpanded(expanding);
    if (expanding && !state.cursorAccount.busy && !keychainBusy) void refreshCursorStatus({ discover: true });
  });
  setCursorAccountExpanded(false);

  const cursorAddAccountButton = document.getElementById('cursorAddAccountButton');
  cursorAddAccountButton?.classList.toggle('hidden', true);
  const cursorManualDetails = document.getElementById('cursorManualDetails');

  cursorAddAccountButton?.addEventListener('click', () => {
    setCursorManualExpanded(cursorManualDetails?.classList.contains('hidden'));
  });
  setCursorManualExpanded(false);

  document.getElementById('cursorBrowserLoginButton')?.addEventListener('click', startBrowserLogin);
  document.getElementById('cursorCookieToggle')?.addEventListener('click', () => {
    setCursorCookieOpen(true);
    document.getElementById('cursorManualInput')?.focus();
  });

  document.getElementById('cursorLoginButton')?.addEventListener('click', () => {
    window.tokenMonitor.openExternal('https://cursor.com');
  });

  const cursorManualSubmit = document.getElementById('cursorManualSubmit');
  cursorManualSubmit?.addEventListener('click', () => accountProfileSaves.run('cursor', cursorManualSubmit, async () => {
    const input = /** @type {HTMLTextAreaElement} */ (document.getElementById('cursorManualInput'));
    setAccountShellError('cursor', '');
    const draft = input.value;
    const result = await window.tokenMonitor.cursor.loginManual(draft);
    if (!result.ok) {
      setAccountShellError('cursor', t('settings.cursor.loginFailed', { message: result.error }));
      return;
    }
    const unchanged = input.value === draft;
    if (unchanged) input.value = '';
    setAccountShellError('cursor', '');
    statusRevision++;
    state.cursorAccount = { status: result.status, error: '', busy: false };
    renderCursorStatus();
    if (unchanged) setCursorManualExpanded(false);
    await refreshStats({ force: true });
  }));
}
 return { state, setCursorAccountExpanded, renderCursorStatus, refreshReadings: () => accountList?.refreshReadings(), refreshCursorStatus, setCursorCheckboxesEnabled, onTrackToggle, start, setup };
});
