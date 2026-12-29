// @ts-check
'use strict';

(function exposeHeightMotion(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) Object.assign(root, { TokenMonitorDashboardHeightMotion: api });
})(typeof window !== 'undefined' ? window : null, () => {
  // A card can travel hundreds of pixels. Start and finish slowly.
  const GLIDE = { duration: 360, easing: 'cubic-bezier(0.4, 0, 0.2, 1)' };

  /** @param {HTMLElement} frame @param {number} from @param {number} to */
  function glide(frame, from, to) {
    if (!from || !to || Math.abs(to - from) <= 1) return;
    // Only relax the minimum during the glide (e.g. compact 2D back to Flow).
    const frames = [from, to].map(height => ({ height: `${height}px`, minHeight: '0px', overflowY: 'clip' }));
    return frame.animate(frames, GLIDE);
  }

  /** @param {() => boolean} enabled @param {HTMLElement} [scroller] */
  function create(enabled, scroller) {
    /** @type {WeakMap<HTMLElement, { animation: Animation, to: number }>} */
    const moving = new WeakMap();

    // Take all readings in a grid row together. The destination can be a new
    // element, as for the subscription calendar and recap preview.
    /** @param {HTMLElement[]} frames */
    function capture(...frames) {
      if (!enabled()) return;
      const scrollTop = scroller?.scrollTop;
      const before = frames.map(frame => frame.offsetHeight);
      /** @param {HTMLElement[]} replacements */
      return (...replacements) => {
        const targets = replacements.length ? replacements : frames;
        const running = frames.map(frame => moving.get(frame));
        // Detach just our height effect for natural layout. An unrelated live
        // refresh must not restart a glide that's already going to this size.
        for (const item of running) {
          if (item?.animation.playState === 'running') {
            const effect = /** @type {KeyframeEffect} */ (item.animation.effect);
            effect.target = null;
          }
        }
        const heights = targets.map(frame => frame.offsetHeight);
        let resized = false;
        targets.forEach((frame, i) => {
          const item = running[i];
          if (item?.animation.playState === 'running') {
            if (item.to === heights[i]) {
              const effect = /** @type {KeyframeEffect} */ (item.animation.effect);
              effect.target = frame;
              moving.set(frame, item);
              resized = true;
              return;
            }
            item.animation.cancel();
          }
          const animation = glide(frame, before[i], heights[i]);
          if (animation) {
            moving.set(frame, { animation, to: heights[i] });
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
  return { create, glide, GLIDE };
});
