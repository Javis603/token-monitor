'use strict';

// OpenCode Go quota via the official usage API.
//
// Upstream route: packages/console/app/src/routes/zen/go/v1/usage.ts
// (repo anomalyco/opencode). The `zen/` path segment is only URL namespacing —
// the route reads the Go ("lite") subscription table and answers 403 for a
// workspace without one. There is no Zen balance endpoint, so `./web.js`
// stays the only source for that.
//
// The quota endpoint accepts both the Go subscription key and the OpenCode
// Console OAuth login.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { createOutboundFetch } = require('../../outboundFetch');
const { resolveDataDir } = require('./goLimits');
const { cleanSecret } = require('../../limits/providerHelpers');
const { resolveSqlite, openDb } = require('../../sqliteReadOnly');

const OPENCODE_ORIGIN = 'https://opencode.ai';
const GO_USAGE_URL = `${OPENCODE_ORIGIN}/zen/go/v1/usage`;
// OpenCode can select imported credentials whose active flag is still NULL.
const GO_CREDENTIAL_SQL = `
  SELECT id, value FROM credential
  WHERE integration_id = ? AND (active = 1 OR active IS NULL)
  ORDER BY active DESC, time_created DESC, id DESC
  LIMIT 1
`;

// OpenCode stores the Go API key and Console sign-in under separate integrations.
const GO_AUTH_PROVIDER_ID = 'opencode-go';
const CONSOLE_AUTH_PROVIDER_ID = 'opencode';
const EMPTY_GO_CREDENTIALS = Object.freeze({ apiKey: '', oauth: null });

// [payload key, our window kind, windowMinutes]. windowMinutes mirrors
// opencodeWeb's GO_WINDOW_MINUTES so a window keeps the same shape whichever
// source produced it. The rolling window length is actually server-configured
// (`limits.rollingWindow`) and is not in the response, so 300 stays an
// assumption here exactly as it already is on the web path.
const WINDOW_MAP = [
  ['rolling', 'session', 300],
  ['weekly', 'weekly', 10080],
  ['monthly', 'monthly', 43200]
];

// A cancelled probe must not be reported as a provider status: the limits lane
// is latest-wins, and turning an abort into an `unavailable` row would publish
// a stale answer over the one that superseded it.
//
// The signal is the reliable test, not the error shape. LimitsRuntime cancels
// with `controller.abort(new Error('superseded'))`, and fetch rejects with that
// exact object — a plain Error with no AbortError name and no ABORT_ERR code —
// so sniffing the error alone misses every cancellation the runtime actually
// performs. The name/code check stays for an abort raised without a reason.
function isAbortError(error, signal) {
  if (signal?.aborted) return true;
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
}

function goAuthPath(env = process.env) {
  return path.join(resolveDataDir(env), 'auth.json');
}

// OpenCode's own credential set, read the way OpenCode itself reads it.
//
// The environment variable and legacy file mirror upstream v1 `Auth.all()`.
// A parseable environment document is authoritative, including a restricted
// set with no Go key. A malformed document falls through to local discovery.
//
// OpenCode sets this itself when it spawns a workspace child process, and it is
// the ordinary way to supply credentials in a container or a CI runner: exactly
// where the headless agent runs, and where there is no auth.json to read.
// The file is schema-checked, the variable is not — which is upstream's own
// asymmetry, not an oversight here. `Auth.all()` decodes auth.json through a
// union discriminated on `type`, whose API member is `{ type: Literal('api'),
// key: String }`, and drops every entry that does not match; the variable it
// returns straight from `JSON.parse`. Validating both would be tidier and would
// reintroduce exactly the bug the variable was added to fix: a credential
// OpenCode itself would use, that we would not.
//
// Sending a credential we cannot confirm is an API key as a Bearer token is the
// thing worth avoiding on the file path, and an entry OpenCode would ignore is
// not a credential the user has configured for anything.
function isGoApiCredential(entry) {
  return Boolean(entry)
    && typeof entry === 'object'
    && entry.type === 'api'
    && typeof entry.key === 'string';
}

function readInlineAuthDocument(env) {
  const inline = String(env.OPENCODE_AUTH_CONTENT || '').trim();
  if (!inline) return null;
  try {
    return { document: JSON.parse(inline), validated: false };
  } catch (_) {
    return null;
  }
}

function readAuthFileDocument(env) {
  let raw;
  try {
    raw = fs.readFileSync(goAuthPath(env), 'utf8');
  } catch (_) {
    return null;
  }

  try {
    return { document: JSON.parse(raw), validated: true };
  } catch (_) {
    return null;
  }
}

function extractGoApiKey(source) {
  const parsed = source?.document;
  const entry = parsed && typeof parsed === 'object' ? parsed[GO_AUTH_PROVIDER_ID] : null;
  if (!entry || typeof entry !== 'object') return '';
  if (source.validated) return isGoApiCredential(entry) ? cleanSecret(entry.key) : '';
  const type = String(entry.type || '').toLowerCase();
  if (type && type !== 'api') return '';
  return cleanSecret(entry.key);
}

function readSelectedCredential(statement, integrationId) {
  const row = statement.get(integrationId);
  if (typeof row?.value !== 'string') return null;
  try {
    return { id: row.id, value: JSON.parse(row.value) };
  } catch (_) {
    return null;
  }
}

function goOAuthCredential(row) {
  const credential = row?.value;
  if (credential?.type !== 'oauth') return null;
  const { access, expires, metadata } = credential;
  const { orgID, accountID, server } = metadata || {};
  if (typeof access !== 'string' || !/^[a-zA-Z0-9._~+/-]+=*$/.test(access)) return null;
  if (typeof orgID !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(orgID)) return null;
  if (server !== undefined && (!URL.canParse(server) || new URL(server).origin !== OPENCODE_ORIGIN)) {
    return null;
  }
  // Go Teams meters each member separately. The Console account ID survives
  // token rotation and identifies the same member across machines. Older
  // rows without it can still be tracked by their local credential ID.
  const member = typeof accountID === 'string' && accountID ? ['account', accountID] : ['credential', row.id];
  return {
    access,
    expires,
    orgID,
    identity: `go-oauth:${JSON.stringify([orgID, ...member])}`
  };
}

// null permits a legacy file lookup. An explicit in-memory DB or an identified
// v2 table is authoritative even when it provides no Go credential.
function readGoCredentialsFromDb(deps = {}) {
  const env = deps.env || process.env;
  const override = String(env.OPENCODE_DB || '').trim();
  if (override === ':memory:') return EMPTY_GO_CREDENTIALS;
  const sqliteMod = resolveSqlite(deps);
  if (!sqliteMod) return null;

  // Usage can be collected across channels, but a login belongs to one DB.
  const dataDir = path.resolve(resolveDataDir(env));
  const releasePath = path.join(dataDir, 'opencode.db');
  let db;
  let hasCredentialTable = false;
  try {
    let dbPath = override ? path.resolve(dataDir, override) : releasePath;
    // Look for the development store only when no release DB is present.
    // An empty or unreadable release DB must not select a different account.
    if (!override && !fs.lstatSync(releasePath, { throwIfNoEntry: false })) {
      dbPath = path.join(dataDir, 'opencode-local.db');
    }
    db = openDb(dbPath, sqliteMod);
    hasCredentialTable = Boolean(db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'credential'"
    ).get());
    if (!hasCredentialTable) return null;

    const selected = db.prepare(GO_CREDENTIAL_SQL);
    const credential = readSelectedCredential(selected, GO_AUTH_PROVIDER_ID)?.value;
    const apiKey = (credential?.type === 'key' || credential?.type === 'api')
      ? cleanSecret(credential.key)
      : '';
    if (apiKey) return { apiKey, oauth: null };
    return { apiKey: '', oauth: goOAuthCredential(readSelectedCredential(selected, CONSOLE_AUTH_PROVIDER_ID)) };
  } catch (_) {
    return hasCredentialTable ? EMPTY_GO_CREDENTIALS : null;
  } finally {
    if (db) {
      try { db.close(); } catch (_) {}
    }
  }
}

function readGoApiKeyFromDb(deps = {}) {
  return readGoCredentialsFromDb(deps)?.apiKey ?? null;
}

function readGoCredentials(env = process.env, deps = {}) {
  const explicit = cleanSecret(env.TOKEN_MONITOR_OPENCODE_API_KEY);
  if (explicit) return { apiKey: explicit, oauth: null };

  const inlineSource = readInlineAuthDocument(env);
  if (inlineSource) return { apiKey: extractGoApiKey(inlineSource), oauth: null };

  const dbCredentials = readGoCredentialsFromDb({ ...(deps || {}), env });
  if (dbCredentials !== null) return dbCredentials;

  const fileSource = readAuthFileDocument(env);
  return { apiKey: extractGoApiKey(fileSource), oauth: null };
}

function readGoApiKey(env = process.env, deps = {}) {
  return readGoCredentials(env, deps).apiKey;
}

// The endpoint returns no workspace id, so the key itself is the identity.
// Upstream provisions exactly one "Default API Key" per (workspace, user) and
// returns early when one already exists, so two devices signed in to the same
// account normally hold the same key and therefore collapse into one row on the
// Hub. They diverge only if someone mints an extra key by hand, which is the
// safe direction: an over-eager constant would instead merge two *different*
// people's accounts on a shared hub and show one of them the other's quota.
// A cookie yields the real workspace identity regardless; see
// openCodeWebIdentity in ./limits.js.
function goApiIdentity(apiKey) {
  // Full digest: truncating buys nothing here (this value is never displayed or
  // typed) and only narrows the space in which two accounts could collide.
  return `go-api:${crypto.createHash('sha256').update(String(apiKey || '')).digest('hex')}`;
}

function normalizeResetsAt(value) {
  const ms = Date.parse(String(value || ''));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

function windowPercent(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const raw = Number(entry.percent);
  // Upstream already reports 100 alongside `rate-limited`; the fallback only
  // covers a payload that drops the number but keeps the status.
  if (!Number.isFinite(raw)) {
    return String(entry.status || '') === 'rate-limited' ? 100 : null;
  }
  return Math.max(0, Math.min(100, raw));
}

function parseGoUsage(payload) {
  const usage = payload && typeof payload === 'object' ? payload.usage : null;
  if (!usage || typeof usage !== 'object') return [];

  const windows = [];
  for (const [payloadKey, kind, windowMinutes] of WINDOW_MAP) {
    const entry = usage[payloadKey];
    const usedPercent = windowPercent(entry);
    if (usedPercent === null) continue;
    windows.push({
      kind,
      usedPercent,
      // The dollar limits behind these percentages live in a server-side secret
      // (ZEN_LIMITS) and are absent from the response. Back-deriving `used`
      // from our own $12/$30/$60 constants would invent precision the API never
      // gave us, so both stay null exactly as on the web path.
      used: null,
      limit: null,
      resetsAt: normalizeResetsAt(entry.resetsAt),
      windowMinutes
    });
  }

  // Every Go account has both of these. A payload missing either is an upstream
  // shape change, not a partial account, so report nothing rather than a
  // half-populated card.
  const kinds = new Set(windows.map((window) => window.kind));
  if (!kinds.has('session') || !kinds.has('weekly')) return [];
  return windows;
}

async function fetchGoApi(apiKey, deps = {}) {
  const key = cleanSecret(apiKey);
  if (!key) return { status: 'notConfigured', windows: [] };
  return fetchGoUsage({ Authorization: `Bearer ${key}`, Accept: 'application/json' }, deps);
}

async function fetchGoOAuth(oauth, deps = {}) {
  const { access, expires, orgID, identity } = oauth;
  deps.signal?.throwIfAborted();
  const result = Number.isFinite(expires) && expires !== 0 && expires <= (deps.now || Date.now)()
    ? { status: 'unauthorized', windows: [] }
    : await fetchGoUsage({
      Authorization: `Bearer ${access}`,
      Accept: 'application/json',
      'x-opencode-org-id': orgID
    }, deps);
  return { ...result, identity };
}

async function fetchGoUsage(headers, deps) {
  // createOutboundFetch returns deps.fetch when the caller injected one, so the
  // probe fetch (deadline + retry-after + cancellation) wins when present.
  const fetchFn = createOutboundFetch(deps.env || process.env, deps);

  let response;
  try {
    response = await fetchFn(GO_USAGE_URL, {
      headers,
      credentials: 'omit',
      redirect: 'error',
      signal: deps.signal
    });
  } catch (error) {
    if (isAbortError(error, deps.signal)) throw error;
    return { status: 'unavailable', windows: [] };
  }

  const readJson = async () => {
    try {
      return await response.json();
    } catch (error) {
      if (isAbortError(error, deps.signal)) throw error;
      return null;
    }
  };

  const code = Number(response?.status) || 0;
  // The upstream EntitlementError means the key is valid and the account simply
  // has no Go subscription. That is not a failure, so it falls through to the
  // cookie quietly instead of surfacing an error on the card. It does not fall
  // through to the local estimate: `entitled: false` marks it as the server's
  // authoritative answer rather than an absent credential, and callers use that
  // to stop the estimate taking over, since it cannot tell a cancelled
  // subscription from a current one and would keep deriving quota from rows the
  // cancelled one left behind.
  //
  // That is a strong conclusion to draw, so it is drawn from the error the
  // application actually returns rather than from the status code carrying it.
  // A 403 can also come from a proxy, a WAF or an edge policy in front of the
  // endpoint, and none of those know anything about the account's plan; read as
  // an entitlement answer, one of them would report "no Go subscription" and
  // suppress the estimate that would otherwise have covered the outage.
  if (code === 403) {
    const body = await readJson();
    if (body?.error?.type === 'EntitlementError') {
      return { status: 'notConfigured', entitled: false, windows: [] };
    }
    return { status: 'unavailable', windows: [] };
  }
  if (code === 401) return { status: 'unauthorized', windows: [] };
  if (code === 429) return { status: 'sourceRateLimited', windows: [] };
  if (code !== 200) return { status: 'unavailable', windows: [] };

  const payload = await readJson();
  if (!payload) return { status: 'unavailable', windows: [] };

  const windows = parseGoUsage(payload);
  if (windows.length === 0) return { status: 'unavailable', windows: [] };
  return { status: 'ok', windows };
}

// Composed entry point used by the limit collector: resolve the key and probe.
// Passing an explicit `apiKey` of '' suppresses the ambient lookup entirely,
// which is how a caller says "this account has no API credential of its own".
async function collectGoApi(deps = {}) {
  const env = deps.env || process.env;
  const apiKey = deps.apiKey !== undefined ? deps.apiKey : readGoApiKey(env, deps);
  if (!apiKey) return { status: 'notConfigured', windows: [], identity: '' };

  const result = await fetchGoApi(apiKey, deps);
  // Identity comes from the key, not from the probe result, so an account keeps
  // one identity across a failed refresh instead of collapsing into an empty
  // accountKey that matches nothing already on the Hub.
  return { ...result, identity: goApiIdentity(apiKey) };
}

module.exports = {
  GO_USAGE_URL,
  GO_AUTH_PROVIDER_ID,
  isAbortError,
  goAuthPath,
  readGoApiKeyFromDb,
  readGoApiKey,
  readGoCredentials,
  goApiIdentity,
  parseGoUsage,
  fetchGoApi,
  fetchGoOAuth,
  collectGoApi
};
