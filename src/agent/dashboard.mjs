import { createElement as h, useState } from 'react';
import { Box, Text, render, useInput, useWindowSize } from 'ink';
import catalog from '../shared/clientCatalog.js';
import compactTokens from '../shared/compactTokens.js';
import currency from '../shared/currency.js';
import presentation from '../shared/vendorPresentation.js';
import metrics from '../shared/dashboardUsage.js';
import sessionLive from '../shared/sessionLive.js';
import usage from '../shared/usage.js';
import { agentTitle } from './brand.js';

const labels = ['Today', 'Month', 'Total'];
const mint = '#b7ead4';
const vendors = new Map(presentation.VENDOR_PRESENTATION.map(entry => [entry.id, entry]));
const number = new Intl.NumberFormat('en-US');
const { formatCompactTokens } = compactTokens;
const clock = () => new Date().toTimeString().slice(0, 8);
// Ink's colour detection does not honor NO_COLOR like Node's styleText.
const noColor = Boolean(process.env.NO_COLOR) && process.env.FORCE_COLOR === undefined;
const richColor = !noColor && (process.stdout.hasColors?.(256) ?? Number(process.env.FORCE_COLOR) >= 2);
const secondary = richColor ? { color: '#9dabbc' } : { dimColor: true };

// Never render terminal controls from device IDs or source names.
function printable(value) {
  return String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '');
}

function toolColor(id) {
  const vendor = vendors.get(id);
  // A full-colour icon becomes a single brand-coloured swatch. Monochrome
  // marks inherit terminal ink so they stay visible on either background.
  if (vendor?.widgetInk || vendor?.color === '#FFFFFF') return undefined;
  return vendor?.color || presentation.DEFAULT_VENDOR_COLOR;
}

function toolLabel(id) {
  return Object.hasOwn(catalog.CLIENT_LABELS, id) ? catalog.CLIENT_LABELS[id] : printable(id);
}

function toolRows(period) {
  const tools = [];
  let remaining = period.totalTokens;
  for (const [id, tokens] of Object.entries(period.clients || {})) {
    if (tokens <= 0 || id === usage.UNATTRIBUTED_USAGE_CLIENT) continue;
    const label = toolLabel(id);
    tools.push({ id, label, tokens, color: toolColor(id) });
    remaining -= tokens;
  }
  if (remaining > 0) tools.push({ label: 'Unclassified', tokens: remaining, color: presentation.DEFAULT_VENDOR_COLOR });
  return tools.sort((a, b) => b.tokens - a.tokens || a.label.localeCompare(b.label));
}

// Keep only the three most recent timestamped rows. Never retain titles,
// ids, prompts or paths, even if title sync is enabled.
function recentSessions(period) {
  const { sessions } = period;
  const latest = [];
  for (const key in sessions) {
    const session = sessions[key];
    const time = session?.lastUsedAt || session?.startedAt;
    if (!time || !session.client || !session.totalTokens) continue;
    if (latest.length === 3 && time <= latest[2].time) continue;
    latest.push({ key, time });
    latest.sort((a, b) => b.time.localeCompare(a.time));
    if (latest.length > 3) latest.pop();
  }
  return latest.map(({ key, time }) => {
    const session = sessionLive.sessionWithActivity(period, key);
    const model = sessionLive.sessionModelLabel(session);
    const effort = sessionLive.isSessionReasoningEffortClient(session.client)
      ? sessionLive.normalizeReasoningEffort(session.reasoningEffort) : null;
    const cache = sessionLive.cacheHitLabel(session);
    const context = sessionLive.sessionContextForRow(session);
    return {
      label: toolLabel(session.client), color: toolColor(session.client),
      model: model && model !== 'unknown' ? modelName(printable(model)) : '—',
      time, effort, tokens: session.totalTokens, cost: session.costUsd, unpriced: session.unpricedTokens,
      details: [
        sessionLive.messageLabel(session), cache && cache + ' cache', sessionLive.tokenRateLabel(session),
        context && context.percentLeft + '% ctx left'
      ].filter(Boolean)
    };
  });
}

function activity(record, key) {
  const day = record.periodWindows?.today?.key;
  const month = record.periodWindows?.month?.key;
  const range = key === 'today' && day ? { start: day, end: day }
    : key === 'month' && month ? { start: month + '-01', end: month + '-31' } : null;
  return metrics.summarizeHeroActivity([{ history: record.history, range, liveUsageDay: day }], key);
}


export function summarize(record) {
  return usage.PERIODS.map(key => {
    const period = record[key];
    if (!period) return null;
    const models = Object.entries(period.models || {})
      .filter(([name, tokens]) => tokens > 0 && name && name !== 'unknown')
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([name, tokens]) => ({
        label: modelName(printable(name)), tokens, color: toolColor(presentation.modelVendorFor(name))
      }));
    return {
      total: period.totalTokens, cost: period.costUsd, unpriced: period.unpricedTokens,
      components: metrics.computeTokenAnatomy(period), ...activity(record, key),
      sessions: recentSessions(period),
      tools: toolRows(period), models, day: key === 'today' ? record.periodWindows?.today?.key : undefined
    };
  });
}

// Only compare consecutive local scans of the same day. A first scan, a
// rollover or a correction isn't evidence of new usage from a particular tool.
export function usageEvent(previous, current) {
  if (!previous || !current?.day || previous.day !== current.day) return { message: 'Local usage updated' };
  const delta = current.total - previous.total;
  if (!delta) return null;
  if (delta < 0) return { message: 'Local totals revised' };
  const before = new Map(previous.tools.map(tool => [tool.id, tool.tokens]));
  const changes = current.tools.filter(tool => tool.tokens !== (before.get(tool.id) || 0));
  const tool = changes[0];
  const single = changes.length === 1 && tool.id && tool.tokens - (before.get(tool.id) || 0) === delta;
  return {
    icon: '↑', color: single ? tool.color : undefined,
    message: (single ? tool.label : 'Today') + '  +' + number.format(delta) + ' tokens'
  };
}

function text(value, props = {}) {
  return h(Text, { wrap: 'truncate-end', ...props, color: noColor ? undefined : props.color }, value);
}

// SF Mono draws this single-cell glyph with slightly rounded corners.
const swatch = color => text('■ ', { color });
const muted = value => text(value, secondary);
const row = (...children) => h(Box, { justifyContent: 'space-between', height: 1 }, ...children);

function estimate(period) {
  if (!Number.isFinite(period?.cost) || (period.unpriced > 0 && !period.cost)) return '—';
  return currency.formatCurrencyFromUsd(period.cost) + (period.unpriced > 0 ? ' + ?' : '');
}

const group = (...children) => h(Box, null, ...children);
const fixed = (...children) => h(Box, { flexShrink: 0 }, ...children);
const gap = () => h(Box, { height: 1 });
const percent = (tokens, total) => {
  const rounded = Math.round(tokens / total * 100);
  return rounded ? rounded + '%' : '<1%';
};

function strip(items, width, total) {
  // Keep boundaries visible when adjacent segments would use the same ink.
  const spacing = richColor && items.every((item, i) => !i || item.color !== items[i - 1].color) ? 0 : 1;
  const cells = width - spacing * (items.length - 1);
  let consumed = 0;
  let end = 0;
  const segments = items.map(({ tokens, color }, index) => {
    consumed += tokens;
    const next = Math.max(end + 1, Math.min(cells - (items.length - index - 1), Math.round(cells * consumed / total)));
    // Half blocks meet edge to edge. Repeating the legend swatch leaves
    // a notch at every cell boundary in SF Mono.
    const bar = text('▄'.repeat(next - end), { color, key: index });
    end = next;
    return bar;
  });
  return h(Box, { height: 1, gap: spacing }, ...segments);
}

function Mix({ period, width }) {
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
  const legend = items.map(({ label, tokens, color }, index) =>
    h(Box, { key: index, flexShrink: 1 },
      fixed(swatch(color)), text(label), fixed(muted(' ' + percent(tokens, total)))));
  return h(Box, { flexDirection: 'column' },
    strip(items, width, total),
    h(Box, { height: 1, gap: 2, justifyContent: 'space-between' }, ...legend));
}

function modelName(label) {
  // Keep custom aliases and versioned snapshots identifiable.
  const match = /^claude-(opus|sonnet|haiku)-(\d+)-(\d+)$/.exec(label);
  if (match) {
    const [, family, major, minor] = match;
    return 'Claude ' + family[0].toUpperCase() + family.slice(1) + ' ' + major + '.' + minor;
  }
  const gemini = /^gemini-(\d+(?:\.\d+)?)-(pro|flash)$/.exec(label);
  if (gemini) return 'Gemini ' + gemini[1] + (gemini[2] === 'pro' ? ' Pro' : ' Flash');
  return label.replace(/^gpt-(?=\d)/, 'GPT-');
}

function Models({ period, wide }) {
  return h(Box, { flexDirection: 'column' },
    row(muted('Top models'), muted('Tokens    Share')),
    ...period.models.slice(0, 2).map(({ label, tokens }, index) =>
      h(Box, { key: index, height: 1 },
        h(Box, { flexGrow: 1, paddingRight: 2 }, text(label, { wrap: 'truncate-middle' })),
        fixed(text(wide ? number.format(tokens) : formatCompactTokens(tokens)),
          muted(percent(tokens, period.total).padStart(9))))));
}

const componentStyles = [
  ['cacheMiss', 'Input', '#70baf5'], ['cacheRead', 'Cache read', mint],
  ['cacheWrite', 'Cache write', '#b394f4'], ['output', 'Output', '#f4a073'],
  ['unclassified', 'Unknown', '#929eac']
];

function Anatomy({ period, width }) {
  const parts = period.components;
  const items = componentStyles.filter(([key]) => parts[key] > 0)
    .map(([key, label, color]) => ({ label, color, tokens: parts[key], value: formatCompactTokens(parts[key]) }));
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
    for (const item of items) item.label = item.label.slice(0, 2);
  }
  const legend = items.map(({ label, value, color }) =>
    h(Box, { key: label }, fixed(swatch(color)), muted(label + ' '), fixed(text(value))));
  return h(Box, { flexDirection: 'column' },
    strip(items, width, period.total),
    row(h(Box, { gap: 2 }, ...legend),
      rate && length() + rateWidth <= width && fixed(muted('Cache hit '), text(rate))));
}

function duration(ms) {
  if (ms == null) return '—';
  const minutes = Math.round(ms / 60000);
  return (minutes >= 60 ? Math.floor(minutes / 60) + 'h ' : '') + minutes % 60 + 'm';
}

const heading = value => text(value, { bold: true });
const divider = width => text('─'.repeat(width), richColor ? { color: '#506074' } : { dimColor: true });

function Ranking({ title, items, total, width }) {
  return h(Box, { flexDirection: 'column', width },
    sectionTitle(title, width, 'Top 3'),
    ...items.slice(0, 3).map(({ label, color, tokens }, index) =>
      h(Box, { key: index, height: 1 },
        fixed(swatch(color)),
        h(Box, { flexGrow: 1, paddingRight: 1 }, text(label, { wrap: 'truncate-middle' })),
        fixed(text(formatCompactTokens(tokens)), muted(percent(tokens, total).padStart(6))))),
    !items.length && muted('—'));
}

function sectionTitle(title, width, suffix = '') {
  return row(suffix ? heading(title) : muted(title), divider(width - title.length - (suffix ? suffix.length + 4 : 2)), suffix && muted(suffix));
}

function Session({ session, width }) {
  const { label, color, model, time, tokens, effort, details } = session;
  const cost = estimate(session);
  let activity = sessionLive.compactSessionTime(time);
  for (const detail of details) {
    if (activity.length + detail.length + cost.length + 7 <= width) activity += ' · ' + detail;
  }
  return h(Box, { flexDirection: 'column' },
    row(group(fixed(swatch(color)), h(Box, { width: 14, paddingRight: 1 }, text(label)),
      muted([model, effort].filter(Boolean).join(' · '))),
      fixed(text('  ' + number.format(tokens)))),
    row(muted('  ' + activity), fixed(muted('  ' + cost))));
}

function Overview({ period, width, rows }) {
  const half = Math.floor((width - 4) / 2);
  const total = period.total;
  // After fixed content, the cursor and the session heading, prefer space
  // around the sections over squeezing in a third two-line session.
  const ranks = Math.min(3, Math.max(period.tools.length, period.models.length));
  const available = rows - 16 - ranks;
  const count = available >= 9 ? 3 : Math.min(2, Math.floor(available / 2));
  const sessions = period.sessions.slice(0, count);
  const space = available - sessions.length * 2;
  const separateSessions = space >= 3 + sessions.length - 1;
  return h(Box, { flexDirection: 'column' },
    muted('TOTAL TOKENS'),
    row(group(heading(number.format(total)), total >= 1000 && muted('  ≈ ' + formatCompactTokens(total))),
      group(text((period.messages == null ? '—' : number.format(period.messages)).padStart(12)),
        text(duration(period.activeTimeMs).padStart(14)))),
    row(muted(estimate(period)), muted('Messages   Active time')),
    h(Anatomy, { period, width }),
    (space >= 3 || !sessions.length) && gap(),
    h(Box, { justifyContent: 'space-between' },
      h(Ranking, { title: 'AI TOOLS', items: period.tools, total, width: half }),
      h(Ranking, { title: 'MODELS', items: period.models, total, width: half })),
    sessions.length > 0 && h(Box, { flexDirection: 'column' },
      space >= 1 && gap(),
      sectionTitle('SESSIONS', width, 'Latest'),
      h(Box, { flexDirection: 'column', gap: separateSessions ? 1 : 0 },
        ...sessions.map((session, index) => h(Session, { key: index, session, width })))),
    (space >= 2 || !sessions.length) && gap());
}

export function Dashboard({ state, columns, rows, tab = 0 }) {
  const width = Math.min(100, columns - 4);
  const period = state.usage?.[tab];
  const error = state.scanError || state.syncError;
  const status = error || (state.uploading ? 'Syncing' : state.synced ? 'Synced' : 'Scanning');
  const statusText = text((error ? '! ' : '● ') + status, { bold: Boolean(error), color: error ? '#f47788' : mint });
  if (columns < 38 || rows < 9) {
    return h(Box, { flexDirection: 'column' }, statusText,
      text(period ? labels[tab] + '  ' + formatCompactTokens(period.total) + ' tokens' : agentTitle()),
      muted('Resize to 38×9 · q Quit'));
  }
  const wide = width >= 58;
  const notice = state.latest && (wide && state.latest.length <= 16 ? `↑ v${state.latest} · tm update` : '↑ tm update');
  // Leave a spare line for the terminal cursor, including in split panes.
  const roomy = rows >= 17;
  const spaced = rows >= 14;
  const showPeriod = width >= 62 && rows >= 21;
  const expanded = showPeriod && period?.total > 0;
  const showTabs = width >= (error && state.synced ? 86 : 72);
  const hasModels = rows >= 11 && period?.models.length > 0;
  const empty = state.scanError ? 'Scan failed · check agent logs' : !state.usage ? 'Reading local usage…'
    : period ? 'No tool usage in this period' : 'Period unavailable';
  const cost = estimate(period);
  const exact = period ? number.format(period.total) : '—';
  const total = period && exact.length + cost.length + labels[tab].length + 11 > width
    ? formatCompactTokens(period.total) : exact;
  const recent = !hasModels || rows >= 12 ? 3 : 2;
  return h(Box, { flexDirection: 'column', paddingX: 2, width: width + 4 },
    row(group(text(agentTitle()), wide && muted('  AGENT')),
      showPeriod && h(Box, { gap: 3 },
        ...labels.map((label, i) => (i === tab || showTabs) && text(label, {
          key: label, ...(i === tab ? { bold: true, underline: true } : secondary)
        }))),
      group(statusText, wide && state.synced && (error
        ? muted('  Last sync ' + state.synced) : text(' ' + state.synced.slice(0, 5), { color: mint })))),
    roomy && gap(),
    expanded ? h(Overview, { period, width, rows }) : h(Box, { flexDirection: 'column' },
      row(group(!showPeriod && muted(labels[tab] + '  '), text(total + ' tokens', { bold: true })),
        muted(cost)),
      period?.tools.length ? h(Mix, { period, width }) : h(Box, { height: 2 }, muted(empty)),
      spaced && gap(),
      hasModels && h(Models, { period, wide }),
      spaced && hasModels && gap()),
    roomy && (expanded ? sectionTitle('RECENT ACTIVITY', width) : muted('Recent activity')),
    h(Box, { flexDirection: 'column', height: recent },
      ...state.events.slice(0, recent).map(({ time, message, color, icon }, i) =>
        h(Box, { height: 1, key: i },
          fixed(muted((wide ? time : time.slice(0, 5)) + '  '), text((icon || '·') + ' ', { color })),
          text(message, icon === '!' ? { color } : i > 0 ? secondary : {})))),
    roomy && gap(),
    row(h(Box, { flexGrow: 1, flexShrink: 1 }, muted(state.device + ' → ' + state.host)),
      fixed(notice && text(notice + '  ', { color: mint }),
        wide && (!notice || width >= 86) && muted('  ← → Period    '), muted(' q Quit'))));
}

function App({ state, quit }) {
  const size = useWindowSize();
  const [tab, setTab] = useState(0);
  useInput((input, key) => {
    if (input === 'q' || (key.ctrl && input === 'c')) return quit();
    if (key.leftArrow || key.rightArrow || /^[123]$/.test(input)) {
      setTab(i => key.leftArrow ? (i + 2) % 3 : key.rightArrow ? (i + 1) % 3 : Number(input) - 1);
    }
  });
  return h(Dashboard, { state, ...size, tab });
}

export function startDashboard({ deviceId, hubUrl, authenticated, quit }) {
  let state = {
    device: printable(deviceId),
    host: URL.parse(hubUrl)?.host || 'Invalid Hub URL',
    events: [{ time: clock(), message: 'Starting local scan' }]
  };
  const view = () => h(App, { state, quit });
  const screen = render(view(), { exitOnCtrlC: false, incrementalRendering: true });
  function update(patch, event) {
    state = { ...state, ...patch };
    if (event) {
      // A stream of identical successful uploads should not displace the
      // last actual change in usage.
      const repeated = state.events[0]?.message === event.message && event.icon !== '↑';
      state.events = [{ time: clock(), ...event }, ...state.events.slice(repeated ? 1 : 0, repeated ? 3 : 2)];
    }
    screen.rerender(view());
  }
  const warning = message => ({ message, icon: '!', color: '#f1d973' });
  if (!authenticated) update({}, warning('No shared secret · sending without authentication'));
  return {
    record(record, meta) {
      if (meta.source !== 'usage') return;
      const next = summarize(record);
      update({ usage: next, scanError: null }, usageEvent(state.usage?.[0], next[0]));
    },
    updateAvailable(latest) { update({ latest }); },
    uploading() { update({ uploading: true }); },
    synced() { update({ uploading: false, synced: clock(), syncError: null }, { message: 'Synced to Hub', icon: '✓', color: mint }); },
    error(error, reason) {
      if (reason === 'sink') {
        const code = /^Hub responded (\d{3}):/.exec(error.message)?.[1];
        const detail = ['401', '403'].includes(code) ? 'Check secret' : 'Check Hub';
        update({ uploading: false, syncError: 'Sync failed' }, warning((code ? 'HTTP ' + code : 'Sync failed') + ' · ' + detail));
      } else if (reason === 'usage') {
        update({ scanError: 'Scan failed' }, warning('Scan failed · use agent run for details'));
      } else {
        update({}, warning('Runtime warning · use agent run for details'));
      }
    },
    warn(message) { update({}, warning(printable(message))); },
    close() { screen.clear(); screen.unmount(); }
  };
}
