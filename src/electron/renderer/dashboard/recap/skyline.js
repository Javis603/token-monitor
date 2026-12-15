// @ts-check
'use strict';

(function exposeRecapSkyline(root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  /** @type {any} */
  const win = root;
  const api = factory();
  if (isNode) module.exports = api;
  if (win) win.TokenMonitorRecapSkyline = api;
})(typeof window !== 'undefined' ? window : null, function createRecapSkylineApi() {
  const FINISHES = {
    obsidian: {
      id: 'obsidian',
      bg: '#07080b',
      fg: '#f2f4f8',
      mu: '#7e8899',
      line: 'rgba(255,255,255,0.10)',
      rim: 'rgba(255,255,255,0.14)',
      scrimA: 'rgba(7,8,11,0.92)',
      scrimB: 'rgba(7,8,11,0.62)',
      light: false,
      lr: [255, 255, 255],
      baseMono: [44, 50, 60],
      hiMono: [216, 224, 236],
      peak: [248, 250, 252],
      silk: [[210, 220, 238], [160, 180, 210]]
    },
    paper: {
      id: 'paper',
      bg: '#f4f1ea',
      fg: '#141311',
      mu: '#6d6961',
      line: 'rgba(20,19,17,0.12)',
      rim: 'rgba(255,255,255,0.85)',
      scrimA: 'rgba(244,241,234,0.94)',
      scrimB: 'rgba(244,241,234,0.68)',
      light: true,
      lr: [20, 19, 17],
      baseMono: [198, 194, 186],
      hiMono: [46, 43, 40],
      peak: [20, 19, 17],
      silk: [[214, 206, 192], [188, 198, 210]]
    }
  };

  const CR = [
    null,
    [0.56, 0.36, 0.42, 0.18, 0.28, 0.10],
    [0.76, 0.52, 0.56, 0.28, 0.38, 0.18],
    [0.92, 0.72, 0.74, 0.42, 0.52, 0.28],
    [1.00, 0.90, 0.88, 0.54, 0.66, 0.36]
  ];

  const ISO_CAM = { yaw: 0.24, pitch: 0.50, zoom: 1.0, panX: 0, panY: 34 };
  const MONTH_EN = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  const WD_CODES = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
  const ACCENT_PEAK_HEX = '#cc7c5e';

  /** @param {number} v @param {number} lo @param {number} hi */
  function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
  }

  /** @param {number} a @param {number} b @param {number} t */
  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  /** @param {string} hex @returns {[number, number, number]} */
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

  /** @param {number[]} c @param {number} t */
  function mixWhite(c, t) {
    return c.map((x) => Math.round(x + (255 - x) * t));
  }

  /** @param {number[]} c @param {number} f */
  function scaleRgb(c, f) {
    return c.map((x) => Math.round(clamp(x * f, 0, 255)));
  }

  /** @param {number[]} c @param {number} a */
  function rgba(c, a) {
    return `rgba(${c[0]},${c[1]},${c[2]},${clamp(a, 0, 1).toFixed(3)})`;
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

  /** @param {number} row @param {string} locale */
  function localizedWeekdayName(row, locale) {
    try {
      const ref = new Date(Date.UTC(2026, 2, 1 + (row % 7))); // 2026-03-01 is Sunday
      return new Intl.DateTimeFormat(locale || 'en', { weekday: 'long', timeZone: 'UTC' }).format(ref);
    } catch (_) {
      return WD_CODES[row % 7];
    }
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
    const span = m0 === m1 ? m0 : `${m0} — ${m1}`;
    if (snap.isYear) return `${snap.rangeId}  ·  ${span}`;
    const y0 = snap.firstActiveDate ? snap.firstActiveDate.slice(0, 4) : '';
    const y1 = snap.lastActiveDate ? snap.lastActiveDate.slice(0, 4) : '';
    const yLabel = y0 && y1 && y0 !== y1 ? `${y0}–${y1}` : (y1 || y0 || '');
    return yLabel ? `${yLabel}  ·  ${span}` : span;
  }

  /** @param {CanvasRenderingContext2D} ctx @param {number} W @param {number} H @param {any} f @param {number} now @param {string} spotColor @param {boolean} rm */
  function drawSilkBg(ctx, W, H, f, now, spotColor, rm) {
    ctx.clearRect(0, 0, W, H);
    const t = rm ? 0 : now * 0.00025;
    const c0 = spotColor ? hexToRgb(spotColor) : f.silk[0];
    const c1 = f.silk[1];
    /** @type {Array<[number, number, number, number[], number]>} */
    const orbs = [
      [W * (0.22 + Math.sin(t) * 0.06), H * (0.78 + Math.cos(t * 0.9) * 0.05), W * 0.56, c0, spotColor ? (f.light ? 0.15 : 0.18) : (f.light ? 0.18 : 0.075)],
      [W * (0.80 + Math.cos(t * 0.7) * 0.05), H * (0.22 + Math.sin(t * 1.1) * 0.05), W * 0.52, c1, f.light ? 0.14 : 0.065]
    ];
    for (const [x, y, r, rgb, a] of orbs) {
      const g = ctx.createRadialGradient(x, y, 0, x, y, r);
      g.addColorStop(0, rgba(rgb, a));
      g.addColorStop(1, 'transparent');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, W, H);
    }
  }

  /** @param {number} wx @param {number} wy @param {number} wz @param {any} cam @param {number} w */
  function projU(wx, wy, wz, cam, w) {
    const cy = Math.cos(cam.yaw);
    const sy = Math.sin(cam.yaw);
    const cp = Math.cos(cam.pitch);
    const sp = Math.sin(cam.pitch);
    const x1 = wx * cy - wz * sy;
    const z1 = wx * sy + wz * cy;
    const py = wy - 1.2;
    const y2 = py * cp - z1 * sp;
    const z2 = py * sp + z1 * cp;
    const cd = Math.max(96, w * 2.2);
    const d = Math.max(8, cd - z2);
    const p = cd / d;
    return { x: x1 * p, y: -y2 * p, d };
  }

  /** @param {number} W @param {number} H @param {number} w @param {any} cam @param {boolean} isExport @param {{ x: number, y: number, w: number, h: number }} [artRect] */
  function fitBox(W, H, w, cam, isExport, artRect) {
    const bx0 = -w / 2 - 0.5;
    const bx1 = w / 2 + 0.5;
    const pts = [
      [bx0, 0, -4], [bx1, 0, -4], [bx1, 0, 4.9], [bx0, 0, 4.9],
      [bx0, 3.65, -4], [bx1, 3.65, -4], [bx1, 3.65, 4.9], [bx0, 3.65, 4.9]
    ];
    const refCam = {
      yaw: cam?.yaw ?? ISO_CAM.yaw,
      pitch: clamp(cam?.pitch ?? ISO_CAM.pitch, 0.22, 1.30)
    };
    let x0 = 1e9;
    let x1 = -1e9;
    let y0 = 1e9;
    let y1 = -1e9;
    for (const [x, y, z] of pts) {
      const p = projU(x, y, z, refCam, w);
      if (p.x < x0) x0 = p.x;
      if (p.x > x1) x1 = p.x;
      if (p.y < y0) y0 = p.y;
      if (p.y > y1) y1 = p.y;
    }
    const rect = artRect || (isExport
      ? { x: 0.04, y: 0.05, w: 0.92, h: 0.90 }
      : { x: 0.04, y: 0.22, w: 0.92, h: 0.56 });
    const rw = Math.max(40, rect.w * W);
    const rh = Math.max(40, rect.h * H);
    const rx = (rect.x || 0) * W;
    const ry = (rect.y || 0) * H;
    const spanX = Math.max(1e-6, x1 - x0);
    const spanY = Math.max(1e-6, y1 - y0);
    const scale = Math.min((rw * 0.92) / spanX, (rh * 0.88) / spanY);
    const zoom = cam?.zoom || 1;
    const midX = (x0 + x1) * 0.5;
    const midY = (y0 + y1) * 0.5;
    return {
      cx: rx + rw * 0.5 - midX * scale * zoom + (cam.panX || 0) * (W / 960),
      cy: ry + rh * 0.5 - midY * scale * zoom + (cam.panY || 0) * (H / 540),
      s: scale
    };
  }

  /** @param {number} wx @param {number} wy @param {number} wz @param {any} cam @param {any} fit @param {number} w */
  function proj(wx, wy, wz, cam, fit, w) {
    const r = projU(wx, wy, wz, cam, w);
    const s = fit.s * (cam.zoom || 1);
    return { x: fit.cx + r.x * s, y: fit.cy + r.y * s, d: r.d };
  }

  /** @param {number} px @param {number} py @param {number[][]} pg */
  function inPoly(px, py, pg) {
    let ok = false;
    for (let i = 0, j = pg.length - 1; i < pg.length; j = i++) {
      const [xi, yi] = pg[i];
      const [xj, yj] = pg[j];
      if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi || 1e-9) + xi) ok = !ok;
    }
    return ok;
  }

  /** @param {CanvasRenderingContext2D} ctx @param {number[][]} pts @param {string | CanvasGradient} fl @param {string} [st] @param {number} [lw] */
  function poly(ctx, pts, fl, st, lw) {
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.closePath();
    ctx.fillStyle = fl;
    ctx.fill();
    if (st) {
      ctx.strokeStyle = st;
      ctx.lineWidth = lw || 0.7;
      ctx.stroke();
    }
  }
  /** @param {string} hex @param {any} finish */
  function visibleVendorColor(hex, finish) {
    const [r, g, b] = hexToRgb(hex);
    const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    if (!finish?.light && lum < 0.08) return '#e2e8f0';
    if (finish?.light && lum > 0.90) return '#2a2926';
    return hex;
  }

  /** @param {any} c @param {number} ht @param {any} f @param {any} snap @param {any} opt @param {number} now */
  function towerStyle(c, ht, f, snap, opt, now) {
    const mode = opt.mode || 'poster';
    const monoRgb = [
      Math.round(f.baseMono[0] + (f.hiMono[0] - f.baseMono[0]) * Math.pow(ht, 0.72)),
      Math.round(f.baseMono[1] + (f.hiMono[1] - f.baseMono[1]) * Math.pow(ht, 0.72)),
      Math.round(f.baseMono[2] + (f.hiMono[2] - f.baseMono[2]) * Math.pow(ht, 0.72))
    ];
    let rgb = c.isPeak ? hexToRgb(ACCENT_PEAK_HEX) : monoRgb;
    let alpha = 1;

    if (opt.spotTool) {
      const hit = c.topClient === opt.spotTool;
      rgb = hit ? hexToRgb(visibleVendorColor(opt.spotColor || ACCENT_PEAK_HEX, f)) : monoRgb;
      alpha = hit ? 1 : 0.20;
    } else if (mode === 'parallel') {
      const wave = 0.5 + 0.5 * Math.sin(now * 0.0038 - c.col * 0.35 + c.row * 0.9);
      if (c.isPeak) { rgb = hexToRgb(ACCENT_PEAK_HEX); alpha = 1; }
      else if (c.level >= 3 && wave > 0.55) { rgb = mixWhite(f.hiMono, 0.38); alpha = 1; }
      else { alpha = c.level >= 3 ? 0.72 : 0.34; }
    } else if (mode === 'eras') {
      const phase = snap.phases[c.phaseIndex];
      const eCol = hexToRgb(visibleVendorColor(phase?.color || ACCENT_PEAK_HEX, f));
      if (opt.activeEra >= 0) {
        rgb = c.phaseIndex === opt.activeEra ? eCol : monoRgb;
        alpha = c.phaseIndex === opt.activeEra ? 1 : 0.16;
      } else {
        rgb = eCol;
        alpha = 0.88;
      }
    } else if (mode === 'streak') {
      if (c.isPeak) { rgb = hexToRgb(ACCENT_PEAK_HEX); alpha = 1; }
      else if (c.inStreak) { rgb = mixWhite(f.hiMono, f.light ? 0 : 0.52); alpha = 1; }
      else { rgb = monoRgb; alpha = 0.13; }
    } else if (mode === 'weekday') {
      const isRow = c.row === opt.activeWd;
      rgb = isRow
        ? (c.isPeak ? hexToRgb(ACCENT_PEAK_HEX) : (c.row === snap.topWeekday ? mixWhite(hexToRgb(ACCENT_PEAK_HEX), 0.25) : mixWhite(f.hiMono, 0.40)))
        : monoRgb;
      alpha = isRow ? 1 : 0.18;
    }
    return { rgb, alpha };
  }

  /** @param {CanvasRenderingContext2D} ctx @param {number} W @param {number} H @param {any} f @param {any} snap @param {any} cam @param {number} wv @param {any} opt @param {number} now @param {boolean} isExport @param {Map<string, any>} animMap */
  function drawSkyline(ctx, W, H, f, snap, cam, wv, opt, now, isExport, animMap) {
    if (!isExport) ctx.clearRect(0, 0, W, H);
    if (!snap?.hasData || !Array.isArray(snap.cells) || snap.cells.length === 0) return [];
    const w = snap.weeks || 52;
    const fit = fitBox(W, H, w, cam, isExport, opt.artRect);
    const bx0 = -w / 2 - 0.5;
    const bx1 = w / 2 + 0.5;
    const deck = [
      proj(bx0, 0, -4, cam, fit, w),
      proj(bx1, 0, -4, cam, fit, w),
      proj(bx1, 0, 4, cam, fit, w),
      proj(bx0, 0, 4, cam, fit, w)
    ];
    const ctr = proj(0, 0, 0, cam, fit, w);
    const sh = ctx.createRadialGradient(ctr.x, ctr.y + 8, 8, ctr.x, ctr.y + 8, W * 0.48);
    sh.addColorStop(0, f.light ? 'rgba(20,19,17,0.07)' : 'rgba(0,0,0,0.44)');
    sh.addColorStop(1, 'transparent');
    ctx.fillStyle = sh;
    ctx.fillRect(0, 0, W, H);
    poly(ctx, deck.map((p) => [p.x, p.y]), f.light ? 'rgba(20,19,17,0.025)' : 'rgba(255,255,255,0.018)', rgba(f.lr, f.light ? 0.14 : 0.08), isExport ? 1.4 : 0.7);

    ctx.font = `${isExport ? 20 : 9.5}px ui-monospace,SFMono-Regular,Menlo,monospace`;
    ctx.textAlign = 'center';
    ctx.fillStyle = rgba(f.lr, f.light ? 0.48 : 0.36);
    for (const [mc, mi] of snap.monthLabels || []) {
      const mp = proj(mc + 0.5 - w / 2, 0, 4.75, cam, fit, w);
      ctx.fillText(MONTH_EN[clamp(mi, 0, 11)], mp.x, mp.y);
    }
    ctx.textAlign = 'left';

    const zP = Math.cos(cam.yaw) >= 0;
    const xP = Math.sin(cam.yaw) >= 0;
    const mx = Math.max(1, snap.peak?.tokens || 1);
    const tw = snap.cells
      .map((/** @type {any} */ c) => {
        const wx = c.col + 0.5 - w / 2;
        const wz = c.row + 0.5 - 3.5;
        return { c, wx, wz, d: proj(wx, 0, wz, cam, fit, w).d };
      })
      .sort((/** @type {any} */ a, /** @type {any} */ b) => b.d - a.d);

    /** @type {any[]} */
    const tg = [];
    let pkPin = null;
    for (const it of tw) {
      const c = it.c;
      const ih = opt.hovDate && c.date === opt.hovDate;
      const dl = (c.col / Math.max(1, w)) * 0.35;
      const lp = clamp((wv - dl) / 0.65, 0, 1);
      const ease = 1 - Math.pow(1 - lp, 3);
      const fullH = c.active ? (0.48 + Math.pow(clamp(c.tokens / mx, 0.08, 1), 0.68) * 3.05) : 0.12;
      const h = (0.12 + (fullH - 0.12) * ease) + (ih ? 0.24 : 0);
      const x0 = it.wx - 0.39;
      const x1 = it.wx + 0.39;
      const z0 = it.wz - 0.39;
      const z1 = it.wz + 0.39;
      const t0 = proj(x0, h, z0, cam, fit, w);
      const t1 = proj(x1, h, z0, cam, fit, w);
      const t2 = proj(x1, h, z1, cam, fit, w);
      const t3 = proj(x0, h, z1, cam, fit, w);
      const b0 = proj(x0, 0, z0, cam, fit, w);
      const b1 = proj(x1, 0, z0, cam, fit, w);
      const b2 = proj(x1, 0, z1, cam, fit, w);
      const b3 = proj(x0, 0, z1, cam, fit, w);
      const tp = [[t0.x, t0.y], [t1.x, t1.y], [t2.x, t2.y], [t3.x, t3.y]];
      const zp = zP ? [[t3.x, t3.y], [t2.x, t2.y], [b2.x, b2.y], [b3.x, b3.y]] : [[t0.x, t0.y], [t1.x, t1.y], [b1.x, b1.y], [b0.x, b0.y]];
      const xp = xP ? [[t1.x, t1.y], [t2.x, t2.y], [b2.x, b2.y], [b1.x, b1.y]] : [[t0.x, t0.y], [t3.x, t3.y], [b3.x, b3.y], [b0.x, b0.y]];

      const style = towerStyle(c, clamp(c.tokens / mx, 0, 1), f, snap, opt, now);
      const tgtA = (opt.hovDate && !ih) ? 0.28 : style.alpha;
      let cur = animMap.get(c.date);
      if (!cur || isExport || opt.rm) {
        cur = { rgb: style.rgb.slice(), a: tgtA };
        animMap.set(c.date, cur);
      } else {
        for (let k = 0; k < 3; k += 1) cur.rgb[k] += (style.rgb[k] - cur.rgb[k]) * 0.14;
        cur.a += (tgtA - cur.a) * 0.14;
      }
      const rgb = cur.rgb.map((/** @type {number} */ v) => Math.round(v));
      const as = cur.a;

      if (!c.active) {
        const pr = f.light ? [120, 115, 108] : [255, 255, 255];
        poly(ctx, zp, rgba(pr, (f.light ? 0.045 : 0.02) * as));
        poly(ctx, xp, rgba(pr, (f.light ? 0.025 : 0.012) * as));
        poly(ctx, tp, rgba(pr, (f.light ? 0.08 : 0.04) * as));
        tg.push({ pg: [tp], c });
        continue;
      }
      const cr = CR[clamp(c.level || 1, 1, 4)] || CR[1];
      if (!cr) continue;
      const zg = ctx.createLinearGradient(zp[0][0], zp[0][1], zp[3][0], zp[3][1]);
      zg.addColorStop(0, rgba(scaleRgb(rgb, 0.92), cr[2] * as));
      zg.addColorStop(1, rgba(scaleRgb(rgb, 0.80), cr[3] * as));
      poly(ctx, zp, zg);
      const xg = ctx.createLinearGradient(xp[0][0], xp[0][1], xp[3][0], xp[3][1]);
      xg.addColorStop(0, rgba(scaleRgb(rgb, 0.72), cr[4] * as));
      xg.addColorStop(1, rgba(scaleRgb(rgb, 0.62), cr[5] * as));
      poly(ctx, xp, xg);
      const tg2 = ctx.createLinearGradient(t0.x, t0.y, t2.x, t2.y);
      tg2.addColorStop(0, rgba(mixWhite(rgb, ih ? 0.35 : 0.16), cr[0] * as));
      tg2.addColorStop(1, rgba(rgb, cr[1] * as));
      poly(ctx, tp, tg2);

      if (c.isPeak || ih || (opt.mode === 'streak' && c.inStreak)) {
        ctx.strokeStyle = rgba(f.peak, (ih ? 0.92 : (c.isPeak ? 0.85 : 0.42)) * as);
        ctx.lineWidth = isExport ? 2 : 0.95;
        ctx.beginPath();
        ctx.moveTo(t0.x, t0.y);
        ctx.lineTo(t1.x, t1.y);
        ctx.lineTo(t2.x, t2.y);
        ctx.lineTo(t3.x, t3.y);
        ctx.closePath();
        ctx.stroke();
      }
      if (c.isPeak && ease > 0.55) {
        pkPin = { top: proj(it.wx, h, it.wz, cam, fit, w), tip: proj(it.wx, h + 1.25, it.wz, cam, fit, w) };
      }
      tg.push({ pg: [tp, zp, xp], c });
    }

    if (pkPin && !opt.hidePin && opt.pkLabel) {
      const sc = isExport ? 2.1 : 1;
      const pc = hexToRgb(ACCENT_PEAK_HEX);
      const tx = clamp(pkPin.tip.x, 78 * sc, W - 78 * sc);
      const ty = Math.max(24 * sc, pkPin.tip.y);
      ctx.strokeStyle = rgba(f.lr, 0.45);
      ctx.lineWidth = 0.85 * sc;
      ctx.beginPath();
      ctx.moveTo(pkPin.top.x, pkPin.top.y);
      ctx.lineTo(tx, ty + 6 * sc);
      ctx.stroke();
      ctx.fillStyle = rgba(pc, 0.96);
      ctx.beginPath();
      ctx.arc(pkPin.top.x, pkPin.top.y, 2.6 * sc, 0, Math.PI * 2);
      ctx.fill();
      ctx.font = `500 ${10 * sc}px ui-monospace,SFMono-Regular,Menlo,monospace`;
      ctx.textAlign = 'center';
      ctx.fillStyle = f.fg;
      ctx.fillText(opt.pkLabel, tx, ty);
      ctx.textAlign = 'left';
    }
    return tg;
  }
  /** @param {HTMLElement | null} el @param {string} text @param {boolean} animate */
  function renderDrum(el, text, animate) {
    if (!el) return;
    if (!animate) {
      el.textContent = text;
      return;
    }
    el.innerHTML = '';
    [...text].forEach((ch, idx) => {
      if (!/[0-9]/.test(ch)) {
        const sp = document.createElement('span');
        sp.textContent = ch;
        el.appendChild(sp);
        return;
      }
      const target = Number(ch);
      const slot = document.createElement('span');
      slot.className = 'recap-d-slot';
      const reel = document.createElement('span');
      reel.className = 'recap-d-reel';
      for (let i = 0; i <= 2; i += 1) {
        const s = document.createElement('span');
        s.textContent = String((target + 8 + i) % 10);
        reel.appendChild(s);
      }
      reel.style.transitionDelay = `${idx * 16}ms`;
      slot.appendChild(reel);
      el.appendChild(slot);
      requestAnimationFrame(() => requestAnimationFrame(() => {
        reel.style.transform = 'translateY(-2.08em)';
      }));
    });
  }

  const STORY_CHAPTER_MS = 8500;
  const SEEN_STORAGE_PREFIX = 'tm.recapSeen:';
  const HINT_STORAGE_KEY = 'tm.recapHintSeen';
  const CHAPTER_TITLES = {
    prologue: 'dashboard.recap.chap.prologue',
    agentTime: 'dashboard.recap.chap.agentTime',
    conversation: 'dashboard.recap.chap.conversation',
    rhythm: 'dashboard.recap.chap.rhythm',
    journey: 'dashboard.recap.chap.journey',
    models: 'dashboard.recap.chap.models',
    clock: 'dashboard.recap.chap.clock',
    bossFight: 'dashboard.recap.chap.bossFight',
    engineRoom: 'dashboard.recap.chap.engineRoom',
    territory: 'dashboard.recap.chap.territory',
    finale: 'dashboard.recap.chap.finale'
  };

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

  /** @param {string} file @param {() => void} [onLoad] */
  function getIconImage(file, onLoad) {
    if (!file || typeof Image === 'undefined') return null;
    if (rawIconImgCache.has(file)) return rawIconImgCache.get(file) || null;
    const base = iconsBaseUrl();
    if (!base) return null;
    const img = new Image();
    rawIconImgCache.set(file, img);
    img.onload = () => { if (onLoad) onLoad(); };
    img.onerror = () => { rawIconImgCache.set(file, null); };
    img.src = `${base}${file}.svg`;
    return img;
  }

  /** @param {CanvasRenderingContext2D} ctx @param {string} id @param {boolean} asModel @param {number} cx @param {number} cy @param {number} size @param {string} tint @param {number} alpha @param {() => void} [onLoad] */
  function drawBrandIconCanvas(ctx, id, asModel, cx, cy, size, tint, alpha, onLoad) {
    const meta = resolveIconMeta(id, asModel);
    if (!meta.file || alpha <= 0.01) return false;
    const img = getIconImage(meta.file, onLoad);
    if (!img || !img.complete || img.naturalWidth <= 0) return false;
    ctx.save();
    ctx.globalAlpha = clamp(alpha, 0, 1);
    const half = size * 0.5;
    if (meta.fullColor) {
      ctx.drawImage(img, cx - half, cy - half, size, size);
      ctx.restore();
      return true;
    }
    const cacheKey = `${meta.file}|${tint}`;
    let off = tintedIconCache.get(cacheKey);
    if (!off) {
      off = document.createElement('canvas');
      off.width = 64;
      off.height = 64;
      const octx = off.getContext('2d');
      if (octx) {
        octx.clearRect(0, 0, 64, 64);
        octx.drawImage(img, 4, 4, 56, 56);
        octx.globalCompositeOperation = 'source-in';
        octx.fillStyle = tint;
        octx.fillRect(0, 0, 64, 64);
      }
      tintedIconCache.set(cacheKey, off);
    }
    ctx.drawImage(off, cx - half, cy - half, size, size);
    ctx.restore();
    return true;
  }

  /** @param {CanvasRenderingContext2D} ctx @param {number} x @param {number} y @param {number} r @param {string} color @param {number} alpha */
  function drawTwinkleStar(ctx, x, y, r, color, alpha) {
    if (alpha <= 0.02 || r <= 0.5) return;
    ctx.save();
    ctx.globalAlpha = clamp(alpha, 0, 1);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(x, y - r);
    ctx.quadraticCurveTo(x + r * 0.16, y - r * 0.16, x + r, y);
    ctx.quadraticCurveTo(x + r * 0.16, y + r * 0.16, x, y + r);
    ctx.quadraticCurveTo(x - r * 0.16, y + r * 0.16, x - r, y);
    ctx.quadraticCurveTo(x - r * 0.16, y - r * 0.16, x, y - r);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  /** @param {string} ratio */
  function finaleArtRect(ratio) {
    if (ratio === '1:1') return { x: 0.04, y: 0.54, w: 0.92, h: 0.35 };
    if (ratio === '4:5') return { x: 0.04, y: 0.52, w: 0.92, h: 0.37 };
    return { x: 0.38, y: 0.13, w: 0.59, h: 0.72 };
  }

  /** @param {CanvasRenderingContext2D} ctx @param {number} x @param {number} y @param {number} w @param {number} h @param {number} r */
  function roundRectPath(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w * 0.5, h * 0.5);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  /** @param {CanvasRenderingContext2D} ctx @param {string} text @param {number} x @param {number} y @param {number} maxW */
  function drawTextTruncated(ctx, text, x, y, maxW) {
    const str = String(text || '');
    if (maxW <= 12 || ctx.measureText(str).width <= maxW) {
      ctx.fillText(str, x, y);
      return;
    }
    let lo = 0;
    let hi = str.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (ctx.measureText(`${str.slice(0, mid)}…`).width <= maxW) lo = mid;
      else hi = mid - 1;
    }
    ctx.fillText(`${str.slice(0, Math.max(0, lo))}…`, x, y);
  }
  /** @param {any} snap @param {string} ratio @param {any} content @param {any} opts */
  function renderFinalePng(snap, ratio, content, opts) {
    const isSq = ratio === '1:1';
    const isPort = ratio === '4:5';
    const W = isSq ? 1800 : (isPort ? 1600 : 2400);
    const H = isSq ? 1800 : (isPort ? 2000 : 1350);
    const pad = isPort ? 76 : (isSq ? 82 : 96);
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';
    const f = FINISHES[opts.finish === 'paper' ? 'paper' : 'obsidian'];
    const sans = '-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif';
    const mono = 'ui-monospace,"SF Mono",Menlo,monospace';
    const accRgb = hexToRgb(ACCENT_PEAK_HEX);

    ctx.fillStyle = f.bg;
    ctx.fillRect(0, 0, W, H);
    const leadColor = content.tools?.[0]?.color ? visibleVendorColor(content.tools[0].color, f) : '';
    drawSilkBg(ctx, W, H, f, performance.now(), opts.spotColor || leadColor, true);

    // Subtle studio vignette / corner hairline frame
    ctx.strokeStyle = rgba(f.lr, f.light ? 0.14 : 0.10);
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, W - 2, H - 2);
    if (f.light) {
      ctx.fillStyle = rgba(f.lr, 0.42);
      ctx.font = `400 28px ${mono}`;
      ctx.fillText('+', 24, 42);
      ctx.fillText('+', W - 42, 42);
      ctx.fillText('+', 24, H - 22);
      ctx.fillText('+', W - 42, H - 22);
    }

    // Top brand header
    ctx.fillStyle = f.fg;
    ctx.font = `700 34px ${mono}`;
    ctx.fillText('Σ', pad, pad + 12);
    ctx.font = `600 32px ${sans}`;
    ctx.fillText('Token Monitor', pad + 40, pad + 11);
    ctx.fillStyle = f.mu;
    ctx.font = `500 23px ${mono}`;
    ctx.textAlign = 'right';
    ctx.fillText(content.periodStamp || '', W - pad, pad + 10);
    ctx.textAlign = 'left';

    const colW = isSq || isPort ? W - pad * 2 : Math.round(W * 0.34);
    const yTop = pad + 82;
    ctx.fillStyle = ACCENT_PEAK_HEX;
    ctx.font = `600 23px ${mono}`;
    drawTextTruncated(ctx, content.archetypeTitle.toUpperCase(), pad, yTop, colW);

    const yHero = yTop + (isPort ? 116 : (isSq ? 112 : 122));
    ctx.fillStyle = f.fg;
    ctx.font = `700 ${isSq || isPort ? 132 : 126}px ${sans}`;
    ctx.fillText(content.heroValue, pad, yHero);
    const hw = ctx.measureText(content.heroValue).width;
    ctx.fillStyle = f.mu;
    ctx.font = `600 25px ${mono}`;
    ctx.fillText(content.heroUnit, Math.min(pad + colW - 110, pad + hw + 18), yHero - 10);

    ctx.fillStyle = f.mu;
    ctx.font = `400 24px ${sans}`;
    drawTextTruncated(ctx, content.archetypeSummary, pad, yHero + 44, colW);

    // Floating Real Brand Icon Constellation row (zero clunky boxes!)
    const iconTools = (content.tools || []).filter((/** @type {any} */ x) => !x.isOther).slice(0, 5);
    const iconRowY = yHero + 98;
    iconTools.forEach((/** @type {any} */ tl, /** @type {number} */ i) => {
      const cx = pad + 28 + i * 74;
      const col = visibleVendorColor(tl.color, f);
      const rgb = hexToRgb(col);
      const g = ctx.createRadialGradient(cx, iconRowY, 4, cx, iconRowY, 34);
      g.addColorStop(0, rgba(rgb, f.light ? 0.20 : 0.30));
      g.addColorStop(1, rgba(rgb, 0));
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(cx, iconRowY, 34, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = rgba(rgb, f.light ? 0.40 : 0.45);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(cx, iconRowY, 24, 0, Math.PI * 2);
      ctx.stroke();
      const drawn = drawBrandIconCanvas(ctx, tl.id, false, cx, iconRowY, 26, col, 0.96);
      if (!drawn) {
        ctx.fillStyle = col;
        ctx.beginPath();
        ctx.arc(cx, iconRowY, 7, 0, Math.PI * 2);
        ctx.fill();
      }
      if (i === 0) drawTwinkleStar(ctx, cx + 22, iconRowY - 20, 9, ACCENT_PEAK_HEX, 0.9);
    });

    // Borderless Swiss Hairline Plaque (6 metrics separated ONLY by 1.5px top hairlines)
    const tiles = content.tiles || [];
    const cols = isSq || isPort ? 3 : 2;
    const rows = Math.ceil(tiles.length / cols);
    const tileGap = isSq || isPort ? 28 : 22;
    const gridY = iconRowY + (iconTools.length ? 54 : 8);
    const tileW = (colW - (cols - 1) * tileGap) / cols;
    const tileH = isSq || isPort ? 104 : 96;
    tiles.forEach((/** @type {any} */ tile, /** @type {number} */ i) => {
      const c = i % cols;
      const r = Math.floor(i / cols);
      const tx = pad + c * (tileW + tileGap);
      const ty = gridY + r * (tileH + 14);
      ctx.strokeStyle = rgba(f.lr, f.light ? 0.18 : 0.14);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(tx, ty);
      ctx.lineTo(tx + tileW, ty);
      ctx.stroke();
      ctx.fillStyle = f.fg;
      ctx.font = `600 ${isSq || isPort ? 38 : 34}px ${sans}`;
      drawTextTruncated(ctx, tile.value, tx, ty + 48, tileW);
      ctx.fillStyle = f.mu;
      ctx.font = `500 20px ${mono}`;
      drawTextTruncated(ctx, tile.label.toUpperCase(), tx, ty + 82, tileW);
    });

    // Hairline Left-Accent Highlight Line
    const afterGridY = gridY + rows * (tileH + 14) + 18;
    if (content.highlightText) {
      ctx.fillStyle = ACCENT_PEAK_HEX;
      ctx.fillRect(pad, afterGridY, 4, 42);
      ctx.fillStyle = f.fg;
      ctx.font = `500 22px ${sans}`;
      drawTextTruncated(ctx, `★  ${content.highlightText}`, pad + 20, afterGridY + 29, colW - 24);
    }

    // Minimal Embossed Hairline Stamps
    const stampY = afterGridY + (content.highlightText ? 68 : 4);
    let sx = pad;
    (content.stamps || []).forEach((/** @type {any} */ stItem) => {
      ctx.font = `600 19px ${mono}`;
      const tw = Math.min(colW, ctx.measureText(stItem.label).width + 30);
      if (sx + tw > pad + colW + 4) return;
      roundRectPath(ctx, sx, stampY, tw, 40, 999);
      ctx.strokeStyle = stItem.acc ? rgba(accRgb, 0.55) : rgba(f.lr, 0.20);
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.fillStyle = stItem.acc ? ACCENT_PEAK_HEX : f.mu;
      ctx.fillText(stItem.label, sx + 15, stampY + 27);
      sx += tw + 12;
    });

    // Grand 3D Skyline Centerpiece
    const exCam = {
      yaw: ISO_CAM.yaw + (opts.orbitYaw || 0),
      pitch: clamp(ISO_CAM.pitch + (opts.orbitPitch || 0), 0.22, 1.30),
      zoom: 1.0,
      panX: 0,
      panY: 0
    };
    const artRect = finaleArtRect(ratio);
    drawSkyline(ctx, W, H, f, snap, exCam, 1, {
      mode: 'poster',
      spotTool: opts.spotTool || '',
      spotColor: opts.spotColor || '',
      pkLabel: opts.pkLabel || '',
      artRect,
      rm: true
    }, 0, true, new Map());

    // Subtle collector starlight accents around the 3D skyline
    drawTwinkleStar(ctx, W * (artRect.x + artRect.w * 0.84), H * (artRect.y + artRect.h * 0.18), 11, ACCENT_PEAK_HEX, 0.72);
    drawTwinkleStar(ctx, W * (artRect.x + artRect.w * 0.16), H * (artRect.y + artRect.h * 0.26), 7, f.fg, 0.45);

    // Bottom edge-to-edge tool spectrum bar + icons + colophon
    const tools = content.tools || [];
    const by = H - pad - 54;
    let bx = pad;
    const bw = W - pad * 2 - Math.max(0, tools.length - 1) * 4;
    tools.forEach((/** @type {any} */ tItem) => {
      const sw = (bw * tItem.pct) / 100;
      ctx.fillStyle = visibleVendorColor(tItem.color, f);
      ctx.fillRect(bx, by, sw, 4);
      bx += sw + 4;
    });
    let lx = pad;
    const ly = by + 44;
    ctx.font = `500 22px ${sans}`;
    tools.forEach((/** @type {any} */ tItem) => {
      const col = visibleVendorColor(tItem.color, f);
      const hasIco = !tItem.isOther && drawBrandIconCanvas(ctx, tItem.id, false, lx + 10, ly - 7, 20, col, 0.92);
      if (!hasIco) {
        ctx.fillStyle = col;
        ctx.beginPath();
        ctx.arc(lx + 7, ly - 7, 6, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillStyle = f.mu;
      const lbl = `${tItem.displayLabel} ${tItem.pct}%`;
      ctx.fillText(lbl, lx + 26, ly);
      lx += ctx.measureText(lbl).width + 42;
    });
    if (content.territoryNote) {
      ctx.fillStyle = f.mu;
      ctx.font = `400 20px ${mono}`;
      ctx.fillText(content.territoryNote, lx + 8, ly - 1);
    }
    ctx.fillStyle = f.mu;
    ctx.font = `600 21px ${mono}`;
    ctx.textAlign = 'right';
    ctx.fillText(`TOKEN MONITOR · ${content.colophonRight}`, W - pad, ly);
    ctx.textAlign = 'left';
    return canvas.toDataURL('image/png');
  }


  /** @param {number} count */
  function pickMatrixScale(count) {
    const steps = [1, 5, 10, 50, 100, 500, 1000, 5000, 10000];
    for (const s of steps) {
      if (Math.round(count / s) <= 320) return s;
    }
    return 10000;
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
    for (const mod of (snap.models || [])) {
      const v = resolveModelVendor(mod?.id || '');
      if (v) {
        const m = resolveIconMeta(v, true);
        if (m.file) getIconImage(m.file);
      }
    }
  }

  return {
    FINISHES,
    ISO_CAM,
    MONTH_EN,
    WD_CODES,
    ACCENT_PEAK_HEX,
    STORY_CHAPTER_MS,
    SEEN_STORAGE_PREFIX,
    HINT_STORAGE_KEY,
    CHAPTER_TITLES,
    clamp,
    lerp,
    hexToRgb,
    mixWhite,
    scaleRgb,
    rgba,
    defaultDuration,
    localizedWeekdayName,
    shortMonthDay,
    formatHour24,
    localizedMonthName,
    posterPeriodStamp,
    visibleVendorColor,
    pickMatrixScale,
    readStorage,
    writeStorage,
    vendorPres,
    usageChartsApi,
    resolveIconMeta,
    resolveModelVendor,
    iconsBaseUrl,
    getIconImage,
    preloadBrandIcons,
    drawBrandIconCanvas,
    drawTwinkleStar,
    drawSilkBg,
    fitBox,
    proj,
    inPoly,
    drawSkyline,
    renderDrum,
    finaleArtRect,
    renderFinalePng
  };
});
