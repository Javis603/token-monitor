// @ts-check
'use strict';

(function exposeHeightMotion(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) Object.assign(root, { TokenMonitorDashboardHeightMotion: api });
})(typeof window !== 'undefined' ? window : null, () => {
  // A card can travel hundreds of pixels. Start and finish slowly.
  const GLIDE = { duration: 360, easing: 'cubic-bezier(0.4, 0, 0.2, 1)' };

  /** @typedef {{ animation: Animation, to: number }} Glide */

  // Measure natural layout without stopping the clock. Detach the entire row
  // before reading any heights, since neighbouring cards can stretch together.
  /** @param {Glide | undefined} item */
  function detach(item) {
    if (item?.animation.playState !== 'running') return;
    const effect = /** @type {KeyframeEffect} */ (item.animation.effect);
    effect.target = null;
    return item;
  }

  /** @param {HTMLElement} frame @param {number} from @param {number} to @param {Glide} [detached] */
  function glide(frame, from, to, detached) {
    if (detached?.to === to) {
      const effect = /** @type {KeyframeEffect} */ (detached.animation.effect);
      effect.target = frame;
      return detached;
    }
    detached?.animation.cancel();
    if (!from || !to || Math.abs(to - from) <= 1) return;
    // Only relax the minimum during the glide (e.g. compact 2D back to Flow).
    const frames = [from, to].map(height => ({ height: `${height}px`, minHeight: '0px', overflowY: 'clip' }));
    return { animation: frame.animate(frames, GLIDE), to };
  }

  /** @param {() => boolean} enabled @param {HTMLElement} [scroller] */
  function create(enabled, scroller) {
    /** @type {WeakMap<HTMLElement, Glide>} */
    const moving = new WeakMap();

    // Take all readings in a grid row together. The destination can be a new
    // element, as for the subscription calendar.
    /** @param {HTMLElement[]} frames */
    function capture(...frames) {
      if (!enabled()) return;
      const scrollTop = scroller?.scrollTop;
      const before = frames.map(frame => frame.offsetHeight);
      /** @param {HTMLElement[]} replacements */
      return (...replacements) => {
        const targets = replacements.length ? replacements : frames;
        const running = frames.map(frame => detach(moving.get(frame)));
        const heights = targets.map(frame => frame.offsetHeight);
        let resized = false;
        targets.forEach((frame, i) => {
          const item = glide(frame, before[i], heights[i], running[i]);
          if (item) {
            moving.set(frame, item);
            resized = true;
          } else moving.delete(frame);
        });
        // Measuring a shorter list can clamp the scroll position before its
        // first animated frame. Let the viewport follow the shrinking list.
        if (resized && scroller && scrollTop && scroller.scrollTop < scrollTop) scroller.scrollTop = scrollTop;
      };
    }
    return { capture, timing: GLIDE };
  }
  return { create, detach, glide, GLIDE };
});
