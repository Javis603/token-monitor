'use strict';

// Pure placement and pointer-intent logic for the edge dock. Nothing here
// touches Electron, so the whole interaction contract is testable under
// node:test; edgeDock.js owns the windows and feeds this module cursor reads.

const EDGE_DOCK_SIDES = Object.freeze(['right', 'left', 'top', 'bottom']);

// One rail, four edges. Placement is computed along an edge and outward toward
// it; only this table knows which screen axis either one is. `outward` is the
// sign of the across axis that points at the edge.
const EDGE_FRAMES = Object.freeze({
  right: Object.freeze({ along: 'y', across: 'x', length: 'height', depth: 'width', outward: 1 }),
  left: Object.freeze({ along: 'y', across: 'x', length: 'height', depth: 'width', outward: -1 }),
  top: Object.freeze({ along: 'x', across: 'y', length: 'width', depth: 'height', outward: -1 }),
  bottom: Object.freeze({ along: 'x', across: 'y', length: 'width', depth: 'height', outward: 1 })
});

function edgeDockFrame(side) {
  return EDGE_FRAMES[side] || EDGE_FRAMES.right;
}

function isHorizontalEdge(side) {
  return edgeDockFrame(side).along === 'x';
}

function edgeRect(frame, { along, across, length, depth }) {
  return { [frame.along]: along, [frame.across]: across, [frame.length]: length, [frame.depth]: depth };
}

// The across coordinate of a `depth`-deep rect flush with one edge of `area`.
function flushWithEdge(frame, area, depth) {
  return frame.outward > 0 ? area[frame.across] + area[frame.depth] - depth : area[frame.across];
}
const EDGE_DOCK_DEFAULT_OFFSET = 0.3;
// Where a rail that was never moved starts beside a menu bar's notch or a centred
// macOS Dock: in the open wing on the right.
const EDGE_DOCK_WING_OFFSET = Object.freeze({ top: 0.82, bottom: 0.85 });
// A held rail within this distance of an edge attaches to it.
const EDGE_DOCK_SNAP = 24;

// Rail metrics in DIPs. The rail renderer lays cells out on the same numbers,
// which is what lets the main process resolve the hovered cell from a cursor
// read instead of a DOM event that cannot cross into the bubble window.
const EDGE_DOCK_METRICS = Object.freeze({
  railWidth: 64,
  // Concave shoulders where the rail body flows into the screen edge. They are
  // part of the rail window, above and below the first and last cell.
  shoulder: 28,
  railRadius: 20,
  padding: 4,
  cellHeight: 70,
  // Floor for the compressed density used when every cell cannot fit at full
  // height; below it the rail clips its last cells rather than shrinking rings
  // into illegibility.
  minCellHeight: 54,
  // Usage stats render as a compact two-line readout rather than a ring.
  statHeight: 56,
  minStatHeight: 48,
  // Along a top or bottom rail every cell keeps the box it has in a side rail,
  // so the marks and figures are the same size on all four edges: 56 across the
  // reading, 70 deep. Only the direction the boxes are laid out in changes.
  cellWidth: 56,
  minCellWidth: 48,
  cellGap: 2,
  // Hover/click targets reach this far from the rail's centre line: the ring
  // plus a little slack, but not the strip at the physical screen edge.
  hitRadius: 28,
  edgeInset: 0,
  // The handle's window, with room for the handle to grow while the pointer
  // approaches it and for its outline and shadow to clear the window's edges.
  // The handle is a silhouette inside it like the rail's, so its material and
  // tint are the rail's too. Only the handle itself takes the pointer (see
  // edgeDockHandleBounds). AppKit clamps a window narrower than 10px.
  peekWidth: 10,
  peekLength: 88,
  handleWidth: 6,
  handleLength: 72,
  handleNearWidth: 8,
  handleNearLength: 80,
  // Around the handle, measured in from the screen edge. Resting the pointer in
  // the wake zone reveals the rail, the way the edge strip does; the approach
  // zone only grows the handle, so it can be found before it is reached. Both
  // stay local to the handle: a full-length band this deep would open the rail
  // on the way to every scrollbar along the edge.
  wakeDepth: 24,
  approachDepth: 48,
  approachSlack: 24,
  refreshSize: 32,
  refreshGap: 4,
  bubbleWidth: 280,
  bubbleTail: 12,
  bubbleNeck: 18,
  bubbleRadius: 18,
  bubbleGap: 4,
  triggerDepth: 2,
  // A top or bottom edge next to a taskbar is not where the pointer stops, and
  // that strip has its own hover targets. The trigger is a slightly deeper band
  // inside the work area there instead.
  reservedTriggerDepth: 8,
  // How far past the display edge an open rail still counts as hovered. A
  // display beside the dock's edge lets the pointer slide over instead of
  // stopping at the edge, so a small overshoot must not retract the rail.
  overshootDepth: 24,
  screenMargin: 8
});

const EDGE_DOCK_TIMING = Object.freeze({
  // Long enough that sweeping past the edge toward a scrollbar does not open
  // the dock, short enough to read as a response to a deliberate push.
  revealDelayMs: 140,
  // Grace before retracting; covers the gap between rail and bubble and a
  // slightly overshooting pointer.
  hideDelayMs: 320,
  // First bubble waits for intent; moving between cells while a bubble is
  // already open switches immediately.
  bubbleDelayMs: 70
});

function edgeDockPollDelay({ drag, revealed, near }) {
  return drag ? 16 : (revealed || near ? 40 : 90);
}

// `alwaysExceptFullScreen` behaves as `always` on the desktop and as
// `autoHide` while a full-screen app covers the dock's display.
const EDGE_DOCK_MODES = Object.freeze(['autoHide', 'always', 'alwaysExceptFullScreen']);

function normalizeEdgeDockMode(value) {
  return EDGE_DOCK_MODES.includes(value) ? value : 'autoHide';
}

function normalizeEdgeDockTriggerRange(value) {
  return value === 'handle' ? 'handle' : 'rail';
}

function normalizeEdgeDockSide(value) {
  return EDGE_DOCK_SIDES.includes(value) ? value : 'right';
}

function edgeDockSideForMode(settings = {}, allDisplays = settings.edgeDockAllDisplays === true) {
  return normalizeEdgeDockSide(allDisplays ? settings.edgeDockAllDisplaysSide ?? settings.edgeDockSide : settings.edgeDockSide);
}

function normalizeEdgeDockOffset(value) {
  const number = Number(value);
  if (value === null || value === undefined || value === '' || !Number.isFinite(number)) {
    return EDGE_DOCK_DEFAULT_OFFSET;
  }
  return Math.max(0, Math.min(1, number));
}

// The offset as settings keep it, null until the rail is moved.
function normalizeSavedEdgeDockOffset(value) {
  const set = value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
  return set ? normalizeEdgeDockOffset(value) : null;
}

// Settings used to fill the default in on load. There were only side edges then, so
// along the top or bottom that value is where a rail was dropped.
function loadSavedEdgeDockOffset(value, side) {
  const offset = normalizeSavedEdgeDockOffset(value);
  return offset === EDGE_DOCK_DEFAULT_OFFSET && !isHorizontalEdge(side) ? null : offset;
}

// The area whose borders the rail attaches to. A menu bar and a macOS Dock leave
// open desktop beside them, so there it is the display itself, and showing or
// hiding either never moves the rail. A taskbar fills its whole edge.
function edgeDockEdges({ bounds, workArea }, platform) {
  return platform === 'darwin' ? bounds : workArea;
}

function edgeDockDefaultOffset({ side, edges, workArea }) {
  const reserved = side === 'top' ? workArea.y > edges.y
    : side === 'bottom' && workArea.y + workArea.height < edges.y + edges.height;
  return reserved ? EDGE_DOCK_WING_OFFSET[side] : EDGE_DOCK_DEFAULT_OFFSET;
}

// Null keeps the legacy edge placement. A fraction of the available horizontal
// travel survives resolution, scale and display changes without going offscreen.
function normalizeEdgeDockFloatingX(value) {
  if (value === null || value === undefined || value === '' || typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(1, value));
}

// The dock's size: three presets, or a scale of the user's own kept separately
// so switching to a preset and back does not lose it.
const EDGE_DOCK_SIZES = Object.freeze({ small: 0.85, medium: 1, large: 1.25, custom: null });
const EDGE_DOCK_CUSTOM_SCALE = Object.freeze({ min: 0.75, max: 1.5, step: 0.05 });

function normalizeEdgeDockSize(value) {
  return Object.hasOwn(EDGE_DOCK_SIZES, value) ? value : 'medium';
}

function normalizeEdgeDockCustomScale(value) {
  const number = Number(value);
  if (value === null || value === undefined || value === '' || !Number.isFinite(number)) return 1;
  const { min, max, step } = EDGE_DOCK_CUSTOM_SCALE;
  const stepped = Math.round(Math.max(min, Math.min(max, number)) / step) * step;
  return Number(stepped.toFixed(2));
}

function edgeDockScale(settings = {}) {
  const size = normalizeEdgeDockSize(settings?.edgeDockSize);
  return size === 'custom' ? normalizeEdgeDockCustomScale(settings?.edgeDockCustomScale) : EDGE_DOCK_SIZES[size];
}

// Missing/older settings retain the rail's fitted scale.
function normalizeEdgeDockBubbleSize(value) {
  return value === 'inherit' || Object.hasOwn(EDGE_DOCK_SIZES, value) ? value : 'inherit';
}

function edgeDockBubbleScale(settings = {}, railScale = edgeDockScale(settings)) {
  const size = normalizeEdgeDockBubbleSize(settings.edgeDockBubbleSize);
  return size === 'inherit' ? railScale : edgeDockScale({
    edgeDockSize: size, edgeDockCustomScale: settings.edgeDockBubbleCustomScale
  });
}

// Measured from the pointer's side rather than the dock's, so they stay put
// whatever size the dock is drawn at: a larger dock should not open from
// further away, nor a smaller one become harder to reach.
const UNSCALED_METRICS = new Set(['wakeDepth', 'approachDepth', 'approachSlack', 'triggerDepth', 'reservedTriggerDepth', 'overshootDepth', 'screenMargin', 'edgeInset']);

// Whole pixels, so every window keeps integer bounds. The handle's window keeps
// the width AppKit will not clamp, and the handle stays wide enough to find.
function scaledEdgeDockMetrics(scale) {
  const factor = Number(scale);
  if (!Number.isFinite(factor) || factor === 1) return EDGE_DOCK_METRICS;
  const scaled = {};
  for (const [key, value] of Object.entries(EDGE_DOCK_METRICS)) {
    scaled[key] = UNSCALED_METRICS.has(key) ? value : Math.round(value * factor);
  }
  scaled.peekWidth = Math.max(EDGE_DOCK_METRICS.peekWidth, scaled.peekWidth);
  scaled.handleWidth = Math.max(5, scaled.handleWidth);
  scaled.handleNearWidth = Math.max(scaled.handleWidth + 1, scaled.handleNearWidth);
  return Object.freeze(scaled);
}

function normalizeEdgeDockDisplayId(value) {
  if (value === null || value === undefined || value === '') return null;
  const id = String(value).trim();
  return id || null;
}

function normalizeEdgeDockDisplayPlacements(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value)
    .filter(([id, placement]) => /^-?\d+$/.test(id) && placement && typeof placement === 'object' && !Array.isArray(placement))
    .map(([id, { side, offset, floatingX }]) => [id, {
      side: normalizeEdgeDockSide(side),
      offset: normalizeEdgeDockOffset(offset),
      floatingX: normalizeEdgeDockFloatingX(floatingX)
    }]));
}

function rectContains(rect, point) {
  if (!rect || !point) return false;
  return point.x >= rect.x && point.x < rect.x + rect.width
    && point.y >= rect.y && point.y < rect.y + rect.height;
}

function unionRect(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y
  };
}

function cellKindsFrom(cellKinds, cellCount) {
  // An explicit list is authoritative, including an empty one: an empty dock is
  // a valid choice, and synthesizing a provider here would reserve a cell the
  // renderer never paints.
  if (Array.isArray(cellKinds)) return cellKinds;
  const count = Math.max(1, Math.round(Number(cellCount) || 0));
  return Array.from({ length: count }, () => 'provider');
}

function naturalLength(kind, metrics, compact, horizontal) {
  if (horizontal) return compact ? metrics.minCellWidth : metrics.cellWidth;
  if (kind === 'stat') return compact ? metrics.minStatHeight : metrics.statHeight;
  return compact ? metrics.minCellHeight : metrics.cellHeight;
}

// Lengths and offsets of every cell along the rail, in the rail's own
// coordinates, and how deep the rail is. Cells use their full size when
// everything fits and the compact density otherwise; a rail too long even for
// that is scaled down as a whole by edgeDockFittingScale.
function edgeDockCellLayout(workArea, cellKinds, metrics = EDGE_DOCK_METRICS, side = 'right') {
  const kinds = cellKindsFrom(cellKinds);
  const frame = edgeDockFrame(side);
  const horizontal = isHorizontalEdge(side);
  const chrome = metrics.shoulder * 2 + metrics.padding * 2;
  const measure = (compact) => kinds.reduce((sum, kind) => sum + naturalLength(kind, metrics, compact, horizontal), 0)
    + Math.max(0, kinds.length - 1) * metrics.cellGap;
  const available = workArea ? workArea[frame.length] - metrics.screenMargin * 2 - chrome : Infinity;
  const compact = measure(false) > available;
  const heights = kinds.map((kind) => naturalLength(kind, metrics, compact, horizontal));
  const tops = [];
  let cursor = metrics.shoulder + metrics.padding;
  for (const height of heights) {
    tops.push(cursor);
    cursor += height + metrics.cellGap;
  }
  const depth = horizontal
    ? (compact ? metrics.minCellHeight : metrics.cellHeight) + metrics.padding * 2 : metrics.railWidth;
  return { kinds, heights, tops, compact, horizontal, depth, length: chrome + measure(compact) };
}

// The same rail read from its other end. Going round some corners turns the
// reading order over (see cornerPassage.js), and the cells keep that order for
// as long as the rail is held.
function reversedCellLayout(layout) {
  return { ...layout, tops: layout.tops.map((top, index) => layout.length - top - layout.heights[index]) };
}

// A larger dock that would not fit the work area at full density shrinks to the
// largest size that does, so it still scales as a whole: the compressed density
// would otherwise shrink its rings and type straight back, and only its width
// would grow. A dock that does not fit even at 100% keeps that density, and one
// that overflows the compressed density too shrinks further: every cell stays on
// screen, down to the smallest zoom a page can take.
const EDGE_DOCK_MIN_FITTING_SCALE = 0.25;

function edgeDockFittingScale({ workArea, cellKinds, cellCount, scale, side = 'right' }) {
  const requested = Number(scale) || 1;
  if (!workArea) return requested;
  const kinds = cellKindsFrom(cellKinds, cellCount);
  const layoutAt = (value) => edgeDockCellLayout(workArea, kinds, scaledEdgeDockMetrics(value), side);
  // The largest whole percentage in [low, high) that fits; `low` is assumed to.
  const largest = (fits, from, to) => {
    let low = Math.round(from * 100);
    let high = Math.round(to * 100);
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2);
      if (fits(mid / 100)) low = mid;
      else high = mid;
    }
    return low / 100;
  };
  const full = (value) => !layoutAt(value).compact;
  if (requested > 1 && full(requested)) return requested;
  if (requested > 1 && full(1)) return largest(full, 1, requested);
  const base = Math.min(1, requested);
  const available = workArea[edgeDockFrame(side).length] - EDGE_DOCK_METRICS.screenMargin * 2;
  const whole = (value) => layoutAt(value).length <= available;
  return whole(base) ? base : largest(whole, EDGE_DOCK_MIN_FITTING_SCALE, base);
}

// The strip between the card and the rail, as long as the card. Crossing it
// must not count as leaving. It used to be the bounding box of both surfaces,
// which on a long rail with a card near one end swallowed a large empty area
// of the screen and kept the card open after the pointer had clearly left.
function edgeDockCorridorBounds(railBounds, bubbleBounds, slack = 6, side = 'right') {
  if (!railBounds || !bubbleBounds) return null;
  const frame = edgeDockFrame(side);
  const end = (rect) => rect[frame.across] + rect[frame.depth];
  // The card sits on either side of the rail, depending on the edge.
  const [from, to] = end(bubbleBounds) <= railBounds[frame.across]
    ? [end(bubbleBounds), railBounds[frame.across]] : [end(railBounds), bubbleBounds[frame.across]];
  return edgeRect(frame, {
    along: bubbleBounds[frame.along], across: from - slack,
    length: bubbleBounds[frame.length], depth: Math.max(0, to - from) + slack * 2
  });
}

function railLength(cellCount, metrics = EDGE_DOCK_METRICS, cellKinds = null) {
  return edgeDockCellLayout(null, cellKindsFrom(cellKinds, cellCount), metrics).length;
}

// `floatingX` and, while floating, `offset` are fractions of the horizontal and
// vertical travel. An attached rail has only the travel along its edge, which is
// what `offset` is a fraction of then. `fit` is the area its cells are sized for,
// when that is not the one it is placed in: a rail keeps its size as it detaches.
function edgeDockRailBounds({ workArea, fit = workArea, side, offset, floatingX = null, cellCount, cellKinds, metrics = EDGE_DOCK_METRICS }) {
  if (!workArea) return null;
  const frame = edgeDockFrame(side);
  const cells = edgeDockCellLayout(fit, cellKindsFrom(cellKinds, cellCount), metrics, side);
  const length = Math.min(cells.length, Math.max(0, workArea[frame.length] - metrics.screenMargin * 2));
  const travel = (axis, extent, size, fraction) => workArea[axis] + metrics.screenMargin
    + Math.max(0, workArea[extent] - size - metrics.screenMargin * 2) * fraction;
  const size = edgeRect(frame, { along: 0, across: 0, length, depth: cells.depth });
  const fraction = normalizeEdgeDockOffset(offset);
  const position = floatingX !== null
    ? { x: travel('x', 'width', size.width, floatingX), y: travel('y', 'height', size.height, fraction) }
    : {
      [frame.along]: travel(frame.along, frame.length, length, fraction),
      [frame.across]: flushWithEdge(frame, workArea, cells.depth) - frame.outward * metrics.edgeInset
    };
  return { x: Math.round(position.x), y: Math.round(position.y), width: size.width, height: size.height, cells };
}

function edgeDockPeekBounds({ workArea, side, railBounds, metrics = EDGE_DOCK_METRICS }) {
  if (!workArea || !railBounds) return null;
  const frame = edgeDockFrame(side);
  return edgeRect(frame, {
    along: railBounds[frame.along] + Math.round((railBounds[frame.length] - metrics.peekLength) / 2),
    across: Math.round(flushWithEdge(frame, workArea, metrics.peekWidth)),
    length: metrics.peekLength,
    depth: metrics.peekWidth
  });
}

// The handle within its window: flush with the screen edge and centred along it.
// `handle` is its current size, fractional mid-growth.
function edgeDockHandleBounds({ side, peekBounds, handle = null, metrics = EDGE_DOCK_METRICS }) {
  if (!peekBounds) return null;
  const frame = edgeDockFrame(side);
  const depth = handle?.width ?? metrics.handleWidth;
  const length = handle?.length ?? metrics.handleLength;
  return edgeRect(frame, {
    along: peekBounds[frame.along] + (peekBounds[frame.length] - length) / 2,
    across: flushWithEdge(frame, peekBounds, depth),
    length,
    depth
  });
}

function edgeDockHandleZones({ side, peekBounds, metrics = EDGE_DOCK_METRICS }) {
  if (!peekBounds) return null;
  const frame = edgeDockFrame(side);
  const zone = (depth, slack) => edgeRect(frame, {
    along: peekBounds[frame.along] - slack,
    across: flushWithEdge(frame, peekBounds, depth),
    length: peekBounds[frame.length] + slack * 2,
    depth
  });
  return { wake: zone(metrics.wakeDepth, 0), approach: zone(metrics.approachDepth, metrics.approachSlack) };
}

function edgeDockRefreshBounds({ workArea, displayBounds = workArea, side = 'right', railBounds, metrics = EDGE_DOCK_METRICS }) {
  if (!workArea || !railBounds) return null;
  const frame = edgeDockFrame(side);
  const size = metrics.refreshSize;
  const min = displayBounds[frame.along] + metrics.screenMargin;
  const max = displayBounds[frame.along] + displayBounds[frame.length] - metrics.screenMargin - size;
  // The shoulder reaches the screen edge beyond the visible body. Nest the
  // button into that empty curve rather than measuring from the window edge.
  const inset = Math.round(metrics.shoulder * 0.7);
  const past = railBounds[frame.along] + railBounds[frame.length] - inset + metrics.refreshGap;
  // The floating action stays in line with the rail. The desktop can extend
  // past the work area (e.g. a Dock/taskbar inset); only the display edge clips it.
  return edgeRect(frame, {
    along: Math.max(min, Math.min(past, max)),
    across: railBounds[frame.across] + Math.round((railBounds[frame.depth] - size) / 2),
    length: size,
    depth: size
  });
}

function edgeDockRefreshCorridor(rail, button) {
  if (!rail || !button) return null;
  if (button.y >= rail.y + rail.height) return { x: button.x, y: rail.y + rail.height, width: button.width, height: button.y - rail.y - rail.height };
  if (button.y + button.height <= rail.y) return { x: button.x, y: button.y + button.height, width: button.width, height: rail.y - button.y - button.height };
  const x = Math.min(rail.x + rail.width, button.x + button.width);
  const right = Math.max(rail.x, button.x);
  return { x, y: button.y, width: Math.max(0, right - x), height: button.height };
}

// The strip the pointer has to reach to reveal the dock. `workArea` is the area the
// rail is attached to. A side taskbar puts space between its edge and the display's,
// which the strip spans, along the rail's full length: the target is the whole region
// the rail will occupy, not only the small peek handle. A taskbar along the top or
// bottom is in constant use, and resting on it must not open the dock, so there the
// strip stays inside.
function edgeDockTriggerBounds({ workArea, displayBounds, side, railBounds, metrics = EDGE_DOCK_METRICS }) {
  if (!workArea || !railBounds) return null;
  const frame = edgeDockFrame(side);
  const display = displayBounds || workArea;
  const edgeOf = (area) => (frame.outward > 0 ? area[frame.across] + area[frame.depth] : area[frame.across]);
  const reserved = Math.max(0, (edgeOf(display) - edgeOf(workArea)) * frame.outward);
  const inside = isHorizontalEdge(side) && reserved > 0;
  const inner = inside ? metrics.reservedTriggerDepth : metrics.triggerDepth;
  const depth = inner + (inside ? 0 : reserved);
  return edgeRect(frame, {
    along: railBounds[frame.along],
    across: frame.outward > 0 ? edgeOf(workArea) - inner : edgeOf(workArea) + inner - depth,
    length: railBounds[frame.length],
    depth
  });
}

// The trigger strip extended outward past the display edge. It only keeps an
// open rail; reaching it from the neighbouring display never reveals the rail.
function edgeDockOvershootBounds({ side, triggerBounds, metrics = EDGE_DOCK_METRICS }) {
  if (!triggerBounds) return null;
  const frame = edgeDockFrame(side);
  const reach = metrics.overshootDepth;
  return edgeRect(frame, {
    along: triggerBounds[frame.along],
    across: triggerBounds[frame.across] - (frame.outward > 0 ? 0 : reach),
    length: triggerBounds[frame.length],
    depth: triggerBounds[frame.depth] + reach
  });
}

function edgeDockCellAt(point, railBounds, cellCount, metrics = EDGE_DOCK_METRICS) {
  if (!rectContains(railBounds, point)) return null;
  const layout = railBounds.cells || edgeDockCellLayout(null, cellKindsFrom(null, cellCount), metrics);
  const frame = edgeDockFrame(layout.horizontal ? 'top' : 'right');
  // Only the band around the marks counts. The rail runs flush to the screen
  // edge, and a pointer parked against that edge is not pointing at a ring.
  const center = railBounds[frame.across] + railBounds[frame.depth] / 2;
  const reach = layout.horizontal ? layout.depth / 2 - metrics.padding : metrics.hitRadius;
  if (Math.abs(point[frame.across] - center) > reach) return null;
  const local = point[frame.along] - railBounds[frame.along];
  const count = Math.min(cellCount, layout.tops.length);
  for (let index = 0; index < count; index += 1) {
    // The gap after a cell belongs to it, so crossing between cells never
    // passes through a dead zone that would close and reopen the card.
    if (local >= layout.tops[index] && local < layout.tops[index] + layout.heights[index] + metrics.cellGap) return index;
  }
  return null;
}

// The card opens away from the edge. Its window carries the tail as well as the
// card, so it is deeper than the card by the tail length; the tail tip points at
// the cell's centre even when the card itself had to be clamped to stay on
// screen. `tailY` or `tailX` is the tip's place along the card.
function edgeDockBubbleBounds({ railBounds, cellIndex, height, anchorHeight = height, workArea, side, metrics = EDGE_DOCK_METRICS }) {
  if (!railBounds || !workArea || !Number.isInteger(cellIndex)) return null;
  const frame = edgeDockFrame(side);
  const horizontal = isHorizontalEdge(side);
  const cardHeight = Math.max(40, Math.round(Number(height) || 0));
  const layout = railBounds.cells || edgeDockCellLayout(null, cellKindsFrom(null, cellIndex + 1), metrics, side);
  const start = layout.tops[cellIndex] ?? layout.tops[layout.tops.length - 1];
  const cellCenter = railBounds[frame.along] + start + (layout.heights[cellIndex] ?? metrics.cellHeight) / 2;
  const length = horizontal ? metrics.bubbleWidth : cardHeight;
  const depth = (horizontal ? cardHeight : metrics.bubbleWidth) + metrics.bubbleTail;
  const min = workArea[frame.along] + metrics.screenMargin;
  const max = workArea[frame.along] + workArea[frame.length] - length - metrics.screenMargin;
  const centered = horizontal ? length : Math.max(40, Math.round(Number(anchorHeight) || 0));
  const along = Math.round(Math.max(min, Math.min(max, cellCenter - centered / 2)));
  const across = frame.outward > 0
    ? railBounds[frame.across] - metrics.bubbleGap - depth
    : railBounds[frame.across] + railBounds[frame.depth] + metrics.bubbleGap;
  const bounds = edgeRect(frame, { along, across: Math.round(across), length, depth });
  return {
    // A thin rail beside the menu bar can end above the bar's own bottom.
    ...bounds, y: Math.max(workArea.y, bounds.y),
    [horizontal ? 'tailX' : 'tailY']: Math.round(cellCenter - along)
  };
}

// Places a held rail without changing the axis it runs along: flush with one of
// the two edges parallel to it when the grab point brings it near (`snaps`), free
// on both axes otherwise. Grab offsets are in DIPs from the rail's top-left corner, so
// dragging never recentres it. Turning onto another edge is cornerPassage.js's.
function edgeDockPlacementForDrop({ workArea, pointer, side = 'right', metrics = EDGE_DOCK_METRICS, grabOffsetX, grabOffsetY, cellCount, cellKinds, snaps = true }) {
  if (!workArea || !pointer) return null;
  const frame = edgeDockFrame(side);
  const horizontal = isHorizontalEdge(side);
  const layout = edgeDockCellLayout(workArea, cellKindsFrom(cellKinds, cellCount), metrics, side);
  const length = Math.min(layout.length, Math.max(0, workArea[frame.length] - metrics.screenMargin * 2));
  const size = edgeRect(frame, { along: 0, across: 0, length, depth: layout.depth });
  const grab = {
    x: Number(grabOffsetX ?? (horizontal ? 0 : layout.depth / 2)) || 0,
    y: Number(grabOffsetY ?? (horizontal ? layout.depth / 2 : 0)) || 0
  };
  const fraction = (axis, extent, whenFixed) => {
    const travel = workArea[extent] - size[extent] - metrics.screenMargin * 2;
    if (travel <= 0) return whenFixed;
    return Math.max(0, Math.min(1, (pointer[axis] - grab[axis] - workArea[axis] - metrics.screenMargin) / travel));
  };
  const near = pointer[frame.across] < workArea[frame.across] + workArea[frame.depth] / 2;
  const nearest = horizontal ? (near ? 'top' : 'bottom') : (near ? 'left' : 'right');
  const start = pointer[frame.across] - grab[frame.across] - workArea[frame.across];
  const snapped = snaps && (start <= EDGE_DOCK_SNAP || start >= workArea[frame.depth] - layout.depth - EDGE_DOCK_SNAP);
  if (snapped) return { side: nearest, offset: fraction(frame.along, frame.length, EDGE_DOCK_DEFAULT_OFFSET), floatingX: null };
  return { side: nearest, offset: fraction('y', 'height', EDGE_DOCK_DEFAULT_OFFSET), floatingX: fraction('x', 'width', 0) };
}

// Pointer intent state machine. `tick` takes one cursor observation and returns
// the effects to apply; it never schedules timers itself, so a poll loop (or a
// test) drives time explicitly.
function createEdgeDockIntent(timing = EDGE_DOCK_TIMING) {
  const state = {
    revealed: false,
    pinned: false,
    // Always-visible mode: the rail never retracts; only the card comes and goes.
    always: false,
    dwellSince: null,
    leaveSince: null,
    cell: null,
    candidate: null,
    candidateSince: null
  };

  function reset() {
    state.dwellSince = null;
    state.leaveSince = null;
    state.cell = null;
    state.candidate = null;
    state.candidateSince = null;
  }

  function tick(input = {}, now = Date.now()) {
    const effects = [];
    if (input.dragging) {
      state.leaveSince = null;
      return effects;
    }
    if (!state.revealed) {
      if (input.inTrigger || input.inPeek || input.inWake) {
        if (state.dwellSince === null) state.dwellSince = now;
        const delay = input.inPeek ? Math.min(60, timing.revealDelayMs) : timing.revealDelayMs;
        if (now - state.dwellSince >= delay) {
          state.revealed = true;
          reset();
          effects.push({ type: 'reveal' });
        }
      } else {
        state.dwellSince = null;
      }
      return effects;
    }

    const inside = Boolean(input.inRail || input.inBubble || input.inCorridor || input.inTrigger);
    if (inside) {
      state.leaveSince = null;
    } else if (!state.pinned && !state.always) {
      if (state.leaveSince === null) state.leaveSince = now;
      if (now - state.leaveSince >= timing.hideDelayMs) {
        state.revealed = false;
        const hadBubble = state.cell !== null;
        reset();
        if (hadBubble) effects.push({ type: 'bubble', cell: null });
        effects.push({ type: 'retract' });
        return effects;
      }
    }

    if (input.inRail && Number.isInteger(input.cellIndex)) {
      if (input.cellIndex === state.cell) {
        state.candidate = null;
        state.candidateSince = null;
      } else if (state.cell !== null) {
        state.cell = input.cellIndex;
        state.candidate = null;
        state.candidateSince = null;
        effects.push({ type: 'bubble', cell: state.cell });
      } else {
        if (state.candidate !== input.cellIndex) {
          state.candidate = input.cellIndex;
          state.candidateSince = now;
        }
        if (now - state.candidateSince >= timing.bubbleDelayMs) {
          state.cell = input.cellIndex;
          state.candidate = null;
          state.candidateSince = null;
          effects.push({ type: 'bubble', cell: state.cell });
        }
      }
    } else if (!input.inRail && !input.inBubble && !input.inCorridor) {
      state.candidate = null;
      state.candidateSince = null;
      // A pinned or always-visible dock keeps the rail but lets the card go
      // once the pointer has clearly left, so it never covers content.
      const holdsRail = state.pinned || state.always;
      if (holdsRail && state.cell !== null && state.leaveSince === null) {
        state.leaveSince = now;
      }
      if (holdsRail && state.cell !== null && now - state.leaveSince >= timing.hideDelayMs) {
        state.cell = null;
        effects.push({ type: 'bubble', cell: null });
      }
    }
    return effects;
  }

  function reveal({ pinned = false } = {}) {
    const effects = [];
    state.pinned = pinned;
    if (!state.revealed) {
      state.revealed = true;
      reset();
      effects.push({ type: 'reveal' });
    }
    return effects;
  }

  function togglePin() {
    if (!state.revealed) return reveal({ pinned: true });
    state.pinned = !state.pinned;
    state.leaveSince = null;
    return [];
  }

  function retract() {
    const effects = [];
    if (!state.revealed) return effects;
    if (state.always) {
      state.pinned = false;
      if (state.cell !== null) {
        state.cell = null;
        effects.push({ type: 'bubble', cell: null });
      }
      return effects;
    }
    const hadBubble = state.cell !== null;
    state.revealed = false;
    state.pinned = false;
    reset();
    if (hadBubble) effects.push({ type: 'bubble', cell: null });
    effects.push({ type: 'retract' });
    return effects;
  }

  function setAlways(always) {
    state.always = always === true;
    if (state.always && !state.revealed) {
      state.revealed = true;
      reset();
      return [{ type: 'reveal' }];
    }
    return [];
  }

  // A click opens a cell's bubble directly, without the hover intent delay.
  function focusCell(index) {
    state.cell = Number.isInteger(index) ? index : null;
    state.candidate = null;
    state.candidateSince = null;
    state.leaveSince = null;
  }

  // The cell list can shrink under an open bubble when a provider disappears.
  function clampCell(cellCount) {
    if (state.cell !== null && state.cell >= cellCount) {
      state.cell = null;
      return [{ type: 'bubble', cell: null }];
    }
    return [];
  }

  return {
    tick,
    reveal,
    retract,
    togglePin,
    setAlways,
    focusCell,
    clampCell,
    snapshot: () => ({ ...state })
  };
}

module.exports = {
  EDGE_DOCK_DEFAULT_OFFSET,
  EDGE_DOCK_METRICS,
  EDGE_DOCK_MODES,
  EDGE_DOCK_CUSTOM_SCALE,
  EDGE_DOCK_SIDES,
  EDGE_DOCK_SIZES,
  EDGE_DOCK_SNAP,
  EDGE_DOCK_TIMING,
  createEdgeDockIntent,
  edgeDockBubbleBounds,
  edgeDockCellAt,
  edgeDockCellLayout,
  edgeDockFrame,
  edgeDockCorridorBounds,
  edgeDockDefaultOffset,
  edgeDockEdges,
  edgeDockFittingScale,
  edgeDockHandleBounds,
  edgeDockHandleZones,
  edgeDockOvershootBounds,
  edgeDockPeekBounds,
  edgeDockPlacementForDrop,
  edgeDockPollDelay,
  edgeDockRailBounds,
  edgeDockRefreshBounds,
  edgeDockRefreshCorridor,
  edgeDockScale,
  edgeDockBubbleScale,
  normalizeEdgeDockBubbleSize,
  edgeDockTriggerBounds,
  normalizeEdgeDockCustomScale,
  normalizeEdgeDockDisplayId,
  normalizeEdgeDockDisplayPlacements,
  normalizeEdgeDockFloatingX,
  normalizeEdgeDockMode,
  normalizeEdgeDockOffset,
  normalizeSavedEdgeDockOffset,
  loadSavedEdgeDockOffset,
  normalizeEdgeDockSide,
  edgeDockSideForMode,
  normalizeEdgeDockSize,
  normalizeEdgeDockTriggerRange,
  isHorizontalEdge,
  railLength,
  reversedCellLayout,
  rectContains,
  scaledEdgeDockMetrics,
  unionRect
};
