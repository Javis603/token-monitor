'use strict';

// Token totals, laid out like GitHub's contribution graph. The squares are not
// GitHub contribution counts; Home already stores one token total per day.
(function exposeContributionGraph(root, factory) {
  const api = factory();
  if (root) root.TokenMonitorContributionGraph = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : null, function createContributionGraphApi() {
  // Current week plus the 52 weeks before it: the column count GitHub shows.
  const WEEK_COLUMNS = 53;
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const WEEKDAY_LABELS = [
    { row: 1, label: 'Mon' },
    { row: 3, label: 'Wed' },
    { row: 5, label: 'Fri' }
  ];

  function finiteTokens(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  function localDayKey(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function isDayKey(key) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return false;
    const time = Date.parse(`${key}T00:00:00Z`);
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === key;
  }

  function addDaysUTC(key, delta) {
    return new Date(Date.parse(`${key}T00:00:00Z`) + delta * 86400000).toISOString().slice(0, 10);
  }

  function dayOfWeekSun(key) {
    return new Date(Date.parse(`${key}T00:00:00Z`)).getUTCDay();
  }

  function grouped(value) {
    return Math.round(value).toLocaleString('en-US');
  }

  function svgRound(value) {
    return Math.round(value * 100) / 100;
  }

  function escapeXml(value) {
    return String(value).replace(/[&<>"]/g, (ch) => (
      ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : '&quot;'
    ));
  }

  // Quartiles of the busiest day in the shown range. Zero is the empty level;
  // the busiest day is level 4. A day lands in the next level only once it is
  // strictly above that quartile, matching GitHub's calendar.
  function contributionLevel(tokens, maxTokens) {
    const value = finiteTokens(tokens);
    const max = finiteTokens(maxTokens);
    if (value <= 0 || max <= 0) return 0;
    const ratio = value / max;
    if (ratio > 0.75) return 4;
    if (ratio > 0.5) return 3;
    if (ratio > 0.25) return 2;
    return 1;
  }

  function contributionRange(endDate) {
    const candidate = String(endDate || '').slice(0, 10);
    const end = isDayKey(candidate) ? candidate : localDayKey();
    const start = addDaysUTC(end, -dayOfWeekSun(end) - (WEEK_COLUMNS - 1) * 7);
    return { start, end };
  }

  function longDate(key) {
    const month = MONTHS_LONG[Number(key.slice(5, 7)) - 1];
    return `${month} ${Number(key.slice(8, 10))}, ${key.slice(0, 4)}`;
  }

  function contributionTooltip(tokens, date) {
    const key = String(date || '').slice(0, 10);
    const when = isDayKey(key) ? longDate(key) : String(date || '');
    const count = Math.round(finiteTokens(tokens));
    if (count <= 0) return `No tokens on ${when}`;
    return `${grouped(count)} ${count === 1 ? 'token' : 'tokens'} on ${when}`;
  }

  function contributionSummary(activeDays, totalTokens) {
    const days = Math.max(0, Math.round(Number(activeDays) || 0));
    const tokens = Math.round(finiteTokens(totalTokens));
    const dayLabel = days === 1 ? '1 active day' : `${grouped(days)} active days`;
    const tokenLabel = tokens === 1 ? '1 token' : `${grouped(tokens)} tokens`;
    return `${dayLabel} · ${tokenLabel}`;
  }

  function monthLabelsFor(cells) {
    if (!cells.length) return [];
    const marks = [];
    if (cells[0].date.slice(8, 10) !== '01') marks.push({ col: 0, key: cells[0].date });
    for (const cell of cells) {
      if (cell.date.slice(8, 10) === '01') marks.push({ col: cell.col, key: cell.date });
    }
    const kept = [];
    for (const mark of marks) {
      const previous = kept[kept.length - 1];
      if (previous && mark.col - previous.col < 2) kept.pop();
      kept.push(mark);
    }
    return kept.map((mark) => ({ col: mark.col, label: MONTHS[Number(mark.key.slice(5, 7)) - 1] }));
  }

  function contributionGrid(daily, options) {
    const o = Object.assign({ cell: 10, gap: 3, radius: 2, endDate: null }, options || {});
    const cell = Math.max(1, Number(o.cell) || 10);
    const gap = Math.max(0, Number(o.gap) || 0);
    const radius = Math.max(0, Number(o.radius) || 0);
    const { start, end } = contributionRange(o.endDate);
    const totals = new Map();
    for (const row of Array.isArray(daily) ? daily : []) {
      const key = String(row?.date || '').slice(0, 10);
      if (!isDayKey(key) || key < start || key > end) continue;
      totals.set(key, (totals.get(key) || 0) + finiteTokens(row?.tokens));
    }
    let maxTokens = 0;
    for (const total of totals.values()) if (total > maxTokens) maxTokens = total;
    const cells = [];
    for (let key = start; key <= end; key = addDaysUTC(key, 1)) {
      const index = Math.round((Date.parse(`${key}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86400000);
      const tokens = totals.get(key) || 0;
      cells.push({
        date: key,
        tokens,
        level: contributionLevel(tokens, maxTokens),
        col: Math.floor(index / 7),
        row: index % 7
      });
    }
    const pitch = cell + gap;
    const monthBand = Math.round(cell * 1.35);
    const weeks = cells.length ? cells[cells.length - 1].col + 1 : 0;
    const width = weeks ? weeks * pitch - gap : 0;
    const height = monthBand + 7 * pitch - gap;
    return {
      start,
      end,
      cells,
      weeks,
      maxTokens,
      cell,
      gap,
      radius,
      pitch,
      monthBand,
      width,
      height,
      monthLabels: monthLabelsFor(cells),
      activeDays: cells.reduce((count, day) => count + (day.tokens > 0 ? 1 : 0), 0),
      totalTokens: cells.reduce((sum, day) => sum + day.tokens, 0)
    };
  }

  function contributionSvg(model) {
    const grid = model && Array.isArray(model.cells) ? model : contributionGrid([], model);
    const months = grid.monthLabels.map((mark) => (
      `<text class="gh-month" x="${svgRound(mark.col * grid.pitch)}" y="${svgRound(grid.monthBand - 2)}">${escapeXml(mark.label)}</text>`
    )).join('');
    const days = grid.cells.map((day) => {
      const tip = contributionTooltip(day.tokens, day.date);
      const x = day.col * grid.pitch;
      const y = grid.monthBand + day.row * grid.pitch;
      return `<rect class="gh-day" data-level="${day.level}" data-d="${day.date}" data-t="${svgRound(day.tokens)}" data-tip="${escapeXml(tip)}" x="${svgRound(x)}" y="${svgRound(y)}" width="${svgRound(grid.cell)}" height="${svgRound(grid.cell)}" rx="${svgRound(grid.radius)}"><desc>${escapeXml(tip)}</desc></rect>`;
    }).join('');
    const summary = contributionSummary(grid.activeDays, grid.totalTokens);
    return `<svg class="dash-heatmap gh-contrib-svg" viewBox="0 0 ${svgRound(grid.width)} ${svgRound(grid.height)}" width="${svgRound(grid.width)}" height="${svgRound(grid.height)}" role="img" aria-label="${escapeXml(summary)}">${months}${days}</svg>`;
  }

  // Day names stay outside the scroller. A narrow Home panel scrolls the weeks,
  // and the labels would otherwise slide off with the first columns.
  function contributionWeekdayHtml(model) {
    const grid = model && Array.isArray(model.cells) ? model : contributionGrid([], model);
    return WEEKDAY_LABELS.map((entry) => {
      const y = grid.monthBand + entry.row * grid.pitch + grid.cell / 2;
      return `<span class="gh-dow" style="top:${svgRound(y)}px">${entry.label}</span>`;
    }).join('');
  }

  function contributionLegendHtml() {
    const swatches = [0, 1, 2, 3, 4].map((level) => `<span class="gh-swatch" data-level="${level}"></span>`).join('');
    return `<span class="gh-legend-label">Less</span>${swatches}<span class="gh-legend-label">More</span>`;
  }

  function contributionGraph(daily, options) {
    const grid = contributionGrid(daily, options);
    return {
      ...grid,
      summary: contributionSummary(grid.activeDays, grid.totalTokens),
      svg: contributionSvg(grid),
      weekdayHtml: contributionWeekdayHtml(grid),
      legendHtml: contributionLegendHtml()
    };
  }

  return {
    WEEK_COLUMNS,
    contributionLevel,
    contributionRange,
    contributionTooltip,
    contributionSummary,
    contributionGrid,
    contributionSvg,
    contributionWeekdayHtml,
    contributionLegendHtml,
    contributionGraph
  };
});
