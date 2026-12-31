'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { edgeDockDisplayChoices } = require('../../src/electron/edgeDock/displays');
const { normalizeEdgeDockPreferences } = require('../../src/electron/settings/desktopSurfaces.mts');

const display = (id, x, y, label) => ({ id, label, bounds: { x, y, width: 1920, height: 1080 } });

test('display choices run left to right and mark the primary one', () => {
  const primary = display(7, 0, 0, 'Laptop');
  const displays = [primary, display(9, 1920, 0, 'Same'), display(8, -1920, 0, 'Same'), display(4, 1920, -1080, undefined)];
  const screen = { getAllDisplays: () => displays, getPrimaryDisplay: () => primary };
  assert.deepEqual(edgeDockDisplayChoices(screen), [
    { id: '8', label: 'Same', primary: false },
    { id: '7', label: 'Laptop', primary: true },
    { id: '4', label: '', primary: false },
    { id: '9', label: 'Same', primary: false }
  ]);
  assert.equal(displays[0], primary, 'the system list is left in its own order');
});

test('a chosen display is saved without touching the rest of the placement', () => {
  const saved = normalizeEdgeDockPreferences({ edgeDockSide: 'top', edgeDockOffset: 0.5, edgeDockDisplayId: '7' });
  assert.deepEqual(normalizeEdgeDockPreferences(saved, { edgeDockDisplayId: '8' }), { ...saved, edgeDockDisplayId: '8' });
});

test('the display list follows connected displays and keeps the saved choice', () => {
  const app = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  const source = app.slice(app.indexOf('function syncEdgeDockDisplayInput()'), app.indexOf('async function refreshEdgeDockDisplays()'));
  const row = { hidden: false, classList: { toggle(_name, value) { row.hidden = value; } } };
  const select = { options: [], value: '', replaceChildren(...options) { this.options = options; } };
  const left = { id: '8', label: 'Same', primary: false };
  const main = { id: '7', label: '', primary: true };
  const state = { settings: { edgeDockAllDisplays: false, edgeDockDisplayId: '8' } };
  const context = vm.createContext({ state, els: { edgeDockDisplayInput: select, edgeDockDisplayRow: row },
    document: { createElement: () => ({}) }, t: (key, params) => `${key.split('.').at(-1)}(${Object.values(params)})` });
  const show = (displays) => {
    state.edgeDockDisplays = displays;
    vm.runInContext(`${source}; syncEdgeDockDisplayInput()`, context);
  };
  show([main]);
  assert.equal(row.hidden, true);
  assert.equal(select.value, '7', 'the Dock waits on the primary display');
  show([left, main]);
  assert.equal(row.hidden, false);
  assert.equal(select.value, '8');
  assert.deepEqual(select.options.map(option => option.textContent), ['1. Same', 'edgeDockDisplayPrimary(edgeDockDisplayUnnamed(2))']);
  const { options } = select;
  show([left, main]);
  assert.equal(select.options, options, 'an unchanged list is not rebuilt');
  state.settings.edgeDockAllDisplays = true;
  show([left, main]);
  assert.equal(row.hidden, true);
  assert.equal(state.settings.edgeDockDisplayId, '8');
});
