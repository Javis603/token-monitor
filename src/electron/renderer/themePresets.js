'use strict';

// Appearance theme data: interface palette presets and vendor-colour helpers.
// Pure data + functions so it can be unit-tested under node:test and shared by
// the widget and dashboard renderers. No DOM / Node built-ins here.
(function exposeThemePresets(root, factory) {
  const node = typeof module === 'object' && module.exports;
  const api = factory(node ? require('../../shared/vendorPresentation') : root?.TokenMonitorVendorPresentation);
  if (node) module.exports = api;
  if (root) root.TokenMonitorThemePresets = api;
})(typeof window !== 'undefined' ? window : null, function createThemePresetsApi(vendorPresentation) {
  // The customisable interface colours, in display order. Each maps to a CSS
  // custom property on :root (see styles.css). `bg` drives the glass tint
  // (--glass-rgb, an "r, g, b" triplet); `text` also drives --number (the big
  // TOTAL figure) so it reads as plain text. Semantic status colours
  // (--success/--blue/--orange/--purple/--yellow/--red) stay independent from
  // both the interaction accent and the custom chart colour.
  const INTERFACE_COLOR_KEYS = ['accent', 'chart', 'bg', 'text', 'muted'];
  const LEGACY_THEME_CODE_KEYS = ['accent', 'bg', 'text', 'muted'];
  const THEME_CODE_KEYS = [...LEGACY_THEME_CODE_KEYS, 'chart'];
  const THEME_CODE_VERSION = 'TM2';

  const THEME_VAR_MAP = {
    accent: '--accent',
    chart: '--chart-color',
    bg: '--glass-rgb',
    text: '--text',
    muted: '--muted'
  };

  // Built-in defaults — must mirror the :root values in styles.css.
  // bg #303438 == rgb(48, 52, 56) (the --glass-rgb default).
  const DEFAULT_THEME = {
    accent: '#b7ead4',
    chart: '#73bdf5',
    bg: '#303438',
    text: '#eef5fb',
    muted: '#a3adbb'
  };

  // Light and Dark use monochrome accents and the default chart blue. Backgrounds and cards
  // are hue-free: Liquid Glass amplifies any tint hue, so a warm off-white
  // turned beige. Their surfaces (RGB triplets) apply while the preset
  // background is kept; any other background uses the generic light/dark
  // surfaces in themeCssVarEntries(). Dark cards sit lighter than the
  // background, so elevation reads as lightness.
  const THEME_PRESETS = [
    {
      id: 'light',
      swatch: '#ffffff',
      colors: { accent: '#1f1e1c', chart: DEFAULT_THEME.chart, bg: '#ffffff', text: '#1f1e1c', muted: '#54524e' },
      surfaces: { overlay: '31, 30, 28', line: '31, 30, 28', panel: '255, 255, 255', sunken: '191, 191, 191' }
    },
    {
      id: 'dark',
      swatch: '#121212',
      colors: { accent: '#ecebe8', chart: DEFAULT_THEME.chart, bg: '#121212', text: '#ecebe8', muted: '#a3a19f' },
      surfaces: { overlay: '236, 235, 232', line: '236, 235, 232', panel: '30, 30, 30', sunken: '6, 6, 6' }
    },
    { id: 'default', colors: { ...DEFAULT_THEME } }
  ];

  // The built-in theme a manual palette started from; per-color resets restore
  // its values. Stored palettes predating it are relative to Classic.
  function normalizeThemeBase(value) {
    return THEME_PRESETS.some(preset => preset.id === value) ? value : 'default';
  }

  function defaultFollowSystemAppearance(saved) {
    return !saved?.pluginAuthorSkin && Object.keys(normalizeOverrides(saved?.themeColors, INTERFACE_COLOR_KEYS)).length === 0;
  }

  function themePaletteKey(settings, systemScheme) {
    if (!systemScheme || settings?.macGlassFollowSystem === false) return 'themeColors';
    return systemScheme === 'dark' ? 'macGlassDarkColors' : 'macGlassLightColors';
  }

  function themePalette(settings, key) {
    if (key === 'themeColors') return settings?.themeColors;
    const id = key === 'macGlassDarkColors' ? 'dark' : 'light';
    const base = THEME_PRESETS.find(preset => preset.id === id).colors;
    return { ...base, ...normalizeOverrides(settings?.[key], INTERFACE_COLOR_KEYS) };
  }

  // Surface RGBs used when the background is light, so overlays/borders read as
  // subtle dark-on-light, the settings/tooltip card becomes a white card, and
  // sunken inputs/tracks become light grey — instead of staying dark.
  const LIGHT_OVERLAY_RGB = '15, 18, 24';
  const LIGHT_LINE_RGB = '24, 28, 36';
  const LIGHT_PANEL_RGB = '255, 255, 255';
  const LIGHT_SUNKEN_RGB = '188, 196, 206';
  const LIGHT_SUCCESS = '#18794e';
  const LIGHT_SUCCESS_RGB = '24, 121, 78';

  // Vendors shown in the vendor-colour list and their labels, from the vendor
  // presentation table (tracked clients first). Vendors not listed here but
  // present in clientColors are appended after these, then the synthetic
  // "default" fallback is shown last.
  const { VENDOR_IDS: VENDOR_ORDER, VENDOR_LABELS } = vendorPresentation;

  const HEX_RE = /^#[0-9a-fA-F]{6}$/;

  function isValidHex(value) {
    return typeof value === 'string' && HEX_RE.test(value.trim());
  }

  function normalizeHex(value) {
    return isValidHex(value) ? value.trim().toLowerCase() : null;
  }

  // Keep only valid hex entries from a stored overrides object, restricted to a
  // set of allowed keys. Returns a fresh object — safe to store as-is.
  function normalizeOverrides(overrides, allowedKeys) {
    const allowed = allowedKeys ? new Set(allowedKeys) : null;
    const out = {};
    if (!overrides || typeof overrides !== 'object') return out;
    for (const [key, value] of Object.entries(overrides)) {
      if (allowed && !allowed.has(key)) continue;
      const hex = normalizeHex(value);
      if (hex) out[key] = hex;
    }
    return out;
  }

  // Resolve the full interface palette: defaults with valid overrides applied.
  function mergeThemeColors(overrides) {
    const clean = normalizeOverrides(overrides, INTERFACE_COLOR_KEYS);
    return { ...DEFAULT_THEME, ...clean };
  }

  // TM1 keeps its original four-field order. Only a custom chart colour needs
  // TM2, whose fifth field carries it; untouched themes remain shareable with
  // older app versions. Importing TM1 restores the default chart palette.
  function encodeThemeCode(overrides) {
    const colors = mergeThemeColors(overrides);
    const customChart = colors.chart !== DEFAULT_THEME.chart;
    const keys = customChart ? THEME_CODE_KEYS : LEGACY_THEME_CODE_KEYS;
    const fields = keys.map((key) => colors[key].slice(1).toUpperCase());
    return `${customChart ? THEME_CODE_VERSION : 'TM1'}-${fields.join('-')}`;
  }

  function decodeThemeCode(value) {
    const code = typeof value === 'string' ? value.trim() : '';
    const version = /^TM(\d+)(?:-|$)/i.exec(code);
    if (version && !['1', '2'].includes(version[1])) return { ok: false, reason: 'unsupportedVersion' };

    const fields = code.split('-');
    const keys = version?.[1] === '2' ? THEME_CODE_KEYS : LEGACY_THEME_CODE_KEYS;
    if (!version || fields.length !== keys.length + 1 || fields.slice(1).some((field) => !/^[0-9a-f]{6}$/i.test(field))) {
      return { ok: false, reason: 'invalid' };
    }

    const colors = Object.fromEntries(
      keys.map((key, index) => [key, `#${fields[index + 1].toLowerCase()}`])
    );
    return { ok: true, colors, code: encodeThemeCode(colors) };
  }

  function rgbChannels(hex) {
    const v = String(hex).replace('#', '');
    return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
  }

  function hexToRgbTriplet(hex) {
    return rgbChannels(hex).join(', ');
  }

  // Perceived brightness (0–1). Used to decide whether a background needs the
  // light-mode overlay flip — true for white/pale backgrounds.
  function isLightHex(hex) {
    if (!isValidHex(hex)) return false;
    const [r, g, b] = rgbChannels(hex);
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.6;
  }

  // The list of CSS custom properties to set for a given override set. A null
  // value means "remove the property" so it falls back to the stylesheet
  // default. Handles the two special cases: `bg` becomes an --glass-rgb triplet,
  // and `text` is mirrored onto --number (the big TOTAL figure). Both renderers
  // consume this so the mapping lives in exactly one place.
  function themeCssVarEntries(overrides) {
    const clean = normalizeOverrides(overrides, INTERFACE_COLOR_KEYS);
    const entries = [];
    for (const key of INTERFACE_COLOR_KEYS) {
      const value = clean[key] || null;
      if (key === 'chart') {
        // Clearing/default blue retains the exact shipped ramp and bar colour.
        const custom = value && value !== DEFAULT_THEME.chart ? value : null;
        entries.push({ name: '--chart-color', value: custom });
        entries.push({ name: '--chart-rgb', value: custom ? hexToRgbTriplet(custom) : null });
        entries.push({ name: '--chart-bar', value: custom });
        const rgb = custom ? rgbChannels(custom) : null;
        for (let level = 1; level <= 4; level += 1) {
          const tint = (level - 1) * 0.18;
          const value = rgb ? rgb.map((channel) => Math.round(channel + (255 - channel) * tint)).join(', ') : null;
          entries.push({ name: `--chart-heat-${level}-rgb`, value });
          // The spotlight uses stronger opacity, but must keep the same hue.
          // Clear separately so its original blue ramp survives reset.
          entries.push({ name: `--chart-heat-bright-${level}-rgb`, value });
        }
        continue;
      }
      if (key === 'bg') {
        entries.push({ name: '--glass-rgb', value: value ? hexToRgbTriplet(value) : null });
        continue;
      }
      entries.push({ name: THEME_VAR_MAP[key], value });
      if (key === 'text') entries.push({ name: '--number', value });
      // Accent also drives --accent-rgb so the tinted borders / glows / active
      // states flip with it, not just the accent text colour.
      if (key === 'accent') entries.push({ name: '--accent-rgb', value: value ? hexToRgbTriplet(value) : null });
    }
    // Flip the overlay/border system + native control scheme when the resolved
    // background is light, so a white theme (or any light custom bg) doesn't
    // render with invisible borders and washed-out panels. Null falls back to
    // the dark :root defaults.
    const light = isLightHex(clean.bg);
    const surfaces = THEME_PRESETS.find(preset => preset.surfaces && preset.colors.bg === clean.bg)?.surfaces;
    entries.push({ name: '--overlay-rgb', value: surfaces?.overlay || (light ? LIGHT_OVERLAY_RGB : null) });
    entries.push({ name: '--line-rgb', value: surfaces?.line || (light ? LIGHT_LINE_RGB : null) });
    entries.push({ name: '--panel-rgb', value: surfaces?.panel || (light ? LIGHT_PANEL_RGB : null) });
    entries.push({ name: '--sunken-rgb', value: surfaces?.sunken || (light ? LIGHT_SUNKEN_RGB : null) });
    // Semantic success stays green regardless of the custom accent. Use a
    // darker green on pale themes so status text and borders keep their
    // contrast instead of inheriting the user's interaction colour.
    entries.push({ name: '--success', value: light ? LIGHT_SUCCESS : null });
    entries.push({ name: '--success-rgb', value: light ? LIGHT_SUCCESS_RGB : null });
    entries.push({ name: 'color-scheme', value: light ? 'light' : null });
    return entries;
  }

  // Resolve the effective vendor colours: brand defaults with valid overrides
  // applied. `brand` is the canonical clientColors map (incl. "default").
  function mergeVendorColors(brand, overrides) {
    const clean = normalizeOverrides(overrides, Object.keys(brand || {}));
    return { ...(brand || {}), ...clean };
  }

  function relativeLuminance(rgb) {
    const [r, g, b] = rgb.map(channel => {
      const c = channel / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  // Target 3:1 for default chart marks against the surface tint (WCAG 1.4.11).
  // Keep named vendors and unknown models on the same contrast rule.
  function vendorPalette(brand, overrides, theme) {
    const { bg, text } = mergeThemeColors(theme);
    const surface = relativeLuminance(rgbChannels(bg));
    const readable = rgb => {
      const lum = relativeLuminance(rgb);
      return (Math.max(lum, surface) + 0.05) / (Math.min(lum, surface) + 0.05) >= 3;
    };
    const target = surface > 0.179 ? 0 : 255;
    const ink = readable(rgbChannels(text)) ? text : (target === 0 ? '#000000' : '#ffffff');
    function resolveFallback(color) {
      const rgb = rgbChannels(color);
      if (readable(rgb)) return color;
      if (rgb[0] === rgb[1] && rgb[1] === rgb[2]) return ink;
      // Preserve the hue of coloured marks. Test the rounded result at each
      // 5% step toward black or white so close colours stay distinct.
      for (let step = 1; step < 20; step++) {
        const mixed = rgb.map(c => Math.round(c + (target - c) * step / 20));
        if (readable(mixed)) return '#' + mixed.map(c => c.toString(16).padStart(2, '0')).join('');
      }
      return ink;
    }

    // Only defaults adapt. An explicit choice can equal the original brand
    // hex, so resolve by vendor id before passing colours to the renderers.
    const defaults = { ...brand };
    for (const id of Object.keys(defaults)) defaults[id] = resolveFallback(defaults[id]);
    return { colors: mergeVendorColors(defaults, overrides), resolveFallback };
  }

  // Ordered list of vendor ids to render in the picker, given the live brand
  // map. Known order first, then any extra brand keys, then "default" last.
  function orderedVendorIds(brand) {
    const keys = Object.keys(brand || {}).filter((k) => k !== 'default');
    const seen = new Set();
    const ordered = [];
    for (const id of VENDOR_ORDER) {
      if (keys.includes(id)) { ordered.push(id); seen.add(id); }
    }
    for (const id of keys) {
      if (!seen.has(id)) ordered.push(id);
    }
    if (Object.prototype.hasOwnProperty.call(brand || {}, 'default')) ordered.push('default');
    return ordered;
  }

  function vendorLabel(id) {
    return VENDOR_LABELS[id] || (id ? id.charAt(0).toUpperCase() + id.slice(1) : id);
  }

  return {
    INTERFACE_COLOR_KEYS,
    THEME_CODE_VERSION,
    THEME_VAR_MAP,
    DEFAULT_THEME,
    THEME_PRESETS,
    defaultFollowSystemAppearance,
    normalizeThemeBase,
    themePaletteKey,
    themePalette,
    VENDOR_ORDER,
    VENDOR_LABELS,
    isValidHex,
    normalizeHex,
    normalizeOverrides,
    mergeThemeColors,
    encodeThemeCode,
    decodeThemeCode,
    hexToRgbTriplet,
    isLightHex,
    themeCssVarEntries,
    mergeVendorColors,
    vendorPalette,
    orderedVendorIds,
    vendorLabel
  };
});
