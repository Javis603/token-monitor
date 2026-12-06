'use strict';

const { EventEmitter } = require('node:events');
const { setImmediate: nextTurn } = require('node:timers/promises');
const assert = require('node:assert/strict');
const test = require('node:test');
const { attachWindowsAccentDrag } = require('../../src/electron/windowsAccentDrag');

const INITIAL = { x: 100, y: 100, width: 320, height: 490 };

function fixture({ platform = 'win32', release = '10.0.19045', hz = 60, scale = 1 } = {}) {
  const win = new EventEmitter();
  const positions = [];
  const display = { displayFrequency: hz, bounds: { x: 0, y: 0, width: 1024, height: 768 } };
  let bounds = INITIAL;
  let now = 0;
  let accent = true;
  let movingBounds;
  let placement;
  let prevented;
  let timerDelay = null;
  const messages = new Map();
  const scaleRect = (rect, ratio) => Object.fromEntries(
    Object.entries(rect).map(([key, value]) => [key, Math.round(value * ratio)])
  );
  Object.assign(win, {
    hookWindowMessage: (message, callback) => messages.set(message, callback),
    getBounds: () => scaleRect(bounds, 1 / scale),
    isDestroyed: () => false,
    isMaximized: () => false,
    isFullScreen: () => false,
  });
  const screen = {
    getDisplayMatching: () => display,
    dipToScreenRect: (_win, rect) => scaleRect(rect, scale),
  };
  const native = {
    getBounds: () => bounds,
    movingBounds: () => movingBounds,
    matchPosition(_param, expected, skip) {
      if (!Object.keys(expected).every(key => expected[key] === placement[key])) return false;
      prevented = skip;
      return true;
    },
    schedule(delay) { timerDelay = delay; return 1; },
    cancel() { timerDelay = null; },
    place(next) { positions.push([next.x, next.y]); bounds = next; return true; },
  };
  attachWindowsAccentDrag(win, screen, () => accent, { platform, release, now: () => now, native });
  return {
    command(command = 0xf012) {
      const wParam = Buffer.alloc(8);
      wParam.writeUInt16LE(command);
      messages.get(0x0112)?.(wParam);
    },
    move(time, proposed, position = proposed) {
      now = time;
      prevented = false;
      movingBounds = { ...bounds, ...proposed };
      placement = { ...bounds, ...position };
      messages.get(0x0216)?.();
      messages.get(0x0046)?.();
      if (!prevented) bounds = placement;
      return prevented;
    },
    fireTimer(time) {
      now = time;
      const wParam = Buffer.alloc(8);
      wParam.writeBigUInt64LE(0x544d4452n);
      messages.get(0x0113)?.(wParam);
    },
    timerDelay: () => timerDelay,
    bounds: () => bounds,
    async end(nativeBounds) {
      win.emit('moved');
      if (nativeBounds) bounds = nativeBounds;
      await nextTurn();
    },
    deactivate() { accent = false; },
    positions,
  };
}

test('keeps native caption moves to one per display interval and uses the latest position at release', async () => {
  const f = fixture();
  f.command();
  assert.equal(f.move(0, { x: 110 }), false);
  assert.equal(f.move(8, { x: 120 }), true);
  assert.equal(f.move(16, { x: 130 }), true);
  assert.equal(f.move(24, { x: 140 }), false);
  assert.equal(f.move(32, { x: 150 }), true);
  assert.equal(f.move(40, { x: 160 }), false);
  assert.equal(f.move(48, { x: 170, y: 104 }), true);
  await f.end();
  assert.deepEqual(f.positions, [[170, 104]]);
});

test('uses the display rate and a 60 Hz fallback if the display reports an unusable rate', () => {
  for (const [hz, time] of [[120, 9], [1, 17]]) {
    const f = fixture({ hz });
    f.command();
    assert.equal(f.move(0, { x: 110 }), false);
    assert.equal(f.move(4, { x: 120 }), true);
    assert.equal(f.move(time, { x: 130 }), false);
  }
});

test('leaves Windows 11, keyboard moves and other materials on the normal path', () => {
  const windows11 = fixture({ release: '10.0.22000' });
  const mac = fixture({ platform: 'darwin' });
  const keyboard = fixture();
  const acrylic = fixture();
  acrylic.deactivate();
  for (const [f, command] of [[windows11, 0xf012], [mac, 0xf012], [keyboard, 0xf010], [acrylic, 0xf012]]) {
    f.command(command);
    assert.equal(f.move(0, { x: 110 }), false);
    assert.equal(f.move(4, { x: 120 }), false);
  }
});

test('hands the rest of the drag to Windows when the proposed bounds cross a display edge', async () => {
  const f = fixture();
  f.command();
  assert.equal(f.move(0, { x: 110 }), false);
  assert.equal(f.move(4, { x: 120 }), true);
  assert.equal(f.move(8, { x: 730 }), false);
  assert.equal(f.move(10, { x: 130 }), false);
  await f.end();
  assert.deepEqual(f.positions, []);
});

test('preserves native placements including cancelling with Escape', async () => {
  for (const bounds of [INITIAL, { x: 0, y: 0, width: 512, height: 768 }]) {
    const f = fixture();
    f.command();
    f.move(0, { x: 110 });
    f.move(4, { x: 120 });
    await f.end(bounds);
    assert.deepEqual(f.positions, []);
  }
});

test('leaves unrelated native placements alone during a drag', async () => {
  const f = fixture();
  f.command();
  assert.equal(f.move(0, { x: 110 }), false);
  assert.equal(f.move(4, { x: 120 }), true);
  assert.equal(f.move(6, { x: 130 }, { x: 150, width: 400 }), false);
  await f.end();
  assert.deepEqual(f.positions, []);
});

test('places the latest pending point when the pointer pauses during a drag', async () => {
  const f = fixture();
  f.command();
  assert.equal(f.move(0, { x: 110 }), false);
  assert.equal(f.move(4, { x: 120 }), true);
  assert.equal(f.timerDelay(), 13);
  assert.equal(f.move(8, { x: 130 }), true);
  assert.equal(f.timerDelay(), 13);
  f.fireTimer(17);
  assert.equal(f.timerDelay(), null);
  assert.deepEqual(f.positions, [[130, 100]]);
  await f.end();
  assert.deepEqual(f.positions, [[130, 100]]);
});

test('preserves exact physical positions when scaled display coordinates round', async () => {
  for (const scale of [1.25, 2]) {
    for (const pause of [true, false]) {
      const f = fixture({ scale });
      f.command();
      assert.equal(f.move(0, { x: scale === 2 ? 101 : 102 }), false);
      assert.equal(f.move(4, { x: 107 }), true);
      if (pause) f.fireTimer(17);
      await f.end();
      assert.deepEqual(f.positions, [[107, 100]]);
    }
  }
});

test('applies the first departure after returning to the drag origin', async () => {
  const f = fixture();
  f.command();
  assert.equal(f.move(0, { x: 110 }), false);
  assert.equal(f.move(4, { x: 100 }), false);
  assert.equal(f.move(8, { x: 120 }), false);
  await f.end();
  assert.equal(f.bounds().x, 120);
});
