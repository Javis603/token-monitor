'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { enhance, isFocused, navigate, typeahead, popupPosition } = require('../../src/electron/renderer/selectControl');

class Element extends EventTarget {
  constructor(tagName, document) {
    super();
    this.tagName = tagName.toUpperCase();
    this.nodeType = 1;
    this.ownerDocument = document;
    this.children = [];
    this.attributes = new Map();
    this.dataset = {};
    this.style = {};
    this.hidden = false;
    this.disabled = false;
    this.textContent = '';
    this.rect = { left: 20, top: 50, right: 220, bottom: 80, width: 200, height: 30 };
    this.scrollHeight = 180;
    this.offsetHeight = 182;
    this.clientHeight = 180;
    this.bindings = new Set();
    this.classList = {
      contains: name => (this.className || '').split(' ').includes(name),
      add: name => { this.className = `${this.className || ''} ${name}`.trim(); },
      toggle: (name, enabled) => {
        const names = new Set((this.className || '').split(' ').filter(Boolean));
        if (enabled) names.add(name); else names.delete(name);
        this.className = [...names].join(' ');
      }
    };
  }
  get childNodes() { return this.children; }
  get isConnected() { return this === this.ownerDocument.body || Boolean(this.parentElement?.isConnected); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); if (name === 'id') this.id = String(value); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  removeAttribute(name) { this.attributes.delete(name); }
  append(...nodes) { for (const node of nodes) { node.parentElement = this; this.children.push(node); } }
  after(node) { node.parentElement = this.parentElement; this.parentElement.children.splice(this.parentElement.children.indexOf(this) + 1, 0, node); }
  replaceChildren(...nodes) { this.children.forEach(node => { node.parentElement = null; }); this.children = []; this.append(...nodes); }
  remove() { this.parentElement?.children.splice(this.parentElement.children.indexOf(this), 1); this.parentElement = null; }
  contains(node) { return this === node || this.children.some(child => child.contains(node)); }
  closest() { return this.hidden ? this : this.parentElement?.closest() || null; }
  getBoundingClientRect() { return this.rect; }
  showPopover() { this.popoverOpen = true; }
  hidePopover() { this.popoverOpen = false; }
  matches() { return Boolean(this.popoverOpen); }
  scrollIntoView() { this.scrolled = true; }
  focus() { this.ownerDocument.activeElement = this; }
  addEventListener(type, handler, options) { super.addEventListener(type, handler, options); this.bindings.add(handler); }
  removeEventListener(type, handler, options) { super.removeEventListener(type, handler, options); this.bindings.delete(handler); }
}

class SelectElement extends Element {
  get value() { return this._value; }
  set value(value) { this._value = String(value); }
  get selectedIndex() { return this.options.findIndex(option => option.value === this.value); }
  set selectedIndex(index) { this._value = this.options[index]?.value || ''; }
}

function harness({ supported = true, metadata = {}, value = 'local', controlOptions = {} } = {}) {
  const document = new EventTarget();
  document.createElement = tag => new (tag === 'select' ? SelectElement : Element)(tag, document);
  document.body = document.createElement('body');
  document.body.rect = { left: 0, top: 0, right: 400, bottom: 600, width: 400, height: 600 };
  const observers = [];
  class Observer {
    constructor(callback) { this.callback = callback; this.connected = false; observers.push(this); }
    observe() { this.connected = true; }
    disconnect() { this.connected = false; }
  }
  const window = new EventTarget();
  let frame = 0;
  const frames = new Map();
  Object.assign(window, {
    Event, HTMLElement: supported ? Element : class {}, HTMLSelectElement: SelectElement,
    innerWidth: 400, innerHeight: 600,
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', overflowX: 'visible', overflowY: 'visible' }),
    MutationObserver: Observer, ResizeObserver: Observer,
    requestAnimationFrame(callback) { frames.set(++frame, callback); return frame; },
    cancelAnimationFrame(id) { frames.delete(id); }
  });
  document.defaultView = window;
  function addSelect() {
    const label = document.createElement('label');
    const labelTitle = { nodeType: 3, textContent: 'Sync method' };
    label.children.push(labelTitle);
    const select = document.createElement('select');
    select.id = `mode-${document.body.children.length}`;
    label.setAttribute('for', select.id);
    select.setAttribute('aria-describedby', 'mode-description');
    select.labels = [label];
    select.value = value;
    select.options = ['local', 'client', 'host', 'icloud'].map((value, index) => {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = ['Local only', 'Connect to hub', 'Host hub', 'iCloud'][index];
      option.disabled = index === 3;
      return option;
    });
    label.append(select);
    document.body.append(label);
    const control = enhance(select, { getOptionMeta: option => metadata[option.value], ...controlOptions });
    return { select, label, control, trigger: label.children[2], popup: document.body.children.at(-1) };
  }
  const fixture = addSelect();
  return { ...fixture, document, window, observers, frames, addSelect };
}

function send(target, type, properties = {}) {
  const event = new Event(type, { cancelable: true });
  for (const [key, value] of Object.entries(properties)) Object.defineProperty(event, key, { value });
  target.dispatchEvent(event);
  return event;
}
const key = (fixture, value, properties) => send(fixture.trigger, 'keydown', { key: value, ...properties });
const open = fixture => send(fixture.trigger, 'click');

test('navigation skips disabled options, clamps at endpoints and supports page steps', () => {
  const options = Array.from({ length: 20 }, (_, index) => ({ disabled: index === 2 }));
  assert.equal(navigate(options, 1, 1), 3);
  assert.equal(navigate(options, 0, -1), 0);
  assert.equal(navigate(options, 19, 1), 19);
  assert.equal(navigate(options, 0, 10), 11);
  assert.equal(navigate(options, 15, -10), 5);
  assert.equal(navigate(options, 0, 'last'), 19);
  assert.equal(navigate([{ disabled: true }], 0, 'first'), -1);
  assert.equal(navigate([], 0, 1), -1);
});

test('typeahead matches prefixes and repeated letters cycle enabled matches', () => {
  const options = [{ label: 'Local' }, { label: 'Light' }, { label: 'Locked', disabled: true }, { label: 'Hub' }];
  assert.equal(typeahead(options, 0, 'l'), 1);
  assert.equal(typeahead(options, 1, 'll'), 0);
  assert.equal(typeahead(options, 1, 'li'), 1);
  assert.equal(typeahead(options, 0, 'hu'), 3);
  assert.equal(typeahead(options, 0, 'zz'), 0);
});

test('popup geometry flips, clamps width and aligns to either trigger edge', () => {
  const viewport = { width: 240, height: 400 };
  const rect = { left: 80, right: 220, top: 330, bottom: 360, width: 140 };
  const above = popupPosition(rect, viewport, { width: 320, height: 200 });
  assert.deepEqual(above, { left: 8, top: 126, width: 224, maxHeight: 318, opensAbove: true });
  const below = popupPosition({ ...rect, top: 20, bottom: 50 }, viewport, { width: 180, height: 150, align: 'end' });
  assert.equal(below.left, 40);
  assert.equal(below.top, 54);
  assert.equal(below.opensAbove, false);
});

test('select popup retains its height cap when more viewport space is available', () => {
  const result = popupPosition({ left: 40, right: 160, top: 20, bottom: 50, width: 120 },
    { width: 400, height: 900 }, { height: 600 });
  assert.equal(result.maxHeight, 320);
});

test('a centered help popup prefers the space above and stays inside the window', () => {
  const viewport = { width: 340, height: 600 };
  const rect = { left: 150, right: 170, top: 220, bottom: 240, width: 20 };
  const options = { width: 240, height: 100, align: 'center', preferAbove: true };
  assert.deepEqual(popupPosition(rect, viewport, options),
    { left: 40, top: 116, width: 240, maxHeight: 208, opensAbove: true });
  assert.deepEqual(popupPosition({ ...rect, left: 20, right: 40, top: 60, bottom: 80 }, viewport, options),
    { left: 8, top: 84, width: 240, maxHeight: 320, opensAbove: false });
});

test('enhancement preserves source interface and links accessible name and description', () => {
  const f = harness();
  assert.equal(f.select.hidden, true);
  assert.equal(f.select.tabIndex, -1);
  assert.equal(f.label.getAttribute('for'), f.select.id);
  assert.equal(f.trigger.getAttribute('role'), 'combobox');
  assert.equal(f.trigger.getAttribute('aria-label'), 'Sync method');
  assert.equal(f.trigger.getAttribute('aria-describedby'), 'mode-description');
  assert.equal(enhance(f.select), f.control);
  open(f);
  assert.equal(f.document.activeElement, f.trigger);
  assert.equal(f.trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(f.trigger.getAttribute('aria-activedescendant'), f.popup.children[0].id);
  assert.equal(f.popup.children[3].getAttribute('aria-disabled'), 'true');
  f.control.destroy();
});

test('the visible trigger follows hint changes independently of its accessible description', () => {
  const f = harness();
  f.select.setAttribute('interestfor', 'period-hint');
  f.control.sync();
  assert.equal(f.trigger.getAttribute('interestfor'), 'period-hint');
  f.select.removeAttribute('interestfor');
  f.control.sync();
  assert.equal(f.trigger.getAttribute('interestfor'), null);
  assert.equal(f.trigger.getAttribute('aria-describedby'), 'mode-description');
  f.control.destroy();
});

test('option confirmation emits input and change once; same value emits neither', () => {
  const f = harness();
  const events = [];
  f.select.addEventListener('input', event => events.push(['input', event.bubbles]));
  f.select.addEventListener('change', event => events.push(['change', event.bubbles]));
  open(f);
  send(f.popup.children[1], 'click');
  assert.equal(f.select.value, 'client');
  assert.deepEqual(events, [['input', true], ['change', true]]);
  assert.equal(f.trigger.children[1].textContent, 'Connect to hub');
  open(f);
  send(f.popup.children[1], 'click');
  assert.equal(events.length, 2);
  open(f);
  send(f.popup.children[3], 'click');
  assert.equal(f.select.value, 'client');
  assert.equal(f.trigger.getAttribute('aria-expanded'), 'true');
  f.control.destroy();
});

test('keyboard separates highlight from selection and Escape cancels without saving', () => {
  const f = harness();
  key(f, 'ArrowDown');
  key(f, 'ArrowDown');
  assert.equal(f.select.value, 'local');
  assert.equal(f.trigger.getAttribute('aria-activedescendant'), f.popup.children[1].id);
  assert.equal(key(f, 'Escape').defaultPrevented, true);
  assert.equal(f.select.value, 'local');
  assert.equal(f.trigger.getAttribute('aria-expanded'), 'false');
  key(f, 'ArrowDown', { altKey: true });
  assert.equal(f.trigger.getAttribute('aria-activedescendant'), f.popup.children[0].id);
  key(f, 'ArrowDown', { altKey: true });
  assert.equal(f.trigger.getAttribute('aria-activedescendant'), f.popup.children[0].id);
  key(f, 'End');
  assert.equal(f.trigger.getAttribute('aria-activedescendant'), f.popup.children[2].id);
  key(f, 'Enter');
  assert.equal(f.select.value, 'host');
  key(f, 'Home');
  key(f, ' ');
  assert.equal(f.select.value, 'local');
  key(f, 'h');
  key(f, 'ArrowUp', { altKey: true });
  assert.equal(f.select.value, 'host');
  f.control.destroy();
});

for (const arrow of ['ArrowUp', 'ArrowDown']) {
  test(`${arrow} opens on the selected option before navigating`, () => {
    const f = harness({ value: 'client' });
    key(f, arrow);
    assert.equal(f.trigger.getAttribute('aria-activedescendant'), f.popup.children[1].id);
    key(f, 'Enter');
    assert.equal(f.select.value, 'client');
    key(f, arrow);
    key(f, arrow);
    const nextIndex = arrow === 'ArrowUp' ? 0 : 2;
    assert.equal(f.trigger.getAttribute('aria-activedescendant'), f.popup.children[nextIndex].id);
    key(f, 'Enter');
    assert.equal(f.select.value, f.select.options[nextIndex].value);
    f.control.destroy();
  });
}

test('Tab confirms keyboard navigation but outside clicks, blur and trigger toggling cancel', () => {
  const f = harness();
  open(f);
  key(f, 'ArrowDown');
  assert.equal(key(f, 'Tab').defaultPrevented, false);
  assert.equal(f.select.value, 'client');
  open(f);
  key(f, 'ArrowDown');
  open(f);
  assert.equal(f.select.value, 'client');
  open(f);
  key(f, 'ArrowDown');
  send(f.document, 'pointerdown');
  assert.equal(f.select.value, 'client');
  assert.equal(f.trigger.getAttribute('aria-expanded'), 'false');
  open(f);
  key(f, 'Home');
  send(f.trigger, 'blur', { relatedTarget: f.select });
  assert.equal(f.select.value, 'client');
  f.control.destroy();
});

test('pointer highlight clears on leave and cannot commit through dismissal or Tab', () => {
  const f = harness({ value: 'host' });
  let changes = 0;
  f.select.addEventListener('change', () => changes++);
  open(f);
  assert.ok(f.popup.children.every(row => row.dataset.highlighted === 'false'));
  assert.equal(f.popup.children[2].dataset.selected, 'true');
  send(f.popup.children[0], 'pointermove', { pointerType: 'mouse' });
  assert.equal(f.popup.children[0].dataset.highlighted, 'true');
  assert.equal(f.select.value, 'host');
  f.control.sync();
  assert.equal(f.popup.children[0].dataset.highlighted, 'true');
  send(f.popup.children[0], 'pointerleave');
  assert.ok(f.popup.children.every(row => row.dataset.highlighted === 'false'));
  assert.equal(f.popup.children[2].dataset.selected, 'true');
  send(f.document, 'pointerdown');
  assert.equal(f.select.value, 'host');
  open(f);
  send(f.popup.children[0], 'pointermove', { pointerType: 'mouse' });
  key(f, 'Tab');
  assert.equal(f.select.value, 'host');
  open(f);
  send(f.popup.children[1], 'pointermove', { pointerType: 'mouse' });
  send(f.trigger, 'blur', { relatedTarget: f.select });
  assert.equal(f.select.value, 'host');
  assert.equal(changes, 0);
  open(f);
  send(f.popup.children[1], 'pointermove', { pointerType: 'mouse' });
  send(f.popup.children[1], 'click');
  assert.equal(f.select.value, 'client');
  assert.equal(changes, 1, 'a direct click still selects and emits one change');
  f.control.destroy();
});

test('keyboard highlight and pointer hover switch ownership without leaving a stale row', () => {
  const f = harness();
  key(f, 'ArrowDown');
  key(f, 'ArrowDown');
  assert.equal(f.popup.children[1].dataset.highlighted, 'true');
  send(f.popup.children[2], 'pointermove', { pointerType: 'mouse' });
  assert.equal(f.popup.children[1].dataset.highlighted, 'false');
  assert.equal(f.popup.children[2].dataset.highlighted, 'true');
  send(f.popup.children[2], 'pointerleave');
  assert.ok(f.popup.children.every(row => row.dataset.highlighted === 'false'));
  key(f, 'ArrowDown');
  assert.equal(f.popup.children[2].dataset.highlighted, 'true');
  key(f, 'Enter');
  assert.equal(f.select.value, 'host');
  f.control.destroy();
});

test('touch and disabled rows do not leave a pointer highlight', () => {
  const f = harness();
  open(f);
  send(f.popup.children[1], 'pointermove', { pointerType: 'touch' });
  send(f.popup.children[3], 'pointermove', { pointerType: 'mouse' });
  assert.ok(f.popup.children.every(row => row.dataset.highlighted === 'false'));
  f.control.destroy();
});

test('plain and rich options share control; icons also appear in the selected trigger', () => {
  const icon = document => document.createElement('svg');
  const f = harness({ metadata: { local: { icon, description: 'This device only.' } } });
  assert.equal(f.trigger.children[0].hidden, false);
  assert.equal(f.trigger.children[0].children[0].tagName, 'SVG');
  const row = f.popup.children[0];
  assert.equal(row.children[1].children[1].textContent, 'This device only.');
  assert.equal(row.getAttribute('aria-describedby'), row.children[1].children[1].id);
  f.select.value = 'client';
  f.control.sync();
  assert.equal(f.trigger.children[0].hidden, true);
  assert.equal(f.popup.children[1].children[1].children[1].hidden, true);
  f.control.destroy();
});

test('option annotations sit beside the label and remain part of its accessible description', () => {
  const f = harness({ metadata: { local: { annotation: 'Detected' } } });
  const row = f.popup.children[0];
  assert.equal(row.children[1].children[1].hidden, true);
  assert.equal(row.children[2].textContent, 'Detected');
  assert.equal(row.getAttribute('aria-describedby'), row.children[2].id);
  f.control.destroy();
});

test('a custom value label replaces only the trigger text and falls back to the option label', () => {
  let resolved = 'This device';
  const f = harness({ controlOptions: { getValueLabel: option => (option.value === 'local' ? resolved : '') } });
  assert.equal(f.trigger.children[1].textContent, 'This device');
  assert.equal(f.popup.children[0].getAttribute('aria-label'), f.select.options[0].textContent.trim());
  resolved = 'Another device';
  f.control.sync();
  assert.equal(f.trigger.children[1].textContent, 'Another device');
  f.select.value = 'client';
  f.control.sync();
  assert.equal(f.trigger.children[1].textContent, f.select.options[1].textContent.trim());
  f.control.destroy();
});

test('sync updates translations, value and availability without events or needless row replacement', () => {
  const metadata = { local: { description: 'This device only.' } };
  const f = harness({ metadata });
  let changes = 0;
  f.select.addEventListener('change', () => changes++);
  const original = f.popup.children[0];
  open(f);
  key(f, 'ArrowDown');
  f.control.sync();
  assert.equal(f.popup.children[0], original);
  assert.equal(f.trigger.getAttribute('aria-activedescendant'), f.popup.children[1].id);
  f.select.options[1].textContent = '連接 Hub';
  metadata.local.description = '只顯示這台裝置。';
  f.observers[0].callback();
  assert.equal(f.popup.children[1].getAttribute('aria-label'), '連接 Hub');
  assert.equal(f.trigger.getAttribute('aria-activedescendant'), f.popup.children[1].id);
  f.select.value = 'client';
  f.control.sync();
  assert.equal(f.trigger.children[1].textContent, '連接 Hub');
  f.select.disabled = true;
  f.control.sync();
  assert.equal(f.trigger.disabled, true);
  assert.equal(f.trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(changes, 0);
  f.control.destroy();
});

test('only one control is open and window blur, hidden anchor and detachment cancel', () => {
  const f = harness();
  const second = f.addSelect();
  open(f);
  key(f, 'ArrowDown');
  open(second);
  assert.equal(f.trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(f.select.value, 'local');
  assert.equal(f.document.activeElement, second.trigger);
  send(f.window, 'blur');
  assert.equal(second.trigger.getAttribute('aria-expanded'), 'false');
  open(f);
  key(f, 'ArrowDown');
  f.label.hidden = true;
  f.observers.at(-2).callback();
  assert.equal(f.trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(f.select.value, 'local');
  f.label.hidden = false;
  open(f);
  f.label.remove();
  f.observers.at(-2).callback();
  assert.equal(f.trigger.getAttribute('aria-expanded'), 'false');
  f.control.destroy();
  second.control.destroy();
});

test('scroll and resize are frame-coalesced and destroy releases listeners and restores source', () => {
  const f = harness();
  const contains = f.popup.contains.bind(f.popup);
  f.popup.contains = node => {
    assert.notEqual(node, f.window, 'DOM contains accepts Nodes, not the Window resize target');
    return contains(node);
  };
  open(f);
  send(f.window, 'resize');
  send(f.window, 'resize');
  assert.equal(f.frames.size, 1);
  f.control.destroy();
  assert.equal(f.frames.size, 0);
  assert.equal(f.observers.every(observer => !observer.connected), true);
  assert.equal(f.trigger.bindings.size, 0);
  assert.equal(f.popup.bindings.size, 0);
  assert.equal(f.select.hidden, false);
  assert.equal(f.select.getAttribute('aria-hidden'), null);
  assert.equal(f.select.getAttribute('tabindex'), null);
  assert.equal(f.label.getAttribute('for'), f.select.id);
  f.control.destroy();
});

test('unsupported platform keeps native select; empty and all-disabled choices cannot open', () => {
  const unsupported = harness({ supported: false });
  assert.equal(unsupported.control, null);
  assert.equal(unsupported.select.hidden, false);
  assert.equal(unsupported.label.getAttribute('for'), unsupported.select.id);
  const f = harness();
  f.select.options.forEach(option => { option.disabled = true; });
  f.control.sync();
  assert.equal(f.trigger.disabled, true);
  open(f);
  assert.equal(f.trigger.getAttribute('aria-expanded'), 'false');
  f.select.options = [];
  f.control.sync();
  assert.equal(f.trigger.children[1].textContent, '');
  f.control.destroy();
});

test('programmatic value/index changes repaint without saving, and dispose restores native properties', () => {
  const f = harness();
  let changes = 0;
  f.select.addEventListener('change', () => { changes++; });
  f.select.value = 'client';
  assert.equal(f.trigger.children[1].textContent, 'Connect to hub');
  f.select.selectedIndex = 2;
  assert.equal(f.trigger.children[1].textContent, 'Host hub');
  assert.equal(changes, 0);
  f.select.focus();
  assert.equal(isFocused(f.select), true);
  assert.equal(f.document.activeElement, f.trigger);
  f.control.destroy();
  for (const name of ['value', 'selectedIndex', 'focus', 'blur']) assert.equal(Object.hasOwn(f.select, name), false);
  f.select.focus();
  assert.equal(f.document.activeElement, f.select);
});

test('search filters descriptions, skips hidden and disabled rows, and does not commit an empty match', () => {
  const f = harness({
    metadata: { host: { description: 'Serve devices on LAN' } },
    controlOptions: { searchable: true, searchLabel: () => 'Search options', emptyLabel: () => 'No matches' }
  });
  const [input, list, empty] = f.popup.children;
  open(f);
  assert.equal(f.document.activeElement, input);
  assert.equal(isFocused(f.select), true);
  input.value = 'lan';
  send(input, 'input');
  assert.deepEqual(list.children.map(row => row.hidden), [true, true, false, true]);
  assert.equal(input.getAttribute('aria-activedescendant'), list.children[2].id);
  send(input, 'keydown', { key: 'Enter' });
  assert.equal(f.select.value, 'host');
  assert.equal(f.document.activeElement, f.trigger);
  open(f);
  input.value = 'missing';
  send(input, 'input');
  assert.equal(empty.hidden, false);
  assert.equal(empty.textContent, 'No matches');
  assert.equal(input.getAttribute('aria-activedescendant'), null);
  send(input, 'keydown', { key: 'Enter' });
  assert.equal(f.select.value, 'host');
  open(f);
  input.value = 'icloud';
  send(input, 'input');
  send(input, 'keydown', { key: 'ArrowDown' });
  assert.equal(input.getAttribute('aria-activedescendant'), null);
  send(input, 'keydown', { key: 'Escape' });
  assert.equal(f.select.value, 'host');
  f.control.destroy();
});

test('search keeps text editing and IME composition separate from picker navigation', () => {
  const f = harness({ controlOptions: { searchable: true } });
  open(f);
  const input = f.popup.children[0];
  for (const key of [' ', 'Home', 'End']) assert.equal(send(input, 'keydown', { key }).defaultPrevented, false);
  assert.equal(send(input, 'keydown', { key: 'Enter', isComposing: true }).defaultPrevented, false);
  assert.equal(f.trigger.getAttribute('aria-expanded'), 'true');
  f.control.destroy();
});

test('automatic search follows a growing list and groups retain only matching headings', () => {
  const f = harness({ controlOptions: { searchable: 'auto' } });
  const [input, list] = f.popup.children;
  assert.equal(input.hidden, true);
  const extra = Array.from({ length: 12 }, (_, index) => {
    const option = f.document.createElement('option');
    option.value = `model-${index}`;
    option.textContent = `Model ${index}`;
    option.parentElement = { tagName: 'OPTGROUP', label: 'Models', disabled: false };
    return option;
  });
  f.select.options.push(...extra);
  f.control.sync();
  assert.equal(input.hidden, false);
  open(f);
  input.value = 'model 11';
  send(input, 'input');
  assert.deepEqual(list.children.filter(node => !node.hidden).map(node => node.textContent), ['Models', '']);
  assert.equal(list.children.at(-1).getAttribute('aria-label'), 'Model 11');
  input.value = 'local';
  send(input, 'input');
  assert.equal(list.children.find(node => node.className === 'select-control-group').hidden, true);
  f.control.destroy();
});
