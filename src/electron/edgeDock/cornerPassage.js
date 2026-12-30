// @ts-check
'use strict';

// Carrying a held rail round a corner of the screen, as pure geometry. The four
// edges are one clockwise line (createBorderTrack), and a rail is a strip of
// material on it: whatever has passed the corner lies on the next edge, the rest
// still on the one before. The point under the pointer is what fixes how much
// that is, so a grabbed cell stays in the hand all the way round.
//
// Everything drawn between two resting rails is a "pose": the outline as a fixed
// list of points, plus the centre and size of every cell, in screen DIPs. Every
// outline has the same points in the same order, so a corner, an edge and a
// floating capsule can all be blended into one another as a single body.

const { EDGE_DOCK_SNAP, edgeDockFrame, edgeDockPlacementForDrop, isHorizontalEdge } = require('./geometry');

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
// Neighbouring cells face each other across the bend rather than along it, so they
// need more room there than the curve between them measures: the share of its
// length that counts, and how far a cell draws in as it goes round. Its caption
// fades meanwhile, since the next cell's mark swings through where it would be.
const BEND_SPREAD = 0.7;
const BEND_SHRINK = 0.2;
const CURVE_STEPS = 24;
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

/** The edge along the other axis whose reading order runs the same way round. @param {string} side @returns {Edge} */
function turnedEdge(side) {
  return /** @type {Edge} */ ({ right: 'top', top: 'right', left: 'bottom', bottom: 'left' }[side] || 'top');
}

/** @param {number} value */
const unit = (value) => Math.max(0, Math.min(1, value));
/** @param {number} value */
const smooth = (value) => { const t = unit(value); return t * t * (3 - 2 * t); };
/** @param {Point} a @param {Point} b @param {number} t @returns {Point} */
const mix = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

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
  const bendLength = (a.metrics.shoulder + b.metrics.shoulder) * 2.7;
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

/**
 * One end of a rail as [distance in from its tip, distance in from the edge]:
 * the shoulder, the flat end and the rounded inner corner of shapes.js's rail,
 * blended toward its floating capsule.
 * @param {Metrics} metrics @param {number} depth @param {number} length @param {number} floating
 */
function railEnd(metrics, depth, length, floating = 0) {
  const s = Math.max(0, Math.min(metrics.shoulder, length / 2));
  const spread = Math.min(depth * 0.53, depth - metrics.railRadius);
  const r = Math.max(0, Math.min(metrics.railRadius, (length - 2 * s) / 2, depth - spread));
  const cap = Math.min(depth / 2, (length - 2 * s) / 2);
  const attached = [[0, 0], [s * 0.76, 0], [s, depth * 0.25], [s, spread], [s, depth - r],
    [s, depth - r * ARC], [s + r * ARC, depth], [s + r, depth]];
  const capsule = [[s + cap, 0], [s + cap * ARC, 0], [s, cap * ARC], [s, cap], [s, depth - cap],
    [s, depth - cap * ARC], [s + cap * ARC, depth], [s + cap, depth]];
  return attached.map(([run, inward], index) => [
    run + (capsule[index][0] - run) * floating, inward + (capsule[index][1] - inward) * floating
  ]);
}

/** @param {Rail} rail */
const visualScale = (rail) => rail.scale * (rail.layout.compact ? COMPACT_SCALE : 1);

/**
 * A resting or floating rail as a pose. `side` names which way it faces, and with
 * it which end is the clockwise one; a capsule can be given either.
 * @param {{ rect: Rect, side: string, rail: Rail, floating?: number }} input `rail.layout` in its painted order.
 * @returns {Pose}
 */
function railPose({ rect, side, rail, floating = 0 }) {
  const frame = edgeDockFrame(side);
  const length = rect[/** @type {'width' | 'height'} */ (frame.length)];
  const depth = rect[/** @type {'width' | 'height'} */ (frame.depth)];
  const own = createBorderTrack(rect);
  const edge = /** @type {Edge} */ (side);
  const end = railEnd(rail.metrics, depth, length, floating);
  const middle = own.pointOn(edge, length / 2, depth);
  return {
    points: [
      ...end.map(([run, inward]) => own.pointOn(edge, run, inward)),
      middle, middle, middle, middle,
      ...end.map(([run, inward]) => own.pointOn(edge, length - run, inward)),
      own.pointOn(edge, length / 2, 0)
    ],
    cells: rail.layout.tops.map((top, index) => {
      const along = top + rail.layout.heights[index] / 2;
      return {
        ...(isHorizontalEdge(side)
          ? { x: rect.x + along, y: rect.y + depth / 2 } : { x: rect.x + depth / 2, y: rect.y + along }),
        scale: visualScale(rail),
        caption: 1
      };
    })
  };
}

/**
 * The rail bent round a corner, as one body. Each arm keeps the rail's own curved
 * end at its far end. An arm too short to stand out from the other is the other's
 * end still, swinging round into the new edge as it grows, so nothing about the
 * outline changes in a step.
 * @param {{ workArea: Rect, corner: Corner, turn: number, rails: Rails, clockwise: boolean }} input
 *   `clockwise` is whether the cells, in reading order, run clockwise.
 * @returns {Pose}
 */
function cornerPose({ workArea, corner, turn, rails, clockwise }) {
  const track = createBorderTrack(workArea);
  const wrap = createWrap(track, corner, rails, clockwise);
  const { a, b, onA, onB, total } = wrap;
  const bend = wrap.bendAt(turn);
  const before = Math.max(0, -wrap.readingOf(0, turn, bend));
  const after = Math.max(0, wrap.readingOf(total, turn, bend));
  const gapA = Math.max(0, turn - total);
  const gapB = Math.max(0, -turn);
  const fillet = (a.metrics.shoulder + b.metrics.shoulder) / 2;
  const endA = railEnd(a.metrics, a.layout.depth, a.layout.length);
  const endB = railEnd(b.metrics, b.layout.depth, b.layout.length);
  const fullA = Math.min(a.layout.length, a.metrics.shoulder + a.metrics.railRadius + b.layout.depth + fillet);
  const fullB = Math.min(b.layout.length, b.metrics.shoulder + b.metrics.railRadius + a.layout.depth + fillet);
  const shareA = unit(before / fullA);
  const shareB = unit(after / fullB);
  /** @param {number} run @param {number} depth */
  const straightA = (run, depth) => onA(run + gapA, depth);
  /** @param {number} run @param {number} depth */
  const straightB = (run, depth) => onB(run + gapB, depth);
  const armA = Math.max(before, fullA);
  const armB = Math.max(after, fullB);
  const start = endA.map(([run, depth], index) => mix(straightB(endB[index][0], endB[index][1]), onA(armA - run, depth), shareA));
  const finish = endB.map(([run, depth], index) => mix(straightA(endA[index][0], endA[index][1]), onB(armB - run, depth), shareB));
  const innerA = straightA(endA[7][0], endA[7][1]);
  const innerB = straightB(endB[7][0], endB[7][1]);
  const elbow = [
    onA(b.layout.depth + fillet, a.layout.depth), onA(b.layout.depth + fillet * ARC, a.layout.depth),
    onB(a.layout.depth + fillet * ARC, b.layout.depth), onB(a.layout.depth + fillet, b.layout.depth)
  ].map((point) => ({
    x: point.x + (1 - shareB) * (innerA.x - point.x) + (1 - shareA) * (innerB.x - point.x),
    y: point.y + (1 - shareB) * (innerA.y - point.y) + (1 - shareA) * (innerB.y - point.y)
  }));
  // None of the bend's drawing in before there is a bend, so both ends match the
  // rail that is handed over there.
  const engaged = smooth(Math.min(turn, total - turn) / (fillet * 1.6));
  return {
    points: [...start, ...elbow, ...finish, onA(0, 0)],
    cells: a.layout.tops.map((_, index) => {
      // A cell's middle is half way between its two ends among the breakpoints,
      // which are in reading order.
      const place = wrap.placeOf(cellIndex(a.layout, index) * 2 + 1.5);
      const reading = wrap.readingOf(place, turn, bend);
      const size = visualScale(a) + (visualScale(b) - visualScale(a)) * unit((reading + wrap.zoneA) / (wrap.zoneA + wrap.zoneB));
      const drawn = engaged * smooth((1 - Math.abs(wrap.readingOf(place, turn, 0)) / (fillet * 2.8)) * 1.6);
      return { ...wrap.centreline(reading), scale: size * (1 - BEND_SHRINK * drawn), caption: 1 - drawn };
    })
  };
}

/** @param {Layout} layout @param {number} index */
function cellIndex(layout, index) {
  return layout.tops.filter((top) => top < layout.tops[index]).length;
}

/** @param {Pose} from @param {Pose} to @param {number} t @returns {Pose} */
function blendPoses(from, to, t) {
  return {
    points: to.points.map((point, index) => mix(from.points[index], point, t)),
    cells: to.cells.map((cell, index) => {
      const start = from.cells[index] || cell;
      return {
        ...mix(start, cell, t),
        scale: start.scale + (cell.scale - start.scale) * t,
        caption: start.caption + (cell.caption - start.caption) * t
      };
    })
  };
}

/**
 * The pose's outline as shape commands relative to a window at `origin`.
 * @param {Pose} pose @param {Point} origin
 */
function poseCommands(pose, origin) {
  const p = pose.points.map((point) => [point.x - origin.x, point.y - origin.y]);
  /** @param {string} op @param {...number} indexes */
  const command = (op, ...indexes) => [op, ...indexes.flatMap((index) => p[index])];
  const outline = [
    command('M', 0), command('C', 1, 2, 3), command('L', 4), command('C', 5, 6, 7),
    command('L', 8), command('C', 9, 10, 11),
    command('L', 19), command('C', 18, 17, 16), command('L', 15), command('C', 14, 13, 12)
  ];
  return { closed: [...outline, command('L', 20), ['Z']], outline };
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

module.exports = {
  CORNERS,
  blendPoses,
  cornerPose,
  cornerReading,
  cornerStage,
  createBorderTrack,
  edgeDockDragPlacement,
  grabIndex,
  grabOffset,
  landedTurn,
  poseCommands,
  railPose,
  readsClockwise,
  stageBounds,
  turnedEdge
};
