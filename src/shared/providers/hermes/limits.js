// @ts-check
'use strict';

// Hermes Agent plan limits, read from the Nous Portal account that Hermes signs in to.
//
// Hermes stores its Nous Portal OAuth login in `<HERMES_HOME>/auth.json`. Refresh tokens are
// single-use and the Portal revokes the whole session on reuse, so this reader only ever sends the
// access token Hermes already minted; an expired token waits for Hermes to renew it.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { readRegularFileNoFollow } = require('../../credentialStore');
const { hashKey } = require('../../hashKey');
const { normalizeLimitProvider } = require('../../limits/core');
const { errorWithStatus, planLabelFromParts, providerStatusFromError, statusForHttp } = require('../../limits/providerHelpers');
const { runWithProbeDeadline } = require('../../probeDeadline');
const { resolveHermesHome } = require('./profiles');

const HERMES_PORTAL_URL = 'https://portal.nousresearch.com';
const HERMES_FETCH_TIMEOUT_MS = 12_000;
const HERMES_AUTH_FILE_MAX_BYTES = 1024 * 1024;
// Matches Hermes's own stored-token read: a token this close to expiry is left for Hermes to renew.
const HERMES_TOKEN_EXPIRY_SKEW_MS = 60_000;
// agent/usage_gauges.py: used_bp is basis points; a reset more than a year ahead is a bad stamp.
const BP_FULL = 10_000;
const RESET_MAX_AHEAD_MS = 366 * 86_400_000;
/** @type {Readonly<Record<string, { kind: string, label: string, windowMinutes?: number }>>} */
const GAUGE_WINDOWS = Object.freeze({
  day: { kind: 'daily', label: 'Daily', windowMinutes: 24 * 60 },
  week: { kind: 'weekly', label: 'Weekly', windowMinutes: 7 * 24 * 60 },
  month: { kind: 'billing', label: 'Monthly' },
  top_tier: { kind: 'billing', label: 'Large models' }
});

/** @param {unknown} value @returns {value is Record<string, any>} */
function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value */
function nonblank(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

/** @param {unknown} value @returns {value is number} */
function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/** @param {string} token @returns {Record<string, any>} */
function jwtClaims(token) {
  const part = token.split('.')[1];
  if (!part) return {};
  try {
    const claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return isRecord(claims) ? claims : {};
  } catch (_) {
    return {};
  }
}

/** @param {Record<string, any>} state @param {string} token */
function tokenExpiryMs(state, token) {
  const stored = Date.parse(nonblank(state.expires_at));
  if (Number.isFinite(stored)) return stored;
  const exp = jwtClaims(token).exp;
  return finiteNumber(exp) ? exp * 1000 : null;
}

// Only the production Portal receives the bearer: a stored `portal_base_url` naming another host
// (a stale or tampered auth file) falls back to it rather than sending the token elsewhere.
/** @param {unknown} value */
function hermesPortalUrl(value) {
  try {
    const url = new URL(nonblank(value));
    if (url.protocol === 'https:' && url.origin === HERMES_PORTAL_URL && !url.username && !url.password) return url.origin;
  } catch (_) {}
  return HERMES_PORTAL_URL;
}

// Hermes Agent's selection when the profile has no Nous login of its own: newest agent-key expiry,
// then access-token expiry, then lowest priority, among OAuth entries only.
/** @param {unknown} entries */
function selectPoolEntry(entries) {
  if (!Array.isArray(entries)) return null;
  const expiry = (/** @type {unknown} */ value) => {
    const parsed = Date.parse(nonblank(value));
    return Number.isFinite(parsed) ? parsed : 0;
  };
  let best = null;
  let bestKey = null;
  for (const entry of entries) {
    if (!isRecord(entry) || !nonblank(entry.access_token)) continue;
    if (!String(entry.auth_type || '').trim().toLowerCase().startsWith('oauth') && !nonblank(entry.refresh_token)) continue;
    const key = [expiry(entry.agent_key_expires_at), expiry(entry.expires_at), -(Number(entry.priority) || 0)];
    if (!bestKey || key[0] > bestKey[0] || (key[0] === bestKey[0] && (key[1] > bestKey[1]
      || (key[1] === bestKey[1] && key[2] > bestKey[2])))) {
      best = entry;
      bestKey = key;
    }
  }
  return best;
}

// A guest login holds an `anon_token` rather than an access token, but it is still this home's
// Nous login: it must not let a profile fall through to its root's account.
/** @param {unknown} state @returns {state is Record<string, any>} */
function isNousLogin(state) {
  return isRecord(state) && (Boolean(nonblank(state.access_token)) || state.auth_method === 'anonymous');
}

/** @param {unknown} store @returns {Record<string, any> | null} */
function nousStateFromStore(store) {
  if (!isRecord(store)) return null;
  const providerState = isRecord(store.providers) ? store.providers.nous : null;
  if (isNousLogin(providerState)) return providerState;
  // Hermes's pre-`providers` layout.
  const legacy = isRecord(store.systems) ? store.systems.nous_portal : null;
  if (isNousLogin(legacy)) return legacy;
  return selectPoolEntry(isRecord(store.credential_pool) ? store.credential_pool.nous : null);
}

/** @param {string} value @param {string} userHome */
function expandUserHome(value, userHome) {
  return value.replace(/^~(?=$|[\\/])/, userHome);
}

// Hermes's get_default_hermes_root(): its native home (`~/.hermes`, or `%LOCALAPPDATA%\hermes`
// on Windows), which also holds any HERMES_HOME nested inside it; otherwise a custom
// `<root>/profiles/<name>` maps to `<root>`, and any other HERMES_HOME is its own root.
/** @param {string} home @param {string} nativeHome @param {(file: string) => string} realpath */
function hermesRootOf(home, nativeHome, realpath) {
  // Like Hermes's Path.resolve(), follow symlinks where the path exists.
  const resolved = (/** @type {string} */ file) => {
    try { return realpath(file); } catch (_) { return path.resolve(file); }
  };
  const relative = path.relative(resolved(nativeHome), resolved(home));
  const outside = relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  if (!outside) return nativeHome;
  return path.basename(path.dirname(home)) === 'profiles' ? path.dirname(path.dirname(home)) : home;
}

// Where Hermes keeps the auth.json files it reads, most specific first, and the roots holding its
// shared Nous copy. A HERMES_HOME falls back to its root. Without HERMES_HOME, Hermes on Windows
// signs in to the native root even before any `state.db` exists, so that root comes before the
// usage home.
/** @param {{ env: NodeJS.ProcessEnv, homeDir?: string, platform?: NodeJS.Platform, existsSync: (file: string) => boolean, realpath: (file: string) => string }} options */
function hermesAuthHomes({ env, homeDir, platform = process.platform, existsSync, realpath }) {
  const userHome = homeDir || os.homedir();
  const nativeHome = platform === 'win32'
    ? path.join(env.LOCALAPPDATA || path.join(userHome, 'AppData', 'Local'), 'hermes')
    : path.join(userHome, '.hermes');
  // Hermes's _expand_hermes_home() expands a leading `~`, which a launchd or quoted value keeps.
  const configured = expandUserHome(String(env.HERMES_HOME || '').trim(), userHome);
  const home = resolveHermesHome({ env: { ...env, HERMES_HOME: configured }, homeDir, platform, existsSync });
  if (configured) {
    const root = hermesRootOf(home, nativeHome, realpath);
    return { homes: [...new Set([home, root])], roots: [root], userHome };
  }
  const homes = [...new Set(platform === 'win32' ? [nativeHome, home] : [home])];
  return { homes, roots: homes, userHome };
}

/**
 * @param {string} file @param {typeof fs} fileSystem
 * @returns {unknown} the parsed file, or undefined when it does not exist
 */
function readAuthJson(file, fileSystem) {
  let source;
  try {
    source = readRegularFileNoFollow(file, {
      fs: fileSystem,
      description: 'Hermes auth file',
      encoding: 'utf8',
      maxBytes: HERMES_AUTH_FILE_MAX_BYTES
    });
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    return JSON.parse(String(source));
  } catch (_) {
    throw errorWithStatus('unavailable', 'Hermes auth file is not valid JSON');
  }
}

/** @param {Record<string, any>} state */
function accountSubject(state) {
  return state.auth_method === 'anonymous' ? '' : nonblank(jwtClaims(nonblank(state.access_token)).sub);
}

// Hermes's oauth_pair_order: 1 when `a` holds the later-issued token (JWT `iat`, then
// `obtained_at`), -1 or 0 otherwise, null when neither stamp orders them.
/** @param {Record<string, any>} a @param {Record<string, any>} b */
function issueOrder(a, b) {
  for (const stamp of [
    (/** @type {Record<string, any>} */ state) => jwtClaims(nonblank(state.access_token)).iat,
    (/** @type {Record<string, any>} */ state) => Date.parse(nonblank(state.obtained_at)) / 1000
  ]) {
    const left = stamp(a);
    const right = stamp(b);
    if (finiteNumber(left) && finiteNumber(right) && left !== right) return Math.sign(left - right);
  }
  return null;
}

// Hermes copies each sign-in and token renewal to `<root>/shared/nous_auth.json` (or
// HERMES_SHARED_AUTH_DIR) so its profiles can share one Nous login. The copy is best-effort:
// a missing, unreadable or malformed one is simply absent, as in Hermes.
/** @param {{ roots: string[], userHome: string }} homes @param {NodeJS.ProcessEnv} env @param {typeof fs} fileSystem */
function readSharedNousState({ roots, userHome }, env, fileSystem) {
  const override = String(env.HERMES_SHARED_AUTH_DIR || '').trim();
  const dirs = override ? [expandUserHome(override, userHome)] : roots.map(root => path.join(root, 'shared'));
  for (const dir of dirs) {
    try {
      const shared = readAuthJson(path.join(dir, 'nous_auth.json'), fileSystem);
      // A guest copy has no account to read, so it never hides a later root's login.
      if (isRecord(shared) && nonblank(shared.access_token) && shared.auth_method !== 'anonymous') return shared;
    } catch (_) {}
  }
  return null;
}

// Hermes's _merge_shared_nous_oauth_state: a profile adopts the shared copy only for its own
// account and only when that copy was issued later; profiles signed in as different accounts stay
// apart. A home with no Nous login reads the shared account, since plan limits belong to the
// account rather than the profile. Only the access token is used, so no single-use refresh token
// is ever spent.
/** @param {Record<string, any> | null} own @param {Record<string, any> | null} shared */
function preferredNousState(own, shared) {
  if (!shared) return own;
  if (!own) return shared;
  if (own.auth_method === 'anonymous') return own;
  const subject = accountSubject(own);
  if (!subject) return own;
  const renewal = isRecord(shared.renewal) ? shared.renewal : null;
  const candidate = renewal && accountSubject(renewal) === subject ? renewal : shared;
  return accountSubject(candidate) === subject && issueOrder(candidate, own) === 1 ? candidate : own;
}

/**
 * The Nous Portal login Hermes stored, or why there is none to use. Like Hermes, the first home
 * holding a Nous login wins, so a profile's own login is authoritative over its root's.
 * @param {{ env?: NodeJS.ProcessEnv, homeDir?: string, platform?: NodeJS.Platform, fs?: typeof fs, now?: () => number }} [deps]
 * @returns {{ token: string, portalUrl: string } | { status: 'notConfigured' | 'unauthorized' }}
 */
function readHermesCredential(deps = {}) {
  const env = deps.env || process.env;
  const fileSystem = deps.fs || fs;
  const locations = hermesAuthHomes({
    env, homeDir: deps.homeDir, platform: deps.platform, existsSync: fileSystem.existsSync, realpath: fileSystem.realpathSync
  });
  let own = null;
  for (const home of locations.homes) {
    own = nousStateFromStore(readAuthJson(path.join(home, 'auth.json'), fileSystem));
    if (own) break;
  }
  const state = preferredNousState(own, readSharedNousState(locations, env, fileSystem));
  // A guest login carries no Nous account, so it has no plan to read.
  if (!state || state.auth_method === 'anonymous') return { status: 'notConfigured' };
  const token = nonblank(state.access_token);
  const expiresAt = tokenExpiryMs(state, token);
  if (expiresAt !== null && expiresAt - HERMES_TOKEN_EXPIRY_SKEW_MS <= (deps.now || Date.now)()) {
    return { status: 'unauthorized' };
  }
  return { token, portalUrl: hermesPortalUrl(state.portal_base_url) };
}

/** @param {unknown} value @param {number} nowMs */
function plausibleResetIso(value, nowMs) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0 || value > nowMs + RESET_MAX_AHEAD_MS) return null;
  return new Date(value).toISOString();
}

// agent/usage_gauges.py parse_gauges: keep the server's order; drop an entry with an unknown scope,
// repeated id or bad percent rather than misreading a limit this reader does not know.
/** @param {unknown} gauges @param {number} nowMs */
function parseHermesGauges(gauges, nowMs) {
  if (!Array.isArray(gauges)) return [];
  const seen = new Set();
  const windows = [];
  let hasAllScope = false;
  for (const gauge of gauges) {
    if (!isRecord(gauge)) continue;
    const id = typeof gauge.id === 'string' ? gauge.id : '';
    const scope = gauge.scope;
    const usedBp = gauge.used_bp;
    if (!id || seen.has(id) || (scope !== 'all' && scope !== 'top_tier')) continue;
    if (typeof usedBp !== 'number' || !Number.isInteger(usedBp) || usedBp < 0 || usedBp > BP_FULL) continue;
    seen.add(id);
    if (scope === 'all') hasAllScope = true;
    // A known id keeps its fixed label; any other allowance shows the server's label.
    const known = Object.hasOwn(GAUGE_WINDOWS, id) ? GAUGE_WINDOWS[id] : null;
    const resetsAt = plausibleResetIso(gauge.resets_at_ms, nowMs);
    windows.push({
      kind: known?.kind || 'billing',
      label: known?.label || nonblank(gauge.label) || id,
      limitId: `hermes-${id}`,
      usedPercent: (usedBp / BP_FULL) * 100,
      ...(known?.windowMinutes ? { windowMinutes: known.windowMinutes } : {}),
      ...(resetsAt ? { resetsAt } : {})
    });
  }
  // Hermes draws allowances only when one of them stops every model.
  return hasAllScope ? windows : [];
}

/** @param {number} amount @param {string} label */
function creditsWindow(amount, label) {
  return { kind: 'billing', metric: 'credits', label, limitId: 'hermes-credits', remaining: amount, currency: 'USD', showMeter: false };
}

/**
 * Maps `GET /api/oauth/account` to limit windows, following Hermes Agent's own `/usage` view
 * (agent/account_usage_nous.py build_nous_credits_snapshot).
 * @param {unknown} body @param {number} nowMs
 */
function parseHermesAccount(body, nowMs) {
  if (!isRecord(body) || typeof body.error === 'string') throw errorWithStatus('unavailable', 'Nous Portal reported an account error');
  const subscription = isRecord(body.subscription) ? body.subscription : {};
  const access = isRecord(body.paid_service_access) ? body.paid_service_access : {};
  const renewsAt = nonblank(subscription.current_period_end);
  const gaugeWindows = parseHermesGauges(isRecord(body.usage_window) ? body.usage_window.gauges : null, nowMs);
  const purchased = finiteNumber(access.purchased_credits_remaining) ? access.purchased_credits_remaining
    : finiteNumber(body.purchased_credits_remaining) ? body.purchased_credits_remaining : null;
  const windows = [];
  if (gaugeWindows.length) {
    // Usage-window plans: allowances are percentages; dollars are only the top-up balance.
    windows.push(...gaugeWindows);
    if (purchased !== null) windows.push(creditsWindow(purchased, 'Top-up credits'));
  } else {
    // Monthly-credit plans: a meter needs a positive grant and a remaining amount within it.
    const grant = subscription.monthly_credits;
    const remaining = subscription.credits_remaining;
    if (finiteNumber(grant) && grant > 0 && finiteNumber(remaining) && remaining <= grant) {
      windows.push({
        kind: 'billing',
        label: 'Monthly credits',
        limitId: 'hermes-monthly-credits',
        used: grant - remaining,
        limit: grant,
        remaining,
        currency: 'USD',
        ...(renewsAt ? { resetsAt: renewsAt } : {})
      });
    }
    const usable = finiteNumber(access.total_usable_credits) ? access.total_usable_credits : purchased;
    if (usable !== null) windows.push(creditsWindow(usable, 'Credits'));
  }
  const plan = planLabelFromParts(nonblank(subscription.plan));
  return {
    windows,
    planLabel: plan,
    accountLabel: plan,
    accountEmail: nonblank(isRecord(body.user) ? body.user.email : ''),
    accountName: nonblank(isRecord(body.organisation) ? body.organisation.name : '')
  };
}

// The account a token belongs to: its user and org claims survive the hourly token rotation.
/** @param {string} token @param {Record<string, any>} body */
function hermesAccountKey(token, body) {
  const claims = jwtClaims(token);
  const user = nonblank(claims.sub);
  const org = nonblank(claims.org_id) || nonblank(isRecord(body.organisation) ? body.organisation.id : '');
  if (user) return hashKey('hermes', user, org);
  const email = nonblank(isRecord(body.user) ? body.user.email : '').toLowerCase();
  return email ? hashKey('hermes', 'email', email, org) : '';
}

/**
 * @param {Record<string, unknown>} [options]
 * @param {{ env?: NodeJS.ProcessEnv, homeDir?: string, fs?: typeof fs, now?: () => number, probe?: boolean,
 *   platform?: NodeJS.Platform, fetch?: typeof fetch, signal?: AbortSignal, hermesFetchTimeoutMs?: number }} [deps]
 */
async function fetchHermesLimits(options = {}, deps = {}) {
  const nowMs = (deps.now || Date.now)();
  const base = { provider: 'hermes', source: 'oauth', updatedAt: new Date(nowMs).toISOString(), windows: [] };
  try {
    const credential = readHermesCredential(deps);
    if ('status' in credential) return normalizeLimitProvider({ ...base, status: credential.status });
    const body = await runWithProbeDeadline(async (/** @type {{ signal: AbortSignal }} */ { signal }) => {
      const response = await (deps.fetch || fetch)(`${credential.portalUrl}/api/oauth/account`, {
        headers: { Authorization: `Bearer ${credential.token}`, Accept: 'application/json' },
        credentials: 'omit',
        redirect: 'manual',
        signal
      });
      if (!response.ok) throw errorWithStatus(statusForHttp(response.status), `Nous Portal returned ${response.status}`);
      return response.json();
    }, { signal: deps.signal, deadlineMs: deps.hermesFetchTimeoutMs || HERMES_FETCH_TIMEOUT_MS });
    const account = parseHermesAccount(body, nowMs);
    const row = normalizeLimitProvider({
      ...base,
      ...account,
      accountKey: hermesAccountKey(credential.token, body),
      status: account.windows.length ? 'ok' : 'unavailable'
    });
    if (deps.probe === true || row?.status !== 'ok') return row;
    // This device reads one Hermes login at a time, so a healthy reading replaces the signed-out
    // placeholder and any account this device read before (as Hark does); the runtime would
    // otherwise keep them beside the current account.
    const previous = (/** @type {{ previousLimits?: { providers?: any[] } }} */ (options).previousLimits?.providers || [])
      .filter(entry => entry?.provider === 'hermes' && entry.accountKey && entry.accountKey !== row.accountKey);
    return [row, { provider: 'hermes', removed: true },
      ...previous.map(entry => ({ provider: 'hermes', accountKey: entry.accountKey, removed: true }))];
  } catch (error) {
    if (deps.signal?.aborted) throw error;
    return normalizeLimitProvider({ ...base, status: providerStatusFromError(error) });
  }
}

module.exports = {
  HERMES_PORTAL_URL,
  fetchHermesLimits,
  hermesPortalUrl,
  parseHermesAccount,
  parseHermesGauges,
  readHermesCredential
};
