'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { createLimitsHistoryController } = require('../../src/electron/limits/historyController');

function linuxPreviewFixture(t, { platform = 'linux', workArea = { x: 0, y: 0, width: 1600, height: 900 }, ownerBounds = { x: 100, y: 100, width: 300, height: 700 } } = {}) {
  const f = { pointer: { x: 200, y: 180 }, timer: null, reads: [] };
  const owner = new EventEmitter();
  owner.webContents = { getZoomFactor: () => 1, send() {} };
  owner.getBounds = () => ownerBounds;
  owner.isVisible = () => true;
  owner.isDestroyed = () => false;
  owner.isFocused = () => false;
  class Preview extends EventEmitter {
    constructor(options) {
      super();
      this.bounds = { x: 0, y: 0, width: options.width, height: options.height };
      this.visible = options.show;
      this.ignoreMouse = false;
      f.window = this;
      this.webContents = new EventEmitter();
      Object.assign(this.webContents, {
        isDestroyed: () => false,
        setWindowOpenHandler() {},
        setZoomFactor() {},
        getZoomFactor: () => 1,
        send(channel, payload) {
          if (channel !== 'limitsHistory:render') return;
          f.lastPayload = payload;
          handlers.get('limitsHistory:resize')({ sender: f.window.webContents }, 360, payload.renderToken, false, false);
        }
      });
    }
    static fromWebContents(sender) { return sender === owner.webContents ? owner : null; }
    isMinimized() { return false; }
    setVibrancy() {}
    setBackgroundMaterial() {}
    setBackgroundColor() {}
    getOpacity() { return 1; }
    setOpacity() {}
    setIgnoreMouseEvents(value) { this.ignoreMouse = value; }
    isDestroyed() { return f.destroyed === true; }
    loadFile() { return Promise.resolve(); }
    setBounds(bounds) { this.bounds = bounds; }
    getBounds() { return this.bounds; }
    isVisible() { return this.visible; }
    isFocused() { return false; }
    hide() { this.visible = false; }
    show() { throw new Error('preview must use showInactive'); }
    showInactive() { this.visible = true; }
    destroy() { f.destroyed = true; this.emit('closed'); }
  }
  const handlers = new Map();
  f.controller = createLimitsHistoryController({
    BrowserWindow: Preview,
    screen: {
      getDisplayMatching: () => ({ workArea }),
      getCursorScreenPoint: () => f.pointer
    },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn), on: (name, fn) => handlers.set(name, fn) },
    setFadeTimer: () => 1,
    clearFadeTimer() {},
    platform,
    setTimer: fn => { f.timer = fn; return 1; },
    clearTimer: () => { f.timer = null; },
    isOwner: win => win === owner,
    read: key => { f.reads.push(key); return { source: 'a', key }; }
  });
  f.shown = () => Boolean(f.window?.visible && !f.window?.ignoreMouse);
  f.controller.register();
  f.open = async (key = 'a', interactive = false, rect = { x: 0, y: 50, width: 300, height: 100 }) => {
    const result = await handlers.get('limitsHistory:open')({ sender: owner.webContents }, { key, interactive, rect });
    if (f.window && !f.loaded) { f.loaded = true; f.window.webContents.emit('did-finish-load'); }
    return result;
  };
  f.fromOwner = (event, key = 'a') => handlers.get(`limitsHistory:${event}`)({ sender: owner.webContents }, key);
  f.fromPanel = (event) => handlers.get(`limitsHistory:${event}`)({ sender: f.window.webContents });
  f.fire = () => { const cb = f.timer; f.timer = null; assert.ok(cb, 'expected pending close timer'); cb(); };
  t.after(() => f.controller.dispose());
  return f;
}

test('Linux XWayland dismisses hover preview when getCursorScreenPoint stays frozen inside anchor or panel after leave', async t => {
  const f = linuxPreviewFixture(t, { platform: 'linux' });
  await f.open('a');
  assert.equal(f.shown(), true);

  // Pointer leaves owner row onto a native Wayland window; XWayland cursor freezes inside anchor.
  f.pointer = { x: 220, y: 180 };
  f.fromOwner('leave', 'a');
  f.fire();
  assert.equal(f.shown(), false, 'frozen anchor cursor on Linux must not pin hover preview open');

  // Reopen, cross into panel, then leave panel onto desktop with cursor frozen inside panel.
  await f.open('a');
  assert.equal(f.shown(), true);
  f.fromPanel('enter');
  f.fromOwner('leave', 'a');
  f.pointer = { x: 450, y: 200 };
  f.fire();
  assert.equal(f.shown(), true, 'late owner leave must not close while panel is hovered');

  f.fromPanel('leave');
  // Even if XWayland cursor stays frozen inside panel bounds (or drifts 1px inside panel),
  // neither owner nor panel has received pointerenter since leave.
  f.pointer = { x: 451, y: 200 };
  f.fire();
  assert.equal(f.shown(), false, 'frozen panel cursor on Linux must not pin hover preview open');
});

test('Linux native Wayland {0, 0} cursor dismisses hover preview even when anchor touches origin', async t => {
  const f = linuxPreviewFixture(t, {
    platform: 'linux',
    ownerBounds: { x: 0, y: 0, width: 300, height: 700 }
  });
  f.pointer = { x: 0, y: 0 };
  await f.open('a', false, { x: 0, y: 0, width: 300, height: 100 });
  assert.equal(f.shown(), true);

  f.fromOwner('leave', 'a');
  f.fire();
  assert.equal(f.shown(), false, 'Wayland {0, 0} cursor must not pin hover preview open');
});

test('Linux frozen cursor inside panel does not block subsequent hover opens on another row', async t => {
  const f = linuxPreviewFixture(t, { platform: 'linux' });
  await f.open('a');
  f.fromPanel('enter');
  f.fromPanel('leave');
  // XWayland leaves cursor frozen inside panel bounds even though pointer moved away.
  f.pointer = { x: 450, y: 200 };
  assert.equal(await f.open('b'), true, 'stale Linux panel cursor must not block hovering another row');
  assert.equal(f.lastPayload.key, 'b');
});

test('crossingGap retries are bounded on both Linux and non-Linux platforms instead of looping forever', async t => {
  for (const platform of ['linux', 'win32']) {
    const f = linuxPreviewFixture(t, { platform });
    await f.open('a');
    assert.equal(f.shown(), true);
    // Start leaving from anchor, then move into the 8px gap and stop there.
    f.pointer = { x: 398, y: 200 };
    f.fromOwner('leave', 'a');
    f.pointer = { x: 404, y: 200 };
    for (let step = 0; step < 3; step += 1) {
      f.fire();
      assert.equal(f.shown(), true, `${platform} allows bounded gap crossing retry ${step + 1}`);
      assert.ok(f.timer);
    }
    f.fire();
    assert.equal(f.shown(), false, `${platform} dismisses after bounded gap retries expire`);
    assert.equal(f.timer, null);
  }
});

test('Linux delayed panel leave preserves owner hover when returning to the source row', async t => {
  const f = linuxPreviewFixture(t, { platform: 'linux' });
  await f.open('a');
  f.fromPanel('enter');
  // Returning from preview to source row: owner enter arrives before delayed panel leave.
  f.fromOwner('enter', 'a');
  f.fromPanel('leave');
  f.fire();
  assert.equal(f.shown(), true, 'owner hover must keep preview open after delayed panel leave');
});

test('Linux keeps bounded gap retries even when leavePoint is already inside crossingGap', async t => {
  const f = linuxPreviewFixture(t, { platform: 'linux' });
  await f.open('a');
  f.pointer = { x: 404, y: 200 };
  f.fromOwner('leave', 'a');
  f.fire();
  assert.equal(f.shown(), true, 'unchanged cursor inside crossingGap must still retry');
  assert.ok(f.timer);
});

test('renderer app.js dismisses limits history on panel scroll, view change, settings open and row removal', () => {
  const appSource = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  assert.match(appSource, /els\.limitsPanel\?\.addEventListener\('scroll',\s*\(\)\s*=>\s*\{\s*if \(hasActiveOrPendingLimitsHistory\(\)\) dismissLimitsHistory\(\);/s);
  assert.match(appSource, /if \(state\.breakdown !== 'limits' && hasActiveOrPendingLimitsHistory\(\)\) dismissLimitsHistory\(\);/);
  assert.match(appSource, /function openSettingsPanel\(section\)[\s\S]*?if \(hasActiveOrPendingLimitsHistory\(\)\) dismissLimitsHistory\(\);/);
  assert.match(appSource, /els\.settingsButton\.addEventListener\('click',[\s\S]*?if \(hasActiveOrPendingLimitsHistory\(\)\) dismissLimitsHistory\(\);/);
  assert.match(appSource, /function hidePeriodContentForMessage\(message\)[\s\S]*?if \(hasActiveOrPendingLimitsHistory\(\)\) dismissLimitsHistory\(\);/);
  assert.match(appSource, /rendererDom\.reconcileChildren\(els\.limitsPanel, \[\]\);\s*if \(hasActiveOrPendingLimitsHistory\(\)\) dismissLimitsHistory\(\);/s);
  assert.match(appSource, /rendererDom\.reconcileChildren\(els\.limitsPanel, nodes\);\s*animateLimitResets\(resetMotionSnapshot\);\s*if \(hasActiveOrPendingLimitsHistory\(\)\)/s);

  const viewSource = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/limits/windowsView.js'), 'utf8');
  assert.match(viewSource, /if \(!interactive && \(rect\.width <= 0 \|\| rect\.height <= 0\)\) return;/);
});
