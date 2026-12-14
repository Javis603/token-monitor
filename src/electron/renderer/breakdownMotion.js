// @ts-check
'use strict';

(function exposeBreakdownMotion(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) Object.assign(root, { TokenMonitorBreakdownMotion: api });
})(typeof window !== 'undefined' ? window : null, () => {
  /**
   * @typedef {typeof import('../tokenNumberAnimation')} Numbers
   * @typedef {ReturnType<typeof import('./rowNumberMotion').create>} Counters
   * @typedef {{row: HTMLElement, el: HTMLElement, key: string}} Reading
   * @typedef {{value: number, rollSnapshot: ReturnType<Numbers['capture']>,
   *   layout: {top: number, barScale: number} | null}} Previous
   * @typedef {Map<string, Previous>} Snapshot
   * @typedef {{list: HTMLElement, policy: typeof import('./breakdownRenderPolicy'),
   *   numbers: Pick<Numbers, 'capture'|'normalize'>, counters: Counters,
   *   mode: () => unknown, isSession: () => boolean, reducedMotion: () => boolean,
   *   animateBar: (fill: HTMLElement | null, from: number, to: number, delay: number, duration: number) => void}} Host
   */

  /** @param {Host} host */
  function create({ list, policy, numbers, counters, mode, isSession, reducedMotion, animateBar }) {
    let visibleOnly = false;

    // Re-evaluate the list on both sides of a render. A key can move, leave
    // the viewport or get a replacement value element between the two passes.
    function select() {
      if (reducedMotion()) return null;
      const rows = /** @type {NodeListOf<HTMLElement>} */ (list.querySelectorAll('.row[data-key]'));
      const layout = policy.shouldAnimateBreakdownRows(rows.length);
      if (!layout && !isSession()) return null;
      const all = Array.from(rows, row => ({
        row, key: /** @type {string} */ (row.dataset.key),
        el: /** @type {HTMLElement} */ (row.querySelector('.row-value'))
      }));
      const bounded = !layout || numbers.normalize(mode()) === 'roll';
      const selected = bounded ? policy.visibleBreakdownNumberRows(all, list.getBoundingClientRect(),
        (/** @type {Reading} */ reading) => reading.el.getBoundingClientRect()) : all;
      return { all, selected: /** @type {Reading[]} */ (selected), layout, bounded };
    }

    /** @returns {Snapshot | null} */
    function capture() {
      const plan = select();
      if (!plan) return null;
      const visible = new Set(plan.selected);
      /** @type {Snapshot} */
      const snapshot = new Map();
      // Keep every old value for rank changes, but only sample glyphs that
      // can animate. An uncaptured layout is distinct from a zero-width bar.
      for (const reading of plan.all) {
        const { key, row, el } = reading;
        let layout = null;
        if (plan.layout) {
          const top = row.getBoundingClientRect().top;
          const fill = row.querySelector('.bar-fill');
          const trackWidth = fill?.parentElement?.getBoundingClientRect().width || 0;
          const fillWidth = fill?.getBoundingClientRect().width || 0;
          layout = { top, barScale: trackWidth > 0 ? Math.max(0, Math.min(1, fillWidth / trackWidth)) : 0 };
        }
        snapshot.set(key, {
          value: Number(el.dataset.motionValue || row.dataset.motionValue || 0),
          rollSnapshot: visible.has(reading) ? numbers.capture(el) : null,
          layout
        });
      }
      return snapshot;
    }

    function settleOffscreen() {
      if (!visibleOnly || !counters.active.size) return;
      const visible = policy.visibleBreakdownNumberRows([...counters.active.keys()], list.getBoundingClientRect(),
        (/** @type {HTMLElement} */ el) => el.getBoundingClientRect());
      counters.settleExcept(new Set(visible));
    }

    /** @param {Snapshot | null} snapshot @param {{duration?: number, synchronized?: boolean}} options */
    function animateFrom(snapshot, { duration = 420, synchronized = false } = {}) {
      if (!snapshot) return;
      const plan = select();
      if (!plan) return;
      visibleOnly = plan.bounded;
      counters.settleExcept(new Set(plan.selected.map(reading => reading.el)));
      /** @type {Parameters<Counters['startRolls']>[0]} */
      const rollBatch = [];
      let enteringIndex = 0;
      for (const { row, el, key } of plan.selected) {
        if (row.dataset.tokenDataUnavailable === 'true') {
          counters.cancel(el);
          continue;
        }
        const previous = snapshot.get(key);
        const value = Number(row.dataset.motionValue || 0);
        // Crossing back under the row budget cannot recover the old geometry.
        if (plan.layout && (!previous || previous.layout)) {
          const fill = /** @type {HTMLElement | null} */ (row.querySelector('.bar-fill'));
          const target = Math.max(0, Math.min(1, Number(fill?.style.getPropertyValue('--bar-scale')) || 0));
          if (previous?.layout) {
            const deltaY = previous.layout.top - row.getBoundingClientRect().top;
            if (Math.abs(deltaY) > 0.5) {
              row.animate([
                { transform: `translate3d(0, ${deltaY}px, 0)` },
                { transform: 'translate3d(0, 0, 0)' }
              ], { duration: 280, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
            }
            animateBar(fill, previous.layout.barScale, target, 0, duration);
          } else {
            // Period changes start together. Only live arrivals stagger.
            const delay = synchronized ? 0 : Math.min(enteringIndex, 6) * 18;
            row.animate([
              { opacity: 0, transform: 'translate3d(0, 7px, 0)' },
              { opacity: 1, transform: 'translate3d(0, 0, 0)' }
            ], { duration: 240, delay, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'backwards' });
            animateBar(fill, 0, target, delay, Math.max(1, duration - delay));
            enteringIndex++;
          }
        }
        if (!visibleOnly || previous?.value !== value || counters.active.has(el)) {
          counters.animate(el, previous?.value ?? 0, value, duration, previous?.rollSnapshot, { synchronized, rollBatch });
        }
      }
      // Measure both endpoints together once the row transforms are installed.
      if (rollBatch.length) counters.startRolls(rollBatch);
    }

    return { capture, animateFrom, settleOffscreen };
  }

  return { create };
});
