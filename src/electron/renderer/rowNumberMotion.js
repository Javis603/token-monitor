// @ts-check
'use strict';

(function exposeRowNumberMotion(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) Object.assign(root, { TokenMonitorRowNumberMotion: api });
})(typeof window !== 'undefined' ? window : null, () => {
  /**
   * @typedef {typeof import('../tokenNumberAnimation')} Numbers
   * @typedef {Parameters<Numbers['beginRolls']>[0][number]} Reading
   * @typedef {{start: number, duration: number, from: number, value: number, target: number,
   *   rolling: boolean, settleRoll?: () => void}} Motion
   * @typedef {{reading: Reading, motion: Motion}} PendingRoll
   */

  /** @param {{numbers: Numbers, mode: () => unknown, reducedMotion: () => boolean,
   *   format: (value: number) => string, clock: Pick<Window, 'requestAnimationFrame' | 'cancelAnimationFrame'> &
   *   {performance: Pick<Performance, 'now'>}}} host */
  function create({ numbers, mode, reducedMotion, format, clock }) {
    /** @type {Map<HTMLElement, Motion>} */
    const active = new Map();
    /** @type {number | null} */
    let frame = null;

    /** @param {HTMLElement | null} el */
    function cancel(el) {
      if (!el) return;
      active.get(el)?.settleRoll?.();
      active.delete(el);
      delete el.dataset.motionTarget;
      if (!active.size && frame !== null) {
        clock.cancelAnimationFrame(frame);
        frame = null;
      }
    }

    /** @param {HTMLElement} el @param {number} target */
    function settle(el, target) {
      cancel(el);
      el.textContent = format(target);
      el.dataset.motionValue = String(Number(target) || 0);
    }

    /** @param {ReadonlySet<HTMLElement>} [keep] */
    function settleExcept(keep) {
      for (const [el, motion] of active) {
        if (!keep?.has(el)) settle(el, motion.target);
      }
    }

    function settleAll() {
      settleExcept();
    }

    // Roll glyphs run in Web Animations. Only counters need intermediate
    // writes. One frame drives both kinds, each with its own deadline.
    /** @param {number} now */
    function advanceRows(now) {
      frame = null;
      if (reducedMotion()) return settleAll();
      for (const [el, motion] of active) {
        const elapsed = now - motion.start;
        if (elapsed >= motion.duration) {
          if (motion.rolling) cancel(el);
          else settle(el, motion.target);
        } else if (!motion.rolling && elapsed > 0) {
          const progress = 1 - (1 - elapsed / motion.duration) ** 4;
          motion.value = motion.from + (motion.target - motion.from) * progress;
          el.textContent = format(motion.value);
          el.dataset.motionValue = String(motion.value);
        }
      }
      if (active.size) frame = clock.requestAnimationFrame(advanceRows);
    }

    /** @param {PendingRoll[]} batch */
    function startRolls(batch) {
      const settlers = numbers.beginRolls(batch.map(entry => entry.reading));
      batch.forEach(({ motion }, index) => { motion.settleRoll = settlers[index]; });
    }

    /** @param {HTMLElement} el @param {number} from @param {number} to
     * @param {number} duration @param {Reading['snapshot']} capturedRoll
     * @param {{ synchronized?: boolean, rollBatch?: PendingRoll[] | null }} options */
    function animate(el, from, to, duration = 420, capturedRoll = null, { synchronized = false, rollBatch = null } = {}) {
      const previous = active.get(el);
      const reduced = reducedMotion();
      if (previous?.target === to && !reduced) return;
      const rolling = numbers.normalize(mode()) === 'roll';
      const snapshot = rolling ? capturedRoll || numbers.capture(el) : null;
      const start = previous && Number.isFinite(previous.value) ? previous.value : from;
      if (!Number.isFinite(start) || !Number.isFinite(to) || start === to || reduced) {
        settle(el, to);
        return;
      }
      previous?.settleRoll?.();
      const motion = { start: clock.performance.now(), duration: rolling ? numbers.duration : duration,
        from: start, value: rolling ? to : start, target: to, rolling };
      if (rolling) {
        const reading = { el, fromText: format(start), toText: format(to),
          increasing: to > start, snapshot, period: synchronized, whole: synchronized };
        if (rollBatch) rollBatch.push({ reading, motion });
        else startRolls([{ reading, motion }]);
      } else {
        el.textContent = format(start);
      }
      el.dataset.motionValue = String(motion.value);
      el.dataset.motionTarget = String(to);
      active.set(el, motion);
      if (frame === null) frame = clock.requestAnimationFrame(advanceRows);
    }

    return { active, animate, cancel, settleAll, settleExcept, startRolls };
  }

  return { create };
});
