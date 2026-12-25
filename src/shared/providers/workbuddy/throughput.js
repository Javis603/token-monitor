// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeCustomScanPaths } = require('../../customScanPaths');
const { localDayKey, normalizeTokscaleModelNameForClient } = require('../../history');
const { isSafeSessionId } = require('../../sessionFiles');
const { RUNNING_WINDOW_MS } = require('../../sessionLive');
const { normalizeClientName } = require('../../usage');
const { findRecentSubagentSessionFiles } = require('../codebuddy/subagents');
const { isUserPromptRecord, messageIdOf, usageTokens } = require('../codebuddy/transcript');

const READ_CHUNK_BYTES = 256 * 1024;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const MAX_WALK_DEPTH = 32;
const MAX_WALK_ENTRIES = 100_000;
const TIMED_DURATION_KEYS = ['totalDurationMs', 'total_duration_ms', 'timedDurationMs', 'timed_duration_ms'];
const MODEL_KEYS = ['model', 'modelName', 'model_name', 'modelId', 'model_id', 'deployment', 'engine'];
const OUTPUT_TOKEN_KEYS = ['output', 'outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens', 'totalOutput'];
const REASONING_TOKEN_KEYS = ['reasoning', 'reasoningTokens', 'reasoning_tokens'];

/**
 * @typedef {{
 *   dayKey: string,
 *   model: string,
 *   totalDurationMs: number,
 *   timedTokens: number,
 *   timedOutputTokens: number,
 *   timedReasoningTokens: number,
 *   sampleCount: number
 * }} TimedBucket
 *
 * @typedef {{
 *   identity: string,
 *   size: number,
 *   mtimeMs: number,
 *   buckets: TimedBucket[]
 * }} CachedThroughputFile
 *
 * @typedef {{
 *   primaryIndex: Map<string, string>,
 *   subagentWalked: boolean,
 *   subagentFiles: Map<string, string>,
 *   bucketsByFile: Map<string, TimedBucket[]>
 * }} TickScopeCache
 *
 * @typedef {{
 *   tokens: { input: number, output: number, cacheRead: number, cacheWrite: number, reasoning: number, total: number } | null,
 *   dayKey: string,
 *   model: string,
 *   durationMs: number,
 *   hasTurnMetrics: boolean
 * }} ParsedTurn
 */

/** @type {Map<string, CachedThroughputFile>} */
const throughputFileCache = new Map();
/** @type {Map<string, Map<string, { identity: string, sessionId: string }>>} */
const subagentFileCache = new Map();

/**
 * @param {{ homeDir?: string, customScanPaths?: unknown, platform?: NodeJS.Platform }} [options]
 * @returns {string[]}
 */
function workbuddyProjectsRoots(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const isWin32 = options.platform === 'win32';
  const resolveKey = (/** @type {string} */ dir) => {
    const resolved = isWin32 ? path.win32.resolve(dir) : path.resolve(dir);
    return isWin32 ? resolved.toLowerCase() : resolved;
  };
  const roots = [
    path.join(homeDir, '.workbuddy', 'projects'),
    path.join(homeDir, '.workbuddy-ai', 'projects')
  ];
  const configured = /** @type {Record<string, string[]>} */ (
    normalizeCustomScanPaths(options.customScanPaths, { platform: options.platform })
  );
  const seen = new Set(roots.map(resolveKey));
  for (const dir of configured.workbuddy || []) {
    const key = resolveKey(dir);
    if (!seen.has(key)) {
      seen.add(key);
      roots.push(dir);
    }
  }
  return roots;
}

/** @param {unknown} value */
function recordDayKey(value) {
  if (value == null || value === '') return '';
  const ms = Number(value);
  const date = new Date(Number.isFinite(ms) && ms > 0 ? ms : (typeof value === 'string' ? value : NaN));
  return Number.isNaN(date.getTime()) ? '' : localDayKey(date);
}

/** @param {unknown} value */
function normalizeModel(value) {
  return String(normalizeTokscaleModelNameForClient(value, 'workbuddy') || '').trim().toLowerCase();
}

/** @param {any} entry */
function extractRecordModel(entry) {
  const candidates = [
    entry?.providerData?.model,
    entry?.model,
    entry?.message?.model,
    entry?.providerData?.usage?.model,
    entry?.providerData?.rawUsage?.model
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return normalizeModel(candidate);
  }
  const calls = entry?.providerData?.rawUsage?.model_calls;
  if (Array.isArray(calls)) {
    for (const call of calls) {
      if (typeof call?.model === 'string' && call.model.trim()) return normalizeModel(call.model);
    }
  }
  return '';
}

/** @param {any} entry */
function sumPositiveModelCallDurationMs(entry) {
  const calls = entry?.providerData?.rawUsage?.model_calls;
  if (!Array.isArray(calls) || calls.length === 0) return 0;
  let total = 0;
  for (const call of calls) {
    const ms = call && typeof call === 'object' ? call.duration_ms : undefined;
    if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) total += ms;
  }
  return total;
}

/** @param {any} entry */
function turnMetricsDurationMs(entry) {
  const raw = entry?.durationMs ?? entry?.duration_ms ?? entry?.providerData?.durationMs ?? entry?.providerData?.duration_ms;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function emptyParseState() {
  return {
    /** @type {Map<string, ParsedTurn>} */
    turnsByMessageId: new Map(),
    /** @type {ParsedTurn[]} */
    ungroupedTurns: [],
    /** @type {ParsedTurn[]} */
    currentTurnRefs: [],
    /** @type {Set<string>} */
    turnMetricsMessageIds: new Set(),
    trailing: Buffer.alloc(0),
    droppingLongLine: false
  };
}

/**
 * @param {ReturnType<typeof emptyParseState>} state
 * @param {Buffer} line
 */
function applyTranscriptLine(state, line) {
  if (line.length === 0) return;
  /** @type {any} */
  let entry;
  try {
    entry = JSON.parse(line.toString('utf8'));
  } catch (_) {
    return;
  }
  if (!entry || typeof entry !== 'object') return;

  if (isUserPromptRecord(entry)) {
    state.currentTurnRefs.length = 0;
    return;
  }
  if (entry.type === 'turn-metrics') {
    if (turnMetricsDurationMs(entry) > 0) {
      const msgId = messageIdOf(entry) || (typeof entry.messageId === 'string' ? entry.messageId : '');
      if (msgId) {
        state.turnMetricsMessageIds.add(msgId);
        const turn = state.turnsByMessageId.get(msgId);
        if (turn) turn.hasTurnMetrics = true;
      } else {
        for (const turn of state.currentTurnRefs) turn.hasTurnMetrics = true;
        state.currentTurnRefs.length = 0;
      }
    }
    return;
  }

  if (entry.type !== 'function_call' && !(entry.type === 'message' && entry.role === 'assistant')) return;

  const msgId = messageIdOf(entry);
  const tokens = usageTokens(entry);
  const dayKey = recordDayKey(entry.timestamp);
  const model = extractRecordModel(entry);
  const durationMs = sumPositiveModelCallDurationMs(entry);

  if (!msgId) {
    if (!tokens) return;
    /** @type {ParsedTurn} */
    const turn = { tokens, dayKey, model, durationMs, hasTurnMetrics: false };
    state.ungroupedTurns.push(turn);
    state.currentTurnRefs.push(turn);
    return;
  }

  let turn = state.turnsByMessageId.get(msgId);
  if (!turn) {
    turn = { tokens: null, dayKey: '', model: '', durationMs: 0, hasTurnMetrics: state.turnMetricsMessageIds.has(msgId) };
    state.turnsByMessageId.set(msgId, turn);
    state.currentTurnRefs.push(turn);
  }
  if (!turn.dayKey && dayKey) turn.dayKey = dayKey;
  if (!turn.model && model) turn.model = model;
  if (!tokens) return;
  if (!turn.tokens || tokens.total > turn.tokens.total) {
    turn.tokens = tokens;
    if (dayKey) turn.dayKey = dayKey;
    if (model) turn.model = model;
    turn.durationMs = durationMs;
  } else if (tokens.total === turn.tokens.total) {
    turn.tokens = tokens;
    if (dayKey) turn.dayKey = dayKey;
    if (model) turn.model = model;
    if (durationMs > 0) turn.durationMs = durationMs;
  }
}

/**
 * @param {ReturnType<typeof emptyParseState>} state
 * @param {Buffer} chunk
 */
function consumeTranscriptBytes(state, chunk) {
  const bytes = state.trailing.length > 0 ? Buffer.concat([state.trailing, chunk]) : chunk;
  let lineStart = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] !== 0x0a) continue;
    if (!state.droppingLongLine) {
      const lineEnd = index > lineStart && bytes[index - 1] === 0x0d ? index - 1 : index;
      const line = bytes.subarray(lineStart, lineEnd);
      if (line.length <= MAX_LINE_BYTES) applyTranscriptLine(state, line);
    }
    state.droppingLongLine = false;
    lineStart = index + 1;
  }
  const remainder = bytes.subarray(lineStart);
  if (remainder.length > MAX_LINE_BYTES) {
    state.droppingLongLine = true;
    state.trailing = Buffer.alloc(0);
  } else {
    state.trailing = Buffer.from(remainder);
  }
}

/**
 * @param {ReturnType<typeof emptyParseState>} state
 * @returns {TimedBucket[]}
 */
function buildTimedBuckets(state) {
  /** @type {Map<string, TimedBucket>} */
  const buckets = new Map();
  const add = (/** @type {ParsedTurn} */ turn) => {
    if (turn.hasTurnMetrics || !turn.tokens || !(turn.durationMs > 0)) return;
    const key = `${turn.dayKey}\0${turn.model}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        dayKey: turn.dayKey,
        model: turn.model,
        totalDurationMs: 0,
        timedTokens: 0,
        timedOutputTokens: 0,
        timedReasoningTokens: 0,
        sampleCount: 0
      };
      buckets.set(key, bucket);
    }
    bucket.totalDurationMs += turn.durationMs;
    bucket.timedTokens += turn.tokens.total;
    bucket.timedOutputTokens += turn.tokens.output;
    bucket.timedReasoningTokens += turn.tokens.reasoning;
    bucket.sampleCount += 1;
  };
  for (const turn of state.turnsByMessageId.values()) add(turn);
  for (const turn of state.ungroupedTurns) add(turn);
  return [...buckets.values()];
}

/**
 * @param {string} filePath
 * @param {{ fs?: typeof fs, cache?: Map<string, CachedThroughputFile> }} [deps]
 * @returns {TimedBucket[]}
 */
function readTranscriptThroughputBuckets(filePath, deps = {}) {
  const file = String(filePath || '');
  if (!file) return [];
  const fsApi = deps.fs || fs;
  const cache = deps.cache || throughputFileCache;
  const cached = cache.get(file);

  /** @type {fs.Stats} */
  let stat;
  try {
    stat = fsApi.statSync(file);
  } catch (_) {
    cache.delete(file);
    return [];
  }

  const identity = `${String(stat.dev ?? '')}:${String(stat.ino ?? '')}`;
  if (cached && cached.identity === identity && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    return cached.buckets;
  }
  if (stat.size <= 0) {
    cache.set(file, { identity, size: stat.size, mtimeMs: stat.mtimeMs, buckets: [] });
    return [];
  }

  /** @type {number | undefined} */
  let fd;
  try {
    const state = emptyParseState();
    fd = fsApi.openSync(file, 'r');
    let position = 0;
    let remaining = stat.size;
    while (remaining > 0) {
      const buffer = Buffer.alloc(Math.min(READ_CHUNK_BYTES, remaining));
      const bytesRead = fsApi.readSync(fd, buffer, 0, buffer.length, position);
      if (bytesRead <= 0) break;
      consumeTranscriptBytes(state, buffer.subarray(0, bytesRead));
      position += bytesRead;
      remaining -= bytesRead;
    }
    if (!state.droppingLongLine && state.trailing.length > 0) applyTranscriptLine(state, state.trailing);
    const buckets = buildTimedBuckets(state);
    cache.set(file, { identity, size: stat.size, mtimeMs: stat.mtimeMs, buckets });
    return buckets;
  } catch (_) {
    return [];
  } finally {
    if (fd !== undefined) {
      try { fsApi.closeSync(fd); } catch (_) {}
    }
  }
}

/**
 * @param {any} row
 * @param {string[]} keys
 */
function firstNonZeroNumber(row, keys) {
  if (!row || typeof row !== 'object') return 0;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(row, key)) continue;
    const value = Number(row[key]);
    if (Number.isFinite(value) && value !== 0) return value;
  }
  return 0;
}

/** @param {any} row */
function rowTimedDurationMs(row) {
  const perf = row?.performance;
  if (!perf || typeof perf !== 'object') return 0;
  for (const key of TIMED_DURATION_KEYS) {
    const value = Number(perf[key]);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return 0;
}

/** @param {any} row */
function rowModel(row) {
  if (!row || typeof row !== 'object') return '';
  for (const key of MODEL_KEYS) {
    const value = String(row[key] ?? '').trim();
    if (value) return normalizeModel(value);
  }
  return '';
}

/** @param {any} row */
function rowTotalTokens(row) {
  if (!row || typeof row !== 'object') return 0;
  const direct = Number(row.totalTokens ?? row.total_tokens ?? row.tokens ?? 0);
  if (Number.isFinite(direct) && direct > 0) return Math.round(direct);
  const sum = Number(row.input ?? row.inputTokens ?? row.input_tokens ?? row.prompt_tokens ?? 0)
    + Number(row.output ?? row.outputTokens ?? row.output_tokens ?? row.completion_tokens ?? 0)
    + Number(row.cacheRead ?? row.cacheReadTokens ?? row.cache_read_tokens ?? 0)
    + Number(row.cacheWrite ?? row.cacheWriteTokens ?? row.cache_write_tokens ?? 0)
    + Number(row.reasoning ?? row.reasoningTokens ?? row.reasoning_tokens ?? 0);
  return Number.isFinite(sum) && sum > 0 ? Math.round(sum) : 0;
}

/** @param {any} row */
function rowGeneratedOutputTokens(row) {
  const output = Math.max(0, firstNonZeroNumber(row, OUTPUT_TOKEN_KEYS));
  const reasoning = Math.max(0, firstNonZeroNumber(row, REASONING_TOKEN_KEYS));
  return Math.round(output + reasoning);
}

/**
 * @param {string} dayKey
 * @param {string} since
 * @param {string} until
 */
function matchesDateWindow(dayKey, since, until) {
  if (!since && !until) return true;
  if (!dayKey) return false;
  if (since && dayKey < since) return false;
  if (until && dayKey > until) return false;
  return true;
}

/**
 * @param {string} root
 * @param {typeof fs} fsApi
 * @param {Map<string, string>} index
 */
function indexProjectRoot(root, fsApi, index) {
  let entriesLeft = MAX_WALK_ENTRIES;
  const walk = (/** @type {string} */ dir, /** @type {number} */ depth) => {
    if (depth > MAX_WALK_DEPTH || entriesLeft <= 0) return;
    /** @type {fs.Dirent[]} */
    let entries;
    try {
      entries = fsApi.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      if (entriesLeft-- <= 0) return;
      if (entry.isDirectory()) {
        if (entry.name !== 'subagents') walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        const sessionId = entry.name.slice(0, -'.jsonl'.length);
        if (isSafeSessionId(sessionId) && !index.has(sessionId)) {
          index.set(sessionId, path.join(dir, entry.name));
        }
      }
    }
  };
  walk(root, 0);
}

/**
 * @param {string[]} roots
 * @param {Set<string>} sessionIds
 * @param {any[]} reportSessions
 * @param {TickScopeCache} scope
 * @param {string} until
 * @param {{ now?: number, fs?: typeof fs, subagentCache?: Map<string, Map<string, { identity: string, sessionId: string }>> }} options
 * @returns {Map<string, string>}
 */
function resolveWorkbuddyTranscripts(roots, sessionIds, reportSessions, scope, until, options) {
  /** @type {Map<string, string>} */
  const files = new Map();
  /** @type {string[]} */
  const missing = [];
  const fsApi = options.fs || fs;
  const subagentCache = options.subagentCache || subagentFileCache;

  for (const sessionId of sessionIds) {
    const file = scope.primaryIndex.get(sessionId) || scope.subagentFiles.get(sessionId);
    if (file) files.set(sessionId, file);
    else missing.push(sessionId);
  }
  if (missing.length === 0) return files;

  const missingSet = new Set(missing);
  for (const root of roots) {
    const known = subagentCache.get(root);
    if (!known) continue;
    for (const [file, entry] of known) {
      if (!missingSet.has(entry.sessionId)) continue;
      let identity = '';
      try {
        const stat = fsApi.statSync(file);
        identity = `${String(stat.dev ?? '')}:${String(stat.ino ?? '')}`;
      } catch (_) {}
      if (identity !== entry.identity) {
        known.delete(file);
        continue;
      }
      scope.subagentFiles.set(entry.sessionId, file);
      files.set(entry.sessionId, file);
      missingSet.delete(entry.sessionId);
    }
  }
  if (missingSet.size === 0 || scope.subagentWalked) return files;

  const nowMs = Number.isFinite(options.now) ? Number(options.now) : Date.now();
  const todayKey = localDayKey(new Date(nowMs));
  if (until && until < todayKey) return files;

  const subagentSince = nowMs - RUNNING_WINDOW_MS;
  /** @type {string[]} */
  let eligible;
  if (reportSessions.length > 0) {
    /** @type {Map<string, number>} */
    const lastActiveBySession = new Map();
    for (const session of reportSessions) {
      if (!session || typeof session !== 'object') continue;
      if (normalizeClientName(session.client || session.clients || session.source) !== 'workbuddy') continue;
      const id = String(session.sessionId ?? session.session_id ?? '').trim();
      if (!id) continue;
      const ms = Number.isFinite(session.lastActiveMs) ? Number(session.lastActiveMs) : Date.parse(session.lastUsedAt);
      if (Number.isFinite(ms)) {
        const prev = lastActiveBySession.get(id);
        if (prev === undefined || ms > prev) lastActiveBySession.set(id, ms);
      }
    }
    eligible = [...missingSet].filter((id) => (lastActiveBySession.get(id) ?? -Infinity) >= subagentSince);
  } else {
    eligible = [...missingSet];
  }
  if (eligible.length === 0) return files;

  scope.subagentWalked = true;
  const found = findRecentSubagentSessionFiles(roots, eligible, {
    since: subagentSince,
    fs: fsApi,
    cache: subagentCache
  });
  for (const [sessionId, filePath] of found) {
    scope.subagentFiles.set(sessionId, filePath);
    files.set(sessionId, filePath);
  }
  return files;
}

/**
 * @param {number} total
 * @param {number[]} weights
 * @returns {number[]}
 */
function allocateByWeight(total, weights) {
  if (weights.length === 0) return [];
  const weightSum = weights.reduce((acc, w) => acc + w, 0);
  if (!(weightSum > 0)) return weights.map((_, i) => (i === 0 ? total : 0));
  const shares = weights.map((w) => Math.floor((total * w) / weightSum));
  shares[0] += total - shares.reduce((acc, s) => acc + s, 0);
  return shares;
}

/**
 * @param {any[]} rows
 * @param {number[]} indices
 * @param {{ totalDurationMs: number, timedTokens: number, timedOutputTokens: number, timedReasoningTokens: number, sampleCount: number }} totals
 * @returns {Array<[number, Record<string, number>]>}
 */
function distributePerformanceAcrossRows(rows, indices, totals) {
  const { totalDurationMs: D, timedTokens: T, timedOutputTokens: O, timedReasoningTokens: R, sampleCount: S } = totals;
  const genTotal = O + R;
  const candidates = indices
    .map((index) => ({ index, cap: rowGeneratedOutputTokens(rows[index]), total: rowTotalTokens(rows[index]) }))
    .sort((a, b) => b.cap - a.cap || b.total - a.total || a.index - b.index);

  const makePerf = (
    /** @type {number} */ total,
    /** @type {number} */ d,
    /** @type {number} */ t,
    /** @type {number} */ o,
    /** @type {number} */ r,
    /** @type {number} */ s
  ) => ({
    totalDurationMs: d,
    timedTokens: t,
    timedOutputTokens: o,
    timedReasoningTokens: r,
    sampleCount: s,
    tokenCoverage: total > 0 ? Math.min(1, t / total) : 0
  });

  const active = candidates.filter((item) => item.cap > 0).slice(0, D);
  if (active.length <= 1 || genTotal === 0 || active[0].cap >= genTotal) {
    const target = active[0] || candidates[0];
    return [[target.index, makePerf(target.total, D, T, O, R, S)]];
  }

  let remainingGen = genTotal;
  /** @type {Array<{ index: number, cap: number, total: number, gen: number }>} */
  const used = [];
  for (const item of active) {
    if (remainingGen <= 0) break;
    const gen = Math.min(item.cap, remainingGen);
    used.push({ ...item, gen });
    remainingGen -= gen;
  }

  const genWeights = used.map((item) => item.gen);
  const totalSum = used.reduce((acc, item) => acc + item.total, 0);
  const tokenWeights = totalSum > 0 ? used.map((item) => item.total) : genWeights;
  const extraDurations = allocateByWeight(D - used.length, genWeights);
  const tokenShares = allocateByWeight(T, tokenWeights);
  const sampleShares = allocateByWeight(S, genWeights);

  let remO = O;
  let remR = R;
  return used.map((item, i) => {
    const o = Math.min(remO, item.gen);
    const r = Math.min(remR, item.gen - o);
    remO -= o;
    remR -= r;
    return [item.index, makePerf(item.total, 1 + extraDurations[i], tokenShares[i], o, r, sampleShares[i])];
  });
}

/**
 * Enrich untimed WorkBuddy tokscale scan entries with per-call duration from
 * local transcript `providerData.rawUsage.model_calls[].duration_ms` records.
 *
 * @template T
 * @param {T} json
 * @param {{
 *   since?: string,
 *   until?: string,
 *   homeDir?: string,
 *   customScanPaths?: unknown,
 *   platform?: NodeJS.Platform,
 *   now?: number,
 *   fs?: typeof fs,
 *   cache?: Map<string, CachedThroughputFile>,
 *   subagentCache?: Map<string, Map<string, { identity: string, sessionId: string }>>,
 *   tickCache?: Map<string, TickScopeCache>
 * }} [options]
 * @returns {T}
 */
function enrichWorkbuddyThroughput(json, options = {}) {
  const report = /** @type {any} */ (json);
  if (!report || typeof report !== 'object' || !Array.isArray(report.entries) || report.entries.length === 0) {
    return json;
  }

  /** @type {Set<string>} */
  const alreadyTimedKeys = new Set();
  /** @type {Map<string, number[]>} */
  const untimedIndicesByKey = new Map();
  /** @type {Map<string, Set<string>>} */
  const modelsBySession = new Map();
  /** @type {Set<string>} */
  const wantedSessions = new Set();

  for (let index = 0; index < report.entries.length; index += 1) {
    const row = report.entries[index];
    if (!row || typeof row !== 'object') continue;
    if (normalizeClientName(row.client || row.clients || row.source) !== 'workbuddy') continue;
    const sessionId = String(row.sessionId ?? row.session_id ?? '').trim();
    if (!isSafeSessionId(sessionId)) continue;
    const model = rowModel(row);
    const key = `${sessionId}\0${model}`;

    let sessionModels = modelsBySession.get(sessionId);
    if (!sessionModels) {
      sessionModels = new Set();
      modelsBySession.set(sessionId, sessionModels);
    }
    sessionModels.add(model);

    if (rowTimedDurationMs(row) > 0) {
      alreadyTimedKeys.add(key);
      continue;
    }
    wantedSessions.add(sessionId);
    let indices = untimedIndicesByKey.get(key);
    if (!indices) {
      indices = [];
      untimedIndicesByKey.set(key, indices);
    }
    indices.push(index);
  }
  if (untimedIndicesByKey.size === 0) return json;

  const fsApi = options.fs || fs;
  const roots = workbuddyProjectsRoots(options);
  const rootsKey = roots.join('\0');
  const tickCache = options.tickCache || new Map();
  /** @type {TickScopeCache | undefined} */
  let scope = tickCache.get(rootsKey);
  if (!scope) {
    /** @type {Map<string, string>} */
    const primaryIndex = new Map();
    for (const root of roots) indexProjectRoot(root, fsApi, primaryIndex);
    scope = { primaryIndex, subagentWalked: false, subagentFiles: new Map(), bucketsByFile: new Map() };
    tickCache.set(rootsKey, scope);
  }

  const since = String(options.since || '').trim();
  const until = String(options.until || '').trim();
  const reportSessions = Array.isArray(report.sessions) ? report.sessions : [];
  const files = resolveWorkbuddyTranscripts(roots, wantedSessions, reportSessions, scope, until, options);
  if (files.size === 0) return json;

  /** @type {Map<string, TimedBucket[]>} */
  const bucketsBySession = new Map();
  for (const [sessionId, filePath] of files) {
    let buckets = scope.bucketsByFile.get(filePath);
    if (!buckets) {
      buckets = readTranscriptThroughputBuckets(filePath, options);
      scope.bucketsByFile.set(filePath, buckets);
    }
    if (buckets.length > 0) bucketsBySession.set(sessionId, buckets);
  }
  if (bucketsBySession.size === 0) return json;

  /** @type {any[] | null} */
  let nextEntries = null;
  for (const [key, indices] of untimedIndicesByKey) {
    if (alreadyTimedKeys.has(key)) continue;
    const sep = key.indexOf('\0');
    const sessionId = key.slice(0, sep);
    const model = key.slice(sep + 1);
    const buckets = bucketsBySession.get(sessionId);
    if (!buckets) continue;

    const singleModelSession = modelsBySession.get(sessionId)?.size === 1;
    let totalDurationMs = 0;
    let timedTokens = 0;
    let timedOutputTokens = 0;
    let timedReasoningTokens = 0;
    let sampleCount = 0;

    for (const bucket of buckets) {
      if (!matchesDateWindow(bucket.dayKey, since, until)) continue;
      if (bucket.model !== model && (bucket.model || !singleModelSession)) continue;
      totalDurationMs += bucket.totalDurationMs;
      timedTokens += bucket.timedTokens;
      timedOutputTokens += bucket.timedOutputTokens;
      timedReasoningTokens += bucket.timedReasoningTokens;
      sampleCount += bucket.sampleCount;
    }

    totalDurationMs = Math.round(totalDurationMs);
    if (!(totalDurationMs > 0)) continue;

    const updates = distributePerformanceAcrossRows(report.entries, indices, {
      totalDurationMs,
      timedTokens: Math.round(timedTokens),
      timedOutputTokens: Math.round(timedOutputTokens),
      timedReasoningTokens: Math.round(timedReasoningTokens),
      sampleCount
    });
    const entries = nextEntries ?? (nextEntries = report.entries.slice());
    for (const [targetIndex, perf] of updates) {
      const row = report.entries[targetIndex];
      entries[targetIndex] = {
        ...row,
        performance: { ...(row.performance && typeof row.performance === 'object' ? row.performance : {}), ...perf }
      };
    }
  }
  return nextEntries ? { ...report, entries: nextEntries } : json;
}

module.exports = {
  enrichWorkbuddyThroughput,
  readTranscriptThroughputBuckets,
  workbuddyProjectsRoots
};
