'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const domApi = require('../../src/electron/renderer/domReconcile');
const { Element } = require('../helpers/notchPanel');

// Mirrors renderActivityAgents: the line repaints its own children in place.
function line(document, count, island) {
  const p = new Element('p', document);
  p.className = 'gh-contrib-summary gh-contrib-agents';
  if (island) p.setAttribute('data-dom-island', 'activity-agents');
  paint(document, p, count);
  return p;
}
function paint(document, p, count) {
  const dot = new Element('span', document); dot.className = 'gh-contrib-agent-live';
  const label = new Element('span', document); label.className = 'gh-contrib-agent-count'; label.textContent = `${count} active agents`;
  const marks = new Element('span', document); marks.className = 'gh-contrib-agent-marks';
  p.replaceChildren(dot, label, marks);
}

test('the in-place repainted agents line keeps one set of children across Home renders', () => {
  const document = { activeElement: null };
  const root = new Element('div', document);
  const dom = domApi.create();
  dom.reconcileChildren(root, [line(document, 2, true)]);
  const live = root.children[0];
  for (const count of [3, 4, 5]) {
    const next = line(document, count, true);
    paint(document, live, count); // what renderHomeTrendsModule and the status timer do
    dom.reconcileChildren(root, [next]);
    assert.equal(root.children[0], live);
    assert.equal(live.children.length, 3);
    assert.equal(live.children[1].textContent, `${count} active agents`);
  }
});
