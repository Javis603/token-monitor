// @ts-check
'use strict';

/**
 * Fallback live context-window reader for Antigravity Desktop, IDE, and
 * unconfigured CLI conversations (`conversations/<id>.db`).
 *
 * Antigravity persists per-generation API usage in `gen_metadata` as a
 * serialized `GeneratorMetadata` protobuf (matching `tokscale`'s
 * `antigravity_cli.rs` layout), but does not record the model's full context
 * window there — its `chatModel.#9.#10.#4` field is the automatic compaction
 * threshold, which is separate from model capacity. Following Claude Code's
 * fallback pattern, occupancy comes from the newest generation's API prompt
 * counters (`input + cache_write + cache_read`, excluding output tokens) and
 * the window capacity is resolved from the generation's canonical model id.
 * Unrecognized models return `null` rather than guessing a denominator.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { antigravityCliDataDir } = require('../../clientSources');
const { normalizeCustomScanPaths } = require('../../customScanPaths');
const { normalizeSessionContext } = require('../../sessionContext');
const { discoverAntigravityAcpPaths } = require('./acpPaths');
const { antigravityDataRoots } = require('./selfSync');

/** @typedef {{ contextTokens: number, contextWindow: number }} SessionContext */
/** @typedef {{ stamp: string, context: SessionContext | null }} CachedContext */
/**
 * @typedef {{
 *   inputTokens: number,
 *   cacheWriteTokens: number,
 *   cacheReadTokens: number,
 *   contextTokens: number,
 *   model: string,
 *   modelEnum: string,
 *   displayLabel: string
 * }} ParsedGenMetadata
 */

const MAX_CACHE_ENTRIES = 256;
const MODEL_RECOVERY_LIMIT = 20;
const MAX_CUSTOM_ROOT_DEPTH = 8;
const MAX_CUSTOM_ROOT_DIRS = 512;
const PRUNED_CUSTOM_DIRS = new Set(['.git', '.hg', '.svn', 'node_modules', 'antigravity-backup']);
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]+$/;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MODEL_VERSION_END = '(?:$|[-@:\\[])';

const GEMINI_ONE_FIVE_PRO = /^gemini-1\.5-pro(?:$|[-@:])/;
const GEMINI_FOUR_NEON = /^gemini-4-neon(?:$|[-@:])/;
const GEMINI_ONE_MILLION = /^gemini-(?:1\.5-flash|[2-9](?:\.\d+)?|\d{2,}(?:\.\d+)?|pro|flash|ultra|exp)(?:$|[-@:])/;
const CLAUDE_NATIVE_ONE_MILLION = new RegExp(
  `^claude-(?:opus-(?:5${MODEL_VERSION_END}|4[.-](?:7|8)${MODEL_VERSION_END})`
  + `|sonnet-5${MODEL_VERSION_END}`
  + `|fable-5(?:[.-]1)?${MODEL_VERSION_END}`
  + `|mythos-(?:5(?:[.-]1)?${MODEL_VERSION_END}|preview${MODEL_VERSION_END}))`
);
const CLAUDE_VERIFIED_200K = new RegExp(
  `^claude-(?:3(?:[.-][57])?-(?:opus|sonnet|haiku)${MODEL_VERSION_END}`
  + `|(?:opus|sonnet|haiku)-(?:3(?:[.-][57])?|4(?:[.-][0-6])?)${MODEL_VERSION_END})`
);
const GPT_OSS_MODEL = /^gpt-oss(?:$|[-@:])/;

/**
 * Antigravity Gemini 4 route and placeholder aliases (kept local so loading
 * `watchPolicy.js` through `antigravity/sessionMetadata.js` never pulls
 * `src/shared/history.js` into the isolated watcher worker).
 * @type {ReadonlyMap<string, string>}
 */
const ANTIGRAVITY_MODEL_ALIASES = new Map([
  ['gemini-flash-worker-agy', 'gemini-4-hydrogen'],
  ['gemini-pro-orchestrator-neon', 'gemini-4-neon'],
  ['gemini-pro-orchestrator-g1-pro', 'gemini-4-argon'],
  ['gemini-pro-orchestrator-argon', 'gemini-4-argon'],
  ['gemini-pro-orchestrator', 'gemini-4-carbon'],
  ['model_placeholder_m669', 'gemini-4-hydrogen'],
  ['model_placeholder_m537', 'gemini-4-neon'],
  ['model_placeholder_m668', 'gemini-4-argon'],
  ['model_placeholder_m681', 'gemini-4-argon'],
  ['model_placeholder_m667', 'gemini-4-carbon'],
  ['model_placeholder_m532', 'gemini-4-neon'],
  ['model_placeholder_m533', 'gemini-4-neon'],
  ['model_placeholder_m534', 'gemini-4-neon'],
  ['model_placeholder_m535', 'gemini-4-neon'],
  ['model_placeholder_m525', 'gemini-4-hydrogen'],
  ['model_placeholder_m526', 'gemini-4-hydrogen'],
  ['model_placeholder_m527', 'gemini-4-hydrogen'],
  ['model_placeholder_m528', 'gemini-4-hydrogen'],
  ['model_placeholder_m427', 'gemini-4-carbon'],
  ['model_placeholder_m437', 'gemini-4-carbon'],
  ['model_placeholder_m438', 'gemini-4-carbon'],
  ['model_placeholder_m417', 'gemini-4-argon'],
  ['model_placeholder_m418', 'gemini-4-argon'],
  ['model_placeholder_m419', 'gemini-4-argon']
]);

/**
 * Verified Antigravity `#21` display labels used when `#19` is absent or holds
 * the generic `gemini-default` routing label (mirrors `tokscale`'s
 * `display_label_to_model_id`).
 * @type {ReadonlyMap<string, string>}
 */
const VERIFIED_DISPLAY_LABEL_MODELS = new Map([
  ['Gemini 3.5 Flash (Low)', 'gemini-3.5-flash-extra-low'],
  ['Gemini 3.5 Flash (Medium)', 'gemini-3.5-flash-medium'],
  ['Gemini 3.5 Flash (High)', 'gemini-3.5-flash-high']
]);

/** @type {Map<string, CachedContext>} */
const dbContextCache = new Map();

/** @param {string} filePath */
function fileStamp(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT' ? '' : null;
  }
}

/** @param {string} dbPath */
function databaseStamp(dbPath) {
  const main = fileStamp(dbPath);
  if (!main) return main;
  const wal = fileStamp(`${dbPath}-wal`);
  return wal === null ? null : `${main}|${wal}`;
}

/** @param {string} value */
function isRoutingModelLabel(value) {
  return value.trim().toLowerCase() === 'gemini-default';
}

/** @param {string} raw */
function canonicalAntigravityModel(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || isRoutingModelLabel(trimmed)) return '';
  return ANTIGRAVITY_MODEL_ALIASES.get(trimmed.toLowerCase()) || trimmed;
}

/**
 * Resolve the model's context window from a canonical Antigravity model id.
 * Returns `0` for unknown models so callers suppress the gauge instead of
 * showing a fabricated denominator.
 *
 * @param {string} model
 * @returns {number}
 */
function antigravityContextWindow(model) {
  const trimmed = String(model || '').trim().toLowerCase();
  if (!trimmed || isRoutingModelLabel(trimmed)) return 0;
  const withoutProvider = trimmed
    .replace(/^(?:(?:global|us|eu|apac|au|jp)\.)?(?:vertex-anthropic|anthropic|google|vertex|openai)\//, '')
    .replace(/^(?:(?:global|us|eu|apac|au|jp)\.)?anthropic\./, '');
  const stripped = canonicalAntigravityModel(withoutProvider).toLowerCase();
  if (!stripped || isRoutingModelLabel(stripped)) return 0;
  if (GEMINI_ONE_FIVE_PRO.test(stripped)) return 2_097_152;
  if (GEMINI_FOUR_NEON.test(stripped)) return 512_000;
  if (GEMINI_ONE_MILLION.test(stripped)) return 1_048_576;
  const hasOneMillionModifier = stripped.includes('[1m]');
  const claudeBase = hasOneMillionModifier ? stripped.replace(/\[1m\]/g, '') : stripped;
  if (CLAUDE_NATIVE_ONE_MILLION.test(claudeBase)) return 1_000_000;
  if (CLAUDE_VERIFIED_200K.test(claudeBase)) return hasOneMillionModifier ? 1_000_000 : 200_000;
  if (GPT_OSS_MODEL.test(stripped)) return 131_072;
  return 0;
}

/**
 * @param {Buffer} buf
 * @param {number} start
 * @returns {{ value: bigint, next: number } | null}
 */
function readVarint(buf, start) {
  let value = 0n;
  let shift = 0n;
  let pos = start;
  for (let count = 0; count < 10 && pos < buf.length; count += 1) {
    const byte = buf[pos++];
    if (count === 9 && byte > 1) return null;
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, next: pos };
    shift += 7n;
  }
  return null;
}

/**
 * Minimal protobuf wire walker. Calls `onField(field, wire, value)` for each
 * field; returns `false` if the buffer is truncated or uses an invalid wire type.
 *
 * @param {Buffer} buf
 * @param {(field: number, wire: number, value: bigint | Buffer | null) => void} onField
 * @returns {boolean}
 */
function walkProtoFields(buf, onField) {
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    if (!tag || tag.value <= 0n) return false;
    pos = tag.next;
    const field = Number(tag.value >> 3n);
    const wire = Number(tag.value & 7n);
    if (!Number.isSafeInteger(field) || field <= 0) return false;
    if (wire === 0) {
      const value = readVarint(buf, pos);
      if (!value) return false;
      pos = value.next;
      onField(field, wire, value.value);
    } else if (wire === 1) {
      if (pos + 8 > buf.length) return false;
      pos += 8;
      onField(field, wire, null);
    } else if (wire === 2) {
      const length = readVarint(buf, pos);
      if (!length || length.value > BigInt(buf.length - length.next)) return false;
      const len = Number(length.value);
      const slice = buf.subarray(length.next, length.next + len);
      pos = length.next + len;
      onField(field, wire, slice);
    } else if (wire === 5) {
      if (pos + 4 > buf.length) return false;
      pos += 4;
      onField(field, wire, null);
    } else {
      return false;
    }
  }
  return true;
}

/**
 * @param {bigint} value
 * @returns {number | null}
 */
function safeVarintTokenCount(value) {
  if (value < 0n || value > MAX_SAFE_BIGINT) return null;
  return Number(value);
}

/**
 * @param {Buffer} buf
 * @returns {{ inputTokens: number, cacheWriteTokens: number, cacheReadTokens: number } | null}
 */
function parseUsageStats(buf) {
  let inputTokens = 0;
  let cacheWriteTokens = 0;
  let cacheReadTokens = 0;
  let invalid = false;
  const ok = walkProtoFields(buf, (field, wire, value) => {
    if (wire !== 0 || typeof value !== 'bigint') return;
    if (field !== 2 && field !== 4 && field !== 5) return;
    const count = safeVarintTokenCount(value);
    if (count === null) {
      invalid = true;
      return;
    }
    if (field === 2) inputTokens = count;
    else if (field === 4) cacheWriteTokens = count;
    else if (field === 5) cacheReadTokens = count;
  });
  if (!ok || invalid) return null;
  return { inputTokens, cacheWriteTokens, cacheReadTokens };
}

/**
 * @param {Buffer} buf
 * @returns {{ key: string, value: string } | null}
 */
function parseStringMapEntry(buf) {
  let key = '';
  let value = '';
  const ok = walkProtoFields(buf, (field, wire, payload) => {
    if (wire !== 2 || !Buffer.isBuffer(payload)) return;
    if (field === 1) key = payload.toString('utf8');
    else if (field === 2) value = payload.toString('utf8');
  });
  return ok && key ? { key, value } : null;
}

/**
 * Parse one `gen_metadata.data` protobuf blob into its API prompt token
 * occupancy and model identifiers.
 *
 * @param {Uint8Array | Buffer | null | undefined} rawBlob
 * @returns {ParsedGenMetadata | null}
 */
function parseGenMetadataRow(rawBlob) {
  if (!(rawBlob instanceof Uint8Array) || rawBlob.byteLength === 0) return null;
  const buf = Buffer.isBuffer(rawBlob)
    ? rawBlob
    : Buffer.from(rawBlob.buffer, rawBlob.byteOffset, rawBlob.byteLength);

  /** @type {Buffer | null} */
  let chatModelBuf = null;
  if (!walkProtoFields(buf, (field, wire, value) => {
    if (field === 1 && wire === 2 && Buffer.isBuffer(value)) chatModelBuf = value;
  })) return null;
  if (!chatModelBuf) return null;

  /** @type {Buffer | null} */
  let usageBuf = null;
  let model = '';
  let modelEnum = '';
  let displayLabel = '';
  if (!walkProtoFields(chatModelBuf, (field, wire, value) => {
    if (wire !== 2 || !Buffer.isBuffer(value)) return;
    if (field === 4) usageBuf = value;
    else if (field === 19) model = value.toString('utf8').trim();
    else if (field === 20) {
      const entry = parseStringMapEntry(value);
      if (entry?.key === 'model_enum') modelEnum = entry.value.trim();
    } else if (field === 21) displayLabel = value.toString('utf8').trim();
  })) return null;

  const usage = usageBuf ? parseUsageStats(usageBuf) : null;
  if (usageBuf && !usage) return null;
  const inputTokens = usage?.inputTokens ?? 0;
  const cacheWriteTokens = usage?.cacheWriteTokens ?? 0;
  const cacheReadTokens = usage?.cacheReadTokens ?? 0;
  const contextTokens = inputTokens + cacheWriteTokens + cacheReadTokens;
  return {
    inputTokens,
    cacheWriteTokens,
    cacheReadTokens,
    contextTokens,
    model,
    modelEnum,
    displayLabel
  };
}

/** @param {ParsedGenMetadata} row */
function directCanonicalModel(row) {
  const fromResponse = canonicalAntigravityModel(row.model);
  if (fromResponse) return fromResponse;
  if (row.modelEnum) {
    const resolved = canonicalAntigravityModel(row.modelEnum);
    // Only trust `model_enum` when the alias table resolved it to a real model id.
    if (resolved && resolved.toLowerCase() !== row.modelEnum.trim().toLowerCase()) {
      return resolved;
    }
  }
  return '';
}

/**
 * Resolve the context window for a generation row, recovering from sibling rows
 * in the same conversation DB when a continuation turn omits `#19` (or carries
 * the generic `gemini-default` routing label).
 *
 * @param {ParsedGenMetadata} target
 * @param {ParsedGenMetadata[]} siblings
 * @returns {number}
 */
function resolveWindowWithSiblings(target, siblings) {
  const directModel = directCanonicalModel(target);
  if (directModel) return antigravityContextWindow(directModel);
  if (!target.displayLabel) return 0;

  /** @type {Map<string, number | null>} */
  const byDisplay = new Map();

  for (const row of siblings) {
    if (!row.displayLabel) continue;
    const canonical = directCanonicalModel(row);
    if (!canonical) continue;
    const window = antigravityContextWindow(canonical);
    if (!window) {
      byDisplay.set(row.displayLabel, null);
      continue;
    }
    if (!byDisplay.has(row.displayLabel)) byDisplay.set(row.displayLabel, window);
    else if (byDisplay.get(row.displayLabel) !== window) byDisplay.set(row.displayLabel, null);
  }

  const matched = byDisplay.get(target.displayLabel);
  if (typeof matched === 'number' && matched > 0) return matched;
  if (byDisplay.has(target.displayLabel)) return 0;
  const verified = VERIFIED_DISPLAY_LABEL_MODELS.get(target.displayLabel);
  return verified ? antigravityContextWindow(verified) : 0;
}

/**
 * Open a conversation SQLite database read-only without eagerly importing
 * `node:sqlite` at module load time (keeps non-Antigravity collectors warning-free).
 *
 * @param {string} dbPath
 * @param {any} sqliteMod
 */
function openReadOnlyDb(dbPath, sqliteMod) {
  const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 250');
    db.exec('PRAGMA query_only = ON');
    db.exec('PRAGMA temp_store = MEMORY');
    return db;
  } catch (error) {
    try { db.close(); } catch (_) {}
    throw error;
  }
}

/**
 * @param {string} dbPath
 * @param {any} sqliteMod
 * @param {Map<string, CachedContext>} cache
 * @param {string | null} [initialStamp]
 * @returns {{ ok: boolean, context: SessionContext | null }}
 */
function readConversationDbContext(dbPath, sqliteMod, cache, initialStamp) {
  const stamp = initialStamp !== undefined ? initialStamp : databaseStamp(dbPath);
  const cached = cache.get(dbPath);
  if (stamp === null) {
    return { ok: false, context: cached?.context ?? null };
  }
  if (!stamp) {
    cache.delete(dbPath);
    return { ok: true, context: null };
  }
  if (cached?.stamp === stamp) {
    return { ok: true, context: cached.context };
  }

  /** @type {any} */
  let db;
  /** @type {SessionContext | null} */
  let context = null;
  try {
    db = openReadOnlyDb(dbPath, sqliteMod);
    const hasTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gen_metadata'").get()
    );
    if (hasTable) {
      const latestRow = db.prepare('SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1').get();
      const latestParsed = latestRow ? parseGenMetadataRow(latestRow.data) : null;
      // A malformed latest row (e.g. corrupt or overflowing usage block) fails
      // closed rather than silently falling back to an older generation.
      if (latestParsed) {
        /** @type {ParsedGenMetadata | null} */
        let target = latestParsed.contextTokens > 0 ? latestParsed : null;
        /** @type {ParsedGenMetadata[]} */
        const parsedRows = [latestParsed];

        if (!target || !directCanonicalModel(target)) {
          const earlier = db.prepare('SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT ? OFFSET 1')
            .all(MODEL_RECOVERY_LIMIT - 1);
          for (const row of earlier) {
            const parsed = parseGenMetadataRow(row?.data);
            if (!parsed) continue;
            parsedRows.push(parsed);
            if (!target && parsed.contextTokens > 0) target = parsed;
          }
        }

        if (target && target.contextTokens > 0) {
          const contextWindow = resolveWindowWithSiblings(target, parsedRows);
          context = normalizeSessionContext({
            contextTokens: target.contextTokens,
            contextWindow
          });
        }
      }
    }
  } catch (_) {
    // Preserve any prior cached reading across transient SQLite busy/lock failures
    // without advancing the fingerprint, so the next tick retries cleanly.
    return { ok: false, context: cached?.context ?? null };
  } finally {
    try { db?.close(); } catch (_) {}
  }

  if (databaseStamp(dbPath) === stamp) {
    if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(dbPath)) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(dbPath, { stamp, context });
  }
  return { ok: true, context };
}

/**
 * Collect a custom scan root and its nested subdirectories so recursive
 * Antigravity roots (e.g. `<root>/profile/conversations/<id>.db`) resolve just
 * like `tokscale`'s extra-dir scanner.
 *
 * @param {string} rootDir
 * @param {string[]} out
 * @param {Set<string>} visitedCanonical
 */
function collectCustomScanSubdirs(rootDir, out, visitedCanonical) {
  /** @type {Array<{ dir: string, depth: number }>} */
  const queue = [{ dir: rootDir, depth: 0 }];
  while (queue.length > 0 && visitedCanonical.size < MAX_CUSTOM_ROOT_DIRS) {
    const current = queue.shift();
    if (!current) break;
    let canonical;
    try {
      const stat = fs.statSync(current.dir);
      if (!stat.isDirectory()) continue;
      canonical = fs.realpathSync(current.dir);
    } catch (_) {
      continue;
    }
    if (visitedCanonical.has(canonical)) continue;
    visitedCanonical.add(canonical);
    out.push(current.dir);
    if (current.depth >= MAX_CUSTOM_ROOT_DEPTH) continue;
    let entries;
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (PRUNED_CUSTOM_DIRS.has(entry.name)) continue;
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        queue.push({ dir: path.join(current.dir, entry.name), depth: current.depth + 1 });
      }
    }
  }
}

/**
 * Resolve candidate `conversations/` directories holding Antigravity `<id>.db`
 * files, ordered to match `antigravityConversationSummaryCandidates()`.
 *
 * @param {{
 *   home?: string,
 *   env?: NodeJS.ProcessEnv,
 *   useEnvRoot?: boolean,
 *   antigravityAcpPaths?: string[],
 *   customScanPaths?: any,
 *   platform?: NodeJS.Platform
 * }} [options]
 * @returns {string[]}
 */
function antigravityConversationDirs({
  home = os.homedir(),
  env = process.env,
  useEnvRoot = true,
  antigravityAcpPaths,
  customScanPaths,
  platform = process.platform
} = {}) {
  const dirs = [];
  if (useEnvRoot) {
    const explicit = typeof env.ANTIGRAVITY_HOME === 'string' ? env.ANTIGRAVITY_HOME.trim() : '';
    if (explicit) dirs.push(path.join(explicit, 'conversations'));
    const explicitData = typeof env.ANTIGRAVITY_DATA_DIR === 'string' ? env.ANTIGRAVITY_DATA_DIR.trim() : '';
    if (explicitData) dirs.push(path.join(explicitData, 'conversations'));
  }
  for (const root of antigravityDataRoots(home)) {
    if (path.basename(root) === 'antigravity-backup') continue;
    dirs.push(path.join(root, 'conversations'));
  }
  dirs.push(antigravityCliDataDir({ homeDir: home, env }));
  const acpDirs = Array.isArray(antigravityAcpPaths)
    ? antigravityAcpPaths
    : discoverAntigravityAcpPaths({ homeDir: home, env, useEnvRoot });
  dirs.push(...acpDirs);
  if (useEnvRoot && customScanPaths) {
    const normalized = normalizeCustomScanPaths(customScanPaths, { platform }).antigravity || [];
    /** @type {Set<string>} */
    const visited = new Set();
    for (const dir of normalized) {
      collectCustomScanSubdirs(dir, dirs, visited);
    }
  }
  return [...new Set(dirs)];
}

/**
 * Read live context readings from Antigravity `<sessionId>.db` files for the
 * supplied recent session ids.
 *
 * @param {Iterable<string>} sessionIds
 * @param {{
 *   sqlite?: any,
 *   home?: string,
 *   env?: NodeJS.ProcessEnv,
 *   useEnvRoot?: boolean,
 *   deps?: Record<string, any>
 * }} [options]
 * @returns {Map<string, SessionContext | null>}
 */
function readAntigravitySessionContexts(sessionIds, options = {}) {
  /** @type {Map<string, SessionContext | null>} */
  const readings = new Map();
  const deps = options.deps || {};
  const sqliteMod = options.sqlite;
  if (typeof sqliteMod?.DatabaseSync !== 'function') return readings;

  const ids = [...new Set(sessionIds || [])].filter((id) => typeof id === 'string' && SAFE_SESSION_ID.test(id));
  if (!ids.length) return readings;

  const dirs = antigravityConversationDirs({
    home: options.home,
    env: options.env,
    useEnvRoot: options.useEnvRoot,
    antigravityAcpPaths: deps.antigravityAcpPaths,
    customScanPaths: deps.customScanPaths,
    platform: deps.platform
  });
  const cache = deps.antigravityContextCache || dbContextCache;

  for (const sessionId of ids) {
    /** @type {SessionContext | null | undefined} */
    let fallbackReading;
    for (const dir of dirs) {
      const dbPath = path.join(dir, `${sessionId}.db`);
      const stamp = databaseStamp(dbPath);
      if (stamp === '') {
        cache.delete(dbPath);
        continue;
      }
      const { ok, context } = readConversationDbContext(dbPath, sqliteMod, cache, stamp);
      if (context) {
        readings.set(sessionId, context);
        fallbackReading = undefined;
        break;
      }
      if (ok && fallbackReading === undefined) {
        fallbackReading = null;
      }
    }
    if (!readings.has(sessionId) && fallbackReading !== undefined) {
      readings.set(sessionId, fallbackReading);
    }
  }
  return readings;
}

module.exports = {
  antigravityContextWindow,
  antigravityConversationDirs,
  parseGenMetadataRow,
  readAntigravitySessionContexts
};
