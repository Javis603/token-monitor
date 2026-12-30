// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  edgeDockCellLayout, edgeDockFittingScale, edgeDockRailBounds, isHorizontalEdge, reversedCellLayout, scaledEdgeDockMetrics
} = require('../../src/electron/edgeDock/geometry');
const {
  CORNERS, bodyAround, bodyPose, cornerPose, cornerReading, cornerStage, createBorderTrack, edgeDockDragPlacement, grabIndex, grabOffset,
  landedBody, landedTurn, poseCommands, railPose, readsClockwise, reflowBody, stageBounds, straightRail
} = require('../../src/electron/edgeDock/cornerPassage');
const { assertClearCells, assertWholeRail, crossesItself, depthInside } = require('./helpers/edgeDockSilhouette');
const { rasterizeMask } = require('../../src/electron/edgeDock/mask');
const { railCommands, toPolygons, toSvgPath } = require('../../src/electron/renderer/edgeDock/shapes');

/** @typedef {keyof typeof CORNERS} Corner */

// The second one lies up and to the left of the primary display.
const AREAS = [{ x: 0, y: 30, width: 2240, height: 1140 }, { x: -1920, y: -1055, width: 1920, height: 1025 }];
const KINDS = ['provider', 'provider', 'provider', 'provider', 'stat', 'stat'];
const corners = /** @type {Corner[]} */ (Object.keys(CORNERS));

/** @param {(typeof AREAS)[number]} workArea @param {string[]} kinds */
function railsFor(workArea, kinds = KINDS) {
  const along = (/** @type {string} */ side) => {
    const scale = edgeDockFittingScale({ workArea, cellKinds: kinds, cellCount: kinds.length, scale: 1, side });
    const metrics = /** @type {typeof import('../../src/electron/edgeDock/geometry').EDGE_DOCK_METRICS} */ (scaledEdgeDockMetrics(scale));
    return { scale, metrics, layout: edgeDockCellLayout(workArea, kinds, metrics, side) };
  };
  return { vertical: along('right'), horizontal: along('top') };
}

/** @param {{x: number, y: number}} a @param {{x: number, y: number}} b */
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

test('the border runs clockwise from the top left and wraps', () => {
  for (const area of AREAS) {
    const track = createBorderTrack(area);
    assert.equal(track.perimeter, 2 * (area.width + area.height));
    let position = 0;
    for (const edge of /** @type {const} */ (['top', 'right', 'bottom', 'left'])) {
      const length = track.length(edge);
      assert.deepEqual(track.place(position + 10), { edge, run: 10 });
      const point = track.pointOn(edge, 10, 5);
      assert.equal(track.depth(edge, point), 5);
      assert.equal(track.position(edge, point), position + 10);
      // The end of one edge is the start of the next.
      const next = track.place(position + length).edge;
      assert.deepEqual(track.pointOn(edge, length, 0), track.pointOn(next, 0, 0));
      position += length;
    }
    assert.deepEqual(track.place(-1), track.place(track.perimeter - 1));
    for (const corner of corners) assert.equal(track.place(track.cornerPosition(corner)).edge, CORNERS[corner][1]);
  }
});

test('the pointer reads continuously across a corner, even cutting across it', () => {
  const track = createBorderTrack(AREAS[0]);
  for (const corner of corners) {
    const [before, after] = CORNERS[corner];
    const start = track.pointOn(before, track.length(before) - 400, 40);
    const end = track.pointOn(after, 400, 40);
    let previous = cornerReading(track, corner, start);
    assert.ok(Math.abs(previous + 400) < 1);
    for (let step = 1; step <= 400; step += 1) {
      const t = step / 400;
      const reading = cornerReading(track, corner, { x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t });
      assert.ok(reading >= previous - 0.01 && reading - previous < 9, `${corner} step ${step}: ${previous} to ${reading}`);
      previous = reading;
    }
    assert.ok(Math.abs(previous - 400) < 1);
  }
});

test('a held place means the same spot among the cells of either axis and order', () => {
  const { vertical, horizontal } = railsFor(AREAS[0]);
  for (const [index, top] of vertical.layout.tops.entries()) {
    const held = grabIndex(vertical.layout, top + vertical.layout.heights[index] * 0.25);
    assert.equal(grabOffset(horizontal.layout, held), horizontal.layout.tops[index] + horizontal.layout.heights[index] * 0.25);
    const turned = reversedCellLayout(horizontal.layout);
    assert.equal(grabOffset(horizontal.layout, held, true), turned.tops[index] + turned.heights[index] * 0.75);
  }
});

/**
 * Drags a rail by its second cell along one edge, round the corner and along the next.
 * @param {{ workArea: (typeof AREAS)[number], corner: Corner, clockwise: boolean, kinds?: string[], wraps?: boolean, cut?: number }} input
 */
function carry({ workArea, corner, clockwise, kinds = KINDS, wraps = true, cut = 0 }) {
  const rails = railsFor(workArea, kinds);
  const track = createBorderTrack(workArea);
  const [first, second] = CORNERS[corner];
  const [from, to] = clockwise ? [first, second] : [second, first];
  const railOn = (/** @type {string} */ side) => (isHorizontalEdge(side) ? rails.horizontal : rails.vertical);
  const run = (/** @type {typeof first} */ edge, /** @type {number} */ gap) => track.pointOn(edge, edge === first ? track.length(edge) - gap : gap, railOn(edge).layout.depth / 2);
  const reach = 620;
  const path = [run(from, reach), run(from, railOn(to).layout.depth / 2 + cut), run(to, railOn(from).layout.depth / 2 + cut), run(to, reach)];
  const layout = railOn(from).layout;
  const grab = { index: grabIndex(layout, kinds.length ? layout.tops[1] + layout.heights[1] / 2 : layout.length / 2), across: layout.depth / 2, horizontal: isHorizontalEdge(from) };
  /** @type {{ side: string, floating: boolean, reversed: boolean, entry?: string }} */
  let state = { side: from, floating: false, reversed: false };
  const frames = [];
  for (let leg = 0; leg < 3; leg += 1) {
    const length = distance(path[leg], path[leg + 1]);
    for (let at = 0; at < length; at += 4) {
      const pointer = { x: path[leg].x + (path[leg + 1].x - path[leg].x) * at / length, y: path[leg].y + (path[leg + 1].y - path[leg].y) * at / length };
      const placed = edgeDockDragPlacement({ workArea, pointer, rails, kinds, from: state, grab, wraps });
      state = { side: placed.side, floating: placed.floatingX !== null, reversed: placed.reversed, entry: placed.passage?.entry };
      const rail = railOn(placed.side);
      const rect = /** @type {any} */ (edgeDockRailBounds({ workArea, side: placed.side, offset: placed.offset, floatingX: /** @type {any} */ (placed.floatingX), cellKinds: kinds, cellCount: kinds.length, metrics: rail.metrics }));
      const painted = placed.reversed ? reversedCellLayout(rail.layout) : rail.layout;
      const pose = placed.passage
        ? cornerPose({ workArea, corner: placed.passage.corner, turn: placed.passage.turn, rails, clockwise: readsClockwise(placed.side) !== placed.reversed })
        : railPose({ rect, side: placed.side, rail: { ...rail, layout: painted }, floating: placed.floatingX === null ? 0 : 1 });
      frames.push({ pointer, placed, pose });
    }
  }
  return { frames, from, to, rails };
}

for (const corner of corners) for (const clockwise of [true, false]) {
  test(`a held rail goes round ${corner} ${clockwise ? 'clockwise' : 'counter-clockwise'} as one body, in the hand`, () => {
    for (const workArea of AREAS) {
      const { frames, from, to } = carry({ workArea, corner, clockwise });
      assert.equal(frames[0].placed.side, from);
      const last = frames[frames.length - 1].placed;
      assert.equal(last.side, to);
      assert.equal(last.passage, undefined, 'the passage ends once the rail has gone round');
      // Two corners join edges that read in opposite clock directions.
      assert.equal(last.reversed, readsClockwise(from) !== readsClockwise(to));
      assert.ok(frames.some(({ placed }) => placed.passage));
      for (const [index, { pointer, placed, pose }] of frames.entries()) {
        assert.equal(placed.floatingX, null, 'never comes loose on the way');
        assert.ok(placed.offset >= 0 && placed.offset <= 1);
        assert.ok(distance(pose.cells[1], pointer) < 34, `frame ${index}: the held cell is ${distance(pose.cells[1], pointer)} away`);
        for (const point of pose.points) {
          assert.ok(point.x >= workArea.x - 0.01 && point.x <= workArea.x + workArea.width + 0.01
            && point.y >= workArea.y - 0.01 && point.y <= workArea.y + workArea.height + 0.01, `frame ${index} stays on its display`);
        }
        if (!index) continue;
        // Entering, going round and leaving are all one motion: nothing jumps.
        const before = frames[index - 1].pose;
        for (const [cell, { x, y }] of pose.cells.entries()) assert.ok(distance({ x, y }, before.cells[cell]) < 16, `frame ${index}: cell ${cell} jumped`);
      }
    }
  });
}

test('cutting a corner keeps hold of the rail, and pulling well clear of it lets go', () => {
  const { frames } = carry({ workArea: AREAS[0], corner: 'topRight', clockwise: false, cut: 60 });
  assert.ok(frames.every(({ placed }) => placed.floatingX === null));

  const workArea = AREAS[0];
  const rails = railsFor(workArea);
  const pulled = edgeDockDragPlacement({ workArea, rails, kinds: KINDS, pointer: { x: 1900, y: 400 },
    from: { side: 'right', floating: false, entry: 'right' }, grab: { index: 3, across: 32, horizontal: false } });
  assert.notEqual(pulled.floatingX, null);
  assert.equal(pulled.passage, undefined);
});

test('a rail let go anywhere round a corner is committed flush to one of its two edges', () => {
  for (const corner of corners) for (const clockwise of [true, false]) {
    const { frames, from, to, rails } = carry({ workArea: AREAS[0], corner, clockwise });
    let changes = 0;
    for (const [index, { placed }] of frames.entries()) {
      assert.ok(placed.side === from || placed.side === to);
      if (index && placed.side !== frames[index - 1].placed.side) changes += 1;
      const { metrics, layout } = isHorizontalEdge(placed.side) ? rails.horizontal : rails.vertical;
      const rect = /** @type {any} */ (edgeDockRailBounds({ workArea: AREAS[0], side: placed.side, offset: placed.offset, cellKinds: KINDS, cellCount: KINDS.length, metrics }));
      const track = createBorderTrack(AREAS[0]);
      const side = /** @type {typeof from} */ (placed.side);
      assert.equal(Math.min(track.depth(side, rect), track.depth(side, { x: rect.x + rect.width, y: rect.y + rect.height })), 0);
      assert.equal(isHorizontalEdge(side) ? rect.width : rect.height, layout.length);
    }
    assert.equal(changes, 1, 'the edge a release commits to changes once');
  }
});

test('a dropped passage lands exactly on the resting rail it is committed to', () => {
  for (const workArea of AREAS) for (const corner of corners) for (const side of CORNERS[corner]) {
    const rails = railsFor(workArea);
    const rail = isHorizontalEdge(side) ? rails.horizontal : rails.vertical;
    const turn = landedTurn({ corner, side, rails });
    const pose = cornerPose({ workArea, corner, turn, rails, clockwise: readsClockwise(side) });
    // The end of the edge this corner is at, in its reading direction.
    const atReadingStart = readsClockwise(side) === (side === CORNERS[corner][1]);
    const rect = /** @type {any} */ (edgeDockRailBounds({ workArea, side, offset: atReadingStart ? 0 : 1, cellKinds: KINDS, cellCount: KINDS.length, metrics: rail.metrics }));
    const resting = railPose({ rect, side, rail });
    for (const [index, cell] of resting.cells.entries()) {
      assert.ok(distance(cell, pose.cells[index]) < 0.5, `${corner} ${side} cell ${index}`);
      assert.ok(Math.abs(cell.scale - pose.cells[index].scale) < 1e-6);
      assert.ok(Math.abs(pose.cells[index].caption - 1) < 1e-6);
    }
    for (const [index, point] of resting.points.entries()) {
      // The elbow, between the two ends, and the closing point lie flat on a side.
      const end = (resting.points.length - 1) / 3;
      if (index >= end && index < end * 2 || index === end * 3) continue;
      assert.ok(distance(point, pose.points[index]) < 0.5, `${corner} ${side} point ${index}`);
    }
  }
});

test('the arms trade length continuously, each shape is one closed outline and the stage holds them all', () => {
  const workArea = AREAS[1];
  const rails = railsFor(workArea);
  for (const corner of corners) {
    const stage = cornerStage({ workArea, corner, rails });
    const total = (rails.vertical.layout.length + rails.horizontal.layout.length) / 2;
    let previous = null;
    for (let turn = total + 8; turn >= -8; turn -= 2) {
      const pose = cornerPose({ workArea, corner, turn, rails, clockwise: true });
      const bounds = stageBounds(workArea, pose);
      assert.ok(bounds.x >= stage.x && bounds.y >= stage.y && bounds.x + bounds.width <= stage.x + stage.width
        && bounds.y + bounds.height <= stage.y + stage.height, `${corner} turn ${turn}`);
      const { closed, outline } = poseCommands(pose, stage);
      assert.match(closed.map(([op]) => op).join(''), /^MCL+CLZ$/);
      assert.equal(outline.filter(([op]) => op === 'M').length, 1);
      assert.ok(closed.flat().every((value) => typeof value === 'string' || Number.isFinite(value)));
      if (previous) for (const [index, point] of pose.points.entries()) {
        assert.ok(distance(point, previous.points[index]) < 12, `${corner} turn ${turn} point ${index}`);
      }
      previous = pose;
    }
  }
});

/**
 * The painted outline in distances from the corner's two edges, from the tip on the
 * first to the tip on the second: `along` the first edge, `down` the second.
 * @param {(typeof AREAS)[number]} workArea @param {Corner} corner @param {any[]} commands
 */
function outlineFrom(workArea, corner, commands) {
  const track = createBorderTrack(workArea);
  const [first, second] = CORNERS[corner];
  return toPolygons(commands)[0].map(([x, y]) => ({ along: track.depth(second, { x, y }), down: track.depth(first, { x, y }) }));
}

/** How often a run of values turns back on itself, ignoring rounding. @param {number[]} values */
function reversals(values) {
  let direction = 0;
  let turns = 0;
  let from = values[0];
  for (const value of values) {
    if (Math.abs(value - from) < 0.02) continue;
    const next = Math.sign(value - from);
    if (direction && next !== direction) turns += 1;
    direction = next;
    from = value;
  }
  return turns;
}

// Closest together where an arm is short: as it enters, and as it leaves.
const PROGRESS = [
  ...Array.from({ length: 141 }, (_, index) => -0.02 + index * 0.002),
  ...Array.from({ length: 23 }, (_, index) => 0.27 + index * 0.02),
  ...Array.from({ length: 141 }, (_, index) => 0.74 + index * 0.002)
];
const RAILS = [['stat'], ['provider'], ['provider', 'stat'], KINDS, Array(28).fill('provider')];

for (const corner of corners) for (const clockwise of [true, false]) {
  test(`the silhouette stays one smooth curve round ${corner}, read ${clockwise ? 'clockwise' : 'counter-clockwise'}`, () => {
    for (const workArea of AREAS) for (const kinds of RAILS) {
      const rails = railsFor(workArea, kinds);
      const total = (rails.vertical.layout.length + rails.horizontal.layout.length) / 2;
      const [first, second] = CORNERS[corner].map((edge) => (isHorizontalEdge(edge) ? rails.horizontal : rails.vertical));
      for (const progress of PROGRESS) {
        const pose = cornerPose({ workArea, corner, turn: progress * total, rails, clockwise });
        const { closed, outline } = poseCommands(pose, { x: 0, y: 0 });
        const points = outlineFrom(workArea, corner, outline);
        const at = `${kinds.length} cells at ${progress.toFixed(3)}`;
        assert.ok(points.every(({ along, down }) => Number.isFinite(along) && Number.isFinite(down)), at);

        // Out from an end that has not reached the edge yet, then only ever back: a
        // pinch, a beak or a wave is a second change of direction. With both arms
        // standing out there is not even the first.
        const along = points.map((point) => point.along);
        const down = points.map((point) => point.down);
        const bothOut = along[0] >= second.layout.depth && down[down.length - 1] >= first.layout.depth;
        assert.ok(reversals(along) <= 1 && reversals(down) <= 1, `${at} doubles back`);
        if (bothOut) assert.equal(reversals(along) + reversals(down), 0, `${at} is one flight of steps`);

        // No cusp. The very tips are left out: they meet the edge of the screen.
        let before = null;
        let from = points[0];
        for (const point of points) {
          const step = { x: point.along - from.along, y: point.down - from.down };
          // Points can lie closer than a direction can be read from.
          if (Math.hypot(step.x, step.y) < 0.8) continue;
          if (before && Math.min(from.along, from.down) >= 3) {
            const turned = Math.abs(Math.atan2(before.x * step.y - before.y * step.x, before.x * step.x + before.y * step.y));
            assert.ok(turned < 0.3, `${at} turns ${(turned * 180 / Math.PI).toFixed(0)} degrees at once`);
          }
          from = point;
          before = step;
        }
        assert.equal(crossesItself(toPolygons(closed, 6)[0]), false, `${at} crosses itself`);
      }
    }
  });
}

test('cells stay apart and inside the silhouette all the way round', () => {
  const workArea = AREAS[0];
  for (const kinds of RAILS.slice(0, 4)) for (const clockwise of [true, false]) {
    const rails = railsFor(workArea, kinds);
    const total = (rails.vertical.layout.length + rails.horizontal.layout.length) / 2;
    for (const progress of PROGRESS) {
      const pose = cornerPose({ workArea, corner: 'topRight', turn: progress * total, rails, clockwise });
      const points = outlineFrom(workArea, 'topRight', poseCommands(pose, { x: 0, y: 0 }).outline);
      const track = createBorderTrack(workArea);
      for (const [index, cell] of pose.cells.entries()) {
        const ring = 21 * cell.scale;
        const next = pose.cells[index + 1];
        if (next) assert.ok(distance(cell, next) - ring - 21 * next.scale > 10, `cells ${index} and ${index + 1} at ${progress.toFixed(3)}`);
        const middle = { x: track.depth('right', cell), y: track.depth('top', cell) };
        const room = Math.min(...points.map((point) => distance(middle, { x: point.along, y: point.down })));
        assert.ok(room - ring > 4, `cell ${index} at ${progress.toFixed(3)} has ${room - ring} left`);
      }
    }
  }
});

test('the native mask covers exactly the outline the page draws', () => {
  const workArea = AREAS[0];
  const rails = railsFor(workArea);
  const total = (rails.vertical.layout.length + rails.horizontal.layout.length) / 2;
  for (const corner of corners) for (const progress of [0, 0.04, 0.1, 0.17, 0.22, 0.5, 0.78, 0.82, 0.9, 0.97, 1]) {
    const stage = cornerStage({ workArea, corner, rails });
    const { closed } = poseCommands(cornerPose({ workArea, corner, turn: progress * total, rails, clockwise: true }), stage);
    const [polygon] = toPolygons(closed);
    // The same path as the page parses it back from the string it is sent.
    const drawn = toSvgPath(closed).split(/ (?=[MLCZ])/).map((/** @type {string} */ part) => [part[0], ...part.slice(1).split(' ').filter(Boolean).map(Number)]);
    const page = toPolygons(/** @type {any} */ (drawn))[0];
    assert.equal(page.length, polygon.length);
    for (const [index, [x, y]] of page.entries()) assert.ok(Math.hypot(x - polygon[index][0], y - polygon[index][1]) < 0.01);

    const { buffer, pixelWidth, pixelHeight } = rasterizeMask([polygon], stage.width, stage.height, 1);
    let covered = 0;
    for (let y = 0; y < pixelHeight; y += 1) {
      let runs = 0;
      let inside = false;
      for (let x = 0; x < pixelWidth; x += 1) {
        const alpha = buffer[(y * pixelWidth + x) * 4 + 3];
        covered += alpha / 255;
        if (alpha > 0 && !inside) runs += 1;
        inside = alpha > 0;
      }
      assert.ok(runs <= 1, `${corner} at ${progress}: row ${y} is in ${runs} pieces`);
    }
    const area = Math.abs(polygon.reduce((sum, [x, y], index) => {
      const [nextX, nextY] = polygon[(index + 1) % polygon.length];
      return sum + x * nextY - nextX * y;
    }, 0)) / 2;
    assert.ok(Math.abs(covered - area) < area * 0.005, `${corner} at ${progress}: ${covered} covered of ${area}`);
  }
});

test('either end of the passage is the silhouette of a resting rail', () => {
  const workArea = AREAS[0];
  for (const kinds of RAILS) for (const corner of corners) for (const edge of CORNERS[corner]) {
    const rails = railsFor(workArea, kinds);
    const { metrics, layout } = isHorizontalEdge(edge) ? rails.horizontal : rails.vertical;
    const atReadingStart = readsClockwise(edge) === (edge === CORNERS[corner][1]);
    const rect = /** @type {any} */ (edgeDockRailBounds({ workArea, side: edge, offset: atReadingStart ? 0 : 1, cellKinds: kinds, cellCount: kinds.length, metrics }));
    const pose = cornerPose({ workArea, corner, turn: landedTurn({ corner, side: edge, rails }), rails, clockwise: readsClockwise(edge) });
    const area = { width: rect.width, height: rect.height };
    const mask = (/** @type {any[]} */ commands) => Uint8Array.from(rasterizeMask(toPolygons(commands), area.width, area.height, 1).buffer);
    const landed = mask(poseCommands(pose, rect).closed);
    const resting = mask(railCommands({ ...area, side: edge, shoulder: metrics.shoulder, radius: metrics.railRadius }));
    assert.equal(isHorizontalEdge(edge) ? rect.width : rect.height, layout.length);
    // Within a tenth of a pixel: a pose draws its arcs in short chords.
    for (const [index, value] of resting.entries()) {
      assert.ok(Math.abs(value - landed[index]) <= 25, `${corner} ${edge}, ${kinds.length} cells, pixel ${index}: ${landed[index]} for ${value}`);
    }
  }
});

test('a crowded rail keeps every cell all the way round', () => {
  const kinds = [...Array(28).fill('provider'), 'stat', 'stat'];
  const { frames } = carry({ workArea: { x: 0, y: 25, width: 1280, height: 775 }, corner: 'bottomLeft', clockwise: true, kinds });
  for (const { pose, placed } of frames) {
    assert.equal(pose.cells.length, 30);
    assert.equal(placed.floatingX, null);
  }
});

test('without wrapping, a rail goes straight from one edge to the next', () => {
  const { frames, from, to } = carry({ workArea: AREAS[0], corner: 'bottomRight', clockwise: true, wraps: false });
  assert.ok(frames.every(({ placed }) => !placed.passage));
  assert.deepEqual([...new Set(frames.map(({ placed }) => placed.side))], [from, to]);
});

test('a floating rail stays as it is near an edge across its axis, and says where it would dock', () => {
  const workArea = AREAS[0];
  const { width, height } = workArea;
  for (const [held, across, target] of /** @type {const} */ ([
    ['right', false, 'top'], ['left', false, 'bottom'], ['top', true, 'left'], ['bottom', true, 'right']
  ])) {
    const input = { workArea, rails: railsFor(workArea), kinds: KINDS, grab: { index: 1, across: 32, horizontal: across } };
    /** The pointer this far in from the target edge. @param {number} depth */
    const at = (depth) => createBorderTrack(workArea).pointOn(target, isHorizontalEdge(target) ? width / 2 : height / 2, depth);
    const place = (/** @type {number} */ depth) => edgeDockDragPlacement({ ...input, from: { side: held, floating: true }, pointer: at(depth) });
    for (const depth of [0, 20, 40]) {
      const near = place(depth);
      assert.equal(near.ghost?.side, target, `${depth}px from the ${target}`);
      assert.ok(near.ghost && near.ghost.offset > 0 && near.ghost.offset < 1);
      assert.equal(isHorizontalEdge(near.side), across, 'the rail in the hand keeps its axis');
      assert.notEqual(near.floatingX, null, 'and still floats');
    }
    const far = place(41);
    assert.equal(far.ghost, undefined, `41px from the ${target}`);
    assert.notEqual(far.floatingX, null);
    // It is where it would be with no edge near: only the pointer moves it.
    const { ghost, ...held40 } = place(40);
    const moved = Math.abs(isHorizontalEdge(target) ? held40.offset - far.offset : Number(held40.floatingX) - Number(far.floatingX));
    assert.ok(moved < 0.002, `${target}: a step of ${moved}`);
    assert.ok(ghost);
  }
  const off = edgeDockDragPlacement({ workArea, rails: railsFor(workArea), kinds: KINDS, grab: { index: 1, across: 32, horizontal: false },
    from: { side: 'top', floating: false }, pointer: { x: 1000, y: 500 } });
  assert.equal(isHorizontalEdge(off.side), true, 'pulled off the top it stays horizontal');
  assert.notEqual(off.floatingX, null);
});

test('a rail with no cells goes round every corner, drags and reflows like any other', () => {
  for (const workArea of AREAS) for (const corner of corners) for (const clockwise of [true, false]) {
    const rails = railsFor(workArea, []);
    const total = (rails.vertical.layout.length + rails.horizontal.layout.length) / 2;
    for (let step = 0; step <= 40; step += 1) {
      const pose = cornerPose({ workArea, corner, turn: -10 + (total + 20) * step / 40, rails, clockwise });
      const at = `${corner} ${clockwise} step ${step}`;
      assert.deepEqual(pose.cells, []);
      assert.ok(pose.points.every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y)), at);
      const [polygon] = toPolygons(poseCommands(pose, { x: 0, y: 0 }).closed);
      assert.equal(crossesItself(polygon), false, `${at} crosses itself`);
      for (const [x, y] of polygon) assert.ok(x >= workArea.x - 0.1 && x <= workArea.x + workArea.width + 0.1 && y >= workArea.y - 0.1 && y <= workArea.y + workArea.height + 0.1, at);
    }
    const { frames, from, to } = carry({ workArea, corner, clockwise, kinds: [] });
    assert.deepEqual([...new Set(frames.map(({ placed }) => placed.side))], [from, to]);
    assert.ok(frames.some(({ placed }) => placed.passage?.corner === corner));
    for (const { placed } of frames) assert.ok(placed.offset >= 0 && placed.offset <= 1);
  }
  for (const [from, to] of SNAPS) for (let step = 0; step <= 20; step += 1) {
    const start = isHorizontalEdge(to) ? { floatingX: 0.4, offset: 0.5 } : { floatingX: 0.5, offset: 0.4 };
    const pose = bodyPose(reflowBody(straight(from, { ...start, kinds: [] }), straight(to, { offset: 0.4, kinds: [] }), step / 20));
    const [polygon] = toPolygons(poseCommands(pose, { x: 0, y: 0 }).closed);
    assert.ok(polygon.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y)));
    assert.equal(crossesItself(polygon), false, `${from} to ${to} step ${step}`);
  }
});

test('a rail attaches to the display edges, and floats at rest inside the work area', () => {
  const bounds = { x: 0, y: 0, width: 1512, height: 982 };
  const workArea = { x: 0, y: 38, width: 1512, height: 858 };
  const rails = railsFor(workArea);
  const input = { workArea, edges: bounds, rails, kinds: KINDS };
  const grab = { index: 1, across: 39, horizontal: true };
  // Beside the Dock, deeper than the work area goes.
  const beside = edgeDockDragPlacement({ ...input, grab, from: { side: 'bottom', floating: true }, pointer: { x: 1200, y: 930 } });
  assert.deepEqual([beside.side, beside.floatingX], ['bottom', null]);
  const held = edgeDockDragPlacement({ ...input, grab, from: { side: 'bottom', floating: true }, pointer: { x: 700, y: 890 } });
  assert.notEqual(held.floatingX, null);
  assert.ok(held.at && held.at.y + 78 > workArea.y + workArea.height, 'over the Dock it is still in the hand');
  assert.equal(held.offset, 1, 'and would come to rest above it');
  const wrap = edgeDockDragPlacement({ ...input, grab: { index: 6, across: 32, horizontal: false }, from: { side: 'right', floating: false }, pointer: { x: 1480, y: 60 } });
  assert.equal(wrap.passage?.corner, 'topRight');
  assert.equal(cornerStage({ workArea: bounds, corner: 'topRight', rails }).y, 0, 'the corner is that of the display');
});

/** @param {string} side @param {{ offset: number, floatingX?: number | null, workArea?: (typeof AREAS)[number], kinds?: string[] }} place */
function straight(side, { offset, floatingX = null, workArea = AREAS[0], kinds = KINDS }) {
  const rails = railsFor(workArea, kinds);
  const rail = isHorizontalEdge(side) ? rails.horizontal : rails.vertical;
  const rect = /** @type {any} */ (edgeDockRailBounds({ workArea, side, offset, floatingX: /** @type {any} */ (floatingX), cellKinds: kinds, cellCount: kinds.length, metrics: rail.metrics }));
  return straightRail({ rect, side, rail, floating: floatingX === null ? 0 : 1 });
}

// From either end and the middle of a floating rail's travel to either end of the edge.
const SNAPS = [['bottom', 'right'], ['top', 'left'], ['left', 'top'], ['right', 'bottom']];
for (const [from, to] of SNAPS) {
  test(`a ${isHorizontalEdge(from) ? 'horizontal' : 'vertical'} floating rail flows onto the ${to} edge upright, in one piece`, () => {
    for (const workArea of AREAS) for (const kinds of [['provider'], ['stat', 'provider'], KINDS, KINDS.toReversed()]) {
      const near = to === 'right' || to === 'bottom' ? 0.98 : 0.02;
      const starts = [near, 0.5].flatMap((across) => [0.05, 0.5, 0.95].map((along) => (isHorizontalEdge(to)
        ? { floatingX: along, offset: across } : { floatingX: across, offset: along })));
      for (const start of starts) for (const offset of [0, 0.4, 1]) {
        const body = straight(from, { ...start, workArea, kinds });
        const target = straight(to, { offset, workArea, kinds });
        const sizes = [body, target].map((one) => one.length - one.shoulder * 2);
        let shoulders = 0;
        for (let step = 0; step <= 60; step += 1) {
          const moving = reflowBody(body, target, step / 60);
          const pose = bodyPose(moving);
          const [polygon] = toPolygons(poseCommands(pose, { x: 0, y: 0 }).closed);
          const at = `${kinds.length} cells from ${JSON.stringify(start)} to ${offset}, step ${step}`;
          assertWholeRail({ polygon, cells: pose.cells, kinds, area: workArea, thickness: 60, at });
          assertClearCells(pose.cells, kinds, at);
          assertUpright(polygon, at);
          for (const [x, y] of polygon) {
            assert.ok(x >= workArea.x - 0.1 && x <= workArea.x + workArea.width + 0.1 && y >= workArea.y - 0.1 && y <= workArea.y + workArea.height + 0.1, `${at}: leaves the screen`);
          }
          // It never spreads out over both lengths at once.
          if (step) assert.ok((moving.length - moving.shoulder * 2) * moving.depth < sizes[0] * sizes[1] * 0.4 + 6000, `${at}: a large box`);
          // The shoulders only ever grow, and only against the edge.
          const drawn = 1 - moving.floating;
          assert.ok(drawn >= shoulders, `${at}: the shoulders shrink`);
          shoulders = drawn;
          if (drawn > 0.01) {
            const reach = { left: Math.min(...polygon.map(([x]) => x)) - workArea.x, right: workArea.x + workArea.width - Math.max(...polygon.map(([x]) => x)),
              top: Math.min(...polygon.map(([, y]) => y)) - workArea.y, bottom: workArea.y + workArea.height - Math.max(...polygon.map(([, y]) => y)) }[to];
            assert.ok(Math.abs(Number(reach)) < 0.1, `${at}: shoulders ${reach} from the edge`);
          }
        }
        assert.equal(shoulders, 1);
      }
    }
  });
}

/** The long straight runs of an outline all go along the axes. @param {number[][]} polygon @param {string} at */
function assertUpright(polygon, at) {
  for (const [index, [x, y]] of polygon.entries()) {
    const [nextX, nextY] = polygon[(index + 1) % polygon.length];
    const [dx, dy] = [Math.abs(nextX - x), Math.abs(nextY - y)];
    assert.ok(Math.hypot(dx, dy) < 12 || Math.min(dx, dy) < 0.01, `${at}: a side at ${(Math.atan2(dy, dx) * 180 / Math.PI).toFixed(1)} degrees`);
  }
}

test('a reflow starts and ends on exactly the two rails it joins, and can be sent back half way', () => {
  const from = straight('bottom', { offset: 0.5, floatingX: 0.98 });
  const to = straight('right', { offset: 0.7 });
  const same = (/** @type {any} */ a, /** @type {any} */ b) => {
    const [one, other] = [bodyPose(a), bodyPose(b)];
    for (const [index, cell] of one.cells.entries()) assert.ok(distance(cell, other.cells[index]) < 1e-6);
    // Compared as covered pixels: a capsule is the same whichever long side it is drawn from.
    const covered = (/** @type {typeof one} */ pose) => rasterizeMask(toPolygons(poseCommands(pose, { x: 1700, y: 300 }).closed), 540, 870, 1).buffer;
    const [first, second] = [covered(one), covered(other)];
    for (let index = 3; index < first.length; index += 4) assert.ok(Math.abs(first[index] - second[index]) <= 16, `pixel ${(index - 3) / 4}`);
  };
  same(reflowBody(from, to, 0), from);
  same(reflowBody(from, to, 1), to);
  for (const t of [0.3, 0.5, 0.9]) {
    const half = reflowBody(from, to, t);
    for (let step = 0; step <= 20; step += 1) {
      const back = reflowBody(half, from, step / 20);
      if (!step) same(back, half);
      if (step === 20) same(back, from);
      const pose = bodyPose(back);
      const [polygon] = toPolygons(poseCommands(pose, { x: 0, y: 0 }).closed);
      assert.equal(crossesItself(polygon), false, `back from ${t} step ${step}`);
      assertUpright(polygon, `back from ${t} step ${step}`);
    }
  }
});

test('the rail a passage straightens into is the resting one on that edge', () => {
  for (const workArea of AREAS) for (const corner of corners) for (const side of CORNERS[corner]) for (const clockwise of [true, false]) {
    const rails = railsFor(workArea);
    const landed = bodyPose(landedBody({ workArea, corner, side, rails, clockwise }));
    const bent = cornerPose({ workArea, corner, turn: landedTurn({ corner, side, rails }), rails, clockwise });
    for (const [index, cell] of landed.cells.entries()) assert.ok(distance(cell, bent.cells[index]) < 0.5, `${corner} ${side} ${clockwise} cell ${index}`);
  }
});

test('the native mask follows a reflowing rail exactly', () => {
  const workArea = AREAS[0];
  for (const [from, to] of SNAPS) for (const t of [0.1, 0.25, 0.4, 0.55, 0.7, 0.85]) {
    const start = isHorizontalEdge(to) ? { floatingX: 0.4, offset: 0.5 } : { floatingX: 0.5, offset: 0.4 };
    const pose = bodyPose(reflowBody(straight(from, start), straight(to, { offset: 0.4 }), t));
    const stage = stageBounds(workArea, pose);
    const [polygon] = toPolygons(poseCommands(pose, stage).closed);
    const { buffer, pixelWidth, pixelHeight } = rasterizeMask([polygon], stage.width, stage.height, 1);
    let covered = 0;
    for (let y = 0; y < pixelHeight; y += 1) {
      let runs = 0;
      let inside = false;
      for (let x = 0; x < pixelWidth; x += 1) {
        const alpha = buffer[(y * pixelWidth + x) * 4 + 3];
        covered += alpha / 255;
        if (alpha > 0 && !inside) runs += 1;
        inside = alpha > 0;
      }
      assert.ok(runs <= 1, `${from} to ${to} at ${t}: row ${y} is in ${runs} pieces`);
    }
    const area = Math.abs(polygon.reduce((sum, [x, y], index) => {
      const [nextX, nextY] = polygon[(index + 1) % polygon.length];
      return sum + x * nextY - nextX * y;
    }, 0)) / 2;
    assert.ok(Math.abs(covered - area) < area * 0.005, `${from} to ${to} at ${t}: ${covered} covered of ${area}`);
  }
});

// The clear room around the tightest ring of `cells` in an outline.
/** @param {number[][]} polygon @param {{x: number, y: number, scale: number}[]} cells */
const roomAround = (polygon, cells) => Math.min(...cells.map(({ x, y, scale }) => depthInside(polygon, [x, y - 9.5 * scale]) - 21 * scale));

/** @param {any} body */
const outlineOf = (body) => toPolygons(poseCommands(bodyPose(body), { x: 0, y: 0 }).closed)[0];

const ACROSS = ['left', 'right'].flatMap((side) => ['top', 'bottom'].flatMap((other) => [[side, other], [other, side]]));
for (const [from, to] of ACROSS) {
  test(`every ring of 1 to 12 cells stays inside the glass all the way from ${from} to ${to}`, () => {
    const FRAME = 16 / 220;
    // A low display, where a crowded rail has the least room.
    const workArea = { x: 0, y: 30, width: 1024, height: 560 };
    for (let count = 1; count <= 12; count += 1) {
      const kinds = Array(count).fill('provider');
      for (const start of [{ offset: 0.5, floatingX: 0.5 }, { offset: 0.1, floatingX: 0.9 }, { offset: 0.5 }]) {
        const [body, target] = [straight(from, { ...start, workArea, kinds }), straight(to, { offset: 0.5, workArea, kinds })];
        const at = (/** @type {number} */ t) => reflowBody(body, target, Math.max(0, Math.min(1, t)));
        for (let step = 0; step <= 60; step += 1) {
          const t = step / 60;
          const label = `${count} cells from ${JSON.stringify(start)} at ${t}`;
          const { cells } = bodyPose(at(t));
          const room = roomAround(outlineOf(at(t)), cells);
          assert.ok(room > 4, `${label}: ${room.toFixed(1)}px left`);
          assertClearCells(cells, kinds, label);
          // The page can be up to two frames behind the material that is behind it.
          const frames = [at(t - 2 * FRAME), at(t - FRAME), at(t)];
          const native = outlineOf(bodyAround(frames));
          for (const [age, frame] of frames.entries()) {
            const left = roomAround(native, bodyPose(frame).cells);
            assert.ok(left > 2, `${label}, painted ${2 - age} frames ago: ${left.toFixed(1)}px left`);
          }
        }
      }
    }
  });
}

test('the box around frames of one rail that is not moving is that rail', () => {
  const body = straight('right', { offset: 0.5 });
  assert.equal(toSvgPath(poseCommands(bodyPose(bodyAround([body, body])), { x: 0, y: 0 }).closed), toSvgPath(poseCommands(bodyPose(body), { x: 0, y: 0 }).closed));
});
