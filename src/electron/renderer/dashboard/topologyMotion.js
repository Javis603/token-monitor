// @ts-check
'use strict';

/**
 * Size changes in Live Flow: the frame, its columns and its cards glide to their new
 * sizes, and what was removed fades out where it stood. The caller slides cards to
 * their new rank with the same duration and easing. Measured once these animations
 * have started, the two add up to one straight move from the old place to the new.
 */
(function exposeTopologyMotion(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) Object.assign(root, { TokenMonitorTopologyMotion: api });
})(typeof window !== 'undefined' ? window : null, () => {
  // Slow at both ends: the frame can travel hundreds of pixels, and an ease-out
  // covers a quarter of that in its first frame.
  const GLIDE = { duration: 360, easing: 'cubic-bezier(0.4, 0, 0.2, 1)' };
  // Nearly gone when the cards that take its place start to show.
  const LEAVE = /** @type {const} */ ({ duration: 90, easing: 'ease-out', fill: 'forwards' });
  const ENTER_COLUMN = /** @type {const} */ ({ duration: 160, delay: 80, fill: 'backwards' });
  const SUBAGENT_COLUMN = '.dash-topo-col--subagents';
  const TRACKED = `${SUBAGENT_COLUMN}, .topo-remote[data-key], .topo-node[data-key]`;

  /**
   * @typedef {{ el: HTMLElement, left: number, top: number, width: number, height: number }} Box
   * @typedef {{ height: number, columns: string, gap: string, boxes: Box[] }} Snapshot
   */

  /** @param {{ root: HTMLElement, enabled: () => boolean }} host */
  function create({ root, enabled }) {
    /** @type {Animation[]} */
    let glides = [];
    /** @type {HTMLElement[]} */
    let leaving = [];

    const canvasOf = () => /** @type {HTMLElement} */ (root.querySelector('.dash-topo-canvas'));

    function dropLeaving() {
      for (const el of leaving) el.remove();
      leaving = [];
    }

    /**
     * What is drawn right now, mid-glide included. Ends the glides, so the next
     * layout measures final sizes.
     *
     * @returns {Snapshot}
     */
    function capture() {
      const frame = root.getBoundingClientRect();
      const { gridTemplateColumns: columns, columnGap: gap } = getComputedStyle(canvasOf());
      const boxes = Array.from(/** @type {NodeListOf<HTMLElement>} */ (root.querySelectorAll(TRACKED)), (el) => {
        const { left, top, width, height } = el.getBoundingClientRect();
        return { el, left: left - frame.left, top: top - frame.top, width, height };
      });
      for (const glide of glides) glide.cancel();
      glides = [];
      return { height: frame.height, columns, gap, boxes };
    }

    /** @param {Snapshot} from */
    function play(from) {
      if (!enabled()) return;
      const canvas = canvasOf();
      // Read every final size before the first animation changes the layout.
      const height = root.getBoundingClientRect().height;
      const { gridTemplateColumns: columns, columnGap: gap } = getComputedStyle(canvas);
      const cards = from.boxes.filter(({ el }) => el.isConnected && el.matches('.topo-node'))
        .map((box) => ({ ...box, to: box.el.getBoundingClientRect().height }))
        .filter((card) => Math.abs(card.to - card.height) > 1);

      if (Math.abs(height - from.height) > 1) {
        glides.push(root.animate([{ height: `${from.height}px`, overflowY: 'clip' }, { height: `${height}px`, overflowY: 'clip' }], GLIDE));
      }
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

    return { capture, play, dropLeaving, isRunning: () => glides.some((glide) => glide.playState === 'running') };
  }

  return { create, GLIDE, ENTER_DELAY: ENTER_COLUMN.delay };
});
