// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createStageHandoff } = require('../../src/electron/edgeDock/stageHandoff');

/** @param {import('node:test').TestContext} t */
function fixture(t, { there = true } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  /** @type {[string, number][]} */
  const asked = [];
  /** @type {string[]} */
  const events = [];
  const page = { there };
  const handoff = createStageHandoff({
    requestPaint: (surface, token) => { if (page.there) asked.push([surface, token]); return page.there; },
    onSwap: (surface) => events.push(`swap ${surface}`), onLate: (surface) => events.push(`late ${surface}`)
  });
  return { handoff, asked, events, page };
}

test('a window takes over only once its page has painted it, and is asked once', (t) => {
  const { handoff, asked, events } = fixture(t);
  handoff.to('stage', 'a');
  handoff.to('stage', 'a');
  assert.deepEqual(asked.map(([surface]) => surface), ['stage']);
  assert.deepEqual([handoff.shown, handoff.pending], ['rail', true]);
  handoff.painted('rail', asked[0][1]);
  handoff.painted('stage', asked[0][1] + 1);
  assert.deepEqual(events, [], 'only the window and the request that are awaited count');
  handoff.painted('stage', asked[0][1]);
  assert.deepEqual([handoff.shown, handoff.pending, ...events], ['stage', false, 'swap stage']);
  t.mock.timers.tick(5000);
  assert.deepEqual(events, ['swap stage']);
});

test('going back before the swap keeps the window on screen, whatever its page answers later', (t) => {
  const { handoff, asked, events } = fixture(t);
  handoff.to('stage');
  handoff.to('rail');
  handoff.painted('stage', asked[0][1]);
  t.mock.timers.tick(5000);
  assert.deepEqual([handoff.shown, handoff.pending, events.length], ['rail', false, 0]);
});

test('a window placed at another size meanwhile has to paint again', (t) => {
  const { handoff, asked, events } = fixture(t);
  handoff.to('stage', '10x10');
  handoff.to('stage', '20x20');
  assert.equal(asked.length, 2);
  handoff.painted('stage', asked[0][1]);
  assert.equal(events.length, 0);
  handoff.painted('stage', asked[1][1]);
  assert.deepEqual(events, ['swap stage']);
});

test('a page that never answers brings the rail back but not the stage', (t) => {
  const { handoff, asked, events, page } = fixture(t);
  handoff.to('stage');
  t.mock.timers.tick(5000);
  assert.deepEqual([handoff.shown, handoff.pending, ...events], ['rail', false, 'late stage']);
  handoff.to('stage');
  handoff.painted('stage', asked[1][1]);
  handoff.to('rail');
  t.mock.timers.tick(5000);
  assert.deepEqual([handoff.shown, events.at(-1)], ['rail', 'swap rail']);
  page.there = false;
  handoff.to('stage');
  assert.equal(handoff.pending, false, 'a page still loading is asked again on the next frame');
});

test('concealed, the rail comes back once painted, and a reset gives it up at once', (t) => {
  const { handoff, asked, events } = fixture(t);
  handoff.conceal();
  assert.equal(handoff.shown, null);
  handoff.to('rail');
  handoff.painted('rail', asked[0][1]);
  assert.deepEqual([handoff.shown, ...events], ['rail', 'swap rail']);
  handoff.to('stage');
  handoff.reset();
  t.mock.timers.tick(5000);
  assert.deepEqual([handoff.shown, events.length], ['rail', 1]);
});
