'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { desktopSettings } = require('../fixtures/desktopSettings');

const rendererDir = path.join(__dirname, '..', '..', 'src', 'electron', 'renderer');
const motionPreference = require(path.join(rendererDir, '..', 'motionPreference.js'));

function read(name) {
  return fs.readFileSync(path.join(rendererDir, name), 'utf8');
}

test('motion preference normalizes unknown values to system', () => {
  assert.equal(motionPreference.normalize('system'), 'system');
  assert.equal(motionPreference.normalize('on'), 'on');
  assert.equal(motionPreference.normalize('off'), 'off');
  assert.equal(motionPreference.normalize('unknown'), 'system');
});

test('motion preference uses reduce-motion semantics for all three states', () => {
  assert.equal(motionPreference.shouldReduceMotion('system', true), true);
  assert.equal(motionPreference.shouldReduceMotion('system', false), false);
  assert.equal(motionPreference.shouldReduceMotion('on', false), true);
  assert.equal(motionPreference.shouldReduceMotion('off', true), false);
});

test('appearance exposes and persists the three-state motion control', () => {
  const html = read('index.html');
  const app = read('app.js');
  const main = fs.readFileSync(path.join(rendererDir, '..', 'main.js'), 'utf8');

  assert.match(html, /name="reduceMotionOption" value="system"[\s\S]*?name="reduceMotionOption" value="on"[\s\S]*?name="reduceMotionOption" value="off"/);
  assert.match(app, /reduceMotion: els\.reduceMotionInputs\?\.find\(\(input\) => input\.checked\)\?\.value \|\| 'system'/);
  assert.match(app, /document\.documentElement\.dataset\.reduceMotion = preference/);
  assert.equal(desktopSettings().reduceMotion, 'system');
  assert.match(main, /require\('\.\/motionPreference'\)/);
  assert.doesNotMatch(main, /function normalizeReduceMotion|REDUCE_MOTION_VALUES/);
  assert.match(main, /motionPreferenceApi\.normalize\(patch\.reduceMotion \?\? settings\.reduceMotion\)/);
  assert.match(main, /merged\.reduceMotion = motionPreferenceApi\.normalize\(merged\.reduceMotion\)/);
});

test('enabling reduced motion settles active row counters immediately', () => {
  const app = read('app.js');
  assert.match(app, /function settleMotionAnimations\(\) \{[\s\S]*?cancelTokenRateBoost\(undefined, \{ suppressClick: false \}\)/);
  assert.match(app, /const rowNumberAnimations = new Map\(\)/);
  assert.match(app, /for \(const \[el, motion\] of rowNumberAnimations\)[\s\S]*?cancelAnimationFrame\(motion\.handle\)[\s\S]*?rowNumberAnimations\.clear\(\)/);
  assert.match(app, /rowBarAnimations\.clear\(\)/);
  assert.match(app, /el\.dataset\.motionTarget = String\(to\)/);
});

test('settling motion leaves a headline at rest, including an unknown total', () => {
  const vm = require('node:vm');
  const app = read('app.js');
  const start = app.indexOf('function settleMotionAnimations() {');
  const settle = (moving) => {
    const totalTokens = { textContent: '—' };
    const context = {
      state: { currentTotal: 0 }, els: { totalTokens, limitsPanel: {} },
      numberAnimHandle: moving ? 7 : 0, settleNumberRoll: null, numberAnimValue: 0,
      cancelTokenRateBoost() {}, cancelNumberAnimation() { context.numberAnimHandle = 0; },
      formatNumber: String, updateTotalCompact() {}, settleRowNumberAnimations() {},
      limitResetAnimator: { settle() {} }, homeLimitMotion: { settle() {} },
      document: {}, rowBarAnimations: new Map()
    };
    vm.runInNewContext(`${app.slice(start, app.indexOf('\n}\n', start) + 2)}\nsettleMotionAnimations();`, context);
    return totalTokens.textContent;
  };
  assert.equal(settle(false), '—', 'a resting "—" is not replaced by the initial zero');
  assert.equal(settle(true), '0', 'a count in flight settles onto its total');
});

test('system reduced motion receives the same catch-all CSS as explicit On', () => {
  const css = read('styles.css');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?:root:not\(\[data-reduce-motion="off"\]\) \*[\s\S]*?animation-duration: 0\.01ms !important[\s\S]*?transition-delay: 0s !important/);
  assert.match(css, /:root\[data-reduce-motion="on"\] \*[\s\S]*?transition-delay: 0s !important/);
});

test('main window and dashboard load the shared preference before their renderer', () => {
  const index = read('index.html');
  const dashboard = read('dashboard/dashboard.html');

  const indexMotion = index.indexOf('../motionPreference.js');
  const indexApp = index.indexOf('app.js');
  const dashboardMotion = dashboard.indexOf('../../motionPreference.js');
  const dashboardApp = dashboard.indexOf('dashboard.js');
  assert.notEqual(indexMotion, -1, 'main window should load the shared motion preference');
  assert.notEqual(indexApp, -1, 'main window should load app.js');
  assert.notEqual(dashboardMotion, -1, 'dashboard should load the shared motion preference');
  assert.notEqual(dashboardApp, -1, 'dashboard should load dashboard.js');
  assert.ok(indexMotion < indexApp, 'main window should load motion preference before app.js');
  assert.ok(dashboardMotion < dashboardApp, 'dashboard should load motion preference before dashboard.js');
});

test('motion preference labels exist in every bundled locale', () => {
  const { MESSAGES } = require(path.join(rendererDir, 'i18n.js'));
  const keys = [
    'settings.appearance.reduceMotion',
    'settings.appearance.reduceMotionNote',
    'settings.appearance.motion.system',
    'settings.appearance.motion.on',
    'settings.appearance.motion.off'
  ];
  for (const [locale, messages] of Object.entries(MESSAGES)) {
    for (const key of keys) assert.ok(messages[key], `${locale} should define ${key}`);
  }
});

// The dock animates its own windows from the main process, so its reading of the
// system setting comes from Electron rather than from the renderer's media query.
// Windows reports the same setting through that API, so a darwin-only gate left
// every dock fade running for a Windows user who had asked the OS to reduce motion.
test('the dock fades read the system reduce-motion setting on every platform it runs on', () => {
  const main = fs.readFileSync(path.join(rendererDir, '..', 'main.js'), 'utf8');
  const start = main.indexOf('function ensureEdgeDockController()');
  const dock = main.slice(start, main.indexOf('applyShapeMask: (win, commands', start));
  assert.match(dock, /edgeDockSupported\(process\.platform\) && systemPreferences\?\.getAnimationSettings\?\.\(\)\.prefersReducedMotion === true/);
});

// The renderer registers one change listener per control.
/** @returns {{ addEventListener: (type: string, handler: () => void | Promise<void>) => void,
 *   change: () => void | Promise<void> }} */
function motionControl() {
  return {
    change() { assert.fail('missing motion listener'); },
    addEventListener(type, handler) {
      assert.equal(type, 'change');
      this.change = handler;
    }
  };
}

test('an open live rate card repaints immediately for system and manual motion changes', async () => {
  const vm = require('node:vm');
  const app = read('app.js');
  const section = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start)));
  const state = { settings: { reduceMotion: 'system' } };
  const media = { ...motionControl(), matches: true };
  const input = { ...motionControl(), checked: true, value: 'off' };
  const events = [];
  let open = true;
  vm.runInNewContext(section('function applyReduceMotionPreference(', 'function captureBreakdownMotion(')
    + section('for (const input of els.reduceMotionInputs || []) {', 'els.liveDotInput.addEventListener')
    + section("reducedMotionMedia?.addEventListener?.('change'", '// The main process sends tray navigation'), {
    state, reducedMotionMedia: media, motionPreferenceApi: motionPreference, pluginViewHost: null,
    document: { documentElement: { dataset: {} } },
    els: { reduceMotionInputs: [input], liveTokenRateCard: { matches: () => open } },
    settleMotionAnimations() { events.push('finish'); },
    renderLiveTokenRate() {
      events.push(motionPreference.shouldReduceMotion(state.settings.reduceMotion, media.matches) ? 'static' : 'scroll');
    },
    saveAppearanceFromControls() { events.push('save'); }
  });
  media.change();
  assert.deepEqual(events.splice(0), ['finish', 'static']);
  await input.change();
  assert.deepEqual(events.splice(0), ['scroll', 'save']);
  media.change();
  assert.deepEqual(events, [], 'an explicit preference ignores system changes');
  input.value = 'on';
  await input.change();
  assert.deepEqual(events.splice(0), ['finish', 'static', 'save']);
  open = false;
  input.value = 'off';
  await input.change();
  assert.deepEqual(events, ['save']);
});

test('Edge Dock repaints a visible rate bubble when the system motion preference changes', () => {
  const vm = require('node:vm');
  const dock = read('edgeDock/dock.js');
  const start = dock.indexOf("reducedMotionMedia?.addEventListener?.('change'");
  const state = { payload: { appearance: { reduceMotion: 'system' }, cell: { metric: 'liveRate' } } };
  const media = motionControl();
  const paints = [];
  assert.notEqual(start, -1);
  vm.runInNewContext(dock.slice(start, dock.indexOf('\n});', start) + 4), {
    reducedMotionMedia: media, state, surface: 'bubble', motionPreferenceApi: motionPreference,
    appearance: () => state.payload.appearance, render: payload => paints.push(payload)
  });
  media.change();
  assert.deepEqual(paints, [state.payload]);
  state.payload.appearance.reduceMotion = 'off';
  media.change();
  state.payload.appearance.reduceMotion = 'system';
  state.payload.cell.metric = 'sessions';
  media.change();
  assert.equal(paints.length, 1);
});
