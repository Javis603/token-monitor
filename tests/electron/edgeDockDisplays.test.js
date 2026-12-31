'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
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
