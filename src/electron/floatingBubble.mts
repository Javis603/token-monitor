import type { BrowserWindow, Display, Point, Rectangle, Size } from 'electron';
import placements from '../shared/plugins/placements.js';

type View = { period?: unknown, breakdown?: unknown };
type Reveal = { collapsedWindow?: boolean, viewState?: View, suppressInitialNumberAnimation?: boolean };
type BubbleSettings = { floatingBubbleEnabled?: boolean, windowBehavior?: string, trayMode?: boolean };
type Margin = number | Point;
type HandleOptions = {
  handleWidth?: number, handleHeight?: number, collapsedBounds?: Rectangle | null,
  margin?: Margin, side?: 'left' | 'right' | null
};
type CollapseOptions = Omit<HandleOptions, 'side' | 'margin'> & {
  collapsedArea?: Rectangle, collapsedMargin?: Margin, collapsed?: boolean, suppressNextCollapse?: boolean
};
type DragOffset = Partial<Point> & { offsetX?: number, offsetY?: number, offsetRatioX?: number, offsetRatioY?: number };
type WindowLimits = { minWidth: number, minHeight: number, maxWidth: number, maxHeight: number };
type ResizableWindow = Partial<Pick<BrowserWindow, 'isDestroyed' | 'setMinimumSize' | 'setMaximumSize' | 'setResizable' | 'setBounds'>>;

export const FLOATING_BUBBLE_HANDLE_WIDTH = 18;
export const FLOATING_BUBBLE_HANDLE_HEIGHT = 34;
export const FLOATING_BUBBLE_MARGIN = 8;
const FLOATING_BUBBLE_COLLAPSED_MARGIN = { x: 0, y: FLOATING_BUBBLE_MARGIN };
const FLOATING_BUBBLE_WINDOWS_COLLAPSED_MARGIN = { x: 0, y: 0 };
const INITIAL_RENDERER_PERIODS = new Set(['today', 'month', 'yesterday', 'week', 'last7', 'last30', 'allTime']);
const INITIAL_RENDERER_BREAKDOWNS = new Set(['home', 'tool', 'status', 'device', 'model', 'project', 'session', 'limits', 'trends', 'subscriptions', 'leaderboard']);

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, Number(value)));
}

export function canUseFloatingBubble(settings: BubbleSettings = {}) {
  return settings.floatingBubbleEnabled === true &&
    settings.trayMode !== true &&
    settings.windowBehavior !== 'desktop';
}

export function floatingBubbleNativeGlassEnabled(settings: { systemGlass?: boolean } = {}) {
  return settings?.systemGlass !== false;
}

export function floatingBubbleCollapsedArea(display: Pick<Display, 'bounds' | 'workArea'> | null, platform = process.platform) {
  if (!display) return null;
  return platform === 'win32' ? display.bounds : display.workArea;
}

export function floatingBubbleCollapsedMargin(platform = process.platform) {
  return platform === 'win32' ? FLOATING_BUBBLE_WINDOWS_COLLAPSED_MARGIN : FLOATING_BUBBLE_COLLAPSED_MARGIN;
}

export function floatingBubbleWindowChrome(platform = process.platform, collapsed = false) {
  if (platform !== 'win32' || collapsed !== true) return {};
  return {
    hasShadow: false,
    roundedCorners: true,
    thickFrame: false
  };
}

function normalizedInitialRendererValue(value: unknown, allowed: Set<string>, fallback: string) {
  const raw = String(value || '').trim();
  return allowed.has(raw) || (allowed === INITIAL_RENDERER_BREAKDOWNS && placements.isHomeToken(raw)) ? raw : fallback;
}

export function normalizeInitialRendererViewState(value: View = {}, fallback: View = {}) {
  const source = value || {};
  const fallbackSource = fallback || {};
  const fallbackPeriod = normalizedInitialRendererValue(fallbackSource.period, INITIAL_RENDERER_PERIODS, 'today');
  const fallbackBreakdown = normalizedInitialRendererValue(fallbackSource.breakdown, INITIAL_RENDERER_BREAKDOWNS, 'home');
  return {
    period: normalizedInitialRendererValue(source.period, INITIAL_RENDERER_PERIODS, fallbackPeriod),
    breakdown: normalizedInitialRendererValue(source.breakdown, INITIAL_RENDERER_BREAKDOWNS, fallbackBreakdown)
  };
}

function initialRendererViewStateQuery(viewState: View = {}) {
  // Always carry both fields. Omitting a value just because it equals the
  // default ('today'/'home') is lossy: the renderer can't then tell "the user
  // is on home" from "no view was provided", and falls back to the first
  // custom-ordered view — silently losing a persisted last view of home/today.
  const normalized = normalizeInitialRendererViewState(viewState);
  return { period: normalized.period, breakdown: normalized.breakdown };
}

export function floatingBubbleInitialRendererQuery(
  state: { collapsed?: boolean, side?: string | null } = {},
  options: Reveal | boolean = false
) {
  const optionObject = options && typeof options === 'object' ? options : null;
  const collapsedWindow = optionObject ? optionObject.collapsedWindow === true : options === true;
  const side = collapsedWindow && state?.collapsed === true && (state.side === 'left' || state.side === 'right')
    ? state.side
    : null;
  const query: Record<string, string> = initialRendererViewStateQuery(optionObject?.viewState);
  if (side) query.floatingBubbleSide = side;
  if (optionObject?.suppressInitialNumberAnimation === true) {
    query.suppressInitialNumberAnimation = '1';
  }
  return Object.keys(query).length ? query : null;
}

// Chromium measures CSS pixels. Electron bounds already account for display
// scale, so only page zoom belongs in this conversion.
export function floatingBubbleContentSize(size: Size, zoom: number, area: Size) {
  if (!Number.isFinite(size?.width) || !Number.isFinite(size?.height) || size.width <= 0 || size.height <= 0) return null;
  return {
    width: Math.min(area.width, Math.ceil(size.width * zoom)),
    height: Math.min(area.height, Math.max(32, Math.ceil(size.height * zoom)))
  };
}

function normalizeHandleSize(width = FLOATING_BUBBLE_HANDLE_WIDTH, height = FLOATING_BUBBLE_HANDLE_HEIGHT) {
  return {
    width: Math.max(12, Math.round(Number(width) || FLOATING_BUBBLE_HANDLE_WIDTH)),
    height: Math.max(32, Math.round(Number(height) || FLOATING_BUBBLE_HANDLE_HEIGHT))
  };
}

export function floatingBubbleSide(bounds: Rectangle, workArea: Rectangle) {
  if (!bounds || !workArea) return null;
  const centerX = Number(bounds.x) + (Number(bounds.width) / 2);
  const workAreaCenterX = Number(workArea.x) + (Number(workArea.width) / 2);
  return centerX <= workAreaCenterX ? 'left' : 'right';
}

function clampBounds(bounds: Rectangle, workArea: Rectangle, margin: Margin = FLOATING_BUBBLE_MARGIN) {
  if (!bounds || !workArea) return null;
  const width = Math.round(Number(bounds.width));
  const height = Math.round(Number(bounds.height));
  const x = Number(bounds.x);
  const y = Number(bounds.y);
  if (!Number.isFinite(x) || !Number.isFinite(y) ||
    !Number.isFinite(width) || !Number.isFinite(height) ||
    width <= 0 || height <= 0) return null;
  const marginX = typeof margin === 'object' ? Number(margin.x || 0) : Number(margin || 0);
  const marginY = typeof margin === 'object' ? Number(margin.y || 0) : Number(margin || 0);
  const minX = Number(workArea.x) + marginX;
  const maxX = Number(workArea.x) + Number(workArea.width) - width - marginX;
  const minY = Number(workArea.y) + marginY;
  const maxY = Number(workArea.y) + Number(workArea.height) - height - marginY;
  let clampedX = clamp(x, minX, Math.max(minX, maxX));
  if (typeof margin === 'object') {
    if (Math.abs(clampedX - minX) <= FLOATING_BUBBLE_MARGIN) clampedX = minX;
    else if (Math.abs(clampedX - maxX) <= FLOATING_BUBBLE_MARGIN) clampedX = maxX;
  }
  return {
    x: Math.round(clampedX),
    y: Math.round(clamp(y, minY, Math.max(minY, maxY))),
    width,
    height
  };
}

export function collapsedFloatingBubbleBounds(bounds: Rectangle, workArea: Rectangle, options: HandleOptions = {}) {
  if (!bounds || !workArea) return null;
  const { width, height } = normalizeHandleSize(options.handleWidth, options.handleHeight);
  const margin = options.margin || FLOATING_BUBBLE_COLLAPSED_MARGIN;
  if (options.collapsedBounds) {
    const prior = options.collapsedBounds;
    const right = workArea.x + workArea.width;
    const docked = Math.abs(prior.x + prior.width - right) <= FLOATING_BUBBLE_MARGIN && prior.x > workArea.x;
    const previous = clampBounds({ ...prior, x: docked ? right - width : prior.x, width, height }, workArea, margin);
    if (previous) return previous;
  }
  const side = options.side || floatingBubbleSide(bounds, workArea);
  const y = Number(bounds.y) + (Number(bounds.height) - height) / 2;
  const x = side === 'left'
    ? Number(bounds.x)
    : Number(bounds.x) + Number(bounds.width) - width;
  return clampBounds({ x, y, width, height }, workArea, margin);
}

export function expandedFloatingBubbleBounds(
  collapsedBounds: Rectangle, workArea: Rectangle,
  previousExpandedBounds: Rectangle | null, margin = FLOATING_BUBBLE_MARGIN
) {
  if (!collapsedBounds || !workArea || !previousExpandedBounds) return null;
  const width = Math.round(Number(previousExpandedBounds.width));
  const height = Math.round(Number(previousExpandedBounds.height));
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  const side = floatingBubbleSide(collapsedBounds, workArea);
  const x = side === 'left'
    ? Number(collapsedBounds.x)
    : Number(collapsedBounds.x) + Number(collapsedBounds.width) - width;
  const y = Number(collapsedBounds.y) + (Number(collapsedBounds.height) - height) / 2;
  return clampBounds({ x, y, width, height }, workArea, margin);
}

function liveWindow(win: ResizableWindow | null): win is ResizableWindow {
  if (!win) return false;
  if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return false;
  return true;
}

export function applyWindowSizeLimits(win: ResizableWindow | null, limits: WindowLimits) {
  if (!liveWindow(win) || !limits) return false;
  if (typeof win.setMinimumSize === 'function') {
    win.setMinimumSize(limits.minWidth, limits.minHeight);
  }
  if (typeof win.setMaximumSize === 'function') {
    win.setMaximumSize(limits.maxWidth, limits.maxHeight);
  }
  return true;
}

export function restoreFloatingBubbleWindow(win: ResizableWindow | null, bounds: Rectangle, limits: WindowLimits) {
  if (!liveWindow(win) || !bounds || !limits || typeof win.setBounds !== 'function') return false;
  // The order is the fix, and it is not only a window-manager hint: collapsing
  // pins the window to the handle size and only then marks it non-resizable, so
  // Electron's Linux window remembers those handle-sized constraints as the
  // pair it restores the next time anything makes the window resizable again.
  // Unlocking first lets that restore happen while it is still harmless, and
  // the real limits and bounds below overwrite it. Restoring the limits first
  // instead leaves the remembered pair to land after the bounds -- which is
  // what clamped the window straight back to the handle on Linux.
  if (typeof win.setResizable === 'function') win.setResizable(true);
  applyWindowSizeLimits(win, limits);
  win.setBounds(bounds);
  return true;
}

function positiveSize(size: Partial<Size> | null | undefined): Size | null {
  if (!size) return null;
  const width = Math.round(Number(size.width));
  const height = Math.round(Number(size.height));
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return { width, height };
}

export function floatingBubbleLayoutBounds(
  bounds: Rectangle,
  contentSize?: Partial<Size> | null,
  collapsedBounds?: Partial<Size> | null
): Rectangle {
  const size = positiveSize(contentSize) || positiveSize(collapsedBounds);
  return size ? { ...bounds, ...size } : bounds;
}

export function applyFloatingBubbleBounds(win: ResizableWindow | null, bounds: Rectangle) {
  if (!liveWindow(win) || !bounds || typeof win.setBounds !== 'function') return false;
  // Pass the authoritative layout size via setBounds(..., false) instead of
  // setPosition(): at fractional display scales (e.g. XWayland or Windows
  // DPI scaling), setPosition round-trips the enclosing DIP getBounds() and
  // can grow the window by 1-2 DIP on every drag event.
  win.setBounds(bounds, false);
  return true;
}

export function floatingBubbleCollapsePlan(
  bounds: Rectangle, workArea: Rectangle,
  settings: BubbleSettings = {}, options: CollapseOptions = {}
) {
  if (options.suppressNextCollapse || options.collapsed || !canUseFloatingBubble(settings)) return null;
  const expandedBounds = clampBounds(bounds, workArea);
  const collapsedArea = options.collapsedArea || workArea;
  const collapsedBounds = collapsedFloatingBubbleBounds(expandedBounds || bounds, collapsedArea, {
    margin: options.collapsedMargin,
    collapsedBounds: options.collapsedBounds,
    handleWidth: options.handleWidth,
    handleHeight: options.handleHeight
  });
  if (!expandedBounds || !collapsedBounds) return null;
  return { side: floatingBubbleSide(collapsedBounds, collapsedArea), expandedBounds, collapsedBounds };
}

export function moveFloatingBubbleBounds(
  bounds: Rectangle, workArea: Rectangle,
  delta: { dx?: number, dy?: number } = {}, margin: Margin = FLOATING_BUBBLE_COLLAPSED_MARGIN
) {
  if (!bounds || !workArea) return null;
  return clampBounds({
    ...bounds,
    x: Number(bounds.x) + Number(delta.dx || 0),
    y: Number(bounds.y) + Number(delta.dy || 0)
  }, workArea, margin);
}

function normalizedDragOffset(value: number | undefined, ratio: number | undefined, fallback: number, max: number) {
  const ratioNumber = Number(ratio);
  if (Number.isFinite(ratioNumber)) return clamp(ratioNumber * max, 0, max);
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return clamp(number, 0, max);
}

export function dragFloatingBubbleBounds(
  bounds: Rectangle, workArea: Rectangle,
  cursor: Point, offset: DragOffset = {}, margin: Margin = FLOATING_BUBBLE_COLLAPSED_MARGIN
) {
  if (!bounds || !workArea || !cursor) return null;
  const { width, height } = normalizeHandleSize(bounds.width, bounds.height);
  const cursorX = Number(cursor.x);
  const cursorY = Number(cursor.y);
  if (!Number.isFinite(cursorX) || !Number.isFinite(cursorY)) return null;
  const offsetX = normalizedDragOffset(offset.offsetX ?? offset.x, offset.offsetRatioX, width / 2, width);
  const offsetY = normalizedDragOffset(offset.offsetY ?? offset.y, offset.offsetRatioY, height / 2, height);
  return clampBounds({
    x: cursorX - offsetX,
    y: cursorY - offsetY,
    width,
    height
  }, workArea, margin);
}
