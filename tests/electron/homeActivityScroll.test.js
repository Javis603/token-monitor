// @ts-check
'use strict';
// Chromium clamps scroll offsets to the overflow and emits scroll on the next
// frame, after the size changes but before ResizeObserver callbacks.
const assert = require('node:assert/strict');
const test = require('node:test');
const heatmap = require('../../src/electron/renderer/home/activityHeatmap');
const overview = require('../../src/electron/renderer/homeOverview');

class ScrollerDouble extends EventTarget {
  /** @param {number} clientWidth @param {number} scrollWidth */
  constructor(clientWidth, scrollWidth) {
    super();
    this.clientWidth = clientWidth;
    /** @type {(() => void)|null} */
    this.resize = null;
    this.disconnected = false;
    const scroller = this;
    this.ownerDocument = { defaultView: { ResizeObserver: class {
      /** @param {() => void} callback */
      constructor(callback) { scroller.resize = callback; }
      observe() {}
      disconnect() { scroller.disconnected = true; }
    } } };
    this.scrollWidth = scrollWidth;
    this.effectiveMax = Infinity;
    this.left = 0;
    this.scrollPending = false;
    this.classList = { toggle() {}, add() {}, remove() {}, contains: () => false };
  }
  get scrollLeft() { return this.left; }
  /** @param {number} value */
  set scrollLeft(value) {
    const next = Math.max(0, Math.min(this.scrollWidth - this.clientWidth, this.effectiveMax, value));
    if (next === this.left) return;
    this.left = next;
    this.scrollPending = true;
  }
  /** @param {string} selector */
  querySelector(selector) {
    return selector === '.dash-heatmap' ? { getBoundingClientRect: () => ({ width: this.scrollWidth }) } : null;
  }
}

function fixture({ clientWidth = 300, scrollWidth = 640 } = {}) {
  /** @type {{homeActivityScrollLeft: number|null, homeActivityFollowEnd: boolean}} */
  const state = { homeActivityScrollLeft: null, homeActivityFollowEnd: true };
  const tooltip = { dataset: { visible: 'false' }, style: {}, setAttribute() {}, querySelector() { return null; } };
  const opened = /** @type {string[]} */ ([]);
  const controller = heatmap.create({
    state, overview, openUsageDay(day) { opened.push(day); },
    getTooltip: () => /** @type {HTMLElement} */ (/** @type {unknown} */ (tooltip)),
    moveTooltip() {}, formatCompact: String
  });
  const scroller = new ScrollerDouble(clientWidth, scrollWidth);
  let ready = 0;
  /** @param {ScrollerDouble|null} target */
  const bind = target => controller.bind(/** @type {HTMLElement|null} */ (/** @type {unknown} */ (target)), () => { ready++; });
  bind(scroller);
  const dispatchScroll = () => {
    if (!scroller.scrollPending) return;
    scroller.scrollPending = false;
    scroller.dispatchEvent(new Event('scroll'));
  };
  // One rendered frame at a new panel width: the size changes first, queued scroll
  // events fire, then ResizeObserver delivers the settled layout.
  /** @param {number} width */
  const frame = (width) => {
    scroller.clientWidth = width;
    scroller.scrollLeft = scroller.left; // re-clamp to the new overflow
    dispatchScroll();
    scroller.resize?.();
  };
  /** @param {number} width */
  const resizeTo = (width, step = 10) => {
    while (scroller.clientWidth !== width) {
      const delta = width - scroller.clientWidth;
      frame(scroller.clientWidth + Math.sign(delta) * Math.min(step, Math.abs(delta)));
    }
    frame(width);
    frame(width);
  };
  /** @param {number} left */
  const userScroll = (left) => { scroller.scrollLeft = left; dispatchScroll(); };
  const max = () => Math.max(0, scroller.scrollWidth - scroller.clientWidth);
  return { opened, bind, tooltip, get ready() { return ready; }, scroller, state, resizeTo, userScroll, max, settle: () => frame(scroller.clientWidth) };
}

test('Home activity heatmap returns to the newest week after widening past the content and narrowing again', () => {
  const f = fixture();
  f.settle();
  assert.equal(f.scroller.scrollLeft, f.max(), 'opens on the newest week');

  f.resizeTo(700);
  assert.equal(f.max(), 0, 'the whole year fits');

  f.resizeTo(300);
  assert.equal(f.state.homeActivityFollowEnd, true, 'restoring the right edge is not a user scroll');
  assert.equal(f.scroller.scrollLeft, f.max(), 'narrowing lands on the newest week again');
});

test('Home activity heatmap keeps a deliberate scroll back across resizes', () => {
  const f = fixture();
  f.settle();
  f.userScroll(100);
  assert.equal(f.state.homeActivityFollowEnd, false);

  f.resizeTo(500);
  f.resizeTo(300);
  assert.equal(f.scroller.scrollLeft, 100, 'scroll back position survives the resize');

  f.userScroll(f.max());
  assert.equal(f.state.homeActivityFollowEnd, true, 'scrolling back to the end follows the newest week again');
  f.resizeTo(700);
  f.resizeTo(300);
  assert.equal(f.scroller.scrollLeft, f.max());
});

test('widening past a saved offset does not opt back into following the newest week', () => {
  const f = fixture();
  f.settle();
  f.userScroll(140);
  f.resizeTo(580);
  assert.equal(f.scroller.scrollLeft, 60, 'the viewport temporarily clamps the offset');
  assert.equal(f.state.homeActivityScrollLeft, 140);
  assert.equal(f.state.homeActivityFollowEnd, false);
  f.resizeTo(700);
  f.resizeTo(300);
  assert.equal(f.scroller.scrollLeft, 140);

  f.resizeTo(580);
  f.userScroll(25);
  f.resizeTo(300);
  assert.equal(f.scroller.scrollLeft, 25, 'new user input supersedes the saved offset');
  f.userScroll(f.max());
  assert.equal(f.state.homeActivityFollowEnd, true);
});

test('widening exactly to the saved offset leaves the next near-edge scroll in control', () => {
  const f = fixture();
  f.settle();
  f.userScroll(140);
  f.resizeTo(500);
  assert.equal(f.max(), 140);
  assert.equal(f.scroller.scrollLeft, 140);
  assert.equal(f.state.homeActivityFollowEnd, false);
  f.userScroll(139);
  assert.equal(f.state.homeActivityScrollLeft, 139);
  assert.equal(f.state.homeActivityFollowEnd, true);
  f.resizeTo(300);
  assert.equal(f.scroller.scrollLeft, f.max());
});

test('a delayed clamp event after ResizeObserver still preserves the selected week', () => {
  const f = fixture();
  f.settle();
  f.userScroll(140);
  f.scroller.clientWidth = 580;
  f.scroller.scrollLeft = 140; // Chromium clamps before delivering scroll.
  assert.equal(f.scroller.scrollLeft, 60);
  f.scroller.resize?.();
  f.settle();
  assert.equal(f.state.homeActivityFollowEnd, false);
  f.resizeTo(300);
  assert.equal(f.scroller.scrollLeft, 140);
});

test('a small movement inside the end threshold after a clamp resumes following', () => {
  const f = fixture();
  f.settle();
  f.userScroll(140);
  f.resizeTo(580);
  assert.equal(f.scroller.scrollLeft, 60);
  f.userScroll(59);
  assert.equal(f.state.homeActivityScrollLeft, 59);
  assert.equal(f.state.homeActivityFollowEnd, true);
  f.resizeTo(300);
  assert.equal(f.scroller.scrollLeft, f.max());
});

test('Home activity heatmap records the next user scroll after a restore that Chromium clamps to a no-op', () => {
  const f = fixture();
  f.settle();

  // Chromium can round the measured overflow up to 341px while the
  // actual scroll limit is still 340px, especially at fractional zoom.
  f.scroller.scrollWidth = 641;
  f.scroller.effectiveMax = 340;
  f.settle();
  assert.equal(f.scroller.scrollLeft, 340);
  assert.equal(f.scroller.scrollPending, false);

  f.userScroll(100);
  assert.equal(f.state.homeActivityScrollLeft, 100);
  assert.equal(f.state.homeActivityFollowEnd, false);
});

test('Home activity heatmap records a drag that shares a scroll event with a pending restore', () => {
  const f = fixture();
  assert.equal(f.scroller.scrollPending, true, 'initial right-edge restore has not dispatched yet');
  const down = Object.assign(new Event('pointerdown', { cancelable: true }), {
    button: 0, pointerType: 'mouse', clientX: 100, pointerId: 1
  });
  const move = Object.assign(new Event('pointermove', { cancelable: true }), { clientX: 180, pointerId: 1 });
  assert.equal(f.scroller.dispatchEvent(down), false, 'suppresses native mouse drag');
  assert.equal(f.scroller.dispatchEvent(move), false);
  assert.equal(f.scroller.scrollLeft, 260);

  f.settle();
  assert.equal(f.state.homeActivityScrollLeft, 260);
  assert.equal(f.state.homeActivityFollowEnd, false);
  f.resizeTo(310);
  assert.equal(f.scroller.scrollLeft, 260);
});

test('only the captured pointer can move or end a heatmap drag, including capture loss', () => {
  const f = fixture();
  f.settle();
  /** @param {string} type @param {number} pointerId @param {number} clientX */
  const send = (type, pointerId, clientX) => f.scroller.dispatchEvent(
    Object.assign(new Event(type, { cancelable: true }), { button: 0, pointerType: 'mouse', pointerId, clientX })
  );
  send('pointerdown', 1, 30);
  send('pointermove', 1, 80);
  assert.equal(f.scroller.scrollLeft, 290);
  send('lostpointercapture', 1, 80);
  send('pointermove', 1, 150);
  assert.equal(f.scroller.scrollLeft, 290, 'losing capture ends the drag even without pointerup');
  send('pointerdown', 2, 30);
  send('pointermove', 1, 160);
  assert.equal(f.scroller.scrollLeft, 290);
  send('pointercancel', 1, 160);
  send('pointermove', 2, 80);
  assert.equal(f.scroller.scrollLeft, 240);
  send('pointerup', 2, 80);
  send('pointermove', 2, 90);
  assert.equal(f.scroller.scrollLeft, 240);
});

test('Home activity heatmap leaves vertical wheel and touch gestures to native scrolling', () => {
  const f = fixture();
  f.settle();
  const left = f.scroller.scrollLeft;
  const wheel = Object.assign(new Event('wheel', { cancelable: true }), { deltaY: 30 });
  const touch = Object.assign(new Event('pointerdown', { cancelable: true }), { button: 0, pointerType: 'touch' });
  assert.equal(f.scroller.dispatchEvent(wheel), true);
  assert.equal(wheel.cancelBubble, false);
  assert.equal(f.scroller.dispatchEvent(touch), true);
  assert.equal(f.scroller.scrollLeft, left);
});

test('Home activity waits for a settled width and reveals the retained heatmap once', () => {
  const f = fixture({ clientWidth: 0 });
  f.settle();
  assert.equal(f.ready, 0);
  f.resizeTo(300);
  f.bind(f.scroller);
  f.settle();
  assert.equal(f.ready, 1);
  assert.equal(f.scroller.disconnected, false);
});

test('a retired heatmap ignores pending layout, scroll and pointer events after remount', () => {
  const f = fixture();
  f.settle();
  f.userScroll(75);
  f.bind(null);
  assert.ok(f.scroller.disconnected);
  const next = new ScrollerDouble(300, 640);
  f.bind(next);
  assert.equal(next.scrollLeft, 75);
  next.dispatchEvent(new Event('scroll'));
  f.tooltip.dataset.visible = 'true';
  f.userScroll(180);
  f.scroller.dispatchEvent(new Event('pointerleave'));
  f.scroller.resize?.();
  assert.equal(f.state.homeActivityScrollLeft, 75);
  assert.equal(f.scroller.scrollLeft, 180, 'an already queued layout cannot restore an old scroller');
  assert.equal(f.tooltip.dataset.visible, 'true');
  next.scrollLeft = 90;
  next.dispatchEvent(new Event('scroll'));
  assert.equal(f.state.homeActivityScrollLeft, 90);
  assert.equal(f.tooltip.dataset.visible, 'false');
});

test('a captured click opens one day, while dragging back to the same cell does not', () => {
  const { scroller, opened } = fixture();
  const cell = { getAttribute: () => '2026-01-03' };
  let overCell = true;
  Object.assign(scroller, { closest: () => overCell ? cell : null });
  Object.assign(scroller.ownerDocument, { elementFromPoint: () => scroller });
  for (const drag of [false, true]) {
    overCell = true;
    const pointer = { button: 0, pointerType: 'mouse', pointerId: 1, clientX: 100, clientY: 10 };
    scroller.dispatchEvent(Object.assign(new Event('pointerdown'), pointer));
    if (drag) scroller.dispatchEvent(Object.assign(new Event('pointermove'), pointer, { clientX: 140 }));
    scroller.dispatchEvent(Object.assign(new Event('pointerup'), pointer));
    overCell = false;
    scroller.dispatchEvent(new Event('click'));
  }
  assert.deepEqual(opened, ['2026-01-03']);
});
