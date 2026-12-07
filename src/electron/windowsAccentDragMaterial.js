// @ts-check
'use strict';

// Windows 10 1903+ recomposes ACCENT_ENABLE_ACRYLICBLURBEHIND for every frame
// of the legacy path. During a drag the backlog makes the visible material lag
// far behind the moving window. Drop the Accent policy while the window is
// actively moving or resizing, then restore Acrylic shortly after it goes idle.

const os = require('node:os');

const RESTORE_DELAY_MS = 180;
const WINDOWS_10_1903_BUILD = 18362;
const WINDOWS_11_BUILD = 22000;

function supportsAccentDragMaterial(release = os.release()) {
  const [major, minor, build] = release.split('.').map(Number);
  return major === 10 && minor === 0 && build >= WINDOWS_10_1903_BUILD && build < WINDOWS_11_BUILD;
}

/**
 * @param {import('electron').BaseWindow} win
 * @param {() => boolean} accentActive
 * @param {(suppressed: boolean) => boolean} setDragSuppressed
 * @param {{ platform?: NodeJS.Platform, release?: string, restoreDelayMs?: number }} [options]
 */
function attachWindowsAccentDragMaterial(win, accentActive, setDragSuppressed, {
  platform = process.platform,
  release = os.release(),
  restoreDelayMs = RESTORE_DELAY_MS
} = {}) {
  if (platform !== 'win32' || !supportsAccentDragMaterial(release)) return false;

  let suppressed = false;
  /** @type {NodeJS.Timeout | null} */
  let restoreTimer = null;
  const cancelRestore = () => {
    if (restoreTimer) clearTimeout(restoreTimer);
    restoreTimer = null;
  };
  const restore = () => {
    cancelRestore();
    if (!suppressed) return;
    suppressed = false;
    if (!win.isDestroyed()) setDragSuppressed(false);
  };
  const activity = () => {
    if (win.isDestroyed()) return;
    if (!suppressed) {
      if (!accentActive() || setDragSuppressed(true) !== true) return;
      suppressed = true;
    }
    cancelRestore();
    restoreTimer = setTimeout(() => {
      restoreTimer = null;
      suppressed = false;
      if (!win.isDestroyed()) setDragSuppressed(false);
    }, restoreDelayMs);
  };

  win.on('will-move', activity);
  win.on('move', activity);
  win.on('will-resize', activity);
  win.on('resize', activity);
  win.once('closed', restore);
  return true;
}

module.exports = {
  RESTORE_DELAY_MS,
  attachWindowsAccentDragMaterial,
  supportsAccentDragMaterial
};
