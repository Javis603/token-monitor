// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { additionalAntigravityExtensionDirs, antigravityCliDataDir } = require('../../clientSources');
const { normalizeCustomScanPaths } = require('../../customScanPaths');
const { openDb, resolveSqlite } = require('../../sqliteReadOnly');
const { inspectAntigravityAcpPaths } = require('./acpPaths');
const { antigravityDataRoots } = require('./selfSync');

const MAX_RECORD_BYTES = 16 * 1024 * 1024;
const MAX_TEXT_LENGTH = 8192;
const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;
const NO_TOKENS = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 });

/** @typedef {{ input: number, output: number, cacheRead: number, cacheWrite: number, reasoning: number, total: number }} Tokens */
/** @typedef {{ responseId: string, stepIndex?: number, timestamp: string, tokens: Tokens }} Generation */
/**
 * @typedef {{ kind: 'prompt', timestamp: string, text: string } |
 *   { kind: 'turn', timestamp: string, replyText: string, type?: 'usage', tokens: Tokens, tokensAvailable: boolean, tools: string[] }} SessionEvent
 */

const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * @param {string} home
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string[]} [acpPaths]
 */
function conversationRoots(home, env = {}, acpPaths) {
  const explicit = typeof env?.ANTIGRAVITY_HOME === 'string' ? env.ANTIGRAVITY_HOME.trim() : '';
  const explicitData = typeof env?.ANTIGRAVITY_DATA_DIR === 'string' ? env.ANTIGRAVITY_DATA_DIR.trim() : '';
  return [...new Set([
    ...(explicit ? [path.join(explicit, 'conversations')] : []),
    ...(explicitData ? [path.join(explicitData, 'conversations')] : []),
    antigravityCliDataDir({ homeDir: home, env }),
    ...antigravityDataRoots(home).map(root => path.join(root, 'conversations')),
    ...additionalAntigravityExtensionDirs({ homeDir: home, env }),
    ...(acpPaths ?? inspectAntigravityAcpPaths({ homeDir: home, env }).paths)
  ])];
}

/**
 * Inspect fixed source roots for copies of a conversation, distinguishing
 * confirmed absence (`ENOENT` / `ENOTDIR`) from permission or transient errors.
 * @param {string} sessionId
 * @param {string} home
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string[]} [acpPaths] ACP conversation directories already discovered by the caller.
 * @param {string[]} [roots]
 * @returns {{ files: string[], lookupFailed: boolean }}
 */
function inspectConversationDbs(sessionId, home, env, acpPaths, roots) {
  // Native conversation IDs are single UUID path segments.
  if (!SESSION_ID.test(sessionId)) return { files: [], lookupFailed: false };
  let lookupFailed = false;
  let searchRoots = roots;
  if (!searchRoots) {
    let resolvedAcpPaths = acpPaths;
    if (!resolvedAcpPaths) {
      const acpCheck = inspectAntigravityAcpPaths({ homeDir: home, env });
      resolvedAcpPaths = acpCheck.paths;
      lookupFailed = acpCheck.lookupFailed;
    }
    searchRoots = conversationRoots(home, env, resolvedAcpPaths);
  }
  const filename = sessionId + '.db';
  const files = new Set();
  for (const root of searchRoots) {
    try {
      const canonicalRoot = fs.realpathSync(root);
      const file = fs.realpathSync(path.join(canonicalRoot, filename));
      const relative = path.relative(canonicalRoot, file);
      if (relative.toLowerCase() === filename.toLowerCase() && fs.statSync(file).isFile()) files.add(file);
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : '';
      if (code !== 'ENOENT' && code !== 'ENOTDIR') lookupFailed = true;
    }
  }
  return { files: [...files], lookupFailed };
}

/**
 * Every copy of a conversation in the fixed source roots, in priority order.
 * Orca can copy a CLI conversation, and either copy can take new turns.
 * @param {string} sessionId
 * @param {string} home
 * @param {NodeJS.ProcessEnv} env
 * @param {string[]} [acpPaths] ACP conversation directories already discovered by the caller.
 * @param {string[]} [roots]
 * @returns {string[]}
 */
function resolveConversationDbs(sessionId, home, env, acpPaths, roots = conversationRoots(home, env, acpPaths)) {
  return inspectConversationDbs(sessionId, home, env, acpPaths, roots).files;
}

/**
 * @param {string} sessionId
 * @param {string} home
 * @param {NodeJS.ProcessEnv} env
 * @param {string[]} customRoots
 */
function resolveConversationDb(sessionId, home, env, customRoots) {
  if (!SESSION_ID.test(sessionId)) return '';
  const filename = sessionId + '.db';
  const [first] = resolveConversationDbs(sessionId, home, env);
  if (first) return first;

  // Tokscale searches additional user-configured source directories recursively.
  // Keep discovery bounded and do not traverse directory symlinks.
  let entriesLeft = 100_000;
  for (const root of customRoots) {
    const pending = [{ dir: root, depth: 0 }];
    while (entriesLeft > 0) {
      const next = pending.pop();
      if (!next) break;
      const { dir, depth } = next;
      try {
        const entries = fs.opendirSync(dir);
        try {
          for (let entry; entriesLeft > 0 && (entry = entries.readSync());) {
            entriesLeft--;
            if (entry.name === filename) {
              const file = path.join(dir, entry.name);
              if (entry.isFile()) return file;
              if (entry.isSymbolicLink()) {
                try {
                  if (fs.statSync(file).isFile()) return file;
                } catch (_) {
                  // A broken or inaccessible link must not hide other matches.
                }
              }
            }
            if (entry.isDirectory() && depth < 32) pending.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
          }
        } finally {
          entries.closeSync();
        }
      } catch (_) {
        // Configured storage may have gone offline.
      }
    }
  }
  return '';
}

/** @param {Uint8Array} bytes @param {number} offset */
function readVarint(bytes, offset) {
  let value = 0n;
  for (let shift = 0n; offset < bytes.length && shift <= 63n; shift += 7n) {
    const byte = bytes[offset++];
    if (shift === 63n && byte > 1) break;
    value |= BigInt(byte & 127) << shift;
    if (byte < 128) return { value, offset };
  }
  throw new RangeError('Incomplete or invalid protobuf varint');
}

/** @param {Uint8Array | undefined} bytes */
function protoFields(bytes) {
  /** @type {Map<number, bigint | Uint8Array>} */
  const fields = new Map();
  if (!bytes) return fields;
  let offset = 0;

  try {
    while (offset < bytes.length) {
      const key = readVarint(bytes, offset);
      const tag = Number(key.value);
      offset = key.offset;
      const number = Math.floor(tag / 8);
      if (number < 1 || number > 0x1fffffff) return new Map();
      const wire = tag % 8;
      if (wire === 0) {
        const value = readVarint(bytes, offset);
        offset = value.offset;
        if (!fields.has(number)) fields.set(number, value.value);
      } else if (wire === 2) {
        const size = readVarint(bytes, offset);
        const length = Number(size.value);
        offset = size.offset;
        if (length > bytes.length - offset) return new Map();
        if (!fields.has(number)) fields.set(number, bytes.subarray(offset, offset + length));
        offset += length;
      } else if (wire === 1 || wire === 5) {
        offset += wire === 1 ? 8 : 4;
      } else return new Map();
    }
    if (offset === bytes.length) return fields;
  } catch (_) {
    // Ignore fields from incomplete or malformed records.
  }
  return new Map();
}

/** @param {Map<number, bigint | Uint8Array>} fields @param {number} number */
function message(fields, number) {
  const value = fields.get(number);
  return protoFields(value instanceof Uint8Array ? value : undefined);
}

/** @param {unknown} value */
function text(value) {
  return value instanceof Uint8Array ? Buffer.from(value).toString('utf8').trim() : '';
}

/** @param {unknown} value */
function integer(value) {
  return typeof value === 'bigint' && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : undefined;
}

/** @param {Map<number, bigint | Uint8Array>} timestamp */
function isoTimestamp(timestamp) {
  const seconds = integer(timestamp.get(1));
  const nanos = integer(timestamp.get(2)) ?? 0;
  if (!seconds || nanos >= 1e9) return '';
  const date = new Date(seconds * 1000 + Math.floor(nanos / 1e6));
  return Number.isFinite(date.getTime()) ? date.toISOString() : '';
}

/** @param {Map<number, bigint | Uint8Array>} payload */
function userPrompt(payload) {
  const input = message(payload, 19);
  // The first user content part omits the trailing invocation metadata in #2.
  const content = text(message(input, 3).get(1)) || text(input.get(2));
  const wrapped = /(?:^|\r?\n)<USER_REQUEST>\s*([\s\S]*)<\/USER_REQUEST>(?:\s|$)/i.exec(content);
  return wrapped
    ? wrapped[1].replace(/^\[t3 [^\r\n\]]*\btask "[^"\r\n]+"[^\r\n\]]*\]\r?\n\s*/i, '').trim()
    : content;
}

/** @param {string} value */
function preview(value) {
  return value.length > MAX_TEXT_LENGTH ? value.slice(0, MAX_TEXT_LENGTH) + '…' : value;
}

/** @param {Uint8Array | undefined} bytes @returns {Generation | undefined} */
function parseGeneration(bytes) {
  // Same ModelUsageStats fields as Tokscale's Antigravity generation parser.
  const root = protoFields(bytes);
  const model = message(root, 1);
  const usage = message(model, 4);
  const input = integer(usage.get(2)) ?? 0;
  const reasoning = integer(usage.get(9)) ?? 0;
  const output = Math.max(integer(usage.get(3)) ?? 0, (integer(usage.get(10)) ?? 0) + reasoning);
  const cacheWrite = integer(usage.get(4)) ?? 0;
  const cacheRead = integer(usage.get(5)) ?? 0;
  const total = input + output + cacheRead + cacheWrite;
  if (!total || !Number.isSafeInteger(total)) return undefined;
  // Modern databases store the linked steps.idx as a scalar or packed varint.
  const ref = root.get(2);
  let stepIndex = integer(ref);
  if (ref instanceof Uint8Array) {
    try { stepIndex = integer(readVarint(ref, 0).value); } catch (_) { /* Missing or invalid link. */ }
  }
  const timestamp = isoTimestamp(message(message(model, 9), 4));
  return { responseId: text(usage.get(11)), stepIndex, timestamp, tokens: { input, output, cacheRead, cacheWrite, reasoning, total } };
}

/**
 * @param {string} file
 * @returns {string[] | null}
 */
function readUsageResponseIds(file) {
  const sqlite = resolveSqlite({});
  if (!sqlite) return null;
  try {
    const db = openDb(file, sqlite);
    try {
      const ids = [];
      for (const row of db.prepare('SELECT CASE WHEN length(data) <= ? THEN data END AS data FROM gen_metadata').iterate(MAX_RECORD_BYTES)) {
        if (!(row.data instanceof Uint8Array)) return null;
        const generation = parseGeneration(row.data);
        if (generation) ids.push(generation.responseId);
      }
      return ids;
    } finally {
      db.close();
    }
  } catch (_) {
    return null;
  }
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} file
 * @returns {SessionEvent[] | null}
 */
function readEvents(db, file) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('steps', 'gen_metadata', 'trajectory_metadata_blob')").all().map(row => row.name));
  if (!tables.has('steps')) return null;
  const trajectory = tables.has('trajectory_metadata_blob')
    ? db.prepare('SELECT data FROM trajectory_metadata_blob WHERE length(data) <= ? LIMIT 1').get(MAX_RECORD_BYTES)?.data
    : undefined;
  const sessionTimestamp = isoTimestamp(message(protoFields(trajectory instanceof Uint8Array ? trajectory : undefined), 2))
    || fs.statSync(file).mtime.toISOString();

  /** @type {Map<number, Generation>} */
  const byIndex = new Map();
  /** @type {Map<string, Generation>} */
  const byResponse = new Map();
  /** @type {Map<number, Generation | null>} */
  const byStep = new Map();
  if (tables.has('gen_metadata')) {
    for (const row of db.prepare('SELECT idx, data FROM gen_metadata WHERE length(data) <= ? ORDER BY idx').iterate(MAX_RECORD_BYTES)) {
      if (!(row.data instanceof Uint8Array) || typeof row.idx !== 'number') continue;
      const generation = parseGeneration(row.data);
      if (!generation) continue;
      const existing = byResponse.get(generation.responseId);
      const canonical = existing || generation;
      byIndex.set(row.idx, canonical);
      if (generation.stepIndex !== undefined) {
        const prior = byStep.get(generation.stepIndex);
        byStep.set(generation.stepIndex, prior === undefined || prior === canonical ? canonical : null);
      }
      if (generation.responseId && !existing) byResponse.set(generation.responseId, generation);
    }
  }

  /** @type {SessionEvent[]} */
  const events = [];
  /** @type {Map<Generation, Extract<SessionEvent, { kind: 'turn' }>>} */
  const assigned = new Map();
  const hasMetadata = db.prepare("SELECT 1 FROM pragma_table_info('steps') WHERE name = 'metadata' COLLATE NOCASE").get();
  const metadataColumn = hasMetadata ? 'metadata' : 'NULL';
  const steps = db.prepare(`SELECT idx, step_type,
    CASE WHEN length(${metadataColumn}) <= $limit THEN ${metadataColumn} END AS metadata,
    CASE WHEN length(step_payload) <= $limit THEN step_payload END AS step_payload,
    length(step_payload) > $limit OR length(${metadataColumn}) > $limit AS oversized
    FROM steps WHERE step_type IN (?, ?) ORDER BY idx`);
  for (const row of steps.iterate({ $limit: MAX_RECORD_BYTES }, USER_INPUT, PLANNER_RESPONSE)) {
    if (row.oversized) {
      // Skipping a user step would attach its following reply to the wrong prompt.
      throw Object.assign(new Error('Session detail record exceeds 16 MiB'), { code: 'SESSION_DETAIL_LINE_TOO_LARGE' });
    }
    const payload = protoFields(row.step_payload instanceof Uint8Array ? row.step_payload : undefined);
    const metadata = row.metadata instanceof Uint8Array ? protoFields(row.metadata) : message(payload, 5);
    const timestamp = isoTimestamp(message(metadata, 1));
    if (row.step_type === USER_INPUT) {
      const prompt = userPrompt(payload);
      if (prompt) events.push({ kind: 'prompt', timestamp, text: preview(prompt) });
      continue;
    }

    const response = message(payload, 20);
    const replyText = text(response.get(8)) || text(response.get(1));
    const responseId = text(message(metadata, 9).get(11));
    const generationIndex = integer(message(metadata, 20).get(3));
    const indexed = generationIndex === undefined ? undefined : byIndex.get(generationIndex);
    // Prefer exact response IDs, followed by the generation's native step link.
    // An older step can also name the generation index.
    const linked = typeof row.idx === 'number' ? byStep.get(row.idx) : undefined;
    const match = byResponse.get(responseId)
      ?? [linked, indexed].find(candidate => candidate && (!responseId || !candidate.responseId));
    const previous = match && assigned.get(match);
    const takesUsage = match && (!previous || (replyText && !previous.replyText));
    if (!replyText && !takesUsage) continue;
    /** @type {Extract<SessionEvent, { kind: 'turn' }>} */
    const turn = {
      kind: 'turn', timestamp: takesUsage ? match.timestamp || timestamp || sessionTimestamp : timestamp,
      replyText: preview(replyText), ...(replyText ? {} : { type: 'usage' }),
      tokens: takesUsage ? match.tokens : NO_TOKENS, tokensAvailable: Boolean(takesUsage), tools: []
    };
    if (takesUsage) {
      // If the same generation was first seen on a textless step, transfer
      // usage to the reply and remove the provisional row.
      if (previous) previous.tokensAvailable = false;
      assigned.set(match, turn);
    }
    events.push(turn);
  }
  return events.filter(event => event.kind === 'prompt' || event.replyText || event.tokensAvailable);
}

/**
 * @param {{ sessionId: string, home?: string, env?: NodeJS.ProcessEnv, useEnvRoots?: boolean, customScanPaths?: unknown }} options
 * @returns {{ found: boolean, events: SessionEvent[], error?: 'read-failed' | 'line-too-large' }}
 */
function readAntigravitySessionEvents({ sessionId, home = os.homedir(), env = process.env, useEnvRoots, customScanPaths }) {
  const configured = /** @type {Record<string, string[]>} */ (normalizeCustomScanPaths(customScanPaths));
  const customRoots = useEnvRoots === false ? [] : configured.antigravity ?? [];
  const file = resolveConversationDb(sessionId, home, useEnvRoots === false ? {} : env, customRoots);
  if (!file) return { found: false, events: [] };
  const sqlite = resolveSqlite({});
  if (!sqlite) return { found: false, events: [], error: 'read-failed' };
  try {
    const db = openDb(file, sqlite);
    try {
      // Both tables must reflect the same snapshot of the running conversation.
      db.exec('BEGIN');
      const events = readEvents(db, file);
      return { found: events !== null, events: events ?? [] };
    } finally {
      db.close();
    }
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : '';
    if (code === 'ENOENT') return { found: false, events: [] };
    return { found: false, events: [], error: code === 'SESSION_DETAIL_LINE_TOO_LARGE' ? 'line-too-large' : 'read-failed' };
  }
}

module.exports = { PLANNER_RESPONSE, conversationRoots, inspectConversationDbs, readAntigravitySessionEvents, readUsageResponseIds, resolveConversationDbs };
