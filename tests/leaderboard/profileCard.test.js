'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');
const { load } = require('../helpers/leaderboard');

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

test('the card separates all-time ranking from 26 weeks of activity across the year boundary', async () => {
  const { cardStats, cardSvg } = await load('profileCard.js');
  const day = (date, tokens, tool) => [date, tokens, 0, 1, [[tool, tokens, 0]]];
  const detail = {
    name: 'A & B <test>', login: 'example', today: '2027-01-01',
    periods: { tokens: {
      month: { rank: 1, people: 8, tokens: 900, cost: 2.5 },
      all: { rank: 3, people: 128, tokens: 6200, cost: 17.25 }
    } },
    days: [day('2026-07-03', 5000, 'cursor'), day('2026-07-04', 300, 'claude'),
      day('2027-01-01', 900, 'codex'), day('2027-01-02', 5000, 'cursor')]
  };
  const stats = cardStats(detail);
  assert.equal(stats.start, '2026-07-04');
  assert.equal(stats.active, 2);
  assert.deepEqual(stats.tools.map(tool => [tool.id, tool.percent]), [['codex', 75], ['claude', 25]]);
  const assets = { logo: '', icons: {}, characters: new Set(detail.name) };
  const svg = cardSvg(detail, stats, assets);
  assert.match(svg, />All-time rank</);
  assert.match(svg, />#3</);
  assert.doesNotMatch(svg, />of |128<\/text>/);
  assert.match(svg, />6.2K</);
  assert.match(svg, />\$17\.25</);
  assert.match(svg, />@example<\/text>/);
  assert.match(svg, /A &amp; B &lt;test&gt;/);
  const single = cardSvg({ ...detail, name: null }, stats, assets);
  assert.match(single, /y="100"[^>]*>@example</);
  assert.match(svg, /y="121"[^>]*>@example</);
  assert.equal(single, cardSvg({ ...detail, name: '陳小明' }, stats, assets));
  assert.equal(single, cardSvg({ ...detail, name: 'A明' }, stats, assets));
  assert.equal(svg.match(/width="25" height="25"/g).length, 182);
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
