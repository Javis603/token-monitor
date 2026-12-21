// @ts-check
'use strict';

(function exposeRecapModel(root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  /** @type {any} */
  const win = root;
  const api = factory(
    isNode ? require('../../usageCharts') : win?.TokenMonitorUsageCharts,
    isNode ? require('../../../../shared/vendorPresentation') : win?.TokenMonitorVendorPresentation,
    isNode ? require('../../../../shared/clientCatalog') : win?.TokenMonitorClientCatalog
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

  /** @param {number} value */
  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  /** @param {unknown} rawTs @param {unknown} sortTime */
  function parseSessionLocalTime(rawTs, sortTime) {
    const str = String(rawTs || '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
      return { dayKey: str, hasTime: false, hour: 0, minute: 0, ms: 0 };
    }
    const parsed = str ? Date.parse(str) : NaN;
    const ms = Number.isFinite(parsed) && parsed > 0 ? parsed : num(sortTime);
    if (ms > 0) {
      const dt = new Date(ms);
      if (Number.isFinite(dt.getTime())) {
        return {
          dayKey: `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`,
          hasTime: true,
          hour: dt.getHours(),
          minute: dt.getMinutes(),
          ms
        };
      }
    }
    return { dayKey: '', hasTime: false, hour: 0, minute: 0, ms: 0 };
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
  /** @param {any} snap */
  function buildFinaleTileSlots(snap) {
    if (!snap?.hasData) return [];
    const s1 = snap.hasActiveTime ? 'agentHours' : 'activeDays';
    const s2 = snap.messages > 0 ? 'turns' : (snap.sessionCount > 0 ? 'sessions' : 'tools');
    const s3 = snap.longestStreak >= 2 ? 'streak' : 'daysPerWeek';
    const s4 = snap.hasCost ? 'apiValue' : (snap.hasCache ? 'cacheHit' : 'models');
    const used = new Set([s1, s2, s3, s4]);
    const pool = ['busiestMonth', 'peakDay', 'streak', 'daysPerWeek', 'tools', 'models', 'activeDays'];
    /** @param {(string | null)[]} cands */
    const pick = (cands) => {
      for (const c of cands) {
        if (c && !used.has(c)) {
          used.add(c);
          return c;
        }
      }
      for (const p of pool) {
        if (!used.has(p)) {
          used.add(p);
          return p;
        }
      }
      return 'activeDays';
    };
    const s5 = pick([
      snap.maxConcurrentSessions >= 2 ? 'parallel' : null,
      snap.longestContinuousMs >= 60_000 ? 'longestRun' : null,
      snap.hasHourly ? 'peakHour' : null,
      snap.tokensPerMessage > 0 ? 'tokensPerTurn' : null,
      snap.hasCache ? 'cacheHit' : null,
      snap.busiestMonth ? 'busiestMonth' : null,
      snap.peak ? 'peakDay' : null,
      'streak',
      'tools',
      'activeDays',
      'models'
    ]);
    const s6 = pick([
      snap.peak ? 'peakDay' : null,
      snap.busiestMonth ? 'busiestMonth' : null,
      snap.modelCount > 0 ? 'models' : null,
      'activeDays',
      'tools'
    ]);
    return [s1, s2, s3, s4, s5, s6];
  }
  /** @param {any} history @param {{ todayKey?: string, rangeId?: string, clientLabel?: (id: string) => string, vendorColor?: (id: string) => string, sessions?: any[], projects?: any[], devices?: any[], deviceNames?: Record<string, string> }} [options] */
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
    const costByModel = new Map();
    /** @type {Map<string, number>} */
    const workweekByClient = new Map();
    /** @type {Map<string, number>} */
    const weekendByClient = new Map();
    /** @type {Map<string, string>} */
    const clientFirstDate = new Map();
    /** @type {Map<string, string>} */
    const clientLastDate = new Map();
    /** @type {Map<string, number>} */
    const clientActiveDays = new Map();
    /** @type {Map<string, { month: string, tokens: number, messages: number, activeTimeMs: number, activeDays: number, perClient: Map<string, number>, perModel: Map<string, number> }>} */
    const monthBucketMap = new Map();
    const weekdayTokens = new Array(7).fill(0);
    const weekdayActive = new Array(7).fill(0);
    const weekdaySlots = new Array(7).fill(0);

    let peakRow = null;
    let firstDayRow = null;
    let lastDayRow = null;
    for (const d of inScopeDays) {
      if (!firstActiveDate || d.date < firstActiveDate) {
        firstActiveDate = d.date;
        firstDayRow = d;
      }
      if (!lastActiveDate || d.date >= lastActiveDate) {
        lastActiveDate = d.date;
        lastDayRow = d;
      }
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
        messages: 0,
        activeTimeMs: 0,
        activeDays: 0,
        perClient: new Map(),
        perModel: new Map()
      };
      mBucket.tokens += d.tokens;
      mBucket.messages += d.messages;
      mBucket.activeTimeMs += d.activeTimeMs;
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
          const prevFirst = clientFirstDate.get(cid);
          if (!prevFirst || d.date < prevFirst) clientFirstDate.set(cid, d.date);
          const prevLast = clientLastDate.get(cid);
          if (!prevLast || d.date > prevLast) clientLastDate.set(cid, d.date);
          clientActiveDays.set(cid, (clientActiveDays.get(cid) || 0) + 1);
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
        if (mv.cost > 0) {
          costByModel.set(mid, (costByModel.get(mid) || 0) + mv.cost);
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
      const needModelCosts = costByModel.size === 0;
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
          if (needModelCosts && mv.cost > 0) costByModel.set(mid, (costByModel.get(mid) || 0) + mv.cost);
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

    const monthlyPace = activeMonths.map((m) => ({
      month: m.month,
      tokens: m.tokens,
      activeDays: m.activeDays,
      messages: m.messages,
      activeTimeMs: m.activeTimeMs
    }));
    const monthlyMessages = activeMonths.map((m) => {
      const topC = [...m.perClient.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] || '';
      return {
        month: m.month,
        messages: m.messages,
        tokens: m.tokens,
        activeTimeMs: m.activeTimeMs,
        topClientId: topC,
        topClientColor: topC ? getClientColor(topC) : '#9ca3af'
      };
    });

    // Real ratio quantifications across agent time, turns, throughput & value
    const hasCost = totalCost > 0 && !(unpricedTokens > 0 && totalCost <= 0);
    const hasActiveTime = activeTimeMs > 0;
    const agentHours = hasActiveTime ? round1(activeTimeMs / 3_600_000) : 0;
    const agentWorkYears = hasActiveTime ? round1(activeTimeMs / (2080 * 3_600_000)) : 0;
    const agentWorkDays = hasActiveTime ? round1(activeTimeMs / (8 * 3_600_000)) : 0;
    const agentHoursPerActiveDay = activeDays > 0 && hasActiveTime ? round1((activeTimeMs / 3_600_000) / activeDays) : 0;
    const tokensPerActiveSecond = activeTimeMs >= 1000 ? Math.round(totalTokens / (activeTimeMs / 1000)) : 0;
    const messagesPerActiveDay = activeDays > 0 && messages > 0 ? Math.round(messages / activeDays) : 0;
    const secondsPerTurn = messages > 0 && activeTimeMs > 0 ? round1((activeTimeMs / 1000) / messages) : 0;
    const costPerActiveDay = hasCost && activeDays > 0 ? totalCost / activeDays : 0;
    const costPerAgentHour = hasCost && activeTimeMs >= 3_600_000 ? totalCost / (activeTimeMs / 3_600_000) : 0;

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
    const measuredSessionCount = timeMetricsInScope ? Math.max(0, num(rawTm?.sessionCount)) : 0;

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
    const modelShowcase = sortedModels.slice(0, 18).map(([id, tokens]) => ({
      id,
      label: shortModelLabel(id),
      tokens,
      pct: totalTokens > 0 ? Math.round((tokens / totalTokens) * 100) : 0,
      cost: costByModel.get(id) || 0
    }));
    const models = modelShowcase.slice(0, 5);
    // Every model with usage, for the lineup scene.
    const modelCloud = sortedModels.slice(0, 160).map(([id, tokens]) => ({ id, tokens }));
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

    const peakSharePct = peak && totalTokens > 0 ? round1((peak.tokens / totalTokens) * 100) : 0;
    const sortedDayTokAsc = inScopeDays.map((d) => d.tokens).filter((t) => t > 0).sort((a, b) => a - b);
    let medianActiveDayTokens = 0;
    if (sortedDayTokAsc.length > 0) {
      const mid = Math.floor(sortedDayTokAsc.length / 2);
      medianActiveDayTokens = sortedDayTokAsc.length % 2 === 1
        ? sortedDayTokAsc[mid]
        : Math.round((sortedDayTokAsc[mid - 1] + sortedDayTokAsc[mid]) / 2);
    }
    const peakVsMedianRatio = medianActiveDayTokens > 0 && peak ? round1(peak.tokens / medianActiveDayTokens) : 0;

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

    // In-scope top-level sessions (Projects, 24h Clock, Boss Thread, Reasoning)
    const rawSessions = Array.isArray(options.sessions) ? options.sessions : [];
    /** @type {any[]} */
    const topSessions = [];
    for (const s of rawSessions) {
      if (!s || s.isSubagent === true) continue;
      const tokens = Math.max(0, num(s.totalTokens ?? s.tokens));
      if (tokens <= 0) continue;
      const timing = parseSessionLocalTime(s.lastUsedAt || s.updatedAt || s.raw?.startedAt || s.startedAt, s.sortTime);
      if (!timing.dayKey || timing.dayKey < range.windowStartDate || timing.dayKey > range.windowEndDate) continue;
      const rawStart = Date.parse(String(s.raw?.startedAt || s.startedAt || ''));
      const rawEnd = Date.parse(String(s.lastUsedAt || s.updatedAt || ''));
      const rawDiff = Number.isFinite(rawStart) && Number.isFinite(rawEnd) && rawEnd > rawStart ? rawEnd - rawStart : 0;
      const durationMs = rawDiff >= 60_000 && rawDiff <= 48 * 3600_000 ? rawDiff : 0;
      const rawClient = canonicalClientId(String(s.client || ''));
      const client = rawClient && rawClient !== 'synthetic' && rawClient !== 'unknown' ? rawClient : '';
      const rawModel = String(s.latestModel || Object.keys(s.models || {})[0] || '').trim();
      const modelLabel = String(s.modelLabel || (rawModel ? shortModelLabel(rawModel) : '')).trim();
      topSessions.push({
        // One row can stand for thousands of automated runs (background
        // reviews, bot traffic). Those count toward usage, not as a session.
        aggregate: s.backgroundReview === true || s.grokBot === true
          || s.groupKind === 'background-review' || s.groupKind === 'grok-bot',
        title: s.titled === false ? '' : String(s.title || '').trim(),
        tokens,
        costUsd: Math.max(0, num(s.costUsd ?? s.cost)),
        dayKey: timing.dayKey,
        hasTime: timing.hasTime,
        hour: timing.hour,
        minute: timing.minute,
        client,
        clientLabel: client ? getClientLabel(client) : String(s.clientLabel || '').trim(),
        modelLabel,
        models: s.models && typeof s.models === 'object' ? s.models : null,
        projectLabel: String(s.projectLabel || '').trim(),
        subagentCount: Math.max(0, num(s.subagentCount)),
        reasoningTokens: Math.max(0, num(s.raw?.reasoningTokens ?? s.reasoningTokens)),
        durationMs
      });
    }

    // Ch 2: Projects Treemap
    /** @type {Map<string, { name: string, tokens: number, days: Set<string>, clients: Map<string, number>, models: Map<string, number> }>} */
    const projectMap = new Map();
    /** @param {string} name @param {number} tok @param {string} day @param {Record<string, number> | null} clMap @param {Record<string, number> | null} mdMap */
    const addProjectEntry = (name, tok, day, clMap, mdMap) => {
      const cleanName = String(name || '').trim();
      if (!cleanName || tok <= 0) return;
      const pk = cleanName.toLowerCase();
      const bucket = projectMap.get(pk) || { name: cleanName, tokens: 0, days: new Set(), clients: new Map(), models: new Map() };
      bucket.tokens += tok;
      if (day) bucket.days.add(day);
      if (clMap) {
        for (const [rcid, cv] of Object.entries(clMap)) {
          const cid = canonicalClientId(rcid);
          const ct = Math.max(0, num(cv));
          if (cid && cid !== 'synthetic' && cid !== 'unknown' && ct > 0) {
            bucket.clients.set(cid, (bucket.clients.get(cid) || 0) + ct);
          }
        }
      }
      if (mdMap) {
        for (const [mid, mv] of Object.entries(mdMap)) {
          const mt = Math.max(0, num(mv));
          if (mid && mid.toLowerCase() !== 'unknown' && mid.toLowerCase() !== 'synthetic' && mt > 0) {
            bucket.models.set(mid, (bucket.models.get(mid) || 0) + mt);
          }
        }
      }
      projectMap.set(pk, bucket);
    };

    for (const s of topSessions) {
      if (!s.projectLabel) continue;
      const clMap = s.client ? { [s.client]: s.tokens } : null;
      const mdMap = s.models || (s.modelLabel ? { [s.modelLabel]: s.tokens } : null);
      addProjectEntry(s.projectLabel, s.tokens, s.dayKey, clMap, mdMap);
    }

    if (projectMap.size === 0 && Array.isArray(options.projects) && options.projects.length > 0
      && (!summaryTokens || totalTokens >= summaryTokens * 0.80)) {
      for (const p of options.projects) {
        const pTok = Math.max(0, num(p?.tokens ?? p?.value));
        if (pTok <= 0) continue;
        /** @type {Record<string, number> | null} */
        let clMap = p?.clientTokens && typeof p.clientTokens === 'object' ? p.clientTokens : null;
        if (!clMap && Array.isArray(p?.clientMarks)) {
          clMap = {};
          for (const mk of p.clientMarks) {
            if (mk?.id) clMap[mk.id] = Math.max(0, num(mk.share) * pTok);
          }
        }
        const mdMap = p?.modelTokens && typeof p.modelTokens === 'object'
          ? p.modelTokens
          : (p?.models && typeof p.models === 'object' ? p.models : null);
        addProjectEntry(p?.name || p?.label || '', pTok, '', clMap, mdMap);
      }
    }

    const sortedProjects = [...projectMap.values()].sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
    const top4Projects = sortedProjects.slice(0, 4);
    const otherProjList = sortedProjects.slice(4);
    const otherProjTokens = otherProjList.reduce((acc, p) => acc + p.tokens, 0);
    const rawProjBuckets = otherProjTokens > 0
      ? [...top4Projects.map((p, idx) => ({ id: `p${idx}`, isOther: false, otherCount: 0, bucket: p })), {
          id: '__other__',
          isOther: true,
          otherCount: otherProjList.length,
          bucket: (() => {
            const merged = { name: '', tokens: otherProjTokens, days: new Set(), clients: new Map(), models: new Map() };
            for (const op of otherProjList) {
              for (const d of op.days) merged.days.add(d);
              for (const [k, v] of op.clients.entries()) merged.clients.set(k, (merged.clients.get(k) || 0) + v);
              for (const [k, v] of op.models.entries()) merged.models.set(k, (merged.models.get(k) || 0) + v);
            }
            return merged;
          })()
        }]
      : top4Projects.map((p, idx) => ({ id: `p${idx}`, isOther: false, otherCount: 0, bucket: p }));
    const projPcts = largestRemainderPct(rawProjBuckets.map((x) => x.bucket.tokens), 100);
    const projects = rawProjBuckets.map((item, idx) => {
      const sc = [...item.bucket.clients.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      const sm = [...item.bucket.models.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      const topClientsSlice = sc.slice(0, 3);
      const mixPcts = largestRemainderPct(topClientsSlice.map((x) => x[1]), 100);
      return {
        id: item.id,
        name: item.bucket.name,
        isOther: item.isOther,
        otherCount: item.otherCount,
        tokens: item.bucket.tokens,
        pct: projPcts[idx],
        days: item.bucket.days.size,
        topClientLabel: sc[0]?.[0] ? getClientLabel(sc[0][0]) : '',
        topModelLabel: sm[0]?.[0] ? shortModelLabel(sm[0][0]) : '',
        toolMix: topClientsSlice.map(([cid], ci) => ({ id: cid, label: getClientLabel(cid), pct: mixPcts[ci] }))
      };
    });

    // Ch 3: 24-Hour Local Coding Clock
    const hourTokens = new Array(24).fill(0);
    const hourSessions = new Array(24).fill(0);
    let timestampedCount = 0;
    let hourlyTotalTokens = 0;
    let latestAfterMidnight = /** @type {any} */ (null);
    let latestBeforeMidnight = /** @type {any} */ (null);
    for (const s of topSessions) {
      if (!s.hasTime) continue;
      timestampedCount += 1;
      hourlyTotalTokens += s.tokens;
      hourTokens[s.hour] += s.tokens;
      hourSessions[s.hour] += 1;
      const minOfDay = s.hour * 60 + s.minute;
      if (minOfDay < 330) {
        if (!latestAfterMidnight || minOfDay > latestAfterMidnight.minOfDay || (minOfDay === latestAfterMidnight.minOfDay && s.tokens > latestAfterMidnight.tokens)) {
          latestAfterMidnight = { minOfDay, hour: s.hour, minute: s.minute, date: s.dayKey, projectLabel: s.projectLabel, tokens: s.tokens };
        }
      } else if (minOfDay >= 1320) {
        if (!latestBeforeMidnight || minOfDay > latestBeforeMidnight.minOfDay || (minOfDay === latestBeforeMidnight.minOfDay && s.tokens > latestBeforeMidnight.tokens)) {
          latestBeforeMidnight = { minOfDay, hour: s.hour, minute: s.minute, date: s.dayKey, projectLabel: s.projectLabel, tokens: s.tokens };
        }
      }
    }
    const hasHourly = timestampedCount >= 5 && hourlyTotalTokens > 0;
    const hours = hourTokens.map((tokens, h) => ({
      h,
      tokens,
      sessions: hourSessions[h],
      pct: hourlyTotalTokens > 0 ? round1((tokens / hourlyTotalTokens) * 100) : 0
    }));
    const peakHourObj = hours.slice().sort((a, b) => b.tokens - a.tokens || b.sessions - a.sessions || a.h - b.h)[0];
    const peakHour = peakHourObj ? peakHourObj.h : 0;
    const sumHours = (/** @type {number[]} */ list) => list.reduce((acc, idx) => acc + hourTokens[idx], 0);
    // Four equal quarters, matching the 00-06 / 06-12 / 12-18 / 18-24 labels and the clock wedge.
    const nightTok = sumHours([0, 1, 2, 3, 4, 5]);
    const morningTok = sumHours([6, 7, 8, 9, 10, 11]);
    const afternoonTok = sumHours([12, 13, 14, 15, 16, 17]);
    const eveningTok = sumHours([18, 19, 20, 21, 22, 23]);
    const [nightSharePct, morningSharePct, afternoonSharePct, eveningSharePct] =
      largestRemainderPct([nightTok, morningTok, afternoonTok, eveningTok], 100);
    const nightVsMorningRatio = morningTok > 0 ? round1(nightTok / morningTok) : 0;
    // The persona is the quarter that carries the most tokens; ties go to the quarter holding the peak hour.
    const quarters = [
      { id: 'nightOwl', tok: nightTok },
      { id: 'earlyBird', tok: morningTok },
      { id: 'afternoon', tok: afternoonTok },
      { id: 'evening', tok: eveningTok }
    ];
    const peakQuarter = Math.floor(peakHour / 6);
    const chronotype = quarters
      .map((q, idx) => ({ ...q, idx }))
      .sort((a, b) => b.tok - a.tok || Number(b.idx === peakQuarter) - Number(a.idx === peakQuarter))[0].id;
    const pickedNight = latestAfterMidnight || latestBeforeMidnight;
    const latestNightSession = pickedNight ? {
      hour: pickedNight.hour,
      minute: pickedNight.minute,
      timeText: `${pad2(pickedNight.hour)}:${pad2(pickedNight.minute)}`,
      date: pickedNight.date,
      projectLabel: pickedNight.projectLabel,
      tokens: pickedNight.tokens
    } : null;

    // Ch 4 & 5: Boss Thread + Reasoning Tokens
    const workSessions = topSessions
      .filter((s) => !s.aggregate)
      .sort((a, b) => b.tokens - a.tokens || b.dayKey.localeCompare(a.dayKey));
    // The collector's time metrics carry an exact count. Histories without
    // them fall back to the sessions the dashboard has loaded for the window.
    const sessionCount = measuredSessionCount || workSessions.length;
    const sessionsWithSubagents = workSessions.filter((s) => s.subagentCount > 0).length;
    const sessionShowcase = workSessions.slice(0, 5).map((s) => ({
      title: s.title,
      tokens: s.tokens,
      date: s.dayKey,
      client: s.client,
      clientLabel: s.clientLabel,
      color: s.client ? getClientColor(s.client) : '#6e7681',
      modelLabel: s.modelLabel,
      projectLabel: s.projectLabel,
      subagentCount: s.subagentCount
    }));
    const topSessionRow = workSessions[0] || null;
    const bossThread = topSessionRow ? {
      title: topSessionRow.title,
      tokens: topSessionRow.tokens,
      costUsd: topSessionRow.costUsd,
      date: topSessionRow.dayKey,
      clientLabel: topSessionRow.clientLabel,
      modelLabel: topSessionRow.modelLabel,
      projectLabel: topSessionRow.projectLabel,
      subagentCount: topSessionRow.subagentCount,
      durationMs: topSessionRow.durationMs
    } : null;
    const reasoningTokens = topSessions.reduce((acc, s) => acc + s.reasoningTokens, 0);

    // Ch 5: 12-Month Tool River
    const riverTools = tools.filter((x) => !x.isOther).slice(0, 4).map((x) => ({
      id: x.id,
      label: x.label,
      color: x.color,
      pct: x.pct
    }));
    const riverMonths = activeMonths.map((m) => {
      const rawVec = riverTools.map((rt) => m.perClient.get(rt.id) || 0);
      const vecSum = rawVec.reduce((acc, v) => acc + v, 0);
      const shares = vecSum > 0 ? largestRemainderPct(rawVec, 100) : riverTools.map(() => 0);
      const topMod = [...m.perModel.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] || '';
      return {
        month: m.month,
        tokens: m.tokens,
        shares,
        topModelLabel: topMod ? shortModelLabel(topMod) : '',
        isCrossover: Boolean(toolTakeover && m.month === toolTakeover.month)
      };
    });
    const crossoverIndex = riverMonths.findIndex((m) => m.isCrossover);
    // How often the month's most-used model changed hands over the period.
    const monthTopModels = riverMonths.map((m) => m.topModelLabel).filter(Boolean);
    const modelRelay = monthTopModels.length >= 2 ? {
      switches: monthTopModels.filter((label, idx) => idx > 0 && label !== monthTopModels[idx - 1]).length,
      firstLabel: monthTopModels[0],
      lastLabel: monthTopModels[monthTopModels.length - 1]
    } : null;
    const monthlyRiver = {
      hasRiver: riverMonths.length >= 2 && riverTools.length >= 1,
      tools: riverTools,
      months: riverMonths,
      crossoverIndex
    };

    // Ch 5: Chronological origin & tool debut timeline
    /** @param {any} row */
    const rowTopClient = (row) => {
      if (!row) return '';
      const sorted = [...normalizedClientsMap(row).entries()]
        .filter(([, v]) => v.tokens > 0)
        .sort((a, b) => b[1].tokens - a[1].tokens || a[0].localeCompare(b[0]));
      return sorted[0]?.[0] || '';
    };
    /** @param {any} row */
    const rowTopModel = (row) => {
      if (!row) return '';
      const sorted = [...normalizedModelsMap(row).entries()]
        .filter(([, v]) => v.tokens > 0)
        .sort((a, b) => b[1].tokens - a[1].tokens || a[0].localeCompare(b[0]));
      return sorted[0]?.[0] || '';
    };
    const earliestSessionWithClient = topSessions
      .filter((s) => Boolean(s.client))
      .slice()
      .sort((a, b) => a.dayKey.localeCompare(b.dayKey) || b.tokens - a.tokens)[0] || null;
    const firstToolId = rowTopClient(firstDayRow)
      || earliestSessionWithClient?.client
      || phases[0]?.topClient
      || sortedClients[0]?.[0]
      || '';
    const firstModelRaw = rowTopModel(firstDayRow)
      || phases[0]?.topModel
      || sortedModels[0]?.[0]
      || '';
    const firstModelLabel = firstModelRaw ? shortModelLabel(firstModelRaw) : '';
    const latestToolId = rowTopClient(lastDayRow)
      || phases[phases.length - 1]?.topClient
      || sortedClients[0]?.[0]
      || '';
    const latestModelRaw = rowTopModel(lastDayRow)
      || phases[phases.length - 1]?.topModel
      || sortedModels[0]?.[0]
      || '';
    const latestModelLabel = latestModelRaw ? shortModelLabel(latestModelRaw) : '';

    const toolTimeline = sortedClients.slice(0, 4)
      .map(([cid, tok]) => {
        const earliestMonthEntry = activeMonths.find((m) => (m.perClient.get(cid) || 0) > 0);
        const firstDate = clientFirstDate.get(cid)
          || (earliestMonthEntry ? `${earliestMonthEntry.month}-01` : '')
          || firstActiveDate;
        const lastDate = clientLastDate.get(cid) || lastActiveDate;
        return {
          id: cid,
          label: getClientLabel(cid),
          color: getClientColor(cid),
          firstDate,
          lastDate,
          activeDays: clientActiveDays.get(cid) || 0,
          tokens: tok,
          pct: totalTokens > 0 ? Math.round((tok / totalTokens) * 100) : 0
        };
      })
      .sort((a, b) => a.firstDate.localeCompare(b.firstDate)
        || ((b.id === firstToolId ? 1 : 0) - (a.id === firstToolId ? 1 : 0))
        || b.tokens - a.tokens
        || a.id.localeCompare(b.id))
      .map((item, idx) => ({
        ...item,
        isOrigin: idx === 0,
        isTakeoverWinner: Boolean(toolTakeover && item.id === toolTakeover.toId),
        takeoverMonth: toolTakeover && item.id === toolTakeover.toId ? toolTakeover.month : ''
      }));

    const hasData = activeDays > 0 && totalTokens > 0;
    const avgSessionDurationMs = sessionCount > 0 && hasActiveTime ? Math.round(activeTimeMs / sessionCount) : 0;

    // Multi-device fleet share
    /** @type {Map<string, { id: string, name: string, tokens: number }>} */
    const deviceTokenMap = new Map();
    if (Array.isArray(options.devices) && options.devices.length > 0) {
      for (const d of options.devices) {
        const id = String(d?.deviceId || d?.id || '').trim();
        const tok = Math.max(0, num(d?.tokens));
        if (!id || tok <= 0) continue;
        const name = String(options.deviceNames?.[id] || d?.deviceName || d?.name || id).trim();
        const cur = deviceTokenMap.get(id) || { id, name, tokens: 0 };
        cur.tokens += tok;
        if (name) cur.name = name;
        deviceTokenMap.set(id, cur);
      }
    } else if (Array.isArray(history?.deviceHistories) && history.deviceHistories.length > 0) {
      for (const entry of history.deviceHistories) {
        const id = String(entry?.deviceId || entry?.id || '').trim();
        if (!id) continue;
        const devDays = mergeHistoryDays(entry.history);
        let tok = 0;
        for (const dd of devDays) {
          if (dd.date >= range.windowStartDate && dd.date <= range.windowEndDate) tok += dd.tokens;
        }
        if (tok <= 0) continue;
        const name = String(options.deviceNames?.[id] || entry?.deviceName || entry?.name || id).trim();
        const cur = deviceTokenMap.get(id) || { id, name, tokens: 0 };
        cur.tokens += tok;
        if (name) cur.name = name;
        deviceTokenMap.set(id, cur);
      }
    }
    const sortedDevices = [...deviceTokenMap.values()].sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
    const deviceCount = sortedDevices.length;
    const topDevices = sortedDevices.slice(0, 4);
    const devPcts = largestRemainderPct(topDevices.map((d) => d.tokens), 100);
    const deviceShares = topDevices.map((d, idx) => ({ id: d.id, name: d.name, tokens: d.tokens, pct: devPcts[idx] }));

    const journey = hasData ? {
      startDate: firstActiveDate,
      endDate: lastActiveDate,
      firstToolId,
      firstToolLabel: firstToolId ? getClientLabel(firstToolId) : '',
      firstToolColor: firstToolId ? getClientColor(firstToolId) : '',
      firstModelLabel,
      latestToolId,
      latestToolLabel: latestToolId ? getClientLabel(latestToolId) : '',
      latestModelLabel,
      toolTimeline
    } : null;

    // Dynamic story sequence (never emits 0-data chapters; light/new users still get a cohesive arc)
    /** @type {string[]} */
    const chapterIds = [];
    if (hasData) {
      chapterIds.push('prologue');
      if (hasActiveTime) chapterIds.push('agentTime');
      if (messages > 0) chapterIds.push('conversation');
      if (sessionShowcase.length > 0) chapterIds.push('sessions');
      chapterIds.push('rhythm');
      if (journey && (activeClientCount >= 1 || activeMonths.length >= 2)) chapterIds.push('journey');
      if (modelCount >= 2) chapterIds.push('models');
      if (hasHourly) chapterIds.push('clock');
      if (activeDays >= 3 && peak) chapterIds.push('bossFight');
      if (hasAnatomy || hasCost) chapterIds.push('engineRoom');
      if (projects.length > 0 || deviceCount > 1) chapterIds.push('territory');
      chapterIds.push('finale');
    }

    // Scored deterministic bestHighlight across casual and power AI users
    /** @type {{ kind: string, value: number }} */
    let bestHighlight = { kind: 'activeDays', value: activeDays };
    if (hasData) {
      const scored = [
        { kind: 'workYears', value: agentWorkYears, score: agentWorkYears >= 0.5 ? agentWorkYears / 0.5 : 0 },
        { kind: 'agentHoursPerDay', value: agentHoursPerActiveDay, score: agentHoursPerActiveDay >= 8 ? agentHoursPerActiveDay / 8 : 0 },
        { kind: 'contextPerTurn', value: tokensPerMessage, score: tokensPerMessage >= 50_000 ? tokensPerMessage / 50_000 : 0 },
        { kind: 'readToWrite', value: readToWriteRatio, score: (hasAnatomy && readToWriteRatio >= 10) ? readToWriteRatio / 10 : 0 },
        { kind: 'peakShare', value: peakSharePct, score: (activeDays >= 7 && peakSharePct >= 2) ? peakSharePct / 2 : 0 }
      ].filter((c) => c.score > 0);
      if (scored.length > 0) {
        scored.sort((a, b) => b.score - a.score);
        bestHighlight = { kind: scored[0].kind, value: scored[0].value };
      } else if (agentWorkDays >= 1) {
        bestHighlight = { kind: 'workDays', value: agentWorkDays };
      } else if (messages >= 50) {
        bestHighlight = { kind: 'messages', value: messages };
      } else if (hasCache && cacheHitPct >= 50) {
        bestHighlight = { kind: 'cacheHit', value: cacheHitPct };
      }
    }

    // Tiered collector stamps (capped at 4; scales for both casual & power users)
    /** @type {Array<{ id: string, acc?: boolean, value?: number, label?: string }>} */
    const earnedStamps = [];
    if (hasData) {
      if (streak.length >= 200) earnedStamps.push({ id: 'streak200', acc: true });
      else if (streak.length >= 100) earnedStamps.push({ id: 'streak100', acc: true });
      else if (streak.length >= 30) earnedStamps.push({ id: 'streak30', acc: true });
      else if (streak.length >= 7) earnedStamps.push({ id: 'streak7', acc: true });

      if (maxConcurrentSessions >= 3) earnedStamps.push({ id: 'parallelAgents', acc: true, value: maxConcurrentSessions });

      if (peak && peak.tokens >= 1_000_000_000) earnedStamps.push({ id: 'billionDay', acc: true });
      else if (peak && peak.tokens >= 100_000_000) earnedStamps.push({ id: 'hundredMDay' });
      else if (peak && peak.tokens >= 10_000_000) earnedStamps.push({ id: 'tenMDay' });

      if (hasHourly && chronotype === 'nightOwl') earnedStamps.push({ id: 'nightOwl' });
      else if (hasHourly && chronotype === 'earlyBird') earnedStamps.push({ id: 'earlyBird' });

      if (hasCache && cacheHitPct >= 90) earnedStamps.push({ id: 'cache90', value: cacheHitPct });
      else if (hasCache && cacheHitPct >= 70) earnedStamps.push({ id: 'cache70', value: cacheHitPct });

      if (activeClientCount >= 3) earnedStamps.push({ id: 'polyglotTools', value: activeClientCount });
      if (deviceCount >= 2) earnedStamps.push({ id: 'multiMachine', value: deviceCount });

      const finalStamps = earnedStamps.slice(0, 4);
      if (finalStamps.length < 2) {
        if (spanCalendarDays >= 14) finalStamps.push({ id: 'cadence', value: daysPerWeek });
        else finalStamps.push({ id: 'activeDays', value: activeDays });
      }
      if (finalStamps.length < 2 && topModel) {
        finalStamps.push({ id: 'topModel', label: topModel.label, value: topModel.pct });
      }
      if (finalStamps.length > 0 && !finalStamps.some((x) => x.acc)) {
        finalStamps[0].acc = true;
      }
      earnedStamps.splice(0, earnedStamps.length, ...finalStamps.slice(0, 4));
    }

    const finaleTileIds = buildFinaleTileSlots({
      hasData,
      hasActiveTime,
      messages,
      sessionCount,
      longestStreak: streak.length,
      hasCost,
      hasCache,
      maxConcurrentSessions,
      longestContinuousMs,
      hasHourly,
      tokensPerMessage,
      peak,
      busiestMonth,
      modelCount
    });

    const cleanCells = cells.map(({ rawClients: _rc, rawModels: _rm, ...rest }) => rest);
    const startMonth = firstActiveDate ? Number(firstActiveDate.slice(5, 7)) - 1 : 0;
    const endMonth = lastActiveDate ? Number(lastActiveDate.slice(5, 7)) - 1 : 11;
    const spanMonths = firstActiveDate && lastActiveDate
      ? (Number(lastActiveDate.slice(0, 4)) - Number(firstActiveDate.slice(0, 4))) * 12 + (endMonth - startMonth) + 1
      : 0;

    return {
      hasData,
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
      hasCost,
      costPerActiveDay,
      costPerAgentHour,
      outputTokens,
      hasOutput: outputTokens > 0,
      messages,
      messagesPerActiveDay,
      secondsPerTurn,
      activeDays,
      activeTimeMs,
      hasActiveTime,
      agentHours,
      agentWorkYears,
      agentWorkDays,
      agentHoursPerActiveDay,
      tokensPerActiveSecond,
      avgSessionDurationMs,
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
      monthlyMessages,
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
      peakSharePct,
      medianActiveDayTokens,
      peakVsMedianRatio,
      phases,
      evolutionKind,
      models,
      modelShowcase,
      modelCloud,
      modelCount,
      topModel,
      toolTakeover,
      breakoutTool,
      modelShift,
      modelRelay,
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
      projects,
      hasProjects: projects.length > 0,
      projectCount: sortedProjects.length,
      topProject: projects[0] || null,
      deviceCount,
      deviceShares,
      hasHourly,
      hours,
      peakHour,
      nightSharePct,
      morningSharePct,
      afternoonSharePct,
      eveningSharePct,
      nightVsMorningRatio,
      chronotype,
      latestNightSession,
      bossThread,
      sessionShowcase,
      sessionsWithSubagents,
      reasoningTokens,
      monthlyRiver,
      journey,
      chapterIds,
      bestHighlight,
      earnedStamps,
      finaleTileIds,
      weeks: GRID_WEEKS,
      cells: cleanCells,
      monthLabels
    };
  }

  return {
    GRID_WEEKS,
    shortModelLabel,
    buildFinaleTileSlots,
    buildRecapSnapshot
  };
});
