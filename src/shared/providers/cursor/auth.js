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
const { cursorDesktopStateCandidates } = require('./desktopState');

const MAX_SYNC_EXIT_CODE = 2 ** 31 - 1;
const MAX_TOKSCALE_STDERR_LENGTH = 64 * 1024;
const KEYCHAIN_IMPORT_TIMEOUT_MS = 60_000;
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

function writeCredentialsStoreAtomic(file, store) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmpPath = file + '.tmp';
  fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2));
  fs.renameSync(tmpPath, file);
  if (process.platform !== 'win32') {
    try { fs.chmodSync(file, 0o600); } catch (_) { /* best-effort */ }
  }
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
    const tokscaleCommand = resolveTokscaleCommand || require('../../collector').tokscaleCommand;
    const { bin, prefixArgs, env } = tokscaleCommand();
    const child = spawnFn(bin, [...prefixArgs, 'cursor', ...args], { env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer;
    let terminalError = null;
    const termination = createSubprocessTermination(child, {
      ...(terminationOptions || {}),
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
        return finish(annotateSyncError(
          new Error(`tokscale cursor ${args[0]} exited ${code}: ${(stderr || stdout).trim()}`),
          'process-exit',
          code
        ));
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

async function runCursorLogin(token, {
  label = '',
  home = os.homedir(),
  activate = true,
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
    // An external logout can bypass runCursorLogout. Re-adding its cookie
    // must not reactivate the previous account's Keychain permission.
    if (!existing) revokeAccountGrant({ home }, accountId);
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

    writeCredentialsStoreAtomic(file, store);
    return accountId;
  }, { signal });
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
// reuse the saved account without asking Keychain again, even after a restart.
function consentPath(options) {
  return path.join(path.dirname(credentialsPath(options.home)), 'token-monitor-cursor-keychain.json');
}

function desktopDigest(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

// Only an explicit opt-in can publish a generation. A worker may finish
// writing its own record after revocation, but cannot make it active again.
function activeGrant(options) {
  try {
    const { generation } = JSON.parse(fs.readFileSync(consentPath(options), 'utf8'));
    return typeof generation === 'string' && /^[a-f0-9]{32}$/.test(generation) ? generation : null;
  } catch { return null; }
}

function grantPath(options, generation) {
  return consentPath(options) + '.' + generation;
}

function removeGrant(options, generation) {
  if (!generation) return;
  const file = grantPath(options, generation);
  fs.rmSync(file, { force: true });
  fs.rmSync(file + '.claimed', { force: true });
}

function readGrant(options, generation, claimed = false) {
  if (!generation) return null;
  try {
    const file = grantPath(options, generation) + (claimed ? '.claimed' : '');
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof record?.accountId !== 'string' || !/^[a-f0-9]{64}$/.test(record.digest)) return null;
    return { ...record, generation };
  } catch { return null; }
}

function revokeAccountGrant(options, accountId) {
  const generation = activeGrant(options);
  const record = readGrant(options, generation) || readGrant(options, generation, true);
  if (record?.accountId === accountId && activeGrant(options) === generation) {
    fs.rmSync(consentPath(options), { force: true });
    removeGrant(options, generation);
  }
}

function keychainConsent(options = {}) {
  if ((options.platform || process.platform) !== 'darwin') return null;
  const record = readGrant(options, activeGrant(options));
  return record && listAccounts(options).some(account => account.id === record.accountId) ? record : null;
}

// A claimed grant is visible to Settings so it can be revoked, but never
// authorizes discovery. Bound the indication if the importing process dies.
function isKeychainEnabled(options = {}) {
  if ((options.platform || process.platform) !== 'darwin') return false;
  const generation = activeGrant(options);
  if (!generation) return false;
  const record = readGrant(options, generation);
  if (record) return listAccounts(options).some(account => account.id === record.accountId);
  try {
    const claimed = fs.statSync(grantPath(options, generation) + '.claimed');
    return Date.now() - claimed.mtimeMs < KEYCHAIN_IMPORT_TIMEOUT_MS;
  } catch { return false; }
}

function setKeychainEnabled(enabled, options = {}) {
  if ((options.platform || process.platform) !== 'darwin') return Promise.resolve(false);
  return withCursorLifecycle(async () => {
    if (enabled !== true) {
      const generation = activeGrant(options);
      fs.rmSync(consentPath(options), { force: true });
      removeGrant(options, generation);
      return false;
    }
    return importEncryptedDesktop(options, true);
  });
}

async function importEncryptedDesktop(options, explicit) {
  // Read inside the lifecycle lane. The desktop may have changed while queued.
  const token = readCursorDesktopAccessToken(options);
  if (!isEncryptedCursorDesktopToken(token)) return false;
  const previous = explicit ? activeGrant(options) : null;
  const consent = keychainConsent(options);
  if (explicit && !consent && isKeychainEnabled(options)) return false;
  const digest = desktopDigest(token);
  if (!explicit && !consent) return false;
  if (consent?.digest === digest) return true;
  // Consume consent *before* prompting. A denial, timeout or crash leaves
  // automatic retries disabled. Only a successful import restores it.
  const generation = explicit ? crypto.randomBytes(16).toString('hex') : consent.generation;
  const file = grantPath(options, generation);
  const claimed = file + '.claimed';
  if (explicit) {
    // Publish the pending marker and generation together. linkSync refuses
    // to overwrite a competing first opt-in, even if both saw no generation.
    writeCredentialsStoreAtomic(claimed, { generation });
    try {
      if (previous) {
        if (activeGrant(options) !== previous) {
          fs.rmSync(claimed, { force: true });
          return false;
        }
        fs.rmSync(consentPath(options), { force: true });
        removeGrant(options, previous);
      }
      fs.linkSync(claimed, consentPath(options));
    } catch (error) {
      fs.rmSync(claimed, { force: true });
      if (error.code === 'EEXIST') return false;
      throw error;
    }
  } else {
    // Claim the actual record atomically. Another runtime may have already
    // refreshed this generation between our read and the rename.
    try {
      fs.renameSync(file, claimed);
      const current = JSON.parse(fs.readFileSync(claimed, 'utf8'));
      if (activeGrant(options) !== generation) return false;
      if (current.digest !== consent.digest || current.accountId !== consent.accountId) {
        fs.renameSync(claimed, file);
        return keychainConsent(options)?.digest === digest;
      }
      const now = new Date();
      fs.utimesSync(claimed, now, now);
    } catch (error) {
      if (error.code === 'ENOENT') return false; // Already claimed or revoked.
      throw error;
    }
  }
  const run = options.runSubcommand || runTokscaleSubcommand;
  let published = false;
  try {
    const timeoutMs = Math.min(KEYCHAIN_IMPORT_TIMEOUT_MS, remainingSyncBudget(options));
    const { accountId } = JSON.parse(await run(['import-desktop'], { ...options, timeoutMs }));
    if (!accountId || !listAccounts(options).some(account => account.id === accountId)) return false;
    // The CLI reads Cursor independently. A switch during import must not
    // authorize a different login. Keep the claim visible until publication.
    if (readCursorDesktopAccessToken(options) !== token || activeGrant(options) !== generation) return false;
    // Atomic replacement leaves the generation pointer on its original inode.
    writeCredentialsStoreAtomic(claimed, { accountId, digest });
    fs.renameSync(claimed, file);
    published = true;
  } finally {
    if (!published) fs.rmSync(claimed, { force: true });
  }
  if (activeGrant(options) !== generation) {
    fs.rmSync(file, { force: true });
    return false;
  }
  return true;
}

async function runCursorDiscover(options = {}) {
  const accessToken = readCursorDesktopAccessToken(options);
  if (!accessToken) return { discovered: false, reason: 'not-signed-in' };
  if (isEncryptedCursorDesktopToken(accessToken)) {
    if (keychainConsent(options)) {
      const imported = await withCursorLifecycle(() => importEncryptedDesktop(options, false), { signal: options.signal });
      if (imported) return { discovered: true, accountId: keychainConsent(options)?.accountId };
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
    async () => {
      const id = accountId ? target : (label
        ? listAccounts(options).find(account => account.label === target)?.id
        : readActiveAccount(options)?.id);
      const result = await runSubcommand(args, { ...options, timeoutMs });
      if (id) revokeAccountGrant(options, id);
      return result;
    },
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
  if (deadline === undefined) return Infinity;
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
    const stdout = await runSubcommand(
      ['sync', '--json', '--stored-only', '--billing-since', since],
      { ...subprocessOptions, timeoutMs: remainingSyncBudget(options) }
    );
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
  cursorDesktopStateCandidates,
  isEncryptedCursorDesktopToken,
  keychainConsent,
  isKeychainEnabled,
  setKeychainEnabled,
  listAccounts,
  normalizeCursorSessionToken,
  readActiveAccount,
  readCursorDesktopAccessToken,
  readCursorDesktopSignIn,
  runCursorDiscover,
  runCursorLogin,
  runCursorLogout,
  runCursorSync,
  runCursorStatus
};
