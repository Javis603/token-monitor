// @ts-check
'use strict';

/**
 * The activity frame, Live Flow columns and cards glide to their new
 * sizes, and what was removed fades out where it stood. The caller slides cards to
 * their new rank with the same duration and easing. Measured once these animations
 * have started, the two add up to one straight move from the old place to the new.
 */
(function exposeTopologyMotion(root, factory) {
  const api = factory(root ? /** @type {any} */ (root).TokenMonitorDashboardHeightMotion : require('./heightMotion'));
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) Object.assign(root, { TokenMonitorTopologyMotion: api });
})(typeof window !== 'undefined' ? window : null, (/** @type {typeof import('./heightMotion')} */ heights) => {
  const { GLIDE } = heights;
  // Nearly gone when the cards that take its place start to show.
  const LEAVE = /** @type {const} */ ({ duration: 90, easing: 'ease-out', fill: 'forwards' });
  const ENTER_COLUMN = /** @type {const} */ ({ duration: 160, delay: 80, fill: 'backwards' });
  const SUBAGENT_COLUMN = '.dash-topo-col--subagents';
  const TRACKED = `${SUBAGENT_COLUMN}, .topo-remote[data-key], .topo-node[data-key]`;

  /**
   * @typedef {{ el: HTMLElement, left: number, top: number, width: number, height: number }} Box
   * @typedef {{ height: number, columns: string, gap: string, boxes: Box[] }} Snapshot
   */

  /** @param {{ root: HTMLElement, frame: HTMLElement, enabled: () => boolean }} host */
  function create({ root, frame, enabled }) {
    /** @type {Animation[]} */
    let glides = [];
    /** @type {{ animation: Animation, to: number } | null} */
    let frameGlide = null;
    /** @type {HTMLElement[]} */
    let leaving = [];

    const canvasOf = () => /** @type {HTMLElement} */ (root.querySelector('.dash-topo-canvas'));

    function dropLeaving() {
      for (const el of leaving) el.remove();
      leaving = [];
    }

    // A view switch can interrupt an expansion and vice versa. Both resize the
    // same outer card, starting from its drawn height before cancelling either.
    function captureHeight() {
      const height = frame.getBoundingClientRect().height;
      frameGlide?.animation.cancel();
      frameGlide = null;
      for (const glide of glides) glide.cancel();
      glides = [];
      return height;
    }

    /** @param {number} from @param {number} to */
    function glideFrame(from, to) {
      const animation = heights.glide(frame, from, to);
      frameGlide = animation ? { animation, to } : null;
    }

    /** @param {number} from */
    function playHeight(from) {
      if (enabled()) glideFrame(from, frame.getBoundingClientRect().height);
    }

    // A resize redraw suppresses new motion, but can change the destination
    // of a running switch. Only replace that glide if its target moved.
    function reconcileHeight() {
      if (frameGlide?.animation.playState !== 'running') return;
      const { animation, to } = frameGlide;
      const effect = /** @type {KeyframeEffect} */ (animation.effect);
      const drawn = frame.getBoundingClientRect().height;
      effect.target = null;
      const next = frame.getBoundingClientRect().height;
      if (next === to) {
        effect.target = frame;
        return;
      }
      animation.cancel();
      glideFrame(drawn, next);
    }

    /**
     * What is drawn right now, mid-glide included. Ends the glides, so the next
     * layout measures final sizes.
     *
     * @returns {Snapshot}
     */
    function capture() {
      const origin = root.getBoundingClientRect();
      const { gridTemplateColumns: columns, columnGap: gap } = getComputedStyle(canvasOf());
      const boxes = Array.from(/** @type {NodeListOf<HTMLElement>} */ (root.querySelectorAll(TRACKED)), (el) => {
        const { left, top, width, height } = el.getBoundingClientRect();
        return { el, left: left - origin.left, top: top - origin.top, width, height };
      });
      return { height: captureHeight(), columns, gap, boxes };
    }

    /** @param {Snapshot} from */
    function play(from) {
      if (!enabled()) return;
      const canvas = canvasOf();
      // Read every final size before the first animation changes the layout.
      const { gridTemplateColumns: columns, columnGap: gap } = getComputedStyle(canvas);
      const cards = from.boxes.filter(({ el }) => el.isConnected && el.matches('.topo-node'))
        .map((box) => ({ ...box, to: box.el.getBoundingClientRect().height }))
        .filter((card) => Math.abs(card.to - card.height) > 1);

      playHeight(from.height);
      for (const card of cards) {
        // Clipped, or a line the card is still growing for lies over the next card.
        glides.push(card.el.animate([{ height: `${card.height}px`, overflowY: 'clip' }, { height: `${card.to}px`, overflowY: 'clip' }], GLIDE));
      }
      const before = from.columns.split(' ');
      const after = columns.split(' ');
      if (before.length !== after.length) {
        // Both ends need the same number of tracks, so an arriving column grows from nothing.
        const start = after.map((_, i) => before[i] ?? '0px').join(' ');
        glides.push(canvas.animate([{ gridTemplateColumns: start, columnGap: from.gap }, { gridTemplateColumns: columns, columnGap: gap }], GLIDE));
        root.querySelector(SUBAGENT_COLUMN)?.animate([{ opacity: 0 }, { opacity: 1 }], ENTER_COLUMN);
      }
      fadeOut(from.boxes.filter(({ el }) => !el.isConnected));
    }

    /** @param {Box[]} removed */
    function fadeOut(removed) {
      for (const { el, left, top, width, height } of removed) {
        if (removed.some((other) => other.el !== el && other.el.contains(el))) continue;
        // Only a picture of the card from here on: no key, light, focus or pointer.
        for (const node of [el, ...el.querySelectorAll('[data-key]')]) node.removeAttribute('data-key');
        for (const light of el.querySelectorAll('.topo-sweep-border, .topo-sweep-sheen')) light.remove();
        el.inert = true;
        el.classList.add('is-leaving');
        Object.assign(el.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px`, translate: 'none' });
        root.append(el);
        leaving.push(el);
        el.animate([{ opacity: getComputedStyle(el).opacity }, { opacity: 0 }], LEAVE).finished.then(() => el.remove(), () => {});
      }
    }

    const isRunning = () => frameGlide?.animation.playState === 'running' || glides.some((glide) => glide.playState === 'running');
    return { capture, play, captureHeight, playHeight, reconcileHeight, dropLeaving, isRunning };
  }

  return { create, GLIDE, ENTER_DELAY: ENTER_COLUMN.delay };
});
