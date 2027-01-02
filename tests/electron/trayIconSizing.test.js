'use strict';

// Windows tray icons (#314) rendered too small / blurry because every platform
// resized to a fixed height: 20. These tests pin the per-platform metric the
// main process resizes to: the macOS menubar height vs. the Windows small-icon
// metric (16px x the display scale factor, with no cap).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const {
  buildTrayIcon,
  prepareTrayIconForPlatform,
  primaryDisplayScaleFactor,
  resizeTrayIconForPlatform,
  trayIconOpaqueBounds,
  trimTrayIconPadding,
  windowsTrayIconHeight
} = require('../helpers/trayWithElectronStub');

// A 4-bytes-per-pixel buffer with one opaque rectangle, i.e. what
// nativeImage.toBitmap() hands back for a renderer-composed tray icon.
function bitmapWithOpaqueRect(width, height, rect, alpha = 255) {
  const bitmap = Buffer.alloc(width * height * 4);
  for (let y = rect.y; y < rect.y + rect.height; y += 1) {
    for (let x = rect.x; x < rect.x + rect.width; x += 1) {
      bitmap[(y * width + x) * 4 + 3] = alpha;
    }
  }
  return bitmap;
}

function fakeTrayImage(width, height, bitmap) {
  const crops = [];
  const resizes = [];
  return {
    crops,
    resizes,
    getSize() { return { width, height }; },
    toBitmap() { return bitmap; },
    crop(bounds) {
      crops.push(bounds);
      return {
        cropped: bounds,
        getSize: () => bounds,
        resize(opts) { resizes.push(opts); return { resized: opts, source: 'cropped' }; }
      };
    },
    resize(opts) { resizes.push(opts); return { resized: opts, source: 'whole' }; }
  };
}

test('windowsTrayIconHeight tracks the Windows small-icon metric across DPI without capping', () => {
  assert.equal(windowsTrayIconHeight(1), 16, 'SM_CXSMICON at 100%');
  assert.equal(windowsTrayIconHeight(1.25), 20);
  assert.equal(windowsTrayIconHeight(1.5), 24);
  assert.equal(windowsTrayIconHeight(2), 32, '@2x companion Microsoft asks for');
  assert.equal(windowsTrayIconHeight(2.5), 40, '250% wants the metric, not a 32px cap');
  assert.equal(windowsTrayIconHeight(3), 48, '300% wants the metric, not a 32px cap');
  for (const scaleFactor of [0.5, 1, 1.25, 1.5, 2, 2.5, 3, 4]) {
    const height = windowsTrayIconHeight(scaleFactor);
    assert.ok(height >= 16, `scaleFactor=${scaleFactor} -> ${height} never drops below the 100% metric`);
  }
});

test('resizeTrayIconForPlatform gives Windows a different, metric-sized target than macOS', () => {
  const calls = [];
  const img = {
    resize(opts) {
      calls.push(opts);
      return { opts };
    }
  };

  resizeTrayIconForPlatform(img, { platform: 'darwin' });
  resizeTrayIconForPlatform(img, { platform: 'win32', scaleFactor: 1 });
  resizeTrayIconForPlatform(img, { platform: 'win32', scaleFactor: 2 });
  // Generated tray icons (bars/sessions/limits) are wider than tall: Linux keeps
  // the aspect-preserving height-only resize the tray:setIcons handler always used.
  resizeTrayIconForPlatform(img, { platform: 'linux' });
  // The square default app icon opts into a force-square 20x20 tile.
  resizeTrayIconForPlatform(img, { platform: 'linux', square: true });

  const [darwin, win100, win200, linuxGenerated, linuxSquare] = calls;
  assert.deepEqual(darwin, { height: 20, quality: 'best' }, 'macOS menubar height');
  assert.deepEqual(win100, { height: 16, quality: 'best' }, '100% small-icon metric');
  assert.deepEqual(win200, { height: 32, quality: 'best' }, '200% small-icon metric');
  assert.deepEqual(linuxGenerated, { height: 20, quality: 'best' }, 'Linux keeps the aspect-preserving default');
  assert.deepEqual(linuxSquare, { width: 20, height: 20 }, 'square default app icon stays a 20x20 tile');
});

test('resizeTrayIconForPlatform derives the Windows metric from primaryDisplayScaleFactor when none is given', () => {
  // The production tray:setIcons path passes scaleFactor explicitly, but
  // resizeTrayIconForPlatform must still default to the primary display's factor.
  // In the test runner Electron is unavailable, so primaryDisplayScaleFactor()
  // falls back to 1 (= the 100% metric 16).
  assert.equal(primaryDisplayScaleFactor(), 1);
  const calls = [];
  const img = { resize(opts) { calls.push(opts); return {}; } };
  resizeTrayIconForPlatform(img, { platform: 'win32' });
  assert.deepEqual(calls[0], { height: windowsTrayIconHeight(primaryDisplayScaleFactor()), quality: 'best' });
  assert.equal(calls[0].height, 16);
});

test('resizeTrayIconForPlatform ignores scaleFactor on darwin (macOS menubar height is fixed)', () => {
  // main.js passes scaleFactor for every platform, so this guards against an
  // accidental darwin `height: 20 * factor` regression that would tie the macOS
  // menubar icon size to the display DPI instead of the fixed 22 pt slot.
  const calls = [];
  const img = { resize(opts) { calls.push(opts); return {}; } };
  resizeTrayIconForPlatform(img, { platform: 'darwin', scaleFactor: 2 });
  assert.deepEqual(calls[0], { height: 20, quality: 'best' }, 'darwin never scales its height by factor');
});

test('tray:setIcons does not force-square the generated tray icons', () => {
  // The generated bars/sessions/limits icons are wider than tall, so the
  // resizeTrayIconForPlatform call inside the tray:setIcons handler must NOT pass
  // square:true — that would squash their aspect ratio. Scope the search to the
  // handler so a future second call site elsewhere can't mask a regression here.
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const handlerStart = main.indexOf("ipcMain.handle('tray:setIcons'");
  assert.notEqual(handlerStart, -1, 'tray:setIcons handler exists');
  const callStart = main.indexOf('prepareTrayIconForPlatform(', handlerStart);
  assert.notEqual(callStart, -1, 'handler calls prepareTrayIconForPlatform');
  const callEnd = main.indexOf('});', callStart);
  assert.notEqual(callEnd, -1, 'resizeTrayIconForPlatform call terminates with });');
  const callText = main.slice(callStart, callEnd + '});'.length);
  assert.doesNotMatch(callText, /square/, 'tray:setIcons must keep generated icons aspect-preserving (no square:true)');
});

test('Windows rebuilds cached tray images from the original artwork when primary DPI changes', () => {
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const screen = new (require('node:events').EventEmitter)();
  let scaleFactor = 1;
  screen.getPrimaryDisplay = () => ({ scaleFactor });
  const paints = [];
  let setIcons;
  const context = {
    process: { platform: 'win32' }, screen, settings: {},
    ipcMain: { handle: (_, handler) => { setIcons = handler; } },
    nativeImage: { createFromDataURL: () => ({ isEmpty: () => false, height: 44 }) },
    shouldUseTemplateTrayIcon: () => false,
    buildTrayIcon: () => ({ height: windowsTrayIconHeight(scaleFactor) }),
    prepareTrayIconForPlatform(image, options) {
      assert.equal(image.height, 44, 'never resample an already resized icon');
      return { height: windowsTrayIconHeight(options.scaleFactor) };
    },
    updateTrayDisplay: () => paints.push(context.getDefaultTrayIcon().height)
  };
  const section = (start, end) => main.slice(main.indexOf(start), main.indexOf(end, main.indexOf(start)));
  vm.runInNewContext([
    section('const providerTrayIcons =', 'const windowShortcutRegistration'),
    section('let defaultTrayIcon =', 'let embeddedHub ='),
    section("  ipcMain.handle('tray:setIcons'", "  ipcMain.handle('usage:fullScan'"),
    'globalThis.icons = providerTrayIcons;'
  ].join('\n'), context);
  const ready = main.slice(main.indexOf('app.whenReady().then('));
  vm.runInNewContext(ready.slice(ready.indexOf('ensureSettingsLoaded();') + 'ensureSettingsLoaded();'.length,
    ready.indexOf('const onboardingDecision')), context);
  const png = 'data:image/png;base64,mark';
  setIcons(null, { custom: png, codex: png });
  screen.emit('display-metrics-changed', {}, { scaleFactor: 2 }, ['scaleFactor']);
  assert.deepEqual(paints, [16], 'ignore a secondary display change');
  scaleFactor = 2;
  screen.emit('display-added');
  assert.deepEqual(paints, [16, 32]);
  assert.equal(context.icons.custom.height, 32);
  assert.equal(context.icons.codex.height, 32);
  setIcons(null, { custom: null });
  scaleFactor = 1.25;
  screen.emit('display-metrics-changed', {}, screen.getPrimaryDisplay(), ['scaleFactor']);
  assert.equal(context.icons.custom, undefined);
  assert.equal(context.icons.codex.height, 20);
  scaleFactor = 1;
  screen.emit('display-removed');
  assert.equal(context.icons.codex.height, 16);
  assert.deepEqual(paints, [16, 32, 32, 20, 16]);
});

test('macOS reuses the rendered PNG only while its template mode is unchanged', () => {
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const start = main.indexOf("  ipcMain.handle('tray:setIcons'");
  const end = main.indexOf("  ipcMain.handle('usage:fullScan'", start);
  let setIcons;
  const decoded = [];
  const providerTrayIcons = {};
  const settings = { showTrayProviderBadge: false };
  vm.runInNewContext(main.slice(start, end), {
    ipcMain: { handle: (_channel, callback) => { setIcons = callback; } },
    providerTrayIcons, trayIconSources: new WeakMap(), settings,
    process: { platform: 'darwin' }, screen: { getPrimaryDisplay: () => ({ scaleFactor: 2 }) },
    nativeImage: {
      createFromDataURL: dataUrl => {
        decoded.push(dataUrl);
        return { isEmpty: () => false, setTemplateImage(value) { this.template = value; } };
      }
    },
    shouldUseTemplateTrayIcon: require('../helpers/trayWithElectronStub').shouldUseTemplateTrayIcon,
    prepareTrayIconForPlatform: image => image,
    updateTrayDisplay() {}
  });
  const art = 'data:image/png;base64,one';
  setIcons(null, { claude: art });
  const template = providerTrayIcons.claude;
  assert.equal(template.template, true);
  setIcons(null, { claude: art });
  assert.equal(providerTrayIcons.claude, template);
  assert.equal(decoded.length, 1);

  settings.showTrayProviderBadge = true;
  setIcons(null, { claude: art });
  assert.notEqual(providerTrayIcons.claude, template);
  assert.equal(providerTrayIcons.claude.template, undefined);
  setIcons(null, { claude: null });
  setIcons(null, { claude: art });
  assert.equal(decoded.length, 3);
});

function recordBuildTrayIcon(options) {
  const calls = [];
  const image = {
    resize(opts) {
      calls.push(['resize', opts]);
      return { resized: true };
    }
  };
  const result = buildTrayIcon({
    ...options,
    nativeImage: {
      createFromPath(iconPath) {
        calls.push(['path', iconPath]);
        return image;
      }
    }
  });
  return { calls, result };
}

test('buildTrayIcon resizes the Windows default icon to the small-icon metric from the full-bleed app asset', () => {
  const { calls, result } = recordBuildTrayIcon({ platform: 'win32', scaleFactor: 1 });

  // icon.png carries the macOS icon grid's inset margin (~75% artwork), which
  // the notification area has no reason to reserve — it would draw a quarter
  // smaller than the neighbouring icons even at the right pixel height (#314).
  assert.match(calls[0][1], /assets[\\/]icon-win\.png$/, 'Windows takes the full-bleed variant');
  assert.deepEqual(calls[1], ['resize', { height: 16, quality: 'best' }]);
  assert.deepEqual(result, { resized: true });
});

test('buildTrayIcon keeps the macOS-grid app icon everywhere except Windows', () => {
  const { calls } = recordBuildTrayIcon({ platform: 'linux' });
  assert.match(calls[0][1], /assets[\\/]icon\.png$/);
  assert.deepEqual(calls[1], ['resize', { width: 20, height: 20 }]);
});

test('trayIconOpaqueBounds finds the drawn pixels and ignores an antialiased tail', () => {
  const bounds = trayIconOpaqueBounds(bitmapWithOpaqueRect(44, 44, { x: 5, y: 9, width: 34, height: 26 }), 44, 44);
  assert.deepEqual(bounds, { x: 5, y: 9, width: 34, height: 26 });

  // Alpha at or below the threshold is the invisible tail of a soft edge; pinning
  // the bounds to it would make the trim a no-op for every antialiased icon.
  assert.equal(trayIconOpaqueBounds(bitmapWithOpaqueRect(8, 8, { x: 0, y: 0, width: 8, height: 8 }, 12), 8, 8), null);
  assert.deepEqual(
    trayIconOpaqueBounds(bitmapWithOpaqueRect(8, 8, { x: 0, y: 0, width: 8, height: 8 }, 13), 8, 8),
    { x: 0, y: 0, width: 8, height: 8 }
  );

  // Nothing drawn, and a buffer too short to be the bitmap it claims: both have
  // no answer, and must not be reported as an empty crop.
  assert.equal(trayIconOpaqueBounds(Buffer.alloc(44 * 44 * 4), 44, 44), null);
  assert.equal(trayIconOpaqueBounds(Buffer.alloc(16), 44, 44), null);
  assert.equal(trayIconOpaqueBounds(null, 44, 44), null);
  assert.equal(trayIconOpaqueBounds(Buffer.alloc(0), 0, 0), null);
});

test('trimTrayIconPadding crops a padded tray bitmap and leaves a full-bleed one untouched', () => {
  // The renderer composes provider marks at 78% of their box and text segments
  // at roughly half their canvas height, which is macOS menubar breathing room.
  // Windows fits the whole bitmap into one square cell, so that padding is cell
  // space the icon never gets back (#314).
  const padded = fakeTrayImage(44, 44, bitmapWithOpaqueRect(44, 44, { x: 5, y: 5, width: 34, height: 34 }));
  assert.deepEqual(trimTrayIconPadding(padded).cropped, { x: 5, y: 5, width: 34, height: 34 });
  assert.deepEqual(padded.crops, [{ x: 5, y: 5, width: 34, height: 34 }]);

  const fullBleed = fakeTrayImage(44, 44, bitmapWithOpaqueRect(44, 44, { x: 0, y: 0, width: 44, height: 44 }));
  assert.equal(trimTrayIconPadding(fullBleed), fullBleed, 'already edge to edge: no crop');
  assert.deepEqual(fullBleed.crops, []);

  // A wide composed icon is width-bound in the square cell, so the horizontal
  // trim is the part that buys anything — but the crop must keep both axes tight.
  const wide = fakeTrayImage(91, 44, bitmapWithOpaqueRect(91, 44, { x: 2, y: 11, width: 87, height: 22 }));
  assert.deepEqual(trimTrayIconPadding(wide).cropped, { x: 2, y: 11, width: 87, height: 22 });

  // An icon whose canvas is entirely transparent has no bounds to crop to;
  // cropping it to nothing would hand the tray an empty image.
  const blank = fakeTrayImage(44, 44, Buffer.alloc(44 * 44 * 4));
  assert.equal(trimTrayIconPadding(blank), blank);
  assert.deepEqual(blank.crops, []);
});

test('Windows fits rectangular artwork inside a square before Explorer can cache its aspect', () => {
  for (const [width, height, scaleFactor, expected] of [
    [169, 34, 1, { x: 0, y: 6, width: 16, height: 3 }],
    [10, 40, 1.5, { x: 9, y: 0, width: 6, height: 24 }],
    [1000, 2, 1.25, { x: 0, y: 9, width: 20, height: 1 }]
  ]) {
    const size = windowsTrayIconHeight(scaleFactor);
    const img = {
      getSize: () => ({ width, height }),
      toBitmap: () => Buffer.alloc(width * height * 4, 255),
      resize: opts => ({ toBitmap: () => Buffer.alloc(opts.width * opts.height * 4, 255) })
    };
    const nativeImage = { createFromBitmap: (bitmap, options) => ({ bitmap, options }) };
    const tile = prepareTrayIconForPlatform(img, { platform: 'win32', scaleFactor, nativeImage });
    assert.deepEqual(tile.options, { width: size, height: size });
    assert.deepEqual(trayIconOpaqueBounds(tile.bitmap, size, size), expected);
  }
});

test('prepareTrayIconForPlatform trims before resizing on Windows only', () => {
  const padded = () => fakeTrayImage(44, 44, bitmapWithOpaqueRect(44, 44, { x: 5, y: 5, width: 34, height: 34 }));

  const windows = padded();
  const sized = prepareTrayIconForPlatform(windows, { platform: 'win32', scaleFactor: 1.5 });
  assert.deepEqual(windows.crops, [{ x: 5, y: 5, width: 34, height: 34 }]);
  assert.deepEqual(windows.resizes, [{ height: 24, quality: 'best' }]);
  assert.equal(sized.source, 'cropped', 'the resize consumes the trimmed image, not the original');

  // macOS must keep the padding: its menubar has no cell to fill and the icon
  // sits inline with the title text that the breathing room is measured against.
  for (const platform of ['darwin', 'linux']) {
    const other = padded();
    const result = prepareTrayIconForPlatform(other, { platform, scaleFactor: 1.5 });
    assert.deepEqual(other.crops, [], `${platform} never trims`);
    assert.deepEqual(other.resizes, [{ height: 20, quality: 'best' }]);
    assert.equal(result.source, 'whole');
  }

  // The bundled square app icon opts into the force-square tile, and that has to
  // survive the extra hop rather than being dropped by the wrapper.
  const linuxSquare = padded();
  prepareTrayIconForPlatform(linuxSquare, { platform: 'linux', square: true });
  assert.deepEqual(linuxSquare.resizes, [{ width: 20, height: 20 }]);
});

test('the full-bleed Windows icon ships in the Windows package and nowhere else', () => {
  // The tray reads this at runtime, but electron-builder only treats `win.icon`
  // as a build input — left out of `files` it would be missing from the asar and
  // the Windows tray would come up blank, which no CI job here would catch.
  // Platform `files` are appended to the shared list rather than replacing it,
  // so scoping it to `win` keeps a 1MB Windows-only asset out of the macOS and
  // Linux artifacts without narrowing what they package.
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../../package.json'), 'utf8'));
  assert.ok(fs.existsSync(path.join(__dirname, '../../assets/icon-win.png')), 'assets/icon-win.png exists');
  assert.ok(pkg.build.win.files.includes('assets/icon-win.png'), 'assets/icon-win.png is in build.win.files');
  assert.ok(!pkg.build.files.includes('assets/icon-win.png'), 'and not in the shared list');
});

test('Windows leaves the window icon to the executable that already carries an ICO', () => {
  // Electron falls back to the exe icon when a window names none, and
  // electron-builder converts win.icon into the ICO embedded there. Naming a
  // PNG here overrides the icon built for the platform, which is what reached
  // the taskbar and Alt-Tab entry (#314).
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  assert.doesNotMatch(main, /\n\s*icon: APP_ICON_PATH,/, 'no window names the icon directly');
  assert.match(main, /function appWindowIcon\(\) \{[\s\S]*?return app\.isPackaged \? \{\} : \{ icon: WINDOWS_APP_ICON_PATH \};[\s\S]*?\}/);
});

test('macOS leaves the Dock tile to the packaged bundle icon', () => {
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const source = main.slice(main.indexOf('let macDockIconApplied'), main.indexOf('function applyMacSpaceBehavior'));
  assert.equal(require('../../package.json').build.mac.icon, 'assets/icon.png');
  for (const isPackaged of [true, false]) {
    const calls = [];
    const context = {
      process: { platform: 'darwin' }, settings: {}, mainWindow: null, APP_ICON_PATH: 'assets/icon.png',
      macActivationPolicyMode: (_, { mainWindowVisible }) => mainWindowVisible ? 'regular' : 'accessory',
      app: { isPackaged, dock: {
        show: () => calls.push('show'), hide: () => calls.push('hide'), setIcon: icon => calls.push(icon)
      } }
    };
    vm.runInNewContext(source, context);
    for (const mainWindowVisible of [false, true, false, true]) context.applyMacActivationPolicy({ mainWindowVisible });
    assert.deepEqual(calls, isPackaged ? ['hide', 'show', 'hide', 'show']
      : ['hide', 'show', 'assets/icon.png', 'hide', 'show']);
  }
});
