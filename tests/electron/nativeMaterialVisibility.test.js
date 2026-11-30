'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  attachNativeMaterialVisibility,
  syncNativeMaterialVisibility,
  getNativeMaterialState
} = require('../../src/electron/nativeMaterialVisibility');

function fakeWindow() {
  const listeners = new Map();
  const materials = [];
  let visible = false;
  let minimized = false;
  return {
    emit(event) { listeners.get(event)?.(); },
    webContents: { isDestroyed: () => false, send() {}, on() {} },
    isDestroyed: () => false,
    isMinimized: () => minimized,
    isVisible: () => visible,
    materials,
    on(event, callback) { listeners.set(event, callback); },
    setMinimized(value) { minimized = value; },
    setVisible(value) { visible = value; },
    setVibrancy(value) { materials.push(value); }
  };
}

test('native material is active only for a visible non-minimized macOS window', () => {
  const win = fakeWindow();
  win.setVisible(true);
  syncNativeMaterialVisibility(win, true, 'darwin', { osRelease: '24.0.0' });
  win.setVisible(false);
  syncNativeMaterialVisibility(win, true, 'darwin', { osRelease: '24.0.0' });
  win.setVisible(true);
  win.setMinimized(true);
  syncNativeMaterialVisibility(win, true, 'darwin', { osRelease: '24.0.0' });
  syncNativeMaterialVisibility(win, true, 'win32');

  assert.deepEqual(win.materials, ['hud', null]);
});

test('window lifecycle suspends and restores the latest material preference', () => {
  const win = fakeWindow();
  let enabled = true;
  attachNativeMaterialVisibility(win, () => enabled, 'darwin', { osRelease: '24.0.0' });

  win.setVisible(true);
  win.emit('show');
  win.setVisible(false);
  win.emit('hide');
  enabled = false;
  win.setVisible(true);
  win.emit('restore');

  assert.deepEqual(win.materials, ['hud', null]);
});

test('an unchanged material preference does not recreate its native container', () => {
  const win = fakeWindow();
  let creations = 0;
  let disposals = 0;
  const deps = {
    osRelease: '26.0.0',
    createGlass() {
      creations += 1;
      return { update() {}, dispose() { disposals += 1; } };
    }
  };
  win.setVisible(true);
  syncNativeMaterialVisibility(win, { enabled: true, liquidGlass: true }, 'darwin', deps);
  syncNativeMaterialVisibility(win, { enabled: true, liquidGlass: true, dark: false }, 'darwin', deps);
  win.setVisible(false);
  syncNativeMaterialVisibility(win, { enabled: true, liquidGlass: true }, 'darwin', deps);
  assert.equal(creations, 1);
  assert.equal(getNativeMaterialState(win).type, 'liquid-glass');
  assert.equal(disposals, 0);
  syncNativeMaterialVisibility(win, { enabled: false }, 'darwin', deps);
  assert.equal(disposals, 1);
});

test('the renderer retains its color scheme when switching between macOS materials', () => {
  const win = fakeWindow();
  const updates = [], messages = [];
  const deps = { osRelease: '25.0', createGlass: () => ({ update: options => updates.push(options), dispose() {} }) };
  win.webContents.send = (_channel, state) => messages.push(state);
  for (const style of ['regular', 'clear']) {
    const options = { enabled: true, liquidGlass: true, style, tintOpacity: 0.25 };
    for (const dark of [false, true, false]) {
      const count = messages.length;
      syncNativeMaterialVisibility(win, { ...options, dark }, 'darwin', deps);
      assert.equal(messages.length, count + 1);
      assert.equal(messages.at(-1).colorScheme, dark ? 'dark' : 'light');
      assert.equal(updates.at(-1).dark, dark);
      assert.equal(updates.at(-1).style, style);
      assert.equal(updates.at(-1).tintOpacity, 0.25);
    }
    for (const fallback of [{ reducedTransparency: true }, { opaque: true }, { liquidGlass: false }, { enabled: false }]) {
      for (const dark of [true, false]) {
        syncNativeMaterialVisibility(win, { ...options, ...fallback, dark }, 'darwin', deps);
        assert.equal(getNativeMaterialState(win).colorScheme, dark ? 'dark' : 'light');
      }
    }
  }
});

test('Windows and Linux publish palette changes independently of native glass', () => {
  const { normalizeNativeMaterialState } = require('../../src/electron/renderer/glassRendering');
  for (const platform of ['win32', 'linux']) {
    const win = fakeWindow();
    const schemes = [];
    win.webContents.send = (_channel, state) => schemes.push(normalizeNativeMaterialState(state).colorScheme);
    for (const enabled of [false, true]) {
      for (const dark of [false, true, true, false]) {
        syncNativeMaterialVisibility(win, { enabled, dark }, platform);
      }
    }
    assert.deepEqual(schemes, ['light', 'dark', 'light', 'dark', 'light']);
    assert.deepEqual(win.materials, []);
  }
});

test('Regular and Clear update in place while older macOS and reduced transparency keep their fallbacks', () => {
  const win = fakeWindow();
  win.setVisible(true);
  const updates = [];
  let creations = 0;
  const deps = { osRelease: '25.0.0', createGlass() {
    creations++;
    return { update(value) { updates.push(value); }, dispose() {} };
  } };
  for (const [style, tintOpacity] of [['regular', 0.12], ['clear', 0.65], ['clear', 0], ['regular', 0.12]]) {
    syncNativeMaterialVisibility(win, { enabled: true, liquidGlass: true, style, tintOpacity }, 'darwin', deps);
  }
  assert.deepEqual(updates.map((update) => [update.style, update.tintOpacity]), [['regular', 0.12], ['clear', 0.65], ['clear', 0], ['regular', 0.12]]);
  assert.equal(creations, 1);
  syncNativeMaterialVisibility(win, { enabled: true, liquidGlass: true, style: 'clear', reducedTransparency: true }, 'darwin', deps);
  assert.equal(getNativeMaterialState(win).type, 'opaque');
  const older = fakeWindow();
  older.setVisible(true);
  syncNativeMaterialVisibility(older, { enabled: true, liquidGlass: true, style: 'clear' }, 'darwin', { ...deps, osRelease: '24.0.0' });
  assert.equal(getNativeMaterialState(older).type, 'vibrancy');
  assert.equal(creations, 1);
});

test('retained card shapes reach Liquid Glass in the same update and HUD masks survive first reveal', () => {
  const win = fakeWindow();
  const shape = { commands: [['M', 0, 100], ['L', 300, 100], ['L', 300, 400], ['Z']], width: 300, height: 900 };
  const updates = [], creations = [];
  const deps = { osRelease: '25.0.0', createGlass(_win, options) {
    creations.push(options);
    return { update: value => updates.push(value), dispose() {} };
  } };
  syncNativeMaterialVisibility(win, { enabled: true, liquidGlass: true, shape }, 'darwin', deps);
  const next = { ...shape, commands: [['M', 0, 200], ['L', 300, 200], ['L', 300, 500], ['Z']] };
  syncNativeMaterialVisibility(win, { enabled: true, liquidGlass: true, shape: next }, 'darwin', deps);
  assert.deepEqual(creations, [{ shaped: true }]);
  assert.equal(updates.at(-1).shape, next);
  syncNativeMaterialVisibility(win, { enabled: true, shape: next }, 'darwin', deps);
  const materials = [...win.materials];
  assert.equal(materials.at(-1), 'hud', 'install material while hidden so the owner can mask it before showing');
  win.setVisible(true);
  syncNativeMaterialVisibility(win, { enabled: true, shape: next }, 'darwin', deps);
  assert.deepEqual(win.materials, materials, 'show must not recreate the masked HUD container');
});

test('failed native initialization reports the fallback instead of claiming Liquid Glass', (t) => {
  t.mock.method(console, 'warn', () => {});
  const win = fakeWindow();
  win.setVisible(true);
  syncNativeMaterialVisibility(win, { enabled: true, liquidGlass: true }, 'darwin', {
    osRelease: '25.0.0',
    createGlass() { throw new Error('bridge initialization failed'); }
  });
  assert.deepEqual(win.materials, [null, 'hud']);
  assert.equal(getNativeMaterialState(win).type, 'vibrancy');
  assert.equal(getNativeMaterialState(win).fallbackReason, 'bridge initialization failed');
});

test('a throwing native cleanup still publishes the HUD fallback and keeps the original failure', (t) => {
  t.mock.method(console, 'warn', () => {});
  const win = fakeWindow();
  let creations = 0;
  const deps = {
    osRelease: '26.0.0',
    createGlass() {
      creations += 1;
      return {
        update() { throw new Error('appearance update failed'); },
        dispose() { throw new Error('removeFromSuperview failed'); }
      };
    }
  };
  win.setVisible(true);
  assert.doesNotThrow(() => syncNativeMaterialVisibility(win, { enabled: true, liquidGlass: true }, 'darwin', deps));
  assert.deepEqual(win.materials, [null, 'hud']);
  assert.equal(getNativeMaterialState(win).type, 'vibrancy');
  assert.equal(getNativeMaterialState(win).fallbackReason, 'appearance update failed');
  syncNativeMaterialVisibility(win, { enabled: true, liquidGlass: true }, 'darwin', deps);
  assert.equal(creations, 1);
});

test('a throwing cleanup on disable blocks recreation instead of stacking native views', (t) => {
  t.mock.method(console, 'warn', () => {});
  const win = fakeWindow();
  let creations = 0;
  const deps = {
    osRelease: '26.0.0',
    createGlass() {
      creations += 1;
      return { update() {}, dispose() { throw new Error('release failed'); } };
    }
  };
  win.setVisible(true);
  syncNativeMaterialVisibility(win, { enabled: true, liquidGlass: true }, 'darwin', deps);
  assert.doesNotThrow(() => syncNativeMaterialVisibility(win, { enabled: true, liquidGlass: true, opaque: true }, 'darwin', deps));
  assert.equal(getNativeMaterialState(win).type, 'opaque');
  syncNativeMaterialVisibility(win, { enabled: true, liquidGlass: true }, 'darwin', deps);
  assert.equal(creations, 1);
  assert.equal(getNativeMaterialState(win).type, 'vibrancy');
  assert.equal(getNativeMaterialState(win).fallbackReason, 'release failed');
});

test('closing a window contains a throwing native cleanup', (t) => {
  t.mock.method(console, 'warn', () => {});
  const win = fakeWindow();
  const deps = {
    osRelease: '26.0.0',
    createGlass() {
      return { update() {}, dispose() { throw new Error('release failed'); } };
    }
  };
  win.setVisible(true);
  attachNativeMaterialVisibility(win, () => ({ enabled: true, liquidGlass: true }), 'darwin', deps);
  win.emit('show');
  assert.equal(getNativeMaterialState(win).type, 'liquid-glass');
  assert.doesNotThrow(() => win.emit('closed'));
  assert.equal(getNativeMaterialState(win).type, 'transparent');
});

test('Reduce Transparency replaces only the system material, not the CSS glass', () => {
  const win = fakeWindow();
  const deps = { osRelease: '26.0.0', createGlass: () => ({ update() {}, dispose() {} }) };
  win.setVisible(true);
  syncNativeMaterialVisibility(win, { enabled: false, reducedTransparency: true }, 'darwin', deps);
  assert.equal(getNativeMaterialState(win).type, 'transparent');
  assert.equal(getNativeMaterialState(win).reducedTransparency, false);
  syncNativeMaterialVisibility(win, { enabled: true, liquidGlass: true, reducedTransparency: true }, 'darwin', deps);
  assert.equal(getNativeMaterialState(win).type, 'opaque');
  assert.equal(getNativeMaterialState(win).reducedTransparency, true);
});

test('dropping the Liquid Glass opt-in swaps back to HUD vibrancy without a failure', () => {
  const win = fakeWindow();
  let creations = 0;
  let disposals = 0;
  const deps = {
    osRelease: '26.0.0',
    createGlass() {
      creations += 1;
      return { update() {}, dispose() { disposals += 1; } };
    }
  };
  win.setVisible(true);
  syncNativeMaterialVisibility(win, { enabled: true, liquidGlass: true }, 'darwin', deps);
  assert.equal(getNativeMaterialState(win).type, 'liquid-glass');
  syncNativeMaterialVisibility(win, { enabled: true }, 'darwin', deps);
  assert.equal(disposals, 1);
  assert.deepEqual(win.materials, [null, 'hud']);
  assert.deepEqual(getNativeMaterialState(win), {
    type: 'vibrancy',
    colorScheme: 'dark',
    reducedTransparency: false,
    highContrast: false,
    fallbackReason: null,
    liquidGlassSupported: true
  });
  syncNativeMaterialVisibility(win, { enabled: true, liquidGlass: true }, 'darwin', deps);
  assert.equal(creations, 2);
  assert.deepEqual(win.materials, [null, 'hud', null]);
  assert.equal(getNativeMaterialState(win).type, 'liquid-glass');
});

test('the system palette stays selected when its background requires the opposite native glass appearance', () => {
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const source = main.slice(main.indexOf('function nativeMaterialOptions('), main.indexOf('function applyNativeMaterial('));
  const { isLightHex, DEFAULT_THEME, themePalette, themePaletteKey } = require('../../src/electron/renderer/themePresets');
  const vm = require('node:vm');
  const nativeTheme = { shouldUseDarkColors: false };
  const options = vm.runInNewContext(source + 'nativeMaterialOptions', {
    nativeTheme, isLightHex, DEFAULT_THEME, themePalette, themePaletteKey,
    nativeBlurEnabled: () => true, isLiquidGlassBackdrop: () => true,
    liquidGlassStyle: () => 'regular', liquidGlassTint: () => 0,
    floatingBubbleState: { collapsed: false }
  });
  const settings = { macGlassLightColors: { bg: '#000000' }, macGlassDarkColors: { bg: '#ffffff' } };
  const win = fakeWindow();
  const appearances = [];
  const deps = { osRelease: '26.0.0', createGlass: () => ({ update: value => appearances.push(value.dark), dispose() {} }) };
  for (const scheme of ['light', 'dark']) {
    nativeTheme.shouldUseDarkColors = scheme === 'dark';
    syncNativeMaterialVisibility(win, options(settings), 'darwin', deps);
    assert.equal(getNativeMaterialState(win).colorScheme, scheme);
  }
  assert.deepEqual(appearances, [true, false]);
  for (const bg of ['#000000', '#ffffff']) {
    const material = options({ macGlassFollowSystem: false, themeColors: { bg } });
    syncNativeMaterialVisibility(win, material, 'darwin', deps);
    assert.equal(getNativeMaterialState(win).type, 'liquid-glass');
    assert.equal(material.tintBackground, bg);
  }

});

test('native material state reports whether the system offers Liquid Glass', () => {
  const deps = { createGlass: () => ({ update() {}, dispose() {} }) };
  for (const [osRelease, supported] of [['24.6.0', false], ['25.0.0', true]]) {
    const win = fakeWindow();
    win.setVisible(true);
    syncNativeMaterialVisibility(win, { enabled: false }, 'darwin', { ...deps, osRelease });
    assert.equal(getNativeMaterialState(win).liquidGlassSupported, supported);
  }
  assert.equal(getNativeMaterialState(fakeWindow()).liquidGlassSupported, false);
});

test('main and Dashboard windows use the visibility-aware material lifecycle', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'electron', 'main.js'), 'utf8');
  const mainWindowConstructor = main.slice(
    main.indexOf('function createWindow('),
    main.indexOf('function handleZoomShortcut(')
  );
  const dashboardWindowConstructor = main.slice(
    main.indexOf('function createDashboardWindow('),
    main.indexOf('async function getDashboardHistory(')
  );
  assert.equal([...main.matchAll(/attachNativeMaterialVisibility\(win,/g)].length, 2);
  // Electron has no setVisualEffectState, so 'active' can only be set at
  // construction. Both windows must retain that construction-time capability
  // even when system glass starts disabled and is enabled later at runtime.
  for (const constructor of [mainWindowConstructor, dashboardWindowConstructor]) {
    assert.match(
      constructor,
      /process\.platform === 'darwin' \? \{ vibrancy: 'hud', visualEffectState: 'active' \} : \{\}/
    );
  }
  assert.match(mainWindowConstructor, /attachNativeMaterialVisibility\(win, \(\) => nativeMaterialOptions\(\)\)/);
  assert.doesNotMatch(main, /\.setVisualEffectState\(/);
  assert.equal([...main.matchAll(/syncNativeMaterialVisibility\((?:mainWindow|dashboardWindow),/g)].length, 2);
});
