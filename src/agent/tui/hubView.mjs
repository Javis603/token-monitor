import { createElement as h } from 'react';
import { Box } from 'ink';
import {
  Panel, danger, faint, fixed, gap, group, heading, meter, mint, muted, pair, percent, richColor, row, secondary, swatch, text
} from './kit.mjs';
import { Events, Footer, Header, Mix, Trend, estimate, formatCompactTokens, labels, number } from './parts.mjs';

const marks = { live: ['●', { color: mint }], idle: ['◐', secondary], offline: ['○', faint] };

// The heaviest user of the selected period leads. Selection follows the
// device, not the row, so a sync cannot move the cursor to another machine.
export function orderDevices(devices, tab) {
  return [...devices].sort((a, b) =>
    b.periods[tab].total - a.periods[tab].total || b.time - a.time || a.id.localeCompare(b.id));
}

export function selectedDeviceId(devices, tab, current) {
  if (devices.some(device => device.id === current)) return current;
  return orderDevices(devices, tab)[0]?.id;
}

function ago(time, now, short) {
  if (!Number.isFinite(time)) return '—';
  const minutes = Math.floor((now - time) / 60000);
  if (minutes < 1) return short ? 'now' : 'just now';
  const value = minutes < 60 ? minutes + 'm' : minutes < 1440 ? Math.floor(minutes / 60) + 'h' : Math.floor(minutes / 1440) + 'd';
  return short ? value : value + ' ago';
}

function Fleet({ period, devices, width, full }) {
  const inner = width - 4;
  const exact = number.format(period.total);
  const cost = estimate(period);
  const counts = Object.keys(marks).map(status => [status, devices.filter(device => device.status === status).length])
    .filter(([, count]) => count > 0);
  const named = exact.length + cost.length + counts.reduce((sum, [status, count]) =>
    sum + status.length + String(count).length + 6, String(devices.length).length + 22) <= inner;
  return h(Box, { flexDirection: 'column' },
    row(group(heading(exact), muted(' tokens'), inner >= 44 && muted('  ·  '), inner >= 44 && text(cost)),
      h(Box, { gap: named ? 3 : 2, flexShrink: 0 },
        named && fixed(text(String(devices.length)), muted(devices.length === 1 ? ' device' : ' devices')),
        ...counts.map(([status, count]) => fixed(text(marks[status][0] + ' ', marks[status][1]),
          text(String(count)), named && muted(' ' + status))))),
    full && h(Mix, { period, width: inner }));
}

function Devices({ devices, tab, total, width, count, index, local, url, authenticated, now }) {
  const inner = width - 4;
  if (!devices.length) {
    return h(Panel, { title: 'Devices', width },
      text('Waiting for the first Agent…'),
      count > 1 && muted('Point an Agent at ' + url + (authenticated ? ' with the shared secret' : '')));
  }
  // Keep the selection in view without remembering a scroll position.
  const start = Math.max(0, Math.min(devices.length - count, index - Math.floor(count / 2)));
  const tag = inner >= 70 ? ' · this device' : ' · local';
  const name = Math.min(30, Math.max(...devices.map(device => device.id.length + (device.id === local ? tag.length : 0)))) + 2;
  const system = inner >= 70 ? Math.min(14, Math.max(6, ...devices.map(device => device.system.length))) + 2 : 0;
  const cost = inner >= 92 ? 11 : 0;
  const last = inner >= 56 ? 10 : 5;
  const bar = Math.min(24, inner - 4 - name - system - 8 - 7 - cost - last);
  const head = (value, size) => fixed(muted(value.padStart(size)));
  return h(Panel, {
    title: 'Devices', width,
    hint: devices.length > count ? (start + 1) + '–' + (start + count) + ' of ' + devices.length : undefined
  },
    h(Box, { height: 1 },
      h(Box, { flexGrow: 1 }, muted('    Device')), system > 0 && fixed(h(Box, { width: system }, muted('System'))),
      head('Tokens', 8), bar >= 6 && fixed(h(Box, { width: bar + 7 }, muted('  Share'))),
      cost > 0 && head('Cost', cost), head(last > 5 ? 'Last sync' : 'Sync', last)),
    ...devices.slice(start, start + count).map((device, i) => {
      const period = device.periods[tab];
      const active = start + i === index;
      const [mark, tone] = marks[device.status];
      return h(Box, { key: device.id, height: 1, backgroundColor: active && richColor ? '#183943' : undefined },
        fixed(text(active ? '❯ ' : '  ', { color: mint, bold: true }), text(mark + ' ', tone)),
        h(Box, { flexGrow: 1, flexShrink: 1, paddingRight: 1 },
          text(device.id, { wrap: 'truncate-middle', bold: active, color: active ? mint : undefined }),
          device.id === local && fixed(muted(tag))),
        system > 0 && fixed(h(Box, { width: system }, muted(device.system))),
        fixed(period.total ? text(formatCompactTokens(period.total).padStart(8), { bold: active, color: active ? mint : undefined }) : muted('—'.padStart(8))),
        bar >= 6 && fixed(text('  '), period.total && total
          ? group(meter(period.total / total, bar, period.tools[0]?.color), muted(percent(period.total, total).padStart(5)))
          : h(Box, { width: bar + 5 })),
        cost > 0 && fixed(muted((period.total ? estimate(period) : '').padStart(cost))),
        fixed(muted(ago(device.time, now, last === 5).padStart(last))));
    }));
}

function Detail({ device, tab, width, now }) {
  const period = device.periods[tab];
  const compact = width < 40;
  const hint = compact ? device.status : device.status + ' · ' + ago(device.time, now);
  return h(Panel, { title: device.id, hint, width },
    muted([device.system, ...device.detail].join(' · ')),
    period.total
      ? h(Box, { height: 1, gap: 2 }, ...period.tools.slice(0, compact ? 1 : width >= 48 ? 3 : 2).map(({ label, color, tokens }, index) =>
        h(Box, { key: index, flexShrink: 1 }, fixed(swatch(color)), text(label),
          fixed(muted(' ' + percent(tokens, period.total))))))
      : muted('No usage in this period'),
    row(group(!compact && period.models[0] && fixed(muted('Top model ')),
      text(period.models[0]?.label || '', { wrap: 'truncate-middle' })),
      period.total > 0 && fixed(muted(compact ? '  ' : '  Cost '), text(estimate(period)))));
}

// The device table is the page. The fleet summary and the selected
// device's detail shrink or drop before it loses rows.
function plan(rows, period, count, trend) {
  const want = count || 2;
  const gap = rows >= 18;
  // The header, the footer and a spare line for the terminal cursor.
  let left = rows - 3 - gap;
  const full = period.total > 0 && left >= 8 + Math.min(want, 4);
  left -= full ? 5 : 3;
  const detail = count > 0 && left >= 8 + Math.min(want, 4);
  if (detail) left -= 5;
  const visible = Math.max(1, Math.min(want, left - (count ? 3 : 2)));
  left -= visible + (count ? 3 : 2);
  return { gap, full, detail, visible, chart: count && trend && left >= 5 ? Math.min(9, left - 2) : 0 };
}

export function HubDashboard({ state, columns, rows, tab = 0, selected, views, now = Date.now() }) {
  const { periods, address, authenticated, events, agent } = state;
  const period = periods[tab];
  const devices = orderDevices(state.devices, tab);
  const index = Math.max(0, devices.findIndex(device => device.id === selected));
  if (columns < 38 || rows < 10) {
    return h(Box, { flexDirection: 'column' },
      heading('Hub · ' + devices.length + ' devices'), muted('Resize to 38×10 · q Quit'));
  }
  const panels = columns >= 60 && rows >= 15;
  const width = Math.min(120, columns - (panels ? 2 : 4));
  const wide = width >= 58;
  const status = { label: '● Listening ' + address, short: '● ' + address, color: mint };
  const local = agent && (agent.error
    ? text('! This device · ' + agent.error, { color: danger })
    : group(width >= 80 && muted('This device '), text(agent.uploading ? '● syncing' : agent.synced ? '● synced ' + agent.synced.slice(0, 5) : '● scanning', { color: mint })));
  const layout = panels && plan(rows, period, devices.length, state.trend);
  const footer = h(Footer, {
    panels, chart: layout?.chart > 0,
    width: panels ? width - 4 : width, latest: state.latest,
    left: local || muted(authenticated ? 'Secret required' : 'Local only'),
    devices: devices.length > 1, target: views && 'this device'
  });
  if (panels) {
    return h(Box, { flexDirection: 'column', paddingX: 1, width: width + 2 },
      h(Box, { flexDirection: 'column', paddingX: 2 }, h(Header, { width: width - 4, role: 'Hub', views, view: 0, tab, status })),
      layout.gap && gap(),
      h(Panel, { title: 'All devices', width, primary: true },
        h(Fleet, { period, devices, width, full: layout.full }),
        layout.chart > 0 && h(Trend, { trend: state.trend, tab, width, height: layout.chart })),
      h(Devices, {
        devices, tab, total: period.total, width, count: layout.visible, index, local: state.local,
        url: state.url, authenticated, now
      }),
      layout.detail && pair(width,
        half => h(Detail, { device: devices[index], tab, width: half, now }),
        half => h(Panel, { title: 'Activity', width: half }, h(Events, { events, count: 3, wide: half >= 44 }))),
      h(Box, { flexDirection: 'column', paddingX: 2 }, footer));
  }
  const count = Math.max(1, Math.min(devices.length, rows - (rows >= 12 ? 7 : 5)));
  const start = Math.max(0, Math.min(devices.length - count, index - Math.floor(count / 2)));
  return h(Box, { flexDirection: 'column', paddingX: 2, width: width + 4 },
    h(Header, { width, role: 'Hub', views, view: 0, status }),
    rows >= 12 && gap(),
    row(group(muted(labels[tab] + '  '), heading(formatCompactTokens(period.total) + ' tokens'), wide && muted('  ' + estimate(period))),
      fixed(muted('  ' + devices.filter(device => device.status === 'live').length + ' of ' + devices.length + ' live'))),
    !devices.length && muted('Waiting for the first Agent…'),
    ...devices.slice(start, start + count).map((device, i) => {
      const [mark, tone] = marks[device.status];
      const active = start + i === index;
      return h(Box, { key: device.id, height: 1, backgroundColor: active && richColor ? '#183943' : undefined },
        fixed(text(active ? '❯ ' : '  ', { color: mint, bold: true }), text(mark + ' ', tone)),
        h(Box, { flexGrow: 1, flexShrink: 1, paddingRight: 1 }, text(device.id, { wrap: 'truncate-middle', bold: active, color: active ? mint : undefined })),
        fixed(text(formatCompactTokens(device.periods[tab].total).padStart(7)), muted(ago(device.time, now, true).padStart(5))));
    }),
    rows >= 12 && gap(),
    footer);
}
