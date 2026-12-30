// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  EDGE_DOCK_METRICS, edgeDockCellLayout, edgeDockFittingScale, edgeDockRailBounds, isHorizontalEdge, reversedCellLayout, scaledEdgeDockMetrics
} = require('../../src/electron/edgeDock/geometry');
const {
  CORNERS, blendPoses, cornerPose, cornerReading, cornerStage, createBorderTrack, edgeDockDragPlacement, grabIndex, grabOffset,
  landedTurn, poseCommands, railPose, readsClockwise, stageBounds, turnedEdge
} = require('../../src/electron/edgeDock/cornerPassage');

/** @typedef {keyof typeof CORNERS} Corner */

// The second one lies up and to the left of the primary display.
const AREAS = [{ x: 0, y: 30, width: 2240, height: 1140 }, { x: -1920, y: -1055, width: 1920, height: 1025 }];
const KINDS = ['provider', 'provider', 'provider', 'provider', 'stat', 'stat'];
const corners = /** @type {Corner[]} */ (Object.keys(CORNERS));

/** @param {(typeof AREAS)[number]} workArea @param {string[]} kinds */
function railsFor(workArea, kinds = KINDS) {
  const along = (/** @type {string} */ side) => {
    const scale = edgeDockFittingScale({ workArea, cellKinds: kinds, cellCount: kinds.length, scale: 1, side });
    const metrics = /** @type {typeof EDGE_DOCK_METRICS} */ (scaledEdgeDockMetrics(scale));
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
  const grab = { index: grabIndex(layout, layout.tops[1] + layout.heights[1] / 2), across: layout.depth / 2, horizontal: isHorizontalEdge(from) };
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
      // The four elbow points lie flat along the inner side of a straight rail.
      if (index >= 8 && index < 12 || index === 20) continue;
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
      assert.deepEqual(closed.map(([op]) => op).join(''), 'MCLCLCLCLCLZ');
      assert.equal(outline.filter(([op]) => op === 'M').length, 1);
      assert.ok(closed.flat().every((value) => typeof value === 'string' || Number.isFinite(value)));
      if (previous) for (const [index, point] of pose.points.entries()) {
        assert.ok(distance(point, previous.points[index]) < 12, `${corner} turn ${turn} point ${index}`);
      }
      previous = pose;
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

test('a floating rail keeps its axis until the pointer reaches an edge across it', () => {
  const workArea = AREAS[0];
  const input = { workArea, rails: railsFor(workArea), kinds: KINDS, grab: { index: 1, across: 32, horizontal: false } };
  const from = { side: 'right', floating: true };
  const free = edgeDockDragPlacement({ ...input, from, pointer: { x: 1000, y: 500 } });
  assert.equal(free.side, 'left', 'the nearer of the two edges it runs along');
  assert.ok(free.floatingX !== null && free.floatingX > 0 && free.floatingX < 1);
  assert.equal(edgeDockDragPlacement({ ...input, from, pointer: { x: 1000, y: workArea.y + 60 } }).side, 'left');
  const top = edgeDockDragPlacement({ ...input, from, pointer: { x: 1000, y: workArea.y + 20 } });
  assert.deepEqual([top.side, top.floatingX], ['top', null]);
  const bottom = edgeDockDragPlacement({ ...input, from, pointer: { x: 1000, y: workArea.y + workArea.height - 10 } });
  assert.deepEqual([bottom.side, bottom.floatingX], ['bottom', null]);
  const off = edgeDockDragPlacement({ ...input, from: { side: 'top', floating: false }, pointer: { x: 1000, y: 500 } });
  assert.equal(isHorizontalEdge(off.side), true, 'pulled off the top it stays horizontal');
  assert.notEqual(off.floatingX, null);
});

test('poses blend from exactly one body to exactly the other', () => {
  const workArea = AREAS[0];
  const rails = railsFor(workArea);
  const rect = /** @type {any} */ (edgeDockRailBounds({ workArea, side: 'right', offset: 0.5, floatingX: /** @type {any} */ (0.5), cellKinds: KINDS, cellCount: KINDS.length }));
  const from = railPose({ rect, side: turnedEdge('top'), rail: rails.vertical, floating: 1 });
  const onto = /** @type {any} */ (edgeDockRailBounds({ workArea, side: 'top', offset: 0.5, cellKinds: KINDS, cellCount: KINDS.length }));
  const to = railPose({ rect: onto, side: 'top', rail: rails.horizontal });
  for (const [share, body] of /** @type {const} */ ([[0, from], [1, to]])) {
    const blended = blendPoses(from, to, share);
    for (const [index, point] of body.points.entries()) assert.ok(distance(point, blended.points[index]) < 1e-9);
    for (const [index, cell] of body.cells.entries()) assert.ok(distance(cell, blended.cells[index]) < 1e-9);
  }
  for (const side of ['top', 'right', 'bottom', 'left']) {
    assert.equal(turnedEdge(turnedEdge(side)), side);
    assert.equal(readsClockwise(turnedEdge(side)), readsClockwise(side));
  }
  assert.equal(EDGE_DOCK_METRICS.cellWidth, 56);
});
