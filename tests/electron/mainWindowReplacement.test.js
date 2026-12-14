'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const retained = require('../../src/electron/retainedWindow');
const taskbar = require('../../src/electron/windowsTaskbarZOrder');
const { applyBubbleProfile, applyWidgetProfile } = require('../../src/electron/windowPresentation.mts');
const { handoffWindow } = require('../../src/electron/windowLifecycle');

const source = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
function functionSource(name, next) {
  const start = source.indexOf(`function ${name}(`);
  return source.slice(source.slice(start - 6, start) === 'async ' ? start - 6 : start, source.indexOf(next, start));
}

class Window extends EventEmitter {
  constructor(state = {}) { super(); Object.assign(this, { visible: true, focused: false, minimized: false, bounds: { x: 20, y: 30, width: 400, height: 600 } }, state); }
  contentView = {
    children: [],
    addChildView(view) {
      if (view.parent) view.parent.children = [];
      view.parent = this;
      this.children = [view];
    }
  };
  getContentSize() { return [this.bounds.width, this.bounds.height]; }
  isAlwaysOnTop() { return this.top; }
  setAlwaysOnTop(top) { this.top = top; }
  setOpacity() {}
  moveTop() { this.raised = true; }
  isDestroyed() { return this.destroyed === true; }
  isVisible() { return this.visible; }
  isFocused() { return this.focused; }
  isMinimized() { return this.minimized; }
  getBounds() { return this.bounds; }
  focus() { this.focused = true; }
  show() { this.visible = true; this.emit('show'); }
  minimize() { this.minimized = true; }
  destroy() { this.destroyed = true; this.emit('closed'); }
}

function fixture(state = {}) {
  const row = { isConnected: true, scrollTop: 85, scrollLeft: 0 };
  // Run the actual snapshot scripts in a separate page context across host changes.
  const renderer = vm.createContext({
    document: { visibilityState: 'visible', querySelectorAll: () => [row] },
    requestAnimationFrame: setImmediate, cancelAnimationFrame: clearImmediate
  });
  class WebContentsView {
    webContents = Object.assign(new EventEmitter(), {
      getTitle: () => '', isDestroyed() { return !!this.closed; }, close() { this.closed = true; },
      executeJavaScript: async script => vm.runInContext(script, renderer)
    });
    setBackgroundColor() {}
    setBounds(bounds) { this.bounds = bounds; }
  }
  const electron = { BaseWindow: Window, WebContentsView };
  const old = retained.createRetainedWindow(electron, state);
  let subscriptions = 0;
  const creations = [];
  const context = {
    process: { platform: 'win32', env: {} }, mainWindow: old, settings: {}, floatingBubbleState: { collapsed: false }, creations,
    mainWindowChrome: { collapsedFloatingBubble: false }, mainWindowReplacementEpoch: 0,
    mainWindowReplacementTask: Promise.resolve(),
    screenUiSuspended: false,
    ...retained, applyBubbleProfile, applyWidgetProfile, taskbarZOrderKeeper: null,
    screen: { getDisplayMatching: () => ({
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
      workArea: { x: 0, y: 0, width: 1200, height: 760 }
    }) },
    taskbarZOrderEnabled: settings => taskbar.taskbarZOrderEnabled(settings, 'win32'),
    createTaskbarZOrderKeeper: options => taskbar.createTaskbarZOrderKeeper({
      ...options, platform: 'win32', setInterval: () => 1, clearInterval() {}
    }),
    subscribeForegroundChange() { subscriptions++; return () => { subscriptions--; }; },
    windowsAppliedBackdrop: () => 'transparent',
    windowsBackdropFallback: () => false,
    stopFloatingBubbleAutoCollapseTimer() {}, displayForBounds: () => null,
    applyNativeMaterial() {}, persistWindowBounds() {}, WINDOW_LIMITS: {},
    restoreFloatingBubbleWindow(win, bounds) { win.bounds = bounds; },
    setTimeout: () => 0,
    console: { warn() {} },
    handoffWindow, sendFloatingBubbleState() {},
    restoreWindowMaximized(win) { win.maximized = context.settings.windowMaximized === true; },
    revealWindow(win, options) { win.show(); if (!options.inactive) win.focus(); },
    createWindow(bounds, options) {
      const win = retained.createRetainedWindow(electron, { bounds, visible: false }, options.previousWindow);
      creations.push({ bounds, options, win });
      context.mainWindow = win;
      context.mainWindowChrome = { collapsedFloatingBubble: options.collapsedFloatingBubble === true };
      context.applyWindowSettings();
      win.on('show', context.syncTaskbarZOrder);
    }
  };
  vm.createContext(context);
  vm.runInContext(functionSource('replaceMainWindow', 'function discardFailedDashboardWindow('), context);
  vm.runInContext(functionSource('collapseFloatingBubble', 'function maybeCollapseFloatingBubble('), context);
  vm.runInContext(functionSource('expandFloatingBubble', 'function scheduleFloatingBubbleAutoCollapse('), context);
  vm.runInContext(functionSource('stopTaskbarZOrderKeeper', 'function nudgeTaskbarZOrder('), context);
  vm.runInContext(functionSource('applyCollapsedFloatingBubbleLimits', 'function displayForBounds('), context);
  vm.runInContext(source.match(/function applyWindowSettings\([^]*?\n\}/)[0], context);
  return { context, old, creations, row, hookCount: () => subscriptions };
}

test('visible host replacement retains the page and focus, including maximized restore', async () => {
  const { context, old, creations } = fixture({ focused: true });
  context.settings.windowMaximized = true;
  await context.replaceMainWindow(old.bounds, { focus: true });
  assert.equal(creations[0].options.previousWindow, old);
  assert.equal(context.mainWindow.webContents, old.webContents);
  assert.equal(context.mainWindow.maximized, true);
  assert.equal(context.mainWindow.focused, true);
  assert.equal(old.destroyed, true);
});

test('an in-place expansion cancels a collapse awaiting viewport capture', async () => {
  const { context, old, creations } = fixture();
  context.floatingBubbleState = { collapsed: true, expandedBounds: old.bounds };
  let finishCapture;
  context.captureRetainedWindowState = () => new Promise(resolve => { finishCapture = resolve; });
  let restored = 0;
  context.restoreRetainedWindowState = async () => { restored++; };
  const collapse = context.replaceMainWindow({ width: 18, height: 34 }, { collapsedFloatingBubble: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(context.expandFloatingBubble({ focus: false }), true);
  finishCapture();
  await collapse;
  assert.equal(context.floatingBubbleState.collapsed, false);
  assert.equal(context.mainWindow, old);
  assert.equal(creations.length, 0);
  assert.equal(restored, 1, 'cancelled captures must release the transfer snapshot');
});

test('viewport capture failure does not abandon an already-requested collapse', async () => {
  const { context, creations } = fixture();
  context.floatingBubbleState.collapsed = true;
  context.captureRetainedWindowState = async () => { throw new Error('page navigating'); };
  await context.replaceMainWindow({ width: 18, height: 34 }, { collapsedFloatingBubble: true });
  assert.equal(creations.length, 1);
  assert.equal(context.mainWindowChrome.collapsedFloatingBubble, true);
});

test('hidden and minimized hosts stay hidden or minimized and release obsolete hosts immediately', async () => {
  for (const state of [{ visible: false }, { minimized: true }]) {
    const { context, old } = fixture(state);
    await context.replaceMainWindow(old.bounds);
    assert.equal(context.mainWindow.visible, false);
    assert.equal(context.mainWindow.minimized, state.minimized === true);
    assert.equal(context.mainWindow.focused, false);
    assert.equal(old.destroyed, true);
  }
});

test('replacing a bubble frame preserves its saved expanded bounds and page', async () => {
  const { context, old, creations } = fixture({ bounds: { x: 20, y: 30, width: 18, height: 34 } });
  const bubble = { collapsed: true, side: 'left', expandedBounds: { x: 20, y: 30, width: 400, height: 600 } };
  context.floatingBubbleState = bubble;
  await context.replaceMainWindow(old.bounds, { collapsedFloatingBubble: true });
  assert.equal(context.floatingBubbleState, bubble);
  assert.equal(bubble.collapsed, true);
  assert.equal(bubble.side, 'left');
  assert.equal(creations[0].bounds, old.bounds);
  assert.equal(creations[0].options.collapsedFloatingBubble, true);
  assert.equal(context.mainWindow.webContents, old.webContents);
});

test('rapid requests keep only the latest host and wait for the preceding viewport restore', async () => {
  const { context, creations } = fixture();
  const first = context.replaceMainWindow({ width: 18, height: 34 }, { collapsedFloatingBubble: true });
  const second = context.replaceMainWindow({ width: 400, height: 600 });
  await Promise.all([first, second]);
  assert.equal(creations.length, 1);
  assert.equal(creations[0].bounds.width, 400);

  let finishRestore;
  context.restoreRetainedWindowState = () => new Promise(resolve => { finishRestore = resolve; });
  const third = context.replaceMainWindow({ width: 500, height: 600 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(creations.length, 2);
  const fourth = context.replaceMainWindow({ width: 600, height: 600 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(creations.length, 2, 'a new capture must wait until the previous viewport is restored');
  context.restoreRetainedWindowState = async () => {};
  finishRestore();
  await Promise.all([third, fourth]);
  assert.equal(creations.length, 3);
  assert.equal(creations[2].bounds.width, 600);
});

for (const stage of ['create', 'setup', 'reveal']) {
  test(`failed collapse during ${stage} restores the expanded host, bubble state and viewport before retry`, async () => {
    const { context, old, row, creations } = fixture({ focused: true });
    const plan = { side: 'left', expandedBounds: old.bounds, collapsedBounds: { width: 38, height: 50 } };
    const create = context.createWindow;
    const reveal = context.revealWindow;
    const notified = [];
    const [view] = old.contentView.children;
    context.sendFloatingBubbleState = () => notified.push(context.floatingBubbleState.collapsed);
    context[stage === 'reveal' ? 'revealWindow' : 'createWindow'] = (...args) => {
      if (stage === 'setup') create(...args);
      row.scrollTop = 0;
      throw Error(stage);
    };
    for (let i = 0; i < 2; i++) {
      context.collapseFloatingBubble(plan);
      await context.mainWindowReplacementTask;
      assert.equal(context.mainWindow, old);
      assert.equal(context.mainWindowChrome.collapsedFloatingBubble, false);
      assert.equal(context.floatingBubbleState.collapsed, false);
      assert.equal(context.floatingBubbleState.side, null);
      assert.equal(notified.at(-1), false);
      assert.equal(old.contentView.children[0], view);
      assert.equal(view.bounds.width, old.bounds.width);
      assert.equal(old.webContents.isDestroyed(), false);
      assert.equal(row.scrollTop, 85);
      assert.ok(creations.every(({ win }) => win.isDestroyed()));
    }
    context.createWindow = create;
    context.revealWindow = reveal;
    context.collapseFloatingBubble(plan);
    await context.mainWindowReplacementTask;
    assert.equal(context.floatingBubbleState.collapsed, true);
    assert.equal(context.mainWindowChrome.collapsedFloatingBubble, true);
    assert.equal(context.expandFloatingBubble({ focus: false }), true);
    await context.mainWindowReplacementTask;
    assert.equal(context.floatingBubbleState.collapsed, false);
    assert.equal(context.mainWindowChrome.collapsedFloatingBubble, false);
    assert.equal(context.mainWindow.webContents, old.webContents);
  });
}

for (const collapse of [true, false]) {
  test(`failed ${collapse ? 'collapse' : 'expansion'} restores taskbar tracking on the retained host`, async () => {
    const expandedBounds = { x: 20, y: 200, width: 400, height: 600 };
    const collapsedBounds = { x: 0, y: 741, width: 38, height: 50 };
    const { context, old, hookCount, creations } = fixture({ bounds: collapse ? expandedBounds : collapsedBounds });
    context.settings = { windowBehavior: 'floating', keepAboveTaskbar: true };
    context.floatingBubbleState = { collapsed: !collapse, side: collapse ? null : 'left', expandedBounds };
    context.mainWindowChrome.collapsedFloatingBubble = !collapse;
    context.applyWindowSettings();
    const keeper = context.taskbarZOrderKeeper;
    assert.equal(keeper.isHooked(), true);
    const [view] = old.contentView.children;
    const reveal = context.revealWindow;
    const transition = async () => {
      if (collapse) context.collapseFloatingBubble({ side: 'left', expandedBounds, collapsedBounds });
      else context.expandFloatingBubble({ focus: false });
      await context.mainWindowReplacementTask;
    };
    let during;
    context.revealWindow = win => {
      during = [win.contentView.children[0] === view, keeper.isRunning(), hookCount()];
      throw Error('reveal');
    };
    for (let i = 0; i < 2; i++) {
      old.raised = false;
      await transition();
      assert.deepEqual(during, [true, false, 0]);
      assert.equal(creations.at(-1).win.isDestroyed(), true);
      assert.equal(context.mainWindow, old);
      assert.equal(old.contentView.children[0], view);
      assert.equal(context.floatingBubbleState.collapsed, !collapse);
      assert.equal(keeper.isRunning(), true);
      assert.equal(hookCount(), 1);
      assert.equal(old.raised, true);
    }
    context.revealWindow = reveal;
    await transition();
    assert.equal(old.isDestroyed(), true);
    assert.equal(context.mainWindow.contentView.children[0], view);
    assert.equal(context.mainWindow.raised, true);
    assert.equal(hookCount(), 1);
    keeper.stop();
    assert.equal(hookCount(), 0);
  });
}
