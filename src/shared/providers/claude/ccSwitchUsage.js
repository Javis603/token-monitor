// @ts-check
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { localDayKey } = require('../../history');
const { extractUsageFromTokscale } = require('../../usage');
const { estimatedCost, resolveLocalUsagePricing } = require('../../usage/localPricing');
const { findSessionFiles, findClaudeExtraSessionFiles } = require('../../sessionFiles');
const { claudeSessionRoots, claudeExtraSessionRoots } = require('./paths');

/**
 * @typedef {import('../../usage/localPricing').Usage} Usage
 * @typedef {{model: string, at: number, tokens: Usage}} Request
 * @typedef {{timestamp: string, lastTimestamp: string, model: string, tokens: Usage}} Turn
 * @typedef {{client:string, sessionId:string, models:Record<string, number>}} Session
 * @typedef {{homeDir:string, env:NodeJS.ProcessEnv, customScanPaths?:unknown, now:Date, allTimeSince:string,
 *   nativePeriod:{sessions:Record<string,Session>, clientModels:Record<string,Record<string,number>>},
 *   pricing:import('../../usage/localPricing').Options}} Options
 */

// request_id is the table's primary key. Neither it nor the proxy session id is
// the id in a Desktop transcript. Don't read either (or provider/account data).
// Semantics 2 stores uncached input separately. Older counters are ambiguous.
/** @param {string} file @param {number} since @param {number} now */
function readRequests(file, since, now) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  /** @type {Request[]} */
  const requests = [];
  try {
    const query = db.prepare(`SELECT model, created_at, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens
      FROM proxy_request_logs WHERE app_type IN ('claude', 'claude-desktop') AND data_source = 'proxy'
      AND status_code BETWEEN 200 AND 299 AND input_token_semantics = 2
      AND created_at BETWEEN ? AND ? ORDER BY created_at`);
    for (const row of query.iterate(since / 1000, Math.floor(now / 1000))) {
      const model = typeof row.model === 'string' ? row.model.trim() : '';
      if (!/^[a-z0-9][a-z0-9._:/+@-]{0,199}$/i.test(model) || Object.hasOwn(Object.prototype, model)) continue;
      const counters = [row.input_tokens, row.output_tokens, row.cache_read_tokens, row.cache_creation_tokens];
      if (!counters.every(n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)) continue;
      const [input, output, cacheRead, cacheWrite] = counters.map(Number);
      const at = Number(row.created_at) * 1000;
      const total = input + output + cacheRead + cacheWrite;
      if (!total || !Number.isSafeInteger(total) || !Number.isSafeInteger(at)) continue;
      requests.push({ model, at, tokens: { input, output, cacheRead, cacheWrite, total } });
    }
  } finally {
    db.close();
  }
  return requests;
}

// Only transcripts for models actually present in both sources are needed.
// Keep numerical observations, never the JSONL content, across watch ticks.
/** @type {Map<string, {stamp:string, turns:Turn[]}>} */
const cache = new Map();
/** @param {string} file */
function turnsFor(file) {
  const stat = fs.statSync(file);
  const stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  const saved = cache.get(file);
  if (saved?.stamp === stamp) return saved.turns;
  const { readClaudeUsageTurns } = require('../../sessionDetail');
  const turns = readClaudeUsageTurns(file);
  if (cache.size >= 128) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  cache.set(file, { stamp, turns });
  return turns;
}

/** @param {string} model @param {Usage} t */
function signature(model, t) {
  return `${model}:${t.input}:${t.output}:${t.cacheRead}:${t.cacheWrite}`;
}

/** @param {Request[]} requests @param {Options} options @param {number} since */
function missingRequests(requests, options, since) {
  const native = options.nativePeriod.clientModels.claude || {};
  const shared = new Set(requests.map(r => r.model).filter(model => native[model] > 0));
  if (!shared.size) return requests;
  const sessions = Object.values(options.nativePeriod.sessions).filter(s => s.client === 'claude'
    && Object.keys(s.models).some(model => shared.has(model)));
  const wanted = new Set(sessions.map(s => s.sessionId));
  /** @type {Map<string,string>} */
  const files = new Map();
  const { projects, transcripts } = claudeSessionRoots(options);
  for (const root of [projects, transcripts, ...claudeExtraSessionRoots(options)]) {
    if (!wanted.size) break;
    const find = root === projects || root === transcripts ? findSessionFiles : findClaudeExtraSessionFiles;
    for (const [id, file] of find(root, wanted)) {
      files.set(id, file);
      wanted.delete(id);
    }
  }
  /** @type {Map<string,number>} */
  const verified = new Map();
  /** @type {Map<string,Request[]>} */
  const candidates = new Map();
  for (const row of requests) {
    if (!shared.has(row.model)) continue;
    const key = signature(row.model, row.tokens);
    const list = candidates.get(key) || [];
    list.push(row);
    candidates.set(key, list);
  }
  /** @type {Set<Request>} */
  const matched = new Set();
  for (const session of sessions) {
    const file = files.get(session.sessionId);
    if (!file) continue;
    let turns;
    try { turns = turnsFor(file); } catch { continue; }
    /** @type {Map<string,number>} */
    const totals = new Map();
    for (const turn of turns) {
      const start = Date.parse(turn.timestamp);
      const end = Date.parse(turn.lastTimestamp);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < since || !shared.has(turn.model)) continue;
      totals.set(turn.model, (totals.get(turn.model) || 0) + turn.tokens.total);
      // The proxy timestamps completion to seconds; Claude can stream many
      // blocks over a long interval. Each turn consumes at most one request.
      const rows = candidates.get(signature(turn.model, turn.tokens));
      const hit = rows?.find(r => !matched.has(r) && r.at >= start - 2000 && r.at <= end + 2000);
      if (hit) matched.add(hit);
    }
    for (const [model, count] of totals) {
      if (count === session.models[model]) verified.set(model, (verified.get(model) || 0) + count);
    }
  }
  // A compacted, retained or concurrently updated transcript may not explain
  // all scanner tokens. In that case, never add a second copy of that model.
  return requests.filter(r => !matched.has(r) && (!shared.has(r.model) || verified.get(r.model) === native[r.model]));
}

/** @param {Options} options */
async function readCcSwitchUsage(options) {
  const file = path.join(options.homeDir, '.cc-switch', 'cc-switch.db');
  if (!fs.existsSync(file)) return null;
  const since = Date.parse(`${options.allTimeSince}T00:00:00`);
  if (!Number.isFinite(since)) return null;
  const requests = readRequests(file, since, options.now.getTime());
  if (!requests.length) return null;
  const missing = missingRequests(requests, options, since);
  if (!missing.length) return null;
  const prices = await resolveLocalUsagePricing(missing, options.pricing);
  /** @typedef {{client:string, modelId:string, tokens:Usage, cost:number, unpricedTokens:number, messages:number}} ModelDay */
  /** @type {Map<string,Map<string,ModelDay>>} */
  const days = new Map();
  for (const { model, at, tokens } of missing) {
    const date = localDayKey(new Date(at));
    /** @type {Map<string,ModelDay>} */
    const models = days.get(date) || new Map();
    const entry = models.get(model) || {
      client: 'claude', modelId: model, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      cost: 0, unpricedTokens: 0, messages: 0
    };
    const estimate = estimatedCost(tokens, prices[model.toLowerCase()]);
    for (const k of /** @type {const} */ (['input', 'output', 'cacheRead', 'cacheWrite', 'total'])) entry.tokens[k] += tokens[k];
    entry.cost += estimate.cost;
    entry.unpricedTokens += estimate.unpricedTokens;
    models.set(model, entry);
    days.set(date, models);
  }
  // A proxy request isn't a new user message or a session. Keep the supplement
  // unattributed rather than guessing a project or inflating activity metrics.
  const contributions = Array.from(days, ([date, models]) => ({ date, clients: [...models.values()] }));
  const entries = contributions.flatMap(({ date, clients }) => clients.map(row => ({
    date, client: row.client, model: row.modelId, ...row.tokens, cost: row.cost, unpricedTokens: row.unpricedTokens
  })));
  /** @param {string} start @param {string} end */
  const range = (start, end) => extractUsageFromTokscale({ entries: entries.filter(e => e.date >= start && e.date <= end) });
  const today = localDayKey(options.now);
  return { today: range(today, today), month: range(today.slice(0, 7) + '-01', today),
    allTime: extractUsageFromTokscale({ entries }), range, graph: { contributions } };
}

module.exports = { readCcSwitchUsage };
