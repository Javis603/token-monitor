// @ts-check
'use strict';

// The year behind the recap: one pure snapshot of history, sessions and
// subscriptions. Every figure a chapter shows is computed here.
(function exposeRecapModel(root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  /** @type {any} */
  const win = root;
  const api = factory(isNode ? require('../../usageCharts') : win?.TokenMonitorUsageCharts);
  if (isNode) module.exports = api;
  if (win) win.TokenMonitorRecapModel = api;
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : null, /** @param {any} usageCharts */ function createRecapModelApi(usageCharts) {
  const DAY_MS = 86_400_000;
  const CLOCK_BINS = 144;
  // Less than this, in US dollars, would be written as zero.
  const LEAST_MONEY = 0.005;
  // Below this a chart of start times says more about chance than habit.
  const MIN_CLOCK_SESSIONS = 20;
  const MAX_PROJECTS = 6;
  const PEAK_SESSIONS = 4;
  const NIGHT_HOURS = [22, 23, 0, 1, 2, 3, 4, 5];

  /** @param {unknown} value */
  function num(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  /** @param {number} value */
  const pad2 = (value) => String(value).padStart(2, '0');

  /** @param {unknown} key */
  function dayMs(key) {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(key || ''));
    return match ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : null;
  }

  /** @param {number} ms */
  const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);

  /** @param {string} key @param {number} delta */
  const addDays = (key, delta) => dayKey(Number(dayMs(key)) + delta * DAY_MS);

  /** @param {string} from @param {string} to */
  const daysBetween = (from, to) => Math.round((Number(dayMs(to)) - Number(dayMs(from))) / DAY_MS);

  /** @param {string} key */
  const weekdayOf = (key) => new Date(Number(dayMs(key))).getUTCDay();

  /** @param {string} rawId */
  function shortModelLabel(rawId) {
    const id = String(rawId || '').trim();
    return id.slice(id.lastIndexOf('/') + 1).replace(/:latest$/i, '').replace(/-20\d{6}$/, '');
  }

  /** @param {string} id */
  function canonicalClient(id) {
    const raw = String(id || '').trim();
    return raw && usageCharts?.normalizeClientName ? usageCharts.normalizeClientName(raw) : raw;
  }

  /** @param {string} id */
  const isNamed = (id) => Boolean(id) && !/^<?(unknown|synthetic)>?$/i.test(id);

  // Some tools name a workspace after an id. It groups usage but tells a reader nothing.
  /** @param {string} name */
  const isReadableProject = (name) => Boolean(name)
    && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(name)
    && !/^[0-9a-f]{16,}$/i.test(name)
    && !/^sha256:/i.test(name);

  /** @param {Map<string, number>} map @param {string} key @param {number} amount */
  function bump(map, key, amount) {
    if (amount > 0) map.set(key, (map.get(key) || 0) + amount);
  }

  /** @param {Map<string, number>} map */
  const sumOf = (map) => [...map.values()].reduce((sum, v) => sum + v, 0);

  /** Splits an amount the way another period was split. @param {Map<string, number>} out @param {Map<string, number>} shares @param {number} amount */
  function spread(out, shares, amount) {
    const total = sumOf(shares);
    for (const [id, share] of shares) bump(out, id, (share / total) * amount);
  }

  /** What a period's split has left once some of its parts are taken out. @param {Map<string, number>} whole @param {Array<Map<string, number>>} parts */
  function beyond(whole, parts) {
    /** @type {Map<string, number>} */
    const left = new Map();
    for (const [id, amount] of whole) bump(left, id, amount - parts.reduce((sum, part) => sum + (part.get(id) || 0), 0));
    return left;
  }

  /** @param {Map<string, number>} map @returns {Array<[string, number]>} */
  const ranked = (map) => [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

  /** @param {any} raw @param {(id: string) => string} canonical @param {'tokens' | 'cost'} of @returns {Map<string, number>} */
  function mixOf(raw, canonical, of) {
    const map = new Map();
    for (const [rawId, value] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
      const id = canonical(rawId);
      if (isNamed(id)) bump(map, id, num(/** @type {any} */ (value)?.[of]));
    }
    return map;
  }

  /** Who used what and what it cost, for one day or month. @param {any} row */
  const mixes = (row) => ({
    clients: mixOf(row?.perClient, canonicalClient, 'tokens'), clientCosts: mixOf(row?.perClient, canonicalClient, 'cost'),
    models: mixOf(row?.perModel, shortModelLabel, 'tokens'), modelCosts: mixOf(row?.perModel, shortModelLabel, 'cost')
  });

  /**
   * One row per day. Days outside the detailed window arrive as compact totals,
   * so they share what their month's rollup has beyond its detailed days.
   * @param {any} history
   */
  function readDays(history) {
    /** @type {Map<string, any>} */
    const byDate = new Map();
    for (const row of Array.isArray(history?.dailyTotals) ? history.dailyTotals : []) {
      const date = String(row?.date || '').slice(0, 10);
      if (dayMs(date) === null) continue;
      byDate.set(date, {
        date, tokens: num(row.tokens), cost: num(row.cost), unpriced: null, activeTimeMs: num(row.activeTimeMs),
        read: 0, write: 0, output: 0, unclassified: num(row.tokens), ...mixes(null), split: { clients: false, models: false }
      });
    }
    for (const row of Array.isArray(history?.daily) ? history.daily : []) {
      const date = String(row?.date || '').slice(0, 10);
      if (dayMs(date) === null) continue;
      const tokens = num(row.tokens);
      const read = num(row.cacheReadTokens);
      const write = num(row.cacheWriteTokens);
      const output = num(row.outputTokens);
      const measured = row.tokenComponentsAvailable === true || read + write + output > 0;
      byDate.set(date, {
        date, tokens, cost: num(row.cost), unpriced: num(row.unpricedTokens),
        activeTimeMs: num(row.activeTimeMs) || byDate.get(date)?.activeTimeMs || 0,
        read, write, output,
        unclassified: row.unclassifiedTokens === undefined || row.unclassifiedTokens === null
          ? (measured ? 0 : tokens)
          : Math.min(tokens, num(row.unclassifiedTokens)),
        // A day that only used something without a name has still been split.
        ...mixes(row), split: { clients: Object.keys(row.perClient || {}).length > 0, models: Object.keys(row.perModel || {}).length > 0 }
      });
    }
    /** @type {Map<string, any[]>} */
    const byMonth = new Map();
    for (const day of byDate.values()) {
      const month = day.date.slice(0, 7);
      if (!byMonth.has(month)) byMonth.set(month, []);
      byMonth.get(month)?.push(day);
    }
    const rollups = new Map((Array.isArray(history?.monthly) ? history.monthly : []).map((/** @type {any} */ row) => [String(row?.month || '').slice(0, 7), row]));
    for (const [month, days] of byMonth) {
      const row = rollups.get(month);
      const whole = mixes(row);
      for (const [axis, costs] of /** @type {const} */ ([['clients', 'clientCosts'], ['models', 'modelCosts']])) {
        const detailed = days.filter((day) => day.split[axis]);
        for (const [of, amount] of /** @type {const} */ ([[axis, 'tokens'], [costs, 'cost']])) {
          const left = beyond(whole[of], detailed.map((day) => day[of]));
          const named = sumOf(left);
          const all = Math.max(named, num(row?.[amount]) - detailed.reduce((sum, day) => sum + day[amount], 0));
          for (const day of days) if (!day.split[axis]) spread(day[of], left, (day[amount] * named) / all);
        }
      }
      const compact = days.filter((day) => day.unpriced === null);
      const known = days.reduce((sum, day) => sum + (day.unpriced || 0), 0);
      const share = Math.min(1, Math.max(0, num(row?.unpricedTokens) - known) / (compact.reduce((sum, day) => sum + day.tokens, 0) || 1));
      for (const day of compact) day.unpriced = day.tokens * share;
    }
    return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  }

  /**
   * Whether a year's days hold all that its months do. Without a full calendar
   * only the latest days arrive, and a finished year loses its first ones.
   * @param {any} history @param {any[]} days @param {string} year
   */
  function holdsYear(history, days, year) {
    /** @param {any} rows @param {string} key */
    const tokensOf = (rows, key) => (Array.isArray(rows) ? rows : []).reduce((sum, row) => sum + (String(row?.[key]).startsWith(year) ? num(row.tokens) : 0), 0);
    return knowsEveryDay(history) || tokensOf(days, 'date') >= tokensOf(history?.monthly, 'month');
  }

  /** @param {any} history @param {any[]} days @param {string} todayKey @param {string} [requested] */
  function selectRange(history, days, todayKey, requested) {
    /** @type {Map<string, number>} */
    const perYear = new Map();
    for (const day of days) if (day.tokens > 0 && day.date <= todayKey) bump(perYear, day.date.slice(0, 4), 1);
    const thisYear = todayKey.slice(0, 4);
    const years = [...perYear.keys()].filter((year) => year === thisYear || holdsYear(history, days, year)).sort().reverse();
    const availableRanges = years.map((year) => ({ id: year, kind: 'year' }));
    const yearAgo = addDays(todayKey, -364);
    // Twelve months only tell a different story once they reach into last year.
    const rolling = [...perYear.keys()].some((year) => year !== thisYear) && days.some((day) => day.tokens > 0 && day.date >= yearAgo && day.date <= todayKey);
    if (rolling) availableRanges.push({ id: 'rolling365', kind: 'rolling365' });
    let rangeId = String(requested || '');
    if (!availableRanges.some((range) => range.id === rangeId)) {
      // January looks back on the year that just ended.
      const lastYear = String(Number(thisYear) - 1);
      if (todayKey.slice(5, 7) === '01' && (perYear.get(lastYear) || 0) >= 7) rangeId = years.includes(lastYear) ? lastYear : 'rolling365';
      else if (perYear.size === 1 || (perYear.get(thisYear) || 0) >= 7) rangeId = years.includes(thisYear) ? thisYear : years[0] || 'rolling365';
      else rangeId = rolling ? 'rolling365' : years[0] || thisYear;
    }
    const isYear = rangeId !== 'rolling365';
    const startDate = isYear ? `${rangeId}-01-01` : yearAgo;
    const endDate = isYear && rangeId < thisYear ? `${rangeId}-12-31` : todayKey;
    return { rangeId, isYear, availableRanges, startDate, endDate };
  }

  /** Without its full calendar, a history still carries lifetime figures but may be missing whole years. @param {any} history */
  const knowsEveryDay = (history) => history?.summary?.activeDaysComplete === true;

  /**
   * The most sessions at once and the longest run. Merging devices keeps
   * neither, so they come from each device's own history. Peaks on two devices
   * need not have met, so the most at once is that of a single device.
   * @param {any} history @returns {{ maxConcurrent: number, longestMs: number } | null}
   */
  function lifetimeRecords(history) {
    const own = history?.summary?.timeMetrics;
    const metrics = own ? [own] : (Array.isArray(history?.deviceHistories) ? history.deviceHistories : [])
      .filter((/** @type {any} */ entry) => readDays(entry?.history).some((day) => day.tokens > 0))
      .map((/** @type {any} */ entry) => entry.history.summary?.timeMetrics);
    // A used device without them could hold the record.
    if (!metrics.length || !metrics.every(Boolean)) return null;
    /** @param {string} key */
    const most = (key) => Math.max(...metrics.map((/** @type {any} */ m) => num(m[key])));
    return { maxConcurrent: Math.round(most('maxConcurrentSessions')), longestMs: most('longestContinuousMs') };
  }

  /**
   * Concurrency and the longest run are lifetime figures that cannot be split
   * by year afterwards, so a year's are noted while it is still all there is.
   * @param {any} history @param {Record<string, any>} [kept] the notes so far, by year
   * @returns {Record<string, any>} `kept` itself when there is nothing new
   */
  function noteYear(history, kept = {}) {
    const records = knowsEveryDay(history) ? lifetimeRecords(history) : null;
    if (!records) return kept;
    const active = readDays(history).filter((day) => day.tokens > 0);
    const year = active[0]?.date.slice(0, 4);
    const lastDay = active[active.length - 1]?.date;
    if (!year || lastDay.slice(0, 4) !== year) return kept;
    const note = { lastDay, ...records };
    const old = kept[year];
    if (old && old.lastDay === note.lastDay && old.maxConcurrent === note.maxConcurrent && old.longestMs === note.longestMs) return kept;
    return { ...kept, [year]: note };
  }

  /** @param {string[]} dates */
  function longestStreak(dates) {
    let best = { length: 0, startDate: '', endDate: '' };
    let start = '';
    let length = 0;
    dates.forEach((date, i) => {
      if (i > 0 && daysBetween(dates[i - 1], date) === 1) length += 1;
      else { start = date; length = 1; }
      if (length > best.length) best = { length, startDate: start, endDate: date };
    });
    return best;
  }

  /** @param {number[]} values */
  function median(values) {
    if (!values.length) return 0;
    const sorted = values.slice().sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  /** @param {unknown} value */
  function localTime(value) {
    const ms = Date.parse(String(value || ''));
    if (!Number.isFinite(ms)) return null;
    const date = new Date(ms);
    return {
      day: `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`,
      minute: date.getHours() * 60 + date.getMinutes()
    };
  }

  /**
   * Top-level work sessions that began inside the range. Automated runs share
   * one row: each counts toward usage on its own day and project, never as a
   * session.
   * @param {any[]} rows @param {string} startDate @param {string} endDate
   */
  function readSessions(rows, startDate, endDate) {
    const sessions = [];
    for (const entry of Array.isArray(rows) ? rows : []) {
      if (!entry || entry.isSubagent === true) continue;
      const automated = entry.backgroundReview === true || entry.grokBot === true
        || entry.groupKind === 'background-review' || entry.groupKind === 'grok-bot';
      for (const row of automated && entry.groupRows?.length ? entry.groupRows : [entry]) {
        const tokens = num(row.totalTokens ?? row.tokens);
        if (tokens <= 0) continue;
        const started = localTime(row.raw?.startedAt || row.startedAt);
        const when = started || localTime(row.lastUsedAt || row.updatedAt);
        if (!when || when.day < startDate || when.day > endDate) continue;
        sessions.push({
          automated,
          title: row.titled === false ? '' : String(row.title || '').trim(),
          tokens,
          cost: num(row.costUsd),
          day: when.day,
          minute: started ? started.minute : null,
          client: canonicalClient(row.client),
          project: String(row.projectLabel || '').trim(),
          subagents: num(row.subagentCount)
        });
      }
    }
    return sessions;
  }

  /**
   * How many sessions a device's owner began and what all of its sessions add up
   * to. Building a row for each takes far longer than a frame, and usage arrives
   * every few seconds. Automated runs can outnumber the rest many times over, so
   * they are left out of the count.
   * @param {any} stats @param {string} deviceId @param {(session: any, key: string) => boolean} [isBot] @returns {[number, number]}
   */
  function weighSessions(stats, deviceId, isBot = () => false) {
    let count = 0;
    let tokens = 0;
    for (const sessions of [stats?.periods?.allTime?.sessions, stats?.nativeSessions?.allTime]) {
      for (const [key, session] of Object.entries(sessions || {})) {
        if (deviceId !== 'all' && (session?.sourceDevice?.deviceId || stats.localDeviceId) !== deviceId) continue;
        tokens += num(session?.totalTokens);
        if (!session?.parentSessionId && !session?.t3ParentThreadId && session?.sessionKind !== 'background-review' && !isBot(session, key)) count += 1;
      }
    }
    return [count, tokens];
  }

  /**
   * Sessions keep their own books, and forked ones count their shared start
   * twice. Parts are drawn in until together they fit the range's own total.
   * @param {number} parts @param {number} whole
   */
  const fitInto = (parts, whole) => (parts > whole ? whole / parts : 1);

  /** @param {any[]} sessions @param {number} totalCost */
  function buildClock(sessions, totalCost) {
    const bins = new Array(CLOCK_BINS).fill(0);
    const hours = new Array(24).fill(0);
    const costs = new Array(24).fill(0);
    let count = 0;
    for (const session of sessions) {
      if (session.automated || session.minute === null) continue;
      bins[Math.floor(session.minute / (1440 / CLOCK_BINS))] += 1;
      hours[Math.floor(session.minute / 60)] += 1;
      costs[Math.floor(session.minute / 60)] += session.cost;
      count += 1;
    }
    if (count < MIN_CLOCK_SESSIONS) return null;
    const peakHour = hours.indexOf(Math.max(...hours));
    const quietHour = hours.indexOf(Math.min(...hours));
    const nightPct = (NIGHT_HOURS.reduce((sum, h) => sum + hours[h], 0) / count) * 100;
    return { bins, hours, count, peakHour, peakCount: hours[peakHour], peakCost: costs[peakHour] * fitInto(sessions.reduce((sum, session) => sum + session.cost, 0), totalCost), quietHour, quietCount: hours[quietHour], nightPct };
  }

  /** @param {any[]} sessions @param {number} totalTokens @param {number} totalCost */
  function buildProjects(sessions, totalTokens, totalCost) {
    /** @type {Map<string, { name: string, tokens: number, cost: number }>} */
    const byName = new Map();
    let total = 0;
    let spent = 0;
    for (const session of sessions) {
      if (!session.project) continue;
      total += session.tokens;
      spent += session.cost;
      if (!isReadableProject(session.project)) continue;
      const key = session.project.toLowerCase();
      const entry = byName.get(key) || { name: session.project, tokens: 0, cost: 0 };
      entry.tokens += session.tokens;
      entry.cost += session.cost;
      byName.set(key, entry);
    }
    const all = [...byName.values()].sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
    if (!all.length) return null;
    const top = all.slice(0, MAX_PROJECTS).map((p) => {
      const tokens = p.tokens * fitInto(total, totalTokens);
      return { name: p.name, tokens, cost: p.cost * fitInto(spent, totalCost), pct: (tokens / totalTokens) * 100 };
    });
    // The picture compares projects with one another, the shares are of the year.
    return { top, count: all.length, totalTokens: total * fitInto(total, totalTokens) };
  }

  /** @param {any} history @param {Record<string, string>} names @param {string} startDate @param {string} endDate */
  function buildDevices(history, names, startDate, endDate) {
    const devices = [];
    for (const entry of Array.isArray(history?.deviceHistories) ? history.deviceHistories : []) {
      const id = String(entry?.deviceId || entry?.id || '').trim();
      if (!id) continue;
      const tokens = readDays(entry.history)
        .filter((day) => day.date >= startDate && day.date <= endDate)
        .reduce((sum, day) => sum + day.tokens, 0);
      if (tokens > 0) devices.push({ id, name: names[id] || String(entry.displayName || entry.deviceName || entry.name || id), tokens, pct: 0 });
    }
    const total = devices.reduce((sum, device) => sum + device.tokens, 0);
    for (const device of devices) device.pct = (device.tokens / total) * 100;
    return devices.sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
  }

  /** @param {any[]} days */
  const pricedTokens = (days) => days.reduce((sum, day) => sum + Math.max(0, day.tokens - day.unpriced), 0);
  /** Money says something about a year only once most of its usage has a price. @param {any[]} days @param {number} tokens */
  const mostlyPriced = (days, tokens) => pricedTokens(days) >= tokens * 0.8;

  /**
   * What the usage comes to at API prices. A year that is mostly unpriced has
   * no honest total, so it says nothing about money at all.
   * @param {any[]} days
   */
  function buildCost(days) {
    /** @param {any[]} rows @param {(day: any) => number} pick */
    const sum = (rows, pick) => rows.reduce((acc, day) => acc + pick(day), 0);
    const total = sum(days, (d) => d.cost);
    const tokens = sum(days, (d) => d.tokens);
    const priced = pricedTokens(days);
    if (total < LEAST_MONEY || !mostlyPriced(days, tokens)) return null;
    /** @type {Map<string, any[]>} */
    const byMonth = new Map();
    for (const day of days) byMonth.set(day.date.slice(0, 7), [...(byMonth.get(day.date.slice(0, 7)) || []), day]);
    // A month with next to no usage has a price, but not one worth quoting.
    const months = [...byMonth.entries()].map(([month, rows]) => ({
      month, share: sum(rows, (d) => d.tokens) / tokens, perMillion: (sum(rows, (d) => d.cost) / Math.max(1, sum(rows, (d) => d.tokens - d.unpriced))) * 1e6
    }));
    const quoted = months.filter((m) => m.share >= 0.01 && m.perMillion >= LEAST_MONEY)
      .sort((a, b) => b.perMillion - a.perMillion);
    const high = quoted[0];
    const low = quoted.at(-1);
    const dearest = days.reduce((best, day) => (day.cost > best.cost ? day : best), days[0]);
    return {
      total, unpricedPct: (1 - priced / tokens) * 100, perMillion: (total / priced) * 1e6, usual: median(days.map((day) => day.cost)),
      dearest: { date: dearest.date, cost: dearest.cost },
      range: high && low && high.perMillion > low.perMillion * 1.2
        ? { high: { month: high.month, perMillion: high.perMillion }, low: { month: low.month, perMillion: low.perMillion } } : null
    };
  }

  /**
   * Which model led each month, and how often the lead changed hands.
   * @param {any[]} days
   */
  function buildRelay(days) {
    /** @type {Map<string, Map<string, number>>} */
    const months = new Map();
    for (const day of days) {
      const month = months.get(day.date.slice(0, 7)) || new Map();
      for (const [id, tokens] of day.models) bump(month, id, tokens);
      months.set(day.date.slice(0, 7), month);
    }
    const leaders = [...months.entries()].sort((a, b) => a[0].localeCompare(b[0]))
      .map(([month, mix]) => ({ month, id: ranked(mix)[0]?.[0] || '' }))
      .filter((entry) => entry.id);
    return {
      leaders,
      switches: leaders.filter((entry, i) => i > 0 && entry.id !== leaders[i - 1].id).length,
      first: leaders[0]?.id || '',
      last: leaders.at(-1)?.id || ''
    };
  }

  /**
   * Up to four axes that place this year on its own evidence. `position` runs 0..1
   * from the first pole to the second, with 0.5 at the stated break-even.
   * @param {any} input
   */
  function buildAxes({ days, totalTokens, topToolPct, clock, sessions }) {
    const axes = [];
    if (clock) {
      // Eight of 24 hours: an even spread starts a third of sessions at night.
      const even = 100 / 3;
      const position = clock.nightPct <= even
        ? 1 - (clock.nightPct / even) * 0.5
        : 0.5 - ((clock.nightPct - even) / (100 - even)) * 0.5;
      axes.push({ id: 'time', first: 'night', second: 'day', position, value: clock.nightPct });
    }
    if (topToolPct) axes.push({ id: 'focus', first: 'broad', second: 'focused', position: topToolPct / 100, value: topToolPct });
    if (days.length >= 10) {
      const top = days.map((/** @type {any} */ d) => d.tokens).sort((/** @type {number} */ a, /** @type {number} */ b) => b - a).slice(0, Math.ceil(days.length / 10));
      const burstPct = (top.reduce((/** @type {number} */ s, /** @type {number} */ v) => s + v, 0) / totalTokens) * 100;
      axes.push({ id: 'pace', first: 'burst', second: 'steady', position: 1 - burstPct / 100, value: burstPct });
    }
    const work = sessions.filter((/** @type {any} */ s) => !s.automated);
    const booked = sessions.reduce((/** @type {number} */ s, /** @type {any} */ v) => s + v.tokens, 0);
    // The share is of all usage, so the sessions have to account for most of it.
    if (work.length >= 10 && booked >= totalTokens * 0.8) {
      const delegatedPct = (work.reduce((/** @type {number} */ s, /** @type {any} */ v) => s + (v.subagents > 0 ? v.tokens : 0), 0) / Math.max(booked, totalTokens)) * 100;
      axes.push({ id: 'crew', first: 'solo', second: 'delegate', position: delegatedPct / 100, value: delegatedPct });
    }
    return axes.map((axis) => ({ ...axis, pole: axis.position >= 0.5 ? axis.second : axis.first }));
  }

  /**
   * @param {any} history
   * @param {{ todayKey?: string, rangeId?: string, sessions?: any[], deviceNames?: Record<string, string>, values?: Record<string, any>, yearNotes?: Record<string, any>,
   *   clientLabel?: (id: string) => string }} [options]
   * @returns {any}
   */
  function buildRecapSnapshot(history, options = {}) {
    const todayKey = dayMs(options.todayKey) === null ? String(usageCharts.localDayKey()) : String(options.todayKey);
    const allDays = readDays(history);
    const range = selectRange(history, allDays, todayKey, options.rangeId);
    const days = allDays.filter((day) => day.tokens > 0 && day.date >= range.startDate && day.date <= range.endDate);
    /** @param {(day: any) => number} pick */
    const total = (pick) => days.reduce((sum, day) => sum + pick(day), 0);
    const totalTokens = total((d) => d.tokens);
    if (!days.length) return { hasData: false, ...range, days: [], chapterIds: [] };

    const firstActiveDate = days[0].date;
    const lastActiveDate = days[days.length - 1].date;
    const label = options.clientLabel || ((/** @type {string} */ id) => id);

    /** @type {Map<string, number>} */
    const clientTokens = new Map();
    /** @type {Map<string, number>} */
    const clientCosts = new Map();
    /** @type {Map<string, number>} */
    const modelTokens = new Map();
    /** @type {Map<string, number>} */
    const modelCosts = new Map();
    for (const day of days) {
      for (const [id, tokens] of day.clients) bump(clientTokens, id, tokens);
      for (const [id, cost] of day.clientCosts) bump(clientCosts, id, cost);
      for (const [id, tokens] of day.models) bump(modelTokens, id, tokens);
      for (const [id, cost] of day.modelCosts) bump(modelCosts, id, cost);
    }
    // Shares are of all usage, so what nobody can be named for stays in the whole.
    const attributed = Math.max(totalTokens, sumOf(clientTokens));
    const tools = ranked(clientTokens).map(([id, tokens]) => ({ id, label: label(id), tokens, cost: clientCosts.get(id) || 0, pct: (tokens / attributed) * 100 }));
    const modelled = Math.max(totalTokens, sumOf(modelTokens));
    const models = ranked(modelTokens).map(([id, tokens]) => ({ id, tokens, cost: modelCosts.get(id) || 0, pct: (tokens / modelled) * 100 }));

    const peak = days.reduce((best, day) => (day.tokens > best.tokens ? day : best), days[0]);
    const medianTokens = median(days.map((day) => day.tokens));
    /** @type {Map<string, number>} */
    const monthTokens = new Map();
    for (const day of days) bump(monthTokens, day.date.slice(0, 7), day.tokens);
    // The month a single day outran: the largest whole month it still beats.
    const beatenMonth = ranked(monthTokens)
      .find(([month, tokens]) => month !== peak.date.slice(0, 7) && month !== todayKey.slice(0, 7)
        && month !== firstActiveDate.slice(0, 7) && tokens < peak.tokens);

    const sessions = readSessions(options.sessions || [], range.startDate, range.endDate);
    const work = sessions.filter((session) => !session.automated);
    const peakSessions = work.filter((session) => session.day === peak.date).sort((a, b) => b.tokens - a.tokens);
    const totalCost = total((d) => d.cost);
    const clock = buildClock(sessions, totalCost);
    const projects = buildProjects(sessions, totalTokens, totalCost);
    const devices = buildDevices(history, options.deviceNames || {}, range.startDate, range.endDate);

    const cost = buildCost(days);
    const read = total((d) => d.read);
    const write = total((d) => d.write);
    const output = total((d) => d.output);
    const classified = totalTokens - total((d) => d.unclassified);
    const input = Math.max(0, classified - output);
    // A split that covers less than most of the year would misstate the rest.
    const anatomy = output > 0 && classified >= totalTokens * 0.8 ? {
      read, write, output, fresh: Math.max(0, input - read - write), classified,
      outputPct: (output / classified) * 100,
      cachePct: input > 0 ? (read / input) * 100 : 0
    } : null;

    const activeTimeMs = total((d) => d.activeTimeMs);
    // Lifetime figures belong to this range only when it is the whole history
    // they were measured over. A finished year has what was noted during it,
    // as long as nothing later in that year could have outdone it.
    const records = lifetimeRecords(history);
    const note = range.isYear ? options.yearNotes?.[range.rangeId] : null;
    const wholeHistory = knowsEveryDay(history) && !allDays.some((day) => day.tokens > 0 && (day.date < range.startDate || day.date > range.endDate));
    /** @param {number} lifetime @param {unknown} noted */
    const inRange = (lifetime, noted) => (wholeHistory || (note && num(noted) === lifetime) ? lifetime
      : note && note.lastDay >= lastActiveDate ? num(noted) : 0);
    const agent = activeTimeMs >= 3_600_000 ? {
      hours: activeTimeMs / 3_600_000,
      maxConcurrent: inRange(num(records?.maxConcurrent), note?.maxConcurrent),
      longestMs: inRange(num(records?.longestMs), note?.longestMs)
    } : null;

    // The subscriptions' return is worked out by calendar year.
    const earned = range.isYear ? options.values?.[range.rangeId] : null;
    const value = num(earned?.multiple) >= 1 && num(earned?.paidUsd) > 0 && mostlyPriced(days, totalTokens)
      ? { multiple: num(earned.multiple), paidUsd: num(earned.paidUsd), usageUsd: num(earned.usageUsd) }
      : null;
    const relay = buildRelay(days);
    // How spread out the tools are is known only once most usage has one.
    const topToolPct = sumOf(clientTokens) >= totalTokens * 0.8 ? tools[0].pct : 0;
    const axes = buildAxes({ days, totalTokens, topToolPct, clock, sessions });

    const chapterIds = ['open', 'year'];
    if (agent) chapterIds.push('agent');
    // One tool has a rhythm worth seeing only once there are days to show it.
    if (tools.length >= 2 || (tools.length && days.length >= 7)) chapterIds.push('tools');
    if (models.length >= 2) chapterIds.push('models');
    if (clock) chapterIds.push('clock');
    if (days.length >= 7 && peak.tokens >= medianTokens * 1.3) chapterIds.push('peak');
    if (projects && projects.top.length >= 2) chapterIds.push('projects');
    if (anatomy) chapterIds.push('output');
    if (value) chapterIds.push('value');
    chapterIds.push('finale');

    return {
      hasData: true,
      ...range,
      days,
      firstActiveDate,
      lastActiveDate,
      totalTokens,
      activeDays: days.length,
      streak: longestStreak(days.map((day) => day.date)),
      tools,
      models,
      relay,
      peak: {
        date: peak.date,
        tokens: peak.tokens,
        cost: peak.cost,
        ratio: medianTokens > 0 ? peak.tokens / medianTokens : 0,
        medianTokens,
        beatenMonth: beatenMonth ? { month: beatenMonth[0], tokens: beatenMonth[1] } : null,
        sessionCount: peakSessions.length,
        sessions: peakSessions.slice(0, PEAK_SESSIONS).map(({ title, tokens, cost: spent, client }) => ({ title, tokens, cost: spent, client }))
      },
      clock,
      sessionCount: work.length,
      projects,
      devices,
      anatomy,
      agent,
      cost,
      value,
      axes,
      chapterIds
    };
  }

  return { CLOCK_BINS, LEAST_MONEY, shortModelLabel, addDays, daysBetween, weekdayOf, noteYear, weighSessions, buildRecapSnapshot };
});
