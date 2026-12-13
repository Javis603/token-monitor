import catalog from '../../shared/clientCatalog.js';
import presentation from '../../shared/vendorPresentation.js';
import metrics from '../../shared/dashboardUsage.js';
import sessionLive from '../../shared/sessionLive.js';
import usage from '../../shared/usage.js';
import balanceDisplay from '../../shared/limits/balanceDisplay.js';
import limitProviders from '../../shared/limits/providers.js';
import windowLabels from '../../shared/limits/windowLabels.js';

const vendors = new Map(presentation.VENDOR_PRESENTATION.map(entry => [entry.id, entry]));
const number = new Intl.NumberFormat('en-US');

// Never render terminal controls from device IDs or source names.
export function printable(value) {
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

function modelRows(period) {
  return Object.entries(period.models || {})
    .filter(([name, tokens]) => tokens > 0 && name && name !== 'unknown')
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, tokens]) => ({
      label: modelName(printable(name)), tokens, color: toolColor(presentation.modelVendorFor(name))
    }));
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
    const context = !sessionLive.isArchivedSession(session) && sessionLive.sessionContextRow(session);
    return {
      label: toolLabel(session.client), color: toolColor(session.client),
      model: model && model !== 'unknown' ? modelName(printable(model)) : '—',
      time, effort, tokens: session.totalTokens, cost: session.costUsd, unpriced: session.unpricedTokens,
      details: [sessionLive.messageLabel(session), cache && cache + ' cache', sessionLive.tokenRateLabel(session)],
      // Keep only the inputs needed to apply the desktop freshness rules between scans.
      context: context ? {
        client: session.client, lastUsedAt: session.lastUsedAt, native: session.native === true,
        turnEnded: session.turnEnded, liveActivity: sessionLive.normalizeLiveActivity(session.liveActivity),
        contextTokens: context.contextTokens, contextWindow: context.contextWindow
      } : undefined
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

export function summarize(record) {
  return usage.PERIODS.map(key => {
    const period = record[key];
    if (!period) return null;
    return {
      total: period.totalTokens, cost: period.costUsd, unpriced: period.unpricedTokens,
      components: metrics.computeTokenAnatomy(period), ...activity(record, key),
      sessions: recentSessions(period),
      tools: toolRows(period), models: modelRows(period),
      day: key === 'today' ? record.periodWindows?.today?.key : undefined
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

// Percentage quotas only. Balances and spend are money, which the desktop
// words per provider, and account names never reach the terminal.
export function limitRows(limits) {
  const rows = [];
  for (const provider of limits?.providers || []) {
    if (provider.status !== 'ok' && provider.status !== 'rateLimited') continue;
    for (const window of provider.windows) {
      if (!window.showMeter || window.remainingPercent == null) continue;
      if (balanceDisplay.isCreditsWindow(window) || window.metric === 'spend') continue;
      rows.push({
        label: limitProviders.LIMIT_PROVIDER_LABELS[provider.provider] || printable(provider.provider), color: toolColor(provider.provider),
        window: printable(windowLabels.limitWindowLabel(provider.provider, window, 'Quota')),
        left: Math.max(0, Math.min(100, window.remainingPercent)), resetsAt: Date.parse(window.resetsAt)
      });
    }
  }
  return rows;
}

// Keep a stable time scale when resizing the chart. History refreshes less
// often than usage, so include the live day and month in the last column.
export function trend(history, day, live) {
  if (!history?.daily?.length || !/^\d{4}-\d\d-\d\d$/.test(day)) return null;
  const daily = new Map(history.daily.map(entry => [entry.date, entry.tokens]));
  const monthly = new Map(history.monthly?.map(entry => [entry.month, entry.tokens]));
  const end = Date.parse(day);
  const [year, month] = day.split('-').map(Number);
  const days = Array.from({ length: 30 }, (_, i) =>
    daily.get(new Date(end - (29 - i) * 86400000).toISOString().slice(0, 10)) || 0);
  const months = Array.from({ length: 12 }, (_, i) =>
    monthly.get(new Date(Date.UTC(year, month - 12 + i)).toISOString().slice(0, 7)) || 0);
  days[29] = Math.max(days[29], live.today?.totalTokens || 0);
  months[11] = Math.max(months[11], live.month?.totalTokens || 0);
  return days.some(Boolean) || months.some(Boolean) ? { days, months, end } : null;
}

export function localDay(now = new Date()) {
  return now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
}

const systems = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' };

// A closed laptop is idle, not broken. Only a day of silence reads as offline.
function deviceStatus(device, now) {
  if (!device.stale) return 'live';
  return now - Date.parse(device.receivedAt || device.updatedAt) < 86400000 ? 'idle' : 'offline';
}

export function hubSnapshot(stats, now = Date.now()) {
  const devices = stats.devices.map(device => {
    const [platform, arch] = printable(device.platform || '').split('-');
    return {
      id: printable(device.deviceId), status: deviceStatus(device, now),
      system: printable(device.osName || '') || systems[platform] || platform || '—',
      detail: [printable(device.osVersion || ''), arch, device.agentVersion && 'v' + printable(device.agentVersion)].filter(Boolean),
      time: Date.parse(device.receivedAt || device.updatedAt),
      day: device.periodWindows?.today?.key,
      periods: usage.PERIODS.map(key => {
        const period = device.periods[key];
        if (!period || usage.isPeriodExpired(device, key, now)) return { total: 0, tools: [], models: [] };
        return {
          total: period.totalTokens, cost: period.costUsd, unpriced: period.unpricedTokens,
          tools: toolRows(period), models: modelRows(period)
        };
      })
    };
  });
  return {
    devices, periods: summarize(stats.periods),
    trend: trend(stats.historyPreview, localDay(new Date(now)), stats.periods)
  };
}

// Heartbeats that change nothing are not news. Report arrivals, returns,
// silences and same-day growth, at most one line per device and refresh.
export function hubEvents(previous, current) {
  const before = new Map(previous.map(device => [device.id, device]));
  const events = [];
  for (const device of current) {
    const old = before.get(device.id);
    if (!old) events.push({ icon: '+', message: device.id + ' joined' });
    else if (old.status !== 'live' && device.status === 'live') events.push({ icon: '●', message: device.id + ' is back' });
    else if (old.status === 'live' && device.status !== 'live') events.push({ icon: '○', dim: true, message: device.id + ' went quiet' });
    else if (device.day && device.day === old.day && device.periods[0].total > old.periods[0].total) {
      events.push({ icon: '↑', message: device.id + '  +' + number.format(device.periods[0].total - old.periods[0].total) + ' tokens' });
    }
  }
  return events;
}
