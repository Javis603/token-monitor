// @ts-check
'use strict';

/** @typedef {typeof import('../../shared/vendorPresentation')} VendorPresentation */

(function exposeTrayProviderIcons(root, factory) {
  const node = typeof module === 'object' && module.exports;
  const host = /** @type {typeof window & {TokenMonitorVendorPresentation: VendorPresentation}} */ (root);
  const api = factory(node ? require('../../shared/vendorPresentation') : host?.TokenMonitorVendorPresentation);
  if (node) module.exports = api;
  if (root) Object.assign(root, { TokenMonitorTrayProviderIcons: api });
})(typeof window !== 'undefined' ? window : null,
/** @param {VendorPresentation} vendorPresentation */
function createTrayProviderIconsApi(vendorPresentation) {
  // Tray-only picker variants: alternative artwork for a provider that already
  // has a mark, so they are not vendors of their own.
  /** @type {Record<string, string>} */
  const VARIANT_ICON_FILES = {
    'claude-brand': 'claude',
    chatgpt: 'codex'
  };

  /** @param {Iterable<string>} clientIds @param {{ template?: boolean }} [options] */
  function trayProviderIconSources(clientIds, options = {}) {
    /** @type {Record<string, string>} */
    const sources = {};
    for (const id of clientIds || []) {
      const file = VARIANT_ICON_FILES[id] || vendorPresentation.trayIconFile(id, options);
      sources[id] = `../../../assets/icons/${file}.svg`;
    }
    return sources;
  }

  // Whether every visible pixel of a rasterized mark is the same single ink.
  // Both halves are needed: achromatic alone would also accept a greyscale
  // artwork with real shading, and re-inking that would flatten it onto one
  // tone. Anti-aliasing is free to vary the alpha — drawing onto a transparent
  // canvas moves the coverage, not the colour channels — so soft edges still
  // read as flat. An image with nothing opaque has no ink to match: false, i.e.
  // leave it alone.
  /**
   * @param {ArrayLike<number> | null | undefined} pixels
   * @param {{alphaThreshold?: number, tolerance?: number}} options
   */
  function isFlatInkPixels(pixels, options = {}) {
    if (!pixels || typeof pixels.length !== 'number') return false;
    const { alphaThreshold: alpha, tolerance: delta } = options;
    const alphaThreshold = alpha !== undefined && Number.isFinite(alpha) ? alpha : 12;
    // Tolerance, not equality: rasterization leaves a channel off by a hair.
    const tolerance = delta !== undefined && Number.isFinite(delta) ? delta : 12;
    let level = -1;
    for (let offset = 0; offset + 3 < pixels.length; offset += 4) {
      if (pixels[offset + 3] <= alphaThreshold) continue;
      const r = pixels[offset];
      const g = pixels[offset + 1];
      const b = pixels[offset + 2];
      if (Math.max(r, g, b) - Math.min(r, g, b) > tolerance) return false;
      const pixelLevel = (r + g + b) / 3;
      if (level < 0) level = pixelLevel;
      else if (Math.abs(pixelLevel - level) > tolerance) return false;
    }
    return level >= 0;
  }

  function trayProviderBadgeLayout(size = 44) {
    const iconSize = Math.max(16, Math.round(Number(size) || 44));
    const badgeSize = Math.round(iconSize * 0.43);
    const borderWidth = Math.max(2, Math.round(iconSize * 0.045));
    const edgeInset = Math.ceil(borderWidth / 2);
    return {
      iconSize,
      badgeSize,
      x: iconSize - badgeSize - edgeInset,
      y: iconSize - badgeSize - edgeInset,
      radius: Math.round(badgeSize * 0.28),
      borderWidth
    };
  }

  /** @param {{width: number, height: number} | null} bounds */
  function trayProviderOpticalLayout(bounds, size = 44, opticalRatio = 0.78) {
    const boxSize = Math.max(1, Number(size) || 44);
    const width = Math.max(1, Number(bounds?.width) || 1);
    const height = Math.max(1, Number(bounds?.height) || 1);
    const ratio = Math.max(0.5, Math.min(1, Number(opticalRatio) || 0.78));
    const scale = (boxSize * ratio) / Math.max(width, height);
    const drawWidth = width * scale;
    const drawHeight = height * scale;
    return {
      x: (boxSize - drawWidth) / 2,
      y: (boxSize - drawHeight) / 2,
      width: drawWidth,
      height: drawHeight
    };
  }

  // How much of its box a provider mark fills. The inset is optical balance for
  // a mark sharing a canvas with bars or text — the macOS menubar case, where
  // the composed icon is one wide image and the glyph must not crowd its
  // neighbours.
  const TRAY_PROVIDER_OPTICAL_RATIO = 0.78;

  /** @param {string} providerId @param {{standalone?: boolean, platform?: string}} options */
  function trayProviderOpticalRatio(providerId, options = {}) {
    // A mark that IS the whole tray icon is a different problem. Windows hands
    // each notification-area icon one square cell of the small-icon metric and
    // spaces the cells itself, so anything short of filling that cell reads
    // smaller than every neighbouring app at every scale (#314): 0.78 leaves
    // 12px of mark in the 16px cell at 100% and 18px in the 24px cell at 150%.
    // macOS keeps the inset: its menubar has no cell to fill, and the icon sits
    // inline with text that the breathing room is measured against.
    if (options.standalone === true && options.platform === 'win32') return 1;
    // Claude Code's intentionally wide mark already uses the full horizontal
    // viewBox with balanced vertical breathing room. Cropping it into the
    // shared square optical box makes it noticeably smaller than its peers.
    return providerId === 'claude' ? 1 : TRAY_PROVIDER_OPTICAL_RATIO;
  }

  // The tray, bubble and notch pick from reported usage, limits, recent local
  // activity and explicit layout choices. A provider that first reports data
  // while the window is hibernated shows the app icon until the window wakes,
  // the same fallback a system theme change uses.
  /**
   * @typedef {{provider?: string}} Provider
   * @typedef {{clients?: object, clientCosts?: object}} Period
   * @typedef {{items?: {type?: string, source?: Provider, rows?: Provider[]}[]}} Layout
   * @typedef {{localRecentUsageActivity?: Provider, periods?: Record<string, Period | null>, limits?: {providers?: Provider[]}}} Stats
   * @param {{stats?: Stats | null, layouts?: (Layout | null | undefined)[]}} options
   */
  function trayProviderIconDemand({ stats, layouts = [] } = {}) {
    /** @type {Set<string>} */
    const ids = new Set();
    /** @param {string | undefined} value */
    const add = (value) => {
      const id = String(value || '').trim().toLowerCase();
      if (id && id !== 'auto' && id !== 'app') ids.add(id);
    };
    add(stats?.localRecentUsageActivity?.provider);
    for (const period of Object.values(stats?.periods || {})) {
      for (const id of Object.keys(period?.clients || {})) add(id);
      for (const id of Object.keys(period?.clientCosts || {})) add(id);
    }
    for (const provider of stats?.limits?.providers || []) add(provider?.provider);
    for (const layout of layouts) {
      for (const item of layout?.items || []) {
        add(item?.source?.provider);
        for (const row of item?.rows || []) add(row?.provider);
      }
    }
    return ids;
  }

  function createTrayProviderIconDeliveryGuard() {
    let latestDeliveryId = 0;
    return {
      begin() {
        latestDeliveryId += 1;
        return latestDeliveryId;
      },
      /** @param {number} deliveryId */
      isCurrent(deliveryId) {
        return deliveryId === latestDeliveryId;
      }
    };
  }

  return {
    TRAY_ICON_VARIANT_IDS: Object.keys(VARIANT_ICON_FILES),
    createTrayProviderIconDeliveryGuard,
    isFlatInkPixels,
    trayProviderIconDemand,
    trayProviderIconSources,
    trayProviderBadgeLayout,
    trayProviderOpticalLayout,
    trayProviderOpticalRatio
  };
});
