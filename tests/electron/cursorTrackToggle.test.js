'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

function createOwner(checked) {
  const attributes = {};
  const classes = new Set();
  const input = { checked, disabled: false, setAttribute: (name, value) => { attributes[name] = value; } };
  const row = {
    classList: { toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); } },
    querySelector: () => input
  };
  const owner = require('../../src/electron/renderer/limits/providerOwners/cursor').create({
    initial: {}, getSettings: () => ({}), t: key => key,
    document: { querySelector: () => row }
  });
  return { owner, input, classes, attributes };
}

test('a tracked Cursor client can still be turned off without a usable login', () => {
  const { owner, input, classes, attributes } = createOwner(true);
  owner.setCursorCheckboxesEnabled(false);
  assert.equal(input.disabled, false);
  assert.equal(classes.has('disabled'), false);
  assert.equal(attributes['aria-description'], '');
});

test('an untracked Cursor client needs a usable login before it can be turned on', () => {
  const { owner, input, classes, attributes } = createOwner(false);
  owner.setCursorCheckboxesEnabled(false);
  assert.equal(input.disabled, true);
  assert.equal(classes.has('disabled'), true);
  assert.equal(attributes['aria-description'], 'settings.cursor.loginRequired');

  owner.setCursorCheckboxesEnabled(true);
  assert.equal(input.disabled, false);
  assert.equal(classes.has('disabled'), false);
});
