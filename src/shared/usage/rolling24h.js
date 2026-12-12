// @ts-check
'use strict';

const {
  dayKeyAddDays,
  hasDisjointReasoning,
  localDayKey,
  normalizeTokscaleModelNameForClient
} = require('../history');
const {
  emptyPeriod,
  mergePeriods,
  normalizeClientName,
  projectRollupFromSessions
} = require('../usage');

/**
 * @typedef {{
 *   hour: number,
 *   input: number,
 *   output: number,
 *   cacheRead: number,
 *   cacheWrite: number,
 *   cost: number,
 *   messageCount: number,
 *   models: string[]
 * }} HourlyBucket
 *
 * @typedef {{
 *   dayKey: string,
 *   clients: Record<string, HourlyBucket[]>
 * }} YesterdayHourlySnapshot
 *
 * @typedef {{
 *   todayKey: string,
 *   yesterdayKey: string,
 *   hour: number,
 *   startHourKey: string,
 *   endHourKey: string,
 *   startsAt: string,
 *   endsAt: string,
 *   startsAtMs: number,
 *   endsAtMs: number
 * }} Rolling24hWindow
 */

const HOUR_KEY_PATTERN = /^(\d{4}-\d{2}-\d{2}) (\d{2}):00$/;

/** @param {unknown} value */
function finiteNonNegative(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
}

/** @param {unknown} value */
function roundNonNegative(value) {
  return Math.max(0, Math.round(finiteNonNegative(value)));
}

/** @param {unknown} value */
function roundCost(value) {
  return Number(finiteNonNegative(value).toFixed(6));
}

/** @param {number} hour */
function padHour(hour) {
  return String(hour).padStart(2, '0');
}

/** @param {string} key */
function parseLocalDayStart(key, hour = 0) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''));
  if (!match) return null;
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), hour, 0, 0, 0);
}

/**
 * Exact epoch ms of the next local top-of-hour boundary, resilient across DST
 * transitions and non-whole-hour UTC offsets.
 * @param {Date} now
 */
function nextLocalHourBoundaryMs(now) {
  const ms = now.getTime();
  const rem = (59 - now.getMinutes()) * 60_000
    + (59 - now.getSeconds()) * 1000
    + (1000 - now.getMilliseconds());
  return ms + Math.max(1, rem);
}

/**
 * Computes the 24-hour local rolling window ending at `now`'s current hour:
 * all of Today (`00:00..currentHour:00`) plus Yesterday (`(currentHour + 1):00..23:00`).
 * @param {Date} [now]
 * @returns {Rolling24hWindow}
 */
function computeRolling24hWindow(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  const todayKey = localDayKey(date);
  const yesterdayKey = dayKeyAddDays(todayKey, -1);
  const hour = date.getHours();
  const startHour = hour + 1;
  const startDate = startHour <= 23
    ? parseLocalDayStart(yesterdayKey, startHour)
    : parseLocalDayStart(todayKey, 0);
  const startsAtMs = startDate ? startDate.getTime() : date.getTime() - 24 * 3_600_000;
  const endsAtMs = nextLocalHourBoundaryMs(date);
  const startHourKey = startHour <= 23
    ? `${yesterdayKey} ${padHour(startHour)}:00`
    : `${todayKey} 00:00`;
  const endHourKey = `${todayKey} ${padHour(hour)}:00`;
  return {
    todayKey,
    yesterdayKey,
    hour,
    startHourKey,
    endHourKey,
    startsAt: new Date(startsAtMs).toISOString(),
    endsAt: new Date(endsAtMs).toISOString(),
    startsAtMs,
    endsAtMs
  };
}

/**
 * Parses a single-client `tokscale hourly --json` output into normalized
 * per-hour buckets for `dayKey`.
 * @param {any} raw
 * @param {string} dayKey
 * @param {string} clientId
 * @returns {HourlyBucket[]}
 */
function parseHourlyClientEntries(raw, dayKey, clientId) {
  const entries = Array.isArray(raw?.entries) ? raw.entries : [];
  /** @type {Map<number, { hour: number, input: number, output: number, cacheRead: number, cacheWrite: number, cost: number, messageCount: number, models: Set<string> }>} */
  const byHour = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const match = HOUR_KEY_PATTERN.exec(String(entry.hour || '').trim());
    if (!match || match[1] !== dayKey) continue;
    const hour = Number(match[2]);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) continue;
    const input = roundNonNegative(entry.input);
    const output = roundNonNegative(entry.output);
    const cacheRead = roundNonNegative(entry.cacheRead ?? entry.cache_read);
    const cacheWrite = roundNonNegative(entry.cacheWrite ?? entry.cache_write);
    const cost = finiteNonNegative(entry.cost ?? entry.costUsd ?? entry.cost_usd);
    const messageCount = roundNonNegative(entry.messageCount ?? entry.message_count);
    if (input + output + cacheRead + cacheWrite === 0 && cost === 0) continue;
    let bucket = byHour.get(hour);
    if (!bucket) {
      bucket = {
        hour,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
        messageCount: 0,
        models: new Set()
      };
      byHour.set(hour, bucket);
    }
    bucket.input += input;
    bucket.output += output;
    bucket.cacheRead += cacheRead;
    bucket.cacheWrite += cacheWrite;
    bucket.cost += cost;
    bucket.messageCount += messageCount;
    for (const rawModel of Array.isArray(entry.models) ? entry.models : []) {
      const canonical = normalizeTokscaleModelNameForClient(rawModel, clientId);
      if (canonical) bucket.models.add(canonical);
    }
  }
  return [...byHour.values()]
    .sort((left, right) => left.hour - right.hour)
    .map((bucket) => ({
      hour: bucket.hour,
      input: bucket.input,
      output: bucket.output,
      cacheRead: bucket.cacheRead,
      cacheWrite: bucket.cacheWrite,
      cost: roundCost(bucket.cost),
      messageCount: bucket.messageCount,
      models: [...bucket.models].sort()
    }));
}

/**
 * Validates that a saved/anchored yesterdayHourly snapshot matches `yesterdayKey`.
 * @param {any} saved
 * @param {string} yesterdayKey
 * @returns {YesterdayHourlySnapshot | null}
 */
function matchingYesterdayHourly(saved, yesterdayKey) {
  if (!saved || typeof saved !== 'object' || saved.dayKey !== yesterdayKey) return null;
  if (!saved.clients || typeof saved.clients !== 'object' || Array.isArray(saved.clients)) return null;
  return saved;
}

/**
 * Active canonical client IDs that have non-zero usage in a period.
 * @param {any} period
 * @returns {string[]}
 */
function activeClientsInPeriod(period) {
  if (!period || typeof period !== 'object') return [];
  const active = new Set();
  for (const [raw, tokens] of Object.entries(period.clients || {})) {
    const client = normalizeClientName(raw);
    if (client && finiteNonNegative(tokens) > 0) active.add(client);
  }
  for (const [raw, cost] of Object.entries(period.clientCosts || {})) {
    const client = normalizeClientName(raw);
    if (client && finiteNonNegative(cost) > 0) active.add(client);
  }
  return [...active].sort();
}

/** @param {HourlyBucket} bucket */
function bucketBaseTokens(bucket) {
  return roundNonNegative(bucket.input)
    + roundNonNegative(bucket.output)
    + roundNonNegative(bucket.cacheRead)
    + roundNonNegative(bucket.cacheWrite);
}

/**
 * Largest-remainder integer allocation under optional per-key caps, guaranteeing
 * the allocated values sum to `Math.min(budget, sum(caps))`.
 * @param {number} budget
 * @param {Array<{ key: string, weight: number, cap: number }>} items
 * @returns {Map<string, number>}
 */
function allocateIntegers(budget, items) {
  const result = new Map();
  let remaining = Math.max(0, Math.round(budget));
  const active = items
    .map((item) => ({
      key: item.key,
      weight: Math.max(0, Number(item.weight) || 0),
      cap: Math.max(0, Math.round(Number(item.cap) || 0)),
      allocated: 0
    }))
    .filter((item) => item.cap > 0);
  if (remaining <= 0 || !active.length) return result;

  // Iterative water-filling handles items that hit their cap.
  while (remaining > 0) {
    const open = active.filter((item) => item.allocated < item.cap);
    if (!open.length) break;
    const totalWeight = open.reduce((sum, item) => sum + item.weight, 0);
    const shares = open.map((item) => {
      const share = totalWeight > 0
        ? (remaining * item.weight) / totalWeight
        : remaining / open.length;
      const room = item.cap - item.allocated;
      const capped = Math.min(room, share);
      return { item, floor: Math.floor(capped), frac: capped - Math.floor(capped), hitCap: share >= room };
    });
    let progressed = 0;
    for (const entry of shares) {
      if (entry.floor > 0) {
        entry.item.allocated += entry.floor;
        remaining -= entry.floor;
        progressed += entry.floor;
      }
    }
    if (remaining <= 0) break;
    const anyUncapped = shares.some((entry) => !entry.hitCap && entry.item.allocated < entry.item.cap);
    if (progressed > 0 && shares.some((entry) => entry.hitCap) && anyUncapped) continue;
    const byFrac = shares
      .filter((entry) => entry.item.allocated < entry.item.cap)
      .sort((a, b) => (b.frac - a.frac) || (b.item.weight - a.item.weight) || a.item.key.localeCompare(b.item.key));
    if (!byFrac.length) break;
    for (const entry of byFrac) {
      if (remaining <= 0) break;
      entry.item.allocated += 1;
      remaining -= 1;
    }
    break;
  }

  for (const item of active) {
    if (item.allocated > 0) result.set(item.key, item.allocated);
  }
  return result;
}

/**
 * Proportional floating-point allocation under per-key caps (for USD costs).
 * @param {number} budget
 * @param {Array<{ key: string, weight: number, cap: number }>} items
 * @returns {Map<string, number>}
 */
function allocateFloats(budget, items) {
  const result = new Map();
  let remaining = finiteNonNegative(budget);
  const active = items
    .map((item) => ({
      key: item.key,
      weight: Math.max(0, Number(item.weight) || 0),
      cap: finiteNonNegative(item.cap),
      allocated: 0
    }))
    .filter((item) => item.cap > 0);
  if (remaining <= 0 || !active.length) return result;

  for (let pass = 0; pass < active.length + 1 && remaining > 1e-12; pass += 1) {
    const open = active.filter((item) => item.cap - item.allocated > 1e-12);
    if (!open.length) break;
    const totalWeight = open.reduce((sum, item) => sum + item.weight, 0);
    let hitCap = false;
    let allocatedPass = 0;
    for (const item of open) {
      const share = totalWeight > 0
        ? (remaining * item.weight) / totalWeight
        : remaining / open.length;
      const room = item.cap - item.allocated;
      if (share >= room - 1e-12) {
        item.allocated = item.cap;
        allocatedPass += room;
        hitCap = true;
      } else {
        item.allocated += share;
        allocatedPass += share;
      }
    }
    remaining = Math.max(0, remaining - allocatedPass);
    if (!hitCap) break;
  }

  for (const item of active) {
    const rounded = roundCost(item.allocated);
    if (rounded > 0) result.set(item.key, rounded);
  }
  return result;
}

/**
 * Solves per-model tokens, costs and components for a single client's included
 * yesterday buckets, using single-model hours and single-side models exactly
 * before apportioning any remaining multi-model overlap.
 *
 * @param {{
 *   clientId: string,
 *   yesterday: any,
 *   inBuckets: HourlyBucket[],
 *   outBuckets: HourlyBucket[],
 *   inTotal: number,
 *   inCost: number,
 *   inCacheRead: number,
 *   inCacheWrite: number,
 *   inOutput: number,
 *   inUnpriced: number,
 *   wholeYesterdayIncluded: boolean
 * }} input
 */
function resolveClientModels(input) {
  const {
    clientId,
    yesterday,
    inBuckets,
    outBuckets,
    inTotal,
    inCost,
    inCacheRead,
    inCacheWrite,
    inOutput,
    inUnpriced,
    wholeYesterdayIncluded
  } = input;

  /** @type {Record<string, number>} */
  const rawModels = yesterday?.clientModels?.[clientId]
    || (activeClientsInPeriod(yesterday).length === 1 ? yesterday?.models : null)
    || {};
  /** @type {Record<string, number>} */
  const rawCosts = yesterday?.clientModelCosts?.[clientId]
    || (activeClientsInPeriod(yesterday).length === 1 ? yesterday?.modelCosts : null)
    || {};

  const knownModelNames = new Set([
    ...Object.keys(rawModels),
    ...Object.keys(rawCosts)
  ]);

  if (wholeYesterdayIncluded && knownModelNames.size > 0) {
    /** @type {Record<string, number>} */
    const models = {};
    /** @type {Record<string, number>} */
    const modelCosts = {};
    for (const model of knownModelNames) {
      const tokens = roundNonNegative(rawModels[model]);
      const cost = roundCost(rawCosts[model]);
      if (tokens > 0) models[model] = tokens;
      if (cost > 0) modelCosts[model] = cost;
    }
    return {
      models,
      modelCosts,
      ...allocateModelComponents({
        models,
        yesterday,
        clientId,
        inCacheRead,
        inCacheWrite,
        inOutput,
        inUnpriced,
        knownInComponents: null,
        wholeYesterdayIncluded: true
      })
    };
  }

  /** @type {Set<string>} */
  const inModels = new Set();
  /** @type {Set<string>} */
  const outModels = new Set();
  /** @type {Set<string>} */
  const multiInModels = new Set();
  /** @type {Set<string>} */
  const multiOutModels = new Set();
  /** @type {Record<string, number>} */
  const knownInTok = Object.create(null);
  /** @type {Record<string, number>} */
  const knownOutTok = Object.create(null);
  /** @type {Record<string, number>} */
  const knownInCost = Object.create(null);
  /** @type {Record<string, number>} */
  const knownOutCost = Object.create(null);
  /** @type {Record<string, { cacheRead: number, cacheWrite: number, output: number }>} */
  const knownInComponents = Object.create(null);

  for (const bucket of inBuckets) {
    for (const model of bucket.models) inModels.add(model);
    if (bucket.models.length === 1) {
      const model = bucket.models[0];
      knownInTok[model] = (knownInTok[model] || 0) + bucketBaseTokens(bucket);
      knownInCost[model] = (knownInCost[model] || 0) + bucket.cost;
      const comp = knownInComponents[model] || (knownInComponents[model] = { cacheRead: 0, cacheWrite: 0, output: 0 });
      comp.cacheRead += bucket.cacheRead;
      comp.cacheWrite += bucket.cacheWrite;
      comp.output += bucket.output;
    } else {
      for (const model of bucket.models) multiInModels.add(model);
    }
  }
  for (const bucket of outBuckets) {
    for (const model of bucket.models) outModels.add(model);
    if (bucket.models.length === 1) {
      const model = bucket.models[0];
      knownOutTok[model] = (knownOutTok[model] || 0) + bucketBaseTokens(bucket);
      knownOutCost[model] = (knownOutCost[model] || 0) + bucket.cost;
    } else {
      for (const model of bucket.models) multiOutModels.add(model);
    }
  }

  const candidateModels = new Set([...knownModelNames, ...inModels]);
  /** @type {Record<string, number>} */
  const models = {};
  /** @type {Record<string, number>} */
  const modelCosts = {};

  if (knownModelNames.size === 0) {
    // Fallback when yesterday lacked clientModels: use single-model hourly buckets
    // directly and split any remaining multi-model bucket evenly.
    let allocatedTok = 0;
    let allocatedCost = 0;
    for (const model of inModels) {
      if (knownInTok[model] > 0) {
        models[model] = knownInTok[model];
        allocatedTok += knownInTok[model];
      }
      if (knownInCost[model] > 0) {
        modelCosts[model] = roundCost(knownInCost[model]);
        allocatedCost += knownInCost[model];
      }
    }
    const extraTok = Math.max(0, inTotal - allocatedTok);
    const extraCost = Math.max(0, inCost - allocatedCost);
    const fallbackTargets = [...(multiInModels.size ? multiInModels : inModels)];
    if (extraTok > 0 && fallbackTargets.length) {
      for (const [m, v] of allocateIntegers(extraTok, fallbackTargets.map((key) => ({ key, weight: 1, cap: extraTok })))) {
        models[m] = (models[m] || 0) + v;
      }
    }
    if (extraCost > 0 && fallbackTargets.length) {
      for (const [m, v] of allocateFloats(extraCost, fallbackTargets.map((key) => ({ key, weight: 1, cap: extraCost })))) {
        modelCosts[m] = roundCost((modelCosts[m] || 0) + v);
      }
    }
  } else {
    // Exact-first token allocation.
    const hasDisjoint = hasDisjointReasoning(clientId);
    /** @type {Array<{ key: string, weight: number, cap: number }>} */
    const residualTokItems = [];
    let fixedTokSum = 0;

    for (const model of candidateModels) {
      const yTok = roundNonNegative(rawModels[model]);
      if (yTok <= 0 && !(knownInTok[model] > 0)) continue;
      if (!inModels.has(model)) continue;
      if (!outModels.has(model) && yTok > 0) {
        models[model] = yTok;
        fixedTokSum += yTok;
        continue;
      }
      if (!hasDisjoint && !multiOutModels.has(model) && yTok > 0) {
        const exact = Math.max(0, yTok - roundNonNegative(knownOutTok[model]));
        if (exact > 0) {
          models[model] = exact;
          fixedTokSum += exact;
        }
        continue;
      }
      if (!hasDisjoint && !multiInModels.has(model)) {
        const exact = Math.min(yTok || Infinity, roundNonNegative(knownInTok[model]));
        if (exact > 0) {
          models[model] = exact;
          fixedTokSum += exact;
        }
        continue;
      }
      const floor = Math.min(yTok || knownInTok[model] || 0, roundNonNegative(knownInTok[model]));
      const ceil = yTok > 0
        ? Math.max(floor, yTok - roundNonNegative(knownOutTok[model]))
        : Math.max(floor, inTotal);
      if (floor > 0) {
        models[model] = floor;
        fixedTokSum += floor;
      }
      const room = Math.max(0, ceil - floor);
      if (room > 0) {
        residualTokItems.push({ key: model, weight: room, cap: room });
      }
    }

    if (fixedTokSum > inTotal) {
      // Scale down only if rounding or disjoint reasoning pushed fixed sum above inTotal.
      const scaled = allocateIntegers(
        inTotal,
        Object.entries(models).map(([key, value]) => ({ key, weight: value, cap: value }))
      );
      for (const key of Object.keys(models)) delete models[key];
      for (const [key, value] of scaled) models[key] = value;
    } else if (fixedTokSum < inTotal) {
      const remainder = inTotal - fixedTokSum;
      const items = residualTokItems.length
        ? residualTokItems
        : [...inModels].map((key) => ({
            key,
            weight: Math.max(1, roundNonNegative(rawModels[key]) || models[key] || 1),
            cap: Math.max(0, (roundNonNegative(rawModels[key]) || inTotal) - (models[key] || 0))
          })).filter((item) => item.cap > 0);
      for (const [key, value] of allocateIntegers(remainder, items)) {
        models[key] = (models[key] || 0) + value;
      }
    }

    // Exact-first cost allocation (tokscale hourly cost includes reasoning).
    /** @type {Array<{ key: string, weight: number, cap: number }>} */
    const residualCostItems = [];
    let fixedCostSum = 0;

    for (const model of candidateModels) {
      const yCost = finiteNonNegative(rawCosts[model]);
      if (yCost <= 0 && !(knownInCost[model] > 0)) continue;
      if (!inModels.has(model)) continue;
      if (!outModels.has(model) && yCost > 0) {
        modelCosts[model] = roundCost(yCost);
        fixedCostSum += yCost;
        continue;
      }
      if (!multiOutModels.has(model) && yCost > 0) {
        const exact = Math.max(0, yCost - finiteNonNegative(knownOutCost[model]));
        if (exact > 0) {
          modelCosts[model] = roundCost(exact);
          fixedCostSum += exact;
        }
        continue;
      }
      if (!multiInModels.has(model)) {
        const exact = Math.min(yCost || Infinity, finiteNonNegative(knownInCost[model]));
        if (exact > 0) {
          modelCosts[model] = roundCost(exact);
          fixedCostSum += exact;
        }
        continue;
      }
      const floor = Math.min(yCost || knownInCost[model] || 0, finiteNonNegative(knownInCost[model]));
      const ceil = yCost > 0
        ? Math.max(floor, yCost - finiteNonNegative(knownOutCost[model]))
        : Math.max(floor, inCost);
      if (floor > 0) {
        modelCosts[model] = roundCost(floor);
        fixedCostSum += floor;
      }
      const room = Math.max(0, ceil - floor);
      if (room > 1e-12) {
        residualCostItems.push({ key: model, weight: room, cap: room });
      }
    }

    if (fixedCostSum > inCost + 1e-9) {
      const scaled = allocateFloats(
        inCost,
        Object.entries(modelCosts).map(([key, value]) => ({ key, weight: value, cap: value }))
      );
      for (const key of Object.keys(modelCosts)) delete modelCosts[key];
      for (const [key, value] of scaled) modelCosts[key] = value;
    } else if (inCost - fixedCostSum > 1e-9) {
      const remainder = inCost - fixedCostSum;
      const items = residualCostItems.length
        ? residualCostItems
        : [...inModels].map((key) => ({
            key,
            weight: Math.max(1e-9, finiteNonNegative(rawCosts[key]) || modelCosts[key] || models[key] || 1),
            cap: Math.max(0, (finiteNonNegative(rawCosts[key]) || inCost) - (modelCosts[key] || 0))
          })).filter((item) => item.cap > 1e-12);
      for (const [key, value] of allocateFloats(remainder, items)) {
        modelCosts[key] = roundCost((modelCosts[key] || 0) + value);
      }
    }
  }

  return {
    models,
    modelCosts,
    ...allocateModelComponents({
      models,
      yesterday,
      clientId,
      inCacheRead,
      inCacheWrite,
      inOutput,
      inUnpriced,
      knownInComponents,
      wholeYesterdayIncluded: false
    })
  };
}

/**
 * Distributes a client's exact cacheRead / cacheWrite / output / unpriced
 * totals across its resolved models while guaranteeing each model's components
 * never exceed its token total.
 *
 * @param {{
 *   models: Record<string, number>,
 *   yesterday: any,
 *   clientId: string,
 *   inCacheRead: number,
 *   inCacheWrite: number,
 *   inOutput: number,
 *   inUnpriced: number,
 *   knownInComponents: Record<string, { cacheRead: number, cacheWrite: number, output: number }> | null,
 *   wholeYesterdayIncluded: boolean
 * }} input
 */
function allocateModelComponents(input) {
  const {
    models,
    yesterday,
    clientId,
    inCacheRead,
    inCacheWrite,
    inOutput,
    inUnpriced,
    knownInComponents,
    wholeYesterdayIncluded
  } = input;

  /** @type {Record<string, number>} */
  const modelCacheReads = {};
  /** @type {Record<string, number>} */
  const modelCacheWrites = {};
  /** @type {Record<string, number>} */
  const modelOutputs = {};
  /** @type {Record<string, number>} */
  const modelUnpricedTokens = {};

  const entries = Object.entries(models).filter(([, tokens]) => tokens > 0);
  if (!entries.length) {
    return { modelCacheReads, modelCacheWrites, modelOutputs, modelUnpricedTokens };
  }

  // Remaining token capacity per model so cacheRead + cacheWrite + output <= tokens.
  const remainingCap = new Map(entries.map(([model, tokens]) => [model, tokens]));
  const singleClient = activeClientsInPeriod(yesterday).length === 1;

  /**
   * @param {number} total
   * @param {'cacheRead' | 'cacheWrite' | 'output'} field
   * @param {'modelCacheReads' | 'modelCacheWrites' | 'modelOutputs'} yField
   * @param {Record<string, number>} target
   */
  const distribute = (total, field, yField, target) => {
    if (total <= 0) return;
    if (wholeYesterdayIncluded && singleClient) {
      let sum = 0;
      for (const [model] of entries) {
        const cap = remainingCap.get(model) || 0;
        const val = Math.min(cap, roundNonNegative(yesterday?.[yField]?.[model]));
        if (val > 0) {
          target[model] = val;
          remainingCap.set(model, cap - val);
          sum += val;
        }
      }
      if (sum === total) return;
      // Restore caps and fall through if period map didn't match this client alone.
      for (const [model, val] of Object.entries(target)) {
        remainingCap.set(model, (remainingCap.get(model) || 0) + val);
        delete target[model];
      }
    }

    let floorSum = 0;
    const floors = new Map();
    if (knownInComponents) {
      for (const [model] of entries) {
        const cap = remainingCap.get(model) || 0;
        const floor = Math.min(cap, roundNonNegative(knownInComponents[model]?.[field]));
        if (floor > 0) {
          floors.set(model, floor);
          floorSum += floor;
        }
      }
    }
    if (floorSum > total) {
      const scaled = allocateIntegers(
        total,
        [...floors.entries()].map(([key, value]) => ({ key, weight: value, cap: value }))
      );
      for (const [model, value] of scaled) {
        target[model] = value;
        remainingCap.set(model, (remainingCap.get(model) || 0) - value);
      }
      return;
    }

    for (const [model, floor] of floors) {
      target[model] = floor;
      remainingCap.set(model, (remainingCap.get(model) || 0) - floor);
    }
    const rem = total - floorSum;
    if (rem <= 0) return;

    const weights = entries.map(([model, tokens]) => {
      const yModelTotal = roundNonNegative(yesterday?.models?.[model]);
      const yModelComp = roundNonNegative(yesterday?.[yField]?.[model]);
      const ratio = yModelTotal > 0 ? yModelComp / yModelTotal : 0;
      const estimated = ratio > 0 ? tokens * ratio : tokens;
      return {
        key: model,
        weight: Math.max(0.0001, estimated - (target[model] || 0)),
        cap: remainingCap.get(model) || 0
      };
    }).filter((item) => item.cap > 0);

    for (const [model, value] of allocateIntegers(rem, weights)) {
      target[model] = (target[model] || 0) + value;
      remainingCap.set(model, (remainingCap.get(model) || 0) - value);
    }
  };

  distribute(inCacheRead, 'cacheRead', 'modelCacheReads', modelCacheReads);
  distribute(inCacheWrite, 'cacheWrite', 'modelCacheWrites', modelCacheWrites);
  distribute(inOutput, 'output', 'modelOutputs', modelOutputs);

  if (inUnpriced > 0) {
    const yClientModelUnpriced = yesterday?.clientModelUnpricedTokens?.[clientId] || (singleClient ? yesterday?.modelUnpricedTokens : null);
    const items = entries.map(([model, tokens]) => {
      const yUnpriced = roundNonNegative(yClientModelUnpriced?.[model]);
      return {
        key: model,
        weight: yUnpriced > 0 ? yUnpriced : tokens,
        cap: tokens
      };
    });
    for (const [model, value] of allocateIntegers(inUnpriced, items)) {
      modelUnpricedTokens[model] = value;
    }
  }

  return { modelCacheReads, modelCacheWrites, modelOutputs, modelUnpricedTokens };
}

/**
 * Checks whether a client's yesterday sessions split cleanly at `cutoffMs`
 * without straddling or missing timestamps, and match `inTotal` / `inCost`.
 * @param {any} yesterday
 * @param {string} clientId
 * @param {number} cutoffMs
 * @param {number} inTotal
 * @param {number} inCost
 * @param {boolean} wholeYesterdayIncluded
 * @returns {{ exact: boolean, sessions: Record<string, any> }}
 */
function resolveYesterdayClientSessions(yesterday, clientId, cutoffMs, inTotal, inCost, wholeYesterdayIncluded) {
  /** @type {Record<string, any>} */
  const clientSessions = {};
  let clientSessionTokens = 0;
  let clientSessionCost = 0;

  for (const [key, session] of Object.entries(yesterday?.sessions || {})) {
    if (!session || typeof session !== 'object') continue;
    if (normalizeClientName(session.client) !== clientId) continue;
    clientSessions[key] = session;
    clientSessionTokens += roundNonNegative(session.totalTokens);
    clientSessionCost += finiteNonNegative(session.costUsd);
  }

  const keys = Object.keys(clientSessions);
  if (inTotal === 0 && inCost === 0) return { exact: true, sessions: {} };
  if (!keys.length) return { exact: false, sessions: {} };

  if (wholeYesterdayIncluded) {
    const exact = clientSessionTokens === inTotal && Math.abs(clientSessionCost - inCost) <= 0.0005;
    if (!exact) return { exact: false, sessions: {} };
    return {
      exact: true,
      sessions: Object.fromEntries(keys.map((key) => [key, { ...clientSessions[key] }]))
    };
  }

  /** @type {Record<string, any>} */
  const included = {};
  let includedTokens = 0;
  let includedCost = 0;

  for (const key of keys) {
    const session = clientSessions[key];
    const startedMs = Date.parse(String(session.startedAt || ''));
    const lastUsedMs = Date.parse(String(session.lastUsedAt || ''));
    if (!Number.isFinite(startedMs) || !Number.isFinite(lastUsedMs)) {
      return { exact: false, sessions: {} };
    }
    if (lastUsedMs < cutoffMs) continue;
    if (startedMs < cutoffMs) {
      // Session straddles the 24h boundary; its tokens cannot be split honestly.
      return { exact: false, sessions: {} };
    }
    included[key] = { ...session };
    includedTokens += roundNonNegative(session.totalTokens);
    includedCost += finiteNonNegative(session.costUsd);
  }

  const exact = includedTokens === inTotal && Math.abs(includedCost - inCost) <= 0.0005;
  return exact ? { exact: true, sessions: included } : { exact: false, sessions: {} };
}

/**
 * Sums message counts from a normalized period's sessions when available.
 * @param {any} period
 * @returns {number | null}
 */
function periodMessageCount(period) {
  if (!period || typeof period !== 'object') return null;
  if (Number.isFinite(period.messageCount)) return roundNonNegative(period.messageCount);
  const sessions = Object.values(period.sessions || {});
  if (!sessions.length) return roundNonNegative(period.totalTokens) === 0 ? 0 : null;
  let total = 0;
  let sessionTokens = 0;
  for (const session of sessions) {
    if (!session || typeof session !== 'object') continue;
    total += roundNonNegative(session.messageCount);
    sessionTokens += roundNonNegative(session.totalTokens);
  }
  return sessionTokens === roundNonNegative(period.totalTokens) ? total : null;
}

/**
 * Composes the local rolling 24-hour period from Yesterday's cached hourly
 * breakdown, Yesterday's scanned period, and Today's live period.
 *
 * @param {{
 *   yesterday: any,
 *   yesterdayHourly: YesterdayHourlySnapshot | null,
 *   today: any,
 *   now?: Date,
 *   allTimeSince?: string,
 *   wslAllTime?: any,
 *   codexDotsUsage?: boolean,
 *   projectsEnabled?: boolean,
 *   propagateTodayMetadata?: (today: any, period: any) => void
 * }} options
 * @returns {{ rolling24hPeriod: any, rolling24hWindow: Rolling24hWindow } | null}
 */
function composeRolling24h(options) {
  const {
    yesterday,
    yesterdayHourly,
    today,
    now = new Date(),
    allTimeSince = '',
    wslAllTime = null,
    codexDotsUsage = false,
    projectsEnabled = true,
    propagateTodayMetadata
  } = options || {};

  if (!today || typeof today !== 'object') return null;
  const window = computeRolling24hWindow(now);

  // Preserve the same completeness guards as composeNativeRanges: WSL and
  // Codex Dots lack hourly buckets, and allTimeSince cannot start after yesterday.
  if ((allTimeSince && String(allTimeSince) > window.yesterdayKey)
    || roundNonNegative(wslAllTime?.totalTokens) > 0
    || finiteNonNegative(wslAllTime?.costUsd) > 0
    || codexDotsUsage) {
    return null;
  }

  const startHour = window.hour + 1;
  // At 23:xx local time, all 24 hourly buckets belong to Today (`00:00..23:00`).
  if (startHour > 23) {
    /** @type {any} */
    const merged = mergePeriods(today);
    merged.last24hSessionsExact = true;
    if (projectsEnabled === false) merged.projects = {};
    else merged.projects = projectRollupFromSessions(merged.sessions);
    const messages = periodMessageCount(today);
    if (messages !== null) merged.messageCount = messages;
    return { rolling24hPeriod: merged, rolling24hWindow: window };
  }

  const hourly = matchingYesterdayHourly(yesterdayHourly, window.yesterdayKey);
  if (!hourly || !yesterday || typeof yesterday !== 'object') return null;

  const activeClients = activeClientsInPeriod(yesterday);
  /** @type {any} */
  const yesterdayTail = emptyPeriod();
  let sessionsExact = true;
  let yesterdayMessages = 0;
  let hasYesterdayMessageCounts = true;
  const tokenComponentsExact = yesterday?.capabilities?.tokenComponents !== false;

  for (const clientId of activeClients) {
    const yTotal = roundNonNegative(yesterday.clients?.[clientId]);
    const yCost = finiteNonNegative(yesterday.clientCosts?.[clientId]);
    const yUnpriced = roundNonNegative(yesterday.clientUnpricedTokens?.[clientId]);
    const yUnclassified = roundNonNegative(yesterday.clientUnclassifiedTokens?.[clientId]);

    const buckets = Array.isArray(hourly.clients[clientId]) ? hourly.clients[clientId] : null;
    if (!buckets) return null;
    // Fail closed if yesterday recorded usage for this client that the hourly
    // scan could not place into any hour (for example a snapshot-only source).
    if ((yTotal > 0 || yCost > 0) && !buckets.length) return null;

    const inBuckets = buckets.filter((b) => b.hour >= startHour);
    const outBuckets = buckets.filter((b) => b.hour < startHour);
    if (!inBuckets.length) continue;

    const wholeYesterdayIncluded = outBuckets.length === 0;
    let inTotal;
    let inCost = 0;
    let inCacheRead = 0;
    let inCacheWrite = 0;
    let inOutput;
    let inUnclassified;
    let inUnpriced;
    let clientInMessages = 0;

    if (wholeYesterdayIncluded) {
      inTotal = yTotal;
      inCost = roundCost(yCost);
      inCacheRead = roundNonNegative(yesterday.clientCacheReads?.[clientId]);
      inCacheWrite = roundNonNegative(yesterday.clientCacheWrites?.[clientId]);
      inOutput = roundNonNegative(yesterday.clientOutputs?.[clientId]);
      inUnclassified = yUnclassified;
      inUnpriced = yUnpriced;
      clientInMessages = inBuckets.reduce((sum, b) => sum + roundNonNegative(b.messageCount), 0);
    } else {
      let inBase = 0;
      let outBase = 0;
      let inRawOutput = 0;
      let outRawOutput = 0;
      for (const b of inBuckets) {
        inBase += bucketBaseTokens(b);
        inCacheRead += roundNonNegative(b.cacheRead);
        inCacheWrite += roundNonNegative(b.cacheWrite);
        inRawOutput += roundNonNegative(b.output);
        inCost += finiteNonNegative(b.cost);
        clientInMessages += roundNonNegative(b.messageCount);
      }
      for (const b of outBuckets) {
        outBase += bucketBaseTokens(b);
        outRawOutput += roundNonNegative(b.output);
      }
      const allBase = inBase + outBase;
      const disjointReasoning = hasDisjointReasoning(clientId)
        ? Math.max(0, yTotal - allBase)
        : 0;
      const inReasoning = disjointReasoning > 0
        ? Math.min(
            disjointReasoning,
            (inRawOutput + outRawOutput) > 0
              ? Math.round(disjointReasoning * (inRawOutput / (inRawOutput + outRawOutput)))
              : allBase > 0
                ? Math.round(disjointReasoning * (inBase / allBase))
                : 0
          )
        : 0;
      inTotal = Math.min(yTotal > 0 ? yTotal : inBase + inReasoning, inBase + inReasoning);
      inCost = roundCost(yCost > 0 ? Math.min(yCost, inCost) : inCost);
      inCacheRead = Math.min(inTotal, inCacheRead);
      inCacheWrite = Math.min(Math.max(0, inTotal - inCacheRead), inCacheWrite);
      inOutput = Math.min(Math.max(0, inTotal - inCacheRead - inCacheWrite), inRawOutput + inReasoning);
      inUnclassified = yUnclassified > 0 && yTotal > 0
        ? Math.min(inTotal, Math.round(yUnclassified * (inTotal / yTotal)))
        : 0;
      inUnpriced = yUnpriced > 0 && yTotal > 0
        ? (yUnpriced >= yTotal ? inTotal : Math.min(inTotal, Math.round(yUnpriced * (inTotal / yTotal))))
        : 0;
    }

    yesterdayMessages += clientInMessages;
    if (inTotal <= 0 && inCost <= 0) continue;

    yesterdayTail.totalTokens += inTotal;
    yesterdayTail.costUsd = roundCost(yesterdayTail.costUsd + inCost);
    yesterdayTail.cacheReadTokens += inCacheRead;
    yesterdayTail.cacheWriteTokens += inCacheWrite;
    yesterdayTail.outputTokens += inOutput;
    yesterdayTail.unclassifiedTokens += inUnclassified;
    if (inUnpriced > 0) {
      yesterdayTail.unpricedTokens = (yesterdayTail.unpricedTokens || 0) + inUnpriced;
      yesterdayTail.clientUnpricedTokens ||= Object.create(null);
      yesterdayTail.clientUnpricedTokens[clientId] = (yesterdayTail.clientUnpricedTokens[clientId] || 0) + inUnpriced;
    }
    yesterdayTail.clients[clientId] = (yesterdayTail.clients[clientId] || 0) + inTotal;
    yesterdayTail.clientCosts[clientId] = roundCost((yesterdayTail.clientCosts[clientId] || 0) + inCost);
    yesterdayTail.clientCacheReads[clientId] = (yesterdayTail.clientCacheReads[clientId] || 0) + inCacheRead;
    yesterdayTail.clientCacheWrites[clientId] = (yesterdayTail.clientCacheWrites[clientId] || 0) + inCacheWrite;
    yesterdayTail.clientOutputs[clientId] = (yesterdayTail.clientOutputs[clientId] || 0) + inOutput;
    if (inUnclassified > 0) {
      yesterdayTail.clientUnclassifiedTokens[clientId] = (yesterdayTail.clientUnclassifiedTokens[clientId] || 0) + inUnclassified;
    }

    const resolvedModels = resolveClientModels({
      clientId,
      yesterday,
      inBuckets,
      outBuckets,
      inTotal,
      inCost,
      inCacheRead,
      inCacheWrite,
      inOutput,
      inUnpriced,
      wholeYesterdayIncluded
    });
    for (const [model, tokens] of Object.entries(resolvedModels.models)) {
      yesterdayTail.models[model] = (yesterdayTail.models[model] || 0) + tokens;
      (yesterdayTail.clientModels[clientId] ||= Object.create(null))[model] =
        (yesterdayTail.clientModels[clientId][model] || 0) + tokens;
    }
    for (const [model, cost] of Object.entries(resolvedModels.modelCosts)) {
      yesterdayTail.modelCosts[model] = roundCost((yesterdayTail.modelCosts[model] || 0) + cost);
      (yesterdayTail.clientModelCosts[clientId] ||= Object.create(null))[model] =
        roundCost((yesterdayTail.clientModelCosts[clientId][model] || 0) + cost);
    }
    for (const [model, val] of Object.entries(resolvedModels.modelCacheReads)) {
      yesterdayTail.modelCacheReads[model] = (yesterdayTail.modelCacheReads[model] || 0) + val;
    }
    for (const [model, val] of Object.entries(resolvedModels.modelCacheWrites)) {
      yesterdayTail.modelCacheWrites[model] = (yesterdayTail.modelCacheWrites[model] || 0) + val;
    }
    for (const [model, val] of Object.entries(resolvedModels.modelOutputs)) {
      yesterdayTail.modelOutputs[model] = (yesterdayTail.modelOutputs[model] || 0) + val;
    }
    for (const [model, val] of Object.entries(resolvedModels.modelUnpricedTokens)) {
      yesterdayTail.modelUnpricedTokens ||= Object.create(null);
      yesterdayTail.modelUnpricedTokens[model] = (yesterdayTail.modelUnpricedTokens[model] || 0) + val;
    }

    if (sessionsExact) {
      const resolvedSessions = resolveYesterdayClientSessions(
        yesterday,
        clientId,
        window.startsAtMs,
        inTotal,
        inCost,
        wholeYesterdayIncluded
      );
      if (!resolvedSessions.exact) {
        sessionsExact = false;
      } else {
        Object.assign(yesterdayTail.sessions, resolvedSessions.sessions);
      }
    }
  }

  yesterdayTail.capabilities = {
    tokenComponents: tokenComponentsExact && yesterdayTail.unclassifiedTokens === 0,
    throughput: false
  };
  if (!sessionsExact) yesterdayTail.sessions = {};

  /** @type {any} */
  const merged = mergePeriods(yesterdayTail, today);
  if (sessionsExact) {
    if (typeof propagateTodayMetadata === 'function') {
      propagateTodayMetadata(today, merged);
    }
    merged.projects = projectsEnabled === false ? {} : projectRollupFromSessions(merged.sessions);
    merged.last24hSessionsExact = true;
  } else {
    merged.sessions = {};
    merged.projects = {};
    merged.last24hSessionsExact = false;
  }

  const todayMessages = periodMessageCount(today);
  if (hasYesterdayMessageCounts && todayMessages !== null) {
    merged.messageCount = yesterdayMessages + todayMessages;
  }

  return {
    rolling24hPeriod: merged,
    rolling24hWindow: window
  };
}

module.exports = {
  activeClientsInPeriod,
  composeRolling24h,
  computeRolling24hWindow,
  matchingYesterdayHourly,
  nextLocalHourBoundaryMs,
  parseHourlyClientEntries
};
