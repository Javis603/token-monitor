// @ts-check
'use strict';

// Floating-bubble thickFrame changes require a new native host. Keep the page
// in a WebContentsView so those changes replace only the HWND. Use a
// real BaseWindow (not a proxy): dialogs and fromWebContents still get its owner.
/** @typedef {import('electron').BaseWindow} Host */
/** @typedef {Host & { webContents: import('electron').WebContents }} PageHost */
/** @typedef {{ view: import('electron').WebContentsView, owner: Host }} Page */
/** @type {WeakMap<Host, Page>} */
const entries = new WeakMap();
const { afterVisiblePaint, captureWindowViewState, restoreWindowViewState } = require('./renderer/windowViewState');

const REVEAL_FALLBACK_MS = 1000;

/**
 * @param {Pick<typeof import('electron'), 'BaseWindow' | 'WebContentsView'>} electron
 * @param {import('electron').BrowserWindowConstructorOptions} options
 * @param {Host} [previous]
 * @param {{beforeReveal?: (win: Host) => void}} [hooks]
 */
function createRetainedWindow({ BaseWindow, WebContentsView }, options, previous, { beforeReveal } = {}) {
  const { webPreferences = {}, ...windowOptions } = options;
  const win = /** @type {PageHost} */ (new BaseWindow(windowOptions));
  const retained = previous && entries.get(previous);
  let page;
  try {
    page = retained || { view: new WebContentsView({ webPreferences }), owner: win };
    bindRetainedWindow(win, page, !retained, beforeReveal);
    return win;
  } catch (error) {
    // The caller has no reference to this host until construction returns.
    // A native attach can also throw after moving the view.
    try {
      if (retained && previous) restoreRetainedWindowHost(previous);
      else if (page && !page.view.webContents.isDestroyed()) page.view.webContents.close();
    } finally {
      if (!win.isDestroyed()) win.destroy();
    }
    throw error;
  }
}

/**
 * @param {PageHost} win
 * @param {Page} entry
 * @param {boolean} newPage
 * @param {((win: Host) => void) | undefined} beforeReveal
 */
function bindRetainedWindow(win, entry, newPage, beforeReveal) {
  if (newPage) {
    entry.view.webContents.on('page-title-updated', (_event, title) => {
      if (entry.owner && !entry.owner.isDestroyed()) entry.owner.setTitle(title);
    });
    entry.view.webContents.once('destroyed', () => {
      if (entry.owner && !entry.owner.isDestroyed()) entry.owner.destroy();
    });
  }
  const { view } = entry;
  view.setBackgroundColor('#00000000');
  entry.owner = win;
  win.contentView.addChildView(view);
  if (view.webContents.getTitle()) win.setTitle(view.webContents.getTitle());
  entries.set(win, entry);
  // The desktop host's document-window contract; BaseWindow has no primary page.
  Object.defineProperty(win, 'webContents', { value: view.webContents });
  // Minimizing can emit 'resize' while the content size reads 0×0. Restoring
  // to unchanged bounds emits no 'resize', so a 0×0 view would stay hidden
  // and unpainted behind the backdrop; skip minimized sizes and resync on restore.
  const resize = () => {
    if (entry.owner !== win || win.isMinimized()) return;
    const [width, height] = win.getContentSize();
    view.setBounds({ x: 0, y: 0, width, height });
  };
  win.on('resize', resize);
  win.on('restore', resize);
  // BaseWindow has no primary page to receive keyboard focus automatically.
  // The transfer's viewport restore handles Chromium's scroll-to-focus.
  win.on('focus', () => { if (entry.owner === win) view.webContents.focus(); });
  // Unlike BrowserWindow, a shown BaseWindow marks its view visible only after
  // a delay (~200 ms on Windows 11), exposing the empty backdrop. Keep each
  // show transparent until the page paints; the fallback covers paused frames.
  // Hiding goes transparent first: DWM can present the stale pre-hide frame
  // before the show event arrives. show() on a shown host also emits 'show'.
  // beforeReveal runs at reveal rather than show, after a replacement has
  // retired the previous host.
  let revealEpoch = 0;
  let hidden = true;
  win.on('hide', () => {
    hidden = true;
    if (entry.owner !== win) return;
    revealEpoch++;
    win.setOpacity(0);
  });
  win.on('show', () => {
    if (!hidden || entry.owner !== win) return;
    hidden = false;
    const epoch = ++revealEpoch;
    /** @type {ReturnType<typeof setTimeout>} */
    let timer;
    let settled = false;
    const reveal = () => {
      clearTimeout(timer);
      if (settled || epoch !== revealEpoch || entry.owner !== win || win.isDestroyed()) return;
      settled = true;
      beforeReveal?.(win);
      win.setOpacity(1);
    };
    win.setOpacity(0);
    timer = setTimeout(reveal, REVEAL_FALLBACK_MS);
    view.webContents.executeJavaScript(`(${afterVisiblePaint.toString()})()`).then(reveal, reveal);
  });
  resize();
  win.once('closed', () => {
    entries.delete(win);
    if (entry.owner === win && !view.webContents.isDestroyed()) view.webContents.close();
  });
}

/** @param {Host} win */
function restoreRetainedWindowHost(win) {
  const entry = entries.get(win);
  if (!entry || entry.owner === win) return;
  const failed = entry.owner;
  if (!win.contentView.children.includes(entry.view)) win.contentView.addChildView(entry.view);
  entry.owner = win;
  // Closing the failed host must not close the page it just handed back.
  if (!failed.isDestroyed()) failed.destroy();
  if (!win.isMinimized()) {
    const [width, height] = win.getContentSize();
    entry.view.setBounds({ x: 0, y: 0, width, height });
  }
}

/** @param {PageHost} win */
function captureRetainedWindowState(win) {
  return win.webContents.executeJavaScript(`(${captureWindowViewState.toString()})()`);
}

/** @param {PageHost} win */
function restoreRetainedWindowState(win, restoreViewport = true) {
  const entry = entries.get(win);
  if (!entry || entry.owner !== win || win.isDestroyed()) return Promise.resolve();
  const visible = win.isVisible() && !win.isMinimized();
  if (!visible) win.once('show', () => {
    if (entry.owner !== win || win.isDestroyed()) return;
    restoreRetainedWindowState(win, restoreViewport).catch(error => console.warn(`[window] view restore failed: ${error.message}`));
  });
  const restore = (/** @type {boolean} */ afterPaint) => win.webContents.executeJavaScript(`(${restoreWindowViewState.toString()})(${JSON.stringify({ afterPaint, restoreViewport, releaseSnapshot: visible })})`);
  const restored = restore(visible);
  if (!visible) return restored;
  return /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
    // Occluded pages may pause RAF despite a visible native host. Finish the
    // restore synchronously in the page before allowing another queued capture.
    const timer = setTimeout(() => {
      if (entry.owner !== win || win.isDestroyed()) { resolve(); return; }
      restore(false).then(resolve, reject);
    }, 1000);
    restored.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  }));
}

module.exports = { createRetainedWindow, restoreRetainedWindowHost, captureRetainedWindowState, restoreRetainedWindowState };
