'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseHex, hexToHsv, hsvToHex } = require('../../src/electron/renderer/appearanceColorPicker');

test('only complete six-digit HEX values can be stored by the picker', () => {
  assert.equal(parseHex(' #73BDF5 '), '#73bdf5');
  assert.equal(parseHex('49A3B0'), '#49a3b0');
  for (const value of ['#', '#fff', '#ffabcd0', '#ffabcz', 'red', '##73bdf5']) {
    assert.equal(parseHex(value), null, value);
  }
});

test('the color plane round-trips the palette across hue sectors and achromatic colors', () => {
  for (const color of ['#000000', '#ffffff', '#929292', '#ff0000', '#ffff00', '#00ff00',
    '#00ffff', '#0000ff', '#ff00ff', '#49a3b0', '#b7ead4', '#a366ff']) {
    assert.equal(hsvToHex(hexToHsv(color)), color);
  }
  assert.equal(hsvToHex({ hue: 0, saturation: 1, value: 0 }), '#000000');
  assert.equal(hsvToHex({ hue: 359, saturation: 0, value: 1 }), '#ffffff');
});

test('a deliberate vendor edit pins the original hex, but dismissing the picker does not', async () => {
  const { create } = require('../../src/electron/renderer/appearanceColorPicker');
  const controls = {};
  const element = () => ({
    dataset: {}, style: { setProperty() {} }, setAttribute() {}, removeAttribute() {}, focus() {},
    addEventListener(name, handler) { this[name] = handler; },
    getBoundingClientRect: () => ({ width: 20, height: 20, left: 0, top: 0, right: 20, bottom: 20 }),
    closest: () => null
  });
  const popover = {
    ...element(), querySelector: selector => (controls[selector] = element()),
    matches() { return this.open; },
    showPopover() { this.open = true; },
    hidePopover() { this.open = false; this.beforetoggle({ newState: 'closed' }); }
  };
  const picker = create({
    document: { createElement: () => popover, body: { append() {} }, addEventListener() {} },
    window: { innerWidth: 400, innerHeight: 600, addEventListener() {} }, t: key => key
  });
  const saved = [];
  let attempts = 0;
  const target = { button: element(), name: 'Cursor', saveFirstEdit: true, preview() {}, save: async color => {
    if (++attempts === 1) throw new Error('first write failed');
    saved.push(color);
  } };
  picker.setSwatch(target.button, '#000000');
  picker.open(target);
  picker.close();
  await picker.enqueue(async () => {});
  assert.deepEqual(saved, []);
  picker.open(target);
  controls['[maxlength]'].value = '#000000';
  controls['[maxlength]'].input();
  await picker.enqueue(async () => {});
  assert.equal(attempts, 1);
  assert.deepEqual(saved, []);
  // Retry the same hex in the still-open picker.
  controls['[maxlength]'].input();
  picker.close();
  await picker.enqueue(async () => {});
  assert.deepEqual(saved, ['#000000']);
});
