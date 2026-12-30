'use strict';

const assert = require('node:assert/strict');

// What a cell paints, from its middle at full size: measured in the page. Text
// boxes include their line height; at rest a caption's has 1px to spare in a pill.
const CONTENT = {
  provider: [{ ring: 21, x: 0, y: -9.5 }, { box: [-14, 17.5, 14, 31.5] }],
  stat: [{ box: [-9.5, -19.5, 9.5, -8.5] }, { box: [-23, -7.5, 23, 7] }, { box: [-14, 7.5, 14, 19] }]
};

const cross = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

function crossesItself(polygon) {
  for (let i = 0; i < polygon.length - 1; i += 1) for (let j = i + 2; j < polygon.length - 1; j += 1) {
    const [a, b, c, d] = [polygon[i], polygon[i + 1], polygon[j], polygon[j + 1]];
    if (cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0) return true;
  }
  return false;
}

/** How far inside a polygon a point is; negative outside. */
function depthInside(polygon, [x, y]) {
  let inside = false;
  let nearest = Infinity;
  for (let index = 0; index < polygon.length; index += 1) {
    const [x1, y1] = polygon[index];
    const [x2, y2] = polygon[(index + 1) % polygon.length];
    if ((y1 > y) !== (y2 > y) && x < x1 + (y - y1) / (y2 - y1) * (x2 - x1)) inside = !inside;
    const length = (x2 - x1) ** 2 + (y2 - y1) ** 2;
    const at = length ? Math.max(0, Math.min(1, ((x - x1) * (x2 - x1) + (y - y1) * (y2 - y1)) / length)) : 0;
    nearest = Math.min(nearest, Math.hypot(x - x1 - at * (x2 - x1), y - y1 - at * (y2 - y1)));
  }
  return inside ? nearest : -nearest;
}

/**
 * A straight rail on its way: whole, as thick as a rail all along its cells, round
 * wherever it is not against an edge of `area`, and around everything its cells paint.
 */
function assertWholeRail({ polygon, cells, kinds, area, thickness, at }) {
  assert.equal(crossesItself(polygon), false, `${at}: crosses itself`);
  for (const [index, cell] of cells.entries()) {
    const room = depthInside(polygon, [cell.x, cell.y]);
    assert.ok(room >= thickness / 2 - 0.5, `${at}: ${(room * 2).toFixed(1)} thick at cell ${index}`);
    const next = cells[index + 1];
    if (next) assert.ok(depthInside(polygon, [(cell.x + next.x) / 2, (cell.y + next.y) / 2]) >= thickness / 2 - 0.5, `${at}: pinched after cell ${index}`);
    for (const { ring, x, y, box } of CONTENT[kinds[index]]) {
      if (ring) assert.ok(depthInside(polygon, [cell.x + x * cell.scale, cell.y + y * cell.scale]) >= ring * cell.scale + 3, `${at}: the ring of cell ${index} is out`);
      else for (const px of [box[0], box[2]]) for (const py of [box[1], box[3]]) {
        assert.ok(depthInside(polygon, [cell.x + px * cell.scale, cell.y + py * cell.scale]) >= 1, `${at}: the text of cell ${index} is out`);
      }
    }
  }
  const { x, y, width, height } = area;
  const onEdge = ([px, py]) => Math.min(px - x, x + width - px, py - y, y + height - py) < 3;
  let from = polygon[0];
  let before = null;
  for (const point of [...polygon, ...polygon.slice(0, 12)]) {
    const step = [point[0] - from[0], point[1] - from[1]];
    if (Math.hypot(...step) < 0.8) continue;
    if (before && !onEdge(from)) {
      const turned = Math.abs(Math.atan2(before[0] * step[1] - before[1] * step[0], before[0] * step[0] + before[1] * step[1]));
      assert.ok(turned < 0.35, `${at}: a ${(turned * 180 / Math.PI).toFixed(0)} degree corner at ${from.map(Math.round)}`);
    }
    before = step;
    from = point;
  }
}

module.exports = { assertWholeRail, crossesItself, depthInside };
