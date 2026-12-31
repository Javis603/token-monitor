// @ts-check
'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const { openDb, resolveSqlite } = require('./sqliteReadOnly');
const { extractUsageFromTokscale, mergePeriods } = require('./usage');
const { localDayKey, mergeHistories, normalizeHistory, parseGraphResult } = require('./history');

/** @typedef {Record<string, any>} Dict */
/** @typedef {{id:string, name:string, icon:string, enabled:boolean, source:string, location:string, table:string, fields:Record<string,string>}} Tool */
const limits = { bytes: 32 * 1024 * 1024, rows: 100000, files: 1000 };
const fieldNames = ['records', 'time', 'model', 'input', 'output', 'read', 'write', 'total', 'cost', 'key'];
const clidexFields = {
  time: 'occurred_at', model: 'model', total: 'tokens', cost: 'cost',
  input: 'token_breakdown.input', output: 'token_breakdown.output',
  read: 'token_breakdown.cache_read', write: 'token_breakdown.cache_write'
};

/** @param {string} value */
function endpoint(value) {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:'))
    || url.username || url.password || url.search || url.hash) throw Error('invalid-url');
  return url.href;
}

/** @param {Dict} raw @returns {Tool} */
function normalizeTool(raw) {
  const id = String(raw.id);
  const name = String(raw.name || '').trim();
  const icon = String(raw.icon || '');
  const source = String(raw.source);
  if (!/^custom-[a-f0-9]{32}$/.test(id) || !name || name.length > 48
    || !['file', 'directory', 'sqlite', 'api', 'clidex'].includes(source)
    || (icon && (icon.length > 48000 || !/^data:image\/png;base64,[a-zA-Z0-9+/]+=*$/.test(icon)))) throw Error('invalid-tool');
  let location = source === 'clidex' ? '' : String(raw.location || '').trim();
  if (source === 'api') location = endpoint(location);
  else if (source !== 'clidex' && (!path.isAbsolute(location) || location.length > 2048)) throw Error('invalid-path');
  const table = source === 'sqlite' ? String(raw.table || '') : '';
  if (source === 'sqlite' && !/^[a-zA-Z_]\w{0,63}$/.test(table)) throw Error('invalid-table');
  /** @type {Record<string,string>} */
  const fields = {};
  for (const field of fieldNames) {
    const value = String(raw.fields?.[field] || '').trim();
    if (source === 'clidex' || !value) continue;
    if (value.length > 160 || !/^[\w-]+(?:\.[\w-]+)*$/.test(value)) throw Error('invalid-field');
    fields[field] = value;
  }
  if (source !== 'clidex' && (!fields.time || !(fields.input || fields.output || fields.total))) throw Error('missing-field');
  return { id, name, source, location, icon, fields, table, enabled: raw.enabled !== false };
}

/** @param {unknown} raw @param {boolean} [strict] */
function normalizeTools(raw, strict = false) {
  /** @type {Tool[]} */
  const tools = [];
  if (!Array.isArray(raw) || raw.length > 24) {
    if (strict) throw Error('invalid-list');
    return tools;
  }
  for (const item of raw) {
    try {
      const tool = normalizeTool(item);
      const key = (/** @type {Tool} */ t) => process.platform === 'win32' ? t.location.toLowerCase() : t.location;
      if (tools.some(t => t.id === tool.id || (key(t) === key(tool) && t.table === tool.table))) throw Error('duplicate-source');
      tools.push(tool);
    } catch (error) { if (strict) throw error; }
  }
  return tools;
}

/** @param {Dict} row @param {string} field @returns {any} */
function get(row, field) {
  if (!field) return undefined;
  let value = row;
  for (const key of field.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = value[key];
  }
  return value;
}

/** @param {string} url @param {AbortSignal} signal @param {string} [token] */
async function readJson(url, signal, token) {
  const response = await fetch(url, {
    redirect: 'error', signal, credentials: 'omit',
    headers: token ? { Authorization: 'Bearer ' + token } : {}
  });
  if (!response.ok || !response.body) throw Error('source-unavailable');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > limits.bytes) throw Error('limit');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** @param {AbortSignal} signal @param {Dict} cache */
async function clidexRecords(signal, cache) {
  // Only use the installed client's own account, never a template-supplied URL.
  const config = JSON.parse(await fs.readFile(path.join(os.homedir(), '.config', 'clidex', 'config.json'), 'utf8'));
  const url = new URL('/cli/v1/usage', config.platform_url);
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.clidex.dev') || url.port || url.username || url.password
    || typeof config.token !== 'string' || !config.token) throw Error('no-account');
  const page = (/** @type {number} */ n) => readJson(url.href + '?page=' + n + '&page_size=100', signal, config.token);
  const first = await page(1);
  const total = first.total;
  if (!Number.isSafeInteger(total) || total < 0 || total > limits.rows || !Array.isArray(first.records)) throw Error('invalid-page');
  // Cache only accounting fields. A moving newest-first window must not count
  // the boundary row twice, or combine two accounts after a login change.
  const clean = (/** @type {Dict} */ r) => ({
    occurred_at: r.occurred_at, tokens: r.tokens, token_breakdown: r.token_breakdown, model: r.model, cost: r.cost
  });
  const head = first.records.map(clean);
  const fingerprint = JSON.stringify([url.origin, total, head]);
  if (cache.head === fingerprint) return cache.records;
  const rows = head.slice();
  for (let n = 2; rows.length < total; n++) {
    const next = await page(n);
    if (next.total !== total || !Array.isArray(next.records) || !next.records.length) throw Error('unstable-page');
    rows.push(...next.records.map(clean));
  }
  if (rows.length !== total) throw Error('unstable-page');
  cache.records = rows;
  cache.head = fingerprint;
  return rows;
}

/** @param {Tool} tool @param {AbortSignal} signal @param {Dict} cache */
async function readRows(tool, signal, cache) {
  if (tool.source === 'clidex') return clidexRecords(signal, cache);
  /** @type {Dict[]} */
  const rows = [];
  const append = (/** @type {any} */ data) => {
    const block = tool.fields.records ? get(data, tool.fields.records) : data;
    for (const row of Array.isArray(block) ? block : [block]) {
      if (rows.length >= limits.rows) throw Error('limit');
      rows.push(row);
    }
  };
  if (tool.source === 'api') append(await readJson(tool.location, signal));
  else if (tool.source === 'sqlite') {
    const db = openDb(tool.location, resolveSqlite({}));
    try {
      db.exec('PRAGMA trusted_schema=OFF');
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? AND sql NOT LIKE 'CREATE VIRTUAL%'").get(tool.table)) throw Error('invalid-table');
      for (const row of db.prepare('SELECT * FROM "' + tool.table + '"').iterate()) append(row);
    } finally { db.close(); }
  } else {
    const files = tool.source === 'directory'
      ? (await fs.readdir(tool.location, { withFileTypes: true }))
        .filter(f => f.isFile() && /\.(?:jsonl?|ndjson|log)$/i.test(f.name)).map(f => path.join(tool.location, f.name))
      : [tool.location];
    if (files.length > limits.files) throw Error('limit');
    let bytes = 0;
    for (const file of files) {
      const stat = await fs.lstat(file);
      bytes += stat.size;
      if (!stat.isFile() || bytes > limits.bytes) throw Error('limit');
      const text = (await fs.readFile(file, { encoding: 'utf8', signal })).replace(/^\uFEFF/, '');
      if (!text.trim()) continue;
      if (/\.json$/i.test(file)) append(JSON.parse(text));
      else for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let data;
        try { data = JSON.parse(line); } catch { continue; }
        append(data);
      }
    }
  }
  return rows;
}

/** @param {Tool} tool @param {Dict[]} raw @param {{ matched?: number }} [meta] */
function parseRows(tool, raw, meta) {
  const fields = tool.source === 'clidex' ? { ...clidexFields, key: '' } : tool.fields;
  const hasComponents = Boolean(fields.input || fields.output || fields.read || fields.write);
  const seen = new Map();
  const rows = [];
  let matched = 0;
  for (const item of raw) {
    const field = (/** @type {keyof typeof fields} */ key) => get(item, fields[key]);
    const time = field('time');
    if (!time) continue;
    const date = /^\d{10,13}$/.test(String(time)) ? new Date(Number(time) * (Number(time) < 1e11 ? 1000 : 1))
      : new Date(/^\d{4}-\d{2}-\d{2}$/.test(String(time)) ? time + 'T12:00:00' : time);
    if (!Number.isFinite(date.getTime())) continue;
    const rawInput = field('input');
    const rawOutput = field('output');
    const rawRead = field('read');
    const rawWrite = field('write');
    const rawTotal = field('total');
    if (rawInput == null && rawOutput == null && rawTotal == null) continue;
    const input = Number(rawInput ?? 0);
    const outputTokens = Number(rawOutput ?? 0);
    const cacheReadTokens = Number(rawRead ?? 0);
    const cacheWriteTokens = Number(rawWrite ?? 0);
    const totalTokens = Number(rawTotal ?? (input + outputTokens + cacheReadTokens + cacheWriteTokens));
    const cost = field('cost');
    const costUsd = Number(cost ?? 0);
    const model = String(field('model') || 'unknown').trim().toLowerCase();
    if (![input, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens].every(n => Number.isSafeInteger(n) && n >= 0)
      || outputTokens + cacheReadTokens + cacheWriteTokens > totalTokens || !Number.isFinite(costUsd) || costUsd < 0
      || !model || model.length > 160 || model in Object.prototype) continue;
    matched += 1;
    if (!totalTokens && !costUsd) continue;
    const row = {
      client: tool.id, model, date: localDayKey(date), totalTokens,
      ...(hasComponents
        ? { outputTokens, cacheReadTokens, cacheWriteTokens }
        : { unclassifiedTokens: totalTokens }),
      costUsd, unpricedTokens: cost == null ? totalTokens : 0, messageCount: 1
    };
    const key = field('key');
    if (key != null && key !== '') seen.set(String(key), row);
    else rows.push(row);
  }
  if (meta) meta.matched = matched;
  return rows.concat([...seen.values()]);
}

/** @param {Tool} tool @param {Dict} [cache] @param {AbortSignal} [signal] */
async function scanTool(tool, cache = {}, signal) {
  const deadline = AbortSignal.timeout(tool.source === 'clidex' ? 60000 : 10000);
  const raw = await readRows(tool, signal ? AbortSignal.any([signal, deadline]) : deadline, cache);
  const meta = { matched: 0 };
  const rows = parseRows(tool, raw, meta);
  if (raw.length && !meta.matched) throw Error('no-match');
  return rows;
}

/** @param {Dict} input */
async function previewTool(input) {
  try {
    const rows = await scanTool(normalizeTool(input));
    const period = extractUsageFromTokscale({ entries: rows });
    return { ok: true, count: rows.length, tokens: period.totalTokens, cost: period.costUsd,
      unpriced: rows.reduce((sum, row) => sum + row.unpricedTokens, 0), models: Object.keys(period.models).length };
  } catch {
    return { ok: false };
  }
}

/** @param {Dict[]} rows */
function graphFromRows(rows) {
  const days = new Map();
  for (const row of rows) {
    const clients = days.get(row.date) || [];
    const { totalTokens, outputTokens: output = 0, cacheReadTokens: cacheRead = 0, cacheWriteTokens: cacheWrite = 0, unclassifiedTokens } = row;
    clients.push({
      client: row.client,
      model: row.model,
      cost: row.costUsd,
      unpricedTokens: row.unpricedTokens,
      messages: 1,
      ...(unclassifiedTokens ? { tokenComponentsAvailable: false, unclassifiedTokens } : {}),
      tokens: { input: totalTokens - output - cacheRead - cacheWrite, output, cacheRead, cacheWrite }
    });
    days.set(row.date, clients);
  }
  return parseGraphResult({ contributions: Array.from(days, ([date, clients]) => ({ date, clients })) });
}

// Keep tool snapshots outside tokscale anchors. Replacing a file, repeated
// polling and a watch tick against another client must never add a delta twice.
/** @param {Dict} summary @param {Dict} options */
async function includeCustomTools(summary, options) {
  const cache = options.customToolCache || new Map();
  const todayKey = summary.periodWindows.today.key;
  /** @type {Dict[]} */
  const rows = [];
  for (const tool of normalizeTools(options.customTools)) {
    if (!tool.enabled) continue;
    const entry = cache.get(tool.id) || {};
    cache.set(tool.id, entry);
    const ttl = ['api', 'clidex'].includes(tool.source) ? 30000 : 2000;
    if (!entry.at || Date.now() - entry.at >= ttl) {
      entry.at = Date.now();
      try {
        entry.rows = await scanTool(tool, entry, options.signal);
      } catch {
        options.signal?.throwIfAborted();
        options.logger?.('Custom tool unavailable: ' + tool.id);
      }
    }
    if (!entry.rows) continue;
    summary.trackedClients.push(tool.id);
    for (const row of entry.rows) if (row.date <= todayKey) rows.push(row);
  }
  if (!rows.length) return;
  const period = (/** @type {string} */ start, end = todayKey) => {
    const matched = rows.filter(r => r.date >= start && r.date <= end);
    const built = extractUsageFromTokscale({ entries: matched });
    const unclassified = matched.reduce((sum, r) => sum + (r.unclassifiedTokens || 0), 0);
    if (unclassified > 0) {
      built.unclassifiedTokens = unclassified;
      built.capabilities.tokenComponents = false;
      /** @type {Record<string, number>} */
      const clientUnclassified = built.clientUnclassifiedTokens;
      /** @type {Record<string, number>} */
      const modelUnclassified = built.modelUnclassifiedTokens;
      for (const r of matched) {
        if (!r.unclassifiedTokens) continue;
        clientUnclassified[r.client] = (clientUnclassified[r.client] || 0) + r.unclassifiedTokens;
        modelUnclassified[r.model] = (modelUnclassified[r.model] || 0) + r.unclassifiedTokens;
      }
    }
    return built;
  };
  const todayOverlay = period(todayKey);
  if (todayOverlay.totalTokens > 0 || todayOverlay.costUsd > 0) {
    Object.defineProperty(summary, '_customTodayOverlay', { value: todayOverlay, enumerable: false, configurable: true });
  }
  summary.today = mergePeriods(summary.today, todayOverlay);
  summary.month = mergePeriods(summary.month, period(todayKey.slice(0, 7) + '-01'));
  summary.allTime = mergePeriods(summary.allTime, period(options.allTimeSince || ''));
  for (const [key, window] of Object.entries(summary.nativeRangeWindows || {})) {
    summary.nativeRanges[key] = mergePeriods(summary.nativeRanges[key], period(window.start, window.end));
  }
  // Only synthesize custom-only history when no built-in clients are tracked;
  // otherwise a missing summary.history signals a native history failure and
  // must stay absent so deviceState preserves its retained native history.
  const hasBuiltInClients = Boolean(String(options.clients || '').trim());
  if (options.historyEnabled !== false && (options.includeHistory || options.historyBaseline) && (summary.history || !hasBuiltInClients)) {
    const range = { todayKey, capDays: options.historyCapDays };
    const history = normalizeHistory(graphFromRows(rows), range);
    summary.history = summary.history ? mergeHistories([summary.history, history], range) : history;
  }
}

module.exports = { normalizeTool, normalizeTools, parseRows, scanTool, previewTool, includeCustomTools };
