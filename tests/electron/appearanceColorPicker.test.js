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

function vendorPicker(save) {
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
  const target = { button: element(), name: 'Cursor', saveFirstEdit: true, preview() {}, save };
  picker.setSwatch(target.button, '#000000');
  picker.open(target);
  const hex = controls['[maxlength]'];
  return {
    picker, target, hex,
    pick(value) { hex.value = value; hex.input(); },
    flush: () => picker.enqueue(async () => {})
  };
}

test('a deliberate vendor edit pins the original hex, but dismissing the picker does not', async () => {
  const saved = [];
  let attempts = 0;
  const { picker, target, pick, flush } = vendorPicker(async color => {
    if (++attempts === 1) throw new Error('first write failed');
    saved.push(color);
  });
  picker.close();
  await flush();
  assert.deepEqual(saved, []);
  picker.open(target);
  pick('#000000');
  await flush();
  assert.equal(attempts, 1);
  assert.deepEqual(saved, []);
  // Retry the same hex in the still-open picker.
  pick('#000000');
  picker.close();
  await flush();
  assert.deepEqual(saved, ['#000000']);
});

test('two queued failures still allow pinning the persisted vendor default', async () => {
  const attempts = [];
  const { pick, flush, hex } = vendorPicker(async color => {
    attempts.push(color);
    if (attempts.length < 3) throw new Error('save failed');
  });
  pick('#111111');
  pick('#222222');
  await flush();
  assert.equal(hex.value, '#000000');
  pick('#000000');
  await flush();
  assert.deepEqual(attempts, ['#111111', '#222222', '#000000']);
});

test('a failed vendor edit restores the last saved colour while the picker stays open', async () => {
  const { picker, target, pick, flush, hex } = vendorPicker(async color => {
    if (color === '#222222') throw new Error('save failed');
    picker.setSwatch(target.button, color);
  });
  pick('#111111');
  await flush();
  pick('#222222');
  await flush();
  assert.equal(hex.value, '#111111');
  assert.equal(target.button.dataset.color, '#111111');
});

test('a superseded failure leaves a later successful edit committed', async () => {
  const attempts = [];
  const { pick, flush, hex } = vendorPicker(async color => {
    attempts.push(color);
    if (attempts.length === 1) throw new Error('save failed');
  });
  pick('#111111');
  pick('#222222');
  await flush();
  assert.equal(hex.value, '#222222');
  pick('#222222');
  await flush();
  assert.deepEqual(attempts, ['#111111', '#222222']);
});
