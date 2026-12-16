'use strict';

const { createSurfaceStandby, nearSurface } = require('../macSurfaceStandby.mts');
const os = require('node:os');
const path = require('node:path');
const {
  NOTCH_HOVER_DELAYS, normalizeNotchHoverAction, normalizeNotchHoverDelay, normalizeNotchShape, normalizeNotchStyle
} = require('./preferences.mts');
const { NOTCH_METRICS, notchPeekBounds, notchCanvasBounds, notchGeometry, notchBounds, notchCommands, translateCommands, interpolateCommands, rectContains } = require('./geometry');
const { toSvgPath, toPolygons } = require('../renderer/edgeDock/shapes');
const { themePaletteKey, themePalette } = require('../renderer/themePresets');
const { notchGlassGeometry } = require('../renderer/notch/renderer');
const { readMacNotchScreens } = require('./screen');
const { notchBlurBounds } = require('./blur');
const { edgeDockBackdropMode, isLiquidGlassBackdrop, liquidGlassStyle, liquidGlassTint } = require('../macBackdropMode');
const { edgeDockPollDelay, edgeDockScale, normalizeEdgeDockCustomScale, EDGE_DOCK_METRICS: M } = require('../edgeDock/geometry');

const FULL_SCREEN_POLL_MS = 500;
// Polling cadence while the pointer is near the top of the entry's display, so
// hover feedback lands within a frame or two instead of a 90ms idle tick.
const NEAR_TOP_POLL_MS = 16;
const NEAR_TOP_IDLE_MS = 250;
const NEAR_TOP_DEPTH = 120;
// The open panel follows the pointer out after a short grace.
const NOTCH_HIDE_DELAY_MS = 100;
// A scroll gesture acts once after this much vertical travel in points. Page
// wheel events carry no gesture phase, so trackpad momentum is told apart from
// a new swipe the way inertia detectors such as Lethargy do: momentum keeps
// its direction and only decays. After an action, a reversal, or a delta that
// rises well above the decayed stream, starts the next gesture; a pause longer
// than the gap always does.
const SCROLL_GESTURE_GAP_MS = 250;
const SCROLL_GESTURE_DISTANCE = 24;
const SCROLL_REVERSAL_MIN = 4;
const SCROLL_DECAY = 0.5;
const SCROLL_RISE = 3;
const SCROLL_RISE_MIN = 8;
// The open panel's tab/status row, the only part without its own vertical
// scrolling. Mirrors `place()` in renderer/notch/panel.js: an attached panel's
// row is the camera band, a capsule's is this many CSS pixels at its zoom.
const NOTCH_BAND_HEIGHT = 34;

// SwiftUI-style springs: `response` is the undamped period in seconds and
// `damping` the damping fraction. Opening overshoots slightly; closing settles
// without a bounce. Hover feedback is a quicker version of the same pair.
const NOTCH_SPRINGS = Object.freeze({
  open: { response: 0.45, damping: 0.62 },
  close: { response: 0.42, damping: 1 },
  peek: { response: 0.32, damping: 0.68 },
  unpeek: { response: 0.3, damping: 1 }
});

function springState(t, { response, damping }, velocity = 0) {
  // Position from 0 toward 1 at time t (seconds) and its rate, from rest at 0
  // with an initial velocity in units per second.
  const w = 2 * Math.PI / response;
  if (damping < 1) {
    const wd = w * Math.sqrt(1 - damping * damping);
    const b = (velocity - damping * w) / wd;
    const decay = Math.exp(-damping * w * t), cos = Math.cos(wd * t), sin = Math.sin(wd * t);
    return { value: 1 + decay * (-cos + b * sin),
      velocity: decay * ((damping * w + b * wd) * cos + (wd - b * damping * w) * sin) };
  }
  const b = velocity - w, decay = Math.exp(-w * t);
  return { value: 1 + decay * (-1 + b * t), velocity: decay * (w + b - b * w * t) };
}

// Time until the spring stays within half a point on a 500pt travel.
function springDuration(spec, velocity = 0) {
  for (let t = 0.05; t < 3; t += 1 / 120) {
    let settled = true;
    for (let u = t; u < t + 0.25; u += 1 / 120) {
      const state = springState(u, spec, velocity);
      if (Math.abs(1 - state.value) > 0.001) { settled = false; break; }
    }
    if (settled) return Math.round(t * 1000);
  }
  return 3000;
}

function sanitizeNativeWaveBars(raw) {
  return (Array.isArray(raw) ? raw.slice(0, 20) : [])
    .filter(b => b && [b.x, b.y, b.width, b.height].every(Number.isFinite)
      && Math.abs(b.x) <= 10000 && Math.abs(b.y) <= 10000 && b.width > 0 && b.width <= 1000 && b.height > 0 && b.height <= 1000)
    .map(({ x, y, width, height, color }) => ({ x, y, width, height, color: typeof color === 'string' && color.length <= 64 ? color : 'rgb(255,255,255)' }));
}

// One persistent panel shell shares data with the side dock; window ownership,
// intent and IPC are independent.
function createNotchController({ BrowserWindow, ipcMain, screen, getSettings,
  rendererDir, preloadPath, platform = process.platform, getSystemColorScheme, readScreens = readMacNotchScreens,
  nativeGlass = () => false, liquidGlass = () => null, createGlass, createNativeWave, applyShapeMask,
  onWebSurfaceChanged = () => {}, onSwitchCodexAccount, onToggleRateMode, onCapabilitiesChanged = () => {}, installNonActivatingInput = () => {}, keepStationaryAcrossSpaces = () => false, blurAvailable = () => false, applyBlurMask, primaryButtonDown = () => null, naturalScrolling = () => true, monitorScrollGesture, prefersReducedMotion = () => false, isFullScreen = () => false, performHaptic = () => false, canRefreshLimits = () => false, onRefreshLimits,
  standby = createSurfaceStandby(), logger = () => {} }) {
  const surfaces = ['notch'];
  let standbyEntry = null, pendingPress = false;
  const windows = {}, ready = {}, shapes = {}, glass = {}, nativeMaterial = {}, lastSent = {};
  let nativeWave = null, nativeWaveBars = [], nativeWaveEpoch = 0;
  let materialKey = '', running = false, expanded = false, peeked = false, hoverTicked = false, locked = false;
  // `entering` hides the summary for one layout so it can spring out from the
  // bare shell; `entrancePending` asks a cold start to do that on first reveal.
  // `entranceHold` keeps the shell transparent until the page draws the spring,
  // since its last frame is still the full summary.
  let entering = false, entrancePending = false, entranceHold = null;
  let capabilities = null, scrollBinding = null;
  let appearance = {}, data = { cells: [], summary: null };
  let panelLimitsDemand = false;
  let nativeScreens = { screens: [], mainDisplayId: null }, geometryReadAt = -Infinity, geometryDirty = true;
  let geometryConfigs = new Map(), displays = [], primaryDisplay = null;
  const ignoredMouse = {};
  let contentHeight = 180, slots = { left: 17, right: 42 };
  let enterAt = null, leaveAt = null;
  let pollTimer = null, motion = null, screenListeners = false, nearTop = false;
  let lastHidden = null, lastCursor = null, lastCursorMoveAt = -Infinity;
  // The pointer is on the entry or the open panel and the window takes input.
  let pointerInside = false, capturing = false;
  // A scrolled-away summary stays hidden until a scroll down or an open.
  let summaryDismissed = false, scrollGesture = { at: -Infinity, travel: 0, done: false };

  // After an action the stream must decay to half its peak before a rise can
  // count, so one accelerating swipe never acts twice.
  function scrollRearms(hand) {
    const g = scrollGesture, size = Math.abs(hand);
    if (Math.sign(hand) === -g.direction && size >= SCROLL_REVERSAL_MIN) return true;
    g.peak = Math.max(g.peak, size);
    if (!g.decayed) { g.decayed = size <= g.peak * SCROLL_DECAY; g.low = size; return false; }
    g.low = Math.min(g.low, size);
    return size >= Math.max(g.low * SCROLL_RISE, g.low + SCROLL_RISE_MIN);
  }
  let blurWindow = null, blurMaskKey = '', blurOpacity = -1, blurAttempts = 0, blurFailed = false, blurRetry = null, blurCurrent = null;
  let motionGeneration = 0, refreshInFlight = null, refreshEpoch = 0;
  let fullScreen = false, fullScreenCheckedAt = -Infinity, fullScreenDisplayId = null;
  let progress = 0, commands = null, frame = null, layoutKey = '', viewport = null;
  let hitCommands = null, hitPolygons = [];
  let viewportDisplayId = null;
  let summaryMeasured = false, summaryMeasurement = null, summaryGeneration = 0, settleSummary = false;
  const settings = () => getSettings() || {};
  let previewScale = null;
  const zoom = () => previewScale ?? edgeDockScale({ edgeDockSize: settings().notchSize, edgeDockCustomScale: settings().notchCustomScale });
  const alive = (win) => Boolean(win && !win.isDestroyed());
  const ownedSender = (sender) => surfaces.find((s) => alive(windows[s]) && windows[s].webContents === sender);

  function ignoreMouse(surface, value) {
    if (!alive(windows[surface]) || ignoredMouse[surface] === value) return;
    windows[surface].setIgnoreMouseEvents(value, { forward: true });
    ignoredMouse[surface] = value;
  }

  function readGeometry(now) {
    // Logical geometry changes invalidate camera measurements; menu workArea
    // changes do not. Keep only connected display configs, never a disk cache.
    displays = screen.getAllDisplays(); primaryDisplay = screen.getPrimaryDisplay();
    const configs = new Map(displays.map(display => [String(display.id),
      JSON.stringify([display.bounds, display.scaleFactor, display.rotation || 0])]));
    const changed = configs.size !== geometryConfigs.size || [...configs].some(([id, key]) => geometryConfigs.get(id) !== key);
    const refresh = geometryDirty || changed;
    const previous = nativeScreens;
    let result;
    try { result = readScreens({ refresh }); } catch { result = null; }
    if (result && result.failed !== true && Array.isArray(result.screens)) {
      nativeScreens = result; geometryConfigs = configs; geometryDirty = false;
    } else {
      const matches = id => configs.has(String(id)) && configs.get(String(id)) === geometryConfigs.get(String(id));
      const screens = previous.screens.filter(screen => matches(screen.displayId));
      nativeScreens = { screens: screens.length === previous.screens.length ? previous.screens : screens,
        mainDisplayId: matches(previous.mainDisplayId) ? previous.mainDisplayId : null };
      geometryConfigs = new Map([...geometryConfigs].filter(([id]) => matches(id)));
      // Retry native geometry, not just the main-screen lookup, on the next
      // existing 2s tick. A real no-notch result above replaces the old cache.
      geometryDirty = true;
    }
    geometryReadAt = now;
    if (refresh || nativeScreens.screens !== previous.screens || nativeScreens.mainDisplayId !== previous.mainDisplayId) refreshLayout();
  }

  function hapticTick() {
    if (platform !== 'darwin' || settings().notchHaptic === false) return;
    try { performHaptic('generic', 'default'); } catch (error) { logger(`[top-notch] haptic feedback failed: ${error.message}`); }
  }

  function summaryVisible() {
    return Boolean(!entering && data.summary && (!(fullScreen || summaryDismissed) || expanded));
  }

  // Lay the shell out without its summary at once, then spring the summary out
  // of it the way bringing back a dismissed summary does.
  function playEntrance(layBare = refreshLayout) {
    if (prefersReducedMotion()) { layBare(); return; }
    entering = true; settleSummary = true; layoutKey = ''; entranceHold = true;
    layBare();
    entering = settleSummary = false;
    refreshLayout();
    entranceHold = motion?.id ?? null;
    visibility();
  }

  // Reuse EdgeDock's 500ms full-screen cadence on this entry's selected display.
  // A focused full-screen window of our own is not another application's Space.
  function refreshFullScreen(now, display) {
    const previous = fullScreen;
    if (settings().notchHideSummaryInFullScreen === false) {
      fullScreen = false; fullScreenCheckedAt = -Infinity;
    } else if (String(display.id) !== fullScreenDisplayId || now - fullScreenCheckedAt >= FULL_SCREEN_POLL_MS) {
      fullScreenDisplayId = String(display.id); fullScreenCheckedAt = now;
      try {
        const focused = BrowserWindow.getFocusedWindow?.();
        const ownFullScreen = focused?.isFullScreen?.() === true
          && String(screen.getDisplayMatching?.(focused.getBounds())?.id) === String(display.id);
        fullScreen = !ownFullScreen && isFullScreen(display) === true;
      } catch (error) {
        fullScreen = false;
        logger(`[top-notch] full-screen check failed: ${error.message}`);
      }
    }
    return fullScreen !== previous;
  }

  function layout() {
    const id = settings().notchDisplayId ?? nativeScreens.mainDisplayId;
    const display = displays.find((d) => String(d.id) === String(id)) || primaryDisplay;
    if (!display) return null;
    const geometry = notchGeometry(display, nativeScreens.screens.find((s) => String(s.displayId) === String(display.id)), normalizeNotchShape(settings().notchShape));
    // The fixed camera band cannot hold an outer ring without shrinking the
    // mark. Only camera-free entries grow around it.
    geometry.summaryZoom = Math.min(zoom(), (geometry.height - 8) / 20);
    geometry.summaryRingSize = summaryVisible() && geometry.gapWidth === 0 && settings().notchRunningIndicatorEnabled === true
      && data.summary.items.some(item => item.providerCell) ? 42 : 0;
    if (geometry.gapWidth === 0 && geometry.summaryRingSize) geometry.height = Math.ceil(geometry.summaryRingSize * geometry.summaryZoom + 8);
    const activeSlots = summaryVisible() ? slots : null;
    const compact = geometry.gapWidth === 0;
    const maxWidth = Math.floor(2 * Math.min(geometry.centerX - display.bounds.x,
      display.bounds.x + display.bounds.width - geometry.centerX));
    // Wide tray or custom layouts may cover menu bar items; their owners
    // choose those items, so only the display bounds the summary.
    const closedMaxWidth = maxWidth;
    const summaryBudget = Math.max(0, Math.floor(compact ? closedMaxWidth - 2 * ((geometry.notched ? NOTCH_METRICS.restingFlare : 0) + 8)
      : (closedMaxWidth - geometry.gapWidth) / 2 - 8 - NOTCH_METRICS.cameraClearance - NOTCH_METRICS.restingFlare));
    const boundedSlots = activeSlots && !compact
      ? { left: Math.min(activeSlots.left, summaryBudget), right: Math.min(activeSlots.right, summaryBudget) } : activeSlots;
    const closed = notchBounds(display, geometry, false, contentHeight, boundedSlots, zoom(), closedMaxWidth);
    const open = notchBounds(display, geometry, true, contentHeight, boundedSlots, zoom());
    return { display, geometry, summaryBudget, summaryIconInset: activeSlots?.iconInset || 0,
      closed, peek: notchPeekBounds(closed), open, canvas: notchCanvasBounds(open, closed, zoom()) };
  }

  function publishCapabilities(current) {
    const rings = current.geometry.gapWidth === 0;
    if (capabilities?.rings === rings) return;
    capabilities = { rings };
    onCapabilitiesChanged(capabilities);
  }

  function disposeGlass(surface) {
    const previous = glass[surface];
    glass[surface] = null;
    try { previous?.dispose(); }
    catch (error) { logger(`[top-notch] ${surface} glass cleanup failed: ${error.message}`); }
  }

  const resetNativeWave = () => { nativeWaveBars = []; nativeWaveEpoch += 1; };

  function disposeNativeWave(windowClosed = false) {
    const previous = nativeWave;
    nativeWave = null; resetNativeWave();
    try { previous?.dispose({ windowClosed }); }
    catch (error) { logger(`[top-notch] native wave cleanup failed: ${error.message}`); }
  }

  function syncNativeWave() {
    if (!nativeWave) return;
    const allowed = alive(windows.notch) && ready.notch && !expanded && !motion && !(progress > 0)
      && !shellHidden() && entranceHold === null && !prefersReducedMotion() && summaryVisible() && summaryMeasured;
    try { nativeWave.update(allowed ? nativeWaveBars : []); }
    catch (error) {
      logger(`[top-notch] native wave unavailable: ${error.message}`);
      disposeNativeWave();
      send('notch');
    }
  }

  function materialFailed(surface, error) {
    disposeGlass(surface);
    nativeMaterial[surface] = false;
    if (alive(windows[surface])) windows[surface].setVibrancy(null);
    logger(`[top-notch] material unavailable: ${error.message}`);
  }

  function updateGlassAppearance() {
    for (const surface of surfaces) {
      if (!alive(windows[surface]) || !glass[surface]) continue;
      try { glass[surface].update(glassOptions(surface)); }
      catch (error) { materialFailed(surface, error); }
    }
  }

  function backdropMode() {
    // The notch follows the widget, independently of the Edge Dock override.
    return edgeDockBackdropMode({ macBackdrop: settings().macBackdrop, edgeDockMacBackdrop: normalizeNotchStyle(settings().notchStyle) });
  }

  function glassOptions(surface, current = layout()) {
    const mode = backdropMode();
    // An attached panel joins a black camera housing, so its material keeps a
    // dark appearance even when the widget uses a light palette. The hardware
    // scrim owns its tint: applying the widget tint too would darken it twice.
    // Detached capsules retain the widget's appearance/tint.
    const attached = surface === 'notch' && current?.geometry.notched;
    return { dark: attached || liquidGlass()?.dark === true, style: liquidGlassStyle(mode),
      tintOpacity: attached ? 0 : liquidGlassTint(settings(), mode), tintBackground: liquidGlass()?.tintBackground, visible: !shellHidden() };
  }

  function shape(surface, points, bounds, display, hardwareShade) {
    const d = toSvgPath(points);
    const key = `${display.id}:${display.scaleFactor}:${d}:${JSON.stringify(hardwareShade ?? null)}`;
    if (shapes[surface]?.key === key && shapes[surface]?.width === bounds.width && shapes[surface]?.height === bounds.height) return;
    shapes[surface] = { key, width: bounds.width, height: bounds.height, d };
    const win = windows[surface];
    try {
      if (glass[surface]) glass[surface].update({ ...glassOptions(surface), shape: { commands: points, width: bounds.width, height: bounds.height }, hardwareShade });
      else if (nativeMaterial[surface] && applyShapeMask?.(win, points, bounds.width, bounds.height, display) !== true) {
        nativeMaterial[surface] = false;
        win.setVibrancy(null);
      }
    } catch (error) {
      materialFailed(surface, error);
    }
  }

  function send(surface, current = layout()) {
    onWebSurfaceChanged();
    const win = windows[surface];
    if (!alive(win) || !ready[surface] || !current) return;
    const scheme = current.geometry.notched || settings().notchStyle === 'black' ? 'dark' : getSystemColorScheme();
    const themeColors = themePalette(appearance, themePaletteKey(appearance, scheme));
    const base = { surface, notch: true, shape: shapes[surface], platform, osRelease: os.release(),
      appearance: { ...appearance, themeColors,
        zoomFactor: zoom(), notchWarnColors: settings().notchWarnColors === true,
        edgeDockWarnColors: settings().notchWarnColors === true,
        edgeDockRunningIndicatorEnabled: settings().notchRunningIndicatorEnabled === true }, style: normalizeNotchStyle(settings().notchStyle), glass: nativeMaterial[surface] === true, liquidGlass: Boolean(glass[surface]) };
    const hasSummary = summaryVisible();
    // Measurement results must not invalidate the request that produced them.
    const measurementKey = hasSummary ? JSON.stringify([data.summary, zoom(), current.display.id, current.geometry]) : null;
    if (!hasSummary) summaryMeasurement = null;
    else if (!summaryMeasured && summaryMeasurement?.key !== measurementKey) summaryMeasurement = { id: ++summaryGeneration, key: measurementKey, measuring: true };
    const payload = { ...base, expanded, visible: expanded, quietFullScreen: fullScreen, motion: frame ? { ...frame, nativeWaveEpoch } : frame,
      nativeHardwareShade: glass.notch?.hardwareShade === true,
      nativeWave: Boolean(nativeWave) && !prefersReducedMotion(),
      geometry: { ...current.geometry, summaryBudget: current.summaryBudget, headerX: current.closed.x - (viewport || current.canvas).x, headerWidth: current.closed.width,
        flare: current.geometry.notched ? NOTCH_METRICS.openFlare : 0,
        gapOffset: current.geometry.centerX - current.geometry.gapWidth / 2 - current.closed.x,
        shoulder: current.geometry.notched && hasSummary ? NOTCH_METRICS.restingFlare : 0 },
      cells: data.cells, summary: hasSummary ? data.summary : null, panel: data.panel || null,
      summaryMeasurement: summaryMeasurement && { id: summaryMeasurement.id, measuring: summaryMeasurement.measuring },
      refreshEnabled: settings().notchRefreshEnabled === true,
      refreshable: expanded && settings().notchRefreshEnabled === true && canRefreshLimits() === true };
    const key = JSON.stringify(payload);
    if (lastSent[surface] === key) return;
    lastSent[surface] = key;
    win.webContents.send('topNotch:render', payload);
  }

  function endpoints(current) {
    return [false, true].map((open) => {
      const b = open ? current.open : current.closed;
      return translateCommands(notchCommands(b.width, b.height, current.geometry.notched, open, current.geometry.height, zoom()), b.x - (viewport || current.canvas).x);
    });
  }

  function restingBounds(current) {
    return expanded ? current.open : peeked ? current.peek : current.closed;
  }

  function targetCommands(current) {
    const b = restingBounds(current);
    return translateCommands(notchCommands(b.width, b.height, current.geometry.notched, expanded, current.geometry.height, zoom()), b.x - (viewport || current.canvas).x);
  }

  function summaryEdges(current) {
    const bounds = peeked && !expanded ? current.peek : current.closed;
    const scale = bounds.height / current.closed.height;
    const shoulder = current.geometry.notched && summaryVisible() ? NOTCH_METRICS.restingFlare * scale : 0;
    const left = bounds.x + shoulder + 8 * scale;
    const right = bounds.x + bounds.width - shoulder - 8 * scale;
    const origin = (viewport || current.canvas).x;
    // The ears move outward with hover growth while their contents scale.
    // The hardware camera gap itself stays fixed; opening fades the summary.
    return { left: left - origin, right: right - origin };
  }

  function paint(current, points, value, height, extra = {}, { deferMotion = false } = {}) {
    commands = points; progress = value;
    const canvas = viewport || current.canvas;
    const headerHeight = current.geometry.gapWidth > 0 ? current.geometry.height : current.geometry.height * Math.max(0, 1 - value);
    // Content is laid out at its open size and scaled with the shell's width,
    // so it grows and shrinks inside the outline instead of fading over it.
    const xs = points.flatMap(([, ...values]) => values.filter((_, i) => i % 2 === 0));
    const contentScale = current.open.width > 0 ? (Math.max(...xs) - Math.min(...xs)) / current.open.width : 1;
    frame = { shape: null, progress, moving: Boolean(motion), nativeWaveEpoch, contentScale, bodyHeight: Math.max(0, height - headerHeight), headerHeight,
      summaryHeight: peeked && !expanded ? current.peek.height : current.geometry.height,
      summaryScale: peeked && !expanded ? current.peek.height / current.closed.height : 1, summaryIconInset: current.summaryIconInset,
      summaryEdges: summaryEdges(current), bodyBox: { x: current.open.x - canvas.x, width: current.open.width }, ...extra };
    if (current.geometry.gapWidth > 0 && summaryVisible()) {
      // Outer-edge scaling grows toward the fixed camera. Bound every frame,
      // including spring overshoot, by the measured widths in screen points.
      const gapLeft = current.geometry.centerX - current.geometry.gapWidth / 2 - canvas.x;
      const gapRight = gapLeft + current.geometry.gapWidth;
      const left = frame.summaryEdges.left + frame.summaryIconInset - current.summaryIconInset;
      const leftScale = slots.left > 0 ? (gapLeft - NOTCH_METRICS.cameraClearance - left) / slots.left : Infinity;
      const rightScale = slots.right > 0 ? (frame.summaryEdges.right - gapRight - NOTCH_METRICS.cameraClearance) / slots.right : Infinity;
      frame.summaryScale = Math.max(0, Math.min(frame.summaryScale, leftScale, rightScale));
    }
    // The camera cap must share the native material's compositor transaction.
    // An SVG cap arrives later through Chromium, leaving a moving glass fringe.
    const hardwareShade = current.geometry.notched && glass.notch?.hardwareShade === true
      ? { ...notchGlassGeometry(current.geometry.height, frame.bodyHeight), progress: value } : undefined;
    const hadMaterial = nativeMaterial.notch === true;
    shape('notch', points, canvas, current.display, hardwareShade);
    frame.shape = shapes.notch;
    // A failed native update removes the material immediately. Restore the
    // renderer's SVG fallback with this completed frame, not at spring settle.
    if (hadMaterial && nativeMaterial.notch !== true) send('notch', current);
    paintBlur(current, value);
    syncNativeWave();
    if (!deferMotion && alive(windows.notch) && ready.notch) windows.notch.webContents.send('topNotch:motion', frame);
  }

  // The progressive blur is a separate click-through material window under the
  // shell. It is placed around the open panel and fades with the open progress;
  // the mask stays fixed during motion, so no image is rebuilt per frame.
  function blurEnabled() {
    return platform === 'darwin' && running && !locked && settings().notchProgressiveBlur !== false && blurAvailable() === true;
  }

  function destroyBlur() {
    const win = blurWindow;
    clearTimeout(blurRetry); blurRetry = null; blurCurrent = null;
    blurWindow = null; blurMaskKey = ''; blurOpacity = -1;
    if (alive(win)) win.destroy();
  }

  function ensureBlur() {
    if (alive(blurWindow)) return blurWindow;
    const win = new BrowserWindow({ width: 100, height: 40, show: false, frame: false, focusable: false, type: 'panel',
      transparent: true, hasShadow: false, resizable: false, movable: false, skipTaskbar: true, minimizable: false,
      maximizable: false, roundedCorners: false, vibrancy: 'hud', visualEffectState: 'active',
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
    blurWindow = win; blurMaskKey = ''; blurOpacity = -1;
    win.on('closed', () => { if (blurWindow === win) { blurWindow = null; blurMaskKey = ''; blurOpacity = -1; } });
    installNonActivatingInput(win);
    win.setAlwaysOnTop(true, 'status');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    keepStationaryAcrossSpaces(win);
    win.setHiddenInMissionControl?.(true);
    win.setIgnoreMouseEvents(true);
    win.setOpacity(0);
    return win;
  }

  function paintBlur(current, value) {
    const opacity = Math.round(Math.max(0, Math.min(1, value)) * 100) / 100;
    if (!blurEnabled() || blurFailed || !current) { if (alive(blurWindow)) destroyBlur(); return; }
    if (opacity === 0 && !alive(blurWindow)) return;
    // A pending retry repaints whatever layout is current by then, never the
    // one it was scheduled for.
    blurCurrent = current;
    const win = ensureBlur();
    const flare = current.geometry.notched ? NOTCH_METRICS.openFlare * zoom() : 0;
    const panel = { x: current.open.x + flare, y: current.open.y, width: current.open.width - 2 * flare, height: current.open.height };
    const bounds = notchBlurBounds(current.display, panel);
    const key = JSON.stringify([bounds, panel, current.display.scaleFactor, zoom()]);
    if (opacity > 0 && !win.isVisible()) {
      // The material builds its layers only once the window is on screen, and
      // may rebuild them while hidden. Show it transparent, mask it, then fade.
      blurMaskKey = ''; blurOpacity = 0; blurAttempts = 0;
      win.setOpacity(0);
      win.setBounds(bounds);
      win.showInactive();
      // Keep the panel shell above its blur.
      for (const s of surfaces) if (alive(windows[s])) windows[s].moveAbove?.(win.getMediaSourceId());
    }
    if (win.isVisible() && key !== blurMaskKey) {
      win.setBounds(bounds);
      const masked = applyBlurMask?.(win, { width: bounds.width, height: bounds.height,
        panel: { ...panel, x: panel.x - bounds.x, y: panel.y - bounds.y }, radius: NOTCH_METRICS.openRadius * zoom() }, current.display) === true;
      if (!masked) {
        // A remask can fail after the window was already visible. Hide the old
        // mask too, and reset the cache so a successful retry restores opacity.
        if (blurOpacity !== 0) { win.setOpacity(0); blurOpacity = 0; }
        blurMaskKey = '';
        if (++blurAttempts > 30) { blurFailed = true; destroyBlur(); logger('[top-notch] progressive blur unavailable'); return; }
        // Animation frames retry on their own; a panel that opened in one step,
        // as under reduced motion, has no next frame to retry on.
        if (!blurRetry) blurRetry = setTimeout(() => { blurRetry = null; paintBlur(blurCurrent, progress); }, 16);
        return;
      }
      clearTimeout(blurRetry); blurRetry = null;
      blurMaskKey = key;
    }
    if (!blurMaskKey || opacity === blurOpacity) return;
    blurOpacity = opacity;
    win.setOpacity(opacity);
    if (opacity === 0) win.hide();
  }

  function refreshLayout() {
    if (locked) return;
    const current = layout();
    if (!current || !alive(windows.notch)) return;
    publishCapabilities(current);
    // The first header is measured on the live DOM while hidden. Keep the
    // existing quiet shell until its actual widths return, on either shape.
    if (ready.notch && summaryVisible() && !summaryMeasured && summaryMeasurement?.measuring !== false) {
      send('notch', current); visibility(); return;
    }
    let deferredMotion = false;
    const key = JSON.stringify([current, zoom()]);
    if (layoutKey !== key) {
      layoutKey = key;
      const previous = viewport;
      const closedShape = notchCommands(current.closed.width, current.closed.height, current.geometry.notched, false, current.geometry.height, zoom());
      const changedShape = commands && (previous?.y !== current.open.y || commands.length !== closedShape.length
        || commands.some((command, i) => command[0] !== closedShape[i][0] || command.length !== closedShape[i].length) || viewportDisplayId !== String(current.display.id));
      viewportDisplayId = String(current.display.id);
      if (changedShape) {
        // A camera-attached shell and a capsule have different path topology.
        // Crossing displays lands directly; old in-flight frames are discarded.
        motion = null; resetNativeWave();
        progress = expanded ? 1 : 0;
        windows.notch.webContents.send('topNotch:animate', { id: ++motionGeneration, duration: 0 });
      }
      if (!previous || !ready.notch || changedShape || settleSummary) {
        if (settleSummary) {
          settleSummary = false; motion = null; resetNativeWave();
          windows.notch.webContents.send('topNotch:animate', { id: ++motionGeneration, duration: 0 });
        }
        viewport = current.canvas;
        windows.notch.setBounds(viewport);
        progress = expanded ? 1 : 0;
        deferredMotion = Boolean(changedShape);
        paint(current, targetCommands(current), progress, restingBounds(current).height, {}, { deferMotion: deferredMotion });
      } else {
        // Keep both endpoints inside the native canvas until the visible shell
        // finishes shrinking. All coordinates retain their global position.
        const left = Math.min(previous.x, current.canvas.x);
        const right = Math.max(previous.x + previous.width, current.canvas.x + current.canvas.width);
        viewport = { x: left, y: current.canvas.y, width: right - left, height: Math.max(previous.height, current.canvas.height) };
        const shift = previous.x - viewport.x;
        if (commands) commands = translateCommands(commands, shift);
        if (frame) frame = { ...frame,
          summaryEdges: { left: frame.summaryEdges.left + shift, right: frame.summaryEdges.right + shift },
          bodyBox: { ...frame.bodyBox, x: frame.bodyBox.x + shift } };
        windows.notch.setBounds(viewport);
        animateShell(current);
      }
    }
    send('notch', current);
    if (deferredMotion && alive(windows.notch) && ready.notch && frame) windows.notch.webContents.send('topNotch:motion', frame);
    visibility();
  }

  function visibility() {
    onWebSurfaceChanged();
    const win = windows.notch;
    if (!alive(win)) return;
    // A spring replaced or dropped before its first frame no longer holds.
    if (typeof entranceHold === 'number' && motion?.id !== entranceHold) entranceHold = null;
    if (ready.notch && !locked && (!summaryVisible() || summaryMeasured) && !win.isVisible()) {
      // A held entrance appears transparent, not at the opacity it was hidden with.
      if (entranceHold !== null && win.getOpacity() !== 0) win.setOpacity(0);
      win.showInactive();
      standby.reveal(win);
      if (pendingPress) setImmediate(() => {
        if (!pendingPress || win !== windows.notch) return;
        pendingPress = false;
        openFromPress();
      });
    }
    // Keep the transparent canvas alive for polling and frame acknowledgements.
    const hidden = shellHidden();
    const opacity = hidden || entranceHold !== null ? 0 : 1;
    const syncVisibility = () => {
      if (!ready.notch || lastHidden === hidden) return;
      lastHidden = hidden;
      updateGlassAppearance();
      win.webContents.send('topNotch:visibility', { hidden });
    };
    if (!hidden) syncVisibility();
    if (win.getOpacity() !== opacity) win.setOpacity(opacity);
    if (hidden) syncVisibility();
    syncNativeWave();
    syncCapture();
  }

  function shellHidden() {
    const geometry = layout()?.geometry;
    const emptySummary = summaryMeasured && slots.left === 0 && slots.right === 0;
    return locked || ((!summaryVisible() || emptySummary) && !(geometry?.notched && geometry.gapWidth > 0) && !expanded && !peeked
      && !(motion && (motion.fromProgress > 0 || motion.target > 0 || motion.peek)));
  }

  // The canvas is larger than the shell, and macOS hit-tests the whole window
  // rectangle. It passes the pointer through, with moves forwarded so the page
  // can report it, and takes input only while the pointer is on the visible
  // entry or open panel. Clicks and wheel events then reach the page directly
  // and never the app beneath. A drag arriving held from elsewhere is not taken,
  // so only a poll that has just read the button may start taking input; other
  // callers (motion, data pushes) may keep or release it. An unreadable button
  // counts as up: refusing input would leave the entry unclickable.
  function syncCapture(button) {
    if (!alive(windows.notch)) return;
    const mayStart = button !== undefined && button !== true;
    capturing = !locked && pointerInside && !shellHidden() && (capturing || mayStart);
    ignoreMouse('notch', !capturing);
  }

  function setExpanded(value) {
    if (expanded === value || locked) return;
    expanded = value; enterAt = leaveAt = null;
    if (!value) scrollBinding?.cancel();
    if (value) peeked = summaryDismissed = false;
    else refreshEpoch++;
    const current = layout();
    if (!current) return;
    // Full-screen reveal restores the summary and can change both ear widths.
    // Let the existing resize path reserve a canvas for both shapes first.
    if (layoutKey !== JSON.stringify([current, zoom()])) refreshLayout();
    else { animateShell(current); send('notch', current); }
    if (value && ready.notch && !hoverTicked) { hoverTicked = true; hapticTick(); }
    if (!value && !peeked) hoverTicked = false;
  }

  // Hover feedback grows or relaxes the resting outline; the open panel is
  // never involved, so the content stays hidden.
  function setPeeked(value) {
    if (peeked === value || locked) return;
    peeked = value;
    // One tick per hover visit: growing the entry, or opening it straight away.
    if (value && !hoverTicked && ready.notch) { hoverTicked = true; hapticTick(); }
    if (!value && !expanded) hoverTicked = false;
    if (expanded) return;
    const current = layout();
    if (!current) return;
    if (layoutKey !== JSON.stringify([current, zoom()])) refreshLayout();
    else animateShell(current);
  }

  function animateShell(current) {
    const fromProgress = progress, target = expanded ? 1 : 0;
    const spring = expanded ? NOTCH_SPRINGS.open : fromProgress > 0 ? NOTCH_SPRINGS.close : peeked ? NOTCH_SPRINGS.peek : NOTCH_SPRINGS.unpeek;
    const fromHeight = (frame?.bodyHeight || 0) + (frame?.headerHeight ?? current.geometry.height);
    const toHeight = restingBounds(current).height;
    // An interrupted motion hands its vertical speed to the new spring, so a
    // reversal or retarget bends the path instead of restarting from rest.
    const travel = toHeight - fromHeight;
    const velocity = motion && Math.abs(travel) > 0.5 ? Math.max(-30, Math.min(30, (motion.rate || 0) / travel)) : 0;
    const id = ++motionGeneration;
    resetNativeWave();
    motion = { id, current, from: commands || endpoints(current)[0], to: targetCommands(current),
      fromProgress, target, fromHeight, toHeight, spring, velocity, rate: 0, peek: peeked,
      fromSummaryHeight: frame?.summaryHeight ?? current.geometry.height,
      toSummaryHeight: peeked && !expanded ? current.peek.height : current.geometry.height,
      fromSummaryScale: frame?.summaryScale ?? 1,
      toSummaryScale: peeked && !expanded ? current.peek.height / current.closed.height : 1,
      fromEdges: { ...(frame?.summaryEdges || summaryEdges(current)),
        left: (frame?.summaryEdges?.left ?? summaryEdges(current).left) + (frame?.summaryIconInset || 0) - current.summaryIconInset }, toEdges: summaryEdges(current),
      fromBox: frame?.bodyBox || { x: current.open.x - viewport.x, width: current.open.width },
      toBox: { x: current.open.x - viewport.x, width: current.open.width },
      duration: springDuration(spring, velocity), elapsed: 0 };
    paint(current, motion.from, fromProgress, motion.fromHeight, { summaryHeight: motion.fromSummaryHeight, summaryScale: motion.fromSummaryScale, summaryEdges: motion.fromEdges, bodyBox: motion.fromBox });
    visibility();
    if (prefersReducedMotion()) {
      windows.notch.webContents.send('topNotch:animate', { id, duration: 0 });
      advanceMotion(motion.duration);
    } else windows.notch.webContents.send('topNotch:animate', { id, duration: motion.duration });
  }
  function advanceMotion(elapsed) {
    if (!motion) return;
    const held = motion;
    held.elapsed = elapsed;
    const done = prefersReducedMotion() || elapsed >= held.duration;
    // Coordinates are interpolated, and extrapolated past the target while the
    // spring overshoots; geometry and material share the same frame.
    const step = done ? { value: 1, velocity: 0 } : springState(elapsed / 1000, held.spring, held.velocity);
    const eased = step.value;
    held.rate = step.velocity * (held.toHeight - held.fromHeight);
    const value = done ? held.target : held.fromProgress + (held.target - held.fromProgress) * eased;
    const mix = (from, to) => Object.fromEntries(Object.keys(to).map(key => [key, from[key] + (to[key] - from[key]) * eased]));
    paint(held.current, interpolateCommands(held.from, held.to, eased), value,
      held.fromHeight + (held.toHeight - held.fromHeight) * eased, { motionId: held.id, done, summaryHeight: held.fromSummaryHeight + (held.toSummaryHeight - held.fromSummaryHeight) * eased,
        summaryScale: held.fromSummaryScale + (held.toSummaryScale - held.fromSummaryScale) * eased,
        summaryEdges: mix(held.fromEdges, held.toEdges), bodyBox: mix(held.fromBox, held.toBox) });
    if (done && motion === held) {
      motion = null;
      const target = held.current.canvas;
      const shift = viewport.x - target.x;
      viewport = target;
      windows.notch.setBounds(target);
      paint(held.current, translateCommands(commands, shift), value, held.toHeight, { motionId: held.id, done: true });
      send('notch', held.current);
      visibility();
    }
  }

  function entryBounds(current) {
    const closed = current.closed.width > 0 ? current.closed : notchBounds(current.display, current.geometry, false, contentHeight, null, zoom());
    return peeked ? notchPeekBounds(closed) : closed;
  }

  function shellContains(current, point, outline = commands, canvas = viewport || current.canvas) {
    // An empty camera-free summary retains its existing invisible wake target.
    if (!expanded && current.closed.width === 0) return rectContains(entryBounds(current), point);
    if (!outline) return false;
    if (hitCommands !== outline) {
      hitCommands = outline;
      hitPolygons = toPolygons(outline);
    }
    const x = point.x - canvas.x, y = point.y - canvas.y;
    // Use the same flattened curves as the native mask. Cache per painted
    // frame so cursor polls neither grow the target ahead of the spring nor
    // include transparent flares, rounded corners or the drop shadow.
    return hitPolygons.some(polygon => {
      let inside = false;
      for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const [xi, yi] = polygon[i], [xj, yj] = polygon[j];
        if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
      }
      return inside;
    });
  }

  function startScrollMonitor() {
    if (!monitorScrollGesture || scrollBinding || locked) return;
    const win = windows.notch;
    const handle = win?.getNativeWindowHandle?.();
    if (!handle) return;
    try {
      const binding = monitorScrollGesture(record => {
        if (scrollBinding !== binding || !running || locked || !expanded || !ready.notch || windows.notch !== win || !alive(win)) return;
        const bounds = win.getContentBounds?.() || win.getBounds();
        win.webContents.send('topNotch:scroll', { ...record, x: record.x - bounds.x, y: record.y - bounds.y });
      }, { view: handle.length >= 8 ? handle.readBigUInt64LE(0) : BigInt(handle.readUInt32LE(0)),
        shouldTrack: () => settings().notchSwipeGestures !== false && running && !locked && expanded && ready.notch && windows.notch === win && alive(win) });
      scrollBinding = binding;
    } catch (error) { logger(`[top-notch] swipe tracking unavailable: ${error.message}`); }
  }

  function stopScrollMonitor() {
    const binding = scrollBinding;
    scrollBinding = null;
    try { binding?.dispose(); }
    catch (error) { logger(`[top-notch] swipe cleanup failed: ${error.message}`); }
  }

  // Vertical open/close gestures apply only to click-to-open mode.
  function verticalSwipesEnabled() {
    return settings().notchSwipeGestures !== false && normalizeNotchHoverAction(settings().notchHoverAction) === 'peek';
  }

  function setSummaryDismissed(value) {
    if (summaryDismissed === value) return;
    summaryDismissed = value;
    hapticTick();
    refreshLayout();
  }

  // Down steps closed -> summary -> panel; up steps back. The open panel only
  // takes the gesture on its band, so lists and the limits strip keep theirs.
  // `deltaY` follows the page: positive scrolls content down, which is fingers
  // or wheel moving up under natural scrolling.
  function wheeled(event) {
    if (!running || locked || !ready.notch || !alive(windows.notch) || !verticalSwipesEnabled()) return;
    if (![event?.deltaX, event?.deltaY].every(Number.isFinite)) return;
    const now = Date.now();
    if (now - scrollGesture.at > SCROLL_GESTURE_GAP_MS) scrollGesture = { at: now, travel: 0, done: false, natural: naturalScrolling() !== false };
    scrollGesture.at = now;
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    // Travel toward the user is positive whatever the scrolling preference.
    const hand = scrollGesture.natural ? -event.deltaY : event.deltaY;
    if (scrollGesture.done) {
      if (!scrollRearms(hand)) return;
      scrollGesture = { at: now, travel: 0, done: false, natural: scrollGesture.natural };
    }
    const current = layout();
    if (!current) return;
    const band = { x: current.open.x, y: current.open.y, width: current.open.width,
      height: current.geometry.notched && current.geometry.gapWidth > 0 ? current.geometry.height : NOTCH_BAND_HEIGHT * zoom() };
    const point = screen.getCursorScreenPoint();
    if (!shellContains(current, point) || (expanded && !rectContains(band, point))) { scrollGesture.travel = 0; return; }
    scrollGesture.travel += hand;
    if (Math.abs(scrollGesture.travel) < SCROLL_GESTURE_DISTANCE) return;
    const down = scrollGesture.travel > 0;
    Object.assign(scrollGesture, { done: true, direction: down ? 1 : -1, peak: Math.abs(hand), decayed: false, low: Infinity });
    if (expanded) { if (!down) setExpanded(false); }
    else if (down && summaryDismissed && data.summary) setSummaryDismissed(false);
    else if (down) { setExpanded(true); schedulePoll(); }
    else if (data.summary && !summaryDismissed && !fullScreen) setSummaryDismissed(true);
  }

  function openFromPress() {
    if (!running || locked || expanded || !ready.notch || !alive(windows.notch)) return;
    setExpanded(true);
    schedulePoll();
  }

  function pressed() {
    const current = layout();
    // The press reached the page, so the window was taking input; confirm it
    // landed on the entry rather than a transparent part of the canvas.
    if (current && shellContains(current, screen.getCursorScreenPoint())) openFromPress();
  }

  function poll(now = Date.now()) {
    if (running && !locked && standbyEntry) {
      const { win, current, outline, canvas } = standbyEntry;
      const point = screen.getCursorScreenPoint();
      const inside = shellContains(current, point, outline, canvas);
      if (inside !== standbyEntry.inside && (!inside || primaryButtonDown() !== true)) {
        win.setIgnoreMouseEvents(!inside);
        standbyEntry.inside = inside;
      }
    }
    if (running && !locked && standby.sleeping()) {
      const point = screen.getCursorScreenPoint();
      if (!nearSurface(point, standbyEntry.current.closed) && !refreshFullScreen(now, standbyEntry.current.display)) return;
      standby.wake();
      return;
    }
    if (!running || locked || !alive(windows.notch)) return;
    if (now - geometryReadAt >= 2000) {
      readGeometry(now);
    }
    let current = layout();
    if (!current) return;
    publishCapabilities(current);
    if (refreshFullScreen(now, current.display)) {
      if (fullScreen) { setExpanded(false); enterAt = leaveAt = null; }
      refreshLayout(); visibility();
      current = layout();
    }
    const point = screen.getCursorScreenPoint();
    if (!lastCursor || lastCursor.x !== point.x || lastCursor.y !== point.y) {
      lastCursor = { x: point.x, y: point.y };
      lastCursorMoveAt = now;
    }
    // A hidden full-screen summary leaves only the camera housing, so the
    // target reaches inward by half the side dock's physical wake depth. It
    // never widens across menu items.
    const approach = fullScreen;
    // Full-screen approach extends below the entry; transparent corners beside
    // the painted shell must not become an alternate way to trigger it.
    const entry = current.closed.width > 0 ? current.closed : entryBounds(current);
    const trigger = { ...entry, height: entry.height + (approach ? M.wakeDepth / 2 : 0) };
    const onEntry = shellContains(current, point);
    const nearCandidate = approach && point.y >= entry.y + entry.height && rectContains(trigger, point);
    // null: the button state is unreadable (no native bridge).
    const button = onEntry || nearCandidate ? primaryButtonDown() : undefined;
    const nearEntry = nearCandidate && button !== true;
    const inside = onEntry || (!expanded && nearEntry);
    const depth = point.y - current.display.bounds.y;
    const inTopBand = depth >= 0 && depth < NEAR_TOP_DEPTH && Math.abs(point.x - current.geometry.centerX) < current.canvas.width;
    nearTop = inTopBand && (enterAt !== null || now - lastCursorMoveAt < NEAR_TOP_IDLE_MS);
    setPeeked(!expanded && (onEntry || nearEntry));
    // Transparent parts of the stable canvas must not swallow desktop clicks.
    pointerInside = shellContains(current, point);
    syncCapture(button);
    if (inside) {
      leaveAt = null;
      if (!expanded && normalizeNotchHoverAction(settings().notchHoverAction) === 'open') {
        if (enterAt === null) enterAt = now;
        if (now - enterAt >= normalizeNotchHoverDelay(settings().notchHoverDelay)) setExpanded(true);
      }
    } else {
      enterAt = null;
      if (expanded) { if (leaveAt === null) leaveAt = now; if (now - leaveAt >= NOTCH_HIDE_DELAY_MS) setExpanded(false); }
    }
  }

  function schedulePoll() {
    if (!running || locked || (!standby.sleeping() && !alive(windows.notch))) return;
    clearTimeout(pollTimer);
    const delay = nearTop || motion ? NEAR_TOP_POLL_MS : edgeDockPollDelay({ revealed: expanded, near: enterAt !== null });
    // Manual geometry refreshes do not enqueue another cursor timer.
    pollTimer = setTimeout(() => {
      pollTimer = null;
      try { poll(); }
      catch (error) { logger(`[top-notch] poll failed: ${error.message}`); }
      finally { schedulePoll(); }
    }, delay);
  }

  function resetShellMotion() {
    motion = commands = frame = null; progress = 0; layoutKey = '';
    viewport = viewportDisplayId = null;
    resetNativeWave();
  }

  function destroyWindows() {
    pendingPress = false;
    panelLimitsDemand = false;
    stopScrollMonitor();
    destroyBlur();
    disposeNativeWave();
    resetShellMotion(); refreshInFlight = null;
    summaryMeasured = false; summaryMeasurement = null; settleSummary = false;
    lastHidden = null;
    for (const s of surfaces) {
      disposeGlass(s);
      const win = windows[s];
      windows[s] = null; delete ignoredMouse[s]; ready[s] = false; shapes[s] = null; lastSent[s] = '';
      if (alive(win)) win.destroy();
    }
  }
  function refreshGeometry() { geometryReadAt = -Infinity; poll(); }
  function invalidateGeometry(_event, _display, metrics) {
    standby.wake();
    if (!Array.isArray(metrics) || metrics.some(metric => metric !== 'workArea')) geometryDirty = true;
    fullScreenCheckedAt = -Infinity; refreshGeometry(); refreshLayout();
  }
  function sync() {
    if (standby.wake()) return;
    previewScale = null;
    if (settings().notchRefreshEnabled !== true) refreshEpoch++;
    if (platform !== 'darwin' || settings().notchEnabled !== true) { stop(); return; }
    const cold = !running;
    running = true;
    // Turning swipes off, or the mode they need, brings a hidden summary back.
    const restoreSummary = summaryDismissed && !verticalSwipesEnabled();
    if (restoreSummary) summaryDismissed = false;
    const style = normalizeNotchStyle(settings().notchStyle);
    // `inherit` follows only the widget, never the Edge Dock's own style.
    const backdrop = backdropMode();
    // An explicit style overrides System Glass either way; inherit follows it.
    const material = style === 'inherit' ? nativeGlass() : style !== 'black';
    const key = !material ? 'none' : isLiquidGlassBackdrop(backdrop) && liquidGlass() ? 'liquid' : 'vibrancy';
    if (materialKey !== key || !surfaces.every((s) => alive(windows[s]))) {
      destroyWindows(); materialKey = key; expanded = peeked = hoverTicked = false; enterAt = leaveAt = null;
      // Launch, enabling the notch and unlocking the screen start cold; a
      // material rebuild while running does not replay the entrance.
      entrancePending = cold;
      for (const s of surfaces) {
        const win = new BrowserWindow({ width: 360, height: 32, show: false, frame: false, focusable: false,
          type: 'panel', acceptFirstMouse: true, roundedCorners: false, transparent: true, hasShadow: false,
          resizable: false, movable: false, skipTaskbar: true, minimizable: false, maximizable: false,
          ...(key === 'vibrancy' ? { vibrancy: 'hud', visualEffectState: 'active' } : {}),
          webPreferences: { preload: preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
        windows[s] = win;
        win.on('closed', () => {
          if (windows[s] !== win) return;
          windows[s] = null; delete ignoredMouse[s]; ready[s] = false; shapes[s] = null; lastSent[s] = '';
          disposeGlass(s); nativeMaterial[s] = false;
          if (s === 'notch') { disposeNativeWave(true); motion = null; pointerInside = capturing = false; lastHidden = null; stopScrollMonitor(); }
        });
        if (s === 'notch' && platform === 'darwin' && createNativeWave) {
          try { nativeWave = createNativeWave(win) || null; }
          catch (error) { logger(`[top-notch] native wave unavailable: ${error.message}`); }
        }
        nativeMaterial[s] = key === 'vibrancy';
        if (key === 'liquid') {
          try { glass[s] = createGlass?.(win) || null; nativeMaterial[s] = Boolean(glass[s]); }
          catch (error) { logger(`[top-notch] glass unavailable: ${error.message}`); }
        }
        win.setAlwaysOnTop(true, 'status');
        installNonActivatingInput(win);
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
        // The shell sits on the camera housing, so it must not slide away with a Space.
        keepStationaryAcrossSpaces(win);
        win.setHiddenInMissionControl?.(true); win.setOpacity(0); ignoreMouse(s, true);
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        win.webContents.on('will-navigate', (event) => event.preventDefault());
        const releaseQuota = () => {
          if (windows[s] !== win) return;
          panelLimitsDemand = false; ready[s] = false;
          if (s === 'notch') { resetNativeWave(); syncNativeWave(); }
          onWebSurfaceChanged();
        };
        win.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => { if (!inPlace && mainFrame !== false) releaseQuota(); });
        win.webContents.on('render-process-gone', releaseQuota);
        win.webContents.on('did-fail-load', (_event, code, message) => logger(`[top-notch] renderer failed: ${code} ${message}`));
        win.loadFile(path.join(rendererDir, 'edgeDock', 'index.html'), { query: { surface: s } })
          .catch(error => logger(`[top-notch] ${s} load failed: ${error.message}`));
      }
    }
    // A blur given up on stays off until the setting or Reduce Transparency
    // turns it off and on again; ordinary settings saves do not retry it.
    if (settings().notchProgressiveBlur === false || blurAvailable() !== true) blurFailed = false;
    if (!blurEnabled()) destroyBlur();
    if (!screenListeners) { for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(event, invalidateGeometry); screenListeners = true; }
    updateGlassAppearance();
    startScrollMonitor();
    refreshGeometry(); visibility();
    refreshLayout();
    if (!pollTimer) schedulePoll();
  }
  function stop({ preserveSummary = false } = {}) {
    standby.clear();
    standbyEntry = null;
    // Screen lock tears the surface down and rebuilds it on unlock. Keep the
    // user's dismissed-summary choice across that cycle; an ordinary stop (for
    // example disabling the notch) still resets it.
    if (!preserveSummary) summaryDismissed = false;
    running = expanded = peeked = hoverTicked = nearTop = fullScreen = pointerInside = capturing = false; fullScreenCheckedAt = -Infinity; fullScreenDisplayId = null; enterAt = leaveAt = null;
    lastHidden = null; lastCursor = null; lastCursorMoveAt = -Infinity;
    clearTimeout(pollTimer); pollTimer = null;
    if (screenListeners) { for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) screen.removeListener(event, invalidateGeometry); screenListeners = false; }
    destroyWindows();
  }
  const handlers = {
    'topNotch:ready': (event) => {
      const s = ownedSender(event.sender); if (!s) return;
      // A shared renderer can leave a new or reloaded view opaque. Restore the
      // transparent canvas after page initialization, before revealing it.
      windows[s].setBackgroundColor('#00000000');
      ready[s] = true; lastSent[s] = ''; lastHidden = null; refreshLayout(); send(s); visibility();
    },
    'topNotch:frame': (event, payload) => {
      if (ownedSender(event.sender) !== 'notch' || !motion || payload?.id !== motion.id
        || !Number.isFinite(payload?.elapsed) || payload.elapsed < motion.elapsed) return;
      if (entranceHold === motion.id) { entranceHold = null; visibility(); }
      advanceMotion(Math.max(0, payload.elapsed));
    },
    'topNotch:nativeWave': (event, payload) => {
      if (ownedSender(event.sender) !== 'notch' || payload?.epoch !== nativeWaveEpoch) return;
      nativeWaveBars = sanitizeNativeWaveBars(payload?.bars);
      syncNativeWave();
      // Self-heal if OS reduced-motion flipped in main before a render push reached the page.
      if (nativeWaveBars.length > 0 && prefersReducedMotion()) send('notch');
    },
    'topNotch:size': (event, payload) => {
      if (ownedSender(event.sender) !== 'notch') return;
      const measured = payload?.summaryMeasurement;
      if (measured) {
        if (!summaryVisible() || measured.id !== summaryMeasurement?.id) return;
        if (measured.ready === true) {
          if (summaryMeasurement.measuring) return;
          summaryMeasured = true; summaryMeasurement = null;
          // A cold start reveals the shell only now; one already showing has
          // had its entrance.
          const entrance = entrancePending && !expanded && !windows.notch.isVisible();
          entrancePending = false;
          if (entrance) { playEntrance(); return; }
          if (expanded && progress < 1) animateShell(layout());
          send('notch'); visibility(); return;
        }
        if (!payload.slots || !['left', 'right'].every(key => Number.isFinite(payload.slots[key]) && payload.slots[key] >= 0)) return;
        summaryMeasurement.measuring = false; settleSummary = true; layoutKey = '';
      }
      if (Number.isFinite(payload?.height) && payload.height > 0) contentHeight = Math.max(40, Math.min(4000, payload.height));
      if (payload?.slots) {
        const width = name => Math.max(0, Math.min(10000, Number(payload.slots[name]) || 0));
        slots = { left: width('left'), right: width('right'), iconInset: width('iconInset') };
      }
      refreshLayout();
    },
    'topNotch:toggleRateMode': (event) => {
      if (!ownedSender(event.sender)) return;
      try { onToggleRateMode?.(); } catch (error) { logger(`[top-notch] rate mode toggle failed: ${error.message}`); }
    },
    'topNotch:limitsDemand': (event, active) => {
      if (ownedSender(event.sender) !== 'notch' || panelLimitsDemand === (active === true)) return;
      panelLimitsDemand = active === true;
      onWebSurfaceChanged();
    },
    'topNotch:dismiss': (event) => { if (ownedSender(event.sender)) setExpanded(false); },
    // Forwarded moves arrive before the next cursor poll; the page sends no
    // position, the cursor is read here.
    'topNotch:pointer': (event) => { if (ownedSender(event.sender) === 'notch' && running && !locked) { poll(); schedulePoll(); } },
    'topNotch:press': (event) => { if (ownedSender(event.sender) === 'notch') pressed(); },
    'topNotch:wheel': (event, payload) => { if (ownedSender(event.sender) === 'notch') wheeled(payload); }
  };
  for (const [channel, handler] of Object.entries(handlers)) ipcMain.on(channel, handler);
  ipcMain.handle('topNotch:refreshLimits', (event) => {
    if (ownedSender(event.sender) !== 'notch' || !running || locked || !expanded || !ready.notch
      || settings().notchRefreshEnabled !== true || canRefreshLimits() !== true || !onRefreshLimits) return { ok: false, error: 'Not refreshable' };
    if (!refreshInFlight) {
      const request = { window: windows.notch, epoch: refreshEpoch, promise: null };
      request.promise = Promise.resolve().then(() => onRefreshLimits())
        .then((result) => {
          if (result?.ok === true && running && !locked && expanded && windows.notch === request.window
            && request.epoch === refreshEpoch && settings().notchRefreshEnabled === true) hapticTick();
          return result;
        })
        .catch((error) => ({ ok: false, error: error?.message || 'Refresh failed' }))
        .finally(() => { if (refreshInFlight === request) refreshInFlight = null; });
      refreshInFlight = request;
    }
    refreshInFlight.epoch = refreshEpoch;
    return refreshInFlight.promise;
  });
  ipcMain.handle('topNotch:switchCodexAccount', async (event, payload) => {
    if (!ownedSender(event.sender)) return { ok: false, error: 'Unknown surface' };
    return onSwitchCodexAccount?.(String(payload?.accountId || '')) || { ok: false, error: 'Unavailable' };
  });
  function park(eligible) {
    const source = windows.notch;
    if (!running || locked || !alive(source)) return;
    const current = layout();
    const valid = () => running && !locked && eligible() && current && source === windows.notch && alive(source)
      && ready.notch && summaryMeasured && summaryVisible() && !shellHidden() && !motion && !peeked && !expanded
      && !pointerInside && !nearSurface(screen.getCursorScreenPoint(), current.closed)
      && !data.summary.needsClock && data.summary.items.every(item =>
        (item.type === 'icon' && !item.providerCell && !item.pluginQuota) || (item.type === 'text' && item.metric === 'tokens')
        || (item.type === 'activity' && !item.waiting && (item.running !== 1 || (nativeWave && nativeWaveBars.length > 0 && !prefersReducedMotion()))));
    return standby.capture({ source, valid, level: 'status', vibrancy: nativeMaterial.notch && !glass.notch, logger,
      prepare(win, cleanup) {
        if (!installNonActivatingInput(win) || !keepStationaryAcrossSpaces(win)) throw new Error('Standby panel setup failed');
        win.setIgnoreMouseEvents(true);
        standbyEntry = { win, current, outline: commands, canvas: viewport || current.canvas, inside: false };
        cleanup(() => { standbyEntry = null; });
        const { width, height } = source.getBounds();
        if (glass.notch) {
          const material = createGlass(win);
          cleanup(() => material.dispose());
          const hardwareShade = current.geometry.notched && material.hardwareShade
            ? { ...notchGlassGeometry(current.geometry.height, frame.bodyHeight), progress: 0 } : undefined;
          material.update({ ...glassOptions('notch', current), shape: { commands, width, height }, hardwareShade });
        } else if (nativeMaterial.notch) {
          if (!applyShapeMask(win, commands, width, height, current.display)) throw new Error('Notch mask unavailable');
        }
        if (nativeWaveBars.length && !prefersReducedMotion()) {
          const wave = createNativeWave(win);
          cleanup(() => wave.dispose());
          wave.update(nativeWaveBars);
        }
      },
      sleep: destroyWindows,
      resume: sync,
      input(type, point) {
        if (type !== 'down' || !standbyEntry) return;
        // Hit-test the panel the user pressed, before the new page measures its own shell.
        const { current, outline, canvas } = standbyEntry;
        if (!shellContains(current, point, outline, canvas)) return;
        if (alive(windows.notch) && windows.notch.isVisible()) openFromPress();
        else pendingPress = true;
      }
    });
  }

  return { sync, stop, poll, standby: park, isRunning: () => running,
    isInteracting: () => Boolean(running && (expanded || peeked || motion || pointerInside)),
    quotaVisibility: () => ({ panel: running && ready.notch && alive(windows.notch) && !locked && !shellHidden() && expanded && panelLimitsDemand,
      summary: standby.sleeping() || (running && ready.notch && alive(windows.notch) && !locked && !shellHidden() && summaryVisible()) }), getCapabilities: () => capabilities,
    webSurface: (host) => host === windows.notch?.webContents ? { kind: 'notch', visible: running && expanded && !locked && !motion && progress === 1, preparing: running && expanded && !locked && Boolean(motion),
      summaryVisible: running && ready.notch && !locked && summaryMeasured && summaryVisible() && !shellHidden() } : null,
    // The blur survives with the shell, but owns() also authorizes plugin IPC.
    isBlurWindow: (win) => win === blurWindow && alive(win),
    owns: (win) => standby.owns(win) || surfaces.some((s) => win === windows[s] && alive(win)),
    previewScale(value) { standby.wake(); previewScale = normalizeEdgeDockCustomScale(value); refreshLayout(); },
    setAppearance(value, { preview = false } = {}) {
      standby.wake();
      if (preview) {
        // Keep the canonical appearance; the native tint reads settings(),
        // while only these two preview values need to cross to the renderer.
        appearance = { ...appearance };
        for (const key of ['glassOpacity', 'glassBlur']) {
          if (value?.[key] !== undefined) appearance[key] = value[key];
        }
      } else appearance = value || {};
      updateGlassAppearance();
      refreshLayout();
    },
    setData(value) {
      const changed = value?.summary !== data?.summary && JSON.stringify(value?.summary) !== JSON.stringify(data?.summary);
      data = value;
      if (changed) standby.wake();
      refreshLayout();
    },
    setLocked(value) {
      locked = value === true;
      if (locked) {
        standby.clear();
        pendingPress = false;
        refreshEpoch++; expanded = peeked = hoverTicked = false; enterAt = leaveAt = null;
        pointerInside = capturing = false;
        lastCursor = null; lastCursorMoveAt = -Infinity;
        resetShellMotion(); destroyBlur(); stopScrollMonitor();
        clearTimeout(pollTimer); pollTimer = null;
      } else if (running) {
        if (!alive(windows.notch)) { sync(); return; }
        startScrollMonitor();
        // The shell kept its page while locked, so the measured summary can
        // spring straight back out.
        if (ready.notch && summaryMeasured && data.summary) playEntrance(invalidateGeometry);
        else invalidateGeometry();
        if (!pollTimer) schedulePoll();
      }
      visibility();
    },
    dispose() { stop(); for (const [channel, handler] of Object.entries(handlers)) ipcMain.removeListener(channel, handler); ipcMain.removeHandler('topNotch:switchCodexAccount'); ipcMain.removeHandler('topNotch:refreshLimits'); }
  };
}
module.exports = { createNotchController, normalizeNotchStyle, normalizeNotchShape, normalizeNotchHoverAction, normalizeNotchHoverDelay,
  springState, springDuration, NOTCH_SPRINGS, NOTCH_HOVER_DELAYS, SCROLL_GESTURE_GAP_MS, SCROLL_GESTURE_DISTANCE };
