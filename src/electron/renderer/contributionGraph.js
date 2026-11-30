'use strict';

// Token totals on GitHub's contribution calendar. The squares are not GitHub
// contribution counts. Levels follow GitHub's documented ContributionLevel:
// zero is NONE, and the nonzero days are split into four quartile buckets
// (https://docs.github.com/en/graphql/reference/enums#contributionlevel).
(function exposeContributionGraph(root, factory) {
  const api = factory();
  if (root) root.TokenMonitorContributionGraph = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : null, function createContributionGraphApi() {
  const CELL = 10;
  const GAP = 3;
  const RADIUS = 2;
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const WEEKDAYS = [
    { long: 'Sunday', short: 'Sun', visible: false },
    { long: 'Monday', short: 'Mon', visible: true },
    { long: 'Tuesday', short: 'Tue', visible: false },
    { long: 'Wednesday', short: 'Wed', visible: true },
    { long: 'Thursday', short: 'Thu', visible: false },
    { long: 'Friday', short: 'Fri', visible: true },
    { long: 'Saturday', short: 'Sat', visible: false }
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

  // Same calendar day one year earlier. Feb 29 lands on Feb 28 in a non-leap year.
  function oneYearBefore(key) {
    const year = Number(key.slice(0, 4));
    const month = Number(key.slice(5, 7));
    const day = Number(key.slice(8, 10));
    const shifted = new Date(Date.UTC(year - 1, month - 1, day));
    if (shifted.getUTCMonth() !== month - 1) {
      return new Date(Date.UTC(year - 1, month, 0)).toISOString().slice(0, 10);
    }
    return shifted.toISOString().slice(0, 10);
  }

  function grouped(value) {
    return Math.round(value).toLocaleString('en-US');
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"]/g, (ch) => (
      ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : '&quot;'
    ));
  }

  function ordinal(day) {
    const teen = day % 100;
    if (teen >= 11 && teen <= 13) return `${day}th`;
    if (day % 10 === 1) return `${day}st`;
    if (day % 10 === 2) return `${day}nd`;
    if (day % 10 === 3) return `${day}rd`;
    return `${day}th`;
  }

  function longDate(key) {
    const month = MONTHS_LONG[Number(key.slice(5, 7)) - 1];
    return `${month} ${ordinal(Number(key.slice(8, 10)))}`;
  }

  // Thresholds are the counts at the 25%, 50%, and 75% ranks of the sorted
  // nonzero days. Comparing counts, not ranks, keeps a tied count on one level.
  function quartileThresholds(values) {
    const sorted = (Array.isArray(values) ? values : []).filter((value) => value > 0).sort((a, b) => a - b);
    const n = sorted.length;
    if (!n) return null;
    const at = (fraction) => sorted[Math.min(n - 1, Math.max(0, Math.ceil(n * fraction) - 1))];
    return { q1: at(0.25), q2: at(0.5), q3: at(0.75) };
  }

  function contributionLevel(tokens, thresholds) {
    const value = finiteTokens(tokens);
    if (value <= 0 || !thresholds) return 0;
    if (value <= thresholds.q1) return 1;
    if (value <= thresholds.q2) return 2;
    if (value <= thresholds.q3) return 3;
    return 4;
  }

  function contributionRange(endDate) {
    const candidate = String(endDate || '').slice(0, 10);
    const end = isDayKey(candidate) ? candidate : localDayKey();
    return { start: oneYearBefore(end), end };
  }

  function contributionTooltip(tokens, date) {
    const key = String(date || '').slice(0, 10);
    const when = isDayKey(key) ? longDate(key) : String(date || '');
    const count = Math.round(finiteTokens(tokens));
    if (count <= 0) return `No tokens on ${when}.`;
    return `${grouped(count)} ${count === 1 ? 'token' : 'tokens'} on ${when}.`;
  }

  function contributionSummary(activeDays, totalTokens) {
    const days = Math.max(0, Math.round(Number(activeDays) || 0));
    const tokens = Math.round(finiteTokens(totalTokens));
    const tokenLabel = tokens === 1 ? '1 token in the last year' : `${grouped(tokens)} tokens in the last year`;
    const dayLabel = days === 1 ? '1 active day' : `${grouped(days)} active days`;
    return `${tokenLabel} · ${dayLabel}`;
  }

  function contributionGrid(daily, options) {
    const endDate = options && options.endDate;
    const { start, end } = contributionRange(endDate);
    const totals = new Map();
    for (const row of Array.isArray(daily) ? daily : []) {
      const key = String(row?.date || '').slice(0, 10);
      if (!isDayKey(key) || key < start || key > end) continue;
      totals.set(key, (totals.get(key) || 0) + finiteTokens(row?.tokens));
    }
    const thresholds = quartileThresholds([...totals.values()]);
    const origin = addDaysUTC(start, -dayOfWeekSun(start));
    const cells = [];
    for (let key = start; key <= end; key = addDaysUTC(key, 1)) {
      const index = Math.round((Date.parse(`${key}T00:00:00Z`) - Date.parse(`${origin}T00:00:00Z`)) / 86400000);
      const tokens = totals.get(key) || 0;
      cells.push({
        date: key,
        tokens,
        level: contributionLevel(tokens, thresholds),
        col: Math.floor(index / 7),
        row: index % 7
      });
    }
    const weeks = cells.length ? cells[cells.length - 1].col + 1 : 0;
    const columns = Array.from({ length: weeks }, () => Array(7).fill(null));
    for (const cell of cells) columns[cell.col][cell.row] = cell;
    const monthRuns = [];
    for (let col = 0; col < weeks; col += 1) {
      const first = columns[col].find(Boolean);
      const month = first.date.slice(0, 7);
      const previous = monthRuns[monthRuns.length - 1];
      if (!previous || previous.month !== month) monthRuns.push({ month, span: 1 });
      else previous.span += 1;
    }
    // GitHub drops a month label when that month owns fewer than two week columns.
    const monthLabels = monthRuns
      .filter((run) => run.span >= 2)
      .map((run) => ({
        span: run.span,
        label: MONTHS[Number(run.month.slice(5, 7)) - 1],
        long: MONTHS_LONG[Number(run.month.slice(5, 7)) - 1]
      }));
    return {
      start,
      end,
      cells,
      columns,
      weeks,
      monthLabels,
      thresholds,
      cell: CELL,
      gap: GAP,
      radius: RADIUS,
      activeDays: cells.reduce((count, day) => count + (day.tokens > 0 ? 1 : 0), 0),
      totalTokens: cells.reduce((sum, day) => sum + day.tokens, 0)
    };
  }

  function dayCell(day) {
    if (!day) return '<td class="gh-day gh-day-pad"></td>';
    const tip = contributionTooltip(day.tokens, day.date);
    return `<td class="gh-day" role="gridcell" tabindex="0" aria-selected="false" aria-describedby="gh-legend-${day.level}" data-level="${day.level}" data-date="${day.date}" data-d="${day.date}" data-t="${Math.round(day.tokens)}" data-tip="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}"></td>`;
  }

  function contributionTableHtml(model) {
    const grid = model && Array.isArray(model.columns) ? model : contributionGrid([], model);
    const months = grid.monthLabels.map((mark) => (
      `<td class="gh-month" colspan="${mark.span}"><span class="gh-sr">${escapeHtml(mark.long)}</span><span aria-hidden="true">${escapeHtml(mark.label)}</span></td>`
    )).join('');
    const rows = WEEKDAYS.map((weekday, row) => {
      let last = -1;
      grid.columns.forEach((column, index) => {
        if (column[row]) last = index;
      });
      const cells = grid.columns.slice(0, last + 1).map((column) => dayCell(column[row])).join('');
      const hidden = weekday.visible ? '' : ' gh-dow-clip';
      return `<tr><th class="gh-dow" scope="row"><span class="gh-sr">${weekday.long}</span><span aria-hidden="true" class="gh-dow-text${hidden}">${weekday.short}</span></th>${cells}</tr>`;
    }).join('');
    const summary = contributionSummary(grid.activeDays, grid.totalTokens);
    return `<table class="gh-contrib-grid" role="grid" aria-readonly="true" aria-label="${escapeHtml(summary)}"><caption class="gh-sr">Token activity</caption><thead><tr><td class="gh-dow gh-corner"><span class="gh-sr">Day of Week</span></td>${months}</tr></thead><tbody>${rows}</tbody></table>`;
  }

  function contributionLegendHtml() {
    const names = ['No tokens.', 'Low tokens.', 'Medium-low tokens.', 'Medium-high tokens.', 'High tokens.'];
    const swatches = names.map((name, level) => (
      `<span class="gh-swatch" id="gh-legend-${level}" data-level="${level}"><span class="gh-sr">${name}</span></span>`
    )).join('');
    return `<span class="gh-legend-label">Less</span>${swatches}<span class="gh-legend-label">More</span>`;
  }

  function contributionGraph(daily, options) {
    const grid = contributionGrid(daily, options);
    return {
      ...grid,
      summary: contributionSummary(grid.activeDays, grid.totalTokens),
      tableHtml: contributionTableHtml(grid),
      legendHtml: contributionLegendHtml()
    };
  }

  return {
    CELL,
    GAP,
    RADIUS,
    quartileThresholds,
    contributionLevel,
    contributionRange,
    contributionTooltip,
    contributionSummary,
    contributionGrid,
    contributionTableHtml,
    contributionLegendHtml,
    contributionGraph
  };
});
