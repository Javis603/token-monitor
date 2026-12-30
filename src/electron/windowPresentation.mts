import type { BrowserWindow, Size } from 'electron';
import type { createDefaultSettings } from './settings/defaults.mts';
import * as bubble from './floatingBubble.mts';
import { skipTaskbarForSettings } from './trayModeSettings.mts';
import { describeWindowBehavior, floatingAlwaysOnTopLevel, normalizeWindowBehavior } from './windowBehavior.mts';
import linuxTaskbar from './linuxTaskbar.js';
import taskbar from './windowsTaskbarZOrder.js';

type Settings = Pick<ReturnType<typeof createDefaultSettings>,
  | 'windowBehavior' | 'dashboardWindowBehavior' | 'keepAboveTaskbar'
  | 'showTrayIcon' | 'trayMode' | 'hideAppIcon' | 'floatingBubbleEnabled'
>;

// Compare normalized preferences only for an existing window. Creation, reveal
// and bubble expansion always apply a complete profile to the live window.
export function planWindowTransition(previous: Settings, current: Settings, platform = process.platform) {
  const trayModeChanged = previous.trayMode !== current.trayMode;
  const trayIconChanged = previous.showTrayIcon !== current.showTrayIcon;
  return {
    main: previous.windowBehavior !== current.windowBehavior,
    dashboard: previous.dashboardWindowBehavior !== current.dashboardWindowBehavior,
    bubble: bubble.canUseFloatingBubble(previous) !== bubble.canUseFloatingBubble(current),
    taskbarEntry: skipTaskbarForSettings(previous) !== skipTaskbarForSettings(current),
    taskbarKeeper: taskbar.taskbarZOrderEnabled(previous, platform) !== taskbar.taskbarZOrderEnabled(current, platform),
    trayModeChanged,
    trayIconChanged,
    // A hidden widget can have an accessory policy solely because the tray
    // was its way back in. Recheck that policy when removing the tray too.
    activation: trayIconChanged || previous.hideAppIcon !== current.hideAppIcon
  };
}

type ProfileWindow = Pick<BrowserWindow, 'setAlwaysOnTop' | 'setMovable' | 'setResizable'>;
type NativeTaskbarWindow = Partial<Pick<BrowserWindow, 'isDestroyed' | 'isVisible' | 'getNativeWindowHandle' | 'on'>>;
type Widget = ProfileWindow & Pick<BrowserWindow, 'setIgnoreMouseEvents' | 'setFocusable' | 'setSkipTaskbar' | 'blur'> & NativeTaskbarWindow;
type Handle = Pick<BrowserWindow, 'setMinimumSize' | 'setMaximumSize' | 'setResizable' | 'setAlwaysOnTop' | 'setSkipTaskbar'> & NativeTaskbarWindow;

function applyProfile(win: ProfileWindow, mode: string, platform: NodeJS.Platform) {
  const behavior = describeWindowBehavior({ windowBehavior: mode });
  win.setAlwaysOnTop(behavior.alwaysOnTop, floatingAlwaysOnTopLevel(platform));
  win.setMovable?.(behavior.draggable);
  win.setResizable?.(behavior.resizable);
  return behavior;
}

export function applyWidgetProfile(win: Widget, settings: Settings, platform = process.platform) {
  const behavior = applyProfile(win, settings.windowBehavior, platform);
  const skipTaskbar = skipTaskbarForSettings(settings);
  win.setIgnoreMouseEvents?.(behavior.mousePassthrough);
  win.setFocusable?.(behavior.focusable);
  win.setSkipTaskbar?.(skipTaskbar);
  if (platform === 'linux') linuxTaskbar.applyLinuxSkipTaskbar(win, skipTaskbar, { platform });
  if (!behavior.focusable) win.blur?.();
}

export function applyDashboardProfile(win: ProfileWindow, mode: unknown, platform = process.platform) {
  applyProfile(win, normalizeWindowBehavior(mode, 'normal'), platform);
}

export function applyBubbleProfile(win: Handle, bounds: Partial<Size> | null, platform = process.platform) {
  const width = bounds?.width || bubble.FLOATING_BUBBLE_HANDLE_WIDTH;
  const height = bounds?.height || bubble.FLOATING_BUBBLE_HANDLE_HEIGHT;
  win.setMinimumSize?.(width, height);
  win.setMaximumSize?.(width, height);
  win.setResizable?.(false);
  win.setAlwaysOnTop(true, floatingAlwaysOnTopLevel(platform));
  win.setSkipTaskbar?.(true);
  if (platform === 'linux') linuxTaskbar.applyLinuxSkipTaskbar(win, true, { platform });
}
