'use strict';

(function exposeToolDetails(root, factory) {
  const usageAttributionRowsApi = typeof module === 'object' && module.exports
    ? require('./usageAttributionRows')
    : root?.TokenMonitorUsageAttributionRows;
  const api = factory(usageAttributionRowsApi);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TokenMonitorToolDetails = api;
})(typeof window !== 'undefined' ? window : null, function createToolDetailsApi(usageAttributionRowsApi) {
  function amount(value) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(0, number) : 0;
  }

  function modelRowsForTool(period, client) {
    const clientKey = String(client || '').trim();
    if (!clientKey) return [];
    const models = period?.clientModels?.[clientKey];
    const costs = period?.clientModelCosts?.[clientKey];
    if ((!models || typeof models !== 'object') && (!costs || typeof costs !== 'object')) return [];

    const total = amount(period?.clients?.[clientKey]);
    const totalCost = amount(period?.clientCosts?.[clientKey]);
    return usageAttributionRowsApi.attributionRows(models, costs, {
      totalValue: total,
      totalCost,
      totalUnpricedTokens: period?.clientUnpricedTokens?.[clientKey],
      unpricedTokens: period?.clientModelUnpricedTokens?.[clientKey]
    })
      .map((row) => {
        const value = amount(row.value);
        const cost = amount(row.cost);
        return {
          key: row.key,
          name: row.key,
          value,
          cost,
          ...(row.unpricedTokens > 0 ? { unpricedTokens: row.unpricedTokens } : {}),
          percent: total > 0 ? Math.min(100, value / total * 100) : 0,
          unattributed: row.unattributed === true
        };
      })
      .sort((a, b) => b.value - a.value || b.cost - a.cost || a.name.localeCompare(b.name));
  }

  function visibleModelRowsForTool(period, client, formatCost) {
    return usageAttributionRowsApi.visibleAttributionRows(
      modelRowsForTool(period, client),
      formatCost
    );
  }

  function splitCodexOllamaModelRows(period, moved, formatCost) {
    const source = period.ollamaToolSource || {
      codexModels: period.clientModels?.codex,
      ollamaModels: period.clientModels?.ollama,
      ollamaModelCosts: period.clientModelCosts?.ollama,
      ollamaModelUnpricedTokens: period.clientModelUnpricedTokens?.ollama
    };
    const codexModels = { ...source.codexModels };
    const ollamaModels = Object.assign(Object.create(null), source.ollamaModels);
    let remaining = moved;
    let codexBreakdownComplete = true;
    for (const [model, value] of Object.entries(period.codexOllamaModels || {})) {
      const tokens = Math.min(remaining, amount(value));
      if (tokens <= 0) continue;
      // The Hub already bounds the raw IDs, but display settings may have
      // renamed the Codex rows. Keep the verified Ollama IDs in that case.
      if (Object.hasOwn(codexModels, model) && amount(codexModels[model]) >= tokens) {
        codexModels[model] -= tokens;
      } else {
        codexBreakdownComplete = false;
      }
      ollamaModels[model] = amount(ollamaModels[model]) + tokens;
      remaining -= tokens;
    }

    const display = {
      clients: { codex: amount(period.clients?.codex) - moved, ollama: amount(period.clients?.ollama) + moved },
      clientModels: { codex: codexModels, ollama: ollamaModels },
      clientCosts: { ollama: period.clientCosts?.ollama },
      clientModelCosts: { ollama: source.ollamaModelCosts },
      clientUnpricedTokens: { ollama: period.clientUnpricedTokens?.ollama },
      clientModelUnpricedTokens: { ollama: source.ollamaModelUnpricedTokens }
    };
    return {
      codex: codexBreakdownComplete && remaining === 0 ? visibleModelRowsForTool(display, 'codex', formatCost) : [],
      ollama: visibleModelRowsForTool(display, 'ollama', formatCost)
    };
  }

  function detailPercentLabel(value) {
    const percent = amount(value);
    if (percent > 0 && percent < 1) return '<1%';
    return `${Math.round(Math.min(100, percent))}%`;
  }

  function tokenInputPercentages(parts = {}) {
    const cacheRead = amount(parts.cacheRead);
    const cacheMiss = amount(parts.cacheMiss);
    const input = cacheRead + cacheMiss;
    return {
      hit: input > 0 ? cacheRead / input * 100 : 0,
      miss: input > 0 ? cacheMiss / input * 100 : 0
    };
  }

  return { detailPercentLabel, modelRowsForTool, splitCodexOllamaModelRows, tokenInputPercentages, visibleModelRowsForTool };
});
