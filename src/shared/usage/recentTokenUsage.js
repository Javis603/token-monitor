// @ts-check
'use strict';

const { normalizeClientName } = require('../usage');
const { hasDisjointReasoning, localDayKey, normalizeTokscaleModelNameForClient } = require('../history');

/** @typedef {{input: number, output: number, cacheRead: number, cacheWrite: number, cacheWrite1h: number, reasoning: number}} TokenBreakdown */
/** @typedef {{tokens: number, tokenBreakdown?: TokenBreakdown | null, messageCount?: number | null, turnCount?: number | null}} UsageCounts */
/** @typedef {UsageCounts & {cost: number, unpricedTokens: number}} ModelUsage */
/** @typedef {UsageCounts & {cost?: number | null, models: Record<string, ModelUsage> | null}} ClientUsage */
/** @typedef {Record<string, ClientUsage | number>} HourCounts */
/** @typedef {Record<string, HourCounts>} ClientHours */
/** @typedef {Record<string, {hours: HourCounts, through: string}>} TodayHours */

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

/** @param {any} raw @param {string[]} clients @returns {ClientHours | null} */
function readHourlyCounts(raw, clients) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  /** @type {ClientHours} */
  const result = Object.create(null);
  for (const client of clients) result[client] = {};
  for (const [hour, entries] of Object.entries(raw)) {
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:00$/.test(hour) || !entries || typeof entries !== 'object') continue;
    for (const [name, fields] of Object.entries(entries)) {
      const client = normalizeClientName(name);
      if (!client || !result[client] || !fields) continue;
      const counts = readCounts(fields, client);
      if (!counts) continue;
      const cost = Number.isFinite(fields.cost) ? fields.cost : null;
      const models = readModels(fields.models, client);
      if (!counts.tokens && !counts.messageCount && !counts.turnCount && !models) continue;
      const prior = result[client][hour];
      if (prior && typeof prior !== 'number') {
        addCounts(prior, counts);
        prior.cost = prior.cost == null || cost == null ? null : prior.cost + cost;
        if (prior.models && models) addModels(prior.models, models);
        else prior.models = null;
      } else {
        result[client][hour] = { ...counts, cost, models };
      }
    }
  }
  return result;
}

/** @param {Record<string, Record<string, unknown>>} hours */
function rollingHourlyTokens(hours) {
  return Object.fromEntries(Object.entries(hours).map(([hour, byClient]) => [
    hour,
    Object.entries(byClient).reduce((total, [name, fields]) => {
      const client = normalizeClientName(name);
      return client ? total + (readCounts(fields, client)?.tokens || 0) : total;
    }, 0)
  ]));
}

/** @param {ClientHours} partitions @param {string} todayKey */
function splitHourlyCounts(partitions, todayKey) {
  /** @type {ClientHours} */
  const past = {};
  /** @type {ClientHours} */
  const today = {};
  for (const [client, hours] of Object.entries(partitions)) {
    past[client] = {};
    today[client] = {};
    for (const [hour, count] of Object.entries(hours)) {
      (hour.slice(0, 10) === todayKey ? today : past)[client][hour] = count;
    }
  }
  return { past, today };
}

/** @param {ClientHours} counts @param {string} through @returns {TodayHours} */
function coverTodayHours(counts, through) {
  return Object.fromEntries(Object.entries(counts).map(([client, hours]) => [client, { hours, through }]));
}

/** @param {Date} date */
function wallHour(date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours());
}

const HOUR_MS = 3_600_000;

/** @param {Date} date @param {number} [offset] */
function hourlyKey(date, offset = 0) {
  return new Date(wallHour(date) + offset * HOUR_MS).toISOString().slice(0, 13).replace('T', ' ') + ':00';
}

/** @param {number} wall */
function localHourStart(wall) {
  const label = new Date(wall);
  const normalized = new Date(label.getUTCFullYear(), label.getUTCMonth(), label.getUTCDate(), label.getUTCHours());
  if (wallHour(normalized) === wall && normalized.getMinutes() === 0) return +normalized;
  // The Date constructor shifts a time in a DST gap forward by the gap size.
  // Find the transition itself so a partially skipped hour keeps its data.
  let high = +normalized;
  let low = high - (wallHour(normalized) - wall + normalized.getMinutes() * 60_000);
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (wallHour(new Date(mid)) < wall) low = mid;
    else high = mid;
  }
  return wallHour(new Date(high)) === wall ? high : null;
}

/**
 * @param {{partitions: ClientHours, from: string} | null} past
 * @param {TodayHours} today
 * @param {Date} now
 * @param {boolean} incomplete
 */
function recentTokenUsage(past, today, now, incomplete) {
  const bars = [];
  const todayKey = localDayKey(now);
  const clients = Object.entries(today);
  const pastClients = Object.entries(past?.partitions || {});
  let end = +now;
  for (let back = 0; back < 24; back++) {
    const start = localHourStart(wallHour(now) - back * HOUR_MS);
    if (start === null) continue;
    const key = hourlyKey(now, -back);
    const current = key.slice(0, 10) === todayKey;
    const values = current ? clients.map(([client, value]) => [client, value.hours[key]]) : pastClients.map(([client, hours]) => [client, hours[key]]);
    const confirmed = current ? clients.every(([, client]) => key <= client.through) : past && key >= past.from;
    const usage = summarizeHour(/** @type {Array<[string, ClientUsage | number | undefined]>} */ (values), Boolean(confirmed));
    bars.push({ start, end, ...usage, partial: !confirmed });
    end = start;
    incomplete ||= !confirmed;
  }
  return { bars: bars.reverse(), incomplete };
}

/** @param {Array<[string, ClientUsage | number | undefined]>} entries @param {boolean} confirmed */
function summarizeHour(entries, confirmed) {
  /** @type {Record<string, UsageCounts & {cost: number | null, unpricedTokens: number}>} */
  const perClient = Object.create(null);
  /** @type {Record<string, ModelUsage>} */
  const perModel = Object.create(null);
  /** @type {UsageCounts} */
  const counts = emptyCounts();
  let cost = 0;
  let unpricedTokens = 0;
  let hasDetails = true;
  for (const [client, value] of entries) {
    if (value === undefined) continue;
    // Prior persisted scan anchors store the same client/hour partition as a number.
    const usage = typeof value === 'number' ? { tokens: value, models: null } : value;
    /** @type {UsageCounts & {cost: number | null, unpricedTokens: number}} */
    const totals = { ...emptyCounts(), cost: null, unpricedTokens: 0 };
    addCounts(totals, usage);
    addCounts(counts, usage);
    if (usage.models) {
      addModels(perModel, usage.models);
      let modelCost = 0;
      for (const model of Object.values(usage.models)) {
        modelCost += model.cost;
        totals.unpricedTokens += model.unpricedTokens;
      }
      totals.cost = usage.cost ?? modelCost;
      cost += totals.cost;
      unpricedTokens += totals.unpricedTokens;
    } else {
      hasDetails = false;
    }
    perClient[client] = totals;
  }
  const hasRecord = confirmed || Object.keys(perClient).length > 0;
  return {
    tokens: hasRecord ? counts.tokens : null,
    messageCount: hasRecord ? counts.messageCount : null,
    turnCount: hasRecord ? counts.turnCount : null,
    tokenBreakdown: hasRecord ? counts.tokenBreakdown : null,
    cost: hasRecord && hasDetails ? cost : null,
    unpricedTokens,
    perClient,
    perModel: hasRecord && hasDetails ? perModel : null
  };
}

module.exports = { addHourlyModelUsage, coverTodayHours, hourlyKey, readHourlyCounts, recentTokenUsage, rollingHourlyTokens, splitHourlyCounts };
