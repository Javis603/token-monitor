// @ts-check
'use strict';

// Shared primitives for the Recap stage: finishes, chapter colour, easing,
// locale-aware labels, brand marks and canvas text helpers. No drawing of
// whole scenes lives here; see scenes.js.
(function exposeRecapKit(root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  /** @type {any} */
  const win = root;
  const api = factory();
  if (isNode) module.exports = api;
  if (win) win.TokenMonitorRecapKit = api;
})(typeof window !== 'undefined' ? window : null, function createRecapKitApi() {
  /** @typedef {[number, number, number]} Rgb */

  const FINISHES = {
    obsidian: { id: 'obsidian', light: false, bg: /** @type {Rgb} */ ([7, 8, 11]), fg: /** @type {Rgb} */ ([245, 247, 250]) },
    paper: { id: 'paper', light: true, bg: /** @type {Rgb} */ ([243, 240, 233]), fg: /** @type {Rgb} */ ([23, 21, 18]) }
  };

  // One hue per chapter, [dark finish, paper finish], spaced so neighbouring
  // chapters never share a colour. The tools chapter and the finale take the
  // top tool's brand colour instead (see chapterAccent).
  /** @type {Record<string, [string, string]>} */
  const CHAPTER_ACCENTS = {
    prologue: ['#5b9dff', '#2563d9'],
    agentTime: ['#ff8a57', '#d2581f'],
    conversation: ['#a990ff', '#6a4cd4'],
    sessions: ['#45d0e8', '#0b8aa3'],
    rhythm: ['#4fd88a', '#1b9150'],
    models: ['#ff7fb0', '#c93a76'],
    clock: ['#8a94ff', '#4a55d6'],
    bossFight: ['#ff6250', '#cf3a29'],
    engineRoom: ['#bfe05a', '#5f8408'],
    territory: ['#f3c352', '#a87406']
  };
  /** @type {Record<string, [string, string]>} */
  const CHRONOTYPE_ACCENTS = {
    nightOwl: ['#8a94ff', '#4a55d6'],
    earlyBird: ['#ffc457', '#b97c08'],
    afternoon: ['#ff9a57', '#cc6418'],
    evening: ['#c08cff', '#7b44d0']
  };

  const STORY_CHAPTER_MS = 7200;
  const SEEN_STORAGE_PREFIX = 'tm.recapSeen:';
  const CHAPTER_TITLES = {
    prologue: 'dashboard.recap.chap.prologue',
    agentTime: 'dashboard.recap.chap.agentTime',
    conversation: 'dashboard.recap.chap.conversation',
    sessions: 'dashboard.recap.chap.sessions',
    rhythm: 'dashboard.recap.chap.rhythm',
    journey: 'dashboard.recap.chap.journey',
    models: 'dashboard.recap.chap.models',
    clock: 'dashboard.recap.chap.clock',
    bossFight: 'dashboard.recap.chap.bossFight',
    engineRoom: 'dashboard.recap.chap.engineRoom',
    territory: 'dashboard.recap.chap.territory',
    finale: 'dashboard.recap.chap.finale'
  };
  const MONTH_EN = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  const FALLBACK_SANS = '-apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif';
  const FALLBACK_MONO = 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace';

  /** @param {number} v @param {number} lo @param {number} hi */
  function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
  }

  /** @param {number} a @param {number} b @param {number} t */
  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  /** Progress of `t` through the window [a, b], clamped to 0..1. @param {number} t @param {number} a @param {number} b */
  function seg(t, a, b) {
    return b <= a ? (t >= b ? 1 : 0) : clamp((t - a) / (b - a), 0, 1);
  }

  /** @param {number} t */
  function easeOutCubic(t) {
    return 1 - Math.pow(1 - clamp(t, 0, 1), 3);
  }

  /** @param {number} t */
  function easeOutQuint(t) {
    return 1 - Math.pow(1 - clamp(t, 0, 1), 5);
  }

  /** @param {number} t */
  function easeInOutCubic(t) {
    const x = clamp(t, 0, 1);
    return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
  }

  // When each chapter's headline figure counts up: [start ms, end ms, ease in
  // and out]. The figure and its graphic read the same window so they move
  // together.
  /** @type {Record<string, [number, number, boolean]>} */
  const HERO_WINDOWS = {
    prologue: [350, 2900, true],
    agentTime: [300, 1900, false],
    conversation: [300, 1900, false],
    sessions: [300, 1700, false],
    rhythm: [650, 2500, true],
    journey: [300, 1500, false],
    models: [300, 1500, false],
    bossFight: [1100, 2300, false],
    engineRoom: [300, 1700, false],
    territory: [300, 1500, false]
  };

  /** Progress of a chapter's headline count at `t` ms into it. @param {string} id @param {number} t @param {boolean} rm */
  function heroProgress(id, t, rm) {
    const win = HERO_WINDOWS[id];
    if (rm || !win) return 1;
    const raw = seg(t, win[0], win[1]);
    return win[2] ? easeInOutCubic(raw) : easeOutQuint(raw);
  }

  /**
   * Approximate advance width of display text in em, for sizing a headline to
   * its column in CSS without measuring. Deliberately a little generous.
   * @param {string} text
   */
  function emWidth(text) {
    let em = 0;
    for (const ch of String(text || '')) {
      if (/[0-9]/.test(ch)) em += 0.6;
      else if (/\s/.test(ch)) em += 0.26;
      else if (/[.,:;'’·]/.test(ch)) em += 0.3;
      else if (/[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/.test(ch)) em += 1;
      else if (/[A-Z%]/.test(ch)) em += 0.76;
      else em += 0.58;
    }
    return em;
  }

  /** Width in em of the longest run that cannot wrap. @param {string} text */
  function longestWordEm(text) {
    return Math.max(0, ...String(text || '').split(/\s+/).map(emWidth));
  }

  /** @param {string} hex @returns {Rgb} */
  function hexToRgb(hex) {
    const clean = String(hex || '').trim();
    if (/^#[0-9a-fA-F]{6}$/.test(clean)) {
      return [parseInt(clean.slice(1, 3), 16), parseInt(clean.slice(3, 5), 16), parseInt(clean.slice(5, 7), 16)];
    }
    if (/^#[0-9a-fA-F]{3}$/.test(clean)) {
      return [parseInt(clean[1] + clean[1], 16), parseInt(clean[2] + clean[2], 16), parseInt(clean[3] + clean[3], 16)];
    }
    return [115, 189, 245];
  }

  /** @param {number[]} a @param {number[]} b @param {number} t @returns {Rgb} */
  function mixRgb(a, b, t) {
    return [
      Math.round(lerp(a[0], b[0], t)),
      Math.round(lerp(a[1], b[1], t)),
      Math.round(lerp(a[2], b[2], t))
    ];
  }

  /** @param {number[]} c @param {number} a */
  function rgba(c, a) {
    return `rgba(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${clamp(a, 0, 1).toFixed(3)})`;
  }

  /** Rotate a colour's hue, keeping its saturation and lightness. @param {number[]} c @param {number} deg @returns {Rgb} */
  function shiftHue(c, deg) {
    const r = c[0] / 255;
    const g = c[1] / 255;
    const b = c[2] / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    const d = max - min;
    if (d === 0) return [c[0], c[1], c[2]];
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    let h = max === r ? ((g - b) / d + (g < b ? 6 : 0)) : (max === g ? (b - r) / d + 2 : (r - g) / d + 4);
    h = (((h * 60 + deg) % 360) + 360) % 360 / 360;
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    /** @param {number} t */
    const ch = (t) => {
      const x = ((t % 1) + 1) % 1;
      if (x < 1 / 6) return p + (q - p) * 6 * x;
      if (x < 1 / 2) return q;
      if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
      return p;
    };
    return [Math.round(ch(h + 1 / 3) * 255), Math.round(ch(h) * 255), Math.round(ch(h - 1 / 3) * 255)];
  }

  /** Lift near-black (or near-white) brand colours so they stay legible on the finish. @param {string} hex @param {{ light: boolean }} finish */
  function visibleVendorColor(hex, finish) {
    const [r, g, b] = hexToRgb(hex);
    const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    if (!finish?.light && lum < 0.10) return '#dfe5ee';
    if (finish?.light && lum > 0.88) return '#2a2926';
    return hex;
  }

  /** @param {string} id @param {any} snap @param {{ light: boolean }} f @returns {Rgb} */
  function chapterAccent(id, snap, f) {
    const pick = (/** @type {[string, string] | undefined} */ pair) => hexToRgb((pair || CHAPTER_ACCENTS.prologue)[f.light ? 1 : 0]);
    if (id === 'clock') return pick(CHRONOTYPE_ACCENTS[snap?.chronotype] || CHAPTER_ACCENTS.clock);
    if (id === 'journey' || id === 'finale') {
      const top = (snap?.tools || []).find((/** @type {any} */ tl) => !tl.isOther);
      return top ? hexToRgb(visibleVendorColor(top.color, f)) : pick(CHAPTER_ACCENTS.prologue);
    }
    return pick(CHAPTER_ACCENTS[id]);
  }

  /** @param {number} ms */
  function defaultDuration(ms) {
    const mins = Math.max(0, Math.round(Number(ms || 0) / 60000));
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    if (h > 0 && m > 0) return `${h}h ${m}m`;
    if (h > 0) return `${h}h`;
    return `${m}m`;
  }

  /** @param {string} iso @param {string} locale */
  function shortMonthDay(iso, locale) {
    const parts = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
    if (!parts) return String(iso || '');
    try {
      const dt = new Date(Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3])));
      return new Intl.DateTimeFormat(locale || 'en', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(dt);
    } catch (_) {
      return `${Number(parts[2])}/${Number(parts[3])}`;
    }
  }

  /** @param {number} hour */
  function formatHour24(hour) {
    return `${String(((hour % 24) + 24) % 24).padStart(2, '0')}:00`;
  }

  /** @param {string} ym @param {string} locale @param {'long' | 'short'} [style] */
  function localizedMonthName(ym, locale, style = 'long') {
    const parts = /^(\d{4})-(\d{2})/.exec(String(ym || ''));
    if (!parts) return String(ym || '');
    const mIdx = clamp(Number(parts[2]) - 1, 0, 11);
    try {
      const dt = new Date(Date.UTC(Number(parts[1]), mIdx, 15));
      return new Intl.DateTimeFormat(locale || 'en', { month: style, timeZone: 'UTC' }).format(dt);
    } catch (_) {
      return MONTH_EN[mIdx];
    }
  }

  /** @param {any} snap */
  function posterPeriodStamp(snap) {
    if (!snap?.hasData) return '';
    const m0 = MONTH_EN[clamp(snap.startMonth ?? 0, 0, 11)];
    const m1 = MONTH_EN[clamp(snap.endMonth ?? 11, 0, 11)];
    const span = m0 === m1 ? m0 : `${m0} – ${m1}`;
    if (snap.isYear) return `${snap.rangeId} · ${span}`;
    const y0 = snap.firstActiveDate ? snap.firstActiveDate.slice(0, 4) : '';
    const y1 = snap.lastActiveDate ? snap.lastActiveDate.slice(0, 4) : '';
    const yLabel = y0 && y1 && y0 !== y1 ? `${y0}–${y1}` : (y1 || y0 || '');
    return yLabel ? `${yLabel} · ${span}` : span;
  }

  /** @param {string} key */
  function readStorage(key) {
    try { return window.localStorage?.getItem(key) || ''; } catch (_) { return ''; }
  }

  /** @param {string} key @param {string} val */
  function writeStorage(key, val) {
    try { window.localStorage?.setItem(key, val); } catch (_) {}
  }

  function vendorPres() {
    return typeof window !== 'undefined' ? /** @type {any} */ (window).TokenMonitorVendorPresentation : null;
  }

  function usageChartsApi() {
    return typeof window !== 'undefined' ? /** @type {any} */ (window).TokenMonitorUsageCharts : null;
  }

  /** @param {string} id @param {boolean} [asModel] */
  function resolveIconMeta(id, asModel = false) {
    const vp = vendorPres();
    const clean = String(id || '').toLowerCase().trim();
    if (!clean || !vp?.ROW_ICON_MASKS) return { id: '', file: '', fullColor: false };
    if (!Object.prototype.hasOwnProperty.call(vp.ROW_ICON_MASKS, clean)) {
      return { id: '', file: '', fullColor: false };
    }
    const client = vp.CLIENT_PRESENTATION?.[clean];
    if (client?.fullColor && !asModel) {
      return { id: clean, file: client.icon || vp.ROW_ICON_MASKS[clean], fullColor: true };
    }
    return { id: clean, file: vp.ROW_ICON_MASKS[clean], fullColor: false };
  }

  /** @param {string} modelId */
  function resolveModelVendor(modelId) {
    const raw = String(modelId || '').trim();
    if (!raw) return '';
    const v = usageChartsApi()?.modelVendorFor?.(raw);
    if (v) return String(v).toLowerCase();
    const low = raw.toLowerCase();
    if (low.includes('claude') || low.includes('anthropic')) return 'claude';
    if (low.includes('gpt') || low.includes('o1') || low.includes('o3') || low.includes('o4') || low.includes('codex') || low.includes('openai')) return 'codex';
    if (low.includes('gemini') || low.includes('google')) return 'gemini';
    if (low.includes('deepseek')) return 'deepseek';
    if (low.includes('qwen')) return 'qwen';
    if (low.includes('kimi') || low.includes('moonshot')) return 'kimi';
    if (low.includes('grok') || low.includes('xai')) return 'xai';
    if (low.includes('mistral')) return 'mistral';
    if (low.includes('llama') || low.includes('meta')) return 'meta';
    if (low.includes('glm') || low.includes('zai')) return 'zai';
    if (low.includes('minimax')) return 'minimax';
    return '';
  }

  /** @param {string} modelId @param {{ light: boolean }} f */
  function modelVendorColor(modelId, f) {
    const vendor = resolveModelVendor(modelId);
    const col = vendor ? vendorPres()?.vendorColors?.()?.[vendor] : '';
    return col ? visibleVendorColor(col, f) : '';
  }

  function iconsBaseUrl() {
    try {
      if (typeof window !== 'undefined' && window.location?.href) {
        return new URL('../../../../assets/icons/', window.location.href).href;
      }
    } catch (_) {}
    return '';
  }

  /** @type {Map<string, HTMLImageElement | null>} */
  const rawIconImgCache = new Map();
  /** @type {Map<string, HTMLCanvasElement>} */
  const tintedIconCache = new Map();

  /** @param {string} file */
  function getIconImage(file) {
    if (!file || typeof Image === 'undefined') return null;
    if (rawIconImgCache.has(file)) return rawIconImgCache.get(file) || null;
    const base = iconsBaseUrl();
    if (!base) return null;
    const img = new Image();
    rawIconImgCache.set(file, img);
    img.onerror = () => { rawIconImgCache.set(file, null); };
    img.src = `${base}${file}.svg`;
    return img;
  }

  /**
   * Draw a brand mark centred on (cx, cy). Monochrome marks are tinted;
   * full-colour client marks keep their artwork. Returns false until the
   * image has loaded so callers can fall back to a dot.
   * @param {CanvasRenderingContext2D} ctx @param {string} id @param {boolean} asModel @param {number} cx @param {number} cy @param {number} size @param {string} tint @param {number} alpha
   */
  function drawBrandIcon(ctx, id, asModel, cx, cy, size, tint, alpha) {
    const meta = resolveIconMeta(id, asModel);
    return drawIconFile(ctx, meta.file, meta.fullColor, cx, cy, size, tint, alpha);
  }

  /** @param {CanvasRenderingContext2D} ctx @param {string} file @param {boolean} fullColor @param {number} cx @param {number} cy @param {number} size @param {string} tint @param {number} alpha */
  function drawIconFile(ctx, file, fullColor, cx, cy, size, tint, alpha) {
    if (!file || alpha <= 0.01) return false;
    const img = getIconImage(file);
    if (!img || !img.complete || img.naturalWidth <= 0) return false;
    ctx.save();
    ctx.globalAlpha *= clamp(alpha, 0, 1);
    const half = size * 0.5;
    if (fullColor) {
      ctx.drawImage(img, cx - half, cy - half, size, size);
      ctx.restore();
      return true;
    }
    const cacheKey = `${file}|${tint}`;
    let off = tintedIconCache.get(cacheKey);
    if (!off) {
      off = document.createElement('canvas');
      off.width = 96;
      off.height = 96;
      const octx = off.getContext('2d');
      if (octx) {
        octx.drawImage(img, 0, 0, 96, 96);
        octx.globalCompositeOperation = 'source-in';
        octx.fillStyle = tint;
        octx.fillRect(0, 0, 96, 96);
      }
      tintedIconCache.set(cacheKey, off);
    }
    ctx.drawImage(off, cx - half, cy - half, size, size);
    ctx.restore();
    return true;
  }

  /** @param {any} snap */
  function preloadBrandIcons(snap) {
    if (!snap?.hasData) return;
    for (const tl of (snap.tools || [])) {
      if (!tl?.isOther && tl?.id) {
        const m = resolveIconMeta(tl.id, false);
        if (m.file) getIconImage(m.file);
      }
    }
    for (const mod of (snap.modelCloud || snap.models || [])) {
      const v = resolveModelVendor(mod?.id || '');
      if (v) {
        const m = resolveIconMeta(v, true);
        if (m.file) getIconImage(m.file);
      }
    }
    getIconImage('token-monitor');
  }

  /** @param {CanvasRenderingContext2D} ctx @param {string} text @param {number} maxW */
  function truncateText(ctx, text, maxW) {
    const str = String(text || '');
    if (maxW <= 12 || ctx.measureText(str).width <= maxW) return str;
    let lo = 0;
    let hi = str.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (ctx.measureText(`${str.slice(0, mid)}…`).width <= maxW) lo = mid;
      else hi = mid - 1;
    }
    return `${str.slice(0, Math.max(0, lo)).trimEnd()}…`;
  }

  /**
   * Greedy wrap that breaks Latin text at spaces and CJK text between
   * characters, never leaving closing punctuation at a line start. The last
   * line gets an ellipsis when text remains.
   * @param {CanvasRenderingContext2D} ctx @param {string} text @param {number} maxW @param {number} maxLines
   */
  function wrapText(ctx, text, maxW, maxLines) {
    const units = String(text || '').match(/[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]|[^\s\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]+|\s+/g) || [];
    const closing = /^[，。、；：！？）」』》〉,.;:!?)\]}%]/;
    /** @type {string[]} */
    const lines = [];
    let cur = '';
    let idx = 0;
    for (; idx < units.length; idx += 1) {
      const next = cur + units[idx];
      if (cur.trim() && !closing.test(units[idx]) && ctx.measureText(next.trimEnd()).width > maxW) {
        lines.push(cur.trim());
        if (lines.length === maxLines) break;
        cur = units[idx].trimStart();
      } else {
        cur = next;
      }
    }
    if (lines.length < maxLines) {
      if (cur.trim()) lines.push(cur.trim());
    } else if (idx < units.length) {
      lines[maxLines - 1] = truncateText(ctx, `${lines[maxLines - 1]}…`, maxW);
    }
    return lines;
  }

  return {
    FINISHES,
    STORY_CHAPTER_MS,
    SEEN_STORAGE_PREFIX,
    CHAPTER_TITLES,
    MONTH_EN,
    FALLBACK_SANS,
    FALLBACK_MONO,
    clamp,
    lerp,
    seg,
    easeOutCubic,
    easeOutQuint,
    easeInOutCubic,
    heroProgress,
    emWidth,
    longestWordEm,
    hexToRgb,
    mixRgb,
    rgba,
    shiftHue,
    visibleVendorColor,
    chapterAccent,
    defaultDuration,
    shortMonthDay,
    formatHour24,
    localizedMonthName,
    posterPeriodStamp,
    readStorage,
    writeStorage,
    vendorPres,
    resolveIconMeta,
    resolveModelVendor,
    modelVendorColor,
    getIconImage,
    drawBrandIcon,
    drawIconFile,
    preloadBrandIcons,
    truncateText,
    wrapText
  };
});
