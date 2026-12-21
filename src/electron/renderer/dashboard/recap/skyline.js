// @ts-check
'use strict';

// The Recap's signature graphic: the year's 52×7 activity heatmap extruded
// into a skyline. Seen from straight above it is the heatmap; tilt the camera
// and each day becomes a tower as tall as its usage. Chapters reuse the same
// model with a different camera and a different question asked of the towers.
(function exposeRecapSkyline(root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  /** @type {any} */
  const win = root;
  const kit = isNode ? require('./kit') : win?.TokenMonitorRecapKit;
  const api = factory(kit);
  if (isNode) module.exports = api;
  if (win) win.TokenMonitorRecapSkyline = api;
})(typeof window !== 'undefined' ? window : null, /** @param {any} kit */ function createRecapSkylineApi(kit) {
  const {
    clamp,
    lerp,
    seg,
    easeOutCubic,
    easeInOutCubic,
    heroProgress,
    mixRgb,
    rgba,
    shortMonthDay,
    localizedMonthName
  } = kit;

  /** @typedef {{ yaw: number, pitch: number, zoom: number, focus: number, rx: number, ry: number, rw: number, rh: number }} Camera */
  /** @typedef {{ h: number, v: number, r: number, g: number, b: number, a: number, lit: number }} TowerState */

  const SKYLINE_CHAPTERS = ['prologue', 'rhythm', 'bossFight', 'finale'];
  // Tallest tower in grid units (one unit is one day cell).
  const H_MAX = 9;
  const HALF_TILE = 0.41;
  const DECK_Z = 4.1;
  // Tower height follows a power curve so quiet days stay visible beside the peak.
  const HEIGHT_EXP = 0.6;
  // Towers rise on a spring tuned to settle with barely any overshoot.
  const SPRING_OMEGA = 12;
  const SPRING_ZETA = 0.82;
  // Once a scene has settled, light runs through the city: a wave crosses the
  // weeks, out of step from one weekday row to the next, and the busiest
  // days flare to full brightness as it passes while the rest sit back.
  // (The first Recap's "parallel" chapter; here it plays on every skyline.)
  const SHIMMER_SPEED = 0.0038;
  const SHIMMER_COL_PHASE = 0.35;
  const SHIMMER_ROW_PHASE = 0.9;
  const SHIMMER_ON = 0.55;
  /** @type {Record<string, number>} */
  const SHIMMER_START_MS = { prologue: 3600, rhythm: 4800, finale: 2000 };

  /**
   * Advance a tower's height toward `goal` on a damped spring.
   * @param {{ h: number, v: number }} state @param {number} goal @param {number} dtMs
   */
  function springStep(state, goal, dtMs) {
    // Small fixed substeps keep the integration stable through a long frame.
    const steps = Math.max(1, Math.ceil(dtMs / 8));
    const dt = dtMs / steps / 1000;
    for (let i = 0; i < steps; i += 1) {
      state.v += (SPRING_OMEGA * SPRING_OMEGA * (goal - state.h) - 2 * SPRING_ZETA * SPRING_OMEGA * state.v) * dt;
      state.h += state.v * dt;
    }
    if (Math.abs(goal - state.h) < 1e-3 && Math.abs(state.v) < 1e-3) {
      state.h = goal;
      state.v = 0;
    }
  }

  /**
   * The light wave at a cell, `t` ms into a chapter: how far the effect has
   * faded in (0..1) and where the wave is at this cell (0..1).
   * @param {string} mode @param {number} t @param {number} col @param {number} row
   */
  function shimmerAt(mode, t, col, row) {
    const start = SHIMMER_START_MS[mode];
    if (start === undefined || t < start) return { strength: 0, wave: 0 };
    return {
      strength: seg(t, start, start + 900),
      wave: 0.5 + 0.5 * Math.sin(t * SHIMMER_SPEED - col * SHIMMER_COL_PHASE + row * SHIMMER_ROW_PHASE)
    };
  }

  /** @type {WeakMap<object, any>} */
  const seriesCache = new WeakMap();

  /** Chronological day series for a snapshot, shared by scenes and counters. @param {any} snap */
  function daySeries(snap) {
    const hit = seriesCache.get(snap);
    if (hit) return hit;
    const first = snap.firstActiveDate || snap.windowStartDate || '';
    const last = snap.lastActiveDate || snap.windowEndDate || '';
    const days = (snap.cells || [])
      .filter((/** @type {any} */ c) => c.inWindow && c.date >= first && c.date <= last)
      .sort((/** @type {any} */ a, /** @type {any} */ b) => (a.date < b.date ? -1 : 1));
    /** @type {number[]} */
    const cum = [];
    /** @type {Map<string, number>} */
    const dayPos = new Map();
    let run = 0;
    let maxDay = 0;
    days.forEach((/** @type {any} */ c, /** @type {number} */ idx) => {
      run += c.tokens || 0;
      cum.push(run);
      maxDay = Math.max(maxDay, c.tokens || 0);
      dayPos.set(c.date, days.length > 1 ? idx / (days.length - 1) : 1);
    });
    const streakCells = (snap.cells || [])
      .filter((/** @type {any} */ c) => c.inStreak)
      .sort((/** @type {any} */ a, /** @type {any} */ b) => (a.date < b.date ? -1 : 1));
    /** @type {Map<string, number>} */
    const streakOrder = new Map();
    streakCells.forEach((/** @type {any} */ c, /** @type {number} */ i) => streakOrder.set(c.date, i));
    const out = { days, cum, total: run, maxDay, dayPos, streakCells, streakOrder };
    seriesCache.set(snap, out);
    return out;
  }

  /** How far the streak chapter has tilted from heatmap to skyline. @param {number} t @param {boolean} rm */
  function extrudeProgress(t, rm) {
    return rm ? 1 : easeInOutCubic(seg(t, 2500, 3900));
  }

  /**
   * Camera for a chapter at a moment in it. `rect` is where the model sits on
   * the stage, in stage fractions; the finale places it inside the card.
   * @param {string} id @param {any} snap @param {number} t @param {boolean} rm @returns {Camera}
   */
  function poseFor(id, snap, t, rm) {
    const drift = rm ? 0 : Math.sin(t * 0.00042);
    if (id === 'prologue') {
      const move = rm ? 1 : easeOutCubic(seg(t, 0, 3200));
      return { yaw: lerp(-0.58, -0.26, move) + drift * 0.03, pitch: lerp(0.50, 0.34, move), zoom: lerp(0.90, 1, move), focus: 0, rx: 0.035, ry: 0.36, rw: 0.93, rh: 0.61 };
    }
    if (id === 'rhythm') {
      const ext = extrudeProgress(t, rm);
      return { yaw: lerp(0, 0.24, ext) + drift * 0.025 * ext, pitch: lerp(1.5, 0.56, ext), zoom: 1, focus: 0, rx: 0.045, ry: lerp(0.52, 0.42, ext), rw: 0.91, rh: lerp(0.38, 0.55, ext) };
    }
    if (id === 'bossFight') {
      const fly = rm ? 1 : easeInOutCubic(seg(t, 0, 1900));
      return { yaw: lerp(-0.16, -0.44, fly) + drift * 0.02, pitch: lerp(0.52, 0.36, fly), zoom: lerp(1.05, 2.15, fly), focus: fly, rx: 0.40, ry: 0.12, rw: 0.58, rh: 0.82 };
    }
    return { yaw: 0.14 + drift * 0.03, pitch: 0.44, zoom: 1, focus: 0, rx: 0, ry: 0, rw: 1, rh: 1 };
  }

  /** @param {number} wx @param {number} wy @param {number} wz @param {{ yaw: number, pitch: number }} cam @param {number} weeks */
  function projectUnit(wx, wy, wz, cam, weeks) {
    const cy = Math.cos(cam.yaw);
    const sy = Math.sin(cam.yaw);
    const cp = Math.cos(cam.pitch);
    const sp = Math.sin(cam.pitch);
    const x1 = wx * cy - wz * sy;
    const z1 = wx * sy + wz * cy;
    const y2 = wy * cp - z1 * sp;
    const z2 = wy * sp + z1 * cp;
    // Weak perspective: enough to read depth, not enough to distort heights.
    const dist = Math.max(96, weeks * 2.2);
    const p = dist / Math.max(8, dist - z2);
    return { x: x1 * p, y: -y2 * p };
  }

  /**
   * Scale and offset that seat the model on the bottom edge of `rect`.
   * `fromCol` frames the year from that week on, for a year that started late.
   * @param {Camera} cam @param {{ x: number, y: number, w: number, h: number }} rect @param {number} weeks @param {number} [fromCol]
   */
  function fitModel(cam, rect, weeks, fromCol = 0) {
    const bx = weeks / 2 + 0.6;
    const top = H_MAX * 0.82;
    let x0 = Infinity;
    let x1 = -Infinity;
    let y0 = Infinity;
    let y1 = -Infinity;
    for (const x of [fromCol - bx, bx]) {
      for (const z of [-DECK_Z, DECK_Z]) {
        for (const y of [0, top]) {
          const p = projectUnit(x, y, z, cam, weeks);
          x0 = Math.min(x0, p.x);
          x1 = Math.max(x1, p.x);
          y0 = Math.min(y0, p.y);
          y1 = Math.max(y1, p.y);
        }
      }
    }
    const scale = Math.min(rect.w / Math.max(1e-6, x1 - x0), rect.h / Math.max(1e-6, y1 - y0));
    const s = scale * cam.zoom;
    return {
      s,
      ox: rect.x + rect.w / 2 - ((x0 + x1) / 2) * s,
      oy: rect.y + rect.h - y1 * scale - ((y0 + y1) / 2) * (s - scale)
    };
  }

  /** @param {CanvasRenderingContext2D} ctx @param {Array<{ x: number, y: number }>} pts @param {string | CanvasGradient} fill */
  function fillQuad(ctx, pts, fill) {
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    ctx.lineTo(pts[1].x, pts[1].y);
    ctx.lineTo(pts[2].x, pts[2].y);
    ctx.lineTo(pts[3].x, pts[3].y);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
  }

  /** @param {number} px @param {number} py @param {Array<{ x: number, y: number }>} pg */
  function inQuad(px, py, pg) {
    let inside = false;
    for (let i = 0, j = pg.length - 1; i < pg.length; j = i, i += 1) {
      const a = pg[i];
      const b = pg[j];
      if ((a.y > py) !== (b.y > py) && px < ((b.x - a.x) * (py - a.y)) / (b.y - a.y || 1e-9) + a.x) inside = !inside;
    }
    return inside;
  }

  /** The cell under a point, nearest tower first. @param {any[]} targets @param {number} px @param {number} py */
  function hitTest(targets, px, py) {
    for (let i = targets.length - 1; i >= 0; i -= 1) {
      if (targets[i].quads.some((/** @type {any} */ q) => inQuad(px, py, q))) return targets[i].cell;
    }
    return null;
  }

  // Towers are glass: how opaque a tower's top is, by activity level. Faces
  // fade toward the deck, so the days behind show through.
  const GLASS_DARK = [0.5, 0.56, 0.7, 0.86, 1];
  const GLASS_LIGHT = [0.6, 0.66, 0.78, 0.9, 1];

  /** @param {number[]} accent @param {{ light: boolean, bg: number[], fg: number[] }} f @param {number} level */
  function accentRamp(accent, f, level) {
    const t = [0, 0.26, 0.5, 0.78, 1][clamp(level, 0, 4)];
    const base = mixRgb(mixRgb(accent, f.bg, f.light ? 0.3 : 0.34), accent, t);
    return level >= 4 ? mixRgb(base, f.fg, f.light ? 0.08 : 0.22) : base;
  }

  /** @param {{ light: boolean, bg: number[], fg: number[] }} f @param {number} level */
  function monoRamp(f, level) {
    return mixRgb(f.bg, f.fg, (f.light ? 0.16 : 0.12) + clamp(level, 0, 4) * (f.light ? 0.075 : 0.07));
  }

  /**
   * Draw the skyline. Returns hit targets for pointer lookups.
   *
   * `opts.state` holds each tower's drawn height and colour between frames so
   * a change of question (a new chapter, a hover) eases instead of cutting;
   * pass none for a settled, one-off render such as the PNG export.
   *
   * @param {CanvasRenderingContext2D} ctx
   * @param {any} env Scene environment (snapshot, finish, accent, clock, fonts, formatters).
   * @param {{ mode: string, cam: Camera, rect: { x: number, y: number, w: number, h: number }, labelPx: number,
   *   state?: Map<string, TowerState> | null, dt?: number, hovDate?: string, labels?: boolean, fromCol?: number }} opts
   */
  function drawSkyline(ctx, env, opts) {
    const snap = env.snap;
    const f = env.f;
    const cells = snap?.cells || [];
    if (!cells.length) return [];
    const weeks = Math.max(1, snap.weeks || 52);
    const series = daySeries(snap);
    const cam = opts.cam;
    const mode = opts.mode;
    const t = env.t;
    const rm = Boolean(env.rm);
    const fit = fitModel(cam, opts.rect, weeks, opts.fromCol);
    const peak = snap.peak ? cells.find((/** @type {any} */ c) => c.isPeak) : null;

    // Bring the peak day toward an anchor inside the rect, placed where the
    // day falls in the year so the busier side of the city stays in frame.
    let fx = 0;
    let fy = 0;
    if (cam.focus > 0 && peak) {
      const pu = projectUnit(peak.col + 0.5 - weeks / 2, 0, peak.row - 3, cam, weeks);
      const ax = opts.rect.x + opts.rect.w * lerp(0.34, 0.74, peak.col / weeks);
      const ay = opts.rect.y + opts.rect.h * 0.86;
      fx = (ax - (fit.ox + pu.x * fit.s)) * cam.focus;
      fy = (ay - (fit.oy + pu.y * fit.s)) * cam.focus;
    }
    /** @param {number} wx @param {number} wy @param {number} wz */
    const P = (wx, wy, wz) => {
      const u = projectUnit(wx, wy, wz, cam, weeks);
      return { x: fit.ox + fx + u.x * fit.s, y: fit.oy + fy + u.y * fit.s };
    };

    const maxTok = Math.max(1, snap.peak?.tokens || series.maxDay || 1);
    const p = heroProgress(mode, t, rm);
    const ext = mode === 'rhythm' ? extrudeProgress(t, rm) : 1;
    const streakLit = p * series.streakCells.length;
    const dt = opts.dt ?? 16;
    const smooth = opts.state && !rm ? 1 - Math.exp(-dt / 110) : 1;
    // The light wave runs on the live stage only, and stops while a day is inspected.
    const shimmering = Boolean(opts.state) && !rm && !opts.hovDate;

    /** Where a tower is headed this frame. @param {any} c */
    const target = (c) => {
      const level = clamp(c.level || 0, 0, 4);
      const hn = c.active ? 0.06 + 0.94 * Math.pow(clamp(c.tokens / maxTok, 0, 1), HEIGHT_EXP) : 0;
      const enter = rm ? 1 : easeOutCubic(clamp((t - 60 - c.col * 13) / 620, 0, 1));
      // Heights are set as steps; the spring turns each step into a rise.
      let h = rm || t >= 60 + c.col * 13 ? hn : 0;
      let shimmer = shimmering ? shimmerAt(mode, t, c.col, c.row) : null;
      let lit = 0;
      let rgb = accentRamp(env.accent, f, level);
      let a = 1;
      let edge = 0;
      if (mode === 'prologue') {
        // The city is built in date order while the headline counts up.
        const pos = series.dayPos.get(c.date);
        const built = pos === undefined ? 0 : (p >= 1 ? 1 : easeOutCubic(clamp((p - pos) / 0.05, 0, 1)));
        h = pos !== undefined && p >= pos ? hn : 0;
        a = c.active ? lerp(0.35, 1, built) : 1;
      } else if (mode === 'rhythm') {
        const order = series.streakOrder.get(c.date);
        const lit = order !== undefined && order < streakLit;
        if (lit) {
          // The newest few days burn brighter while the fuse is still moving.
          const fresh = p < 1 ? clamp(1 - (streakLit - order) / 6, 0, 1) : 0;
          rgb = mixRgb(accentRamp(env.accent, f, Math.max(2, level)), f.fg, f.light ? 0 : fresh * 0.7);
          edge = fresh;
        } else {
          // Days outside the streak step back by colour; towers stay solid.
          rgb = mixRgb(monoRamp(f, level), f.bg, 0.3 * ext);
          // The light stays on the streak.
          shimmer = null;
        }
        // The heatmap lifts off the page week by week as the camera tilts.
        h = rm || t >= 2500 + c.col * 16 + c.row * 12 ? hn : 0;
        a *= enter;
      } else if (mode === 'bossFight') {
        if (c.isPeak) {
          h = p > 0 ? hn : 0;
          rgb = mixRgb(env.accent, f.fg, f.light ? 0 : 0.18);
          edge = p;
        } else {
          rgb = mixRgb(monoRamp(f, level), f.bg, 0.2);
        }
      } else if (c.isPeak) {
        rgb = f.fg;
        edge = 1;
      }
      if (!c.active) {
        rgb = f.fg;
        a *= f.light ? 0.07 : 0.055;
        shimmer = null;
      }
      if (shimmer && shimmer.strength > 0 && h > 0) {
        if (level >= 3 && shimmer.wave > SHIMMER_ON) {
          lit = shimmer.strength;
          rgb = mixRgb(rgb, f.light ? mixRgb(env.accent, f.fg, 0.35) : f.fg, 0.4 * lit);
        } else {
          a *= lerp(1, level >= 3 ? 0.72 : 0.45, shimmer.strength);
        }
      }
      if (opts.hovDate) {
        if (c.date === opts.hovDate) {
          h += 0.06;
          edge = 1;
          if (c.active) rgb = mixRgb(rgb, f.fg, 0.3);
        } else if (c.active) {
          // Recede by colour, not opacity, so towers stay solid.
          rgb = mixRgb(rgb, f.bg, 0.5);
        }
      }
      return { h: h * H_MAX, rgb, a, lit, edge };
    };

    // Deck and month labels.
    const bx = weeks / 2 + 0.6;
    const deck = [P(-bx, 0, -DECK_Z), P(bx, 0, -DECK_Z), P(bx, 0, DECK_Z), P(-bx, 0, DECK_Z)];
    fillQuad(ctx, deck, rgba(f.fg, f.light ? 0.035 : 0.022));
    ctx.strokeStyle = rgba(f.fg, f.light ? 0.14 : 0.10);
    ctx.lineWidth = 1;
    ctx.stroke();
    if (opts.labels !== false) {
      ctx.font = `500 ${opts.labelPx.toFixed(2)}px ${env.mono}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillStyle = rgba(f.fg, 0.5);
      let lastRight = -Infinity;
      for (const [col, monthIdx] of snap.monthLabels || []) {
        const lp = P(col + 1.5 - weeks / 2, 0, DECK_Z + 0.5);
        const label = localizedMonthName(`2000-${String(monthIdx + 1).padStart(2, '0')}`, env.locale, 'short').toUpperCase();
        const half = ctx.measureText(label).width / 2;
        if (lp.x - half < lastRight + opts.labelPx * 0.6) continue;
        ctx.fillText(label, lp.x, lp.y + opts.labelPx * 0.35);
        lastRight = lp.x + half;
      }
    }

    // Painter's order: far rows first, and within a row away from the visible side face.
    const sideRight = Math.sin(cam.yaw) >= 0;
    const ordered = cells.slice().sort((/** @type {any} */ a, /** @type {any} */ b) => (
      a.row - b.row || (sideRight ? a.col - b.col : b.col - a.col)
    ));
    const glass = f.light ? GLASS_LIGHT : GLASS_DARK;
    const shadeTo = f.light ? f.fg : f.bg;
    /** @param {{ x: number, y: number }} from @param {{ x: number, y: number }} to @param {number[]} rgb @param {number} a0 @param {number} a1 */
    const fade = (from, to, rgb, a0, a1) => {
      const g = ctx.createLinearGradient(from.x, from.y, to.x, to.y);
      g.addColorStop(0, rgba(rgb, a0));
      g.addColorStop(1, rgba(rgb, a1));
      return g;
    };
    /** @type {any[]} */
    const targets = [];
    /** @type {{ x: number, y: number, col: number } | null} */
    let peakTop = null;
    /** @type {Array<{ x: number, y: number, col: number, date: string }>} */
    const streakEnds = [];
    // Highest drawn point per week, so a pin's label clears its neighbours.
    /** @type {number[]} */
    const colTop = new Array(weeks).fill(Infinity);

    for (const c of ordered) {
      if (!c.inWindow) continue;
      const goal = target(c);
      /** @type {TowerState} */
      let cur = { h: goal.h, v: 0, r: goal.rgb[0], g: goal.rgb[1], b: goal.rgb[2], a: goal.a, lit: goal.lit };
      if (opts.state) {
        const prev = opts.state.get(c.date);
        if (prev) {
          if (rm) prev.h = goal.h;
          else springStep(prev, goal.h, dt);
          prev.r += (goal.rgb[0] - prev.r) * smooth;
          prev.g += (goal.rgb[1] - prev.g) * smooth;
          prev.b += (goal.rgb[2] - prev.b) * smooth;
          prev.a += (goal.a - prev.a) * smooth;
          prev.lit += (goal.lit - prev.lit) * smooth;
          cur = prev;
        } else {
          // First sight: start on the deck so the tower grows into place.
          cur = rm ? cur : { ...cur, h: 0, a: 0 };
          opts.state.set(c.date, cur);
        }
      }
      if (cur.a <= 0.004) continue;
      const wx = c.col + 0.5 - weeks / 2;
      const wz = c.row - 3;
      const x0 = wx - HALF_TILE;
      const x1 = wx + HALF_TILE;
      const z0 = wz - HALF_TILE;
      const z1 = wz + HALF_TILE;
      const h = Math.max(0.03, cur.h);
      const rgb = [cur.r, cur.g, cur.b];
      // A lit tower turns from glass to solid for as long as the wave is on it.
      const ga = c.active ? lerp(glass[clamp(c.level || 0, 0, 4)], 1, cur.lit) : 1;
      const t0 = P(x0, h, z0);
      const t1 = P(x1, h, z0);
      const t2 = P(x1, h, z1);
      const t3 = P(x0, h, z1);
      const top = [t0, t1, t2, t3];
      const quads = [top];
      ctx.globalAlpha = clamp(cur.a, 0, 1);
      if (h > 0.08) {
        const b2 = P(x1, 0, z1);
        const b3 = P(x0, 0, z1);
        const front = [t3, t2, b2, b3];
        const side = sideRight ? [t1, t2, b2, P(x1, 0, z0)] : [t0, t3, b3, P(x0, 0, z0)];
        fillQuad(ctx, side, fade(t2, b2, mixRgb(rgb, shadeTo, 0.3), ga * 0.62, ga * 0.16));
        fillQuad(ctx, front, fade(t3, b3, mixRgb(rgb, shadeTo, 0.1), ga * 0.9, ga * 0.3));
        quads.push(front, side);
        fillQuad(ctx, top, fade(t0, t2, mixRgb(rgb, f.light ? f.bg : f.fg, 0.2), ga, ga * 0.92));
        // A hairline on the top face keeps each pane distinct through the glass.
        ctx.strokeStyle = rgba(mixRgb(rgb, f.light ? f.bg : f.fg, 0.5), ga * 0.4);
        ctx.lineWidth = 0.75;
        ctx.stroke();
      } else {
        fillQuad(ctx, top, rgba(rgb, ga));
      }
      if (goal.edge > 0.02) {
        ctx.strokeStyle = rgba(f.fg, 0.9 * goal.edge);
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      targets.push({ cell: c, quads });
      // Pins anchor to where a tower is headed, so labels hold still as it rises.
      const tp = P(wx, Math.max(0.03, goal.h), wz);
      if (c.active) colTop[c.col] = Math.min(colTop[c.col], tp.y);
      if (c.isPeak) peakTop = { x: tp.x, y: tp.y, col: c.col };
      if (mode === 'rhythm' && c.inStreak && (c.date === snap.streakStartDate || c.date === snap.streakEndDate)) {
        streakEnds.push({ x: tp.x, y: tp.y, col: c.col, date: c.date });
      }
    }

    const px = opts.labelPx;
    /** @param {{ x: number, y: number, col: number }} at @param {string} text @param {number} alpha @param {number} lift */
    const pin = (at, text, alpha, lift) => {
      if (alpha <= 0.01) return;
      const near = Math.min(at.y, ...colTop.slice(Math.max(0, at.col - 3), at.col + 4));
      const tipY = near - lift;
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = rgba(f.fg, 0.5);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(at.x, at.y - 2);
      ctx.lineTo(at.x, tipY + px * 0.5);
      ctx.stroke();
      ctx.font = `600 ${(px * 1.1).toFixed(2)}px ${env.mono}`;
      ctx.textBaseline = 'alphabetic';
      const half = ctx.measureText(text).width / 2;
      const bounds = opts.rect;
      ctx.textAlign = 'center';
      ctx.fillStyle = rgba(f.fg, 0.96);
      ctx.fillText(text, clamp(at.x, bounds.x + half, bounds.x + bounds.w - half), tipY);
      ctx.globalAlpha = 1;
    };
    if (peakTop && snap.peak && (mode === 'bossFight' || mode === 'finale')) {
      const shown = mode === 'bossFight' ? (rm ? 1 : easeOutCubic(seg(t, 2000, 2500))) : (rm ? 1 : easeOutCubic(seg(t, 900, 1400)));
      pin(peakTop, `${shortMonthDay(snap.peak.date, env.locale)} · ${env.fmtTok(snap.peak.tokens)}`, shown, px * 2.2);
    }
    if (mode === 'rhythm' && streakEnds.length === 2) {
      const shown = seg(ext, 0.75, 1);
      for (const end of streakEnds) pin(end, shortMonthDay(end.date, env.locale), shown, px * 1.8);
    }
    return targets;
  }

  return {
    SKYLINE_CHAPTERS,
    H_MAX,
    springStep,
    shimmerAt,
    daySeries,
    extrudeProgress,
    poseFor,
    projectUnit,
    fitModel,
    hitTest,
    drawSkyline
  };
});
