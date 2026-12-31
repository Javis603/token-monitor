// @ts-check
'use strict';

const path = require('node:path');
const { edgeDockFrame } = require('./geometry');
const { toSvgPath } = require('../renderer/edgeDock/shapes');
const { themeCssVarEntries } = require('../renderer/themePresets');

const SHOW_MS = 140;
const HIDE_MS = 120;
const STEP_MS = 16;
// It comes out of the edge it is on, from this much of its size.
const START_SCALE = 0.94;

/** @typedef {import('./cornerPassage').Rect} Rect */
/** @typedef {(string | number)[][]} Commands */
/**
 * @typedef {{ side: string, bounds: Rect, closed: Commands, outline: Commands, themeColors: unknown,
 *   material: 'glass' | 'vibrancy' | 'none', display: { id?: unknown } }} Ghost
 */

/** @param {Commands} commands @param {number} scale @param {number} x @param {number} y */
function scaledAbout(commands, scale, x, y) {
  return commands.map(([op, ...points]) => [op, ...points.map((value, index) => {
    const origin = index % 2 ? y : x;
    return origin + (Number(value) - origin) * scale;
  })]);
}

/**
 * Where a floating rail would dock if it were let go now, as a pane of the dock's own
 * material. It never takes the pointer, and its window exists only during a drag:
 * `prepare` makes one ahead of its first use and `finish` lets it fade and closes it.
 * @param {{
 *   BrowserWindow: new (options: object) => any, platform: string, rendererDir: string,
 *   installNonActivatingInput: (win: any) => void, keepStationaryAcrossSpaces: (win: any) => unknown,
 *   applyShapeMask?: (win: any, commands: Commands, width: number, height: number, display: unknown) => boolean,
 *   createGlass?: (win: any) => any, liquidGlass: () => any, prefersReducedMotion: () => boolean,
 *   onShown: () => void, logger: (message: string) => void
 * }} deps
 */
function createGhostPreview({ BrowserWindow, platform, rendererDir, installNonActivatingInput, keepStationaryAcrossSpaces,
  applyShapeMask, createGlass, liquidGlass, prefersReducedMotion, onShown, logger }) {
  /** @type {any} */
  let win = null;
  /** @type {any} */
  let glass = null;
  let vibrant = false;
  let ready = false;
  /** @type {Ghost | null} */
  let ghost = null;
  let wanted = false;
  let finishing = false;
  let shown = 0;
  let painted = '';
  /** @type {ReturnType<typeof setInterval> | null} */
  let timer = null;

  const alive = () => Boolean(win && !win.isDestroyed());

  /** @param {Ghost} next */
  const elsewhere = (next) => Boolean(ghost && (ghost.side !== next.side || ghost.display?.id !== next.display?.id));

  function stopTimer() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  function dispose() {
    stopTimer();
    const [oldWindow, oldGlass] = [win, glass];
    win = glass = ghost = null;
    vibrant = ready = wanted = finishing = false;
    shown = 0;
    painted = '';
    try { oldGlass?.dispose(); } catch (error) { logger(`[edge-dock] ghost glass cleanup failed: ${/** @type {Error} */ (error).message}`); }
    if (oldWindow && !oldWindow.isDestroyed()) oldWindow.destroy();
  }

  /** @param {Ghost['material']} material */
  function prepare(material) {
    finishing = false;
    if (alive()) return;
    dispose();
    const mac = platform === 'darwin';
    const created = new BrowserWindow({
      width: 64, height: 64, show: false, frame: false, resizable: false, movable: false, minimizable: false, maximizable: false,
      fullscreenable: false, skipTaskbar: true, focusable: false, alwaysOnTop: true, hasShadow: false, transparent: true,
      backgroundColor: '#00000000',
      ...(mac ? { type: 'panel', roundedCorners: false, visualEffectState: 'active', ...(material === 'vibrancy' ? { vibrancy: 'hud' } : {}) }
        : { type: 'toolbar', thickFrame: false }),
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false }
    });
    win = created;
    vibrant = mac && material === 'vibrancy';
    installNonActivatingInput(created);
    created.setIgnoreMouseEvents(true);
    created.setAlwaysOnTop(true, mac ? 'status' : 'pop-up-menu');
    if (mac) {
      created.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      keepStationaryAcrossSpaces(created);
      created.setHiddenInMissionControl?.(true);
      if (material === 'glass') {
        try { glass = createGlass?.(created) ?? null; } catch (error) { logger(`[edge-dock] ghost glass unavailable: ${/** @type {Error} */ (error).message}`); }
      }
    }
    created.setOpacity(0);
    created.webContents.setZoomMode('isolated');
    created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    created.webContents.on('will-navigate', (/** @type {{ preventDefault: () => void }} */ event) => event.preventDefault());
    created.on('closed', () => { if (win === created) dispose(); });
    created.loadFile(path.join(rendererDir, 'edgeDock', 'ghost.html'), { query: { surface: 'ghost' } }).then(() => {
      if (win !== created) return;
      created.setBackgroundColor('#00000000');
      ready = true;
      if (wanted) animate();
    }).catch((/** @type {Error} */ error) => {
      if (win !== created) return;
      dispose();
      logger(`[edge-dock] ghost preview failed to load: ${error.message}`);
    });
  }

  function paint() {
    if (!alive() || !ready || !ghost) return;
    const { side, bounds, closed, outline, themeColors, display } = ghost;
    const { width, height } = bounds;
    const { along, outward } = edgeDockFrame(side);
    const far = outward > 0 ? 1 : 0;
    const scale = START_SCALE + (1 - START_SCALE) * shown;
    const origin = along === 'x' ? [width / 2, height * far] : [width * far, height / 2];
    const shape = scaledAbout(closed, scale, origin[0], origin[1]);
    const d = toSvgPath(/** @type {any} */ (shape));
    // Following the pointer along the edge only moves the window.
    if (d !== painted) {
      painted = d;
      try {
        if (glass) {
          const look = liquidGlass();
          glass.update({ dark: look?.dark !== false, style: look?.style, tintOpacity: look?.tintOpacity, tintBackground: look?.tintBackground,
            visible: true, shape: { commands: shape, width, height } });
        } else if (vibrant && applyShapeMask?.(win, shape, width, height, display) !== true) {
          vibrant = false;
          win.setVibrancy?.(null);
        }
      } catch (error) {
        logger(`[edge-dock] ghost material failed: ${/** @type {Error} */ (error).message}`);
      }
      const payload = { width, height, d, theme: themeCssVarEntries(/** @type {any} */ (themeColors)),
        line: toSvgPath(/** @type {any} */ (scaledAbout(outline, scale, origin[0], origin[1]))) };
      const target = win;
      // The sandboxed local page draws the serialized shape.
      target.webContents.executeJavaScript(`window.renderGhost(${JSON.stringify(payload)})`).catch((/** @type {Error} */ error) => {
        if (win === target) logger(`[edge-dock] ghost preview failed to draw: ${error.message}`);
      });
    }
    win.setOpacity(shown);
  }

  function animate() {
    stopTimer();
    if (!alive() || !ready) return;
    const goal = wanted ? 1 : 0;
    if (wanted && ghost) {
      // Out of sight before it moves, and redrawn before it is seen there.
      if (shown === 0) win.setOpacity(0);
      win.setBounds(ghost.bounds);
      if (shown === 0) paint();
      if (!win.isVisible()) {
        win.showInactive();
        onShown();
      }
    }
    const done = () => {
      stopTimer();
      if (finishing) dispose();
    };
    if (prefersReducedMotion()) {
      shown = goal;
      paint();
      done();
      return;
    }
    const from = shown;
    const startedAt = Date.now();
    const length = Math.max(1, (wanted ? SHOW_MS : HIDE_MS) * Math.abs(goal - from));
    timer = setInterval(() => {
      const t = Math.min(1, (Date.now() - startedAt) / length);
      shown = from + (goal - from) * (1 - (1 - t) ** 3);
      paint();
      if (t === 1) done();
    }, STEP_MS);
  }

  return {
    prepare,
    dispose,
    /** @param {Ghost} next */
    show(next) {
      prepare(next.material);
      // A new edge starts over there; along the same one it only moves.
      const showing = wanted && !elsewhere(next);
      if (elsewhere(next)) {
        shown = 0;
        painted = '';
      }
      ghost = next;
      wanted = true;
      if (!showing) animate();
      else if (ready) {
        win.setBounds(next.bounds);
        paint();
      }
    },
    hide() {
      if (!wanted) return;
      wanted = false;
      animate();
    },
    /** The drag is over: nothing of it stays behind. */
    finish() {
      if (!win) return;
      wanted = false;
      finishing = true;
      if (!ready || shown === 0) dispose();
      else animate();
    },
    owns: (/** @type {unknown} */ candidate) => candidate !== null && candidate === win
  };
}

module.exports = { createGhostPreview };
