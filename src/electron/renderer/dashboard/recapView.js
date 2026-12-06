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

  /** @param {number} W @param {number} H @param {number} w @param {any} cam @param {boolean} isExport */
  function fitBox(W, H, w, cam, isExport) {
    const bx0 = -w / 2 - 0.5;
    const bx1 = w / 2 + 0.5;
    const pts = [
      [bx0, 0, -4], [bx1, 0, -4], [bx1, 0, 4.9], [bx0, 0, 4.9],
      [bx0, 3.65, -4], [bx1, 3.65, -4], [bx1, 3.65, 4.9], [bx0, 3.65, 4.9]
    ];
    let x0 = 1e9;
    let x1 = -1e9;
    let y0 = 1e9;
    let y1 = -1e9;
    for (const [x, y, z] of pts) {
      const p = projU(x, y, z, ISO_CAM, w);
      if (p.x < x0) x0 = p.x;
      if (p.x > x1) x1 = p.x;
      if (p.y < y0) y0 = p.y;
      if (p.y > y1) y1 = p.y;
    }
    const px = Math.min(26, W * 0.05);
    const nomH = isExport ? H * 0.90 : Math.min(265, H * 0.54);
    const aw = Math.max(40, W - px * 2);
    const ah = Math.max(40, nomH);
    const scale = Math.min(
      (aw * 0.5) / Math.max(1e-6, Math.max(Math.abs(x0), Math.abs(x1))),
      (ah * 0.5) / Math.max(1e-6, Math.max(Math.abs(y0), Math.abs(y1)))
    );
    const sc = W / 728;
    return {
      cx: W * 0.5 + (cam.panX || 0) * sc,
      cy: H * 0.5 + (cam.panY || 0) * sc,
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
    const fit = fitBox(W, H, w, cam, isExport);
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

  /** @param {any} snap @param {string} ratio @param {any} opts */
  function renderPosterPng(snap, ratio, opts) {
    /** @type {Record<string, [number, number]>} */
    const dims = { '16:9': [2400, 1350], '1:1': [1800, 1800], '4:5': [1600, 2000] };
    const [W, H] = dims[ratio] || dims['16:9'];
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';
    const f = FINISHES[opts.finish === 'paper' ? 'paper' : 'obsidian'];
    const pad = 110;
    const sans = '-apple-system,BlinkMacSystemFont,"SF Pro Display","PingFang HK",sans-serif';
    const mono = 'ui-monospace,"SF Mono",Menlo,monospace';
    ctx.fillStyle = f.bg;
    ctx.fillRect(0, 0, W, H);
    drawSilkBg(ctx, W, H, f, performance.now(), opts.spotColor || '', true);
    ctx.strokeStyle = rgba(f.lr, f.light ? 0.12 : 0.09);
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

    ctx.fillStyle = f.fg;
    ctx.font = `700 36px ${mono}`;
    ctx.fillText('Σ', pad, pad + 14);
    ctx.font = `600 34px ${sans}`;
    ctx.fillText('Token Monitor', pad + 42, pad + 13);
    ctx.fillStyle = f.mu;
    ctx.font = `400 24px ${mono}`;
    ctx.textAlign = 'right';
    ctx.fillText(opts.stamp || '', W - pad, pad + 12);
    ctx.textAlign = 'left';

    const yH = pad + 150;
    ctx.fillStyle = f.fg;
    ctx.font = `600 144px ${sans}`;
    ctx.fillText(opts.heroTokensText, pad, yH);
    const tw = ctx.measureText(opts.heroTokensText).width;
    ctx.fillStyle = f.mu;
    ctx.font = `500 28px ${mono}`;
    ctx.fillText(opts.tokensUnit, pad + tw + 22, yH - 8);
    ctx.font = `400 26px ${sans}`;
    ctx.fillText(opts.posterSub, pad, yH + 52);

    const stats = opts.posterStats || [];
    const statW = W >= 1900 ? 640 : 540;
    const gap = statW / Math.max(1, stats.length);
    if (W >= 1800) {
      stats.forEach((/** @type {any} */ s, /** @type {number} */ i) => {
        const sx = W - pad - statW + i * gap;
        ctx.strokeStyle = rgba(f.lr, 0.12);
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(sx, yH - 78);
        ctx.lineTo(sx, yH + 6);
        ctx.stroke();
        ctx.fillStyle = f.fg;
        ctx.font = `500 42px ${sans}`;
        ctx.fillText(s.v, sx + 26, yH - 36);
        ctx.fillStyle = f.mu;
        ctx.font = `400 23px ${sans}`;
        ctx.fillText(s.k, sx + 26, yH + 6);
      });
    } else {
      const sy2 = yH + 120;
      stats.forEach((/** @type {any} */ s, /** @type {number} */ i) => {
        const sx = pad + i * 440;
        if (i > 0) {
          ctx.strokeStyle = rgba(f.lr, 0.12);
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(sx - 28, sy2 - 46);
          ctx.lineTo(sx - 28, sy2 + 12);
          ctx.stroke();
        }
        ctx.fillStyle = f.fg;
        ctx.font = `500 42px ${sans}`;
        ctx.fillText(s.v, sx, sy2 - 12);
        ctx.fillStyle = f.mu;
        ctx.font = `400 23px ${sans}`;
        ctx.fillText(s.k, sx, sy2 + 24);
      });
    }

    const ay = W >= 1800 ? yH + 90 : yH + 175;
    const aH = H - ay - pad - 115;
    const aW = W - pad * 2;
    const exCam = {
      yaw: ISO_CAM.yaw + (opts.orbitYaw || 0),
      pitch: clamp(ISO_CAM.pitch + (opts.orbitPitch || 0), 0.22, 1.30),
      zoom: 1.0,
      panX: 0,
      panY: 0
    };
    ctx.save();
    ctx.translate(pad, ay);
    drawSkyline(ctx, aW, aH, f, snap, exCam, 1, {
      mode: 'poster',
      spotTool: opts.spotTool || '',
      spotColor: opts.spotColor || '',
      pkLabel: opts.pkLabel || '',
      rm: true
    }, 0, true, new Map());
    ctx.restore();

    const tools = opts.tools || [];
    const by = H - pad - 62;
    let bx = pad;
    const bw = W - pad * 2 - Math.max(0, tools.length - 1) * 4;
    tools.forEach((/** @type {any} */ tItem) => {
      const sw = (bw * tItem.pct) / 100;
      ctx.fillStyle = visibleVendorColor(tItem.color, f);
      ctx.fillRect(bx, by, sw, 5);
      bx += sw + 4;
    });
    let lx = pad;
    const ly = by + 48;
    ctx.font = `500 24px ${sans}`;
    tools.forEach((/** @type {any} */ tItem) => {
      const col = visibleVendorColor(tItem.color, f);
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.arc(lx + 7, ly - 8, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = f.mu;
      const label = `${tItem.displayLabel} ${tItem.pct}%`;
      ctx.fillText(label, lx + 24, ly);
      lx += ctx.measureText(label).width + 44;
    });
    ctx.fillStyle = f.mu;
    ctx.font = `400 22px ${mono}`;
    ctx.textAlign = 'right';
    ctx.fillText(opts.colophon || 'TOKEN MONITOR', W - pad, ly);
    ctx.textAlign = 'left';
    return canvas.toDataURL('image/png');
  }
  /** @param {HTMLElement} root */
  function buildDomShell(root) {
    root.innerHTML = `
      <div class="dash-recap-shell">
        <div class="recap-bar" data-role="topBar">
          <div class="recap-cg">
            <div class="recap-seg" data-seg="mode" role="group">
              <span class="recap-seg-thumb" aria-hidden="true"></span>
              <button class="recap-sb" data-mode="story" type="button" aria-pressed="true"></button>
              <button class="recap-sb" data-mode="poster" type="button" aria-pressed="false"></button>
            </div>
            <div class="recap-seg" data-seg="range" role="group"></div>
          </div>
          <div class="recap-cg">
            <div class="recap-seg" data-seg="finish" role="group">
              <span class="recap-seg-thumb" aria-hidden="true"></span>
              <button class="recap-sb" data-finish="obsidian" type="button" aria-pressed="true"></button>
              <button class="recap-sb" data-finish="paper" type="button" aria-pressed="false"></button>
            </div>
            <button class="recap-pill" data-act="hideCost" type="button" aria-pressed="false"></button>
            <button class="recap-bsec" data-act="replay" type="button"></button>
          </div>
        </div>

        <div class="recap-empty hidden" data-role="empty">
          <h2 data-role="emptyTitle"></h2>
          <p data-role="emptyBody"></p>
        </div>

        <div class="recap-stage-wrap" data-role="stageWrap">
          <section class="recap-stage" data-role="stage" data-finish="obsidian">
            <canvas class="recap-bg-cv" data-role="bgCv" aria-hidden="true"></canvas>
            <canvas class="recap-sky-cv" data-role="skyCv" aria-hidden="true"></canvas>
            <div class="recap-scrim" data-role="scrim" data-scrim="top" aria-hidden="true"></div>
            <div class="recap-sheen" aria-hidden="true"></div>
            <span class="recap-xm recap-xm1" aria-hidden="true">+</span>
            <span class="recap-xm recap-xm2" aria-hidden="true">+</span>
            <span class="recap-xm recap-xm3" aria-hidden="true">+</span>
            <span class="recap-xm recap-xm4" aria-hidden="true">+</span>

            <div class="recap-view is-inactive" data-role="posterView" aria-hidden="true">
              <header class="recap-p-head">
                <div class="recap-p-brand">
                  <svg fill="currentColor" viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><text x="12" y="12.57" text-anchor="middle" dominant-baseline="central" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-weight="700" font-size="28">&#931;</text></svg>
                  <span>Token Monitor</span>
                </div>
                <span class="recap-p-stamp" data-role="posterStamp"></span>
              </header>
              <div class="recap-p-metrics">
                <div class="recap-p-hero">
                  <div class="recap-p-val">
                    <div class="recap-drum" data-role="heroDrum"></div>
                    <span class="recap-p-unit" data-role="posterUnit"></span>
                  </div>
                  <div class="recap-p-sub" data-role="posterSub"></div>
                </div>
                <div class="recap-p-stats" data-role="posterStats"></div>
              </div>
              <div class="recap-art-box"><div class="recap-art-note" data-role="artNote"></div></div>
              <footer class="recap-p-foot">
                <div class="recap-sbar" data-role="sBar" aria-hidden="true"></div>
                <div class="recap-pfm">
                  <div class="recap-leg" data-role="sLeg"></div>
                  <span class="recap-p-mark" data-role="footHint"></span>
                </div>
              </footer>
            </div>

            <div class="recap-view" data-role="storyView" aria-hidden="false">
              <div class="recap-st-top">
                <div class="recap-st-bars" data-role="stBars"></div>
                <div class="recap-p-head">
                  <div class="recap-p-brand">
                    <svg fill="currentColor" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><text x="12" y="12.57" text-anchor="middle" dominant-baseline="central" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-weight="700" font-size="28">&#931;</text></svg>
                    <span>Token Monitor</span>
                  </div>
                  <span class="recap-p-stamp" data-role="stTag"></span>
                </div>
              </div>
              <div class="recap-st-chapters" data-role="chapters"></div>
              <div class="recap-st-foot">
                <span data-role="stHint"></span>
                <div class="recap-cg">
                  <button class="recap-st-btn" data-act="pause" type="button"></button>
                  <button class="recap-st-btn" data-act="prev" type="button"></button>
                  <button class="recap-st-btn" data-act="next" type="button"></button>
                </div>
              </div>
            </div>
          </section>
        </div>

        <footer class="recap-abar" data-role="actionBar">
          <div class="recap-pnote">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.5l5 2v4c0 3.3-2.1 5.8-5 7-2.9-1.2-5-3.7-5-7v-4l5-2z"/><path d="M5.8 8.2l1.5 1.5 3-3.2"/></svg>
            <span data-role="privacyNote"></span>
          </div>
          <div class="recap-cg">
            <div class="recap-seg" data-seg="ratio" role="group">
              <span class="recap-seg-thumb" aria-hidden="true"></span>
              <button class="recap-sb" data-ratio="16:9" type="button" aria-pressed="true">16:9</button>
              <button class="recap-sb" data-ratio="1:1" type="button" aria-pressed="false">1:1</button>
              <button class="recap-sb" data-ratio="4:5" type="button" aria-pressed="false">4:5</button>
            </div>
            <span class="recap-stat" data-role="exportStatus" aria-live="polite"></span>
            <button class="recap-bsec" data-act="copyPng" type="button"></button>
            <button class="recap-bpri" data-act="savePng" type="button"></button>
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
      topBar: roleEl('topBar'),
      empty: roleEl('empty'),
      emptyTitle: roleEl('emptyTitle'),
      emptyBody: roleEl('emptyBody'),
      stageWrap: roleEl('stageWrap'),
      actionBar: roleEl('actionBar'),
      stage: roleEl('stage'),
      bgCv: roleEl('bgCv'),
      skyCv: roleEl('skyCv'),
      scrim: roleEl('scrim'),
      posterView: roleEl('posterView'),
      storyView: roleEl('storyView'),
      posterStamp: roleEl('posterStamp'),
      heroDrum: roleEl('heroDrum'),
      posterUnit: roleEl('posterUnit'),
      posterSub: roleEl('posterSub'),
      posterStats: roleEl('posterStats'),
      artNote: roleEl('artNote'),
      sBar: roleEl('sBar'),
      sLeg: roleEl('sLeg'),
      footHint: roleEl('footHint'),
      stBars: roleEl('stBars'),
      stTag: roleEl('stTag'),
      chapters: roleEl('chapters'),
      stHint: roleEl('stHint'),
      privacyNote: roleEl('privacyNote'),
      exportStatus: roleEl('exportStatus'),
      modeSeg: container.querySelector('[data-seg="mode"]'),
      rangeSeg: container.querySelector('[data-seg="range"]'),
      finishSeg: container.querySelector('[data-seg="finish"]'),
      ratioSeg: container.querySelector('[data-seg="ratio"]'),
      hideBtn: container.querySelector('[data-act="hideCost"]'),
      replayBtn: container.querySelector('[data-act="replay"]'),
      pauseBtn: container.querySelector('[data-act="pause"]'),
      prevBtn: container.querySelector('[data-act="prev"]'),
      nextBtn: container.querySelector('[data-act="next"]'),
      copyBtn: container.querySelector('[data-act="copyPng"]'),
      saveBtn: container.querySelector('[data-act="savePng"]')
    };

    const st = {
      mode: 'story',
      finish: options.defaultFinish === 'paper' ? 'paper' : 'obsidian',
      hideCost: false,
      ratio: '16:9',
      requestedRangeId: '',
      chap: 0,
      paused: false,
      hovInteract: false,
      activeEra: -1,
      lockEra: -1,
      activeWd: 2,
      spotTool: '',
      lockSpot: '',
      hovDate: '',
      cam: { yaw: -0.16, pitch: 0.29, zoom: 0.98, panX: 0, panY: 96 },
      orbitYaw: 0,
      orbitPitch: 0,
      dragging: false,
      dragMoved: false,
      vy: 0,
      vp: 0,
      wv: 1,
      active: false,
      rafId: 0,
      t0: performance.now(),
      cT0: performance.now(),
      reduceMotion: Boolean(options.reduceMotion),
      locale: options.locale || 'en',
      currency: options.currency || 'USD',
      deviceId: 'all',
      historyRef: null,
      settingsKey: '',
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
    const isReducedMotion = () => Boolean(st.reduceMotion || window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);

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
      moveThumb(els.modeSeg);
      moveThumb(els.rangeSeg);
      moveThumb(els.finishSeg);
      moveThumb(els.ratioSeg);
    }

    function applyFinish() {
      const f = FINISHES[st.finish === 'paper' ? 'paper' : 'obsidian'];
      const s = els.stage.style;
      els.stage.setAttribute('data-finish', f.id);
      s.setProperty('--p-bg', f.bg);
      s.setProperty('--p-fg', f.fg);
      s.setProperty('--p-mu', f.mu);
      s.setProperty('--p-line', f.line);
      s.setProperty('--p-rim', f.rim);
      s.setProperty('--p-scrim-a', f.scrimA);
      s.setProperty('--p-scrim-b', f.scrimB);
    }
    /** @param {number} idx */
    function chapterSpec(idx) {
      const snap = st.snapshot;
      const pkPan = snap ? snap.peakFocusPanX : -80;
      const specs = [
        { tag: t('dashboard.recap.ch1Tag'), scrim: 'top', mode: 'wave', cam: { yaw: -0.16, pitch: 0.29, zoom: 0.98, panX: 0, panY: 96 } },
        { tag: t('dashboard.recap.ch2Tag'), scrim: 'top', mode: 'parallel', cam: { yaw: 0.44, pitch: 0.42, zoom: 1.08, panX: -24, panY: 112 } },
        { tag: t('dashboard.recap.ch3Tag'), scrim: 'top', mode: 'eras', cam: { yaw: 0.04, pitch: 0.54, zoom: 1.02, panX: 0, panY: 106 } },
        { tag: t('dashboard.recap.ch4Tag'), scrim: 'left', mode: 'streak', cam: { yaw: -0.34, pitch: 0.43, zoom: 1.44, panX: pkPan, panY: 54 } },
        { tag: t('dashboard.recap.ch5Tag'), scrim: 'top', mode: 'weekday', cam: { yaw: 0.12, pitch: 0.86, zoom: 1.04, panX: 0, panY: 108 } },
        { tag: t('dashboard.recap.ch6Tag'), scrim: 'top', mode: 'hero', cam: { yaw: 0.24, pitch: 0.50, zoom: 1.0, panX: 0, panY: 96 } }
      ];
      return specs[idx] || specs[0];
    }

    /** @param {any} snap */
    function posterStatsList(snap) {
      const out = [
        { v: String(snap.activeDays), k: t('dashboard.recap.longestStreakShort', { days: snap.longestStreak }) }
      ];
      if (snap.hasActiveTime) {
        out.push({
          v: fmtDur(snap.activeTimeMs),
          k: snap.longestContinuousMs >= 60_000
            ? fmtDur(snap.longestContinuousMs)
            : t('dashboard.recap.activeTime')
        });
      } else if (snap.hasOutput) {
        out.push({ v: fmtTok(snap.outputTokens), k: t('dashboard.tooltip.output') });
      } else if (snap.busiestMonth) {
        out.push({
          v: localizedMonthName(snap.busiestMonth.month, st.locale, 'short'),
          k: t('dashboard.recap.peakMonthShort', { share: snap.busiestMonth.sharePct })
        });
      }
      if (!st.hideCost && snap.hasCost) {
        out.push({ v: fmtCost(snap.totalCost, snap.unpricedTokens), k: t('dashboard.recap.totalCost') });
      } else if (snap.hasCache) {
        out.push({ v: `${snap.cacheHitPct}%`, k: t('dashboard.recap.cacheHit') });
      } else {
        out.push({ v: `${snap.activeClientCount}`, k: t('dashboard.topology.colTools') });
      }
      return out;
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
          return t('dashboard.recap.archExplorerSummary', {
            days: snap.activeDays,
            topValue
          });
        }
      }
    }

    /** @param {any} snap */
    function posterSubtitleText(snap) {
      const arch = archetypeTitle(snap);
      const topTool = snap.tools.find((/** @type {any} */ x) => !x.isOther);
      const topLabel = snap.topModel?.label || topTool?.label || '';
      let highlight;
      if (snap.trajectoryKind === 'accelerated') {
        highlight = t('dashboard.recap.posterHLAccel', { ratio: snap.accelerationRatio });
      } else if (snap.activeDays >= 15 && snap.daysToHalfPct <= 22) {
        highlight = t('dashboard.recap.posterHLConc', { days: snap.daysToHalf });
      } else if (snap.hasCache && snap.cacheHitPct >= 50) {
        highlight = t('dashboard.recap.posterHLCache', { pct: snap.cacheHitPct });
      } else if (snap.spanCalendarDays >= 14) {
        highlight = t('dashboard.recap.daysPerWeekValue', { rate: snap.daysPerWeek });
      } else {
        highlight = t('dashboard.recap.posterHLDays', { days: snap.activeDays });
      }
      return topLabel ? `${arch} · ${topLabel} · ${highlight}` : `${arch} · ${highlight}`;
    }

    function syncBarLabels() {
      const storyBtn = container.querySelector('[data-mode="story"]');
      const posterBtn = container.querySelector('[data-mode="poster"]');
      const obsBtn = container.querySelector('[data-finish="obsidian"]');
      const papBtn = container.querySelector('[data-finish="paper"]');
      if (storyBtn) storyBtn.textContent = t('dashboard.recap.modeStory');
      if (posterBtn) posterBtn.textContent = t('dashboard.recap.modePoster');
      if (obsBtn) obsBtn.textContent = t('dashboard.recap.finishObsidian');
      if (papBtn) papBtn.textContent = t('dashboard.recap.finishPaper');
      els.hideBtn.textContent = t('dashboard.recap.hideCost');
      els.replayBtn.textContent = t('dashboard.recap.replay');
      els.privacyNote.textContent = t('dashboard.recap.privacyNote');
      els.copyBtn.textContent = t('dashboard.recap.copyPng');
      els.saveBtn.textContent = t('dashboard.recap.savePng');
      els.emptyTitle.textContent = t('dashboard.recap.emptyTitle');
      els.emptyBody.textContent = t('dashboard.recap.emptyBody');
    }

    function renderRangeSeg() {
      const snap = st.snapshot;
      const seg = els.rangeSeg;
      if (!seg) return;
      const ranges = snap?.availableRanges || [];
      seg.classList.toggle('hidden', ranges.length <= 1);
      if (ranges.length <= 1) return;
      seg.innerHTML = '';
      const thumb = document.createElement('span');
      thumb.className = 'recap-seg-thumb';
      thumb.setAttribute('aria-hidden', 'true');
      seg.appendChild(thumb);
      for (const r of ranges) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'recap-sb';
        b.dataset.range = r.id;
        b.setAttribute('aria-pressed', String(snap.rangeId === r.id));
        b.textContent = r.kind === 'year' ? r.label : t('dashboard.recap.rolling365');
        b.onclick = () => {
          if (st.requestedRangeId === r.id) return;
          st.requestedRangeId = r.id;
          st.lockSpot = '';
          st.lockEra = -1;
          st.activeEra = -1;
          rebuildSnapshot(true);
        };
        seg.appendChild(b);
      }
    }

    function renderFooter() {
      const snap = st.snapshot;
      if (!snap?.hasData) return;
      const f = FINISHES[st.finish === 'paper' ? 'paper' : 'obsidian'];
      const activeSpot = st.spotTool || st.lockSpot;
      els.sBar.innerHTML = '';
      els.sLeg.innerHTML = '';
      for (const item of snap.tools) {
        const seg = document.createElement('div');
        seg.className = 'recap-sseg';
        seg.style.width = `${item.pct}%`;
        seg.style.backgroundColor = visibleVendorColor(item.color, f);
        seg.style.opacity = activeSpot && activeSpot !== item.id ? '0.2' : (activeSpot === item.id ? '1' : '0.72');
        els.sBar.appendChild(seg);

        if (!item.isOther) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = activeSpot === item.id ? 'recap-tbtn is-spot' : (activeSpot ? 'recap-tbtn is-dim' : 'recap-tbtn');
          const dot = document.createElement('span');
          dot.className = 'recap-ld';
          dot.style.backgroundColor = visibleVendorColor(item.color, f);
          const lbl = document.createElement('span');
          lbl.textContent = `${item.label} ${item.pct}%`;
          btn.append(dot, lbl);
          btn.onpointerenter = () => { st.spotTool = item.id; renderFooter(); };
          btn.onpointerleave = () => { st.spotTool = ''; renderFooter(); };
          btn.onclick = () => { st.lockSpot = st.lockSpot === item.id ? '' : item.id; renderFooter(); };
          els.sLeg.appendChild(btn);
        } else {
          const tag = document.createElement('span');
          tag.className = 'recap-tbtn is-dim';
          const dot = document.createElement('span');
          dot.className = 'recap-ld';
          dot.style.backgroundColor = visibleVendorColor(item.color, f);
          const lbl = document.createElement('span');
          lbl.textContent = `${t('dashboard.recap.otherTools')} ${item.pct}%`;
          tag.append(dot, lbl);
          els.sLeg.appendChild(tag);
        }
      }
      const spotObj = activeSpot ? snap.tools.find((/** @type {any} */ x) => x.id === activeSpot) : null;
      els.footHint.textContent = spotObj
        ? t('dashboard.recap.spotlightHint', { tool: spotObj.label, pct: spotObj.pct })
        : 'TOKEN MONITOR';
    }
    /** @param {any} parent @param {Array<{ value: string, label: string }>} items */
    function appendMetricsRow(parent, items) {
      const row = document.createElement('div');
      row.className = 'recap-st-row';
      for (const item of items) {
        const cell = document.createElement('div');
        cell.className = 'recap-st-cell';
        const m = document.createElement('div');
        m.className = 'recap-st-metric';
        m.textContent = item.value;
        const l = document.createElement('div');
        l.className = 'recap-st-label';
        l.textContent = item.label;
        cell.append(m, l);
        row.appendChild(cell);
      }
      parent.appendChild(row);
    }

    function syncErasUi() {
      const cur = st.activeEra;
      container.querySelectorAll('.recap-era-btn').forEach((/** @type {any} */ b, /** @type {number} */ i) => {
        b.classList.toggle('is-act', cur < 0 || cur === i);
      });
    }

    function syncWeekdaysUi() {
      const snap = st.snapshot;
      if (!snap) return;
      const wd = snap.weekdays[st.activeWd] || snap.weekdays[0];
      container.querySelectorAll('.recap-wd-btn').forEach((/** @type {any} */ b, /** @type {number} */ i) => {
        b.classList.toggle('is-act', i === st.activeWd);
        b.setAttribute('aria-pressed', String(i === st.activeWd));
      });
      const wdNote = roleEl('wdNote');
      if (wdNote && wd) {
        const sign = wd.deltaPct >= 0 ? '+' : '';
        wdNote.textContent = `${localizedWeekdayName(wd.row, st.locale)} ${sign}${wd.deltaPct}% ${t('dashboard.recap.vsDailyAvg')} · ${t('dashboard.recap.activeDaysCount', { days: wd.activeDays })}`;
      }
    }

    /** @param {any} snap */
    function buildCh1(snap) {
      const ch1 = document.createElement('section');
      ch1.className = 'recap-chap';
      ch1.dataset.c = '0';
      const valRow = document.createElement('div');
      valRow.className = 'recap-p-val';
      const stDrum = document.createElement('div');
      stDrum.className = 'recap-drum recap-drum-lg';
      stDrum.dataset.role = 'stDrum';
      stDrum.textContent = fmtTok(snap.totalTokens);
      const u1 = document.createElement('span');
      u1.className = 'recap-p-unit';
      u1.textContent = t('dashboard.recap.tokensUnit');
      valRow.append(stDrum, u1);

      const lead1 = document.createElement('p');
      lead1.className = 'recap-st-lead';
      const peakMonthLong = snap.busiestMonth ? localizedMonthName(snap.busiestMonth.month, st.locale, 'long') : '';
      const peakMonthShare = snap.busiestMonth?.sharePct || 0;
      const firstDateFmt = shortMonthDay(snap.firstActiveDate, st.locale);
      const dailyAvgTxt = fmtTok(snap.activeDayAvgTokens);
      if (snap.trajectoryKind === 'accelerated') {
        lead1.textContent = t('dashboard.recap.ch1LeadAccelerated', {
          ratio: snap.accelerationRatio,
          month: peakMonthLong,
          share: peakMonthShare
        });
      } else if (snap.trajectoryKind === 'concentrated') {
        lead1.textContent = t('dashboard.recap.ch1LeadConcentrated', {
          days: snap.daysToHalf,
          month: peakMonthLong,
          share: peakMonthShare
        });
      } else if (snap.trajectoryKind === 'frontloaded') {
        lead1.textContent = t('dashboard.recap.ch1LeadFrontloaded', {
          month: peakMonthLong,
          share: peakMonthShare,
          ratio: snap.decelerationRatio
        });
      } else if (snap.trajectoryKind === 'relentless') {
        lead1.textContent = t('dashboard.recap.ch1LeadRelentless', {
          perWeek: snap.daysPerWeek,
          activeDays: snap.activeDays,
          month: peakMonthLong,
          dailyAvg: dailyAvgTxt
        });
      } else if (snap.trajectoryKind === 'steady') {
        lead1.textContent = t('dashboard.recap.ch1LeadSteady', {
          activeDays: snap.activeDays,
          firstDate: firstDateFmt,
          dailyAvg: dailyAvgTxt
        });
      } else {
        lead1.textContent = t('dashboard.recap.ch1LeadEarly', {
          activeDays: snap.activeDays,
          firstDate: firstDateFmt,
          dailyAvg: dailyAvgTxt
        });
      }
      ch1.append(valRow, lead1);

      const c1Stats = [];
      if (snap.busiestMonth) {
        c1Stats.push({
          value: fmtTok(snap.busiestMonth.tokens),
          label: t('dashboard.recap.peakMonthMeta', {
            month: localizedMonthName(snap.busiestMonth.month, st.locale, 'short'),
            share: snap.busiestMonth.sharePct
          })
        });
      }
      if (snap.activeDays >= 6) {
        c1Stats.push({
          value: t('dashboard.recap.daysValue', { days: snap.daysToHalf }),
          label: t('dashboard.recap.halfTotalIn')
        });
      } else {
        c1Stats.push({
          value: dailyAvgTxt,
          label: t('dashboard.recap.dailyAvgLabel')
        });
      }
      if (snap.spanCalendarDays >= 14) {
        c1Stats.push({
          value: t('dashboard.recap.daysPerWeekValue', { rate: snap.daysPerWeek }),
          label: t('dashboard.recap.weeklyPresence')
        });
      } else if (snap.hasActiveTime) {
        c1Stats.push({ value: fmtDur(snap.activeTimeMs), label: t('dashboard.recap.activeTime') });
      } else {
        c1Stats.push({ value: String(snap.activeDays), label: t('dashboard.recap.activeDays') });
      }
      appendMetricsRow(ch1, c1Stats);
      return ch1;
    }

    /** @param {any} snap */
    function buildCh2(snap) {
      const ch2 = document.createElement('section');
      ch2.className = 'recap-chap';
      ch2.dataset.c = '1';
      const h2 = document.createElement('h2');
      h2.className = 'recap-st-h';
      const lead2 = document.createElement('p');
      lead2.className = 'recap-st-lead';

      if (snap.depthAngle === 'deeperTurns') {
        h2.textContent = t('dashboard.recap.ch2TitleDeeperTurns', { ratio: snap.turnDepthGrowth });
        lead2.textContent = t('dashboard.recap.ch2LeadDeeperTurns', {
          early: fmtTok(snap.earlyTokensPerMsg),
          earlyMonth: localizedMonthName(snap.earlyMsgMonth, st.locale, 'short'),
          late: fmtTok(snap.lateTokensPerMsg),
          lateMonth: localizedMonthName(snap.lateMsgMonth, st.locale, 'short')
        });
      } else if (snap.depthAngle === 'contextLeverage') {
        h2.textContent = t('dashboard.recap.ch2TitleContextLeverage', { ratio: snap.readToWriteRatio });
        lead2.textContent = t('dashboard.recap.ch2LeadContextLeverage', {
          cachePct: snap.cacheHitPct,
          reuse: snap.cacheReuseFactor
        });
      } else if (snap.depthAngle === 'parallel') {
        h2.textContent = t('dashboard.recap.ch2TitleParallel', { count: snap.maxConcurrentSessions });
        lead2.textContent = t('dashboard.recap.ch2LeadParallel', {
          count: snap.maxConcurrentSessions,
          days: snap.activeDays
        });
      } else if (snap.depthAngle === 'marathon') {
        h2.textContent = t('dashboard.recap.ch2TitleMarathon', { duration: fmtDur(snap.longestContinuousMs) });
        if (snap.tokensPerActiveHour > 0 && snap.hasActiveTime) {
          lead2.textContent = t('dashboard.recap.ch2LeadMarathon', {
            rate: fmtTok(snap.tokensPerActiveHour),
            hours: fmtDur(snap.activeTimeMs)
          });
        } else {
          lead2.textContent = t('dashboard.recap.ch2LeadMarathonSimple', {
            duration: fmtDur(snap.longestContinuousMs),
            days: snap.activeDays
          });
        }
      } else if (snap.depthAngle === 'heavyTurns') {
        h2.textContent = t('dashboard.recap.ch2TitleHeavyTurns', { perMsg: fmtTok(snap.tokensPerMessage) });
        lead2.textContent = t('dashboard.recap.ch2LeadHeavyTurns', {
          messages: snap.messages.toLocaleString()
        });
      } else {
        const weekRange = snap.busiestWeek.startDate && snap.busiestWeek.endDate
          ? `${shortMonthDay(snap.busiestWeek.startDate, st.locale)} – ${shortMonthDay(snap.busiestWeek.endDate, st.locale)}`
          : '';
        h2.textContent = t('dashboard.recap.ch2TitleBusiestWeek', { ratio: snap.busiestWeekRatio });
        lead2.textContent = t('dashboard.recap.ch2LeadBusiestWeek', {
          weekTokens: fmtTok(snap.busiestWeek.tokens),
          weekRange,
          days: snap.activeDays
        });
      }
      ch2.append(h2, lead2);

      if (snap.hasAnatomy && Array.isArray(snap.anatomySegments) && snap.anatomySegments.length > 0) {
        const anatBox = document.createElement('div');
        anatBox.className = 'recap-anatomy';
        const bar = document.createElement('div');
        bar.className = 'recap-anat-bar';
        bar.setAttribute('aria-hidden', 'true');
        const leg = document.createElement('div');
        leg.className = 'recap-anat-leg';
        /** @type {Record<string, [string, string]>} */
        const segMeta = {
          cacheRead: ['is-cache-read', 'dashboard.recap.anatCacheRead'],
          cacheWrite: ['is-cache-write', 'dashboard.recap.anatCacheWrite'],
          freshInput: ['is-fresh', 'dashboard.recap.anatFreshInput'],
          output: ['is-output', 'dashboard.recap.anatOutput']
        };
        for (const seg of snap.anatomySegments) {
          const [cls, labelKey] = segMeta[seg.key] || ['is-fresh', 'dashboard.recap.anatFreshInput'];
          const piece = document.createElement('div');
          piece.className = `recap-anat-seg ${cls}`;
          piece.style.width = `${Math.max(2, seg.pct)}%`;
          bar.appendChild(piece);

          const item = document.createElement('span');
          item.className = 'recap-anat-item';
          const dot = document.createElement('span');
          dot.className = `recap-anat-dot ${cls}`;
          const txt = document.createElement('span');
          txt.textContent = `${t(labelKey)} ${seg.pct}%`;
          item.append(dot, txt);
          leg.appendChild(item);
        }
        anatBox.append(bar, leg);
        ch2.appendChild(anatBox);
      } else if (Array.isArray(snap.monthlyPace) && snap.monthlyPace.length >= 2) {
        const paceSlice = snap.monthlyPace.slice(-12);
        const maxM = Math.max(1, ...paceSlice.map((/** @type {any} */ m) => m.tokens));
        const paceBox = document.createElement('div');
        paceBox.className = 'recap-mpace';
        paceBox.setAttribute('aria-hidden', 'true');
        for (const m of paceSlice) {
          const col = document.createElement('div');
          col.className = `recap-mpace-col${snap.busiestMonth && m.month === snap.busiestMonth.month ? ' is-peak' : ''}`;
          const colWrap = document.createElement('div');
          colWrap.className = 'recap-mpace-track';
          const bar = document.createElement('div');
          bar.className = 'recap-mpace-bar';
          bar.style.height = `${Math.max(12, Math.round((m.tokens / maxM) * 100))}%`;
          colWrap.appendChild(bar);
          const lbl = document.createElement('span');
          lbl.className = 'recap-mpace-lbl';
          lbl.textContent = localizedMonthName(m.month, st.locale, 'short');
          col.append(colWrap, lbl);
          paceBox.appendChild(col);
        }
        ch2.appendChild(paceBox);
      }

      const c2Stats = [];
      if (snap.hasCache) {
        c2Stats.push({
          value: `${snap.cacheHitPct}%`,
          label: t('dashboard.recap.cacheMetricLabel', { factor: snap.cacheReuseFactor })
        });
      }
      if (snap.readToWriteRatio > 0) {
        c2Stats.push({
          value: `${snap.readToWriteRatio}:1`,
          label: t('dashboard.recap.contextOutputRatio')
        });
      }
      if (snap.maxConcurrentSessions >= 2) {
        c2Stats.push({ value: String(snap.maxConcurrentSessions), label: t('dashboard.recap.peakParallel') });
      } else if (snap.longestContinuousMs >= 60_000) {
        c2Stats.push({ value: fmtDur(snap.longestContinuousMs), label: t('dashboard.recap.longestSession') });
      } else if (snap.tokensPerMessage > 0) {
        c2Stats.push({ value: fmtTok(snap.tokensPerMessage), label: t('dashboard.recap.perTurn') });
      } else if (snap.busiestWeek.tokens > 0) {
        c2Stats.push({ value: fmtTok(snap.busiestWeek.tokens), label: t('dashboard.recap.busiestWeek') });
      }
      if (c2Stats.length) appendMetricsRow(ch2, c2Stats.slice(0, 3));
      return ch2;
    }

    /** @param {any} snap @param {any} f */
    function buildCh3(snap, f) {
      const ch3 = document.createElement('section');
      ch3.className = 'recap-chap';
      ch3.dataset.c = '2';
      const h3 = document.createElement('h2');
      h3.className = 'recap-st-h';
      const namedTools = snap.tools.filter((/** @type {any} */ x) => !x.isOther);
      const firstPhase = snap.phases[0];
      if (snap.stackAngle === 'takeover' && snap.toolTakeover) {
        h3.textContent = t('dashboard.recap.ch3TitleTakeover', {
          toTool: snap.toolTakeover.toLabel,
          fromTool: snap.toolTakeover.fromLabel,
          month: localizedMonthName(snap.toolTakeover.month, st.locale, 'short')
        });
      } else if (snap.stackAngle === 'expanded') {
        h3.textContent = t('dashboard.recap.ch3TitleExpanded', {
          firstTool: firstPhase?.topClientLabel || namedTools[0]?.label || '',
          count: Math.max(1, snap.activeClientCount)
        });
      } else if (snap.stackAngle === 'modelUpgrade' && snap.modelShift) {
        h3.textContent = t('dashboard.recap.ch3TitleModelUpgrade', {
          fromModel: snap.modelShift.fromLabel,
          toModel: snap.modelShift.toLabel
        });
      } else if (snap.stackAngle === 'loyalist' && namedTools[0]) {
        h3.textContent = t('dashboard.recap.ch3TitleLoyalist', {
          tool: namedTools[0].label,
          pct: namedTools[0].pct
        });
      } else if (snap.stackAngle === 'duo' && namedTools.length >= 2) {
        h3.textContent = t('dashboard.recap.ch3TitleDuo', {
          tool1: namedTools[0].label,
          pct1: namedTools[0].pct,
          tool2: namedTools[1].label,
          pct2: namedTools[1].pct
        });
      } else if (snap.stackAngle === 'single' && namedTools[0]) {
        h3.textContent = t('dashboard.recap.ch3TitleSingle', { tool: namedTools[0].label });
      } else {
        h3.textContent = t('dashboard.recap.ch3TitleNone');
      }
      ch3.appendChild(h3);

      const lead3 = document.createElement('p');
      lead3.className = 'recap-st-lead';
      if (!st.hideCost && snap.costVolumeSplit) {
        lead3.textContent = t('dashboard.recap.ch3LeadCostSplit', {
          volTool: snap.costVolumeSplit.volLabel,
          volPct: snap.costVolumeSplit.volPct,
          costTool: snap.costVolumeSplit.costLabel,
          costPct: snap.costVolumeSplit.costPct
        });
      } else if (snap.topModel && snap.modelCount >= 2) {
        lead3.textContent = t('dashboard.recap.ch3LeadModels', {
          count: snap.modelCount,
          topModel: snap.topModel.label,
          pct: snap.topModel.pct
        });
      } else if (snap.topModel) {
        lead3.textContent = t('dashboard.recap.ch3LeadSingleModel', {
          topModel: snap.topModel.label,
          pct: snap.topModel.pct,
          days: snap.activeDays
        });
      } else if (snap.breakoutTool) {
        lead3.textContent = t('dashboard.recap.ch3LeadBreakout', {
          tool: snap.breakoutTool.label,
          pct: snap.breakoutTool.pct
        });
      } else {
        lead3.textContent = t('dashboard.recap.ch3LeadPlain', {
          count: Math.max(1, snap.activeClientCount),
          days: snap.activeDays
        });
      }
      ch3.appendChild(lead3);

      const erasBox = document.createElement('div');
      erasBox.className = 'recap-eras';
      for (const ph of snap.phases) {
        const eb = document.createElement('button');
        eb.type = 'button';
        eb.className = 'recap-era-btn';
        eb.dataset.era = String(ph.index);
        const per = document.createElement('span');
        per.className = 'recap-era-period';
        const dot = document.createElement('span');
        dot.className = 'recap-era-dot';
        dot.style.backgroundColor = visibleVendorColor(ph.color, f);
        const m0 = ph.startDate ? MONTH_EN[Number(ph.startDate.slice(5, 7)) - 1] : '';
        const m1 = ph.endDate ? MONTH_EN[Number(ph.endDate.slice(5, 7)) - 1] : '';
        per.append(dot, document.createTextNode(m0 && m1 && m0 !== m1 ? `${m0} — ${m1}` : (m0 || m1 || '')));
        const title = document.createElement('span');
        title.className = 'recap-era-title';
        title.textContent = ph.topClientLabel || fmtTok(ph.tokens);
        const sub = document.createElement('span');
        sub.className = 'recap-era-sub';
        sub.textContent = ph.topClient
          ? `${t('dashboard.recap.phaseMeta', { count: Math.max(1, ph.clientsCount), tool: ph.topClientLabel, share: ph.sharePct })}${ph.topModelLabel ? ` · ${ph.topModelLabel}` : ''}`
          : fmtTok(ph.tokens);
        eb.append(per, title, sub);
        eb.onpointerenter = () => { st.activeEra = ph.index; st.hovInteract = true; syncErasUi(); };
        eb.onpointerleave = () => { st.activeEra = st.lockEra; st.hovInteract = false; syncErasUi(); };
        eb.onclick = () => { st.lockEra = st.lockEra === ph.index ? -1 : ph.index; st.activeEra = st.lockEra; syncErasUi(); };
        erasBox.appendChild(eb);
      }
      ch3.appendChild(erasBox);
      return ch3;
    }

    /** @param {any} snap */
    function buildCh4(snap) {
      const ch4 = document.createElement('section');
      ch4.className = 'recap-chap recap-chap-side';
      ch4.dataset.c = '3';
      const h4 = document.createElement('h2');
      h4.className = 'recap-st-h';
      const pkDateFmt = snap.peak ? shortMonthDay(snap.peak.date, st.locale) : '';
      if (snap.peakAngle === 'beatMonth' && snap.peakBeatsMonth) {
        h4.textContent = t('dashboard.recap.ch4TitleBeatMonth', {
          date: pkDateFmt,
          month: localizedMonthName(snap.peakBeatsMonth.month, st.locale, 'long')
        });
      } else if (snap.peakAngle === 'streakPeak') {
        h4.textContent = t('dashboard.recap.ch4TitleStreakPeak', {
          days: snap.longestStreak,
          date: pkDateFmt
        });
      } else if (snap.peakAngle === 'streak') {
        h4.textContent = t('dashboard.recap.ch4TitleStreak', { days: snap.longestStreak });
      } else {
        h4.textContent = t('dashboard.recap.ch4TitleSpike', {
          date: pkDateFmt,
          ratio: snap.peak?.multiplier || 1
        });
      }
      ch4.appendChild(h4);

      if (snap.peak) {
        const lead4 = document.createElement('p');
        lead4.className = 'recap-st-lead';
        const pkWeekday = localizedWeekdayName(snap.peak.row, st.locale);
        if (snap.peak.clientLabel && snap.peak.topModelLabel) {
          lead4.textContent = t('dashboard.recap.ch4LeadFull', {
            weekday: pkWeekday,
            tokens: fmtTok(snap.peak.tokens),
            ratio: snap.peak.multiplier,
            tool: snap.peak.clientLabel,
            model: snap.peak.topModelLabel
          });
        } else if (snap.peak.clientLabel) {
          lead4.textContent = t('dashboard.recap.ch4LeadTool', {
            weekday: pkWeekday,
            tokens: fmtTok(snap.peak.tokens),
            ratio: snap.peak.multiplier,
            tool: snap.peak.clientLabel
          });
        } else {
          lead4.textContent = t('dashboard.recap.ch4LeadPlain', {
            weekday: pkWeekday,
            tokens: fmtTok(snap.peak.tokens),
            ratio: snap.peak.multiplier
          });
        }
        ch4.appendChild(lead4);

        const c4Stats = [
          {
            value: fmtTok(snap.peak.tokens),
            label: snap.peak.shareOfMonthPct >= 10
              ? t('dashboard.recap.peakMonthShare', { pct: snap.peak.shareOfMonthPct })
              : t('dashboard.recap.peakRatioValue', { ratio: snap.peak.multiplier })
          }
        ];
        if (snap.longestStreak >= 2) {
          c4Stats.push({
            value: t('dashboard.recap.daysValue', { days: snap.longestStreak }),
            label: `${shortMonthDay(snap.streakStartDate, st.locale)} – ${shortMonthDay(snap.streakEndDate, st.locale)}`
          });
        }
        if (snap.activeDays >= 14) {
          c4Stats.push({
            value: t('dashboard.recap.daysValue', { days: snap.longestBreakDays }),
            label: t('dashboard.recap.longestPause')
          });
        } else if (snap.peak.outputTokens > 0) {
          c4Stats.push({ value: fmtTok(snap.peak.outputTokens), label: t('dashboard.recap.peakDayOutput') });
        } else if (snap.busiestWeek.tokens > 0) {
          c4Stats.push({ value: fmtTok(snap.busiestWeek.tokens), label: t('dashboard.recap.busiestWeek') });
        }
        appendMetricsRow(ch4, c4Stats);
      }
      return ch4;
    }

    /** @param {any} snap */
    function buildCh5(snap) {
      const ch5 = document.createElement('section');
      ch5.className = 'recap-chap';
      ch5.dataset.c = '4';
      const topDayName = localizedWeekdayName(snap.topWeekday, st.locale);
      const quietDayName = localizedWeekdayName(snap.quietWeekday, st.locale);
      const h5 = document.createElement('h2');
      h5.className = 'recap-st-h';
      if (snap.rhythmAngle === 'weekendHeavy') {
        h5.textContent = t('dashboard.recap.ch5TitleWeekendHeavy', { pct: snap.weekendSharePct });
      } else if (snap.rhythmAngle === 'weekdayStrict') {
        h5.textContent = t('dashboard.recap.ch5TitleWeekdayStrict', { pct: snap.weekdaySharePct });
      } else if (snap.rhythmAngle === 'alwaysOn') {
        h5.textContent = t('dashboard.recap.ch5TitleAlwaysOn', { day: topDayName, weekendPct: snap.weekendActivePct });
      } else if (snap.rhythmAngle === 'peakDay') {
        h5.textContent = t('dashboard.recap.ch5TitlePeakDay', {
          day: topDayName,
          ratio: snap.topVsQuietRatio,
          quietDay: quietDayName
        });
      } else {
        h5.textContent = t('dashboard.recap.ch5TitleEven', { day: topDayName });
      }
      ch5.appendChild(h5);

      const split = document.createElement('div');
      split.className = 'recap-ch5-split';
      const wdWrap = document.createElement('div');
      const wdGrid = document.createElement('div');
      wdGrid.className = 'recap-wd-grid';
      wdGrid.setAttribute('role', 'group');
      for (const wd of snap.weekdays) {
        const wb = document.createElement('button');
        wb.type = 'button';
        wb.className = `recap-wd-btn${wd.row === st.activeWd ? ' is-act' : ''}`;
        wb.dataset.wd = String(wd.row);
        wb.setAttribute('aria-pressed', String(wd.row === st.activeWd));
        const colWrap = document.createElement('span');
        colWrap.className = 'recap-wd-col';
        const bar = document.createElement('span');
        bar.className = 'recap-wd-bar';
        bar.style.height = `${Math.max(14, wd.pctH)}%`;
        colWrap.appendChild(bar);
        const lbl = document.createElement('span');
        lbl.className = 'recap-wd-lbl';
        lbl.textContent = WD_CODES[wd.row];
        wb.append(colWrap, lbl);
        wb.onpointerenter = () => { st.activeWd = wd.row; st.hovInteract = true; syncWeekdaysUi(); };
        wb.onpointerleave = () => { st.hovInteract = false; };
        wb.onclick = () => { st.activeWd = wd.row; syncWeekdaysUi(); };
        wdGrid.appendChild(wb);
      }
      const wdNote = document.createElement('div');
      wdNote.className = 'recap-st-label';
      wdNote.dataset.role = 'wdNote';
      wdWrap.append(wdGrid, wdNote);
      split.appendChild(wdWrap);

      const div = document.createElement('div');
      div.className = 'recap-ch5-div';
      div.setAttribute('aria-hidden', 'true');
      const cadenceCol = document.createElement('div');
      cadenceCol.className = 'recap-cadence-panel';
      const cv = document.createElement('div');
      cv.className = 'recap-st-metric';
      cv.textContent = `${snap.weekdaySharePct}% / ${snap.weekendSharePct}%`;
      const cl = document.createElement('div');
      cl.className = 'recap-st-label';
      cl.textContent = t('dashboard.recap.workweekVsWeekend');
      const splitBar = document.createElement('div');
      splitBar.className = 'recap-split-bar';
      splitBar.setAttribute('aria-hidden', 'true');
      const wdBar = document.createElement('div');
      wdBar.className = 'recap-split-wd';
      wdBar.style.width = `${snap.weekdaySharePct}%`;
      const weBar = document.createElement('div');
      weBar.className = 'recap-split-we';
      weBar.style.width = `${snap.weekendSharePct}%`;
      splitBar.append(wdBar, weBar);

      const cNote = document.createElement('p');
      cNote.className = 'recap-st-lead';
      if (snap.weekendToolShift) {
        cNote.textContent = t('dashboard.recap.ch5WeekendToolShift', {
          weekdayTool: snap.weekendToolShift.weekdayLabel,
          weekendTool: snap.weekendToolShift.weekendLabel
        });
      } else if (snap.activeDays >= 14 && snap.longestBreakDays <= 4) {
        cNote.textContent = t('dashboard.recap.ch5AlwaysShipping', {
          weekendPct: snap.weekendActivePct,
          gap: snap.longestBreakDays
        });
      } else {
        const qDelta = snap.weekdays[snap.quietWeekday]?.deltaPct ?? 0;
        const qDeltaStr = `${qDelta >= 0 ? '+' : ''}${qDelta}`;
        cNote.textContent = t('dashboard.recap.ch5QuietContrast', {
          quietDay: quietDayName,
          delta: qDeltaStr,
          weekendPct: snap.weekendActivePct
        });
      }
      cadenceCol.append(cv, cl, splitBar, cNote);
      split.append(div, cadenceCol);
      ch5.appendChild(split);
      return ch5;
    }

    /** @param {any} snap */
    function buildCh6(snap) {
      const ch6 = document.createElement('section');
      ch6.className = 'recap-chap';
      ch6.dataset.c = '5';
      const h6 = document.createElement('h2');
      h6.className = 'recap-st-h';
      h6.textContent = archetypeTitle(snap);
      const lead6 = document.createElement('p');
      lead6.className = 'recap-st-lead';
      lead6.textContent = archetypeSummaryText(snap);
      ch6.append(h6, lead6);

      const c6Stats = [];
      const topTool = snap.tools.find((/** @type {any} */ x) => !x.isOther);
      if (snap.topModel) {
        c6Stats.push({ value: snap.topModel.label, label: t('dashboard.recap.traitTopModel', { pct: snap.topModel.pct }) });
      } else if (topTool) {
        c6Stats.push({ value: topTool.label, label: t('dashboard.recap.traitTopTool', { pct: topTool.pct }) });
      } else {
        c6Stats.push({ value: String(snap.activeDays), label: t('dashboard.recap.activeDays') });
      }
      if (snap.spanCalendarDays >= 14) {
        c6Stats.push({
          value: t('dashboard.recap.daysPerWeekValue', { rate: snap.daysPerWeek }),
          label: t('dashboard.recap.traitCadence')
        });
      } else {
        c6Stats.push({ value: fmtTok(snap.activeDayAvgTokens), label: t('dashboard.recap.dailyAvgLabel') });
      }
      if (snap.hasCache) {
        c6Stats.push({ value: `${snap.cacheHitPct}%`, label: t('dashboard.recap.cacheHit') });
      } else {
        c6Stats.push({ value: `${snap.weekdaySharePct}/${snap.weekendSharePct}`, label: t('dashboard.recap.workweekVsWeekend') });
      }
      appendMetricsRow(ch6, c6Stats);

      const cta = document.createElement('button');
      cta.type = 'button';
      cta.className = 'recap-cta';
      cta.textContent = t('dashboard.recap.ch6Cta');
      cta.onclick = () => {
        st.mode = 'poster';
        st.orbitYaw = 0;
        st.orbitPitch = 0;
        syncView(true);
      };
      ch6.appendChild(cta);
      return ch6;
    }

    function buildChaptersDom() {
      const snap = st.snapshot;
      els.stBars.innerHTML = '';
      els.chapters.innerHTML = '';
      if (!snap?.hasData) return;

      const f = FINISHES[st.finish === 'paper' ? 'paper' : 'obsidian'];
      for (let i = 0; i < 6; i += 1) {
        const bar = document.createElement('button');
        bar.type = 'button';
        bar.className = 'recap-st-bar';
        bar.dataset.c = String(i);
        bar.setAttribute('aria-label', chapterSpec(i).tag);
        bar.appendChild(document.createElement('i'));
        bar.onclick = () => setChapter(i, false);
        els.stBars.appendChild(bar);
      }

      els.chapters.append(
        buildCh1(snap),
        buildCh2(snap),
        buildCh3(snap, f),
        buildCh4(snap),
        buildCh5(snap),
        buildCh6(snap)
      );
    }
    /** @param {number} idx @param {boolean} [cold] */
    function setChapter(idx, cold = false) {
      st.chap = clamp(idx, 0, 5);
      st.cT0 = performance.now();
      st.orbitYaw = 0;
      st.orbitPitch = 0;
      st.vy = 0;
      st.vp = 0;
      const spec = chapterSpec(st.chap);
      container.querySelectorAll('.recap-st-bar').forEach((/** @type {any} */ b, /** @type {number} */ i) => {
        b.classList.remove('act', 'done', 'paus');
        if (i === st.chap) {
          void b.offsetWidth;
          b.classList.add('act');
          if (st.paused) b.classList.add('paus');
        } else if (i < st.chap) {
          b.classList.add('done');
        }
      });
      container.querySelectorAll('.recap-chap').forEach((/** @type {any} */ c, /** @type {number} */ i) => {
        c.classList.toggle('is-on', i === st.chap);
      });
      els.stTag.textContent = spec.tag;
      els.scrim.setAttribute('data-scrim', st.mode === 'story' ? spec.scrim : 'none');
      els.prevBtn.disabled = st.chap === 0;
      els.nextBtn.disabled = st.chap === 5;
      els.pauseBtn.textContent = t(st.paused ? 'dashboard.recap.resume' : 'dashboard.recap.pause');
      els.prevBtn.textContent = t('dashboard.recap.prev');
      els.nextBtn.textContent = t('dashboard.recap.next');
      els.stHint.textContent = st.mode === 'story' ? t('dashboard.recap.storyHint') : t('dashboard.recap.posterHint');

      if (st.chap === 0 && st.snapshot?.hasData) {
        renderDrum(roleEl('stDrum'), fmtTok(st.snapshot.totalTokens), !cold && !isReducedMotion());
      }
      if (st.chap === 2) syncErasUi();
      if (st.chap === 4) syncWeekdaysUi();
    }

    function renderPosterMeta() {
      const snap = st.snapshot;
      if (!snap?.hasData) return;
      const heroText = fmtTok(snap.totalTokens);
      els.posterStamp.textContent = posterPeriodStamp(snap);
      els.posterUnit.textContent = t('dashboard.recap.tokensUnit');
      els.posterSub.textContent = posterSubtitleText(snap);
      els.heroDrum.setAttribute('aria-label', heroText);

      els.posterStats.innerHTML = '';
      for (const item of posterStatsList(snap)) {
        const box = document.createElement('div');
        box.className = 'recap-p-stat';
        const sv = document.createElement('div');
        sv.className = 'recap-p-sv recap-pop';
        sv.textContent = item.v;
        const sk = document.createElement('div');
        sk.className = 'recap-p-sk';
        sk.textContent = item.k;
        box.append(sv, sk);
        els.posterStats.appendChild(box);
      }
      renderFooter();
    }

    /** @param {boolean} [animate] @param {boolean} [cold] */
    function syncView(animate = false, cold = false) {
      const snap = st.snapshot;
      const hasData = Boolean(snap?.hasData);
      els.empty.classList.toggle('hidden', hasData);
      els.stageWrap.classList.toggle('hidden', !hasData);
      els.actionBar.classList.toggle('hidden', !hasData);

      container.querySelectorAll('[data-mode]').forEach((/** @type {any} */ b) => {
        b.setAttribute('aria-pressed', String(b.dataset.mode === st.mode));
      });
      container.querySelectorAll('[data-finish]').forEach((/** @type {any} */ b) => {
        b.setAttribute('aria-pressed', String(b.dataset.finish === st.finish));
      });
      container.querySelectorAll('[data-ratio]').forEach((/** @type {any} */ b) => {
        b.setAttribute('aria-pressed', String(b.dataset.ratio === st.ratio));
      });
      els.hideBtn.setAttribute('aria-pressed', String(st.hideCost));
      els.hideBtn.classList.toggle('hidden', !hasData || !snap?.hasCost);
      els.replayBtn.classList.toggle('hidden', !hasData);
      applyFinish();

      const isPoster = st.mode === 'poster';
      els.posterView.classList.toggle('is-inactive', !isPoster);
      els.posterView.setAttribute('aria-hidden', String(!isPoster));
      els.storyView.classList.toggle('is-inactive', isPoster);
      els.storyView.setAttribute('aria-hidden', String(isPoster));

      if (hasData) {
        els.scrim.setAttribute('data-scrim', isPoster ? 'none' : chapterSpec(st.chap).scrim);
        renderPosterMeta();
        if (animate) {
          st.wv = isReducedMotion() ? 1 : 0.35;
          if (isPoster) renderDrum(els.heroDrum, fmtTok(snap.totalTokens), !cold && !isReducedMotion());
          else setChapter(st.chap, cold);
        } else if (isPoster && cold) {
          renderDrum(els.heroDrum, fmtTok(snap.totalTokens), false);
        }
      }
      requestAnimationFrame(moveAllThumbs);
    }

    /** @param {string} text */
    function showNote(text) {
      if (text) {
        els.artNote.textContent = text;
        els.artNote.classList.add('is-on');
      } else {
        els.artNote.classList.remove('is-on');
      }
    }

    /** @param {any} snap @returns {string} */
    function peakPinLabel(snap) {
      if (!snap?.peak) return '';
      return `${shortMonthDay(snap.peak.date, st.locale).toUpperCase()} · ${fmtTok(snap.peak.tokens)}`;
    }
    function exportDataUrl() {
      const snap = st.snapshot;
      if (!snap?.hasData) return '';
      const activeSpot = st.spotTool || st.lockSpot;
      const spotItem = activeSpot ? snap.tools.find((/** @type {any} */ x) => x.id === activeSpot) : null;
      const tools = snap.tools.map((/** @type {any} */ item) => ({
        ...item,
        displayLabel: item.isOther ? t('dashboard.recap.otherTools') : item.label
      }));
      return renderPosterPng(snap, st.ratio, {
        finish: st.finish,
        spotTool: activeSpot,
        spotColor: spotItem ? spotItem.color : '',
        stamp: posterPeriodStamp(snap),
        heroTokensText: fmtTok(snap.totalTokens),
        tokensUnit: t('dashboard.recap.tokensUnit'),
        posterSub: els.posterSub.textContent || '',
        posterStats: posterStatsList(snap),
        pkLabel: peakPinLabel(snap),
        orbitYaw: st.mode === 'poster' ? st.orbitYaw : 0,
        orbitPitch: st.mode === 'poster' ? st.orbitPitch : 0,
        tools,
        colophon: 'TOKEN MONITOR'
      });
    }

    /** @param {HTMLCanvasElement | null} cv @param {number} fw @param {number} fh */
    function sizeCv(cv, fw, fh) {
      if (!cv) return null;
      const rc = cv.getBoundingClientRect();
      const w = Math.max(120, Math.round(rc.width || fw));
      const h = Math.max(120, Math.round(rc.height || fh));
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
      if (!st.active) {
        st.rafId = 0;
        return;
      }
      const snap = st.snapshot;
      const rm = isReducedMotion();
      if (snap?.hasData) {
        if (st.wv < 1) st.wv = rm ? 1 : Math.min(1, st.wv + 0.025);
        if (!st.dragging && (Math.abs(st.vy) > 1e-4 || Math.abs(st.vp) > 1e-4)) {
          st.orbitYaw += st.vy;
          st.orbitPitch = clamp(st.orbitPitch + st.vp, -0.35, 0.72);
          st.vy *= 0.90;
          st.vp *= 0.90;
        }
        const meta = st.mode === 'poster' ? { mode: 'poster', cam: ISO_CAM } : chapterSpec(st.chap);
        const tgtCam = meta.cam;
        const k = rm ? 1 : 0.085;
        st.cam.yaw = lerp(st.cam.yaw, tgtCam.yaw + st.orbitYaw, k);
        st.cam.pitch = lerp(st.cam.pitch, clamp(tgtCam.pitch + st.orbitPitch, 0.22, 1.30), k);
        st.cam.zoom = lerp(st.cam.zoom, tgtCam.zoom, k);
        st.cam.panX = lerp(st.cam.panX, tgtCam.panX, k);
        st.cam.panY = lerp(st.cam.panY, tgtCam.panY, k);

        const idle = (!rm && !st.dragging && !st.hovDate) ? Math.sin((now - st.t0) * 0.00072) * 0.022 : 0;
        const cView = { yaw: st.cam.yaw + idle, pitch: st.cam.pitch, zoom: st.cam.zoom, panX: st.cam.panX, panY: st.cam.panY };
        const f = FINISHES[st.finish === 'paper' ? 'paper' : 'obsidian'];
        const activeSpot = st.mode === 'poster' ? (st.spotTool || st.lockSpot) : '';
        const spotObj = activeSpot ? snap.tools.find((/** @type {any} */ x) => x.id === activeSpot) : null;
        const eraPhase = st.mode === 'story' && st.chap === 2 && st.activeEra >= 0 ? snap.phases[st.activeEra] : null;
        const silkSpot = spotObj ? visibleVendorColor(spotObj.color, f) : (eraPhase ? visibleVendorColor(eraPhase.color, f) : '');

        const bgInfo = sizeCv(els.bgCv, 728, 520);
        if (bgInfo) drawSilkBg(bgInfo.ctx, bgInfo.w, bgInfo.h, f, now, silkSpot, rm);

        const skyInfo = sizeCv(els.skyCv, 728, 520);
        if (skyInfo) {
          skyTargets = drawSkyline(skyInfo.ctx, skyInfo.w, skyInfo.h, f, snap, cView, st.wv, {
            mode: meta.mode,
            hovDate: st.mode === 'poster' ? st.hovDate : '',
            spotTool: activeSpot,
            spotColor: spotObj ? spotObj.color : '',
            activeEra: st.activeEra,
            activeWd: st.activeWd,
            hidePin: st.mode === 'story' && (st.chap === 1 || st.chap === 2 || st.chap === 4),
            pkLabel: peakPinLabel(snap),
            rm
          }, now, false, animMap);
        }

        if (st.mode === 'story' && !st.paused && !st.hovInteract && !st.dragging && !rm && now - st.cT0 > 7500) {
          setChapter((st.chap + 1) % 6, false);
        }
      }
      st.rafId = requestAnimationFrame(tick);
    }
    let sx = 0;
    let sy = 0;
    els.stage.addEventListener('pointerdown', (/** @type {PointerEvent} */ e) => {
      if (e.target && /** @type {HTMLElement} */ (e.target).closest('button')) return;
      st.dragging = true;
      st.vy = 0;
      st.vp = 0;
      sx = e.clientX;
      sy = e.clientY;
      st.dragMoved = false;
      els.stage.setPointerCapture(e.pointerId);
      els.stage.style.transform = 'none';
    });
    els.stage.addEventListener('pointermove', (/** @type {PointerEvent} */ e) => {
      const r = els.stage.getBoundingClientRect();
      const px = e.clientX - r.left;
      const py = e.clientY - r.top;
      if (!isReducedMotion() && !st.dragging && r.width > 0 && r.height > 0) {
        const nx = px / r.width;
        const ny = py / r.height;
        els.stage.style.setProperty('--sx', `${(nx * 100).toFixed(1)}%`);
        els.stage.style.setProperty('--sy', `${(ny * 100).toFixed(1)}%`);
        els.stage.style.transform = `rotateX(${((0.5 - ny) * 2.2).toFixed(2)}deg) rotateY(${((nx - 0.5) * 2.6).toFixed(2)}deg)`;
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
      if (st.mode === 'poster' && st.snapshot?.hasData) {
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
      if (st.dragging && !st.dragMoved && st.mode === 'story' && e.type === 'pointerup') {
        const r = els.stage.getBoundingClientRect();
        const nx = (e.clientX - r.left) / Math.max(1, r.width);
        if (nx < 0.28 && st.chap > 0) setChapter(st.chap - 1, false);
        else if (nx > 0.72 && st.chap < 5) setChapter(st.chap + 1, false);
      }
      st.dragging = false;
    };
    els.stage.addEventListener('pointerup', endStagePtr);
    els.stage.addEventListener('pointercancel', endStagePtr);
    els.stage.addEventListener('pointerleave', () => {
      st.dragging = false;
      st.hovDate = '';
      showNote('');
      els.stage.style.transform = 'none';
    });

    container.querySelectorAll('[data-mode]').forEach((/** @type {any} */ b) => {
      b.onclick = () => {
        if (st.mode === b.dataset.mode) return;
        st.mode = b.dataset.mode;
        st.orbitYaw = 0;
        st.orbitPitch = 0;
        syncView(true, false);
      };
    });
    container.querySelectorAll('[data-finish]').forEach((/** @type {any} */ b) => {
      b.onclick = () => {
        st.finish = b.dataset.finish;
        syncBarLabels();
        buildChaptersDom();
        syncView(false, true);
      };
    });
    container.querySelectorAll('[data-ratio]').forEach((/** @type {any} */ b) => {
      b.onclick = () => {
        st.ratio = b.dataset.ratio;
        syncView(false, true);
      };
    });
    els.hideBtn.onclick = () => {
      st.hideCost = !st.hideCost;
      buildChaptersDom();
      if (st.mode === 'story' && st.snapshot?.hasData) setChapter(st.chap, true);
      syncView(false, true);
    };
    els.replayBtn.onclick = () => {
      st.wv = isReducedMotion() ? 1 : 0.35;
      if (st.mode === 'story') setChapter(st.chap, false);
      else syncView(true, false);
    };
    els.pauseBtn.onclick = () => {
      st.paused = !st.paused;
      setChapter(st.chap, true);
    };
    els.prevBtn.onclick = () => { if (st.chap > 0) setChapter(st.chap - 1, false); };
    els.nextBtn.onclick = () => { if (st.chap < 5) setChapter(st.chap + 1, false); };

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
      if (!st.active || st.mode !== 'story' || !st.snapshot?.hasData) return;
      const activeEl = /** @type {HTMLElement | null} */ (document.activeElement);
      if (activeEl && activeEl.closest('input, textarea, select, [popover]:popover-open')) return;
      if (e.key === 'ArrowRight' && st.chap < 5) {
        e.preventDefault();
        setChapter(st.chap + 1, false);
      } else if (e.key === 'ArrowLeft' && st.chap > 0) {
        e.preventDefault();
        setChapter(st.chap - 1, false);
      } else if (e.code === 'Space' && (!activeEl || activeEl === document.body || container.contains(activeEl))) {
        e.preventDefault();
        els.pauseBtn.click();
      }
    };
    document.addEventListener('keydown', onKeyDown);

    /** @param {boolean} [animateReveal] */
    function rebuildSnapshot(animateReveal = false) {
      const snap = model.buildRecapSnapshot(st.historyRef, {
        todayKey: options.getTodayKey ? options.getTodayKey() : '',
        rangeId: st.requestedRangeId,
        clientLabel: options.clientLabel,
        vendorColor: options.vendorColor
      });
      st.snapshot = snap;
      st.activeWd = snap.topWeekday;
      if (snap.rangeId) st.requestedRangeId = snap.rangeId;
      animMap.clear();
      syncBarLabels();
      renderRangeSeg();
      buildChaptersDom();
      syncView(animateReveal, !animateReveal);
    }

    /** @param {any} payload */
    function update(payload = {}) {
      if (payload.locale) st.locale = payload.locale;
      if (payload.currency) st.currency = payload.currency;
      if (typeof payload.reduceMotion === 'boolean') st.reduceMotion = payload.reduceMotion;
      const nextSettingsKey = `${st.locale}|${st.currency}|${payload.vendorKey || ''}|${st.reduceMotion}`;
      const deviceChanged = payload.deviceId !== undefined && payload.deviceId !== st.deviceId;
      const historyChanged = payload.history !== st.historyRef;
      if (deviceChanged) {
        st.deviceId = payload.deviceId;
        st.requestedRangeId = '';
        st.lockSpot = '';
        st.lockEra = -1;
        st.activeEra = -1;
      }
      if (historyChanged || deviceChanged || nextSettingsKey !== st.settingsKey || !st.snapshot) {
        st.historyRef = payload.history;
        st.settingsKey = nextSettingsKey;
        rebuildSnapshot(false);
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
        st.cT0 = performance.now();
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
