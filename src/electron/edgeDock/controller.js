'use strict';

const os = require('node:os');
const path = require('node:path');
const { themePaletteKey, themePalette } = require('../renderer/themePresets');
const { CARD_GLIDE_MS, CARD_GLIDE_SPRING, CARD_MOVE_MS, CARD_SPRING, advanceCardFrame } = require('../cardSpring');
const { createCardMotionDriver } = require('../cardMotion');
const { cardCanvasBounds, createCardPointerRouting } = require('../cardCanvas');
const { CARD_FADE_IN_MS: FADE_IN_MS, CARD_FADE_OUT_MS: FADE_OUT_MS, CARD_FRAME_MS: FADE_STEP_MS, parkedCardBounds, createCardWindowVisibility } = require('../cardWindow');
const {
  EDGE_DOCK_METRICS,
  createEdgeDockIntent,
  edgeDockBubbleBounds,
  edgeDockCellAt,
  edgeDockCellLayout,
  edgeDockCorridorBounds,
  edgeDockDefaultOffset,
  edgeDockEdges,
  edgeDockFrame,
  edgeDockFittingScale,
  edgeDockHandleBounds,
  edgeDockHandleZones,
  edgeDockPeekBounds,
  edgeDockPollDelay,
  edgeDockRailBounds,
  edgeDockRefreshBounds,
  edgeDockRefreshCorridor,
  edgeDockScale,
  edgeDockBubbleScale,
  edgeDockTriggerBounds,
  edgeDockOvershootBounds,
  normalizeEdgeDockCustomScale,
  normalizeEdgeDockDisplayId,
  normalizeEdgeDockFloatingX,
  normalizeEdgeDockMode,
  normalizeSavedEdgeDockOffset,
  edgeDockSideForMode,
  isHorizontalEdge,
  reversedCellLayout,
  rectContains,
  scaledEdgeDockMetrics
} = require('./geometry');
const { CORNERS, bodyAround, bodyPose, cornerPose, cornerStage, edgeDockDragPlacement, grabIndex, landedBody, landedTurn, poseCommands, readsClockwise, reflowBody, stageBounds, straightRail } = require('./cornerPassage');
const { shapeRectsFromPolygons } = require('./mask');
const { createSpendTooltip } = require('./spendTooltip');
const { createGhostPreview } = require('./ghostPreview');
const { historyRowKey } = require('../limits/historyIdentity');
const { normalizeWindowsDockBackdropMode } = require('../windowsBackdropMode');
const { normalizeEdgeDockBackdropMode } = require('../macBackdropMode');
const { createStageHandoff } = require('./stageHandoff');
const { bubbleCommands, peekCommands, railCommands, refreshCommands, toPolygons, toSvgPath } = require('../renderer/edgeDock/shapes');

const SURFACES = Object.freeze(['peek', 'rail', 'bubble']);
// The rail between edges is on a window of its own, made for as long as that takes.
const ALL_SURFACES = Object.freeze([...SURFACES, 'stage']);
const DISPLAY_EVENTS = ['display-added', 'display-removed', 'display-metrics-changed'];
// How often `alwaysExceptFullScreen` re-checks for a full-screen app. The macOS
// Space transition itself takes longer than this, so a faster poll would only
// spend window-list reads without making the dock react sooner.
const FULL_SCREEN_POLL_MS = 500;
const REFRESH_RESULT_HOLD_MS = 900;
const REFRESH_FADE_OUT_MS = 200;
const WAKE_TOPMOST_RETRY_MS = 500;
const RAIL_MORPH_MS = 160;
// Onto the other axis it changes shape on the way, which takes longer to follow.
const RAIL_REFLOW_MS = 220;
// Straightening out of a corner, or bending round one the rail was dropped into.
const RAIL_BEND_MS = 120;
// A rail let go half way round a corner springs onto the edge it is committed to.
const PASSAGE_SETTLE_MS = 420;
const PASSAGE_SPRING = Object.freeze({ response: 0.32, damping: 0.84 });
// Room on the stage for the pointer to move on in until the rail's own window has it.
const STAGE_SLACK = 64;
// How long the rail waits where it is for a stage that is still loading.
const STAGE_WAIT_MS = 1000;
// Windows takes in nothing a window paints while its opacity is zero: shown again it holds
// its last picture for a frame or two, cut to its new size. The window about to show the
// rail is painted at the least opacity there is, which nobody can see.
const PRIMED_OPACITY = 1.5 / 255;
// Glass is attached with a first shape, which may be long before there is one to draw.
const NO_SHAPE = Object.freeze({ key: 'none', commands: [['M', 0, 0], ['L', 1, 0], ['L', 1, 1], ['Z']] });
// A window is gone the moment it is closed, before the opacity set in the same turn is on
// screen: for a frame there would be neither the stage nor the rail that takes over.
const STAGE_LINGER_MS = 100;
// The stage's material follows the frames its page paints, unless they stop coming.
const STAGE_FRAME_STALE_MS = 64;
// Past this many square DIPs a corner's vibrancy mask is rasterized at 1x: the
// tint drawn over it keeps the edge sharp, and the mask is rebuilt every frame.
const FINE_MASK_AREA = 480000;
const MAC_DRAG_RELEASE_GRACE_MS = 32;
// A click is reported by its page a moment after the button is up.
const PRESS_GRACE_MS = 100;
// An always-visible rail appearing on its own (launch, leaving a full-screen
// app) grows out of the edge from a nub at its centre to its full length.
const RAIL_UNFURL_MS = 600;
// The unfurl holds on its nub until the page reports the reveal painted: a cold
// page takes a few hundred milliseconds to lay out every cell, and a clock
// started on the send would play the opening unseen. This caps the wait if the
// report never comes.
const RAIL_UNFURL_PAINT_WAIT_MS = 500;

function offsetY(commands, dy) {
  return dy ? commands.map(command => command.map((value, index) => index > 0 && index % 2 === 0 ? value + dy : value)) : commands;
}

function offsetX(commands, dx) {
  return dx ? commands.map(command => command.map((value, index) => index % 2 === 1 ? value + dx : value)) : commands;
}

function containsRect(outer, inner) {
  return Boolean(outer) && inner.x >= outer.x && inner.y >= outer.y
    && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;
}

// How much of a spring's travel is left after `elapsed`, from rest.
function springRemainder(elapsed, { response, damping }) {
  const omega = 2 * Math.PI / response;
  const frequency = omega * Math.sqrt(1 - damping * damping);
  const seconds = elapsed / 1000;
  return Math.exp(-damping * omega * seconds)
    * (Math.cos(frequency * seconds) + damping * omega / frequency * Math.sin(frequency * seconds));
}

function sameRect(a, b) {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function edgeDockSupported(platform = process.platform) {
  return platform === 'darwin' || platform === 'win32';
}

function canUseEdgeDock(settings = {}, platform = process.platform) {
  return edgeDockSupported(platform) && settings?.edgeDockEnabled === true;
}

function createEdgeDockController(deps) {
  const { ipcMain, powerMonitor, screen, platform = process.platform, getSettings, onRefreshLimits } = deps;
  const docks = new Map();
  const ipcChannels = new Set();
  const scalePreviews = new Map();
  let singleDock;
  let cells;
  let appearance;
  let appearancePreview;
  let refreshInFlight;
  let watchingDisplays = false;
  let wakeTopmostTimer;

  function registerChannel(method, channel, fallback) {
    if (ipcChannels.has(channel)) return;
    ipcChannels.add(channel);
    ipcMain[method](channel, (event, ...args) => {
      for (const { dock, handlers } of docks.values()) {
        if (dock.ownsSender(event.sender)) return handlers.get(channel)(event, ...args);
      }
      return fallback;
    });
  }

  function refresh() {
    refreshInFlight ??= Promise.resolve(onRefreshLimits()).finally(() => { refreshInFlight = null; });
    return refreshInFlight;
  }

  function createDock(display) {
    const dock = createDisplayDock({ ...deps, onRefreshLimits: onRefreshLimits && refresh }, display);
    const handlers = new Map();
    dock.registerIpc({
      on(channel, handler) {
        handlers.set(channel, handler);
        registerChannel('on', channel);
      },
      handle(channel, handler, fallback) {
        handlers.set(channel, handler);
        registerChannel('handle', channel, fallback);
      }
    });
    return { dock, handlers };
  }

  function syncDisplays(settingsChanged) {
    const displays = getSettings()?.edgeDockAllDisplays === true ? screen.getAllDisplays() : [null];
    const wanted = new Map(displays.map(display => [display?.id ?? null, display]));
    for (const [id, { dock }] of docks) {
      if (wanted.has(id)) continue;
      docks.delete(id);
      dock.stop();
    }
    for (const [id, display] of wanted) {
      const existing = docks.get(id);
      if (existing) {
        if (settingsChanged) existing.dock.sync();
        else existing.dock.onDisplayChange(display);
        continue;
      }
      const entry = display ? createDock(display) : (singleDock ??= createDock(null));
      const { dock } = entry;
      docks.set(id, entry);
      if (cells !== undefined) dock.setCells(cells);
      dock.setAppearance(appearance);
      if (appearancePreview) dock.setAppearance(appearancePreview, { preview: true });
      dock.sync();
      for (const [surface, scale] of scalePreviews) dock.previewScale(scale, surface);
    }
  }

  function onDisplayChange() { syncDisplays(false); }

  function restoreWindowsTopmost() {
    for (const { dock } of docks.values()) dock.restoreWindowsTopmost();
  }

  function onWake() {
    clearTimeout(wakeTopmostTimer);
    restoreWindowsTopmost();
    // The shell can finish restoring windows after the power event. Coalesce
    // those events into one follow-up for all displays.
    wakeTopmostTimer = setTimeout(restoreWindowsTopmost, WAKE_TOPMOST_RETRY_MS);
  }

  function stop() {
    if (!watchingDisplays) return;
    watchingDisplays = false;
    for (const event of DISPLAY_EVENTS) screen.removeListener(event, onDisplayChange);
    if (platform === 'win32') {
      powerMonitor?.removeListener('resume', onWake);
      powerMonitor?.removeListener('unlock-screen', onWake);
      clearTimeout(wakeTopmostTimer);
    }
    const active = [...docks.values()];
    docks.clear();
    for (const { dock } of active) dock.stop();
  }

  return {
    sync() {
      scalePreviews.clear();
      if (!canUseEdgeDock(getSettings() || {}, platform)) { stop(); return; }
      if (!watchingDisplays) {
        watchingDisplays = true;
        for (const event of DISPLAY_EVENTS) screen.on(event, onDisplayChange);
        if (platform === 'win32') {
          powerMonitor?.on('resume', onWake);
          powerMonitor?.on('unlock-screen', onWake);
        }
      }
      syncDisplays(true);
    },
    setCells(nextCells) {
      cells = nextCells;
      for (const { dock } of docks.values()) dock.setCells(cells);
    },
    setAppearance(nextAppearance, options) {
      if (options?.preview) appearancePreview = nextAppearance;
      else {
        appearance = nextAppearance;
        appearancePreview = null;
      }
      for (const { dock } of docks.values()) dock.setAppearance(nextAppearance, options);
    },
    previewScale(scale, surface = 'rail') {
      scalePreviews.set(surface, scale);
      for (const { dock } of docks.values()) dock.previewScale(scale, surface);
    },
    setLimitProbes(probes) {
      for (const { dock } of docks.values()) dock.setLimitProbes(probes);
    },
    notifyHistoryChanged() {
      for (const { dock } of docks.values()) dock.notifyHistoryChanged();
    },
    isRunning: () => docks.size > 0,
    isInteracting: () => [...docks.values()].some(({ dock }) => dock.isInteracting()),
    limitsVisible: () => [...docks.values()].some(({ dock }) => dock.limitsVisible()),
    owns: (win) => [...docks.values()].some(({ dock }) => dock.owns(win)),
    webSurface(host) {
      for (const { dock } of docks.values()) {
        const surface = dock.webSurface(host);
        if (surface) return surface;
      }
      return null;
    },
    stop
  };
}

// Owns the three dock windows and the cursor poll that drives them. The dock is
// deliberately independent of the main window: it has its own non-activating
// windows, so it never steals focus, never enters the app switcher, and works
// the same whether the widget is a window, a tray popover or a floating bubble.
//
// Every surface is a frameless window whose silhouette (rail shoulders, card
// tail) is drawn by the renderer from edgeDockShapes.js. On macOS the native
// material behind it is clipped to the same silhouette through a mask. Windows
// uses a separate, geometrically clipped HostBackdrop underlay: the HWND-wide
// Acrylic/Accent APIs cannot follow the concave outline.
function createDisplayDock(deps, fixedDisplay) {
  const {
    BrowserWindow,
    screen,
    platform = process.platform,
    osRelease = os.release(),
    rendererDir,
    preloadPath,
    getSettings,
    nativeGlass,
    getSystemColorScheme,
    // Returns `{ dark }` when the surfaces should use shaped Liquid Glass, or
    // null for the classic masked vibrancy.
    liquidGlass = () => null,
    createGlass,
    windowsBackdrop,
    prefersReducedMotion = () => false,
    cardSpring = CARD_SPRING,
    onPlacementChange,
    onWebSurfaceChanged = () => {},
    onCardPageLoaded,
    applyShapeMask,
    installNonActivatingInput = () => {},
    keepStationaryAcrossSpaces = () => false,
    primaryButtonDown = () => null,
    onToggleRateMode,
    onOpenMainWindow,
    onSystemMetric,
    // Card switch button: (provider, accountId).
    onSwitchAccount,
    canRefreshLimits = () => false,
    onRefreshLimits,
    // A quota row's own refresh button on the card: (providerId, account).
    onRefreshLimitAccount,
    readLimitHistory,
    rememberLimitHistoryWindow,
    // The limits probes in flight, so the card's rows can spin for a refresh
    // they did not start; re-sent to a card window when it (re)loads.
    limitProbes = () => [],
    onOpenResetForecastSource,
    performHaptic = () => false,
    // (display) => whether another app is full screen on that display.
    isFullScreen = () => false,
    logger = () => {}
  } = deps;

  const windows = { peek: null, rail: null, bubble: null, stage: null };
  const spendTooltip = createSpendTooltip({ platform, rendererDir, installNonActivatingInput, keepStationaryAcrossSpaces, logger });
  const ghost = createGhostPreview({ BrowserWindow, platform, rendererDir, installNonActivatingInput, keepStationaryAcrossSpaces,
    applyShapeMask, createGlass, liquidGlass, prefersReducedMotion, onShown: () => {
      // The rail in the hand stays in front of the place it could go.
      windows.rail?.moveTop?.();
      reorderBackdrops();
    }, logger });
  const handoff = createStageHandoff({ requestPaint: requestRailPaint, onSwap: swapRailWindow, onLate: failStage });
  const requestedPages = new WeakSet();
  const ready = { peek: false, rail: false, bubble: false, stage: false };
  const visibleTargets = { peek: false, rail: false, bubble: false };
  const surfaceHidden = { peek: false, rail: true, bubble: true, stage: false };
  // Before macOS 26 (Darwin 25), park hidden rails and cards off every display
  // to work around flashes during Space switches, reproduced on macOS 15.6.1.
  // Keep newer systems on the existing opacity-only path. `placed` preserves
  // the bounds the layout wants while a surface is parked.
  const parked = { rail: false, bubble: false };
  const placed = { rail: null, bubble: null };
  const backdrops = new Map();
  const backdropShapes = new WeakMap();
  // Windows whose glass is on its way: until it is there or known not to come, their page
  // cannot tell how much of the surface it has to draw itself.
  const materialPending = new WeakSet();
  const intent = createEdgeDockIntent();
  let running = false;
  let pollTimer = null;
  let cells = [];
  let appearance = {};
  let builtGlass = null;
  let builtMaterial = null;
  let bubbleCell = null;
  let bubbleHeight = 0;
  // The card the bubble window is currently sized and shaped for. The renderer
  // measures a new card off-screen and only swaps it in once this matches, so a
  // card never paints into a window still at the previous card's size.
  let bubblePlaced = null;
  let bubbleShapeFailed = false;
  // The last fixed Windows card host each window was asked for, with the bounds it
  // read back (see placeSurface).
  const fixedHostRequests = new WeakMap();
  let bubbleVisible = false;
  let bubbleReveal = 0;
  let railVisible = false;
  let pointerOnRail = false;
  const refreshHapticTarget = Symbol('refresh');
  let hapticTarget = null;
  // How many times the rail has been revealed, as an event the page can key the
  // entrance on. See revealRail: the page cannot derive this from `railVisible`,
  // because the retract that takes the rail away never re-renders it.
  let railReveal = 0;
  // Whether the edge is offering its handle. Tracked for the same reason
  // `railVisible` is: the handle's exit is an effect the page plays, so the
  // payload has to be able to say which push is the one that takes it away.
  let peeking = false;
  // The pointer is near the resting handle, which draws it larger ahead of a
  // reveal. The growth is the silhouette itself, so the mask and window region
  // have to move with it: it is stepped here rather than left to a CSS
  // transition, which could only animate the tint over a material already at
  // its final size.
  let peekNear = false;
  let handleGrowth = 0;
  let handleGrowthTimer = null;
  let pointerOnHandle = false;
  // Whether the Windows region is what clips the handle's hit test.
  let peekRegionClips = false;
  let peekMode = 'handle';
  let peekPaintPending = false;
  let peekTargetVisible = false;
  let refreshVisible = false;
  let refreshHovered = false;
  let refreshInFlight = null;
  let refreshInFlightWindow = null;
  let refreshFeedbackUntil = 0;
  let refreshFeedbackWindow = null;
  let drag = null;
  let bubbleFrame = null;
  let bubbleMotion = null;
  let railMotion = null;
  let railMotionTimer = null;
  // Between edges the rail is a body no resting rail has: wrapped round a corner,
  // or part way onto another axis, and it is shown on the stage. `railTurn` takes it
  // from where it was painted onto `onto`, `railSettle` springs a dropped passage onto
  // its edge; neither starts before the stage is on screen. `railStage.painted` is what
  // either would start from: a straight `body`, or how far round a corner (`bent`).
  let railStage = null;
  let railTurn = null;
  let railSettle = null;
  let railStageTimer = null;
  // Whether the rail belongs on the stage now. Its own window then keeps what it last
  // showed, and is placed again, out of sight, once the rail is to come back to it.
  let stageWanted = false;
  let stageWantedAt = null;
  // Where the stage stands and the size its page is at, fixed for as long as it shows.
  let stageBox = null;
  let stageResting = false;
  // The side and cells the rail's window was last placed with. Between a drop and its
  // landing the layout is already the new edge's, while that window still has the old shape.
  let placedRail = null;
  let stageScale = 1;
  let stageFading = false;
  // A stage that would not load: until the next drag the rail changes edges without one.
  let stageFailed = false;
  // A press on the stage outlasts it, so the window stays, unseen, until it ends.
  let stagePressedUntil = 0;
  let stageLingersUntil = 0;
  // The stage's shapes its page may be showing, and those it has not painted yet.
  let stageFrames = [];
  let stageFrameCount = 0;
  // The cells of a rail carried round two of the corners run against the reading
  // order until it is let go; the count tells the page to turn them back.
  let railReversed = false;
  let railReorder = 0;
  // Where the rail last rested, so a change of edge from Settings or the tray can
  // leave that edge before it arrives at the new one.
  let restPlacement = null;
  let edgeSwitchTimer = null;
  let railUnfurl = null;
  let railUnfurlTimer = null;
  // An unfurl asked for before the page loaded plays once it has: a window
  // shown mid-motion would open on a rail already half grown.
  let railUnfurlPending = false;
  // Until the first cell list arrives the rail has nothing to size itself on,
  // and a rail with no cells is only its two shoulders meeting. A reveal asked
  // for before then is held and carried out with the first list.
  let cellsReceived = false;
  let heldReveal = null;
  const hitPolygons = { rail: [], stage: [] };
  const pointerModes = { rail: null, stage: null };
  let placementOverride = null;
  let handledDisplayId = null;
  let fullScreen = false;
  let fullScreenCheckedAt = -Infinity;
  const shapes = { peek: null, rail: null, bubble: null, stage: null };
  const nativeMaterial = { peek: false, rail: false, bubble: false, stage: false };
  const glasses = { peek: null, rail: null, bubble: null, stage: null };
  const lastSent = { peek: '', rail: '', bubble: '', stage: '' };

  function settings() {
    return getSettings() || {};
  }

  function alwaysVisible({ floatingX } = placement()) {
    if (floatingX !== null) return true;
    const mode = normalizeEdgeDockMode(settings().edgeDockMode);
    return mode === 'always' || (mode === 'alwaysExceptFullScreen' && !fullScreen);
  }

  // Re-reads the full-screen state when the mode depends on it and the last
  // read is stale; returns whether it changed.
  function refreshFullScreen(now, force = false) {
    const previous = fullScreen;
    if (normalizeEdgeDockMode(settings().edgeDockMode) !== 'alwaysExceptFullScreen') {
      fullScreen = false;
      fullScreenCheckedAt = -Infinity;
    } else if (force || now - fullScreenCheckedAt >= FULL_SCREEN_POLL_MS) {
      fullScreenCheckedAt = now;
      try {
        fullScreen = isFullScreen(display()) === true;
      } catch (error) {
        logger(`[edge-dock] full-screen check failed: ${error.message}`);
        fullScreen = false;
      }
    }
    return fullScreen !== previous;
  }

  function syncAlwaysVisible() {
    const always = alwaysVisible();
    if (always === intent.snapshot().always) return;
    applyEffects(intent.setAlways(always));
    // Leaving always-visible behaves like a pointer that just left.
    if (!always && !intent.snapshot().pinned) applyEffects(intent.retract());
  }

  function hapticsEnabled() {
    return platform === 'darwin' && settings().edgeDockHaptic !== false;
  }

  function hapticTick(pattern, performanceTime = 'default') {
    if (!hapticsEnabled()) return;
    try { performHaptic(pattern, performanceTime); } catch (error) { logger(`[edge-dock] haptic feedback failed: ${error.message}`); }
  }

  function cellKinds() {
    // Only percentage meters need the larger quota ring slot.
    return cells.map(cell => {
      if (cell.kind === 'stat' && cell.metric?.startsWith('sys') && cell.metric !== 'sysFleet') return 'provider';
      return cell.kind === 'stat' || cell.kind === 'plugin' ? 'stat' : 'provider';
    });
  }

  function placement() {
    if (placementOverride) return placementOverride;
    const current = settings();
    if (fixedDisplay) {
      const displayId = String(fixedDisplay.id);
      return {
        side: edgeDockSideForMode(current, true), offset: null, floatingX: null,
        ...current.edgeDockDisplayPlacements?.[displayId],
        displayId
      };
    }
    return {
      side: edgeDockSideForMode(current, false),
      offset: normalizeSavedEdgeDockOffset(current.edgeDockOffset),
      floatingX: normalizeEdgeDockFloatingX(current.edgeDockFloatingX),
      displayId: normalizeEdgeDockDisplayId(current.edgeDockDisplayId)
    };
  }

  function display() {
    if (fixedDisplay) return fixedDisplay;
    try {
      const displayId = normalizeEdgeDockDisplayId(placement().displayId);
      if (displayId) {
        const match = screen.getAllDisplays?.().find((entry) => String(entry.id) === displayId);
        if (match) return match;
      }
      return screen.getPrimaryDisplay();
    } catch (_) { return null; }
  }

  // The dock's own size, applied to its windows' geometry here and to their
  // pages as a zoom factor, so a page lays out in the same units at any size.
  // Lengths that cross between the two (card heights, the drag's grab offset)
  // are kept in page units and converted at the window's edge. The size is the
  // one asked for, or the largest that fits the display (edgeDockFittingScale).
  // The two axes hold different numbers of cells, so each is fitted on its own.
  const fitted = {};
  // A size still being dragged on the Settings slider, shown but not yet saved.
  let previewScale = null;
  let previewBubbleScale = null;
  function requestedScale() {
    return previewScale ?? edgeDockScale(settings());
  }

  function railSize(side = placement().side, workArea = display()?.workArea || null) {
    const requested = requestedScale();
    const kinds = cellKinds();
    const axis = isHorizontalEdge(side) ? 'horizontal' : 'vertical';
    const key = `${requested}:${workArea?.[edgeDockFrame(side).length] ?? ''}:${kinds.join(',')}`;
    if (fitted[axis]?.key !== key) {
      const scale = edgeDockFittingScale({ workArea, cellKinds: kinds, scale: requested, side });
      fitted[axis] = { key, scale, metrics: scaledEdgeDockMetrics(scale) };
    }
    return fitted[axis];
  }

  // The rail as it would lie along either axis of a display. It is sized for the work
  // area wherever it is attached, so it does not change size as it lets go of an edge.
  function railsFor(workArea) {
    const along = (side) => {
      const { scale, metrics } = railSize(side, workArea);
      return { scale, metrics, layout: edgeDockCellLayout(workArea, cellKinds(), metrics, side) };
    };
    return { vertical: along('right'), horizontal: along('top') };
  }

  function dockScale() {
    return railSize().scale;
  }

  // A card matches the dock, but not one shrunk below the size asked for to fit
  // its cells: the card has room to stay readable.
  function bubbleScale() {
    return previewBubbleScale ?? edgeDockBubbleScale(settings(), Math.max(dockScale(), Math.min(1, requestedScale())));
  }

  function bubbleMetrics() {
    return scaledEdgeDockMetrics(bubbleScale());
  }

  function metrics() {
    return railSize().metrics;
  }

  // The stage keeps one zoom; the cells' own sizes carry the difference between edges.
  function surfaceScale(surface) {
    if (surface === 'bubble') return bubbleScale();
    return surface === 'stage' ? stageScale : dockScale();
  }

  // The pages' zoom follows the size whenever the geometry is placed, since the
  // fitted size moves with the cells and the display as well as the setting.
  function syncPageZoom() {
    for (const surface of ALL_SURFACES) {
      if (surface === 'rail' && stageWanted) continue;
      const scale = surfaceScale(surface);
      const win = windows[surface];
      if (alive(win) && win.webContents.getZoomFactor?.() !== scale) win.webContents.setZoomFactor(scale);
    }
  }

  function maxCardHeight(current = layout()) {
    return current?.maxCardHeight ?? null;
  }

  function layout() {
    const current = display();
    if (!current) return null;
    const { side: dockSide, floatingX, reversed = railReversed, at } = placement();
    const workArea = current.workArea;
    // What an attached rail is attached to. Floating ones and cards stay in the work area.
    const edges = edgeDockEdges(current, platform);
    const offset = placement().offset ?? (floatingX === null ? edgeDockDefaultOffset({ side: dockSide, edges, workArea }) : null);
    const m = metrics();
    const bounds = edgeDockRailBounds({ workArea: floatingX === null ? edges : workArea, fit: workArea, side: dockSide, offset, floatingX, cellKinds: cellKinds(), metrics: m });
    const rail = { ...bounds, ...at, ...(reversed ? { cells: reversedCellLayout(bounds.cells) } : {}) };
    const horizontal = isHorizontalEdge(dockSide);
    const middle = { x: rail.x + rail.width / 2, y: rail.y + rail.height / 2 };
    // A floating rail opens its card toward the side of the screen with more room.
    const side = floatingX === null ? dockSide
      : horizontal ? (middle.y < workArea.y + workArea.height / 2 ? 'top' : 'bottom')
        : middle.x < workArea.x + workArea.width / 2 ? 'left' : 'right';
    const cardSpace = side === 'left' ? workArea.x + workArea.width - rail.x - rail.width
      : side === 'right' ? rail.x - workArea.x
        : side === 'top' ? workArea.y + workArea.height - Math.max(workArea.y, rail.y + rail.height) : rail.y - workArea.y;
    const bm = bubbleMetrics();
    const cardDepth = cardSpace - bm.bubbleGap - bm.bubbleTail - bm.screenMargin;
    const bubbleWidth = Math.min(bm.bubbleWidth, horizontal ? workArea.width - bm.screenMargin * 2 : cardDepth);
    const maxCardHeight = Math.floor((horizontal ? cardDepth : workArea.height - EDGE_DOCK_METRICS.screenMargin * 2) / bubbleScale());
    const peek = edgeDockPeekBounds({ workArea: edges, side, railBounds: rail, metrics: m });
    // The handle as drawn takes the pointer; the resting handle alone decides the
    // fast reveal, so how soon the rail opens never depends on how far the
    // handle has grown under the pointer.
    const handle = edgeDockHandleBounds({ side, peekBounds: peek, handle: handleSize(), metrics: m });
    const restingHandle = edgeDockHandleBounds({ side, peekBounds: peek, metrics: m });
    const trigger = edgeDockTriggerBounds({ workArea: edges, displayBounds: current.bounds, side, railBounds: rail, metrics: m });
    const overshoot = edgeDockOvershootBounds({ side, triggerBounds: trigger, metrics: m });
    const zones = edgeDockHandleZones({ side, peekBounds: peek, metrics: m });
    const height = Math.round(Math.min(bubbleHeight, maxCardHeight) * bubbleScale());
    const historyAnchor = bubblePlaced?.cellId === cells[bubbleCell]?.id ? bubblePlaced?.historyAnchor : undefined;
    const bubble = bubbleCell !== null
      ? edgeDockBubbleBounds({ railBounds: rail, cellIndex: bubbleCell, height,
        anchorHeight: historyAnchor === undefined ? height : Math.round(historyAnchor * bubbleScale()),
        workArea, side, metrics: { ...bm, bubbleWidth } })
      : null;
    const refresh = edgeDockRefreshBounds({ workArea, displayBounds: current.bounds, side, railBounds: rail, metrics: m });
    return { displayId: current.id, side, workArea, edges, rail, peek, handle, restingHandle, trigger: floatingX === null ? trigger : null, overshoot: floatingX === null ? overshoot : null, wake: floatingX === null ? zones?.wake || null : null, approach: floatingX === null ? zones?.approach || null : null, bubble, bubbleWidth, maxCardHeight, refresh };
  }

  function alive(win) {
    return Boolean(win && !win.isDestroyed());
  }

  function send(surface, channel, payload) {
    const win = windows[surface];
    if (!alive(win) || !ready[surface]) return;
    try { win.webContents.send(channel, payload); } catch (_) {}
  }

  function surfaceFor(sender) {
    return ALL_SURFACES.find((surface) => alive(windows[surface]) && windows[surface].webContents === sender) || null;
  }

  // The stage shows the rail, and answers the pointer like it.
  function railSurfaceFor(sender) {
    const surface = surfaceFor(sender);
    return surface === 'rail' || surface === 'stage' ? surface : null;
  }

  const cardVisibility = createCardWindowVisibility({ reducedMotion: prefersReducedMotion, setOpacity });
  const { cancel: cancelFade } = cardVisibility;

  function setOpacity(win, opacity) {
    win.setOpacity(opacity);
    backdrops.get(win)?.setOpacity(opacity);
  }

  function reorderBackdrops() {
    for (const backdrop of backdrops.values()) backdrop.reorder();
  }

  // Surfaces are shown once and then only faded and made click-through, never
  // hidden. A hidden window keeps its last frame and presents it for a moment
  // when shown again, which read as a flash of stale content on every reveal.
  function setVisible(surface, visible, duration) {
    const win = windows[surface];
    if (!alive(win)) return;
    const revealing = visible && !visibleTargets[surface];
    visibleTargets[surface] = visible;
    onWebSurfaceChanged();
    const ignore = !visible || (surface === 'peek' && !peekTakesPointer()) || shapes[surface]?.staged === true;
    if (surface === 'peek') setPeekIgnoresMouse(win, ignore, visible);
    else if (surface === 'rail') syncRailPointer();
    else if (surface === 'bubble' && platform === 'darwin') syncBubblePointer();
    else win.setIgnoreMouseEvents(ignore);
    cardVisibility.setVisible(win, visible, duration, { beforeFade(firstShow) {
      if (platform === 'win32' && firstShow) {
        // Reassert stacking after the first non-activating native show.
        win.setSkipTaskbar?.(true);
        win.setAlwaysOnTop(true, 'pop-up-menu');
      } else if (platform === 'win32' && revealing) {
        restoreWindowsTopmost(true);
      }
      // Keep the nested refresh action above the rail's transparent shoulder.
      if (visible && peekMode === 'refresh' && !peekPaintPending
        && (surface === 'peek' || (surface === 'rail' && refreshVisible))) {
        windows.peek?.moveTop?.();
      }
      if (visible) {
        unpark(surface);
        setSurfaceHidden(surface, false);
      }
    }, afterFade: visible ? undefined : () => {
      park(surface);
      if (!visibleTargets[surface]) setSurfaceHidden(surface, true);
    } });
    if (platform === 'win32') reorderBackdrops();
  }

  function parks(surface) {
    return platform === 'darwin' && Number.parseInt(osRelease, 10) < 25 && Object.hasOwn(parked, surface);
  }

  function parkedBounds(bounds) {
    return parkedCardBounds(bounds, screen.getAllDisplays?.() || [display()]);
  }

  // Runs when a fade out finishes; a reveal in the meantime cancels the fade.
  function park(surface) {
    const win = windows[surface];
    if (!parks(surface) || !alive(win) || visibleTargets[surface]) return;
    parked[surface] = true;
    win.setBounds(parkedBounds(placed[surface] || win.getBounds()));
  }

  // A display added or moved past the parked spot would put a parked window on
  // screen again; a hidden card has no cell left to place it, so move both here.
  function repark() {
    for (const surface of Object.keys(parked)) {
      const win = windows[surface];
      if (parked[surface] && alive(win)) win.setBounds(parkedBounds(placed[surface] || win.getBounds()));
    }
  }

  function unpark(surface) {
    if (!parked[surface]) return;
    parked[surface] = false;
    if (placed[surface]) placeSurface(surface, placed[surface]);
  }

  // The handle's own visibility, kept beside the fade it drives: the page plays the
  // handle's exit on the transition, so the render has to run with the flag already
  // flipped - and before the fade, while the window is still bright enough to show
  // the motion it is playing.
  function setPeekVisible(visible, duration) {
    peeking = visible;
    render('peek');
    showPeekWindow(visible, duration);
  }

  // The handle's window is larger than the handle. On Windows its region clips
  // the hit test to the handle, but macOS hit-tests the whole window rectangle
  // whatever is painted in it, so the margin would take clicks meant for the app
  // beneath. There the window passes the pointer through unless it is on the
  // handle itself, with the pointer's moves forwarded so the page can report it
  // arriving before the next cursor poll. Windows forwards through a system-wide
  // mouse hook, so a Windows window left without its region falls back to the
  // poll alone.
  function peekTakesPointer() {
    return peekMode !== 'handle' || peekRegionClips || pointerOnHandle;
  }

  function setPeekIgnoresMouse(win, ignore, shown) {
    if (ignore && shown && peekMode === 'handle' && platform === 'darwin') win.setIgnoreMouseEvents(true, { forward: true });
    else win.setIgnoreMouseEvents(ignore);
  }

  function syncPeekPointer() {
    const win = windows.peek;
    if (alive(win) && peekMode === 'handle' && peekTargetVisible && !peekPaintPending) setPeekIgnoresMouse(win, !peekTakesPointer(), true);
  }

  function syncRailPointer() {
    syncPointer('rail');
    syncPointer('stage');
  }

  function syncPointer(surface) {
    const win = windows[surface];
    if (!alive(win)) return;
    const shown = visibleTargets.rail && handoff.shown === surface;
    const pressed = pointerModes[surface] === 'capture' && primaryButtonDown() === true;
    let takesPointer;
    if (drag) takesPointer = visibleTargets.rail && drag.surface === surface;
    else if (pressed) takesPointer = visibleTargets.rail;
    // A window region already is the resting rail's outline.
    else if (platform !== 'darwin' && surface === 'rail') takesPointer = shown;
    else takesPointer = shown && paintedAt(surface, screen.getCursorScreenPoint());
    if (surface === 'stage' && pressed) stagePressedUntil = Date.now() + PRESS_GRACE_MS;
    // macOS masks only clip paint. Forward moves through the transparent canvas
    // so entering the painted capsule can restore input before the next poll.
    const mode = takesPointer ? 'capture' : shown && platform === 'darwin' ? 'forward' : 'ignore';
    if (pointerModes[surface] === mode) return;
    pointerModes[surface] = mode;
    if (mode === 'forward') win.setIgnoreMouseEvents(true, { forward: true });
    else win.setIgnoreMouseEvents(!takesPointer);
  }

  function paintedAt(surface, point) {
    const bounds = windows[surface].getBounds();
    const x = point.x - bounds.x, y = point.y - bounds.y;
    return hitPolygons[surface].some(polygon => {
      let inside = false;
      for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const [xi, yi] = polygon[i], [xj, yj] = polygon[j];
        if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
      }
      return inside;
    });
  }

  const bubblePointer = createCardPointerRouting({ platform, screen, getWindow: () => windows.bubble,
    getFrame: () => bubbleFrame, isVisible: () => visibleTargets.bubble, primaryButtonDown });
  function syncBubblePointer() { bubblePointer.sync(); }

  function setPointerOnHandle(on) {
    if (on === pointerOnHandle) return;
    pointerOnHandle = on;
    syncPeekPointer();
  }

  // The handle's own reading of the pointer, shared by the cursor poll and the
  // page's pointer reports so the two cannot disagree.
  function trackHandlePointer(point, current) {
    const revealed = intent.snapshot().revealed;
    setPeekNear(!revealed && peekMode === 'handle' && rectContains(current.approach, point));
    setPointerOnHandle(!revealed && rectContains(current.handle, point));
  }

  function setPeekNear(near) {
    if (near === peekNear) return;
    peekNear = near;
    growHandle(near ? 1 : 0);
  }

  function stopHandleGrowth() {
    clearInterval(handleGrowthTimer);
    handleGrowthTimer = null;
  }

  // Eased like the window fades, on the same step.
  function growHandle(target) {
    stopHandleGrowth();
    const placeHandle = () => {
      if (peekMode === 'handle') placeSurface('peek', layout()?.peek);
    };
    if (prefersReducedMotion()) {
      handleGrowth = target;
      placeHandle();
      return;
    }
    const from = handleGrowth;
    const steps = Math.max(1, Math.round(FADE_IN_MS / FADE_STEP_MS));
    let step = 0;
    handleGrowthTimer = setInterval(() => {
      step += 1;
      handleGrowth = from + (target - from) * (1 - Math.pow(1 - step / steps, 3));
      placeHandle();
      if (step >= steps) stopHandleGrowth();
    }, FADE_STEP_MS);
  }

  // Quarter-pixel steps: fine enough to read as continuous at 2x, coarse enough
  // that the mask is not rebuilt for a change no display can show.
  function handleSize() {
    const m = metrics();
    const lerp = (a, b) => Math.round((a + (b - a) * handleGrowth) * 4) / 4;
    return { width: lerp(m.handleWidth, m.handleNearWidth), length: lerp(m.handleLength, m.handleNearLength) };
  }

  function showPeekWindow(visible, duration) {
    if (visible) loadSurfacePage('peek');
    peekTargetVisible = visible;
    setVisible('peek', visible && !peekPaintPending, peekPaintPending ? 0 : duration);
  }

  function pageCellLayout(layout) {
    if (!layout) return null;
    const scale = dockScale();
    if (scale === 1) return layout;
    const toPage = (values) => values.map((value) => value / scale);
    return { ...layout, tops: toPage(layout.tops), heights: toPage(layout.heights), length: layout.length / scale };
  }

  function glassVisible(surface) {
    return (surface !== 'peek' || peekMode === 'refresh') && !surfaceHidden[surface];
  }

  function syncSurfaceGlass(surface) {
    const glass = glasses[surface];
    if (!glass) return;
    const wanted = liquidGlass();
    try {
      glass.update({ dark: wanted?.dark !== false, style: wanted?.style, tintOpacity: wanted?.tintOpacity, tintBackground: wanted?.tintBackground, visible: glassVisible(surface) });
    } catch (error) {
      logger(`[edge-dock] ${surface} Liquid Glass appearance failed: ${error.message}`);
    }
  }

  function updateGlassAppearance() {
    for (const surface of ALL_SURFACES) syncSurfaceGlass(surface);
  }

  function setSurfaceHidden(surface, hidden, force = false) {
    const next = hidden === true;
    const changed = surfaceHidden[surface] !== next;
    surfaceHidden[surface] = next;
    if (force || changed) syncSurfaceGlass(surface);
    if ((force || changed) && ready[surface]) send(surface, 'edgeDock:visibility', { hidden: next });
  }

  function resolvedThemeColors() {
    return themePalette(appearance, themePaletteKey(appearance, getSystemColorScheme()));
  }

  function renderPayload(surface) {
    const reading = (surface === 'rail' && placedRail) || { side: layout()?.side || placement().side, cells: layout()?.rail?.cells };
    const { side } = reading;
    const shapedGlass = nativeMaterial[surface] === true && glasses[surface] !== null
      && (surface !== 'peek' || peekMode === 'refresh');
    const base = { surface: surface === 'stage' ? 'rail' : surface, side, platform, osRelease: os.release(),
      appearance: { ...appearance, themeColors: resolvedThemeColors() },
      glass: nativeMaterial[surface] === true, liquidGlass: shapedGlass, shape: shapes[surface], zoom: surfaceScale(surface) };
    if (surface === 'rail' || surface === 'stage') {
      return {
        ...base,
        cells,
        focusCellId: bubbleCell !== null ? cells[bubbleCell]?.id || null : null,
        always: alwaysVisible(),
        // The renderer plays the entrance when this count moves on, so a push that
        // only repaints an already-visible rail does not replay it. It is a count
        // rather than `railVisible` because only the reveal renders: the page would
        // never be told about the retract, and would read the next reveal as no change.
        reveal: railReveal,
        unfurling: surface === 'rail' && (railUnfurl !== null || railUnfurlPending),
        reorder: railReorder,
        cellLayout: pageCellLayout(reading.cells)
      };
    }
    if (surface === 'bubble') {
      return {
        ...base,
        cell: bubbleCell !== null ? cells[bubbleCell] || null : null,
        cellIndex: bubbleCell,
        placed: bubblePlaced,
        reveal: bubbleReveal,
        cardWidth: layout()?.bubbleWidth / bubbleScale(),
        maxCardHeight: maxCardHeight()
      };
    }
    return { ...base, peeking, peekMode, refreshable: canRefreshLimits() === true };
  }

  // Stats arrive every few seconds and mostly change nothing a surface shows;
  // re-rendering on each one rebuilt the card and made it flicker.
  function render(surface) {
    if (surface === 'rail') {
      render('stage');
      if (stageWanted) return;
    }
    if (!ready[surface] || (surface === 'stage' && stageResting)) return;
    const payload = renderPayload(surface);
    const serialized = JSON.stringify(payload);
    if (serialized === lastSent[surface]) return;
    lastSent[surface] = serialized;
    send(surface, 'edgeDock:render', payload);
    onWebSurfaceChanged();
  }

  function createSurface(surface, materialKey) {
    const mac = platform === 'darwin';
    const win32 = platform === 'win32';
    const material = materialKey !== 'none';
    const macMaterial = mac && material;
    // A handle this narrow leaves no room for Liquid Glass's own bright edge
    // highlight: it reads as a second edge beside the display's. The handle keeps
    // the masked HUD material in both glass styles; the refresh button takes
    // Liquid Glass when the peek window becomes one (setPeekMode).
    const macGlass = materialKey === 'mac-glass' && surface !== 'peek';
    nativeMaterial[surface] = macMaterial;
    const win = new BrowserWindow({
      width: surface === 'bubble' ? bubbleMetrics().bubbleWidth : metrics().railWidth,
      height: 80,
      show: false,
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      alwaysOnTop: true,
      // The macOS shadow follows the masked material; a transparent Windows
      // window has no shape-aware shadow to offer.
      hasShadow: macMaterial,
      backgroundColor: '#00000000',
      // Windows keeps the content transparent over its native underlay. Its
      // region owns hit testing; the helper clips the actual backdrop visual.
      transparent: true,
      // `type: 'toolbar'` sets WS_EX_TOOLWINDOW on the native HWND. Without it,
      // the three always-shown surfaces are unowned top-level windows that
      // Windows Shell can re-add to the taskbar and DWM thumbnail previews
      // when showInactive() or setIgnoreMouseEvents() updates the window.
      ...(win32 ? { type: 'toolbar', thickFrame: false } : {}),
      ...(mac ? { type: 'panel', acceptFirstMouse: true, roundedCorners: false } : {}),
      // The macOS material stays attached for the window's lifetime rather than
      // being detached while hidden: re-attaching builds a new effect view,
      // which would silently drop the shape mask. The active state is set even
      // for Liquid Glass, so a HUD fallback on these never-focused panels
      // does not dim as an inactive window.
      ...(macMaterial ? { visualEffectState: 'active', ...(macGlass ? {} : { vibrancy: 'hud' }) } : {}),
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
        zoomFactor: surface === 'bubble' ? bubbleScale() : dockScale()
      }
    });
    if (win32 || mac) installNonActivatingInput(win);
    if (materialKey === 'win-host') attachWindowsBackdrop(surface, win);
    if (mac) {
      // Above the menu bar and the Dock, whose strips an attached rail shares, and
      // below the menus that open over both. AppKit would push a lower one inside.
      win.setAlwaysOnTop(true, 'status');
      win.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      // The dock is anchored to the screen edge, so it must not slide away with a Space.
      keepStationaryAcrossSpaces(win);
      win.setHiddenInMissionControl?.(true);
    }
    if (macGlass) {
      try {
        glasses[surface] = createGlass(win);
      } catch (error) {
        logger(`[edge-dock] ${surface} Liquid Glass unavailable: ${error.message}`);
        win.setVibrancy?.('hud');
      }
    }
    // Each page draws against the geometry of its own display and surface.
    win.webContents.setZoomMode('isolated');
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    // A deferred navigation can reset the blank document's zoom to 1.
    // Restore the current fitted size before the page measures its first card.
    win.webContents.on('did-navigate', () => {
      if (windows[surface] !== win) return;
      win.webContents.setZoomMode('isolated');
      win.webContents.setZoomFactor(surface === 'bubble' ? bubbleScale() : dockScale());
    });
    if (surface === 'bubble' && onCardPageLoaded) {
      win.webContents.once('did-finish-load', () => {
        if (windows.bubble === win) onCardPageLoaded(win.webContents.getProcessId());
      });
    }
    win.webContents.on('did-finish-load', () => {
      // A shared renderer can retain an opaque background after navigation.
      // Windows exposes the full canvas while the card's native clip is lifted.
      win.setBackgroundColor('#00000000');
      ready[surface] = true;
      lastSent[surface] = '';
      if (surface === 'rail' && railUnfurlPending && railVisible) startRailUnfurl();
      render(surface);
      if (surface === 'stage') openStage(win);
      else if (surface !== 'peek') setVisible(surface, surface === 'rail' ? railVisible : bubbleVisible, 0);
    });
    win.on('closed', () => {
      cancelFade(win);
      backdrops.get(win)?.dispose();
      backdrops.delete(win);
      if (windows[surface] === win) disposeGlass(surface, { windowClosed: true });
      if (windows[surface] === win) {
        if (surface === 'bubble') spendTooltip.close();
        if (surface === 'stage') {
          forgetStage();
          return;
        }
        windows[surface] = null;
        ready[surface] = false;
        surfaceHidden[surface] = surface !== 'peek';
        if (Object.hasOwn(parked, surface)) parked[surface] = false;
        onWebSurfaceChanged();
      }
    });
    return win;
  }

  // Keep native placement and material ready, but only start each auxiliary
  // document on first use. The existing ready handshake sends the latest
  // state even when the pointer moves to another cell during navigation.
  function loadSurfacePage(surface) {
    const win = windows[surface];
    if (!alive(win) || requestedPages.has(win)) return;
    requestedPages.add(win);
    win.loadFile(path.join(rendererDir, 'edgeDock', 'index.html'), { query: { surface, platform } })
      .catch((error) => {
        requestedPages.delete(win);
        // Closing a window that is still loading ends here too.
        if (windows[surface] !== win) return;
        logger(`[edge-dock] ${surface} load failed: ${error.message}`);
        if (surface === 'stage') failStage();
      });
  }

  function attachWindowsBackdrop(surface, win) {
    try {
      let attaching = true;
      let backdrop;
      materialPending.add(win);
      backdrop = windowsBackdrop.attach(win, (enabled) => {
        materialPending.delete(win);
        if (windows[surface] !== win || (!attaching && backdrops.get(win) !== backdrop)) return;
        nativeMaterial[surface] = enabled;
        render(surface);
      });
      attaching = false;
      backdrops.set(win, backdrop);
      backdrop.update(backdropShapes.get(win) || NO_SHAPE);
      backdrop.setOpacity(win.getOpacity());
    } catch (error) {
      materialPending.delete(win);
      logger(`[edge-dock] ${surface} HostBackdrop unavailable: ${error.message}`);
    }
  }

  function disposeGlass(surface, options) {
    const glass = glasses[surface];
    glasses[surface] = null;
    try {
      glass?.dispose(options);
    } catch (error) {
      logger(`[edge-dock] ${surface} Liquid Glass cleanup failed: ${error.message}`);
    }
  }

  // The glass takes the silhouette itself, so it keeps its own rim and
  // highlights along the real outline instead of being cut by a mask.
  function shapeGlass(surface, commands, width, height) {
    const glass = glasses[surface];
    const wanted = liquidGlass();
    try {
      glass.update({ dark: wanted?.dark !== false, style: wanted?.style, tintOpacity: wanted?.tintOpacity, tintBackground: wanted?.tintBackground, visible: glassVisible(surface), shape: { commands, width, height } });
      return true;
    } catch (error) {
      logger(`[edge-dock] ${surface} Liquid Glass shape failed: ${error.message}`);
      disposeGlass(surface);
      windows[surface]?.setVibrancy?.('hud');
      return false;
    }
  }

  function destroyWindows() {
    spendTooltip.close();
    ghost.dispose();
    cancelBubbleMotion();
    bubbleFrame = null;
    bubblePointer.reset();
    cancelRailMotion();
    cancelRailStage();
    dropStage();
    disposeStage();
    railReversed = false;
    cancelRailUnfurl();
    heldReveal = null;
    hitPolygons.rail = [];
    pointerModes.rail = null;
    for (const surface of SURFACES) {
      const win = windows[surface];
      backdrops.get(win)?.dispose();
      backdrops.delete(win);
      windows[surface] = null;
      ready[surface] = false;
      visibleTargets[surface] = false;
      surfaceHidden[surface] = surface !== 'peek';
      lastSent[surface] = '';
      if (alive(win)) {
        cancelFade(win);
        disposeGlass(surface);
        win.destroy();
      }
    }
    railVisible = false;
    pointerOnRail = false;
    peeking = false;
    peekNear = false;
    pointerOnHandle = false;
    peekRegionClips = false;
    stopHandleGrowth();
    handleGrowth = 0;
    peekMode = 'handle';
    peekPaintPending = false;
    peekTargetVisible = false;
    refreshVisible = false;
    refreshHovered = false;
    bubbleVisible = false;
    bubbleCell = null;
    bubblePlaced = null;
    builtGlass = null;
    placedRail = null;
    bubbleShapeFailed = false;
    builtMaterial = null;
    for (const surface of SURFACES) {
      shapes[surface] = null;
      nativeMaterial[surface] = false;
    }
    onWebSurfaceChanged();
  }

  function commandsFor(surface, bounds, side) {
    const m = surface === 'bubble' ? bubbleMetrics() : metrics();
    if (surface === 'bubble') {
      const commands = bubbleCommands({
        width: bounds.width,
        height: bounds.cardHeight,
        side,
        tail: m.bubbleTail,
        tailY: bounds.tailY,
        tailX: bounds.tailX,
        neck: m.bubbleNeck,
        radius: m.bubbleRadius
      });
      // The silhouette and material use the same window-local card coordinates.
      return offsetY(commands, bounds.cardY);
    }
    if (surface === 'peek') {
      if (peekMode === 'refresh') return refreshCommands(bounds);
      const options = {
        width: bounds.width,
        height: bounds.height,
        side,
        handleWidth: handleSize().width,
        handleLength: handleSize().length
      };
      return { closed: peekCommands(options), outline: peekCommands({ ...options, open: true }) };
    }
    const horizontal = isHorizontalEdge(side);
    const full = horizontal ? bounds.width : bounds.height;
    const length = railBodyLength(full);
    const offset = (commands) => (horizontal ? offsetX : offsetY)(commands, (full - length) / 2);
    const options = { width: horizontal ? length : bounds.width, height: horizontal ? bounds.height : length,
      side, floatingProgress: railMorphProgress(), shoulder: m.shoulder, radius: m.railRadius };
    return { closed: offset(railCommands(options)), outline: offset(railCommands({ ...options, open: true })) };
  }

  // Moves a surface and, when its silhouette changed, re-derives the shape: the
  // mask is applied in the same tick as the bounds change so the material is
  // never visible as a rectangle, and the renderer is re-rendered with the path.
  function placeSurface(surface, bounds, fixedHost = false) {
    const win = windows[surface];
    if (!alive(win) || !bounds) return;
    if (parks(surface)) placed[surface] = { ...bounds };
    if (parked[surface]) {
      // The shape follows on unpark, from the bounds kept here.
      win.setBounds(parkedBounds(bounds));
      return;
    }
    const { x, y, width, height } = bounds;
    const previousBounds = win.getBounds();
    const currentDisplay = display();
    const displayKey = `${currentDisplay?.id ?? ''}:${currentDisplay?.scaleFactor ?? ''}`;
    // At fractional scales Chromium can read back a DIP rect one off from the
    // request. Treat the host as placed while it still reads back the same.
    const applied = fixedHost ? fixedHostRequests.get(win) : null;
    const hostInPlace = applied?.displayKey === displayKey && sameRect(applied.request, bounds)
      && sameRect(applied.readback, previousBounds);
    if (!fixedHost && surface === 'bubble') fixedHostRequests.delete(win);
    if (!hostInPlace && !sameRect(previousBounds, bounds)) {
      const request = { x, y, width, height };
      win.setBounds(request);
      if (fixedHost) fixedHostRequests.set(win, { displayKey, request, readback: win.getBounds() });
    }
    const side = layout()?.side || placement().side;
    const pose = bounds.pose ? poseCommands(bounds.pose, bounds) : null;
    const key = pose ? `${displayKey}:pose:${toSvgPath(pose.closed)}` : `${displayKey}:${side}:${surface === 'rail' ? `${railMorphProgress()}${railUnfurl ? `:u${railBodyLength(isHorizontalEdge(side) ? width : height)}` : ''}` : ''}:${width}x${height}:${bounds.tailY ?? bounds.tailX ?? ''}:${bounds.cardY ?? ''}:${bounds.cardHeight ?? ''}:${bounds.contentY ?? ''}:${bounds.contentHeight ?? ''}:${surface === 'peek' ? `${peekMode}${peekMode === 'handle' ? `:${handleSize().width}x${handleSize().length}` : ''}` : ''}`;
    const staged = bounds.staged === true;
    const wasStaged = shapes[surface]?.staged === true;
    const shapeKey = staged ? key + 'moving' : key;
    if (shapes[surface]?.key === shapeKey) {
      // The page kept its shape this frame, so the trailing glass catches up.
      if (staged) backdrops.get(win)?.update(backdropShapes.get(win));
      return;
    }
    const built = pose || commandsFor(surface, bounds, side);
    const closed = Array.isArray(built) ? built : built.closed;
    const outline = Array.isArray(built) ? built : built.outline;
    if (hitPolygons[surface]) hitPolygons[surface] = toPolygons(closed);
    shapes[surface] = { key: shapeKey, width, height, d: toSvgPath(closed), outline: toSvgPath(outline),
      ...(staged ? { staged } : {}),
      ...(surface === 'rail' && railUnfurl ? { body: railBody(isHorizontalEdge(side) ? width : height) } : {}),
      // Where each cell stands on the stage, relative to its window.
      ...(pose ? { cells: bounds.pose.cells.map((cell) => ({ ...cell, x: cell.x - x, y: cell.y - y })) } : {}),
      ...(surface === 'bubble' ? { contentBounds: { y: bounds.cardY, height: bounds.cardHeight },
        contentTarget: { y: bounds.contentY, height: bounds.contentHeight } } : {}) };
    if (surface === 'stage') {
      sendStageFrame({ key, commands: closed, width, height, body: bounds.body, origin: { x, y } }, side);
      return;
    }
    // Chromium presents the sent shape after the native underlay. While
    // moving, give the helper the preceding frame. Flush on entry or rest.
    const previousShape = staged && backdropShapes.get(win);
    backdropShapes.set(win, { key, commands: closed });
    backdrops.get(win)?.update(previousShape || backdropShapes.get(win));
    if (glasses[surface] && (surface !== 'peek' || peekMode === 'refresh') && shapeGlass(surface, closed, width, height)) {
      // Shaped Liquid Glass needs no mask.
    } else if (builtGlass && platform === 'darwin' && nativeMaterial[surface]) {
      let masked = false;
      try {
        masked = applyShapeMask?.(win, closed, width, height, currentDisplay) === true;
      } catch (error) {
        logger(`[edge-dock] ${surface} mask failed: ${error.message}`);
      }
      if (!masked) dropVibrancy(surface);
    } else if (platform === 'win32') {
      let shaped = false;
      try {
        if (win.setShape && !(surface === 'bubble' && bubbleShapeFailed)) {
          // While moving over the rail, let Chromium clip the fill and reading in
          // one frame. The stage itself must never intercept background clicks.
          if (staged) {
            if (!wasStaged) {
              win.setIgnoreMouseEvents(true);
              win.setShape([]);
            }
          } else {
            win.setShape(shapeRectsFromPolygons(toPolygons(closed), width, height));
            if (wasStaged) win.setIgnoreMouseEvents(!visibleTargets.bubble);
          }
          shaped = true;
        }
      } catch (error) {
        logger(`[edge-dock] ${surface} shape failed: ${error.message}`);
      }
      if (surface === 'bubble' && !shaped && !bubbleShapeFailed) {
        bubbleShapeFailed = true;
        if (staged || wasStaged) win.setIgnoreMouseEvents(!visibleTargets.bubble);
        cancelBubbleMotion();
        // Remove any previously accepted region before using a small rectangle.
        try { win.setShape?.([]); } catch {
          // A previously accepted native region may still be attached. A fresh
          // window guarantees a rectangular fallback without that stale region.
          cancelFade(win);
          backdrops.get(win)?.dispose();
          backdrops.delete(win);
          windows.bubble = null;
          ready.bubble = false;
          visibleTargets.bubble = false;
          lastSent.bubble = '';
          shapes.bubble = null;
          win.destroy();
          windows.bubble = createSurface('bubble', builtMaterial);
          loadSurfacePage('bubble');
        }
        paintBubble(layout().bubble);
        return;
      }
      if (surface === 'peek' && shaped !== peekRegionClips) {
        peekRegionClips = shaped;
        syncPeekPointer();
      }
    }
    if (surface === 'rail' && (railMotion || railUnfurl) || surface === 'bubble' && bubbleMotion) {
      // Geometry frames must not rebuild card content or remeasure plugins.
      lastSent[surface] = '';
      send(surface, 'edgeDock:shapeFrame', { shape: shapes[surface], side });
    } else render(surface);
  }

  // Without its mask a material is the whole rectangle of its window.
  function dropVibrancy(surface) {
    nativeMaterial[surface] = false;
    windows[surface].setVibrancy?.(null);
    windows[surface].setHasShadow?.(false);
    logger(`[edge-dock] ${surface} native material mask unavailable; showing the tinted silhouette only`);
  }

  function easeBetween(from, to, t) {
    return from + (to - from) * t * t * (3 - 2 * t);
  }

  function railMotionEase() {
    if (railMotion.startedAt === null) return 0;
    const t = Math.min(1, (Date.now() - railMotion.startedAt) / RAIL_MORPH_MS);
    return 1 - Math.pow(1 - t, 3);
  }

  function railMorphProgress() {
    const target = placement().floatingX === null ? 0 : 1;
    return railMotion ? railMotion.from + (target - railMotion.from) * railMotionEase() : target;
  }

  function cancelRailMotion() {
    clearInterval(railMotionTimer);
    railMotionTimer = null;
    railMotion = null;
  }

  // The silhouette's length while unfurling, in quarter pixels like the handle's
  // growth. The window is already at its full size; only the shape (and with it
  // the native mask) grows, so the cells never reflow mid-motion.
  function railBodyLength(full) {
    if (!railUnfurl) return full;
    const m = metrics();
    const seed = Math.min(full, (m.shoulder + m.railRadius) * 2);
    if (railUnfurl.startedAt === null) return seed;
    const t = Math.min(1, (Date.now() - railUnfurl.startedAt) / RAIL_UNFURL_MS);
    return Math.round((seed + (full - seed) * (1 - Math.pow(1 - t, 3))) * 4) / 4;
  }

  // Where the grown body currently starts and ends along the rail, for the page to
  // fade its cells in at the same edges. Measured inside the shoulders, which hold no cells.
  function railBody(full) {
    const length = railBodyLength(full);
    const inset = Math.min(metrics().shoulder, length / 2);
    const top = (full - length) / 2 + inset;
    return { top, bottom: top + length - inset * 2 };
  }

  function cancelRailUnfurl() {
    clearInterval(railUnfurlTimer);
    railUnfurlTimer = null;
    railUnfurl = null;
    railUnfurlPending = false;
  }

  function startRailUnfurl() {
    cancelRailUnfurl();
    if (prefersReducedMotion()) return;
    if (!ready.rail) {
      railUnfurlPending = true;
      return;
    }
    railUnfurl = { reveal: railReveal, requestedAt: Date.now(), startedAt: null };
    railUnfurlTimer = setInterval(() => {
      const now = Date.now();
      if (railUnfurl.startedAt === null && now - railUnfurl.requestedAt >= RAIL_UNFURL_PAINT_WAIT_MS) railUnfurl.startedAt = now;
      if (railUnfurl.startedAt !== null && now - railUnfurl.startedAt >= RAIL_UNFURL_MS) cancelRailUnfurl();
      positionRail();
    }, FADE_STEP_MS);
    // Shape the nub now, so the render that follows carries it rather than the
    // full silhouette for a frame.
    positionRail();
  }

  // Onto or off the edge the rail already runs along: only its distance from that
  // edge moves, and its silhouette morphs in place.
  // Let go outside the work area, it comes back in on both axes (`freely`).
  function animateRailPlacement(from, bounds, freely = false) {
    cancelRailMotion();
    if (prefersReducedMotion()) return;
    // It waits for the window it moves to be the one on screen.
    railMotion = { from, bounds, freely, startedAt: handoff.shown === 'rail' ? Date.now() : null };
    railMotionTimer = setInterval(() => {
      if (railMotion.startedAt !== null && Date.now() - railMotion.startedAt >= RAIL_MORPH_MS) cancelRailMotion();
      positionRail();
    }, FADE_STEP_MS);
  }

  function cancelRailStage() {
    clearInterval(railStageTimer);
    railStageTimer = null;
    railStage = null;
    railTurn = null;
    railSettle = null;
  }

  function runRailStage() {
    clearInterval(railStageTimer);
    railStageTimer = setInterval(() => {
      if (!railTurn && !railSettle && handoff.shown === 'rail') {
        clearInterval(railStageTimer);
        railStageTimer = null;
        return;
      }
      positionRail();
    }, FADE_STEP_MS);
  }

  // Nothing on the stage starts before it can be seen.
  function stageClock() {
    return handoff.shown === 'stage' ? Date.now() : null;
  }

  function stageElapsed({ startedAt }) {
    return startedAt === null ? 0 : Date.now() - startedAt;
  }

  // The rail as it lies on one edge, or floats, on its way there or not.
  function straightBody(current, rect = movingRail(current)) {
    return straightRail({ rect, side: current.side, floating: railMorphProgress(),
      rail: { scale: dockScale(), metrics: metrics(), layout: current.rail.cells } });
  }

  // The rail as it stands right now, whatever it is in the middle of.
  function paintedRail(current) {
    return railStage ? railStage.painted : { body: straightBody(current) };
  }

  // Sends the rail from where it is painted onto `side`, wherever it is placed on
  // it. A bent one straightens along its own edge first: only a straight rail can
  // leave the border or take the other axis.
  function startRailTurn({ body, bent }, side) {
    let unbend = null;
    if (bent) {
      const edge = CORNERS[bent.corner].find((candidate) => isHorizontalEdge(candidate) === isHorizontalEdge(side));
      unbend = { ...bent, to: landedTurn({ ...bent, side: edge }) };
      body = landedBody({ ...bent, side: edge });
    }
    railTurn = { unbend, from: body, onto: side, startedAt: stageClock(),
      duration: body.horizontal === isHorizontalEdge(side) ? RAIL_MORPH_MS : RAIL_REFLOW_MS };
    runRailStage();
  }

  // The turn in progress as what to paint, or null once it is over.
  function turningRail(current, passage) {
    const { unbend, from, onto, duration } = railTurn;
    let elapsed = stageElapsed(railTurn);
    if (unbend) {
      if (elapsed < RAIL_BEND_MS) return { bent: { ...unbend, turn: easeBetween(unbend.turn, unbend.to, elapsed / RAIL_BEND_MS) } };
      elapsed -= RAIL_BEND_MS;
      // Straight, it is a resting rail again, and goes the rest of the way in its own
      // window: the hand can have taken it anywhere by now.
      if (!passage && from.horizontal === isHorizontalEdge(current.side)) {
        const [width, height] = from.horizontal ? [from.length, from.depth] : [from.depth, from.length];
        animateRailPlacement(0, { x: from.x - width / 2, y: from.y - height / 2, width, height }, true);
        return null;
      }
    }
    const { workArea, edges } = current;
    const rails = railsFor(workArea);
    // Dropped into a corner it lands straight on the edge, then bends round.
    const target = passage ? landedBody({ workArea: edges, rails, ...passage, side: onto }) : straightBody(current, current.rail);
    if (elapsed < duration) return { body: reflowBody(from, target, elapsed / duration), span: [from, target] };
    elapsed -= duration;
    if (!passage || elapsed >= RAIL_BEND_MS) return null;
    const { corner, clockwise } = passage;
    return { bent: { workArea: edges, rails, corner, clockwise, turn: easeBetween(landedTurn({ corner, side: onto, rails }), passage.turn, elapsed / RAIL_BEND_MS) } };
  }

  function movingRail(current) {
    if (!railMotion) return current.rail;
    const moved = (axis) => Math.round(railMotion.bounds[axis] + (current.rail[axis] - railMotion.bounds[axis]) * railMotionEase());
    const { across } = edgeDockFrame(current.side);
    return { ...current.rail, ...(railMotion.freely ? { x: moved('x'), y: moved('y') } : { [across]: moved(across) }) };
  }

  // How the rail stands while it is on no single edge, `painted` being null at rest.
  function stageRail(current) {
    if (railSettle && stageElapsed(railSettle) >= PASSAGE_SETTLE_MS) railSettle = null;
    const held = placement().passage;
    const passage = held && { ...held, clockwise: readsClockwise(placement().side) !== (placement().reversed === true) };
    let painted = railTurn ? turningRail(current, passage) : null;
    if (!painted) railTurn = null;
    if (railReversed && !railTurn && !railSettle && handoff.shown === 'rail') {
      restoreReadingOrder();
      current = layout();
    }
    const { workArea, edges } = current;
    if (!painted && (railSettle || passage)) {
      const { corner, clockwise } = railSettle || passage;
      const turn = railSettle
        ? railSettle.to + (railSettle.from - railSettle.to) * springRemainder(stageElapsed(railSettle), PASSAGE_SPRING) : passage.turn;
      painted = { bent: { workArea: edges, rails: railsFor(workArea), corner, turn, clockwise } };
    }
    railStage = painted && { painted };
    if (!painted) return { current, painted };
    const { bent, span = [] } = painted;
    return { current, painted,
      room: [...(bent ? [cornerStage({ workArea: edges, corner: bent.corner, rails: bent.rails })] : []), ...span.map(bodyPose)] };
  }

  // ---- The stage ---------------------------------------------------------------

  // Whether the rail is anywhere but at rest in its own window.
  function staged() {
    return railStage !== null || stageWanted || handoff.shown === 'stage';
  }

  // Windows fades and scales a window in over its first moments on screen, whatever its
  // opacity, so there the stage is made once the rail is there and stays, transparent,
  // between uses. Elsewhere it is made as a drag starts and goes once the rail has landed.
  const stageStays = platform === 'win32';

  function createStage() {
    stageScale = dockScale();
    windows.stage = createSurface('stage', builtMaterial);
    windows.stage.setIgnoreMouseEvents(true);
    pointerModes.stage = 'ignore';
    stageResting = stageStays;
    setSurfaceHidden('stage', stageResting);
    if (stageStays) showStage(windows.stage);
  }

  function showStage(win) {
    setOpacity(win, 0);
    win.showInactive();
    if (platform === 'win32') {
      win.setSkipTaskbar?.(true);
      win.setAlwaysOnTop(true, 'pop-up-menu');
    }
  }

  function keepStage() {
    if (!stageStays || windows.stage || drag || !ready.rail || railUnfurl !== null || railUnfurlPending || !alive(windows.rail)) return;
    createStage();
  }

  // Asked as a drag starts, so its page is there by the time the rail leaves an edge.
  function prepareStage() {
    if (!alive(windows.rail)) return;
    if (!alive(windows.stage)) createStage();
    loadSurfacePage('stage');
    if (!stageResting) return;
    stageResting = false;
    setSurfaceHidden('stage', false);
    render('stage');
  }

  // Its page is there. The window stays up from here on, transparent until it is used.
  // Both the page's own report and the end of its load say so, in either order.
  function openStage(win) {
    if (windows.stage !== win) return;
    if (!win.isVisible()) showStage(win);
    if (running) positionRail();
  }

  // Puts the rail on the stage as `painted`. One in sight is not moved for it: false when it does
  // not reach that far.
  function placeStage(edges, { body, bent }, room = []) {
    const pose = bent ? cornerPose(bent) : bodyPose(body);
    const needed = stageBounds(edges, pose);
    const fresh = !containsRect(stageBox, needed);
    if (fresh) {
      if (handoff.shown === 'stage') return false;
      const { x, y, width, height } = stageBounds(edges, needed, ...room);
      stageBox = stageBounds(edges, { x: x - STAGE_SLACK, y: y - STAGE_SLACK, width: width + STAGE_SLACK * 2, height: height + STAGE_SLACK * 2 });
      stageScale = dockScale();
      syncPageZoom();
    }
    placeSurface('stage', { ...stageBox, pose, body });
    // A frame carries no zoom, so a new size goes with the whole reading.
    if (fresh) render('stage');
    return true;
  }

  // The rail's place on screen this frame: on the stage as `painted`, or at rest.
  function showRail(current, painted, room) {
    const resting = movingRail(current);
    let onStage = railVisible && !stageFailed ? painted : null;
    // Swapping edges in place turns the window over, which is not done in sight either:
    // the stage covers for it, or there is nothing to see until it has painted.
    if (!onStage && railVisible && handoff.shown === 'rail' && turnsOver(resting)) {
      if (ready.stage && !stageFailed) onStage = { body: straightBody(current) };
      else {
        handoff.conceal();
        cancelFade(windows.rail);
        setOpacity(windows.rail, 0);
      }
    }
    if (onStage) {
      prepareStage();
      const waiting = handoff.shown !== 'stage';
      if (waiting) stageWantedAt ??= Date.now();
      if (waiting && stageOverdue()) {
        failStage();
        return;
      }
      stageWanted = true;
      if (!ready.stage || materialPending.has(windows.stage)) return;
      if (placeStage(current.edges, onStage, room)) {
        handoff.to('stage', `${stageBox.x},${stageBox.y},${stageBox.width}x${stageBox.height}`);
        // Out of sight, the rail's own window turns over at once, so that it has long
        // settled at its new size when it is shown again.
        if (platform === 'win32' && handoff.shown === 'stage' && placedRail?.side !== current.side) {
          placeRail(current, resting);
          primeSurface('rail');
        }
        return;
      }
    }
    // Coming back, its own window is placed and painted under the stage, which goes on
    // showing it for as far as it reaches.
    stageWanted = false;
    stageWantedAt = null;
    syncPageZoom();
    placeRail(current, resting);
    if (handoff.shown === 'stage') {
      render('rail');
      if (ready.stage && !onStage) placeStage(current.edges, { body: straightBody(current) });
    }
    handoff.to('rail', `${resting.width}x${resting.height}`);
  }

  // Its glass is not shown before the window is: it would blur the rail that still is.
  function primeSurface(surface) {
    if (platform === 'win32') windows[surface].setOpacity(PRIMED_OPACITY);
  }

  function placeRail(current, bounds) {
    placedRail = { side: current.side, cells: current.rail.cells };
    placeSurface('rail', bounds);
  }

  function stageOverdue() {
    return stageWantedAt !== null && Date.now() - stageWantedAt >= STAGE_WAIT_MS;
  }

  function turnsOver({ width, height }) {
    const bounds = windows.rail.getBounds();
    return ready.rail && windows.rail.getOpacity() > 0 && bounds.width > bounds.height !== width > height;
  }

  function requestRailPaint(surface, token) {
    if (!ready[surface]) return false;
    const { width, height } = windows[surface].getBounds();
    const scale = surfaceScale(surface);
    // The one taking over is above. On Windows the other's glass goes a moment after the
    // rest of it, and from above it would blur what has just been shown.
    if (surface === 'stage' || platform === 'win32') windows[surface].moveTop?.();
    primeSurface(surface);
    send(surface, 'edgeDock:paintRequest', { token, width: width / scale, height: height / scale });
    return true;
  }

  // Both have it painted: the one taking over shows before the other goes, in one step.
  function swapRailWindow(surface) {
    const now = Date.now();
    if (surface === 'stage') {
      cancelFade(windows.rail);
      setOpacity(windows.stage, 1);
      setOpacity(windows.rail, 0);
      stageWantedAt = null;
      if (railTurn) railTurn.startedAt ??= now;
      if (railSettle) railSettle.startedAt ??= now;
    } else {
      if (visibleTargets.rail) setOpacity(windows.rail, 1);
      if (alive(windows.stage)) setOpacity(windows.stage, 0);
      stageLingersUntil = now + STAGE_LINGER_MS;
      stageBox = null;
      stageFrames = [];
      if (railMotion) railMotion.startedAt ??= now;
    }
    positionRail();
    if (surface === 'rail') render('rail');
    onWebSurfaceChanged();
    tidyStage();
  }

  // The rail goes without the stage, from wherever that was.
  function dropStage(duration = 0) {
    const covering = handoff.shown === 'stage';
    stageWanted = false;
    stageWantedAt = null;
    handoff.reset();
    if (railMotion) railMotion.startedAt ??= Date.now();
    // Placed under the stage, but not to be shown for it.
    if (covering && alive(windows.rail)) setOpacity(windows.rail, 0);
    if (!alive(windows.stage)) return;
    cancelFade(windows.stage);
    stageFading = covering && duration > 0;
    if (stageFading) {
      cardVisibility.setVisible(windows.stage, false, duration, { afterFade: () => {
        stageFading = false;
        stageBox = null;
        tidyStage();
      } });
    } else {
      setOpacity(windows.stage, 0);
      stageBox = null;
    }
    stageFrames = [];
    syncRailPointer();
    tidyStage();
  }

  // Without a stage the rail is shown at rest, on the edge it is going to.
  function failStage() {
    stageFailed = true;
    cancelRailStage();
    dropStage();
    if (visibleTargets.rail && alive(windows.rail)) setOpacity(windows.rail, 1);
    positionRail();
    render('rail');
  }

  // Its window went away by itself.
  function forgetStage() {
    const covering = handoff.shown === 'stage';
    clearStage();
    if (running && (covering || drag)) failStage();
  }

  // Nothing of it stays behind once the rail is let go and back in its own window.
  function tidyStage() {
    if (!windows.stage || stageResting || drag || stageFading || staged() || handoff.pending || Date.now() < Math.max(stagePressedUntil, stageLingersUntil)) return;
    // One that failed is made anew for the next drag.
    if (stageStays && !stageFailed) restStage();
    else disposeStage();
  }

  function restStage() {
    resetStage();
    setOpacity(windows.stage, 0);
    stageResting = true;
    setSurfaceHidden('stage', true);
    windows.stage.setIgnoreMouseEvents(true);
    pointerModes.stage = 'ignore';
    // It keeps no canvas the size of a corner while nobody looks at it.
    const { x, y } = windows.stage.getBounds();
    windows.stage.setBounds({ x, y, width: metrics().railWidth, height: metrics().railWidth });
  }

  function resetStage() {
    shapes.stage = null;
    lastSent.stage = '';
    hitPolygons.stage = [];
    stageBox = null;
    stageFading = false;
    stageFrames = [];
    stagePressedUntil = 0;
    stageLingersUntil = 0;
  }

  function clearStage() {
    resetStage();
    windows.stage = null;
    ready.stage = false;
    nativeMaterial.stage = false;
    pointerModes.stage = null;
    stageResting = false;
  }

  function disposeStage() {
    const win = windows.stage;
    if (!win) return;
    cancelFade(win);
    backdrops.get(win)?.dispose();
    backdrops.delete(win);
    disposeGlass('stage');
    clearStage();
    if (alive(win)) win.destroy();
  }

  // What the page paints reaches the screen a frame or so after the native outline, and
  // a cell would show outside a silhouette that has already drawn in. The page reports
  // each frame as it paints it, and until that is on screen the outline of a straight
  // rail goes round the frame before it too. A bent one takes the newest.
  function sendStageFrame(frame, side) {
    const sent = { ...frame, id: ++stageFrameCount, at: Date.now() };
    lastSent.stage = '';
    send('stage', 'edgeDock:shapeFrame', { shape: shapes.stage, side, frame: sent.id });
    if (handoff.shown === 'stage') {
      stageFrames.push(sent);
      flushStageFrames(sent.at);
    } else {
      stageFrames = [sent];
      shapeStage(sent);
    }
  }

  function flushStageFrames(now) {
    if (stageFrames.length > 1 && now - stageFrames[1].at >= STAGE_FRAME_STALE_MS) paintedStageFrame(stageFrames.at(-1).id, stageFrames.at(-1).id);
  }

  // `onScreen` was painted before this one, `painting` is being painted now.
  function paintedStageFrame(onScreen, painting) {
    const oldest = stageFrames.findLastIndex((frame) => frame.id <= onScreen);
    if (oldest > 0) stageFrames = stageFrames.slice(oldest);
    // On Windows a page's picture takes longer still, and its glass would run ahead of it.
    const shown = stageFrames.filter((frame) => frame.id <= (platform === 'win32' ? onScreen : painting));
    const last = shown.at(-1);
    if (!last) return;
    if (shown.length === 1 || shown.some(({ body }) => !body)) shapeStage(last);
    else {
      shapeStage({ ...last, key: shown.map(({ key }) => key).join(),
        commands: poseCommands(bodyPose(bodyAround(shown.map(({ body }) => body))), last.origin).closed });
    }
  }

  function shapeStage({ key, commands, width, height }) {
    const win = windows.stage;
    if (!alive(win) || backdropShapes.get(win)?.key === key) return;
    backdropShapes.set(win, { key, commands });
    backdrops.get(win)?.update(backdropShapes.get(win));
    if (platform !== 'darwin' || !nativeMaterial.stage) return;
    const hadGlass = glasses.stage !== null;
    if (hadGlass && shapeGlass('stage', commands, width, height)) return;
    let masked = false;
    try {
      const current = display();
      masked = applyShapeMask?.(win, commands, width, height, width * height > FINE_MASK_AREA ? { ...current, scaleFactor: 1 } : current) === true;
    } catch (error) {
      logger(`[edge-dock] stage mask failed: ${error.message}`);
    }
    if (!masked) dropVibrancy('stage');
    // A frame does not say what is behind the page, which draws what is missing itself.
    if (hadGlass || !masked) render('stage');
  }

  // Cells carried round into the opposite order glide back to the reading order
  // once the rail is let go, so what was held never moved while it was held.
  function restoreReadingOrder() {
    if (!railReversed || handoff.shown !== 'rail') return;
    railReversed = false;
    railReorder += 1;
  }

  // A new edge from Settings or the tray has no drag to follow there: the rail
  // folds into the edge it is on, then comes out of the other.
  function switchEdge(from) {
    placementOverride = from;
    hideBubble();
    dropStage(FADE_OUT_MS);
    if (railVisible) setVisible('rail', false, FADE_OUT_MS);
    if (peeking) setPeekVisible(false, FADE_OUT_MS);
    refreshVisible = false;
    showPeekWindow(false, FADE_OUT_MS);
    clearTimeout(edgeSwitchTimer);
    edgeSwitchTimer = setTimeout(finishEdgeSwitch, FADE_OUT_MS + FADE_STEP_MS);
  }

  function finishEdgeSwitch() {
    if (edgeSwitchTimer === null) return;
    clearTimeout(edgeSwitchTimer);
    edgeSwitchTimer = null;
    placementOverride = null;
    cancelRailUnfurl();
    syncAlwaysVisible();
    const returning = railVisible;
    railVisible = false;
    if (returning) revealRail();
    else {
      positionRail();
      showPeek();
    }
  }

  // Whether the saved edge is another than the one the rail was last put on.
  function edgeChanged() {
    if (!restPlacement || drag || edgeSwitchTimer !== null || !alive(windows.rail)) return false;
    const next = placement();
    return next.displayId === restPlacement.displayId
      && (next.side !== restPlacement.side || (next.floatingX === null) !== (restPlacement.floatingX === null));
  }

  function buildWindows() {
    const ownStyle = platform === 'win32' ? normalizeWindowsDockBackdropMode(settings().edgeDockWindowsBackdrop)
      : platform === 'darwin' ? normalizeEdgeDockBackdropMode(settings().edgeDockMacBackdrop) : 'inherit';
    // An explicit dock style overrides System Glass either way; inherit follows it.
    const glass = ownStyle === 'inherit' ? Boolean(nativeGlass()) : ownStyle !== 'transparent';
    const materialKey = !glass ? 'none'
      : platform === 'win32' ? (windowsBackdrop ? 'win-host' : 'none')
        : platform === 'darwin' ? (liquidGlass() && createGlass ? 'mac-glass' : 'mac') : 'none';
    const windowsAlive = SURFACES.every((surface) => alive(windows[surface]));
    if (builtMaterial === materialKey && windowsAlive) return;
    if (platform === 'win32' && windowsAlive) {
      builtMaterial = materialKey;
      builtGlass = materialKey !== 'none';
      if (windows.stage && !stageResting) {
        failStage();
        disposeStage();
      }
      for (const surface of ALL_SURFACES) {
        const win = windows[surface];
        if (!alive(win)) continue;
        if (materialKey === 'win-host') attachWindowsBackdrop(surface, win);
        else {
          backdrops.get(win)?.dispose();
          backdrops.delete(win);
          materialPending.delete(win);
          nativeMaterial[surface] = false;
        }
      }
      return;
    }
    destroyWindows();
    builtMaterial = materialKey;
    builtGlass = materialKey !== 'none';
    for (const surface of SURFACES) windows[surface] = createSurface(surface, materialKey);
    loadSurfacePage('rail');
    setVisible('bubble', false, 0);
    intent.retract();
    // An always-visible dock stays revealed across a rebuild; the new rail
    // window picks this up when its page finishes loading. Before the first
    // cell list the reveal stays held, as revealRail holds it.
    const revealed = intent.snapshot().revealed;
    railVisible = revealed && cellsReceived;
    if (revealed && !cellsReceived) heldReveal = { withHaptic: false };
    showPeek();
  }

  function showPeek() {
    const current = layout();
    const peek = windows.peek;
    if (!current || !alive(peek)) return;
    if (railVisible) {
      syncRefresh(current);
      return;
    }
    setPeekMode('handle');
    placeSurface('peek', current.peek);
    // An always-visible rail has nothing to hide behind a handle, and a revealed
    // rail is what the handle was hiding behind: a settings push that landed while
    // the rail was open put the handle back on top of the cells.
    setPeekVisible(!alwaysVisible() && !railVisible, FADE_IN_MS);
  }

  // Swap the hidden peek's role in place. Keep the native glass view retained
  // across hovers, so changing role does not create another renderer or glass.
  function setPeekMode(mode) {
    if (peekMode === mode) return;
    setVisible('peek', false, 0);
    peekMode = mode;
    // Wait for the reused renderer's new frame before revealing a different
    // size and role. Native opacity alone could expose its old handle frame.
    peekPaintPending = true;
    peekTargetVisible = false;
    peeking = false;
    peekNear = false;
    pointerOnHandle = false;
    stopHandleGrowth();
    handleGrowth = 0;
    refreshVisible = false;
    const win = windows.peek;
    if (builtMaterial === 'mac-glass' && alive(win)) {
      if (mode === 'refresh') {
        win.setVibrancy?.(null);
        nativeMaterial.peek = true;
        try {
          if (!glasses.peek) glasses.peek = createGlass(win);
          glasses.peek.update({ dark: liquidGlass()?.dark !== false, style: liquidGlass()?.style, tintOpacity: liquidGlass()?.tintOpacity, tintBackground: liquidGlass()?.tintBackground, visible: glassVisible('peek') });
        } catch (error) {
          logger(`[edge-dock] refresh Liquid Glass unavailable: ${error.message}`);
          disposeGlass('peek');
          win.setVibrancy?.('hud');
        }
      } else {
        try { glasses.peek?.update({ dark: liquidGlass()?.dark !== false, style: liquidGlass()?.style, tintOpacity: liquidGlass()?.tintOpacity, tintBackground: liquidGlass()?.tintBackground, visible: false }); }
        catch { disposeGlass('peek'); }
        win.setVibrancy?.('hud');
        nativeMaterial.peek = true;
      }
    }
  }

  function refreshKeepsButtonVisible() {
    return (Boolean(refreshInFlight) && windows.peek === refreshInFlightWindow)
      || (Date.now() < refreshFeedbackUntil && windows.peek === refreshFeedbackWindow);
  }

  function syncRefresh(current = layout()) {
    if (!current || !alive(windows.peek)) return;
    const visible = settings().edgeDockRefreshEnabled === true
      && railVisible && !drag && !railMotion && !staged() && !railUnfurl && canRefreshLimits() === true
      && (!alwaysVisible() || refreshHovered || refreshKeepsButtonVisible());
    if (!visible) {
      const moving = railMotion || staged();
      // Asked on every frame of a move, and once is enough to have it out of the way.
      if (!windows.peek.isVisible() || refreshVisible || (moving && (peekTargetVisible || windows.peek.getOpacity() > 0))) {
        // Finish any old fade before the rail moves away from the button.
        showPeekWindow(false, moving ? 0 : alwaysVisible() ? REFRESH_FADE_OUT_MS : FADE_OUT_MS);
      }
      refreshVisible = false;
      if (settings().edgeDockRefreshEnabled !== true) {
        refreshFeedbackUntil = 0;
        refreshFeedbackWindow = null;
      }
      if (hapticTarget === refreshHapticTarget) hapticTarget = null;
      return;
    }
    setPeekMode('refresh');
    placeSurface('peek', current.refresh);
    render('peek');
    if (!refreshVisible) showPeekWindow(true, FADE_IN_MS);
    refreshVisible = true;
  }

  function positionRail(current = layout()) {
    if (!current || !alive(windows.rail)) return null;
    if (!railVisible) cancelRailStage();
    const stage = stageRail(current);
    current = stage.current;
    if (!drag && edgeSwitchTimer === null) restPlacement = placement();
    showRail(current, stage.painted, stage.room);
    syncRailPointer();
    if (peekMode === 'handle' && !railVisible) placeSurface('peek', current.peek);
    if (railVisible) syncRefresh(current);
    if (bubbleCell !== null) placeBubble();
    return current.displayId;
  }

  function revealRail(withHaptic = false) {
    const rail = windows.rail;
    if (!alive(rail)) return;
    if (!cellsReceived) {
      heldReveal = { withHaptic };
      return;
    }
    heldReveal = null;
    // The flag flips before the render so this payload is the one that carries
    // the entrance; `entering` keeps the fade itself to the reveal.
    const entering = !railVisible;
    railVisible = true;
    // Counted rather than reported as state, because the state has two edges and only
    // one of them renders: `retractRail` fades the window out without re-rendering the
    // page, so a page told the state alone still believes the rail is up and reads the
    // next reveal as no change at all - which is what left the entrance playing once
    // per page load. The count only moves on a real transition, so a hover that
    // re-reveals an already-visible rail does not replay the slide.
    if (entering) {
      dropStage();
      railReveal += 1;
      hapticTarget = null;
      // A reveal the pointer asked for answers at once; only a rail that
      // appears by itself takes the time to unfurl.
      if (alwaysVisible()) startRailUnfurl();
    }
    render('rail');
    positionRail();
    if (entering) {
      // The unfurl is the entrance: a nub fading in alongside it would spend the
      // first, smallest frames all but invisible. One waiting on the page shows
      // when the page loads (did-finish-load), already on its nub.
      if (!railUnfurlPending) setVisible('rail', true, railUnfurl ? 0 : FADE_IN_MS);
      if (withHaptic) hapticTick('generic');
    }
    if (peekMode === 'handle') setPeekVisible(false, 0);
    syncRefresh();
  }

  function retractRail() {
    const rail = windows.rail;
    heldReveal = null;
    cancelRailUnfurl();
    hideBubble();
    if (!alive(rail) || !railVisible) {
      showPeek();
      return;
    }
    railVisible = false;
    hapticTarget = null;
    // On its way to an edge it fades where it is. The next reveal finds it at rest.
    if (!drag) cancelRailStage();
    dropStage(FADE_OUT_MS);
    setVisible('rail', false, FADE_OUT_MS);
    showPeek();
  }

  function showBubble(cellIndex) {
    if (bubbleCell !== cellIndex) spendTooltip.close();
    if (!bubbleVisible) {
      bubbleReveal += 1;
      // A reveal starts transparent: placing it under a dismissal still fading
      // out would move the previous reading to the new position.
      if (alive(windows.bubble) && windows.bubble.getOpacity() > 0) setVisible('bubble', false, 0);
    }
    bubbleCell = cellIndex;
    loadSurfacePage('bubble');
    // Reopening the card that was last shown produces the same payload as the
    // one already sent, which the render de-duplication would swallow, and then
    // nothing would ever report a size to reveal it. Send it again, and place it
    // straight away when the window is already sized for this card.
    const cellId = cells[cellIndex]?.id;
    if (cellId && bubblePlaced?.cellId === cellId && bubblePlaced.historyAnchor === undefined) {
      bubbleHeight = bubblePlaced.height;
      placeBubble();
    }
    lastSent.bubble = '';
    render('bubble');
    render('rail');
    // Positioned once the renderer reports its content height and revealed once
    // that reading has painted, so the card never appears stale or empty.
  }

  function invalidateBubblePlacement() {
    cancelBubbleMotion();
    bubbleFrame = null;
    bubblePlaced = null;
    bubbleHeight = 0;
    lastSent.bubble = '';
    if (!bubbleVisible) return;
    bubbleVisible = false;
    setVisible('bubble', false, 0);
  }

  function hideBubble() {
    spendTooltip.close();
    cancelBubbleMotion();
    const bubble = windows.bubble;
    const hadCell = bubbleCell !== null;
    bubbleCell = null;
    if (bubblePlaced?.historyAnchor !== undefined) bubblePlaced = null;
    if (hadCell) render('rail');
    if (!alive(bubble) || !bubbleVisible) return;
    bubbleVisible = false;
    setVisible('bubble', false, FADE_OUT_MS);
  }

  const cardFrameDriver = createCardMotionDriver({ platform, advance: advanceBubbleMotion,
    notify: payload => send('bubble', 'edgeDock:cardMotion', payload) });
  function cancelBubbleMotion(options) {
    cardFrameDriver.cancel(options);
    bubbleMotion = null;
  }

  function paintBubble(frame, target = frame, moving = false) {
    // Resizing the transparent HWND can stall Chromium and expose unpainted rows.
    // Keep its canvas stable, including across rapid reversals. If shaping failed
    // the rectangular fallback must still fit the card.
    const host = platform === 'win32' && !bubbleShapeFailed ? display()?.workArea : null;
    if (host) {
      const height = Math.min(frame.height, host.height);
      const y = Math.max(host.y, Math.min(frame.y, host.y + host.height - height));
      if (y !== frame.y || height !== frame.height) {
        frame = { ...frame, y, height, ...(frame.tailX === undefined && { tailY: frame.tailY + frame.y - y }) };
      }
    }
    bubbleFrame = frame;
    const bounds = { ...cardCanvasBounds(frame, target),
      ...(frame.tailX === undefined ? { tailY: frame.tailY } : { tailX: frame.tailX }) };
    if (host) Object.assign(bounds, { y: host.y, height: host.height, cardY: frame.y - host.y, contentY: target.y - host.y });
    // On entry return input to the exact native region, even mid-spring.
    if (host && moving && !rectContains(frame, screen.getCursorScreenPoint())) bounds.staged = true;
    placeSurface('bubble', bounds, Boolean(host));
    syncBubblePointer();
  }

  function advanceBubbleMotion(motion) {
    if (bubbleMotion !== motion) return;
    const elapsed = Date.now() - motion.startedAt;
    const done = elapsed >= motion.duration || prefersReducedMotion();
    // The silhouette and its shared content layer follow one spring.
    // Rapid retargets preserve the outline's velocity.
    advanceCardFrame(motion, elapsed, motion.spring, done);
    // Above a bottom rail the card grows from its tail. Rounding its top and its
    // height apart would shake that edge by a pixel.
    if (motion.floor !== undefined) motion.frame.y = motion.floor - motion.frame.height;
    paintBubble(motion.frame, motion.to, !done);
    if (done) cancelBubbleMotion();
  }

  function placeBubble({ animate = false } = {}) {
    const bubble = windows.bubble;
    const current = layout();
    if (!alive(bubble) || !current?.bubble || bubbleHeight <= 0 || !railVisible) return;
    const target = current.bubble;
    const keys = ['x', 'y', 'width', 'height', target.tailX === undefined ? 'tailY' : 'tailX'];
    if (bubbleMotion && keys.every(key => bubbleMotion.to[key] === target[key])) return;
    // Retarget from the painted frame, never from the previous destination.
    // Card switches and history transitions animate. Live size updates stay direct at rest.
    const from = bubbleFrame || target;
    const moving = bubbleVisible && (animate || bubbleMotion) && !prefersReducedMotion() && !bubbleShapeFailed
      && keys.some(key => from[key] !== target[key]);
    const velocity = bubbleMotion?.velocity || {};
    // A retarget keeps the renderer clock so it does not extend the fallback's
    // stale-frame grace period beyond the last frame that actually arrived.
    cancelBubbleMotion({ preserveFrameClock: bubbleMotion !== null });
    if (moving) {
      const motion = { keys, from, to: target, frame: from, initialVelocity: velocity, velocity: {},
        startedAt: Date.now(), workArea: current.workArea,
        ...(isHorizontalEdge(current.side) ? { spring: CARD_GLIDE_SPRING, duration: CARD_GLIDE_MS } : { spring: cardSpring, duration: CARD_MOVE_MS }) };
      const floor = target.y + target.height;
      if (current.side === 'bottom' && from.y + from.height === floor) motion.floor = floor;
      bubbleMotion = motion;
      cardFrameDriver.start(motion);
    } else {
      paintBubble(target);
    }
    // An opening card stays transparent until the page reports this reveal
    // painted (edgeDock:bubblePainted). Fading in on the size report would
    // present the window's previous frame, then an empty card, before the reading.
  }

  function applyEffects(effects, options = {}) {
    for (const effect of effects || []) {
      if (effect.type === 'reveal') revealRail(options.hapticReveal === true);
      else if (effect.type === 'retract') retractRail();
      else if (effect.type === 'bubble') {
        if (effect.cell === null) hideBubble();
        else showBubble(effect.cell);
      }
    }
  }

  function schedulePoll() {
    if (!running) return;
    clearTimeout(pollTimer);
    const snapshot = intent.snapshot();
    // The approach zone is on the way to the handle, and only the poll lets the
    // handle take the pointer, so it runs at the active rate from there on.
    const delay = edgeDockPollDelay({ drag, revealed: snapshot.revealed, near: peekNear });
    pollTimer = setTimeout(poll, delay);
  }

  function poll() {
    pollTimer = null;
    if (!running) return;
    try {
      const point = screen.getCursorScreenPoint();
      // Whatever asked for the stage may have nothing running to ask again.
      if (stageOverdue()) failStage();
      const current = layout();
      syncRailPointer();
      syncBubblePointer();
      flushStageFrames(Date.now());
      tidyStage();
      keepStage();
      if (drag) {
        spendTooltip.close();
        tickDrag(point, current);
      } else if (staged() || edgeSwitchTimer !== null) {
        // Still on its way to an edge: nothing under the pointer is where it will be.
      } else if (!fixedDisplay && current && current.displayId !== handledDisplayId) {
        // Recover when the saved display becomes available between display notifications.
        onDisplayChange(null);
      } else if (current) {
        if (refreshFullScreen(Date.now())) {
          syncAlwaysVisible();
          showPeek();
          render('rail');
        }
        const { revealed, always, pinned } = intent.snapshot();
        const trigger = revealed && (!fixedDisplay || rectContains(fixedDisplay.bounds, point))
          ? current.overshoot : current.trigger;
        const bubbleRect = bubbleVisible ? bubbleFrame : null;
        const inSpendTooltip = spendTooltip.track(point);
        const inRefresh = refreshVisible && rectContains(current.refresh, point);
        const inRefreshCorridor = refreshVisible && rectContains(edgeDockRefreshCorridor(current.rail, current.refresh), point);
        // On a full-height rail the button can share the bottom card's bounds.
        // Give the action precedence and clear intent too, so returning to the
        // same cell can open its card again after the normal hover delay.
        if (inRefresh) {
          intent.focusCell(null);
          hideBubble();
        }
        const input = {
          // A fixed rail stays open on its own. Its card can dismiss even
          // when the pointer leaves through the system-reserved edge strip.
          inTrigger: !always && !pinned
            && (revealed || settings().edgeDockTriggerRange !== 'handle')
            && rectContains(trigger, point),
          inPeek: !revealed && rectContains(current.restingHandle, point),
          // Only with the button known to be up: a held one is a scrollbar or a
          // selection being dragged past the handle, not a reach for it, and an
          // unreadable state is treated as held.
          inWake: !revealed && rectContains(current.wake, point) && primaryButtonDown() === false,
          inRail: revealed && (rectContains(current.rail, point) || inRefresh || inRefreshCorridor),
          inBubble: inSpendTooltip || Boolean(bubbleRect && rectContains(bubbleRect, point)),
          inCorridor: Boolean(bubbleRect && rectContains(edgeDockCorridorBounds(current.rail, bubbleRect, undefined, current.side), point)),
          cellIndex: revealed ? edgeDockCellAt(point, current.rail, cells.length, metrics()) : null
        };
        const enteredRail = input.inRail && !pointerOnRail;
        pointerOnRail = input.inRail;
        // Use the existing hover delay to prepare the card. A direct click
        // can also reach showBubble before the first poll.
        if (enteredRail) loadSurfacePage('bubble');
        // The refresh action shares the readouts' enter-once hover feedback.
        const hoveredTarget = inRefresh
          ? (!peekPaintPending && settings().edgeDockRefreshEnabled === true && canRefreshLimits() === true
            ? refreshHapticTarget : null)
          : (Number.isInteger(input.cellIndex) ? cells[input.cellIndex]?.id || null : null);
        if (hoveredTarget !== hapticTarget) {
          if (hoveredTarget) hapticTick('alignment', 'now');
          hapticTarget = hoveredTarget;
        }
        trackHandlePointer(point, current);
        applyEffects(intent.tick(input, Date.now()), { hapticReveal: !alwaysVisible() });
        refreshHovered = input.inRail || input.inBubble || input.inCorridor;
        syncRefresh(current);
        // An always-visible rail has no reveal transition of its own. Recover
        // on entry (including a return from its card), never on every poll.
        if (platform === 'win32' && revealed && enteredRail) restoreWindowsTopmost(true);
      }
    } catch (error) {
      logger(`[edge-dock] poll failed: ${error.message}`);
    }
    schedulePoll();
  }

  function tickDrag(point, current) {
    const now = Date.now();
    if (drag.releaseDeadline !== undefined) {
      if (now >= drag.releaseDeadline) handleDragEnd();
      return;
    }
    // A moving window can lose renderer pointerup/capture. Both paint frames
    // and the fallback poll use the OS button state to finish the gesture.
    const buttonDown = primaryButtonDown();
    if (drag.captureLost && buttonDown === null) {
      handleDragEnd({ cancelled: true });
    } else if (buttonDown === false && platform === 'darwin') {
      // Freeze live cursor tracking, but let an in-flight pointerup supply the drop.
      if (now - drag.startedAt > 80) drag.releaseDeadline = now + MAC_DRAG_RELEASE_GRACE_MS;
    } else if (buttonDown === false && now - drag.startedAt > 80) {
      handleDragEnd({ point });
    } else if (current) {
      followDrag(point, current);
    }
  }

  function followDrag(point, current) {
    let targetDisplay = fixedDisplay;
    if (!targetDisplay) {
      try { targetDisplay = screen.getDisplayNearestPoint?.(point) || display(); } catch (_) { targetDisplay = display(); }
    }
    // Sized for the display the rail is landing on, which can fit a different
    // size than the one it is leaving; the grab point is kept as a place among the
    // cells so it stays under the pointer at either size and on either axis.
    const workArea = targetDisplay?.workArea || current.workArea;
    const rails = railsFor(workArea);
    const previous = placement();
    const next = edgeDockDragPlacement({
      workArea,
      edges: targetDisplay ? edgeDockEdges(targetDisplay, platform) : current.edges,
      pointer: point,
      rails,
      kinds: cellKinds(),
      wraps: !prefersReducedMotion() && !stageFailed,
      from: { side: previous.side, floating: previous.floatingX !== null, reversed: previous.reversed, entry: previous.passage?.entry },
      grab: { ...drag.grab, across: drag.grab.across * rails[drag.grab.horizontal ? 'horizontal' : 'vertical'].scale }
    });
    next.displayId = normalizeEdgeDockDisplayId(targetDisplay?.id);
    const from = railMorphProgress();
    const moved = next.displayId !== previous.displayId;
    const turned = isHorizontalEdge(next.side) !== isHorizontalEdge(previous.side);
    const changedMode = (next.floatingX === null) !== (previous.floatingX === null);
    const changedSide = next.side !== previous.side || moved || changedMode;
    // Along the border one placement runs into the next. Anything else that ends
    // in another kind of body is blended into it from what is on screen.
    const along = !changedMode && !moved && (next.passage && previous.passage ? next.passage.corner === previous.passage.corner
      : Boolean(next.passage || previous.passage));
    // Onto another display it goes in its own window, and round a corner from there.
    const reshaped = !moved && (turned || Boolean(next.passage || previous.passage));
    // Still on its way somewhere the rail is no longer going.
    const diverted = Boolean(railTurn) && !moved && (changedMode || (next.passage
      ? !CORNERS[next.passage.corner].includes(railTurn.onto) : isHorizontalEdge(next.side) !== isHorizontalEdge(railTurn.onto)));
    if (moved) cancelRailStage();
    if ((reshaped && !along || diverted) && !prefersReducedMotion() && !stageFailed) {
      const painted = paintedRail(current);
      cancelRailMotion();
      startRailTurn(painted, next.side);
      placementOverride = next;
    } else {
      const bounds = changedMode && !turned && !next.passage && !previous.passage ? movingRail(current) : null;
      placementOverride = next;
      if (bounds) animateRailPlacement(from, bounds);
    }
    // The moment the rail belongs to the next edge.
    if (next.passage && previous.passage && next.side !== previous.side) hapticTick('levelChange', 'now');
    positionRail();
    syncGhost();
    if (changedSide) render('rail');
  }

  // A floating rail held near an edge across its axis stays as it is; the place it
  // would take there shows on the edge instead.
  function syncGhost() {
    const { floatingX, ghost: target } = placement();
    if (floatingX === null || !target) {
      ghost.hide();
      if (floatingX !== null) ghost.prepare(ghostMaterial());
      return;
    }
    const current = display();
    if (!current) return;
    const { side, offset } = target;
    const { metrics: m } = railSize(side, current.workArea);
    const bounds = edgeDockRailBounds({ workArea: edgeDockEdges(current, platform), fit: current.workArea, side, offset, cellKinds: cellKinds(), metrics: m });
    const { x, y, width, height } = bounds;
    const shape = { width, height, side, shoulder: m.shoulder, radius: m.railRadius };
    ghost.show({ side, bounds: { x, y, width, height }, closed: railCommands(shape), outline: railCommands({ ...shape, open: true }),
      themeColors: resolvedThemeColors(), material: ghostMaterial(), display: current });
  }

  function ghostMaterial() {
    if (platform !== 'darwin' || !nativeMaterial.rail) return 'none';
    return glasses.rail ? 'glass' : 'vibrancy';
  }

  function handleDragStart(surface, grabOffsetY, grabOffsetX, gestureId) {
    if (!railVisible) return;
    // Caught before it landed: it is at rest from here, held where the pointer is.
    const landing = staged() || surface === 'stage';
    finishEdgeSwitch();
    cancelRailStage();
    stageFailed = false;
    restoreReadingOrder();
    const current = layout();
    if (!current) return;
    if (landing) {
      const point = screen.getCursorScreenPoint();
      const scale = dockScale();
      grabOffsetX = Math.min(current.rail.width, Math.max(0, point.x - current.rail.x)) / scale;
      grabOffsetY = Math.min(current.rail.height, Math.max(0, point.y - current.rail.y)) / scale;
    }
    const horizontal = isHorizontalEdge(current.side);
    const x = Number.isFinite(grabOffsetX) ? Math.max(0, grabOffsetX) : (horizontal ? 0 : EDGE_DOCK_METRICS.railWidth / 2);
    const y = Math.max(0, Number(grabOffsetY) || 0);
    drag = { surface, gestureId, startedAt: Date.now(),
      grab: { index: grabIndex(current.rail.cells, (horizontal ? x : y) * dockScale()), across: horizontal ? y : x, horizontal } };
    // Still on the stage, the cells keep the order they are in until they are let go.
    placementOverride = { ...placement(), reversed: railReversed };
    railReversed = false;
    prepareStage();
    hideBubble();
    syncRefresh();
    intent.tick({ dragging: true }, Date.now());
    onWebSurfaceChanged();
    schedulePoll();
  }

  function handleDragEnd({ cancelled = false, point } = {}) {
    if (!drag) return;
    if (!cancelled && point) {
      const current = layout();
      if (current) followDrag(point, current);
    }
    const { surface, gestureId } = drag;
    const held = placementOverride;
    const landing = layout();
    // Over a ghost it is let go onto the edge the ghost is on.
    const { side, offset, floatingX } = held.ghost ? { ...held.ghost, floatingX: null } : held;
    const { displayId: heldDisplayId } = held;
    const final = cancelled ? null : { side, offset, floatingX, displayId: heldDisplayId };
    const painted = railStage?.painted ?? (held.ghost && landing ? paintedRail(landing) : undefined);
    const outside = held.at && !held.ghost && !railStage && !railTurn && landing ? { from: railMorphProgress(), bounds: movingRail(landing) } : null;
    ghost.finish();
    drag = null;
    placementOverride = null;
    railReversed = !cancelled && held.reversed === true;
    if (platform === 'darwin') keepStationaryAcrossSpaces(windows.rail);
    if (cancelled) {
      cancelRailMotion();
      cancelRailStage();
      const home = painted && !prefersReducedMotion() && !stageFailed && layout();
      if (home) startRailTurn(painted, home.side);
    } else if (held.ghost) {
      cancelRailMotion();
      if (prefersReducedMotion() || stageFailed) restoreReadingOrder();
      else if (painted) startRailTurn(painted, side);
    } else if (outside) {
      animateRailPlacement(outside.from, outside.bounds, true);
      restoreReadingOrder();
    } else if (railTurn && !(painted?.bent && painted.bent.corner === held.passage?.corner)) {
      // Let go on the way, it lands on the edge it was released to.
      if (isHorizontalEdge(side) !== isHorizontalEdge(railTurn.onto)) startRailTurn(painted, side);
    } else if (held.passage && landing && !stageFailed) {
      const { corner } = held.passage;
      const turn = painted?.bent ? painted.bent.turn : held.passage.turn;
      railTurn = null;
      railSettle = { corner, from: turn, to: landedTurn({ corner, side, rails: railsFor(landing.workArea) }),
        clockwise: readsClockwise(side) !== railReversed, startedAt: stageClock() };
      runRailStage();
    } else if (!railTurn) restoreReadingOrder();
    if (final) {
      restPlacement = final;
      // Saving syncs the dock before this returns. Taken there for a change of mode,
      // coming off a floating place would hide the rail on its way to the edge.
      applyEffects(intent.setAlways(alwaysVisible(final)));
      try { onPlacementChange?.(final, { allDisplays: Boolean(fixedDisplay) }); } catch (error) { logger(`[edge-dock] placement save failed: ${error.message}`); }
    }
    applyEffects(intent.setAlways(alwaysVisible()));
    send(surface, 'edgeDock:dragEnded', cancelled ? { gestureId, cancelled: true } : { gestureId });
    const displayId = positionRail();
    if (!fixedDisplay && displayId !== null && displayId !== handledDisplayId && final?.displayId === String(displayId)) {
      // The drop already placed the rail. Apply the target's visibility without cancelling its morph.
      if (refreshFullScreen(Date.now(), true)) syncAlwaysVisible();
      handledDisplayId = displayId;
    }
    render('rail');
    render('peek');
    tidyStage();
    // Dragging suspends foreground plugin demand even when the render payload is unchanged.
    onWebSurfaceChanged();
  }

  function registerIpc(ipc) {
    ipc.on('edgeDock:ready', (event) => {
      const surface = surfaceFor(event.sender);
      if (!surface) return;
      windows[surface].setBackgroundColor('#00000000');
      ready[surface] = true;
      // The page can report ready before did-finish-load; start a waiting unfurl
      // here so the paint it is about to report has an unfurl to start.
      if (surface === 'rail' && railUnfurlPending && railVisible) startRailUnfurl();
      if (surface === 'stage') openStage(windows.stage);
      render(surface);
      setSurfaceHidden(surface, surfaceHidden[surface], true);
      if (surface === 'bubble') send('bubble', 'edgeDock:limitProbes', limitProbes());
    });
    // Clicks no longer pin the rail: that state had no clear meaning next to
    // the always-visible mode, and its only trace was an unexplained bar. A
    // click on the peek handle reveals the rail; a click on a cell opens its
    // card at once; a click on the live-rate readout switches tok/s and TPM,
    // the same toggle the widget's own rate readout offers.
    ipc.on('edgeDock:click', (event, payload) => {
      const surface = surfaceFor(event.sender);
      if (surface === 'peek') {
        if (peekMode !== 'handle') return;
        applyEffects(intent.reveal(), { hapticReveal: !alwaysVisible() });
        return;
      }
      if (!railSurfaceFor(event.sender)) return;
      const raw = payload?.cellIndex;
      // A click on the rail's padding carries no cell; Number(null) would be 0.
      const index = raw === null || raw === undefined ? NaN : Number(raw);
      if (!Number.isInteger(index) || index < 0 || index >= cells.length) return;
      if (cells[index]?.kind === 'stat' && cells[index]?.metric?.startsWith('sys')) {
        onSystemMetric?.(cells[index].metric);
        return;
      }
      if (cells[index]?.kind === 'stat' && cells[index]?.metric === 'liveRate') {
        try { onToggleRateMode?.(); } catch (error) { logger(`[edge-dock] rate mode toggle failed: ${error.message}`); }
        return;
      }
      if (bubbleCell !== index) {
        intent.focusCell(index);
        showBubble(index);
      }
    });
    // A double-click on the rail summons the main window as it was last left;
    // the dock never navigates it.
    ipc.on('edgeDock:openMainWindow', (event) => {
      if (!railSurfaceFor(event.sender)) return;
      try { onOpenMainWindow?.(); } catch (error) { logger(`[edge-dock] open main window failed: ${error.message}`); }
    });
    ipc.on('edgeDock:pointer', (event) => {
      const surface = surfaceFor(event.sender);
      if (railSurfaceFor(event.sender)) {
        syncRailPointer();
        // macOS forwards the move before the next poll. Warm the document
        // without changing the hover decision or making the card visible.
        if (railVisible && !drag && !requestedPages.has(windows.bubble)
          && rectContains(layout()?.rail, screen.getCursorScreenPoint())) loadSurfacePage('bubble');
        return;
      }
      if (surface === 'bubble') { syncBubblePointer(); return; }
      if (surface !== 'peek' || peekMode !== 'handle' || drag) return;
      const current = layout();
      if (current) trackHandlePointer(screen.getCursorScreenPoint(), current);
    });
    ipc.on('edgeDock:railPainted', (event, payload) => {
      if (surfaceFor(event.sender) !== 'rail' || railUnfurl?.startedAt !== null || payload?.reveal !== railUnfurl.reveal) return;
      railUnfurl.startedAt = Date.now();
    });
    ipc.on('edgeDock:windowPainted', (event, payload) => {
      const surface = railSurfaceFor(event.sender);
      if (surface) handoff.painted(surface, payload?.token);
    });
    ipc.on('edgeDock:stageFrame', (event, payload) => {
      if (surfaceFor(event.sender) !== 'stage') return;
      paintedStageFrame(Number(payload?.onScreen), Number(payload?.painting));
      if (platform !== 'win32' || handoff.shown !== 'stage') return;
      // The rail's own page paints nothing under the stage, so this one keeps the time.
      if (drag) tickDrag(screen.getCursorScreenPoint(), layout());
      else if (railStageTimer) positionRail();
    });
    ipc.on('edgeDock:bubblePainted', (event, payload) => {
      if (surfaceFor(event.sender) !== 'bubble' || bubbleVisible || !railVisible || bubbleCell === null
        || payload?.reveal !== bubbleReveal || payload.cellId !== cells[bubbleCell]?.id
        || bubblePlaced?.cellId !== payload.cellId) return;
      bubbleVisible = true;
      setVisible('bubble', true, FADE_IN_MS);
    });
    ipc.on('edgeDock:peekPainted', (event, payload) => {
      if (surfaceFor(event.sender) !== 'peek' || !peekPaintPending
        || payload?.mode !== peekMode || payload?.shapeKey !== shapes.peek?.key) return;
      peekPaintPending = false;
      setVisible('peek', peekTargetVisible, FADE_IN_MS);
    });
    ipc.handle('edgeDock:refreshLimits', async (event) => {
      if (surfaceFor(event.sender) !== 'peek' || peekMode !== 'refresh' || !refreshVisible || peekPaintPending
        || settings().edgeDockRefreshEnabled !== true || canRefreshLimits() !== true || !onRefreshLimits) return { ok: false, error: 'Not refreshable' };
      // A rebuilt renderer can join the same backend request. Bind its busy and
      // result visibility to the current window only after it requests the action.
      refreshInFlightWindow = windows.peek;
      if (!refreshInFlight) {
        refreshFeedbackUntil = 0;
        refreshFeedbackWindow = null;
        refreshInFlight = Promise.resolve().then(() => onRefreshLimits())
          .then((result) => {
            if (result?.ok === true && running && windows.peek === refreshInFlightWindow
              && settings().edgeDockRefreshEnabled === true) hapticTick('generic');
            return result;
          })
          .catch((error) => ({ ok: false, error: error?.message || 'Refresh failed' }))
          .finally(() => {
            // Let the renderer's result be readable before an unhovered action fades out.
            if (running && windows.peek === refreshInFlightWindow && alwaysVisible()
              && settings().edgeDockRefreshEnabled === true) {
              refreshFeedbackUntil = Date.now() + REFRESH_RESULT_HOLD_MS;
              refreshFeedbackWindow = refreshInFlightWindow;
            }
            refreshInFlight = null;
            refreshInFlightWindow = null;
          });
      }
      return refreshInFlight;
    }, { ok: false, error: 'Not refreshable' });
    ipc.on('edgeDock:dragStart', (event, payload) => {
      const surface = railSurfaceFor(event.sender);
      if (surface) handleDragStart(surface, payload?.grabOffsetY, payload?.grabOffsetX, payload?.gestureId);
    });
    ipc.on('edgeDock:dragFrame', (event, payload) => {
      if (platform !== 'win32' || !drag || surfaceFor(event.sender) !== drag.surface || drag.gestureId !== payload?.gestureId) return;
      tickDrag(screen.getCursorScreenPoint(), layout());
    });
    ipc.on('edgeDock:cardFrame', (event, payload) => {
      if (surfaceFor(event.sender) === 'bubble') cardFrameDriver.frame(payload?.motionId);
    });
    ipc.on('edgeDock:dragEnd', (event, payload) => {
      if (!drag || surfaceFor(event.sender) !== drag.surface || drag.gestureId !== payload?.gestureId) return;
      if (platform !== 'darwin') {
        handleDragEnd({ point: screen.getCursorScreenPoint() });
        return;
      }
      const { x, y } = payload?.releasePoint || {};
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        drag.releaseDeadline ??= Date.now() + MAC_DRAG_RELEASE_GRACE_MS;
        return;
      }
      // Match macOS's integer cursor coordinates while dragging so a
      // fractional pointerup at the same position does not shift the rail.
      handleDragEnd({ point: { x: Math.trunc(x), y: Math.trunc(y) } });
    });
    ipc.on('edgeDock:dragCaptureLost', (event, payload) => {
      if (!drag || surfaceFor(event.sender) !== drag.surface || drag.gestureId !== payload?.gestureId) return;
      if (drag.releaseDeadline !== undefined) return;
      drag.captureLost = true;
      // Without capture or a readable native button state, a release outside
      // the clamped rail cannot be observed. Cancel instead of following forever.
      if (primaryButtonDown() === null) handleDragEnd({ cancelled: true });
    });
    ipc.on('edgeDock:bubbleSize', (event, payload) => {
      if (surfaceFor(event.sender) !== 'bubble') return;
      const cellId = String(payload?.cellId || '');
      if (bubbleCell === null || cells[bubbleCell]?.id !== cellId) return;
      const height = Math.round(Number(payload?.height));
      if (!Number.isFinite(height) || height <= 0) return;
      const maxHeight = Math.max(40, maxCardHeight() ?? 720);
      bubbleHeight = Math.min(height, maxHeight);
      // Store the clamped height: reopening this card restores it verbatim, so
      // keeping the raw value here would place a card taller than the work area.
      const switched = bubblePlaced?.cellId !== cellId;
      // Grow from the original top when there is room below the quota card.
      const wasExpanded = !switched && bubblePlaced.historyAnchor !== undefined;
      const historyAnchor = !switched && payload.historyExpanded === true
        ? bubblePlaced.historyAnchor ?? bubblePlaced.height : undefined;
      bubblePlaced = { cellId, height: bubbleHeight, ...(historyAnchor === undefined ? {} : { historyAnchor }) };
      const expanded = historyAnchor !== undefined;
      placeBubble({ animate: switched || wasExpanded !== expanded || (expanded && payload.historyAnimating === true) });
      render('bubble');
    });
    ipc.on('edgeDock:showSpendTooltip', (event, payload) => {
      if (!bubbleVisible || surfaceFor(event.sender) !== 'bubble') return;
      const cell = cells[bubbleCell];
      if (cell?.provider !== 'thirdparty' || payload?.cellId !== cell.id) return;
      const workArea = display()?.workArea;
      if (workArea) spendTooltip.open(windows.bubble, workArea, payload, screen.getCursorScreenPoint(), resolvedThemeColors());
    });
    ipc.on('edgeDock:hideSpendTooltip', event => {
      if (surfaceFor(event.sender) === 'bubble') spendTooltip.close();
    });
    function currentHistoryAccount(sender, request) {
      if (surfaceFor(sender) !== 'bubble' || typeof request?.key !== 'string' || request.key.length > 2048) return null;
      const { key, cellId, reveal, interactive } = request;
      const cell = cells[bubbleCell];
      const mode = settings().edgeDockHistoryOpenMode;
      if (!bubbleVisible || bubbleReveal !== reveal || cell?.kind !== 'provider' || cell.id !== cellId
        || mode === 'off' || (mode === 'click' && interactive !== true)) return null;
      return cell.accounts.find(({ record }) => record && historyRowKey(record) === key)?.record;
    }
    ipc.handle('edgeDock:readLimitHistory', async (event, request) => {
      if (!readLimitHistory || !currentHistoryAccount(event.sender, request)) return null;
      try {
        const history = await readLimitHistory(request.key);
        return currentHistoryAccount(event.sender, request) ? history : null;
      } catch (error) {
        logger(`[edge-dock] quota history read failed: ${error.message}`);
        return null;
      }
    }, null);
    ipc.on('edgeDock:rememberLimitHistoryWindow', (event, request) => {
      const account = currentHistoryAccount(event.sender, request);
      if (account) rememberLimitHistoryWindow?.(account.provider, request.windowKey);
    });
    ipc.on('edgeDock:toggleRateMode', (event) => {
      if (surfaceFor(event.sender) !== 'bubble') return;
      try { onToggleRateMode?.(); } catch (error) { logger(`[edge-dock] rate mode toggle failed: ${error.message}`); }
    });
    // The card's Switch button, the one action the dock can take that is not
    // about its own geometry. The main process owns the credential swap and
    // re-projects the cards as soon as the credential swap lands; quota refresh
    // continues in the background. The renderer only reports intent and gets
    // the swap outcome back so the button can leave its in-flight label.
    ipc.handle('edgeDock:switchAccount', async (event, payload) => {
      if (surfaceFor(event.sender) !== 'bubble') return { ok: false, error: 'Unknown surface' };
      const accountId = String(payload?.accountId || '').trim();
      if (!accountId) return { ok: false, error: 'Missing account' };
      const provider = String(payload?.provider || '');
      try {
        const result = await onSwitchAccount?.(provider, accountId);
        return {
          ok: result?.ok !== false,
          error: result?.error || ''
        };
      } catch (error) {
        logger(`[edge-dock] ${provider} account switch failed: ${error.message}`);
        return { ok: false, error: error?.message || 'Switch failed' };
      }
    }, { ok: false, error: 'Unknown surface' });
    // A quota row's refresh button. The renderer names the row's provider and
    // account; the main process decides what that may narrow the probe to.
    ipc.handle('edgeDock:refreshLimitAccount', async (event, payload) => {
      if (surfaceFor(event.sender) !== 'bubble' || !onRefreshLimitAccount) return { ok: false, error: 'Unknown surface' };
      try {
        return await onRefreshLimitAccount(payload?.provider, payload?.account);
      } catch (error) {
        logger(`[edge-dock] limits account refresh failed: ${error.message}`);
        return { ok: false, error: error?.message || 'Refresh failed' };
      }
    }, { ok: false, error: 'Unknown surface' });
    // The forecast row on the card is the Limits page's row, link and all. The
    // renderer reports the intent rather than a URL, so the dock's bridge stays
    // a list of named actions instead of gaining a general "open anything" verb.
    ipc.on('edgeDock:openResetForecastSource', (event) => {
      if (surfaceFor(event.sender) !== 'bubble') return;
      try { onOpenResetForecastSource?.(); } catch (error) {
        logger(`[edge-dock] opening the reset forecast source failed: ${error.message}`);
      }
    });
    ipc.on('edgeDock:dismiss', (event) => {
      if (!surfaceFor(event.sender)) return;
      applyEffects(intent.retract());
    });
  }

  function onDisplayChange(nextDisplay) {
    if (!running) return;
    const geometryChanged = !fixedDisplay || fixedDisplay.scaleFactor !== nextDisplay.scaleFactor
      || !sameRect(fixedDisplay.bounds, nextDisplay.bounds) || !sameRect(fixedDisplay.workArea, nextDisplay.workArea);
    fixedDisplay = nextDisplay;
    if (geometryChanged) {
      cancelRailMotion();
      if (!drag) cancelRailStage();
    }
    repark();
    let displayId = null;
    if (geometryChanged) {
      if (bubbleCell !== null) invalidateBubblePlacement();
      displayId = positionRail();
      if (bubbleCell !== null) render('bubble');
    }
    // The dock may now sit on another display (a removed one falls back to the
    // primary), so the cached full-screen state can describe the wrong screen.
    if (refreshFullScreen(Date.now(), true)) {
      syncAlwaysVisible();
      render('rail');
    }
    if (!railVisible) showPeek();
    handledDisplayId = displayId;
  }

  function start() {
    if (running) {
      buildWindows();
      return;
    }
    running = true;
    buildWindows();
    schedulePoll();
  }

  // Opacity-only surfaces can retain their topmost flags while their ordering
  // is stale. Power events repair all HWNDs; reveals and rail entry repair the
  // visible group without changing content, visibility or focus.
  function restoreWindowsTopmost(visibleOnly = false) {
    if (!running) return;
    // The refresh button uses peek and must stay above the rail's shoulder.
    const surfaces = refreshVisible && !peekPaintPending ? ['rail', 'bubble', 'peek'] : ALL_SURFACES;
    for (const surface of surfaces) {
      if (visibleOnly && !visibleTargets[surface] && !(surface === 'stage' && handoff.shown === 'stage')) continue;
      const win = windows[surface];
      if (!alive(win)) continue;
      try {
        win.setAlwaysOnTop(true, 'pop-up-menu');
      } catch (error) {
        logger(`[edge-dock] ${surface} topmost restore failed: ${error.message}`);
      }
    }
    reorderBackdrops();
  }

  function stop() {
    running = false;
    refreshFeedbackUntil = 0;
    refreshFeedbackWindow = null;
    clearTimeout(pollTimer);
    pollTimer = null;
    drag = null;
    clearTimeout(edgeSwitchTimer);
    edgeSwitchTimer = null;
    restPlacement = null;
    placementOverride = null;
    handledDisplayId = null;
    // Forget always-visible too: an always-visible rail ignores a retract, and
    // a restart (such as unlocking the screen) would otherwise find it already
    // revealed and show it without the unfurl it plays at launch.
    intent.setAlways(false);
    intent.retract();
    fullScreen = false;
    fullScreenCheckedAt = -Infinity;
    destroyWindows();
  }

  return {
    registerIpc,
    onDisplayChange,
    restoreWindowsTopmost,
    ownsSender: (sender) => surfaceFor(sender) !== null,
    setLimitProbes(probes) {
      if (running) send('bubble', 'edgeDock:limitProbes', probes);
    },
    // Shows a custom size while its slider is dragged; the save that follows
    // the release goes through sync(), which drops the preview.
    previewScale(scale, surface = 'rail') {
      const value = scale === null || scale === undefined ? null : normalizeEdgeDockCustomScale(scale);
      if (surface === 'bubble') previewBubbleScale = value;
      else previewScale = value;
      if (!running) return;
      positionRail();
      if (!railVisible) showPeek();
      for (const surface of SURFACES) render(surface);
    },
    // Settings changed: start, stop, rebuild for a material change, or move.
    sync() {
      previewScale = null;
      previewBubbleScale = null;
      start();
      updateGlassAppearance();
      syncPageZoom();
      refreshFullScreen(Date.now(), true);
      if (edgeChanged()) {
        cancelRailStage();
        railReversed = false;
        if (!prefersReducedMotion()) switchEdge(restPlacement);
      }
      syncAlwaysVisible();
      if (!drag && edgeSwitchTimer === null) {
        const displayId = positionRail();
        showPeek();
        // Only seed the initial display here. A later switch still needs onDisplayChange.
        handledDisplayId ??= displayId;
      }
      for (const surface of SURFACES) render(surface);
    },
    setCells(nextCells) {
      const next = Array.isArray(nextCells) ? nextCells : [];
      // The first list counts even when it matches the empty default: it is what
      // a held reveal waits for.
      const first = !cellsReceived;
      cellsReceived = true;
      if (!first && JSON.stringify(next) === JSON.stringify(cells)) return;
      const previousCells = cells;
      const focusedId = bubbleCell !== null ? previousCells[bubbleCell]?.id || null : null;
      const placedId = bubblePlaced?.cellId || null;
      const previous = cells.map((cell) => cell.id).join(',');
      cells = next;
      if (!running) return;
      if (heldReveal) {
        // Laid out on these cells as it shows, so it never opens at a guess.
        revealRail(heldReveal.withHaptic);
        return;
      }
      const structural = previous !== cells.map((cell) => cell.id).join(',');
      if (placedId) {
        const before = previousCells.find((cell) => cell.id === placedId);
        const after = cells.find((cell) => cell.id === placedId);
        const contentChanged = JSON.stringify(before) !== JSON.stringify(after);
        // Keep an open card visible while its replacement is measured in the
        // renderer's hidden staging layer. The old placed height lets equal-size
        // updates commit immediately; a changed height is reported back and the
        // window is resized before the new card is swapped in. Clearing the
        // placement here made every quota refresh blink, and made a Codex
        // account switch blink twice (optimistic account, then refreshed quota).
        if (contentChanged && !(bubbleVisible && focusedId === placedId)) {
          invalidateBubblePlacement();
        }
      }
      if (focusedId) {
        const nextIndex = cells.findIndex((cell) => cell.id === focusedId);
        if (nextIndex < 0) {
          intent.focusCell(null);
          invalidateBubblePlacement();
          hideBubble();
        } else {
          bubbleCell = nextIndex;
          intent.focusCell(nextIndex);
        }
      } else if (structural) {
        intent.focusCell(null);
      }
      if (structural && !drag) positionRail();
      if (!structural && !railVisible) return;
      render('rail');
      if (bubbleCell !== null) render('bubble');
    },
    setAppearance(nextAppearance, { preview = false } = {}) {
      if (preview) {
        // Keep the canonical currency/subscription projection; slider previews
        // replace only the CSS glass values. Native tints come from liquidGlass().
        appearance = { ...appearance };
        for (const key of ['glassOpacity', 'glassBlur']) {
          if (nextAppearance?.[key] !== undefined) appearance[key] = nextAppearance[key];
        }
      } else appearance = nextAppearance || {};
      if (!running) return;
      updateGlassAppearance();
      for (const surface of SURFACES) render(surface);
    },
    notifyHistoryChanged() {
      if (bubbleVisible && cells[bubbleCell]?.kind === 'provider' && settings().edgeDockHistoryOpenMode !== 'off') {
        send('bubble', 'edgeDock:limitHistoryChanged');
      }
    },
    limitsVisible: () => running && (alwaysVisible() || railVisible || bubbleVisible),
    isInteracting: () => Boolean(drag || railMotion || staged() || railUnfurl || pointerOnRail || refreshHovered
      || bubbleCell !== null || !surfaceHidden.bubble),
    webSurface: (host) => {
      if (windows.stage?.webContents === host) return { kind: 'rail', visible: running && !drag && railVisible && handoff.shown === 'stage' };
      const kind = ['rail', 'bubble'].find(key => windows[key]?.webContents === host);
      return kind ? { kind, visible: running && !drag && visibleTargets[kind] === true && (kind === 'rail' ? railVisible : bubbleVisible) } : null;
    },
    owns: (win) => Boolean(win) && (spendTooltip.owns(win) || ghost.owns(win) || ALL_SURFACES.some((surface) => windows[surface] === win)),
    stop
  };
}

module.exports = {
  canUseEdgeDock,
  createEdgeDockController,
  edgeDockSupported
};
