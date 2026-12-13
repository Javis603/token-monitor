'use strict';

const assert = require('node:assert/strict');
const { stripVTControlCharacters } = require('node:util');
const { test, before } = require('node:test');
const { createElement } = require('react');
const { vendorColors } = require('../../src/shared/vendorPresentation');

let Dashboard, summarize, usageEvent, renderToString;
before(async () => {
  ({ Dashboard, summarize, usageEvent } = await import('../../src/agent/dashboard.mjs'));
  ({ renderToString } = await import('ink'));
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
  assert.ok(today.startsWith('  Σ Token Monitor  AGENT'));
  for (const label of ['Today', '▄', 'Top models', 'Recent activity', 'wsl']) {
    assert.ok(today.split('\n').some(line => line.startsWith('  ' + label)));
  }
  assert.match(today, /Top models\s+Tokens\s+Share\s+sonnet\s+6,500\s+65%\s+gpt\s+3,200\s+32%/);
  assert.doesNotMatch(today, /mini|unknown/);
  assert.equal(today.split('\n').length, 16);
  assert.match(today, /Today.*10,000 tokens.*\$3\.5000 \+ \?/);
  assert.doesNotMatch(today, /API est/i);
  assert.match(today, /Claude.*75%[\s\S]*Codex.*25%/);
  assert.match(today, /● Synced\s+12:00$/m);
  const month = frame({ usage }, { tab: 1 });
  assert.match(month, /Month.*26,000.*—/);
  assert.doesNotMatch(month, /\$0\.00|Claude/);
  assert.match(frame({ usage }, { tab: 2 }), /Total.*51,000.*\$38.10[\s\S]*Gemini CLI/);
});

test('pending, zero usage and failed uploads remain distinct', () => {
  const loading = frame({});
  assert.match(loading, /Reading local usage/);
  assert.doesNotMatch(loading, /Synced|\$0.00/);
  const empty = summarize({ today: { totalTokens: 0, costUsd: 0 } });
  assert.match(frame({ usage: empty }), /\$0\.0000[\s\S]*No tool usage/);
  const offline = frame({ usage: summarize(record), syncError: 'Sync failed', synced: '12:00:00' });
  assert.match(offline, /Sync failed[\s\S]*12:00:00[\s\S]*10,000/);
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
  assert.match(screen, /Claude 42%.*Codex 42%.*Unclassified 17%/);
  assert.equal(usage[0].tools.reduce((sum, tool) => sum + tool.tokens, 0), 3000);
});

test('inline strip groups the long tail and fits short and narrow terminals', () => {
  const usage = summarize({ today: { ...record.today, totalTokens: 10,
    clients: { claude: 4, codex: 3, cursor: 2, 'new\n\x1b[2J': 1 } } });
  assert.doesNotMatch(usage[0].tools.at(-1).label, /\p{Cc}/u);
  const large = frame({ usage });
  assert.match(large, /Claude 40%.*Codex 30%.*Cursor 20%.*Other 10%/);
  assert.equal(large.split('\n').find(line => line.includes('▄')).trim().length, 76);
  const small = frame({ usage }, { columns: 38, rows: 10 });
  assert.match(small, /Claude 40%.*Other 60%[\s\S]*q Quit/);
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
  assert.match(screen, /model.*….*\s9,740\s+97%\s+tiny\s+260\s+3%\s+Recent activity[\s\S]*Synced to Hub[\s\S]*Claude \+100[\s\S]*Scan/);
  assert.doesNotMatch(screen, /expired/);
  assert.equal(screen.split('\n').length, 16);
});

test('tools, aligned model totals and activity share one screen, including in split panes', () => {
  const usage = summarize({ today: { ...record.today, models: { 'claude-sonnet-4-6': 6500, 'gpt-5.4': 3200 } } });
  const events = ['Uploaded', 'Changed', 'Started'].map(message => ({ time: '12:00:00', message }));
  for (const [columns, rows] of [[104, 20], [80, 18], [62, 17], [42, 14], [38, 12], [38, 11], [38, 9]]) {
    const screen = frame({ usage, events }, { columns, rows });
    const lines = screen.split('\n');
    assert.ok(lines.length < rows);
    assert.ok(lines.every(line => line.length <= columns));
    assert.equal(lines.find(line => line.includes('▄')).trim().length, columns - 4);
    assert.match(screen, /Claude 75%[\s\S]*Uploaded[\s\S]*Changed[\s\S]*q Quit/);
    if (rows >= 12) assert.match(screen, /Started/);
    if (rows < 11) continue;
    const first = lines.find(line => line.includes('Claude Sonnet 4.6'));
    const second = lines.find(line => line.includes('GPT-5.4'));
    assert.match(first, /65%$/);
    assert.match(second, /32%$/);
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
  assert.match(screen, /^ {2}Σ Token Monitor {2}AGENT +Today +Month +Total +● Scanning/);
  assert.match(screen, /TOTAL TOKENS\n.*10,000.*178.*1h 5m/);
  assert.match(screen, /^ {2}\$3\.5000 \+ \? +Messages +Active time$/m);
  const legend = screen.split('\n').find(line => line.includes('Cache hit'));
  assert.equal(legend, '  ■ Input 1.4K  ■ Cache read 7.2K  ■ Cache write 400  ■ Output 1K'.padEnd(77) + 'Cache hit 80%');
  assert.match(screen, /■ Claude.*■ GPT-5.4/);
  assert.doesNotMatch(screen, /● (Claude|Codex|Gemini)/);
  assert.match(screen, /AI TOOLS.*Top 3.*MODELS.*Top 3\n.*Claude.*50%.*GPT-5.4.*59%/);
  assert.match(screen, /SESSIONS[\s\S]*model-4[\s\S]*model-3[\s\S]*RECENT ACTIVITY/);
  assert.doesNotMatch(screen, /model-2/);
  for (const title of ['AI TOOLS', 'SESSIONS', 'RECENT ACTIVITY']) {
    assert.ok(screen.includes('\n\n  ' + title + '  ─'));
  }
  const tall = frame({ usage }, { columns: 92, rows: 30 });
  assert.match(tall, /model-4.*\n[^\n]+\n\n.*model-3.*\n[^\n]+\n\n.*model-2/);
  assert.doesNotMatch(screen, /tiny/);
  for (let rows = 21; rows <= 32; rows++) {
    const columns = rows === 24 ? 80 : 66;
    const lines = frame({ usage }, { columns, rows }).split('\n');
    assert.ok(lines.length < rows);
    assert.ok(lines.every(line => line.length <= columns));
    assert.match(lines.at(-1), /q Quit/);
  }
});

test('missing history stays unknown and incomplete components are never counted as input', () => {
  const usage = summarize({ today: { totalTokens: 500, capabilities: { tokenComponents: false } } });
  const screen = frame({ usage }, { rows: 24 });
  assert.match(screen, /500\s+—\s+—/);
  assert.match(screen, /Unknown 500/);
  assert.doesNotMatch(screen, /Cache hit|SESSIONS|Input 500/);
});

test('colour strips join distinct segments while monochrome preserves boundaries', () => {
  const usage = summarize({ today: { totalTokens: 100, cacheReadTokens: 80, outputTokens: 10 } });
  const screen = createElement(Dashboard, { state: { usage, events: [], device: 'test', host: 'local' }, columns: 80, rows: 24 });
  const bar = renderToString(screen, { columns: 80 }).split('\n').find(line => line.includes('▄'));
  const cells = stripVTControlCharacters(bar).trim();
  assert.equal(cells.length, 76);
  if (/\[38;(2|5);/.test(bar)) assert.equal(cells, '▄'.repeat(76));
  else assert.match(cells, /^▄+ ▄+ ▄+$/);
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
    .split('SESSIONS')[1].split('RECENT ACTIVITY')[0]);
  assert.equal(views[0], views[1]);
  assert.equal(views[1], views[2]);
  assert.match(views[0], /Codex +GPT-5.4 · medium +12,345\n +\d\d:\d\d · 221 calls · 96% cache · 31 tok\/s · 61% ctx left +\$12.10/);
  assert.match(views[0], /12\/31 09:05 +—/);
  assert.doesNotMatch(views[0], /private title|\d{4}-\d\d-\d\d/);
});

test('update hint fits the existing footer without pushing out quit or usage', () => {
  for (const columns of [38, 64, 80, 100]) {
    const initial = frame({}, { columns });
    const updated = frame({ latest: '1.2.3' }, { columns });
    assert.doesNotMatch(initial, /tm update/);
    assert.match(updated, /tm update.*q Quit/);
    if (columns >= 64) assert.match(updated, /v1\.2\.3/);
    assert.equal(initial.split('\n').length, updated.split('\n').length);
  }
});
