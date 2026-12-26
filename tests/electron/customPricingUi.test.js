'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const customPricingFormApi = require('../../src/electron/renderer/customPricingForm');
const modelAliasFormApi = require('../../src/electron/renderer/modelAliasForm');
const accountShellApi = require('../../src/electron/renderer/limits/accountShell');
const helpApi = require('../../src/electron/renderer/helpPopover');
const { normalizeCustomPricingSetting } = require('../../src/shared/tokscaleCustomPricing');

const appSource = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
const pricingSource = appSource.slice(appSource.indexOf('let customPricingRowsKey'), appSource.indexOf('function setupCursorAccountUI('));

function fixture(options = {}) {
  const nodes = new Map();
  function node(tagName = 'div') {
    const classes = new Set();
    const listeners = {};
    return {
      tagName, ownerDocument: document, value: '', textContent: '', children: [], disabled: false, open: false, popoverOpen: false,
      get options() { return this.children; },
      classList: {
        add: key => classes.add(key), remove: key => classes.delete(key), contains: key => classes.has(key),
        toggle: (key, active) => active ? classes.add(key) : classes.delete(key)
      },
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      setAttribute(key, value) { this[key] = value; },
      hasAttribute(key) { return Object.hasOwn(this, key); },
      contains(other) { return this === other || this.children.some(child => child.contains(other)); },
      focus() { document.activeElement = this; },
      closest() { return null; },
      matches(selector) { return selector === ':popover-open' && this.popoverOpen; },
      showPopover() { this.popoverOpen = true; },
      hidePopover() { this.popoverOpen = false; },
      addEventListener(event, handler) { listeners[event] = handler; },
      dispatchEvent(event) { return listeners[event.type]?.(event); },
      click() { if (!this.disabled) return listeners.click?.(); }
    };
  }
  const document = {
    createElement: node,
    getElementById(id) { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); }
  };
  const state = { settings: { customModelPricing: [] }, stats: { modelAliasSourceIds: ['a', 'b'] } };
  const requests = [];
  const context = {
    state, document, customPricingFormApi, accountShellApi, structuredClone, syncContentForm: null, Event: class { constructor(type) { this.type = type; } },
    t: key => key, formatCost: String, isSettingsSurfaceVisible: () => true, setAccountGroupExpanded() {},
    saveSettings: async patch => {
      await options.save?.(patch);
      state.settings.customModelPricing = normalizeCustomPricingSetting(patch.customModelPricing);
    },
    window: {
      TokenMonitorModelAliasForm: modelAliasFormApi,
      TokenMonitorSyncContentForm: require('../../src/electron/renderer/syncContentForm'),
      TokenMonitorHelpPopover: helpApi,
      tokenMonitor: { lookupModelPricing: id => new Promise(resolve => requests.push({ id, resolve })) }
    }
  };
  vm.runInNewContext(`let openCustomPricingForm; ${pricingSource}; setupCustomPricingUI();`, context);
  const get = suffix => document.getElementById('customPricing' + suffix);
  const enter = (suffix, value) => { get(suffix).value = String(value); get(suffix).dispatchEvent({ type: 'input' }); };
  const select = id => { get('ModelSelect').value = id; return get('ModelSelect').dispatchEvent({ type: 'change' }); };
  return { state, get, enter, select, requests, render: context.renderCustomPricing, focused: () => document.activeElement };
}

test('pricing editor saves, reopens and removes both cache-write rates', async () => {
  const f = fixture();
  f.get('AddButton').click();
  await f.select('__manual__');
  f.enter('ModelInput', 'manual-model');
  for (const [key, value] of [['Input', 3], ['Output', 15], ['CacheRead', 0.3], ['CacheWrite', 3.75], ['CacheWrite1h', 6]]) f.enter(key, value);
  await f.get('SaveButton').click();
  assert.deepEqual(f.state.settings.customModelPricing, [{
    modelId: 'manual-model', inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.3, cacheWritePerM: 3.75, cacheWrite1hPerM: 6
  }]);
  const row = f.get('List').children[0];
  assert.match(row.children[0].children[1].textContent, /summaryInput.*\$3.*output.*\$15.*summaryCacheRead.*\$0.3.*cacheWrite1h.*\$6/);
  const [, menu] = row.children[1].children;
  const [edit, remove] = menu.children;
  assert.equal(edit.textContent, 'settings.common.edit');
  menu.popoverOpen = true;
  f.state.settings.customModelPricing = structuredClone(f.state.settings.customModelPricing);
  f.render();
  assert.equal(f.get('List').children[0], row, 'an unrelated settings update preserves the open row menu');
  edit.click();
  assert.equal(menu.popoverOpen, false);
  assert.equal(row.children[0]['aria-expanded'], 'true');
  assert.equal(f.get('AddButton')['aria-expanded'], 'false');
  assert.equal(f.get('CacheWrite1h').value, 6);
  assert.equal(f.get('Advanced').open, true);
  f.get('AddButton').click();
  assert.equal(row.children[0]['aria-expanded'], 'false');
  assert.equal(f.get('AddButton')['aria-expanded'], 'true');
  await remove.click();
  assert.deepEqual(f.state.settings.customModelPricing, []);
});

function twoPrices(options) {
  const f = fixture(options);
  f.state.settings.customModelPricing = [{ modelId: 'a', inputPerM: 1 }, { modelId: 'b', inputPerM: 2 }];
  f.render();
  const row = index => f.get('List').children[index];
  const edit = index => row(index).children[0].click();
  const removeButton = index => {
    const [, actions] = row(index).children;
    const [, menu] = actions.children;
    return menu.children.find(item => item['data-slot-action'] === 'remove');
  };
  const prices = () => f.state.settings.customModelPricing.map(({ modelId, inputPerM }) => [modelId, inputPerM]);
  return { ...f, edit, removeButton, prices };
}

test('saving a local price keeps a deletion made while editing another model', async () => {
  const f = twoPrices();
  f.edit(0);
  f.enter('Input', 3);
  await f.removeButton(1).click();
  assert.deepEqual(f.prices(), [['a', 1]]);
  await f.get('SaveButton').click();
  assert.deepEqual(f.prices(), [['a', 3]]);
});

test('a pending deletion blocks a second list write without discarding the draft', async () => {
  const pending = Promise.withResolvers();
  const f = twoPrices({ save: () => pending.promise });
  f.edit(0);
  f.enter('Input', 3);
  const deleting = f.removeButton(1).click();
  assert.equal(f.get('SaveButton').disabled, true);
  pending.resolve();
  await deleting;
  assert.equal(f.get('SaveButton').disabled, false);
  assert.equal(f.get('Input').value, '3');
});

test('a delayed save leaves the next draft open and saving it preserves both changes', async () => {
  const pending = Promise.withResolvers();
  const f = twoPrices({ save: () => pending.promise });
  f.edit(0);
  f.enter('Input', 3);
  const saving = f.get('SaveButton').click();
  assert.equal(f.removeButton(1).disabled, true);
  f.edit(1);
  f.enter('Input', 4);
  pending.resolve();
  await saving;
  assert.equal(f.get('Form').inert, false);
  assert.equal(f.get('Input').value, '4');
  await f.get('SaveButton').click();
  assert.deepEqual(f.prices(), [['a', 3], ['b', 4]]);
});

test('a rejected save does not put the previous error on a new price draft', async () => {
  const pending = Promise.withResolvers();
  const f = twoPrices({ save: () => pending.promise });
  f.edit(0);
  const saving = f.get('SaveButton').click();
  f.edit(1);
  f.enter('Input', 4);
  pending.reject(new Error('disk full'));
  await saving;
  assert.equal(f.get('Error').textContent, '');
  assert.equal(f.get('Input').value, '4');
  assert.equal(f.get('SaveButton').disabled, false);
});

test('typing again after submitting a price keeps the newer value editable', async () => {
  const pending = Promise.withResolvers();
  const f = twoPrices({ save: () => pending.promise });
  f.edit(0);
  f.enter('Input', 3);
  const saving = f.get('SaveButton').click();
  f.enter('Input', 5);
  pending.resolve();
  await saving;
  assert.equal(f.get('Form').inert, false);
  assert.equal(f.get('Input').value, '5');
  assert.deepEqual(f.prices(), [['a', 3], ['b', 2]]);
});

test('canceling price edits returns focus to the row or falls back to Add if the row disappears', () => {
  const f = fixture();
  f.state.settings.customModelPricing = [{ modelId: 'a', inputPerM: 3 }];
  f.render();
  const rowButton = f.get('List').children[0].children[0];
  const cancel = f.get('CancelButton');
  f.get('Form').append(cancel);

  rowButton.click();
  cancel.focus();
  cancel.click();
  assert.equal(f.focused(), rowButton);
  assert.equal(rowButton['aria-expanded'], 'false');

  rowButton.click();
  f.state.settings.customModelPricing = [];
  f.render();
  cancel.focus();
  cancel.click();
  assert.equal(f.focused(), f.get('AddButton'));
});

test('advanced pricing starts closed, keeps hidden prefilled prices, and opens saved zero rates', async () => {
  const f = fixture();
  f.get('AddButton').click();
  assert.equal(f.get('Advanced').open, false);
  const lookup = f.select('a');
  f.requests[0].resolve({ ok: true, result: { pricing: { inputCostPerToken: 1e-6, cacheCreationInputTokenCost: 3e-6 } } });
  await lookup;
  assert.equal(f.get('Advanced').open, false, 'new entries stay closed after prefill');
  assert.equal(f.get('AdvancedSummary').textContent, 'settings.customPricing.advancedConfigured');
  await f.get('SaveButton').click();
  assert.equal(f.state.settings.customModelPricing[0].cacheWritePerM, 3, 'collapsed fields are still saved');
  f.get('List').children[0].children[0].click();
  assert.equal(f.get('Advanced').open, true);
  f.enter('CacheWrite', 0);
  f.get('Advanced').open = false;
  await f.get('SaveButton').click();
  f.get('List').children[0].children[0].click();
  assert.equal(f.get('Advanced').open, true, 'zero is a configured price');
  assert.equal(f.get('CacheWrite').value, 0);
  await f.select('__manual__');
  assert.equal(f.get('Advanced').open, false, 'switching models resets disclosure');
  assert.equal(f.get('AdvancedSummary').textContent, '');
  f.enter('ModelInput', 'base-only');
  f.enter('Input', 1);
  await f.get('SaveButton').click();
  f.get('List').children[1].children[0].click();
  assert.equal(f.get('Advanced').open, false, 'base-only saved prices stay closed');
});

test('the pricing guide opens from the list and Add toggles the new price editor', () => {
  const f = fixture();
  f.get('HelpButton').dispatchEvent({ type: 'pointerenter' });
  assert.equal(f.get('Help').popoverOpen, true);
  f.get('AddButton').click();
  assert.equal(f.get('Help').popoverOpen, false);
  assert.equal(f.get('Form').inert, false);
  assert.equal(f.get('AddButton')['aria-expanded'], 'true');
  f.get('AddButton').click();
  assert.equal(f.get('Form').inert, true);
  assert.equal(f.get('AddButton')['aria-expanded'], 'false');
  f.get('AddButton').click();
  assert.equal(f.get('Form').inert, false);
  assert.equal(f.get('Help').popoverOpen, false);
  assert.equal(f.get('Advanced').open, false);
});

test('delayed prefill preserves edited fields and does not carry the previous model prices', async () => {
  const f = fixture();
  f.get('AddButton').click();
  f.enter('CacheWrite1h', 9);
  const lookup = f.select('a');
  assert.equal(f.get('CacheWrite1h').value, '');
  f.enter('Input', 99);
  f.enter('CacheWrite', '');
  f.requests[0].resolve({ ok: true, result: { pricing: { inputCostPerToken: 1e-6, outputCostPerToken: 2e-6, cacheCreationInputTokenCost: 3e-6 } } });
  await lookup;
  assert.equal(f.get('Input').value, '99');
  assert.equal(f.get('Output').value, 2);
  assert.equal(f.get('CacheWrite').value, '', 'explicitly clearing a field is an edit');
  assert.equal(f.get('CacheRead').value, '');
  assert.equal(f.get('CacheWrite1h').value, '');
});

test('an older lookup and a lookup from a closed form cannot replace the current model prices', async () => {
  const f = fixture();
  f.get('AddButton').click();
  const first = f.select('a');
  const second = f.select('b');
  f.requests[1].resolve({ ok: true, result: { pricing: { outputCostPerToken: 2e-6 } } });
  await second;
  f.requests[0].resolve({ ok: true, result: { pricing: { outputCostPerToken: 8e-6 } } });
  await first;
  assert.equal(f.get('Output').value, 2);
  const pending = f.select('a');
  f.get('CancelButton').click();
  f.get('AddButton').click();
  f.enter('Output', 4);
  f.requests[2].resolve({ ok: true, result: { pricing: { outputCostPerToken: 9e-6 } } });
  await pending;
  assert.equal(f.get('Output').value, '4');
});

test('invalid cache-write values and failed saves leave the editor open with its input intact', async () => {
  const f = fixture({ save: async () => { throw new Error('disk full'); } });
  f.get('AddButton').click();
  await f.select('__manual__');
  f.enter('ModelInput', 'manual-model');
  f.enter('Input', 0);
  f.enter('CacheWrite1h', -1);
  f.get('Advanced').open = false;
  await f.get('SaveButton').click();
  assert.equal(f.get('Error').textContent, 'settings.customPricing.errorNoPrice');
  assert.equal(f.get('Advanced').open, true, 'reveal an invalid hidden rate so it can be corrected');
  f.enter('CacheWrite1h', 0);
  await f.get('SaveButton').click();
  assert.equal(f.get('Error').textContent, 'settings.customPricing.saveFailed');
  assert.equal(f.get('Input').value, '0');
  assert.equal(f.get('CacheWrite1h').value, '0');
  assert.equal(f.get('Form').classList.contains('hidden'), false);
  assert.equal(f.get('SaveButton').disabled, false);
  assert.deepEqual(f.state.settings.customModelPricing, []);
});
