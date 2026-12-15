// @ts-check
'use strict';

(function exposeRecapFx(root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  /** @type {any} */
  const win = root;
  const skyline = isNode ? require('./skyline') : win?.TokenMonitorRecapSkyline;
  const api = factory(skyline);
  if (isNode) module.exports = api;
  if (win) win.TokenMonitorRecapFx = api;
})(typeof window !== 'undefined' ? window : null, /** @param {any} skyline */ function createRecapFxApi(skyline) {
  const {
    MONTH_EN,
    ACCENT_PEAK_HEX,
    clamp,
    hexToRgb,
    rgba,
    formatHour24,
    localizedMonthName,
    visibleVendorColor,
    pickMatrixScale,
    resolveModelVendor,
    drawBrandIconCanvas,
    drawTwinkleStar
  } = skyline;

  /**
   * @param {CanvasRenderingContext2D} ctx
   * @param {number} w
   * @param {number} h
   * @param {any} f
   * @param {any} snap
   * @param {number} prog
   * @param {number} scrubHour
   * @param {number} now
   * @param {boolean} rm
   * @param {(k: string, p?: Record<string, unknown>) => string} t
   */
  function drawClockDial(ctx, w, h, f, snap, prog, scrubHour, now, rm, t) {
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
      const diffSweep = Math.abs(((ang - sweepAng + Math.PI * 3) % (Math.PI * 2)) - Math.PI);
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

  /**
   * @param {CanvasRenderingContext2D} ctx
   * @param {number} w
   * @param {number} h
   * @param {any} f
   * @param {any} snap
   * @param {number} prog
   * @param {number} scrubIdx
   * @param {string} spotToolId
   * @param {string} locale
   * @param {(k: string, p?: Record<string, unknown>) => string} t
   */
  function drawRiverCanvas(ctx, w, h, f, snap, prog, scrubIdx, spotToolId, locale, t) {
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
      const mShort = localizedMonthName(months[crossIdx].month, locale, 'short').toUpperCase();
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

  /**
   * @param {CanvasRenderingContext2D} ctx
   * @param {number} w
   * @param {number} h
   * @param {any} f
   * @param {any} snap
   * @param {string} cid
   * @param {number} now
   * @param {boolean} rm
   * @param {{ chapEnterAt: number, t0: number, ptrNx: number, ptrNy: number, t: (k: string, p?: Record<string, unknown>) => string, fmtNum: (v: number, maxFrac?: number) => string, vendorColorForId: (id: string) => string }} fxCtx
   */
  function drawStageFx(ctx, w, h, f, snap, cid, now, rm, fxCtx) {
    ctx.clearRect(0, 0, w, h);
    if (!snap?.hasData) return;
    const { chapEnterAt, t0, ptrNx, ptrNy, t, fmtNum, vendorColorForId } = fxCtx;
    const elapsed = rm ? 10 : Math.max(0, (now - chapEnterAt) * 0.001);
    const tSec = rm ? 1.5 : (now - t0) * 0.001;
    const accRgb = hexToRgb(ACCENT_PEAK_HEX);
    const pxShift = rm ? 0 : (ptrNx - 0.5) * 22;
    const pyShift = rm ? 0 : (ptrNy - 0.5) * 14;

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
      const mx = w * ptrNx;
      const my = h * ptrNy;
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

  return {
    drawClockDial,
    drawRiverCanvas,
    drawShockwave,
    drawStageFx
  };
});
