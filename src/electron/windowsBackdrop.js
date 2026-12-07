'use strict';

// Electron's documented Windows materials use DWMWA_SYSTEMBACKDROP_TYPE. The
// alternate Accent mode uses the undocumented
// SetWindowCompositionAttribute(WCA_ACCENT_POLICY) API. Keep every call lazy
// and best-effort so an unsupported Windows build can fall back to Acrylic.

const { normalizeWindowsBackdropMode, supportsWindowsMica } = require('./windowsBackdropMode');
const os = require('node:os');

const DEFAULT_ACCENT_ARGB = 0x3a232323;

const WCA_ACCENT_POLICY = 19;
const ACCENT_DISABLED = 0;
const ACCENT_ENABLE_ACRYLICBLURBEHIND = 4;

let accentApi = null;
const windowStates = new WeakMap();

function hwndOf(win) {
  const buffer = win.getNativeWindowHandle();
  return buffer.length >= 8 ? buffer.readBigUInt64LE() : BigInt(buffer.readUInt32LE());
}

function createAccentApi(koffi) {
  const user32 = koffi.load('user32.dll');
  const ACCENT_POLICY = koffi.struct('TOKEN_MONITOR_ACCENT_POLICY', {
    AccentState: 'int32_t',
    AccentFlags: 'int32_t',
    GradientColor: 'uint32_t',
    AnimationId: 'int32_t'
  });
  koffi.struct('TOKEN_MONITOR_WINDOWCOMPOSITIONATTRIBDATA', {
    Attrib: 'uint32_t',
    pvData: 'void *',
    cbData: 'size_t'
  });
  const SetWindowCompositionAttribute = user32.func(
    'bool SetWindowCompositionAttribute(uintptr_t hwnd, const TOKEN_MONITOR_WINDOWCOMPOSITIONATTRIBDATA *data)'
  );
  function setState(hwnd, accentState, argb = 0) {
    const accent = {
      AccentState: accentState,
      AccentFlags: 0,
      GradientColor: argb >>> 0,
      AnimationId: 0
    };
    const data = {
      Attrib: WCA_ACCENT_POLICY,
      pvData: koffi.as(accent, 'TOKEN_MONITOR_ACCENT_POLICY *'),
      cbData: koffi.sizeof(ACCENT_POLICY)
    };
    return Boolean(SetWindowCompositionAttribute(hwnd, data));
  }

  return {
    setState,
    apply: (hwnd, argb) => setState(hwnd, ACCENT_ENABLE_ACRYLICBLURBEHIND, argb),
    clear: hwnd => setState(hwnd, 0)
  };
}

function loadAccentApi() {
  if (accentApi !== null) return accentApi;
  try {
    accentApi = createAccentApi(require('koffi'));
  } catch (_) {
    accentApi = false;
  }
  return accentApi;
}

function applyWindowsAccentBlur(win, options = {}) {
  if ((options.platform || process.platform) !== 'win32') return false;
  if (!win || win.isDestroyed?.()) return false;
  const api = options.api || loadAccentApi();
  if (!api) return false;
  try {
    return api.apply(hwndOf(win), options.argb ?? DEFAULT_ACCENT_ARGB) === true;
  } catch (_) {
    return false;
  }
}

function syncWindowsBackdrop(win, { enabled = true, mode = 'acrylic' } = {}, options = {}) {
  if ((options.platform || process.platform) !== 'win32' || !win || win.isDestroyed?.()) return;
  let wanted = !enabled ? 'transparent' : normalizeWindowsBackdropMode(mode);
  // Preserve the saved preference, but use the existing Acrylic path on builds
  // where Electron cannot apply Mica (Windows 11 22H2 starts at build 22621).
  if ((wanted === 'mica' || wanted === 'mica-alt')
      && !supportsWindowsMica(options.release || os.release())) wanted = 'acrylic';
  const previous = windowStates.get(win);
  if (previous?.mode === wanted && !previous.accentCleanupPending) return previous;
  const api = options.api || (wanted === 'accent' || previous?.mode === 'accent' || previous?.accentCleanupPending ? loadAccentApi() : null);
  const clearAccent = () => {
    if (!api) return true; // No native Accent API could have applied a policy.
    try { return api.clear(hwndOf(win)) === true; } catch (_) { return false; }
  };
  if ((previous?.mode === 'accent' || previous?.accentCleanupPending) && !clearAccent()) {
    console.warn('[window] Accent cleanup failed; retaining the current material until the next sync');
    const state = { ...previous, accentCleanupPending: true };
    windowStates.set(win, state);
    return state;
  }
  let fallback = false;
  let accentCleanupPending = false;
  if (wanted === 'accent') {
    win.setBackgroundMaterial('none');
    // Electron resets the page background to white when removing a material.
    win.setBackgroundColor('#00000000');
    if (!applyWindowsAccentBlur(win, { ...options, api })) {
      accentCleanupPending = !clearAccent(); // A failed apply can already have set the Accent policy.
      win.setBackgroundMaterial('acrylic');
      console.warn('[window] AccentBlurBehind unavailable; falling back to Acrylic');
      fallback = true;
    }
  } else if (wanted !== 'transparent') {
    // Electron calls the Windows Mica Alt backdrop "tabbed".
    win.setBackgroundMaterial(wanted === 'mica-alt' ? 'tabbed' : wanted);
  } else {
    win.setBackgroundMaterial('none');
    // Removing a material resets Electron's background. The host is created
    // transparent, so restoring alpha reveals the desktop on the same HWND.
    win.setBackgroundColor('#00000000');
  }
  const state = { mode: wanted, fallback, accentCleanupPending };
  windowStates.set(win, state);
  return state;
}

// A BaseWindow host draws its system material as an opaque grey fill after being shown
// (or after its predecessor is destroyed) until the material is applied again.
function refreshWindowsBackdrop(win, options = {}) {
  if ((options.platform || process.platform) !== 'win32' || !win || win.isDestroyed?.()) return false;
  const state = windowStates.get(win);
  const material = state?.fallback === true ? 'acrylic'
    : state?.mode === 'mica-alt' ? 'tabbed' : state?.mode;
  if (!['acrylic', 'mica', 'tabbed'].includes(material)) return false;
  win.setBackgroundMaterial('none');
  win.setBackgroundColor('#00000000');
  win.setBackgroundMaterial(material);
  return true;
}

function setWindowsAccentDragSuppressed(win, suppressed, options = {}) {
  if ((options.platform || process.platform) !== 'win32' || !win || win.isDestroyed?.()) return false;
  const state = windowStates.get(win);
  if (state?.mode !== 'accent' || state.fallback) return false;
  const nextSuppressed = suppressed === true;
  if ((state.dragSuppressed === true) === nextSuppressed) return true;
  const api = options.api || loadAccentApi();
  if (!api?.setState) return false;
  try {
    const accentState = nextSuppressed ? ACCENT_DISABLED : ACCENT_ENABLE_ACRYLICBLURBEHIND;
    const argb = nextSuppressed ? 0 : options.argb ?? DEFAULT_ACCENT_ARGB;
    if (api.setState(hwndOf(win), accentState, argb) !== true) return false;
    windowStates.set(win, { ...state, dragSuppressed: nextSuppressed });
    return true;
  } catch (_) {
    return false;
  }
}

function windowsAccentActive(win) {
  const state = windowStates.get(win);
  return state?.mode === 'accent' && !state.fallback;
}

function windowsBackdropFallback(win) {
  return windowStates.get(win)?.fallback === true;
}

module.exports = {
  DEFAULT_ACCENT_ARGB,
  applyWindowsAccentBlur,
  createAccentApi,
  refreshWindowsBackdrop,
  setWindowsAccentDragSuppressed,
  syncWindowsBackdrop,
  windowsAccentActive,
  windowsBackdropFallback
};
