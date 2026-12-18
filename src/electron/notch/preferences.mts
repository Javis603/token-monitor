// Shared by settings, window interaction and the collapsed Notch projection.
export const NOTCH_HOVER_DELAYS = [0, 100, 200, 300, 400, 500, 600];
export const NOTCH_SUMMARY_MODES = Object.freeze(['auto', 'sessions', 'tray', 'custom']);

export function normalizeNotchHoverAction(value: unknown) {
  return value === 'open' ? 'open' : 'peek';
}

export function normalizeNotchHoverDelay(value: unknown) {
  const number = Math.round(Number(value) / 100) * 100;
  return NOTCH_HOVER_DELAYS.includes(number) ? number : 0;
}

export function normalizeNotchStyle(value: unknown) {
  return value === 'black' || value === 'vibrancy' || value === 'liquid-glass' || value === 'liquid-glass-clear'
    ? value : 'inherit';
}

export function normalizeNotchShape(value: unknown) {
  return value === 'notch' || value === 'pill' ? value : 'auto';
}

// System readings the collapsed summary can append, in display order.
export const NOTCH_SYSTEM_SUMMARY_METRICS = Object.freeze(['cpu', 'ram', 'gpu']);

export function normalizeNotchSystemSummary(value: unknown) {
  const picked = new Set((Array.isArray(value) ? value : String(value ?? '').split(',')).map(item => String(item).trim()));
  return NOTCH_SYSTEM_SUMMARY_METRICS.filter(metric => picked.has(metric)).join(',');
}

// Auto adapts to activity, sessions stays quiet between sessions, tray mirrors
// the menu bar and custom uses the Notch's own layout.
export function notchSummaryMode(settings: { notchSummaryMode?: unknown } = {}) {
  const value = settings.notchSummaryMode;
  return typeof value === 'string' && NOTCH_SUMMARY_MODES.includes(value) ? value : 'sessions';
}
