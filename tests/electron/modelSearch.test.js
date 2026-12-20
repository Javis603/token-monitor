'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
const start = app.indexOf('function renderRows(');
const end = app.indexOf('\nfunction ', start + 1);

test('Models filters its rows without touching the usage snapshot or other views', () => {
  const rows = [{ name: 'Claude Opus' }, { name: 'Qwen Local' }];
  const state = { breakdown: 'model', sessionSearchQuery: '  QWEN  ' };
  const stopAtPagination = new Error('Stop before building rows');
  const nodes = [];
  let visible;
  const context = {
    rows, state,
    els: { breakdown: {
      dataset: {}, replaceChildren() { nodes.length = 0; }, append(node) { nodes.push(node); }
    } },
    sessionSearchQuery: () => state.sessionSearchQuery.trim(),
    sessionSearchEmptyNode: query => ({ query }),
    breakdownPage(filtered) { visible = Array.from(filtered); throw stopAtPagination; },
    renderSessionPager() {}, renderProjectBreakdownFooter() {}, setSessionSearchStatus() {},
    t: key => key,
  };
  const render = () => vm.runInNewContext(`${app.slice(start, end)}\nrenderRows(rows);`, context);
  assert.throws(render, error => error === stopAtPagination);
  assert.deepEqual(visible, [rows[1]]);
  state.sessionSearchQuery = 'no match';
  render();
  assert.deepEqual(nodes, [{ query: 'no match' }]);
  state.breakdown = 'tool';
  assert.throws(render, error => error === stopAtPagination);
  assert.deepEqual(visible, rows);
  state.breakdown = 'model';
  state.sessionSearchQuery = '';
  assert.throws(render, error => error === stopAtPagination);
  assert.deepEqual(visible, rows);
});
