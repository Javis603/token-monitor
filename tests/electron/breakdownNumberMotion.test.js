// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const policy = require('../../src/electron/renderer/breakdownRenderPolicy');
const breakdownMotion = require('../../src/electron/renderer/breakdownMotion');
const rowNumberMotion = require('../../src/electron/renderer/rowNumberMotion');
const numbers = require('../../src/electron/tokenNumberAnimation');

function harness(count = 100) {
  let reduced = false;
  let offset = 0;
  let fillReads = 0;
  let valueReads = 0;
  let captures = 0;
  const state = { breakdown: 'session', settings: { tokenNumberAnimation: 'roll' } };
  /** @type {{el: HTMLElement, from: number, to: number, synchronized: boolean}[]} */
  const calls = [];
  /** @type {{fill: HTMLElement | null, from: number, to: number, delay: number, duration: number}[]} */
  const bars = [];
  /** @type {KeyframeAnimationOptions[]} */
  const layouts = [];
  const rows = Array.from({ length: count }, (_, index) => {
    const rect = () => ({ top: index * 20 - offset, bottom: index * 20 + 15 - offset, left: 250, right: 290 });
    const value = { dataset: { motionValue: String(1000 + index) }, textContent: String(1000 + index), getBoundingClientRect: rect };
    const fill = { scale: index % 2 ? 0.5 : 1,
      style: { getPropertyValue: () => String(fill.scale) },
      parentElement: { getBoundingClientRect: () => ({ width: 100 }) },
      getBoundingClientRect: () => ({ width: 100 * fill.scale }) };
    return {
      dataset: /** @type {Record<string, string>} */ ({ key: `session:${index}`, motionValue: String(1000 + index) }),
      value, fill, getBoundingClientRect: rect,
      animate(/** @type {Keyframe[]} */ _frames, /** @type {KeyframeAnimationOptions} */ options) {
        if (rows.length > 40) assert.fail('large lists must not animate row layout');
        layouts.push(options);
      },
      querySelector(/** @type {string} */ selector) {
        if (selector === '.row-value') { valueReads++; return this.value; }
        fillReads++;
        assert.equal(selector, '.bar-fill');
        return fill;
      }
    };
  });
  const list = { querySelectorAll: () => rows,
    getBoundingClientRect: () => ({ top: 0, bottom: 100, left: 0, right: 300 }) };
  const mode = () => state.settings.tokenNumberAnimation;
  const reducedMotion = () => reduced;
  const counters = rowNumberMotion.create({
    numbers: { ...numbers, capture: () => null, beginRolls: batch => batch.map(() => () => {}) },
    clock: { performance: { now: () => 0 }, requestAnimationFrame: () => 1, cancelAnimationFrame() {} },
    mode, reducedMotion, format: String
  });
  const motion = breakdownMotion.create({
    list: /** @type {HTMLElement} */ (/** @type {unknown} */ (list)),
    policy, mode, reducedMotion, isSession: () => state.breakdown === 'session',
    numbers: { normalize: numbers.normalize, capture: () => { captures++; return null; } },
    counters: { ...counters, animate(el, from, to, duration, snapshot, options) {
      calls.push({ el, from, to, synchronized: Boolean(options?.synchronized) });
      counters.animate(el, from, to, duration, snapshot, options);
    } },
    animateBar(fill, from, to, delay, duration) {
      if (rows.length > 40) assert.fail('large lists must not animate bars');
      bars.push({ fill, from, to, delay, duration });
    }
  });
  return { ...motion, state, rows, calls, motions: counters.active, bars, layouts,
    reduce(/** @type {boolean} */ value) { reduced = value; }, scroll(/** @type {number} */ value) { offset = value; },
    metrics: () => ({ fillReads, captures, valueReads }) };
}

test('100-session period switches roll visible numbers without bar or row-layout work', () => {
  const h = harness();
  const snapshot = h.capture();
  assert.equal(snapshot?.size, 100, 'old values must survive for every key');
  assert.deepEqual(h.metrics(), { fillReads: 0, captures: 5, valueReads: 100 });
  for (const row of h.rows) row.dataset.motionValue = String(Number(row.dataset.motionValue) + 10_000);
  h.animateFrom(snapshot, { synchronized: true });
  assert.equal(h.calls.length, 5);
  assert.deepEqual(h.calls.map(call => [call.from, call.to]), Array.from({ length: 5 }, (_, i) => [1000 + i, 11000 + i]));
  assert.ok(h.calls.every(call => call.synchronized));
  assert.equal(h.metrics().valueReads, 200);
  assert.equal(h.metrics().fillReads, 0);
});

test('a previously offscreen session rolls from its own old value after reordering', () => {
  const h = harness();
  const snapshot = h.capture();
  h.scroll(1000);
  for (const row of h.rows) row.dataset.motionValue = String(Number(row.dataset.motionValue) + 123);
  h.animateFrom(snapshot);
  assert.deepEqual(h.calls.map(call => [call.from, call.to]), Array.from({ length: 5 }, (_, i) => [1050 + i, 1173 + i]));
});

test('scrolling settles offscreen rolls and a new update keeps active work bounded', () => {
  const h = harness();
  const start = h.capture();
  for (const row of h.rows) row.dataset.motionValue = String(Number(row.dataset.motionValue) + 1);
  h.animateFrom(start);
  assert.equal(h.motions.size, 5);
  h.scroll(1000);
  h.settleOffscreen();
  assert.equal(h.motions.size, 0);
  const next = h.capture();
  for (const row of h.rows) row.dataset.motionValue = String(Number(row.dataset.motionValue) + 1);
  h.animateFrom(next);
  assert.equal(h.motions.size, 5);
  h.scroll(1500);
  const last = h.capture();
  for (const row of h.rows) row.dataset.motionValue = String(Number(row.dataset.motionValue) + 1);
  h.animateFrom(last);
  assert.equal(h.motions.size, 5, 'old offscreen motions must be settled before adding new ones');
});

test('unavailable token data shows zero without a tween and reduced motion skips capture entirely', () => {
  const h = harness();
  const snapshot = h.capture();
  const row = h.rows[0];
  row.dataset.tokenDataUnavailable = 'true';
  row.dataset.motionValue = '0';
  row.value.textContent = '0';
  for (const current of h.rows.slice(1)) current.dataset.motionValue = String(Number(current.dataset.motionValue) + 1);
  h.animateFrom(snapshot);
  assert.equal(h.calls.length, 4);
  assert.equal(row.value.textContent, '0');
  h.reduce(true);
  assert.equal(h.capture(), null);
  h.animateFrom(new Map());
  assert.equal(h.calls.length, 4);
});

test('compact roll lists skip offscreen and unchanged readings while preserving active targets', () => {
  const h = harness(40);
  const snapshot = h.capture();
  assert.equal(h.metrics().captures, 5);
  for (const index of [1, 8]) h.rows[index].dataset.motionValue = String(20_000 + index);
  h.animateFrom(snapshot);
  assert.deepEqual(h.calls.map(call => call.to), [20_001]);
  h.animateFrom(h.capture());
  assert.equal(h.calls.length, 2, 'an existing target is handed to the number animator without being lost');
  h.scroll(1000);
  h.settleOffscreen();
  assert.equal(h.motions.size, 0);
});

test('compact count lists keep their existing offscreen capture and animation policy', () => {
  const h = harness(40);
  h.state.settings.tokenNumberAnimation = 'count';
  const snapshot = h.capture();
  assert.equal(h.metrics().captures, 40);
  h.rows[8].dataset.motionValue = '20008';
  h.animateFrom(snapshot);
  assert.equal(h.calls.length, 40);
  assert.equal(h.calls[8].to, 20_008);
});

for (const mode of ['roll', 'count']) {
  test(`41-to-40 ${mode} session lists skip uncaptured layout and bars but keep changed number motion`, () => {
    const h = harness(41);
    h.state.settings.tokenNumberAnimation = mode;
    const snapshot = h.capture();
    assert.equal(snapshot?.get('session:0')?.layout, null);
    assert.equal(h.metrics().fillReads, 0);
    h.rows.pop();
    h.animateFrom(snapshot, { synchronized: true });
    assert.equal(h.bars.length, 0, 'unchanged bars must not restart from an invented zero');
    assert.equal(h.layouts.length, 0, 'uncaptured positions must not trigger FLIP');
    h.calls.length = 0;
    h.motions.clear();
    h.rows[0].dataset.motionValue = '2000';
    h.animateFrom(snapshot, { synchronized: true });
    assert.ok(h.calls.some(call => call.from === 1000 && call.to === 2000 && call.synchronized));
    assert.equal(h.bars.length, 0);
    assert.equal(h.layouts.length, 0);
  });
}

test('captured zero-width bars still animate to a nonzero scale in compact lists', () => {
  const h = harness(40);
  const fill = h.rows[0].fill;
  fill.scale = 0;
  const snapshot = h.capture();
  assert.equal(snapshot?.get('session:0')?.layout?.barScale, 0);
  fill.scale = 0.5;
  h.animateFrom(snapshot);
  assert.ok(h.bars.some(bar => Object.is(bar.fill, fill) && bar.from === 0 && bar.to === 0.5));
});

test('a replacement element receives the captured reading without retaining the old node', () => {
  const h = harness(3);
  const row = h.rows[0];
  const snapshot = h.capture();
  const original = row.value;
  row.value = { ...original, dataset: { motionValue: '1200' }, textContent: '1200' };
  row.dataset.motionValue = '1200';
  h.animateFrom(snapshot);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].from, 1000);
  assert.equal(h.calls[0].to, 1200);
  assert.equal(h.calls[0].el, row.value);
  assert.equal(h.metrics().valueReads, 6);
});

test('live arrivals stagger up to six rows and period switches start together', () => {
  for (const synchronized of [false, true]) {
    const h = harness(9);
    h.state.settings.tokenNumberAnimation = 'count';
    h.animateFrom(new Map(), { duration: 250, synchronized });
    const delays = synchronized ? Array(9).fill(0) : [0, 18, 36, 54, 72, 90, 108, 108, 108];
    assert.deepEqual(h.layouts.map(m => m.delay), delays);
    assert.deepEqual(h.bars.map(bar => bar.delay), delays);
    assert.ok(h.bars.every(bar => bar.from === 0 && bar.delay + bar.duration === 250));
  }
});

test('reduced motion and over-budget non-session lists skip reading the value elements', () => {
  const h = harness(41);
  h.state.breakdown = 'model';
  assert.equal(h.capture(), null);
  h.animateFrom(new Map());
  h.reduce(true);
  h.state.breakdown = 'session';
  assert.equal(h.capture(), null);
  h.animateFrom(new Map());
  assert.equal(h.metrics().valueReads, 0);
});
