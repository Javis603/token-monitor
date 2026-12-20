'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { createRetainedWindow, restoreRetainedWindowHost, restoreRetainedWindowState } = require('../../src/electron/retainedWindow');

test('frame-starved visible restores complete via synchronous fallback before the queue continues', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  const win = f.create({ width: 400, height: 600, show: true });
  const scripts = [];
  let finishFallback;
  win.webContents.executeJavaScript = script => {
    scripts.push(script);
    return scripts.length === 1 ? new Promise(() => {}) : new Promise(resolve => { finishFallback = resolve; });
  };
  let complete = false;
  const restored = restoreRetainedWindowState(win).then(() => { complete = true; });
  t.mock.timers.tick(1000);
  await Promise.resolve();
  assert.equal(scripts.length, 2);
  assert.match(scripts[1], /"afterPaint":false/);
  assert.equal(complete, false, 'the queue must wait until the fallback actually restores the page');
  finishFallback();
  await restored;
  assert.equal(complete, true);
});

test('hidden restores retain the viewport until show and obsolete owners cannot replay it', async () => {
  const f = fixture();
  const old = f.create({ width: 400, height: 600, show: false });
  const scripts = [];
  old.webContents.executeJavaScript = async script => { scripts.push(script); };
  await restoreRetainedWindowState(old);
  assert.match(scripts[0], /"releaseSnapshot":false/);
  const win = f.create({ width: 400, height: 600, show: true }, old);
  old.emit('show');
  assert.equal(scripts.length, 1, 'a delayed show on an obsolete host must not touch the transferred page');
  await restoreRetainedWindowState(win);
  assert.match(scripts[1], /"releaseSnapshot":true/);
});

test('each show stays transparent until the retained page paints, and a stale paint cannot reveal a newer show', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  const reveals = [];
  const win = f.create({ width: 400, height: 600, show: true }, undefined, {
    beforeReveal: host => reveals.push([host, host.opacities.length])
  });
  const paints = [];
  win.webContents.executeJavaScript = script => {
    assert.match(script, /visibilityState/);
    return new Promise(resolve => paints.push(resolve));
  };
  win.emit('show');
  assert.deepEqual(win.opacities, [0]);
  win.emit('show');
  assert.equal(paints.length, 1, 'show() on a shown host must not hide it again');
  win.emit('hide');
  win.emit('show');
  paints[0]();
  await Promise.resolve();
  assert.deepEqual(win.opacities, [0, 0, 0], 'the first show resolved after a newer show began');
  paints[1]();
  await Promise.resolve();
  assert.deepEqual(win.opacities, [0, 0, 0, 1]);
  assert.deepEqual(reveals, [[win, 3]], 'beforeReveal runs once, for the live reveal, before the host turns opaque');
  t.mock.timers.tick(1000);
  assert.deepEqual(win.opacities, [0, 0, 0, 1], 'a completed reveal clears its fallback');
  win.emit('hide');
  win.emit('show');
  win.emit('hide');
  paints[2]();
  await Promise.resolve();
  t.mock.timers.tick(1000);
  assert.deepEqual(win.opacities, [0, 0, 0, 1, 0, 0, 0], 'hiding stays transparent and cancels a pending reveal');
});

test('a show whose page never paints is revealed by the fallback, and obsolete hosts are left alone', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  let reveals = 0;
  const old = f.create({ width: 400, height: 600, show: true }, undefined, { beforeReveal: () => reveals++ });
  let paint;
  old.webContents.executeJavaScript = () => new Promise(resolve => { paint = resolve; });
  old.emit('show');
  t.mock.timers.tick(999);
  assert.deepEqual(old.opacities, [0]);
  t.mock.timers.tick(1);
  assert.deepEqual(old.opacities, [0, 1]);
  paint();
  await Promise.resolve();
  assert.deepEqual(old.opacities, [0, 1], 'a paint after the fallback reveal must not reveal again');
  assert.equal(reveals, 1);
  old.emit('hide');
  old.emit('show');
  f.create({ width: 400, height: 600, show: true }, old);
  paint();
  await Promise.resolve();
  assert.deepEqual(old.opacities, [0, 1, 0, 0], 'a paint after the page moved hosts must not reveal the old host');
  old.emit('hide');
  old.emit('show');
  assert.deepEqual(old.opacities, [0, 1, 0, 0], 'a transferred page belongs to its new host');
});

test('a resize emitted while minimizing cannot leave the retained view at 0×0 after restore', () => {
  const f = fixture();
  const win = f.create({ width: 400, height: 600, show: true });
  const view = f.views[0];
  assert.deepEqual(view.bounds, { x: 0, y: 0, width: 400, height: 600 });
  // Windows reports a 0×0 content size for a minimized host, and minimize can
  // emit 'resize' in that state.
  win.minimized = true;
  win.size = [0, 0];
  win.emit('resize');
  win.emit('minimize');
  assert.deepEqual(view.bounds, { x: 0, y: 0, width: 400, height: 600 }, 'a minimized size must not reach the view');
  // Restoring to the same bounds emits 'restore' without another 'resize'.
  win.minimized = false;
  win.size = [400, 600];
  win.emit('restore');
  assert.deepEqual(view.bounds, { x: 0, y: 0, width: 400, height: 600 });
  // Bounds that changed while minimized are applied when the host is restored.
  win.minimized = true;
  win.size = [0, 0];
  win.emit('resize');
  win.minimized = false;
  win.size = [420, 640];
  win.emit('restore');
  assert.deepEqual(view.bounds, { x: 0, y: 0, width: 420, height: 640 });
});

function fixture() {
  const views = [];
  const hosts = [];
  function fail(stage) {
    if (fault === stage) throw Error(stage);
  }
  let fault;
  class BaseWindow extends EventEmitter {
    constructor(options) {
      super();
      hosts.push(this);
      this.options = options;
      this.size = [options.width, options.height];
      this.contentView = { children: [], addChildView: view => {
        fail('attach');
        for (const host of hosts) host.contentView.children = [];
        this.contentView.children = [view];
        if (this === hosts.at(-1)) fail('attached');
      } };
    }
    getContentSize() { return this.size; }
    isDestroyed() { return this.destroyed === true; }
    isVisible() { return this.options.show === true; }
    isMinimized() { return this.minimized === true; }
    setTitle(title) { this.title = title; }
    setOpacity(value) { (this.opacities ||= []).push(value); }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  class WebContentsView {
    constructor(options) {
      this.options = options;
      const webContents = new EventEmitter();
      Object.assign(webContents, {
        closes: 0, focuses: 0, getTitle: () => 'Token Monitor',
        isDestroyed: () => webContents.closes > 0,
        close: () => webContents.closes++, focus: () => webContents.focuses++
      });
      this.webContents = webContents;
      views.push(this);
    }
    setBackgroundColor(color) { fail('background'); this.color = color; }
    setBounds(bounds) { if (bounds.width === 38) fail('resize'); this.bounds = bounds; }
  }
  return { views, hosts, inject: stage => { fault = stage; }, create: (options, previous, hooks) => createRetainedWindow({ BaseWindow, WebContentsView }, options, previous, hooks) };
}

test('changing transparency and mini-window chrome retains a single page across repeated host transfers', () => {
  const f = fixture();
  let win = f.create({ width: 400, height: 600, transparent: false, webPreferences: { contextIsolation: true } });
  const page = win.webContents;
  for (const options of [
    { width: 400, height: 600, transparent: true },
    { width: 18, height: 34, thickFrame: false },
    { width: 400, height: 600, transparent: false }
  ]) {
    const old = win;
    win = f.create(options, old);
    old.destroy();
    assert.equal(win.webContents, page);
    assert.equal(page.isDestroyed(), false, 'closing the old host must leave the page alive');
    const bounds = { ...f.views[0].bounds };
    old.size = [999, 999];
    old.emit('resize');
    assert.deepEqual(f.views[0].bounds, bounds, 'old host events cannot resize the retained view');
  }
  assert.equal(f.views.length, 1);
  assert.deepEqual(f.views[0].options.webPreferences, { contextIsolation: true });
  win.destroy();
  assert.equal(page.closes, 1, 'closing the final host releases its page exactly once');
});

test('content sizing, keyboard focus and title follow only the current owner', () => {
  const f = fixture();
  const old = f.create({ width: 400, height: 600 });
  const win = f.create({ width: 18, height: 34 }, old);
  const page = win.webContents;
  assert.equal(win.title, 'Token Monitor');
  win.size = [80, 34]; win.emit('resize');
  assert.deepEqual(f.views[0].bounds, { x: 0, y: 0, width: 80, height: 34 });
  old.emit('focus');
  assert.equal(page.focuses, 0);
  win.emit('focus');
  assert.equal(page.focuses, 1);
  page.emit('page-title-updated', {}, 'Updated title');
  assert.equal(win.title, 'Updated title');
  assert.equal(old.title, 'Token Monitor');
  assert.equal(page.listenerCount('page-title-updated'), 1);
});

test('an interrupted host transfer returns the page to the handle before retrying', () => {
  const f = fixture();
  const handle = f.create({ width: 38, height: 50 });
  const page = handle.webContents;
  const failed = f.create({ width: 340, height: 650 }, handle);
  restoreRetainedWindowHost(handle);
  assert.equal(failed.isDestroyed(), true);
  assert.equal(page.isDestroyed(), false);
  assert.deepEqual(f.views[0].bounds, { x: 0, y: 0, width: 38, height: 50 });
  handle.emit('focus');
  assert.equal(page.focuses, 1);

  const retry = f.create({ width: 340, height: 650 }, handle);
  handle.destroy();
  assert.equal(retry.webContents, page);
  assert.equal(page.isDestroyed(), false);
  assert.equal(f.views.length, 1);
  assert.deepEqual(f.views[0].bounds, { x: 0, y: 0, width: 340, height: 650 });
});

for (const stage of ['background', 'attach', 'attached', 'resize']) {
  test(`failed host initialization at ${stage} cleans up only the candidate and permits another transfer`, () => {
    const f = fixture();
    const widget = f.create({ width: 340, height: 650 });
    f.inject(stage);
    for (let i = 0; i < 2; i++) {
      assert.throws(() => f.create({ width: 38, height: 50 }, widget), new RegExp(stage));
      assert.deepEqual(f.hosts.filter(host => !host.isDestroyed()), [widget]);
      assert.equal(widget.contentView.children[0], f.views[0]);
      assert.equal(widget.webContents.closes, 0);
    }
    f.inject(null);
    const retry = f.create({ width: 38, height: 50 }, widget);
    widget.destroy();
    assert.equal(retry.webContents, widget.webContents);
    retry.destroy();
    assert.equal(widget.webContents.closes, 1);
  });
}

test('failure without a previous host releases the new page and window', () => {
  const f = fixture();
  f.inject('attach');
  assert.throws(() => f.create({ width: 340, height: 650 }), /attach/);
  assert.equal(f.hosts[0].isDestroyed(), true);
  assert.equal(f.views[0].webContents.closes, 1);
});
