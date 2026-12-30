'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  ONBOARDING_VERSION,
  ONBOARDING_ACCENT_SWATCHES,
  isOnboardingForced,
  detectExistingUserArtifacts,
  shouldShowFirstLaunchOnboarding,
  extractDiscoveredTools,
  availableMaterialChoices,
  resolveOnboardingAppearancePatch,
  deriveInitialOnboardingSelection,
  buildOnboardingCompletionPatch
} = require('../../src/electron/onboardingState.mts');
const { createOnboardingController } = require('../../src/electron/onboardingWindow.mts');
const { MESSAGES } = require('../../src/electron/renderer/i18n');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-onboarding-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('shouldShowFirstLaunchOnboarding shows only on genuinely fresh installs', () => {
  withTempDir((userDataDir) => {
    const decision = shouldShowFirstLaunchOnboarding({
      settings: { onboardingCompleted: false, onboardingVersion: 0 },
      settingsFileExisted: false,
      savedSettings: null,
      userDataDir,
      env: {},
      argv: []
    });
    assert.deepEqual(decision, {
      show: true,
      mode: 'first-launch',
      reason: 'fresh-install',
      shouldPersistMigration: false,
      existingInstall: false
    });
  });
});

test('shouldShowFirstLaunchOnboarding silently migrates existing settings.json users', () => {
  withTempDir((userDataDir) => {
    const decision = shouldShowFirstLaunchOnboarding({
      settings: { onboardingCompleted: false, onboardingVersion: 0 },
      settingsFileExisted: true,
      savedSettings: { themeBase: 'dark', glassOpacity: 35 },
      userDataDir,
      env: {},
      argv: []
    });
    assert.deepEqual(decision, {
      show: false,
      mode: 'none',
      reason: 'existing-user-migrated',
      shouldPersistMigration: true,
      existingInstall: true
    });
  });
});

test('shouldShowFirstLaunchOnboarding silently migrates when prior disk artifacts exist', () => {
  for (const artifact of [
    'last-stats.json',
    'limits-history.sqlite',
    'credentials.json',
    'window-state.json'
  ]) {
    withTempDir((userDataDir) => {
      fs.writeFileSync(path.join(userDataDir, artifact), 'x', 'utf8');
      assert.ok(detectExistingUserArtifacts({ userDataDir }).length > 0, artifact);
      const decision = shouldShowFirstLaunchOnboarding({
        settings: { onboardingCompleted: false, onboardingVersion: 0 },
        settingsFileExisted: false,
        savedSettings: null,
        userDataDir,
        env: {},
        argv: []
      });
      assert.equal(decision.show, false, artifact);
      assert.equal(decision.shouldPersistMigration, true, artifact);
      assert.equal(decision.reason, 'existing-user-migrated', artifact);
    });
  }
});

test('shouldShowFirstLaunchOnboarding skips completed users unless forced via env or CLI', () => {
  withTempDir((userDataDir) => {
    const completed = shouldShowFirstLaunchOnboarding({
      settings: { onboardingCompleted: true, onboardingVersion: ONBOARDING_VERSION },
      settingsFileExisted: true,
      savedSettings: { onboardingCompleted: true },
      userDataDir,
      env: {},
      argv: []
    });
    assert.equal(completed.show, false);
    assert.equal(completed.shouldPersistMigration, false);
    assert.equal(completed.reason, 'already-completed');

    assert.equal(isOnboardingForced({ env: { TOKEN_MONITOR_SHOW_ONBOARDING: '1' }, argv: [] }), true);
    assert.equal(isOnboardingForced({ env: { TOKEN_MONITOR_SHOW_ONBOARDING: 'true' }, argv: [] }), true);
    assert.equal(isOnboardingForced({ env: {}, argv: ['electron', '.', '--onboarding'] }), true);
    assert.equal(isOnboardingForced({ env: {}, argv: ['electron', '.'] }), false);

    const forced = shouldShowFirstLaunchOnboarding({
      settings: { onboardingCompleted: true, onboardingVersion: ONBOARDING_VERSION },
      settingsFileExisted: true,
      savedSettings: { onboardingCompleted: true },
      userDataDir,
      env: { TOKEN_MONITOR_SHOW_ONBOARDING: '1' },
      argv: []
    });
    assert.deepEqual(forced, {
      show: true,
      mode: 'replay',
      reason: 'forced',
      shouldPersistMigration: false,
      existingInstall: true
    });
  });
});

test('extractDiscoveredTools aggregates tokens, accounts, and balance metrics without synthetic entries', () => {
  const stats = {
    periods: {
      today: {
        clients: {
          claude: 500_000,
          synthetic: 999_999,
          droid: 120_000
        },
        totalTokens: 620_000
      },
      month: {
        clients: {
          claude: 12_400_000,
          codex: 4_800_000,
          droid: 320_000
        },
        totalTokens: 17_520_000
      }
    },
    limits: {
      providers: [
        {
          provider: 'claude',
          status: 'ok',
          accountId: 'a1',
          windows: [{ metric: 'percent', usedPercent: 40 }]
        },
        {
          provider: 'claude',
          status: 'ok',
          accountId: 'a2',
          windows: [{ metric: 'percent', usedPercent: 12 }]
        },
        {
          provider: 'factory',
          status: 'ok',
          accountId: 'f1',
          windows: [{ metric: 'percent', usedPercent: 5 }]
        },
        {
          provider: 'deepseek',
          status: 'ok',
          accountId: 'd1',
          windows: [{ metric: 'credits', remaining: 14.5, currency: 'USD' }]
        }
      ]
    }
  };

  const result = extractDiscoveredTools(stats, { scanPhase: 'complete' });
  const ids = result.tools.map((item) => item.clientId);
  assert.ok(!ids.includes('synthetic'));
  assert.ok(!ids.includes('factory'));
  assert.deepEqual(ids, ['claude', 'codex', 'droid', 'deepseek']);

  const claude = result.tools.find((item) => item.clientId === 'claude');
  assert.equal(claude.tokens, 12_400_000);
  assert.equal(claude.accountsCount, 2);
  assert.equal(claude.hasBalance, false);
  assert.equal(claude.hasLimits, true);
  assert.equal(claude.remainingPercent, 60);

  const deepseek = result.tools.find((item) => item.clientId === 'deepseek');
  assert.equal(deepseek.hasBalance, true);
  assert.equal(deepseek.hasLimits, true);
  assert.equal(result.limitsCount, 3);
  assert.equal(result.totalTokens30d, 17_520_000);
});

test('availableMaterialChoices adapts to platform and macOS Liquid Glass support', () => {
  assert.deepEqual(availableMaterialChoices({ platform: 'darwin', liquidGlassSupported: true }), ['liquid-glass', 'liquid-glass-clear', 'frosted']);
  assert.deepEqual(availableMaterialChoices({ platform: 'darwin', liquidGlassSupported: false }), ['frosted', 'solid']);
  assert.deepEqual(availableMaterialChoices({ platform: 'win32', liquidGlassSupported: false }), ['accent', 'acrylic', 'mica']);
  assert.deepEqual(availableMaterialChoices({ platform: 'linux', liquidGlassSupported: false }), ['frosted', 'solid']);
});

test('resolveOnboardingAppearancePatch aligns with v0.109.0 hue-free monochrome defaults and macGlassFollowSystem', () => {
  const autoDark = resolveOnboardingAppearancePatch(
    {
      material: 'liquid-glass',
      appearance: 'system',
      accentId: 'monochrome'
    },
    {
      platform: 'darwin',
      liquidGlassSupported: true,
      systemDark: true
    }
  );
  assert.equal(autoDark.patch.macGlassFollowSystem, true);
  assert.equal(autoDark.patch.macBackdrop, 'liquid-glass');
  assert.deepEqual(autoDark.patch.macGlassDarkColors, {});
  assert.deepEqual(autoDark.patch.macGlassLightColors, {});
  assert.equal(autoDark.effectiveColors.bg, '#121212');
  assert.equal(autoDark.effectiveColors.accent, '#ecebe8');

  const clearGlass = resolveOnboardingAppearancePatch(
    {
      material: 'liquid-glass-clear',
      appearance: 'system',
      accentId: 'monochrome'
    },
    {
      platform: 'darwin',
      liquidGlassSupported: true,
      systemDark: true
    }
  );
  assert.equal(clearGlass.patch.macBackdrop, 'liquid-glass-clear');

  const fixedLightBlue = resolveOnboardingAppearancePatch(
    {
      material: 'frosted',
      appearance: 'light',
      accentId: 'blue'
    },
    {
      platform: 'darwin',
      liquidGlassSupported: true,
      systemDark: true
    }
  );
  assert.equal(fixedLightBlue.patch.macGlassFollowSystem, false);
  assert.equal(fixedLightBlue.patch.macBackdrop, 'vibrancy');
  assert.equal(fixedLightBlue.patch.themeBase, 'light');
  assert.equal(fixedLightBlue.patch.themeColors.bg, '#ffffff');
  assert.equal(fixedLightBlue.patch.themeColors.accent, '#2563eb');

  assert.equal(ONBOARDING_ACCENT_SWATCHES[0].id, 'monochrome');
});

test('deriveInitialOnboardingSelection preserves system-follow appearance and accent on replay', () => {
  const selection = deriveInitialOnboardingSelection(
    {
      language: 'zh-TW',
      trayMode: false,
      notchEnabled: true,
      edgeDockEnabled: false,
      showTrayIcon: true,
      macBackdrop: 'liquid-glass-clear',
      macGlassFollowSystem: true,
      themeBase: 'dark',
      themeColors: { bg: '#121212', text: '#ecebe8', accent: '#ecebe8', muted: '#a3a19f', chart: '#73bdf5' },
      startAtLogin: true
    },
    {
      mode: 'replay',
      platform: 'darwin',
      liquidGlassSupported: true,
      loginItemSupported: true,
      systemDark: true
    }
  );
  assert.equal(selection.material, 'liquid-glass-clear');
  assert.equal(selection.appearance, 'system');
  assert.equal(selection.accentId, 'monochrome');
  assert.equal(selection.collectionMode, 'live');
  assert.equal(selection.presence.notch, true);
  assert.equal(selection.startAtLogin, true);

  const firstLaunch = deriveInitialOnboardingSelection({ currency: 'hkd' }, {
    mode: 'first-launch',
    platform: 'darwin',
    liquidGlassSupported: true,
    systemDark: true
  });
  assert.equal(firstLaunch.material, 'liquid-glass');
  assert.equal(firstLaunch.collectionMode, 'live');
  assert.equal(firstLaunch.currency, 'HKD');
});

test('buildOnboardingCompletionPatch keeps live default, supports smart opt-in, and preserves custom interval on replay', () => {
  const liveResult = buildOnboardingCompletionPatch(
    {
      language: 'en',
      currency: 'hkd',
      presence: { mainWidget: true, notch: false, edgeDock: false, tray: true },
      material: 'frosted',
      appearance: 'dark',
      accentId: 'monochrome',
      collectionMode: 'live',
      startAtLogin: false
    },
    {},
    { platform: 'darwin', liquidGlassSupported: false, loginItemSupported: false, systemDark: true }
  );
  assert.equal(liveResult.patch.collectionMode, 'live');
  assert.equal(liveResult.patch.currency, 'HKD');

  const smartResult = buildOnboardingCompletionPatch(
    {
      language: 'en',
      presence: { mainWidget: true, notch: false, edgeDock: false, tray: true },
      material: 'frosted',
      appearance: 'dark',
      accentId: 'monochrome',
      collectionMode: 'smart',
      startAtLogin: false
    },
    {},
    { platform: 'darwin', liquidGlassSupported: false, loginItemSupported: false, systemDark: true }
  );
  assert.equal(smartResult.patch.collectionMode, 'smart');

  const visibleReplay = buildOnboardingCompletionPatch(
    {
      language: 'en',
      presence: { mainWidget: true, notch: false, edgeDock: false, tray: true },
      collectionMode: 'visible',
      collectionTouched: true
    },
    { collectionMode: 'smart' },
    { mode: 'replay', platform: 'darwin', liquidGlassSupported: false, loginItemSupported: false, systemDark: true }
  );
  assert.equal(visibleReplay.patch.collectionMode, 'visible');

  const intervalReplay = buildOnboardingCompletionPatch(
    {
      language: 'en',
      presence: { mainWidget: true, notch: false, edgeDock: false, tray: true },
      material: 'frosted',
      appearance: 'dark',
      accentId: 'monochrome',
      collectionMode: 'interval',
      startAtLogin: false
    },
    { collectionMode: 'interval', collectionIntervalMs: 900000 },
    { platform: 'darwin', liquidGlassSupported: false, loginItemSupported: false, systemDark: true }
  );
  assert.equal('collectionMode' in intervalReplay.patch, false);

  const intervalChoice = buildOnboardingCompletionPatch(
    {
      language: 'en',
      presence: { mainWidget: true, notch: false, edgeDock: false, tray: true },
      collectionMode: 'interval',
      collectionIntervalMs: 1800000
    },
    {},
    { platform: 'darwin', liquidGlassSupported: false, loginItemSupported: false, systemDark: true }
  );
  assert.equal(intervalChoice.patch.collectionMode, 'interval');
  assert.equal(intervalChoice.patch.collectionIntervalMs, 1800000);

  const unsupportedInterval = buildOnboardingCompletionPatch(
    {
      language: 'en',
      presence: { mainWidget: true, notch: false, edgeDock: false, tray: true },
      collectionMode: 'interval',
      collectionIntervalMs: 600000
    },
    { collectionMode: 'smart' },
    { platform: 'darwin', liquidGlassSupported: false, loginItemSupported: false, systemDark: true }
  );
  assert.equal('collectionMode' in unsupportedInterval.patch, false);
  assert.equal('collectionIntervalMs' in unsupportedInterval.patch, false);

  const replaySelection = deriveInitialOnboardingSelection(
    { collectionMode: 'interval', collectionIntervalMs: 900000 },
    { mode: 'replay', platform: 'darwin' }
  );
  assert.equal(replaySelection.collectionMode, 'interval');
  assert.equal(replaySelection.collectionIntervalMs, 900000);

  const replayChoice = (collectionTouched) => buildOnboardingCompletionPatch(
    {
      language: 'en',
      presence: { mainWidget: true, notch: false, edgeDock: false, tray: true },
      collectionMode: 'interval',
      collectionIntervalMs: 300000,
      collectionTouched
    },
    { collectionMode: 'interval', collectionIntervalMs: 1800000 },
    { mode: 'replay', platform: 'darwin', liquidGlassSupported: false, loginItemSupported: false, systemDark: true }
  ).patch;
  assert.equal('collectionMode' in replayChoice(false), false);
  assert.equal('collectionIntervalMs' in replayChoice(false), false);
  assert.equal(replayChoice(true).collectionIntervalMs, 300000);
});

test('onboarding offers the Settings collection cadence choices in a shared select', () => {
  const html = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/onboarding/index.html'), 'utf8');
  const settingsHtml = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/index.html'), 'utf8');
  const values = (source, id) => {
    const block = source.match(new RegExp(`<select id="${id}"[^>]*>([\\s\\S]*?)</select>`))[1];
    return Array.from(block.matchAll(/value="([^"]+)"/g), (match) => match[1]);
  };
  assert.deepEqual(values(html, 'collectionSelect'), values(settingsHtml, 'collectionCadenceInput'));
  assert.doesNotMatch(html, /data-collection-mode=/);
  const onboardingJs = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/onboarding/onboarding.js'), 'utf8');
  assert.match(onboardingJs, /selectControlApi\.enhance\(els\.collectionSelect/);
});

test('buildOnboardingCompletionPatch enforces desktop surface lockout guard and never mutates hubMode', () => {
  const result = buildOnboardingCompletionPatch(
    {
      language: 'en',
      presence: { mainWidget: false, notch: false, edgeDock: false, tray: false },
      material: 'frosted',
      appearance: 'dark',
      accentId: 'monochrome',
      startAtLogin: false
    },
    {},
    {
      platform: 'darwin',
      liquidGlassSupported: false,
      loginItemSupported: false,
      systemDark: true
    }
  );
  assert.equal(result.showMainWindowAfterExit, true);
  assert.equal(result.patch.trayMode, false);
  assert.equal(result.patch.onboardingCompleted, true);
  assert.equal(result.patch.onboardingVersion, ONBOARDING_VERSION);
  assert.equal('hubMode' in result.patch, false);
  assert.equal('icloudSyncEnabled' in result.patch, false);
});

test('createOnboardingController manages 680x520 frameless glass lifecycle and restores preview on cancel', async () => {
  const handlers = new Map();
  const listeners = new Map();
  const createdWindows = [];
  const previewPresenceCalls = [];
  const previewAppearanceCalls = [];
  let cancelCount = 0;
  const cancelsAtWindowClose = [];

  class FakeBrowserWindow {
    constructor(opts) {
      this.opts = opts;
      this.destroyed = false;
      this.visible = false;
      this.bgColor = null;
      this.events = new Map();
      this.webContents = {
        sent: [],
        send: (channel, payload) => this.webContents.sent.push({ channel, payload }),
        isDestroyed: () => this.destroyed,
        on: () => {},
        setWindowOpenHandler: () => {}
      };
      createdWindows.push(this);
    }

    on(event, fn) {
      const list = this.events.get(event) || [];
      list.push(fn);
      this.events.set(event, list);
    }

    once(event, fn) {
      this.on(event, fn);
    }

    emit(event, ...args) {
      for (const fn of this.events.get(event) || []) fn(...args);
    }

    loadFile() {
      return Promise.resolve();
    }
    setBackgroundColor(color) { this.bgColor = color; }
    show() {
      this.visible = true;
      this.emit('show');
    }
    focus() {}
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    close() {
      this.destroyed = true;
      this.emit('closed');
    }
  }

  const controller = createOnboardingController({
    BrowserWindow: FakeBrowserWindow,
    ipcMain: {
      handle: (ch, fn) => handlers.set(ch, fn),
      removeHandler: (ch) => handlers.delete(ch),
      on: (ch, fn) => listeners.set(ch, fn),
      removeListener: (ch) => listeners.delete(ch)
    },
    screen: {
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } })
    },
    nativeTheme: {
      shouldUseDarkColors: true,
      on: () => {},
      off: () => {}
    },
    platform: 'darwin',
    liquidGlassSupported: true,
    getInitialPayload: () => ({
      mode: 'replay',
      platform: 'darwin',
      selection: {
        language: 'en',
        presence: { mainWidget: true, notch: false, edgeDock: false, tray: true },
        material: 'liquid-glass',
        appearance: 'system',
        accentId: 'monochrome',
        startAtLogin: false
      }
    }),
    onPreviewPresence: (presence) => { previewPresenceCalls.push(presence); },
    onPreviewAppearance: (appearance) => { previewAppearanceCalls.push(appearance); return { patch: {} }; },
    onComplete: () => ({ ok: true }),
    onCancel: () => { cancelCount += 1; },
    onWindowClosed: () => { cancelsAtWindowClose.push(cancelCount); }
  });

  controller.open({ mode: 'replay' });
  assert.equal(createdWindows.length, 1);
  const win = createdWindows[0];
  assert.equal(win.opts.width, 680);
  assert.equal(win.opts.height, 520);
  assert.equal(win.opts.frame, false);
  assert.equal(win.opts.transparent, true);
  assert.equal(win.opts.resizable, false);

  listeners.get('onboarding:ready')({ sender: win.webContents });
  assert.equal(win.bgColor, '#00000000');
  assert.equal(win.visible, true);

  const fromWin = { sender: win.webContents };
  assert.equal(await handlers.get('onboarding:preview-presence')({ sender: {} }, { notch: true }), false);

  await handlers.get('onboarding:preview-presence')(fromWin, { mainWidget: true, notch: true, edgeDock: true, tray: true });
  assert.equal(previewPresenceCalls.length, 1);
  assert.equal(previewPresenceCalls[0].notch, true);

  await handlers.get('onboarding:preview-appearance')(fromWin, { material: 'frosted', appearance: 'light', accentId: 'monochrome' });
  assert.equal(previewAppearanceCalls.length, 1);

  controller.pushScanProgress({ tools: [{ clientId: 'claude' }], totalToolsCount: 1, totalTokens30d: 1000, scanPhase: 'complete' });
  assert.equal(win.webContents.sent.at(-1).channel, 'onboarding:scan-progress');

  await handlers.get('onboarding:skip')(fromWin, { language: 'zh-TW' });
  assert.equal(cancelCount, 1);
  assert.equal(win.destroyed, true);
  assert.deepEqual(cancelsAtWindowClose, [1], 'Skip reports the closed window after its cancel');
});

test('createOnboardingController restores transparent canvas before reveal on Linux without altering Windows', () => {
  for (const [platform, expectedBg] of [['linux', '#00000000'], ['win32', null]]) {
    const created = [];
    const listeners = new Map();
    class FakeWindow {
      constructor(opts) {
        this.opts = opts;
        this.bgColor = null;
        this.visible = false;
        this.destroyed = false;
        this.events = new Map();
        this.webContents = {
          isDestroyed: () => this.destroyed,
          send: () => {},
          on: () => {},
          setWindowOpenHandler: () => {}
        };
        created.push(this);
      }
      on(event, fn) {
        const list = this.events.get(event) || [];
        list.push(fn);
        this.events.set(event, list);
      }
      once(event, fn) { this.on(event, fn); }
      emit(event, ...args) { for (const fn of this.events.get(event) || []) fn(...args); }
      loadFile() { return Promise.resolve(); }
      setBackgroundColor(color) { this.bgColor = color; }
      show() { this.visible = true; this.emit('show'); }
      focus() {}
      isDestroyed() { return this.destroyed; }
      isVisible() { return this.visible; }
      close() { this.destroyed = true; this.emit('closed'); }
    }
    const controller = createOnboardingController({
      BrowserWindow: FakeWindow,
      ipcMain: {
        handle: () => {},
        removeHandler: () => {},
        on: (ch, fn) => listeners.set(ch, fn),
        removeListener: (ch) => listeners.delete(ch)
      },
      nativeTheme: { shouldUseDarkColors: true },
      platform
    });
    controller.open({ mode: 'replay' });
    const win = created[0];
    assert.equal(win.bgColor, null);
    listeners.get('onboarding:ready')({ sender: win.webContents });
    assert.equal(win.bgColor, expectedBg, `${platform} background color on reveal`);
    assert.equal(win.visible, true);
    win.close();
  }
});

test('onboarding/index.html satisfies strict CSP, zero native title tooltips, and full 7-locale i18n coverage', () => {
  const htmlPath = path.join(__dirname, '../../src/electron/renderer/onboarding/index.html');
  const html = fs.readFileSync(htmlPath, 'utf8');

  assert.doesNotMatch(html, /<style[\s>]/i);
  assert.doesNotMatch(html, /\sstyle=/i);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.doesNotMatch(html, /\stitle=/i);

  const keys = new Set();
  for (const match of html.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)) {
    keys.add(match[1]);
  }
  assert.ok(keys.size > 10);
  for (const locale of Object.keys(MESSAGES)) {
    for (const key of keys) {
      assert.ok(typeof MESSAGES[locale][key] === 'string' && MESSAGES[locale][key].trim().length > 0, `missing ${key} in ${locale}`);
    }
  }
});

test('shouldShowFirstLaunchOnboarding respects preExistingArtifacts captured before startup migrations', () => {
  withTempDir((dir) => {
    // Simulate startup credential migration writing credentials.json after pre-scan.
    fs.writeFileSync(path.join(dir, 'credentials.json'), '{"meta":{"v":1}}');
    const freshDecision = shouldShowFirstLaunchOnboarding({
      settings: { onboardingCompleted: false, onboardingVersion: 0 },
      savedSettings: null,
      settingsFileExisted: false,
      preExistingArtifacts: [],
      userDataDir: dir,
      sharedDataDir: dir,
      env: {},
      argv: []
    });
    assert.equal(freshDecision.show, true);
    assert.equal(freshDecision.mode, 'first-launch');
    assert.equal(freshDecision.reason, 'fresh-install');
  });
});

test('extractDiscoveredTools aligns per-tool totals with calendar month without lifetime share overflow', () => {
  const result = extractDiscoveredTools({
    periods: {
      today: { clients: { claude: 100 }, totalTokens: 100 },
      month: { clients: { claude: 1000 }, totalTokens: 1000 },
      allTime: { clients: { claude: 5000, legacytool: 9000 }, totalTokens: 14000 }
    }
  }, { scanPhase: 'complete' });
  assert.equal(result.totalTokens30d, 1000);
  const legacy = result.tools.find((tool) => tool.clientId === 'legacytool');
  assert.ok(legacy);
  assert.equal(legacy.tokens, 0);
  assert.equal(legacy.allTimeTokens, 9000);

  const zeroMonth = extractDiscoveredTools({
    periods: {
      month: { clients: {}, totalTokens: 0 },
      allTime: { clients: { claude: 50000 }, totalTokens: 50000 }
    }
  }, { scanPhase: 'complete' });
  assert.equal(zeroMonth.totalTokens30d, 0);

  // Raw device records from startLocalCollector store today/month/allTime at the top level.
  const rawDevice = extractDiscoveredTools({
    today: { clients: { codex: 500 }, totalTokens: 500 },
    month: { clients: { codex: 12000, cursor: 3000 }, totalTokens: 15000 },
    allTime: { clients: { codex: 80000, cursor: 9000 }, totalTokens: 89000 }
  }, { scanPhase: 'complete' });
  assert.equal(rawDevice.totalTokens30d, 15000);
  assert.equal(rawDevice.tools.length, 2);
  assert.equal(rawDevice.tools[0].clientId, 'codex');
  assert.equal(rawDevice.tools[0].tokens, 12000);
});

test('buildOnboardingCompletionPatch excludes unsupported Edge Dock on Linux and preserves untouched replay appearance', () => {
  const linuxResult = buildOnboardingCompletionPatch(
    {
      language: 'en',
      presence: { mainWidget: false, notch: false, edgeDock: true, tray: false },
      material: 'frosted',
      appearance: 'dark',
      accentId: 'monochrome',
      startAtLogin: false
    },
    {},
    { platform: 'linux', edgeDockSupported: false, liquidGlassSupported: false, loginItemSupported: false, systemDark: true }
  );
  assert.equal(linuxResult.showMainWindowAfterExit, true);
  assert.equal('edgeDockEnabled' in linuxResult.patch, false);

  const notchOnlyResult = buildOnboardingCompletionPatch(
    {
      language: 'en',
      presence: { mainWidget: false, notch: true, edgeDock: false, tray: false },
      material: 'liquid-glass',
      appearance: 'dark',
      accentId: 'monochrome',
      startAtLogin: false
    },
    {},
    { platform: 'darwin', edgeDockSupported: true, liquidGlassSupported: true, loginItemSupported: false, systemDark: true }
  );
  assert.equal(notchOnlyResult.showMainWindowAfterExit, true);
  assert.equal(notchOnlyResult.patch.trayMode, false);
  assert.equal(notchOnlyResult.patch.notchEnabled, true);

  const untouchedReplay = buildOnboardingCompletionPatch(
    {
      language: 'en',
      currency: 'JPY',
      presence: { mainWidget: true, notch: false, edgeDock: false, tray: true },
      material: 'frosted',
      appearance: 'dark',
      accentId: 'monochrome',
      appearanceTouched: false,
      startAtLogin: false
    },
    { systemGlass: false, windowsBackdrop: 'mica-alt' },
    { mode: 'replay', platform: 'win32', edgeDockSupported: true, liquidGlassSupported: false, loginItemSupported: false, systemDark: true }
  );
  assert.equal(untouchedReplay.patch.currency, 'JPY');
  assert.equal('systemGlass' in untouchedReplay.patch, false);
  assert.equal('windowsBackdrop' in untouchedReplay.patch, false);
  assert.equal('themeColors' in untouchedReplay.patch, false);
});

test('createOnboardingController keeps window open on Finish failure and allows Skip retry on save error', async () => {
  const handlers = new Map();
  let failComplete = true;
  let failCancel = true;
  let cancelAttempts = 0;

  class StubWindow {
    constructor() {
      this.destroyed = false;
      this.closed = false;
      this.events = new Map();
      this.webContents = {
        send: () => {},
        isDestroyed: () => this.destroyed,
        on: () => {},
        setWindowOpenHandler: () => {}
      };
    }

    on(event, fn) {
      const list = this.events.get(event) || [];
      list.push(fn);
      this.events.set(event, list);
    }

    once(event, fn) { this.on(event, fn); }

    isDestroyed() { return this.destroyed; }

    show() {}

    focus() {}

    close() {
      this.closed = true;
      this.destroyed = true;
      for (const fn of this.events.get('closed') || []) fn();
    }

    loadFile() { return Promise.resolve(); }
  }

  const controller = createOnboardingController({
    BrowserWindow: StubWindow,
    ipcMain: {
      handle: (ch, fn) => handlers.set(ch, fn),
      on: () => {},
      removeListener: () => {}
    },
    platform: 'darwin',
    onComplete: () => {
      if (failComplete) throw new Error('disk full');
    },
    onCancel: () => {
      cancelAttempts += 1;
      if (failCancel) throw new Error('settings locked');
    }
  });

  const win = controller.open({ mode: 'first-launch' });
  const fromWin = { sender: win.webContents };

  await assert.rejects(() => handlers.get('onboarding:complete')(fromWin, {}), /disk full/);
  assert.equal(win.closed, false);

  await assert.rejects(() => handlers.get('onboarding:skip')(fromWin, {}), /settings locked/);
  assert.equal(win.closed, false);
  assert.equal(cancelAttempts, 1);

  failCancel = false;
  await handlers.get('onboarding:skip')(fromWin, {});
  assert.equal(cancelAttempts, 2);
  assert.equal(win.closed, true);
});

test('onboarding matches OS corner radii and places Replay setup inside Advanced settings actions', () => {
  const onboardingCss = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/onboarding/onboarding.css'), 'utf8');
  assert.match(onboardingCss, /html\.is-windows\s*\{\s*--stage-radius:\s*8px;/);
  assert.match(onboardingCss, /html\.is-windows\.windows-glass-square\s*\{\s*--stage-radius:\s*0px;/);
  assert.match(onboardingCss, /html\.is-mac-legacy\s*\{\s*--stage-radius:\s*10px;/);

  const mainHtml = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/index.html'), 'utf8');
  const advancedStart = mainHtml.indexOf('<div id="advancedSettingsDetails"');
  const aboutStart = mainHtml.indexOf('<div class="settings-subgroup settings-page-card about-settings"', advancedStart);
  assert.ok(advancedStart >= 0 && aboutStart > advancedStart);
  const advancedSection = mainHtml.slice(advancedStart, aboutStart);
  assert.match(advancedSection, /<div class="settings-actions">\s*<button id="replayOnboardingButton" type="button" data-i18n="settings\.general\.replayOnboarding">/);
});

test('onboarding aligns glass opacity with the main app and exposes Accent Blur on Windows', () => {
  const winDefault = deriveInitialOnboardingSelection({}, { mode: 'first-launch', platform: 'win32', systemDark: true });
  assert.equal(winDefault.material, 'accent');

  const winAccent = resolveOnboardingAppearancePatch(
    { material: 'accent', appearance: 'system', accentId: 'monochrome' },
    { platform: 'win32', liquidGlassSupported: false, systemDark: true }
  );
  assert.equal(winAccent.patch.systemGlass, true);
  assert.equal(winAccent.patch.windowsBackdrop, 'accent');
  assert.equal(winAccent.patch.glassOpacity, 35);
  assert.equal(winAccent.glassOpacity, 35);

  const winReplayAccent = deriveInitialOnboardingSelection(
    { systemGlass: true, windowsBackdrop: 'accent' },
    { mode: 'replay', platform: 'win32', systemDark: true }
  );
  assert.equal(winReplayAccent.material, 'accent');

  const linuxGlass = resolveOnboardingAppearancePatch(
    { material: 'frosted', appearance: 'system', accentId: 'monochrome' },
    { platform: 'linux', liquidGlassSupported: false, systemDark: true }
  );
  assert.equal(linuxGlass.glassOpacity, 68);

  const onboardingCss = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/onboarding/onboarding.css'), 'utf8');
  assert.match(onboardingCss, /--stage-alpha:\s*0\.35;/);
  assert.match(onboardingCss, /\.mini-mat-accent\s*\{/);
  assert.match(onboardingCss, /html\.native-liquid-glass \.stage\[data-polarity="light"\]\s*\{[^}]*background:\s*transparent;/);

  const onboardingJs = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/onboarding/onboarding.js'), 'utf8');
  assert.match(onboardingJs, /rootStyle\.setProperty\('--stage-alpha'/);
  assert.match(onboardingJs, /accent:\s*'onboarding\.look\.materialAccent'/);

  // Replay with systemGlass: false keeps material === 'solid' across platforms so
  // clicking Acrylic/Frosted is not a no-op and editing only colors keeps glass off.
  const winReplayDisabled = deriveInitialOnboardingSelection(
    { systemGlass: false, windowsBackdrop: 'acrylic' },
    { mode: 'replay', platform: 'win32', systemDark: true }
  );
  assert.equal(winReplayDisabled.material, 'solid');
  const macReplayDisabled = deriveInitialOnboardingSelection(
    { systemGlass: false, macBackdrop: 'liquid-glass' },
    { mode: 'replay', platform: 'darwin', liquidGlassSupported: true, systemDark: true }
  );
  assert.equal(macReplayDisabled.material, 'solid');
  const colorOnlyPatch = resolveOnboardingAppearancePatch(
    { material: winReplayDisabled.material, appearance: 'light', accentId: 'blue' },
    { platform: 'win32', liquidGlassSupported: false, systemDark: true }
  );
  assert.equal(colorOnlyPatch.patch.systemGlass, false);

  // macOS replay preserves the main app's 5% minimum backing opacity when systemGlass is false.
  const handlers = new Map();
  class MockWindow {
    constructor() {
      this.webContents = {
        send() {},
        isDestroyed() { return false; },
        on() {},
        setWindowOpenHandler() {}
      };
    }
    isDestroyed() { return false; }
    show() {}
    focus() {}
    close() {}
    on() {}
    once() {}
    loadFile() { return Promise.resolve(); }
  }
  const macController = createOnboardingController({
    BrowserWindow: MockWindow,
    ipcMain: {
      handle(channel, fn) { handlers.set(channel, fn); },
      on() {},
      removeListener() {}
    },
    platform: 'darwin',
    osRelease: '25.0.0',
    getSettings: () => ({ systemGlass: false, glassOpacity: 0 })
  });
  const macWin = macController.open({ mode: 'replay' });
  const macState = handlers.get('onboarding:get-state')({ sender: macWin.webContents });
  assert.equal(macState.resolvedAppearance.glassOpacity, 5);

  // Color-only edit during macOS replay preserves saved opacity (5% backing) and omits material/opacity writes.
  const macColorPreview = handlers.get('onboarding:preview-appearance')(
    { sender: macWin.webContents },
    { material: 'solid', appearance: 'system', accentId: 'blue', materialTouched: false }
  );
  assert.equal(macColorPreview.glassOpacity, 5);
  assert.equal('glassOpacity' in macColorPreview.patch, false);
  assert.equal('systemGlass' in macColorPreview.patch, false);

  const macColorCompletion = buildOnboardingCompletionPatch(
    {
      material: 'solid',
      appearance: 'system',
      accentId: 'blue',
      appearanceTouched: true,
      materialTouched: false
    },
    { systemGlass: false, glassOpacity: 0 },
    { mode: 'replay', platform: 'darwin', liquidGlassSupported: true, systemDark: true }
  );
  assert.equal('glassOpacity' in macColorCompletion.patch, false);
  assert.equal('systemGlass' in macColorCompletion.patch, false);

  const winHandlers = new Map();
  const winController = createOnboardingController({
    BrowserWindow: MockWindow,
    ipcMain: {
      handle(channel, fn) { winHandlers.set(channel, fn); },
      on() {},
      removeListener() {}
    },
    platform: 'win32',
    osRelease: '10.0.22631',
    getSettings: () => ({ systemGlass: false, glassOpacity: 0 })
  });
  const winWin = winController.open({ mode: 'replay' });
  const winState = winHandlers.get('onboarding:get-state')({ sender: winWin.webContents });
  assert.equal(winState.resolvedAppearance.glassOpacity, 0);
});

test('onboarding reuses shared selectControl and overlayScrollbar for language and currency menus', () => {
  const html = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/onboarding/index.html'), 'utf8');
  assert.match(html, /<script src="\.\.\/selectControl\.js"><\/script>/);
  assert.match(html, /<script src="\.\.\/overlayScrollbar\.js" data-surfaces="onboarding"><\/script>/);
  assert.match(html, /<select id="langSelect"/);
  assert.match(html, /<option value="auto" data-i18n="settings\.language\.auto">/);
  assert.match(html, /<select id="currencySelect"/);
  assert.doesNotMatch(html, /id="langMoreMenu"|id="currencyMenu"/);

  const onboardingJs = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/onboarding/onboarding.js'), 'utf8');
  assert.match(onboardingJs, /selectControlApi\.enhance\(els\.langSelect/);
  assert.match(onboardingJs, /selectControlApi\.enhance\(els\.currencySelect/);
  assert.match(onboardingJs, /maxPopupHeight:\s*224/);
  assert.match(onboardingJs, /getValueLabel:\s*\(option\)\s*=>\s*\(option\.value === 'auto' \? languageOptionLabel\(state\.locale\)/);

  const onboardingCss = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/onboarding/onboarding.css'), 'utf8');
  assert.match(onboardingCss, /\.select-control-popup\s*\{/);
  assert.match(onboardingCss, /html\.native-liquid-glass \.select-control-popup\s*\{/);
  assert.match(onboardingCss, /\.tm-overlay-scrollbar-layer\s*\{/);

  const overlayScrollbar = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/overlayScrollbar.js'), 'utf8');
  assert.match(overlayScrollbar, /onboarding:\s*SELECTS/);
});
