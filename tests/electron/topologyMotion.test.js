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
      const animation = { frames, options, playState: 'running', finished: new Promise(() => {}), cancel() { this.playState = 'idle'; } };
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
  const root = Object.assign(element('dash-topo-wrap', { height: 300 }), {
    querySelector: (selector) => (selector === '.dash-topo-canvas' ? canvas : column.connected ? column : null),
    querySelectorAll: () => [card, column, chip],
    append: (el) => { el.connected = true; appended.push(el); }
  });
  const original = globalThis.getComputedStyle;
  globalThis.getComputedStyle = (el) => ({ gridTemplateColumns: el.columns, columnGap: el.gap, opacity: '1' });
  t.after(() => { globalThis.getComputedStyle = original; });
  return { root, canvas, card, chip, column, appended, motion: topologyMotion.create({ root, enabled: () => enabled }) };
}

test('Live Flow glides from the drawn sizes to the new ones and fades the removed column once', (t) => {
  const { root, canvas, card, chip, column, appended, motion } = flow(t);
  const from = motion.capture();
  Object.assign(canvas, { columns: '130px 130px 160px', gap: '60px' });
  Object.assign(root, { height: 400 });
  Object.assign(card, { height: 30 });
  column.connected = false;
  chip.connected = false;
  motion.play(from);

  assert.deepEqual(root.played[0].frames.map((frame) => frame.height), ['300px', '400px']);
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

test('Live Flow changes size at once when motion is off, and stays still when nothing changed', (t) => {
  const off = flow(t, { enabled: false });
  const from = off.motion.capture();
  off.root.height = 400;
  off.column.connected = false;
  off.motion.play(from);
  assert.deepEqual([off.root.played, off.appended], [[], []]);

  const same = flow(t);
  same.motion.play(same.motion.capture());
  assert.deepEqual([same.root.played, same.canvas.played, same.card.played, same.appended], [[], [], [], []]);
});
