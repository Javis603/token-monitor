// @ts-check
'use strict';

const { normalizeClientName } = require('../usage');
const { hasDisjointReasoning, normalizeTokscaleModelNameForClient } = require('../history');

/** @typedef {{input: number, output: number, cacheRead: number, cacheWrite: number, cacheWrite1h: number, reasoning: number}} TokenBreakdown */
/** @typedef {{tokens: number, tokenBreakdown?: TokenBreakdown | null, messageCount?: number | null, turnCount?: number | null}} UsageCounts */
/** @typedef {UsageCounts & {cost: number, unpricedTokens: number}} ModelUsage */
/** @param {any} fields @param {string} client */
function countTokens(fields, client) {
  if (!fields) return 0;
  return fields.input + fields.output + fields.cache_read + fields.cache_write
    + (hasDisjointReasoning(client) ? fields.reasoning : 0);
}

function emptyCounts() {
  return {
    tokens: 0, messageCount: 0, turnCount: 0,
    tokenBreakdown: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0 }
  };
}

/** @param {any} fields @param {string} client @returns {UsageCounts | null} */
function readCounts(fields, client) {
  if (!fields || typeof fields !== 'object') return null;
  const tokens = countTokens(fields, client);
  if (!Number.isFinite(tokens) || tokens < 0) return null;
  const tokenBreakdown = {
    input: fields.input, output: fields.output, cacheRead: fields.cache_read, cacheWrite: fields.cache_write,
    cacheWrite1h: fields.cache_write_1h ?? 0, reasoning: fields.reasoning ?? 0
  };
  if (!Object.values(tokenBreakdown).every(Number.isFinite)) return null;
  return {
    tokens,
    messageCount: Number.isInteger(fields.messageCount) && fields.messageCount >= 0 ? fields.messageCount : null,
    turnCount: Number.isInteger(fields.turnCount) && fields.turnCount >= 0 ? fields.turnCount : null,
    tokenBreakdown
  };
}

/** @param {UsageCounts} target @param {UsageCounts} source */
function addCounts(target, source) {
  target.tokens += source.tokens;
  target.messageCount = target.messageCount == null || source.messageCount == null ? null : target.messageCount + source.messageCount;
  target.turnCount = target.turnCount == null || source.turnCount == null ? null : target.turnCount + source.turnCount;
  const into = target.tokenBreakdown;
  const counts = source.tokenBreakdown;
  if (into && counts) {
    into.input += counts.input;
    into.output += counts.output;
    into.cacheRead += counts.cacheRead;
    into.cacheWrite += counts.cacheWrite;
    into.cacheWrite1h += counts.cacheWrite1h;
    into.reasoning += counts.reasoning;
  } else {
    target.tokenBreakdown = null;
  }
}

/** @param {ModelUsage | undefined} target @param {ModelUsage} source */
function addHourlyModelUsage(target, source) {
  const total = target ?? { ...emptyCounts(), cost: 0, unpricedTokens: 0 };
  addCounts(total, source);
  total.cost += source.cost;
  total.unpricedTokens += source.unpricedTokens;
  return total;
}

/** @param {Record<string, ModelUsage>} target @param {Record<string, ModelUsage>} source */
function addModels(target, source) {
  for (const [model, usage] of Object.entries(source)) target[model] = addHourlyModelUsage(target[model], usage);
}

/** @param {any} source @param {string} client */
function readModels(source, client) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  /** @type {Record<string, ModelUsage>} */
  const models = Object.create(null);
  for (const [name, fields] of Object.entries(source)) {
    const model = normalizeTokscaleModelNameForClient(name, client);
    const counts = readCounts(fields, client);
    const cost = Number(fields?.cost);
    const unpricedTokens = countTokens(fields?.unpriced, client);
    if (!model || !counts || !Number.isFinite(cost) || !Number.isFinite(unpricedTokens)) return null;
    addModels(models, { [model]: { ...counts, cost, unpricedTokens } });
  }
  return models;
}

const HOUR_MS = 3_600_000;

/** @param {Record<string, unknown>} hours @param {number} start @param {number} end */
function rollingHourlyBars(hours, start, end) {
  const bars = [];
  for (let hour = start; hour < end; hour += HOUR_MS) {
    bars.push({ start: hour, end: Math.min(end, hour + HOUR_MS), ...summarizeHour(hours[hour]) });
  }
  return bars;
}

/** @param {any} entries */
function summarizeHour(entries) {
  /** @type {Record<string, UsageCounts & {cost: number | null, unpricedTokens: number}>} */
  const perClient = Object.create(null);
  /** @type {Record<string, ModelUsage>} */
  const perModel = Object.create(null);
  /** @type {UsageCounts} */
  const counts = emptyCounts();
  let cost = 0;
  let unpricedTokens = 0;
  let hasDetails = true;
  for (const [name, fields] of Object.entries(entries ?? {})) {
    const client = normalizeClientName(name);
    const usage = client && readCounts(fields, client);
    if (!usage) continue;
    /** @type {UsageCounts & {cost: number | null, unpricedTokens: number}} */
    const totals = perClient[client] ?? { ...emptyCounts(), cost: 0, unpricedTokens: 0 };
    addCounts(totals, usage);
    addCounts(counts, usage);
    const models = readModels(fields.models, client);
    if (models) {
      addModels(perModel, models);
      const modelCost = Number.isFinite(fields.cost) ? fields.cost : Object.values(models).reduce((sum, model) => sum + model.cost, 0);
      const missingPrice = Object.values(models).reduce((sum, model) => sum + model.unpricedTokens, 0);
      if (totals.cost != null) totals.cost += modelCost;
      totals.unpricedTokens += missingPrice;
      cost += modelCost;
      unpricedTokens += missingPrice;
    } else {
      totals.cost = null;
      hasDetails = false;
    }
    perClient[client] = totals;
  }
  return {
    tokens: counts.tokens,
    messageCount: counts.messageCount,
    turnCount: counts.turnCount,
    tokenBreakdown: counts.tokenBreakdown,
    cost: hasDetails ? cost : null,
    unpricedTokens,
    perClient,
    perModel: hasDetails ? perModel : null
  };
}

module.exports = { addHourlyModelUsage, rollingHourlyBars };
