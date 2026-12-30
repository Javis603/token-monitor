// @ts-check
'use strict';

// Carrying a held rail round a corner of the screen, as pure geometry. The four
// edges are one clockwise line (createBorderTrack), and a rail is a strip of
// material on it: whatever has passed the corner lies on the next edge, the rest
// still on the one before. The point under the pointer is what fixes how much
// that is, so a grabbed cell stays in the hand all the way round.
//
// Everything drawn between two resting rails is a "pose": the outline as a fixed
// list of points, plus the centre and size of every cell, in screen DIPs. A pose is
// only ever painted. What moves is either a rail bent round a corner, by how far
// round it is (cornerPose), or a straight one, by its box (RailBody): points taken
// straight from one outline to another at right angles to it would cross.

const { EDGE_DOCK_SNAP, edgeDockFrame, edgeDockPlacementForDrop, isHorizontalEdge, reversedCellLayout } = require('./geometry');

/** @typedef {'top' | 'right' | 'bottom' | 'left'} Edge */
/** @typedef {'topRight' | 'bottomRight' | 'bottomLeft' | 'topLeft'} Corner */
/** @typedef {{ x: number, y: number }} Point */
/** @typedef {{ x: number, y: number, width: number, height: number }} Rect */
/** @typedef {{ tops: number[], heights: number[], length: number, depth: number, compact: boolean }} Layout */
/** @typedef {{ shoulder: number, railRadius: number, screenMargin: number, scale?: number }} Metrics */
/** @typedef {{ layout: Layout, metrics: Metrics, scale: number }} Rail */
/** @typedef {{ vertical: Rail, horizontal: Rail }} Rails */
/** `caption` and `figure` are how much of a cell's small and main text shows.
 * @typedef {{ x: number, y: number, scale: number, caption: number, figure: number }} PoseCell */
/** @typedef {{ points: Point[], cells: PoseCell[] }} Pose */
/** @typedef {{ corner: Corner, turn: number, entry: Edge }} Passage */
/**
 * A straight rail, or whatever box it is on its way through: `length` along its axis
 * and `depth` across it, about its middle. `base` is the long side its shoulders are
 * on, -1 for the top or the right; `floating` is 1 for a rounded box and 0 for a rail
 * with its whole shoulders, `cap` how round that box is. The shoulders are part of
 * `length` either way. Cells are placed from the middle, `text` is how much of
 * their text shows.
 * @typedef {{ x: number, y: number, horizontal: boolean, base: 1 | -1, length: number, depth: number,
 *   shoulder: number, radius: number, cap: number, floating: number, text: number,
 *   cells: { along: number, across: number, scale: number }[] }} RailBody
 */

// Clockwise, each corner between the edge that ends there and the one it starts.
/** @type {Readonly<Record<Corner, readonly [Edge, Edge]>>} */
const CORNERS = Object.freeze({
  topRight: Object.freeze(/** @type {const} */ (['top', 'right'])),
  bottomRight: Object.freeze(/** @type {const} */ (['right', 'bottom'])),
  bottomLeft: Object.freeze(/** @type {const} */ (['bottom', 'left'])),
  topLeft: Object.freeze(/** @type {const} */ (['left', 'top']))
});

// A quarter circle's control distance from the corner, as in shapes.js.
const ARC = 0.448;
// How much of a flat end its shoulder's curve takes, as in shapes.js.
const SPREAD = 0.53;
// Neighbouring cells face each other across the bend rather than along it, so they
// need more room there than the curve between them measures: the share of its
// length that counts, and how far a cell draws in as it goes round. Its caption
// fades meanwhile, since the next cell's mark swings through where it would be.
const BEND_SPREAD = 0.7;
const BEND_SHRINK = 0.2;
// How much of a rail, in shoulders, is round the corner by the time it is fully
// bent. Lower opens the cells out sooner, before the first two can bunch up in the
// bend; higher starts and ends the turn more gently.
const BEND_REACH = 1.2;
const CURVE_STEPS = 24;
// How many points draw one rounded corner of an outline.
const CORNER_POINTS = 15;
// How fast the edge a pointer is leaving stops counting once it is past the
// corner. Higher holds the cell closer; lower turns the corner more evenly.
const CORNER_FALLOFF = 2;
// How close the pointer itself has to come to an edge a floating rail does not
// already run along for letting go to put the rail there.
const TURN_REACH = 40;
// A rail let go there gathers into a small box against its new edge and springs out
// along it. As shares of the way: when it starts to gather and is done, when it has
// reached the edge, and when it starts to grow and to draw its shoulders.
const REFLOW = Object.freeze({ gather: 0.12, gathered: 0.62, touch: 0.45, grow: 0.23, shoulders: 0.6 });
const REFLOW_SPRING = Object.freeze({ speed: 7, damping: 0.82 });
// Text is gone before the next ring is drawn over it, and back once it has its new room.
const REFLOW_TEXT = Object.freeze({ out: 0.26, back: 0.64 });
// A ring as drawn at full size, with the least room between two of them.
const RING_PITCH = 45;
// Nobody turns a corner squarely. A rail already going round one is let go this
// much further in than from a straight edge, so cutting across keeps hold of it.
const CORNER_SLACK = 64;
// A compact rail draws a 34px ring where a full one draws 42 (dock.css).
const COMPACT_SCALE = 34 / 42;

/** Whether the reading order (top to bottom, left to right) runs clockwise. @param {string} side */
function readsClockwise(side) {
  return side === 'top' || side === 'right';
}

/** @param {number} value */
const unit = (value) => Math.max(0, Math.min(1, value));
/** @param {number} value */
const smooth = (value) => { const t = unit(value); return t * t * (3 - 2 * t); };
/** @param {number} from @param {number} to @param {number} t */
const between = (from, to, t) => from + (to - from) * t;

/**
 * The border of `area` as one clockwise line from its top-left corner.
 * @param {Rect} area
 */
function createBorderTrack(area) {
  const { x, y, width, height } = area;
  const perimeter = 2 * (width + height);
  /** @type {Record<Edge, number>} */
  const starts = { top: 0, right: width, bottom: width + height, left: 2 * width + height };
  /** @param {string} edge */
  const length = (edge) => (isHorizontalEdge(edge) ? width : height);
  /** @param {number} position */
  const wrap = (position) => ((position % perimeter) + perimeter) % perimeter;

  /**
   * The point `run` clockwise along an edge and `depth` in from it.
   * @param {Edge} edge @param {number} run @param {number} depth @returns {Point}
   */
  function pointOn(edge, run, depth) {
    if (edge === 'top') return { x: x + run, y: y + depth };
    if (edge === 'right') return { x: x + width - depth, y: y + run };
    if (edge === 'bottom') return { x: x + width - run, y: y + height - depth };
    return { x: x + depth, y: y + height - run };
  }

  return {
    perimeter,
    wrap,
    length,
    pointOn,
    /** @param {Corner} corner */
    cornerPosition: (corner) => starts[CORNERS[corner][1]],
    /** The border position nearest a point on `edge`. @param {Edge} edge @param {Point} point */
    position(edge, point) {
      const run = edge === 'top' ? point.x - x : edge === 'right' ? point.y - y
        : edge === 'bottom' ? x + width - point.x : y + height - point.y;
      return wrap(starts[edge] + Math.max(0, Math.min(length(edge), run)));
    },
    /** The edge a border position is on, and how far clockwise along it. @param {number} position */
    place(position) {
      const at = wrap(position);
      const edge = /** @type {Edge} */ (at < width ? 'top' : at < width + height ? 'right'
        : at < 2 * width + height ? 'bottom' : 'left');
      return { edge, run: at - starts[edge] };
    },
    /** How far in from `edge` a point is. @param {Edge} edge @param {Point} point */
    depth(edge, point) {
      return edge === 'top' ? point.y - y : edge === 'right' ? x + width - point.x
        : edge === 'bottom' ? y + height - point.y : point.x - x;
    }
  };
}

/** The corner at one end of an edge. @param {Edge} edge @param {boolean} atEnd clockwise end @returns {Corner} */
function cornerOf(edge, atEnd) {
  const found = Object.entries(CORNERS).find(([, edges]) => edges[atEnd ? 0 : 1] === edge);
  return /** @type {Corner} */ (found?.[0]);
}

/**
 * Where the pointer is on the border near a corner: negative before it, positive
 * after. Nearest-edge projection jumps across the corner's diagonal, by twice the
 * pointer's distance from the edge; here the farther edge gives way with distance,
 * so well clear of the corner the reading is exact.
 * @param {ReturnType<typeof createBorderTrack>} track @param {Corner} corner @param {Point} pointer
 */
function cornerReading(track, corner, pointer) {
  const [before, after] = CORNERS[corner];
  // Distance from one edge is distance from the corner along the other.
  const alongBefore = Math.max(0, track.depth(after, pointer));
  const alongAfter = Math.max(0, track.depth(before, pointer));
  if (alongBefore === alongAfter) return 0;
  const ratio = Math.min(alongBefore, alongAfter) / Math.max(alongBefore, alongAfter);
  const other = Math.min(alongBefore, alongAfter) * ratio ** CORNER_FALLOFF;
  return alongAfter > alongBefore ? alongAfter - other : other - alongBefore;
}

// ---- The rail as material --------------------------------------------------

/** Both ends of every cell, and of the rail, along one layout. @param {Layout} layout */
function breakpoints(layout) {
  const points = [0];
  const order = layout.tops.map((_, index) => index).sort((a, b) => layout.tops[a] - layout.tops[b]);
  for (const index of order) points.push(layout.tops[index], layout.tops[index] + layout.heights[index]);
  points.push(layout.length);
  return points;
}

/** @param {number[]} points @param {number} index fractional, extrapolated past either end */
function valueAt(points, index) {
  const low = Math.max(0, Math.min(points.length - 2, Math.floor(index)));
  return points[low] + (points[low + 1] - points[low]) * (index - low);
}

/**
 * Where along a rail it is held, as a place among its cells rather than a
 * distance, so it means the same spot on an edge that spaces them differently.
 * @param {Layout} layout @param {number} offset
 */
function grabIndex(layout, offset) {
  const points = breakpoints(layout);
  const value = Math.max(0, Math.min(layout.length, offset));
  for (let index = 0; index < points.length - 1; index += 1) {
    if (value <= points[index + 1]) {
      const span = points[index + 1] - points[index];
      return index + (span > 0 ? (value - points[index]) / span : 0);
    }
  }
  return points.length - 1;
}

/** The distance along a layout a grab index stands for. @param {Layout} layout @param {number} index @param {boolean} reversed */
function grabOffset(layout, index, reversed = false) {
  const points = breakpoints(layout);
  const offset = valueAt(points, Math.min(points.length - 1, index));
  return reversed ? layout.length - offset : offset;
}

/** @param {Rails} rails @param {string} edge */
const railOn = (rails, edge) => (isHorizontalEdge(edge) ? rails.horizontal : rails.vertical);

/**
 * A rail laid over a corner. `turn` is the place along the rail that sits at the
 * corner, measured clockwise from its own start: its whole length and beyond is a
 * rail still before the corner, zero and below one entirely past it.
 * @param {ReturnType<typeof createBorderTrack>} track @param {Corner} corner @param {Rails} rails @param {boolean} clockwise
 */
function createWrap(track, corner, rails, clockwise) {
  const [first, second] = CORNERS[corner];
  const a = railOn(rails, first);
  const b = railOn(rails, second);
  /** @param {Layout} layout */
  const clockwisePoints = (layout) => {
    const points = breakpoints(layout);
    return clockwise ? points : points.map((point) => layout.length - point).reverse();
  };
  const pointsA = clockwisePoints(a.layout);
  const pointsB = clockwisePoints(b.layout);
  // The two edges can space the cells differently. Their mean is a length that
  // moves evenly on both.
  const points = pointsA.map((value, index) => (value + pointsB[index]) / 2);
  const total = points[points.length - 1];
  const last = points.length - 1;

  /** @param {number} turn */
  function indexOf(turn) {
    let index = 0;
    while (index < last - 1 && turn > points[index + 1]) index += 1;
    const span = points[index + 1] - points[index];
    return index + (span > 0 ? (turn - points[index]) / span : 0);
  }
  /** Lengths before the corner on A and up to it on B; slope one past either end. @param {number} turn */
  function lengthsAt(turn) {
    if (turn <= 0) return { onA: turn, onB: turn };
    if (turn >= total) return { onA: a.layout.length + turn - total, onB: b.layout.length + turn - total };
    const index = indexOf(turn);
    return { onA: valueAt(pointsA, index), onB: valueAt(pointsB, index) };
  }

  // The line the cells follow: their own depth in from each edge, taking the
  // corner in a curve that starts no sooner than the first cell of a rail that
  // has only just reached it, so a cell leaves its edge exactly where it stood.
  const depthA = a.layout.depth / 2;
  const depthB = b.layout.depth / 2;
  const zoneA = Math.max(a.metrics.shoulder * 2, depthB + 1);
  const zoneB = Math.max(b.metrics.shoulder * 2, depthA + 1);
  /** @param {number} run @param {number} depth */
  const onA = (run, depth) => track.pointOn(first, track.length(first) - run, depth);
  /** @param {number} run @param {number} depth */
  const onB = (run, depth) => track.pointOn(second, run, depth);
  const curve = [
    onA(zoneA, depthA), onA(zoneA - (zoneA - depthB) * 0.8, depthA),
    onB(zoneB - (zoneB - depthA) * 0.8, depthB), onB(zoneB, depthB)
  ];
  /** @param {number} t @returns {Point} */
  function curveAt(t) {
    const u = 1 - t;
    const [p0, p1, p2, p3] = curve;
    /** @param {'x' | 'y'} axis */
    const at = (axis) => u * u * u * p0[axis] + 3 * u * u * t * p1[axis] + 3 * u * t * t * p2[axis] + t * t * t * p3[axis];
    return { x: at('x'), y: at('y') };
  }
  // Distances along the curve, so cells go round it at an even speed.
  const travelled = [0];
  for (let step = 1; step <= CURVE_STEPS; step += 1) {
    const from = curveAt((step - 1) / CURVE_STEPS);
    const to = curveAt(step / CURVE_STEPS);
    travelled.push(travelled[step - 1] + Math.hypot(to.x - from.x, to.y - from.y));
  }
  const curveLength = travelled[CURVE_STEPS];
  /** @param {number} reading signed border distance from the corner @returns {Point} */
  function centreline(reading) {
    if (reading <= -zoneA) return onA(-reading, depthA);
    if (reading >= zoneB) return onB(reading, depthB);
    const target = (reading + zoneA) / (zoneA + zoneB) * curveLength;
    let step = 1;
    while (step < CURVE_STEPS && travelled[step] < target) step += 1;
    return curveAt((step - 1 + (target - travelled[step - 1]) / (travelled[step] - travelled[step - 1])) / CURVE_STEPS);
  }

  // The middle of a bent strip travels less far round the corner than the border
  // does. Without making that up the cells would bunch together in the bend, so
  // the body is bent along its middle and its outside stretches, as far as there
  // is a bend at all: at either end of the passage the rail is exactly itself.
  const bendLength = (a.metrics.shoulder + b.metrics.shoulder) * BEND_REACH;
  /** @param {number} turn */
  function bendAt(turn) {
    const { onA: before, onB: passed } = lengthsAt(turn);
    const ease = (/** @type {number} */ value) => (unit(value) + smooth(value)) / 2;
    return ease(before / bendLength) * ease((b.layout.length - passed) / bendLength);
  }
  /** Material distance from the corner to border distance. @param {number} distance @param {number} bend */
  function stretch(distance, bend) {
    const half = curveLength * BEND_SPREAD / 2;
    const zone = distance < 0 ? zoneA : zoneB;
    const size = Math.abs(distance);
    const bent = size <= half ? size * zone / half : size + zone - half;
    return Math.sign(distance) * (size + (bent - size) * bend);
  }
  /** Border reading of a place along the rail. @param {number} place @param {number} turn @param {number} bend */
  function readingOf(place, turn, bend = bendAt(turn)) {
    const here = lengthsAt(place);
    const corner = lengthsAt(turn);
    return stretch(place <= turn ? here.onA - corner.onA : here.onB - corner.onB, bend);
  }

  return {
    first, second, a, b, total, onA, onB, zoneA, zoneB, centreline, bendAt, readingOf,
    placeOf: (/** @type {number} */ index) => valueAt(points, clockwise ? index : last - index),
    /**
     * The turn that puts a held place under the pointer.
     * @param {number} held @param {number} reading
     */
    solve(held, reading) {
      // More of the rail before the corner always means the held place reads
      // lower, so the turn is found by halving.
      const reach = Math.abs(reading) + total + zoneA + zoneB;
      let low = -reach;
      let high = total + reach;
      for (let step = 0; step < 48; step += 1) {
        const middle = (low + high) / 2;
        if (readingOf(held, middle) > reading) low = middle;
        else high = middle;
      }
      return (low + high) / 2;
    }
  };
}

// ---- Where a held rail goes ------------------------------------------------

/**
 * One cursor reading of a drag. Attached, the rail slides along the whole border
 * and wraps a corner it overlaps; away from every edge it floats, keeping the
 * axis it had. `side` is always the edge a release would commit to, and `offset`
 * a resting place on it, so a rail is never saved half way round.
 *
 * A floating rail near an edge across its axis stays as it is in the hand; `ghost` is
 * the place on that edge a release puts it. `edges` is what it attaches to and
 * `workArea` where it may rest floating. `at` is where it is held meanwhile, given
 * only when that is outside.
 *
 * `reversed` says the cells run against the reading order. Two of the corners
 * turn it over, and the cells keep it while the rail is held.
 * @param {{
 *   workArea: Rect, edges?: Rect, pointer: Point, rails: Rails, kinds: string[], wraps?: boolean,
 *   from: { side: string, floating: boolean, reversed?: boolean, entry?: string },
 *   grab: { index: number, across: number | null, horizontal: boolean }
 * }} input `grab.across` is in DIPs from the rail's left or top.
 * @returns {{ side: string, offset: number, floatingX: number | null, reversed: boolean, passage?: Passage,
 *   ghost?: { side: Edge, offset: number }, at?: Point }}
 */
function edgeDockDragPlacement({ workArea, edges = workArea, pointer, rails, kinds, from, grab, wraps = true }) {
  const track = createBorderTrack(edges);
  const reversed = from.reversed === true;
  const horizontal = isHorizontalEdge(from.side);
  /** Held this far across a rail on `edge`. @param {string} edge */
  const heldAcross = (edge) => {
    const { depth } = railOn(rails, edge).layout;
    return grab.across !== null && isHorizontalEdge(edge) === grab.horizontal ? grab.across : depth / 2;
  };
  /** Gap between `edge` and the rail as held. @param {Edge} edge */
  const gapFrom = (edge) => {
    const { depth } = railOn(rails, edge).layout;
    const across = heldAcross(edge);
    return track.depth(edge, pointer) - (edgeDockFrame(edge).outward > 0 ? depth - across : across);
  };
  const nearest = /** @type {Edge[]} */ (['top', 'right', 'bottom', 'left'])
    .sort((a, b) => track.depth(a, pointer) - track.depth(b, pointer));
  const near = nearest.filter((edge) => (isHorizontalEdge(edge) === horizontal || !from.floating)
    && gapFrom(edge) <= EDGE_DOCK_SNAP + (from.entry ? CORNER_SLACK : 0));

  /** Going from edge to edge turns the clock direction of the reading order. @param {string} side */
  const reversedOn = (side) => (!from.floating && isHorizontalEdge(side) !== horizontal
    && readsClockwise(side) !== readsClockwise(from.side) ? !reversed : reversed);

  /** The place along `edge` with the held cell nearest the pointer. @param {Edge} edge */
  const restingOffset = (edge) => {
    const { layout, metrics: { screenMargin } } = railOn(rails, edge);
    const axis = isHorizontalEdge(edge) ? 'x' : 'y';
    const travel = track.length(edge) - layout.length - screenMargin * 2;
    return travel > 0 ? unit((pointer[axis] - grabOffset(layout, grab.index, reversed) - edges[axis] - screenMargin) / travel) : 0;
  };

  if (!near.length) {
    const rail = railOn(rails, from.side);
    const along = grabOffset(rail.layout, grab.index, reversed);
    const across = heldAcross(from.side);
    const held = { x: horizontal ? along : across, y: horizontal ? across : along };
    const placed = /** @type {NonNullable<ReturnType<typeof edgeDockPlacementForDrop>>} */ (edgeDockPlacementForDrop({
      workArea, pointer, side: from.side, cellKinds: kinds, metrics: /** @type {any} */ (rail.metrics),
      cellCount: kinds.length, grabOffsetX: held.x, grabOffsetY: held.y, snaps: false
    }));
    const { screenMargin } = rail.metrics;
    const size = horizontal ? { x: rail.layout.length, y: rail.layout.depth } : { x: rail.layout.depth, y: rail.layout.length };
    /** @param {Rect} area @returns {Point} */
    const within = (area) => ({
      x: Math.round(Math.max(area.x + screenMargin, Math.min(area.x + area.width - size.x - screenMargin, pointer.x - held.x))),
      y: Math.round(Math.max(area.y + screenMargin, Math.min(area.y + area.height - size.y - screenMargin, pointer.y - held.y)))
    });
    const at = within(edges);
    const rest = within(workArea);
    const target = nearest.find((edge) => from.floating && isHorizontalEdge(edge) !== horizontal && track.depth(edge, pointer) <= TURN_REACH);
    return {
      ...placed, reversed,
      ...(at.x !== rest.x || at.y !== rest.y ? { at } : {}),
      ...(target ? { ghost: { side: target, offset: restingOffset(target) } } : {})
    };
  }

  const attached = near.includes(/** @type {Edge} */ (from.side)) && !from.floating ? /** @type {Edge} */ (from.side) : near[0];
  const clockwise = readsClockwise(attached) !== reversedOn(attached);
  const entry = from.floating ? attached : from.entry || from.side;

  /** @param {Corner} corner */
  const placeAt = (corner) => {
    const wrap = createWrap(track, corner, rails, clockwise);
    const { screenMargin } = wrap.a.metrics;
    const reading = cornerReading(track, corner, pointer);
    const turn = wrap.solve(wrap.placeOf(grab.index), reading);
    const wrapped = turn > -screenMargin && turn < wrap.total + screenMargin;
    const fromSecond = entry === wrap.second;
    // A release lands on the edge most of the rail is on, or on the new one once
    // the pointer has clearly gone round: a rail dragged by its trailing end is
    // still on its way there.
    const passed = turn < wrap.total / 2;
    const second = !wrapped ? turn <= 0 : fromSecond
      ? passed && reading > -wrap.b.layout.depth : passed || reading > wrap.a.layout.depth;
    const side = second ? wrap.second : wrap.first;
    const { layout } = second ? wrap.b : wrap.a;
    const travel = track.length(side) - layout.length - screenMargin * 2;
    const gap = wrapped ? screenMargin : second ? -turn : turn - wrap.total;
    const fraction = travel > 0 ? unit((gap - screenMargin) / travel) : 0;
    return {
      wrapped,
      placement: {
        side,
        // The gap is measured from the corner, the offset from the reading start.
        offset: readsClockwise(side) === second ? fraction : 1 - fraction,
        floatingX: null,
        reversed: reversedOn(side),
        ...(wrapped && wraps ? { passage: { corner, turn, entry: fromSecond ? wrap.second : wrap.first } } : {})
      }
    };
  };

  // The corner the pointer is nearer decides first; a long rail can overlap the
  // one at the other end of its edge instead.
  const run = track.position(attached, pointer) - track.position(attached, track.pointOn(attached, 0, 0));
  const corner = cornerOf(attached, run > track.length(attached) / 2);
  const placed = placeAt(corner);
  if (placed.wrapped) return placed.placement;
  const side = /** @type {Edge} */ (placed.placement.side);
  const opposite = placeAt(cornerOf(side, corner !== cornerOf(side, true)));
  return opposite.wrapped ? opposite.placement : placed.placement;
}

// ---- Poses -----------------------------------------------------------------

// The turn every rounded corner of a rail makes, drawn at radius 1: `along` is the
// distance covered both ways, from -1 to 1, and `after` the part of it that is
// already past the corner.
const TURN = Array.from({ length: CORNER_POINTS }, (_, index) => turnAt(index / (CORNER_POINTS - 1)));

/** @param {number} t */
function turnAt(t) {
  const past = (/** @type {number} */ at) => 3 * (1 - at) * at * at * ARC + at * at * at;
  return { along: past(t) - past(1 - t), after: past(t) };
}

/**
 * Distance covered past a corner of this radius, `at` from the corner along the
 * path. `ease` turns evenly instead of as an arc: arcs that overlap bend hardest at
 * their ends, which shows as a facet.
 * @param {number} at @param {number} radius @param {number} ease
 */
function pastCorner(at, radius, ease) {
  if (at <= -radius) return 0;
  if (at >= radius) return at;
  let low = 0;
  let high = 1;
  for (let step = 0; step < 24; step += 1) {
    const middle = (low + high) / 2;
    if (turnAt(middle).along * radius < at) low = middle;
    else high = middle;
  }
  const arc = turnAt((low + high) / 2).after;
  const across = (at / radius + 1) / 2;
  return between(arc, across * across * (2 + 2 * across - across * across) / 3, ease) * radius;
}

/**
 * One end of a rail as [distance in from its tip, distance in from the edge]: the
 * four points of the shoulder's curve, then the rounded inner corner of
 * shapes.js's rail, blended toward its floating capsule.
 * @param {Metrics} metrics @param {number} depth @param {number} length @param {number} floating
 * @param {number} round how round the capsule is at most
 */
function railEnd(metrics, depth, length, floating = 0, round = Infinity) {
  const s = Math.max(0, Math.min(metrics.shoulder, length / 2));
  const spread = Math.min(depth * SPREAD, depth - metrics.railRadius);
  const r = Math.max(0, Math.min(metrics.railRadius, (length - 2 * s) / 2, depth - spread));
  const cap = Math.min(depth / 2, (length - 2 * s) / 2, round);
  const corner = (/** @type {number} */ radius) => TURN.map(({ along, after }) => [
    s + after * radius, depth - (after - along) * radius
  ]);
  const attached = [[0, 0], [s * 0.76, 0], [s, depth * 0.25], [s, spread], ...corner(r)];
  const capsule = [[s + cap, 0], [s + cap * ARC, 0], [s, cap * ARC], [s, cap], ...corner(cap)];
  return attached.map(([run, inward], index) => [
    run + (capsule[index][0] - run) * floating, inward + (capsule[index][1] - inward) * floating
  ]);
}

/** @param {Rail} rail */
const visualScale = (rail) => rail.scale * (rail.layout.compact ? COMPACT_SCALE : 1);

/**
 * A resting or floating rail as a body. `side` names which way it faces.
 * @param {{ rect: Rect, side: string, rail: Rail, floating?: number }} input `rail.layout` in its painted order.
 * @returns {RailBody}
 */
function straightRail({ rect, side, rail, floating = 0 }) {
  const horizontal = isHorizontalEdge(side);
  const length = horizontal ? rect.width : rect.height;
  const depth = horizontal ? rect.height : rect.width;
  return {
    x: rect.x + rect.width / 2,
    y: rect.y + rect.height / 2,
    horizontal,
    base: readsClockwise(side) ? -1 : 1,
    length,
    depth,
    shoulder: rail.metrics.shoulder,
    radius: rail.metrics.railRadius,
    cap: depth / 2,
    floating,
    text: 1,
    cells: rail.layout.tops.map((top, index) => ({ along: top + rail.layout.heights[index] / 2 - length / 2, across: 0, scale: visualScale(rail) }))
  };
}

/** @param {RailBody} body @returns {Pose} */
function bodyPose({ x, y, horizontal, base, length, depth, shoulder, radius, cap, floating, text, cells }) {
  const own = createBorderTrack({ x: -length / 2, y: -depth / 2, width: length, height: depth });
  const edge = base < 0 ? 'top' : 'bottom';
  const end = railEnd({ shoulder, railRadius: radius, screenMargin: 0 }, depth, length, floating, cap);
  const middle = own.pointOn(edge, length / 2, depth);
  /** A quarter turn at most, and that one exact. @param {Point} point @returns {Point} */
  const placed = (point) => (horizontal ? { x: x + point.x, y: y + point.y } : { x: x - point.y, y: y + point.x });
  return {
    points: [
      ...end.map(([run, inward]) => own.pointOn(edge, run, inward)),
      ...TURN.map(() => middle),
      ...end.map(([run, inward]) => own.pointOn(edge, length - run, inward)),
      own.pointOn(edge, length / 2, 0)
    ].map(placed),
    cells: cells.map((cell) => ({ ...placed({ x: cell.along, y: cell.across }), scale: cell.scale, caption: text, figure: text }))
  };
}

/** @param {Parameters<typeof straightRail>[0]} input @returns {Pose} */
function railPose(input) {
  return bodyPose(straightRail(input));
}

/**
 * The same rounded box, named along the other axis. @param {RailBody} body
 * @param {number} shoulder of the rail it is on its way to @returns {RailBody}
 */
function crossed(body, shoulder) {
  return {
    ...body,
    horizontal: !body.horizontal,
    length: body.depth + shoulder * 2,
    depth: body.length - body.shoulder * 2,
    shoulder,
    floating: 1,
    cells: body.cells.map(({ along, across, scale }) => (body.horizontal
      ? { along: across, across: -along, scale } : { along: -across, across: along, scale }))
  };
}

/** From 0 to exactly 1, a little past it on the way. @param {number} t */
function springOut(t) {
  const at = unit(t);
  const { speed, damping } = REFLOW_SPRING;
  const swing = speed * Math.sqrt(1 - damping * damping);
  return 1 - Math.exp(-damping * speed * at) * (Math.cos(swing * at) + damping * speed / swing * Math.sin(swing * at)) * (1 - at ** 4);
}

/**
 * A straight rail on its way from one place to another, `t` of the time in. Onto
 * the other axis it never turns: its box draws in to the edge it is going to, then
 * springs out along it, and the shoulders come once it is against that edge. The
 * rings cross to their places inside the box without touching, and the text waits.
 * @param {RailBody} from @param {RailBody} to @param {number} t @returns {RailBody}
 */
function reflowBody(from, to, t) {
  if (from.horizontal === to.horizontal) {
    const move = 1 - (1 - unit(t)) ** 3;
    // Shoulders on opposite sides change over while there are none.
    const across = from.base !== to.base && from.floating < 1 && to.floating < 1 ? smooth(1 - Math.abs(2 * move - 1)) : 0;
    return {
      ...blend(from, to, move, move),
      x: between(from.x, to.x, move),
      y: between(from.y, to.y, move),
      // A capsule has none on either side, so it takes the ones it is going to or has had.
      base: from.floating < 1 && (to.floating === 1 || move < 0.5) ? from.base : to.base,
      floating: Math.max(between(from.floating, to.floating, move), across),
      text: between(from.text, to.text, move)
    };
  }
  // One still on an edge lets go of it first.
  const lift = from.floating < 1 ? 0.25 : 0;
  if (t < lift) return { ...from, floating: between(from.floating, 1, smooth(t / lift)) };
  const at = unit((t - lift) / (1 - lift));
  const start = crossed(from, to.shoulder);
  const gather = smooth((at - REFLOW.gather) / (REFLOW.gathered - REFLOW.gather));
  const grow = springOut((at - REFLOW.grow) / (1 - REFLOW.grow));
  const body = blend(start, to, grow, gather);
  // Its side toward the edge goes there first, and stays.
  const [across, along] = to.horizontal ? /** @type {const} */ (['y', 'x']) : /** @type {const} */ (['x', 'y']);
  const outward = to.horizontal ? to.base : -to.base;
  /** @param {RailBody} box */
  const sideOf = (box) => box[across] + outward * box.depth / 2;
  const touch = between(sideOf(start), sideOf(to), smooth(at / REFLOW.touch));
  const shown = Math.max(1 - smooth(at / REFLOW_TEXT.out), smooth((at - REFLOW_TEXT.back) / (1 - REFLOW_TEXT.back)));
  return {
    ...body,
    base: to.base,
    [across]: touch - outward * body.depth / 2,
    [along]: between(start[along], to[along], Math.min(1, grow)),
    floating: between(1, to.floating, smooth((at - REFLOW.shoulders) / (1 - REFLOW.shoulders))),
    text: Math.min(1, shown * between(from.text, to.text, at)),
    cells: apart(body.cells)
  };
}

/**
 * The sizes and cells between two bodies on one axis, by how far along and across it.
 * @param {RailBody} from @param {RailBody} to @param {number} along @param {number} across @returns {RailBody}
 */
function blend(from, to, along, across) {
  return {
    ...to,
    length: between(from.length, to.length, along),
    depth: between(from.depth, to.depth, across),
    shoulder: between(from.shoulder, to.shoulder, along),
    radius: between(from.radius, to.radius, along),
    cap: between(from.cap, to.cap, across),
    cells: to.cells.map((cell, index) => {
      const old = from.cells[index] ?? cell;
      return { along: between(old.along, cell.along, along), across: between(old.across, cell.across, across), scale: between(old.scale, cell.scale, unit(along)) };
    })
  };
}

/**
 * The box around a straight rail in several consecutive frames, for a material that has
 * to hold the cells of whichever of them is on screen. The last one says which way it
 * faces; one that faced another way is only a box to it.
 * @param {RailBody[]} frames oldest first @returns {RailBody}
 */
function bodyAround(frames) {
  const last = frames[frames.length - 1];
  const bodies = frames.map((body) => {
    if (body.horizontal !== last.horizontal) return crossed(body, last.shoulder);
    return body.base === last.base ? body : { ...body, floating: 1 };
  });
  const [along, across] = last.horizontal ? /** @type {const} */ (['x', 'y']) : /** @type {const} */ (['y', 'x']);
  /** @param {'x' | 'y'} axis @param {(body: RailBody) => number} half */
  const span = (axis, half) => [Math.min(...bodies.map((body) => body[axis] - half(body))), Math.max(...bodies.map((body) => body[axis] + half(body)))];
  const run = span(along, (body) => body.length / 2 - body.shoulder);
  const thick = span(across, (body) => body.depth / 2);
  return {
    ...last,
    [along]: (run[0] + run[1]) / 2,
    [across]: (thick[0] + thick[1]) / 2,
    length: run[1] - run[0] + last.shoulder * 2,
    depth: thick[1] - thick[0],
    cap: Math.min(...bodies.map((body) => body.cap)),
    radius: Math.min(...bodies.map((body) => body.radius)),
    floating: Math.min(...bodies.map((body) => body.floating))
  };
}

/** Cells drawn just small enough that no ring touches the next. @param {RailBody['cells']} cells */
function apart(cells) {
  const fit = cells.slice(1).reduce((least, cell, index) => Math.min(least,
    Math.hypot(cell.along - cells[index].along, cell.across - cells[index].across) / (RING_PITCH * cell.scale)), 1);
  return cells.map((cell) => ({ ...cell, scale: cell.scale * fit }));
}

/**
 * The outline of a rail bent round a corner, as [distance along the first edge,
 * distance along the second] from the corner of the screen. One edge's distance is
 * the depth from the other.
 *
 * Its inner side is a flight of steps: down the first arm's flat end, back along
 * its inner side, down the second arm's and back along that one's flat end. Every
 * step is rounded by the same turn, laid over its neighbours', so an arm that
 * barely stands out is a slight swell of the other's side and the outline never
 * doubles back on itself, however short an arm is.
 *
 * An arm shorter than the other is thick has no inner side to show. Until then the
 * other rail's own end folds up against the new edge, and once it is flush with it
 * the arm's shoulder grows out of that edge.
 * @param {{ reach: number, gap: number, rail: Rail }[]} arms how far each tip is
 *   from the corner, and how far a rail that is not round it stops short of it.
 * @returns {[number, number][][]} the first end, the elbow, and the second end.
 */
function bentOutline(arms) {
  const depths = arms.map(({ rail }) => rail.layout.depth);
  const shoulders = arms.map(({ rail }) => rail.metrics.shoulder);
  const own = arms.map(({ rail }) => rail.metrics.railRadius);
  const wide = (shoulders[0] + shoulders[1]) / 2;
  // Where each arm starts to stand out from the other. A rail of one or two cells
  // can be too short for either to: it fills out until one does.
  const clear = [depths[1] + shoulders[0], depths[0] + shoulders[1]];
  const short = Math.max(0, Math.min(clear[0] - arms[0].reach, clear[1] - arms[1].reach));
  const reach = arms.map((arm) => arm.reach + short);
  const beyond = reach.map((value, side) => Math.max(0, value - clear[side]));
  // Beside another arm, that is. With none this one is the rail itself.
  const beside = beyond.map((_, side) => unit(beyond[1 - side] / shoulders[1 - side]));
  // The first of it only widens the shoulder, so that an arm comes out of the edge
  // and goes back into it as one curve rather than as a step and a curve.
  const steps = beyond.map((value, side) => value * between(1, smooth(value / (shoulders[side] * 1.3)), beside[side]));
  // Steps that overlap are rounded alike, which keeps their turns in order and the
  // swell even on both sides. Any that stand clear are the rail's plain arcs.
  const overlap = steps.map((value, side) => value / (own[side] + wide));
  const ease = Math.max(...overlap.map((value, side) => beside[side] * smooth(value / 0.12) * smooth((1.8 - value) / 0.6)));
  const eased = overlap.map((value) => ease * smooth((1.8 - value) / 0.6));
  const even = Math.min(wide, ...depths.map((depth) => depth * (1 - SPREAD)));
  const radii = own.map((value, side) => between(value, even, eased[side]));
  let fillet = between(wide, even, ease);
  for (const side of [0, 1]) fillet = Math.max(radii[side] - steps[side], Math.min(radii[side] + steps[side], fillet));

  // Distances along the steps, from the first edge to the second.
  const elbowAt = depths[0] + steps[0];
  const length = elbowAt + steps[1] + depths[1];
  /** @param {number} at @returns {[number, number]} */
  const inner = (at) => {
    const down = at - pastCorner(at - depths[0], radii[0], eased[0]) + pastCorner(at - elbowAt, fillet, ease)
      - pastCorner(at - elbowAt - steps[1], radii[1], eased[1]);
    return [depths[1] + steps[0] - (at - down), down];
  };

  // From 0 to 1 as the end folds flush with the edge, then as the shoulder grows.
  const folded = reach.map((value, side) => unit(value / depths[1 - side]));
  const grown = reach.map((value, side) => unit((value - depths[1 - side]) / shoulders[side]));
  /** How far a step's rounding runs into the arm before the next takes over. @param {number} side @param {number} radius */
  const share = (side, radius) => radius * Math.min(1, steps[side] / (radii[side] + fillet));

  /** @type {number[]} */
  const limits = [];
  const ends = arms.map((_, side) => {
    const other = 1 - side;
    const depth = depths[side];
    const { rail, gap } = arms[other];
    // The other rail's own end, laid along its inner side once it is flush.
    const laid = railEnd(rail.metrics, depths[other], rail.layout.length);
    const flush = Math.min(depth, depth + steps[0] + steps[1] - radii[other]);
    const corner = depth - radii[side];
    const until = depth + between(radii[side], share(side, radii[side]), grown[other]);
    const standing = [0, 0, depth * 0.25, Math.min(depth * SPREAD, corner), ...TURN.map(({ along }) => between(corner, until, (along + 1) / 2))];
    const flare = Math.max(0, reach[side] - depths[other] - steps[side]);
    return laid.map(([run, inward], index) => {
      const at = between(inward / depths[other] * flush, standing[index], grown[side]);
      limits[side] = between(run + gap, at, folded[side]);
      if (index < 2 && folded[side] === 1) {
        const tip = reach[side] - flare * 0.76 * index;
        return /** @type {[number, number]} */ (side ? [0, tip] : [tip, 0]);
      }
      const from = side ? [run + gap, inward] : [inward, run + gap];
      const to = inner(side ? length - at : at);
      return /** @type {[number, number]} */ ([between(from[0], to[0], folded[side]), between(from[1], to[1], folded[side])]);
    });
  });

  // The elbow keeps to the stretch the two ends leave it. Beside a folded end that
  // is the straight side of the other arm.
  const span = [elbowAt - share(0, fillet), elbowAt + share(1, fillet)]
    .map((at) => Math.max(limits[0], Math.min(length - limits[1], at)));
  return [ends[0], TURN.map(({ along }) => inner(span[0] + (span[1] - span[0]) * (along + 1) / 2)), ends[1]];
}

/**
 * The rail bent round a corner, as one body. Each arm keeps the rail's own curved
 * end at its far end.
 * @param {{ workArea: Rect, corner: Corner, turn: number, rails: Rails, clockwise: boolean }} input
 *   `clockwise` is whether the cells, in reading order, run clockwise.
 * @returns {Pose}
 */
function cornerPose({ workArea, corner, turn, rails, clockwise }) {
  const track = createBorderTrack(workArea);
  const wrap = createWrap(track, corner, rails, clockwise);
  const { a, b, onA, total } = wrap;
  const bend = wrap.bendAt(turn);
  const fillet = (a.metrics.shoulder + b.metrics.shoulder) / 2;
  // None of the bend's drawing in before there is a bend, so both ends match the
  // rail that is handed over there.
  const engaged = smooth(Math.min(turn, total - turn) / (fillet * 1.6));
  const order = a.layout.tops.map((_, index) => cellIndex(a.layout, index));
  const cells = a.layout.tops.map((_, index) => {
    // A cell's middle is half way between its two ends among the breakpoints,
    // which are in reading order.
    const place = wrap.placeOf(order[index] * 2 + 1.5);
    const reading = wrap.readingOf(place, turn, bend);
    const size = visualScale(a) + (visualScale(b) - visualScale(a)) * unit((reading + wrap.zoneA) / (wrap.zoneA + wrap.zoneB));
    const drawn = engaged * smooth((1 - Math.abs(wrap.readingOf(place, turn, 0)) / (fillet * 2.8)) * 1.6);
    // A readout is all text, wider than a ring: dimmed, two can pass in the bend.
    return { ...wrap.centreline(reading), scale: size * (1 - BEND_SHRINK * drawn), caption: 1 - drawn, figure: 1 - 0.65 * drawn };
  });
  // Each tip is as far beyond its nearest cell as at rest. Cells take the corner
  // inside the curve of the border, so there the tip has to lead them.
  const arms = [a, b].map((rail, side) => {
    const tip = Math.max(0, side ? wrap.readingOf(total, turn, bend) : -wrap.readingOf(0, turn, bend));
    const gap = Math.max(0, side ? -turn : turn - total);
    if (!cells.length) return { reach: tip, gap, rail };
    const nth = (side === 0) === clockwise ? 0 : cells.length - 1;
    const index = order.indexOf(nth);
    const middle = rail.layout.tops[index] + rail.layout.heights[index] / 2;
    const lead = track.depth(side ? wrap.first : wrap.second, cells[index]) + (nth ? rail.layout.length - middle : middle);
    return {
      reach: tip + Math.max(0, lead - tip) * smooth(tip / (side ? a : b).layout.depth),
      gap,
      rail
    };
  });
  const [start, elbow, finish] = bentOutline(arms);
  return {
    points: [...start, ...elbow, ...finish, [0, 0]].map(([run, depth]) => onA(run, depth)),
    cells
  };
}

/** @param {Layout} layout @param {number} index */
function cellIndex(layout, index) {
  return layout.tops.filter((top) => top < layout.tops[index]).length;
}

/**
 * The pose's outline as shape commands relative to a window at `origin`.
 * @param {Pose} pose @param {Point} origin
 */
function poseCommands(pose, origin) {
  const p = pose.points.map((point) => [point.x - origin.x, point.y - origin.y]);
  const end = CORNER_POINTS + 4;
  /** @param {string} op @param {(number[])[]} points */
  const command = (op, points) => [op, ...points.flat()];
  const finish = p.slice(end + CORNER_POINTS, -1).reverse();
  const outline = [
    command('M', [p[0]]), command('C', p.slice(1, 4)),
    ...[...p.slice(4, end + CORNER_POINTS), ...finish.slice(0, CORNER_POINTS + 1)].map((point) => command('L', [point])),
    command('C', finish.slice(CORNER_POINTS + 1))
  ];
  return { closed: [...outline, command('L', [p[p.length - 1]]), ['Z']], outline };
}

/** A whole-pixel window holding every given rect or pose, kept inside `area`. @param {Rect} area @param {...(Rect | Pose)} contents */
function stageBounds(area, ...contents) {
  const xs = [];
  const ys = [];
  for (const content of contents) {
    if ('points' in content) for (const point of content.points) { xs.push(point.x); ys.push(point.y); }
    else { xs.push(content.x, content.x + content.width); ys.push(content.y, content.y + content.height); }
  }
  const x = Math.max(area.x, Math.floor(Math.min(...xs)));
  const y = Math.max(area.y, Math.floor(Math.min(...ys)));
  return {
    x, y,
    width: Math.min(area.x + area.width, Math.ceil(Math.max(...xs))) - x,
    height: Math.min(area.y + area.height, Math.ceil(Math.max(...ys))) - y
  };
}

/**
 * The one window a whole corner passage fits in, so it is resized only on the way
 * in and out. It stays anchored to the corner the rail is turning round.
 * @param {{ workArea: Rect, corner: Corner, rails: Rails }} input
 */
function cornerStage({ workArea, corner, rails }) {
  const track = createBorderTrack(workArea);
  const [first, second] = CORNERS[corner];
  /** @param {string} edge */
  const reach = (edge) => {
    const { layout, metrics } = railOn(rails, edge);
    return Math.min(track.length(edge), layout.length + metrics.shoulder * 2 + metrics.screenMargin);
  };
  const ends = [track.pointOn(first, track.length(first) - reach(first), 0), track.pointOn(second, reach(second), 0)];
  const at = track.pointOn(second, 0, 0);
  const x = Math.min(at.x, ends[0].x, ends[1].x);
  const y = Math.min(at.y, ends[0].y, ends[1].y);
  return stageBounds(workArea, {
    x, y, width: Math.max(at.x, ends[0].x, ends[1].x) - x, height: Math.max(at.y, ends[0].y, ends[1].y) - y
  });
}

/** The turn at which a passage has landed on `side`, at the rail's resting margin. @param {{ corner: Corner, side: string, rails: Rails }} input */
function landedTurn({ corner, side, rails }) {
  const [first, second] = CORNERS[corner];
  const { screenMargin } = railOn(rails, first).metrics;
  const total = (railOn(rails, first).layout.length + railOn(rails, second).layout.length) / 2;
  return side === first ? total + screenMargin : -screenMargin;
}

/**
 * The straight rail a passage starts from, or lands as, on one edge of its corner.
 * @param {{ workArea: Rect, corner: Corner, side: Edge, rails: Rails, clockwise: boolean }} input
 * @returns {RailBody}
 */
function landedBody({ workArea, corner, side, rails, clockwise }) {
  const rail = railOn(rails, side);
  const { layout, metrics } = rail;
  const track = createBorderTrack(workArea);
  const run = side === CORNERS[corner][1] ? metrics.screenMargin : track.length(side) - metrics.screenMargin - layout.length;
  const ends = [track.pointOn(side, run, 0), track.pointOn(side, run + layout.length, layout.depth)];
  const x = Math.min(ends[0].x, ends[1].x);
  const y = Math.min(ends[0].y, ends[1].y);
  return straightRail({
    rect: { x, y, width: Math.abs(ends[0].x - ends[1].x), height: Math.abs(ends[0].y - ends[1].y) },
    side, rail: { ...rail, layout: readsClockwise(side) === clockwise ? layout : reversedCellLayout(layout) }
  });
}

module.exports = {
  CORNERS,
  bodyAround,
  bodyPose,
  cornerPose,
  cornerReading,
  cornerStage,
  createBorderTrack,
  edgeDockDragPlacement,
  grabIndex,
  grabOffset,
  landedBody,
  landedTurn,
  poseCommands,
  railPose,
  readsClockwise,
  reflowBody,
  stageBounds,
  straightRail
};
