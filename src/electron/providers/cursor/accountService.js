// @ts-check
'use strict';

const { createCursorKeychain } = require('./keychain');
const cursorAuth = require('../../../shared/providers/cursor/auth');
const { normalizeCursorDisabledAccountIds, normalizeCursorAccountIds } = require('../../runtimeConfig');
const cursorProbe = require('../../../shared/providers/cursor/probe');
const cursorBrowserSession = require('./browserSession');
const { hashKey } = require('../../../shared/hashKey');
const { isCursorDetectedAccountCurrent } = require('../../../shared/providers/cursor/account');

// Checking is a local file read; only a session that is due makes a request.
const RENEWAL_CHECK_MS = 10 * 60_000;

/**
 * Owns cursor account workflows and process-local state.
 * @param {{getCursorDisabledAccountIds: () => string[], getCursorManualAccountIds: () => string[],
 * setCursorDisabledAccountIds: (ids: string[]) => void, setCursorManualAccountIds: (ids: string[]) => void,
 * saveSettings: (opts: {throwOnError: boolean}) => void, reconfigureLimits: () => void,
 * queueLimitInvalidation: Function, refreshUsage: () => void, fetch?: typeof globalThis.fetch,
 * keychain?: ReturnType<typeof createCursorKeychain>, auth?: typeof cursorAuth, probe?: typeof cursorProbe,
 * openExternal?: (url: string) => Promise<unknown> | unknown, browserSession?: typeof cursorBrowserSession}} deps
 */
function createCursorAccountService(deps) {
  const { getCursorDisabledAccountIds, getCursorManualAccountIds, setCursorDisabledAccountIds, setCursorManualAccountIds, saveSettings, reconfigureLimits, queueLimitInvalidation, refreshUsage, fetch = globalThis.fetch, openExternal = () => { throw new Error('Browser unavailable'); }, auth = cursorAuth, probe = cursorProbe, browserSession = cursorBrowserSession } = deps;
  /** @type {{value: Awaited<ReturnType<typeof cursorStatusValue>> | null, at: number}} */
  let cursorStatusCache = { value: null, at: 0 };
  const keychain = deps.keychain ?? createCursorKeychain();
  const knownAccountMetadata = new Map();
  /** @type {AbortController | null} */
  let browserLogin = null;
  /** @type {NodeJS.Timeout | null} */
  let renewalTimer = null;
  let renewing = false;
  /** @type {Map<string, number>} */
  const renewalRetryAt = new Map();
  const CURSOR_STATUS_TTL_MS = 30 * 1000;
  const normalizeManualCookie = auth.normalizeCursorSessionToken;
  /** @param {{id: string, userId?: string | null}} account */
  function accountKeyFor(account, verifiedUserId = '') {
    const id = String(account.id || '').trim();
    const canonical = [verifiedUserId, account.userId, id].map(cursorAuth.canonicalCursorUserId).find(Boolean);
    return canonical ? hashKey('cursor', canonical) : hashKey('cursor-local', id || 'unknown');
  }
  function presentationAccounts() {
    const manual = new Set(normalizeCursorAccountIds(getCursorManualAccountIds()));
    const desktop = auth.readCursorDesktopSignIn();
    return auth.listAccounts().flatMap(account => {
      const cached = knownAccountMetadata.get(account.id);
      const previous = cached?.sessionToken === account.sessionToken ? cached?.metadata : null;
      if (!manual.has(account.id) && !isCursorDetectedAccountCurrent({
        desktop, userId: auth.canonicalCursorUserId(account.userId || account.id),
        unauthorized: previous?.expired === true
      })) return [];
      return [{ accountKey: previous?.accountKey || accountKeyFor(account) }];
    });
  }
  async function cursorStatusValue({ discover = false } = {}) {
    let accounts = auth.listAccounts();
    if (discover) {
      try {
        const result = await auth.runCursorDiscover();
        if (result?.reason === 'encrypted-storage') await refreshKeychain();
      } catch (_) { /* signed-out or unavailable Cursor app */ }
      accounts = auth.listAccounts();
    }
    const disabled = new Set(normalizeCursorDisabledAccountIds(getCursorDisabledAccountIds()));
    const manual = new Set(normalizeCursorAccountIds(getCursorManualAccountIds()));
    const desktop = auth.readCursorDesktopSignIn();
    const accountIds = new Set(accounts.map(account => account.id));
    for (const id of knownAccountMetadata.keys()) if (!accountIds.has(id)) knownAccountMetadata.delete(id);
    const listedAccounts = await Promise.all(accounts.map(async (account) => {
      // Only browser cookies carry a `web` session; every other manual token is
      // a renewable client sign-in.
      const claims = auth.cursorSessionClaims(account.sessionToken);
      const source = !manual.has(account.id) ? 'desktop' : claims && claims.type !== 'web' ? 'oauth' : 'web';
      const probeResult = await probe.probe(account.sessionToken, { fetch });
      const expired = !probeResult.ok && probeResult.error?.kind === 'unauthorized';
      // Desktop-detected accounts follow the desktop sign-in; manual ones stay
      // until removed. Hidden accounts keep their credentials and usage history.
      if (!manual.has(account.id) && !isCursorDetectedAccountCurrent({
        desktop,
        userId: auth.canonicalCursorUserId(account.userId || account.id),
        unauthorized: expired
      })) return null;
      // Match limits.js hashCursorAccountKey, including its local-only fallback.
      // Email and labels are presentation metadata, never identity evidence.
      const accountKey = accountKeyFor(account, probeResult.ok ? probeResult.user?.sub : '');
      const metadata = {
        id: account.id,
        accountKey,
        enabled: !disabled.has(account.id),
        removable: manual.has(account.id),
        source,
        email: probeResult.ok ? probeResult.user?.email || '' : '',
        label: account.label || '',
        membershipType: probeResult.ok ? probeResult.usage.membershipType || '' : '',
        expired,
        error: probeResult.ok ? '' : probeResult.error?.message || ''
      };
      knownAccountMetadata.set(account.id, { sessionToken: account.sessionToken, metadata });
      return metadata;
    }));
    const safeAccounts = listedAccounts.filter(account => account !== null);
    /** @type {'' | 'encrypted-storage'} */
    const discoveryNotice = desktop?.reason === 'encrypted-storage' ? 'encrypted-storage' : '';
    return {
      loggedIn: safeAccounts.length > 0,
      accounts: safeAccounts,
      discoveryNotice,
      keychainEnabled: keychain.enabled(),
      keychainAvailable: keychain.available,
      linkedCount: safeAccounts.filter((account) => account.enabled && !account.expired && !account.error).length
    };
  }

  async function refreshKeychain(explicit = false) {
    try {
      if (!await keychain.refresh(explicit)) return { ok: false };
      void queueLimitInvalidation({ provider: 'cursor' }, 'login', { clear: true });
      refreshUsage();
      return { ok: true };
    } catch {
      return { ok: false };
    } finally {
      cursorStatusCache = { value: null, at: 0 };
    }
  }

  /** @param {boolean} enabled */
  async function setKeychainEnabled(enabled) {
    if (!keychain.available || typeof enabled !== 'boolean') return { ok: false };
    if (enabled) return refreshKeychain(true);
    try {
      keychain.disable();
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  /**
   * @param {string} raw
   * @returns {Promise<{ok: false, error: string} | {ok: true, email: string, status: Awaited<ReturnType<typeof cursorStatusValue>>}>}
   */
  async function loginManual(raw) {
      const token = normalizeManualCookie(raw);
      if (!token) return { ok: false, error: 'Empty or malformed token' };
      try {
        return await saveSession(token);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

  /**
   * @param {string} token @param {AbortSignal} [signal]
   * @returns {Promise<{ok: false, error: string} | {ok: true, email: string, status: Awaited<ReturnType<typeof cursorStatusValue>>}>}
   */
  async function saveSession(token, signal) {
    const probeResult = await probe.probe(token, { fetch, signal });
    if (!probeResult.ok) return { ok: false, error: probeResult.error?.message || 'Cursor rejected the token' };
    const accountId = await auth.runCursorLogin(token, { signal });
    const disabled = normalizeCursorDisabledAccountIds(getCursorDisabledAccountIds())
      .filter((id) => id !== accountId);
    setCursorDisabledAccountIds(disabled);
    setCursorManualAccountIds(normalizeCursorAccountIds([
      ...getCursorManualAccountIds(),
      accountId
    ]));
    saveSettings({ throwOnError: true });
    reconfigureLimits();
    cursorStatusCache = { value: null, at: 0 };
    void queueLimitInvalidation({ provider: 'cursor' }, 'login', { clear: true });
    refreshUsage();
    return { ok: true, email: probeResult.user.email, status: await cursorStatusValue() };
  }

  /** Sign in on cursor.com in the user's browser. No cookie or Keychain is read. */
  async function loginBrowser() {
    if (browserLogin) return { ok: false, errorCode: 'IN_PROGRESS' };
    const controller = new AbortController();
    browserLogin = controller;
    const { signal } = controller;
    try {
      const token = normalizeManualCookie(await browserSession.runCursorBrowserLogin({ fetch, openExternal, signal }));
      const result = await saveSession(token, signal);
      if (result.ok) return result;
      return { ok: false, errorCode: signal.aborted ? 'CANCELLED' : 'LOGIN_FAILED' };
    } catch (err) {
      const code = signal.aborted ? 'CANCELLED' : /** @type {{code?: string}} */ (err)?.code;
      return { ok: false, errorCode: code && ['CANCELLED', 'TIMEOUT', 'BROWSER_UNAVAILABLE', 'NETWORK'].includes(code) ? code : 'LOGIN_FAILED' };
    } finally {
      if (browserLogin === controller) browserLogin = null;
    }
  }

  async function cancelBrowserLogin() {
    browserLogin?.abort();
    return { ok: true };
  }

  /**
   * Renew the sessions Token Monitor owns before they expire. The desktop app
   * renews its own token, including one shared with a saved account.
   */
  async function renewSessions(clock = Date.now) {
    const now = clock();
    const manual = new Set(normalizeCursorAccountIds(getCursorManualAccountIds()));
    const accounts = auth.listAccounts().filter(account => manual.has(account.id));
    const current = new Set(accounts.map(account => account.sessionToken));
    for (const token of renewalRetryAt.keys()) if (!current.has(token)) renewalRetryAt.delete(token);
    const due = accounts.filter(account => browserSession.isCursorSessionRenewalDue(account.sessionToken, now)
      && now >= (renewalRetryAt.get(account.sessionToken) ?? 0));
    if (!due.length) return;
    let desktopToken = '';
    try { desktopToken = normalizeManualCookie(auth.readCursorDesktopAccessToken()); } catch { /* No readable desktop login. */ }
    for (const { id, sessionToken } of due) {
      if (sessionToken === desktopToken) continue;
      const expiresAt = Number(auth.cursorSessionClaims(sessionToken)?.expiresAt);
      const result = await browserSession.renewCursorSession(sessionToken, { fetch });
      if (result.status !== 'renewed') {
        renewalRetryAt.set(sessionToken, result.status === 'ended' ? Infinity
          : now + Math.min(6 * 60 * 60_000, Math.max(RENEWAL_CHECK_MS, (expiresAt - now) / 4)));
        console.log(`[cursor] session renewal ${result.status}`);
        continue;
      }
      if (!await auth.replaceCursorSession(id, sessionToken, result.accessToken)) continue;
      cursorStatusCache = { value: null, at: 0 };
      // The session may have expired while the request was running.
      if (expiresAt <= clock()) {
        void queueLimitInvalidation({ provider: 'cursor' }, 'login', { clear: true });
        refreshUsage();
      }
    }
  }

  function startSessionRenewal() {
    if (renewalTimer) return;
    const run = async () => {
      if (renewing) return;
      renewing = true;
      try { await renewSessions(); } catch { console.log('[cursor] session renewal failed'); } finally { renewing = false; }
    };
    renewalTimer = setInterval(run, RENEWAL_CHECK_MS);
    renewalTimer.unref();
    void run();
  }

  /** @param {string} accountId @param {boolean} enabled */
  async function setAccountEnabled(accountId, enabled) {
      try {
        const id = String(accountId || '').trim();
        if (!id || !auth.listAccounts().some((account) => account.id === id)) {
          return { ok: false, error: 'Cursor account not found' };
        }
        const disabled = new Set(normalizeCursorDisabledAccountIds(getCursorDisabledAccountIds()));
        if (enabled) disabled.delete(id);
        else disabled.add(id);
        setCursorDisabledAccountIds([...disabled]);
        saveSettings({ throwOnError: true });
        cursorStatusCache = { value: null, at: 0 };
        reconfigureLimits();
        void queueLimitInvalidation({ provider: 'cursor' }, 'account-toggle', { clear: true });
        return { ok: true, status: await cursorStatusValue() };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

  /** @param {string} accountId */
  async function logout(accountId) {
      try {
        const removeId = String(accountId || '').trim();
        const manual = new Set(normalizeCursorAccountIds(getCursorManualAccountIds()));
        if (!removeId || !manual.has(removeId)) {
          return { ok: false, error: 'Only manually added Cursor accounts can be removed' };
        }
        keychain.disable(removeId);
        await auth.runCursorLogout({ accountId: removeId });
        const disabled = normalizeCursorDisabledAccountIds(getCursorDisabledAccountIds())
          .filter((id) => id !== removeId);
        setCursorDisabledAccountIds(disabled);
        // Another account may have signed in while Tokscale removed this one.
        setCursorManualAccountIds(normalizeCursorAccountIds(getCursorManualAccountIds()).filter((id) => id !== removeId));
        saveSettings({ throwOnError: true });
        reconfigureLimits();
        cursorStatusCache = { value: null, at: 0 };
        void queueLimitInvalidation({ provider: 'cursor' }, 'logout', { clear: true });
        refreshUsage();
        return { ok: true, status: await cursorStatusValue() };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

  /** @param {{force?: boolean, discover?: boolean}} [options] */
  async function status(options = {}) {
      const now = Date.now();
      if (options?.force !== true && options?.discover !== true && cursorStatusCache.value && now - cursorStatusCache.at < CURSOR_STATUS_TTL_MS) {
        return { ...cursorStatusCache.value, keychainEnabled: keychain.enabled() };
      }
      const value = await cursorStatusValue({ discover: options?.discover === true });
      cursorStatusCache = { value, at: now };
      return value;
    }
  async function isKeychainEnabled() {
    return keychain.enabled();
  }

  return { cursorStatusValue, refreshKeychain, isKeychainEnabled, setKeychainEnabled, loginManual, loginBrowser, cancelBrowserLogin, renewSessions, startSessionRenewal, setAccountEnabled, logout, status, presentationAccounts };
}
module.exports = { createCursorAccountService };
