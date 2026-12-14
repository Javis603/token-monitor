// @ts-check
'use strict';

(function () {
  /** @typedef {{width: number, height: number, points: {x: number, y: number}[]}} Model */
  /** @typedef {{date: string, tokens: number, cost?: number|null, unpricedTokens?: number}} Daily */
  /**
   * @typedef {object} Host
   * @property {HTMLElement} panel
   * @property {(className: string) => HTMLElement} getTooltip
   * @property {(key: string) => string} t
   * @property {(tokens: number) => string} formatNumber
   * @property {(tokens: number) => string} formatCompact
   * @property {() => boolean} showExact
   * @property {(cost: Daily['cost'], unpricedTokens: Daily['unpricedTokens']) => string} formatCost
   */

  // Home keeps the chart mounted across pushes. Only the current chart owns
  // the shared tooltip, keyboard shortcuts and panel scroll listener.
  /** @param {Host} host */
  function create(host) {
    /** @type {ReturnType<typeof attach>|null} */
    let current = null;

    /** @param {HTMLElement|null} chart @param {Model} [model] @param {Daily[]} [points] */
    function bind(chart, model, points) {
      if (!chart || !model?.points.length || !points?.length) {
        current?.dispose();
        current = null;
      } else if (current?.chart === chart) {
        current.update(model, points);
      } else {
        current?.dispose();
        current = attach(host, chart, model, points);
      }
    }

    return { bind, hide: () => current?.hide() };
  }

  // Both templates are built by the Home renderer.
  /** @param {HTMLElement} root @param {string} selector */
  function part(root, selector) {
    return /** @type {HTMLElement} */ (root.querySelector(selector));
  }

  /** @param {Host} host @param {HTMLElement} chart @param {Model} model @param {Daily[]} points */
  function attach(host, chart, model, points) {
    const { panel, getTooltip, t, formatNumber, formatCompact, showExact, formatCost } = host;
    const document = panel.ownerDocument;
    const viewport = /** @type {Window} */ (document.defaultView);
    const homeModule = /** @type {HTMLElement} */ (chart.closest('.home-module'));
    homeModule.setAttribute('aria-keyshortcuts', 'ArrowLeft ArrowRight Home End');
    const svg = /** @type {SVGSVGElement} */ (chart.querySelector('.area-line'));
    const crosshair = part(chart, '.home-trend-crosshair');
    const marker = part(chart, '.home-trend-marker');
    const tooltip = getTooltip('home-trend-tooltip');
    tooltip.setAttribute('aria-live', 'polite');
    tooltip.setAttribute('aria-atomic', 'true');
    const count = part(tooltip, '[data-home-activity-tooltip-count]');
    count.setAttribute('aria-hidden', 'true');
    let exactCount = tooltip.querySelector('.token-number-reading');
    if (!exactCount) {
      exactCount = document.createElement('span');
      exactCount.className = 'token-number-reading';
      part(tooltip, '.home-activity-tooltip-row').insertBefore(exactCount, count);
    }
    const date = part(tooltip, '[data-home-activity-tooltip-date]');
    let cost = /** @type {HTMLElement|null} */ (tooltip.querySelector('.home-trend-tooltip-cost'));
    if (!cost) {
      cost = document.createElement('span');
      cost.className = 'home-trend-tooltip-cost';
      tooltip.insertBefore(cost, date);
    }
    /** @type {number|null} */
    let pointerX = null;
    let focused = false;
    let selected = -1;
    const dismiss = () => {
      chart.removeAttribute('data-active');
      homeModule.setAttribute('aria-label', t('home.activity'));
      tooltip.dataset.visible = 'false';
      tooltip.setAttribute('aria-hidden', 'true');
      tooltip.style.transform = 'translate(-9999px, -9999px)';
    };
    const hide = () => {
      pointerX = null;
      focused = false;
      dismiss();
    };
    /** @param {number} index */
    const select = (index) => {
      const rect = svg.getBoundingClientRect();
      if (!(rect.width > 0)) { hide(); return; }
      selected = index;
      const point = model.points[index];
      const daily = points[index];
      const left = `${point.x / model.width * 100}%`;
      crosshair.style.left = left;
      marker.style.left = left;
      marker.style.top = `${point.y / model.height * 100}%`;
      const exactTokens = formatNumber(daily.tokens);
      count.textContent = showExact() ? exactTokens : formatCompact(daily.tokens);
      exactCount.textContent = exactTokens;
      date.textContent = daily.date;
      const hasCost = daily.cost != null && Number.isFinite(Number(daily.cost));
      cost.textContent = hasCost || Number(daily.unpricedTokens) > 0
        ? formatCost(daily.cost, daily.unpricedTokens) : '';
      cost.hidden = !cost.textContent;
      homeModule.setAttribute('aria-label', `${t('home.activity')} · ${t('home.trend')} · ${exactTokens} tokens${cost.textContent ? ` · ${cost.textContent}` : ''} · ${daily.date}`);
      chart.setAttribute('data-active', 'true');
      tooltip.dataset.visible = 'true';
      tooltip.setAttribute('aria-hidden', 'false');
      const tipRect = tooltip.getBoundingClientRect();
      const anchorX = rect.left + point.x / model.width * rect.width;
      const anchorY = rect.top + point.y / model.height * rect.height;
      const pad = 6;
      const gap = 9;
      const xPos = Math.max(pad, Math.min(viewport.innerWidth - pad - tipRect.width, anchorX - tipRect.width / 2));
      const aboveY = anchorY - gap - tipRect.height;
      const yPos = Math.max(pad, Math.min(viewport.innerHeight - pad - tipRect.height,
        aboveY >= pad ? aboveY : anchorY + gap));
      tooltip.style.transform = `translate(${Math.round(xPos)}px, ${Math.round(yPos)}px)`;
    };
    /** @param {number} clientX */
    const showAt = (clientX) => {
      const rect = svg.getBoundingClientRect();
      if (!(rect.width > 0)) { hide(); return; }
      pointerX = clientX;
      const first = model.points[0].x;
      const last = model.points[model.points.length - 1].x;
      const x = (clientX - rect.left) / rect.width * model.width;
      select(last === first ? 0 : Math.max(0, Math.min(model.points.length - 1,
        Math.round((x - first) / (last - first) * (model.points.length - 1)))));
    };
    /** @param {PointerEvent} event */
    const onPointer = (event) => showAt(event.clientX);
    /** @param {FocusEvent} event */
    const onFocusIn = (event) => {
      if (event.target !== homeModule) return;
      focused = true;
      pointerX = null;
      select(selected < 0 ? points.length - 1 : selected);
    };
    /** @param {KeyboardEvent} event */
    const onKeyDown = (event) => {
      if (event.target !== homeModule) return;
      const index = event.key === 'ArrowLeft' ? Math.max(0, selected - 1)
        : event.key === 'ArrowRight' ? Math.min(points.length - 1, selected + 1)
          : event.key === 'Home' ? 0 : event.key === 'End' ? points.length - 1 : null;
      if (index === null) return;
      event.preventDefault();
      pointerX = null;
      focused = true;
      select(index);
    };
    /** @param {FocusEvent} event */
    const onFocusOut = (event) => {
      if (event.target !== homeModule) return;
      focused = false;
      if (pointerX == null) dismiss();
    };
    chart.addEventListener('pointerenter', onPointer);
    chart.addEventListener('pointermove', onPointer);
    chart.addEventListener('pointerleave', hide);
    homeModule.addEventListener('focusin', onFocusIn);
    homeModule.addEventListener('keydown', onKeyDown);
    homeModule.addEventListener('focusout', onFocusOut);
    panel.addEventListener('scroll', hide);

    function dispose() {
      hide();
      chart.removeEventListener('pointerenter', onPointer);
      chart.removeEventListener('pointermove', onPointer);
      chart.removeEventListener('pointerleave', hide);
      homeModule.removeEventListener('focusin', onFocusIn);
      homeModule.removeEventListener('keydown', onKeyDown);
      homeModule.removeEventListener('focusout', onFocusOut);
      panel.removeEventListener('scroll', hide);
      homeModule.removeAttribute('aria-keyshortcuts');
    }

    /** @param {Model} nextModel @param {Daily[]} nextPoints */
    function update(nextModel, nextPoints) {
      const date = points[selected]?.date;
      model = nextModel;
      points = nextPoints;
      selected = points.findIndex(point => point.date === date);
      if (selected < 0) selected = points.length - 1;
      if (pointerX != null) showAt(pointerX);
      else if (focused) select(selected);
    }
    return { chart, hide, dispose, update };
  }

  const api = { create };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') Object.assign(window, { TokenMonitorHomeTrendTooltip: api });
})();
