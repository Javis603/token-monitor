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
// round it is (cornerPose), or a straight one, by where it lies (RailBody): points
// taken straight from one outline to another at right angles to it would cross.

const { EDGE_DOCK_SNAP, edgeDockFrame, edgeDockPlacementForDrop, isHorizontalEdge, reversedCellLayout } = require('./geometry');

/** @typedef {'top' | 'right' | 'bottom' | 'left'} Edge */
/** @typedef {'topRight' | 'bottomRight' | 'bottomLeft' | 'topLeft'} Corner */
/** @typedef {{ x: number, y: number }} Point */
/** @typedef {{ x: number, y: number, width: number, height: number }} Rect */
/** @typedef {{ tops: number[], heights: number[], length: number, depth: number, compact: boolean }} Layout */
/** @typedef {{ shoulder: number, railRadius: number, screenMargin: number, scale?: number }} Metrics */
/** @typedef {{ layout: Layout, metrics: Metrics, scale: number }} Rail */
/** @typedef {{ vertical: Rail, horizontal: Rail }} Rails */
/** @typedef {{ x: number, y: number, scale: number, caption: number }} PoseCell */
/** @typedef {{ points: Point[], cells: PoseCell[] }} Pose */
/** @typedef {{ corner: Corner, turn: number, entry: Edge }} Passage */
/**
 * A straight rail lying at any angle. `angle` is its reading direction in degrees,
 * 0 along the top or bottom and 90 along a side; `base` is the long side its
 * shoulders are on, -1 for the one that is up at angle 0; `floating` is 1 for a
 * capsule and 0 for a rail with its whole shoulders. Cells are placed from its middle.
 * @typedef {{ x: number, y: number, angle: number, base: 1 | -1, length: number, depth: number,
 *   shoulder: number, radius: number, floating: number, cells: { along: number, scale: number }[] }} RailBody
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
// already run along before the rail turns onto it.
const TURN_REACH = 40;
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

/** The cell nearest a grab index. @param {number} index @param {number} count */
function grabbedCell(index, count) {
  return Math.max(0, Math.min(count - 1, Math.floor((index - 0.5) / 2)));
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
 * `reversed` says the cells run against the reading order. Two of the corners
 * turn it over, and the cells keep it while the rail is held.
 * @param {{
 *   workArea: Rect, pointer: Point, rails: Rails, kinds: string[], wraps?: boolean,
 *   from: { side: string, floating: boolean, reversed?: boolean, entry?: string },
 *   grab: { index: number, across: number | null, horizontal: boolean }
 * }} input `grab.across` is in DIPs from the rail's left or top.
 * @returns {{ side: string, offset: number, floatingX: number | null, reversed: boolean, passage?: Passage }}
 */
function edgeDockDragPlacement({ workArea, pointer, rails, kinds, from, grab, wraps = true }) {
  const track = createBorderTrack(workArea);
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
  const near = /** @type {Edge[]} */ (['top', 'right', 'bottom', 'left'])
    .filter((edge) => isHorizontalEdge(edge) === horizontal || !from.floating
      ? gapFrom(edge) <= EDGE_DOCK_SNAP + (from.entry ? CORNER_SLACK : 0) : track.depth(edge, pointer) <= TURN_REACH)
    .sort((a, b) => track.depth(a, pointer) - track.depth(b, pointer));

  /** Going from edge to edge turns the clock direction of the reading order. @param {string} side */
  const reversedOn = (side) => (!from.floating && isHorizontalEdge(side) !== horizontal
    && readsClockwise(side) !== readsClockwise(from.side) ? !reversed : reversed);

  if (!near.length) {
    const rail = railOn(rails, from.side);
    const along = grabOffset(rail.layout, grab.index, reversed);
    const across = heldAcross(from.side);
    const placed = edgeDockPlacementForDrop({
      workArea, pointer, side: from.side, cellKinds: kinds, metrics: /** @type {any} */ (rail.metrics),
      cellCount: kinds.length, grabOffsetX: horizontal ? along : across, grabOffsetY: horizontal ? across : along
    });
    return { .../** @type {NonNullable<typeof placed>} */ (placed), reversed };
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
 */
function railEnd(metrics, depth, length, floating = 0) {
  const s = Math.max(0, Math.min(metrics.shoulder, length / 2));
  const spread = Math.min(depth * SPREAD, depth - metrics.railRadius);
  const r = Math.max(0, Math.min(metrics.railRadius, (length - 2 * s) / 2, depth - spread));
  const cap = Math.min(depth / 2, (length - 2 * s) / 2);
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
  return {
    x: rect.x + rect.width / 2,
    y: rect.y + rect.height / 2,
    angle: horizontal ? 0 : 90,
    base: readsClockwise(side) ? -1 : 1,
    length,
    depth: horizontal ? rect.height : rect.width,
    shoulder: rail.metrics.shoulder,
    radius: rail.metrics.railRadius,
    floating,
    cells: rail.layout.tops.map((top, index) => ({ along: top + rail.layout.heights[index] / 2 - length / 2, scale: visualScale(rail) }))
  };
}

/** @param {number} angle in degrees @returns {Point} */
const direction = (angle) => ({ x: Math.cos(angle * Math.PI / 180), y: Math.sin(angle * Math.PI / 180) });

/** How far a body lies from the nearer of the two axes, from 0 to 1 at 45 degrees. @param {number} angle */
const tiltOf = (angle) => Math.abs(direction(angle * 2).y);

/**
 * Its size as drawn. Cells stay upright, and their corners reach further out of a
 * rail at an angle than of one that is square to them.
 * @param {RailBody} body
 */
const drawnSize = ({ angle, length, depth, shoulder }) => {
  const swell = shoulder * 2 / 7 * tiltOf(angle);
  return { length: length + swell, depth: depth + swell * tiltOf(angle) };
};

/** @param {RailBody} body @returns {Pose} */
function bodyPose(body) {
  const { length, depth } = drawnSize(body);
  const own = createBorderTrack({ x: -length / 2, y: -depth / 2, width: length, height: depth });
  const edge = body.base < 0 ? 'top' : 'bottom';
  const end = railEnd({ shoulder: body.shoulder, railRadius: body.radius, screenMargin: 0 }, depth, length, body.floating);
  const middle = own.pointOn(edge, length / 2, depth);
  const along = direction(body.angle);
  /** @param {Point} point @returns {Point} */
  const placed = (point) => ({ x: body.x + point.x * along.x - point.y * along.y, y: body.y + point.x * along.y + point.y * along.x });
  return {
    points: [
      ...end.map(([run, inward]) => own.pointOn(edge, run, inward)),
      ...TURN.map(() => middle),
      ...end.map(([run, inward]) => own.pointOn(edge, length - run, inward)),
      own.pointOn(edge, length / 2, 0)
    ].map(placed),
    cells: body.cells.map((cell) => ({ ...placed({ x: cell.along, y: 0 }), scale: cell.scale, caption: 1 }))
  };
}

/** @param {Parameters<typeof straightRail>[0]} input @returns {Pose} */
function railPose(input) {
  return bodyPose(straightRail(input));
}

/** How far to move a body's capsule for it to lie inside `area`. @param {RailBody} body @param {Rect} area @returns {Point} */
function shiftInto(body, area) {
  const { length, depth } = drawnSize(body);
  const radius = depth / 2;
  const reach = Math.max(0, length / 2 - body.shoulder - radius);
  const along = direction(body.angle);
  /** @param {number} at @param {number} half @param {number} low @param {number} high */
  const shift = (at, half, low, high) => Math.max(0, low - at + half) - Math.max(0, at + half - high);
  return {
    x: shift(body.x, Math.abs(along.x) * reach + radius, area.x, area.x + area.width),
    y: shift(body.y, Math.abs(along.y) * reach + radius, area.y, area.y + area.height)
  };
}

/**
 * A straight rail on its way from one place to another, `t` of the time in. Onto
 * the other axis it goes round as the capsule it is off every edge: it turns about
 * the cell it is held by, stays whole inside `area`, and only lying flat again does
 * it grow the shoulders that join it to an edge.
 * @param {RailBody} from @param {RailBody} to @param {number} t
 * @param {{ pivot?: number, area?: Rect }} [options] `pivot` is the index of the held cell.
 * @returns {RailBody}
 */
function turnBody(from, to, t, { pivot = -1, area } = {}) {
  const turning = Math.abs(to.angle - from.angle) > 0.5;
  const move = turning ? smooth(t / 0.75) : 1 - (1 - unit(t)) ** 3;
  const shape = turning ? smooth((t - 0.65) / 0.35) : move;
  const angle = between(from.angle, to.angle, move);
  // Shoulders on opposite sides change over while there are none.
  const across = from.base !== to.base && from.floating < 1 && to.floating < 1 ? smooth(1 - Math.abs(2 * shape - 1)) : 0;
  const cells = to.cells.map((cell, index) => ({
    along: between(from.cells[index]?.along ?? cell.along, cell.along, move),
    scale: between(from.cells[index]?.scale ?? cell.scale, cell.scale, move)
  }));
  /** @param {RailBody} body @param {{ along: number }[]} placed */
  const heldAt = (body, placed) => {
    const along = direction(body.angle);
    const reach = placed[pivot]?.along ?? 0;
    return { x: along.x * reach, y: along.y * reach };
  };
  const start = heldAt(from, from.cells);
  const finish = heldAt(to, to.cells);
  /** @type {RailBody} */
  const body = {
    x: between(from.x + start.x, to.x + finish.x, move),
    y: between(from.y + start.y, to.y + finish.y, move),
    angle,
    // A capsule has none on either side, so it takes the ones it is going to or has had.
    base: from.floating < 1 && (to.floating === 1 || shape < 0.5) ? from.base : to.base,
    length: between(from.length, to.length, move),
    depth: between(from.depth, to.depth, move),
    shoulder: between(from.shoulder, to.shoulder, move),
    radius: between(from.radius, to.radius, move),
    floating: Math.max(between(from.floating, to.floating, shape), across, smooth(tiltOf(angle) * 8)),
    cells
  };
  const held = heldAt(body, cells);
  body.x -= held.x;
  body.y -= held.y;
  if (area) {
    const shift = shiftInto(body, area);
    body.x += shift.x;
    body.y += shift.y;
  }
  return body;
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
    return { ...wrap.centreline(reading), scale: size * (1 - BEND_SHRINK * drawn), caption: 1 - drawn };
  });
  // Each tip is as far beyond its nearest cell as at rest. Cells take the corner
  // inside the curve of the border, so there the tip has to lead them.
  const arms = [a, b].map((rail, side) => {
    const nth = (side === 0) === clockwise ? 0 : cells.length - 1;
    const index = order.indexOf(nth);
    const middle = rail.layout.tops[index] + rail.layout.heights[index] / 2;
    const tip = Math.max(0, side ? wrap.readingOf(total, turn, bend) : -wrap.readingOf(0, turn, bend));
    const lead = track.depth(side ? wrap.first : wrap.second, cells[index]) + (nth ? rail.layout.length - middle : middle);
    return {
      reach: tip + Math.max(0, lead - tip) * smooth(tip / (side ? a : b).layout.depth),
      gap: Math.max(0, side ? -turn : turn - total),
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
  bodyPose,
  cornerPose,
  cornerReading,
  cornerStage,
  createBorderTrack,
  edgeDockDragPlacement,
  grabIndex,
  grabOffset,
  grabbedCell,
  landedBody,
  landedTurn,
  poseCommands,
  railPose,
  readsClockwise,
  stageBounds,
  straightRail,
  turnBody
};
