// @ts-check
'use strict';

// Step Code (StepFun's coding agent) transcripts are pi-style JSONL files.
// Assistant turns carry their own `usage` block:
//   input      uncached prompt tokens
//   output     generated tokens, already including `reasoning`
//   cacheRead  cache-hit prompt tokens
//   cacheWrite cache-write prompt tokens
//   reasoning  subset of `output` (never additive)
//   totalTokens input + output + cacheRead + cacheWrite
//
// The store is scanned natively here rather than through tokscale because
// upstream has no Step Code client. `mergeStepCodeScanResult()` folds the
// synthesized report into tokscale's JSON shape before the collector decodes
// it, so anchors, watch partitions, native ranges, session titles and the
// History graph keep their existing pipeline.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { STEPCODE_CLIENT, resolveStepCodeSessionsDir } = require('./paths');

const MAX_FILES = 10_000;
const MAX_DEPTH = 4;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_SAFE_TOKENS = Number.MAX_SAFE_INTEGER;
const MAX_PRICING_LOOKUPS = 4;
const PRICING_TTL_MS = 5 * 60 * 1000;
const PRICING_RETRY_MS = 30 * 1000;

/** @typedef {{ key: string, atMs: number, model: string, provider: string, input: number, output: number, cacheRead: number, cacheWrite: number, reasoning: number, cost: number }} StepCodeRecord */
/** @typedef {{ sessionId: string, cwd: string, title: string, parentSessionId: string, startedAtMs: number, records: StepCodeRecord[] }} StepCodeFile */
/** @typedef {{ sessionId: string, cwd: string, title: string, parentSessionId: string, startedAtMs: number, records: StepCodeRecord[] }} StepCodeSession */
/** @typedef {{ since?: string, until?: string, month?: string, today?: boolean, day?: string, timeZone?: string }} StepCodeRange */
/** @typedef {{ entries: any[], sessions: any[], workspaces: any[], totalInput: number, totalOutput: number, totalCacheRead: number, totalCacheWrite: number, totalMessages: number, totalCost: number, processingTimeMs: number }} StepCodeReport */

/** @type {Map<string, { stamp: string, file: StepCodeFile | null }>} */
const fileCache = new Map();
/** @type {Map<string, { pricing: any, until: number }>} */
const pricingCache = new Map();
/** @type {Map<string, Intl.DateTimeFormat>} */
const dayFormatters = new Map();

/** @param {unknown} value */
function nonEmpty(value) {
  return String(value ?? '').trim();
}

/** @param {unknown} value */
function numeric(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

/** @param {unknown} value */
function tokenCount(value) {
  if (value === undefined || value === null) return 0;
  const parsed = numeric(value);
  if (parsed < 0 || parsed > MAX_SAFE_TOKENS) return null;
  return Math.floor(parsed);
}

/** @param {unknown} value */
function timestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

/** @param {number} value */
function iso(value) {
  return Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : '';
}

/** @param {number} value */
function roundCost(value) {
  return Math.round(value * 1e10) / 1e10;
}

/** @param {string} timeZone */
function formatterFor(timeZone) {
  const key = timeZone || 'UTC';
  let formatter = dayFormatters.get(key);
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: key, year: 'numeric', month: '2-digit', day: '2-digit'
      });
    } catch (_) {
      formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit'
      });
    }
    dayFormatters.set(key, formatter);
  }
  return formatter;
}

/**
 * Local calendar day key (`YYYY-MM-DD`) in the requested bucket timezone.
 * @param {number} atMs
 * @param {string} [timeZone]
 */
function stepCodeDayKey(atMs, timeZone) {
  const parts = formatterFor(timeZone || 'UTC').formatToParts(new Date(atMs));
  let year = '';
  let month = '';
  let day = '';
  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
  }
  return `${year}-${month}-${day}`;
}

/**
 * @param {string} root
 * @param {number} depth
 * @param {string[]} found
 */
function listJsonlFiles(root, depth, found) {
  if (depth > MAX_DEPTH || found.length >= MAX_FILES) return;
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (_) {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (found.length >= MAX_FILES) return;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      listJsonlFiles(full, depth + 1, found);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      found.push(full);
    }
  }
}

/** @param {string} file */
function fallbackSessionId(file) {
  const base = path.basename(file, '.jsonl');
  const stripped = base.replace(/^\d{4}-\d{2}-\d{2}T[^_]*_/, '');
  return stripped || base;
}

/**
 * Parses one transcript file. Returns null for unreadable or oversized files.
 * @param {string} file
 * @returns {StepCodeFile | null}
 */
function parseStepCodeFile(file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (_) {
    return null;
  }
  if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
  const stamp = `${stat.size}:${stat.mtimeMs}`;
  const cached = fileCache.get(file);
  if (cached?.stamp === stamp) return cached.file;

  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (_) {
    return null;
  }
  const lines = text.split('\n');
  let sessionId = '';
  let cwd = '';
  let title = '';
  let parentSessionId = '';
  let startedAtMs = 0;
  let lastModel = '';
  /** @type {StepCodeRecord[]} */
  const records = [];
  const fileBase = path.basename(file);

  for (let index = 0; index < lines.length; index += 1) {
    let line = lines[index].trim();
    if (index === 0) line = line.replace(/^\uFEFF/, '');
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch (_) {
      continue;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const type = entry.type;
    if (type === 'session') {
      if (!sessionId && nonEmpty(entry.id)) sessionId = nonEmpty(entry.id);
      if (!cwd && nonEmpty(entry.cwd)) cwd = nonEmpty(entry.cwd);
      if (!startedAtMs) startedAtMs = timestampMs(entry.timestamp);
      continue;
    }
    if (type === 'session_info') {
      const name = nonEmpty(entry.name);
      if (name) title = name;
      continue;
    }
    if (type === 'model_change') {
      const model = nonEmpty(entry.modelId);
      if (model) lastModel = model;
      continue;
    }
    if (type === 'custom') {
      if (entry.customType !== 'step.activity_capabilities') continue;
      const data = entry.data && typeof entry.data === 'object' ? entry.data : {};
      const parent = nonEmpty(data.parentSessionId);
      if (parent) parentSessionId = parent;
      continue;
    }
    if (type !== 'message') continue;
    const message = entry.message && typeof entry.message === 'object' ? entry.message : null;
    if (!message || message.role !== 'assistant') continue;
    const usage = message.usage && typeof message.usage === 'object' ? message.usage : null;
    if (!usage) continue;
    const input = tokenCount(usage.input);
    const output = tokenCount(usage.output);
    const cacheRead = tokenCount(usage.cacheRead);
    const cacheWrite = tokenCount(usage.cacheWrite);
    const reasoning = tokenCount(usage.reasoning);
    if (input === null || output === null || cacheRead === null || cacheWrite === null || reasoning === null) continue;
    if (input + output + cacheRead + cacheWrite <= 0) continue;
    const reported = usage.cost && typeof usage.cost === 'object'
      ? numeric(usage.cost.total)
      : numeric(usage.cost);
    const cost = reported > 0 ? reported : 0;
    const atMs = timestampMs(entry.timestamp)
      || timestampMs(message.timestamp)
      || startedAtMs
      || Math.floor(stat.mtimeMs)
      || 0;
    const model = nonEmpty(message.model) || lastModel || 'unknown';
    const provider = nonEmpty(message.provider) || 'step';
    const key = nonEmpty(entry.id) || nonEmpty(message.responseId) || `${fileBase}:${index + 1}`;
    records.push({ key, atMs, model, provider, input, output, cacheRead, cacheWrite, reasoning, cost });
  }

  const fileResult = {
    sessionId: sessionId || fallbackSessionId(file),
    cwd,
    title,
    parentSessionId,
    startedAtMs: startedAtMs || (records.length ? Math.min(...records.map((record) => record.atMs)) : 0),
    records
  };
  fileCache.set(file, { stamp, file: fileResult });
  if (fileCache.size > MAX_FILES * 2) {
    const keep = new Set();
    for (const key of fileCache.keys()) {
      if (keep.size < MAX_FILES) keep.add(key);
    }
    for (const key of fileCache.keys()) {
      if (!keep.has(key)) fileCache.delete(key);
    }
  }
  return fileResult;
}

/**
 * Loads and deduplicates every Step Code session under the resolved store.
 * A copied transcript prefix keeps its original message node ids, so the
 * earliest-started session owns each copied assistant turn and later copies add
 * only their new turns.
 * @param {{ homeDir?: string, env?: Record<string, string | undefined>, platform?: string, customScanPaths?: Record<string, string[] | undefined> }} [options]
 * @returns {StepCodeSession[]}
 */
function loadStepCodeSessions(options = {}) {
  const env = options.env || {};
  const platform = options.platform || process.platform;
  const homeDir = nonEmpty(options.homeDir) || nonEmpty(env.HOME) || os.homedir();
  const roots = [resolveStepCodeSessionsDir({ homeDir, env, platform })];
  const configuredCustom = options.customScanPaths?.[STEPCODE_CLIENT];
  const custom = Array.isArray(configuredCustom) ? configuredCustom : [];
  for (const dir of custom) {
    const resolved = nonEmpty(dir);
    if (resolved && path.isAbsolute(resolved)) roots.push(resolved);
  }
  const files = [];
  const seenFiles = new Set();
  for (const root of roots) {
    /** @type {string[]} */
    const found = [];
    listJsonlFiles(root, 0, found);
    for (const file of found) {
      if (seenFiles.has(file)) continue;
      seenFiles.add(file);
      files.push(file);
    }
  }
  files.sort();
  const parsedFiles = files
    .map((file) => parseStepCodeFile(file))
    .filter((parsed) => parsed !== null)
    .sort((left, right) => (
      (left.startedAtMs || Infinity) - (right.startedAtMs || Infinity)
      || left.sessionId.localeCompare(right.sessionId)
    ));

  /** @type {Map<string, StepCodeSession>} */
  const sessions = new Map();
  const seenMessageKeys = new Set();
  for (const parsed of parsedFiles) {
    let session = sessions.get(parsed.sessionId);
    if (!session) {
      session = {
        sessionId: parsed.sessionId,
        cwd: parsed.cwd,
        title: parsed.title,
        parentSessionId: parsed.parentSessionId,
        startedAtMs: parsed.startedAtMs,
        records: []
      };
      sessions.set(parsed.sessionId, session);
    } else {
      if (parsed.cwd && !session.cwd) session.cwd = parsed.cwd;
      if (parsed.title) session.title = parsed.title;
      if (parsed.parentSessionId && !session.parentSessionId) session.parentSessionId = parsed.parentSessionId;
      if (parsed.startedAtMs && (!session.startedAtMs || parsed.startedAtMs < session.startedAtMs)) {
        session.startedAtMs = parsed.startedAtMs;
      }
    }
    for (const record of parsed.records) {
      if (seenMessageKeys.has(record.key)) continue;
      seenMessageKeys.add(record.key);
      session.records.push(record);
    }
  }
  return [...sessions.values()].filter((session) => session.records.length > 0);
}

/**
 * @param {{ input: number, output: number, cacheRead: number, cacheWrite: number }} usage
 * @param {any} pricing
 */
function estimatedCost(usage, pricing) {
  if (!pricing || typeof pricing !== 'object') {
    return { cost: 0, unpricedTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite };
  }
  let cost = 0;
  let unpricedTokens = 0;
  for (const [field, rateKey] of /** @type {[keyof typeof usage, string][]} */ ([
    ['input', 'inputCostPerToken'],
    ['cacheRead', 'cacheReadInputTokenCost'],
    ['cacheWrite', 'cacheCreationInputTokenCost'],
    ['output', 'outputCostPerToken']
  ])) {
    const tokens = usage[field];
    if (!tokens) continue;
    const rate = pricing[rateKey];
    if (Number.isFinite(rate) && rate >= 0) cost += tokens * rate;
    else unpricedTokens += tokens;
  }
  return { cost, unpricedTokens };
}

/** @param {StepCodeRange & { day?: string }} range @param {string} day */
function dayInRange(day, range) {
  if (range.day) return day === range.day;
  if (range.month) return day.startsWith(`${range.month}-`);
  if (range.since && day < range.since) return false;
  if (range.until && day > range.until) return false;
  return true;
}

/**
 * @param {StepCodeSession[]} sessions
 * @param {StepCodeRange & { pricingByModel?: Record<string, any> }} [options]
 * @returns {StepCodeReport}
 */
function buildStepCodeReport(sessions, options = {}) {
  const timeZone = options.timeZone || 'UTC';
  const pricingByModel = options.pricingByModel || {};
  const entries = [];
  const sessionRows = [];
  const workspaces = new Map();
  let totalInput = 0;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let totalMessages = 0;
  let totalCost = 0;

  for (const session of sessions) {
    /** @type {Map<string, { model: string, provider: string, input: number, output: number, cacheRead: number, cacheWrite: number, reasoning: number, cost: number, unpriced: number, messages: number, firstMs: number, lastMs: number }>} */
    const groups = new Map();
    let sessionFirst = Infinity;
    let sessionLast = -Infinity;
    for (const record of session.records) {
      const day = stepCodeDayKey(record.atMs, timeZone);
      if (!dayInRange(day, options)) continue;
      if (record.atMs < sessionFirst) sessionFirst = record.atMs;
      if (record.atMs > sessionLast) sessionLast = record.atMs;
      let group = groups.get(record.model);
      if (!group) {
        group = {
          model: record.model,
          provider: record.provider,
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          reasoning: 0,
          cost: 0,
          unpriced: 0,
          messages: 0,
          firstMs: record.atMs,
          lastMs: record.atMs
        };
        groups.set(record.model, group);
      }
      const total = record.input + record.output + record.cacheRead + record.cacheWrite;
      const priced = record.cost > 0
        ? { cost: record.cost, unpricedTokens: 0 }
        : estimatedCost(record, pricingByModel[record.model.toLowerCase()]);
      group.input += record.input;
      group.output += record.output;
      group.cacheRead += record.cacheRead;
      group.cacheWrite += record.cacheWrite;
      group.reasoning += record.reasoning;
      group.cost += priced.cost;
      group.unpriced += Math.min(total, priced.unpricedTokens);
      group.messages += 1;
      if (record.atMs < group.firstMs) group.firstMs = record.atMs;
      if (record.atMs > group.lastMs) group.lastMs = record.atMs;
    }
    if (groups.size === 0) continue;

    for (const group of groups.values()) {
      const totalTokens = group.input + group.output + group.cacheRead + group.cacheWrite;
      const cost = roundCost(group.cost);
      entries.push({
        client: STEPCODE_CLIENT,
        provider: group.provider,
        sessionId: session.sessionId,
        model: group.model,
        input: group.input,
        output: group.output,
        cacheRead: group.cacheRead,
        cacheWrite: group.cacheWrite,
        reasoning: group.reasoning,
        totalTokens,
        cost,
        ...(group.unpriced > 0 ? { unpricedTokens: group.unpriced } : {}),
        messages: group.messages,
        startedAt: iso(group.firstMs),
        lastUsedAt: iso(group.lastMs),
        ...(session.title ? { sessionTitle: session.title } : {}),
        ...(session.cwd ? { workspaceKey: session.cwd } : {})
      });
      totalInput += group.input;
      totalOutput += group.output;
      totalCacheRead += group.cacheRead;
      totalCacheWrite += group.cacheWrite;
      totalMessages += group.messages;
      totalCost += cost;
    }
    sessionRows.push({
      client: STEPCODE_CLIENT,
      sessionId: session.sessionId,
      ...(session.title ? { title: session.title } : {}),
      ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
      firstActiveMs: Number.isFinite(sessionFirst) ? sessionFirst : 0,
      lastActiveMs: Number.isFinite(sessionLast) ? sessionLast : 0
    });
    if (session.cwd) {
      workspaces.set(session.cwd, {
        workspaceKey: session.cwd,
        path: session.cwd,
        label: path.basename(session.cwd) || session.cwd
      });
    }
  }

  return {
    entries,
    sessions: sessionRows,
    workspaces: [...workspaces.values()],
    totalInput,
    totalOutput,
    totalCacheRead,
    totalCacheWrite,
    totalMessages,
    totalCost: roundCost(totalCost),
    processingTimeMs: 0
  };
}

/**
 * Builds tokscale's `graph` shape for the History view.
 * @param {StepCodeSession[]} sessions
 * @param {StepCodeRange & { day?: string, pricingByModel?: Record<string, any> }} [options]
 */
function buildStepCodeGraph(sessions, options = {}) {
  const timeZone = options.timeZone || 'UTC';
  const pricingByModel = options.pricingByModel || {};
  /** @type {Map<string, Map<string, { input: number, output: number, cacheRead: number, cacheWrite: number, reasoning: number, cost: number, unpriced: number, messages: number }>>} */
  const days = new Map();
  for (const session of sessions) {
    for (const record of session.records) {
      const day = stepCodeDayKey(record.atMs, timeZone);
      if (!dayInRange(day, options)) continue;
      let models = days.get(day);
      if (!models) {
        models = new Map();
        days.set(day, models);
      }
      let bucket = models.get(record.model);
      if (!bucket) {
        bucket = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0, unpriced: 0, messages: 0 };
        models.set(record.model, bucket);
      }
      const total = record.input + record.output + record.cacheRead + record.cacheWrite;
      const priced = record.cost > 0
        ? { cost: record.cost, unpricedTokens: 0 }
        : estimatedCost(record, pricingByModel[record.model.toLowerCase()]);
      bucket.input += record.input;
      bucket.output += record.output;
      bucket.cacheRead += record.cacheRead;
      bucket.cacheWrite += record.cacheWrite;
      bucket.reasoning += record.reasoning;
      bucket.cost += priced.cost;
      bucket.unpriced += Math.min(total, priced.unpricedTokens);
      bucket.messages += 1;
    }
  }
  const contributions = [...days.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([date, models]) => {
      const clients = [...models.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([model, bucket]) => ({
          client: STEPCODE_CLIENT,
          modelId: model,
          tokens: {
            input: bucket.input,
            output: bucket.output,
            cacheRead: bucket.cacheRead,
            cacheWrite: bucket.cacheWrite,
            reasoning: bucket.reasoning
          },
          cost: roundCost(bucket.cost),
          ...(bucket.unpriced > 0 ? { unpricedTokens: bucket.unpriced } : {}),
          messages: bucket.messages,
          tokenComponentsAvailable: true
        }));
      return {
        date,
        clients,
        cost: roundCost(clients.reduce((sum, row) => sum + row.cost, 0))
      };
    });
  return { contributions };
}

/**
 * @param {any} base
 * @param {StepCodeReport} add
 */
function mergeStepCodeReport(base, add) {
  const target = base && typeof base === 'object' ? base : {};
  const entries = [...(Array.isArray(target.entries) ? target.entries : []), ...add.entries];
  const sessions = [...(Array.isArray(target.sessions) ? target.sessions : []), ...add.sessions];
  const workspaces = [...(Array.isArray(target.workspaces) ? target.workspaces : []), ...add.workspaces];
  return {
    ...target,
    entries,
    sessions,
    workspaces,
    totalInput: numeric(target.totalInput) + add.totalInput,
    totalOutput: numeric(target.totalOutput) + add.totalOutput,
    totalCacheRead: numeric(target.totalCacheRead) + add.totalCacheRead,
    totalCacheWrite: numeric(target.totalCacheWrite) + add.totalCacheWrite,
    totalMessages: numeric(target.totalMessages) + add.totalMessages,
    totalCost: roundCost(numeric(target.totalCost) + add.totalCost),
    processingTimeMs: numeric(target.processingTimeMs)
  };
}

/**
 * @param {any} base
 * @param {{ contributions: any[] }} add
 */
function mergeStepCodeGraph(base, add) {
  const target = base && typeof base === 'object' ? base : {};
  /** @type {Map<string, any>} */
  const byDate = new Map();
  for (const row of Array.isArray(target.contributions) ? target.contributions : []) {
    const date = String(row?.date || '').slice(0, 10);
    if (!date) continue;
    byDate.set(date, { ...row, date, clients: Array.isArray(row.clients) ? [...row.clients] : [] });
  }
  for (const row of add.contributions) {
    const existing = byDate.get(row.date);
    if (existing) {
      existing.clients.push(...row.clients);
      existing.cost = roundCost(numeric(existing.cost) + numeric(row.cost));
    } else {
      byDate.set(row.date, { ...row, clients: [...row.clients] });
    }
  }
  return {
    ...target,
    contributions: [...byDate.values()].sort((left, right) => left.date.localeCompare(right.date))
  };
}

/**
 * @param {string[]} flags
 * @returns {StepCodeRange & { home: string }}
 */
function parseStepCodeFlags(flags = []) {
  /** @type {StepCodeRange & { home: string }} */
  const range = { home: '' };
  for (let index = 0; index < flags.length; index += 1) {
    const flag = flags[index];
    if (flag === '--today') {
      range.today = true;
    } else if (flag === '--month') {
      range.month = 'current';
    } else if (flag === '--since' && typeof flags[index + 1] === 'string') {
      range.since = flags[index + 1];
      index += 1;
    } else if (flag === '--until' && typeof flags[index + 1] === 'string') {
      range.until = flags[index + 1];
      index += 1;
    } else if (flag === '--home' && typeof flags[index + 1] === 'string') {
      range.home = flags[index + 1];
      index += 1;
    }
  }
  return range;
}

/**
 * @param {string[]} leadingFlags
 */
function parseStepCodeWindows(leadingFlags = []) {
  const windows = [];
  for (let index = 0; index < leadingFlags.length; index += 1) {
    if (leadingFlags[index] !== '--window' || typeof leadingFlags[index + 1] !== 'string') continue;
    const [name, since = '', until = ''] = leadingFlags[index + 1].split(':');
    if (name) windows.push({ name, since, until });
    index += 1;
  }
  return windows;
}

/**
 * @param {string[]} models
 * @param {{ lookupModelPricing?: (model: string, timeoutMs?: number) => Promise<any>, timeoutMs?: number, maxLookups?: number, nowMs?: number }} [options]
 */
async function resolveStepCodePricing(models, options = {}) {
  /** @type {Record<string, any>} */
  const result = Object.create(null);
  const unique = [...new Set(models.map((model) => nonEmpty(model).toLowerCase()).filter((model) => model && model !== 'unknown'))];
  if (unique.length === 0) return result;
  const now = options.nowMs ?? Date.now();
  const pending = [];
  for (const model of unique) {
    const cached = pricingCache.get(model);
    if (cached && cached.until > now) {
      result[model] = cached.pricing;
    } else {
      // A stale known price stays usable while its refresh is pending or fails.
      result[model] = cached?.pricing || null;
      pending.push(model);
    }
  }
  if (typeof options.lookupModelPricing !== 'function' || pending.length === 0) return result;
  const maxLookups = options.maxLookups;
  const limit = typeof maxLookups === 'number' && Number.isFinite(maxLookups)
    ? Math.max(0, Math.floor(maxLookups))
    : MAX_PRICING_LOOKUPS;
  for (const model of pending.slice(0, limit)) {
    /** @type {any} */
    let pricing;
    try {
      const response = await options.lookupModelPricing(model, options.timeoutMs || 1500);
      pricing = response?.pricing && typeof response.pricing === 'object' ? response.pricing : null;
    } catch (_) {
      pricing = pricingCache.get(model)?.pricing || null;
    }
    pricingCache.set(model, {
      pricing,
      until: Date.now() + (pricing ? PRICING_TTL_MS : PRICING_RETRY_MS)
    });
    result[model] = pricing;
  }
  return result;
}

/**
 * @param {any} base
 * @param {{ flags?: string[], leadingFlags?: string[], timeZone?: string, homeDir?: string, env?: Record<string, string | undefined>, platform?: string, customScanPaths?: Record<string, string[] | undefined>, nowMs?: number, lookupModelPricing?: (model: string, timeoutMs?: number) => Promise<any>, pricingTimeoutMs?: number, maxPricingLookups?: number }} [options]
 */
async function mergeStepCodeScanResult(base, options = {}) {
  const flags = Array.isArray(options.flags) ? options.flags : [];
  const leadingFlags = Array.isArray(options.leadingFlags) ? options.leadingFlags : [];
  const parsedFlags = parseStepCodeFlags(flags);
  const effectiveHome = parsedFlags.home || options.homeDir || os.homedir();
  const env = parsedFlags.home ? {} : (options.env || process.env);
  const sessions = loadStepCodeSessions({
    homeDir: effectiveHome,
    env,
    platform: options.platform || process.platform,
    customScanPaths: options.customScanPaths
  });
  const models = [];
  for (const session of sessions) {
    for (const record of session.records) models.push(record.model);
  }
  const pricingByModel = await resolveStepCodePricing(models, {
    lookupModelPricing: options.lookupModelPricing,
    timeoutMs: options.pricingTimeoutMs,
    maxLookups: options.maxPricingLookups,
    nowMs: options.nowMs
  });
  const timeZone = options.timeZone || 'UTC';

  if (base && typeof base === 'object' && base.windows && typeof base.windows === 'object') {
    const windows = parseStepCodeWindows(leadingFlags);
    const names = windows.length ? windows.map((window) => window.name) : Object.keys(base.windows);
    const mergedWindows = { ...base.windows };
    for (const name of names) {
      const spec = windows.find((window) => window.name === name) || { since: '', until: '' };
      const add = buildStepCodeReport(sessions, {
        since: spec.since || undefined,
        until: spec.until || undefined,
        timeZone,
        pricingByModel
      });
      mergedWindows[name] = mergeStepCodeReport(mergedWindows[name] || { entries: [] }, add);
    }
    return { ...base, windows: mergedWindows };
  }
  if (base && typeof base === 'object' && Array.isArray(base.contributions)) {
    const add = buildStepCodeGraph(sessions, { timeZone, pricingByModel });
    return mergeStepCodeGraph(base, add);
  }

  /** @type {StepCodeRange} */
  const range = { timeZone };
  if (parsedFlags.today) {
    const today = stepCodeDayKey(options.nowMs ?? Date.now(), timeZone);
    range.since = today;
    range.until = today;
  } else if (parsedFlags.month) {
    range.month = stepCodeDayKey(options.nowMs ?? Date.now(), timeZone).slice(0, 7);
  } else {
    if (parsedFlags.since) range.since = parsedFlags.since;
    if (parsedFlags.until) range.until = parsedFlags.until;
  }
  return mergeStepCodeReport(base, buildStepCodeReport(sessions, { ...range, pricingByModel }));
}

/**
 * @param {any} base
 * @param {{ day?: string, timeZone?: string, homeDir?: string, env?: Record<string, string | undefined>, platform?: string, customScanPaths?: Record<string, string[] | undefined>, nowMs?: number, lookupModelPricing?: (model: string, timeoutMs?: number) => Promise<any>, pricingTimeoutMs?: number, maxPricingLookups?: number }} [options]
 */
async function mergeStepCodeGraphResult(base, options = {}) {
  const sessions = loadStepCodeSessions({
    homeDir: options.homeDir || os.homedir(),
    env: options.env || process.env,
    platform: options.platform || process.platform,
    customScanPaths: options.customScanPaths
  });
  const models = [];
  for (const session of sessions) {
    for (const record of session.records) models.push(record.model);
  }
  const pricingByModel = await resolveStepCodePricing(models, {
    lookupModelPricing: options.lookupModelPricing,
    timeoutMs: options.pricingTimeoutMs,
    maxLookups: options.maxPricingLookups,
    nowMs: options.nowMs
  });
  return mergeStepCodeGraph(base, buildStepCodeGraph(sessions, {
    day: options.day || undefined,
    timeZone: options.timeZone || 'UTC',
    pricingByModel
  }));
}

function clearStepCodeCaches() {
  fileCache.clear();
  pricingCache.clear();
  dayFormatters.clear();
}

module.exports = {
  buildStepCodeGraph,
  buildStepCodeReport,
  clearStepCodeCaches,
  estimatedCost,
  loadStepCodeSessions,
  mergeStepCodeGraph,
  mergeStepCodeGraphResult,
  mergeStepCodeReport,
  mergeStepCodeScanResult,
  parseStepCodeFile,
  parseStepCodeFlags,
  parseStepCodeWindows,
  resolveStepCodePricing,
  stepCodeDayKey
};
