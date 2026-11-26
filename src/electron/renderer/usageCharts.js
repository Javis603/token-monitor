'use strict';

(function exposeUsageCharts(root, factory) {
  const node = typeof module === 'object' && module.exports;
  const api = factory(node ? require('../../shared/vendorPresentation') : root?.TokenMonitorVendorPresentation);
  if (node) module.exports = api;
  if (root) root.TokenMonitorUsageCharts = api;
})(typeof window !== 'undefined' ? window : null, function createUsageChartsApi(vendorPresentation) {
  function n(value) {
    const x = Number(value);
    return Number.isFinite(x) ? x : 0;
  }

  function sumMetric(map, metric) {
    let total = 0;
    for (const v of Object.values(map || {})) total += n(v && v[metric]);
    return total;
  }

  // Fold Tokscale's per-client alias into the canonical identity, so a legacy
  // row that still carries `antigravity-cli` cannot render as a second tool
  // beside `antigravity`. This runs where the chart reads `perClient`, which is
  // also where the legend's keys and segments come from, so both stay in sync
  // without a second folding site.
  //
  // Deliberately the same single alias the other renderer paths fold
  // (`dashboard.js` breakdown, `fixedPeriodRanges.js`): `coerceHistory()` does
  // not canonicalize a wire payload, so folding a wider set here would make the
  // chart and the breakdown under it disagree about the very same day. Other
  // raw ids (`omp`, `kilocode`) are left unfolded on every renderer path alike;
  // widening that belongs to one shared canonicalizer, not to this chart.
  const CLIENT_ALIASES = Object.freeze({
    'antigravity-cli': 'antigravity'
  });

  function canonicalClientKey(key) {
    const raw = String(key == null ? '' : key);
    return CLIENT_ALIASES[raw] || raw;
  }

  // Sum a `perClient` map by canonical key. Returns undefined for a non-object so
  // callers can keep treating a missing map as "no data".
  function foldClientMap(map) {
    if (!map || typeof map !== 'object') return undefined;
    const folded = {};
    for (const [key, value] of Object.entries(map)) {
      const client = canonicalClientKey(key);
      const existing = Object.prototype.hasOwnProperty.call(folded, client);
      if (!existing) {
        folded[client] = { ...value };
      } else {
        const target = folded[client];
        for (const [metric, metricValue] of Object.entries(value || {})) {
          target[metric] = n(target[metric]) + n(metricValue);
        }
      }
    }
    return folded;
  }

  // The `perClient` map a chart stacks, folded when it is the client axis. The
  // model axis keeps its own key space, so it is returned as-is.
  function stackedClientField(entry, field) {
    if (field !== 'perClient') return entry[field];
    return foldClientMap(entry[field]);
  }

  // Wall-clock "today" as a LOCAL day key. Day cells and the live period totals
  // patched into them are both local-day scoped (the collector keys periods with
  // localTodayKey), so reading today off toISOString() — which is UTC — pasted the
  // local today's tokens onto the UTC day: at UTC+8 that is the *previous* day's
  // cell between 00:00 and 07:59 local, blanking yesterday every morning (#177).
  // Built from the local getters rather than a locale-formatted string so the key
  // stays YYYY-MM-DD regardless of the user's locale.
  function localDayKey(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  // Day keys are compared and stepped as plain calendar strings, so the arithmetic
  // below stays UTC-anchored on purpose: it operates on an already-correct key and
  // never reads the wall clock.
  function addDaysUTC(key, delta) {
    return new Date(Date.parse(`${key}T00:00:00Z`) + delta * 86400000).toISOString().slice(0, 10);
  }

  function daysBetweenKeys(a, b) {
    return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
  }

  // 0 = Monday … 6 = Sunday (used by the weekly K-line candles)
  function dayOfWeekMon(key) {
    const sun0 = new Date(Date.parse(`${key}T00:00:00Z`)).getUTCDay();
    return (sun0 + 6) % 7;
  }

  // 0 = Sunday … 6 = Saturday (used by the GitHub-style contribution heatmap)
  function dayOfWeekSun(key) {
    return new Date(Date.parse(`${key}T00:00:00Z`)).getUTCDay();
  }

  function weekStartKey(key) {
    const k = String(key).slice(0, 10);
    return addDaysUTC(k, -dayOfWeekMon(k));
  }

  function heatmapIntensity(value, max) {
    if (max <= 0) return 0;
    const ratio = n(value) / max;
    return ratio >= 0.75 ? 4 : ratio >= 0.5 ? 3 : ratio >= 0.25 ? 2 : ratio > 0 ? 1 : 0;
  }

  // Derive both metrics from the raw values at render time. This keeps preview
  // payloads, older hubs, and the live-today patched row on the same semantics
  // without relying on optional wire-level intensity fields.
  function computeHeatmapIntensities(daily) {
    const rows = Array.isArray(daily) ? daily : [];
    const maxTokens = Math.max(0, ...rows.map((row) => n(row?.tokens)));
    const maxCost = Math.max(0, ...rows.map((row) => n(row?.cost)));
    return rows.map((row) => {
      const tokenIntensity = heatmapIntensity(row?.tokens, maxTokens);
      const costIntensity = heatmapIntensity(row?.cost, maxCost);
      return { ...row, intensity: costIntensity, costIntensity, tokenIntensity };
    });
  }

  function dailyBarsChart(series, options) {
    const o = Object.assign(
      { width: 600, height: 180, padTop: 8, padRight: 8, padBottom: 20, padLeft: 40, gap: 0.2, stackBy: 'client', metric: 'tokens', labelKey: 'date' },
      options || {}
    );
  const field = o.stackBy === 'model' ? 'perModel' : 'perClient';
  const entries = Array.isArray(series) ? series : [];

  // Read the stacked map through the alias fold so a legacy key cannot become a
  // second series. `keys` and each bar's `segments` are both derived from the
  // folded map, which is why folding here covers the chart and the legend at
  // once; the legend is built from `model.keys` / `bar.segments` downstream.
  const foldedEntries = entries.map((entry) => {
    const stacked = stackedClientField(entry || {}, field);
    return stacked === entry?.[field] ? entry : { ...entry, [field]: stacked };
  });

  const keyTotals = {};
  for (const e of foldedEntries) {
    for (const [k, v] of Object.entries(e[field] || {})) keyTotals[k] = (keyTotals[k] || 0) + n(v && v[o.metric]);
  }
  const keys = Object.keys(keyTotals).sort((a, b) => keyTotals[b] - keyTotals[a] || a.localeCompare(b));

  const totals = foldedEntries.map((e) => sumMetric(e[field], o.metric));
  const maxTotal = Math.max(1, ...totals);
  const innerW = o.width - o.padLeft - o.padRight;
  const innerH = o.height - o.padTop - o.padBottom;
  const slot = foldedEntries.length ? innerW / foldedEntries.length : innerW;
  const barWidth = slot * (1 - o.gap);

  const bars = foldedEntries.map((e, i) => {
      const x = o.padLeft + i * slot + (slot - barWidth) / 2;
      const source = e[field] || {};
      let cum = 0;
      const segments = [];
      for (const k of keys) {
        if (source[k] === undefined) continue;
        const value = n(source[k][o.metric]);
        const height = innerH * value / maxTotal;
        cum += height;
        segments.push({ key: k, value, x, width: barWidth, y: o.padTop + innerH - cum, height });
      }
      return { label: e[o.labelKey], index: i, x, width: barWidth, total: totals[i], segments, hasRecord: e.hasRecord !== false };
    });

    return { width: o.width, height: o.height, plot: { x: o.padLeft, y: o.padTop, w: innerW, h: innerH }, maxTotal, keys, bars };
  }

  // Candlesticks from a daily-total series. Each candle aggregates `bucketDays`
  // consecutive calendar days into one OHLC bar. Open, close, high, and low use the
  // first, last, busiest, and quietest recorded day. High and low can protrude past
  // the body as a real wick. Buckets are anchored
  // to the most recent day and grouped backwards, so the latest data always lands on a
  // full bucket and gaps in sparse data still fall into the right calendar bucket.
  function candleChart(daily, options) {
    const o = Object.assign(
      { width: 600, height: 180, padTop: 8, padRight: 8, padBottom: 20, padLeft: 40, gap: 0.3, metric: 'tokens', bucketDays: 7 },
      options || {}
    );
    const days = (Array.isArray(daily) ? daily : [])
      .map((d) => ({ date: String(d.date).slice(0, 10), value: n(d[o.metric]), hasRecord: d.hasRecord !== false }))
      .sort((a, b) => a.date.localeCompare(b.date));
    const bucketDays = Math.max(1, Math.round(o.bucketDays));

    let base = [];
    if (days.length) {
      const lastDate = days[days.length - 1].date;
      const groups = new Map(); // bucket index counted back from the latest day (0 = newest)
      for (const d of days) {
        const idx = Math.floor(daysBetweenKeys(d.date, lastDate) / bucketDays);
        const arr = groups.get(idx) || [];
        arr.push(d);
        groups.set(idx, arr);
      }
      base = [...groups.keys()].sort((a, b) => b - a).map((idx) => {
        const ds = groups.get(idx); // days inherit the global sort, so earliest..latest
        // Missing days keep their calendar slots. Only observed values, including
        // a recorded zero, contribute to OHLC.
        const recorded = ds.filter((d) => d.hasRecord);
        const values = recorded.length ? recorded.map((d) => d.value) : [0];
        const open = values[0];
        const close = values[values.length - 1];
        return {
          key: ds[0].date,
          endKey: ds[ds.length - 1].date,
          days: ds.length,
          hasRecord: recorded.length > 0,
          open,
          close,
          high: Math.max(...values),
          low: Math.min(...values),
          up: close >= open
        };
      });
    }

    const maxVal = Math.max(1, ...base.map((c) => c.high));
    const innerW = o.width - o.padLeft - o.padRight;
    const innerH = o.height - o.padTop - o.padBottom;
    const slot = base.length ? innerW / base.length : innerW;
    const bodyW = slot * (1 - o.gap);
    const yOf = (v) => o.padTop + innerH - innerH * v / maxVal;

    const candles = base.map((c, i) => {
      const x = o.padLeft + i * slot + (slot - bodyW) / 2;
      const top = Math.max(c.open, c.close);
      const bottom = Math.min(c.open, c.close);
      const bodyY = yOf(top);
      return {
        key: c.key, endKey: c.endKey, days: c.days,
        open: c.open, high: c.high, low: c.low, close: c.close, up: c.up,
        hasRecord: c.hasRecord,
        x, width: bodyW, wickX: x + bodyW / 2,
        yHigh: yOf(c.high), yLow: yOf(c.low),
        bodyY, bodyHeight: Math.max(1, yOf(bottom) - bodyY)
      };
    });

    return { width: o.width, height: o.height, bucketDays, plot: { x: o.padLeft, y: o.padTop, w: innerW, h: innerH }, maxVal, candles };
  }

  function contribHeatmap(daily, options) {
    const o = Object.assign({ cell: 11, gap: 2, startDate: null, endDate: null, intensityKey: 'intensity' }, options || {});
    const intensities = new Map();
    const values = new Map();
    // startDate/endDate, when given, fix the window (e.g. a rolling year) so the grid
    // spans the whole range even where there are no records; otherwise it hugs the data.
    let minDate = o.startDate ? String(o.startDate).slice(0, 10) : null;
    let maxDate = o.endDate ? String(o.endDate).slice(0, 10) : null;
    for (const d of (Array.isArray(daily) ? daily : [])) {
      const key = String(d.date).slice(0, 10);
      intensities.set(key, n(d[o.intensityKey]));
      values.set(key, { tokens: n(d.tokens), cost: n(d.cost) });
      if (!o.startDate && (!minDate || key < minDate)) minDate = key;
      if (!o.endDate && (!maxDate || key > maxDate)) maxDate = key;
    }
    if (!minDate || !maxDate) return { cells: [], width: 0, height: 0, weeks: 0, monthLabels: [] };

    // Sunday-started columns, GitHub/codex style.
    const start = addDaysUTC(minDate, -dayOfWeekSun(minDate));
    const startMs = Date.parse(`${start}T00:00:00Z`);
    const cells = [];
    const monthLabels = [];
    for (let key = start; key <= maxDate; key = addDaysUTC(key, 1)) {
      const days = Math.round((Date.parse(`${key}T00:00:00Z`) - startMs) / 86400000);
      const col = Math.floor(days / 7);
      const row = dayOfWeekSun(key);
      // Label the column that contains the 1st of a month — this puts the first
      // month flush at the left edge (the leading week always spans a month's 1st).
      if (key.slice(8, 10) === '01') monthLabels.push({ col, label: key.slice(0, 7) });
      const value = values.get(key) || { tokens: 0, cost: 0 };
      cells.push({ date: key, intensity: intensities.get(key) || 0, tokens: value.tokens, cost: value.cost, col, row, x: col * (o.cell + o.gap), y: row * (o.cell + o.gap), size: o.cell });
    }
    const weeks = cells.length ? cells[cells.length - 1].col + 1 : 0;
    return {
      cells, weeks, monthLabels, cell: o.cell, gap: o.gap,
      width: weeks ? weeks * (o.cell + o.gap) - o.gap : 0,
      height: 7 * (o.cell + o.gap) - o.gap
    };
  }

  function rollingYearHeatmap(daily, options) {
    const o = Object.assign({ endDate: localDayKey(), cell: 8, gap: 3 }, options || {});
    const endDate = String(o.endDate).slice(0, 10);
    const end = new Date(`${endDate}T00:00:00Z`);
    const startDate = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - 11, 1)).toISOString().slice(0, 10);
    return contribHeatmap(daily, { cell: o.cell, gap: o.gap, startDate, endDate });
  }

  const STAT_CARDS = [
    { key: 'totalTokens', kind: 'tokens' },
    { key: 'totalCost', kind: 'cost' },
    { key: 'activeDays', kind: 'days' },
    { key: 'currentStreak', kind: 'days' },
    { key: 'activeTimeMs', kind: 'duration' },
    { key: 'peakDayTokens', kind: 'tokens' },
    { key: 'favoriteModel', kind: 'model' },
    { key: 'messages', kind: 'count' }
  ];

  function statsCards(summary) {
    const s = summary && typeof summary === 'object' ? summary : {};
    return STAT_CARDS.map((c) => ({
      key: c.key,
      kind: c.kind,
      value: c.kind === 'model' ? String(s[c.key] || '') : n(s[c.key])
    }));
  }

  function sparklinePreview(points, options) {
    const o = Object.assign({ width: 120, height: 28, gap: 0.25, metric: 'tokens' }, options || {});
    const arr = Array.isArray(points) ? points : [];
    const valueOf = (p) => n(p && p[o.metric]);
    const maxVal = Math.max(1, ...arr.map(valueOf));
    const slot = arr.length ? o.width / arr.length : o.width;
    const barWidth = slot * (1 - o.gap);
    const bars = arr.map((p, i) => {
      const value = valueOf(p);
      const height = o.height * value / maxVal;
      return { value, x: i * slot + (slot - barWidth) / 2, width: barWidth, y: o.height - height, height, last: i === arr.length - 1 };
    });
    return { width: o.width, height: o.height, maxVal, bars };
  }

  function areaLineChart(daily, options) {
    const o = Object.assign(
      { width: 300, height: 120, padTop: 6, padRight: 6, padBottom: 8, padLeft: 6, metric: 'tokens', labelKey: 'date', curve: false },
      options || {}
    );
    const arr = (Array.isArray(daily) ? daily : []).map((d) => ({
      label: d && d[o.labelKey],
      value: n(d && d[o.metric])
    }));
    const maxVal = Math.max(1, ...arr.map((p) => p.value));
    const innerW = Math.max(0, o.width - o.padLeft - o.padRight);
    const innerH = Math.max(0, o.height - o.padTop - o.padBottom);
    const xOf = (i) => o.padLeft + (arr.length <= 1 ? innerW / 2 : innerW * i / (arr.length - 1));
    const yOf = (value) => o.padTop + innerH - innerH * value / maxVal;
    const points = arr.map((p, i) => ({
      label: p.label,
      value: p.value,
      x: xOf(i),
      y: yOf(p.value)
    }));
    const baseline = o.padTop + innerH;
    const linePath = o.curve ? smoothLinePath(points) : straightLinePath(points);
    const areaPath = points.length
      ? `${linePath} L${svgRound(points[points.length - 1].x)},${svgRound(baseline)} L${svgRound(points[0].x)},${svgRound(baseline)} Z`
      : '';
    return {
      width: o.width,
      height: o.height,
      plot: { x: o.padLeft, y: o.padTop, w: innerW, h: innerH },
      maxVal,
      points,
      linePath,
      areaPath
    };
  }

  function straightLinePath(points) {
    return points.length
      ? points.map((p, i) => `${i === 0 ? 'M' : 'L'}${svgRound(p.x)},${svgRound(p.y)}`).join(' ')
      : '';
  }

  function smoothLinePath(points) {
    if (!points.length) return '';
    if (points.length < 3) return straightLinePath(points);
    let path = `M${svgRound(points[0].x)},${svgRound(points[0].y)}`;
    for (let i = 0; i < points.length - 1; i++) {
      const p0 = points[Math.max(0, i - 1)];
      const p1 = points[i];
      const p2 = points[i + 1];
      const p3 = points[Math.min(points.length - 1, i + 2)];
      const c1x = p1.x + (p2.x - p0.x) / 6;
      const c1y = p1.y + (p2.y - p0.y) / 6;
      const c2x = p2.x - (p3.x - p1.x) / 6;
      const c2y = p2.y - (p3.y - p1.y) / 6;
      path += ` C${svgRound(c1x)},${svgRound(c1y)} ${svgRound(c2x)},${svgRound(c2y)} ${svgRound(p2.x)},${svgRound(p2.y)}`;
    }
    return path;
  }

  function selectPreviewSeries(preview, period) {
    const p = preview && typeof preview === 'object' ? preview : {};
    const daily = Array.isArray(p.daily) ? p.daily : [];
    const monthly = Array.isArray(p.monthly) ? p.monthly : [];
    if (period === 'allTime') return { points: monthly, metric: 'tokens', labelKey: 'month' };
    if (period === 'month') {
      const latest = daily.length ? String(daily[daily.length - 1].date).slice(0, 7) : '';
      return { points: daily.filter((d) => String(d.date).slice(0, 7) === latest), metric: 'tokens', labelKey: 'date' };
    }
    return { points: daily.slice(-7), metric: 'tokens', labelKey: 'date' }; // 'today' -> last 7 days
  }

  // History omits zero-usage days. Build the rolling preview from seven local
  // calendar dates so sparse history cannot shift today's value onto an older
  // row or make the empty days disappear from the chart.
  const TREND_WINDOW_DAYS = 7;
  function patchTodayBar(points, todayTotal, todayDate = localDayKey()) {
    if (!Array.isArray(points)) return [];
    const liveTotal = n(todayTotal);
    if (points.length === 0 && liveTotal === 0) return [];
    const date = String(todayDate || localDayKey()).slice(0, 10);
    const byDate = new Map();
    for (const point of points) {
      const key = String(point?.date || '').slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(key)) byDate.set(key, point);
    }
    const result = [];
    for (let offset = -(TREND_WINDOW_DAYS - 1); offset <= 0; offset += 1) {
      const key = addDaysUTC(date, offset);
      const point = byDate.get(key);
      result.push(point
        ? Object.assign({}, point, { tokens: key === date ? liveTotal : n(point.tokens) })
        : { date: key, tokens: key === date ? liveTotal : 0 });
    }
    return result;
  }

  // Session-detail groups for one trend point. A day key reads that day's
  // retained detail; a month key reads every covered day of that month, so the
  // long-range monthly curve (all-time and fixed-range views) can filter by
  // the same retained detail the daily windows use. Keys without a usable
  // shape have no detail at all.
  function entryTrendGroups(key, days) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(key)) {
      const sessions = days[key]?.sessions;
      return sessions && typeof sessions === 'object' ? [sessions] : [];
    }
    if (/^\d{4}-\d{2}$/.test(key)) {
      const groups = [];
      for (const [day, period] of Object.entries(days)) {
        if (!day.startsWith(`${key}-`)) continue;
        const sessions = period?.sessions;
        if (sessions && typeof sessions === 'object') groups.push(sessions);
      }
      return groups;
    }
    return [];
  }

  // Trend points filtered by launch entry, derived from the collector's
  // per-day session detail instead of the daily rows themselves: those carry
  // no session identity. A point the session detail covers splits by the
  // sessions' own attribution, and everything the detail does not attribute —
  // uncovered days, unattributed sessions, a point the detail undercounts —
  // rides in the unknown bucket so each entry split still adds up to the
  // untouched total curve (a detail that overcounts cannot be rebalanced
  // without inventing values, so the bucket floors at zero). A point without
  // session detail counts entirely as unknown, and a total that predates
  // attribution never moves because of it. Session detail is wire-normalized
  // upstream, so an entry there is a bounded value or absent, and absent is
  // the unknown bucket.
  function entryTrendPoints(points, daySessions, entry, { labelKey = 'date', metric = 'tokens' } = {}) {
    if (!Array.isArray(points)) return [];
    const selected = typeof entry === 'string' ? entry : '';
    if (!selected) return points;
    const days = daySessions && typeof daySessions === 'object' ? daySessions : {};
    return points.map((point) => {
      const groups = entryTrendGroups(String(point?.[labelKey] || ''), days);
      const value = { ...point };
      const pointValue = Math.max(0, n(point?.[metric]));
      if (groups.length === 0) {
        value[metric] = selected === 'unknown' ? pointValue : 0;
        return value;
      }
      let sum = 0;
      let recognized = 0;
      for (const sessions of groups) {
        for (const session of Object.values(sessions)) {
          const tokens = Math.max(0, n(session?.totalTokens));
          const attributed = typeof session?.sessionEntry === 'string' && session.sessionEntry
            ? session.sessionEntry : '';
          if (attributed) recognized += tokens;
          if (attributed === selected) sum += tokens;
        }
      }
      // Everything the retained detail does not attribute — uncovered days,
      // unattributed sessions, a point the detail undercounts — is what the
      // unknown bucket holds: the point's value minus the attributed sessions,
      // so the entry splits still add up to the untouched total curve. A
      // detail that overcounts cannot be rebalanced without inventing values,
      // so the bucket floors at zero.
      value[metric] = selected === 'unknown' ? Math.max(0, pointValue - recognized) : sum;
      return value;
    });
  }

  // The launch entries a trend curve can actually be split into: every entry
  // the retained detail attributes, plus unknown when any usage would land
  // there — unattributed sessions, a point with usage but no detail, or a
  // point the detail undercounts. Days the detail fully accounts for keep the
  // choices unchanged.
  function entryTrendChoices(points, daySessions, { labelKey = 'date', metric = 'tokens' } = {}) {
    const values = new Set();
    let unknown = false;
    const days = daySessions && typeof daySessions === 'object' ? daySessions : {};
    for (const point of Array.isArray(points) ? points : []) {
      const groups = entryTrendGroups(String(point?.[labelKey] || ''), days);
      const pointValue = Math.max(0, n(point?.[metric]));
      let allSessions = 0;
      for (const sessions of groups) {
        for (const session of Object.values(sessions)) {
          const tokens = Math.max(0, n(session?.totalTokens));
          allSessions += tokens;
          const attributed = typeof session?.sessionEntry === 'string' && session.sessionEntry
            ? session.sessionEntry : '';
          if (attributed) values.add(attributed);
          else unknown = true;
        }
      }
      if (pointValue - allSessions > 0) unknown = true;
    }
    const choices = [...values].sort();
    if (unknown) choices.push('unknown');
    return choices;
  }

  // Brand colours come from the vendor presentation table. One shared, mutable
  // object: the renderers apply the user's vendor-colour overrides onto it.
  const modelColors = vendorPresentation.vendorColors();
  const clientColors = { ...modelColors };

  function applyVendorColors(colors) {
    Object.assign(modelColors, colors);
    Object.assign(clientColors, colors);
    for (const [client, style] of Object.entries(vendorPresentation.CLIENT_PRESENTATION)) {
      clientColors[client] = style.color;
    }
  }
  applyVendorColors(modelColors);
  // Kept distinct from every named vendor colour in the table — sharing a hex with a real
  // vendor (as '#cc7c5e'/'#49a3b0' used to, colliding with claude/codex) makes an
  // unrelated unrecognized model look like it belongs to that vendor.
  const fallbackModelColors = ['#6ab4f0', '#5fbf8a', '#a57df0', '#d97bc4', '#f0d66a', '#f06a7b'];

  function modelVendorFor(model) {
    const name = String(model || '').toLowerCase();
    if (/^(cursor-)?auto$/.test(name)) return 'cursor';
    if (/(?:^\s*|[/])ernie(?:[-_.:\s][^/]*)?$/.test(name)) return 'ernie';
    if (/claude|anthropic|sonnet|opus|haiku/.test(name)) return 'claude';
    if (/gpt|openai|codex|^o[134](?:-|$)|o[134]-(mini|pro|preview)|chatgpt/.test(name)) return 'codex';
    if (/gemini|gemma|google/.test(name)) return 'gemini';
    if (/grok|xai/.test(name)) return 'xai';
    if (/deepseek/.test(name)) return 'deepseek';
    if (/nemotron|nvidia/.test(name)) return 'nvidia';
    if (/llama|meta|(?:^|[^a-z0-9])muse-(?:spark|wonder|glimmer|image|voice)(?:-|$)/.test(name)) return 'meta';
    if (/mistral|mixtral|codestral/.test(name)) return 'mistral';
    if (/qwen|qwq|qvq|qmodel/.test(name)) return 'qwen';
    // Kimi's coding-plan catalog also serves bare `k2`/`k3` ids with no `kimi`
    // prefix (`k3`, `k3-256k`), which the name alternatives cannot see. The
    // delimited-token alternative mirrors Tokscale's provider identity, and the
    // two `-agent` ids stay explicit because their suffix is alphanumeric.
    // Kept inside the same pattern — the widget copies these regexes verbatim
    // (tests/electron/widgetVendorParity.test.js), so a `||` second test would
    // drift the two resolvers apart.
    if (/kimi|moonshot|k2d6-agent|k3-agent|(?:^|[^a-z0-9])k[23](?:[^a-z0-9]|$)/.test(name)) return 'kimi';
    if (/chatglm|\bglm-|\bzai\b|z\.ai|zhipu/.test(name)) return 'zai';
    if (/cohere|command-r/.test(name)) return 'cohere';
    if (/mimo|xiaomi/.test(name)) return 'xiaomi';
    if (/minimax|\babab/.test(name)) return 'minimax';
    if (/doubao|\bseed(?:-|$)/.test(name)) return 'doubao';
    if (/stepfun|step-/.test(name)) return 'stepfun';
    if (/hy\d|hunyuan/.test(name)) return 'hunyuan';
    if (/^swe[-_]|devin|cognition/.test(name)) return 'devin';
    // Inkling (Thinking Machines Lab): bare ids like `inkling-2-small`, plus the
    // OpenRouter vendor prefix. `thinking[ -]?machines` cannot catch `-thinking`
    // model suffixes — it requires "machines" to follow.
    if (/inkling|thinking[ -]?machines/.test(name)) return 'thinkingmachines';
    if (/^big-pickle$/.test(name)) return 'opencode'; // OpenCode Zen stealth model — no vendor hint in the name
    return null;
  }

  function modelColor(model) {
    const vendor = modelVendorFor(model);
    if (vendor && modelColors[vendor]) return modelColors[vendor];
    const name = String(model || '').toLowerCase();
    let hash = 0;
    for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) | 0;
    return fallbackModelColors[Math.abs(hash) % fallbackModelColors.length];
  }

  function clampDaily(daily, range) {
    const arr = Array.isArray(daily) ? daily : [];
    const num = Number(range);
    return Number.isFinite(num) && num > 0 ? arr.slice(-num) : arr;
  }

  function isCalendarDayKey(key) {
    const time = Date.parse(`${key}T00:00:00Z`);
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === key;
  }

  // History can omit days with no records. Fill the selected calendar range
  // through today, marking the gaps so charts can distinguish them from zero.
  function dailyWindow(daily, options) {
    const o = Object.assign({ days: 0, todayKey: localDayKey() }, options || {});
    const rows = (Array.isArray(daily) ? daily : [])
      .map((row) => ({ row, key: String(row?.date || '').slice(0, 10) }))
      .filter(({ key }) => isCalendarDayKey(key))
      .sort((a, b) => a.key.localeCompare(b.key));
    if (!rows.length) return [];
    const today = isCalendarDayKey(o.todayKey) ? o.todayKey : localDayKey();
    // A device in a timezone ahead of ours can record a "today" later than ours;
    // anchor on the later date so those rows are not cut off.
    const end = rows[rows.length - 1].key > today ? rows[rows.length - 1].key : today;
    const count = Math.max(0, Math.floor(n(o.days)));
    const start = count > 0 ? addDaysUTC(end, -(count - 1)) : rows[0].key;
    const byDate = new Map(rows.map(({ row, key }) => [key, row]));
    const points = [];
    for (let key = start; key <= end; key = addDaysUTC(key, 1)) {
      const existing = byDate.get(key);
      if (existing) {
        points.push({ ...existing, date: key, hasRecord: true });
      } else {
        points.push({ date: key, tokens: 0, cost: 0, hasRecord: false });
      }
    }
    return points;
  }

  function svgRound(v) {
    return Math.round(v * 100) / 100;
  }

  function escapeXml(value) {
    return String(value).replace(/[<>&]/g, (c) => (c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&amp;'));
  }

  function sparklineSvg(model, options) {
    const o = Object.assign({ radius: 1, titles: null, showZeroMarkers: false }, options || {});
    const titles = Array.isArray(o.titles) ? o.titles : null;
    const bars = Array.isArray(model?.bars) ? model.bars : [];
    const titleOf = (index) => titles && titles[index] ? `<desc>${escapeXml(titles[index])}</desc>` : '';
    const zeroMarkers = o.showZeroMarkers
      ? bars.map((b, i) => {
        if (b.value !== 0) return '';
        const y = Math.max(0, model.height - 0.5);
        return `<line x1="${svgRound(b.x)}" y1="${svgRound(y)}" x2="${svgRound(b.x + b.width)}" y2="${svgRound(y)}" class="spark-zero-marker${b.last ? ' spark-zero-marker--last' : ''}">${titleOf(i)}</line>`;
      }).join('')
      : '';
    const rects = bars.map((b, i) => {
      const tip = o.showZeroMarkers && b.value === 0 ? '' : titleOf(i);
      return `<rect x="${svgRound(b.x)}" y="${svgRound(b.y)}" width="${svgRound(b.width)}" height="${svgRound(Math.max(0, b.height))}" rx="${o.radius}" class="spark-bar${b.last ? ' spark-bar--last' : ''}">${tip}</rect>`;
    }).join('');
    return `<svg class="sparkline" viewBox="0 0 ${model.width} ${model.height}" preserveAspectRatio="none" width="100%" height="${model.height}" aria-hidden="true">${zeroMarkers}${rects}</svg>`;
  }

  function areaLineSvg(model) {
    // Top-to-bottom blue fade (stop colours live in styles.css so they track the
    // theme). objectBoundingBox keeps the fade vertical regardless of the path bbox.
    const defs = model.areaPath
      ? '<defs><linearGradient id="area-line-grad" x1="0" y1="0" x2="0" y2="1">'
        + '<stop class="area-line-grad-top" offset="0"></stop>'
        + '<stop class="area-line-grad-bottom" offset="1"></stop>'
        + '</linearGradient></defs>'
      : '';
    const fill = model.areaPath ? `<path class="area-line-fill" d="${model.areaPath}"></path>` : '';
    const line = model.linePath ? `<path class="area-line-stroke" d="${model.linePath}"></path>` : '';
    return `<svg class="area-line" viewBox="0 0 ${model.width} ${model.height}" preserveAspectRatio="none" width="100%" height="100%" aria-hidden="true">${defs}${fill}${line}</svg>`;
  }

  function axisText(label, x, y) {
    return label ? `<text class="axis-label" x="${svgRound(x)}" y="${svgRound(y)}" text-anchor="middle">${escapeXml(label)}</text>` : '';
  }

  function yAxisSvg(p, maxVal, ticks, formatTick) {
    if (!(ticks > 0)) return '';
    let out = '';
    for (let i = 0; i <= ticks; i++) {
      const value = maxVal * i / ticks;
      const y = p.y + p.h - p.h * i / ticks;
      out += `<line class="grid-line" x1="${svgRound(p.x)}" y1="${svgRound(y)}" x2="${svgRound(p.x + p.w)}" y2="${svgRound(y)}"></line>`;
      out += `<text class="axis-label y-axis" x="${svgRound(p.x - 8)}" y="${svgRound(y + 3)}" text-anchor="end">${escapeXml(formatTick(value))}</text>`;
    }
    return out;
  }

  // Rect with only the top two corners rounded (codex-style bar caps).
  function topRoundedPath(x, y, w, h, r) {
    const rr = Math.max(0, Math.min(r, w / 2, h));
    return `M${svgRound(x)},${svgRound(y + h)} L${svgRound(x)},${svgRound(y + rr)} Q${svgRound(x)},${svgRound(y)} ${svgRound(x + rr)},${svgRound(y)} `
      + `L${svgRound(x + w - rr)},${svgRound(y)} Q${svgRound(x + w)},${svgRound(y)} ${svgRound(x + w)},${svgRound(y + rr)} L${svgRound(x + w)},${svgRound(y + h)} Z`;
  }

  function barsChartSvg(model, options) {
    const o = Object.assign({ colorFor: () => '#6ab4f0', titleOf: () => '', axisLabel: () => '', yTicks: 0, formatTick: (v) => String(v), radius: 3 }, options || {});
    const p = model.plot;
    const grid = yAxisSvg(p, model.maxTotal, o.yTicks, o.formatTick);
    const bars = model.bars || [];
    const slot = p.w / Math.max(1, bars.length);
    const parts = bars.map((bar, index) => {
      const segs = bar.segments || [];
      const top = segs.length - 1;
      const drawn = segs.map((s, i) => {
        const h = Math.max(0, s.height);
        if (i === top && h > 0) {
          return `<path d="${topRoundedPath(s.x, s.y, s.width, h, o.radius)}" fill="${o.colorFor(s.key)}" class="bar-seg"></path>`;
        }
        return `<rect x="${svgRound(s.x)}" y="${svgRound(s.y)}" width="${svgRound(s.width)}" height="${svgRound(h)}" fill="${o.colorFor(s.key)}" class="bar-seg"></rect>`;
      }).join('');
      const tip = o.titleOf(bar);
      const title = tip ? `<desc>${escapeXml(tip)}</desc>` : '';
      // Make narrow days hoverable across the entire slot, including the visual gap.
      const start = svgRound(p.x + index * slot);
      const end = svgRound(p.x + (index + 1) * slot);
      const hover = `<rect data-i="${bar.index}" x="${start}" y="${svgRound(p.y)}" width="${svgRound(end - start)}" height="${svgRound(p.h)}" class="bar-hover">${title}</rect>`;
      const label = axisText(o.axisLabel(bar, bar.index, model.bars), bar.x + bar.width / 2, model.height - 4);
      const stack = `<g class="bar-stack" data-motion-key="${encodeURIComponent(String(bar.label))}">${drawn}</g>`;
      return stack + hover + label;
    }).join('');
    const baseline = `<line class="axis-base" x1="${svgRound(p.x)}" y1="${svgRound(p.y + p.h)}" x2="${svgRound(p.x + p.w)}" y2="${svgRound(p.y + p.h)}"></line>`;
    return `<svg class="dash-chart" viewBox="0 0 ${model.width} ${model.height}" width="100%" height="100%">${grid}${baseline}${parts}</svg>`;
  }

  function candleChartSvg(model, options) {
    const o = Object.assign({ titleOf: () => '', axisLabel: () => '', yTicks: 0, formatTick: (v) => String(v) }, options || {});
    const p = model.plot;
    const grid = yAxisSvg(p, model.maxVal, o.yTicks, o.formatTick);
    const parts = (model.candles || []).map((c, i) => {
      const cls = c.up ? 'candle-up' : 'candle-down';
      const bodyHeight = Math.max(1, c.bodyHeight);
      const bodyMid = c.bodyY + bodyHeight / 2;
      // A bucket with no recorded usage keeps its slot on the axis and its hover
      // target, but draws no mark: a zero-height candle would read as real data.
      const wick = c.hasRecord === false ? '' : `<line class="candle-wick candle-wick-high ${cls}" x1="${svgRound(c.wickX)}" y1="${svgRound(bodyMid)}" x2="${svgRound(c.wickX)}" y2="${svgRound(c.yHigh)}"></line>`
        + `<line class="candle-wick candle-wick-low ${cls}" x1="${svgRound(c.wickX)}" y1="${svgRound(bodyMid)}" x2="${svgRound(c.wickX)}" y2="${svgRound(c.yLow)}"></line>`;
      const body = c.hasRecord === false ? '' : `<rect class="candle-body ${cls}" x="${svgRound(c.x)}" y="${svgRound(c.bodyY)}" width="${svgRound(c.width)}" height="${svgRound(bodyHeight)}" rx="1"></rect>`;
      const tip = o.titleOf(c);
      const title = tip ? `<desc>${escapeXml(tip)}</desc>` : '';
      const hover = `<rect data-i="${i}" x="${svgRound(c.x)}" y="${svgRound(p.y)}" width="${svgRound(c.width)}" height="${svgRound(p.h)}" class="bar-hover">${title}</rect>`;
      const label = axisText(o.axisLabel(c, i, model.candles), c.wickX, model.height - 4);
      const candle = `<g class="candle-stack" data-motion-key="${encodeURIComponent(String(c.key))}">${wick}${body}</g>`;
      return candle + hover + label;
    }).join('');
    return `<svg class="dash-chart" viewBox="0 0 ${model.width} ${model.height}" width="100%" height="100%">${grid}${parts}</svg>`;
  }

  function heatmapSvg(model, options) {
    const o = Object.assign({ titleOf: () => '', monthLabel: (m) => m.label, radius: 3, glowFilterId: '', spotlightId: '', spotlightRadius: 86, initialHidden: false }, options || {});
    const botPad = 16;
    const modelWidth = Math.max(0, Number(model.width) || 0);
    const modelHeight = Math.max(0, Number(model.height) || 0);
    // Keep model geometry flush with the SVG. Interactive effects must not
    // reserve layout space or change the source coordinates.
    const pitch = (model.cell || 11) + (model.gap || 2);
    const glowFilterId = String(o.glowFilterId || '');
    const spotlightId = String(o.spotlightId || '');
    const spotlightGradientId = spotlightId ? `${spotlightId}Gradient` : '';
    const spotlightMaskId = spotlightId ? `${spotlightId}Mask` : '';
    const radius = svgRound(Math.max(1, Number(o.spotlightRadius) || 86));
    const defsParts = [];
    if (glowFilterId) {
      defsParts.push(`<filter id="${escapeXml(glowFilterId)}" x="-80%" y="-80%" width="260%" height="260%" color-interpolation-filters="sRGB"><feDropShadow dx="0" dy="0" stdDeviation="2.1" flood-color="rgb(var(--chart-heat-2-rgb, 120, 190, 255))" flood-opacity="0.95"></feDropShadow><feDropShadow dx="0" dy="0" stdDeviation="4.2" flood-color="rgb(var(--chart-heat-2-rgb, 120, 190, 255))" flood-opacity="0.42"></feDropShadow></filter>`);
    }
    if (spotlightId) {
      defsParts.push(`<radialGradient id="${escapeXml(spotlightGradientId)}" gradientUnits="userSpaceOnUse" cx="-200" cy="-200" r="${radius}"><stop offset="0" stop-color="white" stop-opacity="1"></stop><stop offset="0.35" stop-color="white" stop-opacity="0.62"></stop><stop offset="0.75" stop-color="white" stop-opacity="0"></stop></radialGradient><mask id="${escapeXml(spotlightMaskId)}"><rect x="0" y="0" width="${svgRound(modelWidth)}" height="${svgRound(modelHeight)}" fill="url(#${escapeXml(spotlightGradientId)})"></rect></mask>`);
    }
    const defs = defsParts.length ? `<defs>${defsParts.join('')}</defs>` : '';
    const initialVisibility = o.initialHidden ? ' data-motion-hidden="true" opacity="0"' : '';
    const cellAttrs = (c) => `class="heat lvl-${c.intensity}" data-d="${escapeXml(c.date)}" data-t="${svgRound(c.tokens || 0)}" data-cost="${svgRound(c.cost || 0)}" x="${svgRound(c.x)}" y="${svgRound(c.y)}" width="${svgRound(c.size)}" height="${svgRound(c.size)}" rx="${svgRound(Math.max(0, Number(o.radius) || 0))}"${initialVisibility}`;
    const cells = (model.cells || []).map((c) =>
      `<rect ${cellAttrs(c)}>${o.titleOf(c) ? `<desc>${escapeXml(o.titleOf(c))}</desc>` : ''}</rect>`
    ).join('');
    const brightCells = spotlightId
      ? (model.cells || []).map((c) =>
        `<rect class="heat heat-bright lvl-${c.intensity}" x="${svgRound(c.x)}" y="${svgRound(c.y)}" width="${svgRound(c.size)}" height="${svgRound(c.size)}" rx="${svgRound(Math.max(0, Number(o.radius) || 0))}"></rect>`
      ).join('')
      : '';
    const brightLayer = spotlightId
      ? `<g class="heat-bright-layer" mask="url(#${escapeXml(spotlightMaskId)})" aria-hidden="true">${brightCells}</g>`
      : '';
    // Month labels sit BELOW the grid, left-anchored at the column where each month
    // starts — so the current month naturally lands on whichever column its 1st falls in
    // (no special-casing), and the first month sits flush at the left edge.
    const labelY = modelHeight + 12;
    const months = (model.monthLabels || []).map((m) =>
      `<text class="heat-month" x="${svgRound(m.col * pitch)}" y="${svgRound(labelY)}" text-anchor="start">${escapeXml(o.monthLabel(m))}</text>`
    ).join('');
    return `<svg class="dash-heatmap" viewBox="0 0 ${svgRound(modelWidth)} ${svgRound(modelHeight + botPad)}" width="${svgRound(modelWidth)}" height="${svgRound(modelHeight + botPad)}">${defs}<g class="heat-base-layer">${cells}</g>${brightLayer}${months}</svg>`;
  }

  function statsCardsHtml(cards, options) {
    const o = Object.assign({ label: (k) => k, format: (c) => String(c.value) }, options || {});
    return (Array.isArray(cards) ? cards : []).map((c) =>
      `<div class="dash-card" data-stat="${escapeXml(c.key)}"><span class="dash-card-v">${escapeXml(o.format(c))}</span><span class="dash-card-k">${escapeXml(o.label(c.key))}</span></div>`
    ).join('');
  }

  function statCardColumnWidths(contentWidths, options) {
    const widths = (Array.isArray(contentWidths) ? contentWidths : [])
      .map((width) => Math.max(0, n(width)));
    if (!widths.length) return [];
    const totalWidth = Math.max(0, n(options && options.totalWidth));
    if (totalWidth <= 0) return widths.map(() => 0);
    const equalWidth = totalWidth / widths.length;
    const minWidth = Math.max(0, n(options && options.minWidth) || equalWidth * 0.72);
    const safety = Math.max(0, n(options && options.safety));
    const required = widths.map((width) => width + safety);
    const columns = widths.map(() => equalWidth);

    for (let i = 0; i < required.length; i++) {
      if (required[i] > equalWidth) columns[i] = required[i];
    }

    let overflow = columns.reduce((sum, width) => sum + width, 0) - totalWidth;
    if (overflow > 0) {
      const capacities = required.map((width, index) =>
        Math.max(0, columns[index] - Math.max(width, minWidth))
      );
      const totalCapacity = capacities.reduce((sum, width) => sum + width, 0);
      if (totalCapacity > 0) {
        for (let i = 0; i < columns.length; i++) {
          columns[i] -= Math.min(capacities[i], overflow * (capacities[i] / totalCapacity));
        }
      }
    }

    const sum = columns.reduce((total, width) => total + width, 0);
    if (sum > totalWidth && sum > 0) {
      const scale = totalWidth / sum;
      for (let i = 0; i < columns.length; i++) columns[i] *= scale;
    }

    const rounded = columns.map((width) => Math.round(width * 10) / 10);
    const delta = Math.round((totalWidth - rounded.reduce((sumWidth, width) => sumWidth + width, 0)) * 10) / 10;
    rounded[rounded.length - 1] = Math.max(0, Math.round((rounded[rounded.length - 1] + delta) * 10) / 10);
    return rounded;
  }

  return {
    localDayKey, weekStartKey, dailyBarsChart, candleChart, computeHeatmapIntensities, contribHeatmap, rollingYearHeatmap, statsCards, sparklinePreview,
    areaLineChart, areaLineSvg,
    selectPreviewSeries, patchTodayBar, entryTrendPoints, entryTrendChoices, sparklineSvg,
    applyVendorColors, modelColors, clientColors, fallbackModelColors, modelVendorFor, modelColor, clampDaily, dailyWindow, foldClientMap,
    barsChartSvg, candleChartSvg, heatmapSvg, statsCardsHtml, statCardColumnWidths
  };
});
