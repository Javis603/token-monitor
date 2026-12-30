'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');
const { registerHooks } = require('node:module');
const { createService, day, device, load } = require('../helpers/leaderboard');

// The deploy workflow installs the Worker dependencies separately from root CI.
const font = path.resolve(__dirname, '../../leaderboard/node_modules/@expo-google-fonts/inter/700Bold/Inter_700Bold.ttf');
test('the shipped bold face supports accented names and detects missing glyphs', {
  skip: !existsSync(font) && 'requires npm ci in leaderboard/'
}, async () => {
  const { fontCharacters } = await load('profileCard.js');
  const characters = fontCharacters(Uint8Array.from(readFileSync(font)).buffer);
  assert.ok([...'Javis José…'].every(letter => characters.has(letter)));
  assert.ok(!characters.has('陳'));
  assert.ok(!characters.has('🙂'));
});

test('the card separates all-time ranking from 12 months of activity across the year boundary', async () => {
  const { cardStats, cardSvg } = await load('profileCard.js');
  const day = (date, tokens, tool) => [date, tokens, 0, 1, [[tool, tokens, 0]]];
  const detail = {
    name: 'A & B <test>', login: 'example', today: '2027-01-01',
    periods: { tokens: {
      month: { rank: 1, people: 8, tokens: 900, cost: 2.5 },
      all: { rank: 3, people: 128, tokens: 6200, cost: 17.25 }
    } },
    days: [day('2026-01-01', 5000, 'cursor'), day('2026-01-02', 300, 'claude'),
      day('2027-01-01', 900, 'codex'), day('2027-01-02', 5000, 'cursor')]
  };
  const stats = cardStats(detail);
  assert.equal(stats.start, '2026-01-02');
  assert.equal(stats.active, 2);
  assert.deepEqual(stats.tools.map(tool => [tool.id, tool.percent]), [['codex', 75], ['claude', 25]]);
  const assets = { logo: 'data:image/png;base64,AA==', icons: {}, characters: new Set(detail.name) };
  const svg = cardSvg(detail, stats, assets);
  assert.doesNotMatch(svg, /<style>/);
  const fontCss = '@font-face{font-family:Inter;font-weight:500}';
  const browser = cardSvg({ ...detail, name: '陳小明' }, stats, {
    logo: '', icons: {}, font: 'Inter, system-ui, sans-serif', fontCss
  });
  assert.ok(browser.includes(`<style>${fontCss}</style>`));
  assert.match(browser, /font-family="Inter, system-ui, sans-serif"/);
  assert.match(browser, />陳小明</);
  assert.match(svg, />All-time rank</);
  assert.match(svg, />#3</);
  assert.doesNotMatch(svg, />of |128<\/text>/);
  assert.match(svg, />6.2K</);
  assert.match(svg, />Spent</);
  assert.match(svg, />\$17\.25</);
  assert.match(svg, />@example<\/text>/);
  assert.match(svg, /A &amp; B &lt;test&gt;/);
  const single = cardSvg({ ...detail, name: null }, stats, assets);
  assert.match(svg, /<image x="873" y="44"/);
  assert.match(svg, /y="76"[^>]*>Token Monitor</);
  assert.match(single, /<image x="873" y="64"/);
  assert.match(single, /y="96"[^>]*>Token Monitor</);
  assert.match(single, /y="100"[^>]*>@example</);
  assert.match(svg, /y="121"[^>]*>@example</);
  assert.equal(single, cardSvg({ ...detail, name: '陳小明' }, stats, assets));
  assert.equal(single, cardSvg({ ...detail, name: 'A明' }, stats, assets));
  assert.equal(svg.match(/rx="20"/g).length, 3);
  assert.match(svg, />2 active days</);
  assert.match(svg, /Last 12 months/);
  assert.equal(svg.match(/width="16.4" height="16.4"/g).length, 365);
});

test('website cards use the selected standing and retain the same annual activity', async () => {
  const { cardStats, cardSvg } = await load('profileCard.js');
  const detail = {
    login: 'example', name: '小明', today: '2026-12-27', totals: { tokens: 999, cost: 3 },
    periods: { tokens: {
      day: { rank: 4, tokens: 120, cost: 0.25 },
      week: { rank: 2, tokens: 560, cost: 1.5 },
      month: { rank: 1, tokens: 31052904749, cost: 9727.13 }
    }, cost: { month: { rank: 7, tokens: 31052904749, cost: 9727.13 } } },
    days: [['2026-02-01', 100, 0, 1, [['codex', 100]]]]
  };
  for (const [period, sort, label, rank, tokens, spent] of [
    ['day', 'tokens', 'Today’s rank', '#4', '120', '$0.25'],
    ['week', 'tokens', 'Weekly rank', '#2', '560', '$1.50'],
    ['month', 'tokens', 'December rank', '#1', '31.05B', '$9,727.13'],
    ['month', 'cost', 'December cost rank', '#7', '31.05B', '$9,727.13'],
    ['week', 'cost', 'Weekly cost rank', '—', '—', '—']
  ]) {
    const stats = cardStats(detail, { period, sort });
    const svg = cardSvg(detail, stats, { logo: '', icons: {}, font: 'system-ui' });
    const fields = Array.from(svg.matchAll(/<text [^>]*>([^<]*)<\/text>/g), match => match[1]);
    assert.deepEqual(fields.slice(1, 10), ['小明', '@example', 'Token Monitor', label, rank, 'Tokens', tokens, 'Spent', spent]);
    assert.deepEqual(fields.slice(10, 14), ['1 active day', '·  Last 12 months', 'Codex', '100%']);
  }
});

test('the rolling year includes leap day exactly once and labels each month', async () => {
  const { cardStats, cardSvg } = await load('profileCard.js');
  for (const [today, start, count] of [
    ['2024-02-29', '2023-03-01', 366],
    ['2024-12-31', '2024-01-01', 366],
    ['2025-02-28', '2024-02-29', 366],
    ['2025-03-01', '2024-03-02', 365]
  ]) {
    const detail = { login: 'Test', today, periods: { tokens: {} }, totals: { tokens: 0, cost: 0 }, days: [] };
    const stats = cardStats(detail);
    assert.equal(stats.start, start);
    const svg = cardSvg(detail, stats, { logo: '', icons: {} });
    assert.equal(svg.match(/width="16.4" height="16.4"/g).length, count);
    assert.equal(svg.match(/y="577"/g).length, 12);
  }
});

test('unranked profiles can still show usage and an empty calendar', async () => {
  const { cardStats } = await load('profileCard.js');
  const profile = { today: '2026-12-01', periods: { tokens: {} }, totals: { tokens: 0, cost: 0 }, days: [] };
  const stats = cardStats(profile);
  assert.equal(stats.active, 0);
  assert.deepEqual(stats.tools, []);
  assert.equal(stats.standing, undefined);
  assert.equal(stats.usage.tokens, 0);
  profile.totals = { tokens: 200, cost: 1 };
  assert.equal(cardStats(profile).usage.tokens, 200);
});

test('long handles keep their full spelling and missing avatars use the initial', async () => {
  const { cardStats, cardSvg } = await load('profileCard.js');
  const login = 'w'.repeat(50);
  const detail = { login, today: '2026-12-27', periods: { tokens: {} }, totals: { tokens: 0, cost: 0 }, days: [] };
  const svg = cardSvg(detail, cardStats(detail), { logo: '', icons: {} });
  assert.ok(svg.includes('>@' + login + '</text>'));
  assert.match(svg, />W<\/text>/);
  assert.match(svg, />—<\/text>/);
  assert.match(svg, />0<\/text>/);
  assert.doesNotMatch(svg, /undefined|NaN/);
});

test('each tool keeps its percentage beside its name, at one shared name size', async () => {
  const { cardStats, cardSvg, textWidth } = await load('profileCard.js');
  for (const [first, second] of [['codex', 'claude'], ['codex', 'dsh'], ['dsh', 'copilot']]) {
    const detail = {
      login: 'example', today: '2026-12-27', periods: { tokens: {} }, totals: { tokens: 100, cost: 0 },
      days: [['2026-12-27', 100, 0, 1, [[first, 60], [second, 40]]]]
    };
    const svg = cardSvg(detail, cardStats(detail), { logo: '', icons: {} });
    const row = Array.from(svg.matchAll(/<text x="([^"]+)" y="371"[^>]*font-size="([^"]+)"[^>]*>([^<]+)</g),
      ([, x, size, value]) => ({ x: Number(x), size: Number(size), end: Number(x) + textWidth(value, Number(size)) }));
    assert.equal(row.length, 4);
    const [name, percent, nextName, nextPercent] = row;
    assert.equal(name.size, nextName.size);
    assert.ok(name.size > 20);
    assert.ok(name.x - 36 >= 479.9, 'clear of the activity summary');
    assert.ok(Math.abs(nextPercent.end - 1136) < .01, 'aligned with the panels');
    for (const [label, share] of [[name, percent], [nextName, nextPercent]]) {
      assert.ok(Math.abs(share.x - label.end - 10) < .01);
    }
    assert.ok(nextName.x - 36 - percent.end > 30, 'tools read as separate groups');
  }
});

function registerAssets(t) {
  // Match Wrangler's asset module types while running the real renderer in Node.
  const hooks = registerHooks({
    load(url, context, next) {
      if (!/\.(wasm|ttf|png|svg)$/.test(url)) return next(url, context);
      const value = url.endsWith('.svg') ? 'bytes.toString()'
        : url.endsWith('.wasm') ? 'new WebAssembly.Module(bytes)' : 'Uint8Array.from(bytes).buffer';
      return { format: 'module', shortCircuit: true, source: `
        import { readFileSync } from 'node:fs';
        const bytes = readFileSync(new URL(import.meta.url));
        export default ${value};` };
    }
  });
  t.after(() => hooks.deregister());
}

test('profile cards mask the App artwork in white for every tracked tool', async (t) => {
  registerAssets(t);
  const { CLIENT_IDS } = require('../../src/shared/clientCatalog.js');
  const { ROW_ICON_MASKS } = require('../../src/shared/vendorPresentation.js');
  const { iconFile, cardStats, cardSvg } = await load('profileCard.js');
  const marks = await load('profileIcons.js');
  for (const id of CLIENT_IDS) {
    const file = ROW_ICON_MASKS[id];
    assert.equal(iconFile(id), file);
    assert.equal(marks[file], readFileSync(path.resolve(__dirname, '../../assets/icons', file + '.svg'), 'utf8'), id);
  }
  assert.equal(iconFile('other'), null);
  const detail = {
    login: 'example', today: '2026-12-27', periods: { tokens: {} }, totals: { tokens: 100, cost: 0 },
    days: [['2026-12-27', 100, 0, 1, [['claude', 60], ['antigravity', 40]]]]
  };
  const icons = { claude: 'claude.svg', antigravity: 'antigravity.svg' };
  const svg = cardSvg(detail, cardStats(detail), { logo: '', icons });
  for (const [i, file] of Object.values(icons).entries()) {
    assert.ok(svg.includes(`<mask id="tool${i}" mask-type="alpha"><image`));
    assert.ok(svg.includes(`href="${file}"`));
    assert.ok(svg.includes(`fill="#fff" mask="url(#tool${i})"`));
  }
});

test('a canonical profile GET renders a cacheable PNG with the bundled renderer and fonts', {
  skip: !existsSync(font) && 'requires npm ci in leaderboard/'
}, async (t) => {
  registerAssets(t);
  if (!Uint8Array.prototype.toBase64) {
    Uint8Array.prototype.toBase64 = function () { return Buffer.from(this).toString('base64'); };
    t.after(() => { delete Uint8Array.prototype.toBase64; });
  }
  const service = await createService(t);
  const id = device('a');
  const key = await service.join(3, 'User3', id, 'Javis');
  await service.upload(key, [{ id, days: [day('2026-12-23', { codex: 1000 }, { 'gpt-6.1-sol': 1000 })] }]);
  await service.rebuild();
  const response = await service.appFetch('https://site.example/u/User3/3.png');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/png');
  assert.match(response.headers.get('cache-control'), /^public, max-age=30,/);
  assert.equal(response.headers.get('cache-tag'), 'public');
  const png = Buffer.from(await response.arrayBuffer());
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 630]);
});
