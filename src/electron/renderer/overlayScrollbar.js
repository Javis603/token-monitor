// @ts-check
'use strict';

(function expose(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) {
    Object.assign(root, { TokenMonitorOverlayScrollbar: api });
    const surfaces = document.currentScript?.getAttribute('data-surfaces');
    if (surfaces) api.mount(root, surfaces);
  }
})(typeof window !== 'undefined' ? window : null, function createApi() {
  const SELECTS = '.select-control-popup, .select-control-list';
  const PLUGIN_TABLE = '.tm-ui-table';
  const LEADERBOARD = '.leaderboard-json';
  const SURFACES = {
    widget: [
      SELECTS, PLUGIN_TABLE, LEADERBOARD, 'textarea', '.sync-content-dialog', '.stale-sources',
      '.view-switcher-menu', '.live-token-rate-card-body', '.settings-help-popover',
      '.app-update-popover', '.app-update-popover-body', '.tray-composer-popover',
      '.tray-composer-picker-list', '.appearance-color-picker', '.vendor-color-list',
      '.codex-login-output', '#diagnosticReportText', '.plugin-catalog-dialog-body',
      '.plugin-catalog-readme pre', '.plugin-catalog-readme table',
      '.plugin-page-actions .plugin-header-actions', '.plugin-author-settings .plugin-author-editor',
      '.plugin-menu', '.plugin-log-lines', '.plugin-main-content',
      '.notch-limits-composer .edge-dock-composer-rail'
    ].join(', '),
    dashboard: [
      SELECTS, PLUGIN_TABLE, LEADERBOARD, '.leaderboard-float', '.settings-help-popover',
      '.dash-device-menu', '.dash-trend-filter-options', '.dash-ledger', '.dash-work-list',
      '.dash-drawer-titles', '.dash-drawer-body', '.dash-settings',
      '.sm-results', '.sm-members', '.sm-device', '.sm-fleet-sort'
    ].join(', '),
    notch: `${PLUGIN_TABLE}, .notch-active-list, .notch-recent-list, system-meter .sm-fleet`,
    spend: '#spendTooltip .limit-detail-tooltip',
    plugin: `${SELECTS}, ${PLUGIN_TABLE}, #pageContent, .page-rich-viewport`,
    onboarding: SELECTS
  };
  const TOP_LAYER = '[popover]:popover-open, dialog[open]';
  const LAYER = '.tm-overlay-scrollbar-layer';
  const OPT_IN = 'tm-overlay-scroll';
  const AXES = /** @type {const} */ (['y', 'x']);
  /** @type {WeakMap<Document, Set<(root: Element) => void>>} */
  const mounted = new WeakMap();
  const TRACK_WIDTH = 10;
  const TRACK_INSET = 1;
  const END_GAP = 3;
  const MIN_THUMB = 20;
  const HIDE_DELAY = 800;

  /** @typedef {typeof AXES[number]} Axis */
  /** @typedef {{ left: number, top: number, right: number, bottom: number }} Edges */
  /** @typedef {NonNullable<ReturnType<typeof thumbGeometry>>} Thumb */
  /** @typedef {{ axis: Axis, box: Edges, thumb: Thumb, offsetBase: number }} TrackGeometry */
  /** @typedef {{ track: HTMLDivElement, thumb: HTMLDivElement, geometry: TrackGeometry }} Track */
  /** @typedef {{ element: HTMLElement, host?: Element, layer?: HTMLDivElement, tracks: Map<Axis, Track>, timer?: number, scrolled?: boolean }} Scroller */
  /** @typedef {{ scroller: Scroller, axis: Axis }} Hit */

  /** @param {number} value @param {number} max */
  function clamp(value, max) {
    return Math.min(max, Math.max(0, value));
  }

  /** Scroll sizes use the scroller's CSS pixels. Track sizes use viewport pixels.
   * @param {number} client @param {number} content @param {number} offset @param {number} length */
  function thumbGeometry(client, content, offset, length) {
    const range = content - client;
    if (client <= 0 || range <= 1 || length <= 0) return null;
    const size = Math.min(length, Math.max(MIN_THUMB, length * client / content));
    const travel = length - size;
    return { size, travel, range, offset: clamp(offset, range) / range * travel };
  }

  /** @param {Thumb} thumb @param {number} start @param {number} delta */
  function dragPosition(thumb, start, delta) {
    return thumb.travel ? clamp(start + delta * thumb.range / thumb.travel, thumb.range) : start;
  }

  /** @param {Element} element @param {HTMLElement} body */
  function layerHost(element, body) {
    return element.closest(TOP_LAYER) || body;
  }

  /** A fixed layer can be relative to a filtered or transformed popover.
   * Measure its actual origin and axes so zoom and transforms are counted once.
   * @param {Edges} box @param {DOMRect} layer */
  function toLayerBox(box, layer) {
    const x = 100 / layer.width;
    const y = 100 / layer.height;
    return {
      left: (box.left - layer.left) * x, top: (box.top - layer.top) * y,
      width: (box.right - box.left) * x, height: (box.bottom - box.top) * y
    };
  }

  /** @param {HTMLElement} element @param {DOMRect} rect */
  function clientBox(element, rect) {
    const scaleX = rect.width / (element.offsetWidth || rect.width || 1);
    const scaleY = rect.height / (element.offsetHeight || rect.height || 1);
    const left = rect.left + element.clientLeft * scaleX;
    const top = rect.top + element.clientTop * scaleY;
    return { left, top, right: left + element.clientWidth * scaleX, bottom: top + element.clientHeight * scaleY };
  }

  /** @param {typeof window} win @param {keyof typeof SURFACES | string} surfaces */
  function mount(win, surfaces) {
    const selector = SURFACES[/** @type {keyof typeof SURFACES} */ (surfaces)];
    if (!selector) return;
    const { document } = win;
    const { body } = document;
    const listeners = new AbortController();
    /** @type {Map<HTMLElement, Scroller>} */
    const scrollers = new Map();
    /** @type {Hit | undefined} */
    let hover;
    /** @type {(Hit & { id: number, point: number, start: number }) | undefined} */
    let drag;
    /** @type {HTMLElement | undefined} */
    let clickTarget;
    let frame = 0;

    /** @param {Scroller} scroller */
    function clearTimer(scroller) {
      win.clearTimeout(scroller.timer);
      scroller.timer = undefined;
    }

    /** @param {Scroller} scroller */
    function reveal(scroller) {
      if (!scroller.layer) return;
      clearTimer(scroller);
      scroller.layer.classList.add('is-visible');
      if (hover?.scroller !== scroller && drag?.scroller !== scroller) {
        scroller.timer = win.setTimeout(() => scroller.layer?.classList.remove('is-visible'), HIDE_DELAY);
      }
    }

    /** @param {Hit | undefined} hit */
    function setHover(hit) {
      if (hover?.scroller === hit?.scroller && hover?.axis === hit?.axis) return;
      const previous = hover;
      hover = hit;
      if (previous) {
        previous.scroller.tracks.get(previous.axis)?.track.classList.remove('is-hovered');
        reveal(previous.scroller);
      }
      if (hit) {
        hit.scroller.tracks.get(hit.axis)?.track.classList.add('is-hovered');
        reveal(hit.scroller);
      }
    }

    function endDrag() {
      if (!drag) return;
      const { scroller, axis, id } = drag;
      drag = undefined;
      if (scroller.element.hasPointerCapture(id)) scroller.element.releasePointerCapture(id);
      scroller.tracks.get(axis)?.track.classList.remove('is-dragging');
      reveal(scroller);
    }

    /** @param {Scroller} scroller */
    function removeLayer(scroller) {
      if (hover?.scroller === scroller) hover = undefined;
      if (drag?.scroller === scroller) endDrag();
      clearTimer(scroller);
      scroller.layer?.remove();
      scroller.layer = undefined;
      scroller.host = undefined;
      scroller.tracks.clear();
    }

    /** @param {Scroller} scroller */
    function unbind(scroller) {
      removeLayer(scroller);
      if (clickTarget === scroller.element) clickTarget = undefined;
      scroller.element.classList.remove(OPT_IN);
      observer.unobserve(scroller.element);
      scrollers.delete(scroller.element);
    }

    /** @param {Scroller} scroller @param {Element} host */
    function makeLayer(scroller, host) {
      const layer = document.createElement('div');
      layer.className = 'tm-overlay-scrollbar-layer';
      layer.setAttribute('aria-hidden', 'true');
      if (host !== body && host.matches(selector)) {
        // A popover can itself be the scroller. Give its paint-only layer a
        // separate top-layer entry, outside the children owned by the renderer.
        layer.setAttribute('popover', 'manual');
        let parent = layerHost(host.parentElement || body, body);
        while (parent !== body && parent.matches(selector)) parent = layerHost(parent.parentElement || body, body);
        parent.append(layer);
        layer.showPopover();
      } else {
        host.append(layer);
      }
      scroller.layer = layer;
      scroller.host = host;
      return layer;
    }

    /** @param {HTMLElement} element @param {Element} host @param {Edges} box */
    function clippedBox(element, host, box) {
      const clip = { left: 0, top: 0, right: win.innerWidth, bottom: win.innerHeight };
      for (let node = element; node !== host && node.parentElement;) {
        const ancestor = node.parentElement;
        node = ancestor;
        const { overflowX, overflowY } = win.getComputedStyle(ancestor);
        if (overflowX === 'visible' && overflowY === 'visible') continue;
        const bounds = clientBox(ancestor, ancestor.getBoundingClientRect());
        if (overflowX !== 'visible') {
          clip.left = Math.max(clip.left, bounds.left);
          clip.right = Math.min(clip.right, bounds.right);
        }
        if (overflowY !== 'visible') {
          clip.top = Math.max(clip.top, bounds.top);
          clip.bottom = Math.min(clip.bottom, bounds.bottom);
        }
      }
      return {
        left: Math.max(box.left, clip.left), top: Math.max(box.top, clip.top),
        right: Math.min(box.right, clip.right), bottom: Math.min(box.bottom, clip.bottom)
      };
    }

    /** @param {Scroller} scroller */
    function measure(scroller) {
      const { element } = scroller;
      const host = layerHost(element, body);
      // The exit transition can keep a closed popover rendered for one fade.
      if (element.closest('[popover], dialog')?.matches('[popover]:not(:popover-open), dialog:not([open])')) return;
      const style = win.getComputedStyle(element);
      if (style.pointerEvents === 'none' || !element.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return;
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const box = clientBox(element, rect);
      const clip = clippedBox(element, host, box);
      if (clip.right <= clip.left || clip.bottom <= clip.top) return;
      const vertical = /^(auto|scroll|overlay)$/.test(style.overflowY) && element.scrollHeight > element.clientHeight + 1;
      const horizontal = /^(auto|scroll|overlay)$/.test(style.overflowX) && element.scrollWidth > element.clientWidth + 1;
      // Keep the bottom corner available for the native textarea resize grip.
      const resizable = element.tagName === 'TEXTAREA' && style.resize !== 'none';
      const tracks = AXES.flatMap(axis => {
        const y = axis === 'y';
        if (y ? !vertical : !horizontal) return [];
        const edge = (y ? box.right : box.bottom) - TRACK_INSET;
        if (edge > (y ? clip.right : clip.bottom)) return [];
        const start = (y ? clip.top : clip.left) + END_GAP;
        const corner = resizable || (y ? horizontal : vertical);
        const end = (y ? clip.bottom : clip.right) - END_GAP - (corner ? TRACK_WIDTH : 0);
        const client = y ? element.clientHeight : element.clientWidth;
        const content = y ? element.scrollHeight : element.scrollWidth;
        const offsetBase = !y && style.direction === 'rtl' ? content - client : 0;
        const thumb = thumbGeometry(client, content, (y ? element.scrollTop : element.scrollLeft) + offsetBase, end - start);
        if (!thumb) return [];
        const crossStart = Math.max(y ? clip.left : clip.top, edge - TRACK_WIDTH);
        if (edge <= crossStart) return [];
        const bounds = y
          ? { left: crossStart, top: start, right: edge, bottom: end }
          : { left: start, top: crossStart, right: end, bottom: edge };
        return [{ axis, box: bounds, offsetBase, thumb }];
      });
      return { host, tracks, color: style.getPropertyValue('--overlay-rgb') };
    }

    /** @param {Scroller} scroller @param {TrackGeometry} geometry @param {DOMRect} layerBox */
    function drawTrack(scroller, geometry, layerBox) {
      const { axis, box, thumb } = geometry;
      let part = scroller.tracks.get(axis);
      if (!part) {
        const track = document.createElement('div');
        track.className = 'tm-overlay-scrollbar-track';
        track.dataset.axis = axis;
        const pill = document.createElement('div');
        pill.className = 'tm-overlay-scrollbar-thumb';
        track.append(pill);
        scroller.layer?.append(track);
        part = { track, thumb: pill, geometry };
        scroller.tracks.set(axis, part);
      }
      part.geometry = geometry;
      const position = toLayerBox(box, layerBox);
      for (const key of /** @type {const} */ (['left', 'top', 'width', 'height'])) {
        part.track.style[key] = `${position[key]}px`;
      }
      const length = axis === 'y' ? box.bottom - box.top : box.right - box.left;
      part.thumb.style.setProperty('--tm-thumb-start', `${thumb.offset / length * 100}%`);
      part.thumb.style.setProperty('--tm-thumb-length', `${thumb.size / length * 100}%`);
    }

    function refresh() {
      frame = 0;
      for (const scroller of scrollers.values()) {
        if (!scroller.element.isConnected || !scroller.element.matches(selector)) unbind(scroller);
      }
      const layouts = [...scrollers.values()].map(scroller => ({ scroller, layout: measure(scroller) }));
      for (const { scroller, layout } of layouts) {
        const scrolled = scroller.scrolled;
        scroller.scrolled = false;
        if (!layout?.tracks.length) {
          removeLayer(scroller);
          continue;
        }
        const host = layout.host;
        // In-window reparenting can move a scroller into or out of a dialog.
        if (scroller.layer && (!scroller.layer.isConnected || scroller.host !== host)) removeLayer(scroller);
        const layer = scroller.layer || makeLayer(scroller, host);
        layer.style.setProperty('--overlay-rgb', layout.color);
        const rect = layer.getBoundingClientRect();
        if (!rect.width || !rect.height) {
          removeLayer(scroller);
          continue;
        }
        for (const [axis, part] of scroller.tracks) {
          if (layout.tracks.some(track => track.axis === axis)) continue;
          if (hover?.scroller === scroller && hover.axis === axis) setHover(undefined);
          if (drag?.scroller === scroller && drag.axis === axis) endDrag();
          part.track.remove();
          scroller.tracks.delete(axis);
        }
        for (const track of layout.tracks) drawTrack(scroller, track, rect);
        if (scrolled) reveal(scroller);
      }
    }

    function schedule() {
      if (!frame) frame = win.requestAnimationFrame(refresh);
    }

    /** @param {HTMLElement} element */
    function bind(element) {
      if (scrollers.has(element) || win.getComputedStyle(element).scrollbarWidth === 'none') return;
      const native = win.getComputedStyle(element, '::-webkit-scrollbar');
      if (native.display === 'none' || (native.width === '0px' && native.height === '0px')) return;
      scrollers.set(element, { element, tracks: new Map() });
      element.classList.add(OPT_IN);
      observer.observe(element);
    }

    const observer = new win.ResizeObserver(schedule);
    observer.observe(body);
    /** @param {Element} root */
    function discover(root) {
      if (root instanceof win.HTMLElement && root.matches(selector)) bind(root);
      root.querySelectorAll(selector).forEach(node => {
        if (node instanceof win.HTMLElement) bind(node);
      });
    }
    discover(body);
    const mutations = new win.MutationObserver(records => {
      let changed = false;
      for (const record of records) {
        const target = record.target instanceof win.Element ? record.target : record.target.parentElement;
        if (!target || target.closest(LAYER)) continue;
        if (record.type === 'childList') {
          const nodes = [...record.addedNodes, ...record.removedNodes];
          if (nodes.length && nodes.every(node => node instanceof win.Element && node.matches(LAYER))) continue;
          for (const node of record.addedNodes) {
            if (node instanceof win.Element && !node.matches(LAYER)) discover(node);
          }
        } else if (record.attributeName === 'class' || record.attributeName === 'id') {
          if (target instanceof win.HTMLElement && target.matches(selector)) bind(target);
        }
        changed = true;
      }
      if (changed) schedule();
    });
    mutations.observe(document.documentElement, {
      subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ['class', 'style', 'id', 'hidden', 'open', 'popover', 'src', 'data-reduce-motion']
    });

    /** @param {Element | null} target @param {number} x @param {number} y @returns {Hit | undefined} */
    function hitTrack(target, x, y) {
      // The original content remains the hit target for wheel and touch and
      // stays inside its own popover for native light-dismiss and focus.
      for (let node = target; node; node = node.parentElement) {
        const scroller = scrollers.get(/** @type {HTMLElement} */ (node));
        if (scroller) {
          for (const [axis, { geometry: { box } }] of scroller.tracks) {
            if (x >= box.left && x <= box.right && y >= box.top && y <= box.bottom) {
              return { scroller, axis };
            }
          }
        }
        if (node.matches(TOP_LAYER)) break;
      }
    }

    /** @param {Hit} hit @param {number} position */
    function setScroll(hit, position) {
      const { element, tracks } = hit.scroller;
      const geometry = tracks.get(hit.axis)?.geometry;
      if (geometry) {
        const value = position - geometry.offsetBase;
        if (hit.axis === 'y') element.scrollTop = value;
        else element.scrollLeft = value;
      }
    }

    const capture = { capture: true, signal: listeners.signal };
    /** @param {PointerEvent} event */
    function pointerMove(event) {
      if (event.pointerType === 'touch') return;
      if (drag?.id === event.pointerId) {
        const geometry = drag.scroller.tracks.get(drag.axis)?.geometry;
        if (geometry) {
          const point = drag.axis === 'y' ? event.clientY : event.clientX;
          setScroll(drag, dragPosition(geometry.thumb, drag.start, point - drag.point));
        }
      } else {
        setHover(hitTrack(/** @type {Element} */ (event.target), event.clientX, event.clientY));
      }
    }
    win.addEventListener('pointermove', pointerMove, capture);
    win.addEventListener('pointerover', pointerMove, capture);
    win.addEventListener('pointerout', event => {
      if (!event.relatedTarget) setHover(undefined);
    }, capture);
    win.addEventListener('pointerdown', event => {
      clickTarget = undefined;
      if (event.pointerType === 'touch' || event.button !== 0 || drag) return;
      const target = /** @type {Element} */ (event.target);
      const hit = hitTrack(target, event.clientX, event.clientY);
      if (!hit) return;
      const { scroller, axis } = hit;
      const part = scroller.tracks.get(axis);
      if (!part || !scroller.layer?.classList.contains('is-visible')) return;
      // The reveal strip overlaps content. Only the painted thumb can take a press.
      const bounds = part.thumb.getBoundingClientRect();
      const { clientX, clientY } = event;
      if (clientX < bounds.left || clientX > bounds.right || clientY < bounds.top || clientY > bounds.bottom) return;
      event.preventDefault();
      event.stopPropagation();
      scroller.element.setPointerCapture(event.pointerId);
      clickTarget = scroller.element;
      const point = axis === 'y' ? clientY : clientX;
      const start = (axis === 'y' ? scroller.element.scrollTop : scroller.element.scrollLeft) + part.geometry.offsetBase;
      drag = { ...hit, id: event.pointerId, point, start };
      part.track.classList.add('is-dragging');
      reveal(scroller);
    }, capture);
    for (const type of /** @type {const} */ (['pointerup', 'pointercancel', 'lostpointercapture'])) {
      win.addEventListener(type, event => {
        if (drag?.id === event.pointerId) {
          endDrag();
          const target = document.elementFromPoint(event.clientX, event.clientY);
          setHover(type === 'pointerup' ? hitTrack(target, event.clientX, event.clientY) : undefined);
        }
      }, capture);
    }
    win.addEventListener('click', event => {
      if (clickTarget && event.target === clickTarget && event.detail) {
        event.preventDefault();
        event.stopPropagation();
        clickTarget = undefined;
      }
    }, capture);
    // Editing a textarea changes scrollHeight without resizing it or mutating its DOM.
    win.addEventListener('input', event => {
      if (event.target instanceof win.HTMLElement && scrollers.has(event.target)) schedule();
    }, capture);
    win.addEventListener('scroll', event => {
      const scroller = scrollers.get(/** @type {HTMLElement} */ (event.target));
      if (scroller) scroller.scrolled = true;
      schedule();
    }, capture);
    win.addEventListener('beforetoggle', event => {
      if (event.newState !== 'closed' || !(event.target instanceof win.HTMLElement)) return;
      const scroller = scrollers.get(event.target);
      // A synchronous reopen can keep the same host while raising it above its manual layer.
      if (scroller?.host === event.target) {
        scroller.host = undefined;
        schedule();
      }
    }, capture);
    for (const type of ['toggle', 'resize', 'load', 'transitionend']) {
      win.addEventListener(type, event => {
        if (!(event.target instanceof win.Element && event.target.closest(LAYER))) schedule();
      }, capture);
    }
    win.addEventListener('blur', () => {
      endDrag();
      setHover(undefined);
    }, { signal: listeners.signal });
    /** @param {Element} [root] */
    function sync(root = body) {
      discover(root);
      schedule();
    }
    let syncers = mounted.get(document);
    if (!syncers) {
      syncers = new Set();
      mounted.set(document, syncers);
    }
    syncers.add(sync);
    schedule();
    return {
      sync,
      destroy() {
        syncers?.delete(sync);
        if (syncers && !syncers.size) mounted.delete(document);
        listeners.abort();
        mutations.disconnect();
        if (frame) win.cancelAnimationFrame(frame);
        for (const scroller of scrollers.values()) unbind(scroller);
        observer.disconnect();
      }
    };
  }

  /** Synchronously bind newly inserted scrollers before layout measurement.
   * @param {Element | null | undefined} root */
  function sync(root) {
    const syncers = root?.ownerDocument && mounted.get(root.ownerDocument);
    if (!syncers) return;
    for (const run of syncers) run(root);
  }

  return { mount, sync, thumbGeometry, dragPosition, layerHost, toLayerBox };
});
