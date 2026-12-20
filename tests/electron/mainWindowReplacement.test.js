// @ts-check
'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const retained = require('../../src/electron/retainedWindow');
const taskbar = require('../../src/electron/windowsTaskbarZOrder');
const { applyBubbleProfile, applyWidgetProfile } = require('../../src/electron/windowPresentation.mts');
const { handoffWindow } = require('../../src/electron/windowLifecycle');

const source = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
/** @param {string} name @param {string} next */
function functionSource(name, next) {
  const start = source.indexOf(`function ${name}(`);
  return source.slice(source.slice(start - 6, start) === 'async ' ? start - 6 : start, source.indexOf(next, start));
}

/**
 * @typedef {import('electron').Size & Partial<import('electron').Point>} Bounds
 * @typedef {{ visible?: boolean, focused?: boolean, minimized?: boolean, bounds?: Bounds }} WindowState
 * @typedef {{ parent?: ViewTree, bounds: Bounds }} ChildView
 * @typedef {{ children: ChildView[], addChildView(view: ChildView): void }} ViewTree
 * @typedef {Window & { webContents: Pick<import('electron').WebContents, 'isDestroyed'> }} Host
 * @typedef {{ previousWindow?: Host, collapsedFloatingBubble?: boolean, focus?: boolean }} SwapOptions
 * @typedef {{ side: string, expandedBounds: Bounds, collapsedBounds: Bounds }} CollapsePlan
 * @typedef {ReturnType<typeof taskbar.createTaskbarZOrderKeeper>} Keeper
 */

class Window extends EventEmitter {
  destroyed = false;
  maximized = false;
  raised = false;
  top = false;
  /** @param {WindowState} state */
  constructor({ visible = true, focused = false, minimized = false, bounds = { x: 20, y: 30, width: 400, height: 600 } } = {}) {
    super();
    this.visible = visible;
    this.focused = focused;
    this.minimized = minimized;
    this.bounds = bounds;
  }
  /** @type {ViewTree} */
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
  /** @param {boolean} top */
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

/** @param {WindowState} [state] */
function fixture(state = {}) {
  const row = { isConnected: true, scrollTop: 85, scrollLeft: 0 };
  // Run the actual snapshot scripts in a separate page context across host changes.
  const renderer = vm.createContext({
    document: { visibilityState: 'visible', querySelectorAll: () => [row] },
    requestAnimationFrame: setImmediate, cancelAnimationFrame: clearImmediate
  });
  class WebContentsView {
    bounds = { width: 0, height: 0 };
    webContents = Object.assign(new EventEmitter(), {
      closed: false,
      getTitle: () => '', isDestroyed() { return !!this.closed; }, close() { this.closed = true; },
      /** @param {string} script */
      executeJavaScript: async script => vm.runInContext(script, renderer)
    });
    setBackgroundColor() {}
    /** @param {Bounds} bounds */
    setBounds(bounds) { this.bounds = bounds; }
  }
  // Only the Electron constructor boundary needs adapting. Keep the host and
  // page doubles narrow everywhere the test interacts with them.
  const electron = { BaseWindow: Window, WebContentsView };
  /** @typedef {(api: typeof electron, options: WindowState, previous?: Host) => Host} CreateHost */
  const createHost = /** @type {CreateHost} */ (/** @type {unknown} */ (retained.createRetainedWindow));
  const old = createHost(electron, state);
  let subscriptions = 0;
  /** @type {{ bounds: Bounds, options: SwapOptions, win: Host }[]} */
  const creations = [];
  /** @type {{ windowMaximized?: boolean, windowBehavior?: string, keepAboveTaskbar?: boolean }} */
  const settings = {};
  /** @type {{ collapsed: boolean, side?: string | null, expandedBounds?: Bounds }} */
  const floatingBubbleState = { collapsed: false };
  const screen = { getDisplayMatching: () => ({
    bounds: { x: 0, y: 0, width: 1200, height: 800 },
    workArea: { x: 0, y: 0, width: 1200, height: 760 }
  }) };
  const context = {
    process: { platform: 'win32', env: {} }, mainWindow: old, settings, floatingBubbleState, creations,
    mainWindowChrome: { collapsedFloatingBubble: false }, mainWindowReplacementEpoch: 0,
    mainWindowReplacementTask: Promise.resolve(),
    screenUiSuspended: false,
    ...retained, applyBubbleProfile, applyWidgetProfile,
    taskbarZOrderKeeper: /** @type {Keeper | null} */ (null),
    screen,
    /** @param {typeof settings} preferences */
    taskbarZOrderEnabled: preferences => taskbar.taskbarZOrderEnabled(preferences, 'win32'),
    /** @param {{ screen: typeof screen, subscribeForeground: (handler: () => void) => () => void }} options */
    createTaskbarZOrderKeeper: options => taskbar.createTaskbarZOrderKeeper({
      ...options, platform: 'win32', setInterval: () => 1, clearInterval() {}
    }),
    subscribeForegroundChange() { subscriptions++; return () => { subscriptions--; }; },
    windowsAppliedBackdrop: () => 'transparent',
    windowsBackdropFallback: () => false,
    stopFloatingBubbleAutoCollapseTimer() {}, displayForBounds: () => null,
    applyNativeMaterial() {}, persistWindowBounds() {}, WINDOW_LIMITS: {},
    /** @param {Host} win @param {Bounds} bounds */
    restoreFloatingBubbleWindow(win, bounds) { win.bounds = bounds; },
    setTimeout: () => 0,
    console: { warn() {} },
    handoffWindow, sendFloatingBubbleState() {},
    /** @param {Host} win */
    restoreWindowMaximized(win) { win.maximized = context.settings.windowMaximized === true; },
    /** @param {Host} win @param {{ inactive: boolean }} options */
    revealWindow(win, options) { win.show(); if (!options.inactive) win.focus(); },
    /** @param {Bounds} bounds @param {SwapOptions} options */
    createWindow(bounds, options) {
      const win = createHost(electron, { bounds, visible: false }, options.previousWindow);
      creations.push({ bounds, options, win });
      context.mainWindow = win;
      context.mainWindowChrome = { collapsedFloatingBubble: options.collapsedFloatingBubble === true };
      runtime.applyWindowSettings();
      win.on('show', runtime.syncTaskbarZOrder);
    }
  };
  vm.createContext(context);
  vm.runInContext(functionSource('replaceMainWindow', 'function discardFailedDashboardWindow('), context);
  vm.runInContext(functionSource('collapseFloatingBubble', 'function maybeCollapseFloatingBubble('), context);
  vm.runInContext(functionSource('expandFloatingBubble', 'function scheduleFloatingBubbleAutoCollapse('), context);
  vm.runInContext(functionSource('stopTaskbarZOrderKeeper', 'function nudgeTaskbarZOrder('), context);
  vm.runInContext(functionSource('applyCollapsedFloatingBubbleLimits', 'function displayForBounds('), context);
  vm.runInContext(functionSource('applyWindowSettings', 'function nativeBlurEnabled('), context);
  /** @typedef {{ applyWindowSettings(): void, syncTaskbarZOrder(): void,
   * replaceMainWindow(bounds: Bounds, options?: SwapOptions): Promise<void>,
   * collapseFloatingBubble(plan: CollapsePlan): boolean, expandFloatingBubble(options: { focus: boolean }): boolean }} WindowScripts */
  const runtime = /** @type {typeof context & WindowScripts} */ (context);
  return { context: runtime, old, creations, row, hookCount: () => subscriptions };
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
  const capture = new EventEmitter();
  context.captureRetainedWindowState = async () => { await once(capture, 'finish'); };
  let restored = 0;
  context.restoreRetainedWindowState = async () => { restored++; };
  const collapse = context.replaceMainWindow({ width: 18, height: 34 }, { collapsedFloatingBubble: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(context.expandFloatingBubble({ focus: false }), true);
  capture.emit('finish');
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

  const restore = new EventEmitter();
  context.restoreRetainedWindowState = async () => { await once(restore, 'finish'); };
  const third = context.replaceMainWindow({ width: 500, height: 600 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(creations.length, 2);
  const fourth = context.replaceMainWindow({ width: 600, height: 600 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(creations.length, 2, 'a new capture must wait until the previous viewport is restored');
  context.restoreRetainedWindowState = async () => {};
  restore.emit('finish');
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
    /** @type {boolean[]} */
    const notified = [];
    const [view] = old.contentView.children;
    context.sendFloatingBubbleState = () => notified.push(context.floatingBubbleState.collapsed);
    const fail = () => {
      row.scrollTop = 0;
      throw Error(stage);
    };
    if (stage === 'reveal') context.revealWindow = fail;
    else context.createWindow = (bounds, options) => {
      if (stage === 'setup') create(bounds, options);
      fail();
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
    assert.ok(keeper);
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
      assert.equal(creations.at(-1)?.win.isDestroyed(), true);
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
