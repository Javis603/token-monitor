'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { appActivationAction, strayShowAction } = require('../../src/electron/trayModeSettings');

const main = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'electron', 'main.js'), 'utf8');
const app = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'electron', 'renderer', 'app.js'), 'utf8');

test('app activation and relaunch never open the tray popover', () => {
  assert.equal(appActivationAction({ showTrayIcon: true, trayMode: true }), 'ignore');
  assert.equal(appActivationAction({ showTrayIcon: true, trayMode: false }), 'focusWindow');
  // Without a tray icon tray mode cannot hold, so activation must still reach the window.
  assert.equal(appActivationAction({ showTrayIcon: false, trayMode: true }), 'focusWindow');
  const activate = main.slice(main.indexOf("app.on('activate'"), main.indexOf("app.on('activate'") + 400);
  assert.match(activate, /appActivationAction\(settings\) === 'ignore'\) return;/);
  const relaunch = main.slice(main.indexOf("app.on('second-instance'"), main.indexOf("app.on('second-instance'") + 300);
  assert.match(relaunch, /secondInstanceAction\(settings, argv\);\n\s+if \(action === 'ignore'\) return;/);
});

test('a show outside the open popover is hidden again in tray mode', () => {
  assert.equal(strayShowAction({ trayMode: true, popoverOpen: false }), 'hide');
  assert.equal(strayShowAction({ trayMode: true, popoverOpen: true }), 'allow');
  assert.equal(strayShowAction({ trayMode: false, popoverOpen: false }), 'allow');
  assert.equal(strayShowAction({ trayMode: true, popoverOpen: false, quitting: true }), 'allow');
});

test('only showPopover opens the popover and every hide closes it', () => {
  const show = main.slice(main.indexOf('function showPopover('), main.indexOf('function hidePopover('));
  assert.ok(show.indexOf('popoverOpen = true;') >= 0 && show.indexOf('popoverOpen = true;') < show.indexOf('mainWindow.show();'));
  const hide = main.slice(main.indexOf('function hidePopover('), main.indexOf('function togglePopover('));
  assert.match(hide, /popoverOpen = false;/);
  assert.match(main, /win\.on\('hide', \(\) => \{ if \(win === mainWindow\) popoverOpen = false; \}\);/);
  assert.match(main, /strayShowAction\(\{ trayMode: Boolean\(settings\?\.trayMode\), popoverOpen, quitting: quitRequested \}\) !== 'hide'\) return;\n\s+console\.log\([^)]*\);\n\s+pluginWindowActions\.hide\(win\);/);
  // popoverOpen is assigned nowhere else.
  assert.equal((main.match(/popoverOpen = true;/g) || []).length, 1);
});

test('Escape closes the tray popover when nothing inside used it', () => {
  const start = app.indexOf("window.addEventListener('keydown', (event) => {\n  if (event.key !== 'Escape' || event.defaultPrevented");
  assert.ok(start > 0);
  const handler = app.slice(start, start + 500);
  assert.match(handler, /state\.settings\?\.trayMode !== true\) return;/);
  assert.match(handler, /isSettingsPanelOpen\(\) \|\| state\.openSession \|\| state\.periodMenuOpen/);
  assert.match(handler, /window\.tokenMonitor\.close\(\);/);
});
