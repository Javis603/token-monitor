// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { extractUsageFromTokscale } = require('../../usage');
const { localDayKey } = require('../../history');

// Grok Build after the Cursor merge stores the live session under
// ~/.grok/agent-host/sessions/<uuid>/ instead of
// ~/.grok/sessions/<cwd>/<id>/updates.jsonl. Tokscale still owns the old
// tree. This reader supplies the sessions that tree no longer receives.
//
// usage.json reports input and output as the billing total (input + output
// === totalTokens). cachedReadTokens and reasoningTokens are subsets, not
// extra buckets. Token Monitor's public grok shape is the opposite: input
// is the cache miss, output includes reasoning, and cache is separate, so
// input + cache + output === total. Convert at this boundary and nowhere else.

/** @type {Map<string, { stamp: string, value: JsonRecord | unknown[] | null }>} */
const jsonCache = new Map();
const JSON_CACHE_LIMIT = 2000;
/** @type {Map<string, { stamp: string, value: boolean }>} */
const nativeUsageCache = new Map();
const NATIVE_USAGE_CACHE_LIMIT = 1000;

const SESSION_DIR_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMBEDDED_USAGE_TURN = /^usage:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):/i;

/**
 * @typedef {Record<string, unknown>} JsonRecord
 * @typedef {{ input: number, output: number, cacheRead: number, cacheWrite: number, reasoning: number, total: number }} TokenBuckets
 * @typedef {{ model: string } & TokenBuckets} ModelBuckets
 * @typedef {{ projectId?: string, projectLabel?: string }} ProjectIdentity
 * @typedef {(cwd: string) => ProjectIdentity} ProjectIdentityFn
 * @typedef {{
 *   homeDir?: string,
 *   env?: NodeJS.ProcessEnv,
 *   now?: Date | number | string,
 *   allTimeSince?: string,
 *   sessionsDirs?: string[],
 *   customScanPaths?: { grok?: unknown },
 *   nativeSessionIds?: Set<string>,
 *   projectIdentity?: ProjectIdentityFn,
 *   readFileSync?: typeof fs.readFileSync
 * }} ReadOptions
 * @typedef {{
 *   id: string,
 *   dir: string,
 *   usage: JsonRecord | null,
 *   meta: JsonRecord | null,
 *   lastActive: string,
 *   projectIdentity?: ProjectIdentityFn,
 *   active: boolean
 * }} HostSession
 * @typedef {{
 *   client: string,
 *   provider: string,
 *   sessionId: string,
 *   model: string,
 *   totalTokens: number,
 *   inputTokens: number,
 *   outputTokens: number,
 *   reasoningTokens: number,
 *   cacheReadTokens: number,
 *   cacheWriteTokens: number,
 *   messageCount: number,
 *   startedAt: string,
 *   lastUsedAt: string,
 *   sessionTitle: string,
 *   unpricedTokens?: number,
 *   projectId?: string,
 *   projectLabel?: string
 * }} UsageRow
 * @typedef {{ sessions: Record<string, JsonRecord> }} UsagePeriod
 * @typedef {{
 *   client: string,
 *   modelId: string,
 *   tokens: { input: number, output: number, cacheRead: number, cacheWrite: number, reasoning: number },
 *   cost: number,
 *   messages: number,
 *   tokenComponentsAvailable: boolean,
 *   unpricedTokens: number
 * }} GraphClient
 */

/**
 * @param {string} home
 * @param {NodeJS.ProcessEnv} [env]
 */
function grokHomeDir(home, env = {}) {
  const explicit = typeof env.GROK_HOME === 'string' ? env.GROK_HOME.trim() : '';
  return explicit || path.join(home, '.grok');
}

/**
 * @param {string} home
 * @param {NodeJS.ProcessEnv} [env]
 */
function agentHostSessionsDir(home, env = {}) {
  return path.join(grokHomeDir(home, env), 'agent-host', 'sessions');
}

/** @param {unknown} value */
function count(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** @param {unknown} block @returns {TokenBuckets | null} */
function buckets(block) {
  if (!block || typeof block !== 'object') return null;
  const record = /** @type {JsonRecord} */ (block);
  const input = count(record.inputTokens);
  const output = count(record.outputTokens);
  const cacheRead = count(record.cachedReadTokens ?? record.cacheReadTokens ?? 0);
  const cacheWrite = count(record.cacheCreationTokens ?? record.cacheWriteTokens ?? 0);
  const reasoning = count(record.reasoningTokens ?? 0);
  if (input === null || output === null || cacheRead === null || cacheWrite === null || reasoning === null) return null;
  if (cacheRead + cacheWrite > input || reasoning > output) return null;
  const total = input + output;
  if (record.totalTokens != null && count(record.totalTokens) !== total) return null;
  return {
    input: input - cacheRead - cacheWrite,
    output: output - reasoning,
    cacheRead,
    cacheWrite,
    reasoning,
    total
  };
}

/** @param {unknown} value */
function isoTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '' : date.toISOString();
  }
  if (typeof value !== 'string' || !value.trim()) return '';
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : '';
}

/**
 * @param {string} file
 * @param {typeof fs.readFileSync} readFileSync
 * @returns {JsonRecord | unknown[] | null}
 */
function readJson(file, readFileSync) {
  let stamp = '';
  try {
    const stat = fs.statSync(file);
    stamp = `${stat.size}:${stat.mtimeMs}`;
  } catch (_) {
    // A missing file is an empty read, not a cached one.
  }
  const cached = stamp ? jsonCache.get(file) : null;
  if (cached && cached.stamp === stamp) return cached.value;
  /** @type {JsonRecord | unknown[] | null} */
  let value = null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (Array.isArray(parsed)) value = parsed;
    else if (parsed && typeof parsed === 'object') value = /** @type {JsonRecord} */ (parsed);
  } catch (_) {
    value = null;
  }
  if (stamp) {
    if (jsonCache.size >= JSON_CACHE_LIMIT) jsonCache.clear();
    jsonCache.set(file, { stamp, value });
  }
  return value;
}

/**
 * @param {string} file
 * @param {typeof fs.readFileSync} readFileSync
 */
function readText(file, readFileSync) {
  try {
    return readFileSync(file, 'utf8');
  } catch (_) {
    return '';
  }
}

/** @param {unknown} value */
function modelName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  return name ? name.slice(0, 128) : 'unknown';
}

/** @param {unknown} turnId */
function referencedSessionId(turnId) {
  if (typeof turnId !== 'string') return '';
  const embedded = EMBEDDED_USAGE_TURN.exec(turnId.trim());
  if (embedded) return embedded[1].toLowerCase();
  const bare = turnId.trim();
  return SESSION_DIR_NAME.test(bare) ? bare.toLowerCase() : '';
}

/** @param {unknown} turn @returns {ModelBuckets[] | null} */
function modelBuckets(turn) {
  const record = turn && typeof turn === 'object' ? /** @type {JsonRecord} */ (turn) : null;
  const usage = record && typeof record.modelUsage === 'object' && record.modelUsage ? /** @type {JsonRecord} */ (record.modelUsage) : null;
  if (usage && !Array.isArray(usage)) {
    /** @type {ModelBuckets[]} */
    const models = [];
    let malformed = false;
    for (const [name, block] of Object.entries(usage)) {
      const parsed = buckets(block);
      const model = modelName(name);
      if (!parsed || model === 'unknown') {
        malformed = true;
        break;
      }
      models.push({ model, ...parsed });
    }
    if (!malformed) {
      const whole = buckets(record);
      const sums = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 };
      for (const model of models) {
        sums.input += model.input;
        sums.output += model.output;
        sums.cacheRead += model.cacheRead;
        sums.cacheWrite += model.cacheWrite;
        sums.reasoning += model.reasoning;
        sums.total += model.total;
      }
      const componentsMatch = whole && /** @type {(keyof TokenBuckets)[]} */ (Object.keys(sums))
        .every((key) => sums[key] === whole[key]);
      if (models.length && whole && componentsMatch) return models;
    }
  }
  const whole = buckets(record);
  if (!whole || whole.total <= 0) return null;
  return [{ model: modelName(record?.primaryModelId), ...whole }];
}

/** @param {ReadOptions} options */
function sessionDirs(options) {
  if (Array.isArray(options.sessionsDirs)) return options.sessionsDirs.filter((dir) => typeof dir === 'string' && dir);
  const home = options.homeDir || os.homedir();
  const env = options.env || {};
  const dirs = [agentHostSessionsDir(home, env)];
  const custom = Array.isArray(options.customScanPaths?.grok) ? options.customScanPaths.grok : [];
  for (const scanPath of custom) {
    if (typeof scanPath !== 'string' || !scanPath.trim()) continue;
    dirs.push(agentHostDirForScanPath(scanPath));
  }
  return dirs;
}

/**
 * A configured Grok root may be the home, the legacy `sessions` tree, or the
 * agent-host sessions directory itself. The legacy tree's sibling is the
 * agent-host store, not a directory nested inside `sessions`.
 *
 * @param {string} scanPath
 */
function agentHostDirForScanPath(scanPath) {
  const resolved = path.resolve(scanPath.trim());
  const base = path.basename(resolved).toLowerCase();
  const parent = path.basename(path.dirname(resolved)).toLowerCase();
  if (base === 'sessions' && parent === 'agent-host') return resolved;
  if (base === 'sessions') return path.join(path.dirname(resolved), 'agent-host', 'sessions');
  return path.join(resolved, 'agent-host', 'sessions');
}

/** @param {unknown} value */
function positiveNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, value);
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return Math.max(0, parsed);
  }
  return 0;
}

/**
 * @param {unknown} value
 * @param {string[]} keys
 */
function valueAtPath(value, keys) {
  let current = value;
  for (const key of keys) {
    if (!current || typeof current !== 'object') return undefined;
    current = /** @type {JsonRecord} */ (current)[key];
  }
  return current;
}

/**
 * @param {JsonRecord} usage
 * @param {string[]} keys
 */
function usageCount(usage, keys) {
  for (const key of keys) {
    const value = positiveNumber(usage[key]);
    if (value > 0) return value;
  }
  return 0;
}

/** @param {unknown} value */
function hasTurnUsage(value) {
  const updateKind = valueAtPath(value, ['params', 'update', 'sessionUpdate']);
  if (typeof updateKind === 'string' && updateKind !== 'turn_completed') return false;
  const usage = valueAtPath(value, ['params', 'update', 'usage']);
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return false;
  const record = /** @type {JsonRecord} */ (usage);
  const rawInput = usageCount(record, ['inputTokens', 'input_tokens', 'promptTokens']);
  const rawOutput = usageCount(record, ['outputTokens', 'output_tokens', 'completionTokens']);
  let cacheRead = usageCount(record, ['cachedReadTokens', 'cacheReadTokens', 'cache_read_input_tokens']);
  const cacheWrite = usageCount(record, ['cachedWriteTokens', 'cacheWriteTokens', 'cacheCreationTokens', 'cache_creation_input_tokens']);
  let reasoning = usageCount(record, ['reasoningTokens', 'thoughtTokens', 'thinkingTokens']);
  const reportedValue = record.totalTokens ?? record.total_tokens;
  const reported = positiveNumber(reportedValue);
  let input = rawInput;
  let output = rawOutput;
  if (reportedValue == null || reported === rawInput + rawOutput) {
    cacheRead = Math.min(cacheRead, rawInput);
    reasoning = Math.min(reasoning, rawOutput);
    input = rawInput - cacheRead;
    output = rawOutput - reasoning;
  }
  return input > 0 || output > 0 || cacheRead > 0 || cacheWrite > 0 || reasoning > 0;
}

/** @param {unknown} value */
function hasPositiveTotalTokens(value) {
  for (const keys of [
    ['params', '_meta', 'totalTokens'],
    ['params', 'update', '_meta', 'totalTokens'],
    ['params', 'update', 'totalTokens'],
    ['params', 'totalTokens'],
    ['usage', 'totalTokens'],
    ['totalTokens']
  ]) {
    if (positiveNumber(valueAtPath(value, keys)) > 0) return true;
  }
  return false;
}

/** @param {string} file */
function updatesFileHasUsage(file) {
  let content;
  try { content = fs.readFileSync(file, 'utf8'); } catch (_) { return false; }
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line);
      if (hasTurnUsage(value) || hasPositiveTotalTokens(value)) return true;
    } catch (_) {}
  }
  return false;
}

/** @param {string} file */
function signalsFileHasUsage(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const record = /** @type {JsonRecord} */ (value);
    const before = positiveNumber(record.totalTokensBeforeCompaction);
    const total = positiveNumber(record.totalTokens);
    if (!Object.prototype.hasOwnProperty.call(record, 'contextTokensUsed')) return before + total > 0;
    return Math.max(total, before + positiveNumber(record.contextTokensUsed)) > 0;
  } catch (_) {
    return false;
  }
}

/** @param {string} file */
function fileStamp(file) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() ? `${stat.size}:${stat.mtimeMs}` : '';
  } catch (_) {
    return '';
  }
}

/** @param {string} sessionDir */
function hasReadableNativeUsage(sessionDir) {
  const updates = path.join(sessionDir, 'updates.jsonl');
  try {
    const stat = fs.statSync(updates);
    if (!stat.isFile() || stat.size === 0) return false;
    fs.accessSync(updates, fs.constants.R_OK);
  } catch (_) {
    return false;
  }
  const signals = path.join(sessionDir, 'signals.json');
  const stamp = `${fileStamp(updates)}|${fileStamp(signals)}`;
  const cached = nativeUsageCache.get(updates);
  if (cached && cached.stamp === stamp) return cached.value;
  const value = updatesFileHasUsage(updates) || signalsFileHasUsage(signals);
  if (nativeUsageCache.size < NATIVE_USAGE_CACHE_LIMIT || nativeUsageCache.has(updates)) {
    nativeUsageCache.set(updates, { stamp, value });
  }
  return value;
}

/**
 * Session directories Tokscale can already see, including ones outside the
 * all-time window. A directory name or transcript alone is not usage evidence:
 * Tokscale must be able to derive tokens from `updates.jsonl` or its sibling
 * `signals.json` before the same id stays out of this ledger.
 *
 * @param {string} grokHome
 */
function legacySessionIds(grokHome) {
  const ids = new Set();
  const root = path.join(grokHome, 'sessions');
  let workspaces;
  try { workspaces = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { return ids; }
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue;
    let sessions;
    try { sessions = fs.readdirSync(path.join(root, workspace.name), { withFileTypes: true }); } catch (_) { continue; }
    for (const session of sessions) {
      const id = session.name.trim().toLowerCase();
      const sessionDir = path.join(root, workspace.name, session.name);
      if (session.isDirectory() && id && hasReadableNativeUsage(sessionDir)) ids.add(id);
    }
  }
  return ids;
}

/** @param {string} scanPath */
function grokHomeForScanPath(scanPath) {
  const resolved = path.resolve(scanPath.trim());
  const base = path.basename(resolved).toLowerCase();
  const parent = path.basename(path.dirname(resolved)).toLowerCase();
  if (base === 'sessions' && parent === 'agent-host') return path.dirname(path.dirname(resolved));
  if (base === 'sessions') return path.dirname(resolved);
  return resolved;
}

/** @param {unknown} value */
function sinceMs(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (dateOnly) return new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3])).getTime();
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** @param {string} dir */
function canonicalDir(dir) {
  try { return fs.realpathSync(dir); } catch (_) { return path.resolve(dir); }
}

/** @param {string} root */
function listSessionDirs(root) {
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { return []; }
  return entries
    .filter((entry) => entry.isDirectory() && SESSION_DIR_NAME.test(entry.name))
    .map((entry) => path.join(root, entry.name));
}

/**
 * @param {string} file
 * @param {typeof fs.readFileSync} readFileSync
 */
function loadActiveIds(file, readFileSync) {
  const parsed = readJson(file, readFileSync);
  const rows = Array.isArray(parsed) ? parsed : [];
  const ids = new Set();
  for (const row of rows) {
    const record = row && typeof row === 'object' ? /** @type {JsonRecord} */ (row) : null;
    const id = typeof record?.session_id === 'string' ? record.session_id.trim() : '';
    if (SESSION_DIR_NAME.test(id)) ids.add(id.toLowerCase());
  }
  return ids;
}

/**
 * @param {string} dir
 * @param {typeof fs.readFileSync} readFileSync
 * @returns {HostSession | null}
 */
function loadSession(dir, readFileSync) {
  const id = path.basename(dir).toLowerCase();
  const usage = readJson(path.join(dir, 'usage.json'), readFileSync);
  const meta = readJson(path.join(dir, 'meta.json'), readFileSync);
  const usageRecord = usage && !Array.isArray(usage) ? usage : null;
  const metaRecord = meta && !Array.isArray(meta) ? meta : null;
  const claimed = typeof metaRecord?.sessionId === 'string' ? metaRecord.sessionId.trim().toLowerCase() : '';
  if (claimed && claimed !== id) return null;
  const usageClaimed = typeof usageRecord?.sessionId === 'string' ? usageRecord.sessionId.trim().toLowerCase() : '';
  if (usageClaimed && usageClaimed !== id) return null;
  return {
    id,
    dir,
    usage: usageRecord,
    meta: metaRecord,
    lastActive: isoTimestamp(readText(path.join(dir, 'grok-last-active-at'), readFileSync).trim()),
    active: false
  };
}

/** @param {HostSession} session */
function hasOwnUsage(session) {
  const turns = Array.isArray(session.usage?.turns) ? session.usage.turns : null;
  if (turns && turns.length) return turns.some((turn) => modelBuckets(turn));
  const rollup = session.usage && typeof session.usage.session === 'object' ? session.usage.session : null;
  return Boolean(buckets(rollup)?.total);
}

/** @param {JsonRecord | null} meta */
function workspacePath(meta) {
  const paths = Array.isArray(meta?.workspacePaths) ? meta.workspacePaths : [];
  const first = paths.find((value) => typeof value === 'string' && value.trim());
  return first ? first.trim() : '';
}

/**
 * @param {JsonRecord | null} meta
 * @param {ProjectIdentityFn | undefined} projectIdentity
 * @returns {ProjectIdentity}
 */
function projectFor(meta, projectIdentity) {
  if (typeof projectIdentity !== 'function') return {};
  try {
    const identity = projectIdentity(workspacePath(meta));
    return identity && typeof identity === 'object' ? identity : {};
  } catch (_) {
    return {};
  }
}

/**
 * @param {HostSession} session
 * @param {Set<string>} owners
 * @returns {UsageRow[]}
 */
function observationRows(session, owners) {
  const startedAt = isoTimestamp(session.meta?.createdAtMs) || isoTimestamp(session.usage?.updatedAt);
  const title = typeof session.meta?.title === 'string' ? session.meta.title : '';
  const project = projectFor(session.meta, session.projectIdentity);
  const turns = Array.isArray(session.usage?.turns) ? session.usage.turns : null;
  /** @type {UsageRow[]} */
  const kept = [];
  if (turns && turns.length) {
    for (const turn of turns) {
      const other = referencedSessionId(turn?.turnId);
      if (other && other !== session.id && owners.has(other)) continue;
      const at = isoTimestamp(turn?.endedAt) || isoTimestamp(session.usage?.updatedAt);
      const models = modelBuckets(turn);
      if (!at || !models) continue;
      models.forEach((model, index) => kept.push(rowFrom(session, model, at, startedAt, title, project, index === 0 ? 1 : 0)));
    }
    return kept;
  }
  const rollup = session.usage && typeof session.usage.session === 'object' && session.usage.session
    ? /** @type {JsonRecord} */ (session.usage.session) : null;
  const whole = buckets(rollup);
  const at = isoTimestamp(session.usage?.updatedAt) || session.lastActive || startedAt;
  if (!whole?.total || !at) return kept;
  kept.push(rowFrom(session, {
    model: modelName(rollup?.primaryModelId),
    ...whole
  }, at, startedAt, title, project, 1));
  return kept;
}

/**
 * @param {HostSession} session
 * @param {ModelBuckets} model
 * @param {string} at
 * @param {string} startedAt
 * @param {string} title
 * @param {ProjectIdentity} project
 * @param {number} messageCount
 * @returns {UsageRow}
 */
function rowFrom(session, model, at, startedAt, title, project, messageCount) {
  return {
    client: 'grok',
    provider: 'xai',
    sessionId: session.id,
    model: model.model,
    totalTokens: model.total,
    inputTokens: model.input,
    outputTokens: model.output,
    reasoningTokens: model.reasoning,
    cacheReadTokens: model.cacheRead,
    cacheWriteTokens: model.cacheWrite,
    messageCount,
    startedAt: startedAt || at,
    lastUsedAt: at,
    sessionTitle: title,
    ...(model.total > 0 ? { unpricedTokens: model.total } : {}),
    ...(project.projectId ? { projectId: project.projectId, projectLabel: project.projectLabel || '' } : {})
  };
}

/**
 * @param {HostSession} session
 * @param {UsageRow[]} rows
 */
function activityAt(session, rows) {
  const times = [session.lastActive, isoTimestamp(session.meta?.updatedAtMs), isoTimestamp(session.usage?.updatedAt)];
  for (const row of rows) times.push(row.lastUsedAt);
  let best = 0;
  let iso = '';
  for (const value of times) {
    const parsed = Date.parse(value || '');
    if (Number.isFinite(parsed) && parsed >= best) {
      best = parsed;
      iso = new Date(parsed).toISOString();
    }
  }
  return iso;
}

function emptyView() {
  const period = extractUsageFromTokscale({ entries: [] });
  return { today: period, month: period, allTime: period, graph: { contributions: [] }, sessionKeys: [] };
}

/**
 * @param {HostSession} session
 * @param {string} at
 * @param {ProjectIdentity} project
 */
function shellSession(session, at, project) {
  return {
    client: 'grok',
    sessionId: session.id,
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    costUsd: 0,
    messageCount: 0,
    startedAt: isoTimestamp(session.meta?.createdAtMs) || at,
    lastUsedAt: at,
    title: typeof session.meta?.title === 'string' ? session.meta.title : '',
    ...(session.meta?.isArchived === true ? { archived: true } : {}),
    ...(project.projectId ? { projectId: project.projectId, projectLabel: project.projectLabel || '' } : {})
  };
}

/** @param {ReadOptions} [options] */
function readGrokAgentHostView(options = {}) {
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) return emptyView();
  const readFileSync = options.readFileSync || fs.readFileSync;
  const nativeIds = new Set();
  if (options.nativeSessionIds instanceof Set) {
    for (const id of options.nativeSessionIds) {
      const normalized = String(id || '').trim().toLowerCase();
      if (normalized) nativeIds.add(normalized);
    }
  }
  const grokHomes = [grokHomeDir(options.homeDir || os.homedir(), options.env || {})];
  const customRoots = Array.isArray(options.customScanPaths?.grok) ? options.customScanPaths.grok : [];
  for (const scanPath of customRoots) {
    if (typeof scanPath === 'string' && scanPath.trim()) grokHomes.push(grokHomeForScanPath(scanPath));
  }
  for (const grokHome of grokHomes) {
    for (const id of legacySessionIds(grokHome)) nativeIds.add(id);
  }
  const seen = new Set();
  /** @type {HostSession[]} */
  const loaded = [];
  for (const root of sessionDirs(options)) {
    const canonical = canonicalDir(root);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    const activeIds = loadActiveIds(path.join(path.dirname(path.dirname(canonical)), 'active_sessions.json'), readFileSync);
    for (const dir of listSessionDirs(canonical)) {
      const session = loadSession(dir, readFileSync);
      if (!session || nativeIds.has(session.id) || loaded.some((item) => item.id === session.id)) continue;
      session.projectIdentity = options.projectIdentity;
      session.active = activeIds.has(session.id);
      loaded.push(session);
    }
  }
  const owners = new Set(nativeIds);
  for (const session of loaded) {
    if (hasOwnUsage(session)) owners.add(session.id);
  }
  /** @type {Map<string, UsageRow[]>} */
  const rowsBySession = new Map();
  /** @type {UsageRow[]} */
  const entries = [];
  for (const session of loaded) {
    const rows = observationRows(session, owners).filter((row) => {
      const at = Date.parse(row.lastUsedAt);
      return Number.isFinite(at) && at <= nowMs;
    });
    rowsBySession.set(session.id, rows);
    entries.push(...rows);
  }

  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  const since = sinceMs(options.allTimeSince);
  /** @type {Map<string, { date: string, clients: GraphClient[] }>} */
  const days = new Map();
  for (const row of entries) {
    const date = localDayKey(new Date(row.lastUsedAt));
    if (!days.has(date)) days.set(date, { date, clients: [] });
    const day = days.get(date);
    if (!day) continue;
    let model = day.clients.find((item) => item.modelId === row.model);
    if (!model) {
      model = {
        client: 'grok',
        modelId: row.model,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        cost: 0,
        messages: 0,
        tokenComponentsAvailable: true,
        unpricedTokens: 0
      };
      day.clients.push(model);
    }
    model.tokens.input += row.inputTokens;
    model.tokens.output += row.outputTokens;
    model.tokens.cacheRead += row.cacheReadTokens;
    model.tokens.cacheWrite += row.cacheWriteTokens;
    model.tokens.reasoning += row.reasoningTokens;
    model.messages += row.messageCount;
    model.unpricedTokens += row.totalTokens;
  }

  /** @param {number} start */
  function period(start) {
    const result = /** @type {UsagePeriod} */ (extractUsageFromTokscale({
      entries: entries.filter((row) => Date.parse(row.lastUsedAt) >= start)
    }));
    for (const session of loaded) {
      const at = activityAt(session, rowsBySession.get(session.id) || []);
      const atMs = Date.parse(at);
      if (!Number.isFinite(atMs) || atMs > nowMs || atMs < start) continue;
      const key = `grok:${session.id}`;
      const existing = result.sessions[key];
      if (existing) {
        const previous = typeof existing.lastUsedAt === 'string' ? existing.lastUsedAt : '';
        if (atMs > Date.parse(previous)) existing.lastUsedAt = at;
        if (session.meta?.isArchived === true) existing.archived = true;
        continue;
      }
      if (!session.active || session.meta?.isArchived === true) continue;
      result.sessions[key] = shellSession(session, at, projectFor(session.meta, options.projectIdentity));
    }
    return result;
  }

  const keys = new Set();
  for (const session of loaded) {
    if ((rowsBySession.get(session.id) || []).length || session.active) keys.add(`grok:${session.id}`);
  }
  return {
    today: period(todayStart),
    month: period(monthStart),
    allTime: period(since),
    graph: { contributions: [...days.values()] },
    sessionKeys: [...keys]
  };
}

module.exports = {
  agentHostSessionsDir,
  readGrokAgentHostView
};
