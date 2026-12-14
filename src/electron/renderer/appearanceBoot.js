// @ts-check
'use strict';

(() => {
  /** @type {typeof import('./themePresets')} */
  const themes = (/** @type {any} */ (window)).TokenMonitorThemePresets;
  const darkOnly = document.querySelector('meta[name="color-scheme"][content="dark"]') !== null;
  const scheme = darkOnly || window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  const colors = themes.themePalette({}, themes.themePaletteKey({}, scheme));
  const root = document.documentElement.style;
  // The renderer replaces or clears these same variables when settings arrive.
  for (const { name, value } of themes.themeCssVarEntries(colors)) {
    if (value !== null) root.setProperty(name, value);
  }
})();
