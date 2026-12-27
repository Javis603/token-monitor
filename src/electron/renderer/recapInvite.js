// @ts-check
'use strict';

// The recap and leaderboard share one invitation. It opens over whichever
// view the widget is on; "Later" leaves a card at the top of Home. The main
// process decides when either is due.
(function exposeRecapInvite(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  /** @type {any} */
  const win = root;
  if (win) win.TokenMonitorRecapInvite = api;
})(typeof window !== 'undefined' ? window : null, function createRecapInviteApi() {
  const GATHER_MS = 1800;
  // Lets the widget's own numbers arrive before anything covers them.
  const SETTLE_MS = 600;
  // Main may still be reading history, and the season can begin overnight.
  const ASK_AGAIN_MS = 10 * 60_000;
  const TINTED = 0.2;

  /** @param {number} value */
  const clamp = (value) => Math.min(1, Math.max(0, value));
  /** @param {number} value */
  const smooth = (value) => value * value * (3 - 2 * value);

  /** @param {string} hex */
  function luma(hex) {
    const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  /**
   * The colours that show on a page with this ink: a white tool colour would
   * leave holes in the digits on a light page, a black one on a dark page.
   * @param {string[]} colors hex @param {string} ink hex
   */
  function visibleTints(colors, ink) {
    const light = luma(ink) < 0.5;
    return colors.filter((color) => /^#[\da-f]{6}$/i.test(color) && (light ? luma(color) < 0.8 : luma(color) > 0.2));
  }

  /**
   * Deals particles into the shape of `text` and returns a painter for any
   * moment between scattered (0) and gathered (1).
   * @param {HTMLCanvasElement} canvas @param {string} text @param {string[]} colors
   * @returns {((at: number) => void) | null}
   */
  function gather(canvas, text, colors) {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx || !width || !height) return null;
    const { color, fontFamily } = getComputedStyle(canvas);
    // Read back from the context, an opaque colour is always hex.
    ctx.fillStyle = color;
    const ink = String(ctx.fillStyle);
    const tints = visibleTints(colors, ink);
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);

    const sampler = document.createElement('canvas');
    const scale = 4;
    sampler.width = width * scale;
    sampler.height = height * scale;
    const pen = /** @type {CanvasRenderingContext2D} */ (sampler.getContext('2d', { willReadFrequently: true }));
    const capHeight = Math.min(68, height * 0.48);
    // Smaller digits need finer, denser particles that stray less.
    const scatter = capHeight / 68;
    const grain = 0.6 + 0.4 * scatter;
    const pitch = 1.6 * grain;
    pen.font = `700 ${(capHeight / 0.71) * scale}px ${fontFamily}`;
    pen.textAlign = 'center';
    const box = pen.measureText(text);
    const fit = Math.min(1, (sampler.width * 0.86) / box.width);
    pen.setTransform(fit, 0, 0, fit, sampler.width / 2, sampler.height / 2 + (box.actualBoundingBoxAscent * fit) / 2);
    pen.fillText(text, 0, 0);
    const alpha = pen.getImageData(0, 0, sampler.width, sampler.height).data;
    /** @param {number} x @param {number} y */
    const on = (x, y) => x >= 0 && y >= 0 && x < width && y < height
      && alpha[(Math.floor(y * scale) * sampler.width + Math.floor(x * scale)) * 4 + 3] > 140;

    /** @type {{ x: number, y: number, size: number, alpha: number }[]} */
    const homes = [];
    for (let row = 0, y = 0; y < height; y += pitch * 0.866, row += 1) {
      for (let x = (row % 2) * (pitch / 2); x < width; x += pitch) {
        const px = x + (Math.random() - 0.5) * pitch * 0.8;
        const py = y + (Math.random() - 0.5) * pitch * 0.8;
        if (!on(px, py)) continue;
        // A brighter rim keeps the digits legible at this size.
        const rim = !on(px - pitch, py) || !on(px + pitch, py) || !on(px, py - pitch) || !on(px, py + pitch);
        homes.push({ x: px, y: py, size: grain * (rim ? 1.25 + Math.random() * 0.33 : 0.92 + Math.random() * 0.53), alpha: rim ? 1 : 0.5 + Math.random() * 0.42 });
      }
    }
    for (let i = 0, strays = homes.length * 0.16, settled = homes.length; i < strays; i += 1) {
      const from = homes[Math.floor(Math.random() * settled)];
      const reach = -Math.log(1 - Math.random() * 0.97) * 34 * scatter;
      const turn = Math.random() * Math.PI * 2;
      homes.push({ x: from.x + Math.cos(turn) * reach, y: from.y + Math.sin(turn) * reach * 0.55, size: grain * (0.66 + Math.random() * 0.6), alpha: 0.75 * Math.exp(-reach / (58 * scatter)) });
    }
    const dots = homes.map((home) => {
      const turn = Math.random() * Math.PI * 2;
      const reach = 30 + Math.random() * 90;
      return {
        ...home,
        fromX: home.x + Math.cos(turn) * reach + width * 0.35,
        fromY: height / 2 + (home.y - height / 2) * 0.5 + Math.sin(turn) * reach * 0.3 + (Math.random() - 0.5) * height * 0.5,
        sway: (Math.random() - 0.5) * 46,
        delay: Math.random() * 0.22 + (home.x / width) * 0.33,
        color: tints.length && Math.random() < TINTED ? tints[Math.floor(Math.random() * tints.length)] : ink
      };
    });

    return (at) => {
      // In whole pixels: at 175% the last column is only half inside the scaled width.
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      for (const dot of dots) {
        const travelled = clamp((at - dot.delay) / 0.45);
        if (!travelled) continue;
        const near = 1 - (1 - travelled) ** 3.4;
        const sway = Math.sin(near * Math.PI) * dot.sway;
        const x = dot.fromX + (dot.x - dot.fromX) * near + sway * 0.3;
        const y = dot.fromY + (dot.y - dot.fromY) * near + sway;
        // Particles still in flight fade towards the edges instead of being cut by them.
        const inside = smooth(clamp(Math.min(x / 26, (width - x) / 26, y / (height * 0.2), (height - y) / (height * 0.2))));
        ctx.globalAlpha = dot.alpha * Math.min(1, near * 1.6) * (inside + (1 - inside) * near ** 4);
        ctx.fillStyle = dot.color;
        ctx.beginPath();
        ctx.arc(x, y, (dot.size / 2) * (1.5 - near / 2), 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    };
  }

  /**
   * A year drawn in particles: they gather when it first comes into view, and
   * it is redrawn in place when the theme, the size or the display changes.
   * @param {HTMLCanvasElement} canvas
   * @param {{ getColors: () => string[], reduceMotion: () => boolean }} options
   */
  function createPicture(canvas, { getColors, reduceMotion }) {
    let text = '';
    let drawn = '';
    let frame = 0;

    function draw() {
      if (!text || !canvas.clientWidth) return;
      const { color, fontFamily } = getComputedStyle(canvas);
      const look = [text, color, fontFamily, canvas.clientWidth, canvas.clientHeight, window.devicePixelRatio].join();
      if (look === drawn) return;
      const arriving = !drawn;
      drawn = look;
      cancelAnimationFrame(frame);
      const paint = gather(canvas, text, getColors());
      if (!paint) return;
      if (!arriving || reduceMotion()) { paint(1); return; }
      /** @type {number | null} */
      let start = null;
      /** @param {number} time */
      const step = (time) => {
        start ??= time;
        const at = Math.min(1, (time - start) / GATHER_MS);
        paint(at);
        if (at < 1) frame = requestAnimationFrame(step);
      };
      frame = requestAnimationFrame(step);
    }

    new ResizeObserver(draw).observe(canvas);
    // The theme lives in the root's inline variables and classes.
    new MutationObserver(draw).observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });
    return {
      /** @param {string} year */
      show(year) {
        text = year;
        drawn = '';
        canvas.setAttribute('aria-label', year);
        draw();
      },
      hide() {
        text = '';
        cancelAnimationFrame(frame);
      }
    };
  }

  /**
   * @typedef {import('../widgetInvites.mts').WidgetOffer} Offer
   * @typedef {Pick<ReturnType<typeof createPicture>, 'show' | 'hide'>} Picture
   * @param {{
   *   dialog: HTMLDialogElement, dialogPicture: Picture, play: HTMLElement, later: HTMLElement,
   *   card: HTMLElement, cardPicture: Picture, cardPlay: HTMLElement, cardDismiss: HTMLElement,
   *   present: (kind: Offer['kind']) => void,
   *   api: {
   *     due: () => Promise<Offer | null>, open: (kind: Offer['kind']) => void, later: () => void,
   *     leaderboardShown: () => void, seen: (kind: Offer['kind']) => void,
   *     onSettled: (callback: (kind: Offer['kind']) => void) => unknown
   *   },
   *   isClear: () => boolean, historySource: () => string, now?: () => number
   * }} deps
   */
  function create({ dialog, dialogPicture, play, later, card, cardPicture, cardPlay, cardDismiss, present, api, isClear, historySource, now = Date.now }) {
    /** @type {Offer | null} */
    let offer = null;
    let asking = false;
    let nextAskAt = 0;
    /** @type {string | null} */
    let askedOf = null;

    /** @param {Offer | null} next */
    function take(next) {
      const previous = offer;
      offer = next;
      if (next?.as === 'card' && previous?.as === 'card' && previous.kind === next.kind
        && (next.kind === 'leaderboard' || (previous.kind === 'recap' && previous.year === next.year))) return;
      if (!card.hidden) cardPicture.hide();
      card.hidden = next?.as !== 'card';
      if (next) present(next.kind);
      if (next?.as === 'card' && next.kind === 'recap') cardPicture.show(next.year);
    }

    /** Called whenever the widget has painted; asks main at most once per interval and history source. */
    async function consider() {
      if (asking || dialog.open || !isClear()) return;
      const source = historySource();
      const stale = now() >= nextAskAt || source !== askedOf;
      if (!stale && offer?.as !== 'dialog') return;
      asking = true;
      try {
        if (stale) {
          nextAskAt = now() + ASK_AGAIN_MS;
          askedOf = source;
          take(await api.due());
        }
        if (offer?.as !== 'dialog') return;
        await new Promise((resolve) => { setTimeout(resolve, SETTLE_MS); });
        // Meanwhile something else may have opened, the recap been played, or the history changed hands.
        if (offer?.as !== 'dialog' || !isClear() || historySource() !== askedOf) return;
        dialog.showModal();
        if (offer.kind === 'recap') dialogPicture.show(offer.year);
        else api.leaderboardShown();
      } catch (_) {
        // Main is reloading or closing. The next interval asks again.
      } finally {
        asking = false;
      }
    }

    /** An open dialog counts as "later" once the widget has to make way for something else. */
    function putAside() {
      if (dialog.open) dialog.close();
    }

    play.addEventListener('click', () => dialog.close('play'));
    later.addEventListener('click', () => dialog.close());
    // Escape closes it too, and counts as "later".
    dialog.addEventListener('close', () => {
      const wanted = dialog.returnValue === 'play';
      dialog.returnValue = '';
      dialogPicture.hide();
      if (!offer) return;
      if (wanted) {
        const { kind } = offer;
        take(null);
        api.open(kind);
      } else {
        take({ ...offer, as: 'card' });
        if (offer.kind === 'recap') api.later();
      }
    });

    // Both views report back from main once opened, including from the Dashboard.
    cardPlay.addEventListener('click', () => { if (offer) api.open(offer.kind); });
    cardDismiss.addEventListener('click', () => {
      if (!offer) return;
      const { kind } = offer;
      take(null);
      api.seen(kind);
    });
    api.onSettled((kind) => {
      if (offer?.kind !== kind) return;
      take(null);
      if (dialog.open) dialog.close();
    });
    return { consider, putAside };
  }

  return { create, createPicture, visibleTints };
});
