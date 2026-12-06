// @ts-check
'use strict';

(function exposeRecapModel(root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  /** @type {any} */
  const win = root;
  const api = factory(
    isNode ? require('../usageCharts') : win?.TokenMonitorUsageCharts,
    isNode ? require('../../../shared/vendorPresentation') : win?.TokenMonitorVendorPresentation,
    isNode ? require('../../../shared/clientCatalog') : win?.TokenMonitorClientCatalog
  );
  if (isNode) module.exports = api;
  if (win) win.TokenMonitorRecapModel = api;
})(typeof window !== 'undefined' ? window : null, /** @param {any} usageCharts @param {any} vendorPresentation @param {any} clientCatalog */ function createRecapModelApi(
  usageCharts,
  vendorPresentation,
  clientCatalog
) {
  const GRID_WEEKS = 52;
  const GRID_DAYS = GRID_WEEKS * 7;

  /** @param {unknown} value */
  function num(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  /** @param {number} value @param {number} lo @param {number} hi */
  function clamp(value, lo, hi) {
    return Math.min(hi, Math.max(lo, value));
  }

  /** @param {string} dateKey */
  function parseUtcDate(dateKey) {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateKey || ''));
    if (!match) return null;
    const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    return Number.isFinite(ms) ? ms : null;
  }

  /** @param {number} ms */
  function formatUtcDay(ms) {
    return new Date(ms).toISOString().slice(0, 10);
  }

  /** @param {string} dateKey @param {number} delta */
  function addDays(dateKey, delta) {
    const ms = parseUtcDate(dateKey);
    return ms === null ? '' : formatUtcDay(ms + delta * 86400000);
  }

  /** @param {string} dateKey */
  function utcWeekday(dateKey) {
    const ms = parseUtcDate(dateKey);
    return ms === null ? 0 : new Date(ms).getUTCDay();
  }

  /** @param {string} fromKey @param {string} toKey */
  function daysBetween(fromKey, toKey) {
    const a = parseUtcDate(fromKey);
    const b = parseUtcDate(toKey);
    if (a === null || b === null) return 0;
    return Math.round((b - a) / 86400000);
  }

  /** @param {number} value */
  function round1(value) {
    return Math.round(value * 10) / 10;
  }

  /** @param {string} rawId */
  function shortModelLabel(rawId) {
    let s = String(rawId || '').trim();
    if (!s) return '';
    const slash = s.lastIndexOf('/');
    if (slash >= 0 && slash < s.length - 1) s = s.slice(slash + 1);
    s = s.replace(/^(.+):latest$/i, '$1');
    s = s.replace(/^(.+)-20\d{6}$/, '$1');
    return s;
  }

  /** @param {string} [todayKey] */
  function defaultTodayKey(todayKey) {
    if (parseUtcDate(todayKey || '') !== null) return String(todayKey).slice(0, 10);
    if (usageCharts?.localDayKey) return usageCharts.localDayKey();
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  }

  /** @param {string} id */
  function canonicalClientId(id) {
    const raw = String(id || '').trim();
    if (!raw) return '';
    if (usageCharts?.normalizeClientName) return usageCharts.normalizeClientName(raw);
    return raw === 'antigravity-cli' ? 'antigravity' : raw;
  }

  /** @param {string} id @param {(client: string) => string} [customLabel] */
  function clientLabelFor(id, customLabel) {
    if (typeof customLabel === 'function') {
      const label = customLabel(id);
      if (label) return label;
    }
    if (vendorPresentation?.vendorLabelFor) return vendorPresentation.vendorLabelFor(id);
    if (clientCatalog?.clientDisplayName) return clientCatalog.clientDisplayName(id);
    return id;
  }

  /** @param {string} id @param {(client: string) => string} [customColor] */
  function clientColorFor(id, customColor) {
    if (typeof customColor === 'function') {
      const color = customColor(id);
      if (color) return color;
    }
    if (usageCharts?.clientColors && Object.hasOwn(usageCharts.clientColors, id)) {
      return usageCharts.clientColors[id];
    }
    if (vendorPresentation?.vendorColorFor) {
      const vp = vendorPresentation.vendorColorFor(id);
      if (vp) return vp;
    }
    return usageCharts?.clientColors?.default || '#73bdf5';
  }

  /** @param {any} row */
  function normalizedClientsMap(row) {
    /** @type {Map<string, { tokens: number, cost: number, messages: number, outputTokens: number, cacheReadTokens: number }>} */
    const map = new Map();
    const raw = row?.perClient && typeof row.perClient === 'object' ? row.perClient : {};
    for (const [rawId, val] of Object.entries(raw)) {
      const id = canonicalClientId(rawId);
      if (!id || id === 'synthetic' || id === 'unknown') continue;
      const cur = map.get(id) || { tokens: 0, cost: 0, messages: 0, outputTokens: 0, cacheReadTokens: 0 };
      cur.tokens += Math.max(0, num(/** @type {any} */ (val)?.tokens));
      cur.cost += Math.max(0, num(/** @type {any} */ (val)?.cost));
      cur.messages += Math.max(0, num(/** @type {any} */ (val)?.messages));
      cur.outputTokens += Math.max(0, num(/** @type {any} */ (val)?.outputTokens));
      cur.cacheReadTokens += Math.max(0, num(/** @type {any} */ (val)?.cacheReadTokens));
      map.set(id, cur);
    }
    return map;
  }

  /** @param {any} row */
  function normalizedModelsMap(row) {
    /** @type {Map<string, { tokens: number, cost: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number }>} */
    const map = new Map();
    const raw = row?.perModel && typeof row.perModel === 'object' ? row.perModel : {};
    for (const [rawId, val] of Object.entries(raw)) {
      const id = String(rawId || '').trim();
      const lower = id.toLowerCase();
      if (!id || lower === 'unknown' || lower === 'synthetic') continue;
      const cur = map.get(id) || { tokens: 0, cost: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
      cur.tokens += Math.max(0, num(/** @type {any} */ (val)?.tokens));
      cur.cost += Math.max(0, num(/** @type {any} */ (val)?.cost));
      cur.outputTokens += Math.max(0, num(/** @type {any} */ (val)?.outputTokens));
      cur.cacheReadTokens += Math.max(0, num(/** @type {any} */ (val)?.cacheReadTokens));
      cur.cacheWriteTokens += Math.max(0, num(/** @type {any} */ (val)?.cacheWriteTokens));
      map.set(id, cur);
    }
    return map;
  }

  /** @param {any} history */
  function mergeHistoryDays(history) {
    /** @type {Map<string, any>} */
    const byDate = new Map();
    const totals = Array.isArray(history?.dailyTotals) ? history.dailyTotals : [];
    for (const row of totals) {
      const date = String(row?.date || '').slice(0, 10);
      if (parseUtcDate(date) === null) continue;
      const tokens = Math.max(0, num(row.tokens));
      byDate.set(date, {
        date,
        tokens,
        cost: Math.max(0, num(row.cost)),
        unpricedTokens: Math.max(0, num(row.unpricedTokens)),
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        unclassifiedTokens: tokens,
        messages: 0,
        activeTimeMs: 0,
        perClient: {},
        perModel: {},
        tokenComponentsAvailable: false
      });
    }
    const daily = Array.isArray(history?.daily) ? history.daily : [];
    for (const row of daily) {
      const date = String(row?.date || '').slice(0, 10);
      if (parseUtcDate(date) === null) continue;
      const tokens = Math.max(0, num(row.tokens));
      const outputTokens = Math.max(0, num(row.outputTokens));
      const cacheReadTokens = Math.max(0, num(row.cacheReadTokens));
      const cacheWriteTokens = Math.max(0, num(row.cacheWriteTokens));
      const hasExplicitUnclassified = Object.prototype.hasOwnProperty.call(row, 'unclassifiedTokens')
        && row.unclassifiedTokens !== null
        && row.unclassifiedTokens !== undefined
        && row.unclassifiedTokens !== '';
      const unclassifiedTokens = hasExplicitUnclassified
        ? Math.min(tokens, Math.max(0, num(row.unclassifiedTokens)))
        : (row?.tokenComponentsAvailable === true
          ? 0
          : ((cacheReadTokens + cacheWriteTokens + outputTokens) > 0 ? 0 : tokens));
      byDate.set(date, {
        date,
        tokens,
        cost: Math.max(0, num(row.cost)),
        unpricedTokens: Math.max(0, num(row.unpricedTokens)),
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        unclassifiedTokens,
        messages: Math.max(0, num(row.messages)),
        activeTimeMs: Math.max(0, num(row.activeTimeMs)),
        perClient: row?.perClient && typeof row.perClient === 'object' ? row.perClient : {},
        perModel: row?.perModel && typeof row.perModel === 'object' ? row.perModel : {},
        tokenComponentsAvailable: row?.tokenComponentsAvailable === true
      });
    }
    return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  }

  /** @param {any[]} days @param {string} todayKey @param {string} [requestedRangeId] */
  function resolveRangeSelection(days, todayKey, requestedRangeId) {
    const activeYearsSet = new Set();
    const daysByYearCount = new Map();
    for (const d of days) {
      if (d.tokens > 0 && d.date <= todayKey) {
        const y = d.date.slice(0, 4);
        activeYearsSet.add(y);
        daysByYearCount.set(y, (daysByYearCount.get(y) || 0) + 1);
      }
    }
    const currentYear = todayKey.slice(0, 4);
    const years = [...activeYearsSet].sort((a, b) => b.localeCompare(a));
    /** @type {Array<{ id: string, kind: 'year' | 'rolling365', label?: string }>} */
    const availableRanges = years.map((y) => ({ id: y, kind: 'year', label: y }));
    availableRanges.push({ id: 'rolling365', kind: 'rolling365' });

    let rangeId = String(requestedRangeId || '').trim();
    const validIds = new Set(availableRanges.map((r) => r.id));
    if (!rangeId || !validIds.has(rangeId)) {
      if (years.length === 1) rangeId = years[0];
      else if (years.includes(currentYear) && (daysByYearCount.get(currentYear) || 0) >= 7) rangeId = currentYear;
      else if (years.length > 0) rangeId = 'rolling365';
      else rangeId = currentYear;
    }

    const isYear = /^\d{4}$/.test(rangeId);
    const anchorEndDate = isYear
      ? (rangeId < currentYear ? `${rangeId}-12-31` : todayKey)
      : todayKey;
    const satOffset = 6 - utcWeekday(anchorEndDate);
    const gridEndDate = addDays(anchorEndDate, satOffset);
    const gridStartDate = addDays(gridEndDate, -(GRID_DAYS - 1));
    const windowStartDate = isYear ? `${rangeId}-01-01` : addDays(todayKey, -(GRID_DAYS - 1));
    const windowEndDate = anchorEndDate;
    return { rangeId, isYear, availableRanges, gridStartDate, gridEndDate, windowStartDate, windowEndDate };
  }

  /** @param {string[]} sortedActiveDates */
  function computeStreakSpan(sortedActiveDates) {
    if (!sortedActiveDates.length) return { length: 0, startDate: '', endDate: '', dateSet: new Set() };
    let bestLen = 1;
    let bestStart = sortedActiveDates[0];
    let bestEnd = sortedActiveDates[0];
    let curLen = 1;
    let curStart = sortedActiveDates[0];
    for (let i = 1; i < sortedActiveDates.length; i += 1) {
      const prev = sortedActiveDates[i - 1];
      const cur = sortedActiveDates[i];
      if (cur === addDays(prev, 1)) {
        curLen += 1;
      } else {
        curLen = 1;
        curStart = cur;
      }
      if (curLen > bestLen) {
        bestLen = curLen;
        bestStart = curStart;
        bestEnd = cur;
      }
    }
    const dateSet = new Set();
    for (let i = 0; i < bestLen; i += 1) {
      dateSet.add(addDays(bestStart, i));
    }
    return { length: bestLen, startDate: bestStart, endDate: bestEnd, dateSet };
  }

  /** @param {number[]} values @param {number} targetSum */
  function largestRemainderPct(values, targetSum = 100) {
    const sum = values.reduce((acc, v) => acc + v, 0);
    if (sum <= 0) return values.map(() => 0);
    const raw = values.map((v) => (v / sum) * targetSum);
    const floored = raw.map((v) => Math.floor(v));
    let remainder = targetSum - floored.reduce((acc, v) => acc + v, 0);
    const order = raw
      .map((v, index) => ({ index, frac: v - floored[index] }))
      .sort((a, b) => b.frac - a.frac || a.index - b.index);
    for (let i = 0; i < remainder; i += 1) {
      floored[order[i % order.length].index] += 1;
    }
    return floored;
  }
  /** @param {any[]} cells @param {(id: string) => string} clientLabel @param {(id: string) => string} vendorColor */
  function computePhases(cells, clientLabel, vendorColor) {
    let minCol = GRID_WEEKS;
    let maxCol = -1;
    for (const c of cells) {
      if (c.active) {
        if (c.col < minCol) minCol = c.col;
        if (c.col > maxCol) maxCol = c.col;
      }
    }
    if (maxCol < minCol) return { phases: [], evolutionKind: 'focused' };

    const span = maxCol - minCol + 1;
    const count = span >= 12 ? 3 : span >= 4 ? 2 : 1;
    /** @type {Array<{ c0: number, c1: number }>} */
    const bounds = [];
    for (let i = 0; i < count; i += 1) {
      const c0 = minCol + Math.floor((i * span) / count);
      const c1 = i === count - 1 ? maxCol : minCol + Math.floor(((i + 1) * span) / count) - 1;
      bounds.push({ c0, c1 });
    }

    const phases = bounds.map((b, index) => {
      const clientMap = new Map();
      const modelMap = new Map();
      let tokens = 0;
      let startDate = '';
      let endDate = '';
      for (const c of cells) {
        if (c.col < b.c0 || c.col > b.c1) continue;
        if (c.active) {
          if (!startDate || c.date < startDate) startDate = c.date;
          if (!endDate || c.date > endDate) endDate = c.date;
        }
        tokens += c.tokens;
        if (c.rawClients) {
          for (const [cid, cv] of c.rawClients.entries()) {
            clientMap.set(cid, (clientMap.get(cid) || 0) + cv.tokens);
          }
        }
        if (c.rawModels) {
          for (const [mid, mv] of c.rawModels.entries()) {
            if (mv.tokens > 0) modelMap.set(mid, (modelMap.get(mid) || 0) + mv.tokens);
          }
        }
      }
      const sortedClients = [...clientMap.entries()].sort((a, b2) => b2[1] - a[1] || a[0].localeCompare(b2[0]));
      const sortedModels = [...modelMap.entries()].sort((a, b2) => b2[1] - a[1] || a[0].localeCompare(b2[0]));
      const topClient = sortedClients[0]?.[0] || '';
      const topClientTokens = sortedClients[0]?.[1] || 0;
      const topModel = sortedModels[0]?.[0] || '';
      const activeClientsCount = sortedClients.filter(([, t]) => t > 0).length;
      /** @type {Record<string, number>} */
      const clientSharePcts = {};
      if (tokens > 0) {
        for (const [cid, ct] of sortedClients) {
          if (ct > 0) clientSharePcts[cid] = (ct / tokens) * 100;
        }
      }
      return {
        index,
        c0: b.c0,
        c1: b.c1,
        startDate,
        endDate,
        tokens,
        topClient,
        topClientLabel: topClient ? clientLabel(topClient) : '',
        topModel,
        topModelLabel: topModel ? shortModelLabel(topModel) : '',
        clientsCount: activeClientsCount,
        sharePct: tokens > 0 ? Math.round((topClientTokens / tokens) * 100) : 0,
        color: topClient ? vendorColor(topClient) : '#73bdf5',
        clientSharePcts
      };
    });

    for (const c of cells) {
      let idx = 0;
      for (let i = 0; i < phases.length; i += 1) {
        if (c.col >= phases[i].c0 && c.col <= phases[i].c1) { idx = i; break; }
      }
      c.phaseIndex = idx;
    }

    let evolutionKind = 'focused';
    if (phases.length >= 2) {
      const first = phases[0];
      const last = phases[phases.length - 1];
      if (last.clientsCount > first.clientsCount) evolutionKind = 'expanded';
      else if (last.topClient && first.topClient && last.topClient !== first.topClient) evolutionKind = 'shifted';
    }
    return { phases, evolutionKind };
  }
  /** @param {any} history @param {{ todayKey?: string, rangeId?: string, clientLabel?: (id: string) => string, vendorColor?: (id: string) => string }} [options] */
  function buildRecapSnapshot(history, options = {}) {
    const todayKey = defaultTodayKey(options.todayKey);
    const getClientLabel = (/** @type {string} */ id) => clientLabelFor(id, options.clientLabel);
    const getClientColor = (/** @type {string} */ id) => clientColorFor(id, options.vendorColor);
    const allDays = mergeHistoryDays(history);
    const range = resolveRangeSelection(allDays, todayKey, options.rangeId);
    const dayMap = new Map(allDays.map((d) => [d.date, d]));

    const inScopeDays = allDays.filter((d) =>
      d.date >= range.windowStartDate && d.date <= range.windowEndDate && d.tokens > 0
    );
    const streak = computeStreakSpan(inScopeDays.map((d) => d.date));

    let totalTokens = 0;
    let totalCost = 0;
    let unpricedTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let unclassifiedTokens = 0;
    let messages = 0;
    let activeTimeMs = 0;
    let multiToolDays = 0;
    let threePlusToolDays = 0;
    let firstActiveDate = '';
    let lastActiveDate = '';
    /** @type {Map<string, number>} */
    const totalByClient = new Map();
    /** @type {Map<string, number>} */
    const costByClient = new Map();
    /** @type {Map<string, number>} */
    const totalByModel = new Map();
    /** @type {Map<string, number>} */
    const workweekByClient = new Map();
    /** @type {Map<string, number>} */
    const weekendByClient = new Map();
    /** @type {Map<string, { month: string, tokens: number, activeDays: number, perClient: Map<string, number>, perModel: Map<string, number> }>} */
    const monthBucketMap = new Map();
    const weekdayTokens = new Array(7).fill(0);
    const weekdayActive = new Array(7).fill(0);
    const weekdaySlots = new Array(7).fill(0);

    let peakRow = null;
    for (const d of inScopeDays) {
      if (!firstActiveDate || d.date < firstActiveDate) firstActiveDate = d.date;
      if (!lastActiveDate || d.date > lastActiveDate) lastActiveDate = d.date;
      totalTokens += d.tokens;
      totalCost += d.cost;
      unpricedTokens += d.unpricedTokens;
      outputTokens += d.outputTokens;
      cacheReadTokens += d.cacheReadTokens;
      cacheWriteTokens += d.cacheWriteTokens;
      unclassifiedTokens += d.unclassifiedTokens;
      messages += d.messages;
      activeTimeMs += d.activeTimeMs;

      const monthKey = d.date.slice(0, 7);
      const mBucket = monthBucketMap.get(monthKey) || {
        month: monthKey,
        tokens: 0,
        activeDays: 0,
        perClient: new Map(),
        perModel: new Map()
      };
      mBucket.tokens += d.tokens;
      mBucket.activeDays += 1;

      const wd = utcWeekday(d.date);
      const isWeekendDay = wd === 0 || wd === 6;
      const cmap = normalizedClientsMap(d);
      const clientCount = [...cmap.values()].filter((v) => v.tokens > 0).length;
      if (clientCount >= 2) multiToolDays += 1;
      if (clientCount >= 3) threePlusToolDays += 1;
      for (const [cid, cv] of cmap.entries()) {
        if (cv.tokens > 0) {
          totalByClient.set(cid, (totalByClient.get(cid) || 0) + cv.tokens);
          mBucket.perClient.set(cid, (mBucket.perClient.get(cid) || 0) + cv.tokens);
          const splitMap = isWeekendDay ? weekendByClient : workweekByClient;
          splitMap.set(cid, (splitMap.get(cid) || 0) + cv.tokens);
        }
        if (cv.cost > 0) {
          costByClient.set(cid, (costByClient.get(cid) || 0) + cv.cost);
        }
      }

      const mmap = normalizedModelsMap(d);
      for (const [mid, mv] of mmap.entries()) {
        if (mv.tokens > 0) {
          totalByModel.set(mid, (totalByModel.get(mid) || 0) + mv.tokens);
          mBucket.perModel.set(mid, (mBucket.perModel.get(mid) || 0) + mv.tokens);
        }
      }

      monthBucketMap.set(monthKey, mBucket);
      if (!peakRow || d.tokens > peakRow.tokens || (d.tokens === peakRow.tokens && d.date > peakRow.date)) {
        peakRow = d;
      }
    }

    const activeMonths = [...monthBucketMap.values()].sort((a, b) => a.month.localeCompare(b.month));

    // Backfill client/model/cost/month rollups when compact dailyTotals lack per-day breakdowns.
    if (Array.isArray(history?.monthly)) {
      const startMonth = range.windowStartDate.slice(0, 7);
      const endMonth = range.windowEndDate.slice(0, 7);
      const needClients = totalByClient.size === 0;
      const needCosts = costByClient.size === 0;
      const needModels = totalByModel.size === 0;
      for (const m of history.monthly) {
        const mk = String(m?.month || '').slice(0, 7);
        if (!mk || mk < startMonth || mk > endMonth) continue;
        const cmap = normalizedClientsMap(m);
        const mBucket = monthBucketMap.get(mk);
        for (const [cid, cv] of cmap.entries()) {
          if (cv.tokens > 0) {
            if (needClients) totalByClient.set(cid, (totalByClient.get(cid) || 0) + cv.tokens);
            if (mBucket && mBucket.perClient.size === 0) mBucket.perClient.set(cid, (mBucket.perClient.get(cid) || 0) + cv.tokens);
          }
          if (needCosts && cv.cost > 0) costByClient.set(cid, (costByClient.get(cid) || 0) + cv.cost);
        }
        const mmap = normalizedModelsMap(m);
        for (const [mid, mv] of mmap.entries()) {
          if (mv.tokens > 0) {
            if (needModels) totalByModel.set(mid, (totalByModel.get(mid) || 0) + mv.tokens);
            if (mBucket && mBucket.perModel.size === 0) mBucket.perModel.set(mid, (mBucket.perModel.get(mid) || 0) + mv.tokens);
          }
        }
      }
    }

    const maxCellTokens = Math.max(1, peakRow?.tokens || 0);
    /** @type {any[]} */
    const cells = [];
    /** @type {Array<[number, number]>} */
    const monthLabels = [];
    let lastLabeledCol = -6;
    let lastLabeledMonth = -1;
    let busiestWeek = { startDate: '', endDate: '', tokens: 0 };
    let activeWeeksCount = 0;

    for (let col = 0; col < GRID_WEEKS; col += 1) {
      let weekSum = 0;
      let weekStart = '';
      let weekEnd = '';
      for (let row = 0; row < 7; row += 1) {
        const i = col * 7 + row;
        const date = addDays(range.gridStartDate, i);
        const inWindow = date >= range.windowStartDate && date <= range.windowEndDate;
        const raw = inWindow ? dayMap.get(date) : null;
        const tokens = raw ? raw.tokens : 0;
        const active = tokens > 0;
        const rawClients = raw ? normalizedClientsMap(raw) : new Map();
        const rawModels = raw ? normalizedModelsMap(raw) : new Map();
        const sortedC = [...rawClients.entries()].filter(([, v]) => v.tokens > 0).sort((a, b) => b[1].tokens - a[1].tokens || a[0].localeCompare(b[0]));
        const topClient = sortedC[0]?.[0] || '';
        const ratio = active ? tokens / maxCellTokens : 0;
        const level = !active ? 0 : (ratio >= 0.75 ? 4 : ratio >= 0.5 ? 3 : ratio >= 0.25 ? 2 : 1);

        if (row === 0) weekStart = date;
        weekEnd = date;
        weekSum += tokens;
        if (inWindow) {
          weekdaySlots[row] += 1;
          weekdayTokens[row] += tokens;
          if (active) weekdayActive[row] += 1;
        }
        cells.push({
          date, col, row, inWindow, tokens, active, level,
          cost: raw ? raw.cost : 0,
          outputTokens: raw ? raw.outputTokens : 0,
          cacheReadTokens: raw ? raw.cacheReadTokens : 0,
          topClient,
          topClientLabel: topClient ? getClientLabel(topClient) : '',
          clientCount: sortedC.length,
          inStreak: active && streak.dateSet.has(date),
          isPeak: Boolean(peakRow && date === peakRow.date && active),
          phaseIndex: 0,
          rawClients,
          rawModels
        });
      }
      if (weekSum > 0) activeWeeksCount += 1;
      if (weekSum > busiestWeek.tokens) {
        busiestWeek = { startDate: weekStart, endDate: weekEnd, tokens: weekSum };
      }
      const midDate = addDays(range.gridStartDate, col * 7 + 3);
      const midMonth = Number(midDate.slice(5, 7)) - 1;
      const midDay = Number(midDate.slice(8, 10));
      if (midMonth !== lastLabeledMonth && midDay <= 14 && col - lastLabeledCol >= 4) {
        monthLabels.push([col, midMonth]);
        lastLabeledCol = col;
        lastLabeledMonth = midMonth;
      }
    }
    const { phases: rawPhases, evolutionKind } = computePhases(cells, getClientLabel, getClientColor);
    const activeDays = inScopeDays.length;
    const activeDayAvgTokens = activeDays > 0 ? Math.round(totalTokens / activeDays) : 0;

    // Trajectory & concentration (Ch 1)
    const bestMonthBucket = activeMonths.slice().sort((a, b) => b.tokens - a.tokens || b.month.localeCompare(a.month))[0] || null;
    const busiestMonth = bestMonthBucket ? {
      month: bestMonthBucket.month,
      tokens: bestMonthBucket.tokens,
      activeDays: bestMonthBucket.activeDays,
      sharePct: totalTokens > 0 ? Math.round((bestMonthBucket.tokens / totalTokens) * 100) : 0
    } : null;

    const sortedByTokensDesc = inScopeDays.slice().sort((a, b) => b.tokens - a.tokens);
    let halfAccum = 0;
    let daysToHalf = 0;
    for (const d of sortedByTokensDesc) {
      daysToHalf += 1;
      halfAccum += d.tokens;
      if (halfAccum >= totalTokens * 0.5) break;
    }
    const daysToHalfPct = activeDays > 0 ? Math.round((daysToHalf / activeDays) * 100) : 0;
    const spanCalendarDays = firstActiveDate && lastActiveDate ? daysBetween(firstActiveDate, lastActiveDate) + 1 : 0;
    const daysPerWeek = spanCalendarDays > 0 ? Math.min(7, round1(activeDays / Math.max(1, spanCalendarDays / 7))) : 0;

    let firstHalfTokens = 0;
    let secondHalfTokens = 0;
    let accelerationRatio = 0;
    let decelerationRatio = 0;
    if (spanCalendarDays >= 60 && activeMonths.length >= 3) {
      const midDate = addDays(firstActiveDate, Math.floor(spanCalendarDays / 2));
      for (const d of inScopeDays) {
        if (d.date < midDate) firstHalfTokens += d.tokens;
        else secondHalfTokens += d.tokens;
      }
      accelerationRatio = firstHalfTokens > 0 ? round1(secondHalfTokens / firstHalfTokens) : 0;
      decelerationRatio = secondHalfTokens > 0 ? round1(firstHalfTokens / secondHalfTokens) : 0;
    }

    let trajectoryKind = 'early';
    if (spanCalendarDays >= 60 && activeMonths.length >= 3 && accelerationRatio >= 1.6) trajectoryKind = 'accelerated';
    else if (activeDays >= 15 && daysToHalfPct <= 22) trajectoryKind = 'concentrated';
    else if (spanCalendarDays >= 60 && activeMonths.length >= 3 && decelerationRatio >= 1.6) trajectoryKind = 'frontloaded';
    else if (activeDays >= 28 && daysPerWeek >= 5.2) trajectoryKind = 'relentless';
    else if (activeDays >= 7) trajectoryKind = 'steady';

    const monthlyPace = activeMonths.map((m) => ({ month: m.month, tokens: m.tokens, activeDays: m.activeDays }));

    // Prompt cache & session DNA (Ch 2)
    const hasCache = cacheReadTokens > 0 && totalTokens > 0;
    const cacheHitPct = hasCache ? clamp(Math.round((cacheReadTokens / totalTokens) * 1000) / 10, 0, 99.9) : 0;
    const uncachedPortion = Math.max(1, totalTokens - cacheReadTokens);
    const cacheReuseFactor = hasCache ? Math.max(1, round1(totalTokens / uncachedPortion)) : 1;

    const accountedTokens = Math.max(0, totalTokens - unclassifiedTokens);
    const hasAnatomy = accountedTokens > 0 && (cacheReadTokens > 0 || outputTokens > 0);
    const freshInputTokens = hasAnatomy ? Math.max(0, accountedTokens - cacheReadTokens - cacheWriteTokens - outputTokens) : 0;
    const rawAnatomy = hasAnatomy ? [
      { key: 'cacheRead', tokens: cacheReadTokens },
      { key: 'cacheWrite', tokens: cacheWriteTokens },
      { key: 'freshInput', tokens: freshInputTokens },
      { key: 'output', tokens: outputTokens }
    ].filter((seg) => seg.tokens > 0) : [];
    const anatomyPcts = largestRemainderPct(rawAnatomy.map((seg) => seg.tokens), 100);
    const anatomySegments = rawAnatomy.map((seg, idx) => ({
      key: seg.key,
      tokens: seg.tokens,
      pct: anatomyPcts[idx]
    }));

    const promptContextTokens = Math.max(0, accountedTokens - outputTokens);
    let readToWriteRatio = 0;
    if (hasAnatomy && outputTokens > 0 && promptContextTokens > outputTokens) {
      const rawRatio = promptContextTokens / outputTokens;
      readToWriteRatio = rawRatio >= 10 ? Math.round(rawRatio) : round1(rawRatio);
    }

    const tokensPerMessage = messages >= 10 ? Math.round(totalTokens / messages) : 0;
    const msgDays = inScopeDays.filter((d) => d.messages > 0 && d.tokens > 0);
    let earlyTokensPerMsg = 0;
    let lateTokensPerMsg = 0;
    let earlyMsgMonth = '';
    let lateMsgMonth = '';
    let turnDepthGrowth = 0;
    if (msgDays.length >= 12 && messages >= 40) {
      const sliceLen = Math.max(1, Math.floor(msgDays.length / 3));
      const earlySlice = msgDays.slice(0, sliceLen);
      const lateSlice = msgDays.slice(-sliceLen);
      const earlyTok = earlySlice.reduce((s, d) => s + d.tokens, 0);
      const earlyMsg = earlySlice.reduce((s, d) => s + d.messages, 0);
      const lateTok = lateSlice.reduce((s, d) => s + d.tokens, 0);
      const lateMsg = lateSlice.reduce((s, d) => s + d.messages, 0);
      earlyTokensPerMsg = earlyMsg > 0 ? Math.round(earlyTok / earlyMsg) : 0;
      lateTokensPerMsg = lateMsg > 0 ? Math.round(lateTok / lateMsg) : 0;
      earlyMsgMonth = earlySlice[0]?.date?.slice(0, 7) || '';
      lateMsgMonth = lateSlice[lateSlice.length - 1]?.date?.slice(0, 7) || '';
      turnDepthGrowth = earlyTokensPerMsg > 0 ? round1(lateTokensPerMsg / earlyTokensPerMsg) : 0;
    }

    const tokensPerActiveHour = activeTimeMs >= 3600_000 ? Math.round(totalTokens / (activeTimeMs / 3600_000)) : 0;
    const avgWeekTokens = activeWeeksCount > 0 ? Math.round(totalTokens / activeWeeksCount) : 0;
    const busiestWeekRatio = avgWeekTokens > 0 ? round1(busiestWeek.tokens / avgWeekTokens) : 1;

    const rawTm = history?.summary?.timeMetrics;
    const summaryTokens = num(history?.summary?.totalTokens);
    const timeMetricsInScope = Boolean(rawTm && (!summaryTokens || totalTokens >= summaryTokens * 0.85));
    const maxConcurrentSessions = timeMetricsInScope ? Math.max(0, num(rawTm?.maxConcurrentSessions)) : 0;
    const longestContinuousMs = timeMetricsInScope ? Math.max(0, num(rawTm?.longestContinuousMs)) : 0;
    const sessionCount = timeMetricsInScope ? Math.max(0, num(rawTm?.sessionCount)) : 0;

    let intensityMode = 'multitool';
    if (maxConcurrentSessions >= 2) intensityMode = 'concurrency';
    else if (longestContinuousMs >= 60_000) intensityMode = 'endurance';

    let depthAngle = 'busiestWeek';
    if (turnDepthGrowth >= 1.5 && earlyTokensPerMsg >= 1000) depthAngle = 'deeperTurns';
    else if (hasCache && cacheHitPct >= 60 && outputTokens > 0 && readToWriteRatio >= 6) depthAngle = 'contextLeverage';
    else if (maxConcurrentSessions >= 3) depthAngle = 'parallel';
    else if (longestContinuousMs >= 3600_000) depthAngle = 'marathon';
    else if (tokensPerMessage >= 15000) depthAngle = 'heavyTurns';

    // Tools & Models (Ch 3)
    const sortedClients = [...totalByClient.entries()]
      .filter(([, tokens]) => tokens > 0)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const activeClientCount = sortedClients.length;
    const topClients = sortedClients.slice(0, 4);
    const otherTokens = sortedClients.slice(4).reduce((sum, [, t]) => sum + t, 0);
    /** @type {Array<[string, number]>} */
    const rawToolBuckets = otherTokens > 0 ? [...topClients, ['__other__', otherTokens]] : topClients;
    const toolPcts = largestRemainderPct(rawToolBuckets.map(([, t]) => t), 100);
    const tools = rawToolBuckets.map(([id, tokens], idx) => ({
      id,
      isOther: id === '__other__',
      label: id === '__other__' ? '' : getClientLabel(id),
      tokens,
      pct: toolPcts[idx],
      color: id === '__other__' ? '#6e7681' : getClientColor(id)
    }));

    const sortedModels = [...totalByModel.entries()]
      .filter(([, tokens]) => tokens > 0)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const modelCount = sortedModels.length;
    const models = sortedModels.slice(0, 5).map(([id, tokens]) => ({
      id,
      label: shortModelLabel(id),
      tokens,
      pct: totalTokens > 0 ? Math.round((tokens / totalTokens) * 100) : 0
    }));
    const topModel = models[0] || null;

    let toolTakeover = null;
    let breakoutTool = null;
    let modelShift = null;
    if (rawPhases.length >= 2) {
      const firstPhase = rawPhases[0];
      const lastPhase = rawPhases[rawPhases.length - 1];
      if (firstPhase.topClient && lastPhase.topClient && firstPhase.topClient !== lastPhase.topClient) {
        const monthlyRows = activeMonths.length ? activeMonths : (Array.isArray(history?.monthly)
          ? history.monthly
            .filter((/** @type {any} */ m) => {
              const mk = String(m?.month || '').slice(0, 7);
              return mk >= range.windowStartDate.slice(0, 7) && mk <= range.windowEndDate.slice(0, 7);
            })
            .sort((/** @type {any} */ a, /** @type {any} */ b) => String(a.month).localeCompare(String(b.month)))
            .map((/** @type {any} */ m) => {
              const cm = normalizedClientsMap(m);
              const perClient = new Map();
              for (const [cid, cv] of cm.entries()) perClient.set(cid, cv.tokens);
              return { month: String(m.month).slice(0, 7), perClient };
            })
          : []);
        let takeoverMonth = '';
        for (const m of monthlyRows) {
          const toTok = m.perClient.get(lastPhase.topClient) || 0;
          const fromTok = m.perClient.get(firstPhase.topClient) || 0;
          if (toTok > fromTok) {
            takeoverMonth = m.month;
            break;
          }
        }
        if (takeoverMonth) {
          toolTakeover = {
            fromId: firstPhase.topClient,
            fromLabel: getClientLabel(firstPhase.topClient),
            toId: lastPhase.topClient,
            toLabel: getClientLabel(lastPhase.topClient),
            month: takeoverMonth
          };
        }
      }

      const breakoutCandidates = Object.entries(lastPhase.clientSharePcts)
        .filter(([cid, lastPct]) => lastPct >= 15 && (firstPhase.clientSharePcts[cid] || 0) < 5)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      if (breakoutCandidates.length > 0) {
        const [bid, bPct] = breakoutCandidates[0];
        breakoutTool = { id: bid, label: getClientLabel(bid), pct: Math.round(bPct) };
      }

      if (firstPhase.topModel && lastPhase.topModel && firstPhase.topModel !== lastPhase.topModel) {
        modelShift = {
          fromModel: firstPhase.topModel,
          fromLabel: shortModelLabel(firstPhase.topModel),
          toModel: lastPhase.topModel,
          toLabel: shortModelLabel(lastPhase.topModel)
        };
      }
    }

    const phases = rawPhases.map(({ clientSharePcts: _csp, ...rest }) => rest);

    let costVolumeSplit = null;
    if (totalCost > 0 && !(unpricedTokens > 0 && totalCost <= 0) && sortedClients.length >= 2) {
      const sortedCostClients = [...costByClient.entries()]
        .filter(([, c]) => c > 0)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      const topVol = sortedClients[0];
      const topCost = sortedCostClients[0];
      if (topVol && topCost && topVol[0] !== topCost[0]) {
        const volPct = totalTokens > 0 ? Math.round((topVol[1] / totalTokens) * 100) : 0;
        const costPct = totalCost > 0 ? Math.round((topCost[1] / totalCost) * 100) : 0;
        if (volPct >= 20 && costPct >= 20) {
          costVolumeSplit = {
            volId: topVol[0],
            volLabel: getClientLabel(topVol[0]),
            volPct,
            costId: topCost[0],
            costLabel: getClientLabel(topCost[0]),
            costPct
          };
        }
      }
    }

    let stackAngle = 'none';
    if (toolTakeover) stackAngle = 'takeover';
    else if (phases.length >= 2 && phases[phases.length - 1].clientsCount > phases[0].clientsCount && breakoutTool) stackAngle = 'expanded';
    else if (tools.length >= 1 && modelShift) stackAngle = 'modelUpgrade';
    else if (tools.length >= 1 && tools[0].pct >= 75) stackAngle = 'loyalist';
    else if (tools.length >= 2 && !tools[1].isOther) stackAngle = 'duo';
    else if (tools.length >= 1) stackAngle = 'single';

    // Peak day forensics & longest pause (Ch 4)
    const peakCell = cells.find((c) => c.isPeak) || null;
    const peakCol = peakCell ? peakCell.col : 26;
    const peakWx = peakCol + 0.5 - GRID_WEEKS / 2;
    const peakFocusPanX = Math.round(clamp(156 - peakWx * 14.5, -240, 420));
    let peak = null;
    if (peakCell && peakRow) {
      const peakModelEntries = [...normalizedModelsMap(peakRow).entries()]
        .filter(([, mv]) => mv.tokens > 0)
        .sort((a, b) => b[1].tokens - a[1].tokens || a[0].localeCompare(b[0]));
      const peakTopModel = peakModelEntries[0]?.[0] || '';
      const pkMonthBucket = monthBucketMap.get(peakRow.date.slice(0, 7));
      const shareOfMonthPct = pkMonthBucket && pkMonthBucket.activeDays >= 3 && pkMonthBucket.tokens > 0
        ? Math.round((peakRow.tokens / pkMonthBucket.tokens) * 100)
        : 0;
      const peakInStreak = streak.dateSet.has(peakCell.date);
      peak = {
        date: peakCell.date,
        col: peakCell.col,
        row: peakCell.row,
        tokens: peakCell.tokens,
        outputTokens: peakCell.outputTokens,
        messages: peakRow.messages,
        activeTimeMs: peakRow.activeTimeMs,
        client: peakCell.topClient,
        clientLabel: peakCell.topClientLabel,
        clientCount: peakCell.clientCount,
        topModel: peakTopModel,
        topModelLabel: peakTopModel ? shortModelLabel(peakTopModel) : '',
        shareOfMonthPct,
        inStreak: peakInStreak,
        streakDay: peakInStreak ? daysBetween(streak.startDate, peakCell.date) + 1 : 0,
        multiplier: activeDayAvgTokens > 0 ? round1(peakCell.tokens / activeDayAvgTokens) : 1
      };
    }

    let peakBeatsMonth = null;
    if (peak) {
      const peakYm = peak.date.slice(0, 7);
      const todayYm = todayKey.slice(0, 7);
      const candidateMonth = activeMonths
        .filter((m) => m.month !== peakYm && m.month !== todayYm && m.activeDays >= 5 && m.tokens > 0)
        .sort((a, b) => a.tokens - b.tokens || a.month.localeCompare(b.month))[0];
      if (candidateMonth && peak.tokens > candidateMonth.tokens) {
        peakBeatsMonth = { month: candidateMonth.month, tokens: candidateMonth.tokens };
      }
    }

    let longestBreakDays = 0;
    for (let i = 1; i < inScopeDays.length; i += 1) {
      const gap = daysBetween(inScopeDays[i - 1].date, inScopeDays[i].date) - 1;
      if (gap > longestBreakDays) longestBreakDays = gap;
    }

    let peakAngle = 'spike';
    if (peakBeatsMonth) peakAngle = 'beatMonth';
    else if (streak.length >= 10 && peak?.inStreak) peakAngle = 'streakPeak';
    else if (streak.length >= 7) peakAngle = 'streak';

    // Weekly rhythm & weekend shift (Ch 5)
    const avgWeekdayTokens = weekdayTokens.reduce((a, b) => a + b, 0) / 7;
    const maxWeekdayTokens = Math.max(1, ...weekdayTokens);
    const weekdays = weekdayTokens.map((tokens, row) => ({
      row,
      tokens,
      activeDays: weekdayActive[row],
      pctH: Math.round((tokens / maxWeekdayTokens) * 100),
      deltaPct: avgWeekdayTokens > 0 ? Math.round(((tokens - avgWeekdayTokens) / avgWeekdayTokens) * 100) : 0
    }));
    const topWeekday = weekdays.slice().sort((a, b) => b.tokens - a.tokens || a.row - b.row)[0]?.row ?? 2;
    const activeWeekdayRows = weekdays.filter((w) => w.tokens > 0);
    const quietWeekday = (activeWeekdayRows.length >= 2 ? activeWeekdayRows : weekdays)
      .slice()
      .sort((a, b) => a.tokens - b.tokens || a.row - b.row)[0]?.row ?? 0;
    const quietTokens = weekdays[quietWeekday]?.tokens || 0;
    const topVsQuietRatio = quietTokens > 0 ? round1((weekdays[topWeekday]?.tokens || 0) / quietTokens) : 0;

    const weekendSlotsTotal = weekdaySlots[0] + weekdaySlots[6];
    const weekendActiveTotal = weekdayActive[0] + weekdayActive[6];
    const weekendActivePct = weekendSlotsTotal > 0 ? Math.round((weekendActiveTotal / weekendSlotsTotal) * 100) : 0;
    const weekendTokens = weekdayTokens[0] + weekdayTokens[6];
    const workweekTokens = Math.max(0, totalTokens - weekendTokens);
    const weekendSharePct = totalTokens > 0 ? Math.round((weekendTokens / totalTokens) * 100) : 0;
    const weekdaySharePct = totalTokens > 0 ? 100 - weekendSharePct : 0;

    const weekdayTopClient = [...workweekByClient.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] || '';
    const weekendTopClient = [...weekendByClient.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] || '';
    const weekendToolShift = weekdayTopClient && weekendTopClient && weekdayTopClient !== weekendTopClient && weekendSharePct >= 8
      ? {
          weekdayId: weekdayTopClient,
          weekdayLabel: getClientLabel(weekdayTopClient),
          weekendId: weekendTopClient,
          weekendLabel: getClientLabel(weekendTopClient)
        }
      : null;

    let rhythmAngle = 'even';
    if (weekendSharePct >= 30) rhythmAngle = 'weekendHeavy';
    else if (weekendSharePct <= 10 && activeDays >= 14) rhythmAngle = 'weekdayStrict';
    else if (weekendActivePct >= 60 && activeDays >= 14) rhythmAngle = 'alwaysOn';
    else if (topVsQuietRatio >= 1.5) rhythmAngle = 'peakDay';

    // Archetypes (Ch 6)
    let archetypeId = 'explorer';
    if (maxConcurrentSessions >= 4 || (multiToolDays >= 20 && activeClientCount >= 3)) archetypeId = 'conductor';
    else if (cacheHitPct >= 75 && totalTokens >= 50e6) archetypeId = 'architect';
    else if (streak.length >= 21 || (activeDays >= 60 && daysPerWeek >= 5.5)) archetypeId = 'relentless';
    else if ((activeDays >= 15 && daysToHalfPct <= 22) || (peak && peak.multiplier >= 5 && activeDays >= 10)) archetypeId = 'burst';
    else if ((tools[0]?.pct || 0) >= 80) archetypeId = 'purist';
    else if (activeClientCount >= 2) archetypeId = 'polyglot';

    const cleanCells = cells.map(({ rawClients: _rc, rawModels: _rm, ...rest }) => rest);
    const startMonth = firstActiveDate ? Number(firstActiveDate.slice(5, 7)) - 1 : 0;
    const endMonth = lastActiveDate ? Number(lastActiveDate.slice(5, 7)) - 1 : 11;
    const spanMonths = firstActiveDate && lastActiveDate
      ? (Number(lastActiveDate.slice(0, 4)) - Number(firstActiveDate.slice(0, 4))) * 12 + (endMonth - startMonth) + 1
      : 0;

    return {
      hasData: activeDays > 0 && totalTokens > 0,
      rangeId: range.rangeId,
      isYear: range.isYear,
      availableRanges: range.availableRanges,
      windowStartDate: range.windowStartDate,
      windowEndDate: range.windowEndDate,
      firstActiveDate,
      lastActiveDate,
      startMonth,
      endMonth,
      isPartialCoverage: spanMonths > 0 && spanMonths < 10,
      totalTokens,
      totalCost,
      unpricedTokens,
      hasCost: totalCost > 0 && !(unpricedTokens > 0 && totalCost <= 0),
      outputTokens,
      hasOutput: outputTokens > 0,
      messages,
      activeDays,
      activeTimeMs,
      hasActiveTime: activeTimeMs > 0,
      activeDayAvgTokens,
      spanCalendarDays,
      daysPerWeek,
      daysToHalf,
      daysToHalfPct,
      busiestMonth,
      accelerationRatio,
      decelerationRatio,
      trajectoryKind,
      monthlyPace,
      sessionCount,
      maxConcurrentSessions,
      longestContinuousMs,
      multiToolDays,
      threePlusToolDays,
      busiestWeek,
      busiestWeekRatio,
      intensityMode,
      cacheWriteTokens,
      unclassifiedTokens,
      freshInputTokens,
      hasAnatomy,
      anatomySegments,
      readToWriteRatio,
      tokensPerMessage,
      earlyTokensPerMsg,
      lateTokensPerMsg,
      earlyMsgMonth,
      lateMsgMonth,
      turnDepthGrowth,
      tokensPerActiveHour,
      depthAngle,
      longestStreak: streak.length,
      streakStartDate: streak.startDate,
      streakEndDate: streak.endDate,
      longestBreakDays,
      peak,
      peakBeatsMonth,
      peakAngle,
      peakFocusPanX,
      phases,
      evolutionKind,
      models,
      modelCount,
      topModel,
      toolTakeover,
      breakoutTool,
      modelShift,
      costVolumeSplit,
      stackAngle,
      weekdays,
      topWeekday,
      quietWeekday,
      topVsQuietRatio,
      weekendActivePct,
      weekendTokens,
      workweekTokens,
      weekendSharePct,
      weekdaySharePct,
      weekendToolShift,
      rhythmAngle,
      hasCache,
      cacheReadTokens,
      cacheHitPct,
      cacheReuseFactor,
      tools,
      activeClientCount,
      archetypeId,
      weeks: GRID_WEEKS,
      cells: cleanCells,
      monthLabels
    };
  }

  return {
    GRID_WEEKS,
    shortModelLabel,
    buildRecapSnapshot
  };
});
