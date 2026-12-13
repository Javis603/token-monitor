// @ts-check
'use strict';

(function exposeDashboardUsage(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) /** @type {any} */ (root).TokenMonitorDashboardUsage = api;
})(typeof window !== 'undefined' ? window : null, function createDashboardUsage() {
  /** @param {unknown} value */
  function n(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  /**
   * History owns these metrics. Sum each device's calendar selection before
   * combining devices, since a fleet may be on both sides of midnight.
   *
   * @param {Array<{ history: any, range?: { start: string, end: string } | null, empty?: boolean, liveUsageDay?: string }>} sources
   * @param {string} periodKey
   */
  function summarizeHeroActivity(sources, periodKey) {
    /** @type {any[]} */
    const rows = [];
    for (const { history, range, empty, liveUsageDay } of sources) {
      if (periodKey === 'allTime') {
        if (history?.summary) rows.push(history.summary);
        else if (!empty) rows.push(null);
        continue;
      }
      const selected = range && history?.daily?.filter((/** @type {any} */ row) =>
        row.date >= range.start && row.date <= range.end);
      if (range && liveUsageDay && liveUsageDay >= range.start && liveUsageDay <= range.end
        && !selected?.some((/** @type {any} */ row) => row.date === liveUsageDay)) {
        return { activeTimeMs: null, messages: null };
      }
      if (selected?.length) rows.push(...selected);
      else if (!empty) rows.push(null);
    }

    /** @param {'activeTimeMs' | 'messages'} field */
    const sum = (field) => rows.length && rows.every(row => Number.isFinite(row?.[field]))
      ? rows.reduce((total, row) => total + Math.max(0, row[field]), 0)
      : null;
    return { activeTimeMs: sum('activeTimeMs'), messages: sum('messages') };
  }

  /**
   * Dashboard order and labels are shared by the overview and detail drawers.
   * Input excludes both cache categories. Unknown tokens stay separate.
   * Never absorbs `unclassifiedTokens` into cache-miss/prompt input.
   *
   * @param {any} periodData
   * @param {any[]} [dailyFallback]
   */
  function computeTokenAnatomy(periodData, dailyFallback = []) {
    let totalTokens = Math.max(0, n(periodData?.totalTokens));
    let cacheRead = Math.max(0, n(periodData?.cacheReadTokens));
    let cacheWrite = Math.max(0, n(periodData?.cacheWriteTokens));
    let output = Math.max(0, n(periodData?.outputTokens));
    let unclassified = Math.max(0, n(periodData?.unclassifiedTokens));

    if (!periodData && Array.isArray(dailyFallback) && dailyFallback.length > 0) {
      for (const d of dailyFallback) {
        totalTokens += Math.max(0, n(d?.tokens));
        output += Math.max(0, n(d?.outputTokens));
        cacheRead += Math.max(0, n(d?.cacheReadTokens));
        cacheWrite += Math.max(0, n(d?.cacheWriteTokens));
        unclassified += Math.max(0, n(d?.unclassifiedTokens));
      }
      if (cacheRead === 0 && cacheWrite === 0 && output === 0 && totalTokens > 0) {
        unclassified = totalTokens;
      }
    } else if (periodData?.capabilities?.tokenComponents === false && periodData.unclassifiedTokens == null) {
      // Older periods may flag incomplete components without counting the unknown portion.
      unclassified = Math.max(0, totalTokens - cacheRead - cacheWrite - output);
    }

    const accounted = cacheRead + cacheWrite + output + unclassified;
    const explicitInput = periodData?.inputTokens != null ? Math.max(0, n(periodData.inputTokens)) : null;
    const cacheMiss = explicitInput != null
      ? Math.max(0, explicitInput - cacheRead - cacheWrite)
      : Math.max(0, totalTokens - accounted);

    const denominator = totalTokens > 0 ? totalTokens : Math.max(1, cacheRead + cacheWrite + cacheMiss + output + unclassified);
    const cachePromptDenominator = cacheRead + cacheWrite + cacheMiss;
    const cacheHitRate = cachePromptDenominator > 0 ? Math.max(0, Math.min(1, cacheRead / cachePromptDenominator)) : null;

    const rawSegments = [
      { key: 'cacheMiss', labelKey: 'dashboard.anatomy.input', tokens: cacheMiss },
      { key: 'cacheRead', labelKey: 'dashboard.anatomy.cacheRead', tokens: cacheRead },
      { key: 'cacheWrite', labelKey: 'dashboard.anatomy.cacheWrite', tokens: cacheWrite },
      { key: 'output', labelKey: 'dashboard.tooltip.output', tokens: output },
      { key: 'unclassified', labelKey: 'dashboard.tooltip.unclassified', tokens: unclassified }
    ];

    const segments = rawSegments
      .filter((s) => s.tokens > 0)
      .map((s) => ({ ...s, share: s.tokens / denominator }));

    return {
      totalTokens,
      cacheRead,
      cacheWrite,
      cacheMiss,
      output,
      unclassified,
      cacheHitRate,
      segments
    };
  }

  return { summarizeHeroActivity, computeTokenAnatomy };
});
