'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { dragWindowsBubble } = require('../../src/electron/windowsBubbleDrag');

function fakeWindow() {
  const hooks = new Map();
  return Object.assign(new EventEmitter(), {
    hooks,
    isDestroyed: () => false,
    hookWindowMessage: (id, callback) => hooks.set(id, callback),
    unhookWindowMessage: id => hooks.delete(id)
  });
}

test('native move stays active until Windows exits the move loop and releases its hooks', async () => {
  const win = fakeWindow();
  const result = dragWindowsBubble(win, () => true);
  win.hooks.get(0x231)();
  win.hooks.get(0x232)();
  assert.equal(await result, true);
  assert.equal(win.hooks.size, 0);
  assert.equal(win.listenerCount('closed'), 0);
});

test('unavailable or ignored Windows moves permit fallback and closing the host ends the drag', async () => {
  const win = fakeWindow();
  for (const post of [() => false, () => { throw new Error('unavailable'); }, () => true]) {
    assert.equal(await dragWindowsBubble(win, post), false);
    assert.equal(win.hooks.size, 0);
    assert.equal(win.listenerCount('closed'), 0);
  }
  const closed = dragWindowsBubble(win, () => true);
  win.emit('closed');
  assert.equal(await closed, true);
});

function renderer(platform = 'win32') {
  const app = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  const calls = [];
  const native = Promise.withResolvers();
  const context = {
    state: { floatingBubble: { collapsed: true }, appInfo: { platform } },
    els: { floatingBubbleTab: { classList: { add() {}, remove() {} } } },
    clearHoverRevealTimer() {},
    suppressHoverRevealUntilReentry: false,
    window: { tokenMonitor: {
      dragWindowsBubble() { calls.push('native'); return native.promise; },
      moveFloatingBubble() { calls.push('move'); },
      expandFloatingBubble() { calls.push('expand'); }
    } }
  };
  vm.runInNewContext(app.slice(app.indexOf('let floatingBubbleDrag ='), app.indexOf('function appearancePatchFromControls')), context);
  const send = (type, screenX) => context[`handleFloatingBubblePointer${type}`]({
    button: 0, pointerId: 1, pointerType: 'mouse', screenX, screenY: 20, preventDefault() {}
  });
  send('Down', 10);
  return { calls, send, native, context };
}

test('one Windows drag replaces per-pointer moves, including the final pointerup', async () => {
  const { calls, send, native, context } = renderer();
  for (let x = 11; x < 100; x++) send('Move', x);
  assert.deepEqual(calls, ['native']);
  native.resolve(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(context.suppressHoverRevealUntilReentry, true);
  send('Up', 100);
  assert.deepEqual(calls, ['native']);
});

test('a quick release before Windows declines uses the drop point unless another gesture started', async () => {
  for (const superseded of [false, true]) {
    const { send, native, context } = renderer();
    const drops = [];
    context.window.tokenMonitor.moveFloatingBubble = offset => drops.push([offset.dropX, offset.dropY]);
    send('Move', 15);
    send('Up', 32);
    if (superseded) {
      send('Down', 40);
      send('Up', 40);
    }
    native.resolve(false);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(drops, superseded ? [] : [[32, 20]]);
  }
});

test('a click still expands, and fallback tracks the pointer without retrying native drag', async () => {
  const click = renderer();
  click.send('Move', 13);
  click.send('Up', 13);
  assert.deepEqual(click.calls, ['expand']);
  const fallback = renderer();
  fallback.send('Move', 15);
  fallback.native.resolve(false);
  await new Promise(resolve => setImmediate(resolve));
  fallback.send('Move', 18);
  fallback.send('Up', 18);
  assert.deepEqual(fallback.calls, ['native', 'move', 'move', 'move']);
  const mac = renderer('darwin');
  mac.send('Move', 15);
  mac.send('Up', 15);
  assert.deepEqual(mac.calls, ['move', 'move']);
});
