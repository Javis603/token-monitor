// @ts-check
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { openDb, resolveSqlite } = require('../../sqliteReadOnly');
const { cleanTitle } = require('../codebuddy/transcript');
const { catpawDataSources } = require('./paths');

// CatPaw's account databases are the one place the scan's session-level facts
// do not survive: the parser keys a whole conversation on the model's current
// selection, and the session/workspace report carries neither the title nor
// the project. Everything the scan cannot answer is read back from the same
// database here, read-only, under the same identity the scan minted:
// `catpaw:<hash(support)>:<edition>:<hash(dbPath)>:<conversationId>`.

const CATPAW_SESSION_PATTERN = /^catpaw:([0-9a-f]{12}:[^:]+:[0-9a-f]{12}):(.+)$/;

/** @param {string} value */
function shortHash(value) {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 12);
}

/**
 * @param {string} sessionId
 * @returns {{ dbKey: string, conversationId: string } | null}
 */
function parseCatpawSessionId(sessionId) {
  const match = CATPAW_SESSION_PATTERN.exec(String(sessionId || ''));
  return match ? { dbKey: match[1], conversationId: match[2] } : null;
}

/** @param {string} dbPath */
function databaseStamp(dbPath) {
  /** @param {string} target */
  const statStamp = (target) => {
    try {
      const stat = fs.statSync(target);
      return `${stat.size}:${stat.mtimeMs}`;
    } catch (_) { return ''; }
  };
  const main = statStamp(dbPath);
  return main ? `${main}|${statStamp(`${dbPath}-wal`)}` : '';
}

/**
 * @param {{ home?: string }} options
 * @param {Record<string, any>} [deps]
 * @returns {Array<{ dbPath: string, dbKey: string }>}
 */
function catpawDatabases(options = {}, deps = {}) {
  const sources = catpawDataSources({
    homeDir: options.home,
    platform: deps.platform,
    env: deps.env,
    useEnvRoots: deps.scopedHome !== true,
    windowsFolders: deps.windowsFolders
  });
  return sources.dbPaths.map((dbPath) => {
    const edition = path.basename(path.dirname(dbPath));
    const support = path.dirname(path.dirname(dbPath));
    return { dbPath, dbKey: `${shortHash(support)}:${edition}:${shortHash(dbPath)}` };
  });
}

/**
 * @param {unknown} payload
 * @returns {Record<string, any> | null}
 */
function parsePayload(payload) {
  if (typeof payload !== 'string' || !payload) return null;
  try {
    const parsed = JSON.parse(payload);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (_) { return null; }
}

/**
 * The display name the client itself stamped on the reply. It is per-message
 * identity, unlike the session's persisted selection the scan relabels with.
 * @param {Record<string, any> | null} payload
 * @returns {string}
 */
function modelDisplayNameOf(payload) {
  const name = typeof payload?.modelDisplayName === 'string' ? payload.modelDisplayName.trim() : '';
  return name && name.length <= 256 ? name : '';
}

/** @param {unknown} value */
function safeCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * The parser's acceptance rule, mirrored so a corrected split can be checked
 * against the scan row it replaces: the four disjoint buckets must anchor to
 * the row's own total, or to `contextInfo.totalUsageTokens` on older builds.
 * @param {Record<string, any> | null} payload
 * @returns {{ input: number, output: number, cacheRead: number, cacheWrite: number } | null}
 */
function acceptedUsageOf(payload) {
  const info = payload?.extra?.contextInfo;
  const usage = info?.usage;
  if (!info || typeof info !== 'object' || !usage || typeof usage !== 'object') return null;
  const input = safeCount(usage.promptTokens);
  const output = safeCount(usage.completionTokens);
  const cacheRead = safeCount(usage.cacheReadTokens);
  const cacheWrite = safeCount(usage.cacheWriteTokens);
  if (input === null || output === null || cacheRead === null || cacheWrite === null) return null;
  const total = input + output + cacheRead + cacheWrite;
  if (!Number.isSafeInteger(total)) return null;
  if (safeCount(usage.totalTokens) === total || safeCount(info.totalUsageTokens) === total) {
    return { input, output, cacheRead, cacheWrite };
  }
  return null;
}

/**
 * @param {{ created_at_ms?: unknown, updated_at_ms?: unknown }} row
 * @returns {number}
 */
function messageMsOf(row) {
  const created = Number(row?.created_at_ms);
  if (Number.isFinite(created) && created > 0) return created;
  const updated = Number(row?.updated_at_ms);
  return Number.isFinite(updated) && updated > 0 ? updated : 0;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function isoFromStoredMs(value) {
  const ms = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : '';
}

/**
 * @param {number} ms
 * @param {string} timeZone
 * @returns {string} `YYYY-MM-DD` in the scan's bucket timezone, '' when unknown.
 */
function dayKeyForMs(ms, timeZone = '') {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || undefined,
      year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(new Date(ms));
    const field = (/** @type {string} */ type) => parts.find((part) => part.type === type)?.value || '';
    const key = `${field('year')}-${field('month')}-${field('day')}`;
    return /^\d{4}-\d{2}-\d{2}$/.test(key) ? key : '';
  } catch (_) { return ''; }
}

/** @typedef {{ stamp: string, entries: Map<string, any> }} CachedDatabase */

/**
 * @param {Map<string, CachedDatabase>} cache
 * @param {string} dbPath
 * @returns {CachedDatabase}
 */
function cacheFor(cache, dbPath) {
  const stamp = databaseStamp(dbPath);
  let cached = cache.get(dbPath);
  if (!cached || cached.stamp !== stamp) {
    cached = { stamp, entries: new Map() };
    cache.set(dbPath, cached);
  }
  return cached;
}

/** @type {Map<string, CachedDatabase>} */
const factsCache = new Map();
/** @type {Map<string, CachedDatabase>} */
const usageCache = new Map();

/**
 * @param {any} db
 * @param {string} conversationId
 * @returns {{ title: string, startedAt: string, lastUsedAt: string, latestModel: string } | null}
 */
function readConversationFacts(db, conversationId) {
  /** @type {{ title: string, startedAt: string, lastUsedAt: string, latestModel: string } | null} */
  let facts = null;
  try {
    let row;
    try {
      row = db.prepare(
        "SELECT extra FROM sessions WHERE id = ? OR json_extract(extra, '$.conversationId') = ? LIMIT 1"
      ).get(conversationId, conversationId);
    } catch (_) {
      row = db.prepare('SELECT extra FROM sessions WHERE id = ?').get(conversationId);
    }
    const extra = parsePayload(typeof row?.extra === 'string' ? row.extra : '');
    if (extra) {
      facts = {
        title: cleanTitle(extra.title),
        startedAt: isoFromStoredMs(extra.timestamp),
        lastUsedAt: isoFromStoredMs(extra.updatedAt),
        latestModel: ''
      };
    }
  } catch (_) { return null; }
  try {
    const rows = db.prepare(
      "SELECT payload FROM ui_sdk_messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY seq DESC LIMIT 20"
    ).all(conversationId);
    for (const row of rows) {
      const name = modelDisplayNameOf(parsePayload(row?.payload));
      if (name) {
        if (!facts) facts = { title: '', startedAt: '', lastUsedAt: '', latestModel: '' };
        facts.latestModel = name;
        break;
      }
    }
  } catch (_) { /* The session record alone still answers title and times. */ }
  return facts;
}

/** @typedef {{ ms: number, model: string, input: number, output: number, cacheRead: number, cacheWrite: number }} AcceptedUsage */

/**
 * @param {any} db
 * @param {string} conversationId
 * @returns {AcceptedUsage[]}
 */
function readAcceptedUsage(db, conversationId) {
  const byMessage = new Map();
  const rows = db.prepare(
    "SELECT message_id, payload, created_at_ms, updated_at_ms FROM ui_sdk_messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY seq ASC"
  ).all(conversationId);
  for (const row of rows) {
    const payload = parsePayload(row?.payload);
    const usage = acceptedUsageOf(payload);
    if (!usage) continue;
    // Messages are rewritten per conversation; a repeated identity keeps its
    // last accepted reading, the way the scan's snapshot does.
    const identity = typeof payload?.id === 'string' && payload.id ? payload.id : String(row?.message_id || '');
    byMessage.set(identity || `${byMessage.size}`, {
      ms: messageMsOf(row),
      model: modelDisplayNameOf(payload),
      ...usage
    });
  }
  return [...byMessage.values()];
}

/**
 * Runs `read` once per wanted conversation per database, serving repeat reads
 * from the stamp-keyed caches above. A failed open or query is transient: the
 * conversation stays unresolved for the next pass instead of caching a miss.
 * @param {Array<{ sessionId: string, conversationId: string, dbKey: string }>} wanted
 * @param {{ home?: string, deps?: Record<string, any>, cache: Map<string, CachedDatabase>, read: (db: any, conversationId: string) => any }} options
 * @returns {Map<string, any>}
 */
function readPerConversation(wanted, options) {
  const result = new Map();
  const deps = options.deps || {};
  const sqliteMod = resolveSqlite(deps);
  if (typeof sqliteMod?.DatabaseSync !== 'function' || !wanted.length) return result;
  const byDbKey = new Map();
  for (const item of wanted) {
    const list = byDbKey.get(item.dbKey) || [];
    list.push(item);
    byDbKey.set(item.dbKey, list);
  }
  for (const { dbPath, dbKey } of catpawDatabases({ home: options.home }, deps)) {
    const targets = byDbKey.get(dbKey);
    if (!targets) continue;
    const cachedDb = cacheFor(options.cache, dbPath);
    if (!cachedDb.stamp) continue;
    /** @type {any} */ let db;
    try {
      db = openDb(dbPath, sqliteMod);
      for (const item of targets) {
        if (cachedDb.entries.has(item.conversationId)) {
          const value = cachedDb.entries.get(item.conversationId);
          if (value != null) result.set(item.sessionId, value);
          continue;
        }
        let value;
        try { value = options.read(db, item.conversationId); } catch (_) { continue; }
        if (value == null) {
          cachedDb.entries.set(item.conversationId, null);
          continue;
        }
        cachedDb.entries.set(item.conversationId, value);
        result.set(item.sessionId, value);
      }
    } catch (_) {
      // A locked or unreadable database leaves every target for the next pass.
    } finally {
      try { db?.close(); } catch (_) {}
    }
  }
  return result;
}

/**
 * @param {Array<{ sessionId: string, conversationId: string, dbKey: string }>} wanted
 * @param {{ home?: string, deps?: Record<string, any> }} options
 */
function factsBySessionId(wanted, options) {
  const deps = options.deps || {};
  return readPerConversation(wanted, {
    home: options.home,
    deps,
    cache: deps.catpawFactsCache || factsCache,
    read: readConversationFacts
  });
}

/**
 * @param {Array<{ sessionId: string, conversationId: string, dbKey: string }>} wanted
 * @param {{ home?: string, deps?: Record<string, any> }} options
 * @returns {Map<string, AcceptedUsage[]>}
 */
function usageBySessionId(wanted, options) {
  const deps = options.deps || {};
  return readPerConversation(wanted, {
    home: options.home,
    deps,
    cache: deps.catpawUsageCache || usageCache,
    read: readAcceptedUsage
  });
}

/**
 * @param {string} sessionId
 * @param {{ home?: string, deps?: Record<string, any> }} options
 * @returns {{ found: boolean, rows: Array<{ role: string, payload: Record<string, any> | null, ms: number }> }}
 */
function readCatpawConversationMessages(sessionId, options = {}) {
  const parsed = parseCatpawSessionId(sessionId);
  if (!parsed) return { found: false, rows: [] };
  const deps = options.deps || {};
  const sqliteMod = resolveSqlite(deps);
  if (typeof sqliteMod?.DatabaseSync !== 'function') return { found: false, rows: [] };
  for (const { dbPath, dbKey } of catpawDatabases({ home: options.home }, deps)) {
    if (dbKey !== parsed.dbKey) continue;
    /** @type {any} */ let db;
    try {
      db = openDb(dbPath, sqliteMod);
      const rows = db.prepare(
        'SELECT role, payload, created_at_ms, updated_at_ms FROM ui_sdk_messages WHERE conversation_id = ? ORDER BY seq ASC'
      ).all(parsed.conversationId);
      return {
        found: rows.length > 0,
        rows: (/** @type {any[]} */ (rows)).map((row) => ({
          role: String(row?.role || ''),
          payload: parsePayload(row?.payload),
          ms: messageMsOf(row)
        }))
      };
    } catch (_) {
      return { found: false, rows: [] };
    } finally {
      try { db?.close(); } catch (_) {}
    }
  }
  return { found: false, rows: [] };
}

/** @param {unknown} value */
function rowCount(value) {
  const number = typeof value === 'number' ? value : NaN;
  return Number.isFinite(number) ? Math.round(number) : 0;
}

/**
 * Rewrites the scan's CatPaw rows onto the display names the client stamped on
 * each reply, in place. The parser labels a whole conversation with its
 * current selection, so a session that switched models mid-conversation is
 * summed under one synthetic id; the database holds the per-message truth the
 * parser itself summed. A row is split only when the accepted DB buckets for
 * the scan window reproduce its buckets exactly — totals can never move. When
 * they do not (a rotated or half-written database), a session whose window
 * used one display name is renamed to it and anything else keeps the scan's
 * label.
 * @param {any} json
 * @param {{ home?: string, sinceDay?: string, untilDay?: string, timeZone?: string, deps?: Record<string, any> }} options
 * @returns {number} rows renamed or split
 */
function correctCatpawScanModels(json, options = {}) {
  const entries = Array.isArray(json?.entries) ? json.entries : null;
  if (!entries) return 0;
  const wanted = [];
  /** @type {Map<any, { sessionId: string, conversationId: string, dbKey: string }>} */
  const partsByRow = new Map();
  for (const row of entries) {
    if (!row || typeof row !== 'object' || String(row.client || '') !== 'catpaw') continue;
    const parsed = parseCatpawSessionId(row.sessionId);
    if (!parsed) continue;
    const item = { sessionId: String(row.sessionId), ...parsed };
    wanted.push(item);
    partsByRow.set(row, item);
  }
  if (!wanted.length) return 0;
  const usageBySession = usageBySessionId(wanted, { home: options.home, deps: options.deps });
  if (!usageBySession.size) return 0;
  const sinceDay = String(options.sinceDay || '');
  const untilDay = String(options.untilDay || '');
  const timeZone = String(options.timeZone || '');
  let changed = 0;
  const next = [];
  for (const row of entries) {
    const item = partsByRow.get(row);
    const accepted = item ? usageBySession.get(item.sessionId) : null;
    if (!item || !accepted) { next.push(row); continue; }
    /** @type {Map<string, { input: number, output: number, cacheRead: number, cacheWrite: number, messages: number }>} */
    const buckets = new Map();
    for (const usage of accepted) {
      const day = dayKeyForMs(usage.ms, timeZone);
      if (sinceDay && (!day || day < sinceDay)) continue;
      if (untilDay && (!day || day > untilDay)) continue;
      const bucket = buckets.get(usage.model) || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, messages: 0 };
      bucket.input += usage.input;
      bucket.output += usage.output;
      bucket.cacheRead += usage.cacheRead;
      bucket.cacheWrite += usage.cacheWrite;
      bucket.messages += 1;
      buckets.set(usage.model, bucket);
    }
    if (!buckets.size) { next.push(row); continue; }
    let input = 0; let output = 0; let cacheRead = 0; let cacheWrite = 0; let messages = 0;
    for (const bucket of buckets.values()) {
      input += bucket.input; output += bucket.output;
      cacheRead += bucket.cacheRead; cacheWrite += bucket.cacheWrite; messages += bucket.messages;
    }
    const exact = input === rowCount(row.input) && output === rowCount(row.output)
      && cacheRead === rowCount(row.cacheRead) && cacheWrite === rowCount(row.cacheWrite)
      && (!Number.isSafeInteger(row.messageCount) || messages === row.messageCount);
    if (exact) {
      const named = [...buckets.entries()].filter(([model]) => model);
      if (named.length === 1 && buckets.size === 1) {
        row.model = named[0][0];
        changed += 1;
        next.push(row);
        continue;
      }
      if (named.length > 1 || (named.length === 1 && buckets.size > 1)) {
        for (const [model, bucket] of buckets) {
          next.push({
            ...row,
            ...(model ? { model } : {}),
            input: bucket.input,
            output: bucket.output,
            cacheRead: bucket.cacheRead,
            cacheWrite: bucket.cacheWrite,
            ...(Number.isSafeInteger(row.messageCount) ? { messageCount: bucket.messages } : {}),
            ...(row.performance && typeof row.performance === 'object' ? { performance: { ...row.performance } } : {})
          });
        }
        changed += 1;
        continue;
      }
      next.push(row);
      continue;
    }
    const names = [...buckets.keys()].filter(Boolean);
    if (names.length === 1) {
      row.model = names[0];
      changed += 1;
    }
    next.push(row);
  }
  if (changed) json.entries = next;
  return changed;
}

module.exports = {
  acceptedUsageOf,
  catpawDatabases,
  correctCatpawScanModels,
  databaseStamp,
  dayKeyForMs,
  factsBySessionId,
  isoFromStoredMs,
  messageMsOf,
  modelDisplayNameOf,
  parseCatpawSessionId,
  parsePayload,
  readCatpawConversationMessages,
  usageBySessionId
};
