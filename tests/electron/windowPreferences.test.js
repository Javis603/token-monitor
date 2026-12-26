// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { desktopSettings } = require('../fixtures/desktopSettings');
const {
  clampZoom, normalizeTrayContent, normalizeWindowPatch, readWindowPreferences
} = require('../../src/electron/settings/windowPreferences.mts');

test('legacy topmost flags override the startup default only without an explicit window mode', () => {
  for (const alwaysOnTop of [false, true]) {
    const defaults = desktopSettings({ TOKEN_MONITOR_ALWAYS_ON_TOP: alwaysOnTop ? '0' : '1' });
    const legacy = readWindowPreferences({ ...defaults, alwaysOnTop }, { alwaysOnTop });
    assert.equal(legacy.windowBehavior, alwaysOnTop ? 'floating' : 'normal');
    assert.equal(legacy.alwaysOnTop, alwaysOnTop);
    const saved = { alwaysOnTop, windowBehavior: ' Desktop ' };
    const explicit = readWindowPreferences({ ...defaults, ...saved }, saved);
    assert.equal(explicit.windowBehavior, 'desktop');
    assert.equal(explicit.alwaysOnTop, false);
  }
});

test('window edits select a mode without leaking unrelated fields or overwriting native maximization', () => {
  const current = Object.freeze({ ...desktopSettings(), windowMaximized: true });
  const patch = Object.freeze({
    alwaysOnTop: false, windowMaximized: false, keepAboveTaskbar: 'yes',
    glassOpacity: 999, deviceId: 'forged', secret: 'fixture'
  });
  const changed = normalizeWindowPatch(current, patch);
  assert.equal(changed.windowBehavior, 'normal');
  assert.equal(changed.windowMaximized, true);
  assert.equal(changed.keepAboveTaskbar, true);
  for (const key of ['glassOpacity', 'deviceId', 'secret']) assert.equal(Object.hasOwn(changed, key), false);
  assert.equal(normalizeWindowPatch(current, { ...patch, windowBehavior: 'floating' }).alwaysOnTop, true);
  assert.equal(normalizeWindowPatch(current, { windowBehavior: 'desktop' }).alwaysOnTop, false);
});

test('disabling the tray keeps a way back to the window on startup and on partial edits', () => {
  const saved = { showTrayIcon: 'off', trayMode: true, hideAppIcon: true };
  const current = { ...desktopSettings(), trayMode: true, hideAppIcon: true };
  for (const result of [
    readWindowPreferences({ ...current, ...saved }, saved),
    normalizeWindowPatch(current, { showTrayIcon: false })
  ]) {
    assert.equal(result.showTrayIcon, false);
    assert.equal(result.trayMode, false);
    assert.equal(result.hideAppIcon, false);
  }
  const retained = normalizeWindowPatch(current, { showTrayIcon: null });
  assert.ok(retained.showTrayIcon && retained.trayMode && retained.hideAppIcon);
});

test('bubble migration respects explicit disablement and the saved trigger', () => {
  const defaults = desktopSettings();
  const saved = { edgeDrawerEnabled: true, floatingBubbleEnabled: null, floatingBubbleTrigger: 'hover' };
  const recovered = readWindowPreferences({ ...defaults, ...saved }, saved);
  assert.equal(recovered.floatingBubbleEnabled, true);
  assert.equal(recovered.floatingBubbleTrigger, 'hover');
  const disabled = { ...saved, floatingBubbleEnabled: false, floatingBubbleTrigger: 'unknown' };
  const result = readWindowPreferences({ ...defaults, ...disabled }, disabled);
  assert.equal(result.floatingBubbleEnabled, false);
  assert.equal(result.floatingBubbleTrigger, 'click');
  assert.equal(Object.hasOwn(result, 'edgeDrawerEnabled'), false);
});

test('tray and bubble layouts stay independent through a partial edit and reload', () => {
  const edit = normalizeWindowPatch(desktopSettings(), {
    trayContent: 'custom', floatingBubbleContent: 'custom',
    trayCustomLayout: { items: [{ type: 'text', metric: 'tokens' }] },
    floatingBubbleCustomLayout: { items: [{ type: 'text', metric: 'cost' }] },
    windowToggleShortcut: ' CmdOrCtrl + shift + m ', showTrayProviderBadge: 'yes'
  });
  const saved = { ...edit, ...normalizeWindowPatch(edit, { keepAboveTaskbar: true }) };
  const reload = readWindowPreferences(saved, saved);
  assert.equal(reload.windowToggleShortcut, 'CommandOrControl+Shift+M');
  assert.equal(reload.showTrayProviderBadge, true);
  assert.equal(reload.trayCustomLayout.items[0].metric, 'tokens');
  assert.equal(reload.floatingBubbleCustomLayout.items[0].metric, 'cost');
  assert.deepEqual(reload.trayCustomLayout, edit.trayCustomLayout);
  assert.deepEqual(reload.floatingBubbleCustomLayout, edit.floatingBubbleCustomLayout);
  assert.equal(normalizeWindowPatch(saved, { windowToggleShortcut: '' }).windowToggleShortcut, '');
});

test('menu selections preserve the previous content while invalid edits use surface defaults', () => {
  const next = normalizeWindowPatch(desktopSettings(), { trayContent: 'unknown', floatingBubbleContent: 'unknown' });
  assert.equal(next.trayContent, 'tokens');
  assert.equal(next.floatingBubbleContent, 'icon');
  assert.equal(normalizeTrayContent('unknown', 'costMonth'), 'costMonth');
  assert.equal(normalizeTrayContent(' barsWeekly '), 'barsWeekly');
});

test('zoom edits and direct window zoom use the same bounds and precision', () => {
  for (const [input, expected] of [[0, 0.7], [0.876, 0.88], [3, 1.6], [NaN, 1]]) {
    assert.equal(clampZoom(input), expected);
    assert.equal(normalizeWindowPatch(desktopSettings(), { zoomFactor: input }).zoomFactor, expected);
  }
});

test('Windows tray hibernation is opt-in and persists as a window preference', () => {
  const defaults = desktopSettings();
  assert.equal(readWindowPreferences(defaults, {}).windowsTrayHibernate, false);
  const saved = { ...defaults, ...normalizeWindowPatch(defaults, { windowsTrayHibernate: true }) };
  assert.equal(readWindowPreferences(saved, saved).windowsTrayHibernate, true);
  assert.equal(normalizeWindowPatch(saved, {}).windowsTrayHibernate, true);
  assert.equal(normalizeWindowPatch(saved, { windowsTrayHibernate: false }).windowsTrayHibernate, false);
});
