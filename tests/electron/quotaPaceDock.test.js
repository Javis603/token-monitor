'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { limitWindowPaceRemainingPercent: pace } = require('../../src/electron/renderer/homeOverview');

const reset = Date.parse('2026-12-16T12:00:00Z');
const at = minutes => reset - minutes * 60000;

test('linear reference follows the supplied duration and reset', () => {
  assert.equal(pace({ windowMinutes: 300, resetsAt: new Date(reset).toISOString() }, at(180)), 60);
  const weekly = { windowMinutes: 10080, resetsAt: new Date(reset).toISOString() };
  assert.ok(Math.abs(100 - pace(weekly, at(5760)) - 300 / 7) < 1e-9);
  assert.equal(pace({ ...weekly, windowMinutes: 90 }, at(45)), 50);
});

test('Claude OAuth windows use their named durations only when omitted', () => {
  const window = { kind: 'session', resetsAt: new Date(reset).toISOString() };
  assert.equal(pace(window, at(180), 'claude'), 60);
  assert.equal(pace(window, at(180), 'codex'), null);
  assert.equal(pace({ ...window, kind: 'weekly' }, at(5040), 'claude'), 50);
  assert.equal(pace({ ...window, windowMinutes: 60 }, at(30), 'claude'), 50);
});

test('unknown, invalid, expired and non-reset windows have no reference', () => {
  const window = { windowMinutes: 300, resetsAt: new Date(reset).toISOString() };
  for (const value of [null, { ...window, resetsAt: 'invalid' }, { ...window, windowMinutes: 0 },
    { ...window, boundaryKind: 'expiry' }, { ...window, metric: 'credits' }, { ...window, showMeter: false }]) {
    assert.equal(pace(value, at(60)), null);
  }
  assert.equal(pace(window, reset + 1), null);
  assert.equal(pace(window, at(301)), null);
  assert.equal(pace(window, reset), 0);
});
