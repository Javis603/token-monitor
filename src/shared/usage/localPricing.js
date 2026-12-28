// @ts-check
'use strict';

/**
 * @typedef {{input:number, output:number, cacheRead:number, cacheWrite:number, total:number}} Usage
 * @typedef {Record<string,number>} Price
 * @typedef {{pricingRevision?:string, commandTimeoutMs?:number, lookupModelPricing?:(model:string,timeout:number)=>Promise<{pricing?:Price|null}>}} Options
 * @param {Usage} usage
 * @param {Price|null|undefined} pricing
 */
function estimatedCost(usage, pricing) {
  if (!pricing) return { cost: 0, unpricedTokens: usage.total || 0 };
  let cost = 0;
  let unpricedTokens = 0;
  for (const [field, rate] of /** @type {const} */ ([
    ['input', 'inputCostPerToken'], ['cacheRead', 'cacheReadInputTokenCost'],
    ['cacheWrite', 'cacheCreationInputTokenCost'], ['output', 'outputCostPerToken']
  ])) {
    if (!usage[field]) continue;
    if (!Number.isFinite(pricing[rate]) || pricing[rate] < 0) unpricedTokens += usage[field];
    else cost += usage[field] * pricing[rate];
  }
  return { cost, unpricedTokens };
}

/** @type {Map<string,{pricing:Price|null,until:number}>} */
const pricingCache = new Map();
const MAX_PRICING_LOOKUPS_PER_TICK = 4;
let pricingCursor = 0;

/** @param {string} model @param {Options} options */
function modelPricingCacheKey(model, options) {
  return `${options.pricingRevision || ''}:${model}`;
}

/** @param {string} model @param {Options} [options] */
async function refreshModelPricing(model, options = {}) {
  const key = modelPricingCacheKey(model, options);
  let pricing;
  let retryMs = 30000;
  try {
    pricing = (await options.lookupModelPricing?.(model, options.commandTimeoutMs || 1500))?.pricing || null;
    if (pricing) retryMs = 300000;
  } catch (_) {
    // A transport/command failure says nothing about whether a rate exists.
    pricing = pricingCache.get(key)?.pricing || null;
  }
  pricingCache.set(key, { pricing, until: Date.now() + retryMs });
  if (pricingCache.size > 256) {
    const oldest = pricingCache.keys().next();
    if (!oldest.done) pricingCache.delete(oldest.value);
  }
  return pricing;
}

/** @param {{model:string}[]} rows @param {Options} [options] */
async function resolveLocalUsagePricing(rows, options = {}) {
  /** @type {Record<string,Price|null>} */
  const result = {};
  const models = [...new Set(rows.map((row) => row.model.toLowerCase()))];
  const pending = [];
  for (const [index, model] of models.entries()) {
    if (model === 'unknown') { result[model] = null; continue; }
    const key = modelPricingCacheKey(model, options);
    const cached = pricingCache.get(key);
    if (!cached || cached.until <= Date.now()) {
      // A deferred refresh must not erase a known price from this revision.
      result[model] = cached?.pricing || null;
      pending.push({ model, index });
    } else {
      result[model] = cached.pricing;
    }
  }
  // Keep serial catalog subprocesses bounded without delaying native scans for
  // every historical model. Rotate through pending models so failures, expiry
  // and cache eviction cannot starve later models on subsequent ticks.
  const start = pricingCursor % (models.length || 1);
  pending.sort((a, b) => (a.index - start + models.length) % models.length
    - (b.index - start + models.length) % models.length);
  for (const { model, index } of pending.slice(0, MAX_PRICING_LOOKUPS_PER_TICK)) {
    pricingCursor = index + 1;
    result[model] = await refreshModelPricing(model, options);
  }
  return result;
}

module.exports = { estimatedCost, refreshModelPricing, resolveLocalUsagePricing };
