import { createElement as h, useEffect, useReducer } from 'react';
import { Box } from 'ink';
import sessionLive from '../../shared/sessionLive.js';
import { agentTitle } from '../brand.js';
import {
  Panel, danger, fixed, gap, group, heading, label, meter, mint, muted, pair, percent, row, secondary, swatch, text,
  warning
} from './kit.mjs';
import {
  Anatomy, Events, Footer, Header, Mix, Ranks, Trend, estimate, formatCompactTokens, labels, number
} from './parts.mjs';

function duration(ms) {
  const minutes = Math.round(ms / 60000);
  return (minutes >= 60 ? Math.floor(minutes / 60) + 'h ' : '') + minutes % 60 + 'm';
}

// The headline keeps each figure beside its label. Labels go first when
// the row is short, then the secondary figures.
function Usage({ period, width, empty }) {
  const inner = width - 4;
  if (!period?.total) {
    return row(muted(empty), period && muted(estimate(period)));
  }
  const exact = number.format(period.total);
  const facts = [['Cost', estimate(period), ''],
    period.messages != null && ['Messages', number.format(period.messages), ' msgs'],
    period.activeTimeMs != null && ['Active', duration(period.activeTimeMs), ' active']].filter(Boolean);
  const length = (list, named) => list.reduce((sum, [name, value, unit]) =>
    sum + value.length + (named ? name.length + 1 : unit.length), 3 * (list.length - 1));
  const room = inner - exact.length - 2;
  const named = length(facts, true) <= room;
  const shown = named || length(facts, false) <= room ? facts : facts.slice(0, 1);
  const compact = formatCompactTokens(period.total);
  return h(Box, { flexDirection: 'column' },
    row(group(heading(exact),
      period.total >= 1000 && length(shown, named) + compact.length + 4 <= room && muted('  ≈ ' + compact)),
      h(Box, { gap: named ? 3 : 0 }, ...shown.map(([name, value, unit], index) => fixed(
        muted(named ? name + ' ' : index ? ' · ' : ''), text(value), !named && muted(unit))))),
    h(Anatomy, { period, width: inner }));
}

// Allocate each metric across the visible rows. A missing value must not
// shift the timestamps or pull the next metric into a different column.
function Sessions({ sessions: rows, width, expanded }) {
  const now = Date.now();
  const [, redraw] = useReducer(value => value + 1, 0);
  const next = sessionLive.nextSessionStatusChangeAt(rows.map(row => row.context).filter(Boolean), now);
  useEffect(() => {
    if (!next) return;
    const timer = setTimeout(redraw, Math.min(2147483647, Math.max(1, next - Date.now())));
    return () => clearTimeout(timer);
  }, [next]);
  const sessions = rows.map(session => {
    const context = sessionLive.sessionContextForRow(session.context, now);
    return { ...session, details: [...session.details, context && context.percentLeft + '% ctx left'] };
  });
  const inner = width - 4;
  const tool = Math.min(14, Math.max(...sessions.map(session => session.label.length)) + 2);
  const tokens = Math.max(...sessions.map(session => number.format(session.tokens).length)) + 2;
  const costs = sessions.map(estimate);
  const cost = Math.max(...costs.map(value => value.length)) + 2;
  const names = sessions.map(session => [session.model, session.effort].filter(Boolean).join(' · '));
  const times = sessions.map(session => sessionLive.compactSessionTime(session.time));
  const nameWidth = Math.min(24, Math.max(...names.map(name => name.length)));
  const sizes = [];
  let room = inner - 2 - tool - nameWidth - 2 - tokens - cost;
  for (let i = 0; !expanded && i <= sessions[0].details.length; i++) {
    const required = Math.max(...sessions.map((session, j) => (i ? session.details[i - 1] || '' : times[j]).length));
    const size = required && required + (i ? 2 : 0);
    if (i && size > room) break;
    sizes.push(size);
    room -= size;
  }
  return h(Panel, { title: 'Sessions', hint: 'Latest', width },
    ...sessions.map((session, index) => {
      const identity = fixed(swatch(session.color), h(Box, { width: tool }, text(session.label)));
      if (expanded) {
        let activity = times[index];
        for (const detail of session.details) {
          if (detail && activity.length + detail.length + 3 <= inner - cost - 2) activity += ' · ' + detail;
        }
        return h(Box, { key: index, flexDirection: 'column' },
          h(Box, { height: 1 }, identity, label(names[index], secondary), fixed(heading(number.format(session.tokens)))),
          row(muted('  ' + activity), fixed(muted(costs[index]))));
      }
      const activity = sizes.map((size, i) => (i ? session.details[i - 1] || '' : times[index]).padStart(size)).join('');
      return h(Box, { key: index, height: 1 }, identity, label(names[index], secondary),
        fixed(muted(activity), text(number.format(session.tokens).padStart(tokens)), muted(costs[index].padStart(cost))));
    }));
}

function remaining(ms) {
  if (!(ms > 0)) return '';
  const minutes = Math.floor(ms / 60000);
  if (minutes >= 1440) return Math.floor(minutes / 1440) + 'd ' + Math.floor(minutes % 1440 / 60) + 'h';
  return (minutes >= 60 ? Math.floor(minutes / 60) + 'h ' : '') + minutes % 60 + 'm';
}

// What is left of each quota, tightest first when they cannot all show.
function Limits({ limits, width, count, now }) {
  const inner = width - 4;
  const tightest = new Set([...limits].sort((a, b) => a.left - b.left).slice(0, count));
  const shown = limits.filter(limit => tightest.has(limit));
  const name = Math.min(12, Math.max(...shown.map(limit => limit.label.length))) + 1;
  const kind = Math.min(10, Math.max(...shown.map(limit => limit.window.length))) + 1;
  const space = inner - 2 - name - kind;
  const bar = Math.min(24, space - 14);
  const resetWidth = space >= 12 ? 8 : space >= 8 ? 4 : 0;
  return h(Panel, {
    title: 'Limits', width,
    hint: limits.length > count ? (width >= 32 ? 'Left · ' : '') + '+' + (limits.length - count) + ' more' : 'Remaining'
  }, ...shown.map((limit, index) => {
    const tone = limit.left > 30 ? mint : limit.left > 10 ? warning : danger;
    const reset = remaining(limit.resetsAt - now);
    const repeated = index > 0 && shown[index - 1].label === limit.label;
    return h(Box, { key: index, height: 1 },
      fixed(repeated ? text('  ') : swatch(limit.color)),
      fixed(h(Box, { width: name }, text(repeated ? '' : limit.label))),
      h(Box, { width: kind, flexShrink: 1, paddingRight: 1 }, muted(limit.window)),
      bar >= 4 && meter(limit.left / 100, bar, tone),
      h(Box, { flexGrow: 1, justifyContent: 'flex-end' },
        fixed(text(Math.round(limit.left) + '%', { color: tone }),
          resetWidth > 0 && muted((resetWidth === 4 ? reset.split(' ')[0] : reset).padStart(resetWidth)))));
  }));
}

function Activity({ events, width, count }) {
  return h(Panel, { title: 'Activity', width }, h(Events, { events, count, wide: width >= 44 }));
}

// Reserve the headline and a compact ranking first. Grow the chart into
// available space without sacrificing the latest sessions or sync status.
function plan(rows, period, state) {
  let left = rows - 3 - (period?.total > 0 ? 5 : 3);
  function take(cost, wanted = true) {
    if (!wanted || left < cost) return false;
    left -= cost;
    return true;
  }
  const ranked = period?.total > 0 ? Math.max(period.tools.length, period.models.length) : 0;
  const sessions = period?.sessions.length || 0;
  const log = Math.min(3, state.events.length);
  const layout = { ranks: 0, sessions: 0, chart: 0, side: 0, lines: 0 };
  if (take(Math.min(3, ranked) + 2, ranked > 0)) layout.ranks = Math.min(3, ranked);
  layout.gap = take(1, !state.trend || rows >= 28);
  if (take(1, log > 0)) layout.lines = 1;
  if (take(5, state.trend != null)) layout.chart = 3;
  const initial = state.limits?.length && layout.chart && left < 7 ? 1 : 2;
  if (take(Math.min(initial, sessions) + 2, sessions > 0)) layout.sessions = Math.min(initial, sessions);
  if (take(4 - layout.lines, state.limits?.length > 0)) {
    layout.lines = 0;
    layout.side = 2;
  }
  if (layout.chart && take(1)) layout.chart++;
  if (layout.side && take(1)) layout.side++;
  while (layout.chart && layout.chart < 7 && take(1)) layout.chart++;
  while (layout.sessions && layout.sessions < sessions && take(1)) layout.sessions++;
  if (layout.lines && take(log + 1)) {
    layout.lines = 0;
    layout.log = log;
  }
  while (layout.lines && layout.lines < log && take(1)) layout.lines++;
  layout.expanded = layout.sessions > 0 && take(layout.sessions);
  while (layout.ranks && layout.ranks < Math.min(5, ranked) && take(1)) layout.ranks++;
  while (layout.side && layout.side < Math.min(5, state.limits.length) && take(1)) layout.side++;
  while (layout.chart && layout.chart < 10 && take(1)) layout.chart++;
  return layout;
}

function Panels({ state, period, tab, width, layout, empty, now }) {
  return h(Box, { flexDirection: 'column' },
    h(Panel, { title: 'Total tokens', width, primary: true },
      h(Usage, { period, width, empty }),
      layout.chart > 0 && h(Trend, { trend: state.trend, tab, width, height: layout.chart })),
    layout.ranks > 0 && pair(width,
      half => h(Ranks, { title: 'AI Tools', items: period.tools, total: period.total, width: half, count: layout.ranks }),
      half => h(Ranks, { title: 'Models', items: period.models, total: period.total, width: half, count: layout.ranks })),
    layout.sessions > 0 && h(Sessions, { sessions: period.sessions.slice(0, layout.sessions), width, expanded: layout.expanded }),
    layout.side > 0 && pair(width,
      half => h(Limits, { limits: state.limits, width: half, count: layout.side, now }),
      half => h(Activity, { events: state.events, width: half, count: Math.min(3, layout.side) })),
    layout.log > 0 && h(Activity, { events: state.events, width, count: layout.log }),
    layout.lines > 0 && h(Box, { paddingX: 2 }, h(Events, { events: state.events, count: layout.lines, wide: true })));
}

function Models({ period, wide }) {
  return h(Box, { flexDirection: 'column' },
    row(muted('Top models'), muted('Tokens    Share')),
    ...period.models.slice(0, 2).map(({ label: name, tokens }, index) =>
      h(Box, { key: index, height: 1 },
        h(Box, { flexGrow: 1, paddingRight: 2 }, text(name, { wrap: 'truncate-middle' })),
        fixed(text(wide ? number.format(tokens) : formatCompactTokens(tokens)),
          muted(percent(tokens, period.total).padStart(9))))));
}

export function Dashboard({ state, columns, rows, tab = 0, views, now = Date.now() }) {
  const period = state.usage?.[tab];
  const error = state.scanError || state.syncError;
  const working = state.uploading ? 'Syncing' : state.synced ? 'Synced' : 'Scanning';
  if (columns < 38 || rows < 9) {
    return h(Box, { flexDirection: 'column' },
      text((error ? '! ' + error : '● ' + working), { bold: Boolean(error), color: error ? danger : mint }),
      text(period ? labels[tab] + '  ' + formatCompactTokens(period.total) + ' tokens' : agentTitle()),
      muted('Resize to 38×9 · q Quit'));
  }
  const panels = columns >= 60 && rows >= 15;
  const width = Math.min(120, columns - (panels ? 2 : 4));
  const wide = width >= 58;
  const time = wide && state.synced ? ' ' + state.synced.slice(0, 5) : '';
  const status = error
    ? { label: '! ' + error + (time && ' · last' + time), bold: true, color: danger }
    : { label: '● ' + working + (state.uploading ? '' : time), color: mint };
  const empty = state.scanError ? 'Scan failed · check agent logs' : !state.usage ? 'Reading local usage…'
    : period ? 'No tool usage in this period' : 'Period unavailable';
  const layout = panels && plan(rows, period, state);
  const footer = h(Footer, {
    panels, chart: layout?.chart > 0,
    width: panels ? width - 4 : width, latest: state.latest,
    left: muted(state.device + ' → ' + state.host), target: views && 'hub'
  });
  if (panels) {
    return h(Box, { flexDirection: 'column', paddingX: 1, width: width + 2 },
      h(Box, { flexDirection: 'column', paddingX: 2 }, h(Header, { width: width - 4, role: 'Agent', views, view: 1, tab, status })),
      layout.gap && gap(),
      h(Panels, { state, period, tab, width, layout, empty, now }),
      h(Box, { flexDirection: 'column', paddingX: 2 }, footer));
  }
  // Leave a spare line for the terminal cursor, including in split panes.
  const roomy = rows >= 17;
  const spaced = rows >= 14;
  const hasModels = rows >= 11 && period?.models.length > 0;
  const cost = estimate(period);
  const exact = period ? number.format(period.total) : '—';
  const total = period && exact.length + cost.length + labels[tab].length + 11 > width
    ? formatCompactTokens(period.total) : exact;
  const recent = !hasModels || rows >= 12 ? 3 : 2;
  return h(Box, { flexDirection: 'column', paddingX: 2, width: width + 4 },
    h(Header, { width, role: wide ? 'Agent' : '', views, view: 1, status }),
    roomy && gap(),
    row(group(muted(labels[tab] + '  '), text(total + ' tokens', { bold: true })), muted(cost)),
    period?.tools.length ? h(Mix, { period, width }) : h(Box, { height: 2 }, muted(empty)),
    spaced && gap(),
    hasModels && h(Models, { period, wide }),
    spaced && hasModels && gap(),
    roomy && muted('Recent activity'),
    h(Events, { events: state.events, count: recent, wide }),
    roomy && gap(),
    footer);
}
