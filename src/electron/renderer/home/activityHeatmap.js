// @ts-check
'use strict';

(function () {
  /**
   * @typedef {object} Host
   * @property {{homeActivityFollowEnd: boolean, homeActivityScrollLeft: number|null}} state
   * @property {Pick<typeof import('../homeOverview'), 'homeActivityScrollTarget'|'homeActivityScrollRecord'>} overview
   * @property {(day: string) => void} openUsageDay
   * @property {() => HTMLElement} getTooltip
   * @property {(tooltip: HTMLElement, cell: Element) => void} moveTooltip
   * @property {(tokens: number) => string} formatCompact
   */

  // The saved scroll position survives a remount. Listeners, drag state and
  // delayed layout callbacks belong only to the scroller that created them.
  /** @param {Host} host */
  function create(host) {
    /** @type {ReturnType<typeof attach>|null} */
    let current = null;
    /** @param {HTMLElement|null} scroller @param {() => void} onReady */
    function bind(scroller, onReady) {
      if (current?.scroller !== scroller) {
        current?.dispose();
        current = scroller ? attach(host, scroller, onReady) : null;
      }
      current?.refresh();
    }
    return { bind, hide: () => current?.hide() };
  }

  /** @param {Host} host @param {HTMLElement} scroller @param {() => void} onReady */
  function attach(host, scroller, onReady) {
    const { state, overview } = host;
    const controller = new AbortController();
    const { signal } = controller;
    const hover = createHover(host, scroller);
    let restoring = false;
    let lastScrollLimit = scroller.scrollWidth - scroller.clientWidth;
    let ready = false;
    /** @type {{x: number, y: number, left: number, id: number, day: string}|null} */
    let drag = null;

    function restore() {
      const { scrollLeft: previous, scrollWidth, clientWidth } = scroller;
      // Reaching the saved offset exactly changes the limit without a scroll
      // event. Keep the old limit if a real clamp is still awaiting its event.
      if (previous === state.homeActivityScrollLeft) lastScrollLimit = scrollWidth - clientWidth;
      const target = overview.homeActivityScrollTarget({
        scrollWidth, clientWidth,
        followEnd: state.homeActivityFollowEnd, savedLeft: state.homeActivityScrollLeft
      });
      if (Math.abs(previous - target) > 0.5) {
        scroller.scrollLeft = target;
        if (scroller.scrollLeft !== previous) restoring = true;
      }
      scroller.classList.toggle('is-scrolled', target > 2);
    }

    scroller.addEventListener('scroll', () => {
      const { scrollLeft, scrollWidth, clientWidth } = scroller;
      const limit = scrollWidth - clientWidth;
      const limitShrank = limit < lastScrollLimit;
      lastScrollLimit = limit;
      scroller.classList.toggle('is-scrolled', scrollLeft > 2);
      // Chromium reports our own restore a frame later, possibly after a resize.
      // Recording it as user input would turn off right-edge following.
      if (restoring) {
        restoring = false;
        hover.update();
        return;
      }
      const record = overview.homeActivityScrollRecord({ scrollLeft, scrollWidth, clientWidth });
      // Widening the viewport can clamp an older week to the new right edge
      // before ResizeObserver runs. Later moves at the same width are user
      // input, even one pixel inside the follow-end threshold.
      const clamped = limitShrank && record?.followEnd && !state.homeActivityFollowEnd
        && state.homeActivityScrollLeft !== null && state.homeActivityScrollLeft >= limit;
      if (record && !clamped) {
        state.homeActivityScrollLeft = record.scrollLeft;
        state.homeActivityFollowEnd = record.followEnd;
      }
      hover.hide();
    }, { signal });
    /** @param {EventTarget|null} target */
    function cellDay(target) {
      return /** @type {Element|null} */ (target)?.closest?.('.heat[data-d]')?.getAttribute('data-d') || '';
    }
    let capturedDay = '';
    scroller.addEventListener('click', event => {
      event.stopPropagation();
      // Touch scrolls cancel click. Mouse clicks are captured by the scroller.
      const day = capturedDay || cellDay(event.target);
      capturedDay = '';
      if (day) host.openUsageDay(day);
    }, { signal });
    scroller.addEventListener('pointerdown', event => {
      capturedDay = '';
      if (drag || event.button !== 0 || event.pointerType === 'touch') return;
      event.preventDefault();
      const day = cellDay(event.target);
      drag = { day, x: event.clientX, y: event.clientY, left: scroller.scrollLeft, id: event.pointerId };
      scroller.classList.add('is-dragging');
      scroller.setPointerCapture?.(event.pointerId);
    }, { signal });
    scroller.addEventListener('pointermove', event => {
      if (drag) {
        if (event.pointerId !== drag.id) return;
        event.preventDefault();
        if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 4) drag.day = '';
        const previous = scroller.scrollLeft;
        scroller.scrollLeft = drag.left - (event.clientX - drag.x);
        // A drag may share a single scroll event with a pending restore.
        if (scroller.scrollLeft !== previous) restoring = false;
      }
      hover.showAtPoint(event.clientX, event.clientY, event.target);
    }, { signal });
    function endDrag() {
      if (!drag) return;
      const { id } = drag;
      drag = null;
      scroller.classList.remove('is-dragging');
      if (scroller.hasPointerCapture?.(id)) scroller.releasePointerCapture(id);
    }
    /** @param {PointerEvent} event */
    function finishPointer(event) {
      if (!drag || event.pointerId !== drag.id) return;
      const { day, x, y } = drag;
      endDrag();
      if (day && event.type === 'pointerup' && Math.hypot(event.clientX - x, event.clientY - y) <= 4
        && cellDay(scroller.ownerDocument.elementFromPoint(event.clientX, event.clientY)) === day) capturedDay = day;
    }
    scroller.addEventListener('pointerup', finishPointer, { signal });
    scroller.addEventListener('pointercancel', finishPointer, { signal });
    scroller.addEventListener('lostpointercapture', finishPointer, { signal });
    scroller.addEventListener('pointerleave', hover.hide, { signal });

    // A single frame can still measure zero overflow on cold Windows startup.
    function applySettledLayout() {
      if (signal.aborted) return;
      restore();
      if (ready) return;
      const svg = scroller.querySelector('.dash-heatmap');
      if (scroller.clientWidth <= 0 || !svg || svg.getBoundingClientRect().width <= 0) return;
      ready = true;
      onReady();
    }
    const view = scroller.ownerDocument.defaultView;
    const observer = view?.ResizeObserver && new view.ResizeObserver(applySettledLayout);
    let frame = 0;
    if (observer) observer.observe(scroller);
    else if (view) {
      frame = view.requestAnimationFrame(() => { frame = view.requestAnimationFrame(applySettledLayout); });
    }

    function dispose() {
      controller.abort();
      observer?.disconnect();
      if (frame) view?.cancelAnimationFrame(frame);
      endDrag();
      hover.hide();
    }
    return { scroller, dispose, hide: hover.hide, refresh() { restore(); hover.update(); } };
  }

  /** @param {Host} host @param {HTMLElement} scroller */
  function createHover(host, scroller) {
    const canvas = scroller.querySelector('.home-activity-canvas');
    /** @type {SVGSVGElement|null|undefined} */
    const svg = canvas?.querySelector('.dash-heatmap');
    const gradient = svg?.querySelector('#homeActivitySpotlightGradient');
    const tooltip = host.getTooltip();
    const count = tooltip.querySelector('[data-home-activity-tooltip-count]');
    const label = tooltip.querySelector('[data-home-activity-tooltip-label]');
    const date = tooltip.querySelector('[data-home-activity-tooltip-date]');
    /** @type {Element|null} */
    let activeCell = null;
    let spotlightFrame = 0;
    let spotlightVisible = false;
    const spotlightTarget = { x: -200, y: -200 };
    const spotlightCurrent = { x: -200, y: -200 };

    /** @param {{x:number, y:number}} point */
    const setSpotlight = (point) => {
      gradient?.setAttribute('cx', String(Math.round(point.x * 10) / 10));
      gradient?.setAttribute('cy', String(Math.round(point.y * 10) / 10));
    };

    const scheduleSpotlight = () => {
      if (spotlightFrame || !gradient) return;
      spotlightFrame = requestAnimationFrame(() => {
        spotlightFrame = 0;
        const dx = spotlightTarget.x - spotlightCurrent.x;
        const dy = spotlightTarget.y - spotlightCurrent.y;
        if (Math.abs(dx) < 0.12 && Math.abs(dy) < 0.12) {
          spotlightCurrent.x = spotlightTarget.x;
          spotlightCurrent.y = spotlightTarget.y;
        } else {
          spotlightCurrent.x += dx * 0.32;
          spotlightCurrent.y += dy * 0.32;
          scheduleSpotlight();
        }
        setSpotlight(spotlightCurrent);
      });
    };

    /** @param {number} x @param {number} y */
    const moveSpotlight = (x, y) => {
      spotlightTarget.x = x;
      spotlightTarget.y = y;
      if (!spotlightVisible) {
        spotlightVisible = true;
        spotlightCurrent.x = x;
        spotlightCurrent.y = y;
        setSpotlight(spotlightCurrent);
        return;
      }
      scheduleSpotlight();
    };

    const hide = () => {
      tooltip.dataset.visible = 'false';
      tooltip.setAttribute('aria-hidden', 'true');
      tooltip.style.transform = 'translate(-9999px, -9999px)';
      if (spotlightFrame) cancelAnimationFrame(spotlightFrame);
      spotlightFrame = 0;
      spotlightVisible = false;
      spotlightTarget.x = -200;
      spotlightTarget.y = -200;
      spotlightCurrent.x = -200;
      spotlightCurrent.y = -200;
      setSpotlight(spotlightCurrent);
      if (activeCell) activeCell.removeAttribute('data-active');
      activeCell = null;
    };

    /** @param {number} clientX @param {number} clientY @param {EventTarget|null} target */
    const showAtPoint = (clientX, clientY, target) => {
      if (!canvas || !svg || scroller.classList.contains('is-dragging')) {
        hide();
        return;
      }
      const rect = svg.getBoundingClientRect();
      const view = svg.viewBox.baseVal;
      const x = view.x + (clientX - rect.left) * view.width / Math.max(1, rect.width);
      const y = view.y + (clientY - rect.top) * view.height / Math.max(1, rect.height);
      moveSpotlight(x, y);

      const targetCell = target instanceof Element ? target.closest('.heat[data-d]') : null;
      const cell = targetCell && canvas.contains(targetCell) ? targetCell : null;
      if (!cell) {
        hide();
        return;
      }
      if (activeCell !== cell) {
        activeCell?.removeAttribute('data-active');
        activeCell = cell;
        activeCell.setAttribute('data-active', 'true');
        if (label) label.textContent = 'tokens';
        if (date) date.textContent = cell.getAttribute('data-d') || '';
      }
      tooltip.dataset.visible = 'true';
      tooltip.setAttribute('aria-hidden', 'false');
      update();
    };

    function update() {
      if (!activeCell) return;
      if (!activeCell.isConnected) { hide(); return; }
      if (count) count.textContent = host.formatCompact(Number(activeCell.getAttribute('data-t') || 0));
      host.moveTooltip(tooltip, activeCell);
    }
    return { showAtPoint, hide, update };
  }

  const api = { create };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') Object.assign(window, { TokenMonitorHomeActivityHeatmap: api });
})();
