'use strict';

// The dock's geometry on all four edges, over displays with room to spare, with
// menu bars and docks, and at negative coordinates.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const geometry = require('../../src/electron/edgeDock/geometry');
const shapes = require('../../src/electron/renderer/edgeDock/shapes');
const { translate } = require('../../src/electron/renderer/i18n');

const { EDGE_DOCK_METRICS: METRICS, EDGE_DOCK_SIDES, edgeDockFrame, isHorizontalEdge } = geometry;
const DISPLAYS = [
  { bounds: { x: 0, y: 0, width: 2240, height: 1260 }, workArea: { x: 0, y: 30, width: 2240, height: 1140 } },
  { bounds: { x: -1920, y: -1080, width: 1920, height: 1080 }, workArea: { x: -1920, y: -1055, width: 1920, height: 1055 } },
  { bounds: { x: 1280, y: -300, width: 1280, height: 800 }, workArea: { x: 1328, y: -300, width: 1232, height: 752 } }
];
const contains = (outer, inner) => inner.x >= outer.x && inner.y >= outer.y
  && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;
const flush = (area, rect, side) => ({ left: rect.x === area.x, right: rect.x + rect.width === area.x + area.width,
  top: rect.y === area.y, bottom: rect.y + rect.height === area.y + area.height })[side];
const overlap = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

for (const side of EDGE_DOCK_SIDES) test(`the ${side} edge places the rail, handle, triggers and card within its display`, () => {
  const kinds = ['provider', 'provider', 'stat', 'plugin', 'provider'].map((kind) => (kind === 'plugin' ? 'stat' : kind));
  const frame = edgeDockFrame(side);
  for (const { bounds, workArea } of DISPLAYS) for (const offset of [0, 0.3, 1]) {
    const rail = geometry.edgeDockRailBounds({ workArea, side, offset, cellKinds: kinds });
    assert.ok(contains(workArea, rail));
    assert.ok(flush(workArea, rail, side));
    assert.equal(rail[frame.depth], isHorizontalEdge(side) ? 78 : 64);
    const travel = workArea[frame.length] - rail[frame.length] - METRICS.screenMargin * 2;
    assert.ok(Math.abs(rail[frame.along] - workArea[frame.along] - METRICS.screenMargin - travel * offset) <= 0.5);

    const peek = geometry.edgeDockPeekBounds({ workArea, side, railBounds: rail });
    const handle = geometry.edgeDockHandleBounds({ side, peekBounds: peek });
    for (const rect of [peek, handle]) {
      assert.ok(contains(workArea, rect));
      assert.ok(flush(workArea, rect, side));
      assert.ok(Math.abs(rect[frame.along] + rect[frame.length] / 2 - rail[frame.along] - rail[frame.length] / 2) <= 0.5);
    }
    const zones = geometry.edgeDockHandleZones({ side, peekBounds: peek });
    assert.ok(contains(zones.approach, zones.wake));

    const trigger = geometry.edgeDockTriggerBounds({ workArea, displayBounds: bounds, side, railBounds: rail });
    assert.ok(contains(bounds, trigger));
    assert.equal(trigger[frame.length], rail[frame.length]);
    // The menu bar, a taskbar and the Dock keep their own clicks and hovers.
    if (isHorizontalEdge(side)) assert.ok(contains(workArea, trigger));
    else assert.ok(flush(bounds, trigger, side));
    assert.ok(contains(geometry.edgeDockOvershootBounds({ side, triggerBounds: trigger }), trigger));
    assert.ok(contains(bounds, geometry.edgeDockRefreshBounds({ workArea, displayBounds: bounds, side, railBounds: rail })));

    for (let index = 0; index < kinds.length; index += 1) {
      const middle = rail[frame.along] + rail.cells.tops[index] + rail.cells.heights[index] / 2;
      const point = { [frame.along]: middle, [frame.across]: rail[frame.across] + rail[frame.depth] / 2 };
      assert.equal(geometry.edgeDockCellAt(point, rail, kinds.length), index);
      for (const height of [80, 420]) {
        const card = geometry.edgeDockBubbleBounds({ railBounds: rail, cellIndex: index, height, workArea, side });
        assert.ok(contains(workArea, card), `cell ${index}`);
        assert.equal(overlap(card, rail), false);
        const tail = isHorizontalEdge(side) ? card.x + card.tailX : card.y + card.tailY;
        assert.ok(Math.abs(tail - middle) <= 1, 'its tail points at the cell');
        // Crossing from rail to card never leaves both.
        const corridor = geometry.edgeDockCorridorBounds(rail, card, 6, side);
        assert.ok(overlap(corridor, rail) && overlap(corridor, card));
      }
    }
  }
});

test('macOS attaches to the borders of the display and Windows to those of the work area', () => {
  const kinds = ['provider', 'provider', 'stat'];
  for (const display of DISPLAYS) {
    assert.equal(geometry.edgeDockEdges(display, 'win32'), display.workArea);
    const edges = geometry.edgeDockEdges(display, 'darwin');
    assert.equal(edges, display.bounds);
    for (const side of EDGE_DOCK_SIDES) for (const offset of [0, 0.5, 1]) for (const scale of [0.75, 1]) {
      const metrics = geometry.scaledEdgeDockMetrics(scale);
      const rail = geometry.edgeDockRailBounds({ workArea: edges, fit: display.workArea, side, offset, cellKinds: kinds, metrics });
      assert.ok(contains(edges, rail) && flush(edges, rail, side), side);
      const peek = geometry.edgeDockPeekBounds({ workArea: edges, side, railBounds: rail });
      const trigger = geometry.edgeDockTriggerBounds({ workArea: edges, displayBounds: display.bounds, side, railBounds: rail });
      assert.ok(flush(edges, peek, side) && flush(edges, trigger, side));
      for (const index of kinds.keys()) {
        const card = geometry.edgeDockBubbleBounds({ railBounds: rail, cellIndex: index, height: 200, workArea: display.workArea, side, metrics });
        assert.ok(contains(edges, card) && card.y >= display.workArea.y, `${side} ${offset}: the card is cut off or under the menu bar`);
        // It stays by a thin rail beside a deep Dock, and points at the cell.
        assert.ok(side === 'top' || overlap(geometry.edgeDockCorridorBounds(rail, card, 6, side), rail));
        const frame = edgeDockFrame(side);
        const tail = isHorizontalEdge(side) ? card.x + card.tailX : card.y + card.tailY;
        assert.ok(Math.abs(tail - rail[frame.along] - rail.cells.tops[index] - rail.cells.heights[index] / 2) <= 1, `${side} ${offset}: the tail misses cell ${index}`);
      }
    }
  }
});

test('a rail with no offset of its own starts right of the middle where a bar or a Dock is', () => {
  const [bars] = DISPLAYS;
  const start = (side, edges, workArea) => geometry.edgeDockDefaultOffset({ side, edges, workArea });
  assert.deepEqual(EDGE_DOCK_SIDES.map((side) => [side, start(side, bars.bounds, bars.workArea)]).sort(),
    [['bottom', 0.85], ['left', 0.3], ['right', 0.3], ['top', 0.82]]);
  for (const side of EDGE_DOCK_SIDES) assert.equal(start(side, bars.workArea, bars.workArea), 0.3, 'nothing is reserved');
});

test('crowded rails show every cell on every edge', () => {
  for (const side of EDGE_DOCK_SIDES) for (const { workArea } of DISPLAYS) for (const count of [20, 28, 40]) for (const size of [1, 1.25]) {
    const cellKinds = Array.from({ length: count }, (_, index) => (index % 5 === 4 ? 'stat' : 'provider'));
    const scale = geometry.edgeDockFittingScale({ workArea, cellKinds, scale: size, side });
    const rail = geometry.edgeDockRailBounds({ workArea, side, offset: 0.5, cellKinds, metrics: geometry.scaledEdgeDockMetrics(scale) });
    const last = rail.cells.tops[count - 1] + rail.cells.heights[count - 1];
    assert.equal(rail.cells.tops.length, count);
    assert.ok(last <= rail[edgeDockFrame(side).length], `${side} ${count} at ${scale}`);
    assert.ok(contains(workArea, rail));
  }
});

test('the four silhouettes are one drawing turned onto each edge', () => {
  const area = (commands) => shapes.toPolygons(commands).reduce((sum, polygon) => sum + Math.abs(polygon.reduce((total, [x, y], index) => {
    const [nextX, nextY] = polygon[(index + 1) % polygon.length];
    return total + x * nextY - nextX * y;
  }, 0) / 2), 0);
  const draw = {
    rail: (box, side) => shapes.railCommands({ ...box, side, shoulder: 28, radius: 20 }),
    card: (box, side) => shapes.bubbleCommands({ ...box, side, tail: 12, tailY: 90, tailX: 90, neck: 16, radius: 18 })
  };
  for (const commands of Object.values(draw)) {
    const areas = EDGE_DOCK_SIDES.map((side) => {
      const box = isHorizontalEdge(side) ? { width: 300, height: 90 } : { width: 90, height: 300 };
      const drawn = commands(box, side);
      for (const [, ...points] of drawn) points.forEach((value, index) => {
        assert.ok(value >= -0.01 && value <= (index % 2 ? box.height : box.width) + 0.01);
      });
      return area(drawn);
    });
    for (const value of areas) assert.ok(Math.abs(value - areas[0]) < 0.5, areas.join(' '));
  }
});

test('saved placements keep any of the four edges and unknown ones fall back', () => {
  for (const side of EDGE_DOCK_SIDES) {
    assert.equal(geometry.normalizeEdgeDockSide(side), side);
    assert.equal(geometry.edgeDockSideForMode({ edgeDockAllDisplaysSide: side }, true), side);
    assert.deepEqual(geometry.normalizeEdgeDockDisplayPlacements({ 1: { side, offset: 0.4, floatingX: null } }), { 1: { side, offset: 0.4, floatingX: null } });
  }
  assert.equal(geometry.normalizeEdgeDockSide('TOP '), 'right');
  assert.equal(geometry.normalizeEdgeDockSide(undefined), 'right');
});

test('every language names all four edges, and Settings offers each once', () => {
  const html = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/index.html'), 'utf8');
  const values = [...html.matchAll(/name="edgeDockSide" value="(\w+)"/g)].map(([, value]) => value);
  assert.deepEqual([...values].sort(), [...EDGE_DOCK_SIDES].sort());
  for (const locale of ['en', 'zh-TW', 'zh-CN', 'ko', 'ja', 'es', 'pt-BR']) {
    const names = values.map((side) => translate(locale, `settings.edgeDockSide.${side}`));
    assert.equal(new Set(names).size, 4, `${locale}: ${names}`);
    if (locale !== 'en') assert.ok(!names.includes('Top') && !names.includes('Bottom'), locale);
    assert.ok(names.every((name) => name && !name.includes('edgeDockSide')));
  }
});
