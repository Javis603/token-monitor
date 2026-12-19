// @ts-check
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createWindowShortcutRegistration } = require('../../src/electron/windowShortcutRegistration.mts');

function fixture() {
  /** @type {string[]} */
  const calls = [];
  /** @type {Map<string, () => void>} */
  const owned = new Map();
  const failures = new Set();
  const registration = createWindowShortcutRegistration({
    register(key, toggle) {
      calls.push('register ' + key);
      if (failures.has(key)) return false;
      owned.set(key, toggle);
      return true;
    },
    unregister(key) {
      calls.push('unregister ' + key);
      owned.delete(key);
    },
    isRegistered(key) { return owned.has(key); }
  }, () => calls.push('toggle'), () => calls.push('failed'));
  return { ...registration, owned, calls, failures };
}

test('an unrelated settings save keeps the registered shortcut and callback in place', () => {
  const h = fixture();
  const key = 'CommandOrControl+Shift+M';
  assert.equal(h.configure(key, true), true);
  for (let i = 0; i < 12; i++) assert.equal(h.configure(key, true), true);
  h.owned.get(key)?.();
  assert.deepEqual(h.calls, ['register ' + key, 'toggle']);
  assert.equal(h.status(key).state, 'registered');
  assert.equal(h.status('Control+K').state, 'unregistered');
});

test('shortcuts stay off until ready and release only their own binding on change, clear and quit', () => {
  const h = fixture();
  assert.equal(h.configure('Control+A', false), false);
  assert.deepEqual(h.calls, []);
  h.configure('Control+A', true);
  h.configure('Control+B', true);
  assert.equal(h.owned.has('Control+A'), false);
  h.configure('', true);
  assert.equal(h.status('').state, 'off');
  h.configure('Control+C', true);
  h.unregister();
  h.unregister();
  assert.deepEqual(h.calls, ['register Control+A', 'unregister Control+A', 'register Control+B',
    'unregister Control+B', 'register Control+C', 'unregister Control+C']);
  assert.equal(h.owned.size, 0);
});

test('a conflict or missing registration retries the saved shortcut on the next save', () => {
  const h = fixture();
  const key = 'Alt+F12';
  h.failures.add(key);
  assert.equal(h.configure(key, true), false);
  assert.equal(h.status(key).state, 'unregistered');
  h.failures.clear();
  assert.equal(h.configure(key, true), true);
  h.owned.clear();
  assert.equal(h.configure(key, true), true);
  assert.ok(h.owned.has(key));
  assert.equal(h.status(key).state, 'registered');
  assert.deepEqual(h.calls.slice(0, 3), ['register Alt+F12', 'failed', 'register Alt+F12']);
});

test('a native registration error does not fail the settings write or mark the shortcut active', () => {
  const binding = createWindowShortcutRegistration({
    register() { throw new Error('busy'); }, unregister() { assert.fail('never acquired'); },
    isRegistered() { assert.fail('never acquired'); }
  }, () => {}, () => {});
  assert.equal(binding.configure('Control+K', true), false);
  assert.equal(binding.status('Control+K').state, 'unregistered');
  binding.unregister();
});
