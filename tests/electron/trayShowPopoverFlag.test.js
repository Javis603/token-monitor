'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const {
  SHOW_POPOVER_FLAG,
  appActivationAction,
  secondInstanceAction
} = require('../../src/electron/trayModeSettings');

const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
const section = (first, next) => main.slice(main.indexOf(first), main.indexOf(next, main.indexOf(first)));
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

test('only a relaunch carrying --show-popover opens the tray popover', () => {
  const tray = { showTrayIcon: true, trayMode: true };
  assert.equal(SHOW_POPOVER_FLAG, '--show-popover');
  assert.equal(secondInstanceAction(tray, ['/Applications/Token Monitor.app/Contents/MacOS/Token Monitor', '--show-popover']), 'showPopover');
  assert.equal(secondInstanceAction(tray, ['/Applications/Token Monitor.app/Contents/MacOS/Token Monitor']), 'ignore');
  assert.equal(secondInstanceAction(tray, undefined), 'ignore');
  assert.equal(secondInstanceAction(tray, '--show-popover'), 'ignore');
  // Outside tray mode a relaunch keeps focusing the window, flag or not.
  assert.equal(secondInstanceAction({ showTrayIcon: true, trayMode: false }, ['x', '--show-popover']), 'focusWindow');
  // Plain app activation stays ignored in tray mode; the flag is the only way in.
  assert.equal(appActivationAction(tray), 'ignore');
});

function fixture(settings) {
  const app = new EventEmitter();
  const calls = [];
  app.focus = (options) => calls.push(['focus', JSON.stringify(options)]);
  const context = vm.createContext({
    app, setImmediate, settings, secondInstanceAction,
    quitRequested: false, screenUiSuspended: false,
    process: { platform: 'darwin' },
    showPopover: (...args) => calls.push(['showPopover', ...args]),
    focusExistingWindow: () => calls.push(['focusExistingWindow'])
  });
  vm.runInContext(section("app.on('second-instance'", "app.on('window-all-closed'"), context);
  return { app, calls, context };
}

test('the second-instance handler shows the popover for the flag and ignores other relaunches', async () => {
  const { app, calls } = fixture({ showTrayIcon: true, trayMode: true });
  app.emit('second-instance', {}, ['Token Monitor']);
  app.emit('second-instance');
  await nextTurn();
  assert.deepEqual(calls, []);
  app.emit('second-instance', {}, ['Token Monitor', '--show-popover']);
  await nextTurn();
  assert.deepEqual(calls, [['focus', '{"steal":true}'], ['showPopover']]);
});

test('a flagged relaunch respects quit and screen suspension', async () => {
  for (const flag of ['quitRequested', 'screenUiSuspended']) {
    const { app, calls, context } = fixture({ showTrayIcon: true, trayMode: true });
    app.emit('second-instance', {}, ['Token Monitor', '--show-popover']);
    context[flag] = true;
    await nextTurn();
    assert.deepEqual(calls, []);
  }
});

test('outside tray mode a relaunch still focuses the window', async () => {
  const { app, calls } = fixture({ showTrayIcon: true, trayMode: false });
  app.emit('second-instance', {}, ['Token Monitor', '--show-popover']);
  await nextTurn();
  assert.deepEqual(calls, [['focusExistingWindow']]);
});
