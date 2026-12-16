import { createRequire } from 'node:module';
import type { BaseWindow, BrowserWindow, Point, Rectangle } from 'electron';
import windowState from './renderer/windowViewState.js';
import gestures from './notch/macScrollGesture.js';

type Press = (type: 'down' | 'up' | 'drag', point: Point) => void;
const QUIET_MS = 15_000;
const APPROACH = 96;
type Options = {
  source: BrowserWindow;
  level: 'status' | 'floating';
  vibrancy: boolean;
  valid: () => boolean;
  prepare: (win: BaseWindow, cleanup: (dispose: () => void) => void) => void;
  sleep: () => void;
  resume: () => void;
  input: Press;
  logger: (message: string) => void;
};

export function nearSurface(p: Point, r: Rectangle) {
  return p.x >= r.x - APPROACH && p.x <= r.x + r.width + APPROACH
    && p.y >= r.y - APPROACH && p.y <= r.y + r.height + APPROACH;
}

// A native image covers one quiet interval and the first paint on return.
// No timer or bitmap survives the handoff. Invalidation also cancels captures.
export function createSurfaceStandby(
  electron?: typeof import('electron'),
  monitorPress = gestures.monitorSurfacePress
) {
  let generation = 0;
  let changedAt = -Infinity;
  let frame: BaseWindow | undefined;
  let resume: (() => void) | undefined;
  let timeout: NodeJS.Timeout | undefined;
  let down = false;
  let canRelease = false;
  let cleanup: Array<() => void> = [];

  function clear() {
    ++generation;
    clearTimeout(timeout);
    resume = undefined;
    const win = frame;
    frame = undefined;
    canRelease = down = false;
    for (const dispose of cleanup.splice(0).reverse()) {
      try { dispose(); } catch { /* Finish releasing the other native resources. */ }
    }
    if (win && !win.isDestroyed()) win.destroy();
  }

  function finishHandoff() {
    if (canRelease) return;
    canRelease = true;
    // Keep AppKit's drag target ordered in until mouse-up, without a second visible rail.
    if (down) frame?.setOpacity(0);
    else clear();
  }

  function wake() {
    changedAt = Date.now();
    ++generation;
    if (!resume) return false;
    const restore = resume;
    resume = undefined;
    timeout = setTimeout(finishHandoff, 2000);
    restore();
    return true;
  }

  function reveal(source: BrowserWindow) {
    const cover = frame;
    if (!cover || resume) return;
    void source.webContents.executeJavaScript(`(${windowState.afterVisiblePaint.toString()})()`).then(() => {
      if (cover !== frame || source.isDestroyed()) return;
      finishHandoff();
    }, () => { /* Rebuilding the window may interrupt this paint. */ });
  }

  async function capture(options: Options) {
    const { source, valid, prepare, sleep, input, logger, level } = options;
    // Let recent changes settle. A frequently updating surface stays live.
    if (frame || Date.now() - changedAt < QUIET_MS) return;
    const ticket = ++generation;
    try {
      if (!valid()) return;
      const bounds = source.getBounds();
      const image = await source.webContents.capturePage();
      if (ticket !== generation || !valid() || image.isEmpty()
        || JSON.stringify(bounds) !== JSON.stringify(source.getBounds())) return;
      const { BaseWindow, ImageView, nativeImage } = electron ?? createRequire(import.meta.url)('electron') as typeof import('electron');
      const win = new BaseWindow({ ...bounds, transparent: true, frame: false, focusable: false,
        visualEffectState: 'active', ...(options.vibrancy ? { vibrancy: 'hud' as const } : {}),
        type: 'panel', show: false, closable: false, hasShadow: source.hasShadow(), roundedCorners: false, movable: false,
        resizable: false, skipTaskbar: true, backgroundColor: '#00000000' });
      frame = win;
      win.setAlwaysOnTop(true, level, 1);
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      win.setHiddenInMissionControl(true);
      const view = new ImageView();
      // capturePage returns device pixels without a Retina representation.
      const pixels = image.getSize();
      const scaleFactor = pixels.width / bounds.width;
      view.setImage(scaleFactor === 1 ? image
        : nativeImage.createFromBitmap(image.toBitmap(), { ...pixels, scaleFactor }));
      view.setBounds({ ...bounds, x: 0, y: 0 });
      win.contentView.addChildView(view);
      prepare(win, dispose => cleanup.push(dispose));
      let queued = 0;
      const monitor = monitorPress(win, (type: Parameters<Press>[0], point: Point) => {
        if (frame !== win) return;
        // Pin the panel synchronously, but leave AppKit dispatch before rebuilding windows.
        queued++;
        down = true;
        setImmediate(() => {
          if (frame !== win) return;
          down = --queued > 0 || type !== 'up';
          wake();
          input(type, point);
          if (!down && canRelease) clear();
        });
      });
      if (!monitor) { clear(); return; }
      cleanup.push(monitor);
      // app.exit() destroys panels without a before-quit notification.
      // Recreating a page from 'closed' would keep the app alive.
      win.once('closed', () => { if (frame === win) clear(); });
      win.showInactive();
      resume = options.resume;
      sleep();
    } catch (error) {
      if (ticket !== generation) return;
      const restore = resume;
      clear();
      restore?.();
      logger(`[standby] ${String(error)}`);
    }
  }

  return { capture, wake, clear, reveal, sleeping: () => Boolean(resume),
    owns: (win: BaseWindow) => Boolean(frame && frame === win) };
}
