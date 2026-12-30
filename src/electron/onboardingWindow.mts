import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import macBackdropMode from './macBackdropMode.js';
import glassRendering from './renderer/glassRendering.js';
import themePresets from './renderer/themePresets.js';
import {
  ONBOARDING_ACCENT_SWATCHES,
  availableMaterialChoices,
  deriveInitialOnboardingSelection,
  resolveOnboardingAppearancePatch
} from './onboardingState.mts';
import type {
  DiscoverySnapshot,
  OnboardingMode,
  OnboardingPresenceSelection,
  OnboardingSelection
} from './onboardingState.mts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { isLiquidGlassBackdrop, liquidGlassStyle, liquidGlassTint } = macBackdropMode;
const { renderedGlassOpacity } = glassRendering;
const { DEFAULT_THEME, isLightHex, themePalette, themePaletteKey } = themePresets;

export const ONBOARDING_WIDTH = 680;
export const ONBOARDING_HEIGHT = 520;
export const ONBOARDING_CORNER_RADIUS = 20;

interface WebContentsLike {
  send(channel: string, payload: unknown): void;
  isDestroyed(): boolean;
  on(event: string, listener: (...args: any[]) => void): void;
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' | 'allow' }): void;
}

interface BrowserWindowLike {
  webContents: WebContentsLike;
  isDestroyed(): boolean;
  isMinimized?(): boolean;
  restore?(): void;
  show(): void;
  focus(): void;
  close(): void;
  setBackgroundColor?(color: string): void;
  on(event: string, listener: (...args: any[]) => void): void;
  once(event: string, listener: (...args: any[]) => void): void;
  loadFile(filePath: string): Promise<unknown>;
}

interface BrowserWindowConstructorLike {
  new (options: Record<string, unknown>): BrowserWindowLike;
}

interface IpcMainEventLike {
  sender: unknown;
}

interface IpcMainLike {
  handle(channel: string, listener: (event: IpcMainEventLike, ...args: any[]) => unknown): void;
  on(channel: string, listener: (event: IpcMainEventLike, ...args: any[]) => void): void;
  removeListener(channel: string, listener: (event: IpcMainEventLike, ...args: any[]) => void): void;
}

interface NativeThemeLike {
  shouldUseDarkColors?: boolean;
  prefersReducedTransparency?: boolean;
  shouldUseHighContrastColors?: boolean;
}

interface ShellLike {
  openExternal?(url: string): unknown;
}

interface OnboardingEnvironmentSnapshot {
  hasHardwareNotch?: boolean;
  edgeDockSupported?: boolean;
  loginItemSupported?: boolean;
  loginItemOpenAtLogin?: boolean;
  wslInstalled?: boolean;
}

export interface OnboardingControllerDeps {
  BrowserWindow: BrowserWindowConstructorLike;
  ipcMain?: IpcMainLike;
  nativeTheme?: NativeThemeLike;
  shell?: ShellLike;
  platform?: string;
  osRelease?: string;
  appWindowIcon?: () => Record<string, unknown>;
  applyWindowsChrome?: (win: BrowserWindowLike, options: { round: boolean }) => void;
  suppressLinuxSystemContextMenu?: (win: BrowserWindowLike) => void;
  attachNativeMaterialVisibility?: (win: BrowserWindowLike, getOptions: () => Record<string, unknown>, platform: string) => void;
  syncNativeMaterialVisibility?: (win: BrowserWindowLike, options: Record<string, unknown>, platform: string) => void;
  getNativeMaterialState?: (win: BrowserWindowLike) => Record<string, unknown>;
  syncWindowsBackdrop?: (win: BrowserWindowLike, options: { enabled: boolean; mode: unknown }) => void;
  isAllowedExternalUrl?: (url: string) => boolean;
  getSettings?: () => Record<string, unknown>;
  getEnvironmentInfo?: () => OnboardingEnvironmentSnapshot;
  getLatestDiscovery?: () => DiscoverySnapshot | null;
  onEnsureScanStarted?: () => void;
  onPreviewLanguage?: (language: string) => void;
  onPreviewPresence?: (presence: OnboardingPresenceSelection) => void;
  onPreviewAppearance?: (patch: Record<string, unknown>) => void;
  onComplete?: (
    selection: OnboardingSelection,
    context: { mode: OnboardingMode; platform: string; liquidGlassSupported: boolean; systemDark: boolean }
  ) => unknown;
  onCancel?: (context: { mode: OnboardingMode; language: string | null; nativeClose?: boolean }) => unknown;
  onWindowClosed?: () => void;
}

export function createOnboardingController(deps: OnboardingControllerDeps) {
  const {
    BrowserWindow,
    ipcMain,
    nativeTheme,
    shell,
    platform = process.platform,
    osRelease = os.release(),
    appWindowIcon = () => ({}),
    applyWindowsChrome = () => {},
    suppressLinuxSystemContextMenu = () => {},
    attachNativeMaterialVisibility = () => {},
    syncNativeMaterialVisibility = () => {},
    getNativeMaterialState = () => ({ type: 'transparent', liquidGlassSupported: false }),
    syncWindowsBackdrop = () => {},
    isAllowedExternalUrl = () => false,
    getSettings = (): Record<string, unknown> => ({}),
    getEnvironmentInfo = (): OnboardingEnvironmentSnapshot => ({}),
    getLatestDiscovery = () => null,
    onEnsureScanStarted = () => {},
    onPreviewLanguage = () => {},
    onPreviewPresence = () => {},
    onPreviewAppearance = () => {},
    onComplete = () => {},
    onCancel = () => {},
    onWindowClosed = () => {}
  } = deps;

  let win: BrowserWindowLike | null = null;
  let mode: OnboardingMode = 'first-launch';
  let completed = false;
  let canceledOrClosed = false;
  let currentAppearancePatch: Record<string, unknown> | null = null;
  let latestLanguage: string | null = null;
  let lastDiscovery: DiscoverySnapshot | null = null;
  let handlersRegistered = false;

  function liquidGlassSupported(): boolean {
    return platform === 'darwin' && Number.parseInt(String(osRelease || ''), 10) >= 25;
  }

  function currentSystemDark(): boolean {
    try {
      return nativeTheme?.shouldUseDarkColors !== false;
    } catch {
      return true;
    }
  }

  function materialOptionsFor(patch: Record<string, unknown> | null = currentAppearancePatch): Record<string, unknown> {
    const base: Record<string, unknown> = { ...getSettings(), ...(patch || {}) };
    const colorScheme = currentSystemDark() ? 'dark' : 'light';
    const palette = themePalette(base, themePaletteKey(base, colorScheme)) as Record<string, string> | undefined;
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

  function syncWindowMaterial(): void {
    if (!win || win.isDestroyed()) return;
    const options = materialOptionsFor();
    syncNativeMaterialVisibility(win, options, platform);
    if (platform === 'win32') {
      const base: Record<string, unknown> = { ...getSettings(), ...(currentAppearancePatch || {}) };
      syncWindowsBackdrop(win, { enabled: options.enabled === true, mode: base.windowsBackdrop });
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
    const savedOpacityRaw = settings.glassOpacity == null ? NaN : Number(settings.glassOpacity);
    const replayGlassOpacity = Math.round(
      renderedGlassOpacity(
        {
          ...settings,
          glassOpacity: Number.isFinite(savedOpacityRaw) ? savedOpacityRaw : (platform === 'linux' ? 68 : 35)
        },
        { platform }
      ) * 100
    );
    const resolved = mode === 'replay'
      ? {
        patch: {},
        effectiveColors: (themePalette(settings, themePaletteKey(settings, systemDark ? 'dark' : 'light')) || DEFAULT_THEME) as Record<string, string>,
        resolvedDark: !isLightHex(((themePalette(settings, themePaletteKey(settings, systemDark ? 'dark' : 'light')) || DEFAULT_THEME) as Record<string, string>).bg),
        material: selection.material,
        appearance: selection.appearance,
        accentHex: ((themePalette(settings, themePaletteKey(settings, systemDark ? 'dark' : 'light')) || DEFAULT_THEME) as Record<string, string>).accent || DEFAULT_THEME.accent,
        glassOpacity: replayGlassOpacity
      }
      : resolveOnboardingAppearancePatch(selection, {
        platform,
        liquidGlassSupported: glassSupported,
        systemDark
      });
    currentAppearancePatch = mode === 'replay' ? null : resolved.patch;
    latestLanguage = selection.language;

    const discovery = lastDiscovery || getLatestDiscovery();
    const edgeDockAvailable = env.edgeDockSupported !== undefined
      ? env.edgeDockSupported === true
      : (platform === 'darwin' || platform === 'win32');
    return {
      mode,
      platform,
      osRelease,
      liquidGlassSupported: glassSupported,
      hasHardwareNotch: env.hasHardwareNotch === true,
      edgeDockSupported: edgeDockAvailable,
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

  function registerIpcHandlers(): void {
    if (handlersRegistered || !ipcMain) return;
    handlersRegistered = true;

    const isFromOnboarding = (event: IpcMainEventLike): boolean =>
      Boolean(win && !win.isDestroyed() && event.sender === win.webContents);

    ipcMain.handle('onboarding:get-state', (event) => {
      if (!isFromOnboarding(event)) return null;
      const state = buildInitialState();
      syncWindowMaterial();
      return state;
    });

    ipcMain.handle('onboarding:get-native-material', (event) => {
      if (!isFromOnboarding(event) || !win) return null;
      return getNativeMaterialState(win);
    });

    ipcMain.handle('onboarding:start-scan', (event) => {
      if (!isFromOnboarding(event)) return null;
      onEnsureScanStarted();
      return lastDiscovery || getLatestDiscovery();
    });

    ipcMain.handle('onboarding:set-language', (event, language: unknown) => {
      if (!isFromOnboarding(event)) return false;
      latestLanguage = typeof language === 'string' ? language : 'auto';
      onPreviewLanguage(latestLanguage);
      return true;
    });

    ipcMain.handle('onboarding:preview-presence', (event, presence: OnboardingPresenceSelection | undefined) => {
      if (!isFromOnboarding(event)) return false;
      onPreviewPresence(presence || {});
      return true;
    });

    ipcMain.handle('onboarding:preview-appearance', (event, selection: OnboardingSelection | undefined) => {
      if (!isFromOnboarding(event)) return null;
      const resolved = resolveOnboardingAppearancePatch(selection || {}, {
        mode,
        platform,
        liquidGlassSupported: liquidGlassSupported(),
        systemDark: currentSystemDark(),
        previousSettings: getSettings() || {}
      });
      currentAppearancePatch = resolved.patch;
      syncWindowMaterial();
      onPreviewAppearance(resolved.patch);
      return resolved;
    });

    ipcMain.handle('onboarding:complete', async (event, selection: OnboardingSelection | undefined) => {
      if (!isFromOnboarding(event)) return false;
      const target = win;
      await onComplete(selection || {}, {
        mode,
        platform,
        liquidGlassSupported: liquidGlassSupported(),
        systemDark: currentSystemDark()
      });
      completed = true;
      if (target && !target.isDestroyed()) target.close();
      return true;
    });

    ipcMain.handle('onboarding:skip', async (event, options: { language?: string } | undefined) => {
      if (!isFromOnboarding(event)) return false;
      if (options?.language) latestLanguage = options.language;
      const target = win;
      if (!canceledOrClosed) {
        canceledOrClosed = true;
        try {
          await onCancel({ mode, language: latestLanguage });
        } catch (error) {
          canceledOrClosed = false;
          throw error;
        }
      }
      if (target && !target.isDestroyed()) target.close();
      return true;
    });
  }

  function open(options: { mode?: OnboardingMode } = {}): BrowserWindowLike {
    registerIpcHandlers();
    if (win && !win.isDestroyed()) {
      if (win.isMinimized?.()) win.restore?.();
      win.show();
      win.focus();
      return win;
    }

    mode = options.mode === 'replay' ? 'replay' : 'first-launch';
    completed = false;
    canceledOrClosed = false;
    latestLanguage = null;
    lastDiscovery = null;

    const initialSelection = deriveInitialOnboardingSelection(getSettings() || {}, {
      mode,
      platform,
      liquidGlassSupported: liquidGlassSupported(),
      systemDark: currentSystemDark()
    });
    currentAppearancePatch = mode === 'replay'
      ? null
      : resolveOnboardingAppearancePatch(initialSelection, {
        platform,
        liquidGlassSupported: liquidGlassSupported(),
        systemDark: currentSystemDark()
      }).patch;

    const windowOptions: Record<string, unknown> = {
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
    currentWin.webContents.on('will-navigate', (event: { preventDefault(): void }, url: string) => {
      event.preventDefault();
      if (isAllowedExternalUrl(url)) shell?.openExternal?.(url);
    });

    let revealed = false;
    const reveal = () => {
      if (revealed || currentWin.isDestroyed()) return;
      revealed = true;
      if ((platform === 'darwin' || platform === 'linux') && typeof currentWin.setBackgroundColor === 'function') {
        currentWin.setBackgroundColor('#00000000');
      }
      currentWin.show();
      currentWin.focus();
      syncWindowMaterial();
    };
    const onReady = (event: IpcMainEventLike) => {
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
        Promise.resolve().then(() => onCancel({ mode, language: latestLanguage, nativeClose: true })).catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          console.warn(`[onboarding] cancel rollback failed: ${message}`);
        });
      }
      onWindowClosed();
    });

    // Kick off real background scan at t = 0ms.
    onEnsureScanStarted();

    currentWin.loadFile(path.join(__dirname, 'renderer', 'onboarding', 'index.html'))
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[onboarding] failed to load onboarding UI: ${message}`);
        if (!currentWin.isDestroyed()) currentWin.close();
      });

    return currentWin;
  }

  function pushScanProgress(discovery: DiscoverySnapshot | null): void {
    lastDiscovery = discovery || null;
    if (!win || win.isDestroyed() || !discovery) return;
    try {
      win.webContents.send('onboarding:scan-progress', discovery);
    } catch {
      // Ignore closed webContents race.
    }
  }

  function notifySystemThemeChanged(): void {
    if (!win || win.isDestroyed()) return;
    syncWindowMaterial();
    try {
      win.webContents.send('onboarding:system-theme', { dark: currentSystemDark() });
    } catch {
      // Ignore closed webContents race.
    }
  }

  function isOpen(): boolean {
    return Boolean(win && !win.isDestroyed());
  }

  function owns(candidate: unknown): boolean {
    return Boolean(win && candidate && win === candidate);
  }

  function close(): void {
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
