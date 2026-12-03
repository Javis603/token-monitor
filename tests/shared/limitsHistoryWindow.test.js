'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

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
  assert.match(main, /limitsHistoryWindows: \{\},/);
  assert.match(main, /merged\.limitsHistoryWindows = normalizeLimitsHistoryWindows\(merged\.limitsHistoryWindows\);/);
  assert.match(main, /preferredWindow: limitsHistoryWindow\(settings\?\.limitsHistoryWindows, provider\.provider\)/);
  // A remembered window has no reset control on the settings page, so it must
  // not claim a reset slot the projection does not draw.
  const projection = main.slice(main.indexOf('function resettableSettingsDefaults()'), main.indexOf('function normalizeCollectionMode('));
  assert.doesNotMatch(projection, /limitsHistoryWindows/);
});

test('the card opens on the remembered window and keeps Weekly as its fallback', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/limits/history.js'), 'utf8');
  assert.match(source, /selected = openingWindow\(next\.windows, next\.preferredWindow\);/);

  // Run the real chooser: the ordering it encodes is the whole fix, and a
  // remembered key is only ever a hint about a window the account still reports.
  const chooser = source.slice(source.indexOf('  function openingWindow('), source.indexOf('  function svgNode('));
  const vm = require('node:vm');
  const context = vm.createContext({});
  vm.runInContext(`${chooser}\nthis.openingWindow = openingWindow;`, context);
  const opencode = [
    { key: 'session', window: { kind: 'session' } },
    { key: 'weekly', window: { kind: 'weekly' } },
    { key: 'monthly', window: { kind: 'billing', metric: 'credits' } }
  ];

  assert.equal(context.openingWindow(opencode, 'monthly'), 'monthly', 'a remembered window wins over the weekly default');
  assert.equal(context.openingWindow(opencode, ''), 'weekly', 'no choice keeps the previous default');
  assert.equal(context.openingWindow(opencode, 'gone'), 'weekly', 'a window this account no longer reports falls back');
  assert.equal(context.openingWindow([{ key: 'monthly', window: { kind: 'billing' } }], 'gone'), 'monthly', 'without a weekly window, the first one is used');
  assert.equal(context.openingWindow([], 'monthly'), '');
  assert.equal(context.openingWindow(undefined, 'monthly'), '');
});

test('only the user click writes the preference, and the renderer hears it back from the payload', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/limits/history.js'), 'utf8');
  const rendererWrites = source.match(/bridge\.rememberWindow\(/g) || [];
  assert.equal(rendererWrites.length, 1, 'one place reports the choice: the window button click');
  const click = source.slice(source.indexOf("option.addEventListener('click'"), source.indexOf("if (item === entry) $('quota')"));
  assert.ok(click.indexOf('bridge.rememberWindow') < click.indexOf('if (selected === item.key) return;'),
    'the click reports before the equality guard, so choosing the window already shown is still a choice');
  assert.doesNotMatch(source, /saveSettings\(/, 'this panel must never write settings it cannot see');

  const preload = fs.readFileSync(path.join(__dirname, '../../src/electron/limits/historyPreload.js'), 'utf8');
  assert.match(preload, /rememberWindow: \(provider, windowKey\) => ipcRenderer\.send\('limitsHistory:rememberWindow', provider, windowKey\)/);
});

test('the controller only accepts the choice from its own card window', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../src/electron/limits/historyController.js'), 'utf8');
  assert.match(source, /ipcMain\.on\('limitsHistory:rememberWindow', \(event, provider, windowKey\) => \{\s+if \(event\.sender !== win\?\.webContents\) return;/);
});
