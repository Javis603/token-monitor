'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const topologyMotion = require('../../src/electron/renderer/dashboard/topologyMotion');

// Just enough DOM: boxes with a height, a parent and a record of what was animated.
function element(classes, { height = 0, children = [] } = {}) {
  const el = {
    classes: new Set(classes.split(' ')), height, children, connected: true, style: {}, played: [], removed: [],
    get isConnected() { return this.connected; },
    classList: { add: (name) => el.classes.add(name) },
    matches: (selector) => el.classes.has(selector.slice(1)),
    contains: (other) => other === el || children.some((child) => child.contains(other)),
    querySelector: () => null,
    querySelectorAll: () => [],
    removeAttribute: (name) => el.removed.push(name),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: el.height }),
    remove() { el.connected = false; },
    animate(frames, options) {
      const animation = { frames, options, effect: { target: el }, playState: 'running', finished: new Promise(() => {}), cancel() { this.playState = 'idle'; } };
      el.played.push(animation);
      return animation;
    }
  };
  return el;
}

function flow(t, { enabled = true } = {}) {
  const canvas = Object.assign(element('dash-topo-canvas'), { columns: '100px 100px 120px 90px', gap: '40px' });
  const card = element('topo-node', { height: 48 });
  const chip = element('topo-node', { height: 24 });
  const column = element('dash-topo-col--subagents', { height: 200, children: [chip] });
  const appended = [];
  const frame = element('dash-activity-col', { height: 300 });
  const root = Object.assign(element('dash-topo-wrap'), {
    querySelector: (selector) => (selector === '.dash-topo-canvas' ? canvas : column.connected ? column : null),
    querySelectorAll: () => [card, column, chip],
    append: (el) => { el.connected = true; appended.push(el); }
  });
  const original = globalThis.getComputedStyle;
  globalThis.getComputedStyle = (el) => ({ gridTemplateColumns: el.columns, columnGap: el.gap, opacity: '1' });
  t.after(() => { globalThis.getComputedStyle = original; });
  return { frame, canvas, card, chip, column, appended, motion: topologyMotion.create({ root, frame, enabled: () => enabled }) };
}

test('Live Flow glides from the drawn sizes to the new ones and fades the removed column once', (t) => {
  const { frame, canvas, card, chip, column, appended, motion } = flow(t);
  const from = motion.capture();
  Object.assign(canvas, { columns: '130px 130px 160px', gap: '60px' });
  Object.assign(frame, { height: 400 });
  Object.assign(card, { height: 30 });
  column.connected = false;
  chip.connected = false;
  motion.play(from);

  assert.deepEqual(frame.played[0].frames.map((frame) => frame.height), ['300px', '400px']);
  assert.deepEqual(card.played[0].frames.map((frame) => frame.height), ['48px', '30px']);
  assert.deepEqual(canvas.played[0].frames.map((frame) => frame.gridTemplateColumns), ['100px 100px 120px', '130px 130px 160px']);
  assert.deepEqual(appended, [column], 'its cards leave with the column, not beside it');
  assert.ok(column.inert && column.removed.includes('data-key'));
  assert.equal(motion.isRunning(), true);

  motion.dropLeaving();
  assert.equal(column.connected, false);
  motion.capture();
  assert.equal(motion.isRunning(), false, 'a new update measures final sizes');
});

test('expanding Live Flow takes over a view switch at the current frame height', (t) => {
  const { frame, motion } = flow(t);
  motion.playHeight(210);
  frame.height = 270;
  const from = motion.capture();
  assert.equal(frame.played[0].playState, 'idle');
  frame.height = 600;
  motion.play(from);
  assert.deepEqual(frame.played[1].frames.map(key => key.height), ['270px', '600px']);
  assert.equal(motion.captureHeight(), 600);
  assert.equal(frame.played[1].playState, 'idle');
});

test('Live Flow changes size at once when motion is off, and stays still when nothing changed', (t) => {
  const off = flow(t, { enabled: false });
  const from = off.motion.capture();
  off.frame.height = 400;
  off.column.connected = false;
  off.motion.play(from);
  assert.deepEqual([off.frame.played, off.appended], [[], []]);

  const same = flow(t);
  same.motion.play(same.motion.capture());
  assert.deepEqual([same.frame.played, same.canvas.played, same.card.played, same.appended], [[], [], [], []]);
});

test('Dashboard heights keep a running glide across redraws and reverse from the visible size', () => {
  const heights = require('../../src/electron/renderer/dashboard/heightMotion');
  const stage = { scrollTop: 220 };
  const motion = heights.create(() => true, stage);
  const card = element('card');
  card.offsetHeight = 460;
  const list = element('list');
  list.offsetHeight = 330;
  const settle = motion.capture(card, list);
  card.offsetHeight = 150;
  stage.scrollTop = 10;
  settle();
  assert.equal(stage.scrollTop, 220, 'measuring the end of a shrinking page must not jump the viewport');
  assert.equal(list.played.length, 0);
  const [glide] = card.played;
  assert.deepEqual(glide.frames.map(frame => frame.height), ['460px', '150px']);
  assert.equal(glide.options.duration, 360);
  assert.equal(glide.options.easing, 'cubic-bezier(0.4, 0, 0.2, 1)');

  card.offsetHeight = 310;
  const redraw = motion.capture(card);
  const replacement = element('replacement');
  Object.defineProperty(replacement, 'offsetHeight', { get: () => glide.effect.target === replacement ? 280 : replacement.height });
  replacement.height = 150;
  redraw(replacement);
  assert.equal(glide.effect.target, replacement);
  assert.equal(replacement.played.length, 0, 'same destination keeps the original clock');
  const reverse = motion.capture(replacement);
  replacement.height = 460;
  reverse();
  assert.equal(glide.playState, 'idle');
  assert.deepEqual(replacement.played[0].frames.map(frame => frame.height), ['280px', '460px']);
});

test('a grid redraw measures both cards before resuming either height animation', () => {
  const motion = require('../../src/electron/renderer/dashboard/heightMotion').create(() => true);
  const cards = [element('left'), element('right')];
  for (const card of cards) card.offsetHeight = 300;
  const settle = motion.capture(...cards);
  for (const card of cards) card.offsetHeight = 500;
  settle();
  const effects = cards.map(card => card.played[0].effect);
  for (const card of cards) {
    // A still-animated neighbour would stretch the entire row.
    Object.defineProperty(card, 'offsetHeight', { get: () => effects.some(e => e.target) ? 380 : 500 });
  }
  motion.capture(...cards)();
  cards.forEach((card, i) => {
    assert.equal(card.played.length, 1);
    assert.equal(effects[i].target, card);
  });
});

test('Dashboard height changes skip hidden cards and avoid measuring with reduced motion', () => {
  const heights = require('../../src/electron/renderer/dashboard/heightMotion');
  const card = element('card');
  card.offsetHeight = 0;
  const settle = heights.create(() => true).capture(card);
  card.offsetHeight = 220;
  settle();
  assert.equal(card.played.length, 0);
  assert.equal(heights.create(() => false).capture(null), undefined);
});
