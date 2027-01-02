'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { abortReason } = require('../../abortSignal');
const {
  createSubprocessTermination,
  terminationUnconfirmedError
} = require('../../subprocessTermination');
const { classifyClientSyncDetailCode } = require('../../clientHealth');
const { withCursorLifecycle } = require('./lifecycle');
const { writePrivateJsonAtomic } = require('../../credentialStore');
const { cursorDesktopStateCandidates } = require('./desktopState');

const MAX_SYNC_EXIT_CODE = 2 ** 31 - 1;
const MAX_TOKSCALE_STDERR_LENGTH = 64 * 1024;
const CURSOR_BACKGROUND_SYNC_TIMEOUT_MS = 150_000;
// Upstream explicit sync has a dynamic budget capped at 1800 seconds.
const CURSOR_EXPLICIT_SYNC_TIMEOUT_MS = 1_830_000;
const CURSOR_DESKTOP_TOKEN_KEY = 'cursorAuth/accessToken';
const CURSOR_SAFE_STORAGE_PREFIX = 'cursor-safe-storage:';

/** @param {unknown} value */
function isEncryptedCursorDesktopToken(value) {
  return typeof value === 'string' && value.trim().toLowerCase().startsWith(CURSOR_SAFE_STORAGE_PREFIX);
}

function annotateSyncError(error, failureStage, exitCode = null) {
  const target = error instanceof Error ? error : new Error(String(error || 'Cursor sync failed'));
  target.syncFailureStage = failureStage;
  target.syncDetailCode = classifyClientSyncDetailCode({ client: 'cursor', text: target.message });
  if (Number.isSafeInteger(exitCode) && exitCode >= 0 && exitCode <= MAX_SYNC_EXIT_CODE) {
    target.syncExitCode = exitCode;
  }
  return target;
}

function credentialsPath(home = os.homedir()) {
  return path.join(home, '.config', 'tokscale', 'cursor-credentials.json');
}

function readCursorDesktopAccessToken(options = {}) {
  const fsApi = options.fs || fs;
  const dbPath = cursorDesktopStateCandidates(options).find((candidate) => {
    try { return fsApi.statSync(candidate).isFile(); } catch (_) { return false; }
  });
  if (!dbPath) return null;

  let sqlite = options.sqlite;
  if (sqlite === undefined) {
    try { sqlite = require('node:sqlite'); } catch (_) { sqlite = null; }
  }
  if (typeof sqlite?.DatabaseSync !== 'function') {
    const error = new Error('Cursor desktop discovery requires node:sqlite');
    error.code = 'CURSOR_DESKTOP_DISCOVERY_UNAVAILABLE';
    throw error;
  }

  const database = new sqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = database.prepare('SELECT value FROM ItemTable WHERE key = ?').get(CURSOR_DESKTOP_TOKEN_KEY);
    const token = typeof row?.value === 'string' ? row.value.trim() : '';
    return token || null;
  } finally {
    database.close();
  }
}

function deriveAccountId(token) {
  if (typeof token === 'string') {
    if (token.includes('%3A%3A')) {
      const head = token.split('%3A%3A')[0].trim();
      if (head) return head;
    }
    if (token.includes('::')) {
      const head = token.split('::')[0].trim();
      if (head) return head;
    }
  }
  const digest = crypto.createHash('sha256').update(String(token)).digest('hex');
  return 'anon-' + digest.slice(0, 12);
}

function canonicalCursorUserId(value) {
  const match = String(value || '').match(/user_[A-Za-z0-9_]+/);
  return match?.[0] || '';
}

function extractUserId(token) {
  if (typeof token !== 'string') return null;
  if (token.includes('%3A%3A')) {
    const head = token.split('%3A%3A')[0].trim();
    const userId = canonicalCursorUserId(head);
    if (userId) return userId;
  }
  if (token.includes('::')) {
    const head = token.split('::')[0].trim();
    const userId = canonicalCursorUserId(head);
    if (userId) return userId;
  }
  return null;
}

function userIdFromAccessToken(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const sub = typeof payload?.sub === 'string' ? payload.sub : '';
    return canonicalCursorUserId(sub) || null;
  } catch (_) {
    return null;
  }
}

/**
 * Decoded, unverified claims of a stored session or bare access token.
 * Cursor puts the issue time in `time` as a string of seconds.
 * @param {unknown} token
 */
function cursorSessionClaims(token) {
  if (typeof token !== 'string') return null;
  const accessToken = token.split(/::|%3A%3A/i).pop() || '';
  const userId = userIdFromAccessToken(accessToken);
  if (!userId) return null;
  const payload = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString('utf8'));
  const toMs = (/** @type {unknown} */ seconds) => Number(seconds) > 0 ? Number(seconds) * 1000 : null;
  return {
    accessToken, userId, type: typeof payload.type === 'string' ? payload.type : '',
    issuedAt: toMs(payload.iat ?? payload.time), expiresAt: toMs(payload.exp)
  };
}

function normalizeCursorSessionToken(input) {
  let token = String(input || '').trim();
  if (!token || token.length > 16 * 1024) return '';
  if (token.toLowerCase().startsWith('cookie:')) token = token.slice(7).trim();
  const cookieMatch = token.match(/WorkosCursorSessionToken=([^;\s]+)/i);
  if (cookieMatch) token = cookieMatch[1];
  if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) {
    token = token.slice(1, -1).trim();
  }
  if (!token || /\s/.test(token)) return '';
  const separator = token.indexOf('::');
  if (separator > 0) {
    token = `${token.slice(0, separator)}%3A%3A${token.slice(separator + 2)}`;
  } else if (!token.includes('%3A%3A')) {
    const userId = userIdFromAccessToken(token);
    if (userId) token = `${userId}%3A%3A${token}`;
  }
  return token;
}

function readCredentialsStore({ home = os.homedir() } = {}) {
  const file = credentialsPath(home);
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (_) { return null; }
  let parsed;
  try { parsed = JSON.parse(raw); } catch (_) { return null; }
  if (!parsed || typeof parsed !== 'object') return null;
  return parsed;
}

// Some filesystems reject the directory sync that follows the rename. The new
// store is already in place then, so callers must treat it as saved.
function writeCredentialsStore(file, store) {
  try { writePrivateJsonAtomic(file, store); }
  catch (error) { if (error?.atomicWriteCommitted !== true) throw error; }
}

/**
 * @param {string} id
 * @returns {{id: string, sessionToken: string, userId: string | null, label: string | null, createdAt: string | null, expiresAt: string | null} | null}
 */
function normalizeAccount(id, acct) {
  if (!id || !acct || typeof acct !== 'object' || typeof acct.sessionToken !== 'string' || !acct.sessionToken) return null;
  return {
    id,
    sessionToken: acct.sessionToken,
    userId: typeof acct.userId === 'string' ? acct.userId : null,
    label: typeof acct.label === 'string' ? acct.label : null,
    createdAt: typeof acct.createdAt === 'string' ? acct.createdAt : null,
    expiresAt: typeof acct.expiresAt === 'string' ? acct.expiresAt : null
  };
}

function listAccounts({ home = os.homedir() } = {}) {
  const parsed = readCredentialsStore({ home });
  if (!parsed?.accounts || typeof parsed.accounts !== 'object') return [];
  const active = typeof parsed.activeAccountId === 'string' ? parsed.activeAccountId : '';
  return Object.entries(parsed.accounts)
    .map(([id, acct]) => normalizeAccount(id, acct))
    .filter(account => account !== null)
    .sort((left, right) => {
      const leftRank = left.id === active ? 0 : 1;
      const rightRank = right.id === active ? 0 : 1;
      if (leftRank !== rightRank) return leftRank - rightRank;
      const leftName = (left.label || left.userId || left.id).toLowerCase();
      const rightName = (right.label || right.userId || right.id).toLowerCase();
      return leftName.localeCompare(rightName);
    });
}

function readActiveAccount({ home = os.homedir() } = {}) {
  const parsed = readCredentialsStore({ home });
  if (!parsed?.accounts || typeof parsed.accounts !== 'object') return null;
  const id = parsed.activeAccountId;
  return normalizeAccount(id, parsed.accounts[id]);
}

function runTokscaleSubcommand(args, {
  stdin = null,
  timeoutMs = 30000,
  signal,
  spawn: spawnFn = spawn,
  tokscaleCommand: resolveTokscaleCommand,
  terminationOptions,
  onTerminationUnconfirmed
} = {}) {
  if (signal?.aborted) return Promise.reject(abortReason(signal, 'Cursor sync aborted'));
  return new Promise((resolve, reject) => {
    const tokscaleCommand = resolveTokscaleCommand || require('../../engine/cliAdapter').tokscaleCommand;
    const { bin, prefixArgs, env } = tokscaleCommand();
    // The macOS import starts `security`. Cancel both processes together so
    // a pending Keychain request cannot outlive the import.
    const killTree = process.platform === 'darwin' && args[0] === 'import-desktop';
    const child = spawnFn(bin, [...prefixArgs, 'cursor', ...args], { env, windowsHide: true, detached: killTree });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer;
    let terminalError = null;
    const termination = createSubprocessTermination(child, {
      ...(terminationOptions || {}),
      killTree,
      onUnconfirmed() {
        const error = terminationUnconfirmedError(terminalError, `tokscale cursor ${args[0]}`);
        try { onTerminationUnconfirmed?.(error); } catch (_) {}
        finish(error);
      }
    });

    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(value);
    }

    function onAbort() {
      if (terminalError) return;
      terminalError = abortReason(signal, 'Cursor sync aborted');
      clearTimeout(timer);
      termination.request();
    }

    timer = setTimeout(() => {
      if (terminalError) return;
      terminalError = annotateSyncError(
        new Error(`tokscale cursor ${args[0]} timed out after ${timeoutMs}ms`),
        'timeout'
      );
      termination.request();
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      if (!settled && !terminalError) stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      if (settled || terminalError || stderr.length >= MAX_TOKSCALE_STDERR_LENGTH) return;
      stderr += chunk.toString().slice(0, MAX_TOKSCALE_STDERR_LENGTH - stderr.length);
    });
    child.on('error', (error) => {
      if (terminalError) return;
      finish(annotateSyncError(error, 'spawn'));
    });
    child.stdin.on('error', (error) => {
      if (terminalError) return;
      terminalError = annotateSyncError(error, 'process-exit');
      clearTimeout(timer);
      termination.request();
    });
    child.on('close', (code) => {
      termination.confirmClosed();
      if (settled) return;
      if (terminalError) return finish(terminalError);
      if (code !== 0) {
        const error = annotateSyncError(
          new Error(`tokscale cursor ${args[0]} exited ${code}: ${(stderr || stdout).trim()}`),
          'process-exit',
          code
        );
        return finish(code === null ? error : Object.assign(error, { tokscaleStdout: stdout }));
      }
      finish(null, stdout);
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    try {
      child.stdin.end(stdin || undefined);
    } catch (error) {
      if (terminalError) return;
      terminalError = annotateSyncError(error, 'process-exit');
      clearTimeout(timer);
      termination.request();
    }
  });
}

/** @param {unknown} token @param {{label?: string, home?: string, activate?: boolean, keepWorkingSession?: boolean, signal?: AbortSignal}} [options] */
async function runCursorLogin(token, {
  label = '',
  home = os.homedir(),
  activate = true,
  keepWorkingSession = false,
  signal
} = {}) {
  token = normalizeCursorSessionToken(token);
  if (!token) {
    throw new Error('runCursorLogin: token must be a non-empty string');
  }
  const accountId = deriveAccountId(token);
  const userId = extractUserId(token);
  const file = credentialsPath(home);
  const trimmedLabel = typeof label === 'string' ? label.trim() : '';

  return withCursorLifecycle(() => {
    let store = readCredentialsStore({ home });
    if (!store || typeof store.accounts !== 'object' || store.accounts === null) {
      store = { version: 1, activeAccountId: accountId, accounts: {} };
    }
    if (!store.accounts || typeof store.accounts !== 'object') store.accounts = {};

    if (trimmedLabel) {
      const lcLabel = trimmedLabel.toLowerCase();
      for (const [otherId, otherAcct] of Object.entries(store.accounts)) {
        if (otherId === accountId) continue;
        if (!otherAcct || typeof otherAcct !== 'object') continue;
        const otherLabel = typeof otherAcct.label === 'string' ? otherAcct.label.trim().toLowerCase() : '';
        if (otherLabel && otherLabel === lcLabel) {
          throw new Error(`Cursor account label already exists: ${trimmedLabel}`);
        }
      }
    }

    const existing = store.accounts[accountId];
    // An unused desktop app keeps its old token. Decide here, at commit, so a
    // sign-in or renewal that was queued first is not replaced by it. A newer
    // desktop sign-in still wins, as the saved session may have been revoked.
    const incoming = cursorSessionClaims(token);
    const saved = cursorSessionClaims(existing?.sessionToken);
    const now = Date.now();
    if (keepWorkingSession && Number(saved?.expiresAt) > now
      && (Number(incoming?.expiresAt ?? Infinity) <= now || Number(saved?.issuedAt) > Number(incoming?.issuedAt ?? Infinity))) return accountId;
    const activeIsValid = Boolean(normalizeAccount(
      store.activeAccountId,
      store.accounts[store.activeAccountId]
    ));
    const existingCreatedAt = typeof existing?.createdAt === 'string' ? existing.createdAt : '';
    const existingLabel = typeof existing?.label === 'string' ? existing.label : null;

    store.accounts[accountId] = {
      sessionToken: token,
      userId: userId || null,
      createdAt: existingCreatedAt || new Date().toISOString(),
      expiresAt: null,
      label: trimmedLabel || existingLabel
    };
    if (activate || !activeIsValid) store.activeAccountId = accountId;
    if (!store.version) store.version = 1;

    writeCredentialsStore(file, store);
    return accountId;
  }, { signal });
}

// Renewal happens outside the lifecycle lane. Replace only the token it started
// from, so a login, logout or desktop import that landed meanwhile wins.
function replaceCursorSession(accountId, previousToken, accessToken, { home = os.homedir() } = {}) {
  return withCursorLifecycle(() => {
    const store = readCredentialsStore({ home });
    const account = store?.accounts?.[accountId];
    if (!account || account.sessionToken !== previousToken) return false;
    account.sessionToken = normalizeCursorSessionToken(accessToken);
    writeCredentialsStore(credentialsPath(home), store);
    return true;
  });
}

// The Cursor desktop sign-in, for deciding which desktop-detected accounts are
// current. 'unknown' when Cursor desktop has no state file here or it cannot be
// read, so callers keep their accounts instead of hiding them.
function readCursorDesktopSignIn(options = {}) {
  const fsApi = options.fs || fs;
  const hasState = cursorDesktopStateCandidates(options).some((candidate) => {
    try { return fsApi.statSync(candidate).isFile(); } catch (_) { return false; }
  });
  if (!hasState) return { state: 'unknown' };
  let accessToken;
  try { accessToken = readCursorDesktopAccessToken(options); } catch (_) { return { state: 'unknown' }; }
  if (!accessToken) return { state: 'signed-out' };
  if (isEncryptedCursorDesktopToken(accessToken)) {
    const consent = keychainConsent(options);
    if (consent && consent.digest === desktopDigest(accessToken)) {
      return { state: 'signed-in', userId: consent.accountId };
    }
    return { state: 'unknown', reason: 'encrypted-storage' };
  }
  const userId = canonicalCursorUserId(extractUserId(normalizeCursorSessionToken(accessToken) || ''));
  return userId ? { state: 'signed-in', userId } : { state: 'unknown' };
}

// Local to the device, never carried in settings sync or sent to a renderer.
// A successful import authorizes future changes. An unchanged ciphertext can
// reuse the saved account without decrypting again, even after a restart.
/** @param {{home?: string, platform?: string}} [options] */
function consentPath({ home, platform = process.platform } = {}) {
  if (platform !== 'darwin' && platform !== 'win32') return null;
  // Preserve existing macOS consent and require a separate opt-in on Windows.
  const filename = platform === 'darwin' ? 'token-monitor-cursor-keychain.json' : 'token-monitor-cursor-windows-desktop.json';
  return path.join(path.dirname(credentialsPath(home)), filename);
}

function desktopDigest(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

// Only Electron main writes this record. Readers bind it to the saved
// account's creation time so a removed and re-added cookie cannot revive it.
function keychainConsent(options = {}) {
  const file = consentPath(options);
  if (!file) return null;
  try {
    const { accountId, createdAt, digest } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof accountId !== 'string' || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) return null;
    const account = listAccounts(options).find(item => item.id === accountId);
    return account && account.createdAt === createdAt ? { accountId, digest } : null;
  } catch { return null; }
}

async function runCursorDesktopImport(options) {
  const run = options.runSubcommand || runTokscaleSubcommand;
  const { accountId } = JSON.parse(await run(['import-desktop'], { ...options, timeoutMs: 60_000 }));
  return listAccounts(options).find(account => account.id === accountId);
}

async function runCursorDiscover(options = {}) {
  const accessToken = readCursorDesktopAccessToken(options);
  if (!accessToken) return { discovered: false, reason: 'not-signed-in' };
  if (isEncryptedCursorDesktopToken(accessToken)) {
    const consent = keychainConsent(options);
    if (consent) {
      if (consent.digest === desktopDigest(accessToken)) return { discovered: true, accountId: consent.accountId };
      options.onCursorLoginChanged?.();
    }
    return { discovered: false, reason: 'encrypted-storage' };
  }
  const sessionToken = normalizeCursorSessionToken(accessToken);
  if (!sessionToken || !extractUserId(sessionToken)) {
    const error = new Error('Cursor desktop access token has an invalid account identity');
    error.code = 'CURSOR_DESKTOP_TOKEN_INVALID';
    throw error;
  }
  const saved = listAccounts(options).find(account => account.sessionToken === sessionToken);
  if (saved) return { discovered: true, accountId: saved.id };
  const accountId = await (options.runLogin || runCursorLogin)(sessionToken, {
    home: options.home,
    activate: false,
    keepWorkingSession: true,
    signal: options.signal
  });
  return { discovered: true, accountId };
}

async function runCursorLogout({
  accountId = '',
  label = '',
  timeoutMs = 30000,
  runSubcommand = runTokscaleSubcommand,
  ...options
} = {}) {
  const target = String(accountId || label || '').trim();
  const args = target ? ['logout', '--name', target] : ['logout'];
  return withCursorLifecycle(
    () => runSubcommand(args, { ...options, timeoutMs }),
    { signal: options.signal }
  );
}

function parseCursorSyncResult(stdout) {
  let result;
  try { result = JSON.parse(String(stdout || '')); } catch (error) {
    throw annotateSyncError(new Error(`tokscale cursor sync returned invalid JSON: ${error.message}`), 'unknown');
  }
  if (!result || typeof result !== 'object' || typeof result.synced !== 'boolean') {
    throw annotateSyncError(new Error('tokscale cursor sync returned an invalid result'), 'unknown');
  }
  const errorText = typeof result.error === 'string' ? result.error.trim() : '';
  const notAuthenticated = !result.synced && /not authenticated/i.test(errorText);
  if (!result.synced && !notAuthenticated) {
    throw annotateSyncError(new Error(errorText || 'Cursor sync failed'), 'unknown');
  }
  return {
    synced: result.synced,
    rows: Number.isFinite(Number(result.rows)) ? Math.max(0, Number(result.rows)) : 0,
    error: errorText || null,
    notAuthenticated
  };
}

function remainingSyncBudget({ deadline }) {
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining <= 0) throw annotateSyncError(new Error('Cursor sync timed out'), 'timeout');
  return remaining;
}

async function runCursorSync(options = {}) {
  const timeoutMs = options.timeoutMs ?? CURSOR_EXPLICIT_SYNC_TIMEOUT_MS;
  const deadline = performance.now() + timeoutMs;
  const budget = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, budget.signal]) : budget.signal;
  const timer = setTimeout(() => {
    budget.abort(annotateSyncError(new Error(`Cursor sync timed out after ${timeoutMs}ms`), 'timeout'));
  }, timeoutMs);
  try {
    return await syncSavedAccounts({ ...options, signal, deadline });
  } finally {
    clearTimeout(timer);
  }
}

async function syncSavedAccounts(options) {
  const { runSubcommand = runTokscaleSubcommand, discover, backfill, ...subprocessOptions } = options;
  if (discover) {
    try { await runCursorDiscover(options); } catch { /* Saved accounts remain usable. */ }
  }
  // Unified subscriptions launched in October 2026. Allow a lead-in before
  // launch. Tokscale skips covered history per account and resumes gaps.
  const since = backfill ? '2022-01-01' : '2026-10-01';
  return withCursorLifecycle(async () => {
    let stdout;
    try {
      stdout = await runSubcommand(
        ['sync', '--json', '--stored-only', '--billing-since', since],
        { ...subprocessOptions, timeoutMs: remainingSyncBudget(options) }
      );
    } catch (error) {
      // Tokscale 4.27 prints its result, then exits non-zero unless every
      // requested window is covered. Saved progress and a signed-out store are
      // outcomes the result already describes; anything else stays a failure.
      if (error?.tokscaleStdout === undefined) throw error;
      try { return parseCursorSyncResult(error.tokscaleStdout); } catch { throw error; }
    }
    return parseCursorSyncResult(stdout);
  }, { signal: options.signal });
}

function runCursorStatus(options = {}) {
  return runTokscaleSubcommand(['status'], { ...options, timeoutMs: options.timeoutMs ?? 15000 });
}

module.exports = {
  CURSOR_EXPLICIT_SYNC_TIMEOUT_MS,
  CURSOR_BACKGROUND_SYNC_TIMEOUT_MS,
  canonicalCursorUserId,
  credentialsPath,
  cursorSessionClaims,
  cursorDesktopStateCandidates,
  isEncryptedCursorDesktopToken,
  keychainConsent,
  consentPath,
  desktopDigest,
  runCursorDesktopImport,
  listAccounts,
  normalizeCursorSessionToken,
  readActiveAccount,
  readCursorDesktopAccessToken,
  readCursorDesktopSignIn,
  replaceCursorSession,
  runCursorDiscover,
  runCursorLogin,
  runCursorLogout,
  runCursorSync,
  runCursorStatus
};
