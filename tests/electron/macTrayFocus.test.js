'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTrayFocus } = require('../../src/electron/macTrayFocus');
const { resolveTrayLayout, createTrayLayoutItem } = require('../../src/shared/trayLayout');

test('one observer follows app activation, retains the last tool and drops duplicate events', () => {
  const seen = [];
  let activate, starts = 0, stops = 0;
  const focus = createTrayFocus(id => seen.push(id), callback => {
    starts++;
    activate = callback;
    return () => { stops++; };
  });
  focus.enable(false);
  assert.equal(starts, 0);
  focus.enable(true);
  focus.enable(true);
  assert.equal(starts, 1);
  activate('com.openai.codex');
  activate('com.apple.finder');
  activate('com.openai.codex');
  activate('com.google.antigravity');
  activate('com.apple.Safari');
  assert.equal(focus.current(), 'antigravity');
  assert.deepEqual(seen, ['codex', 'antigravity']);
  focus.enable(false);
  focus.enable(false);
  assert.equal(stops, 1);
  assert.equal(focus.current(), '');
});

const row = (provider, accountKey, session, weekly) => ({
  provider, accountKey, status: 'ok',
  windows: [{ kind: 'session', remainingPercent: session }, { kind: 'weekly', remainingPercent: weekly }]
});
const stats = { limits: { providers: [
  row('codex', 'personal', 77, 84), row('codex', 'team', 0, 11),
  row('antigravity', 'other', 1, 90), row('antigravity', 'current', 60, 30)
] } };
const bars = createTrayLayoutItem('doubleBar');
const layout = { version: 3, items: [bars] };
function resolve(options) {
  return resolveTrayLayout(layout, stats, options).items[0].rows;
}

test('both bars follow the same account and never mutate saved sources', () => {
  const before = JSON.stringify(layout);
  const codex = resolve({ followProvider: 'codex', activeAccountKeys: { codex: 'personal' } });
  assert.deepEqual(codex.map(r => r.percent), [77, 84]);
  const ag = resolve({ followProvider: 'antigravity', followAccountKey: 'current', activeAccountKeys: { antigravity: 'other' } });
  assert.deepEqual(ag.map(r => r.percent), [60, 30]);
  assert.ok(ag.every(r => r.selection.provider === 'antigravity'));
  assert.equal(JSON.stringify(layout), before);
  assert.deepEqual(resolve({}).map(r => r.percent), [0, 11]);
});

test('ambiguous or missing data shows unavailable, never another login', () => {
  for (const options of [{ followProvider: 'antigravity' }, { followProvider: 'cursor' },
    { followProvider: 'codex', activeAccountKeys: { codex: 'missing' } }]) {
    assert.ok(resolve(options).every(r => r.provider === options.followProvider && r.percent === null));
  }
});
