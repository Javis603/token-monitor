'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { stripVTControlCharacters } = require('node:util');
const { test, before } = require('node:test');
const { createElement } = require('react');
const { vendorColors } = require('../../src/shared/vendorPresentation');

let Dashboard, summarize, usageEvent, renderToString;
before(async () => {
  ({ Dashboard, summarize, usageEvent } = await import('../../src/agent/dashboard.mjs'));
  ({ renderToString } = await import('ink'));
});

test('the interactive dashboard uses a separate screen and restores the shell on close', () => {
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
    Object.assign(process.stdout, { isTTY: true, columns: 80, rows: 24 });
    Object.assign(process.stdin, { isTTY: true, setRawMode() {} });
    const { startDashboard } = await import('./src/agent/dashboard.mjs');
    process.stdout.write('before-dashboard');
    const ui = startDashboard({ deviceId: 'local', hubUrl: 'http://localhost', authenticated: true, quit() {} });
    ui.close();
    process.stdout.write('after-dashboard');
  `], {
    cwd: path.resolve(__dirname, '../..'), encoding: 'utf8', timeout: 10000,
    env: { ...process.env, CI: 'false', CONTINUOUS_INTEGRATION: 'false', TERM: 'xterm-256color' }
  });
  const enter = output.indexOf('\x1b[?1049h');
  const leave = output.indexOf('\x1b[?1049l');
  assert.ok(enter > output.indexOf('before-dashboard') && enter >= 0);
  assert.ok(leave > enter && leave < output.indexOf('after-dashboard'));
});

const record = {
  today: {
    totalTokens: 10000, costUsd: 3.5, unpricedTokens: 42, clients: { codex: 2500, claude: 7500 },
    models: { sonnet: 6500, mini: 300, gpt: 3200, unknown: 7000 }, sessions: { private: 'private-title' }
  },
  month: { totalTokens: 26000, costUsd: 0, unpricedTokens: 26000, clients: { codex: 26000 } },
  allTime: { totalTokens: 51000, costUsd: 38.1, clients: { gemini: 51000 } }
};

function frame(patch, { columns = 80, rows = 18, tab = 0 } = {}) {
  const state = { device: 'wsl', host: 'hub.local', events: [], ...patch };
  const screen = createElement(Dashboard, { state, columns, rows, tab });
  return stripVTControlCharacters(renderToString(screen, { columns }));
}

test('dashboard shows real period totals, known API subtotal and token shares in descending order', () => {
  const usage = summarize(record);
  assert.doesNotMatch(JSON.stringify(usage), /private/);
  const today = frame({ usage, synced: '12:00:00' });
  assert.match(today, /^ +Σ Token Monitor +Agent +Today +Month +Total/);
  assert.match(today, /Total tokens.*\n.*10,000.*\$3\.50 \+ \?/);
  assert.match(today, /AI Tools.*Models.*\n.*Claude.*75%.*sonnet.*6\.5K +65%.*\n.*Codex.*25%.*gpt.*3\.2K +32%/);
  assert.doesNotMatch(today, /unknown/);
  assert.match(today, /wsl → hub.local.*q quit/);
  assert.doesNotMatch(today, /API est/i);
  assert.match(today, /Claude.*75%[\s\S]*Codex.*25%/);
  assert.match(today, /● Synced\s+12:00$/m);
  const month = frame({ usage }, { tab: 1 });
  assert.match(month, /Month[\s\S]*26,000.*—/);
  assert.doesNotMatch(month, /\$0\.00|Claude/);
  assert.match(frame({ usage }, { tab: 2 }), /Total[\s\S]*51,000.*\$38.10[\s\S]*Gemini CLI/);
});

test('pending, zero usage and failed uploads remain distinct', () => {
  const loading = frame({});
  assert.match(loading, /Reading local usage/);
  assert.doesNotMatch(loading, /Synced|\$0.00/);
  const empty = summarize({ today: { totalTokens: 0, costUsd: 0 } });
  assert.match(frame({ usage: empty }), /No tool usage.*\$0\.0000/);
  const offline = frame({ usage: summarize(record), syncError: 'Sync failed', synced: '12:00:00' });
  assert.match(offline, /Sync failed[\s\S]*12:00[\s\S]*10,000/);
});

test('marks and bars follow vendor identity when rankings change, with terminal ink for monochrome marks', () => {
  const [day, month] = summarize(record);
  const colors = vendorColors();
  assert.deepEqual(day.tools.map(tool => tool.color), [colors.claude, colors.codex]);
  assert.equal(month.tools[0].color, colors.codex);
  const [more] = summarize({ today: { totalTokens: 10, clients: { gemini: 4, cursor: 3, opencode: 2, other: 1 } } });
  assert.deepEqual(more.tools.map(tool => tool.color), [colors.gemini, undefined, undefined, colors.default]);
});

test('home ordering, unclassified remainder and small API estimates match desktop display rules', () => {
  const usage = summarize({ today: { totalTokens: 3000, costUsd: 0.0042, clients: { codex: 1250, claude: 1250 } } });
  const screen = frame({ usage });
  assert.match(screen, /\$0\.0042/);
  assert.match(screen, /Claude.*42%[\s\S]*Codex.*42%[\s\S]*Unclassified.*17%/);
  assert.equal(usage[0].tools.reduce((sum, tool) => sum + tool.tokens, 0), 3000);
});

test('inline strip groups the long tail and fits short and narrow terminals', () => {
  const usage = summarize({ today: { ...record.today, totalTokens: 10,
    clients: { claude: 4, codex: 3, cursor: 2, 'new\n\x1b[2J': 1 } } });
  assert.doesNotMatch(usage[0].tools.at(-1).label, /\p{Cc}/u);
  const large = frame({ usage }, { rows: 14 });
  assert.match(large, /Claude 40%.*Codex 30%.*Cursor 20%.*Other 10%/);
  assert.equal(large.split('\n').find(line => line.includes('▄')).trim().length, 76);
  const small = frame({ usage }, { columns: 38, rows: 10 });
  assert.match(small, /Claude 40%.*Other 60%[\s\S]*q quit/);
  assert.doesNotMatch(small, /models|Cursor|Codex/);
  assert.ok(small.split('\n').length < 10);
  assert.match(frame({ usage }, { columns: 32, rows: 9 }), /Resize.*q Quit/);
});

test('only same-day growth is logged as a delta, with a vendor when attribution is clear', () => {
  function day(claude, codex, key = '2026-12-12') {
    return summarize({ today: { totalTokens: claude + codex, clients: { claude, codex } },
      periodWindows: { today: { key } } })[0];
  }
  const initial = day(300, 200);
  assert.doesNotMatch(usageEvent(null, initial).message, /\+/);
  assert.equal(usageEvent(initial, initial), null);
  assert.deepEqual(usageEvent(initial, day(300, 12680)), {
    icon: '↑', color: vendorColors().codex, message: 'Codex  +12,480 tokens'
  });
  assert.match(usageEvent(initial, day(320, 230)).message, /Today.*\+50/);
  assert.doesNotMatch(usageEvent(initial, day(400, 210, '2026-12-13')).message, /\+/);
  assert.doesNotMatch(usageEvent(initial, day(50, 0)).message, /\+/);
});

test('recent activity keeps the newest three lines and truncates long external model labels', () => {
  const events = ['Synced to Hub', 'Claude +100', 'Scan', 'expired'].map(message => ({ time: '10:00:00', message }));
  const usage = summarize({ today: { ...record.today, models: { ['model\n\x1b[31m' + 'a'.repeat(90)]: 9740, tiny: 260 } } });
  assert.doesNotMatch(usage[0].models[0].label, /\p{Cc}/u);
  const screen = frame({ usage, events });
  assert.match(screen, /model.*….*9\.7K +97%[\s\S]*tiny.*260 +3%[\s\S]*Activity[\s\S]*Synced to Hub[\s\S]*Claude \+100[\s\S]*Scan/);
  assert.doesNotMatch(screen, /expired/);
  assert.ok(screen.split('\n').length < 18);
});

test('tools, aligned model totals and activity share one screen, including in split panes', () => {
  const usage = summarize({ today: { ...record.today, models: { 'claude-sonnet-4-6': 6500, 'gpt-5.4': 3200 } } });
  const events = ['Uploaded', 'Changed', 'Started'].map(message => ({ time: '12:00:00', message }));
  for (const [columns, rows] of [[104, 20], [80, 18], [62, 17], [42, 14], [38, 12], [38, 11], [38, 9]]) {
    const screen = frame({ usage, events }, { columns, rows });
    const lines = screen.split('\n');
    assert.ok(lines.length < rows);
    assert.ok(lines.every(line => line.length <= columns));
    const panel = columns >= 60 && rows >= 15;
    assert.equal(lines.find(line => line.includes('▄')).replaceAll('│', '').trim().length, columns - (panel ? 6 : 4));
    assert.match(screen, /Claude.*75%[\s\S]*Uploaded[\s\S]*Changed[\s\S]*q quit/);
    if (rows >= 12) assert.match(screen, /Started/);
    if (rows < 11) continue;
    const first = lines.find(line => line.includes('Sonnet 4.6'));
    const second = lines.find(line => line.includes('GPT-5.4'));
    assert.match(first, /65%/);
    assert.match(second, /32%/);
    assert.equal(first.indexOf('65%'), second.indexOf('32%'));
  }
});

test('full overview shares dashboard metrics, ranks tools and models and limits recent session data', () => {
  const sessions = Object.fromEntries([1, 4, 3, 2].map(i => ['private-id-' + i, {
    client: 'claude', lastUsedAt: '2026-12-12T00:0' + i + ':00Z', totalTokens: i * 100,
    latestModel: 'model-' + i, title: 'private-title', projectPath: '/private/path'
  }]));
  const usage = summarize({
    periodWindows: { today: { key: '2026-12-12' }, month: { key: '2026-12' } },
    history: { daily: [{ date: '2026-12-12', messages: 178, activeTimeMs: 3900000 },
      { date: '2026-12-11', messages: 7, activeTimeMs: 60000 }], summary: { messages: 900 } },
    today: { ...record.today, sessions, cacheReadTokens: 7200, cacheWriteTokens: 400, outputTokens: 1000,
      models: { 'gpt-5.4': 5900, 'claude-sonnet-4-6': 3000, 'gemini-3-pro': 1000, tiny: 100 },
      clients: { claude: 5000, codex: 4000, gemini: 1000 } },
    month: record.month, allTime: record.allTime
  });
  assert.doesNotMatch(JSON.stringify(usage), /private|model-1/);
  assert.equal(usage[1].messages, 185);
  assert.equal(usage[2].messages, 900);
  assert.equal(usage[0].models[0].color, vendorColors().codex);
  const screen = frame({ usage }, { columns: 92, rows: 26 });
  assert.match(screen, /^ +Σ Token Monitor +Agent +Today +Month +Total +● Scanning/);
  assert.match(screen, /Total tokens.*\n.*10,000.*Cost \$3\.50 \+ \?.*Messages 178.*Active 1h 5m/);
  assert.match(screen, /■ Input 1.4K {2}■ Cache read 7.2K {2}■ Cache write 400 {2}■ Output 1K +Cache hit 80%/);
  assert.match(screen, /AI Tools.*Models.*\n.*■ Claude.*50%.*■ GPT-5.4.*59%/);
  assert.doesNotMatch(screen, /● (Claude|Codex|Gemini)/);
  assert.match(screen, /Sessions[\s\S]*model-4[\s\S]*model-3[\s\S]*model-2/);
  assert.match(screen, /╭─ AI Tools ─+ Top 3 ─╮ ╭─ Models ─+ Top 4 ─╮/);
  assert.match(screen, /╰─+╯ ╰─+╯\n +╭─ Sessions ─+ Latest ─╮/);
  for (const corner of '╭╮╰╯') assert.equal(screen.split(corner).length - 1, 4);
  for (let rows = 21; rows <= 32; rows++) {
    const columns = rows === 24 ? 80 : 66;
    const lines = frame({ usage }, { columns, rows }).split('\n');
    assert.ok(lines.length < rows);
    assert.ok(lines.every(line => line.length <= columns));
    assert.match(lines.at(-1), /q quit/);
  }
});

test('missing history stays unknown and incomplete components are never counted as input', () => {
  const usage = summarize({ today: { totalTokens: 500, capabilities: { tokenComponents: false } } });
  const screen = frame({ usage }, { rows: 24 });
  assert.match(screen, /Total tokens.*\n.*500.*Cost —/);
  assert.match(screen, /Unknown 500/);
  assert.doesNotMatch(screen, /Messages|Active|Cache hit|Sessions|Input 500/);
});

test('colour strips join distinct segments while monochrome preserves boundaries', () => {
  const usage = summarize({ today: { totalTokens: 100, cacheReadTokens: 80, outputTokens: 10 } });
  const screen = createElement(Dashboard, { state: { usage, events: [], device: 'test', host: 'local' }, columns: 80, rows: 24 });
  const bar = renderToString(screen, { columns: 80 }).split('\n').find(line => line.includes('▄'));
  const cells = stripVTControlCharacters(bar).replaceAll('│', '').trim();
  assert.equal(cells.length, 74);
  if (/\[38;(2|5);/.test(bar)) assert.equal(cells, '▄'.repeat(74));
  else assert.match(cells, /^▄+ ▄+ ▄+$/);
});

test('Hub keeps the initial selection across uploads and period changes until the device leaves', async () => {
  const { selectedDeviceId } = await import('../../src/agent/tui/hubView.mjs');
  const a = { id: 'a', periods: [{ total: 200 }, { total: 200 }] };
  const b = { id: 'b', periods: [{ total: 100 }, { total: 400 }] };
  let selected = selectedDeviceId([], 0);
  assert.equal(selected, undefined);
  selected = selectedDeviceId([b, a], 0, selected);
  assert.equal(selected, 'a');
  b.periods[0].total = 300;
  assert.equal(selectedDeviceId([b, a], 0, selected), 'a');
  assert.equal(selectedDeviceId([b, a], 1, selected), 'a');
  selected = selectedDeviceId([b], 0, selected);
  assert.equal(selected, 'b');
  assert.equal(selectedDeviceId([], 0, selected), undefined);
});

test('session context expires in both layouts without another usage scan', t => {
  const { RUNNING_WINDOW_MS } = require('../../src/shared/sessionLive');
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const session = { client: 'codex', totalTokens: 123, messageCount: 9, lastUsedAt: new Date(now).toISOString(),
    contextTokens: 39000, contextWindow: 100000, title: 'private title', sessionId: 'private id' };
  const usage = summarize({ today: { ...record.today, sessions: { secret: session } } });
  assert.doesNotMatch(JSON.stringify(usage), /private|secret/);
  t.mock.timers.tick(RUNNING_WINDOW_MS);
  for (const rows of [20, 32]) assert.match(frame({ usage }, { columns: 104, rows }), /61% ctx left/);
  t.mock.timers.tick(1);
  for (const rows of [20, 32]) {
    const output = frame({ usage }, { columns: 104, rows });
    assert.doesNotMatch(output, /ctx left/);
    assert.match(output, /9 calls/);
  }
});

test('same-day session times never gain a date on Month or Total, older rows use the desktop date', () => {
  const now = new Date();
  const earlier = new Date(now.getFullYear(), 0, 0, 9, 5);
  const session = { client: 'codex', latestModel: 'gpt-5.4', reasoningEffort: 'medium',
    totalTokens: 12345, messageCount: 221, costUsd: 12.1, cacheReadTokens: 9600,
    inputTokens: 400, outputTokens: 2345, timedDurationMs: 5000, timedOutputTokens: 155,
    lastUsedAt: now.toISOString(), contextTokens: 39000, contextWindow: 100000, title: 'private title' };
  const period = { ...record.today, totalTokens: 20000, sessions: { active: session,
    other: { client: 'claude', startedAt: earlier.toISOString(), totalTokens: 400 } } };
  const usage = summarize({ today: period, month: period, allTime: period });
  const views = [0, 1, 2].map(tab => frame({ usage }, { columns: 92, rows: 26, tab })
    .split('Sessions')[1].split('\n\n')[0]);
  assert.equal(views[0], views[1]);
  assert.equal(views[1], views[2]);
  assert.match(views[0], /Codex +GPT-5.4 · medium +12,345.*\n.*\d\d:\d\d · 221 calls · 96% cache · 31 tok\/s · 61% ctx left +\$12.10/);
  assert.match(views[0], /12\/31 09:05 +—/);
  assert.doesNotMatch(views[0], /private title|\d{4}-\d\d-\d\d/);
});

test('update hint fits the existing footer without pushing out quit or usage', () => {
  for (const columns of [38, 64, 80, 100]) {
    const initial = frame({}, { columns });
    const updated = frame({ latest: '1.2.3' }, { columns });
    assert.doesNotMatch(initial, /tm update/);
    assert.match(updated, /tm update.*q quit/);
    if (columns >= 64) assert.match(updated, /v1\.2\.3/);
    assert.equal(initial.split('\n').length, updated.split('\n').length);
  }
});

test('Hub shows period totals and last sync without exposing device credentials or expired usage', async () => {
  const { HubDashboard, hubSnapshot } = await import('../../src/agent/dashboard.mjs');
  const device = { deviceId: 'dev', platform: 'linux', receivedAt: new Date().toISOString(),
    secret: 'hidden-secret', periods: record, periodWindows: { today: { endsAt: '2020-01-01T00:00:00Z' } } };
  const state = { ...hubSnapshot({ periods: record, devices: [device] }), events: [],
    address: '127.0.0.1:17321', combined: true };
  assert.deepEqual(state.devices[0].periods.map(period => period.total), [0, 26000, 51000]);
  assert.ok(!JSON.stringify(state).includes('hidden-secret'));
  for (const [columns, rows] of [[88, 27], [80, 24], [40, 12], [38, 10]]) {
    const frame = stripVTControlCharacters(renderToString(createElement(HubDashboard,
      { state, columns, rows, tab: 1, views: ['Hub', 'This device'] }), { columns }));
    assert.match(frame, columns >= 60 ? /26,000/ : /26K/);
    assert.match(frame, /tab (this device|view).*q quit/);
    assert.ok(frame.split('\n').length < rows, frame);
  }
});

test('agent displays remaining quotas and live totals in daily and monthly history', async () => {
  const { limitRows, trend } = await import('../../src/agent/dashboard.mjs');
  const now = Date.parse('2026-01-01T09:00:00Z');
  const quota = { kind: 'weekly', remainingPercent: 18, showMeter: true, resetsAt: '2026-01-01T11:00:00Z' };
  const limits = limitRows({ providers: [{ provider: 'claude', status: 'ok', account: 'secret@example.org',
    windows: [quota, { ...quota, metric: 'credits' }, { ...quota, metric: 'spend' }, { ...quota, showMeter: false }] }] });
  assert.equal(limits.length, 1);
  assert.doesNotMatch(JSON.stringify(limits), /secret@example/);
  const history = trend({
    daily: [{ date: '2025-12-31', tokens: 120 }, { date: '2026-01-01', tokens: 10 }],
    monthly: [{ month: '2025-12', tokens: 1800 }]
  }, '2026-01-01', record);
  assert.deepEqual(history.days.slice(-2), [120, 10000]);
  assert.deepEqual(history.months.slice(-2), [1800, 26000]);
  assert.equal(trend(undefined, '2026-01-01', record), null);
  for (const tab of [0, 2]) {
    const state = { usage: summarize(record), events: [], limits, trend: history, device: 'mac', host: 'hub' };
    const view = createElement(Dashboard, { state, now, tab, columns: 92, rows: 27 });
    const output = stripVTControlCharacters(renderToString(view, { columns: 92 }));
    assert.match(output, /Last (30 days|12 months).*Peak[\s\S]*AI Tools[\s\S]*Limits/);
    assert.match(output, tab ? /This month/ : /Today/);
    const chart = output.split('Peak')[1].split('AI Tools')[0].split('\n').filter(line => /[⠁-⣿]/.test(line));
    assert.ok(chart.length >= 4);
    assert.ok(chart.every(line => /[⠁-⣿] │$/.test(line)));
    assert.match(output, /Claude +Weekly.*18% +2h 0m/);
    assert.match(output, /╭─ Limits .*─╮ ╭─ Activity ─+╮/);
    assert.equal(output.split('╭').length - 1, 5);
    assert.match(output, tab ? /Peak 26K/ : /Peak 10K/);
  }
});

test('Hub activity ignores heartbeats, tracks rejoining devices and separates local and fleet views', async () => {
  const { hubSnapshot, hubEvents, HubDashboard } = await import('../../src/agent/dashboard.mjs');
  const now = Date.parse('2026-01-01T12:00:00Z');
  const device = (deviceId, minutes) => ({
    deviceId, platform: 'darwin-arm64', receivedAt: new Date(now - minutes * 60000).toISOString(),
    stale: minutes > 10, periods: record, periodWindows: { today: { key: '2026-01-01' } }
  });
  const state = hubSnapshot({ periods: record, devices: [device('desk', 1), device('laptop', 32), device('old', 2000)] }, now);
  const { devices } = state;
  assert.deepEqual(devices.map(d => d.status), ['live', 'idle', 'offline']);
  assert.deepEqual(hubEvents(devices, devices), []);
  assert.match(hubEvents([], devices)[0].message, /desk joined/);
  assert.match(hubEvents(devices, [{ ...devices[1], status: 'live' }])[0].message, /laptop is back/);
  const updated = { ...devices[0], periods: [{ total: 14000 }] };
  assert.match(hubEvents(devices, [updated])[0].message, /\+4,000 tokens/);
  assert.deepEqual(hubEvents(devices, [{ ...updated, day: '2026-01-02' }]), []);
  Object.assign(state, { local: 'desk', address: '127.0.0.1:17321', agent: { synced: '12:00:00' }, events: [] });
  for (const [columns, rows] of [[38, 10], [42, 15], [60, 20], [92, 27], [120, 36]]) {
    const screen = createElement(HubDashboard, { state, views: ['Hub', 'This device'], selected: 'laptop', now, columns, rows });
    const output = stripVTControlCharacters(renderToString(screen, { columns }));
    assert.ok(output.split('\n').every(line => line.length <= columns), output);
    assert.ok(output.split('\n').length < rows);
    assert.match(output, /❯ ◐ laptop/);
    assert.match(output, /tab .*q quit/);
    if (columns >= 92) {
      assert.match(output, /desk · this device +macOS/);
      assert.match(output, /╭─ laptop.*idle · 32m ago ─╮ ╭─ Activity ─+╮/);
      assert.match(output, /╭─ All devices ─+╮[\s\S]*╰─+╯\n +╭─ Devices ─+╮/);
      assert.match(output, /This device ● synced 12:00/);
    }
  }
});

test('compact session rows keep timestamps and figures aligned when individual metrics are absent', () => {
  const now = new Date();
  const session = { client: 'codex', latestModel: 'gpt-5.4', lastUsedAt: now.toISOString(), totalTokens: 12345,
    messageCount: 122, costUsd: 1.5, cacheReadTokens: 9000, inputTokens: 1000, outputTokens: 2345 };
  const sessions = {
    one: { ...session, timedDurationMs: 5000, timedOutputTokens: 155 },
    two: { ...session, messageCount: 12, client: 'claude', latestModel: 'sonnet' },
    three: { ...session, messageCount: 42, cacheReadTokens: undefined, inputTokens: undefined }
  };
  const usage = summarize({ today: { ...record.today, sessions } });
  const output = frame({ usage }, { columns: 104, rows: 20 });
  const lines = output.split('\n').filter(line => line.includes(' calls'));
  assert.equal(lines.length, 3);
  for (const metric of [/\d\d:\d\d/, / calls/, /12,345/, /\$1\.50/]) {
    const positions = lines.map(line => line.search(metric));
    assert.ok(positions[0] > 0 && positions.every(x => x === positions[0]), lines.join('\n'));
  }
  assert.equal(lines.filter(line => line.includes('31 tok/s')).length, 1);
});

test('frame and history styles can switch without moving the data or the footer', async () => {
  const { Appearance } = await import('../../src/agent/tui/kit.mjs');
  const trend = { days: Array(30).fill(100), months: Array(12).fill(100), end: Date.UTC(2026, 11, 13) };
  const state = { device: 'desk', host: 'local', usage: summarize(record), events: [], trend };
  const render = (framed, outline) => stripVTControlCharacters(renderToString(
    createElement(Appearance.Provider, { value: { framed, outline } },
      createElement(Dashboard, { state, columns: 100, rows: 30 })), { columns: 100 })).split('\n');
  const filled = render(true, false);
  const line = render(false, true);
  assert.equal(line.length, filled.length);
  assert.match(filled.join('\n'), /╭─ Total tokens ─+╮/);
  assert.doesNotMatch(line.join('\n'), /[╭╮╰╯│]/);
  assert.ok(filled.filter(row => row.includes('⣿')).length > 1);
  assert.equal(line.filter(row => /[⠁-⣿]/.test(row)).length, 1);
  assert.equal(line.at(-1), filled.at(-1));
  assert.match(line.at(-1), /b frame.*c chart.*q quit/);
});
