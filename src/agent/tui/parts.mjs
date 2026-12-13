import { createElement as h, useContext } from 'react';
import { Box } from 'ink';
import compactTokens from '../../shared/compactTokens.js';
import currency from '../../shared/currency.js';
import { agentTitle } from '../brand.js';
import {
  Appearance, Panel, columns, fixed, group, keys, label, mint, muted, percent, row, secondary, strip, swatch,
  tab as viewTab, text
} from './kit.mjs';

export const { formatCompactTokens } = compactTokens;
export const number = new Intl.NumberFormat('en-US');
export const labels = ['Today', 'Month', 'Total'];

export function estimate(period) {
  if (!Number.isFinite(period?.cost) || (period.unpriced > 0 && !period.cost)) return '—';
  const amount = period.cost >= 0.01 ? '$' + period.cost.toFixed(2) : currency.formatCurrencyFromUsd(period.cost);
  return amount + (period.unpriced > 0 ? ' + ?' : '');
}

// The brand, the role or the view switcher, the periods and one status.
// The status gives up its detail, then the periods their unselected names.
export function Header({ width, role, views, view, tab, status }) {
  const used = 15 + (views ? views.join('  ').length + 6 : role.length + 2);
  const name = status.label.length + used + 25 <= width || !status.short ? status.label : status.short;
  const all = width >= used + name.length + 25;
  const compact = used + name.length + (tab == null ? 2 : 9) > width;
  const brand = compact ? text('Σ', { bold: true }) : text(agentTitle());
  return row(
    group(brand, text('  '),
      ...(views ? views.map((item, i) => fixed(viewTab(compact && i ? 'Local' : item, i === view))) : [muted(role)])),
    tab != null && h(Box, { gap: 2 },
      ...labels.map((item, i) => (i === tab || all) && text(item, {
        key: item, ...(i === tab ? { bold: true, underline: all } : secondary)
      }))),
    text(name, { bold: status.bold, color: status.color }));
}

// Reserve room for quit and the view switcher even in a split terminal.
export function Footer({ width, left, latest, devices, target, panels, chart }) {
  const hints = [['q', 'quit']];
  let room = width - 6;
  const add = (key, action) => {
    const size = key.length + action.length + 4;
    if (room < size) return;
    hints.unshift([key, action]);
    room -= size;
  };
  let notice = '';
  if (latest) {
    const version = '↑ v' + latest + ' · tm update';
    notice = room >= version.length + 26 ? version : '↑ tm update';
    room -= notice.length + 3;
  }
  if (target) add('tab', room >= 31 ? target : 'view');
  if (devices) add('↑ ↓', 'device');
  if (room >= 26) add('← →', 'period');
  if (chart && room >= 36) add('c', 'chart');
  if (panels && room >= 37) add('b', 'frame');
  return row(room > 5 && h(Box, { flexGrow: 1, flexShrink: 1, paddingRight: 2 }, left),
    fixed(notice && text(notice + '   ', { color: mint }), ...keys(...hints)));
}

export function Mix({ period, width }) {
  // The legend and the strip always describe the same groups. Reserve a
  // smaller number of named tools when terminal columns are scarce.
  const { tools, total } = period;
  const items = tools.slice(0, 3);
  let rest = tools.slice(3).reduce((sum, tool) => sum + tool.tokens, 0);
  // Each legend entry needs its swatch, two spaces and a two-column gap.
  const fits = () => items.reduce((sum, tool) =>
    sum + tool.label.length + percent(tool.tokens, total).length + 5, rest ? 13 : 0) <= width + 2;
  while (items.length > 1 && !fits()) rest += items.pop().tokens;
  if (rest) items.push({ label: 'Other', tokens: rest, color: '#929eac' });
  const legend = items.map(({ label: name, tokens, color }, index) =>
    h(Box, { key: index, flexShrink: 1 },
      fixed(swatch(color)), text(name), fixed(muted(' ' + percent(tokens, total)))));
  return h(Box, { flexDirection: 'column' },
    strip(items, width, total),
    h(Box, { height: 1, gap: 2, justifyContent: 'space-between' }, ...legend));
}

const componentStyles = [
  ['cacheMiss', 'Input', '#70baf5'], ['cacheRead', 'Cache read', mint],
  ['cacheWrite', 'Cache write', '#b394f4'], ['output', 'Output', '#f4a073'],
  ['unclassified', 'Unknown', '#929eac']
];

export function Anatomy({ period, width }) {
  const parts = period.components;
  const items = componentStyles.filter(([key]) => parts[key] > 0)
    .map(([key, name, color]) => ({ label: name, color, tokens: parts[key], value: formatCompactTokens(parts[key]) }));
  if (!items.length) return null;
  const hit = parts.cacheHitRate;
  const rate = hit == null ? '' : (hit >= 0.9995 && hit < 1 ? '>99.9%' :
    (hit >= 0.995 && hit < 1 ? (hit * 100).toFixed(1) : Math.round(hit * 100)) + '%');
  const rateWidth = rate ? 'Cache hit '.length + rate.length : 0;
  const length = () => items.reduce((sum, item) => sum + item.label.length + item.value.length + 5, 0);
  if (length() + rateWidth > width) {
    const short = { 'Cache read': 'Read', 'Cache write': 'Write', Unknown: 'Other' };
    for (const item of items) item.label = short[item.label] || item.label;
  }
  if (length() > width) {
    for (const item of items) item.label = ({ Input: 'In', Output: 'Out' })[item.label] || item.label;
  }
  const legend = items.map(({ label: name, value, color }) =>
    h(Box, { key: name }, fixed(swatch(color)), muted(name + ' '), fixed(text(value))));
  return h(Box, { flexDirection: 'column' },
    strip(items, width, period.total),
    row(h(Box, { gap: length() > width ? 1 : 2 }, ...legend),
      rate && length() + rateWidth <= width && fixed(muted('Cache hit '), text(rate))));
}

// Align the figures in both rankings, keeping space for long model names.
export function Ranks({ title, items, total, width, count }) {
  const shown = items.slice(0, count).map(item => {
    const name = item.label;
    // Keep the family visible when the full model name would lose its middle.
    const label = name.length > width - 19 ? name.replace(/^Claude (?=Sonnet|Opus|Haiku)/, '') : name;
    return { ...item, label };
  });
  return h(Panel, { title, width, hint: shown.length ? 'Top ' + shown.length : undefined },
    ...shown.map(({ label: name, color, tokens }, index) =>
      h(Box, { key: index, height: 1 },
        fixed(swatch(color)), label(name),
        fixed(text(formatCompactTokens(tokens).padStart(7)), muted(percent(tokens, total).padStart(5))))),
    ...Array.from({ length: count - shown.length }, (_, index) =>
      h(Box, { key: 'empty-' + index, height: 1 }, !shown.length && !index && muted('—'))));
}

const dates = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const monthNames = new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' });

export function Trend({ trend, tab, width, height }) {
  const { outline } = useContext(Appearance);
  const months = tab === 2;
  const values = months ? trend.months : trend.days;
  const average = values.reduce((sum, value) => sum + value, 0) / values.length;
  const hint = 'Avg ' + formatCompactTokens(Math.round(average)) + (months ? '/mo' : '/day')
    + '    Peak ' + formatCompactTokens(Math.max(...values));
  const date = new Date(trend.end);
  const ticks = width >= 82 ? 5 : 3;
  const axis = Array.from({ length: ticks }, (_, i) => {
    const ago = Math.round((values.length - 1) * (1 - i / (ticks - 1)));
    if (!ago) return muted(months ? 'This month' : 'Today');
    return muted(months
      ? monthNames.format(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - ago, 1))
      : dates.format(trend.end - ago * 86400000));
  });
  const title = 'Last ' + values.length + (months ? ' months' : ' days');
  return h(Box, { flexDirection: 'column', marginTop: 1 },
    row(text(title, { bold: true, color: '#9dd8cb' }), muted(hint)),
    ...columns(values, height - 1, width - 4, outline), row(...axis));
}

export function Events({ events, count, wide }) {
  return h(Box, { flexDirection: 'column', height: count },
    ...events.slice(0, count).map(({ time, message, color, icon, dim }, i) =>
      h(Box, { height: 1, key: i },
        fixed(muted((wide ? time : time.slice(0, 5)) + '  '), text((icon || '·') + ' ', dim ? secondary : { color })),
        text(message, icon === '!' ? { color } : i > 0 || dim ? secondary : {}))));
}
