// @ts-check
'use strict';

// The model lineup: one glass ring per vendor, its area in proportion to the
// share of tokens that vendor's models handled. The rings are packed around
// the largest, beside the copy, which names the individual models.
(function exposeRecapRings(root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  /** @type {any} */
  const win = root;
  const kit = isNode ? require('./kit') : win?.TokenMonitorRecapKit;
  const api = factory(kit);
  if (isNode) module.exports = api;
  if (win) win.TokenMonitorRecapRings = api;
})(typeof window !== 'undefined' ? window : null, /** @param {any} kit */ function createRecapRingsApi(kit) {
  const {
    clamp,
    lerp,
    seg,
    easeOutCubic,
    hexToRgb,
    mixRgb,
    rgba,
    visibleVendorColor,
    vendorPres,
    resolveModelVendor,
    drawBrandIcon,
    truncateText
  } = kit;

  /** @typedef {{ id: string, tokens: number, share: number, count: number, r: number, x: number, y: number, appearAt: number }} Ring */

  // Rings open largest first, this far apart, each taking this long to grow.
  const FIRST_AT = 250;
  const STAGGER_MS = 70;
  const GROW_MS = 760;

  /** Overshooting ease. @param {number} x @param {number} c */
  function easeOutBack(x, c) {
    const u = clamp(x, 0, 1) - 1;
    return 1 + (c + 1) * u * u * u + c * u * u;
  }

  /**
   * Seat one circle per entry, largest in the middle and the rest spiralling
   * out, shrinking the whole group until it fits the region.
   * @param {Array<{ tokens: number }>} entries Largest first.
   * @param {{ x0: number, x1: number, y0: number, y1: number }} region
   * @param {number} rMaxStart @param {number} rMin @param {number} gap @param {number} step
   * @returns {Array<{ x: number, y: number, r: number }>}
   */
  function packCircles(entries, region, rMaxStart, rMin, gap, step) {
    const cx = (region.x0 + region.x1) / 2;
    const cy = (region.y0 + region.y1) / 2;
    /** @type {Array<{ x: number, y: number, r: number }>} */
    let placed = [];
    /** @param {number} rMax */
    const attempt = (rMax) => {
      placed = [];
      return entries.every((entry, idx) => {
        const r = Math.max(Math.min(rMin, rMax), rMax * Math.sqrt(entry.tokens / entries[0].tokens));
        // Candidates spiral out from the middle; the first free one wins.
        for (let k = 0; k < 5000; k += 1) {
          const rad = idx === 0 ? 0 : step * Math.sqrt(k) * 1.6;
          const ang = k * 2.399963;
          const x = cx + Math.cos(ang) * rad;
          const y = cy + Math.sin(ang) * rad;
          if (x - r < region.x0 || x + r > region.x1 || y - r < region.y0 || y + r > region.y1) continue;
          if (placed.some((o) => Math.hypot(o.x - x, o.y - y) < o.r + r + gap)) continue;
          placed.push({ x, y, r });
          return true;
        }
        return false;
      });
    };
    let rMax = rMaxStart;
    while (!attempt(rMax) && rMax > 4) rMax *= 0.92;
    // Centre the group in its region.
    const bx0 = Math.min(...placed.map((c) => c.x - c.r));
    const bx1 = Math.max(...placed.map((c) => c.x + c.r));
    const by0 = Math.min(...placed.map((c) => c.y - c.r));
    const by1 = Math.max(...placed.map((c) => c.y + c.r));
    const dx = cx - (bx0 + bx1) / 2;
    const dy = cy - (by0 + by1) / 2;
    return placed.map((c) => ({ x: c.x + dx, y: c.y + dy, r: c.r }));
  }

  /**
   * Group the period's models by vendor and seat a ring for each on a stage.
   * Pure and deterministic, so the same stage always lays out the same way.
   * @param {any} snap @param {number} W @param {number} H @returns {Ring[]}
   */
  function buildRings(snap, W, H) {
    const source = (Array.isArray(snap?.modelCloud) && snap.modelCloud.length ? snap.modelCloud : (snap?.modelShowcase || []))
      .filter((/** @type {any} */ m) => m.tokens > 0);
    const total = source.reduce((/** @type {number} */ s, /** @type {any} */ m) => s + m.tokens, 0);
    if (!source.length || !(total > 0)) return [];
    /** @type {Map<string, Ring>} */
    const byVendor = new Map();
    for (const m of source) {
      const id = resolveModelVendor(m.id);
      let ring = byVendor.get(id);
      if (!ring) {
        ring = { id, tokens: 0, share: 0, count: 0, r: 0, x: 0, y: 0, appearAt: 0 };
        byVendor.set(id, ring);
      }
      ring.tokens += m.tokens;
      ring.count += 1;
    }
    const rings = [...byVendor.values()].sort((a, b) => b.tokens - a.tokens || a.id.localeCompare(b.id));
    const region = { x0: W * 0.50, x1: W * 0.955, y0: H * 0.14, y1: H * 0.93 };
    const spots = packCircles(
      rings,
      region,
      Math.min(region.x1 - region.x0, region.y1 - region.y0) * 0.34,
      H * 0.032,
      Math.max(4, H * 0.012),
      Math.max(3, H * 0.006)
    );
    rings.forEach((ring, idx) => {
      ring.share = ring.tokens / total;
      ring.x = spots[idx].x;
      ring.y = spots[idx].y;
      ring.r = spots[idx].r;
      ring.appearAt = FIRST_AT + idx * STAGGER_MS;
    });
    return rings;
  }

  /** @type {WeakMap<object, { W: number, H: number, rings: Ring[] }>} */
  const ringCache = new WeakMap();

  /** @param {any} snap @param {number} W @param {number} H */
  function ringsFor(snap, W, H) {
    const hit = ringCache.get(snap);
    if (hit && hit.W === W && hit.H === H) return hit.rings;
    const rings = buildRings(snap, W, H);
    ringCache.set(snap, { W, H, rings });
    return rings;
  }

  /** How far a ring has opened (it overshoots, then settles on 1) and how far its label has faded in. @param {Ring} ring @param {number} t */
  function ringProgress(ring, t) {
    const raw = seg(t, ring.appearAt, ring.appearAt + GROW_MS);
    return { grow: raw <= 0 ? 0 : easeOutBack(raw, 1.7), label: easeOutCubic(seg(t, ring.appearAt + 380, ring.appearAt + 900)) };
  }

  /** A vendor's colour, lifted where needed so it reads as a line on the finish. @param {string} vendor @param {{ light: boolean, bg: number[], fg: number[] }} f */
  function vendorRgb(vendor, f) {
    const col = vendor ? vendorPres()?.vendorColors?.()?.[vendor] : '';
    if (!col) return mixRgb(f.fg, f.bg, 0.5);
    const rgb = hexToRgb(visibleVendorColor(col, f));
    return f.light ? rgb : mixRgb(rgb, f.fg, 0.16);
  }

  /** @param {CanvasRenderingContext2D} ctx @param {number} W @param {number} H @param {any} env */
  function sceneModels(ctx, W, H, env) {
    const f = env.f;
    const rings = ringsFor(env.snap, W, H);
    const rm = Boolean(env.rm);
    const t = rm ? 60_000 : env.t;
    rings.forEach((ring, idx) => {
      const { grow, label } = ringProgress(ring, t);
      if (grow <= 0.001) return;
      const r = ring.r * grow;
      const x = ring.x;
      const y = ring.y + (rm ? 0 : Math.sin(t * 0.0011 + idx * 1.3) * H * 0.004 * label);
      const rgb = vendorRgb(ring.id, f);
      // As a ring settles, one ripple leaves it.
      const since = t - ring.appearAt - GROW_MS * 0.55;
      if (!rm && since >= 0 && since < 700 && ring.r >= H * 0.05) {
        const k = since / 700;
        ctx.beginPath();
        ctx.arc(x, y, ring.r * (1 + 0.42 * easeOutCubic(k)), 0, Math.PI * 2);
        ctx.strokeStyle = rgba(rgb, 0.5 * (1 - k));
        ctx.lineWidth = 1.25;
        ctx.stroke();
      }
      // Glass: a tint of the vendor's colour inside a fine ring of it.
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = rgba(rgb, f.light ? 0.13 : 0.12);
      ctx.fill();
      ctx.strokeStyle = rgba(rgb, 0.85);
      ctx.lineWidth = 1.5;
      ctx.stroke();

      const iconA = clamp(grow * 1.6, 0, 1);
      if (!ring.id) {
        // Models whose vendor is not recognised share one unmarked ring.
        ctx.fillStyle = rgba(rgb, iconA);
        for (const dx of [-0.36, 0, 0.36]) {
          ctx.beginPath();
          ctx.arc(x + dx * r, y, r * 0.08, 0, Math.PI * 2);
          ctx.fill();
        }
        return;
      }
      const labelled = ring.r >= H * 0.07;
      const lift = labelled ? label : 0;
      // The mark holds the middle as the ring opens, then lifts to make room
      // for the vendor's name and share.
      drawBrandIcon(ctx, ring.id, true, x, y - r * 0.3 * lift, r * lerp(labelled ? 0.95 : 1.05, 0.56, lift), rgba(rgb, 1), iconA);
      if (lift <= 0.01) return;
      const namePx = clamp(ring.r * 0.16, 11, 21);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'alphabetic';
      ctx.font = `600 ${namePx.toFixed(1)}px ${env.sans}`;
      // The words wait until the mark has mostly cleared the middle.
      const textA = seg(lift, 0.55, 1);
      ctx.fillStyle = rgba(f.fg, 0.72 * textA);
      ctx.fillText(truncateText(ctx, vendorPres()?.VENDOR_LABELS?.[ring.id] || ring.id, r * 1.6), x, y + r * 0.2);
      const pct = ring.share * 100;
      ctx.font = `700 ${(namePx * 1.8).toFixed(1)}px ${env.sans}`;
      ctx.fillStyle = rgba(f.fg, textA);
      ctx.fillText(`${env.fmtNum(pct, pct < 10 ? 1 : 0)}%`, x, y + r * 0.2 + namePx * 2.1);
    });
  }

  return {
    packCircles,
    buildRings,
    ringProgress,
    sceneModels
  };
});
