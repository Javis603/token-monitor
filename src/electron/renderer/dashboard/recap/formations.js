// @ts-check
'use strict';

// Where every particle goes. A particle stands for a fixed number of tokens and
// keeps its day, tool, model and kind for the whole story; each formation only
// rearranges the same set. Pure geometry: no DOM, no GL.
(function exposeRecapFormations(root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  /** @type {any} */
  const win = root;
  const api = factory(isNode ? require('./model') : win?.TokenMonitorRecapModel);
  if (isNode) module.exports = api;
  if (win) win.TokenMonitorRecapFormations = api;
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : null, /** @param {any} model */ function createRecapFormationsApi(model) {
  const { daysBetween, weekdayOf, CLOCK_BINS } = model;
  const TAU = Math.PI * 2;
  const NONE = 255;
  const KIND = { read: 0, write: 1, fresh: 2, output: 3, unknown: 4 };
  const RIDGE_MODELS = 8;
  // Enough that the models left over are a sliver of the year.
  const DEALT_MODELS = 32;
  const FOV = (32 * Math.PI) / 180;

  /** @param {number} x @param {number} [lo] @param {number} [hi] */
  const clamp = (x, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
  /** @param {number} a @param {number} b @param {number} t */
  const lerp = (a, b, t) => a + (b - a) * t;
  /** @param {number} t */
  const ease = (t) => { const x = clamp(t); return x * x * x * (x * (x * 6 - 15) + 10); };

  // Deterministic, so a chapter looks the same on every visit and in the export.
  /** @param {number} seed */
  function randomFrom(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /** The smallest 1/2/5 step that keeps the field inside its budget. @param {number} totalTokens @param {number} budget */
  function particleUnit(totalTokens, budget) {
    for (let magnitude = 1; ; magnitude *= 10) {
      for (const step of [1, 2, 5]) if (totalTokens / (step * magnitude) <= budget) return step * magnitude;
    }
  }

  /**
   * Splits each day's particles over its categories. Remainders carry to the
   * next day, so rare categories still add up over the year.
   * @param {Uint8Array} out @param {number[]} counts @param {number} size @param {(day: number) => Array<[number, number]>} sharesOf
   */
  function dealAxis(out, counts, size, sharesOf) {
    const owed = new Float64Array(size + 1);
    let cursor = 0;
    counts.forEach((count, day) => {
      const shares = sharesOf(day);
      const sum = shares.reduce((acc, share) => acc + share[1], 0) || 1;
      for (const [slot, amount] of shares) owed[slot] += (amount / sum) * count;
      const take = shares.map(([slot]) => ({ slot, n: Math.max(0, Math.floor(owed[slot])) }));
      let left = count - take.reduce((acc, item) => acc + item.n, 0);
      for (const item of take.slice().sort((a, b) => (owed[b.slot] - b.n) - (owed[a.slot] - a.n))) {
        if (left <= 0) break;
        item.n += 1;
        left -= 1;
      }
      for (const item of take) {
        if (left < 0) { const cut = Math.min(item.n, -left); item.n -= cut; left += cut; }
        owed[item.slot] -= item.n;
        out.fill(item.slot === size ? NONE : item.slot, cursor, cursor + item.n);
        cursor += item.n;
      }
      if (left > 0) { out.fill(NONE, cursor, cursor + left); cursor += left; }
    });
  }

  /** Models worth a ridge: the biggest, plus every month's leader. @param {any} snap */
  function ridgeModels(snap) {
    const leaders = new Set(snap.relay.leaders.map((/** @type {any} */ l) => l.id));
    const ids = new Set(snap.models.filter((/** @type {any} */ m) => leaders.has(m.id)).slice(0, RIDGE_MODELS).map((/** @type {any} */ m) => m.id));
    for (const m of snap.models) if (ids.size < RIDGE_MODELS) ids.add(m.id);
    /** @param {string} id */
    const midpoint = (id) => {
      const total = snap.models.find((/** @type {any} */ m) => m.id === id).tokens;
      let seen = 0;
      for (const day of snap.days) {
        seen += day.models.get(id) || 0;
        if (seen >= total / 2) return day.date;
      }
      return snap.lastActiveDate;
    };
    return [...ids].map((id) => ({ id, mid: midpoint(id) }))
      .sort((a, b) => a.mid.localeCompare(b.mid) || a.id.localeCompare(b.id)).map((entry) => entry.id);
  }

  /** @param {any} snap @param {number} [budget] */
  function dealParticles(snap, budget = 90_000) {
    const unit = particleUnit(snap.totalTokens, budget);
    /** @type {number[]} */
    const counts = [];
    let running = 0;
    let placed = 0;
    for (const day of snap.days) {
      running += day.tokens / unit;
      const next = Math.round(running);
      counts.push(next - placed);
      placed = next;
    }
    const n = placed;
    const day = new Uint16Array(n);
    const rank = new Uint32Array(n);
    const tool = new Uint8Array(n);
    const modelOf = new Uint8Array(n);
    const kind = new Uint8Array(n);
    const seed = new Float32Array(n * 4);
    const random = randomFrom(20260101);
    let i = 0;
    counts.forEach((count, d) => { for (let k = 0; k < count; k += 1) { day[i] = d; rank[i] = k; i += 1; } });
    for (let s = 0; s < seed.length; s += 1) seed[s] = random();
    const toolIds = snap.tools.map((/** @type {any} */ t) => t.id);
    const ridges = ridgeModels(snap);
    const modelIds = [...ridges, ...snap.models.map((/** @type {any} */ m) => m.id).filter((/** @type {string} */ id) => !ridges.includes(id))].slice(0, DEALT_MODELS);
    /** @param {string[]} ids @param {'clients' | 'models'} axis @returns {(d: number) => Array<[number, number]>} */
    const mixOf = (ids, axis) => (d) => {
      /** @type {Array<[number, number]>} */
      const shares = [];
      let other = snap.days[d].tokens;
      for (const [id, tokens] of snap.days[d][axis]) {
        const slot = ids.indexOf(id);
        if (slot >= 0) { shares.push([slot, tokens]); other -= tokens; }
      }
      // Less than a token is only rounding.
      if (other >= 1 || !shares.length) shares.push([ids.length, Math.max(1, other)]);
      return shares;
    };
    dealAxis(tool, counts, toolIds.length, mixOf(toolIds, 'clients'));
    dealAxis(modelOf, counts, modelIds.length, mixOf(modelIds, 'models'));
    dealAxis(kind, counts, 5, (d) => {
      const row = snap.days[d];
      const known = Math.max(0, row.tokens - row.unclassified);
      const fresh = Math.max(0, known - row.read - row.write - row.output);
      return /** @type {Array<[number, number]>} */ ([[KIND.read, row.read], [KIND.write, row.write], [KIND.fresh, fresh], [KIND.output, row.output], [KIND.unknown, row.unclassified]]).filter((s) => s[1] > 0);
    });
    const calendar = snap.days.map((/** @type {any} */ d) => daysBetween(snap.startDate, d.date));
    return {
      n, unit, counts, day, rank, tool, model: modelOf, kind, seed, toolIds, modelIds, ridges: ridges.length, calendar,
      span: Math.max(1, daysBetween(snap.startDate, snap.endDate) + 1),
      firstDay: calendar[0], lastDay: calendar[calendar.length - 1]
    };
  }

  /**
   * Only the layout crosses the worker boundary. The camera and other functions
   * are attached in the page, using the very same path for synchronous draws.
   * @template T
   * @param {(field: any, env: any) => T} layout
   * @param {(data: T) => any} motion
   */
  function beat(layout, motion) {
    /** @param {T} data */
    const animate = (data) => ({ ...data, ...motion(data) });
    return Object.assign((/** @type {any} */ field, /** @type {any} */ env) => animate(layout(field, env)), { layout, animate });
  }

  /** @param {number} n */
  const blank = (n) => ({ pos: new Float32Array(n * 4), col: new Float32Array(n * 4), delay: new Float32Array(n) });

  /** @param {ReturnType<typeof blank>} f @param {number} i @param {number} x @param {number} y @param {number} z @param {number} size @param {number[]} rgb @param {number} glow */
  function put(f, i, x, y, z, size, rgb, glow) {
    const j = i * 4;
    f.pos[j] = x; f.pos[j + 1] = y; f.pos[j + 2] = z; f.pos[j + 3] = size;
    f.col[j] = rgb[0]; f.col[j + 1] = rgb[1]; f.col[j + 2] = rgb[2]; f.col[j + 3] = glow;
  }

  /** @param {number[]} a @param {number[]} b @param {number} t */
  const mix = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];

  /**
   * A camera circling a point.
   * @param {{ yaw?: number, pitch?: number, dist?: number, look?: number[], roll?: number, aperture?: number, shift?: number[], focus?: number, fog?: number }} o
   */
  function orbit(o) {
    const yaw = o.yaw || 0;
    const pitch = o.pitch || 0;
    const dist = o.dist || 4.4;
    const look = o.look || [0, 0, 0];
    return {
      eye: [look[0] + Math.sin(yaw) * Math.cos(pitch) * dist, look[1] + Math.sin(pitch) * dist, look[2] + Math.cos(yaw) * Math.cos(pitch) * dist],
      look, roll: o.roll || 0, fov: FOV, focus: o.focus || dist, aperture: o.aperture ?? 0.012, shift: o.shift || [0, 0], fog: o.fog || 0
    };
  }

  /** Hairlines as [x, y, z, alpha] pairs. @param {Array<[number[], number[], number]>} parts */
  function hairlines(parts) {
    const out = new Float32Array(parts.length * 8);
    parts.forEach(([a, b, alpha], i) => { out.set([...a, alpha, ...b, alpha], i * 8); });
    return out;
  }

  /** @param {number} i @param {number} n */
  function evenSphere(i, n) {
    const y = 1 - (2 * i + 1) / n;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = i * 2.399963229728653;
    return [Math.cos(theta) * r, y, Math.sin(theta) * r];
  }

  /** @param {Float64Array} curve @param {number} x */
  function sample(curve, x) {
    const at = clamp(x, 0, curve.length - 1);
    const i = Math.min(curve.length - 2, Math.floor(at));
    if (i < 0) return curve[0];
    // Rounded between days: a short history would otherwise show its corners.
    const t = at - i;
    return lerp(curve[i], curve[i + 1], t * t * (3 - 2 * t));
  }

  /** How far a day may blur: a busy year needs smoothing, a first week must keep its days. @param {any} field @param {number} most */
  const blur = (field, most) => clamp(((field.lastDay - field.firstDay + 1) / 120) * most, 0.3, most);

  /** Days along a line `width` long, from the first active day to the last. @param {any} field @param {any} snap @param {number} width */
  function timeline(field, snap, width) {
    const from = field.firstDay - (field.lastDay - field.firstDay < 14 ? 1 : 2);
    const to = Math.max(from + 1, field.lastDay + 1);
    const place = (/** @type {number} */ cal) => (clamp((cal - from) / (to - from), -0.01, 1.01) - 0.5) * width;
    /** @type {Array<{ month: string, cal: number }>} */
    const months = [];
    for (let cal = from; cal <= to; cal += 1) {
      const date = model.addDays(snap.startDate, cal);
      if (date.endsWith('-01')) months.push({ month: date.slice(0, 7), cal });
    }
    return { place, months };
  }

  // Half the world height a camera sees at a distance, and its inverse.
  const HALF = Math.tan(FOV / 2);
  /** @param {number} halfWidth @param {number} halfHeight @param {number} aspect */
  const fitDistance = (halfWidth, halfHeight, aspect) => Math.max(halfHeight / HALF, halfWidth / (HALF * aspect));

  /**
   * Fits a world span plus room for labels that keep their size in pixels.
   * @param {any} env @param {number} left @param {number} right World reach from the centre. @param {number} halfHeight @param {number} gutter Pixels to the right.
   */
  function fitLabelled(env, left, right, halfHeight, gutter) {
    const share = Math.min(0.5, gutter / Math.max(1, env.width));
    const dist = Math.max(halfHeight / HALF, (left + right) / (1 - share) / 2 / (HALF * env.aspect));
    const half = dist * HALF * env.aspect;
    // Centre the whole of it, labels included.
    return { dist, shiftX: -(right - left) / 2 / half - share };
  }

  /**
   * Sets a solid beside the copy on a wide stage, above it on a tall one, and
   * clear of the header and the bar, which keep their size in pixels.
   * @param {any} env @param {number} halfWidth @param {number} halfHeight @param {number} reach World height of the solid from its centre. @param {number} [labels] Pixels over it.
   */
  function beside(env, halfWidth, halfHeight, reach, labels = 0) {
    const narrow = env.aspect < 1.1;
    const top = 1 - (112 + labels * 2) / env.height;
    const foot = narrow ? -0.27 : 128 / env.height - 1;
    const half = Math.max(fitDistance(halfWidth, halfHeight, env.aspect) * HALF, (reach * 2) / (top - foot));
    return { dist: half / HALF, shift: [narrow ? 0 : 0.3, clamp(narrow ? 0.28 : 0.06, foot + reach / half, top - reach / half)] };
  }

  // ---- open: the period spelled out in particles
  const open = beat((field, { glyph, palette, aspect }) => {
    const f = blank(field.n);
    const points = glyph.length / 2;
    const origin = new Float32Array(field.n * 4);
    const originCol = new Float32Array(field.n * 4);
    const { seed } = field;
    for (let i = 0; i < field.n; i += 1) {
      const j = i * 4;
      const a = seed[j], b = seed[j + 1], c = seed[j + 2], d = seed[j + 3];
      if (a < 0.05 || !points) {
        const theta = b * TAU;
        const r = 1.4 + c * 4;
        put(f, i, Math.cos(theta) * r, (d - 0.5) * 3.4, Math.sin(theta) * r - 1, 0.007, palette.ink, 0.22);
      } else {
        const g = Math.min(points - 1, Math.floor(b * points)) * 2;
        const depth = (c - 0.5) * 0.3;
        put(f, i, glyph[g] + (d - 0.5) * 0.006, glyph[g + 1] + (a - 0.5) * 0.006, depth, 0.0062, mix(palette.ink, palette.accent, clamp(0.5 - depth * 3) * 0.7), 0.2 + 0.32 * clamp(0.5 + depth * 3.4));
      }
      f.delay[i] = c * 0.9;
      const p = onSphere(b, c);
      const radius = 1.1 + d ** 2 * 5;
      origin[j] = p[0] * radius * 1.5;
      origin[j + 1] = p[1] * radius * 0.8;
      origin[j + 2] = p[2] * radius;
      origin[j + 3] = 0.006;
      originCol[j] = f.col[j];
      originCol[j + 1] = f.col[j + 1];
      originCol[j + 2] = f.col[j + 2];
    }
    return { ...f, origin, originCol, anchors: [], aspect };
  }, ({ aspect }) => {
    const dist = fitDistance(aspect < 1.1 ? 1.34 : 1.42, 0.9, aspect);
    return {
      camera: (/** @type {number} */ t) => orbit({ yaw: 0.3 * Math.sin(t * 0.22 - 0.6), pitch: 0.05 + 0.05 * Math.sin(t * 0.17), dist: dist * (1.06 - 0.1 * ease(t / 9)), aperture: 0.016, shift: aspect < 1.1 ? [0, 0.26] : [0, 0.12] })
    };
  });

  // ---- year: an avenue with one tower a day, then the whole city
  const AVENUE_STEP = 0.17;
  /** @param {any} field */
  function towerShape(field) {
    const busiest = Math.max(...field.counts);
    // A hollow shaft: n points around the edge of an m x m plan.
    let m = 4;
    while (busiest / (4 * (m - 1)) > 120) m += 1;
    return { m, ring: 4 * (m - 1), levels: Math.ceil(busiest / (4 * (m - 1))) };
  }
  /** @param {number} slot @param {number} m */
  function edgeSpot(slot, m) {
    const side = Math.floor(slot / (m - 1));
    const step = slot % (m - 1);
    const last = m - 1;
    const [x, z] = side === 0 ? [step, 0] : side === 1 ? [last, step] : side === 2 ? [last - step, last] : [0, last - step];
    return [x / last - 0.5, z / last - 0.5];
  }

  const avenue = beat((field, env) => {
    const f = blank(field.n);
    const { m, ring, levels } = towerShape(field);
    const rise = 2.7 / levels;
    for (let i = 0; i < field.n; i += 1) {
      const cal = field.calendar[field.day[i]];
      const [ex, ez] = edgeSpot(field.rank[i] % ring, m);
      const level = Math.floor(field.rank[i] / ring);
      const y = level * rise;
      const top = level >= Math.floor((field.counts[field.day[i]] - 1) / ring);
      put(f, i, (cal % 2 ? 1 : -1) * 0.42 + ex * 0.2, y, -Math.floor(cal / 2) * AVENUE_STEP + ez * 0.12, 0.0085, top ? env.palette.accent : env.palette.ink, top ? 0.95 : 0.3 + 0.3 * clamp(y / 1.6));
      f.delay[i] = field.seed[i * 4] * 0.35 + 0.35 * clamp((cal - field.firstDay) / 60);
    }
    const from = -Math.floor(field.firstDay / 2) * AVENUE_STEP;
    const to = -Math.floor(field.lastDay / 2) * AVENUE_STEP;
    const seconds = clamp(2.8 + (field.lastDay - field.firstDay) * 0.05, 3, 7.4);
    return { ...f, anchors: [], mirror: 0.32, seconds, from, to };
  }, ({ seconds, from, to }) => {
    /** @param {number} t @param {number} end */
    const progress = (t, end) => { const x = clamp((t - 0.5) / (end - 0.5)); return x * x * (3 - 2 * x) * 0.6 + x * 0.4; };
    return {
      progress,
      camera: (/** @type {number} */ t) => {
        const p = progress(t, seconds);
        const z = lerp(from + 2.2, to + 1.5, p);
        const height = lerp(0.34, 1.0, ease(p));
        return {
          eye: [0.05 * Math.sin(t * 0.8), height, z], look: [0.05 * Math.sin(t * 0.8 + 1), lerp(0.3, 0.92, ease(p)), z - 3],
          roll: 0.03 * Math.sin(t * 0.6), fov: FOV * 1.75, focus: 3.2, aperture: 0.02, shift: [0, 0], fog: 0.16
        };
      }
    };
  });

  const skyline = beat((field, env) => {
    const f = blank(field.n);
    const { m, ring, levels } = towerShape(field);
    const rise = 1.15 / levels;
    // Three weeks or less stand in one row; a longer stretch is a calendar.
    const row = field.lastDay - field.firstDay < 21;
    const deepest = row ? 1 : 7;
    // The city begins in the first active month; empty land before it says nothing.
    const opening = `${env.snap.firstActiveDate.slice(0, 8)}01`;
    const from = row ? field.firstDay : Math.max(0, daysBetween(env.snap.startDate, opening));
    const pad = (row ? 0 : weekdayOf(model.addDays(env.snap.startDate, from))) - from;
    const weeks = Math.ceil(((row ? field.lastDay + 1 : field.span) + pad) / deepest);
    const cell = row ? Math.min(0.42, 3.6 / weeks) : Math.min(0.19, 4.5 / weeks);
    /** @param {number} cal */
    const spot = (cal) => [(Math.floor((cal + pad) / deepest) - (weeks - 1) / 2) * cell, (((cal + pad) % deepest) - (deepest - 1) / 2) * cell * 1.12];
    // Dots packed closer than they are wide would burn out.
    const calm = Math.min(1, Math.sqrt(26 / ring));
    for (let i = 0; i < field.n; i += 1) {
      const d = field.day[i];
      const cal = field.calendar[d];
      const [x, z] = spot(cal);
      const [ex, ez] = edgeSpot(field.rank[i] % ring, m);
      const level = Math.floor(field.rank[i] / ring);
      const top = level >= Math.floor((field.counts[d] - 1) / ring);
      put(f, i, x + ex * cell * 0.62, level * rise, z + ez * cell * 0.62, 0.0074, top ? env.palette.accent : env.palette.ink, (top ? 0.8 : 0.11 + 0.22 * clamp((level * rise) / 0.7)) * calm);
      f.delay[i] = clamp((cal - field.firstDay) / Math.max(1, field.lastDay - field.firstDay)) * 0.7 + field.seed[i * 4] * 0.2;
    }
    const peakDay = env.snap.days.findIndex((/** @type {any} */ d) => d.date === env.snap.peak.date);
    /** @param {number} d */
    const topOf = (d) => [...spot(field.calendar[d]).slice(0, 1), Math.ceil(field.counts[d] / ring) * rise, spot(field.calendar[d])[1]];
    const anchors = [
      { id: 'first', at: topOf(0), side: 'top', after: 1.6 },
      { id: 'peak', at: topOf(peakDay), side: 'top', after: 1.9 }
    ];
    const dearest = env.snap.cost?.dearest.date;
    if (dearest && dearest !== env.snap.peak.date) anchors.push({ id: 'dearest', at: topOf(env.snap.days.findIndex((/** @type {any} */ d) => d.date === dearest)), side: 'top', after: 2.1 });
    /** @type {any[]} */
    const ticks = [];
    const stride = Math.ceil(weeks / 8);
    for (let cal = from; cal < from + weeks * deepest && cal < field.span; cal += 1) {
      const date = model.addDays(env.snap.startDate, cal);
      if (row ? (cal - from) % stride === 0 : date.endsWith('-01')) ticks.push(row ? { day: date, at: [spot(cal)[0], 0, 0.95 * cell], after: 1.2 } : { month: date.slice(0, 7), at: [spot(cal)[0] + cell, 0, 5.4 * cell], after: 1.2 });
    }
    const half = (weeks / 2) * cell + cell * 0.2;
    const deep = (row ? 0.62 : 4) * cell * 1.12;
    /** @type {Array<[number[], number[], number]>} */
    const lines = [[[-half, 0, -deep], [half, 0, -deep], 0.16], [[-half, 0, deep], [half, 0, deep], 0.3]];
    if (!row) for (const tick of ticks) lines.push([[tick.at[0] - cell / 2, 0, -deep], [tick.at[0] - cell / 2, 0, deep + cell * 0.35], 0.14]);
    const dist = fitDistance(half * 1.13 + 0.05, 1.5, env.aspect);
    return {
      ...f, anchors, ticks, lines: hairlines(lines), mirror: 0.16, towers: env.snap.days.map((/** @type {any} */ _d, /** @type {number} */ d) => ({ day: d, at: topOf(d) })),
      dist, narrow: env.aspect < 1.1
    };
  }, ({ dist, narrow }) => ({
    camera: (/** @type {number} */ t) => orbit({ yaw: -0.42 + 0.1 * Math.sin(t * 0.16), pitch: 0.4, dist: dist * (1 - 0.05 * ease(t / 8)), look: [0, 0.2, 0], aperture: 0.01, shift: narrow ? [0, 0.05] : [0.06, 0.1] })
  }));

  // ---- agent: as many lanes as ran at once, streaming past
  const LANE_NEAR = 2.4;
  const LANE_LENGTH = 17;
  const LANE_SPEED = 1.9;
  const agent = beat((field, env) => {
    const f = blank(field.n);
    const known = env.snap.agent?.maxConcurrent > 1 ? Math.min(96, env.snap.agent.maxConcurrent) : 12;
    // A handful of lanes are drawn as bundles, so they still fill the tunnel.
    const strands = Math.max(1, Math.round(15 / known));
    const lanes = known * strands;
    const random = randomFrom(7);
    /** @type {Array<Array<[number, number]>>} */
    const dashes = [];
    for (let lane = 0; lane < lanes; lane += 1) {
      const row = [];
      let z = random() * 1.5;
      while (z < LANE_LENGTH) { const length = 0.5 + random() * random() * 5; row.push(/** @type {[number, number]} */ ([z, Math.min(length, LANE_LENGTH - z)])); z += length + 0.35 + random() * 1.4; }
      dashes.push(row);
    }
    // Each lane carries one tool, as many lanes as its share, scattered around the tunnel.
    const share = new Map();
    for (const slot of field.tool) share.set(slot, (share.get(slot) || 0) + 1 / field.n);
    let before = 0;
    for (const [slot, part] of share) { share.set(slot, { before, part }); before += part; }
    const order = Array.from({ length: lanes }, (_, lane) => lane);
    for (let i = lanes - 1; i > 0; i -= 1) { const j = Math.floor(random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    for (let i = 0; i < field.n; i += 1) {
      const [a, b, c, d] = field.seed.subarray(i * 4, i * 4 + 4);
      const own = share.get(field.tool[i]);
      const turn = clamp(own.before + a * own.part) * lanes;
      const lane = order[Math.min(lanes - 1, Math.floor(turn))];
      const row = dashes[lane];
      const [start, length] = row[Math.min(row.length - 1, Math.floor(b * row.length))];
      const theta = ((Math.floor(lane / strands) + (((lane % strands) + 0.5) / strands) * 0.6) / known) * TAU;
      const along = c ** 0.6;
      const spread = 0.02 * (1.35 - along);
      const radius = 1 + (((lane * 7) % 5) - 2) * 0.13;
      put(f, i, Math.cos(theta) * radius + (d - 0.5) * spread, Math.sin(theta) * radius + ((turn % 1) - 0.5) * spread, LANE_NEAR - LANE_LENGTH + start + length * along, along > 0.96 ? 0.012 : 0.0088, mix(env.palette.accent, env.palette.ink, along * along), along > 0.96 ? 1.3 : 0.14 + 0.62 * along * along);
      f.delay[i] = b * 0.5;
    }
    return { ...f, anchors: [], narrow: env.aspect < 1.1 };
  }, ({ narrow }) => ({
    // It gathers pace while it is watched, and is left at full speed.
    flow: { near: LANE_NEAR, length: LANE_LENGTH, speed: LANE_SPEED, pace: (/** @type {number} */ t) => 0.8 + 0.9 * ease(t / 9) }, tunnel: true,
    camera: (/** @type {number} */ t, /** @type {number} */ rush = 0) => ({
      eye: [0.16 * Math.sin(t * 0.21) * (1 - rush), 0.1 * Math.cos(t * 0.17) * (1 - rush), 1.5], look: [0.12 * (1 - rush), 0.06 * (1 - rush), -6], roll: t * 0.035 + rush * 0.12,
      fov: FOV * (1.9 + 0.75 * rush), focus: 3.4, aperture: 0.007, shift: narrow ? [0, 0.12] : [0.16, 0.08], fog: 0.12 - 0.05 * rush
    })
  }));

  /** A year of daily amounts, smoothed so a band has a readable edge. @param {number} span @param {any} field @param {(d: number) => number} amount @param {number} sigma */
  function smoothed(span, field, amount, sigma) {
    const raw = new Float64Array(span);
    field.calendar.forEach((/** @type {number} */ cal, /** @type {number} */ d) => { raw[cal] += amount(d); });
    const reach = Math.ceil(sigma * 2.6);
    const kernel = Array.from({ length: reach * 2 + 1 }, (_, k) => Math.exp(-(((k - reach) / sigma) ** 2) / 2));
    const sum = kernel.reduce((acc, v) => acc + v, 0);
    const out = new Float64Array(span);
    for (let x = 0; x < span; x += 1) {
      for (let k = -reach; k <= reach; k += 1) out[x] += (raw[clamp(x + k, 0, span - 1)] * kernel[k + reach]) / sum;
    }
    return out;
  }

  // ---- tools: one river, a band per tool
  const tools = beat((field, env) => {
    const f = blank(field.n);
    const { snap, palette } = env;
    const span = field.span;
    const narrow = env.aspect < 1.1;
    const count = field.toolIds.length;
    const bands = field.toolIds.map((/** @type {string} */ id) => smoothed(span, field, (d) => snap.days[d].clients.get(id) || 0, blur(field, 4.5)));
    // The biggest band holds the middle; the rest alternate outwards.
    const order = field.toolIds.map((/** @type {string} */ _id, /** @type {number} */ i) => i).sort((/** @type {number} */ a, /** @type {number} */ b) => (a % 2 ? -a : a) - (b % 2 ? -b : b));
    const total = new Float64Array(span);
    for (const band of bands) band.forEach((/** @type {number} */ v, /** @type {number} */ x) => { total[x] += v; });
    const scale = 1.42 / Math.max(...total);
    const width = narrow ? 2 : 3.3;
    const { place, months } = timeline(field, snap, width);
    const base = bands.map(() => new Float64Array(span));
    for (let x = 0; x < span; x += 1) {
      let y = -(total[x] * scale) / 2;
      for (const slot of order) { base[slot][x] = y; y += bands[slot][x] * scale; }
    }
    for (let i = 0; i < field.n; i += 1) {
      const [a, b, c, d] = field.seed.subarray(i * 4, i * 4 + 4);
      const cal = field.calendar[field.day[i]];
      const at = clamp(cal + (a + b - 1) * Math.max(0.9, blur(field, 1.6)), 0, field.lastDay + 0.5);
      const slot = field.tool[i];
      if (slot === NONE || slot >= count) { put(f, i, place(at), (c - 0.5) * 2, -1.5 - d, 0.006, palette.ink, 0.05); continue; }
      const height = sample(bands[slot], at) * scale;
      const edge = Math.abs(c - 0.5) * 2;
      put(f, i, place(at), sample(base[slot], at) + c * height, (d - 0.5) * (0.08 + sample(total, at) * scale * 0.5) * (1 - edge * edge * 0.7), 0.0064, palette.tools[slot], 0.2 + 0.3 * edge ** 3);
      f.delay[i] = clamp((cal - field.firstDay) / span) * 1.1 + b * 0.25;
    }
    // Names sit where the river leaves the frame, in the order the bands do.
    const end = field.lastDay;
    const anchors = snap.tools.slice(0, narrow ? 4 : 7).filter((/** @type {any} */ tool) => tool.pct >= 0.5).map((/** @type {any} */ _tool, /** @type {number} */ slot) => (
      { id: `tool:${slot}`, at: [width / 2 + 0.03, base[slot][end] + (bands[slot][end] * scale) / 2, 0], side: 'right', after: 1.6 + slot * 0.1 }));
    const floor = -0.92;
    const ticks = months.map(({ month, cal }) => ({ month, at: [place(cal), floor - 0.07, 0], after: 1.2 }));
    /** @type {Array<[number[], number[], number]>} */
    const lines = [[[-width / 2, floor, 0], [width / 2, floor, 0], 0.2]];
    for (const { cal } of months) lines.push([[place(cal), floor, 0], [place(cal), floor + 0.035, 0], 0.4]);
    const { dist, shiftX } = fitLabelled(env, width / 2 + 0.12, width / 2 + 0.12, 1.2, env.gutter);
    return { ...f, anchors, ticks, stream: true, lines: hairlines(lines), dist, shiftX, narrow };
  }, ({ dist, shiftX, narrow }) => ({
    camera: (/** @type {number} */ t) => orbit({ yaw: 0.15 * Math.cos(t * 0.17), pitch: 0.08, dist, aperture: 0.01, shift: [shiftX, narrow ? 0.24 : 0.2] })
  }));

  // ---- models: a ridge per model, in the order they took over
  const models = beat((field, env) => {
    const f = blank(field.n);
    const { snap, palette } = env;
    const span = field.span;
    const narrow = env.aspect < 1.1;
    const rows = field.ridges;
    const ids = field.modelIds.slice(0, rows);
    const curves = ids.map((/** @type {string} */ id) => smoothed(span, field, (d) => snap.days[d].models.get(id) || 0, blur(field, 3.2)));
    // A square root keeps the early, smaller models tall enough to be seen.
    const highest = Math.max(...curves.map((/** @type {Float64Array} */ c) => Math.max(...c)));
    for (const curve of curves) curve.forEach((/** @type {number} */ v, /** @type {number} */ x) => { curve[x] = Math.sqrt(v / highest) * 0.72; });
    const width = narrow ? 2.2 : 3.5;
    const { place, months } = timeline(field, snap, width);
    const gap = Math.min(0.42, 2.5 / Math.max(1, rows));
    const leaderOf = new Map(snap.relay.leaders.map((/** @type {any} */ l) => [l.month, l.id]));
    /** @param {number} row */
    const depth = (row) => (row - (rows - 1) / 2) * gap;
    for (let i = 0; i < field.n; i += 1) {
      const [a, b, c, d] = field.seed.subarray(i * 4, i * 4 + 4);
      const day = field.day[i];
      const cal = field.calendar[day];
      const row = field.model[i];
      const at = clamp(cal + (a + b - 1) * Math.max(0.9, blur(field, 1.5)), 0, field.lastDay + 0.5);
      f.delay[i] = row >= rows ? c * 0.5 : row * 0.13 + clamp((cal - field.firstDay) / span) * 0.6 + b * 0.15;
      if (row === NONE || row >= rows) { put(f, i, place(at), -0.012 * c, (d - 0.5) * gap * (rows + 1.2), 0.005, palette.ink, 0.07); continue; }
      const height = sample(curves[row], at);
      const crest = c > 0.66;
      const leads = leaderOf.get(snap.days[day].date.slice(0, 7)) === field.modelIds[row];
      put(f, i, place(at), height * (crest ? 1 - (1 - c) * 0.02 : Math.sqrt(c / 0.66)), depth(row) + (d - 0.5) * 0.02, crest ? 0.0068 : 0.0056, leads ? palette.accent : palette.ink, crest ? (leads ? 0.85 : 0.4) : (leads ? 0.24 : 0.1));
    }
    const anchors = ids.map((/** @type {string} */ _id, /** @type {number} */ row) => {
      const at = curves[row].indexOf(Math.max(...curves[row]));
      return { id: `model:${row}`, at: [place(at), curves[row][at] + 0.02, depth(row)], side: 'top', after: 1.3 + row * 0.13 };
    });
    const front = depth(rows - 1) + gap * 0.8;
    const ticks = months.map(({ month, cal }) => ({ month, at: [place(cal), 0, front + 0.14], after: 1.2 }));
    /** @type {Array<[number[], number[], number]>} */
    const lines = ids.map((/** @type {string} */ _id, /** @type {number} */ row) => [[-width / 2, 0, depth(row)], [width / 2, 0, depth(row)], 0.12]);
    for (const { cal } of months) lines.push([[place(cal), 0, depth(0)], [place(cal), 0, front], 0.1]);
    const dist = fitDistance(width / 2 + 0.3, 1.31, env.aspect);
    return { ...f, anchors, ticks, stream: true, lines: hairlines(lines), dist, narrow };
  }, ({ dist, narrow }) => ({
    camera: (/** @type {number} */ t) => orbit({ yaw: 0.34 + 0.12 * Math.sin(t * 0.16), pitch: 0.4, dist: dist * 1.12, look: [0, 0.2, 0], aperture: 0.007, shift: narrow ? [0, 0.16] : [0.1, 0.13] })
  }));

  // ---- clock: sessions by the minute they began
  const DIAL = 0.52;
  /** @param {any} snap */
  function clockBins(snap) {
    // Sparse clocks use wider bins, so a beam still means more than one session.
    const merge = snap.clock.count >= 1500 ? 1 : snap.clock.count >= 300 ? 3 : 6;
    const size = CLOCK_BINS / merge;
    return Array.from({ length: size }, (_, b) => snap.clock.bins.slice(b * merge, (b + 1) * merge).reduce((/** @type {number} */ s, /** @type {number} */ v) => s + v, 0));
  }
  const clock = beat((field, env) => {
    const f = blank(field.n);
    const { snap, palette, revealed } = env;
    const bins = clockBins(snap);
    const busiest = Math.max(...bins);
    /** @type {number[]} */
    const edges = [];
    bins.reduce((sum, v) => { edges.push(sum + v); return sum + v; }, 0);
    for (let i = 0; i < field.n; i += 1) {
      const [a, b, c, d] = field.seed.subarray(i * 4, i * 4 + 4);
      if (!revealed) {
        const theta = a * TAU;
        const tube = 0.016 * Math.sqrt(b);
        put(f, i, Math.cos(theta) * (DIAL + Math.cos(c * TAU) * tube), Math.sin(theta) * (DIAL + Math.cos(c * TAU) * tube), Math.sin(c * TAU) * tube, 0.0052, palette.ink, 0.07);
        f.delay[i] = d * 0.5;
        continue;
      }
      // Even spacing over the running count deals every session the same share.
      const target = ((i + a) / field.n) * snap.clock.count;
      let lo = 0;
      let hi = edges.length - 1;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (edges[mid] > target) hi = mid; else lo = mid + 1; }
      const hot = Math.floor((lo / bins.length) * 24) === snap.clock.peakHour;
      const theta = Math.PI / 2 - ((lo + 0.5 + (b - 0.5) * 0.56) / bins.length) * TAU;
      const r = DIAL + 0.03 + c * 0.66 * (bins[lo] / busiest);
      put(f, i, Math.cos(theta) * r, Math.sin(theta) * r, (d - 0.5) * 0.06, 0.0056, hot ? palette.accent : palette.ink, (hot ? 0.34 : 0.15) + 0.12 * c);
      f.delay[i] = (lo / bins.length) * 0.9 + c * 0.25;
    }
    const ticks = [0, 6, 12, 18].map((hour) => {
      const theta = Math.PI / 2 - (hour / 24) * TAU;
      return { hour, at: [Math.cos(theta) * DIAL * 0.84, Math.sin(theta) * DIAL * 0.84, 0], after: 0.5 };
    });
    /** @type {Array<[number[], number[], number]>} */
    const lines = Array.from({ length: 24 }, (_, hour) => {
      const theta = Math.PI / 2 - (hour / 24) * TAU;
      const inner = DIAL * (hour % 6 ? 0.955 : 0.925);
      return [[Math.cos(theta) * inner, Math.sin(theta) * inner, 0], [Math.cos(theta) * DIAL * 0.985, Math.sin(theta) * DIAL * 0.985, 0], hour % 6 ? 0.3 : 0.7];
    });
    const { dist, shift } = beside(env, 1.32, 1.42, DIAL + 0.7);
    return { ...f, anchors: [], ticks, lines: hairlines(lines), dial: DIAL, dist, shift };
  }, ({ dist, shift }) => ({
    camera: (/** @type {number} */ t) => orbit({ yaw: 0.06 * Math.sin(t * 0.3), pitch: 0.03, dist, aperture: 0.006, shift })
  }));

  /** @param {number} a @param {number} b */
  function onSphere(a, b) {
    const y = 1 - 2 * a;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    return [Math.cos(b * TAU) * r, y, Math.sin(b * TAU) * r];
  }
  // One light, up and to the left, gives every sphere the same form.
  /** @param {number[]} p */
  const lit = (p) => clamp(p[0] * -0.48 + p[1] * 0.62 + p[2] * 0.62) ** 1.3;

  /** @param {ReturnType<typeof blank>} f @param {number} i @param {number[]} s @param {any} palette @param {number} glow */
  function star(f, i, s, palette, glow) {
    const p = onSphere(s[0], s[1]);
    const r = 5 + s[2] * 7;
    put(f, i, p[0] * r, p[1] * r, p[2] * r, 0.012, palette.ink, glow * (0.3 + s[3]));
  }

  // ---- peak: the biggest day beside a typical one, everything else as sky
  const peak = beat((field, env) => {
    const f = blank(field.n);
    const { snap, palette } = env;
    const narrow = env.aspect < 1.1;
    const peakDay = snap.days.findIndex((/** @type {any} */ d) => d.date === snap.peak.date);
    const usual = snap.days.reduce((/** @type {number} */ best, /** @type {any} */ d, /** @type {number} */ i) => (
      i !== peakDay && Math.abs(d.tokens - snap.peak.medianTokens) < Math.abs(snap.days[best].tokens - snap.peak.medianTokens) ? i : best), peakDay === 0 ? 1 : 0);
    // Both globes carry their particles at one spacing, so area compares the days.
    const share = Math.sqrt(Math.max(1, field.counts[usual]) / field.counts[peakDay]);
    // Two days of a size both need room above the copy.
    const alike = narrow ? 0 : ease((share - 0.4) / 0.4);
    const big = 0.94 - 0.24 * alike;
    const small = big * share;
    const centre = narrow ? [0.12, 0, 0] : [0.34, 0.27 * alike, 0];
    const other = narrow ? [centre[0] - big - small - 0.3, 0.3, 0.1] : [centre[0] - big - small - 0.4, centre[1] + big - small - 0.12, 0.1];
    const grain = Math.min(0.05, 0.5 * big * Math.sqrt((4 * Math.PI) / field.counts[peakDay]));
    for (let i = 0; i < field.n; i += 1) {
      const s = /** @type {number[]} */ (/** @type {unknown} */ (field.seed.subarray(i * 4, i * 4 + 4)));
      const day = field.day[i];
      if (day !== peakDay && day !== usual) { star(f, i, s, palette, 0.3); f.delay[i] = s[3] * 0.35; continue; }
      const main = day === peakDay;
      const at = main ? centre : other;
      const radius = main ? big : small;
      const p = evenSphere(field.rank[i], field.counts[day]);
      const tone = field.tool[i] === NONE ? palette.ink : palette.tools[field.tool[i]];
      put(f, i, at[0] + p[0] * radius, at[1] + p[1] * radius, at[2] + p[2] * radius, grain, main ? tone : palette.ink, p[2] < -0.05 ? 0.045 : 0.16 + 0.95 * lit(p));
      f.delay[i] = 0.2 + (1 - p[1]) * 0.22 + s[3] * 0.12;
    }
    const anchors = [
      { id: 'peakDay', at: [centre[0], centre[1] + big + 0.03, 0], side: 'top', after: 1.4 },
      { id: 'usualDay', at: [other[0], other[1] + small + 0.03, other[2]], side: 'top', after: 1.7 }
    ];
    const dist = fitDistance(1.85, 1.42, env.aspect);
    return { ...f, anchors, dist, narrow };
  }, ({ dist, narrow }) => ({
    camera: (/** @type {number} */ t) => orbit({ yaw: 0.16 * Math.sin(t * 0.18), pitch: 0.05, dist, aperture: 0.004, shift: narrow ? [0.06, 0.3] : [0.24, 0.03] })
  }));

  /**
   * Spheres by volume, pulled together until they nearly touch.
   * @param {number[]} radii
   */
  function pack(radii) {
    const spots = radii.map((r, i) => {
      if (!i) return [0, 0, 0];
      const theta = 0.7 + i * 2.399963;
      return [Math.cos(theta) * (radii[0] + r + 0.5), Math.sin(theta) * 0.72 * (radii[0] + r + 0.5), Math.sin(theta * 2) * 0.25];
    });
    for (let step = 0; step < 160; step += 1) {
      for (let i = 1; i < spots.length; i += 1) {
        for (let k = 0; k < 3; k += 1) spots[i][k] *= 0.985;
        for (let j = 0; j < spots.length; j += 1) {
          if (i === j) continue;
          const away = [spots[i][0] - spots[j][0], spots[i][1] - spots[j][1], spots[i][2] - spots[j][2]];
          const length = Math.hypot(away[0], away[1], away[2]) || 1e-6;
          const short = radii[i] + radii[j] + 0.2 - length;
          if (short > 0) for (let k = 0; k < 3; k += 1) spots[i][k] += (away[k] / length) * short;
        }
      }
    }
    return spots;
  }

  // ---- projects: one planet each
  const projects = beat((field, env) => {
    const f = blank(field.n);
    const { palette } = env;
    const { top, totalTokens } = env.snap.projects;
    const lead = 0.86;
    const radii = top.map((/** @type {any} */ p) => Math.max(0.045, lead * Math.cbrt(p.tokens / top[0].tokens)));
    const spots = pack(radii);
    const edges = top.reduce((/** @type {number[]} */ acc, /** @type {any} */ p) => [...acc, (acc.at(-1) || 0) + p.tokens / totalTokens], []);
    const reach = Math.max(...spots.map((s, i) => Math.hypot(s[0], s[1]) + radii[i]));
    // However much is left over, the belt stays a belt and never a glare.
    const rest = clamp(1 - edges.at(-1), 0.01);
    const belt = 0.2 + 0.5 * rest;
    const haze = 0.4 * Math.min(1, Math.sqrt(0.06 / rest));
    const body = clamp(Math.sqrt(26_000 / Math.max(1, field.n * edges[0])), 1, 2.4);
    for (let i = 0; i < field.n; i += 1) {
      const s = /** @type {number[]} */ (/** @type {unknown} */ (field.seed.subarray(i * 4, i * 4 + 4)));
      const share = ((i * 0.6180339887) % 1);
      let k = 0;
      while (k < edges.length && share >= edges[k]) k += 1;
      f.delay[i] = Math.min(k, top.length) * 0.08 + s[3] * 0.4;
      if (k >= top.length) {
        // Everything else circles outside as one thin belt.
        const theta = s[0] * TAU;
        const r = reach + 0.24 + s[1] * belt;
        put(f, i, Math.cos(theta) * r, Math.sin(theta) * r * 0.2, Math.sin(theta) * r * 0.95, 0.0085, palette.ink, haze);
        continue;
      }
      const p = onSphere(s[0], s[1]);
      // Latitude rings: fixed bands read as a surface, not as fog.
      const band = Math.sin(p[1] * 26) > 0.1 ? 1 : 0.55;
      const r = radii[k] * (0.985 + 0.03 * s[2]);
      put(f, i, spots[k][0] + p[0] * r, spots[k][1] + p[1] * r, spots[k][2] + p[2] * r, k ? 0.0095 : 0.0066, k ? palette.accent : palette.ink, (0.03 + 0.62 * lit(p)) * (k ? 1.6 : band * body));
    }
    const anchors = top.map((/** @type {any} */ _p, /** @type {number} */ k) => ({
      id: `project:${k}`, at: [spots[k][0], spots[k][1] + (radii[k] + 0.02) * (k && spots[k][1] < 0 ? -1 : 1), spots[k][2]], side: k && spots[k][1] < 0 ? 'bottom' : 'top', after: 1.3 + k * 0.14
    }));
    const tall = Math.max(...spots.map((s, i) => Math.abs(s[1]) + radii[i]));
    const { dist, shift } = beside(env, (reach + 0.26 + belt) * (env.aspect < 1.1 ? 1.1 : 1.52), reach + 0.4, tall, 44);
    return { ...f, anchors, dist, shift };
  }, ({ dist, shift }) => ({
    camera: (/** @type {number} */ t) => orbit({ yaw: 0.16 * Math.sin(t * 0.2), pitch: 0.12, dist, aperture: 0.014, shift })
  }));

  /** Smooth noise, 0 to 1. @param {number} x @param {number} y */
  function cloud(x, y) {
    /** @param {number} i @param {number} j */
    const at = (i, j) => { const n = Math.sin(i * 127.1 + j * 311.7) * 43758.5453; return n - Math.floor(n); };
    const i = Math.floor(x);
    const j = Math.floor(y);
    const u = (x - i) ** 2 * (3 - 2 * (x - i));
    const v = (y - j) ** 2 * (3 - 2 * (y - j));
    return lerp(lerp(at(i, j), at(i + 1, j), u), lerp(at(i, j + 1), at(i + 1, j + 1), u), v);
  }

  // ---- output: the whole year as one sky, then only the stars the AI wrote
  const output = beat((field, env) => {
    const f = blank(field.n);
    const { palette, revealed } = env;
    const narrow = env.aspect < 1.1;
    const dist = 5;
    // Stars are placed by where they are seen, so the sky fills any window. No
    // star's place depends on its kind: the lit ones are a fair sample of it.
    const random = randomFrom(20261);
    const near = 2.4 ** 3;
    const far = 8 ** 3;
    const tilt = narrow ? -0.9 : -0.5;
    const middle = narrow ? [0, 0.3] : [0.16 * env.aspect, 0.1];
    const long = 1.3 * Math.max(1, env.aspect);
    /** @type {Record<string, { kind: number, want: number[], i: number, off: number }>} */
    const named = {
      cacheRead: { kind: KIND.read, want: narrow ? [-0.3, 0.66] : [0.1, 0.62], i: -1, off: Infinity },
      cacheWrite: { kind: KIND.write, want: narrow ? [0.4, 0.44] : [0.64, 0.5], i: -1, off: Infinity },
      fresh: { kind: KIND.fresh, want: narrow ? [-0.45, 0.14] : [0.72, -0.34], i: -1, off: Infinity },
      written: { kind: KIND.output, want: narrow ? [0.2, 0] : [0.3, 0], i: -1, off: Infinity }
    };
    for (let i = 0; i < field.n; i += 1) {
      const depth = Math.cbrt(near + random() * (far - near));
      const seat = random();
      const bright = random() ** 9;
      const [spark, turn] = [random(), random()];
      let x = random() * 2 - 1;
      let y = random() * 2 - 1;
      let z = depth;
      if (seat < 0.1) {
        // Some all around, for whoever turns the sky.
        const p = onSphere((x + 1) / 2, (y + 1) / 2);
        x = p[0] * far ** (1 / 3); y = p[1] * far ** (1 / 3); z = dist - p[2] * far ** (1 / 3);
      } else {
        if (seat < 0.62) {
          // A band across it, gathered into clouds with darker lanes between.
          let along = 0;
          let spread = 0;
          for (let tries = 0; tries < 5; tries += 1) {
            along = (random() * 2 - 1) * long;
            spread = (random() + random() + random() - 1.5) * 0.62;
            if (cloud(along * 2.1, spread * 3.4) * 0.65 + cloud(along * 5.3 + 9, spread * 8.7) * 0.35 > 0.3 + 0.4 * random()) break;
          }
          const across = spread + 0.09 * Math.sin(along * 1.7);
          x = (middle[0] + along * Math.cos(tilt) - across * Math.sin(tilt)) / env.aspect;
          y = middle[1] + along * Math.sin(tilt) + across * Math.cos(tilt);
        } else { x *= 1.2; y *= 1.2; }
        if (depth > 3.2 && depth < 6.5) {
          for (const star of Object.values(named)) {
            const off = Math.hypot((x - star.want[0]) * env.aspect, y - star.want[1]);
            if (star.kind === field.kind[i] && off < star.off) { star.off = off; star.i = i; }
          }
        }
        x *= depth * HALF * env.aspect;
        y *= depth * HALF;
      }
      const written = revealed && field.kind[i] === KIND.output;
      // The lit ones are seen at one size, near or far, so each of them counts.
      put(f, i, x, y, dist - z, written ? z * (0.0031 + 0.0013 * turn) : 0.0042 + 0.0062 * bright, written ? palette.accent : palette.ink,
        written ? 1.1 + 1.3 * spark : revealed ? 0.075 + 0.25 * bright : 0.13 + 1.7 * bright);
      f.delay[i] = written ? 0.25 + turn * 1.5 : revealed ? 0 : turn * 0.35;
    }
    /** @type {any[]} */
    const anchors = [];
    if (revealed) {
      for (const [id, star] of Object.entries(named)) {
        if (star.i < 0) continue;
        const j = star.i * 4;
        f.pos[j + 3] = (dist - f.pos[j + 2]) * (star.kind === KIND.output ? 0.0058 : 0.0034);
        f.col[j + 3] = star.kind === KIND.output ? 3 : 1.6;
        f.delay[star.i] = 0.25;
        anchors.push({ id, at: [...f.pos.subarray(j, j + 3)], side: 'top', after: id === 'written' ? 1.2 : 1.9 });
      }
    }
    return { ...f, anchors, dist };
  }, ({ dist }) => ({
    camera: (/** @type {number} */ t) => orbit({ yaw: 0.035 * Math.sin(t * 0.16), pitch: 0.012 * Math.sin(t * 0.21), dist: dist - 0.03 * t, focus: dist, aperture: 0.0035 })
  }));

  // ---- value: what was paid at the foot of what it bought
  const value = beat((field, env) => {
    const f = blank(field.n);
    const { palette } = env;
    const { multiple } = env.snap.value;
    // Every plate is one payment's worth. Past what one stack can hold they stand in several.
    const plates = Math.min(Math.max(1, Math.ceil(multiple)), Math.floor(field.n / 13) - 1);
    const full = plates > 60 ? (plates + 1) / 44 : 1;
    const columns = Math.ceil(Math.sqrt(full));
    const rows = Math.ceil(full / columns);
    const stacks = columns * rows;
    const cell = (stacks > 1 ? 1.75 : 1.15) / columns;
    const wide = stacks > 1 ? cell * 0.7 : cell;
    const depth = wide * 0.74;
    const levels = Math.ceil((plates + 1) / stacks);
    const step = Math.min(0.062, (stacks > 1 ? 1.5 : 2.1) / levels);
    const height = step * levels;
    const perPlate = field.n / (1 + Math.min(multiple, plates));
    const across = Math.max(3, Math.round(Math.sqrt(perPlate * 1.35)));
    const deep = Math.max(3, Math.round(perPlate / across));
    // A plate shines as brightly with forty thousand dots as with four.
    const calm = Math.min(1, (wide / across / 0.015) ** 1.7);
    /** Stacks fill from the front right, where the paid plate lies. @param {number} stack */
    const foot = (stack) => [((columns - 1) / 2 - (stack % columns)) * cell, ((rows - 1) / 2 - Math.floor(stack / columns)) * cell * 0.86];
    for (let i = 0; i < field.n; i += 1) {
      const plate = Math.min(plates, Math.floor(i / perPlate));
      const k = Math.floor(i - plate * perPlate);
      const u = (k % across) / (across - 1) - 0.5;
      const v = (Math.floor(k / across) % deep) / (deep - 1) - 0.5;
      const [x, z] = foot(plate % stacks);
      const level = Math.floor(plate / stacks);
      const rim = Math.max(Math.abs(u), Math.abs(v)) > 0.465;
      const y = level * step + (plate ? step * 0.9 : 0) - height / 2;
      put(f, i, x + u * wide, y, z + v * depth, plate ? 0.006 : 0.009, plate ? palette.ink : palette.accent, (plate ? (rim ? 0.62 : 0.14) : 1.2) * calm);
      f.delay[i] = Math.min(1.5, plate * 0.05 * Math.min(1, 30 / plates)) + field.seed[i * 4] * 0.12;
    }
    const [right, front] = foot(0);
    const corner = [right + wide / 2, front + depth / 2];
    const anchors = [
      { id: 'paid', at: [corner[0] + 0.02, -height / 2, corner[1]], side: 'right', after: 0.9 },
      { id: 'bought', at: [corner[0] + 0.02, height / 2, corner[1]], side: 'right', after: 2.1 }
    ];
    const reach = Math.hypot(corner[0], corner[1]) + 0.1;
    const { dist, shift } = beside(env, Math.max(1.45, reach * 1.35), height / 2 + 0.5, height / 2 + 0.3);
    // The figures stand at the right edge, so the plates make room for them.
    shift[0] = Math.min(shift[0], 1 - (env.gutter * 2) / env.width - reach / (dist * HALF * env.aspect));
    return { ...f, anchors, dist, shift, stacks };
  }, ({ dist, shift, stacks }) => ({
    camera: (/** @type {number} */ t) => orbit({ yaw: -0.62 + t * 0.05, pitch: lerp(0.02, stacks > 1 ? 0.42 : 0.3, ease(t / 4)), dist, aperture: 0.012, shift })
  }));

  // ---- finale: an eclipse whose corona is the year, one ray for every active
  // day. First its limb, then the year around it, and only then the words.
  const DISC = 0.6;
  // Degrees between the rays of a fan.
  const FAN_RAY = 1.7;
  /** @param {any} field @param {any} env */
  function corona(field, env) {
    const f = blank(field.n);
    const { palette } = env;
    const busiest = Math.max(...field.counts);
    // Each day shines from its own place in the year. Where that would be a
    // sliver, or a handful of threads, the light opens into a fan of finer rays
    // and creeps along the limb, dying away.
    const few = field.counts.length;
    const arc = ((field.lastDay - field.firstDay + 1) / field.span) * 360;
    const fan = Math.max(0, 56 * Math.exp(-arc / 22) - 1, 58 / few ** 0.8 - 1.8);
    const soft = fan / (fan + 1);
    const calm = clamp(Math.min(few * (1 + fan), (arc + 2 * fan) * 0.6) / 108, 0.12, 1) ** 0.5;
    /** @param {number} v */
    const noise = (v) => { const n = Math.sin(v * 127.1) * 43758.5453; return n - Math.floor(n); };
    for (let i = 0; i < field.n; i += 1) {
      const [a, b, c, d] = field.seed.subarray(i * 4, i * 4 + 4);
      const day = field.day[i];
      const aside = a + b - 1;
      const at = (field.calendar[day] + 0.5) / field.span;
      const base = 0.1 + 0.86 * (field.counts[day] / busiest) ** 0.75;
      let turn = at + (aside * 0.9) / field.span;
      let out = c ** 1.7;
      let r = DISC + 0.006 + base * out;
      let glow = (0.34 - 0.2 * out) * calm;
      if (d < 0.14 * soft) {
        const far = c ** 1.8;
        turn = at + Math.sign(aside) * 0.5 * far;
        out = 0;
        r = DISC + 0.004 + 0.014 * Math.abs(aside);
        glow = 0.42 * calm * (1 - far) ** 1.6;
      } else if (fan) {
        // Every day shares one set of rays, so neighbours lengthen them together.
        const ray = Math.round((at * 360 + aside * fan) / FAN_RAY);
        const length = base * (1 - soft * Math.abs(aside) ** 0.8) * (1 - soft * 0.6 * noise(ray));
        turn = ((ray + (noise(i) + noise(i + 0.37) - 1) * 0.55 * (1 - 0.4 * out)) * FAN_RAY) / 360;
        r = DISC + 0.006 + length * out;
      }
      const theta = Math.PI / 2 - turn * TAU;
      const tone = field.tool[i] === NONE ? palette.ink : palette.tools[field.tool[i]];
      put(f, i, Math.cos(theta) * r, Math.sin(theta) * r, (d - 0.5) * 0.1 * out, 0.0062, mix(palette.ink, tone, 0.25 + 0.6 * clamp(out * 1.6)), glow);
      f.delay[i] = ((field.calendar[day] - field.firstDay) / field.span) * 0.9 + c * 0.35;
    }
    /** @type {Array<[number[], number[], number]>} */
    const lines = [];
    for (let cal = 0; cal < field.span; cal += 1) {
      // A notch where each month begins.
      if (!model.addDays(env.snap.startDate, cal).endsWith('-01')) continue;
      const theta = Math.PI / 2 - (cal / field.span) * TAU;
      lines.push([[Math.cos(theta) * DISC * 0.93, Math.sin(theta) * DISC * 0.93, 0], [Math.cos(theta) * DISC * 0.97, Math.sin(theta) * DISC * 0.97, 0], 0.5]);
    }
    return { ...f, anchors: [], lines: hairlines(lines), cast: 'eclipse' };
  }
  /** Alone in the middle of the stage. @param {number} aspect @param {number} dist @param {number} t */
  const centred = (aspect, dist, t) => orbit({ yaw: 0.05 * Math.sin(t * 0.3), pitch: 0.03, dist: dist * fitDistance(1.6, 1.62, aspect), aperture: 0.008, shift: [0, aspect < 1.1 ? 0.04 : -0.01] });

  // Every ray waits at its own place on the limb.
  const limb = beat((field, env) => {
    const shape = corona(field, env);
    const crowd = clamp(20_000 / field.n, 0.2, 1);
    for (let i = 0; i < field.n; i += 1) {
      const j = i * 4;
      const [a, b, c, d] = field.seed.subarray(j, j + 4);
      const k = (DISC + 0.004 + 0.016 * a * b) / Math.hypot(shape.pos[j], shape.pos[j + 1]);
      shape.pos[j] *= k;
      shape.pos[j + 1] *= k;
      shape.pos[j + 2] = 0;
      shape.col[j + 3] = 0.12 * crowd * (0.5 + c);
      shape.delay[i] = d * 0.25;
    }
    return { ...shape, seconds: 1.9, aspect: env.aspect };
  }, ({ aspect }) => ({
    camera: (/** @type {number} */ t) => centred(aspect, 1.1, t)
  }));

  // The year goes once around the disc, and the figure in it fills.
  const eclipse = beat((field, env) => {
    const shape = corona(field, env);
    const whole = Math.max(1, field.lastDay - field.firstDay);
    for (let i = 0; i < field.n; i += 1) shape.delay[i] = ((field.calendar[field.day[i]] - field.firstDay) / whole) * 1.7 + field.seed[i * 4 + 2] * 0.1;
    const lit = 2.6;
    return { ...shape, seconds: lit + 2.4, lit, aspect: env.aspect };
  }, ({ lit, aspect }) => ({
    tally: (/** @type {number} */ t) => clamp((t - 0.6) / (lit - 0.6)),
    // All of it shines out once the last day is in.
    flare: (/** @type {number} */ t) => (t < lit ? ease((t - lit + 0.4) / 0.4) : Math.exp((lit - t) * 1.9)),
    camera: (/** @type {number} */ t) => centred(aspect, 1.1 - 0.1 * ease(t / 3.4), t)
  }));

  const finale = beat((field, env) => {
    const portrait = env.aspect < 1.1;
    const dist = env.still ? fitDistance(1.6, 1.6, 1) : fitDistance(portrait ? 1.8 : 1.6, 1.7, env.aspect);
    return { ...corona(field, env), disc: DISC, dist, portrait, still: env.still };
  }, ({ dist, portrait, still }) => ({
    camera: (/** @type {number} */ t) => orbit({ yaw: 0.05 * Math.sin(t * 0.3), pitch: 0.03 * Math.cos(t * 0.24), dist, aperture: 0.008, shift: still ? [0, 0] : portrait ? [0, 0.27] : [-0.25, -0.02] })
  }));

  // Beats play in order inside one chapter. A chapter with a reveal waits on
  // its first beat for the reader (the clock) or for the clock (the output).
  const BEATS = {
    open: [open], year: [avenue, skyline], agent: [agent], tools: [tools], models: [models], clock: [clock],
    peak: [peak], projects: [projects], output: [output], value: [value], finale: [limb, eclipse, finale]
  };

  /** The beats a chapter has with this much to show. @param {string} id @param {any} snap */
  function beatsOf(id, snap) {
    const all = /** @type {any} */ (BEATS)[id];
    if (id === 'year' && snap.activeDays < 4) return all.slice(-1);
    return all;
  }

  return { FOV, KIND, evenSphere, NONE, DIAL, DISC, BEATS, beatsOf, clamp, lerp, ease, particleUnit, dealParticles };
});
