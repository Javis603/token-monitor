// @ts-check
'use strict';

// The picture people keep: the finale's eclipse with a few figures, composed
// for three formats. It never carries project names, session titles or what was
// paid; the usage's cost is there unless its owner takes it off.
(function exposeRecapCard(root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  /** @type {any} */
  const win = root;
  const api = factory(isNode ? require('./formations') : win?.TokenMonitorRecapFormations);
  if (isNode) module.exports = api;
  if (win) win.TokenMonitorRecapCard = api;
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : null, /** @param {any} formations */ function createRecapCardApi(formations) {
  const SIZES = { '4:5': { w: 1600, h: 2000 }, '1:1': { w: 1800, h: 1800 }, '16:9': { w: 2400, h: 1350 } };
  const BRAND = 'Token Monitor';
  const MARK = 'Σ';
  // Its height, in capitals of the name.
  const MARK_RISE = 1.2;
  const FINISH = {
    dark: { ground: '#0e1013', ink: [0.93, 0.95, 0.98], accent: [0.45, 0.74, 0.96], quiet: 0.62, line: 0.16 },
    light: { ground: '#f7f7f5', ink: [0.12, 0.12, 0.11], accent: [0.12, 0.46, 0.78], quiet: 0.66, line: 0.16 }
  };

  /** Every box on the card, in export pixels. @param {string} ratio */
  function cardLayout(ratio) {
    const { w, h } = /** @type {any} */ (SIZES)[ratio] || SIZES['4:5'];
    const wide = w > h;
    const pad = Math.round(Math.min(w, h) * 0.07);
    if (wide) {
      const side = h;
      const column = { x: pad, w: w - side - pad * 1.2 };
      return { w, h, pad, art: { x: w - side - pad * 0.35, y: 0, size: side }, head: { x: pad, y: pad }, column, stats: { x: pad, y: h - pad, w: column.w, columns: 2 }, wide };
    }
    const size = ratio === '1:1' ? h * 0.8 : w * 1.02;
    const top = ratio === '1:1' ? h * 0.03 : h * 0.085;
    return { w, h, pad, art: { x: (w - size) / 2, y: top, size }, head: { x: pad, y: pad }, column: { x: pad, w: w - pad * 2 }, stats: { x: pad, y: h - pad, w: w - pad * 2, columns: 4 }, wide };
  }

  /**
   * The art as large as its own rays allow: a year that peaks at the turn may
   * fill the card, one whose longest rays point down ends above the foot.
   * @param {{ x: number, y: number, size: number }} art @param {ArrayLike<number>} pos @param {number} top @param {number} bottom
   */
  function placeArt(art, pos, top, bottom) {
    let up = 0;
    let down = 0;
    for (let i = 1; i < pos.length; i += 4) { up = Math.max(up, pos[i]); down = Math.max(down, -pos[i]); }
    // The still shows 1.6 either side of the centre.
    const size = Math.min(art.size, ((bottom - top) / (up + down)) * 3.2);
    const unit = size / 3.2;
    const middle = Math.max(top + up * unit, Math.min(bottom - down * unit, art.y + art.size / 2));
    return { x: art.x + (art.size - size) / 2, y: middle - size / 2, size };
  }

  /** @param {any} ctx @param {string} text @param {number} width */
  function fitText(ctx, text, width) {
    if (ctx.measureText(text).width <= width) return text;
    let cut = [...text];
    while (cut.length > 1 && ctx.measureText(`${cut.join('')}…`).width > width) cut = cut.slice(0, -1);
    return `${cut.join('').trimEnd()}…`;
  }

  /**
   * Columns as wide as what they hold, sharing what is left. In a crowded row the widest give way.
   * @param {number[]} natural @param {number} total @returns {Array<{ x: number, w: number }>}
   */
  function shareColumns(natural, total) {
    let left = total;
    let most = Infinity;
    [...natural].sort((a, b) => a - b).forEach((n, i) => {
      const even = left / (natural.length - i);
      if (n > even) most = Math.min(most, even);
      left -= Math.min(n, most);
    });
    let x = 0;
    return natural.map((n) => { const w = Math.min(n, most) + Math.max(0, left) / natural.length; x += w; return { x: x - w, w }; });
  }

  /**
   * The product's mark beside its name. As tall as the capitals it would read as
   * one more letter, so it stands a little taller and reaches past them equally
   * above and below. The two come from different typefaces: only the mark's own
   * ink says how large it is.
   * @param {CanvasRenderingContext2D} ctx @param {{ font: string, size: number, color: string, x: number, y: number, toLeft: boolean }} o
   */
  function drawBrand(ctx, { font, size, color, x, y, toLeft }) {
    const text = `500 ${size}px ${font}`;
    const mark = (/** @type {number} */ px) => `700 ${px}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    const gap = size * 0.4;
    ctx.textAlign = 'left';
    ctx.fillStyle = color;
    ctx.font = text;
    const capital = ctx.measureText('T').actualBoundingBoxAscent;
    const name = ctx.measureText(BRAND).width;
    ctx.font = mark(size);
    const drawn = ctx.measureText(MARK);
    const tall = capital * MARK_RISE;
    ctx.font = mark((size * tall) / (drawn.actualBoundingBoxAscent + drawn.actualBoundingBoxDescent));
    const ink = ctx.measureText(MARK);
    const width = ink.actualBoundingBoxLeft + ink.actualBoundingBoxRight;
    const start = toLeft ? x - name - gap - width : x;
    ctx.fillText(MARK, start + ink.actualBoundingBoxLeft, y + (tall - capital) / 2 - ink.actualBoundingBoxDescent);
    ctx.font = text;
    ctx.fillText(BRAND, start + width + gap, y);
  }

  /** @param {any} o */
  function artOptions(o) {
    const finish = o.light ? FINISH.light : FINISH.dark;
    const palette = { ink: finish.ink, accent: finish.accent, tools: o.tools.map((/** @type {number[]} */ c) => o.legible(c, o.light, finish.ink)) };
    return { ratio: o.ratio, scale: o.scale, light: o.light, palette, count: o.told.stats.length };
  }

  /** @param {any} o */
  function cardMetrics(o) {
    const layout = cardLayout(o.ratio);
    const { stats } = layout;
    const body = Math.min(layout.w, layout.h) * 0.0235;
    const value = body * 1.75;
    const lines = Math.ceil(o.count / stats.columns);
    const rowH = body * 5;
    const top = stats.y - lines * rowH + body * 0.8;

    return { layout, body, value, top, rowH };
  }

  /** @param {any} field @param {any} snap @param {any} options */
  function prepareArt(field, snap, options) {
    const { layout, top, body } = cardMetrics(options);
    const { palette, light, scale } = options;
    const shape = formations.BEATS.finale.at(-1)(field, { snap, palette, aspect: 1, still: true });
    const art = layout.wide ? layout.art : placeArt(layout.art, shape.pos, layout.h * 0.04, top - body);
    const pixels = Math.round(art.size * scale);
    return { art, shape, frame: { width: pixels, height: pixels, light, ink: palette.ink } };
  }

  /** @param {any} o @returns {HTMLCanvasElement} */
  function renderCard(o) {
    const options = artOptions(o);
    const { layout, body, value, top, rowH } = cardMetrics(options);
    const { stats, pad } = layout;
    const finish = o.light ? FINISH.light : FINISH.dark;
    const k = o.scale;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(layout.w * k);
    canvas.height = Math.round(layout.h * k);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('recap-card-context');
    ctx.scale(k, k);
    ctx.fillStyle = finish.ground;
    ctx.fillRect(0, 0, layout.w, layout.h);
    /** @param {number} a */
    const ink = (a) => `rgba(${finish.ink.map((v) => Math.round(v * 255)).join(',')},${a})`;

    const { art, shape, frame } = o.preview || prepareArt(o.field, o.snap, options);
    const picture = o.preview ? o.preview.picture : o.stage.still(shape, frame);
    if (picture) ctx.drawImage(picture, art.x, art.y, art.size, art.size);

    // One figure holds the disc. Its cost, when shown, balances the unit across it.
    const cx = art.x + art.size / 2;
    const cy = art.y + art.size / 2;
    const reach = art.size * 0.17;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    /** @param {string} text @param {number} weight @param {number} most The largest it may be, as a share of the art. */
    const fitDisc = (text, weight, most) => {
      ctx.font = `${weight} ${most * art.size}px ${o.font}`;
      const size = most * art.size * Math.min(1, (reach * 2) / ctx.measureText(text).width);
      ctx.font = `${weight} ${size}px ${o.font}`;
      return size;
    };
    ctx.fillStyle = ink(1);
    const size = fitDisc(o.total, 600, 0.115);
    // Digits stand about 0.72 of their size, so this is half of one.
    const half = size * 0.36;
    const baseline = cy + (o.cost ? half : half - art.size * 0.013);
    ctx.letterSpacing = `${-size * 0.035}px`;
    ctx.fillText(o.total, cx, baseline);
    ctx.letterSpacing = '0px';
    ctx.fillStyle = ink(finish.quiet);
    fitDisc(o.unit, 500, 0.026);
    ctx.fillText(o.unit, cx, o.cost ? cy - half - art.size * 0.026 : baseline + art.size * 0.046);
    if (o.cost) {
      ctx.fillStyle = ink(0.84);
      fitDisc(o.cost, 500, 0.034);
      ctx.fillText(o.cost, cx, baseline + art.size * 0.056);
    }

    // Year and product, on one line.
    const headSize = Math.min(layout.w, layout.h) * 0.032;
    ctx.textAlign = 'left';
    ctx.fillStyle = ink(1);
    ctx.font = `600 ${headSize}px ${o.font}`;
    ctx.fillText(o.told.cardTitle, pad, pad + headSize * 0.8);
    drawBrand(ctx, { font: o.font, size: headSize * 0.8, color: ink(finish.quiet), x: layout.wide ? pad : layout.w - pad, y: pad + headSize * (layout.wide ? 2.1 : 0.8), toLeft: !layout.wide });

    // Figures along the foot.
    ctx.textAlign = 'left';
    /** @param {string} font @param {string} text */
    const widthOf = (font, text) => { ctx.font = font; return ctx.measureText(text).width; };
    const natural = Array(stats.columns).fill(0);
    if (!layout.wide) o.told.stats.forEach((/** @type {any} */ stat, /** @type {number} */ i) => {
      const own = Math.max(widthOf(`500 ${body}px ${o.font}`, stat.name), Math.min(stats.w * 0.36, widthOf(`600 ${value}px ${o.font}`, stat.value))) + body;
      natural[i % stats.columns] = Math.max(natural[i % stats.columns], own);
    });
    const columns = shareColumns(natural, stats.w);
    ctx.lineWidth = 2;
    o.told.stats.forEach((/** @type {any} */ stat, /** @type {number} */ i) => {
      const { x: at, w: colW } = columns[i % stats.columns];
      const x = stats.x + at;
      const y = top + Math.floor(i / stats.columns) * rowH;
      ctx.strokeStyle = ink(finish.line);
      if (i % stats.columns === 0) { ctx.beginPath(); ctx.moveTo(stats.x, y); ctx.lineTo(stats.x + stats.w, y); ctx.stroke(); }
      ctx.fillStyle = ink(finish.quiet);
      ctx.font = `500 ${body}px ${o.font}`;
      ctx.fillText(fitText(ctx, stat.name, colW - body), x, y + body * 1.9);
      ctx.fillStyle = ink(1);
      ctx.font = `600 ${value}px ${o.font}`;
      const wide = ctx.measureText(stat.value).width;
      if (wide > colW - body) ctx.font = `600 ${Math.max(body * 0.95, value * 0.98 * ((colW - body) / wide))}px ${o.font}`;
      ctx.fillText(fitText(ctx, stat.value, colW - body), x, y + body * 3.9);
    });
    return canvas;
  }

  return { SIZES, cardLayout, placeArt, shareColumns, drawBrand, artOptions, prepareArt, renderCard };
});
