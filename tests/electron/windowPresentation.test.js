// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { applyBubbleProfile, applyDashboardProfile, applyWidgetProfile, planWindowTransition } =
  require('../../src/electron/windowPresentation.mts');
const { normalizeTrayModeSettings } = require('../../src/electron/trayModeSettings.mts');
const { readWindowPreferences, normalizeWindowPatch } = require('../../src/electron/settings/windowPreferences.mts');
const { desktopSettings } = require('../fixtures/desktopSettings');

function fixture() {
  /** @type {unknown[][]} */
  const calls = [];
  /** @param {string} name */
  const record = name => (/** @type {unknown[]} */ ...args) => { calls.push([name, ...args]); };
  const win = {
    setAlwaysOnTop: record('top'), setMovable: record('movable'), setResizable: record('resizable'),
    setIgnoreMouseEvents: record('ignore'), setFocusable: record('focusable'), setSkipTaskbar: record('skip'),
    setMinimumSize: record('min'), setMaximumSize: record('max'), blur: record('blur')
  };
  return { calls, win };
}

for (const platform of /** @type {const} */ (['win32', 'darwin', 'linux'])) {
  test(platform + ' applies the right native level and controls to each window', () => {
    const { calls, win } = fixture();
    const level = platform === 'win32' ? 'screen-saver' : 'floating';
    const settings = desktopSettings({}, platform);
    for (const mode of ['normal', 'desktop', 'floating']) {
      const profile = [['top', mode === 'floating', level], ['movable', mode !== 'desktop'], ['resizable', mode !== 'desktop']];
      applyWidgetProfile(win, { ...settings, windowBehavior: mode, hideAppIcon: true }, platform);
      assert.deepEqual(calls.splice(0), [...profile, ['ignore', false], ['focusable', true], ['skip', true]]);
      applyDashboardProfile(win, mode, platform);
      assert.deepEqual(calls.splice(0), profile);
    }
    applyDashboardProfile(win, 'invalid', platform);
    assert.deepEqual(calls.splice(0), [['top', false, level], ['movable', true], ['resizable', true]]);
    applyBubbleProfile(win, { width: 54, height: 36 }, platform);
    assert.deepEqual(calls, [['min', 54, 36], ['max', 54, 36], ['resizable', false], ['top', true, level], ['skip', true]]);
  });
}

test('desktop click-through persists and needs a visible Windows tray to stay active', () => {
  const { calls, win } = fixture();
  const defaults = desktopSettings({}, 'win32');
  const saved = { ...defaults, windowBehavior: 'desktop', desktopClickThrough: true };
  const enabled = { ...saved, ...readWindowPreferences(saved, saved) };
  const disabled = { ...enabled, ...normalizeWindowPatch(enabled, { desktopClickThrough: false }) };
  assert.equal(defaults.desktopClickThrough, false);
  assert.equal(enabled.desktopClickThrough, true);
  assert.equal(disabled.windowBehavior, 'desktop');
  assert.equal(planWindowTransition(enabled, disabled, 'win32').main, true);
  assert.equal(planWindowTransition(enabled, { ...enabled, showTrayIcon: false }, 'win32').main, true);
  for (const [settings, platform, trayAvailable, expected] of /** @type {const} */ ([
    [enabled, 'win32', true, true],
    [enabled, 'win32', false, false],
    [{ ...enabled, showTrayIcon: false }, 'win32', true, false],
    [{ ...enabled, trayMode: true }, 'win32', true, false],
    [{ ...enabled, windowBehavior: 'normal' }, 'win32', true, false],
    [enabled, 'darwin', true, false],
    [disabled, 'win32', true, false]
  ])) {
    applyWidgetProfile(win, settings, platform, trayAvailable);
    assert.deepEqual(calls.splice(0).find(([name]) => name === 'ignore'), ['ignore', expected]);
  }
});

test('all supported tray and widget combinations reach the same state as applying a fresh window profile', () => {
  const settings = desktopSettings();
  const flags = [true, false];
  const states = [];
  for (const windowBehavior of ['floating', 'normal', 'desktop']) {
    for (const tray of [{ showTrayIcon: false }, {}, { hideAppIcon: true }, { trayMode: true }, { trayMode: true, hideAppIcon: true }]) {
      for (const floatingBubbleEnabled of flags) {
        for (const keepAboveTaskbar of flags) {
          states.push({ ...settings, windowBehavior, floatingBubbleEnabled, keepAboveTaskbar, ...normalizeTrayModeSettings(tray) });
        }
      }
    }
  }
  for (const previous of states) {
    for (const next of states) {
      const change = planWindowTransition(previous, next, 'win32');
      const reapply = change.main || change.trayModeChanged;
      assert.equal(reapply ? next.windowBehavior : previous.windowBehavior, next.windowBehavior);
      const taskbar = reapply || change.taskbarEntry ? next : previous;
      assert.equal(taskbar.trayMode || taskbar.hideAppIcon, next.trayMode || next.hideAppIcon);
      const keeper = reapply || change.taskbarKeeper ? next : previous;
      assert.equal(keeper.keepAboveTaskbar && keeper.windowBehavior === 'floating',
        next.keepAboveTaskbar && next.windowBehavior === 'floating');
      const bubble = change.bubble ? next : previous;
      assert.equal(bubble.floatingBubbleEnabled && !bubble.trayMode && bubble.windowBehavior !== 'desktop',
        next.floatingBubbleEnabled && !next.trayMode && next.windowBehavior !== 'desktop');
    }
  }
});
