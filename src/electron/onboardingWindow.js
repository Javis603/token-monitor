'use strict';

const os = require('node:os');
const path = require('node:path');
const { isLiquidGlassBackdrop, liquidGlassStyle, liquidGlassTint } = require('./macBackdropMode');
const { DEFAULT_THEME, isLightHex, themePalette, themePaletteKey } = require('./renderer/themePresets');
const {
  ONBOARDING_ACCENT_SWATCHES,
  availableMaterialChoices,
  deriveInitialOnboardingSelection,
  resolveOnboardingAppearancePatch
} = require('./onboardingState');

const ONBOARDING_WIDTH = 680;
const ONBOARDING_HEIGHT = 520;
const ONBOARDING_CORNER_RADIUS = 20;

function createOnboardingController(deps = {}) {
  const {
    BrowserWindow,
    ipcMain,
    nativeTheme,
    shell,
    platform = process.platform,
    osRelease = platform === 'darwin' ? os.release() : '',
    appWindowIcon = () => ({}),
    applyWindowsChrome = () => {},
    suppressLinuxSystemContextMenu = () => {},
    attachNativeMaterialVisibility = () => {},
    syncNativeMaterialVisibility = () => {},
    getNativeMaterialState = () => ({ type: 'transparent', liquidGlassSupported: false }),
    syncWindowsBackdrop = () => {},
    isAllowedExternalUrl = () => false,
    getSettings = () => ({}),
    getEnvironmentInfo = () => ({}),
    getLatestDiscovery = () => null,
    onEnsureScanStarted = () => {},
    onPreviewLanguage = () => {},
    onPreviewPresence = () => {},
    onPreviewAppearance = () => {},
    onComplete = () => {},
    onCancel = () => {}
  } = deps;

  let win = null;
  let mode = 'first-launch';
  let completed = false;
  let canceledOrClosed = false;
  let currentAppearancePatch = null;
  let latestLanguage = null;
  let lastDiscovery = null;
  let handlersRegistered = false;

  function liquidGlassSupported() {
    return platform === 'darwin' && Number.parseInt(String(osRelease || ''), 10) >= 25;
  }

  function currentSystemDark() {
    try {
      return nativeTheme?.shouldUseDarkColors !== false;
    } catch (_) {
      return true;
    }
  }

  function materialOptionsFor(patch = currentAppearancePatch) {
    const base = { ...getSettings(), ...(patch || {}) };
    const colorScheme = currentSystemDark() ? 'dark' : 'light';
    const palette = themePalette(base, themePaletteKey(base, colorScheme));
    const enabled = base.systemGlass !== false;
    return {
      colorScheme,
      enabled,
      liquidGlass: isLiquidGlassBackdrop(base.macBackdrop),
      style: liquidGlassStyle(base.macBackdrop),
      tintOpacity: liquidGlassTint(base),
      tintBackground: palette?.bg || DEFAULT_THEME.bg,
      opaque: false,
      reducedTransparency: nativeTheme?.prefersReducedTransparency === true,
      highContrast: nativeTheme?.shouldUseHighContrastColors === true,
      dark: !isLightHex(palette?.bg),
      radius: ONBOARDING_CORNER_RADIUS
    };
  }

  function syncWindowMaterial() {
    if (!win || win.isDestroyed()) return;
    const options = materialOptionsFor();
    syncNativeMaterialVisibility(win, options, platform);
    if (platform === 'win32') {
      const base = { ...getSettings(), ...(currentAppearancePatch || {}) };
      syncWindowsBackdrop(win, { enabled: options.enabled, mode: base.windowsBackdrop });
    }
  }

  function buildInitialState() {
    const settings = getSettings() || {};
    const env = getEnvironmentInfo() || {};
    const glassSupported = liquidGlassSupported();
    const systemDark = currentSystemDark();
    const selection = deriveInitialOnboardingSelection(settings, {
      mode,
      platform,
      liquidGlassSupported: glassSupported,
      systemDark,
      loginItemSupported: env.loginItemSupported === true,
      loginItemOpenAtLogin: env.loginItemOpenAtLogin === true
    });
    const resolved = resolveOnboardingAppearancePatch(selection, {
      platform,
      liquidGlassSupported: glassSupported,
      systemDark
    });
    currentAppearancePatch = resolved.patch;
    latestLanguage = selection.language;

    const discovery = lastDiscovery || getLatestDiscovery();
    return {
      mode,
      platform,
      osRelease,
      liquidGlassSupported: glassSupported,
      hasHardwareNotch: env.hasHardwareNotch === true,
      loginItemSupported: env.loginItemSupported === true,
      wslInstalled: env.wslInstalled === true,
      wslScanEnabled: settings.wslScanEnabled === true,
      systemDark,
      reduceMotion: settings.reduceMotion || 'system',
      materials: availableMaterialChoices({ platform, liquidGlassSupported: glassSupported }),
      accentSwatches: ONBOARDING_ACCENT_SWATCHES,
      selection,
      resolvedAppearance: resolved,
      discovery,
      nativeMaterial: win && !win.isDestroyed() ? getNativeMaterialState(win) : {
        type: glassSupported ? 'liquid-glass' : 'transparent',
        colorScheme: systemDark ? 'dark' : 'light',
        liquidGlassSupported: glassSupported
      }
    };
  }

  function registerIpcHandlers() {
    if (handlersRegistered || !ipcMain) return;
    handlersRegistered = true;

    const isFromOnboarding = (event) => Boolean(win && !win.isDestroyed() && event.sender === win.webContents);

    ipcMain.handle('onboarding:get-state', (event) => {
      if (!isFromOnboarding(event)) return null;
      const state = buildInitialState();
      syncWindowMaterial();
      return state;
    });

    ipcMain.handle('onboarding:get-native-material', (event) => {
      if (!isFromOnboarding(event)) return null;
      return getNativeMaterialState(win);
    });

    ipcMain.handle('onboarding:start-scan', (event) => {
      if (!isFromOnboarding(event)) return null;
      onEnsureScanStarted();
      return lastDiscovery || getLatestDiscovery();
    });

    ipcMain.handle('onboarding:set-language', (event, language) => {
      if (!isFromOnboarding(event)) return false;
      latestLanguage = typeof language === 'string' ? language : 'auto';
      onPreviewLanguage(latestLanguage);
      return true;
    });

    ipcMain.handle('onboarding:preview-presence', (event, presence) => {
      if (!isFromOnboarding(event)) return false;
      onPreviewPresence(presence || {});
      return true;
    });

    ipcMain.handle('onboarding:preview-appearance', (event, selection) => {
      if (!isFromOnboarding(event)) return null;
      const resolved = resolveOnboardingAppearancePatch(selection || {}, {
        platform,
        liquidGlassSupported: liquidGlassSupported(),
        systemDark: currentSystemDark()
      });
      currentAppearancePatch = resolved.patch;
      syncWindowMaterial();
      onPreviewAppearance(resolved.patch);
      return resolved;
    });

    ipcMain.handle('onboarding:complete', async (event, selection) => {
      if (!isFromOnboarding(event)) return false;
      completed = true;
      const target = win;
      try {
        await onComplete(selection || {}, {
          mode,
          platform,
          liquidGlassSupported: liquidGlassSupported(),
          systemDark: currentSystemDark()
        });
      } finally {
        if (target && !target.isDestroyed()) target.close();
      }
      return true;
    });

    ipcMain.handle('onboarding:skip', async (event, options) => {
      if (!isFromOnboarding(event)) return false;
      if (options?.language) latestLanguage = options.language;
      const target = win;
      if (!canceledOrClosed) {
        canceledOrClosed = true;
        await onCancel({ mode, language: latestLanguage });
      }
      if (target && !target.isDestroyed()) target.close();
      return true;
    });
  }

  function open(options = {}) {
    registerIpcHandlers();
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      return win;
    }

    mode = options.mode === 'replay' ? 'replay' : 'first-launch';
    completed = false;
    canceledOrClosed = false;
    latestLanguage = null;

    const initialSelection = deriveInitialOnboardingSelection(getSettings() || {}, {
      mode,
      platform,
      liquidGlassSupported: liquidGlassSupported(),
      systemDark: currentSystemDark()
    });
    currentAppearancePatch = resolveOnboardingAppearancePatch(initialSelection, {
      platform,
      liquidGlassSupported: liquidGlassSupported(),
      systemDark: currentSystemDark()
    }).patch;

    const windowOptions = {
      width: ONBOARDING_WIDTH,
      height: ONBOARDING_HEIGHT,
      frame: false,
      transparent: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      center: true,
      show: false,
      backgroundColor: '#00000000',
      ...appWindowIcon(),
      ...(platform === 'darwin' ? { vibrancy: 'hud', visualEffectState: 'active' } : {}),
      webPreferences: {
        preload: path.join(__dirname, 'onboardingPreload.js'),
        contextIsolation: true,
        nodeIntegration: false
      }
    };

    win = new BrowserWindow(windowOptions);
    const currentWin = win;
    applyWindowsChrome(currentWin, { round: true });
    suppressLinuxSystemContextMenu(currentWin);
    attachNativeMaterialVisibility(currentWin, () => materialOptionsFor(), platform);
    syncWindowMaterial();

    currentWin.webContents.setWindowOpenHandler(({ url }) => {
      if (isAllowedExternalUrl(url)) shell?.openExternal?.(url);
      return { action: 'deny' };
    });
    currentWin.webContents.on('will-navigate', (event, url) => {
      event.preventDefault();
      if (isAllowedExternalUrl(url)) shell?.openExternal?.(url);
    });

    let revealed = false;
    const reveal = () => {
      if (revealed || currentWin.isDestroyed()) return;
      revealed = true;
      if (platform === 'darwin' && typeof currentWin.setBackgroundColor === 'function') {
        currentWin.setBackgroundColor('#00000000');
      }
      currentWin.show();
      currentWin.focus();
      syncWindowMaterial();
    };
    const onReady = (event) => {
      if (event.sender === currentWin.webContents) reveal();
    };
    const fallbackTimer = setTimeout(reveal, 1500);
    const cleanupReady = () => {
      clearTimeout(fallbackTimer);
      ipcMain?.removeListener('onboarding:ready', onReady);
    };
    ipcMain?.on('onboarding:ready', onReady);
    currentWin.once('show', cleanupReady);

    currentWin.on('closed', () => {
      cleanupReady();
      if (win === currentWin) win = null;
      if (!completed && !canceledOrClosed) {
        canceledOrClosed = true;
        Promise.resolve(onCancel({ mode, language: latestLanguage })).catch((error) => {
          console.warn(`[onboarding] cancel rollback failed: ${error?.message || error}`);
        });
      }
    });

    // Kick off real background scan at t = 0ms.
    onEnsureScanStarted();

    currentWin.loadFile(path.join(__dirname, 'renderer', 'onboarding', 'index.html'))
      .catch((error) => {
        console.warn(`[onboarding] failed to load onboarding UI: ${error?.message || error}`);
        reveal();
      });

    return currentWin;
  }

  function pushScanProgress(discovery) {
    lastDiscovery = discovery || null;
    if (!win || win.isDestroyed() || !discovery) return;
    try {
      win.webContents.send('onboarding:scan-progress', discovery);
    } catch (_) {}
  }

  function notifySystemThemeChanged() {
    if (!win || win.isDestroyed()) return;
    syncWindowMaterial();
    try {
      win.webContents.send('onboarding:system-theme', { dark: currentSystemDark() });
    } catch (_) {}
  }

  function isOpen() {
    return Boolean(win && !win.isDestroyed());
  }

  function owns(candidate) {
    return Boolean(win && candidate && win === candidate);
  }

  function close() {
    if (win && !win.isDestroyed()) {
      completed = true;
      win.close();
    }
  }

  return {
    close,
    isOpen,
    notifySystemThemeChanged,
    open,
    owns,
    pushScanProgress,
    syncWindowMaterial
  };
}

module.exports = {
  ONBOARDING_CORNER_RADIUS,
  ONBOARDING_HEIGHT,
  ONBOARDING_WIDTH,
  createOnboardingController
};
