'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const rendererDir = path.join(__dirname, '..', '..', 'src', 'electron', 'renderer');
const verticalDragSort = require('../../src/electron/renderer/verticalDragSort.js');

function readRendererFile(name) {
  return fs.readFileSync(path.join(rendererDir, name), 'utf8');
}

function cssRule(source, selector) {
  const match = new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]+)\\}`).exec(source);
  assert.ok(match, `${selector} rule should exist`);
  return match[1];
}

// The controller is loaded through a fake `window` rather than `require`, so the
// same UMD path the renderer uses is what these tests exercise.
function loadController(context) {
  vm.runInNewContext(readRendererFile('rowDragController.js'), context);
  return context.window.TokenMonitorRowDragController;
}

// A three-row list in a 500px panel anchored at viewport top, so a client Y and
// the controller's content-space Y are the same number.
function createDragHarness(config = {}) {
  const listeners = new Map();
  const frames = [];
  const timers = [];
  const window = {
    addEventListener(type, listener) {
      const entries = listeners.get(type) || [];
      entries.push(listener);
      listeners.set(type, entries);
    },
    removeEventListener(type, listener) {
      listeners.set(type, (listeners.get(type) || []).filter((entry) => entry !== listener));
    }
  };
  const api = loadController({
    window,
    requestAnimationFrame: (callback) => frames.push(callback),
    cancelAnimationFrame: () => {},
    setTimeout: (callback) => timers.push(callback)
  });

  // Pointer capture is stateful so the release path in finishRowDrag is actually
  // reached: a fake whose hasPointerCapture always answers false skips it.
  const captured = new Set();
  const makeRow = (id, top) => {
    const classes = new Set();
    const styles = new Map();
    const rowListeners = [];
    return {
      dataset: { provider: id },
      classes,
      styles,
      rowListeners,
      style: {
        setProperty: (key, value) => styles.set(key, value),
        removeProperty: (key) => styles.delete(key)
      },
      classList: { add: (value) => classes.add(value), remove: (value) => classes.delete(value) },
      getBoundingClientRect: () => ({ top, left: top, width: 40, right: top + 40, height: 40, bottom: top + 40 }),
      contains: () => true,
      addEventListener: (type, listener) => rowListeners.push({ type, listener }),
      removeEventListener: (type, listener) => {
        const index = rowListeners.findIndex((entry) => entry.type === type && entry.listener === listener);
        if (index >= 0) rowListeners.splice(index, 1);
      },
      setPointerCapture: (pointerId) => captured.add(pointerId),
      hasPointerCapture: (pointerId) => captured.has(pointerId),
      releasePointerCapture: (pointerId) => captured.delete(pointerId)
    };
  };
  const rows = [makeRow('a', 0), makeRow('b', 40), makeRow('c', 80)];
  const panel = { scrollTop: 0, scrollLeft: 0, getBoundingClientRect: () => ({ top: 0, bottom: 500, left: 0, right: 500 }) };
  const listClasses = new Set();
  const list = {
    classes: listClasses,
    classList: { add: (value) => listClasses.add(value), remove: (value) => listClasses.delete(value) },
    querySelectorAll: () => rows
  };

  let expanded = config.initialExpanded || '';
  const controller = api.createRowDragController({
    dragSort: verticalDragSort,
    getList: () => list,
    getScrollPanel: () => panel,
    rowSelector: '.row',
    idKey: 'provider',
    dragExcluded: '.excluded',
    getExpanded: () => expanded,
    setExpanded: (value) => { expanded = value; },
    ...config
  });

  return {
    controller,
    frames,
    timers,
    rows,
    panel,
    list,
    captured,
    expandedNow: () => expanded,
    press: (clientY, target = { closest: () => null }) => controller.startRowDrag({
      button: 0,
      pointerId: 1,
      clientY,
      clientX: clientY,
      currentTarget: rows[0],
      target
    }, 'a'),
    // Only pointer events carry an id. A window blur has none, and that is
    // exactly what the abort guard's `pointerId != null` branch exists for, so
    // handing blur a synthetic id would test the wrong branch.
    dispatch: (type, event = {}) => {
      const payload = { preventDefault() {}, ...event };
      if (/pointer/.test(type) && payload.pointerId == null) payload.pointerId = 1;
      for (const listener of [...(listeners.get(type) || [])]) listener(payload);
    },
    // `lostpointercapture` is registered on the row, not the window.
    dispatchRow: (type, event = {}) => {
      const payload = { pointerId: 1, preventDefault() {}, ...event };
      for (const entry of [...rows[0].rowListeners]) {
        if (entry.type === type) entry.listener(payload);
      }
    }
  };
}

test('horizontal provider strips reorder on X and release their transforms on drop or cancellation', () => {
  const orders = [];
  const f = createDragHarness({ axis: 'x', applyOrder: order => orders.push([...order]) });
  f.press(20);
  f.dispatch('pointermove', { clientX: 22, clientY: 200 });
  assert.equal(f.captured.size, 0, 'vertical movement does not start a horizontal drag');
  f.dispatch('pointermove', { clientX: 110, clientY: 20 });
  assert.equal(f.rows[0].styles.get('--drag-x'), '90px');
  assert.equal(f.rows[0].styles.has('--drag-y'), false);
  assert.equal(f.rows[1].styles.get('--drag-shift'), '-40px');
  f.dispatch('pointerup');
  assert.deepEqual(orders, [['b', 'c', 'a']]);
  assert.equal(f.rows[0].styles.has('--drag-x'), false);
  assert.equal(f.captured.size, 0);
  f.press(20);
  f.dispatch('pointermove', { clientX: 110 });
  f.dispatch('pointercancel');
  assert.equal(orders.length, 1, 'cancellation does not commit');
  assert.equal(f.rows[0].styles.has('--drag-x'), false);
  assert.equal(f.rows[1].styles.has('--drag-shift'), false);
});

test('limit provider expansion goes through one shared helper', () => {
  const app = readRendererFile('app.js');
  assert.match(app, /function setLimitProviderSettingsExpanded\(providerId\) \{/);
  // Account rows notify their original live toggle; automatic/provider-only
  // panels use the same outer helper directly.
  assert.match(app, /const toggleOptions = \(\) => \{[\s\S]*?accountToggle\.click\(\);[\s\S]*?setLimitProviderSettingsExpanded\(/);
  assert.match(app, /main\.addEventListener\('click', toggleOptions\)/);
  assert.match(app, /function syncLimitProviderAccountExpansion\(providerId, expanded\)/);
});

test('the limit provider row carries the drag transform contract', () => {
  const css = readRendererFile('styles.css');
  const row = cssRule(css, '.settings-panel .limit-provider-row');
  assert.match(row, /position: relative;/);
  // The base row never advertises a grab interaction; expandable rows get a
  // separate pointer affordance and only an active drag uses grabbing.
  assert.doesNotMatch(row, /cursor: grab;/);
  assert.match(row, /touch-action: pan-y;/);
  assert.match(row, /transform: translateY\(calc\(var\(--drag-y, 0px\) \+ var\(--drag-shift, 0px\)\)\);/);
  assert.match(row, /transform 170ms cubic-bezier\(0\.22, 1, 0\.36, 1\)/);
});

test('the dragged row floats without a transform transition', () => {
  const css = readRendererFile('styles.css');
  const dragging = cssRule(css, '.settings-panel .limit-provider-row.dragging');
  assert.match(dragging, /z-index: 2;/);
  assert.match(dragging, /cursor: grabbing;/);
  assert.doesNotMatch(dragging, /transform \d/);
});

test('the reordering list dims its other rows and freezes the accordion', () => {
  const css = readRendererFile('styles.css');
  assert.match(css, /\.limit-provider-list\.drag-active \.limit-provider-row:not\(\.dragging\) \{ opacity: 0\.78; \}/);
  assert.match(css, /\.limit-provider-list\.is-reordering \.accordion-animated-container \{ transition: none; \}/);
});

test('shared-controller lists use the dragging state instead of the legacy handle state', () => {
  const css = readRendererFile('styles.css');
  assert.doesNotMatch(css, /\.settings-panel \.limit-provider-row\.is-dragging/);
  assert.doesNotMatch(css, /\.tool-preference-row\.is-dragging/);
  assert.doesNotMatch(css, /\.view-preference-row\.is-dragging/);
  assert.doesNotMatch(css, /\.home-module-preference-row\.is-dragging/);
  assert.doesNotMatch(css, /\.home-limit-provider-row\.is-dragging/);
  assert.doesNotMatch(css, /\.status-provider-row\.is-dragging/);
  assert.match(css, /\.view-preference-row\.dragging,/);
  assert.match(css, /\.status-provider-row\.dragging \{/);
});

test('reduced motion drops the transition on every shared-controller list', () => {
  const css = readRendererFile('styles.css');
  const block = css.slice(css.lastIndexOf('@media (prefers-reduced-motion: reduce)'));
  assert.match(block, /\.settings-panel \.limit-provider-row \{ transition: none; \}/);
  assert.match(block, /\.tool-preference-row \{ transition: none; \}/);
  assert.match(block, /\.view-preference-row,[\s\S]*?\.status-provider-row \{ transition: none; \}/);
});

// The grab handle was the only hint that the rows could be reordered, so
// removing it leaves the list with no affordance unless the note says so.
test('the limits section tells the user rows can be dragged', () => {
  const html = readRendererFile('index.html');
  // The search field sits between the two, so this is "above the list", not
  // "immediately before it".
  assert.match(html, /<p class="settings-note" data-i18n="settings\.limits\.reorderNote">[\s\S]*?<\/p>[\s\S]*?<div id="limitProviderCheckboxes"/);
  assert.ok(
    html.indexOf('data-i18n="settings.limits.reorderNote"') < html.indexOf('id="limitProviderCheckboxes"'),
    'the reorder note should introduce the list rather than follow it'
  );
  const { MESSAGES } = require('../../src/electron/renderer/i18n');
  for (const [locale, dict] of Object.entries(MESSAGES)) {
    assert.ok(dict['settings.limits.reorderNote'], `${locale}: missing settings.limits.reorderNote`);
  }
});

test('the renderer loads the drag modules', () => {
  const html = readRendererFile('index.html');
  assert.match(html, /<script src="verticalDragSort\.js"><\/script>/);
  assert.doesNotMatch(html, /preferenceDragSort\.js/);
  // The controller consumes the geometry module, so it must load after it.
  assert.ok(
    html.indexOf('<script src="verticalDragSort.js">') < html.indexOf('<script src="rowDragController.js">'),
    'rowDragController.js should load after verticalDragSort.js'
  );
  const app = readRendererFile('app.js');
  assert.match(app, /const verticalDragSortApi = window\.TokenMonitorVerticalDragSort;/);
  assert.match(app, /const rowDragControllerApi = window\.TokenMonitorRowDragController;/);
});

test('limit provider rows drag from the row itself, not a handle', () => {
  const app = readRendererFile('app.js');
  const start = app.indexOf('function renderLimitProviderCheckboxes()');
  const end = app.indexOf('function setLimitProviderSettingsExpanded(');
  assert.ok(start !== -1 && end > start, 'renderLimitProviderCheckboxes should precede the helper');
  const body = app.slice(start, end);
  assert.doesNotMatch(body, /createPreferenceOrderHandle/);
  assert.match(body, /row\.addEventListener\('pointerdown', \(event\) => limitProviderRowDrag\.startRowDrag\(event, id\)\);/);
  // The keyboard reorder entry point moves onto the checkbox, keys unchanged.
  assert.match(body, /cb\.setAttribute\('aria-keyshortcuts', 'ArrowUp ArrowDown Home End'\);/);
  assert.match(body, /cb\.addEventListener\('keydown', \(event\) => onPreferenceOrderKeydown\(event, 'provider', id\)\);/);
});

test('the four Main Screen lists keep the drag handle as an affordance', () => {
  const app = readRendererFile('app.js');
  assert.match(app, /function createPreferenceOrderHandle\(\{ kind, id, label, count \}\)/);
  const handleCalls = app.match(/createPreferenceOrderHandle\(\{/g) || [];
  assert.equal(handleCalls.length, 5, 'one definition plus four remaining call sites');
  const handleBody = app.slice(app.indexOf('function createPreferenceOrderHandle('), app.indexOf('const HOME_MODULE_SUBGROUPS'));
  assert.doesNotMatch(handleBody, /pointerdown/);
  assert.match(handleBody, /aria-keyshortcuts/);
});

test('a stats repaint mid-drag is deferred instead of replacing the rows', () => {
  const app = readRendererFile('app.js');
  assert.match(app, /if \(limitProviderRowDrag\.deferRender\(\)\) return;/);
  const controller = readRendererFile('rowDragController.js');
  assert.match(controller, /function deferRender\(\) \{\s*if \(!drag\) return false;\s*drag\.renderPending = true;\s*return true;\s*\}/);
});

// A repaint held back during the drag is flushed on drop, and it sorts from
// state.settings — which the deferred save has not written yet.
test('the drop mirrors the new order locally before anything can repaint', () => {
  const controller = readRendererFile('rowDragController.js');
  const start = controller.indexOf('function onPointerUp(');
  const end = controller.indexOf('function onDragAbort(', start);
  assert.ok(start !== -1 && end > start);
  const body = controller.slice(start, end);
  const mirror = body.indexOf('mirrorOrder(order, id)');
  const finish = body.indexOf('finishRowDrag(true);', mirror);
  const persist = body.indexOf('persistOrder(order, id, mirrored)', finish);
  assert.ok(mirror !== -1, 'the new order should be mirrored before the drag finishes');
  assert.ok(finish > mirror, 'the mirror must land before the drag is finished and repaints flush');
  assert.ok(persist > finish, 'persisting happens after the landed row has painted');
  // A list whose setting depends on the state the mirror overwrites cannot
  // derive it twice, so the mirror's answer is what the save receives.
  assert.match(body, /const mirrored = mirrorOrder\(order, id\);/);

  // The limits list mirrors into state.settings and saves directly:
  // onPreferenceOrderCommit compares against the value just mirrored, so it
  // would treat the write as a no-op.
  const app = readRendererFile('app.js');
  const wiring = app.slice(app.indexOf('const limitProviderRowDrag = '), app.indexOf('const MAIN_VIEW_SETTINGS = '));
  // The controller hands over ids; the comma-joined setting is this list's own
  // storage format and stays in the wiring.
  let config;
  const inactive = 'plugin:disabled-plugin:quota';
  const state = { settings: { limitProviderOrder: `claude,cursor,${inactive},codex` } };
  const saves = [];
  const helper = app.slice(app.indexOf('function limitProviderOrderWithEnabled('), app.indexOf('function enabledLimitProviderOrder('));
  vm.runInNewContext(`${helper}\n${wiring}`, {
    state, rowDragControllerApi: { createRowDragController: value => { config = value; } },
    verticalDragSortApi: {}, els: {}, LIMIT_PROVIDER_DRAG_EXCLUDED: '',
    setLimitProviderSettingsExpanded() {}, preserveSettingsPanelScroll() {},
    limitProviderOrderApi: require('../../src/electron/renderer/limits/providerOrder'),
    settingsListFilterApi: require('../../src/electron/renderer/settingsListFilter'),
    desktopLimitProviders: () => [{ id: 'claude' }, { id: 'cursor' }, { id: 'codex' }],
    saveSettings: value => saves.push(value)
  });
  // Only the enabled group is dragged; the disabled provider keeps its slot.
  const visibleOrder = ['codex', 'claude'];
  const mirrored = config.mirrorOrder(visibleOrder);
  assert.equal(mirrored, `codex,cursor,${inactive},claude`);
  assert.equal(state.settings.limitProviderOrder, mirrored, 'inactive and disabled slots survive the immediate mirror');
  config.persistOrder(visibleOrder, 'codex', mirrored);
  assert.equal(saves[0].limitProviderOrder, mirrored, 'save uses the preserved value returned before repaint');
  assert.doesNotMatch(wiring, /onPreferenceOrderCommit\(/);
  const controllerSource = readRendererFile('rowDragController.js');
  assert.doesNotMatch(controllerSource, /join\(','\)/, 'serialization belongs to the caller');
});

// Below the 4px threshold a press is a click; above it the drag swallows the
// click. Arming from the row's own controls made that coin-flip decide whether
// the checkbox and the disclosure worked at all.
test('a press on the row own controls never arms a drag', () => {
  const app = readRendererFile('app.js');
  assert.match(app, /const LIMIT_PROVIDER_DRAG_EXCLUDED = 'button:not\(\.limit-provider-main\), input, select, textarea, a, \.accordion-animated-container';/);
  assert.match(app, /dragExcluded: LIMIT_PROVIDER_DRAG_EXCLUDED,/);
  const controller = readRendererFile('rowDragController.js');
  const start = controller.indexOf('function startRowDrag(');
  const body = controller.slice(start, controller.indexOf('function beginRowDrag(', start));
  const guard = body.indexOf('dragExcluded');
  const arm = body.indexOf('drag = {');
  assert.ok(guard !== -1 && arm > guard, 'the guard must run before the drag state is built');
  // `closest` walks past the row, and setupSettingsSections makes the whole
  // section an `.accordion-animated-container` — the same class the per-row
  // options panel uses. Unscoped, the guard matches every row and kills the
  // drag entirely.
  assert.match(body, /rowEl\.contains\(excluded\)/);
});

test('a handle-only list arms the shared controller only from its handle', () => {
  const harness = createDragHarness({ dragStartSelector: '.preference-order-handle' });

  harness.press(10);
  harness.dispatch('pointermove', { clientY: 100 });
  assert.equal(harness.rows[0].classes.has('dragging'), false, 'the row body should not arm a drag');

  const handle = {};
  harness.press(10, {
    closest: (selector) => selector === '.preference-order-handle' ? handle : null
  });
  harness.dispatch('pointermove', { clientY: 100 });
  assert.equal(harness.rows[0].classes.has('dragging'), true, 'the handle should retain the latest drag choreography');
  harness.dispatch('pointerup', { clientY: 100 });
});

test('the provider main row is one accessible disclosure beside the checkbox', () => {
  const app = readRendererFile('app.js');
  const css = readRendererFile('styles.css');
  const start = app.indexOf('function renderLimitProviderCheckboxes(');
  const end = app.indexOf('function limitProviderAccountGroup(', start);
  assert.ok(start !== -1 && end > start);
  const body = app.slice(start, end);

  assert.match(body, /main = document\.createElement\('button'\)/);
  assert.match(body, /main\.className = 'limit-provider-main'/);
  assert.match(body, /main\.setAttribute\('aria-expanded', String\(expanded\)\)/);
  assert.match(body, /main\.setAttribute\('aria-controls', optionsContainer\.id\)/);
  assert.match(body, /const toggleOptions = \(\) => \{/);
  assert.match(body, /main\.addEventListener\('click', toggleOptions\)/);
  assert.doesNotMatch(body, /limit-provider-disclosure|row\.addEventListener\('click'/);
  assert.match(css, /\.limit-provider-main\s*\{[^}]*cursor:\s*pointer/);
  assert.match(css, /\.settings-panel \.limit-provider-row > \.accordion-animated-container\s*\{[^}]*cursor:\s*default/);
});

test('pointer capture starts only after the row crosses the drag threshold', () => {
  const controller = readRendererFile('rowDragController.js');
  const armStart = controller.indexOf('function startRowDrag(');
  const armBody = controller.slice(armStart, controller.indexOf('function beginRowDrag(', armStart));
  assert.doesNotMatch(armBody, /setPointerCapture|lostpointercapture/);

  const moveStart = controller.indexOf('function onPointerMove(');
  const moveBody = controller.slice(moveStart, controller.indexOf('function onPointerUp(', moveStart));
  const threshold = moveBody.indexOf('< threshold');
  const capture = moveBody.indexOf('setPointerCapture');
  const begin = moveBody.indexOf('beginRowDrag()');
  assert.ok(threshold !== -1 && capture > threshold, 'capture should wait until the drag threshold is crossed');
  assert.ok(begin > capture, 'capture should be active before the drag starts moving rows');
  assert.match(moveBody, /addEventListener\('lostpointercapture', onDragAbort\)/);
});

test('the drag releases pointer capture before the reorder', () => {
  const controller = readRendererFile('rowDragController.js');
  const start = controller.indexOf('function finishRowDrag(');
  const body = controller.slice(start, controller.indexOf('function suppressNextClick(', start));
  const release = body.indexOf('releasePointerCapture');
  const reorder = body.indexOf('applyOrder(current.order)');
  assert.ok(release !== -1 && reorder > release, 'capture is released before the node moves');
  assert.match(body, /removeEventListener\('lostpointercapture', onDragAbort\)/);
});

test('the drop preserves settings scroll across the DOM reorder and deferred repaint', () => {
  const controller = readRendererFile('rowDragController.js');
  const start = controller.indexOf('function finishRowDrag(');
  const body = controller.slice(start, controller.indexOf('function suppressNextClick(', start));
  const preserve = body.indexOf('preserveScroll(() => {');
  const reorder = body.indexOf('applyOrder(current.order)');
  const pendingRender = body.indexOf('if (renderPending) requestRender();');

  assert.ok(preserve !== -1, 'drop should snapshot the scroll position before landing');
  assert.ok(reorder > preserve, 'the DOM reorder should happen inside the scroll-preserved transaction');
  assert.ok(pendingRender > reorder, 'a deferred repaint should be covered by the same transaction');

  // The limits list supplies the settings panel guard.
  const app = readRendererFile('app.js');
  const wiring = app.slice(app.indexOf('const limitProviderRowDrag = '), app.indexOf('const MAIN_VIEW_SETTINGS = '));
  assert.match(wiring, /preserveScroll: preserveSettingsPanelScroll,/);
  assert.match(wiring, /applyOrder: \(order\) => applyPreferenceOrder\('provider', order\),/);
  assert.match(wiring, /requestRender: \(\) => renderLimitProviderCheckboxes\(\)/);
});

test('a committed drop suppresses transform settling through the first landed paint', () => {
  const controller = readRendererFile('rowDragController.js');
  const css = readRendererFile('styles.css');
  const helperStart = controller.indexOf('function releaseLandingStyleAfterPaint(');
  const finishStart = controller.indexOf('function finishRowDrag(', helperStart);
  const helper = controller.slice(helperStart, finishStart);
  const finishBody = controller.slice(finishStart, controller.indexOf('function suppressNextClick(', finishStart));
  const landingRule = cssRule(css, '.settings-panel .limit-provider-list.is-landing .limit-provider-row');
  const frames = [];
  const timers = [];
  const removed = [];
  const list = {
    classList: {
      remove(value) { removed.push(value); }
    }
  };

  vm.runInNewContext(
    `${helper}\nreleaseLandingStyleAfterPaint(list);`,
    {
      list,
      requestAnimationFrame: (callback) => frames.push(callback),
      setTimeout: (callback) => timers.push(callback)
    }
  );

  assert.deepEqual(removed, []);
  assert.equal(frames.length, 1);
  frames[0]();
  assert.deepEqual(removed, []);
  assert.equal(timers.length, 1);
  timers[0]();
  assert.deepEqual(removed, ['is-landing']);

  const suppress = finishBody.indexOf("list?.classList.add('is-landing')");
  const reorder = finishBody.indexOf('applyOrder(current.order)');
  const clearShift = finishBody.indexOf("el.style.removeProperty('--drag-shift')");
  const release = finishBody.indexOf('releaseLandingStyleAfterPaint(list)');
  assert.ok(suppress !== -1 && reorder > suppress, 'transition suppression should precede the DOM reorder');
  assert.ok(clearShift > reorder, 'drag offsets should clear only after the final order is in the DOM');
  assert.ok(release > clearShift, 'transition suppression should survive until the landing is complete');
  assert.doesNotMatch(landingRule, /transform/);
});

// `blur` does not bubble, so a capture listener on `window` is the standard way
// to observe every element's blur — which is exactly wrong here. The press moves
// focus off whatever was clicked last, and that blur cancelled the drag before
// it began: the first drag after opening settings or collapsing the section
// always failed, then every later one worked because focus sat on the body.
test('only the window own blur aborts the drag', () => {
  const controller = readRendererFile('rowDragController.js');
  assert.match(controller, /window\[method\]\('blur', onDragAbort\);/);
  assert.doesNotMatch(controller, /'blur', onDragAbort, true/);
});

test('the drag suppresses the click that would otherwise toggle provider details', () => {
  const controller = readRendererFile('rowDragController.js');
  assert.match(controller, /function suppressNextClick\(\)/);
  assert.match(controller, /window\.addEventListener\('click', swallow, true\);/);
});

// The gesture itself, driven end to end. The source-shape assertions above lock
// the ordering constraints; this one proves the extracted controller still
// reorders, and that a press under the threshold stays a click.
test('the controller reorders on a drag and stays a click under the threshold', () => {
  const applied = [];
  const mirrored = [];
  const persisted = [];
  const harness = createDragHarness({
    applyOrder: (order) => applied.push(order),
    mirrorOrder: (value) => mirrored.push(value),
    persistOrder: (value) => persisted.push(value)
  });

  // A 2px press stays under the 4px threshold: no drag, no capture, no write.
  harness.press(10);
  assert.equal(harness.controller.isDragging(), true, 'the press arms the gesture');
  harness.dispatch('pointermove', { clientY: 12 });
  assert.equal(harness.captured.size, 0, 'a press under the threshold never captures');
  harness.dispatch('pointerup', { clientY: 12 });
  assert.deepEqual(applied, []);
  assert.deepEqual(mirrored, []);
  assert.equal(harness.controller.isDragging(), false);

  // Dragging the first row past the last one commits the new order.
  harness.press(10);
  harness.dispatch('pointermove', { clientY: 100 });
  assert.equal(harness.captured.size, 1, 'crossing the threshold captures the pointer');
  harness.dispatch('pointerup', { clientY: 100 });
  assert.equal(harness.captured.size, 0, 'the drop releases the capture');
  // Joined rather than compared as arrays: the order is built inside the vm
  // realm, so its Array prototype is not this realm's.
  assert.deepEqual(applied.map((order) => order.join(',')), ['b,c,a']);
  assert.deepEqual(mirrored.map((order) => order.join(',')), ['b,c,a']);
  // Persisting waits for the landed paint: one rAF, then one timeout.
  assert.deepEqual(persisted, []);
  harness.frames.at(-1)();
  harness.timers.at(-1)();
  assert.deepEqual(persisted.map((order) => order.join(',')), ['b,c,a']);
  // The row is handed ids, not a serialized setting: joining is the list's call.
  assert.ok(Array.isArray(mirrored[0]) && Array.isArray(persisted[0]));
});

// The tracked-tools list turns one drop into either a pin change or an explicit
// display order, and that decision reads the settings the mirror overwrites. So
// the mirror's answer travels to the save instead of being derived a second
// time against a world the mirror already changed.
test('the drop hands the save the id it moved and whatever the mirror decided', () => {
  const persisted = [];
  const harness = createDragHarness({
    mirrorOrder: (order, id) => ({ decided: `${id}:${order.join(',')}` }),
    persistOrder: (order, id, mirrored) => persisted.push({ order: order.join(','), id, mirrored })
  });

  harness.press(10);
  harness.dispatch('pointermove', { clientY: 100 });
  harness.dispatch('pointerup', { clientY: 100 });
  harness.frames.at(-1)();
  harness.timers.at(-1)();

  assert.deepEqual(persisted, [{ order: 'b,c,a', id: 'a', mirrored: { decided: 'a:b,c,a' } }]);
});

// Cleanup is the part an extraction is most likely to drop, and every abort
// route lands in the same teardown.
const ABORT_ROUTES = [
  { name: 'Escape', abort: (harness) => harness.dispatch('keydown', { key: 'Escape' }) },
  { name: 'pointercancel', abort: (harness) => harness.dispatch('pointercancel') },
  // No pointerId, like the real event.
  { name: 'a window blur', abort: (harness) => harness.dispatch('blur') },
  { name: 'lostpointercapture', abort: (harness) => harness.dispatchRow('lostpointercapture') }
];

for (const route of ABORT_ROUTES) {
  test(`a drag cancelled by ${route.name} restores the row and writes nothing`, () => {
    const applied = [];
    const mirrored = [];
    const persisted = [];
    const renders = [];
    const harness = createDragHarness({
      initialExpanded: 'c',
      applyOrder: (order) => applied.push(order),
      mirrorOrder: (order) => mirrored.push(order),
      persistOrder: (order) => persisted.push(order),
      requestRender: () => renders.push('render')
    });

    harness.press(10);
    harness.dispatch('pointermove', { clientY: 100 });
    assert.equal(harness.expandedNow(), '', 'the accordion collapses for the drag');
    assert.equal(harness.list.classes.has('drag-active'), true);
    assert.ok(harness.rows[0].styles.has('--drag-y'), 'the dragged row is offset');
    assert.equal(harness.controller.deferRender(), true);

    route.abort(harness);

    assert.deepEqual(applied, [], 'a cancelled drag never reorders');
    assert.deepEqual(mirrored, []);
    assert.deepEqual(persisted, []);
    assert.equal(harness.expandedNow(), 'c', 'the expanded row comes back');
    assert.equal(harness.captured.size, 0, 'the capture is released');
    assert.equal(harness.list.classes.has('drag-active'), false);
    assert.equal(harness.list.classes.has('is-reordering'), false);
    for (const row of harness.rows) {
      assert.equal(row.styles.size, 0, 'drag offsets are cleared');
      assert.equal(row.classes.has('dragging'), false);
      assert.deepEqual(row.rowListeners.map((entry) => entry.type), [], 'the lostpointercapture listener is removed');
    }
    assert.deepEqual(renders, ['render'], 'the held repaint still flushes exactly once');
    assert.equal(harness.controller.isDragging(), false);
  });
}

test('a repaint requested mid-drag is deferred and flushed once on drop', () => {
  const renders = [];
  const harness = createDragHarness({ requestRender: () => renders.push('render') });

  // Idle: the caller repaints normally.
  assert.equal(harness.controller.deferRender(), false);

  harness.press(10);
  harness.dispatch('pointermove', { clientY: 100 });
  assert.equal(harness.controller.deferRender(), true, 'a repaint mid-drag is held back');
  assert.equal(harness.controller.deferRender(), true);
  assert.deepEqual(renders, [], 'nothing repaints while the pointer is down');

  harness.dispatch('pointerup', { clientY: 100 });
  assert.deepEqual(renders, ['render'], 'the held repaint flushes exactly once on drop');
});
