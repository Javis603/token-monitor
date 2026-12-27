'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

function createOwner(checked, settings = { clients: checked ? 'claude,cursor' : 'claude' }) {
  const attributes = {};
  const classes = new Set();
  const input = { checked, disabled: false, setAttribute: (name, value) => { attributes[name] = value; } };
  const row = {
    classList: { toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); } },
    querySelector: () => input
  };
  const owner = require('../../src/electron/renderer/limits/providerOwners/cursor').create({
    initial: {}, getSettings: () => settings, t: key => key,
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

test('the lock follows the Cursor switch while the save is still in flight', async () => {
  const { owner, input } = createOwner(true);
  owner.setCursorCheckboxesEnabled(false);
  input.checked = false;
  let finish;
  const toggled = owner.onTrackToggle(input, () => new Promise(resolve => { finish = resolve; }));
  assert.equal(input.disabled, true);
  finish();
  await toggled;
});

test('a rejected opt-out restores the Cursor switch and keeps it usable', async () => {
  const { owner, input, classes } = createOwner(true);
  owner.setCursorCheckboxesEnabled(false);
  input.checked = false;
  await assert.rejects(owner.onTrackToggle(input, async () => { throw new Error('save failed'); }), /save failed/);
  assert.equal(input.checked, true);
  assert.equal(input.disabled, false);
  assert.equal(classes.has('disabled'), false);
});

test('two rejected saves leave the Cursor switch on the saved selection', async () => {
  const { owner, input } = createOwner(true);
  owner.setCursorCheckboxesEnabled(true);
  const rejects = [];
  const save = () => new Promise((resolve, reject) => { rejects.push(reject); });
  input.checked = false;
  const first = assert.rejects(owner.onTrackToggle(input, save), /save failed/);
  input.checked = true;
  const second = assert.rejects(owner.onTrackToggle(input, save), /save failed/);
  rejects[0](new Error('save failed'));
  await first;
  rejects[1](new Error('save failed'));
  await second;
  assert.equal(input.checked, true);
});

test('a stale rejection leaves the newer Cursor switch state alone', async () => {
  const { owner, input } = createOwner(true);
  owner.setCursorCheckboxesEnabled(true);
  const rejects = [];
  const toggles = [false, true, false].map((checked) => {
    input.checked = checked;
    return assert.rejects(owner.onTrackToggle(input, () => new Promise((resolve, reject) => { rejects.push(reject); })), /save failed/);
  });
  rejects[0](new Error('save failed'));
  await toggles[0];
  assert.equal(input.checked, false);
  rejects[2](new Error('save failed'));
  await toggles[2];
  assert.equal(input.checked, true);
  rejects[1](new Error('save failed'));
  await toggles[1];
  assert.equal(input.checked, true);
});

test('a usable login leaves the Cursor switch available in both directions', async () => {
  const { owner, input } = createOwner(true);
  owner.setCursorCheckboxesEnabled(true);
  for (const checked of [false, true]) {
    input.checked = checked;
    await owner.onTrackToggle(input, async () => {});
    assert.equal(input.disabled, false);
  }
});

test('the Cursor tool row routes its switch through the account owner', () => {
  const app = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  assert.match(app, /legacyAccountOwners\.cursor\.onTrackToggle\(trackInput, onToolTrackingToggle\)/);
});
