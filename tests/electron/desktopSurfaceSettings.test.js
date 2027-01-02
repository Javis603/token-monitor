// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { desktopSettings } = require('../fixtures/desktopSettings');
const {
  edgeDockMenuPatch, normalizeEdgeDockPreferences, normalizeNotchPreferences, notchMenuPatch
} = require('../../src/electron/settings/desktopSurfaces.mts');

test('desktop surface settings cover both surfaces without forwarding unrelated keys', () => {
  const defaults = desktopSettings();
  const saved = Object.freeze({ ...defaults, unrelated: 'private' });
  const values = { ...normalizeNotchPreferences(saved), ...normalizeEdgeDockPreferences(saved) };
  assert.deepEqual(Object.keys(values).sort(), Object.keys(defaults).filter(key => /^(notch|edgeDock)/.test(key)).sort());
  assert.deepEqual({ ...normalizeNotchPreferences(values), ...normalizeEdgeDockPreferences(values) }, values);
});

test('an omitted list survives edits, an empty list hides items and null restores automatic items', () => {
  const items = [{ type: 'plugin', ref: 'demo/view' }];
  const saved = Object.freeze({ notchItems: items, edgeDockItems: items, notchPluginPages: ['demo/view'], notchBuiltinPages: ['home'] });
  const notch = normalizeNotchPreferences(saved, { notchHaptic: false });
  assert.deepEqual(notch.notchItems, items);
  assert.deepEqual(notch.notchPluginPages, ['demo/view']);
  assert.deepEqual(normalizeEdgeDockPreferences(saved, {}).edgeDockItems, items);
  assert.deepEqual(normalizeEdgeDockPreferences(saved, { edgeDockItems: [] }).edgeDockItems, []);
  assert.deepEqual(normalizeNotchPreferences(saved, { notchItems: [] }).notchItems, []);
  assert.equal(normalizeEdgeDockPreferences(saved, { edgeDockItems: null }).edgeDockItems, null);
  const reset = normalizeNotchPreferences(saved, { notchItems: null, notchPluginPages: null, notchBuiltinPages: null });
  assert.equal(reset.notchItems, null);
  assert.deepEqual(reset.notchPluginPages, []);
  assert.deepEqual(reset.notchBuiltinPages, ['home']);
});

test('only saved settings can supply native display placements and a floating position', () => {
  const saved = normalizeEdgeDockPreferences({
    edgeDockDisplayPlacements: { '-3': { side: 'left', offset: 2, floatingX: -2 }, invalid: {} },
    edgeDockDisplayId: ' -3 ', edgeDockSide: 'left', edgeDockFloatingX: 0.6, edgeDockAllDisplaysSide: 'right'
  });
  assert.deepEqual(saved.edgeDockDisplayPlacements, { '-3': { side: 'left', offset: 1, floatingX: 0 } });
  assert.equal(saved.edgeDockDisplayId, '-3');
  const edited = normalizeEdgeDockPreferences(Object.freeze(saved), {
    edgeDockDisplayPlacements: {}, edgeDockFloatingX: 0, edgeDockAllDisplaysSide: 'left', edgeDockOffset: 0.9
  });
  assert.deepEqual(edited, { ...saved, edgeDockOffset: 0.9 });
});

test('an edge dock that was never moved has no saved offset, also when an earlier version filled in 0.3', () => {
  const load = (/** @type {any} */ value, side = 'right') => normalizeEdgeDockPreferences({ edgeDockOffset: value, edgeDockSide: side }).edgeDockOffset;
  assert.equal(desktopSettings().edgeDockOffset, null);
  for (const value of [undefined, null, '', 'x', 0.3]) assert.equal(load(value), null, String(value));
  assert.equal(load(0.3, 'left'), null);
  for (const value of [0, 0.31, 1]) assert.equal(load(value), value);
  // Earlier versions had no top or bottom edge, so there 0.3 is where it was dropped.
  for (const side of ['top', 'bottom']) {
    assert.equal(load(0.3, side), 0.3);
    assert.equal(load(null, side), null);
  }
  const dropped = Object.freeze({ edgeDockOffset: 0.3, edgeDockSide: 'left' });
  assert.equal(normalizeEdgeDockPreferences(dropped, { edgeDockHaptic: false }).edgeDockOffset, 0.3, 'an edit is not a load');
});

test('a side selection targets the new display mode and preserves the other mode', () => {
  const single = normalizeEdgeDockPreferences({ edgeDockSide: 'left', edgeDockFloatingX: 0.6 });
  const all = normalizeEdgeDockPreferences(single, { edgeDockAllDisplays: true, edgeDockSide: 'right' });
  assert.deepEqual(all, { ...single, edgeDockAllDisplays: true, edgeDockAllDisplaysSide: 'right' });
  assert.deepEqual(normalizeEdgeDockPreferences(all, { edgeDockSide: null }), all);
  assert.deepEqual(edgeDockMenuPatch(all, { edgeDockSide: 'left' }), { edgeDockAllDisplaysSide: 'left' });
  const restored = normalizeEdgeDockPreferences(all, { edgeDockAllDisplays: false });
  assert.deepEqual(restored, { ...single, edgeDockAllDisplaysSide: 'right' });
  const docked = { ...restored, edgeDockFloatingX: null };
  assert.deepEqual(normalizeEdgeDockPreferences(restored, { edgeDockSide: 'left' }), docked);
  assert.deepEqual(normalizeEdgeDockPreferences(restored, { edgeDockSide: null }), docked);
  assert.deepEqual({ ...restored, ...edgeDockMenuPatch(restored, { edgeDockSide: 'left' }) }, docked);
});

test('tray commands only update the settings offered by the menu', () => {
  assert.deepEqual(notchMenuPatch({ notchEnabled: 'yes', notchHoverAction: 'unknown', notchItems: [] }),
    { notchEnabled: true, notchHoverAction: 'peek' });
  assert.deepEqual(edgeDockMenuPatch({}, { edgeDockEnabled: 'off', edgeDockMode: 'unknown', edgeDockItems: [] }),
    { edgeDockEnabled: false, edgeDockMode: 'autoHide' });
});

test('Notch and Edge Dock keep their own material and scale preferences', () => {
  const saved = {
    notchStyle: 'black', notchCustomScale: -1, edgeDockMacBackdrop: 'liquid-glass-clear',
    edgeDockWindowsBackdrop: 'host-backdrop', edgeDockCustomScale: 99
  };
  const dock = normalizeEdgeDockPreferences(saved);
  assert.equal(dock.edgeDockMacBackdrop, 'liquid-glass-clear');
  assert.equal(dock.edgeDockWindowsBackdrop, 'host-backdrop');
  assert.equal(dock.edgeDockCustomScale, 1.5);
  const notch = normalizeNotchPreferences(saved);
  assert.equal(notch.notchStyle, 'black');
  assert.equal(notch.notchCustomScale, 0.75);
  assert.equal(normalizeNotchPreferences(saved, { notchStyle: 'transparent' }).notchStyle, 'inherit');
  const edited = normalizeEdgeDockPreferences(dock, { edgeDockMacBackdrop: 'transparent', edgeDockWindowsBackdrop: 'mica' });
  assert.equal(edited.edgeDockMacBackdrop, 'transparent');
  assert.equal(edited.edgeDockWindowsBackdrop, 'inherit');
});

test('all four edges survive saving in both display modes, and older saves keep theirs', () => {
  for (const side of ['left', 'right', 'top', 'bottom']) {
    const single = normalizeEdgeDockPreferences({ edgeDockSide: 'right', edgeDockFloatingX: 0.4 }, { edgeDockSide: side });
    assert.deepEqual([single.edgeDockSide, single.edgeDockFloatingX], [side, null]);
    assert.deepEqual(edgeDockMenuPatch({ edgeDockAllDisplays: true }, { edgeDockSide: side }), { edgeDockAllDisplaysSide: side });
    const saved = { 7: { side, offset: 0.25, floatingX: null } };
    assert.deepEqual(normalizeEdgeDockPreferences({ edgeDockDisplayPlacements: saved }).edgeDockDisplayPlacements, saved);
  }
  assert.equal(normalizeEdgeDockPreferences({ edgeDockSide: 'middle' }).edgeDockSide, 'right');
});
