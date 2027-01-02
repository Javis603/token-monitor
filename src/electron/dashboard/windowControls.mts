import type { BrowserWindow, BrowserWindowConstructorOptions } from 'electron';

// The header's height at 100% zoom (`.dash-header` in dashboard.css): its
// 30px tab bar plus 9px of padding above and below.
const HEADER_HEIGHT = 48;
// AppKit's close button, which the system draws at one size whatever the page zoom.
const BUTTON_SIZE = 14;
const BUTTON_INSET = 16;

type ControlWindow = Pick<BrowserWindow, 'isDestroyed' | 'setWindowButtonPosition'>;

function buttonPosition(zoomFactor: number) {
  return { x: BUTTON_INSET, y: Math.round((Math.round(HEADER_HEIGHT * zoomFactor) - BUTTON_SIZE) / 2) };
}

/** macOS window buttons over the Dashboard header. Other platforms keep the header's own. */
export function dashboardWindowControlOptions(zoomFactor: number, platform = process.platform): BrowserWindowConstructorOptions {
  if (platform !== 'darwin') return { frame: false };
  return {
    titleBarStyle: 'hidden',
    // Publishes the space the buttons take as `titlebar-area-*`, and none in full screen.
    titleBarOverlay: true,
    trafficLightPosition: buttonPosition(zoomFactor)
  };
}

/** Keeps the buttons centred in the header, whose height follows the zoom. */
export function syncDashboardWindowControls(win: ControlWindow, zoomFactor: number, platform = process.platform) {
  if (platform === 'darwin' && !win.isDestroyed()) win.setWindowButtonPosition(buttonPosition(zoomFactor));
}
