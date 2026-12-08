// @ts-check
'use strict';

(function exposeRecapView(root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  /** @type {any} */
  const win = root;
  const api = factory();
  if (isNode) module.exports = api;
  if (win) win.TokenMonitorRecapView = api;
})(typeof window !== 'undefined' ? window : null, function createRecapViewApi() {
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

  /** @param {HTMLElement} root */
  function buildDomShell(root) {
    root.innerHTML = `
      <div class="dash-recap-shell" data-role="shell" data-finish="obsidian">
        <div class="recap-bar" data-role="topBar">
          <div class="recap-bar-grp">
            <div class="recap-seg" data-seg="range"><span class="recap-seg-thumb" aria-hidden="true"></span></div>
          </div>
          <div class="recap-top-prog" data-role="topProgress"></div>
          <div class="recap-bar-grp">
            <div class="recap-seg" data-seg="finish">
              <span class="recap-seg-thumb" aria-hidden="true"></span>
              <button type="button" data-finish="obsidian" aria-pressed="true"></button>
              <button type="button" data-finish="paper" aria-pressed="false"></button>
            </div>
            <button type="button" class="recap-toggle" data-act="hideProj" aria-pressed="false"></button>
          </div>
        </div>

        <div class="recap-empty is-off" data-role="empty">
          <h3 data-role="emptyTitle"></h3>
          <p data-role="emptyBody"></p>
        </div>

        <div class="recap-stage-wrap" data-role="stageWrap">
          <section class="recap-stage" data-role="stage" data-ratio="16:9" data-finish="obsidian">
            <canvas class="recap-bg-cv" data-role="bgCv"></canvas>
            <canvas class="recap-sky-cv" data-role="skyCv"></canvas>
            <canvas class="recap-fx-cv" data-role="fxCv"></canvas>
            <div class="recap-scrim" data-role="scrim" data-scrim="none"></div>
            <div class="recap-sheen"></div>
            <span class="recap-pmark recap-pmark-tl" aria-hidden="true">+</span>
            <span class="recap-pmark recap-pmark-tr" aria-hidden="true">+</span>
            <span class="recap-pmark recap-pmark-bl" aria-hidden="true">+</span>
            <span class="recap-pmark recap-pmark-br" aria-hidden="true">+</span>
            <div class="recap-view" data-role="artView">
              <div class="recap-brand">
                <div class="recap-mark"><span class="recap-sig" aria-hidden="true">Σ</span><span>Token Monitor</span></div>
                <span class="recap-chap-tag" data-role="stTag"></span>
              </div>
              <div class="recap-chaps" data-role="chapters"></div>
              <div class="recap-art-note" data-role="artNote" data-show="0"></div>
            </div>
          </section>
        </div>

        <footer class="recap-bottom" data-role="bottomBar">
          <div class="recap-rail is-active" data-role="storyRail">
            <div class="recap-nav-cluster">
              <button type="button" class="recap-ctl" data-act="prev"></button>
              <button type="button" class="recap-ctl is-primary" data-act="pause"></button>
              <button type="button" class="recap-ctl" data-act="next"></button>
            </div>
            <div class="recap-scrubber-col">
              <div class="recap-scrubber" data-role="stBars"></div>
              <div class="recap-key-hint" data-role="keyHint"></div>
            </div>
            <button type="button" class="recap-ctl is-skip" data-act="skipFinale"></button>
          </div>
          <div class="recap-rail" data-role="finaleRail">
            <div class="recap-frail-left">
              <button type="button" class="recap-ctl" data-act="replay"></button>
              <span class="recap-priv" data-role="privBadge"></span>
            </div>
            <div class="recap-actions">
              <div class="recap-seg" data-seg="ratio">
                <span class="recap-seg-thumb" aria-hidden="true"></span>
                <button type="button" data-ratio="16:9" aria-pressed="true">16:9</button>
                <button type="button" data-ratio="1:1" aria-pressed="false">1:1</button>
                <button type="button" data-ratio="4:5" aria-pressed="false">4:5</button>
              </div>
              <button type="button" class="recap-ctl" data-act="copy"></button>
              <button type="button" class="recap-ctl is-primary" data-act="save"></button>
              <span class="recap-export-status" data-role="exportStatus"></span>
            </div>
          </div>
        </footer>
      </div>
    `;
  }
  /** @param {any} options */
  function createRecapController(options) {
    const container = options.container;
    const model = options.model;
    buildDomShell(container);

    /** @param {string} role @returns {any} */
    const roleEl = (role) => container.querySelector(`[data-role="${role}"]`);
    const els = {
      shell: roleEl('shell'),
      topBar: roleEl('topBar'),
      topProgress: roleEl('topProgress'),
      empty: roleEl('empty'),
      emptyTitle: roleEl('emptyTitle'),
      emptyBody: roleEl('emptyBody'),
      stageWrap: roleEl('stageWrap'),
      bottomBar: roleEl('bottomBar'),
      storyRail: roleEl('storyRail'),
      finaleRail: roleEl('finaleRail'),
      stage: roleEl('stage'),
      bgCv: roleEl('bgCv'),
      skyCv: roleEl('skyCv'),
      fxCv: roleEl('fxCv'),
      scrim: roleEl('scrim'),
      artNote: roleEl('artNote'),
      stBars: roleEl('stBars'),
      stTag: roleEl('stTag'),
      chapters: roleEl('chapters'),
      keyHint: roleEl('keyHint'),
      privBadge: roleEl('privBadge'),
      exportStatus: roleEl('exportStatus'),
      rangeSeg: container.querySelector('[data-seg="range"]'),
      finishSeg: container.querySelector('[data-seg="finish"]'),
      ratioSeg: container.querySelector('[data-seg="ratio"]'),
      hideProjBtn: container.querySelector('[data-act="hideProj"]'),
      replayBtn: container.querySelector('[data-act="replay"]'),
      pauseBtn: container.querySelector('[data-act="pause"]'),
      prevBtn: container.querySelector('[data-act="prev"]'),
      nextBtn: container.querySelector('[data-act="next"]'),
      skipFinaleBtn: container.querySelector('[data-act="skipFinale"]'),
      copyBtn: container.querySelector('[data-act="copy"]'),
      saveBtn: container.querySelector('[data-act="save"]')
    };

    const st = {
      finish: options.defaultFinish === 'paper' ? 'paper' : 'obsidian',
      hideProjects: false,
      ratio: '16:9',
      requestedRangeId: '',
      chap: 0,
      chapId: 'prologue',
      chapElapsedMs: 0,
      chapEnterAt: performance.now(),
      paused: false,
      stageHover: false,
      hovInteract: false,
      ptrNx: 0.5,
      ptrNy: 0.5,
      activeEra: -1,
      lockEra: -1,
      activeWd: 2,
      dialHour: -1,
      dialProg: 1,
      riverIdx: -1,
      riverProg: 1,
      journeyToolId: '',
      journeyLockId: '',
      spotTool: '',
      lockSpot: '',
      hovDate: '',
      cam: { yaw: -0.14, pitch: 0.28, zoom: 0.98, panX: 0, panY: 0 },
      orbitYaw: 0,
      orbitPitch: 0,
      dragging: false,
      dragMoved: false,
      downAt: 0,
      vy: 0,
      vp: 0,
      wv: 1,
      active: false,
      rafId: 0,
      t0: performance.now(),
      lastTickNow: performance.now(),
      reduceMotion: Boolean(options.reduceMotion),
      locale: options.locale || 'en',
      currency: options.currency || 'USD',
      deviceId: 'all',
      historyRef: null,
      sessionsRef: /** @type {any[] | null} */ (null),
      projectsRef: /** @type {any[] | null} */ (null),
      deviceNamesRef: /** @type {Record<string, string> | undefined} */ (undefined),
      hasSessions: false,
      hasProjects: false,
      pendingRefresh: false,
      latestHistory: /** @type {any} */ (null),
      latestSessions: /** @type {any[] | null} */ (null),
      latestProjects: /** @type {any[] | null} */ (null),
      latestDeviceNames: /** @type {Record<string, string> | undefined} */ (undefined),
      detailKey: '',
      settingsKey: '',
      coldInitialized: false,
      hintDismissed: readStorage(HINT_STORAGE_KEY) === '1',
      snapshot: /** @type {any} */ (null)
    };

    /** @type {Map<string, any>} */
    const animMap = new Map();
    /** @type {any[]} */
    let skyTargets = [];

    /** @type {(k: string, p?: Record<string, unknown>) => string} */
    const t = (k, p) => options.t(k, p);
    const fmtTok = (/** @type {number} */ v) => options.formatTokens(v);
    const fmtDur = (/** @type {number} */ ms) => (options.formatDuration ? options.formatDuration(ms) : defaultDuration(ms));
    const fmtCost = (/** @type {number} */ usd, /** @type {number} */ unp) => options.formatCost(usd, unp);
    const fmtNum = (/** @type {number} */ v, maxFrac = 0) =>
      new Intl.NumberFormat(st.locale || 'en-US', { maximumFractionDigits: maxFrac }).format(Number(v) || 0);
    const isReducedMotion = () => Boolean(st.reduceMotion || window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);

    const dismissHint = () => {
      if (st.hintDismissed) return;
      st.hintDismissed = true;
      writeStorage(HINT_STORAGE_KEY, '1');
      els.keyHint?.classList.add('is-gone');
    };
    /** @param {string} rangeId */
    const hasSeenRange = (rangeId) => Boolean(rangeId && readStorage(`${SEEN_STORAGE_PREFIX}${rangeId}`) === '1');
    /** @param {string} rangeId */
    const markRangeSeen = (rangeId) => { if (rangeId) writeStorage(`${SEEN_STORAGE_PREFIX}${rangeId}`, '1'); };

    /** @template {keyof HTMLElementTagNameMap} K @param {K} tag @param {string} [cls] @param {string} [text] @returns {HTMLElementTagNameMap[K]} */
    function el(tag, cls, text) {
      const node = document.createElement(tag);
      if (cls) node.className = cls;
      if (text !== undefined) node.textContent = text;
      return node;
    }

    /** @template {HTMLElement} T @param {T} node @param {number} step @returns {T} */
    function setStagger(node, step) {
      node.style.setProperty('--stagger', String(step));
      return node;
    }

    /** @param {string} rawId @param {boolean} asModel @param {string} rawColor @param {any} f @param {string} [sizeCls] @param {number} [stagger] */
    function createBrandOrb(rawId, asModel, rawColor, f, sizeCls = '', stagger = 0) {
      const meta = resolveIconMeta(rawId, asModel);
      const col = visibleVendorColor(rawColor || ACCENT_PEAK_HEX, f);
      const orb = el('span', `recap-icon-orb${sizeCls ? ` ${sizeCls}` : ''}`);
      orb.style.setProperty('--vc', col);
      orb.style.setProperty('--stagger', String(stagger));
      if (meta.id) {
        const mark = el('span', `recap-orb-mark row-icon row-icon-${meta.id}${asModel ? ' model-icon' : ''}`);
        mark.setAttribute('aria-hidden', 'true');
        orb.appendChild(mark);
      } else {
        orb.appendChild(el('span', 'recap-orb-fallback', (rawId || 'AI').slice(0, 2).toUpperCase()));
      }
      orb.appendChild(el('span', 'recap-orb-glint', '✦'));
      return orb;
    }

    /** @param {string} rawId @param {boolean} asModel @param {string} rawColor @param {any} f */
    function createInlineBrandMark(rawId, asModel, rawColor, f) {
      const meta = resolveIconMeta(rawId, asModel);
      const col = visibleVendorColor(rawColor || ACCENT_PEAK_HEX, f);
      if (meta.id) {
        const mark = el('span', `recap-mini-icon row-icon row-icon-${meta.id}${asModel ? ' model-icon' : ''}`);
        mark.style.setProperty('--vc', col);
        mark.setAttribute('aria-hidden', 'true');
        return mark;
      }
      const dot = el('span', 'recap-mini-dot');
      dot.style.backgroundColor = col;
      return dot;
    }

    /** @param {HTMLElement} parent @param {string} value @param {string} label @param {number} [stagger] */
    function addHairlineStat(parent, value, label, stagger = 0) {
      const item = setStagger(el('div', 'recap-hstat'), stagger);
      item.append(el('div', 'recap-hstat-v', value), el('div', 'recap-hstat-k', label));
      parent.appendChild(item);
      return item;
    }

    /** @param {HTMLElement | null} seg */
    function moveThumb(seg) {
      if (!seg) return;
      const th = /** @type {HTMLElement | null} */ (seg.querySelector('.recap-seg-thumb'));
      const act = /** @type {HTMLElement | null} */ (seg.querySelector('[aria-pressed="true"]'));
      if (!th || !act) return;
      th.style.width = `${act.offsetWidth}px`;
      th.style.transform = `translateX(${act.offsetLeft}px)`;
    }

    function moveAllThumbs() {
      moveThumb(els.rangeSeg);
      moveThumb(els.finishSeg);
      moveThumb(els.ratioSeg);
    }

    function applyFinish() {
      const f = FINISHES[st.finish === 'paper' ? 'paper' : 'obsidian'];
      if (els.shell) els.shell.setAttribute('data-finish', f.id);
      els.stage.setAttribute('data-finish', f.id);
      const s = els.stage.style;
      s.setProperty('--p-bg', f.bg);
      s.setProperty('--p-fg', f.fg);
      s.setProperty('--p-mu', f.mu);
      s.setProperty('--p-line', f.line);
      s.setProperty('--p-rim', f.rim);
      s.setProperty('--p-scrim-a', f.scrimA);
      s.setProperty('--p-scrim-b', f.scrimB);
    }
    /** @param {string} id */
    function vendorColorForId(id) {
      if (typeof options.vendorColor === 'function') {
        const c = options.vendorColor(id);
        if (c) return c;
      }
      const cols = vendorPres()?.vendorColors?.();
      return cols?.[id] || ACCENT_PEAK_HEX;
    }

    /** @param {string} chapId @param {any} snap */
    function chapterSpec(chapId, snap) {
      const pkPan = Number.isFinite(snap?.peakFocusPanX) ? snap.peakFocusPanX : 0;
      if (chapId === 'prologue') {
        return {
          sky: true,
          mode: 'wave',
          hidePin: true,
          scrim: 'top',
          artRect: { x: 0.04, y: 0.46, w: 0.92, h: 0.50 },
          cam: { yaw: -0.14, pitch: 0.28, zoom: 0.98, panX: 0, panY: 0 }
        };
      }
      if (chapId === 'rhythm') {
        return {
          sky: true,
          mode: 'weekday',
          hidePin: true,
          scrim: 'left',
          artRect: { x: 0.39, y: 0.13, w: 0.58, h: 0.80 },
          cam: { yaw: 0.08, pitch: 1.28, zoom: 1.04, panX: 0, panY: 0 }
        };
      }
      if (chapId === 'bossFight') {
        return {
          sky: true,
          mode: 'streak',
          hidePin: false,
          scrim: 'left',
          artRect: { x: 0.41, y: 0.11, w: 0.56, h: 0.82 },
          cam: { yaw: -0.34, pitch: 0.40, zoom: 1.42, panX: pkPan, panY: 0 }
        };
      }
      if (chapId === 'finale') {
        return {
          sky: true,
          mode: 'poster',
          hidePin: false,
          scrim: st.ratio === '16:9' ? 'left' : 'top',
          artRect: finaleArtRect(st.ratio),
          cam: ISO_CAM
        };
      }
      return {
        sky: false,
        mode: 'poster',
        hidePin: true,
        scrim: 'none',
        artRect: { x: 0.04, y: 0.22, w: 0.92, h: 0.56 },
        cam: ISO_CAM
      };
    }

    /** @param {any} p @param {number} idx */
    function projectDisplayName(p, idx) {
      if (!p) return '';
      if (p.isOther) return t('dashboard.recap.otherProjectsLabel', { count: p.otherCount });
      if (st.hideProjects) return t('dashboard.recap.maskedProject', { letter: String.fromCharCode(65 + (idx % 26)) });
      return p.name;
    }

    /** @param {any} d @param {number} idx */
    function deviceDisplayName(d, idx) {
      if (!d) return '';
      if (st.hideProjects) return t('dashboard.recap.maskedMachine', { num: idx + 1 });
      return d.name;
    }

    /** @param {any} snap */
    function archetypeTitle(snap) {
      /** @type {Record<string, string>} */
      const map = {
        conductor: 'dashboard.recap.archConductorTitle',
        architect: 'dashboard.recap.archArchitectTitle',
        relentless: 'dashboard.recap.archRelentlessTitle',
        burst: 'dashboard.recap.archBurstTitle',
        purist: 'dashboard.recap.archPuristTitle',
        polyglot: 'dashboard.recap.archPolyglotTitle',
        explorer: 'dashboard.recap.archExplorerTitle'
      };
      return t(map[snap.archetypeId] || map.explorer);
    }

    /** @param {any} snap */
    function archetypeSummaryText(snap) {
      const topTool = snap.tools.find((/** @type {any} */ x) => !x.isOther) || snap.tools[0];
      switch (snap.archetypeId) {
        case 'conductor':
          if (snap.maxConcurrentSessions >= 4) {
            return t('dashboard.recap.archConductorSummary', {
              count: snap.maxConcurrentSessions,
              tools: Math.max(1, snap.activeClientCount),
              multiDays: snap.multiToolDays
            });
          }
          return t('dashboard.recap.archConductorSummaryMulti', {
            tools: Math.max(1, snap.activeClientCount),
            multiDays: snap.multiToolDays,
            streak: snap.longestStreak
          });
        case 'architect':
          return t('dashboard.recap.archArchitectSummary', {
            cachePct: snap.cacheHitPct,
            reuse: snap.cacheReuseFactor,
            tokens: fmtTok(snap.totalTokens)
          });
        case 'relentless':
          return t('dashboard.recap.archRelentlessSummary', {
            perWeek: snap.daysPerWeek,
            days: snap.activeDays,
            streak: snap.longestStreak
          });
        case 'burst':
          return t('dashboard.recap.archBurstSummary', {
            daysToHalf: snap.daysToHalf,
            ratio: snap.peak?.multiplier || 1,
            peakDate: snap.peak ? shortMonthDay(snap.peak.date, st.locale) : ''
          });
        case 'purist':
          return t('dashboard.recap.archPuristSummary', {
            tool: topTool?.label || t('dashboard.recap.otherTools'),
            pct: topTool?.pct || 100,
            days: snap.activeDays
          });
        case 'polyglot':
          return t('dashboard.recap.archPolyglotSummary', {
            tools: Math.max(1, snap.activeClientCount),
            topTool: topTool?.label || t('dashboard.recap.otherTools'),
            pct: topTool?.pct || 0,
            days: snap.activeDays
          });
        default: {
          const topValue = snap.topModel?.label || topTool?.label || fmtTok(snap.totalTokens);
          return t('dashboard.recap.archExplorerSummary', { days: snap.activeDays, topValue });
        }
      }
    }

    /** @param {string} id @param {any} snap */
    function finaleTileEntry(id, snap) {
      switch (id) {
        case 'agentHours': return { id, label: t('dashboard.recap.tile.agentHours'), value: `${fmtNum(snap.agentHours)}h` };
        case 'turns': return { id, label: t('dashboard.recap.tile.turns'), value: fmtNum(snap.messages) };
        case 'sessions': return { id, label: t('dashboard.recap.tile.sessions'), value: fmtNum(snap.sessionCount) };
        case 'tools': return { id, label: t('dashboard.recap.tile.tools'), value: String(Math.max(1, snap.activeClientCount)) };
        case 'streak': return { id, label: t('dashboard.recap.tile.streak'), value: `${snap.longestStreak}d` };
        case 'daysPerWeek': return { id, label: t('dashboard.recap.tile.daysPerWeek'), value: String(snap.daysPerWeek) };
        case 'apiValue': return { id, label: t('dashboard.recap.tile.apiValue'), value: fmtCost(snap.totalCost, snap.unpricedTokens) };
        case 'cacheHit': return { id, label: t('dashboard.recap.tile.cacheHit'), value: `${snap.cacheHitPct}%` };
        case 'models': return { id, label: t('dashboard.recap.tile.models'), value: String(snap.modelCount) };
        case 'parallel': return { id, label: t('dashboard.recap.tile.parallel'), value: `×${snap.maxConcurrentSessions}` };
        case 'longestRun': return { id, label: t('dashboard.recap.tile.longestRun'), value: fmtDur(snap.longestContinuousMs) };
        case 'peakHour': return { id, label: t('dashboard.recap.tile.peakHour'), value: formatHour24(snap.peakHour) };
        case 'tokensPerTurn': return { id, label: t('dashboard.recap.tile.tokensPerTurn'), value: fmtTok(snap.tokensPerMessage) };
        case 'peakDay': return { id, label: t('dashboard.recap.tile.peakDay'), value: snap.peak ? fmtTok(snap.peak.tokens) : '—' };
        case 'busiestMonth':
          return {
            id,
            label: t('dashboard.recap.tile.busiestMonth'),
            value: snap.busiestMonth ? localizedMonthName(snap.busiestMonth.month, st.locale, 'short') : '—'
          };
        default: return { id: 'activeDays', label: t('dashboard.recap.tile.activeDays'), value: String(snap.activeDays) };
      }
    }

    /** @param {any} snap */
    function buildHighlightText(snap) {
      const hl = snap.bestHighlight;
      if (!hl) return '';
      /** @type {Record<string, () => string>} */
      const map = {
        workYears: () => t('dashboard.recap.hl.workYears', { val: fmtNum(hl.value, 1) }),
        agentHoursPerDay: () => t('dashboard.recap.hl.agentHoursPerDay', { val: fmtNum(hl.value, 1) }),
        contextPerTurn: () => t('dashboard.recap.hl.contextPerTurn', { val: fmtTok(hl.value) }),
        readToWrite: () => t('dashboard.recap.hl.readToWrite', { val: fmtNum(hl.value, 1) }),
        peakShare: () => t('dashboard.recap.hl.peakShare', { val: fmtNum(hl.value, 1) }),
        workDays: () => t('dashboard.recap.hl.workDays', { val: fmtNum(hl.value) }),
        messages: () => t('dashboard.recap.hl.messages', { val: fmtNum(hl.value) }),
        cacheHit: () => t('dashboard.recap.hl.cacheHit', { val: fmtNum(hl.value) }),
        activeDays: () => t('dashboard.recap.hl.activeDays', { val: fmtNum(hl.value) })
      };
      return (map[hl.kind] || map.activeDays)();
    }

    /** @param {any} item */
    function formatStampLabel(item) {
      const val = item.value;
      /** @type {Record<string, () => string>} */
      const map = {
        streak200: () => t('dashboard.recap.stamp.streak200'),
        streak100: () => t('dashboard.recap.stamp.streak100'),
        streak30: () => t('dashboard.recap.stamp.streak30'),
        streak7: () => t('dashboard.recap.stamp.streak7'),
        parallelAgents: () => t('dashboard.recap.stamp.parallelAgents', { val }),
        billionDay: () => t('dashboard.recap.stamp.billionDay'),
        hundredMDay: () => t('dashboard.recap.stamp.hundredMDay'),
        tenMDay: () => t('dashboard.recap.stamp.tenMDay'),
        nightOwl: () => t('dashboard.recap.stamp.nightOwl'),
        earlyBird: () => t('dashboard.recap.stamp.earlyBird'),
        cache90: () => t('dashboard.recap.stamp.cache90', { val }),
        cache70: () => t('dashboard.recap.stamp.cache70', { val }),
        polyglotTools: () => t('dashboard.recap.stamp.polyglotTools', { val }),
        multiMachine: () => t('dashboard.recap.stamp.multiMachine', { val }),
        cadence: () => t('dashboard.recap.stamp.cadence', { val }),
        activeDays: () => t('dashboard.recap.stamp.activeDays', { val }),
        topModel: () => t('dashboard.recap.stamp.topModel', { val, model: item.label || '' })
      };
      return (map[item.id] || (() => item.id))();
    }

    /** @param {any} snap */
    function buildFinaleContent(snap) {
      const slotIds = Array.isArray(snap.finaleTileIds) && snap.finaleTileIds.length
        ? snap.finaleTileIds
        : model.buildFinaleTileSlots(snap);
      const tiles = slotIds.slice(0, 6).map((/** @type {string} */ id) => finaleTileEntry(id, snap));
      const stamps = (snap.earnedStamps || []).slice(0, 4).map((/** @type {any} */ item) => ({
        id: item.id,
        label: formatStampLabel(item),
        acc: Boolean(item.acc)
      }));
      const tools = (snap.tools || []).map((/** @type {any} */ item) => ({
        ...item,
        displayLabel: item.isOther ? t('dashboard.recap.otherTools') : item.label
      }));
      let territoryNote = '';
      if (snap.deviceCount > 1 && snap.projectCount > 0) {
        territoryNote = t('dashboard.recap.finaleFleetSummary', { devices: snap.deviceCount, projects: snap.projectCount });
      } else if (snap.projectCount > 0) {
        territoryNote = t('dashboard.recap.finaleProjSummary', { projects: snap.projectCount });
      }
      return {
        periodStamp: posterPeriodStamp(snap),
        archetypeTitle: archetypeTitle(snap),
        archetypeSummary: archetypeSummaryText(snap),
        heroValue: fmtTok(snap.totalTokens),
        heroUnit: t('dashboard.recap.tokensUnit'),
        tiles,
        highlightText: buildHighlightText(snap),
        stamps,
        tools,
        territoryNote,
        colophonRight: t('dashboard.recap.colophonRight')
      };
    }

    function syncErasUi() {
      container.querySelectorAll('.recap-era-btn').forEach((/** @type {any} */ btn) => {
        const idx = Number(btn.dataset.era);
        btn.classList.toggle('is-act', idx === st.activeEra);
        btn.setAttribute('aria-pressed', String(idx === st.lockEra));
      });
    }

    function syncWeekdaysUi() {
      container.querySelectorAll('.recap-wd-btn').forEach((/** @type {any} */ btn) => {
        const wd = Number(btn.dataset.wd);
        btn.classList.toggle('is-act', wd === st.activeWd);
        btn.setAttribute('aria-pressed', String(wd === st.activeWd));
      });
      const note = roleEl('wdNote');
      if (note && st.snapshot?.weekdays?.[st.activeWd]) {
        const row = st.snapshot.weekdays[st.activeWd];
        const deltaStr = `${row.deltaPct >= 0 ? '+' : ''}${row.deltaPct}%`;
        note.textContent = `${localizedWeekdayName(row.row, st.locale)} · ${fmtTok(row.tokens)} (${deltaStr})`;
      }
    }

    /** @param {number} count */
    function pickMatrixScale(count) {
      const steps = [1, 5, 10, 50, 100, 500, 1000, 5000, 10000];
      for (const s of steps) {
        if (Math.round(count / s) <= 320) return s;
      }
      return 10000;
    }
    /** @param {CanvasRenderingContext2D} ctx @param {number} w @param {number} h @param {any} f @param {any} snap @param {number} prog @param {number} scrubHour @param {number} now @param {boolean} rm */
    function drawClockDial(ctx, w, h, f, snap, prog, scrubHour, now, rm) {
      ctx.clearRect(0, 0, w, h);
      const cx = w * 0.5;
      const cy = h * 0.5;
      const R = Math.min(w, h) * 0.37;
      const innerR = R * 0.52;
      const p = clamp(prog, 0, 1);
      const activeH = scrubHour >= 0 ? scrubHour : snap.peakHour;
      const maxPct = Math.max(0.1, ...(snap.hours || []).map((/** @type {any} */ x) => x.pct));
      const accRgb = hexToRgb(ACCENT_PEAK_HEX);

      // Continuous sweeping astrolabe radar cone
      const sweepAng = rm
        ? ((snap.peakHour / 24) * Math.PI * 2 - Math.PI / 2)
        : (((now * 0.00055) % (Math.PI * 2)) - Math.PI / 2);
      if (!rm && p > 0.4) {
        for (let k = 0; k < 14; k += 1) {
          const a0 = sweepAng - k * 0.042;
          const a1 = sweepAng - (k + 1) * 0.042;
          ctx.beginPath();
          ctx.moveTo(cx, cy);
          ctx.arc(cx, cy, R + 12, a1, a0);
          ctx.closePath();
          ctx.fillStyle = rgba(accRgb, (1 - k / 14) * (f.light ? 0.075 : 0.095));
          ctx.fill();
        }
      }

      // Outer hairlines & 4-hour peak arc
      ctx.strokeStyle = rgba(f.lr, 0.12);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(cx, cy, R + 12, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx, cy, innerR - 4, 0, Math.PI * 2);
      ctx.strokeStyle = rgba(f.lr, 0.08);
      ctx.stroke();

      const arcA0 = ((snap.peakHour - 2) / 24) * Math.PI * 2 - Math.PI / 2;
      const arcA1 = ((snap.peakHour + 2) / 24) * Math.PI * 2 - Math.PI / 2;
      ctx.strokeStyle = rgba(accRgb, 0.85 * p);
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(cx, cy, R + 12, arcA0, arcA1);
      ctx.stroke();

      for (let i = 0; i < 24; i += 1) {
        const ang = (i / 24) * Math.PI * 2 - Math.PI / 2;
        const lp = clamp((p - (i / 24) * 0.32) / 0.68, 0, 1);
        const ease = 1 - Math.pow(1 - lp, 3);
        const hr = snap.hours[i] || { h: i, pct: 0, sessions: 0 };
        const val = hr.pct / maxPct;
        let diffSweep = Math.abs(((ang - sweepAng + Math.PI * 3) % (Math.PI * 2)) - Math.PI);
        const sweepBoost = !rm && diffSweep < 0.35 ? (1 - diffSweep / 0.35) * 0.45 : 0;
        const spokeLen = (7 + Math.pow(val, 0.78) * (R - innerR - 7)) * ease;
        const dist = Math.min(Math.abs(i - snap.peakHour), 24 - Math.abs(i - snap.peakHour));
        const inPeakBand = dist <= 2 && hr.pct > 0;
        const isAct = i === activeH;
        const x0 = cx + Math.cos(ang) * innerR;
        const y0 = cy + Math.sin(ang) * innerR;
        const x1 = cx + Math.cos(ang) * (innerR + spokeLen);
        const y1 = cy + Math.sin(ang) * (innerR + spokeLen);

        ctx.strokeStyle = isAct
          ? ACCENT_PEAK_HEX
          : (inPeakBand ? rgba(accRgb, clamp(0.75 + sweepBoost * 0.25, 0, 1)) : rgba(f.lr, clamp((f.light ? 0.28 : 0.26) + sweepBoost * 0.5, 0, 0.92)));
        ctx.lineWidth = isAct ? 4.5 : (2.6 + sweepBoost * 1.4);
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        ctx.stroke();

        if (i % 6 === 0) {
          ctx.fillStyle = i === 0 ? ACCENT_PEAK_HEX : f.mu;
          ctx.font = '600 10px ui-monospace,SFMono-Regular,Menlo,monospace';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(String(i).padStart(2, '0'), cx + Math.cos(ang) * (R + 23), cy + Math.sin(ang) * (R + 23));
        }
      }

      const cur = snap.hours[activeH] || { h: activeH, pct: 0, sessions: 0 };
      ctx.textAlign = 'center';
      ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = f.fg;
      ctx.font = '600 24px -apple-system,sans-serif';
      ctx.fillText(formatHour24(cur.h), cx, cy - 2);
      ctx.fillStyle = ACCENT_PEAK_HEX;
      ctx.font = '600 10.5px ui-monospace,Menlo,monospace';
      ctx.fillText(t('dashboard.recap.dialCenterMeta', { pct: cur.pct, sessions: cur.sessions }), cx, cy + 17);
      ctx.textAlign = 'left';
    }

    /** @param {CanvasRenderingContext2D} ctx @param {number} w @param {number} h @param {any} f @param {any} snap @param {number} prog @param {number} scrubIdx @param {string} [spotToolId] */
    function drawRiverCanvas(ctx, w, h, f, snap, prog, scrubIdx, spotToolId = '') {
      ctx.clearRect(0, 0, w, h);
      const river = snap.monthlyRiver;
      if (!river?.hasRiver) return;
      const months = river.months;
      const tools = river.tools;
      const nM = months.length;
      const padL = 12;
      const padR = 12;
      const padT = 22;
      const padB = 20;
      const cw = w - padL - padR;
      const ch = h - padT - padB;
      const ease = 1 - Math.pow(1 - clamp(prog, 0, 1), 2.5);

      const layers = tools.map((/** @type {any} */ tool, /** @type {number} */ ti) => ({
        id: tool.id,
        color: visibleVendorColor(tool.color, f),
        pts: months.map((/** @type {any} */ row, /** @type {number} */ mi) => {
          const x = padL + (mi / Math.max(1, nM - 1)) * cw;
          let y0Pct = 0;
          for (let k = 0; k < ti; k += 1) y0Pct += row.shares[k] || 0;
          const y1Pct = y0Pct + (row.shares[ti] || 0);
          return { x, y0: padT + ch * (1 - y0Pct / 100), y1: padT + ch * (1 - y1Pct / 100) };
        })
      }));

      const hasSpot = Boolean(spotToolId && layers.some((/** @type {any} */ l) => l.id === spotToolId));
      ctx.save();
      ctx.beginPath();
      ctx.rect(padL, 0, cw * ease + 2, h);
      ctx.clip();
      layers.forEach((/** @type {any} */ layer, /** @type {number} */ li) => {
        ctx.beginPath();
        ctx.moveTo(layer.pts[0].x, layer.pts[0].y1);
        for (let i = 0; i < nM - 1; i += 1) {
          const mx = (layer.pts[i].x + layer.pts[i + 1].x) * 0.5;
          ctx.bezierCurveTo(mx, layer.pts[i].y1, mx, layer.pts[i + 1].y1, layer.pts[i + 1].x, layer.pts[i + 1].y1);
        }
        ctx.lineTo(layer.pts[nM - 1].x, layer.pts[nM - 1].y0);
        for (let i = nM - 1; i > 0; i -= 1) {
          const mx = (layer.pts[i].x + layer.pts[i - 1].x) * 0.5;
          ctx.bezierCurveTo(mx, layer.pts[i].y0, mx, layer.pts[i - 1].y0, layer.pts[i - 1].x, layer.pts[i - 1].y0);
        }
        ctx.closePath();
        const rgb = hexToRgb(layer.color);
        let alpha = li <= 1 ? (f.light ? 0.72 : 0.64) : (f.light ? 0.48 : 0.38);
        if (hasSpot) alpha = layer.id === spotToolId ? (f.light ? 0.88 : 0.86) : alpha * 0.2;
        ctx.fillStyle = rgba(rgb, alpha);
        ctx.fill();
        ctx.strokeStyle = rgba(rgb, hasSpot && layer.id === spotToolId ? 0.95 : 0.45);
        ctx.lineWidth = hasSpot && layer.id === spotToolId ? 1.8 : 1;
        ctx.stroke();
      });
      ctx.restore();

      const crossIdx = river.crossoverIndex;
      if (crossIdx >= 0 && crossIdx < nM) {
        const cxPos = padL + (crossIdx / Math.max(1, nM - 1)) * cw;
        ctx.strokeStyle = rgba(f.lr, 0.55);
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(cxPos, padT - 4);
        ctx.lineTo(cxPos, padT + ch);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = f.fg;
        ctx.font = '600 9.5px ui-monospace,Menlo,monospace';
        ctx.textAlign = 'center';
        const mShort = localizedMonthName(months[crossIdx].month, st.locale, 'short').toUpperCase();
        ctx.fillText(t('dashboard.recap.riverPin', { month: mShort }), clamp(cxPos, 54, w - 54), padT - 9);
      }
      if (scrubIdx >= 0 && scrubIdx < nM && scrubIdx !== crossIdx) {
        const sx = padL + (scrubIdx / Math.max(1, nM - 1)) * cw;
        ctx.strokeStyle = f.fg;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(sx, padT);
        ctx.lineTo(sx, padT + ch);
        ctx.stroke();
      }
      ctx.font = '500 9.5px ui-monospace,Menlo,monospace';
      ctx.textAlign = 'center';
      months.forEach((/** @type {any} */ row, /** @type {number} */ idx) => {
        if (nM > 8 && idx % 2 === 1 && idx !== nM - 1 && idx !== scrubIdx && idx !== crossIdx) return;
        const x = padL + (idx / Math.max(1, nM - 1)) * cw;
        ctx.fillStyle = idx === (scrubIdx >= 0 ? scrubIdx : crossIdx) ? f.fg : f.mu;
        ctx.fillText(MONTH_EN[clamp(Number(row.month.slice(5, 7)) - 1, 0, 11)], x, h - 5);
      });
      ctx.textAlign = 'left';
    }

    /** @param {CanvasRenderingContext2D} ctx @param {number} cx @param {number} cy @param {number} progress @param {number} maxR @param {string} color */
    function drawShockwave(ctx, cx, cy, progress, maxR, color) {
      if (progress <= 0 || progress >= 1) return;
      const ease = 1 - Math.pow(1 - progress, 3);
      const r = 18 + ease * maxR;
      const alpha = (1 - progress) * 0.55;
      ctx.save();
      ctx.strokeStyle = rgba(hexToRgb(color), alpha);
      ctx.lineWidth = Math.max(1, (1 - progress) * 3.2);
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    /** @param {CanvasRenderingContext2D} ctx @param {number} w @param {number} h @param {any} f @param {any} snap @param {string} cid @param {number} now @param {boolean} rm */
    function drawStageFx(ctx, w, h, f, snap, cid, now, rm) {
      ctx.clearRect(0, 0, w, h);
      if (!snap?.hasData) return;
      const elapsed = rm ? 10 : Math.max(0, (now - st.chapEnterAt) * 0.001);
      const tSec = rm ? 1.5 : (now - st.t0) * 0.001;
      const accRgb = hexToRgb(ACCENT_PEAK_HEX);
      const pxShift = rm ? 0 : (st.ptrNx - 0.5) * 22;
      const pyShift = rm ? 0 : (st.ptrNy - 0.5) * 14;

      // 1. Prologue: Radial supernova shockwaves + radiating starlight rays behind hero & burst orbs
      if (cid === 'prologue') {
        const cx = w * 0.5;
        const cy = h * 0.28;
        if (!rm) {
          drawShockwave(ctx, cx, cy, clamp(elapsed / 1.15, 0, 1), w * 0.34, ACCENT_PEAK_HEX);
          drawShockwave(ctx, cx, cy, clamp((elapsed - 0.18) / 1.25, 0, 1), w * 0.44, f.fg);
        }
        const tools = (snap.tools || []).filter((/** @type {any} */ x) => !x.isOther);
        for (let i = 0; i < 14; i += 1) {
          const ang = (i / 14) * Math.PI * 2 + (rm ? 0 : tSec * 0.14);
          const dist = w * (0.16 + (i % 3) * 0.12) + Math.sin(tSec * 1.4 + i) * 10;
          const sx = cx + Math.cos(ang) * dist + pxShift * 0.5;
          const sy = cy + Math.sin(ang) * dist * 0.48 + pyShift * 0.5;
          const col = tools.length ? visibleVendorColor(tools[i % tools.length].color, f) : ACCENT_PEAK_HEX;
          const tw = 0.25 + 0.75 * Math.pow(0.5 + 0.5 * Math.sin(tSec * 2.8 + i * 1.7), 3);
          drawTwinkleStar(ctx, sx, sy, 3.8 + (i % 3) * 1.6, col, tw * clamp(elapsed / 0.6, 0, 1));
        }
        return;
      }

      // 2. Agent Time: High-speed hyperspace parallel comet streams + racing icons + flying sparks
      if (cid === 'agentTime') {
        const lanes = clamp(Math.max(3, snap.maxConcurrentSessions || 3), 3, 6);
        const tools = (snap.tools || []).filter((/** @type {any} */ x) => !x.isOther);
        const leftBound = w * 0.43;
        const rightBound = w * 0.96;
        const spanW = rightBound - leftBound;
        const dailyH = Math.max(0.4, snap.agentHoursPerActiveDay || 1);
        const maxScale = Math.max(24, dailyH * 1.14);
        const wallX = leftBound + (24 / maxScale) * spanW;

        ctx.strokeStyle = rgba(f.lr, 0.28);
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 5]);
        ctx.beginPath();
        ctx.moveTo(wallX, h * 0.14);
        ctx.lineTo(wallX, h * 0.86);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = f.mu;
        ctx.font = '600 10px ui-monospace,Menlo,monospace';
        ctx.textAlign = wallX > w * 0.78 ? 'right' : 'left';
        ctx.fillText(t('dashboard.recap.lanesWallRef'), wallX > w * 0.78 ? wallX - 8 : wallX + 8, h * 0.13);
        ctx.textAlign = 'left';

        for (let i = 0; i < lanes; i += 1) {
          const y = h * (0.22 + (i / Math.max(1, lanes - 1)) * 0.56);
          const tl = tools.length ? tools[i % tools.length] : null;
          const col = tl ? visibleVendorColor(tl.color, f) : ACCENT_PEAK_HEX;
          const rgb = hexToRgb(col);
          const p = clamp((elapsed - i * 0.09) / 0.85, 0, 1);
          const ease = 1 - Math.pow(1 - p, 3);
          const reach = clamp((dailyH / maxScale) * (1 - i * 0.05), 0.34, 0.96);
          const drift = rm ? 0 : Math.sin(tSec * 1.7 + i * 1.6) * 14;
          const headX = leftBound + spanW * reach * ease + drift;

          ctx.strokeStyle = rgba(f.lr, 0.07);
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(leftBound, y);
          ctx.lineTo(rightBound, y);
          ctx.stroke();

          const grad = ctx.createLinearGradient(leftBound, y, headX, y);
          grad.addColorStop(0, rgba(rgb, 0.05));
          grad.addColorStop(0.65, rgba(rgb, f.light ? 0.56 : 0.64));
          grad.addColorStop(1, rgba(rgb, 1));
          ctx.strokeStyle = grad;
          ctx.lineWidth = i === 0 ? 5.2 : 3.2;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(leftBound, y);
          ctx.lineTo(headX, y);
          ctx.stroke();

          // Trailing sparks along comet wake
          if (!rm) {
            for (let s = 0; s < 3; s += 1) {
              const u = ((tSec * 1.3 + i * 0.37 + s * 0.33) % 1);
              const sx = headX - u * Math.min(180, headX - leftBound);
              const sy = y + Math.sin(u * 9 + i + s) * 8;
              drawTwinkleStar(ctx, sx, sy, 3.6 * (1 - u), col, (1 - u) * 0.85 * p);
            }
          }

          const glow = ctx.createRadialGradient(headX, y, 2, headX, y, 30);
          glow.addColorStop(0, rgba(rgb, f.light ? 0.34 : 0.52));
          glow.addColorStop(1, rgba(rgb, 0));
          ctx.fillStyle = glow;
          ctx.beginPath();
          ctx.arc(headX, y, 30, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = rgba(rgb, 0.72 * p);
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.arc(headX, y, 16, 0, Math.PI * 2);
          ctx.stroke();
          if (tl) drawBrandIconCanvas(ctx, tl.id, false, headX, y, 22, col, 0.98 * p);
          const tw = 0.4 + 0.6 * Math.abs(Math.sin(tSec * 3.4 + i * 1.9));
          drawTwinkleStar(ctx, headX + 18, y - 13, 6, col, tw * p);
        }
        ctx.fillStyle = f.mu;
        ctx.font = '600 10.5px ui-monospace,Menlo,monospace';
        ctx.fillText(t('dashboard.recap.lanesDailyPace', { hours: fmtNum(dailyH, 1) }), leftBound, h * 0.90);
        return;
      }

      // 3. Conversation: Radial Supernova Shockwave + 240 Cursor-Reactive Starfield
      if (cid === 'conversation') {
        if (!rm) {
          drawShockwave(ctx, w * 0.5, h * 0.44, clamp(elapsed / 1.1, 0, 1), w * 0.38, ACCENT_PEAK_HEX);
          drawShockwave(ctx, w * 0.5, h * 0.44, clamp((elapsed - 0.2) / 1.2, 0, 1), w * 0.48, f.fg);
        }
        const scale = pickMatrixScale(Math.max(1, snap.messages || 1));
        const count = clamp(Math.round(Math.max(1, snap.messages) / scale), 64, 240);
        const p = clamp(elapsed / 0.95, 0, 1);
        const mx = w * st.ptrNx;
        const my = h * st.ptrNy;
        for (let i = 0; i < count; i += 1) {
          const a = i * 2.3999632;
          const rad = Math.sqrt((i + 0.5) / count);
          const burst = 0.25 + 0.75 * (1 - Math.pow(1 - clamp((p - (i / count) * 0.35) / 0.65, 0, 1), 3));
          const rx = w * 0.47 * rad * burst;
          const ry = h * 0.43 * rad * burst;
          const orbit = rm ? 0 : tSec * (0.06 + (i % 5) * 0.01);
          let x = w * 0.5 + Math.cos(a + orbit) * rx;
          let y = h * 0.5 + Math.sin(a + orbit) * ry;
          const dx = x - mx;
          const dy = y - my;
          const d2 = dx * dx + dy * dy;
          if (!rm && d2 < 28000 && d2 > 1) {
            const push = (1 - Math.sqrt(d2) / 168) * 20;
            x += (dx / Math.sqrt(d2)) * push;
            y += (dy / Math.sqrt(d2)) * push;
          }
          const isHot = i % 9 === 0;
          const twinkle = 0.35 + 0.65 * Math.pow(0.5 + 0.5 * Math.sin(tSec * 2.8 + i * 0.9), 2);
          if (isHot) {
            drawTwinkleStar(ctx, x, y, 4.8 * burst, ACCENT_PEAK_HEX, twinkle * 0.9);
          } else {
            ctx.fillStyle = rgba(f.lr, (f.light ? 0.25 : 0.28) * twinkle * burst);
            ctx.beginPath();
            ctx.arc(x, y, 1.8 + (i % 3) * 0.6, 0, Math.PI * 2);
            ctx.fill();
          }
        }
        return;
      }

      // 4. Models: Explosive Shockwave + Multi-Brand Orbital Starburst Galaxy
      if (cid === 'models') {
        const topM = snap.topModel || snap.models?.[0];
        const vendor = topM ? resolveModelVendor(topM.id) : '';
        const col = visibleVendorColor(vendorColorForId(vendor || 'claude'), f);
        const rgb = hexToRgb(col);
        const cx = w * 0.24 + pxShift * 0.5;
        const cy = h * 0.46 + pyShift * 0.5;
        const p = clamp(elapsed / 0.75, 0, 1);
        if (!rm) {
          drawShockwave(ctx, cx, cy, clamp(elapsed / 1.0, 0, 1), 240, col);
          drawShockwave(ctx, cx, cy, clamp((elapsed - 0.16) / 1.15, 0, 1), 320, ACCENT_PEAK_HEX);
          drawShockwave(ctx, cx, cy, ((tSec * 0.32) % 1), 190, col);
        }
        const aura = ctx.createRadialGradient(cx, cy, 14, cx, cy, 220);
        aura.addColorStop(0, rgba(rgb, (f.light ? 0.22 : 0.36) * p));
        aura.addColorStop(0.5, rgba(rgb, (f.light ? 0.08 : 0.12) * p));
        aura.addColorStop(1, rgba(rgb, 0));
        ctx.fillStyle = aura;
        ctx.beginPath();
        ctx.arc(cx, cy, 220, 0, Math.PI * 2);
        ctx.fill();
        for (let i = 0; i < 14; i += 1) {
          const ang = (i / 14) * Math.PI * 2 + (rm ? 0 : tSec * 0.32);
          const rad = 82 + (i % 3) * 44;
          const tw = 0.3 + 0.7 * Math.pow(0.5 + 0.5 * Math.sin(tSec * 3.4 + i * 1.4), 2);
          drawTwinkleStar(ctx, cx + Math.cos(ang) * rad, cy + Math.sin(ang) * rad, 4.5 + (i % 2) * 2, i % 3 === 0 ? ACCENT_PEAK_HEX : col, tw * 0.9 * p);
        }
        return;
      }

      // 5. Journey: Timed Brand-Colored Docking Shockwave Ripples along Timeline Beam
      if (cid === 'journey') {
        const tl = (snap.journey?.toolTimeline || []).slice(0, 6);
        if (!rm && tl.length) {
          tl.forEach((/** @type {any} */ node, /** @type {number} */ i) => {
            const nx = w * (0.12 + ((i + 0.5) / tl.length) * 0.76);
            const ny = h * 0.44;
            const ringP = clamp((elapsed - (0.18 + i * 0.11)) / 0.85, 0, 1);
            drawShockwave(ctx, nx, ny, ringP, 76, visibleVendorColor(node.color, f));
          });
        }
        return;
      }

      // 6. Boss Fight: Volumetric Peak Light Pillar + Shockwave + 28 Rising Embers
      if (cid === 'bossFight') {
        const p = clamp(elapsed / 0.85, 0, 1);
        const bx = w * 0.69;
        if (!rm) {
          drawShockwave(ctx, bx, h * 0.52, clamp(elapsed / 1.1, 0, 1), 220, ACCENT_PEAK_HEX);
          drawShockwave(ctx, bx, h * 0.52, ((tSec * 0.28) % 1), 160, ACCENT_PEAK_HEX);
        }
        const beam = ctx.createLinearGradient(bx, h * 0.05, bx, h * 0.92);
        beam.addColorStop(0, rgba(accRgb, 0));
        beam.addColorStop(0.45, rgba(accRgb, (f.light ? 0.10 : 0.16) * p));
        beam.addColorStop(1, rgba(accRgb, 0));
        ctx.fillStyle = beam;
        ctx.fillRect(bx - 88, h * 0.05, 176, h * 0.87);
        for (let i = 0; i < 28; i += 1) {
          const seed = (i * 0.371) % 1;
          const life = rm ? seed : ((tSec * 0.20 + seed) % 1);
          const ex = w * (0.45 + ((i * 0.193) % 0.48)) + Math.sin(tSec * 1.8 + i) * 14;
          const ey = h * (0.88 - life * 0.78);
          const alpha = Math.sin(life * Math.PI) * 0.88 * p;
          drawTwinkleStar(ctx, ex, ey, 3.8 + (i % 3) * 1.4, ACCENT_PEAK_HEX, alpha);
        }
        return;
      }

      // 7. Engine Room: Vibrant Surging Energy Prism Bezier Ribbons
      if (cid === 'engineRoom') {
        const segs = snap.anatomySegments?.length ? snap.anatomySegments : [{ key: 'freshInput', pct: 100 }];
        /** @type {Record<string, string>} */
        const segColors = { cacheRead: '#38bdf8', freshInput: '#a78bfa', cacheWrite: '#fbbf24', output: '#f56e3d' };
        const p = clamp(elapsed / 0.85, 0, 1);
        segs.forEach((/** @type {any} */ seg, /** @type {number} */ i) => {
          const col = segColors[seg.key] || '#38bdf8';
          const rgb = hexToRgb(col);
          const y0 = h * (0.22 + i * 0.17);
          const y1 = h * (0.32 + i * 0.11);
          ctx.strokeStyle = rgba(rgb, (f.light ? 0.24 : 0.30) * p);
          ctx.lineWidth = Math.max(2.5, (seg.pct / 100) * 22);
          ctx.beginPath();
          ctx.moveTo(0, y0);
          ctx.bezierCurveTo(w * 0.38, y0 - 28, w * 0.62, y1 + 28, w, y1);
          ctx.stroke();
          for (let k = 0; k < 2; k += 1) {
            const u = rm ? (0.35 + k * 0.3) : ((tSec * (0.34 + i * 0.06) + i * 0.25 + k * 0.5) % 1);
            const inv = 1 - u;
            const px = 3 * inv * inv * u * (w * 0.38) + 3 * inv * u * u * (w * 0.62) + u * u * u * w;
            const py = inv * inv * inv * y0 + 3 * inv * inv * u * (y0 - 28) + 3 * inv * u * u * (y1 + 28) + u * u * u * y1;
            drawTwinkleStar(ctx, px, py, 6.5, col, 0.94 * p);
          }
        });
        return;
      }

      // 8. Finale / Rhythm / Clock / Territory: Refined Collector Starlight
      const starPos = cid === 'finale'
        ? [[0.92, 0.20, 7.5], [0.46, 0.24, 5.0], [0.84, 0.72, 5.5], [0.64, 0.16, 4.2]]
        : [[0.90, 0.22, 5.5], [0.54, 0.18, 4.5]];
      starPos.forEach(([rx, ry, r], i) => {
        const tw = 0.25 + 0.75 * Math.pow(0.5 + 0.5 * Math.sin(tSec * 2.4 + i * 2.3), 3);
        drawTwinkleStar(ctx, w * rx, h * ry, r, i === 0 ? ACCENT_PEAK_HEX : f.fg, tw * 0.82);
      });
    }
    /** @param {Array<{ id: string, asModel: boolean, color: string, label?: string }>} items @param {any} f @param {'prologue' | 'models' | 'conversation'} variant */
    function buildIconBurstLayer(items, f, variant) {
      const layer = el('div', `recap-burst-layer is-${variant}`);
      layer.setAttribute('aria-hidden', 'true');
      const prologueSlots = [
        { x: -37, y: -22, sz: 'is-lg', depth: 1.3 }, { x: 37, y: -24, sz: 'is-lg', depth: 1.3 },
        { x: -43, y: 2, sz: 'is-md', depth: 1.0 }, { x: 43, y: 0, sz: 'is-md', depth: 1.0 },
        { x: -27, y: -34, sz: 'is-sm', depth: 0.7 }, { x: 27, y: -35, sz: 'is-sm', depth: 0.7 },
        { x: -33, y: 14, sz: 'is-sm', depth: 0.8 }, { x: 33, y: 12, sz: 'is-sm', depth: 0.8 },
        { x: -16, y: -37, sz: 'is-xs', depth: 0.5 }, { x: 17, y: -37, sz: 'is-xs', depth: 0.5 }
      ];
      const modelSlots = [
        { x: -42, y: -33, sz: 'is-md', depth: 1.2 }, { x: -8, y: -38, sz: 'is-md', depth: 1.1 },
        { x: -44, y: 27, sz: 'is-md', depth: 1.2 }, { x: -12, y: 34, sz: 'is-sm', depth: 0.9 },
        { x: -29, y: -40, sz: 'is-sm', depth: 0.8 }, { x: -45, y: -4, sz: 'is-sm', depth: 1.0 },
        { x: -26, y: 37, sz: 'is-sm', depth: 0.8 }, { x: -3, y: -26, sz: 'is-xs', depth: 0.6 },
        { x: -4, y: 24, sz: 'is-xs', depth: 0.6 }, { x: -38, y: -19, sz: 'is-xs', depth: 0.7 },
        { x: -37, y: 14, sz: 'is-xs', depth: 0.7 }, { x: -18, y: -36, sz: 'is-xs', depth: 0.5 },
        { x: -17, y: 36, sz: 'is-xs', depth: 0.5 }, { x: 4, y: -39, sz: 'is-xs', depth: 0.5 }
      ];
      const convSlots = [
        { x: -38, y: -28, sz: 'is-sm', depth: 1.0 }, { x: 38, y: -26, sz: 'is-sm', depth: 1.0 },
        { x: -41, y: 22, sz: 'is-sm', depth: 0.9 }, { x: 40, y: 24, sz: 'is-sm', depth: 0.9 },
        { x: -24, y: -36, sz: 'is-xs', depth: 0.6 }, { x: 25, y: -35, sz: 'is-xs', depth: 0.6 }
      ];
      const slots = variant === 'models' ? modelSlots : (variant === 'conversation' ? convSlots : prologueSlots);
      items.slice(0, slots.length).forEach((item, i) => {
        const s = slots[i];
        const col = visibleVendorColor(item.color || ACCENT_PEAK_HEX, f);
        const node = el('div', `recap-burst-node ${s.sz}`);
        node.style.setProperty('--bx', `${s.x}%`);
        node.style.setProperty('--by', `${s.y}%`);
        node.style.setProperty('--rot', `${((i % 2 === 0 ? -1 : 1) * (8 + (i % 5) * 4))}deg`);
        node.style.setProperty('--depth', String(s.depth));
        node.style.setProperty('--delay', `${(0.06 + i * 0.055).toFixed(3)}s`);
        node.style.setProperty('--vc', col);
        const orb = createBrandOrb(item.id, item.asModel, col, f, s.sz === 'is-lg' ? 'is-md' : (s.sz === 'is-md' ? '' : 'is-sm'), i);
        node.appendChild(orb);
        if (variant === 'models' && item.label && i < 6) {
          node.appendChild(el('span', 'recap-burst-tag', item.label));
        }
        layer.appendChild(node);
      });
      return layer;
    }

    /** @param {any} snap @param {any} f @param {boolean} animate */
    function buildPrologue(snap, f, animate) {
      const ch = el('article', 'recap-chap recap-chap-prologue');
      ch.dataset.chap = 'prologue';
      /** @type {Array<{ id: string, asModel: boolean, color: string }>} */
      const burstItems = [];
      const seen = new Set();
      for (const tl of (snap.tools || [])) {
        if (!tl?.isOther && tl?.id && !seen.has(`t:${tl.id}`)) {
          seen.add(`t:${tl.id}`);
          burstItems.push({ id: tl.id, asModel: false, color: tl.color });
        }
      }
      for (const mod of (snap.modelShowcase || snap.models || [])) {
        const v = resolveModelVendor(mod?.id || '');
        if (v && !seen.has(`m:${v}`)) {
          seen.add(`m:${v}`);
          burstItems.push({ id: v, asModel: true, color: vendorColorForId(v) });
        }
      }
      if (burstItems.length) ch.appendChild(buildIconBurstLayer(burstItems, f, 'prologue'));

      ch.appendChild(setStagger(el('p', 'recap-eyebrow', t(
        snap.isYear ? 'dashboard.recap.prologueEyebrowYear' : 'dashboard.recap.prologueEyebrowPeriod',
        { days: fmtNum(snap.activeDays) }
      )), 0));

      const heroRow = setStagger(el('div', 'recap-hero-line is-slam'), 1);
      const hero = el('div', 'recap-hero-num is-shimmer');
      hero.dataset.role = 'prologueHero';
      const tokStr = fmtTok(snap.totalTokens);
      hero.dataset.drumVal = tokStr;
      renderDrum(hero, tokStr, animate);
      heroRow.append(hero, el('span', 'recap-hero-unit', t('dashboard.recap.tokensUnit')));
      ch.appendChild(heroRow);

      ch.appendChild(setStagger(el('p', 'recap-lead', t('dashboard.recap.prologueSub', {
        avg: fmtTok(snap.activeDayAvgTokens),
        tools: Math.max(1, snap.activeClientCount)
      })), 2));

      // Borderless museum plaque hairline strip (zero boxes!)
      const strip = el('div', 'recap-plaque-strip');
      /** @type {Array<{ v: string, k: string }>} */
      const pills = [];
      if (snap.hasCost) pills.push({ v: fmtCost(snap.totalCost, snap.unpricedTokens), k: t('dashboard.recap.stat.cost') });
      if (snap.hasActiveTime) pills.push({ v: fmtDur(snap.activeTimeMs), k: t('dashboard.recap.stat.agentTime') });
      if (snap.messages > 0) pills.push({ v: fmtNum(snap.messages), k: t('dashboard.recap.stat.messages') });
      if (snap.sessionCount > 0) pills.push({ v: fmtNum(snap.sessionCount), k: t('dashboard.recap.stat.sessions') });
      if (pills.length < 4) pills.push({ v: fmtTok(snap.activeDayAvgTokens), k: t('dashboard.recap.stat.dailyAvg') });
      if (pills.length < 4) pills.push({ v: fmtNum(snap.activeDays), k: t('dashboard.recap.stat.activeDays') });
      pills.slice(0, 4).forEach((p, idx) => addHairlineStat(strip, p.v, p.k, 3 + idx));
      ch.appendChild(strip);
      return ch;
    }

    /** @param {any} snap @param {any} _f @param {boolean} animate */
    function buildAgentTime(snap, _f, animate) {
      const ch = el('article', 'recap-chap recap-chap-left');
      ch.dataset.chap = 'agentTime';
      const col = el('div', 'recap-editorial-col');
      col.appendChild(setStagger(el('p', 'recap-eyebrow', t('dashboard.recap.chap.agentTime')), 0));

      const hero = setStagger(el('div', 'recap-hero-num is-med is-shimmer is-slam'), 1);
      const durStr = fmtDur(snap.activeTimeMs);
      hero.dataset.drumVal = durStr;
      renderDrum(hero, durStr, animate);
      col.appendChild(hero);

      col.appendChild(setStagger(el('p', 'recap-lead', snap.agentWorkYears >= 0.5
        ? t('dashboard.recap.agentTimeSubYear', { years: fmtNum(snap.agentWorkYears, 1) })
        : t('dashboard.recap.agentTimeSubDays', { days: fmtNum(Math.max(1, snap.agentWorkDays)) })), 2));

      const grid = el('div', 'recap-hairline-grid');
      addHairlineStat(grid, `${fmtNum(snap.agentHoursPerActiveDay, 1)}h`, t('dashboard.recap.agentTimePerDay'), 3);
      addHairlineStat(grid, fmtDur(snap.avgSessionDurationMs), t('dashboard.recap.agentTimeAvgSession'), 4);
      addHairlineStat(grid, t('dashboard.recap.agentTimePerSecUnit', { tokens: fmtTok(snap.tokensPerActiveSecond) }), t('dashboard.recap.agentTimeThroughput'), 5);
      if (snap.maxConcurrentSessions >= 2) {
        addHairlineStat(grid, t('dashboard.recap.agentTimeParallelVal', { count: snap.maxConcurrentSessions }), t('dashboard.recap.agentTimeMaxParallel'), 6);
      } else if (snap.longestContinuousMs >= 60_000) {
        addHairlineStat(grid, fmtDur(snap.longestContinuousMs), t('dashboard.recap.agentTimeLongestRun'), 6);
      }
      col.appendChild(grid);

      if (snap.longestContinuousMs >= 60_000) {
        col.appendChild(setStagger(el('p', 'recap-meta-line', `${t('dashboard.recap.lanesTitle')} · ${t('dashboard.recap.agentTimeLongestRun')}: ${fmtDur(snap.longestContinuousMs)}`), 7));
      } else {
        col.appendChild(setStagger(el('p', 'recap-meta-line', t('dashboard.recap.lanesTitle')), 7));
      }
      if (snap.agentHoursPerActiveDay > 6 || snap.maxConcurrentSessions >= 2) {
        col.appendChild(setStagger(el('p', 'recap-footnote', t('dashboard.recap.agentTimeParallelFootnote')), 8));
      }
      ch.appendChild(col);
      return ch;
    }

    /** @param {any} snap @param {any} f @param {boolean} animate */
    function buildConversation(snap, f, animate) {
      const ch = el('article', 'recap-chap recap-chap-center');
      ch.dataset.chap = 'conversation';
      const convOrbs = (snap.tools || [])
        .filter((/** @type {any} */ tl) => !tl?.isOther && tl?.id)
        .slice(0, 6)
        .map((/** @type {any} */ tl) => ({ id: tl.id, asModel: false, color: tl.color }));
      if (convOrbs.length) ch.appendChild(buildIconBurstLayer(convOrbs, f, 'conversation'));

      ch.appendChild(setStagger(el('p', 'recap-eyebrow', t('dashboard.recap.convEyebrow')), 0));

      const heroRow = setStagger(el('div', 'recap-hero-line is-slam'), 1);
      const hero = el('div', 'recap-hero-num is-shimmer');
      const msgStr = fmtNum(snap.messages);
      hero.dataset.drumVal = msgStr;
      renderDrum(hero, msgStr, animate);
      heroRow.append(hero, el('span', 'recap-hero-unit', t('dashboard.recap.convUnit')));
      ch.appendChild(heroRow);

      ch.appendChild(setStagger(el('p', 'recap-lead', t('dashboard.recap.convSub', {
        perDay: fmtNum(snap.messagesPerActiveDay, 1),
        sessions: fmtNum(Math.max(1, snap.sessionCount))
      })), 2));

      const strip = el('div', 'recap-plaque-strip');
      addHairlineStat(strip, fmtTok(snap.tokensPerMessage), t('dashboard.recap.convPerTurn'), 3);
      if (snap.hasActiveTime && snap.secondsPerTurn > 0) {
        addHairlineStat(strip, `${fmtNum(snap.secondsPerTurn, 1)}s`, t('dashboard.recap.convSecPerTurn'), 4);
      }
      if (snap.turnDepthGrowth >= 1.25) {
        addHairlineStat(strip, t('dashboard.recap.convDepthMultiplier', { ratio: fmtNum(snap.turnDepthGrowth, 1) }), t('dashboard.recap.convDepthGrowth'), 5);
      }
      if (snap.reasoningTokens > 0) {
        addHairlineStat(strip, fmtTok(snap.reasoningTokens), t('dashboard.recap.convReasoning'), 6);
      }
      ch.appendChild(strip);

      const scale = pickMatrixScale(Math.max(1, snap.messages || 1));
      const dots = clamp(Math.round(Math.max(1, snap.messages) / scale), 48, 220);
      ch.appendChild(setStagger(el('p', 'recap-footnote is-center', `${t('dashboard.recap.matrixTitle')} · ${t('dashboard.recap.matrixLegend', { scale: fmtNum(scale) })} · ${t('dashboard.recap.matrixCount', { dots: fmtNum(dots) })}`), 7));
      return ch;
    }

    /** @param {any} snap */
    function buildRhythm(snap) {
      const ch = el('article', 'recap-chap recap-chap-left');
      ch.dataset.chap = 'rhythm';
      const col = el('div', 'recap-editorial-col');
      col.appendChild(setStagger(el('p', 'recap-eyebrow', t('dashboard.recap.chap.rhythm')), 0));
      col.appendChild(setStagger(el('h2', 'recap-title-lg', t('dashboard.recap.rhythmStreakHero', { days: fmtNum(snap.longestStreak) })), 1));
      col.appendChild(setStagger(el('p', 'recap-lead', t('dashboard.recap.rhythmSub', {
        perWeek: fmtNum(snap.daysPerWeek, 1),
        month: snap.busiestMonth ? localizedMonthName(snap.busiestMonth.month, st.locale, 'short') : '—'
      })), 2));

      // Bare luminous 7-day vertical equalizer pillars (zero boxes!)
      const wdGrid = setStagger(el('div', 'recap-wd-eq recap-izone'), 3);
      wdGrid.setAttribute('role', 'group');
      for (const wd of snap.weekdays) {
        const wb = el('button', `recap-wd-btn${wd.row === st.activeWd ? ' is-act' : ''}`);
        wb.type = 'button';
        wb.dataset.wd = String(wd.row);
        wb.setAttribute('aria-pressed', String(wd.row === st.activeWd));
        const colWrap = el('span', 'recap-wd-col');
        const bar = el('span', 'recap-wd-bar');
        bar.style.height = `${Math.max(14, wd.pctH)}%`;
        colWrap.appendChild(bar);
        wb.append(colWrap, el('span', 'recap-wd-lbl', WD_CODES[wd.row]));
        wb.onpointerenter = () => { st.activeWd = wd.row; st.hovInteract = true; syncWeekdaysUi(); };
        wb.onpointerleave = () => { st.hovInteract = false; };
        wb.onclick = () => { st.activeWd = wd.row; syncWeekdaysUi(); };
        wdGrid.appendChild(wb);
      }
      const wdNote = setStagger(el('div', 'recap-st-label'), 4);
      wdNote.dataset.role = 'wdNote';
      col.append(wdGrid, wdNote);

      const splitBar = setStagger(el('div', 'recap-split-bar'), 5);
      const wdBar = el('div', 'recap-split-wd');
      wdBar.style.width = `${snap.weekdaySharePct}%`;
      const weBar = el('div', 'recap-split-we');
      weBar.style.width = `${snap.weekendSharePct}%`;
      splitBar.append(wdBar, weBar);
      col.appendChild(splitBar);

      col.appendChild(setStagger(el('p', 'recap-meta-line', t('dashboard.recap.rhythmWeekdaySplit', {
        weekday: snap.weekdaySharePct,
        weekend: snap.weekendSharePct
      })), 5));
      col.appendChild(setStagger(el('p', 'recap-meta-line', t('dashboard.recap.rhythmTopVsQuiet', {
        topDay: localizedWeekdayName(snap.topWeekday, st.locale),
        ratio: fmtNum(snap.topVsQuietRatio, 1),
        quietDay: localizedWeekdayName(snap.quietWeekday, st.locale)
      })), 6));

      const notes = [];
      if (snap.daysToHalf > 0) notes.push(t('dashboard.recap.rhythmDaysToHalf', { days: snap.daysToHalf }));
      if (snap.longestBreakDays > 0) notes.push(t('dashboard.recap.rhythmLongestBreak', { days: snap.longestBreakDays }));
      if (notes.length) col.appendChild(setStagger(el('p', 'recap-mono-note', notes.join('  ·  ')), 7));
      ch.appendChild(col);
      queueMicrotask(syncWeekdaysUi);
      return ch;
    }

    /** @param {any} snap @param {any} f */
    function buildJourney(snap, f) {
      const ch = el('article', 'recap-chap recap-chap-wide');
      ch.dataset.chap = 'journey';
      const j = snap.journey;
      const topRow = el('div', 'recap-journey-head');
      const titleCol = el('div', 'recap-col');
      titleCol.appendChild(setStagger(el('p', 'recap-eyebrow', t('dashboard.recap.chap.journey')), 0));
      titleCol.appendChild(setStagger(el('h2', 'recap-title-lg', t('dashboard.recap.journeyOrigin', {
        date: j?.startDate ? shortMonthDay(j.startDate, st.locale) : '—',
        tool: j?.firstToolLabel || snap.tools[0]?.label || t('dashboard.recap.otherTools')
      })), 1));
      titleCol.appendChild(setStagger(el('p', 'recap-lead', t('dashboard.recap.journeySub', {
        tools: Math.max(1, snap.activeClientCount),
        multiDays: fmtNum(snap.multiToolDays)
      })), 2));

      let trajText = t('dashboard.recap.trajectory.steady');
      if (snap.trajectoryKind === 'accel') trajText = t('dashboard.recap.trajectory.accel', { ratio: fmtNum(snap.accelerationRatio, 1) });
      else if (snap.trajectoryKind === 'decel') trajText = t('dashboard.recap.trajectory.decel');
      topRow.append(titleCol, setStagger(el('span', 'recap-traj-tag', trajText), 2));
      ch.appendChild(topRow);

      // Borderless Luminous Timeline Beam with Real Flying Brand Icon Orbs!
      const timeline = j?.toolTimeline || [];
      const syncJourneyNodes = () => {
        ch.querySelectorAll('.recap-jorb-btn').forEach((/** @type {any} */ node) => {
          const isSpot = Boolean(st.journeyToolId) && node.dataset.cid === st.journeyToolId;
          const isDim = Boolean(st.journeyToolId) && node.dataset.cid !== st.journeyToolId;
          node.classList.toggle('is-spot', isSpot);
          node.classList.toggle('is-dim', isDim);
        });
      };

      if (timeline.length > 0) {
        const beam = el('div', 'recap-icon-beam recap-izone');
        timeline.slice(0, 6).forEach((/** @type {any} */ node, /** @type {number} */ idx) => {
          const btn = setStagger(el('button', `recap-jorb-btn${node.isOrigin ? ' is-origin' : ''}`), 2 + idx);
          btn.type = 'button';
          btn.dataset.cid = node.id;
          const orb = createBrandOrb(node.id, false, node.color, f, 'is-md', 2 + idx);
          const nameEl = el('span', 'recap-jorb-name', node.label);
          const metaEl = el('span', 'recap-jorb-meta', `${t('dashboard.recap.journeyDebutMonth', { month: shortMonthDay(node.firstDate, st.locale) })} · ${node.pct}%`);
          btn.append(orb, nameEl, metaEl);
          btn.onpointerenter = () => { st.journeyToolId = node.id; st.hovInteract = true; syncJourneyNodes(); };
          btn.onpointerleave = () => { st.journeyToolId = st.journeyLockId; st.hovInteract = false; syncJourneyNodes(); };
          btn.onclick = () => { st.journeyLockId = st.journeyLockId === node.id ? '' : node.id; st.journeyToolId = st.journeyLockId; syncJourneyNodes(); };
          beam.appendChild(btn);
        });
        ch.appendChild(beam);
      }

      if (snap.monthlyRiver?.hasRiver) {
        const rWrap = setStagger(el('div', 'recap-river-open'), 6);
        const headLine = el('div', 'recap-river-head');
        const readEl = el('span', 'recap-mono-note');
        readEl.dataset.role = 'riverReadout';
        headLine.append(el('span', 'recap-mono-note', t('dashboard.recap.riverTitle')), readEl);
        const cv = el('canvas', 'recap-river-cv recap-izone');
        cv.dataset.role = 'riverCv';
        const pickMonth = (/** @type {PointerEvent} */ e) => {
          const r = cv.getBoundingClientRect();
          const nM = snap.monthlyRiver.months.length;
          const nx = clamp((e.clientX - r.left - 12) / Math.max(1, r.width - 24), 0, 1);
          st.riverIdx = clamp(Math.round(nx * (nM - 1)), 0, nM - 1);
          st.hovInteract = true;
          const row = snap.monthlyRiver.months[st.riverIdx];
          if (readEl && row) {
            const topShare = snap.monthlyRiver.tools.map((/** @type {any} */ tl, /** @type {number} */ i) => `${tl.label} ${row.shares[i] || 0}%`).join(' · ');
            readEl.textContent = `${localizedMonthName(row.month, st.locale, 'short')} · ${fmtTok(row.tokens)} · ${topShare}`;
          }
        };
        cv.onpointermove = pickMonth;
        cv.onpointerdown = pickMonth;
        cv.onpointerleave = () => { st.riverIdx = -1; st.hovInteract = false; readEl.textContent = ''; };
        rWrap.append(headLine, cv);
        ch.appendChild(rWrap);
      } else if (snap.phases.length >= 2) {
        const erasBox = setStagger(el('div', 'recap-eras recap-izone'), 6);
        for (const ph of snap.phases) {
          const eb = el('button', 'recap-era-btn');
          eb.type = 'button';
          eb.dataset.era = String(ph.index);
          const m0 = ph.startDate ? MONTH_EN[Number(ph.startDate.slice(5, 7)) - 1] : '';
          eb.append(createInlineBrandMark(ph.topClient || '', false, ph.color, f), el('span', 'recap-era-title', `${m0 ? `${m0} · ` : ''}${ph.topClientLabel || fmtTok(ph.tokens)}`));
          eb.onpointerenter = () => { st.activeEra = ph.index; st.hovInteract = true; syncErasUi(); };
          eb.onpointerleave = () => { st.activeEra = st.lockEra; st.hovInteract = false; syncErasUi(); };
          eb.onclick = () => { st.lockEra = st.lockEra === ph.index ? -1 : ph.index; st.activeEra = st.lockEra; syncErasUi(); };
          erasBox.appendChild(eb);
        }
        const resetBtn = el('button', 'recap-era-btn', t('dashboard.recap.erasAll'));
        resetBtn.type = 'button';
        resetBtn.dataset.era = '-1';
        resetBtn.onclick = () => { st.lockEra = -1; st.activeEra = -1; syncErasUi(); };
        erasBox.appendChild(resetBtn);
        ch.appendChild(erasBox);
      }
      return ch;
    }

    /** @param {any} snap @param {any} f */
    function buildModels(snap, f) {
      const ch = el('article', 'recap-chap recap-chap-split recap-chap-models');
      ch.dataset.chap = 'models';

      // Explosive galaxy of ALL models used by the user (up to 14 flying real vendor orbs + model tags!)
      const showcase = Array.isArray(snap.modelShowcase) && snap.modelShowcase.length
        ? snap.modelShowcase
        : (snap.models || []);
      const burstModels = showcase.slice(1, 15).map((/** @type {any} */ m) => {
        const v = resolveModelVendor(m.id);
        return {
          id: v || m.id,
          asModel: true,
          color: vendorColorForId(v || 'claude'),
          label: m.label
        };
      });
      if (burstModels.length) ch.appendChild(buildIconBurstLayer(burstModels, f, 'models'));

      const left = el('div', 'recap-col recap-models-crown');
      const countHero = setStagger(el('div', 'recap-model-count-line is-slam'), 0);
      const countNum = el('span', 'recap-model-count-num');
      const cntStr = fmtNum(snap.modelCount);
      countNum.dataset.drumVal = cntStr;
      renderDrum(countNum, cntStr, false);
      countHero.append(countNum, el('span', 'recap-eyebrow', t('dashboard.recap.modelsEyebrow', { count: fmtNum(snap.modelCount) })));
      left.appendChild(countHero);

      const topM = snap.topModel || snap.models?.[0];
      if (topM) {
        const vendor = resolveModelVendor(topM.id);
        const col = vendorColorForId(vendor || 'claude');
        const crownRow = setStagger(el('div', 'recap-crown-row is-slam'), 1);
        const orbWrap = el('div', 'recap-crown-orb-wrap');
        orbWrap.append(
          el('span', 'recap-orbit-ring'),
          el('span', 'recap-orbit-ring is-inner'),
          createBrandOrb(vendor || topM.id, true, col, f, 'is-crown', 1)
        );
        const pctEl = el('div', 'recap-hero-num is-med is-shimmer');
        const pctStr = `${topM.pct}%`;
        pctEl.dataset.drumVal = pctStr;
        renderDrum(pctEl, pctStr, false);
        crownRow.append(orbWrap, pctEl);
        left.appendChild(crownRow);
        left.appendChild(setStagger(el('p', 'recap-lead', t('dashboard.recap.modelsHeroSub', { topModel: topM.label, pct: topM.pct })), 2));
      }
      if (snap.modelShift) {
        left.appendChild(setStagger(el('p', 'recap-meta-line', t('dashboard.recap.modelsShiftNote', {
          early: snap.modelShift.fromLabel,
          late: snap.modelShift.toLabel
        })), 3));
      }
      if (snap.costVolumeSplit) {
        left.appendChild(setStagger(el('p', 'recap-meta-line', t('dashboard.recap.modelsSpendSplit', {
          vol: snap.costVolumeSplit.volLabel,
          cost: snap.costVolumeSplit.costLabel
        })), 4));
      }

      // Borderless luminous hairline model leaderboard with real vendor SVG icons!
      const right = el('div', 'recap-laser-list');
      const list = (snap.models || []).slice(0, 6);
      const maxPct = Math.max(1, ...list.map((/** @type {any} */ m) => m.pct || 0));
      list.forEach((/** @type {any} */ m, /** @type {number} */ idx) => {
        const vendor = resolveModelVendor(m.id);
        const col = visibleVendorColor(vendorColorForId(vendor || 'claude'), f);
        const row = setStagger(el('div', `recap-laser-row${idx === 0 ? ' is-top' : ''}`), 1 + idx);
        row.style.setProperty('--vc', col);
        const head = el('div', 'recap-laser-head');
        const nameGrp = el('span', 'recap-laser-name-grp');
        nameGrp.append(createInlineBrandMark(vendor || m.id, true, col, f), el('span', 'recap-laser-name', m.label));
        const rightMeta = m.cost > 0
          ? `${fmtTok(m.tokens)} · ${fmtCost(m.cost, 0)}`
          : `${fmtTok(m.tokens)} · ${m.pct}%`;
        head.append(nameGrp, el('span', 'recap-laser-val', rightMeta));
        const beam = el('div', 'recap-laser-beam');
        const fill = el('div', 'recap-laser-fill');
        fill.style.width = `${Math.max(4, Math.round((m.pct / maxPct) * 100))}%`;
        beam.appendChild(fill);
        row.append(head, beam);
        right.appendChild(row);
      });
      ch.append(left, right);
      return ch;
    }
    /** @param {any} snap */
    function buildClock(snap) {
      const ch = el('article', 'recap-chap recap-chap-split');
      ch.dataset.chap = 'clock';

      const dialWrap = setStagger(el('div', 'recap-dial-wrap recap-izone'), 1);
      const dialCv = el('canvas', 'recap-dial-cv');
      dialCv.dataset.role = 'dialCv';
      const scrubDial = (/** @type {PointerEvent} */ e) => {
        const r = dialCv.getBoundingClientRect();
        const cx = r.left + r.width * 0.5;
        const cy = r.top + r.height * 0.5;
        let deg = (Math.atan2(e.clientY - cy, e.clientX - cx) * 180) / Math.PI + 90;
        if (deg < 0) deg += 360;
        st.dialHour = Math.floor((deg + 7.5) / 15) % 24;
        st.hovInteract = true;
      };
      dialCv.onpointermove = scrubDial;
      dialCv.onpointerdown = scrubDial;
      dialCv.onpointerleave = () => { st.dialHour = -1; st.hovInteract = false; };
      dialWrap.appendChild(dialCv);

      const right = el('div', 'recap-col');
      right.appendChild(setStagger(el('p', 'recap-eyebrow', t('dashboard.recap.chap.clock')), 0));
      /** @type {Record<string, string>} */
      const chronoMap = {
        nightOwl: 'dashboard.recap.chronotype.nightOwl',
        earlyBird: 'dashboard.recap.chronotype.earlyBird',
        afternoon: 'dashboard.recap.chronotype.afternoon',
        evening: 'dashboard.recap.chronotype.evening'
      };
      right.appendChild(setStagger(el('h2', 'recap-title-lg', t(chronoMap[snap.chronotype] || chronoMap.evening)), 1));
      right.appendChild(setStagger(el('p', 'recap-lead', t('dashboard.recap.clockPeakHeadline', {
        hour: formatHour24(snap.peakHour),
        pct: snap.hours?.[snap.peakHour]?.pct || 0
      })), 2));

      const quads = el('div', 'recap-hairline-grid');
      addHairlineStat(quads, `${snap.morningSharePct}%`, t('dashboard.recap.quad.morning'), 3);
      addHairlineStat(quads, `${snap.afternoonSharePct}%`, t('dashboard.recap.quad.afternoon'), 4);
      addHairlineStat(quads, `${snap.eveningSharePct}%`, t('dashboard.recap.quad.evening'), 5);
      addHairlineStat(quads, `${snap.nightSharePct}%`, t('dashboard.recap.quad.night'), 6);
      right.appendChild(quads);

      if (snap.nightVsMorningRatio >= 1.5) {
        right.appendChild(setStagger(el('p', 'recap-meta-line', t('dashboard.recap.clockRatioNote', { ratio: fmtNum(snap.nightVsMorningRatio, 1) })), 7));
      }
      if (snap.latestNightSession) {
        right.appendChild(setStagger(el('p', 'recap-mono-note is-accent', t('dashboard.recap.clockLatestNight', {
          time: snap.latestNightSession.timeText,
          date: shortMonthDay(snap.latestNightSession.date, st.locale)
        })), 8));
      }
      ch.append(dialWrap, right);
      return ch;
    }

    /** @param {any} snap @param {any} f @param {boolean} animate */
    function buildBossFight(snap, f, animate) {
      const ch = el('article', 'recap-chap recap-chap-left');
      ch.dataset.chap = 'bossFight';
      // Borderless editorial dossier anchored by a single glowing vertical accent rule!
      const col = el('div', 'recap-dossier');
      col.appendChild(setStagger(el('p', 'recap-eyebrow', t('dashboard.recap.bossEyebrow')), 0));
      if (snap.peak) {
        col.appendChild(setStagger(el('div', 'recap-case-date', shortMonthDay(snap.peak.date, st.locale)), 1));
        const hero = setStagger(el('div', 'recap-hero-num is-med is-shimmer is-slam'), 2);
        const pkStr = fmtTok(snap.peak.tokens);
        hero.dataset.drumVal = pkStr;
        renderDrum(hero, pkStr, animate);
        col.appendChild(hero);
      }

      const grid = el('div', 'recap-hairline-grid is-three');
      if (snap.peakVsMedianRatio > 0) {
        addHairlineStat(grid, t('dashboard.recap.bossRatioVal', { ratio: fmtNum(snap.peakVsMedianRatio, 1) }), t('dashboard.recap.bossRatio'), 3);
      }
      if (snap.peakSharePct > 0) {
        addHairlineStat(grid, `${fmtNum(snap.peakSharePct, 1)}%`, t('dashboard.recap.bossShare'), 4);
      }
      if (snap.busiestMonth) {
        addHairlineStat(grid, localizedMonthName(snap.busiestMonth.month, st.locale, 'short'), t('dashboard.recap.bossMonth'), 5);
      }
      col.appendChild(grid);

      if (snap.bossThread) {
        const thread = setStagger(el('div', 'recap-boss-thread'), 6);
        const topModelVendor = resolveModelVendor(snap.bossThread.modelLabel || '');
        const orbId = topModelVendor || snap.peak?.client || snap.tools?.[0]?.id || 'claude';
        const orbCol = vendorColorForId(orbId);
        const row = el('div', 'recap-boss-row');
        const info = el('div', 'recap-col');
        info.append(
          el('div', 'recap-mono-note', t('dashboard.recap.bossThreadLabel')),
          el('div', 'recap-boss-tok', fmtTok(snap.bossThread.tokens)),
          el('div', 'recap-boss-meta', t('dashboard.recap.bossThreadMeta', {
            client: snap.bossThread.clientLabel || snap.tools[0]?.label || '',
            model: snap.bossThread.modelLabel || snap.topModel?.label || '',
            date: snap.bossThread.date ? shortMonthDay(snap.bossThread.date, st.locale) : '—'
          }))
        );
        row.append(createBrandOrb(orbId, Boolean(topModelVendor), orbCol, f, 'is-sm', 6), info);
        thread.appendChild(row);
        col.appendChild(thread);
      }
      ch.appendChild(col);
      return ch;
    }

    /** @param {any} snap */
    function buildEngineRoom(snap) {
      const ch = el('article', 'recap-chap recap-chap-split');
      ch.dataset.chap = 'engineRoom';
      const left = el('div', 'recap-col');
      left.appendChild(setStagger(el('p', 'recap-eyebrow', t('dashboard.recap.engineEyebrow')), 0));

      if (snap.readToWriteRatio > 0) {
        left.appendChild(setStagger(el('h2', 'recap-title-lg', t('dashboard.recap.engineReadWrite', { ratio: fmtNum(snap.readToWriteRatio, 1) })), 1));
      } else {
        left.appendChild(setStagger(el('h2', 'recap-title-lg', fmtTok(snap.totalTokens)), 1));
      }
      if (snap.hasCache) {
        left.appendChild(setStagger(el('p', 'recap-lead', t('dashboard.recap.engineCacheReuse', {
          pct: snap.cacheHitPct,
          factor: fmtNum(snap.cacheReuseFactor, 1)
        })), 2));
      }

      if (snap.hasAnatomy && snap.anatomySegments?.length) {
        const bar = setStagger(el('div', 'recap-anat-bar'), 3);
        const leg = setStagger(el('div', 'recap-anat-leg'), 4);
        /** @type {Record<string, string>} */
        const segMap = {
          cacheRead: 'dashboard.recap.seg.cacheRead',
          freshInput: 'dashboard.recap.seg.freshInput',
          cacheWrite: 'dashboard.recap.seg.cacheWrite',
          output: 'dashboard.recap.seg.output'
        };
        snap.anatomySegments.forEach((/** @type {any} */ seg) => {
          const slice = el('div', `recap-anat-seg is-seg-${seg.key}`);
          slice.style.width = `${Math.max(2, seg.pct)}%`;
          bar.appendChild(slice);

          const item = el('span', 'recap-anat-item');
          item.append(el('i', `recap-anat-dot is-seg-${seg.key}`), document.createTextNode(`${t(segMap[seg.key] || segMap.freshInput)} ${seg.pct}%`));
          leg.appendChild(item);
        });
        left.append(bar, leg);
      }

      // Pure Swiss Archival Ledger (top/bottom 1px hairline rules only, ZERO box!)
      const ledger = setStagger(el('div', 'recap-swiss-ledger'), 3);
      ledger.appendChild(el('div', 'recap-ledger-head', t('dashboard.recap.receipt.header')));
      /** @param {string} k @param {string} v @param {boolean} [strong] */
      const addLine = (k, v, strong = false) => {
        const row = el('div', `recap-ledger-row${strong ? ' is-strong' : ''}`);
        row.append(el('span', 'recap-ledger-k', k), el('span', 'recap-ledger-dots'), el('span', 'recap-ledger-v', v));
        ledger.appendChild(row);
      };
      if (snap.hasCost) {
        addLine(t('dashboard.recap.receipt.totalValue'), fmtCost(snap.totalCost, snap.unpricedTokens), true);
        if (snap.costPerActiveDay > 0) addLine(t('dashboard.recap.receipt.costPerDay'), fmtCost(snap.costPerActiveDay, 0));
        if (snap.costPerAgentHour > 0) addLine(t('dashboard.recap.receipt.costPerHour'), fmtCost(snap.costPerAgentHour, 0));
      }
      if (snap.freshInputTokens > 0) addLine(t('dashboard.recap.receipt.freshInput'), fmtTok(snap.freshInputTokens));
      if (snap.cacheReadTokens > 0) addLine(t('dashboard.recap.receipt.cacheRead'), fmtTok(snap.cacheReadTokens));
      if (snap.outputTokens > 0) addLine(t('dashboard.recap.receipt.output'), fmtTok(snap.outputTokens));
      if (snap.reasoningTokens > 0) addLine(t('dashboard.recap.receipt.reasoning'), fmtTok(snap.reasoningTokens));
      if (snap.hasCache) addLine(t('dashboard.recap.receipt.cacheReuse'), `${snap.cacheHitPct}% (${fmtNum(snap.cacheReuseFactor, 1)}×)`);
      if (snap.readToWriteRatio > 0) addLine(t('dashboard.recap.receipt.readWrite'), `${fmtNum(snap.readToWriteRatio, 1)} : 1`);

      ch.append(left, ledger);
      return ch;
    }

    /** @param {any} snap */
    function buildTerritory(snap) {
      const ch = el('article', 'recap-chap recap-chap-wide');
      ch.dataset.chap = 'territory';
      ch.appendChild(setStagger(el('p', 'recap-eyebrow', t('dashboard.recap.chap.territory')), 0));

      const grid = el('div', 'recap-terr-split');
      if (snap.hasProjects && snap.projects?.length) {
        const projCol = el('div', 'recap-col');
        projCol.appendChild(setStagger(el('div', 'recap-mono-note', t('dashboard.recap.territoryProjTitle', { count: snap.projectCount })), 1));
        const list = el('div', 'recap-laser-list');
        const maxPct = Math.max(1, ...snap.projects.slice(0, 6).map((/** @type {any} */ p) => p.pct || 0));
        snap.projects.slice(0, 6).forEach((/** @type {any} */ p, /** @type {number} */ idx) => {
          const row = setStagger(el('div', `recap-laser-row${idx === 0 ? ' is-top' : ''}`), 2 + idx);
          const head = el('div', 'recap-laser-head');
          head.append(el('span', 'recap-laser-name', projectDisplayName(p, idx)), el('span', 'recap-laser-val', `${fmtTok(p.tokens)} · ${p.pct}%`));
          const beam = el('div', 'recap-laser-beam');
          const fill = el('div', 'recap-laser-fill');
          fill.style.width = `${Math.max(5, Math.round((p.pct / maxPct) * 100))}%`;
          beam.appendChild(fill);
          row.append(head, beam);
          list.appendChild(row);
        });
        projCol.appendChild(list);
        if (snap.topProject) {
          projCol.appendChild(setStagger(el('p', 'recap-meta-line', t('dashboard.recap.territoryProjConcentration', { pct: snap.topProject.pct })), 7));
        }
        grid.appendChild(projCol);
      }

      const fleetCol = el('div', 'recap-col');
      if (snap.deviceCount > 1 && snap.deviceShares?.length) {
        fleetCol.appendChild(setStagger(el('div', 'recap-mono-note', t('dashboard.recap.territoryFleetTitle', { count: snap.deviceCount })), 1));
        const fList = el('div', 'recap-laser-list');
        snap.deviceShares.forEach((/** @type {any} */ d, /** @type {number} */ idx) => {
          const row = setStagger(el('div', `recap-laser-row${idx === 0 ? ' is-top' : ''}`), 2 + idx);
          const head = el('div', 'recap-laser-head');
          head.append(el('span', 'recap-laser-name', deviceDisplayName(d, idx)), el('span', 'recap-laser-val', `${fmtTok(d.tokens)} · ${d.pct}%`));
          const beam = el('div', 'recap-laser-beam');
          const fill = el('div', 'recap-laser-fill');
          fill.style.width = `${Math.max(5, d.pct)}%`;
          beam.appendChild(fill);
          row.append(head, beam);
          fList.appendChild(row);
        });
        fleetCol.append(fList, setStagger(el('p', 'recap-meta-line', t('dashboard.recap.territoryFleetSub', { count: snap.deviceCount })), 6));
      } else {
        fleetCol.appendChild(setStagger(el('p', 'recap-lead', t('dashboard.recap.territorySingleMachine', { count: Math.max(1, snap.projectCount) })), 2));
        if (snap.topProject) {
          const single = el('div', 'recap-hairline-grid');
          addHairlineStat(single, projectDisplayName(snap.topProject, 0), `${fmtTok(snap.topProject.tokens)} (${snap.topProject.pct}%)`, 3);
          fleetCol.appendChild(single);
        }
      }
      grid.appendChild(fleetCol);
      ch.appendChild(grid);
      return ch;
    }

    /** @param {any} snap @param {any} f @param {boolean} animate */
    function buildFinaleDom(snap, f, animate) {
      const content = buildFinaleContent(snap);
      const ch = el('article', 'recap-chap recap-finale');
      ch.dataset.chap = 'finale';
      ch.dataset.ratio = st.ratio;

      const cardCol = el('div', 'recap-finale-col');
      cardCol.appendChild(setStagger(el('p', 'recap-eyebrow', content.archetypeTitle), 0));

      const heroLine = setStagger(el('div', 'recap-hero-line is-slam'), 1);
      const heroNum = el('div', 'recap-hero-num is-finale is-shimmer');
      heroNum.dataset.drumVal = content.heroValue;
      renderDrum(heroNum, content.heroValue, animate);
      heroLine.append(heroNum, el('span', 'recap-hero-unit', content.heroUnit));
      cardCol.appendChild(heroLine);

      cardCol.appendChild(setStagger(el('p', 'recap-lead is-finale', content.archetypeSummary), 2));

      // Floating Real Brand Icon Constellation (clickable to spotlight in 3D Skyline!)
      const iconTools = content.tools.filter((/** @type {any} */ tl) => !tl.isOther).slice(0, 5);
      if (iconTools.length) {
        const iconRow = setStagger(el('div', 'recap-finale-icons recap-izone'), 3);
        iconTools.forEach((/** @type {any} */ tl, /** @type {number} */ idx) => {
          const btn = el('button', 'recap-finale-orb-btn');
          btn.type = 'button';
          btn.setAttribute('aria-label', `${tl.displayLabel} ${tl.pct}%`);
          btn.appendChild(createBrandOrb(tl.id, false, tl.color, f, 'is-sm', 3 + idx));
          btn.onpointerenter = () => { st.spotTool = tl.id; st.hovInteract = true; };
          btn.onpointerleave = () => { st.spotTool = st.lockSpot; st.hovInteract = false; };
          btn.onclick = () => { st.lockSpot = st.lockSpot === tl.id ? '' : tl.id; st.spotTool = st.lockSpot; };
          iconRow.appendChild(btn);
        });
        cardCol.appendChild(iconRow);
      }

      // Borderless Swiss Hairline Plaque (ZERO cards!)
      const grid = el('div', 'recap-finale-grid');
      content.tiles.forEach((/** @type {any} */ tile, /** @type {number} */ idx) => {
        addHairlineStat(grid, tile.value, tile.label, 3 + idx);
      });
      cardCol.appendChild(grid);

      if (content.highlightText) {
        cardCol.appendChild(setStagger(el('div', 'recap-finale-hl', `★  ${content.highlightText}`), 6));
      }
      if (content.stamps.length) {
        const row = setStagger(el('div', 'recap-stamps'), 7);
        content.stamps.forEach((/** @type {any} */ stItem) => {
          row.appendChild(el('span', `recap-stamp${stItem.acc ? ' is-accent' : ''}`, stItem.label));
        });
        cardCol.appendChild(row);
      }

      const foot = el('div', 'recap-finale-foot');
      const sBar = el('div', 'recap-tool-bar');
      const sLeg = el('div', 'recap-tool-leg');
      content.tools.forEach((/** @type {any} */ tl) => {
        const color = visibleVendorColor(tl.color, f);
        const seg = el('div', 'recap-tool-seg');
        seg.style.width = `${tl.pct}%`;
        seg.style.backgroundColor = color;
        sBar.appendChild(seg);

        const item = el('span', 'recap-tool-leg-item');
        item.append(createInlineBrandMark(tl.isOther ? '' : tl.id, false, color, f), document.createTextNode(`${tl.displayLabel} ${tl.pct}%`));
        sLeg.appendChild(item);
      });
      if (content.territoryNote) sLeg.appendChild(el('span', 'recap-terr-note', content.territoryNote));
      foot.append(sBar, sLeg);

      ch.append(cardCol, foot);
      return ch;
    }
    /** @param {any} snap @returns {string[]} */
    function getChapterIds(snap) {
      return Array.isArray(snap?.chapterIds) && snap.chapterIds.length > 0
        ? snap.chapterIds
        : ['prologue', 'rhythm', 'finale'];
    }

    function activeChapterId() {
      const ids = getChapterIds(st.snapshot);
      return ids[clamp(st.chap, 0, ids.length - 1)] || 'finale';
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

    function syncBarLabels() {
      if (els.emptyTitle) els.emptyTitle.textContent = t('dashboard.recap.emptyTitle');
      if (els.emptyBody) els.emptyBody.textContent = t('dashboard.recap.emptyBody');
      const obsBtn = els.finishSeg?.querySelector('[data-finish="obsidian"]');
      const papBtn = els.finishSeg?.querySelector('[data-finish="paper"]');
      if (obsBtn) {
        obsBtn.textContent = t('dashboard.recap.finishObsidian');
        obsBtn.setAttribute('aria-pressed', String(st.finish === 'obsidian'));
      }
      if (papBtn) {
        papBtn.textContent = t('dashboard.recap.finishPaper');
        papBtn.setAttribute('aria-pressed', String(st.finish === 'paper'));
      }
      if (els.hideProjBtn) {
        els.hideProjBtn.textContent = t('dashboard.recap.hideProjects');
        els.hideProjBtn.setAttribute('aria-pressed', String(st.hideProjects));
      }
      if (els.prevBtn) {
        els.prevBtn.textContent = t('dashboard.recap.prev');
        els.prevBtn.setAttribute('aria-label', `${t('dashboard.recap.prev')} (←)`);
      }
      if (els.nextBtn) {
        els.nextBtn.textContent = t('dashboard.recap.next');
        els.nextBtn.setAttribute('aria-label', `${t('dashboard.recap.next')} (→)`);
      }
      if (els.pauseBtn) {
        els.pauseBtn.textContent = t(st.paused ? 'dashboard.recap.resume' : 'dashboard.recap.pause');
        els.pauseBtn.setAttribute('aria-label', `${els.pauseBtn.textContent} (Space)`);
      }
      if (els.skipFinaleBtn) {
        els.skipFinaleBtn.textContent = t('dashboard.recap.skipToCard');
        els.skipFinaleBtn.setAttribute('aria-label', `${t('dashboard.recap.skipToCard')} (End)`);
      }
      if (els.replayBtn) {
        els.replayBtn.textContent = t('dashboard.recap.replay');
        els.replayBtn.setAttribute('aria-label', `${t('dashboard.recap.replay')} (Home)`);
      }
      if (els.keyHint) {
        els.keyHint.textContent = t('dashboard.recap.keyHint');
        els.keyHint.classList.toggle('is-gone', st.hintDismissed);
      }
      if (els.privBadge) els.privBadge.textContent = t('dashboard.recap.privacyBadge');
      if (els.copyBtn) els.copyBtn.textContent = t('dashboard.recap.copyPng');
      if (els.saveBtn) els.saveBtn.textContent = t('dashboard.recap.exportPng');
      els.ratioSeg?.querySelectorAll('[data-ratio]').forEach((/** @type {any} */ btn) => {
        btn.setAttribute('aria-pressed', String(btn.dataset.ratio === st.ratio));
      });
    }

    function renderRangeSeg() {
      if (!els.rangeSeg) return;
      const thumb = els.rangeSeg.querySelector('.recap-seg-thumb');
      els.rangeSeg.innerHTML = '';
      if (thumb) els.rangeSeg.appendChild(thumb);
      const snap = st.snapshot;
      const ranges = snap?.availableRanges?.length ? snap.availableRanges : [{ id: 'rolling365', kind: 'rolling365' }];
      for (const r of ranges) {
        const b = document.createElement('button');
        b.type = 'button';
        b.dataset.range = r.id;
        b.setAttribute('aria-pressed', String(r.id === (snap?.rangeId || st.requestedRangeId)));
        const isRolling = r.kind === 'rolling365' || r.kind === 'rolling' || r.id === 'rolling365';
        b.textContent = isRolling ? t('dashboard.recap.rangeRolling12m') : r.id;
        b.onclick = () => {
          if (!st.snapshot || r.id === st.snapshot.rangeId) return;
          st.requestedRangeId = r.id;
          st.orbitYaw = 0;
          st.orbitPitch = 0;
          st.spotTool = '';
          st.lockSpot = '';
          rebuildSnapshot(true, false);
        };
        els.rangeSeg.appendChild(b);
      }
    }

    /** @param {boolean} [animate] */
    function buildChaptersDom(animate = false) {
      const snap = st.snapshot;
      if (!snap?.hasData) {
        if (els.chapters) els.chapters.innerHTML = '';
        if (els.stBars) els.stBars.innerHTML = '';
        return;
      }
      const f = FINISHES[st.finish === 'paper' ? 'paper' : 'obsidian'];
      const ids = getChapterIds(snap);
      els.chapters.innerHTML = '';

      /** @type {Record<string, () => HTMLElement>} */
      const builders = {
        prologue: () => buildPrologue(snap, f, animate),
        agentTime: () => buildAgentTime(snap, f, animate),
        conversation: () => buildConversation(snap, f, animate),
        rhythm: () => buildRhythm(snap),
        journey: () => buildJourney(snap, f),
        models: () => buildModels(snap, f),
        clock: () => buildClock(snap),
        bossFight: () => buildBossFight(snap, f, animate),
        engineRoom: () => buildEngineRoom(snap),
        territory: () => buildTerritory(snap),
        finale: () => buildFinaleDom(snap, f, animate)
      };

      for (const id of ids) {
        const fn = builders[id];
        if (fn) els.chapters.appendChild(fn());
      }

      els.stBars.innerHTML = '';
      ids.forEach((id, i) => {
        const isStar = id === 'finale';
        const seg = document.createElement('button');
        seg.type = 'button';
        seg.className = `recap-st-seg${isStar ? ' is-star' : ''}`;
        seg.dataset.idx = String(i);
        seg.setAttribute('aria-label', t(CHAPTER_TITLES[/** @type {keyof typeof CHAPTER_TITLES} */ (id)] || 'dashboard.recap.chap.finale'));
        if (isStar) seg.textContent = '★';
        else seg.appendChild(document.createElement('i'));
        seg.onclick = () => { dismissHint(); setChapter(i, false); };
        els.stBars.appendChild(seg);
      });
    }

    /** @param {number} idx @param {boolean} [cold] @param {boolean} [preserveProgress] */
    function setChapter(idx, cold = false, preserveProgress = false) {
      const snap = st.snapshot;
      if (!snap?.hasData) return;
      const ids = getChapterIds(snap);
      const nextIdx = clamp(idx, 0, ids.length - 1);
      const nextId = ids[nextIdx];
      st.chap = nextIdx;
      st.chapId = nextId;
      if (!preserveProgress) {
        st.chapElapsedMs = 0;
        st.chapEnterAt = performance.now();
        st.orbitYaw = 0;
        st.orbitPitch = 0;
      }

      const isFinale = nextId === 'finale';
      const rm = isReducedMotion();
      if (nextId === 'clock') st.dialProg = (cold || rm) ? 1 : 0;
      else if (nextId === 'journey') st.riverProg = (cold || rm) ? 1 : 0;
      if (isFinale) markRangeSeen(snap.rangeId);
      else if (nextIdx === 0 && !cold && !preserveProgress) st.wv = rm ? 1 : 0.22;

      container.querySelectorAll('.recap-chap').forEach((/** @type {any} */ c) => {
        const isOn = c.dataset.chap === nextId;
        c.classList.toggle('act', isOn);
        if (isOn && !cold && !preserveProgress && !rm) {
          c.querySelectorAll('[data-drum-val]').forEach((/** @type {any} */ dEl) => {
            renderDrum(dEl, dEl.dataset.drumVal || '', true);
          });
        }
      });

      els.stage.dataset.ratio = isFinale ? st.ratio : '16:9';
      const finaleEl = els.chapters.querySelector('.recap-finale');
      if (finaleEl) finaleEl.setAttribute('data-ratio', st.ratio);

      const storyTotal = Math.max(1, ids.filter((id) => id !== 'finale').length);
      const chapTitle = t(CHAPTER_TITLES[/** @type {keyof typeof CHAPTER_TITLES} */ (nextId)] || 'dashboard.recap.chap.finale');
      const numStr = String(nextIdx + 1).padStart(2, '0');
      const totStr = String(storyTotal).padStart(2, '0');
      if (els.stTag) els.stTag.textContent = isFinale ? `★ ${posterPeriodStamp(snap)}` : `${numStr} / ${totStr} · ${chapTitle}`;
      if (els.topProgress) {
        els.topProgress.textContent = isFinale
          ? t('dashboard.recap.topProgressFinale', { year: posterPeriodStamp(snap) })
          : t('dashboard.recap.topProgressStory', { current: numStr, total: totStr, title: chapTitle });
      }

      const spec = chapterSpec(nextId, snap);
      if (els.scrim) els.scrim.dataset.scrim = spec.scrim;
      if (cold) {
        st.cam.yaw = spec.cam.yaw;
        st.cam.pitch = spec.cam.pitch;
        st.cam.zoom = spec.cam.zoom;
        st.cam.panX = spec.cam.panX;
        st.cam.panY = spec.cam.panY;
      }

      if (els.storyRail) els.storyRail.classList.toggle('is-active', !isFinale);
      if (els.finaleRail) els.finaleRail.classList.toggle('is-active', isFinale);
      if (els.prevBtn) els.prevBtn.disabled = nextIdx <= 0;
      if (els.nextBtn) els.nextBtn.disabled = isFinale;
      if (els.exportStatus && !isFinale) els.exportStatus.textContent = '';

      container.querySelectorAll('.recap-st-seg').forEach((/** @type {any} */ seg, /** @type {number} */ i) => {
        const barFill = seg.querySelector('i');
        seg.classList.toggle('done', i < nextIdx);
        seg.classList.toggle('act', i === nextIdx);
        if (barFill) {
          if (i < nextIdx) barFill.style.transform = 'scaleX(1)';
          else if (i > nextIdx) barFill.style.transform = 'scaleX(0)';
          else barFill.style.transform = `scaleX(${rm ? 1 : clamp(st.chapElapsedMs / STORY_CHAPTER_MS, 0, 1)})`;
        }
      });
      requestAnimationFrame(moveAllThumbs);
    }

    /** @param {boolean} [animate] @param {boolean} [cold] @param {boolean} [preserveProgress] */
    function syncView(animate = false, cold = false, preserveProgress = false) {
      const snap = st.snapshot;
      const has = Boolean(snap?.hasData);
      els.empty?.classList.toggle('is-off', has);
      els.stageWrap?.classList.toggle('is-off', !has);
      els.bottomBar?.classList.toggle('is-off', !has);
      applyFinish();
      syncBarLabels();
      if (!has) {
        if (els.topProgress) els.topProgress.textContent = '';
        return;
      }
      const ids = getChapterIds(snap);
      let targetIdx = 0;
      if (preserveProgress && st.chapId) {
        const preservedIdx = ids.indexOf(st.chapId);
        targetIdx = preservedIdx >= 0 ? preservedIdx : clamp(st.chap, 0, ids.length - 1);
      } else if (hasSeenRange(snap.rangeId) && !animate) {
        targetIdx = ids.length - 1;
      }
      setChapter(targetIdx, cold, preserveProgress);
    }

    /** @param {string} text */
    function showNote(text) {
      if (!els.artNote) return;
      els.artNote.textContent = text;
      els.artNote.dataset.show = text ? '1' : '0';
    }

    /** @param {any} snap */
    function peakPinLabel(snap) {
      if (!snap?.peak) return '';
      return `${shortMonthDay(snap.peak.date, st.locale).toUpperCase()} · ${fmtTok(snap.peak.tokens)}`;
    }

    function exportDataUrl() {
      const snap = st.snapshot;
      if (!snap?.hasData) return '';
      const activeSpot = st.spotTool || st.lockSpot;
      const spotItem = activeSpot ? snap.tools.find((/** @type {any} */ x) => x.id === activeSpot) : null;
      const content = buildFinaleContent(snap);
      return renderFinalePng(snap, st.ratio, content, {
        finish: st.finish,
        spotTool: activeSpot,
        spotColor: spotItem ? spotItem.color : '',
        pkLabel: peakPinLabel(snap),
        orbitYaw: activeChapterId() === 'finale' ? st.orbitYaw : 0,
        orbitPitch: activeChapterId() === 'finale' ? st.orbitPitch : 0
      });
    }

    /** @param {HTMLCanvasElement | null} cv @param {number} fw @param {number} fh */
    function sizeCv(cv, fw, fh) {
      if (!cv) return null;
      const rc = cv.getBoundingClientRect();
      const w = Math.max(100, Math.round(rc.width || fw));
      const h = Math.max(100, Math.round(rc.height || fh));
      const dpr = Math.min(2.5, window.devicePixelRatio || 1);
      if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
        cv.width = Math.round(w * dpr);
        cv.height = Math.round(h * dpr);
      }
      const ctx = cv.getContext('2d');
      if (!ctx) return null;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      return { ctx, w, h };
    }

    /** @param {number} now */
    function tick(now) {
      const dt = st.lastTickNow > 0 ? clamp(now - st.lastTickNow, 0, 80) : 16;
      st.lastTickNow = now;
      const snap = st.snapshot;
      const rm = isReducedMotion();
      if (els.shell) els.shell.setAttribute('data-rm', rm ? '1' : '0');

      if (snap?.hasData && st.active) {
        if (st.wv < 1) st.wv = rm ? 1 : Math.min(1, st.wv + 0.011);
        if (!st.dragging && (Math.abs(st.vy) > 0.00015 || Math.abs(st.vp) > 0.00015)) {
          st.orbitYaw += st.vy;
          st.orbitPitch = clamp(st.orbitPitch + st.vp, -0.35, 0.72);
          st.vy *= 0.90;
          st.vp *= 0.90;
        }
        const cid = activeChapterId();
        const spec = chapterSpec(cid, snap);
        const k = rm ? 1 : 0.085;
        if (!Number.isFinite(st.cam.yaw)) st.cam.yaw = spec.cam.yaw;
        if (!Number.isFinite(st.cam.pitch)) st.cam.pitch = spec.cam.pitch;
        if (!Number.isFinite(st.cam.zoom)) st.cam.zoom = spec.cam.zoom;
        if (!Number.isFinite(st.cam.panX)) st.cam.panX = spec.cam.panX;
        if (!Number.isFinite(st.cam.panY)) st.cam.panY = spec.cam.panY;
        st.cam.yaw = lerp(st.cam.yaw, spec.cam.yaw + st.orbitYaw, k);
        st.cam.pitch = lerp(st.cam.pitch, clamp(spec.cam.pitch + st.orbitPitch, 0.22, 1.30), k);
        st.cam.zoom = lerp(st.cam.zoom, spec.cam.zoom, k);
        st.cam.panX = lerp(st.cam.panX, spec.cam.panX, k);
        st.cam.panY = lerp(st.cam.panY, spec.cam.panY, k);

        const idle = (!rm && !st.dragging && !st.hovDate) ? Math.sin((now - st.t0) * 0.00072) * 0.022 : 0;
        const cView = { yaw: st.cam.yaw + idle, pitch: st.cam.pitch, zoom: st.cam.zoom, panX: st.cam.panX, panY: st.cam.panY };
        const f = FINISHES[st.finish === 'paper' ? 'paper' : 'obsidian'];
        const activeSpot = cid === 'finale' ? (st.spotTool || st.lockSpot) : (cid === 'journey' ? st.journeyToolId : '');
        const spotObj = activeSpot ? snap.tools.find((/** @type {any} */ x) => x.id === activeSpot) : null;
        const eraPhase = cid === 'journey' && st.activeEra >= 0 ? snap.phases[st.activeEra] : null;
        const topModelVendor = cid === 'models' && snap.topModel ? resolveModelVendor(snap.topModel.id) : '';
        const silkSpot = spotObj
          ? visibleVendorColor(spotObj.color, f)
          : (eraPhase ? visibleVendorColor(eraPhase.color, f) : (topModelVendor ? visibleVendorColor(vendorColorForId(topModelVendor), f) : ''));

        const bgInfo = sizeCv(els.bgCv, 960, 540);
        if (bgInfo) drawSilkBg(bgInfo.ctx, bgInfo.w, bgInfo.h, f, now, silkSpot, rm);

        const skyInfo = sizeCv(els.skyCv, 960, 540);
        if (skyInfo) {
          if (spec.sky) {
            skyTargets = drawSkyline(skyInfo.ctx, skyInfo.w, skyInfo.h, f, snap, cView, st.wv, {
              mode: spec.mode,
              hovDate: cid === 'finale' ? st.hovDate : '',
              spotTool: cid === 'finale' ? activeSpot : '',
              spotColor: spotObj ? spotObj.color : '',
              activeEra: st.activeEra,
              activeWd: st.activeWd,
              hidePin: Boolean(spec.hidePin),
              pkLabel: peakPinLabel(snap),
              artRect: spec.artRect,
              rm
            }, now, false, animMap);
          } else {
            skyInfo.ctx.clearRect(0, 0, skyInfo.w, skyInfo.h);
            skyTargets = [];
          }
        }

        const fxInfo = sizeCv(els.fxCv, 960, 540);
        if (fxInfo) drawStageFx(fxInfo.ctx, fxInfo.w, fxInfo.h, f, snap, cid, now, rm);

        if (cid === 'clock' && snap.hasHourly) {
          st.dialProg = rm ? 1 : Math.min(1, st.dialProg + 0.032);
          const dialInfo = sizeCv(roleEl('dialCv'), 320, 320);
          if (dialInfo) drawClockDial(dialInfo.ctx, dialInfo.w, dialInfo.h, f, snap, st.dialProg, st.dialHour, now, rm);
        } else if (cid === 'journey' && snap.monthlyRiver?.hasRiver) {
          st.riverProg = rm ? 1 : Math.min(1, st.riverProg + 0.028);
          const rInfo = sizeCv(roleEl('riverCv'), 820, 140);
          if (rInfo) drawRiverCanvas(rInfo.ctx, rInfo.w, rInfo.h, f, snap, st.riverProg, st.riverIdx, st.journeyToolId);
        }

        if (cid !== 'finale') {
          const ids = getChapterIds(snap);
          if (!st.paused && !st.stageHover && !st.hovInteract && !st.dragging && !rm && dt > 0) {
            st.chapElapsedMs += dt;
            const actFill = els.stBars?.querySelector('.recap-st-seg.act i');
            if (actFill) /** @type {HTMLElement} */ (actFill).style.transform = `scaleX(${clamp(st.chapElapsedMs / STORY_CHAPTER_MS, 0, 1)})`;
            if (st.chapElapsedMs >= STORY_CHAPTER_MS) {
              if (st.chap < ids.length - 1) setChapter(st.chap + 1, false);
              else st.chapElapsedMs = STORY_CHAPTER_MS;
            }
          } else if (rm) {
            const actFill = els.stBars?.querySelector('.recap-st-seg.act i');
            if (actFill) /** @type {HTMLElement} */ (actFill).style.transform = 'scaleX(1)';
          }
        }
      }
      st.rafId = requestAnimationFrame(tick);
    }
    let sx = 0;
    let sy = 0;
    els.stage.addEventListener('pointerenter', () => { st.stageHover = true; });
    els.stage.addEventListener('pointerdown', (/** @type {PointerEvent} */ e) => {
      if (e.target && /** @type {HTMLElement} */ (e.target).closest('button, .recap-izone')) return;
      st.dragging = true;
      st.vy = 0;
      st.vp = 0;
      sx = e.clientX;
      sy = e.clientY;
      st.downAt = performance.now();
      st.dragMoved = false;
      els.stage.setPointerCapture(e.pointerId);
      els.stage.style.transform = 'none';
    });
    els.stage.addEventListener('pointermove', (/** @type {PointerEvent} */ e) => {
      const r = els.stage.getBoundingClientRect();
      const px = e.clientX - r.left;
      const py = e.clientY - r.top;
      if (r.width > 0 && r.height > 0) {
        st.ptrNx = clamp(px / r.width, 0, 1);
        st.ptrNy = clamp(py / r.height, 0, 1);
      }
      if (!isReducedMotion() && !st.dragging && r.width > 0 && r.height > 0) {
        els.stage.style.setProperty('--sx', `${(st.ptrNx * 100).toFixed(1)}%`);
        els.stage.style.setProperty('--sy', `${(st.ptrNy * 100).toFixed(1)}%`);
        els.stage.style.setProperty('--px', `${((st.ptrNx - 0.5) * 26).toFixed(1)}px`);
        els.stage.style.setProperty('--py', `${((st.ptrNy - 0.5) * 18).toFixed(1)}px`);
        els.stage.style.transform = `rotateX(${((0.5 - st.ptrNy) * 2.0).toFixed(2)}deg) rotateY(${((st.ptrNx - 0.5) * 2.4).toFixed(2)}deg)`;
      }
      if (st.dragging) {
        const dx = e.clientX - sx;
        const dy = e.clientY - sy;
        if (Math.hypot(dx, dy) > 4) st.dragMoved = true;
        st.vy = -dx * 0.0052;
        st.vp = dy * 0.0042;
        st.orbitYaw += st.vy;
        st.orbitPitch = clamp(st.orbitPitch + st.vp, -0.35, 0.72);
        sx = e.clientX;
        sy = e.clientY;
        st.hovDate = '';
        showNote('');
        return;
      }
      if (activeChapterId() === 'finale' && st.snapshot?.hasData) {
        let hit = '';
        for (let i = skyTargets.length - 1; i >= 0; i -= 1) {
          if (skyTargets[i].pg.some((/** @type {number[][]} */ p) => inPoly(px, py, p))) {
            hit = skyTargets[i].c.date;
            break;
          }
        }
        st.hovDate = hit;
        if (hit) {
          const cell = st.snapshot.cells.find((/** @type {any} */ x) => x.date === hit);
          showNote(cell?.active
            ? `${cell.date} · ${fmtTok(cell.tokens)}${cell.topClientLabel ? ` · ${cell.topClientLabel}` : ''}`
            : `${hit} · ${t('dashboard.recap.restDay')}`);
        } else {
          showNote('');
        }
      }
    });
    const endStagePtr = (/** @type {PointerEvent} */ e) => {
      const quickTap = st.dragging && !st.dragMoved && (performance.now() - st.downAt <= 260) && e.type === 'pointerup';
      if (quickTap && activeChapterId() !== 'finale') {
        const r = els.stage.getBoundingClientRect();
        const nx = (e.clientX - r.left) / Math.max(1, r.width);
        const ids = getChapterIds(st.snapshot);
        dismissHint();
        if (nx <= 0.30 && st.chap > 0) setChapter(st.chap - 1, false);
        else if (nx > 0.30 && st.chap < ids.length - 1) setChapter(st.chap + 1, false);
      }
      st.dragging = false;
    };
    els.stage.addEventListener('pointerup', endStagePtr);
    els.stage.addEventListener('pointercancel', endStagePtr);
    els.stage.addEventListener('pointerleave', () => {
      st.stageHover = false;
      st.hovInteract = false;
      st.dragging = false;
      st.hovDate = '';
      st.ptrNx = 0.5;
      st.ptrNy = 0.5;
      showNote('');
      els.stage.style.transform = 'none';
    });

    container.querySelectorAll('[data-finish]').forEach((/** @type {any} */ b) => {
      b.onclick = () => {
        st.finish = b.dataset.finish;
        buildChaptersDom(false);
        syncView(false, true, true);
      };
    });
    container.querySelectorAll('[data-ratio]').forEach((/** @type {any} */ b) => {
      b.onclick = () => {
        st.ratio = b.dataset.ratio;
        syncBarLabels();
        const finaleEl = els.chapters?.querySelector('.recap-finale');
        if (finaleEl) finaleEl.setAttribute('data-ratio', st.ratio);
        els.stage.dataset.ratio = activeChapterId() === 'finale' ? st.ratio : '16:9';
        if (els.scrim && activeChapterId() === 'finale') {
          els.scrim.dataset.scrim = st.ratio === '16:9' ? 'left' : 'top';
        }
        requestAnimationFrame(moveAllThumbs);
      };
    });
    if (els.hideProjBtn) {
      els.hideProjBtn.onclick = () => {
        st.hideProjects = !st.hideProjects;
        buildChaptersDom(false);
        syncView(false, true, true);
      };
    }
    els.replayBtn.onclick = () => {
      if (st.pendingRefresh) {
        st.historyRef = st.latestHistory;
        st.sessionsRef = st.latestSessions;
        st.projectsRef = st.latestProjects;
        st.deviceNamesRef = st.latestDeviceNames;
        st.pendingRefresh = false;
        rebuildSnapshot(false, false);
      }
      st.paused = false;
      st.wv = isReducedMotion() ? 1 : 0.22;
      setChapter(0, false);
    };
    els.pauseBtn.onclick = () => { dismissHint(); st.paused = !st.paused; syncBarLabels(); };
    els.prevBtn.onclick = () => { dismissHint(); if (st.chap > 0) setChapter(st.chap - 1, false); };
    els.nextBtn.onclick = () => {
      dismissHint();
      const ids = getChapterIds(st.snapshot);
      if (st.chap < ids.length - 1) setChapter(st.chap + 1, false);
    };
    els.skipFinaleBtn.onclick = () => {
      dismissHint();
      const ids = getChapterIds(st.snapshot);
      setChapter(ids.length - 1, false);
    };
    if (els.keyHint) els.keyHint.onclick = dismissHint;

    els.copyBtn.onclick = async () => {
      const dataUrl = exportDataUrl();
      if (!dataUrl) return;
      try {
        if (typeof options.copyImage === 'function') {
          await options.copyImage(dataUrl);
        } else if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
          const blob = await (await fetch(dataUrl)).blob();
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        } else {
          throw new Error('clipboard-unavailable');
        }
        els.exportStatus.textContent = t('dashboard.recap.copiedStatus', { ratio: st.ratio });
      } catch (_) {
        els.exportStatus.textContent = t('dashboard.recap.exportFailed');
      }
    };
    els.saveBtn.onclick = async () => {
      const dataUrl = exportDataUrl();
      if (!dataUrl) return;
      const defaultName = `token-monitor-recap-${st.snapshot?.rangeId || 'year'}-${st.ratio.replace(':', 'x')}-${st.finish}.png`;
      try {
        if (typeof options.saveImage === 'function') {
          const res = await options.saveImage({ dataUrl, defaultName });
          if (res?.canceled) return;
        } else {
          const a = document.createElement('a');
          a.download = defaultName;
          a.href = dataUrl;
          a.click();
        }
        els.exportStatus.textContent = t('dashboard.recap.savedStatus', { ratio: st.ratio });
      } catch (_) {
        els.exportStatus.textContent = t('dashboard.recap.exportFailed');
      }
    };

    const onKeyDown = (/** @type {KeyboardEvent} */ e) => {
      if (!st.active || !st.snapshot?.hasData) return;
      const activeEl = /** @type {HTMLElement | null} */ (document.activeElement);
      if (activeEl && activeEl.closest('input, textarea, select, [popover]:popover-open')) return;
      const ids = getChapterIds(st.snapshot);
      const isFinale = activeChapterId() === 'finale';
      if (e.key === 'ArrowRight' && st.chap < ids.length - 1) {
        e.preventDefault();
        dismissHint();
        setChapter(st.chap + 1, false);
      } else if (e.key === 'ArrowLeft' && st.chap > 0) {
        e.preventDefault();
        dismissHint();
        setChapter(st.chap - 1, false);
      } else if (e.key === 'Home') {
        e.preventDefault();
        dismissHint();
        els.replayBtn.click();
      } else if (e.key === 'End' && !isFinale) {
        e.preventDefault();
        dismissHint();
        setChapter(ids.length - 1, false);
      } else if (e.code === 'Space' && !isFinale && (!activeEl || activeEl === document.body || container.contains(activeEl))) {
        e.preventDefault();
        els.pauseBtn.click();
      }
    };
    document.addEventListener('keydown', onKeyDown);

    /** @param {boolean} [animateReveal] @param {boolean} [preserveProgress] */
    function rebuildSnapshot(animateReveal = false, preserveProgress = false) {
      const snap = model.buildRecapSnapshot(st.historyRef, {
        todayKey: options.getTodayKey ? options.getTodayKey() : '',
        rangeId: st.requestedRangeId,
        clientLabel: options.clientLabel,
        vendorColor: options.vendorColor,
        sessions: st.sessionsRef || [],
        projects: st.projectsRef || [],
        deviceNames: st.deviceNamesRef || {}
      });
      st.snapshot = snap;
      st.activeWd = snap.topWeekday;
      if (snap.rangeId) st.requestedRangeId = snap.rangeId;
      preloadBrandIcons(snap);
      animMap.clear();
      syncBarLabels();
      renderRangeSeg();
      const shouldAnimate = Boolean(animateReveal && !preserveProgress && !hasSeenRange(snap.rangeId));
      buildChaptersDom(shouldAnimate);
      if ((!st.coldInitialized && snap?.hasData && !animateReveal) || (preserveProgress && snap?.hasData)) {
        st.coldInitialized = true;
        const chaps = Array.from(container.querySelectorAll('.recap-chap'));
        chaps.forEach((/** @type {any} */ c) => { c.style.transition = 'none'; });
        syncView(false, true, preserveProgress);
        requestAnimationFrame(() => requestAnimationFrame(() => {
          chaps.forEach((/** @type {any} */ c) => { c.style.transition = ''; });
        }));
      } else {
        syncView(animateReveal, !animateReveal, false);
      }
    }

    /** @param {any} payload */
    function update(payload = {}) {
      if (payload.locale) st.locale = payload.locale;
      if (payload.currency) st.currency = payload.currency;
      if (typeof payload.reduceMotion === 'boolean') st.reduceMotion = payload.reduceMotion;
      const nextSettingsKey = `${st.locale}|${st.currency}|${payload.vendorKey || ''}|${st.reduceMotion}`;
      const deviceChanged = payload.deviceId !== undefined && payload.deviceId !== st.deviceId;
      const historyChanged = payload.history !== st.historyRef;
      const settingsChanged = nextSettingsKey !== st.settingsKey;

      if (deviceChanged) {
        st.deviceId = payload.deviceId;
        st.requestedRangeId = '';
        st.lockSpot = '';
        st.lockEra = -1;
        st.activeEra = -1;
        st.dialHour = -1;
        st.riverIdx = -1;
        st.journeyToolId = '';
        st.journeyLockId = '';
        st.sessionsRef = null;
        st.projectsRef = null;
        st.deviceNamesRef = undefined;
        st.hasSessions = false;
        st.hasProjects = false;
        st.pendingRefresh = false;
      }

      const incomingSessions = Array.isArray(payload.sessions) ? payload.sessions : [];
      const incomingProjects = Array.isArray(payload.projects) ? payload.projects : [];
      const effectiveSessions = incomingSessions.length > 0 ? incomingSessions : (st.sessionsRef || []);
      const effectiveProjects = incomingProjects.length > 0 ? incomingProjects : (st.projectsRef || []);
      const effectiveDeviceNames = payload.deviceNames || st.deviceNamesRef || {};
      st.latestHistory = payload.history;
      st.latestSessions = effectiveSessions;
      st.latestProjects = effectiveProjects;
      st.latestDeviceNames = effectiveDeviceNames;

      const detailArrived = (!st.hasSessions && effectiveSessions.length > 0)
        || (!st.hasProjects && effectiveProjects.length > 0);
      const mustRebuildNow = !st.snapshot || !st.snapshot.hasData || deviceChanged || settingsChanged || detailArrived;

      if (mustRebuildNow) {
        const preserveProgress = Boolean(st.snapshot?.hasData) && !deviceChanged && !settingsChanged && detailArrived;
        st.historyRef = payload.history;
        st.sessionsRef = effectiveSessions;
        st.projectsRef = effectiveProjects;
        st.deviceNamesRef = effectiveDeviceNames;
        st.hasSessions = effectiveSessions.length > 0;
        st.hasProjects = effectiveProjects.length > 0;
        st.detailKey = payload.detailKey || '';
        st.settingsKey = nextSettingsKey;
        st.pendingRefresh = false;
        rebuildSnapshot(false, preserveProgress);
      } else if (historyChanged || payload.detailKey !== st.detailKey) {
        st.detailKey = payload.detailKey || '';
        st.pendingRefresh = true;
      } else {
        requestAnimationFrame(moveAllThumbs);
      }
    }

    /** @param {boolean} active */
    function setActive(active) {
      const next = Boolean(active);
      if (st.active === next) return;
      st.active = next;
      if (next) {
        st.lastTickNow = performance.now();
        if (st.pendingRefresh) {
          st.historyRef = st.latestHistory;
          st.sessionsRef = st.latestSessions;
          st.projectsRef = st.latestProjects;
          st.deviceNamesRef = st.latestDeviceNames;
          st.hasSessions = Array.isArray(st.sessionsRef) && st.sessionsRef.length > 0;
          st.hasProjects = Array.isArray(st.projectsRef) && st.projectsRef.length > 0;
          st.pendingRefresh = false;
          rebuildSnapshot(false, true);
        }
        requestAnimationFrame(moveAllThumbs);
        if (!st.rafId) st.rafId = requestAnimationFrame(tick);
      } else if (st.rafId) {
        cancelAnimationFrame(st.rafId);
        st.rafId = 0;
      }
    }

    function destroy() {
      setActive(false);
      document.removeEventListener('keydown', onKeyDown);
      container.innerHTML = '';
    }

    return {
      update,
      setActive,
      resize: () => requestAnimationFrame(moveAllThumbs),
      destroy
    };
  }

  return {
    createRecapController
  };
});
