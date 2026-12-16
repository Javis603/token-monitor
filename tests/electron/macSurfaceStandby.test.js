// @ts-check
'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { createSurfaceStandby, nearSurface } = require('../../src/electron/macSurfaceStandby.mts');

/** @typedef {Parameters<ReturnType<typeof createSurfaceStandby>['capture']>[0]} Options */

function fixture() {
  /** @type {string[]} */
  const events = [];
  /** @type {Options['input']} */
  let press = () => assert.fail('missing native panel');
  const bounds = { x: 1400, y: 330, width: 54, height: 176 };
  const image = {
    isEmpty: () => false, getSize: () => ({ width: 108, height: 352 }), toBitmap: () => Buffer.alloc(0)
  };
  const source = /** @type {import('electron').BrowserWindow} */ (/** @type {unknown} */ ({
    hasShadow: () => true, getBounds: () => ({ ...bounds }), isDestroyed: () => false,
    webContents: { capturePage: async () => image, executeJavaScript: async () => true }
  }));
  /** @type {() => void} */
  let closePanel = () => assert.fail('missing panel');
  class Panel extends EventEmitter {
    destroyed = false;
    contentView = { addChildView() {} };
    /** @param {{hasShadow: boolean}} options */
    constructor(options) { super(); assert.equal(options.hasShadow, true); }
    /** @param {boolean} enabled @param {string} level @param {number} relative */
    setAlwaysOnTop(enabled, level, relative) { assert.deepEqual([enabled, level, relative], [true, 'floating', 1]); }
    /** @param {number} opacity */
    setOpacity(opacity) { events.push('opacity ' + opacity); }
    setVisibleOnAllWorkspaces() {}
    setHiddenInMissionControl() {}
    showInactive() { events.push('show'); closePanel = () => this.destroy(); }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; events.push('destroy'); this.emit('closed'); }
  }
  const electron = /** @type {typeof import('electron')} */ (/** @type {unknown} */ ({
    BaseWindow: Panel, ImageView: class { setImage() {} setBounds() {} },
    nativeImage: {
      /** @param {Buffer} _data @param {import('electron').CreateFromBitmapOptions} options */
      createFromBitmap(_data, options) { events.push('scale ' + options.scaleFactor); return image; }
    }
  }));
  const standby = createSurfaceStandby(electron, (_win, callback) => {
    press = callback;
    return () => events.push('unregister');
  });
  /** @type {Options} */
  const options = { source, level: 'floating', vibrancy: false,
    prepare: (_win, cleanup) => cleanup(() => events.push('dispose')),
    valid: () => true, sleep: () => events.push('sleep'), resume: () => events.push('resume'),
    input: type => events.push('input ' + type), logger: () => events.push('error') };
  return { events, standby, options, bounds, close: () => closePanel(), press: (/** @type {Parameters<Options['input']>[0]} */ type) => press(type, bounds) };
}

test('standby cancels a pending capture on stop, data change, newly active surface or display move', async () => {
  for (const change of ['stop', 'data', 'pointer', 'move']) {
    const { standby, options, events, bounds } = fixture();
    let active = false;
    options.valid = () => !active;
    const pending = standby.capture(options);
    if (change === 'stop') standby.clear();
    if (change === 'data') standby.wake();
    if (change === 'pointer') active = true;
    if (change === 'move') bounds.y += 1;
    await pending;
    assert.deepEqual(events, [], change);
    assert.equal(standby.sleeping(), false);
  }
});

test('native setup failure releases its resources without retiring the live page', async () => {
  const { standby, options, events } = fixture();
  await standby.capture({ ...options, prepare(win, cleanup) {
    options.prepare(win, cleanup);
    throw new Error('mask');
  } });
  assert.deepEqual(events, ['scale 2', 'dispose', 'destroy', 'error']);
  assert.equal(standby.sleeping(), false);
});

test('a native press spans wake and first paint without dropping release or creating a second page', async () => {
  const { standby, options, events, press } = fixture();
  await standby.capture(options);
  await standby.capture(options);
  assert.equal(standby.sleeping(), true);
  standby.wake();
  standby.reveal(options.source);
  press('down');
  await Promise.resolve();
  assert.equal(events.at(-1), 'opacity 0', 'first paint may complete before the queued press');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ['scale 2', 'show', 'sleep', 'resume', 'opacity 0', 'input down']);
  press('up');
  await new Promise(resolve => setImmediate(resolve));
  standby.clear();
  press('down');
  assert.deepEqual(events.slice(6), ['input up', 'unregister', 'dispose', 'destroy']);
});

test('an approach wakes before entry and a late paint cannot touch a stopped panel', async () => {
  const { standby, options, events, bounds } = fixture();
  assert.equal(nearSurface({ x: 1390, y: 360 }, bounds), true);
  assert.equal(nearSurface({ x: 700, y: 400 }, bounds), false);
  await standby.capture(options);
  standby.wake();
  standby.reveal(options.source);
  standby.clear();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ['scale 2', 'show', 'sleep', 'resume', 'unregister', 'dispose', 'destroy']);
});

test('Electron destroying a native panel on immediate exit never creates a replacement page', async () => {
  const { standby, options, events, close } = fixture();
  await standby.capture(options);
  close();
  standby.wake();
  assert.deepEqual(events, ['scale 2', 'show', 'sleep', 'destroy', 'unregister', 'dispose']);
});

test('the paint deadline releases idle covers but lets a held drag finish', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const held of [false, true]) {
    const { standby, options, events, press } = fixture();
    await standby.capture(options);
    if (held) {
      press('down');
      await new Promise(resolve => setImmediate(resolve));
    } else standby.wake();
    t.mock.timers.tick(2100);
    if (held) {
      press('drag');
      press('up');
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(events.slice(4, 8), ['input down', 'opacity 0', 'input drag', 'input up']);
    }
    assert.deepEqual(events.slice(-3), ['unregister', 'dispose', 'destroy']);
  }
});
