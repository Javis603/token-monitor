// @ts-check
'use strict';

// A page that never answers must not leave the rail hidden behind a stage.
const PAINT_WAIT_MS = 500;

/** @typedef {'rail' | 'stage'} Surface */

/**
 * Which of two windows shows the rail: its own, or the stage it moves on between edges.
 * A window's frame and what its page paints reach the screen separately, so neither is
 * resized in sight. The one taking over is placed and painted while it is transparent,
 * and only once its page has confirmed that do the two change places.
 * @param {{
 *   requestPaint: (surface: Surface, token: number) => boolean,
 *   onSwap: (surface: Surface) => void, onLate: (surface: Surface) => void
 * }} deps `requestPaint` answers whether the page is there to be asked.
 */
function createStageHandoff({ requestPaint, onSwap, onLate }) {
  /** @type {Surface | null} */
  let shown = 'rail';
  /** @type {{ surface: Surface, layout: string, token: number, timer: ReturnType<typeof setTimeout> } | null} */
  let pending = null;
  let tokens = 0;

  function cancel() {
    if (pending) clearTimeout(pending.timer);
    pending = null;
  }

  /** @param {Surface} surface */
  function swap(surface) {
    cancel();
    shown = surface;
    onSwap(surface);
  }

  return {
    get shown() { return shown; },
    get pending() { return pending !== null; },
    /**
     * Asked on every frame. Going back to the one on screen drops a handoff under way,
     * and a new `layout`, the size it is placed at, has to be painted again.
     * @param {Surface} surface @param {string} [layout]
     */
    to(surface, layout = '') {
      if (surface === shown) {
        cancel();
        return;
      }
      if (pending?.surface === surface && pending.layout === layout) return;
      cancel();
      const token = ++tokens;
      if (!requestPaint(surface, token)) return;
      pending = { surface, layout, token, timer: setTimeout(() => {
        // The rail is better shown unconfirmed than not at all.
        if (surface === 'rail') swap(surface);
        else {
          cancel();
          onLate(surface);
        }
      }, PAINT_WAIT_MS) };
    },
    /** @param {Surface} surface @param {unknown} token */
    painted(surface, token) {
      if (pending?.surface === surface && pending.token === token) swap(surface);
    },
    /** With no stage to cover for it, the rail's own window is out of sight until it has painted. */
    conceal() {
      cancel();
      shown = null;
    },
    /** The rail's own window has it again, whatever was under way. */
    reset() {
      cancel();
      shown = 'rail';
    }
  };
}

module.exports = { createStageHandoff };
