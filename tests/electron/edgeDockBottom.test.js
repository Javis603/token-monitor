'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  EDGE_DOCK_METRICS: m,
  edgeDockBubbleBounds,
  edgeDockCellAt,
  edgeDockCorridorBounds,
  edgeDockDefaultOffset,
  edgeDockFittingScale,
  edgeDockHandleBounds,
  edgeDockHandleZones,
  edgeDockOvershootBounds,
  edgeDockPeekBounds,
  edgeDockPlacementForDrop,
  edgeDockRailBounds,
  edgeDockRefreshBounds,
  edgeDockTriggerBounds,
  normalizeEdgeDockSide
} = require('../../src/electron/edgeDock/geometry');
const { bubbleCommands, peekCommands, railCommands } = require('../../src/electron/renderer/edgeDock/shapes');
const { edgeDockMenuPatch, normalizeEdgeDockPreferences } = require('../../src/electron/settings/desktopSurfaces.mts');

// A display whose system Dock takes the bottom 80px.
const displayBounds = { x: 0, y: 0, width: 1440, height: 900 };
const workArea = { x: 0, y: 25, width: 1440, height: 795 };
const side = 'bottom';
const kinds = ['stat', 'provider', 'provider'];
const railAt = (offset, area = workArea, cellKinds = kinds) => edgeDockRailBounds({ workArea: area, displayBounds, side, offset, cellKinds });
const within = (outer, inner) => inner.x >= outer.x && inner.y >= outer.y
  && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;

test('bottom is a known side that starts at the right end', () => {
  assert.equal(normalizeEdgeDockSide('bottom'), 'bottom');
  assert.equal(edgeDockDefaultOffset('bottom'), 1);
  assert.equal(edgeDockDefaultOffset('right'), 0.3);
});

test('the bottom rail lies centred in the system Dock strip and travels along it', () => {
  const start = railAt(0);
  const end = railAt(1);
  assert.equal(start.height, m.railWidth);
  assert.equal(start.y + start.height / 2, (820 + 900) / 2);
  assert.equal(start.x, m.screenMargin);
  assert.equal(end.x + end.width, 1440 - m.screenMargin);
  assert.equal(start.cells.compact, true, 'the rail is too shallow for full-size rings');
});

test('a thin or missing Dock strip keeps the bottom rail on the display', () => {
  for (const height of [875, 835]) {
    const rail = railAt(1, { ...workArea, height });
    assert.ok(within(displayBounds, rail));
    assert.equal(rail.y + rail.height, 896);
  }
  const besideDock = railAt(0, { x: 70, y: 25, width: 1370, height: 875 });
  assert.equal(besideDock.x, 70 + m.screenMargin, 'a Dock on the left is not covered');
});

test('a crowded bottom rail compresses and stays inside the work area', () => {
  const crowded = Array.from({ length: 40 }, () => 'provider');
  const rail = railAt(1, workArea, crowded);
  assert.ok(within({ x: 0, y: 0, width: 1440, height: 900 }, rail));
  assert.equal(edgeDockFittingScale({ workArea, side, cellKinds: crowded, scale: 1.5 }), 1);
  assert.equal(edgeDockFittingScale({ workArea, side, cellKinds: Array(12).fill('provider'), scale: 1.25 }), 1.25,
    'the width decides, not the height');
});

test('bottom cells resolve along the rail', () => {
  const rail = railAt(0.5);
  const y = rail.y + rail.height / 2;
  rail.cells.tops.forEach((start, index) => {
    assert.equal(edgeDockCellAt({ x: rail.x + start + 1, y }, rail, 3, m, side), index);
  });
  assert.equal(edgeDockCellAt({ x: rail.x + 2, y }, rail, 3, m, side), null);
  assert.equal(edgeDockCellAt({ x: rail.x + rail.cells.tops[0] + 1, y: rail.y + rail.height - 1 }, rail, 3, m, side), null);
});

test('the bottom handle, zones and trigger sit on the physical display edge', () => {
  const rail = railAt(1);
  const peek = edgeDockPeekBounds({ workArea, displayBounds, side, railBounds: rail });
  assert.deepEqual([peek.width, peek.height, peek.y + peek.height], [m.peekLength, m.peekWidth, 900]);
  const handle = edgeDockHandleBounds({ side, peekBounds: peek });
  assert.deepEqual([handle.width, handle.height, handle.y + handle.height], [m.handleLength, m.handleWidth, 900]);
  const zones = edgeDockHandleZones({ side, peekBounds: peek });
  assert.deepEqual(zones.wake, { x: peek.x, y: 900 - m.wakeDepth, width: peek.width, height: m.wakeDepth });
  const trigger = edgeDockTriggerBounds({ workArea, displayBounds, side, railBounds: rail });
  assert.deepEqual(trigger, { x: rail.x, y: 900 - m.triggerDepth, width: rail.width, height: m.triggerDepth },
    'the rest of the Dock strip does not reveal the rail');
  const overshoot = edgeDockOvershootBounds({ side, triggerBounds: trigger, railBounds: rail });
  assert.equal(overshoot.y, rail.y + rail.height, 'no dead gap between the capsule and the edge');
  assert.equal(overshoot.y + overshoot.height, 900 + m.overshootDepth);
});

test('the card opens above the bottom rail and keeps its tail on a clamped cell', () => {
  const rail = railAt(1);
  const last = kinds.length - 1;
  const center = rail.x + rail.cells.tops[last] + rail.cells.heights[last] / 2;
  const card = edgeDockBubbleBounds({ railBounds: rail, cellIndex: last, height: 200, workArea, side });
  assert.equal(card.y + card.height + m.bubbleGap, rail.y);
  assert.deepEqual([card.width, card.height], [m.bubbleWidth, 200 + m.bubbleTail]);
  assert.equal(card.x + card.width, 1440 - m.screenMargin);
  assert.equal(card.x + card.tailY, Math.round(center));
  const grown = edgeDockBubbleBounds({ railBounds: rail, cellIndex: last, height: 300, anchorHeight: 200, workArea, side });
  assert.equal(grown.y + grown.height, card.y + card.height, 'history grows upward');
  const corridor = edgeDockCorridorBounds(rail, card, 6, side);
  assert.deepEqual(corridor, { x: card.x, y: card.y + card.height - 6, width: card.width, height: m.bubbleGap + 12 });
});

test('the refresh button sits beside the bottom rail and moves inward at the right end', () => {
  const free = edgeDockRefreshBounds({ workArea, displayBounds, side, railBounds: railAt(0) });
  const rail = railAt(1);
  const clamped = edgeDockRefreshBounds({ workArea, displayBounds, side, railBounds: rail });
  assert.ok(free.x > railAt(0).x + railAt(0).width - m.shoulder);
  assert.ok(clamped.x + clamped.width < rail.x + m.shoulder);
  for (const button of [free, clamped]) assert.equal(button.y + button.height / 2, rail.y + rail.height / 2);
});

test('the refresh button stays on the display when a crowded rail leaves no room at either end', () => {
  const crowded = railAt(1, workArea, Array.from({ length: 40 }, () => 'provider'));
  for (const x of [0, -1440]) {
    const shift = (rect) => ({ ...rect, x: rect.x + x });
    const button = edgeDockRefreshBounds({ workArea: shift(workArea), displayBounds: shift(displayBounds), side, railBounds: shift(crowded) });
    assert.ok(within(shift(displayBounds), button));
    assert.ok(button.x + button.width <= x + crowded.x + crowded.cells.tops[0], 'it covers no cell');
  }
});

test('a bottom edge saved on a Mac loads as the right edge elsewhere', () => {
  const saved = {
    edgeDockSide: 'bottom', edgeDockOffset: 1, edgeDockAllDisplaysSide: 'bottom',
    edgeDockDisplayPlacements: {
      1: { side: 'bottom', offset: 0.9, floatingX: null },
      2: { side: 'left', offset: 0.7, floatingX: null }
    }
  };
  const load = (platform) => {
    const { edgeDockSide, edgeDockOffset, edgeDockAllDisplaysSide, edgeDockDisplayPlacements } = normalizeEdgeDockPreferences(saved, undefined, platform);
    return { edgeDockSide, edgeDockOffset, edgeDockAllDisplaysSide, edgeDockDisplayPlacements };
  };
  assert.deepEqual(load('darwin'), saved);
  for (const platform of ['win32', 'linux']) {
    assert.deepEqual(load(platform), {
      edgeDockSide: 'right', edgeDockOffset: 0.3, edgeDockAllDisplaysSide: 'right',
      edgeDockDisplayPlacements: { 1: { side: 'right', offset: 0.3, floatingX: null }, 2: saved.edgeDockDisplayPlacements[2] }
    });
  }
});

test('an edit cannot save a bottom edge outside macOS', () => {
  const saved = normalizeEdgeDockPreferences({ edgeDockSide: 'left', edgeDockOffset: 0.6 }, undefined, 'win32');
  for (const platform of ['win32', 'linux']) {
    const single = normalizeEdgeDockPreferences(saved, { edgeDockSide: 'bottom' }, platform);
    assert.deepEqual([single.edgeDockSide, single.edgeDockOffset], ['right', 0.6]);
    const all = normalizeEdgeDockPreferences(saved, { edgeDockAllDisplays: true, edgeDockSide: 'bottom' }, platform);
    assert.deepEqual([all.edgeDockSide, all.edgeDockAllDisplaysSide], ['left', 'right']);
  }
  const mac = normalizeEdgeDockPreferences(saved, { edgeDockAllDisplays: true, edgeDockSide: 'bottom' }, 'darwin');
  assert.equal(mac.edgeDockAllDisplaysSide, 'bottom');
});

test('dragging into the bottom strip docks there, and only where it is offered', () => {
  const drop = (pointer, options = {}) => edgeDockPlacementForDrop({ workArea, displayBounds, pointer, grabOffsetX: 32, grabOffsetY: 60, cellKinds: kinds, bottomEdge: true, ...options });
  const placed = drop({ x: 700, y: 870 });
  assert.equal(placed.side, 'bottom');
  assert.equal(placed.floatingX, null);
  assert.ok(Math.abs(railAt(placed.offset).x - 640) <= 1, 'the grabbed point stays under the pointer');
  assert.notEqual(drop({ x: 700, y: 870 }, { bottomEdge: false }).side, 'bottom');
  assert.notEqual(drop({ x: 700, y: 600 }, { side: 'bottom' }).side, 'bottom', 'pulling up undocks it');
  assert.equal(drop({ x: 1410, y: 880 }, { side: 'right' }).side, 'right', 'sliding down the right edge stays on it');
  assert.equal(drop({ x: 1410, y: 880 }, { side: 'bottom' }).side, 'bottom', 'nudging a rail at the right end stays on the bottom');
});

test('bottom silhouettes are the right-edge ones with the axes swapped', () => {
  const swap = commands => commands.map(([op, ...p]) => [op, ...p.map((_, i) => p[i ^ 1])]);
  assert.deepEqual(railCommands({ width: 300, height: 64, side, shoulder: 28, radius: 20, floating: true }),
    swap(railCommands({ width: 64, height: 300, shoulder: 28, radius: 20, floating: true })));
  assert.deepEqual(peekCommands({ width: 88, height: 10, side, handleWidth: 6, handleLength: 72 }),
    swap(peekCommands({ width: 10, height: 88, handleWidth: 6, handleLength: 72 })));
  const card = bubbleCommands({ width: 280, height: 172, side, tail: 12, tailY: 90, neck: 18, radius: 18 });
  assert.ok(card.some(([op, ...p]) => op === 'C' && p[4] === 90 && p[5] === 171), 'the tail points down at the cell');
});

test('changing axis resets the offset; changing side or re-docking keeps it', () => {
  const edit = (current, patch) => normalizeEdgeDockPreferences(current, patch, 'darwin');
  const right = edit({ edgeDockSide: 'right', edgeDockOffset: 0.6 });
  const bottom = edit(right, { edgeDockSide: 'bottom' });
  assert.deepEqual([bottom.edgeDockSide, bottom.edgeDockOffset], ['bottom', 1]);
  assert.equal(edit({ ...bottom, edgeDockOffset: 0.8 }, { edgeDockSide: 'bottom' }).edgeDockOffset, 0.8);
  assert.equal(edit(bottom, { edgeDockSide: 'left' }).edgeDockOffset, 0.3);
  assert.equal(edit(right, { edgeDockSide: 'left' }).edgeDockOffset, 0.6);
  assert.deepEqual(edgeDockMenuPatch(right, { edgeDockSide: 'bottom' }), { edgeDockSide: 'bottom', edgeDockFloatingX: null, edgeDockOffset: 1 });
});
