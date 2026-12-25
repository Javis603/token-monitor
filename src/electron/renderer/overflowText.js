// @ts-check
'use strict';

(function () {
  /**
   * @typedef {{element: HTMLElement, delayId: number, frameId: number, startedAt: number | null,
   *   offset: number, from: number, distance: number, duration: number, step: FrameRequestCallback}} Motion
   * @param {{document: Document, window: Window & typeof globalThis, prefersReducedMotion: () => boolean,
   *   enabled?: (element: HTMLElement) => boolean}} options
   */
  function create({ document, window, prefersReducedMotion, enabled = () => true }) {
    /** @type {WeakMap<HTMLElement, Motion>} */
    const motions = new WeakMap();
    /** @type {WeakMap<HTMLElement, HTMLElement>} */
    const contents = new WeakMap();
    let refreshFrame = 0;
    /** @type {{elements: Set<HTMLElement>, scrollResets: Set<HTMLElement>} | null} */
    let pendingUpdates = null;
    /** @param {HTMLElement} element */
    function distanceFor(element) {
      const content = contents.get(element);
      return Math.max(0, (content ? content.getBoundingClientRect().width : element.scrollWidth) - element.clientWidth);
    }
    /** @param {Motion} motion @param {number} offset */
    function move(motion, offset) {
      if (motion.offset === offset) return;
      motion.offset = offset;
      // Even translate3d(0, 0, 0) can keep a compositor layer per resting label.
      const content = contents.get(motion.element);
      if (content) content.style.transform = offset ? `translate3d(${-offset}px, 0, 0)` : '';
    }
    /** @param {Motion} motion @param {number} distance */
    function animate(motion, distance) {
      motion.from = motion.offset;
      motion.distance = distance;
      motion.startedAt = window.performance.now();
      // Keep a readable 100 px/s pace even for long task briefs. Capping the
      // duration would make the speed increase with the overflow distance.
      motion.duration = Math.max(240, Math.abs(distance - motion.from) * 10);
      if (!motion.frameId) motion.frameId = window.requestAnimationFrame(motion.step);
    }
    /** @param {HTMLElement} element */
    function prepare(element) {
      element.classList.toggle('is-overflow-enabled', enabled(element));
      // Reduced motion keeps the full text manually scrollable, without asking
      // Chromium to create an OS tooltip that can outlive a floating window.
      element.classList.toggle('is-overflow-static', prefersReducedMotion());
      element.removeAttribute('title');
    }
    /** @param {HTMLElement} element */
    function measure(element) {
      const distance = distanceFor(element);
      const offset = Math.min(motions.get(element)?.offset || 0, distance);
      return { element, distance, offset, scrollLeft: element.scrollLeft };
    }
    /** @param {ReturnType<typeof measure>} measurement */
    function apply({ element, distance, offset, scrollLeft }) {
      const motion = motions.get(element);
      if (motion) move(motion, offset);
      element.classList.toggle('has-overflow-fade', enabled(element)
        && distance - offset - scrollLeft > 1);
      if (motion && motion.startedAt !== null && motion.distance !== distance) animate(motion, distance);
    }
    /** @param {HTMLElement} element */
    function update(element) {
      if (pendingUpdates) {
        pendingUpdates.elements.add(element);
        return;
      }
      prepare(element);
      apply(measure(element));
    }
    /** @template T @param {() => T} callback */
    function batch(callback) {
      if (pendingUpdates) return callback();
      pendingUpdates = { elements: new Set(), scrollResets: new Set() };
      try {
        return callback();
      } finally {
        const { elements, scrollResets } = pendingUpdates;
        pendingUpdates = null;
        elements.forEach(prepare);
        // Setting scrollLeft can force Chromium to lay out every preceding
        // write. Finish text and class changes for the whole list first.
        for (const element of scrollResets) element.scrollLeft = 0;
        Array.from(elements, measure).forEach(apply);
      }
    }
    function refresh() {
      if (refreshFrame) return;
      refreshFrame = window.requestAnimationFrame(() => {
        refreshFrame = 0;
        batch(() => document.querySelectorAll('.fade-overflow').forEach(element => update(/** @type {HTMLElement} */ (element))));
      });
    }
    /** @param {HTMLElement} element */
    function stop(element) {
      const motion = motions.get(element);
      if (motion?.delayId) window.clearTimeout(motion.delayId);
      if (motion?.frameId) window.cancelAnimationFrame(motion.frameId);
      if (motion) {
        move(motion, 0);
        motions.delete(element);
      }
      element.classList.remove('is-hover-scrolling');
      element.classList.remove('is-hover-reading');
      if (pendingUpdates) pendingUpdates.scrollResets.add(element);
      else element.scrollLeft = 0;
      update(element);
    }
    /** @param {HTMLElement} element */
    function start(element) {
      if (motions.has(element)) return;
      stop(element);
      if (!enabled(element) || prefersReducedMotion()) return;
      const distance = distanceFor(element);
      if (distance <= 1) return;
      element.classList.add('is-hover-reading');
      /** @type {Motion} */
      const motion = { element, delayId: 0, frameId: 0, startedAt: null, offset: 0, from: 0, distance, duration: 0, step };
      /** @param {number} now */
      function step(now) {
        motion.frameId = 0;
        const current = motion.element;
        if (!current.isConnected || !enabled(current) || prefersReducedMotion()) { stop(current); return; }
        update(current);
        const progress = Math.max(0, Math.min(1, (now - (motion.startedAt ?? now)) / motion.duration));
        move(motion, motion.from + (motion.distance - motion.from) * progress);
        update(current);
        if (progress < 1 && !motion.frameId) motion.frameId = window.requestAnimationFrame(motion.step);
      }
      motions.set(element, motion);
      motion.delayId = window.setTimeout(() => {
        motion.delayId = 0;
        if (!motion.element.isConnected || !enabled(motion.element) || prefersReducedMotion()) {
          stop(motion.element);
          return;
        }
        motion.element.classList.add('is-hover-scrolling');
        animate(motion, distanceFor(motion.element));
      }, 240);
    }
    /** @this {HTMLElement} */
    function onScroll() { update(this); }
    /** @this {HTMLElement} */
    function onEnter() { start(this); }
    /** @this {HTMLElement} */
    function onLeave() { stop(this); }
    /** @param {HTMLElement} element */
    function bind(element) {
      if (contents.has(element)) return;
      const content = document.createElement('span');
      content.className = 'overflow-text-content';
      content.append(...element.childNodes);
      element.append(content);
      contents.set(element, content);
      element.classList.add('fade-overflow');
      update(element);
      element.addEventListener('scroll', onScroll);
      element.addEventListener('mouseenter', onEnter);
      element.addEventListener('mouseleave', onLeave);
      refresh();
    }
    /** @param {HTMLElement} element @param {string | null | undefined} value */
    function setText(element, value) {
      const text = value || '';
      if (element.textContent !== text) {
        batch(() => {
          stop(element);
          (contents.get(element) || element).textContent = text;
        });
      }
      refresh();
    }
    window.addEventListener('resize', refresh);
    if (typeof window.ResizeObserver === 'function') {
      new window.ResizeObserver(refresh).observe(document.body);
    }
    return { bind, setText, refresh, stop, update, batch };
  }
  const api = { create };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') Object.assign(window, { TokenMonitorOverflowText: api });
})();
