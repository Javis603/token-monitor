'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { resettableSettingsDefaults } = require('../../src/electron/settings/defaults.mts');
const { desktopSettings } = require('../fixtures/desktopSettings');
const vm = require('node:vm');

const {
  limitWindowKey,
  limitsHistoryWindow,
  normalizeHistoryWindowKey,
  normalizeLimitsHistoryWindows,
  setLimitsHistoryWindow
} = require('../../src/shared/limits/usageItems');

const weekly = { kind: 'weekly', label: 'Weekly' };
const monthly = { kind: 'billing', label: 'Monthly', metric: 'credits', currency: 'USD' };
const weeklyKey = limitWindowKey(weekly);
const monthlyKey = limitWindowKey(monthly);
const monthlyMoneyKey = JSON.stringify([monthlyKey, 'USD']);

test('a remembered window is a window key, or a money window with its currency', () => {
  assert.equal(normalizeHistoryWindowKey(weeklyKey), weeklyKey);
  assert.equal(normalizeHistoryWindowKey(monthlyMoneyKey), monthlyMoneyKey);
  assert.equal(normalizeHistoryWindowKey(` ${weeklyKey} `), weeklyKey, 'a hand-edited value keeps its meaning');
});

test('anything the card could not have produced is refused', () => {
  assert.equal(normalizeHistoryWindowKey(''), '');
  assert.equal(normalizeHistoryWindowKey(undefined), '');
  assert.equal(normalizeHistoryWindowKey(42), '');
  assert.equal(normalizeHistoryWindowKey('["weekly"]'), '', 'a truncated window key is not a window');
  assert.equal(normalizeHistoryWindowKey(JSON.stringify(['nonsense', 'USD'])), '', 'the window half must be valid');
  assert.equal(normalizeHistoryWindowKey(JSON.stringify([weeklyKey, ''])), '', 'a money key needs its currency');
  assert.equal(normalizeHistoryWindowKey(JSON.stringify([weeklyKey, 'USD', 'extra'])), '');
  assert.equal(normalizeHistoryWindowKey(`[ ${JSON.stringify(weeklyKey)}, " USD " ]`), JSON.stringify([weeklyKey, 'USD']),
    'a hand-edited currency is trimmed into the key the card emits');
  assert.equal(normalizeHistoryWindowKey(`[ ${JSON.stringify(weeklyKey)}, "usd" ]`), JSON.stringify([weeklyKey, 'usd']),
    'case is kept: the card\'s own lowercase credits fallback is a real currency value');
  assert.equal(normalizeHistoryWindowKey('x'.repeat(401)), '');
});

test('the stored setting keeps one window per known provider', () => {
  assert.deepEqual(normalizeLimitsHistoryWindows({
    OpenCode: monthlyMoneyKey,
    commandcode: weeklyKey,
    notAProvider: weeklyKey,
    codex: 'nonsense',
    claude: undefined
  }), { opencode: monthlyMoneyKey, commandcode: weeklyKey });
  assert.deepEqual(normalizeLimitsHistoryWindows(null), {});
  assert.deepEqual(normalizeLimitsHistoryWindows([weeklyKey]), {}, 'an array is not a provider map');
});

test('reading and writing one provider leave the others alone', () => {
  const stored = { opencode: monthlyMoneyKey, codex: weeklyKey };
  assert.equal(limitsHistoryWindow(stored, 'OpenCode'), monthlyMoneyKey);
  assert.equal(limitsHistoryWindow(stored, 'commandcode'), '', 'a provider with no choice falls back to the card default');
  assert.equal(limitsHistoryWindow(stored, 'notAProvider'), '');

  assert.deepEqual(setLimitsHistoryWindow(stored, 'commandcode', weeklyKey),
    { opencode: monthlyMoneyKey, codex: weeklyKey, commandcode: weeklyKey });
  assert.deepEqual(setLimitsHistoryWindow(stored, 'opencode', weeklyKey),
    { opencode: weeklyKey, codex: weeklyKey }, 'a new choice replaces the previous one');
  assert.deepEqual(setLimitsHistoryWindow(stored, 'codex', ''), { opencode: monthlyMoneyKey },
    'an unusable key removes the entry instead of storing a default');
  assert.deepEqual(setLimitsHistoryWindow(stored, 'notAProvider', weeklyKey), { ...stored },
    'an unknown provider never enters the setting');
  assert.deepEqual(setLimitsHistoryWindow(null, 'opencode', monthlyMoneyKey), { opencode: monthlyMoneyKey });
});

test('the default is no choice at all, not a stored weekly preference', () => {
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  assert.deepEqual(desktopSettings().limitsHistoryWindows, {});
  assert.match(main, /merged\.limitsHistoryWindows = normalizeLimitsHistoryWindows\(merged\.limitsHistoryWindows\);/);
  assert.match(main, /preferredWindow: limitsHistoryWindow\(settings\?\.limitsHistoryWindows, provider\.provider\)/);
  // A remembered window has no reset control on the settings page, so it must
  // not claim a reset slot the projection does not draw.
  assert.equal(Object.hasOwn(resettableSettingsDefaults(desktopSettings()), 'limitsHistoryWindows'), false);
});

function historyViewFixture(rememberWindow) {
  const parts = new Map();
  const makeElement = () => ({
    children: [],
    dataset: {},
    attributes: {},
    listeners: {},
    setAttribute(name, value) { this.attributes[name] = value; },
    addEventListener(name, listener) { this.listeners[name] = listener; },
    replaceChildren() { this.children = []; },
    append(child) { this.children.push(child); },
    getBoundingClientRect() { return { width: 0 }; },
    querySelectorAll() { return [...parts.values()]; },
    set innerHTML(html) {
      for (const [, name] of html.matchAll(/data-history-part="([^"]+)"/g)) {
        parts.set(name, { ...makeElement(), dataset: { historyPart: name } });
      }
    }
  });
  const window = {
    TokenMonitorLimitsHistoryModel: require('../../src/electron/renderer/limits/historyModel'),
    TokenMonitorI18n: require('../../src/electron/renderer/i18n'),
    TokenMonitorLimitWindowLabels: require('../../src/shared/limits/windowLabels'),
    TokenMonitorLimitBalanceDisplay: require('../../src/shared/limits/balanceDisplay')
  };
  const source = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/limits/historyView.js'), 'utf8');
  vm.runInNewContext(source, { window, document: { createElement: makeElement } });
  const view = window.TokenMonitorLimitsHistoryView.create({ rememberWindow });
  const buttons = () => parts.get('windows').children;
  return {
    update: view.update,
    selected: () => buttons().find(button => button.attributes['aria-pressed'] === 'true').dataset.historyWindow,
    click: key => buttons().find(button => button.dataset.historyWindow === key).listeners.click()
  };
}

const emptyHistory = { points: [], distribution: { buckets: [], unallocated: 0 } };
const sessionEntry = { ...emptyHistory, key: 'session', window: { kind: 'session' } };
const weeklyEntry = { ...emptyHistory, key: weeklyKey, window: weekly };
const monthlyEntry = { ...emptyHistory, key: monthlyMoneyKey, window: monthly };

test('the card reapplies a provider preference when the same account reopens', () => {
  const remembered = [];
  const view = historyViewFixture((...args) => remembered.push(args));
  const all = [sessionEntry, weeklyEntry, monthlyEntry];
  const account = { provider: 'opencode', key: 'a', locale: 'en', preferredWindow: monthlyMoneyKey };
  view.update({ ...account, windows: all }, { opening: true });
  assert.equal(view.selected(), monthlyMoneyKey);

  const otherAccount = { ...account, key: 'b' };
  view.update({ ...otherAccount, windows: [sessionEntry, weeklyEntry] });
  assert.equal(view.selected(), weeklyKey, 'an unavailable preference falls back to Weekly on another account');
  view.update({ ...otherAccount, windows: all });
  assert.equal(view.selected(), weeklyKey, 'a background update keeps the visible selection');
  view.update({ ...otherAccount, windows: all }, { opening: true });
  assert.equal(view.selected(), monthlyMoneyKey, 'reopening the same account restores the saved window');
  assert.deepEqual(remembered, [], 'opening and refreshing do not write the fallback');
});

test('an explicit fallback click is remembered and accounts without Weekly use the first window', () => {
  const remembered = [];
  const view = historyViewFixture((...args) => remembered.push(args));
  const account = { provider: 'opencode', key: 'a', locale: 'en', preferredWindow: monthlyMoneyKey };
  view.update({ ...account, windows: [sessionEntry, weeklyEntry] }, { opening: true });
  assert.equal(view.selected(), weeklyKey);
  view.click(weeklyKey);
  assert.deepEqual(remembered, [['opencode', weeklyKey]]);
  view.update({ ...account, key: 'b', preferredWindow: weeklyKey, windows: [sessionEntry, weeklyEntry, monthlyEntry] });
  assert.equal(view.selected(), weeklyKey, 'another account follows the explicit preference');
  view.update({ ...account, key: 'c', windows: [sessionEntry] });
  assert.equal(view.selected(), 'session');
});

test('the controller only accepts the choice from its own card window', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../src/electron/limits/historyController.js'), 'utf8');
  assert.match(source, /ipcMain\.on\('limitsHistory:rememberWindow', \(event, provider, windowKey\) => \{\s+if \(event\.sender !== win\?\.webContents\) return;/);
});
