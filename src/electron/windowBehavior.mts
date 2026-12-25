const WINDOW_BEHAVIOR_PROFILES = {
  floating: {
    mode: 'floating',
    alwaysOnTop: true,
    draggable: true,
    resizable: true,
    focusable: true,
    mousePassthrough: false,
    showInactive: false,
    requiresTrayControl: false,
    cssClass: ''
  },
  normal: {
    mode: 'normal',
    alwaysOnTop: false,
    draggable: true,
    resizable: true,
    focusable: true,
    mousePassthrough: false,
    showInactive: false,
    requiresTrayControl: false,
    cssClass: ''
  },
  desktop: {
    mode: 'desktop',
    alwaysOnTop: false,
    draggable: false,
    resizable: false,
    focusable: true,
    mousePassthrough: false,
    showInactive: false,
    requiresTrayControl: false,
    cssClass: 'desktop-mode'
  }
} as const;

type WindowMode = keyof typeof WINDOW_BEHAVIOR_PROFILES;
type Selection = { windowBehavior?: unknown, alwaysOnTop?: unknown };

function isWindowMode(value: string): value is WindowMode {
  return Object.hasOwn(WINDOW_BEHAVIOR_PROFILES, value);
}

function hasOwn(object: object, key: string) {
  return Object.prototype.hasOwnProperty.call(object || {}, key);
}

export function normalizeWindowBehavior(value: unknown, fallback: unknown = 'floating'): WindowMode {
  const normalized = String(value || '').trim().toLowerCase();
  if (isWindowMode(normalized)) return normalized;
  const fallbackMode = String(fallback || '').trim().toLowerCase();
  return isWindowMode(fallbackMode) ? fallbackMode : 'floating';
}

function modeFromSettings(settings: Selection = {}, fallback: WindowMode = 'floating') {
  if (hasOwn(settings, 'windowBehavior')) {
    return normalizeWindowBehavior(settings.windowBehavior, fallback);
  }
  if (hasOwn(settings, 'alwaysOnTop')) {
    return settings.alwaysOnTop ? 'floating' : 'normal';
  }
  return normalizeWindowBehavior(fallback);
}

export function describeWindowBehavior(settings: Selection = {}) {
  return { ...WINDOW_BEHAVIOR_PROFILES[modeFromSettings(settings)] };
}

// The only two keys that select a mode. A caller which has already merged and
// normalized its patch must narrow it through this before handing it over, since
// normalizeWindowBehaviorSettings spreads whatever patch it is given over the
// settings and would otherwise reinstate the raw values it just normalized away.
export function windowBehaviorSelection(patch: Selection = {}) {
  const selection: Selection = {};
  if (hasOwn(patch, 'windowBehavior')) selection.windowBehavior = patch.windowBehavior;
  if (hasOwn(patch, 'alwaysOnTop')) selection.alwaysOnTop = patch.alwaysOnTop;
  return selection;
}

export function normalizeWindowBehaviorSettings<T extends Selection, P extends Selection>(settings: T, patch?: P) {
  const merged = { ...settings, ...patch };
  const previousMode = modeFromSettings(settings);
  let mode: WindowMode;
  if (patch && hasOwn(patch, 'windowBehavior')) {
    mode = normalizeWindowBehavior(patch.windowBehavior, previousMode);
  } else if (patch && hasOwn(patch, 'alwaysOnTop')) {
    mode = patch.alwaysOnTop ? 'floating' : 'normal';
  } else {
    mode = modeFromSettings(merged, previousMode);
  }
  const profile = WINDOW_BEHAVIOR_PROFILES[mode];
  return {
    ...merged,
    windowBehavior: profile.mode,
    alwaysOnTop: profile.alwaysOnTop
  };
}

// Z-order level for an always-on-top widget. On Windows Electron deliberately
// demotes the `floating` level (and torn-off-menu/modal-panel/main-menu/status)
// behind Shell_TrayWnd — SetAlwaysOnTop and every window activation re-run that
// SetWindowPos — so a `floating` widget overlapping the taskbar disappears
// behind it. Any level outside that set opts out; on win32 they are all
// equivalent, and `screen-saver` is the one the collapsed bubble already ships.
// macOS/Linux keep `floating`, where the level maps to a real NSWindow level.
// Do not "simplify" this back to a bare 'floating' — that is issue #533.
export function floatingAlwaysOnTopLevel(platform = process.platform) {
  return platform === 'win32' ? 'screen-saver' : 'floating';
}
