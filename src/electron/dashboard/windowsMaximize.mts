import type { BrowserWindow, Rectangle, Screen } from 'electron';
import windowState from '../windowState.js';

export type DashboardMaximizeDeps = {
  screen: Pick<Screen, 'getDisplayMatching' | 'on' | 'off'>;
  /** The size the window was meant to have, without fractional-scale rounding. */
  intendedBounds: (bounds: Rectangle) => Rectangle;
  onChange: (maximized: boolean) => void;
};

// A window placed on whole DIPs can read back this much off at 125-175%.
const ROUNDING_DIP = 2;

const near = (a: number, b: number) => Math.abs(a - b) <= ROUNDING_DIP;
const sameSize = (a: Rectangle, b: Rectangle) => near(a.width, b.width) && near(a.height, b.height);
const sameBounds = (a: Rectangle, b: Rectangle) => near(a.x, b.x) && near(a.y, b.y) && sameSize(a, b);

function fitInside(bounds: Rectangle, area: Rectangle): Rectangle {
  const width = Math.min(bounds.width, area.width);
  const height = Math.min(bounds.height, area.height);
  return {
    x: Math.max(area.x, Math.min(bounds.x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(bounds.y, area.y + area.height - height)),
    width,
    height
  };
}

/**
 * Maximize and restore for the transparent Windows Dashboard.
 *
 * Windows never zooms a transparent window for maximize(). Electron resizes it
 * to the work area and then calls it maximized while both rectangles are equal.
 * Fractional scales round the window 1 DIP past the work area, so isMaximized()
 * stays false and unmaximize() does nothing. At 100% a window we resized
 * ourselves does compare equal, but its getNormalBounds() is empty. The state
 * and the restore bounds are therefore kept here.
 */
export function createDashboardMaximize(win: BrowserWindow, { screen, intendedBounds, onChange }: DashboardMaximizeDeps) {
  const workAreaFor = (bounds: Rectangle) => screen.getDisplayMatching(bounds).workArea;
  let maximized = false;
  // Outlives `maximized` while the window keeps its work-area size, as after a
  // drag: nobody chose that size, so it must not be saved or restored.
  let saved: { restore: Rectangle; actual: Rectangle; home: Rectangle; area: Rectangle } | null = null;

  // Another program can still zoom the window. Windows then hangs its frame
  // outside the work area, unlike a window that merely fills it.
  const isZoomed = () => win.isMaximized() && !sameBounds(win.getBounds(), workAreaFor(win.getBounds()));
  const isMaximized = () => maximized || isZoomed();
  const publish = () => onChange(isMaximized());

  function expand() {
    const actual = win.getBounds();
    const { x, y } = actual;
    const area = workAreaFor(actual);
    saved = saved
      ? { restore: { ...saved.restore, x, y }, actual: { ...saved.actual, x, y }, home: area, area }
      : { restore: intendedBounds(actual), actual, home: area, area };
    maximized = true;
    win.setBounds(area);
  }

  function restore({ restore: bounds, actual, home }: NonNullable<typeof saved>) {
    const current = workAreaFor(win.getBounds());
    maximized = false;
    saved = null;
    if (!sameBounds(current, home)) {
      win.setBounds(fitInside(bounds, current));
      return;
    }
    win.setBounds(bounds);
    // A size read from a hand-resized window already includes the rounding that
    // setBounds() adds, so take the excess off once.
    const { width, height } = win.getBounds();
    if (width !== actual.width || height !== actual.height) {
      win.setBounds({
        ...bounds,
        width: bounds.width + actual.width - width,
        height: bounds.height + actual.height - height
      });
    }
  }

  // A maximized window stays on its work area when that changes or the window
  // lands on another display. Windows may first resize it for the new mode while
  // Electron still reports the old work area, so bounds alone never show that
  // the user moved it. The display events that follow put it back.
  function follow() {
    if (!maximized || !saved || win.isMinimized() || isZoomed()) return;
    const bounds = win.getBounds();
    saved.area = workAreaFor(bounds);
    if (!sameBounds(bounds, saved.area)) win.setBounds(saved.area);
  }
  function followOtherArea() {
    if (saved && !sameBounds(workAreaFor(win.getBounds()), saved.area)) follow();
  }
  win.on('move', followOtherArea);
  win.on('resize', followOtherArea);
  win.on('restore', follow);
  screen.on('display-metrics-changed', follow);
  screen.on('display-removed', follow);
  win.once('closed', () => {
    screen.off('display-metrics-changed', follow);
    screen.off('display-removed', follow);
  });

  // Only the user's own drags emit these, never setBounds() or Windows.
  function leave(next: Rectangle) {
    if (!maximized || !saved || sameBounds(next, saved.area)) return;
    maximized = false;
    publish();
  }
  win.on('will-move', (_event, next) => leave(next));
  win.on('will-resize', (_event, next) => {
    leave(next);
    if (!maximized) saved = null;
  });

  win.on('maximize', publish);
  win.on('unmaximize', publish);

  return {
    isMaximized,
    toggle() {
      if (isZoomed()) {
        win.unmaximize();
        return;
      }
      if (maximized && saved) restore(saved);
      else if (win.isResizable() && win.isMaximizable()) expand();
      else return;
      publish();
    },
    /** The bounds worth saving: never the work area the button filled. */
    normalBounds(): Rectangle | null {
      if (maximized && saved) return { ...saved.restore };
      const bounds = windowState.normalWindowBounds(win) as Rectangle | null;
      if (!bounds?.width) return null;
      return saved ? { ...saved.restore, x: bounds.x, y: bounds.y } : bounds;
    }
  };
}
