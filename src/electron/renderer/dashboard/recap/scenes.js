// @ts-check
'use strict';

// Canvas scenes for the Recap stage. Each story chapter owns exactly one data
// graphic, drawn from the snapshot and animated from the time since the
// chapter opened. The finale poster is drawn by the same code on screen and
// in the PNG export, so what is shared is what was shown.
(function exposeRecapScenes(root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  /** @type {any} */
  const win = root;
  const kit = isNode ? require('./kit') : win?.TokenMonitorRecapKit;
  const skyline = isNode ? require('./skyline') : win?.TokenMonitorRecapSkyline;
  const rings = isNode ? require('./rings') : win?.TokenMonitorRecapRings;
  const api = factory(kit, skyline, rings);
  if (isNode) module.exports = api;
  if (win) win.TokenMonitorRecapScenes = api;
})(typeof window !== 'undefined' ? window : null, /** @param {any} kit @param {any} skyline @param {any} rings */ function createRecapScenesApi(kit, skyline, rings) {
  const {
    FINISHES,
    clamp,
    lerp,
    seg,
    easeOutCubic,
    easeOutQuint,
    easeInOutCubic,
    heroProgress,
    mixRgb,
    rgba,
    visibleVendorColor,
    chapterAccent,
    shortMonthDay,
    formatHour24,
    localizedMonthName,
    drawBrandIcon,
    drawIconFile,
    truncateText,
    wrapText
  } = kit;
  const { daySeries, poseFor, drawSkyline } = skyline;

  /**
   * @typedef {object} SceneEnv
   * @property {any} snap
   * @property {{ id: string, light: boolean, bg: number[], fg: number[] }} f
   * @property {number} t Milliseconds since the chapter opened.
   * @property {number[]} accent
   * @property {string} locale
   * @property {string} sans
   * @property {string} mono
   * @property {(k: string, p?: Record<string, unknown>) => string} tr
   * @property {(v: number) => string} fmtTok
   * @property {(v: number, maxFrac?: number) => string} fmtNum
   * @property {boolean} hideProjects
   * @property {boolean} rm
   * @property {string} [ratio]
   * @property {any} [content]
   * @property {any} [cam] Skyline camera for this frame.
   * @property {Map<string, any> | null} [sky] Skyline tower state carried between frames.
   * @property {number} [dt]
   * @property {string} [hovDate]
   */

  /** Running token total at progress `p` through the active span. @param {any} snap @param {number} p */
  function cumulativeAt(snap, p) {
    const d = daySeries(snap);
    const n = d.cum.length;
    if (!n) return 0;
    if (p >= 1 || n === 1) return snap.totalTokens;
    const pos = clamp(p, 0, 1) * (n - 1);
    const i = Math.floor(pos);
    return lerp(d.cum[i], d.cum[Math.min(n - 1, i + 1)], pos - i);
  }

  /** @param {SceneEnv} env @param {number} a */
  const ink = (env, a) => rgba(env.f.fg, a);
  /** @param {SceneEnv} env @param {number} a */
  const acc = (env, a) => rgba(env.accent, a);

  /** @param {CanvasRenderingContext2D} ctx @param {SceneEnv} env @param {number} px @param {number} weight @param {boolean} [mono] */
  function setFont(ctx, env, px, weight, mono = false) {
    ctx.font = `${weight} ${px.toFixed(2)}px ${mono ? env.mono : env.sans}`;
  }

  /** @param {number} H */
  const labelPx = (H) => clamp(H * 0.0185, 10, 15);

  /** @param {CanvasRenderingContext2D} ctx @param {number} x @param {number} y @param {number} w @param {number} h @param {number} r */
  function roundRect(ctx, x, y, w, h, r) {
    const rad = Math.max(0, Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2));
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, rad);
  }

  /** @type {HTMLCanvasElement | null} */
  let grainTile = null;

  function grainCanvas() {
    if (grainTile || typeof document === 'undefined') return grainTile;
    const tile = document.createElement('canvas');
    tile.width = 160;
    tile.height = 160;
    const tctx = tile.getContext('2d');
    if (!tctx) return null;
    const img = tctx.createImageData(160, 160);
    // Deterministic noise so the texture is identical between frames and in
    // the export.
    let s = 0x2f6e2b1;
    for (let i = 0; i < img.data.length; i += 4) {
      s = (Math.imul(s, 1664525) + 1013904223) | 0;
      const v = (s >>> 24) & 0xff;
      img.data[i] = v;
      img.data[i + 1] = v;
      img.data[i + 2] = v;
      img.data[i + 3] = 255;
    }
    tctx.putImageData(img, 0, 0);
    grainTile = tile;
    return grainTile;
  }

  /**
   * The stage surface: the finish colour, barely lit from the floor in the
   * chapter's accent. Colour belongs to the data drawn on top of it.
   * @param {CanvasRenderingContext2D} ctx @param {number} x @param {number} y @param {number} W @param {number} H
   * @param {{ light: boolean, bg: number[], fg: number[] }} f @param {number[]} accent
   */
  function drawBackdrop(ctx, x, y, W, H, f, accent) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, W, H);
    ctx.clip();
    const base = ctx.createLinearGradient(0, y, 0, y + H);
    base.addColorStop(0, rgba(mixRgb(f.bg, f.fg, f.light ? 0.02 : 0.035), 1));
    base.addColorStop(1, rgba(f.bg, 1));
    ctx.fillStyle = base;
    ctx.fillRect(x, y, W, H);
    const cx = x + W * 0.6;
    const cy = y + H * 1.12;
    const floor = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.max(W, H) * 0.78);
    floor.addColorStop(0, rgba(accent, f.light ? 0.16 : 0.17));
    floor.addColorStop(0.55, rgba(accent, f.light ? 0.05 : 0.055));
    floor.addColorStop(1, rgba(accent, 0));
    ctx.fillStyle = floor;
    ctx.fillRect(x, y, W, H);
    const tile = grainCanvas();
    const pattern = tile ? ctx.createPattern(tile, 'repeat') : null;
    if (pattern) {
      ctx.globalAlpha = f.light ? 0.025 : 0.035;
      ctx.globalCompositeOperation = f.light ? 'multiply' : 'overlay';
      ctx.fillStyle = pattern;
      ctx.fillRect(x, y, W, H);
    }
    ctx.restore();
  }

  /** @type {HTMLCanvasElement | null} */
  let skyLayer = null;

  /** @param {any} snap */
  function firstActiveCol(snap) {
    const first = daySeries(snap).days.find((/** @type {any} */ c) => c.active);
    return first ? first.col : 0;
  }

  /**
   * Draw the skyline for a chapter into the stage. `fade` is a [from, to]
   * pair of stage fractions: the model fades out to the left of it so a
   * close-up never runs underneath the copy.
   * @param {CanvasRenderingContext2D} ctx @param {number} W @param {number} H @param {SceneEnv} env @param {string} mode @param {[number, number]} [fade]
   */
  function stageSkyline(ctx, W, H, env, mode, fade) {
    const cam = env.cam || poseFor(mode, env.snap, env.t, env.rm);
    const opts = {
      mode,
      cam,
      rect: { x: cam.rx * W, y: cam.ry * H, w: cam.rw * W, h: cam.rh * H - labelPx(H) * 2 },
      labelPx: labelPx(H),
      state: env.sky,
      dt: env.dt,
      hovDate: env.hovDate,
      // The opening frames the part of the year that was lived in.
      fromCol: mode === 'prologue' ? Math.max(0, firstActiveCol(env.snap) - 2) : 0
    };
    if (!fade) return drawSkyline(ctx, env, opts);
    const main = ctx.canvas;
    if (!skyLayer) skyLayer = document.createElement('canvas');
    if (skyLayer.width !== main.width || skyLayer.height !== main.height) {
      skyLayer.width = main.width;
      skyLayer.height = main.height;
    }
    const lctx = skyLayer.getContext('2d');
    if (!lctx) return drawSkyline(ctx, env, opts);
    lctx.setTransform(1, 0, 0, 1, 0, 0);
    lctx.globalCompositeOperation = 'source-over';
    lctx.clearRect(0, 0, skyLayer.width, skyLayer.height);
    lctx.setTransform(ctx.getTransform());
    const targets = drawSkyline(lctx, env, opts);
    const mask = lctx.createLinearGradient(fade[0] * W, 0, fade[1] * W, 0);
    mask.addColorStop(0, 'rgba(0,0,0,0)');
    mask.addColorStop(1, 'rgba(0,0,0,1)');
    lctx.globalCompositeOperation = 'destination-in';
    lctx.fillStyle = mask;
    lctx.fillRect(0, 0, W, H);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(skyLayer, 0, 0);
    ctx.restore();
    return targets;
  }

  /** @param {CanvasRenderingContext2D} ctx @param {number} W @param {number} H @param {SceneEnv} env */
  function scenePrologue(ctx, W, H, env) {
    return stageSkyline(ctx, W, H, env, 'prologue');
  }

  /** @param {CanvasRenderingContext2D} ctx @param {number} W @param {number} H @param {SceneEnv} env */
  function sceneRhythm(ctx, W, H, env) {
    return stageSkyline(ctx, W, H, env, 'rhythm');
  }

  /** @param {CanvasRenderingContext2D} ctx @param {number} W @param {number} H @param {SceneEnv} env */
  function sceneBossFight(ctx, W, H, env) {
    return stageSkyline(ctx, W, H, env, 'bossFight', [0.40, 0.56]);
  }

  /** @param {CanvasRenderingContext2D} ctx @param {number} W @param {number} H @param {SceneEnv} env */
  function sceneAgentTime(ctx, W, H, env) {
    const snap = env.snap;
    const cx = W * 0.735;
    const cy = H * 0.535;
    const R = Math.min(H * 0.285, W * 0.18);
    const thick = R * 0.25;
    const perDay = Math.max(0, snap.agentHoursPerActiveDay || 0);
    const laps = perDay / 24;
    const p = heroProgress('agentTime', env.t, env.rm);
    const intro = env.rm ? 1 : easeOutCubic(seg(env.t, 120, 900));
    const start = -Math.PI / 2;

    ctx.save();
    ctx.globalAlpha *= intro;
    ctx.lineWidth = thick;
    ctx.strokeStyle = ink(env, env.f.light ? 0.10 : 0.09);
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.stroke();

    // A 24-hour dial around the ring: the fill is hours of agent work per
    // active day measured against the length of a day.
    const tickR = R + thick / 2 + H * 0.02;
    const px = labelPx(H);
    setFont(ctx, env, px, 500, true);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let h = 0; h < 24; h += 1) {
      const a = start + (h / 24) * Math.PI * 2;
      const major = h % 6 === 0;
      const len = major ? H * 0.014 : H * 0.007;
      ctx.strokeStyle = ink(env, major ? 0.42 : 0.2);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * tickR, cy + Math.sin(a) * tickR);
      ctx.lineTo(cx + Math.cos(a) * (tickR + len), cy + Math.sin(a) * (tickR + len));
      ctx.stroke();
      if (major) {
        ctx.fillStyle = ink(env, 0.5);
        const lr = tickR + len + px * 1.1;
        ctx.fillText(String(h).padStart(2, '0'), cx + Math.cos(a) * lr, cy + Math.sin(a) * lr);
      }
    }

    const sweep = Math.PI * 2 * Math.min(laps, 1) * p;
    if (sweep > 0.002) {
      ctx.lineWidth = thick;
      ctx.lineCap = 'round';
      ctx.strokeStyle = acc(env, 1);
      ctx.beginPath();
      ctx.arc(cx, cy, R, start, start + sweep);
      ctx.stroke();
    }
    if (laps > 1) {
      // More agent-hours than hours in a day: a second lap overlaps the first.
      const over = Math.PI * 2 * Math.min(laps - 1, 1) * easeOutCubic(seg(p, 0.55, 1));
      if (over > 0.002) {
        ctx.save();
        ctx.shadowColor = rgba(env.f.bg, 0.55);
        ctx.shadowBlur = thick * 0.5;
        ctx.lineWidth = thick;
        ctx.lineCap = 'round';
        ctx.strokeStyle = rgba(mixRgb(env.accent, env.f.fg, env.f.light ? 0.1 : 0.4), 1);
        ctx.beginPath();
        ctx.arc(cx, cy, R, start, start + over);
        ctx.stroke();
        ctx.restore();
      }
    }

    const value = env.fmtNum(perDay * p, 1);
    const numPx = R * 0.62;
    setFont(ctx, env, numPx, 700);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    const numW = ctx.measureText(value).width;
    const unit = env.tr('dashboard.recap.agentRingUnit');
    setFont(ctx, env, numPx * 0.36, 600);
    const unitW = ctx.measureText(unit).width;
    const left = cx - (numW + unitW + numPx * 0.05) / 2;
    const baseY = cy + numPx * 0.2;
    setFont(ctx, env, numPx, 700);
    ctx.fillStyle = ink(env, 1);
    ctx.fillText(value, left, baseY);
    setFont(ctx, env, numPx * 0.36, 600);
    ctx.fillStyle = ink(env, 0.62);
    ctx.fillText(unit, left + numW + numPx * 0.05, baseY);
    // One line where it fits inside the ring; smaller type before wrapping.
    const captionText = env.tr('dashboard.recap.agentRingCaption');
    let capPx = Math.max(11, R * 0.105);
    setFont(ctx, env, capPx, 500);
    while (capPx > 10 && ctx.measureText(captionText).width > R * 1.42) {
      capPx -= 0.5;
      setFont(ctx, env, capPx, 500);
    }
    ctx.textAlign = 'center';
    ctx.fillStyle = ink(env, 0.58);
    wrapText(ctx, captionText, R * 1.42, 2).forEach((/** @type {string} */ line, /** @type {number} */ i) => {
      ctx.fillText(line, cx, baseY + R * 0.24 + i * capPx * 1.4);
    });
    ctx.restore();
  }

  /** @param {CanvasRenderingContext2D} ctx @param {number} W @param {number} H @param {SceneEnv} env */
  function sceneConversation(ctx, W, H, env) {
    const rows = (env.snap.monthlyMessages || []).filter((/** @type {any} */ m) => m.messages > 0);
    if (!rows.length) return;
    drawMonthBars(ctx, W, H, env, rows.map((/** @type {any} */ m) => ({ ym: m.month, value: m.messages })), (v) => env.fmtNum(v));
  }

  /**
   * Monthly columns in the right half of the stage.
   * @param {CanvasRenderingContext2D} ctx @param {number} W @param {number} H @param {SceneEnv} env
   * @param {Array<{ ym: string, value: number }>} rows @param {(v: number) => string} fmt
   */
  function drawMonthBars(ctx, W, H, env, rows, fmt) {
    const x0 = W * 0.53;
    const x1 = W * 0.945;
    const yBase = H * 0.80;
    const yTop = H * 0.25;
    const n = rows.length;
    const pitch = (x1 - x0) / n;
    const bw = Math.min(pitch * 0.64, H * 0.085);
    const maxV = Math.max(1, ...rows.map((r) => r.value));
    const maxIdx = rows.findIndex((r) => r.value === maxV);
    const px = labelPx(H);
    ctx.fillStyle = ink(env, 0.16);
    ctx.fillRect(x0, Math.round(yBase), x1 - x0, 1);
    rows.forEach((row, i) => {
      const grow = env.rm ? 1 : easeOutQuint(seg(env.t, 300 + i * 70, 1300 + i * 70));
      const h = Math.max(2, (yBase - yTop) * (row.value / maxV)) * grow;
      const cx = x0 + pitch * (i + 0.5);
      const top = i === maxIdx;
      ctx.fillStyle = top ? acc(env, 1) : rgba(mixRgb(env.accent, env.f.bg, 0.5), 1);
      roundRect(ctx, cx - bw / 2, yBase - h, bw, h, 3);
      ctx.fill();
      setFont(ctx, env, px, 500, true);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillStyle = ink(env, top ? 0.85 : 0.48);
      ctx.fillText(localizedMonthName(row.ym, env.locale, 'short').toUpperCase(), cx, yBase + H * 0.018);
      if (top) {
        setFont(ctx, env, px * 1.25, 650);
        ctx.textBaseline = 'alphabetic';
        ctx.fillStyle = ink(env, 0.95 * grow);
        const label = fmt(row.value);
        const half = ctx.measureText(label).width / 2;
        ctx.fillText(label, clamp(cx, x0 + half, x1 - half), yBase - h - H * 0.016);
      }
    });
  }

  /** @param {CanvasRenderingContext2D} ctx @param {number} W @param {number} H @param {SceneEnv} env */
  function sceneJourney(ctx, W, H, env) {
    const snap = env.snap;
    const river = snap.monthlyRiver;
    const padX = W * 0.055;
    const x0 = padX;
    const x1 = W - padX;
    const yBase = H * 0.89;
    const p = env.rm ? 1 : easeInOutCubic(seg(env.t, 250, 1900));
    if (!river?.hasRiver || (river.months || []).length < 2) {
      drawShareBar(ctx, W, H, env, p);
      return;
    }
    const months = river.months;
    const n = months.length;
    const maxH = H * 0.44;
    const maxTot = Math.max(1, ...months.map((/** @type {any} */ m) => m.tokens));
    /** @type {Array<{ color: string, vals: number[] }>} */
    const layers = river.tools.map((/** @type {any} */ tl, /** @type {number} */ k) => ({
      color: visibleVendorColor(tl.color, env.f),
      vals: months.map((/** @type {any} */ m) => (m.tokens * (m.shares?.[k] || 0)) / 100)
    }));
    const rest = months.map((/** @type {any} */ m) => {
      const sum = (m.shares || []).reduce((/** @type {number} */ s, /** @type {number} */ v) => s + (v || 0), 0);
      return (m.tokens * Math.max(0, 100 - sum)) / 100;
    });
    if (rest.some((/** @type {number} */ v, /** @type {number} */ i) => v > months[i].tokens * 0.005)) {
      layers.push({ color: rgba(mixRgb(env.f.fg, env.f.bg, 0.55), 1), vals: rest });
    }
    /** @param {number} i */
    const X = (i) => x0 + (x1 - x0) * (i / (n - 1));
    /** @type {number[]} */
    let lower = new Array(n).fill(0);
    /** @param {number[]} ys @param {boolean} forward */
    const trace = (ys, forward) => {
      const order = forward ? [...ys.keys()] : [...ys.keys()].reverse();
      order.forEach((i, pos) => {
        const x = X(i);
        const y = yBase - ys[i];
        if (pos === 0) {
          ctx.lineTo(x, y);
          return;
        }
        const prev = order[pos - 1];
        const mx = (X(prev) + x) / 2;
        ctx.bezierCurveTo(mx, yBase - ys[prev], mx, y, x, y);
      });
    };
    // The stream rises month by month, left to right, instead of wiping in.
    const rise = months.map((/** @type {any} */ _m, /** @type {number} */ i) => easeOutCubic(clamp(p * 1.7 - (i / (n - 1)) * 0.7, 0, 1)));
    ctx.save();
    for (const layer of layers) {
      const upper = lower.map((v, i) => v + (layer.vals[i] / maxTot) * maxH * rise[i]);
      ctx.beginPath();
      ctx.moveTo(X(0), yBase - upper[0]);
      trace(upper, true);
      trace(lower, false);
      ctx.closePath();
      ctx.fillStyle = layer.color;
      ctx.globalAlpha = env.f.light ? 0.92 : 0.94;
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.lineWidth = 1.25;
      ctx.strokeStyle = rgba(env.f.bg, 0.9);
      ctx.stroke();
      lower = upper;
    }
    ctx.restore();

    ctx.fillStyle = ink(env, 0.16);
    ctx.fillRect(x0, Math.round(yBase), x1 - x0, 1);
    const px = labelPx(H);
    setFont(ctx, env, px, 500, true);
    ctx.textBaseline = 'top';
    months.forEach((/** @type {any} */ m, /** @type {number} */ i) => {
      const x = X(i);
      ctx.textAlign = i === 0 ? 'left' : (i === n - 1 ? 'right' : 'center');
      ctx.fillStyle = ink(env, 0.5 * Math.min(1, rise[i] * 2));
      ctx.fillText(localizedMonthName(m.month, env.locale, 'short').toUpperCase(), x, yBase + H * 0.018);
    });

    // Name the tallest month so the scale is readable without an axis.
    const peakIdx = months.findIndex((/** @type {any} */ m) => m.tokens === maxTot);
    const tagA = env.rm ? 1 : easeOutCubic(seg(env.t, 1800, 2400));
    if (peakIdx >= 0 && tagA > 0) {
      const x = X(peakIdx);
      const y = yBase - lower[peakIdx] - H * 0.022;
      setFont(ctx, env, px * 1.25, 650);
      ctx.textBaseline = 'alphabetic';
      ctx.textAlign = peakIdx >= n - 2 ? 'right' : 'center';
      ctx.fillStyle = ink(env, 0.95 * tagA);
      ctx.fillText(env.fmtTok(maxTot), peakIdx >= n - 2 ? Math.min(x1, x + px * 2) : x, y);
    }
  }

  /** Fallback for a single month: one bar split by tool. @param {CanvasRenderingContext2D} ctx @param {number} W @param {number} H @param {SceneEnv} env @param {number} p */
  function drawShareBar(ctx, W, H, env, p) {
    const tools = (env.snap.tools || []).filter((/** @type {any} */ tl) => tl.pct > 0);
    if (!tools.length) return;
    const padX = W * 0.055;
    const width = (W - padX * 2) * p;
    const h = H * 0.12;
    const y = H * 0.70;
    let x = padX;
    ctx.save();
    roundRect(ctx, padX, y, Math.max(1, width), h, h * 0.22);
    ctx.clip();
    for (const tl of tools) {
      const w = (W - padX * 2) * (tl.pct / 100);
      ctx.fillStyle = tl.isOther ? rgba(mixRgb(env.f.fg, env.f.bg, 0.55), 1) : visibleVendorColor(tl.color, env.f);
      ctx.fillRect(x, y, w + 1, h);
      x += w;
    }
    ctx.restore();
  }

  /**
   * Ranked rows in the right half: mark, name, value and a proportional bar.
   * @param {CanvasRenderingContext2D} ctx @param {number} W @param {number} H @param {SceneEnv} env
   * @param {Array<{ label: string, meta: string, pct: number, pctText: string, color: string, iconId: string, iconAsModel: boolean }>} rows
   */
  function drawLeaderboard(ctx, W, H, env, rows) {
    if (!rows.length) return;
    const x0 = W * 0.53;
    const x1 = W * 0.945;
    const rowH = Math.min(H * 0.128, (H * 0.66) / rows.length);
    const y0 = H * 0.535 - (rowH * rows.length) / 2;
    const maxPct = Math.max(1, ...rows.map((r) => r.pct));
    const namePx = clamp(rowH * 0.25, 12, 22);
    rows.forEach((row, i) => {
      const a = env.rm ? 1 : easeOutCubic(seg(env.t, 280 + i * 90, 980 + i * 90));
      if (a <= 0) return;
      const fillP = env.rm ? 1 : easeOutQuint(seg(env.t, 380 + i * 90, 1500 + i * 90));
      const y = y0 + i * rowH;
      const dx = (1 - a) * W * 0.014;
      ctx.save();
      ctx.globalAlpha *= a;
      ctx.translate(dx, 0);
      const midY = y + rowH * 0.32;
      const icon = namePx * 1.15;
      const hasIcon = Boolean(row.iconId) && drawBrandIcon(ctx, row.iconId, row.iconAsModel, x0 + icon / 2, midY, icon, row.color, 1);
      const nameX = hasIcon ? x0 + icon + namePx * 0.55 : x0 + namePx * 1.05;
      if (!hasIcon) {
        ctx.fillStyle = row.color;
        ctx.beginPath();
        ctx.arc(x0 + namePx * 0.32, midY, namePx * 0.26, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.textBaseline = 'middle';
      setFont(ctx, env, namePx, 650);
      ctx.textAlign = 'right';
      ctx.fillStyle = ink(env, 0.96);
      ctx.fillText(row.pctText, x1, midY);
      const pctW = ctx.measureText(row.pctText).width;
      setFont(ctx, env, namePx * 0.78, 500, true);
      ctx.fillStyle = ink(env, 0.5);
      ctx.fillText(row.meta, x1 - pctW - namePx * 0.7, midY + namePx * 0.03);
      const metaW = ctx.measureText(row.meta).width;
      setFont(ctx, env, namePx, 600);
      ctx.textAlign = 'left';
      ctx.fillStyle = ink(env, 0.94);
      ctx.fillText(truncateText(ctx, row.label, x1 - pctW - metaW - namePx * 1.6 - nameX), nameX, midY);

      const barH = Math.max(4, rowH * 0.085);
      const barY = y + rowH * 0.62;
      ctx.fillStyle = ink(env, env.f.light ? 0.10 : 0.09);
      roundRect(ctx, x0, barY, x1 - x0, barH, barH / 2);
      ctx.fill();
      const w = Math.max(barH, (x1 - x0) * (row.pct / maxPct) * fillP);
      ctx.fillStyle = row.color;
      roundRect(ctx, x0, barY, w, barH, barH / 2);
      ctx.fill();
      ctx.restore();
    });
  }

  /** @param {CanvasRenderingContext2D} ctx @param {number} W @param {number} H @param {SceneEnv} env */
  function sceneTerritory(ctx, W, H, env) {
    const snap = env.snap;
    const tint = rgba(env.accent, 1);
    const projects = snap.projects || [];
    const rows = projects.length
      ? projects.slice(0, 5).map((/** @type {any} */ p, /** @type {number} */ idx) => ({
          label: projectName(p, idx, env),
          meta: env.fmtTok(p.tokens),
          pct: Math.max(p.pct, 0.4),
          pctText: p.pct < 1 ? '<1%' : `${p.pct}%`,
          color: tint,
          iconId: '',
          iconAsModel: false
        }))
      : (snap.deviceShares || []).map((/** @type {any} */ dv, /** @type {number} */ idx) => ({
          label: env.hideProjects ? env.tr('dashboard.recap.maskedMachine', { num: idx + 1 }) : dv.name,
          meta: env.fmtTok(dv.tokens),
          pct: Math.max(dv.pct, 0.4),
          pctText: `${dv.pct}%`,
          color: tint,
          iconId: '',
          iconAsModel: false
        }));
    drawLeaderboard(ctx, W, H, env, rows);
  }

  /** The period's largest sessions, by name. @param {CanvasRenderingContext2D} ctx @param {number} W @param {number} H @param {SceneEnv} env */
  function sceneSessions(ctx, W, H, env) {
    const list = env.snap.sessionShowcase || [];
    const top = Math.max(1, list[0]?.tokens || 1);
    drawLeaderboard(ctx, W, H, env, list.map((/** @type {any} */ s, /** @type {number} */ idx) => ({
      label: env.hideProjects
        ? env.tr('dashboard.recap.maskedSession', { letter: String.fromCharCode(65 + (idx % 26)) })
        : (s.title || env.tr('dashboard.recap.untitledSession')),
      meta: shortMonthDay(s.date, env.locale),
      pct: (s.tokens / top) * 100,
      pctText: env.fmtTok(s.tokens),
      color: s.client ? visibleVendorColor(s.color, env.f) : rgba(env.accent, 1),
      iconId: s.client,
      iconAsModel: false
    })));
  }

  /** @param {any} p @param {number} idx @param {SceneEnv} env */
  function projectName(p, idx, env) {
    if (p.isOther) return env.tr('dashboard.recap.otherProjectsLabel', { count: p.otherCount });
    if (env.hideProjects) return env.tr('dashboard.recap.maskedProject', { letter: String.fromCharCode(65 + (idx % 26)) });
    return p.name;
  }

  /** @param {string} chronotype */
  function chronotypeHours(chronotype) {
    if (chronotype === 'earlyBird') return [6, 12];
    if (chronotype === 'afternoon') return [12, 18];
    if (chronotype === 'evening') return [18, 24];
    return [0, 6];
  }

  /** @param {CanvasRenderingContext2D} ctx @param {number} W @param {number} H @param {SceneEnv} env */
  function sceneClock(ctx, W, H, env) {
    const snap = env.snap;
    const hours = snap.hours || [];
    if (hours.length < 24) return;
    const cx = W * 0.735;
    const cy = H * 0.535;
    const px = labelPx(H);
    // Leave room for the hour labels outside the dial at any aspect ratio.
    const rMax = Math.min(H * 0.365, W * 0.965 - cx - H * 0.045 - px);
    const r0 = rMax * 0.36;
    const maxTok = Math.max(1, ...hours.map((/** @type {any} */ h) => h.tokens));
    const [bandFrom, bandTo] = chronotypeHours(snap.chronotype);
    const start = -Math.PI / 2;
    const intro = env.rm ? 1 : easeOutCubic(seg(env.t, 100, 800));

    ctx.save();
    ctx.globalAlpha *= intro;
    // The dominant quarter of the day, as a soft wedge behind its bars.
    const wedge = ctx.createRadialGradient(cx, cy, r0, cx, cy, rMax + H * 0.012);
    wedge.addColorStop(0, acc(env, env.f.light ? 0.22 : 0.24));
    wedge.addColorStop(1, acc(env, env.f.light ? 0.05 : 0.06));
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, rMax + H * 0.012, start + (bandFrom / 24) * Math.PI * 2, start + (bandTo / 24) * Math.PI * 2);
    ctx.closePath();
    ctx.fillStyle = wedge;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(cx, cy, r0 - H * 0.012, 0, Math.PI * 2);
    ctx.fillStyle = rgba(env.f.bg, env.f.light ? 0.72 : 0.62);
    ctx.fill();
    ctx.strokeStyle = ink(env, 0.14);
    ctx.lineWidth = 1;
    ctx.stroke();

    const barW = Math.max(3, ((r0 + rMax) / 2) * ((Math.PI * 2) / 24) * 0.46);
    ctx.lineCap = 'round';
    for (let h = 0; h < 24; h += 1) {
      const grow = env.rm ? 1 : easeOutQuint(seg(env.t, 250 + h * 38, 1050 + h * 38));
      const a = start + ((h + 0.5) / 24) * Math.PI * 2;
      // Square-root radius, as in a rose chart: the area a bar sweeps tracks
      // the hour's share, so one dominant hour does not flatten the rest.
      const len = Math.max(1.5, (rMax - r0 - barW) * Math.sqrt(hours[h].tokens / maxTok)) * grow;
      const inBand = h >= bandFrom && h < bandTo;
      const isPeak = h === snap.peakHour;
      ctx.strokeStyle = isPeak ? ink(env, 1) : (inBand ? acc(env, 0.95) : ink(env, env.f.light ? 0.30 : 0.28));
      ctx.lineWidth = barW;
      const ra = r0 + barW / 2;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * ra, cy + Math.sin(a) * ra);
      ctx.lineTo(cx + Math.cos(a) * (ra + len), cy + Math.sin(a) * (ra + len));
      ctx.stroke();
    }

    setFont(ctx, env, px, 500, true);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = ink(env, 0.5);
    for (const h of [0, 6, 12, 18]) {
      const a = start + (h / 24) * Math.PI * 2;
      const lr = rMax + H * 0.045;
      ctx.fillText(String(h).padStart(2, '0'), cx + Math.cos(a) * lr, cy + Math.sin(a) * lr);
    }

    const pk = env.rm ? 1 : easeOutCubic(seg(env.t, 900, 1500));
    setFont(ctx, env, r0 * 0.44, 700);
    ctx.fillStyle = ink(env, pk);
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(formatHour24(snap.peakHour), cx, cy + r0 * 0.08);
    setFont(ctx, env, Math.max(10, r0 * 0.15), 500);
    ctx.fillStyle = ink(env, 0.58 * pk);
    ctx.fillText(truncateText(ctx, env.tr('dashboard.recap.tile.peakHour'), r0 * 1.5), cx, cy + r0 * 0.36);
    ctx.restore();
  }

  /** @param {CanvasRenderingContext2D} ctx @param {number} W @param {number} H @param {SceneEnv} env */
  function sceneEngineRoom(ctx, W, H, env) {
    const snap = env.snap;
    const segsRaw = (snap.anatomySegments || []).filter((/** @type {any} */ s) => s.tokens > 0);
    // Tokens a provider reported without a breakdown stay in the grid, so the
    // cache share shown here matches the hit rate quoted in the copy.
    if (snap.unclassifiedTokens > 0) segsRaw.push({ key: 'unclassified', tokens: snap.unclassifiedTokens });
    if (!snap.hasAnatomy || !segsRaw.length) {
      const rows = (snap.monthlyPace || []).filter((/** @type {any} */ m) => m.tokens > 0);
      if (rows.length) drawMonthBars(ctx, W, H, env, rows.map((/** @type {any} */ m) => ({ ym: m.month, value: m.tokens })), env.fmtTok);
      return;
    }
    const cols = 20;
    const rowsN = 10;
    const total = cols * rowsN;
    const sum = segsRaw.reduce((/** @type {number} */ s, /** @type {any} */ x) => s + x.tokens, 0);
    /** @type {Record<string, string>} */
    const palette = {
      cacheRead: acc(env, env.f.light ? 0.9 : 0.86),
      cacheWrite: rgba(mixRgb(env.accent, env.f.fg, 0.45), 0.95),
      freshInput: ink(env, 0.92),
      output: env.f.light ? '#c2410c' : '#ffb347',
      unclassified: ink(env, 0.2)
    };
    // Every non-zero segment keeps at least one tile; the largest absorbs the
    // rounding so the grid always holds exactly `total` tiles.
    const order = ['cacheRead', 'cacheWrite', 'freshInput', 'output', 'unclassified'];
    const segs = order
      .map((key) => segsRaw.find((/** @type {any} */ s) => s.key === key))
      .filter(Boolean)
      .map((/** @type {any} */ s) => ({ key: s.key, tokens: s.tokens, tiles: Math.max(1, Math.round((s.tokens / sum) * total)) }));
    const big = segs.reduce((/** @type {any} */ a, /** @type {any} */ b) => (b.tiles > a.tiles ? b : a), segs[0]);
    big.tiles += total - segs.reduce((/** @type {number} */ s, /** @type {any} */ x) => s + x.tiles, 0);

    const x0 = W * 0.53;
    const x1 = W * 0.945;
    const pitch = (x1 - x0) / cols;
    const size = pitch * 0.80;
    const gridH = pitch * rowsN;
    const y0 = H * 0.50 - gridH / 2;
    /** @type {string[]} */
    const tileKeys = [];
    for (const s of segs) for (let i = 0; i < s.tiles; i += 1) tileKeys.push(s.key);
    for (let i = 0; i < total; i += 1) {
      const col = i % cols;
      const row = Math.floor(i / cols);
      const a = env.rm ? 1 : easeOutCubic(seg(env.t, 250 + (col + row * 1.6) * 26, 700 + (col + row * 1.6) * 26));
      if (a <= 0) continue;
      ctx.globalAlpha = a;
      ctx.fillStyle = palette[tileKeys[i]] || ink(env, 0.2);
      const inset = (1 - a) * size * 0.25;
      roundRect(ctx, x0 + col * pitch + inset, y0 + row * pitch + inset, size - inset * 2, size - inset * 2, size * 0.24);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    /** @type {Record<string, string>} */
    const labelKeys = {
      cacheRead: 'dashboard.recap.seg.cacheRead',
      cacheWrite: 'dashboard.recap.seg.cacheWrite',
      freshInput: 'dashboard.recap.seg.freshInput',
      output: 'dashboard.recap.seg.output',
      unclassified: 'dashboard.recap.seg.unclassified'
    };
    const px = labelPx(H) * 1.08;
    const legA = env.rm ? 1 : easeOutCubic(seg(env.t, 1300, 1900));
    ctx.save();
    ctx.globalAlpha *= legA;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    // Two fixed columns so the legend reads as a small table, not a wrap.
    const colW = (x1 - x0) / 2;
    segs.forEach((/** @type {any} */ s, /** @type {number} */ i) => {
      const lx = x0 + (i % 2) * colW;
      const ly = y0 + gridH + H * 0.05 + Math.floor(i / 2) * px * 2.1;
      const share = (s.tokens / sum) * 100;
      const pct = share < 1 ? `${env.fmtNum(share, 1)}%` : `${env.fmtNum(share)}%`;
      ctx.fillStyle = palette[s.key];
      roundRect(ctx, lx, ly - px * 0.42, px * 0.84, px * 0.84, px * 0.2);
      ctx.fill();
      setFont(ctx, env, px, 650);
      ctx.textAlign = 'right';
      ctx.fillStyle = ink(env, 0.95);
      ctx.fillText(pct, lx + colW - px * 2.2, ly);
      const pctW = ctx.measureText(pct).width;
      setFont(ctx, env, px, 500);
      ctx.textAlign = 'left';
      ctx.fillStyle = ink(env, 0.66);
      ctx.fillText(truncateText(ctx, env.tr(labelKeys[s.key]), colW - px * 4.6 - pctW), lx + px * 1.4, ly);
    });
    ctx.restore();
  }

  /** @param {string} ratio */
  function posterSize(ratio) {
    if (ratio === '1:1') return { w: 1800, h: 1800 };
    if (ratio === '4:5') return { w: 1600, h: 2000 };
    return { w: 2400, h: 1350 };
  }

  /**
   * The shareable card. Draws its own colour field so the export does not
   * depend on the stage behind it.
   * @param {CanvasRenderingContext2D} ctx @param {number} x @param {number} y @param {number} w @param {number} h @param {SceneEnv} env
   */
  function drawPoster(ctx, x, y, w, h, env) {
    const snap = env.snap;
    const content = env.content || {};
    const wide = w / h > 1.3;
    const m = Math.min(w, h);
    const P = m * (wide ? 0.082 : 0.07);
    const left = x + P;
    const right = x + w - P;
    const innerW = right - left;
    drawBackdrop(ctx, x, y, w, h, env.f, env.accent);

    const tiles = (content.tiles || []).slice(0, 6);
    /** @type {Array<{ label: string, accent: boolean }>} */
    const stamps = (content.stamps || []).slice(0, 4);
    const tileRows = wide ? 1 : 2;
    const perRow = Math.max(1, Math.ceil(tiles.length / tileRows));
    const summaryLines = wide || h / w < 1.15 ? 2 : 3;
    // The skyline band is as tall as the model is at this width, plus its month labels.
    const artPx = m * 0.016;
    const gridH = innerW * 0.215 + artPx * 2.4;

    // The card is a vertical flow. Type and gaps share one scale `k`, shrunk
    // when the ratio leaves less room so the hierarchy holds in every format.
    /** @param {number} k */
    const metrics = (k) => {
      const hdr = m * 0.03 * k;
      const kick = m * 0.028 * k;
      const title = m * (wide ? 0.125 : 0.115) * k;
      const sum = m * 0.032 * k;
      const hero = m * (wide ? 0.215 : 0.17) * k;
      const tileVal = m * 0.054 * k;
      const tileLab = m * 0.0225 * k;
      const legend = m * 0.026 * k;
      const stampPx = m * 0.0205 * k;
      const stampGap = stamps.length ? m * 0.026 * k : 0;
      const stampH = stamps.length ? stampPx * 2.1 : 0;
      const identityH = kick + title * 1.32 + sum * 1.85 + (summaryLines - 1) * sum * 1.45 + stampGap + stampH;
      const heroH = wide ? 0 : hero * 0.80;
      const tileRowH = tileVal * 1.22 + tileLab * 2.5;
      const gapA = m * 0.06 * k;
      const gapB = wide ? 0 : m * 0.04 * k;
      const gapC = m * (wide ? 0.045 : 0.058) * k;
      const gapD = m * 0.02 * k;
      const legendH = legend * 1.9;
      const total = hdr + gapA + identityH + gapB + heroH + gapC + tileRowH * tileRows + gapD + gridH + legendH;
      return { hdr, kick, title, sum, hero, tileVal, tileLab, legend, stampPx, stampH, identityH, heroH, tileRowH, gapA, gapB, gapC, gapD, legendH, total };
    };
    const avail = h - P * 2;
    let M = metrics(1);
    if (M.total > avail) M = metrics(clamp((avail - gridH) / (M.total - gridH), 0.6, 1));
    // Spare height opens the gaps between bands rather than pooling at the bottom.
    const slack = Math.max(0, avail - M.total) / (wide ? 3 : 4);

    ctx.save();
    ctx.textBaseline = 'alphabetic';
    let cy = y + P;

    // Header: product mark and the period the card covers.
    const hdrY = cy + M.hdr * 0.86;
    const markDrawn = drawIconFile(ctx, 'token-monitor', false, left + M.hdr * 0.55, hdrY - M.hdr * 0.34, M.hdr * 1.1, ink(env, 0.95), 1);
    setFont(ctx, env, M.hdr, 650);
    ctx.textAlign = 'left';
    ctx.fillStyle = ink(env, 0.95);
    ctx.fillText('Token Monitor', left + (markDrawn ? M.hdr * 1.45 : 0), hdrY);
    setFont(ctx, env, M.hdr * 0.82, 500, true);
    ctx.textAlign = 'right';
    ctx.fillStyle = ink(env, 0.58);
    ctx.fillText(content.periodStamp || '', right, hdrY);
    cy += M.hdr + M.gapA + slack;

    // Identity: who this year made you, and the one number behind it.
    const heroText = content.heroValue || '';
    const unitText = content.heroUnit || '';
    const colW = wide ? innerW * 0.58 : innerW;
    setFont(ctx, env, M.kick, 650);
    ctx.textAlign = 'left';
    ctx.fillStyle = rgba(mixRgb(env.accent, env.f.fg, env.f.light ? 0 : 0.2), 1);
    ctx.fillText(content.kicker || '', left, cy + M.kick * 0.86);
    let titlePx = M.title;
    setFont(ctx, env, titlePx, 750);
    while (titlePx > M.title * 0.5 && ctx.measureText(content.archetypeTitle || '').width > colW) {
      titlePx *= 0.95;
      setFont(ctx, env, titlePx, 750);
    }
    const titleY = cy + M.kick + M.title * 1.1;
    ctx.fillStyle = ink(env, 1);
    ctx.fillText(content.archetypeTitle || '', left, titleY);
    setFont(ctx, env, M.sum, 400);
    ctx.fillStyle = ink(env, 0.74);
    wrapText(ctx, content.archetypeSummary || '', colW * (wide ? 0.94 : 0.9), summaryLines).forEach((/** @type {string} */ line, /** @type {number} */ i) => {
      ctx.fillText(line, left, titleY + M.title * 0.22 + M.sum * 1.85 + i * M.sum * 1.45);
    });
    // Achievements, as outlined tags under the summary. What does not fit is dropped.
    if (stamps.length) {
      const tagH = M.stampH;
      const tagY = cy + M.identityH - tagH;
      const lift = rgba(mixRgb(env.accent, env.f.fg, env.f.light ? 0 : 0.3), 1);
      let tx = left;
      setFont(ctx, env, M.stampPx, 600);
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      for (const stamp of stamps) {
        const tw = ctx.measureText(stamp.label).width + M.stampPx * 1.7;
        if (tx + tw > left + colW) break;
        roundRect(ctx, tx + 0.5, tagY + 0.5, tw, tagH, tagH / 2);
        ctx.strokeStyle = stamp.accent ? lift : ink(env, 0.28);
        ctx.lineWidth = Math.max(1, m * 0.0012);
        ctx.stroke();
        ctx.fillStyle = stamp.accent ? lift : ink(env, 0.86);
        ctx.fillText(stamp.label, tx + M.stampPx * 0.85, tagY + tagH / 2 + M.stampPx * 0.04);
        tx += tw + M.stampPx * 0.7;
      }
      ctx.textBaseline = 'alphabetic';
    }
    /** @param {number} px @param {number} maxW */
    const fitHero = (px, maxW) => {
      let size = px;
      setFont(ctx, env, size, 750);
      while (size > px * 0.5 && ctx.measureText(heroText).width > maxW) {
        size *= 0.95;
        setFont(ctx, env, size, 750);
      }
      return size;
    };
    if (wide) {
      fitHero(M.hero, innerW * 0.38);
      ctx.textAlign = 'right';
      ctx.fillStyle = ink(env, 1);
      ctx.fillText(heroText, right, titleY);
      setFont(ctx, env, M.hdr * 0.82, 600, true);
      ctx.fillStyle = ink(env, 0.6);
      ctx.fillText(unitText, right, titleY + M.title * 0.22 + M.sum * 1.85);
      cy += M.identityH;
    } else {
      cy += M.identityH + M.gapB + slack;
      fitHero(M.hero, innerW * 0.72);
      const heroY = cy + M.heroH;
      ctx.textAlign = 'left';
      ctx.fillStyle = ink(env, 1);
      ctx.fillText(heroText, left, heroY);
      const heroW = ctx.measureText(heroText).width;
      setFont(ctx, env, M.hdr * 0.82, 600, true);
      ctx.fillStyle = ink(env, 0.6);
      ctx.fillText(unitText, left + heroW + m * 0.022, heroY);
      cy += M.heroH;
    }
    cy += M.gapC + slack;

    // Proof: the figures that back the title.
    const tileW = innerW / perRow;
    const tileGap = m * 0.024;
    tiles.forEach((/** @type {any} */ tile, /** @type {number} */ i) => {
      const tx = left + (i % perRow) * tileW;
      const ty = cy + Math.floor(i / perRow) * M.tileRowH;
      ctx.fillStyle = ink(env, 0.16);
      ctx.fillRect(tx, Math.round(ty), tileW - tileGap, 1);
      setFont(ctx, env, M.tileVal, 650);
      ctx.textAlign = 'left';
      ctx.fillStyle = ink(env, 0.97);
      ctx.fillText(truncateText(ctx, tile.value, tileW - tileGap), tx, ty + M.tileVal * 1.22);
      setFont(ctx, env, M.tileLab, 500);
      ctx.fillStyle = ink(env, 0.58);
      ctx.fillText(truncateText(ctx, tile.label, tileW - tileGap), tx, ty + M.tileVal * 1.22 + M.tileLab * 1.6);
    });
    cy += M.tileRowH * tileRows + M.gapD + slack;

    // The year itself, then the tools that filled it.
    const pose = env.cam || poseFor('finale', snap, env.t, env.rm);
    const targets = drawSkyline(ctx, env, {
      mode: 'finale',
      cam: { ...pose, focus: 0 },
      rect: { x: left, y: cy, w: innerW, h: gridH - artPx * 2.4 },
      labelPx: artPx,
      state: env.sky,
      dt: env.dt,
      hovDate: env.hovDate
    });
    drawPosterLegend(ctx, env, left, cy + gridH + M.legendH, innerW, M.legend);
    ctx.restore();
    return targets;
  }

  /** Tools with their marks, left to right, dropping what does not fit. @param {CanvasRenderingContext2D} ctx @param {SceneEnv} env @param {number} x @param {number} y @param {number} width @param {number} px */
  function drawPosterLegend(ctx, env, x, y, width, px) {
    const tools = (env.content?.tools || []).filter((/** @type {any} */ tl) => tl.pct > 0);
    let lx = x;
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    for (const tl of tools) {
      const color = tl.isOther ? rgba(mixRgb(env.f.fg, env.f.bg, 0.5), 1) : visibleVendorColor(tl.color, env.f);
      setFont(ctx, env, px, 600);
      const nameW = ctx.measureText(tl.displayLabel).width;
      setFont(ctx, env, px, 500, true);
      const pct = `${tl.pct}%`;
      const pctW = ctx.measureText(pct).width;
      const itemW = px * 1.45 + nameW + px * 0.45 + pctW;
      if (lx + itemW > x + width) break;
      const iy = y - px * 0.34;
      if (tl.isOther || !drawBrandIcon(ctx, tl.id, false, lx + px * 0.5, iy, px * 1.05, color, 1)) {
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(lx + px * 0.5, iy, px * 0.3, 0, Math.PI * 2);
        ctx.fill();
      }
      setFont(ctx, env, px, 600);
      ctx.fillStyle = ink(env, 0.92);
      ctx.fillText(tl.displayLabel, lx + px * 1.45, y);
      setFont(ctx, env, px, 500, true);
      ctx.fillStyle = ink(env, 0.56);
      ctx.fillText(pct, lx + px * 1.45 + nameW + px * 0.45, y);
      lx += itemW + px * 1.7;
    }
  }

  /** Where the poster sits on the stage for a ratio. @param {number} W @param {number} H @param {string} ratio */
  function posterRect(W, H, ratio) {
    const size = posterSize(ratio);
    const ar = size.w / size.h;
    const availW = W * 0.92;
    const availH = H * 0.80;
    const w = Math.min(availW, availH * ar);
    const h = w / ar;
    return { x: (W - w) / 2, y: H * 0.115 + (availH - h) / 2, w, h };
  }

  /** @param {CanvasRenderingContext2D} ctx @param {number} W @param {number} H @param {SceneEnv} env */
  function sceneFinale(ctx, W, H, env) {
    const rect = posterRect(W, H, env.ratio || '16:9');
    const p = env.rm ? 1 : easeOutQuint(seg(env.t, 60, 1000));
    const scale = lerp(0.965, 1, p);
    const cx = rect.x + rect.w / 2;
    const cy = rect.y + rect.h / 2;
    const rad = Math.min(rect.w, rect.h) * 0.028;
    ctx.save();
    ctx.globalAlpha *= p;
    ctx.translate(cx, cy + (1 - p) * H * 0.02);
    ctx.scale(scale, scale);
    ctx.translate(-cx, -cy);
    ctx.save();
    ctx.shadowColor = env.f.light ? 'rgba(60,50,30,0.28)' : 'rgba(0,0,0,0.6)';
    ctx.shadowBlur = H * 0.09;
    ctx.shadowOffsetY = H * 0.03;
    ctx.fillStyle = rgba(env.f.bg, 1);
    roundRect(ctx, rect.x, rect.y, rect.w, rect.h, rad);
    ctx.fill();
    ctx.restore();
    ctx.save();
    roundRect(ctx, rect.x, rect.y, rect.w, rect.h, rad);
    ctx.clip();
    const targets = drawPoster(ctx, rect.x, rect.y, rect.w, rect.h, env);
    ctx.restore();
    ctx.strokeStyle = ink(env, env.f.light ? 0.12 : 0.14);
    ctx.lineWidth = 1;
    roundRect(ctx, rect.x + 0.5, rect.y + 0.5, rect.w - 1, rect.h - 1, rad);
    ctx.stroke();
    ctx.restore();
    return targets;
  }

  /** @type {Record<string, (ctx: CanvasRenderingContext2D, W: number, H: number, env: SceneEnv) => any>} */
  const SCENES = {
    prologue: scenePrologue,
    agentTime: sceneAgentTime,
    conversation: sceneConversation,
    sessions: sceneSessions,
    rhythm: sceneRhythm,
    journey: sceneJourney,
    models: rings.sceneModels,
    clock: sceneClock,
    bossFight: sceneBossFight,
    engineRoom: sceneEngineRoom,
    territory: sceneTerritory,
    finale: sceneFinale
  };

  /**
   * Paint a chapter's graphic. Skyline chapters return their towers as hit
   * targets for pointer lookups; the rest return nothing.
   * @param {CanvasRenderingContext2D} ctx @param {number} W @param {number} H @param {string} id @param {SceneEnv} env
   * @returns {any[]}
   */
  function drawScene(ctx, W, H, id, env) {
    const fn = SCENES[id];
    if (!fn) return [];
    ctx.save();
    const targets = fn(ctx, W, H, env);
    ctx.restore();
    return Array.isArray(targets) ? targets : [];
  }

  /** @param {string} ratio @param {SceneEnv} env */
  function renderPosterPng(ratio, env) {
    const { w, h } = posterSize(ratio);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';
    drawPoster(ctx, 0, 0, w, h, env);
    return canvas.toDataURL('image/png');
  }

  return {
    FINISHES,
    chapterAccent,
    heroProgress,
    cumulativeAt,
    drawBackdrop,
    drawScene,
    drawPoster,
    posterSize,
    posterRect,
    renderPosterPng
  };
});
