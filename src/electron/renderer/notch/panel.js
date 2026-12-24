'use strict';

// The open top entry: a fixed-height panel with built-in and plugin pages, built from the
// cells the main process projects (limits, today, month, sessions, live rate)
// and the panel facts it adds (the last seven days). It shares the widget's
// typography and colours but owns its own layout; no card or list styles from
// the Edge Dock or the Home view are reused here.
(function exposeNotchPanel(root, factory) {
  const placements = typeof module === 'object' && module.exports ? require('../../../shared/plugins/placements') : root.TokenMonitorPluginPlacements;
  const api = factory(placements);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TokenMonitorNotchPanel = api;
})(typeof window !== 'undefined' ? window : null, function createNotchPanelApi(placements) {
  const scrollApi = (typeof module === 'object' && module.exports) ? require('./scrollGesture') : window.TokenMonitorNotchScroll;
  const { swipeDestination } = scrollApi;
  const domApi = typeof module === 'object' && module.exports ? require('../domReconcile') : window.TokenMonitorDomReconcile;
  // Logical points inside the zoomed panel. The band shares the camera row on
  // an attached shell and becomes the first row of a capsule.
  const PANEL_METRICS = Object.freeze({ band: 34, pages: 176, gap: 6, bottom: 18, padding: 24 });
  const PAGES = Object.freeze(['home', 'limits', 'sessions', 'breakdown']);
  // Plugin pages follow the fixed ones as `plugin:<pluginId>/<viewId>`.
  const PLUGIN_PAGE_PREFIX = 'plugin:';
  const LIMIT_COLUMNS = 3;
  const BREAKDOWN_ROWS = 4;

  // Content height the controller sizes the open shell from, in screen points.
  function panelContentHeight({ attached, zoom = 1 }) {
    const rows = PANEL_METRICS.gap + PANEL_METRICS.pages + PANEL_METRICS.bottom;
    return Math.ceil((attached ? rows : PANEL_METRICS.band + rows) * zoom);
  }

  // Top rows plus one remainder row, so the shares always sum to the total.
  function breakdownRows(entries, limit = BREAKDOWN_ROWS) {
    const rows = entries.filter((entry) => entry.tokens > 0);
    if (rows.length <= limit) return rows;
    const head = rows.slice(0, limit - 1);
    const rest = rows.slice(limit - 1).reduce((sum, entry) => sum + entry.tokens, 0);
    return [...head, { key: 'other', other: true, tokens: rest }];
  }

  function createNotchPanel({ document, window, el, t, state, bridge, shared }) {
    const { markNode, hasMask, providerLabel, limitProviderColor, formatTokens, formatCardTokens, formatBreakdownTokens, usageCostNode: usageCost, formatRate,
      appearance, prefersReducedMotion, readableColor = color => color, limitAccountTitle, overflowText, limitWindowsView, pluginHost = null, pluginContent = null } = shared;
    const pluginViews = window.TokenMonitorPluginViews;
    const presentation = window.TokenMonitorEdgeDockPresentation;
    const trayText = window.TokenMonitorTrayText;
    const balance = window.TokenMonitorLimitBalanceDisplay;
    const windowLabels = window.TokenMonitorLimitWindowLabels;
    const windowText = window.TokenMonitorLimitWindowText;
    const resetMotion = window.TokenMonitorLimitResetMotion;
    const sessionRows = window.TokenMonitorSessionRows;
    const sessionLive = window.TokenMonitorSessionLive;
    const { clientColors, modelColor } = window.TokenMonitorUsageCharts;
    const { CLIENT_LABELS } = window.TokenMonitorClientCatalog;
    const { activateOnPress } = window.TokenMonitorPressActivation;
    const homeOverview = window.TokenMonitorHomeOverview;
    const usageItems = window.TokenMonitorLimitUsageItems;
    const limitPresentation = window.TokenMonitorLimitProviderPresentation;

    const dom = domApi.create({ nodesFor: node => pluginContent?.nodesFor(node) || [] });
    const view = { page: 'home', limitPage: 0, breakdownPeriod: 'today', scrub: null, monthDate: null };
    const node = el('div', 'notch-panel');
    const band = el('div', 'notch-band');
    const leadTrack = el('div', 'notch-tabs');
    leadTrack.setAttribute('role', 'tablist');
    const leadPill = el('span', 'notch-tab-pill');
    leadTrack.append(leadPill);
    const leadRail = el('div', 'notch-tab-rail is-leading');
    leadRail.append(leadTrack);
    const trailTrack = el('div', 'notch-tabs');
    const trailPill = el('span', 'notch-tab-pill');
    trailTrack.append(trailPill);
    const trailRail = el('div', 'notch-tab-rail is-trailing');
    trailRail.append(trailTrack);
    const status = el('div', 'notch-status');
    const pluginMounts = new Map();
    const trailLane = el('div', 'notch-band-trailing');
    trailLane.append(trailRail, status);
    band.append(leadRail, el('div', 'notch-band-gap'), trailLane);
    // Pages fill the left lane first and continue right of the camera; only
    // when both sides are full does a track become a pager, stepped one slot
    // per press. Steps never change the selection or take focus.
    const stepBack = el('button', 'notch-tab-step is-back');
    const stepForward = el('button', 'notch-tab-step is-forward');
    for (const [button, path] of [[stepBack, 'M6.5 1.5 3 5l3.5 3.5'], [stepForward, 'M3.5 1.5 7 5 3.5 8.5']]) {
      button.type = 'button';
      button.tabIndex = -1;
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 10 10');
      svg.setAttribute('aria-hidden', 'true');
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      line.setAttribute('d', path);
      line.setAttribute('fill', 'none');
      line.setAttribute('stroke', 'currentColor');
      line.setAttribute('stroke-width', '1.6');
      line.setAttribute('stroke-linecap', 'round');
      line.setAttribute('stroke-linejoin', 'round');
      svg.append(line);
      button.append(svg);
    }
    activateOnPress(stepBack, () => stepWindow(-1));
    activateOnPress(stepForward, () => stepWindow(1));
    // A slot is a 34px tab plus the 2px gap; the track adds 2px of padding on
    // each side, so n slots occupy 36n + 2 and a pair of 16px step buttons
    // costs exactly one slot.
    const TAB_SLOT = 36;
    const STEP_SLOT = 18;
    // The pager window (start index into the segment) survives data pushes; it
    // re-centres on the selected page only when the page or the segment moved.
    let tabWindow = 0;
    let lastFitPage;
    let lastPagerKey = '';
    function stepWindow(delta) {
      tabWindow += delta;
      fitTabs();
    }
    function fitTabs() {
      // clientWidth is already in logical points: CSS zoom widens the layout
      // viewport it reports, while the 36px slot is counted in the same unit.
      const total = pageOrder.length;
      const L = leadRail.clientWidth > 0 ? Math.max(0, Math.floor((leadRail.clientWidth - 2) / TAB_SLOT)) : total;
      const T = trailRail.clientWidth > 0 ? Math.max(0, Math.floor((trailRail.clientWidth - 2) / TAB_SLOT)) : 0;
      let leadPages = [], trailPages = [], segment = null, k = 0, segmentTrack = null;
      if (total <= L) leadPages = [...pageOrder];
      else if (total <= L + T) { leadPages = pageOrder.slice(0, L); trailPages = pageOrder.slice(L); }
      else if (T >= 2) { leadPages = pageOrder.slice(0, L); segment = pageOrder.slice(L); k = T - 1; segmentTrack = trailTrack; }
      else { segment = [...pageOrder]; k = L >= 2 ? L - 1 : Math.max(1, L); segmentTrack = leadTrack; }
      // The step pair needs a whole slot of its own; a single-slot lead rail
      // shows one whole tab instead, and keyboard selection still pages it.
      const stepsShown = Boolean(segment) && (segmentTrack === trailTrack || L >= 2);
      if (segment) {
        const key = `${segmentTrack === trailTrack ? 'trail' : 'lead'}|${k}|${segment.join('|')}`;
        if (key !== lastPagerKey || view.page !== lastFitPage) {
          const index = Math.max(0, segment.indexOf(view.page));
          tabWindow = index - Math.floor((k - 1) / 2);
        }
        tabWindow = Math.max(0, Math.min(tabWindow, Math.max(0, segment.length - k)));
        lastPagerKey = key;
        if (segmentTrack === trailTrack) trailPages = segment.slice(tabWindow, tabWindow + k);
        else leadPages = segment.slice(tabWindow, tabWindow + k);
      } else {
        tabWindow = 0;
        lastPagerKey = '';
      }
      lastFitPage = view.page;
      const shown = new Set([...leadPages, ...trailPages]);
      for (const [page, button] of tabButtons) button.hidden = !shown.has(page);
      stepBack.hidden = stepForward.hidden = !stepsShown;
      stepBack.disabled = !stepsShown || tabWindow <= 0;
      stepForward.disabled = !stepsShown || tabWindow >= segment.length - k;
      // Leave stable tracks in place on data pushes: reparenting a focused
      // tab would blur it even when the resulting order is identical.
      const focused = document.activeElement;
      const leadChildren = [leadPill], trailChildren = [trailPill];
      if (segmentTrack === leadTrack) leadChildren.push(stepBack);
      leadChildren.push(...leadPages.map(page => tabButtons.get(page)));
      if (segmentTrack === leadTrack) leadChildren.push(stepForward);
      if (segmentTrack === trailTrack) trailChildren.push(stepBack);
      trailChildren.push(...trailPages.map(page => tabButtons.get(page)));
      if (segmentTrack === trailTrack) trailChildren.push(stepForward);
      leadChildren.push(...[...tabButtons.values()].filter(button => button.hidden));
      if (!segmentTrack) leadChildren.push(stepBack, stepForward);
      for (const [track, children] of [[leadTrack, leadChildren], [trailTrack, trailChildren]]) {
        const current = [...track.children];
        if (current.length !== children.length || children.some((child, index) => current[index] !== child)) track.append(...children);
      }
      // An empty trailing track would still paint its padded fill beside the camera.
      trailTrack.hidden = trailChildren.length === 1;
      if (focused && tabButtons.get(focused.dataset?.page) === focused && !focused.hidden && document.activeElement !== focused) focused.focus({ preventScroll: true });
      const owned = trailPages.map((page) => tabButtons.get(page).id).filter(Boolean).join(' ');
      if (owned) leadTrack.setAttribute('aria-owns', owned); else leadTrack.removeAttribute('aria-owns');
      stepBack.setAttribute('aria-label', t('settings.notch.previousPage'));
      stepForward.setAttribute('aria-label', t('settings.notch.nextPage'));
      syncPill(leadPill, leadPages.indexOf(view.page), segmentTrack === leadTrack && stepsShown ? STEP_SLOT : 0);
      syncPill(trailPill, trailPages.indexOf(view.page), segmentTrack === trailTrack && stepsShown ? STEP_SLOT : 0);
      const selected = tabButtons.get(view.page);
      const entry = selected && !selected.hidden ? selected : tabButtons.get(leadPages[0] || trailPages[0]);
      for (const button of tabButtons.values()) button.tabIndex = button === entry ? 0 : -1;
    }
    // Across the camera, position the incoming pill while it is hidden and
    // retain its opacity transition. Local moves keep the existing spring.
    function syncPill(pill, index, offset) {
      if (index < 0) { pill.classList.add('is-off'); return; }
      const wasOff = pill.classList.contains('is-off');
      if (wasOff) pill.style.transitionProperty = 'opacity';
      pill.style.transform = `translateX(${index * TAB_SLOT + offset}px)`;
      if (wasOff) { void pill.offsetWidth; pill.style.transitionProperty = ''; }
      pill.classList.remove('is-off');
    }
    const pages = el('div', 'notch-pages');
    // The fixed pages first, then any plugin pages the user placed here.
    let pageOrder = [...PAGES];
    const pageNodes = new Map();
    const tabButtons = new Map();
    const TAB_ICONS = {
      home: 'home', limits: 'limits', sessions: 'session', breakdown: 'model'
    };
    const domId = (page) => encodeURIComponent(page);
    function pluginPageState(page) {
      return pluginHost?.state('notch', page.slice(PLUGIN_PAGE_PREFIX.length));
    }
    function pluginIconMetadata(page) {
      const ref = page.slice(PLUGIN_PAGE_PREFIX.length);
      return pluginPageState(page) || payload?.panel?.pluginCatalog?.[ref] || { icon: 'dot' };
    }
    function pageTitle(page) {
      if (!page.startsWith(PLUGIN_PAGE_PREFIX)) return t(`notch.tab.${page}`);
      const ref = page.slice(PLUGIN_PAGE_PREFIX.length);
      return pluginPageState(page)?.title || payload?.panel?.pluginCatalog?.[ref]?.title || t('notch.tab.plugin');
    }
    function addPage(page) {
      const isPlugin = page.startsWith(PLUGIN_PAGE_PREFIX);
      const pageNode = el('section', `notch-page notch-page-${isPlugin ? 'plugin' : page}`);
      pageNode.dataset.page = page;
      pageNode.setAttribute('role', 'tabpanel');
      pageNode.id = `notch-page-${domId(page)}`;
      pageNode.setAttribute('aria-labelledby', `notch-tab-${domId(page)}`);
      pages.append(pageNode);
      pageNodes.set(page, pageNode);
      const button = el('button', `notch-tab${isPlugin ? ' notch-tab-plugin' : ''}`);
      button.type = 'button';
      button.dataset.page = page;
      button.setAttribute('role', 'tab');
      button.id = `notch-tab-${domId(page)}`;
      button.setAttribute('aria-controls', pageNode.id);
      const icon = isPlugin ? el('span', 'notch-tab-plugin-icon') : el('span', `view-switcher-icon view-icon-${TAB_ICONS[page]}`);
      icon.setAttribute('aria-hidden', 'true');
      button.append(icon, el('span', 'notch-tab-badge'));
      activateOnPress(button, () => selectPage(page));
      tabButtons.set(page, button);
      leadTrack.append(button);
    }
    for (const page of PAGES) addPage(page);
    node.append(band, pages);
    // Placed plugin pages arrive with each push; a page whose plugin went away
    // is removed, and the panel falls back to Home if it was showing.
    function syncPluginPages(refs, builtins, order) {
      const wanted = (Array.isArray(refs) && pluginHost ? refs : []).map((ref) => `${PLUGIN_PAGE_PREFIX}${ref}`);
      const selectedBuiltins = Array.isArray(builtins) ? PAGES.filter(page => builtins.includes(page)) : PAGES;
      const next = placements.orderNotchPages([...selectedBuiltins, ...wanted], order);
      if (next.join('|') === pageOrder.join('|')) return;
      dropGesture();
      clearPageMotion();
      for (const page of pageOrder) {
        if (next.includes(page) || PAGES.includes(page)) continue;
        releasePluginPage(page);
        pageNodes.get(page)?.remove();
        tabButtons.get(page)?.remove();
        pageNodes.delete(page);
        tabButtons.delete(page);
        pageKeys.delete(page);
      }
      for (const page of wanted) if (!pageNodes.has(page)) addPage(page);
      pageOrder = next;
      fitTabs();
      if (!pageOrder.includes(view.page)) { releasePluginPage(view.page); view.page = pageOrder[0] || ''; }
    }
    for (const track of [leadTrack, trailTrack]) track.addEventListener('keydown', (event) => {
      if (!pageOrder.length) return;
      const focusedPage = event.target?.closest?.('.notch-tab')?.dataset.page;
      const current = pageOrder.indexOf(pageOrder.includes(focusedPage) ? focusedPage : view.page);
      const index = event.key === 'Home' ? 0 : event.key === 'End' ? pageOrder.length - 1
        : event.key === 'ArrowRight' ? (current + 1) % pageOrder.length
          : event.key === 'ArrowLeft' ? (current + pageOrder.length - 1) % pageOrder.length : -1;
      if (index < 0) return;
      event.preventDefault();
      const page = pageOrder[index];
      selectPage(page);
      // fitTabs re-centred the pager window on the new selection, so its
      // button is visible whichever track it landed in.
      tabButtons.get(page)?.focus({ preventScroll: true });
    });

    let payload = null;
    let pageKeys = new Map();
    let sessionScroll = { active: 0, recent: 0 };
    let enteringTimer = null;
    let fitHomeFuel = () => {};
    const numberAnimation = window.TokenMonitorTokenNumberAnimation;
    const rolls = new Map();
    const rollFormats = new WeakMap();
    let statusKey = '';
    const windowPages = new Map();

    function settleRolls() {
      for (const held of rolls.values()) { clearTimeout(held.timer); held.settle(); }
      rolls.clear();
    }

    // Live figures keep the widget's rolling digits across page rebuilds: the
    // previous node's glyphs are captured before the page is replaced.
    function captureRolls(pageNode) {
      const snapshot = new Map();
      for (const node of pageNode.querySelectorAll('[data-roll-key]:not([data-pv-roll])')) {
        snapshot.set(node.dataset.rollKey, { text: node.dataset.rollText, value: numberAnimation.currentCountValue?.(node) ?? Number(node.dataset.rollValue), glyphs: numberAnimation.capture(node) });
      }
      settleRolls();
      return snapshot;
    }
    function playRolls(pageNode, snapshot) {
      if (prefersReducedMotion()) return;
      for (const node of pageNode.querySelectorAll('[data-roll-key]:not([data-pv-roll])')) {
        const previous = snapshot.get(node.dataset.rollKey);
        const next = node.textContent;
        if (!previous || previous.text === next || !/[0-9]/.test(previous.text) || !/[0-9]/.test(next)) continue;
        const value = Number(node.dataset.rollValue);
        let settle;
        if (numberAnimation.normalize(appearance().tokenNumberAnimation) === 'roll') {
          settle = numberAnimation.beginRoll(node, previous.text, next, !(value < previous.value), null, previous.glyphs);
        } else {
          settle = numberAnimation.beginCount(node, previous.value, value, rollFormats.get(node), { toText: next });
        }
        const timer = setTimeout(() => { settle(); rolls.delete(node); }, numberAnimation.duration);
        rolls.set(node, { settle, timer });
      }
    }
    function rolling(node, key, value, format = formatCardTokens) {
      node.dataset.rollKey = key;
      node.dataset.rollValue = String(value ?? '');
      node.dataset.rollText = node.textContent;
      rollFormats.set(node, format);
      return node;
    }

    function cell(id) {
      return (payload?.cells || []).find((entry) => entry.id === id) || null;
    }
    function providerCells() {
      return (payload?.cells || []).filter((entry) => entry.kind === 'provider');
    }
    function locale() {
      return state.locale || 'en';
    }
    function relativeAgo(value, nowMs = Date.now()) {
      const ms = Date.parse(value || '');
      if (!Number.isFinite(ms)) return '';
      const minutes = Math.round(Math.max(0, nowMs - ms) / 60000);
      if (minutes < 1) return t('edgeDock.agoNow');
      if (minutes < 60) return t('edgeDock.agoMinutes', { count: minutes });
      const hours = Math.round(minutes / 60);
      if (hours < 24) return t('edgeDock.agoHours', { count: hours });
      return t('edgeDock.agoDays', { count: Math.round(hours / 24) });
    }
    function clientLabel(id) {
      return CLIENT_LABELS[id] || providerLabel(id);
    }
    // The rail's own severity scale, so the panel and the collapsed alert agree.
    function severity(remaining) {
      const level = presentation.remainingSeverity(remaining);
      return level === 'critical' || level === 'low' ? level : '';
    }
    function clientColor(id) {
      return readableColor(clientColors[id] || limitProviderColor(id) || clientColors.default);
    }
    function mark(id, className = '') {
      const node = markNode(id);
      if (className) node.classList.add(className);
      return node;
    }
    function text(className, value, title) {
      const node = el('span', className, value);
      if (title) node.setAttribute('aria-label', title);
      return node;
    }
    function fitTokenFigure(number, size) {
      number.style.fontSize = `${size}px`;
      if (number.clientWidth > 0 && number.scrollWidth > number.clientWidth) {
        number.style.fontSize = `${Math.max(18, Math.floor(size * number.clientWidth / number.scrollWidth))}px`;
      }
    }

    // ---- Band -----------------------------------------------------------------

    // A plugin page is mounted only while selected, so the plugin samples
    // nothing for a page the user is not looking at.
    function unmountPluginPage(page) {
      const mount = pluginMounts.get(page);
      if (mount) {
        pluginMounts.delete(page);
        mount.headerActions.remove();
        pluginHost?.unmount?.(mount.body);
      }
    }
    function releasePluginPage(page) {
      if (!page?.startsWith(PLUGIN_PAGE_PREFIX)) return;
      unmountPluginPage(page);
      pageNodes.get(page)?.replaceChildren();
      pageKeys.delete(page);
      pluginHost?.refreshDemand();
    }

    function commitPage(page) {
      const previous = pageOrder.indexOf(view.page);
      settleRolls();
      stopTitleReading();
      if (view.scrub || view.monthDate) pageKeys.delete('home');
      view.scrub = null; view.monthDate = null;
      releasePluginPage(view.page);
      view.page = page;
      bridge.setLimitsDemand?.(shown && ['home', 'limits'].includes(page));
      for (const [name, pageNode] of pageNodes) {
        pageNode.classList.toggle('is-before', pageOrder.indexOf(name) < pageOrder.indexOf(page));
      }
      pages.dataset.direction = pageOrder.indexOf(page) > previous ? 'forward' : 'back';
      paintTabs();
      renderPage(page);
    }

    let gesture = null;
    let shown = true;
    function clearPageMotion() {
      for (const pageNode of pageNodes.values()) {
        pageNode.style.opacity = '';
        pageNode.style.transform = '';
        pageNode.style.filter = '';
      }
      if (pages.classList.contains('is-handoff')) {
        // CSS transitions resume only after resting styles are committed.
        void pages.offsetWidth;
        pages.classList.remove('is-handoff');
        for (const pill of [leadPill, trailPill]) { pill.style.transition = ''; pill.style.opacity = ''; }
      }
    }
    function dropGesture() {
      gesture = null;
      for (const page of pageOrder) if (page !== view.page) releasePluginPage(page);
      const strip = node.querySelector('.notch-limits');
      strip?.classList.remove('is-handoff');
    }
    function selectPage(page) {
      if (!pageOrder.includes(page) || view.page === page) return;
      dropGesture();
      clearPageMotion();
      commitPage(page);
    }
    // An empty page must not overwrite the last scroll positions.
    function captureSessionScroll(pageNode) {
      if (pageNode.childElementCount) {
        sessionScroll = {
          active: pageNode.querySelector('.notch-active-list')?.scrollTop || 0,
          recent: pageNode.querySelector('.notch-recent-list')?.scrollTop || 0
        };
      }
      return sessionScroll;
    }
    function dropHiddenPages() {
      for (const [page, pageNode] of pageNodes) {
        if (page === view.page) continue;
        if (page === 'sessions') captureSessionScroll(pageNode);
        dom.clear(pageNode);
        pageKeys.delete(page);
      }
    }
    function showDrag(origin, target, amount) {
      if (origin === target) amount = 0;
      const travel = Math.min(1, Math.abs(amount));
      pages.classList.add('is-handoff');
      pageOrder.forEach((page, index) => {
        const pageNode = pageNodes.get(page);
        const shift = index === origin ? -amount : Math.sign(target - origin) * (1 - travel);
        pageNode.style.opacity = index === origin || index === target ? '1' : '0';
        pageNode.style.transform = `translateX(${shift * gesture.pageStep}px)`;
        pageNode.style.filter = 'none';
      });
      placeTabs(origin + (target - origin) * travel, { track: true });
    }
    // Tab springs are disabled during native tracking.
    function placeTabs(position) {
      const clamped = Math.max(0, Math.min(pageOrder.length - 1, position));
      const from = Math.floor(clamped), to = Math.ceil(clamped), fraction = clamped - from;
      for (const [track, pill] of [[leadTrack, leadPill], [trailTrack, trailPill]]) {
        const buttons = [...track.children].filter(child => child.classList.contains('notch-tab') && !child.hidden);
        const a = buttons.indexOf(tabButtons.get(pageOrder[from]));
        const b = buttons.indexOf(tabButtons.get(pageOrder[to]));
        const offset = stepBack.parentNode === track && !stepBack.hidden ? STEP_SLOT : 0;
        pill.style.transition = 'none';
        if (a < 0 && b < 0) { pill.classList.add('is-off'); continue; }
        const index = a >= 0 && b >= 0 ? a + (b - a) * fraction : a >= 0 ? a : b;
        pill.style.transform = `translateX(${index * TAB_SLOT + offset}px)`;
        pill.style.opacity = String(a >= 0 && b >= 0 ? 1 : a >= 0 ? 1 - fraction : fraction);
        pill.classList.remove('is-off');
      }
    }

    function paintTabs() {
      leadTrack.setAttribute('aria-label', t('settings.notch.pages'));
      for (const [page, button] of tabButtons) {
        const selected = page === view.page;
        button.classList.toggle('is-selected', selected);
        button.setAttribute('aria-selected', String(selected));
        if (page.startsWith(PLUGIN_PAGE_PREFIX)) {
          const icon = button.querySelector('.notch-tab-plugin-icon');
          const metadata = pluginIconMetadata(page);
          const iconName = JSON.stringify([metadata.icon, metadata.identityIcon, metadata.presentation]);
          if (icon && icon.dataset.icon !== iconName && pluginViews) {
            icon.dataset.icon = iconName;
            icon.replaceChildren(pluginViews.navigationIcon(document, metadata, 15));
          }
        }
        button.setAttribute('aria-label', pageTitle(page));
      }
      fitTabs();
      for (const [page, pageNode] of pageNodes) {
        pageNode.classList.toggle('is-selected', page === view.page);
        pageNode.inert = page !== view.page;
        pageNode.setAttribute('aria-hidden', String(page !== view.page));
      }
      for (const [page, mount] of pluginMounts) mount.headerActions.hidden = page !== view.page || !shown;
      pluginHost?.refreshDemand();
    }

    // The reading is rebuilt only when its structure changes. Live samples
    // update the existing button in place, so keyboard focus survives pushes.
    function paintStatus() {
      const rate = cell('stat:liveRate');
      const waiting = presentation.waitingSessionSummary(cell('stat:sessions')?.sessions || []).count;
      tabButtons.get('sessions').classList.toggle('has-badge', waiting > 0);
      const key = JSON.stringify([Boolean(rate), payload?.refreshEnabled, state.appearanceKey, state.locale]);
      const structureChanged = statusKey !== key;
      if (structureChanged) {
        statusKey = key;
        status.replaceChildren();
        if (rate) {
          const reading = el('button', 'notch-rate');
          reading.type = 'button';
          const icon = el('span', 'notch-rate-icon');
          icon.setAttribute('aria-hidden', 'true');
          const probe = el('span', 'notch-rate-probe');
          // Compact rounding and unit transitions can add a glyph (99,999
          // becomes 100.0K). Measure the envelope, including localized units.
          for (const boundary of [0.01, 0.99, 999, 9999, 88888, 99999, 999999, 9999999, 99999999, 999999999]) probe.append(text('', formatRate(boundary)));
          probe.setAttribute('aria-hidden', 'true');
          reading.append(icon, text('notch-rate-value', ''), text('notch-rate-unit', ''), probe);
          activateOnPress(reading, () => bridge.toggleRateMode());
          status.append(reading);
        }
        if (payload?.refreshEnabled) {
          if (status.childElementCount) status.append(el('span', 'notch-status-rule'));
          status.append(shared.ensureRefreshButton());
        }
      }
      const reading = status.querySelector('.notch-rate');
      if (!rate || !reading) { if (structureChanged) reserveStatus(); return; }
      const hasSample = Number.isFinite(rate.rate);
      const idle = !hasSample || rate.idle === true;
      const value = hasSample ? formatRate(rate.rate) : '—';
      const unit = t(rate.rateMode === 'burn' ? 'edgeDock.rate.burnUnit' : 'edgeDock.rate.speedUnit');
      reading.classList.toggle('is-idle', idle);
      reading.querySelector('.notch-rate-value').textContent = value;
      const unitNode = reading.querySelector('.notch-rate-unit');
      const unitChanged = unitNode.textContent !== unit;
      unitNode.textContent = unit;
      const description = `${t(!hasSample ? 'edgeDock.rate.noSample' : idle ? 'edgeDock.rate.idle' : 'edgeDock.rate.live')} · ${t('notch.rateToggle')}`;
      reading.setAttribute('aria-label', `${value} ${unit} · ${description}`);
      if (structureChanged || unitChanged) reserveStatus();
    }

    // Reserve compact-format rounding boundaries up front so normal rate changes do not
    // squeeze the trailing rail mid-paint; the probe is absolutely positioned
    // so it measures the upper bound without growing the status itself.
    function reserveStatus() {
      status.style.minWidth = '';
      const probe = status.querySelector('.notch-rate-probe');
      const value = [...status.querySelectorAll('.notch-rate-value')].find(node => !node.classList.contains('notch-rate-probe'));
      const reserve = probe && value ? status.offsetWidth + Math.max(0, probe.offsetWidth - value.offsetWidth) : NaN;
      if (!Number.isFinite(reserve) || reserve <= 0) return;
      status.style.minWidth = `${Math.ceil(reserve)}px`;
      fitTabs();
    }

    // ---- Home -----------------------------------------------------------------

    function weekModel(nowMs) {
      const week = payload?.panel?.week || { days: [], todayClients: [] };
      const today = cell('stat:today');
      const days = week.days.map((day, index) => {
        const last = index === week.days.length - 1;
        return { ...day, tokens: last && today?.available ? today.totalTokens : day.tokens,
          costUsd: last && today?.available ? today.costUsd : day.costUsd,
          unpricedTokens: last && today?.available ? today.unpricedTokens || 0 : day.unpricedTokens || 0, today: last };
      });
      const max = Math.max(1, ...days.map((day) => day.tokens || 0));
      const total = days.reduce((sum, day) => sum + (day.tokens || 0), 0);
      const cost = days.reduce((sum, day) => sum + (day.costUsd || 0), 0);
      return { days, max, total, cost, clients: week.todayClients || [], complete: week.complete, nowMs };
    }

    function quotaReadings(entry, nowMs = Date.now()) {
      return accountReadings(headlineRecord(entry), nowMs);
    }

    // An account's windows, led by its compact pick (Antigravity's tightest per
    // model group, Codex's canonical windows) in Home's shortest-cycle-first
    // order. The rest follow in the collector's order, so a third window is one
    // window page away.
    function orderedWindows(record) {
      const windows = limitWindows(record);
      const lead = new Set(limitPresentation.limitProviderCompactWindows(record, windows));
      const rank = (value) => homeOverview.compactWindowRank(record.provider, value);
      return [...windows.filter((value) => lead.has(value)).sort((a, b) => rank(a) - rank(b)),
        ...windows.filter((value) => !lead.has(value))];
    }

    function accountReadings(record, nowMs = Date.now()) {
      if (!record) return [];
      return orderedWindows(record).map((windowValue) => {
        const displayWindow = record.rememberedLocal === true
          ? limitPresentation.evaluateRememberedWindow(windowValue, record.windows, nowMs)
          : windowValue;
        const credits = balance.isCreditsWindow(displayWindow);
        const remaining = credits && record.provider === 'codex' && displayWindow.showMeter === false
          ? balance.creditsMeterPercent(record, displayWindow, { inferBalance: false })
          : trayText.remainingPercent(displayWindow, record);
        return { window: displayWindow, record, remaining: remaining === null ? null : Math.round(remaining), credits, nowMs };
      });
    }

    function percentText(remaining) {
      if (remaining === null) return '—';
      return `${appearance().showLimitUsed ? 100 - remaining : remaining}%`;
    }

    function homeNowRow(nowMs) {
      const sessions = cell('stat:sessions')?.sessions || [];
      const states = sessions.map((row) => presentation.sessionActivityState(row, nowMs));
      const activeIndex = states.findIndex((stateName) => stateName === 'running');
      const waitingCount = states.filter((stateName) => stateName === 'waiting').length;
      const index = activeIndex >= 0 ? activeIndex : states.findIndex((stateName) => stateName === 'waiting');
      const row = index >= 0 ? sessions[index] : sessions[0];
      const wrap = el('div', 'notch-now');
      if (!row) {
        wrap.classList.add('is-empty');
        wrap.append(text('notch-now-empty', t('notch.noSessions')));
        return wrap;
      }
      const live = index >= 0;
      const running = live && states[index] === 'running';
      wrap.classList.toggle('is-live', live);
      wrap.style.setProperty('--notch-accent', clientColor(row.client));
      const body = el('div', 'notch-now-body');
      body.append(sessionHeading(row, 'notch-now-title'));
      const meta = el('div', 'notch-now-meta');
      if (running) meta.append(wave());
      if (!running && live) meta.append(text('notch-waiting-note', t('notch.waiting')));
      appendSessionMetadata(meta, row, nowMs, { live, running, showCache: true });
      const extra = (running ? waitingCount : Math.max(0, waitingCount - 1));
      if (extra > 0) meta.append(text('notch-waiting-note', t('notch.moreWaiting', { count: extra })));
      body.append(meta);
      const value = el('div', 'notch-now-value');
      const tokens = sessionTokens(row, 'notch-now-tokens', false);
      tokens.setAttribute('aria-label', `${t(live ? 'notch.thisSession' : 'notch.lastSession')} · ${formatCardTokens(row.totalTokens)}`);
      value.append(tokens);
      const status = sessionStatus(row, nowMs);
      if (status) value.append(status);
      wrap.append(body, value);
      return wrap;
    }

    function homeFuel(nowMs) {
      const row = el('div', 'notch-fuel');
      const allProviders = providerCells();
      const label = t(appearance().showLimitUsed ? 'notch.limitsUsed' : 'notch.limitsLeft');
      row.setAttribute('role', 'group');
      row.setAttribute('aria-label', label);
      const items = [];
      for (const entry of allProviders) {
        const readings = quotaReadings(entry, nowMs).slice(0, 2);
        if (!readings.length) continue;
        const item = el('span', 'notch-fuel-item');
        item.dataset.key = entry.id;
        item.setAttribute('aria-label', `${providerLabel(entry.provider)} · ${label}`);
        item.append(markNode(entry.provider, null, false, { limit: true }));
        readings.forEach((reading, index) => {
          if (index) item.append(text('notch-fuel-dot', '·'));
          const unlimitedCredits = reading.credits && entry.provider === 'codex'
            && String(reading.window.detail || '').toLowerCase() === 'unlimited';
          const readingText = reading.credits
            ? (unlimitedCredits ? t('settings.thirdparty.unlimited') : balance.formatCompactMoney(
                balance.creditsAmount(reading.record, reading.window),
                balance.creditsCurrency(reading.record, reading.window), appearance().compactTokenUnits, locale()))
            : percentText(reading.remaining);
          const value = text('notch-fuel-value', readingText);
          const tone = appearance().notchWarnColors === true ? severity(reading.remaining) : '';
          if (tone) value.dataset.tone = tone;
          item.append(value);
        });
        items.push(item);
      }
      const more = el('button', 'notch-fuel-more');
      more.type = 'button';
      more.setAttribute('aria-label', t('notch.tab.limits'));
      more.dataset.focusKey = 'home:limits';
      activateOnPress(more, () => selectPage('limits'));
      function show(count) {
        const target = dom.resolve(row);
        const children = items.slice(0, count).map(dom.resolve);
        const hidden = items.length - count;
        const button = dom.resolve(more);
        button.textContent = hidden > 0 ? `+${hidden}` : '';
        button.hidden = false;
        if (!items.length) children.push(text('notch-fuel-empty', t('notch.noLimits')));
        // Keep the keyed control connected through staging and every fit pass.
        dom.placeChildren(target, [...children, button]);
      }
      show(items.length);
      fitHomeFuel = () => {
        const target = dom.resolve(row);
        if (!(target.clientWidth > 0)) return;
        let count = items.length;
        show(count);
        const gap = parseFloat(window.getComputedStyle(target).columnGap) || 0;
        const fullWidth = items.reduce((sum, item) => sum + dom.resolve(item).offsetWidth, 0) + Math.max(0, items.length - 1) * gap;
        if (fullWidth <= target.clientWidth) { dom.resolve(more).hidden = true; return; }
        // Reserve the actual +N width as well as complete provider groups.
        while (count > 0 && target.scrollWidth > target.clientWidth) show(--count);
      };
      return row;
    }

    function renderHome(pageNode, nowMs) {
      const liveToday = cell('stat:today');
      const week = weekModel(nowMs);
      const selected = view.scrub && week.days.find(day => day.date === view.scrub.day.date && !day.today && day.tokens !== null);
      view.scrub = selected ? { day: selected, label: new Intl.DateTimeFormat(locale(), { weekday: 'narrow', timeZone: 'UTC' }).format(new Date(`${selected.date}T00:00:00Z`)) } : null;
      const today = selected ? { ...selected, totalTokens: selected.tokens, available: true } : liveToday;
      const left = el('div', 'notch-home-main');
      const kicker = el('div', 'notch-kicker-row');
      const label = text('notch-kicker', view.scrub ? view.scrub.label : t('notch.today'));
      kicker.classList.toggle('is-scrubbing', Boolean(view.scrub));
      const scrubDate = text('notch-scrub-date', selected ? `${Number(selected.date.slice(5, 7))}/${Number(selected.date.slice(8, 10))}` : '');
      kicker.append(label, scrubDate);
      const big = rolling(text('notch-big total-number', today?.available ? formatCardTokens(today.totalTokens) : '—'), 'today', today?.totalTokens);
      const cost = today?.available ? usageCost('notch-cost', today) : text('notch-cost', '');
      left.append(kicker, big, cost, homeNowRow(nowMs), homeFuel(nowMs));

      const right = el('div', 'notch-week');
      const head = el('div', 'notch-week-head');
      const monthName = new Intl.DateTimeFormat(locale(), { month: 'long', timeZone: 'UTC' });
      const currentMonth = new Intl.DateTimeFormat(locale(), { month: 'long' }).format(new Date(nowMs));
      const monthTitle = text('notch-week-title', view.monthDate ? monthName.format(new Date(`${view.monthDate}T00:00:00Z`)) : currentMonth);
      head.append(monthTitle, text('notch-week-caption', t('notch.last7')));
      const bars = el('div', 'notch-week-bars');
      const names = el('div', 'notch-week-names');
      const dates = el('div', 'notch-week-dates');
      const weekday = new Intl.DateTimeFormat(locale(), { weekday: 'narrow', timeZone: 'UTC' });
      week.days.forEach((day, index) => {
        const column = el('button', 'notch-day');
        column.type = 'button';
        column.dataset.focusKey = `day:${day.date}`;
        domApi.data(column, day);
        column.classList.toggle('is-today', day.today);
        column.style.setProperty('--i', index);
        const bar = el('div', 'notch-day-bar');
        bar.style.height = `${day.tokens ? Math.max(8, day.tokens / week.max * 100) : 0}%`;
        const clients = day.today ? week.clients : day.clients || [];
        if (clients.length) {
          for (const entry of clients) {
            const part = el('i');
            part.style.flex = String(entry.tokens);
            part.style.background = clientColor(entry.client);
            bar.append(part);
          }
          // Unattributed usage keeps its share, so tool colours are not stretched.
          const remainder = (day.tokens || 0) - clients.reduce((sum, entry) => sum + entry.tokens, 0);
          if (remainder > 0) {
            const part = el('i', 'is-unattributed');
            part.style.flex = String(remainder);
            bar.append(part);
          }
        }
        if (day.today && !clients.length) bar.classList.add('is-plain');
        column.append(bar);
        // A day without data keeps a small baseline mark, so it does not read as a quiet day.
        if (day.tokens === null) column.classList.add('is-unknown');
        column.setAttribute('aria-label', `${day.date} · ${day.tokens === null ? '—' : formatTokens(day.tokens)}`);
        column.addEventListener('pointerenter', event => {
          const day = domApi.data(event.currentTarget);
          if (day.today || day.tokens === null) { scrub(null, day.date); return; }
          scrub({ day, label: weekday.format(new Date(`${day.date}T00:00:00Z`)) });
        });
        column.addEventListener('focus', event => {
          const day = domApi.data(event.currentTarget);
          scrub(!day.today && day.tokens !== null ? { day, label: weekday.format(new Date(`${day.date}T00:00:00Z`)) } : null, day.date);
        });
        column.addEventListener('blur', () => scrub(null));
        bars.append(column);
        names.append(text(day.today ? 'is-today' : '', weekday.format(new Date(`${day.date}T00:00:00Z`))));
        dates.append(text(day.today ? 'is-today' : '', String(Number(day.date.slice(8, 10)))));
      });
      bars.addEventListener('pointerleave', () => scrub(null));
      const foot = el('div', 'notch-week-foot');
      // Keep the total plain; the shared info icon makes incomplete history
      // discoverable without turning the number itself into a hover target.
      const partial = week.complete === false || week.days.some((day) => day.tokens === null);
      const total = el('div', 'notch-week-summary');
      const weekTokens = text('notch-week-tokens notch-strong', formatTokens(week.total));
      weekTokens.setAttribute('aria-label', `${t('notch.totalUsage')}: ${weekTokens.textContent}`);
      total.append(weekTokens);
      if (partial) {
        const info = limitWindowsView.limitDetailInfoNode([{ full: t('notch.partialHistory') }], 'notch-week-info', t('notch.partialHistory'));
        info.querySelector('.limit-detail-tooltip').classList.add('is-centered');
        info.querySelector('.limit-detail-tooltip-trigger').dataset.focusKey = 'week:history-info';
        total.append(info);
      }
      foot.append(total);
      if (week.cost > 0 || week.days.some(day => day.unpricedTokens > 0)) {
        const cost = el('div', 'notch-week-summary notch-week-cost');
        const value = usageCost('notch-week-cost-value', { costUsd: week.cost, unpricedTokens: week.days.reduce((sum, day) => sum + day.unpricedTokens, 0) });
        value.setAttribute('aria-label', `${t('notch.totalCost')}: ${value.textContent}`);
        cost.append(value);
        foot.append(cost);
      }
      right.append(head, bars, names, dates, foot);
      if (!payload?.panel?.week?.available) right.classList.add('is-partial');

      function scrub(value, date = value?.day.date) {
        view.scrub = value;
        view.monthDate = date || null;
        renderPage('home', { force: true });
      }
      pageNode.replaceChildren(left, right);
      function fitBig() {
        fitTokenFigure(dom.resolve(big), 40);
      }
      fitBig();
      fitHomeFuel();
    }

    // ---- Limits ---------------------------------------------------------------

    // The headline may sit past the card's account cap, so it is looked up in
    // every record. A fallback only ever picks a visible account: the wider list
    // also holds accounts the user hid from this provider.
    function headlineRecord(entry) {
      const visible = (entry.accounts || []).map((account) => account.record).filter(Boolean);
      const headline = entry.headlineAccount
        ? [...visible, ...(entry.subscriptionAccounts || [])].find((record) => record && resetMotion.providerKey(record) === entry.headlineAccount)
        : null;
      return headline || visible.find((record) => record.status === 'ok') || visible[0] || null;
    }

    // Windows the user hid on the Limits page stay hidden here, before the
    // compact pick, exactly as Home and the Edge Dock card apply them.
    function limitWindows(record) {
      const options = { showCodexAdditionalLimits: appearance().showCodexAdditionalLimits };
      const hidden = appearance().limitProviderHiddenItems;
      return (record?.windows || []).filter((value) => value
        && !(record.provider === 'codex' && value.additional === true && options.showCodexAdditionalLimits === false)
        && !usageItems.isLimitWindowHidden(hidden, record.provider, value));
    }

    // One column per visible account, in the collector's order (as the Limits
    // view lists them), so a provider with several logins shows every one of
    // them rather than only its headline. A provider with nothing to report
    // keeps one column for its status.
    function limitColumns() {
      return providerCells().flatMap((entry) => {
        const records = (entry.accounts || []).map((account) => account.record).filter(Boolean);
        if (!records.length) return [{ entry, account: null, record: null, records, key: entry.id }];
        return (entry.accounts || []).filter((account) => account.record).map((account, index) => ({
          entry, account, record: account.record, records,
          key: `${entry.id}:${resetMotion.providerKey(account.record) || index}`
        }));
      });
    }

    function limitColumn({ entry, account, record, records, key }, nowMs) {
      const column = el('div', 'notch-limit');
      column.dataset.key = key;
      // The plan sits beside the name, as on the Limits view; fitLimitPlans()
      // moves it to the line below only where it would cut the name short.
      const head = el('div', 'notch-limit-head');
      const title = records.length > 1 ? '' : limitWindowsView.soleAccountTitle(record);
      const name = text('notch-limit-name', title || providerLabel(entry.provider));
      name.dataset.key = JSON.stringify(['notch', 'limits', key, 'name']);
      overflowText.bind(name);
      head.append(markNode(entry.provider, null, false, { limit: true }), name);
      const usable = record && (record.status === 'ok' || record.stale);
      // The Limits view's own plan text: Claude and Codex keep the plan in
      // accountLabel, which planLabel alone never sees.
      const plan = usable ? String(limitWindowsView.limitAccountPlan(record, { grouped: records.length > 1 }) || '').trim() : '';
      if (plan) head.append(text('notch-chip', plan));
      const sub = el('div', 'notch-limit-sub');
      if (records.length > 1) {
        const shown = limitAccountTitle(entry.provider, record, records.indexOf(record), records);
        const minimaxFallback = entry.provider === 'minimax' && !shown
          ? record?.source === 'oauth' ? (record.accountLabel || 'MiniMax Code')
            : record?.source === 'api' ? t('settings.minimax.accountFallback', {
              number: records.filter(value => value.source === 'api').indexOf(record) + 1
            }) : ''
          : '';
        const title = shown || minimaxFallback || (entry.provider !== 'minimax'
          ? t('settings.codex.nAccounts', { count: records.length }) : '');
        if (title) {
          const accountName = text('notch-limit-account', title, title);
          accountName.dataset.key = JSON.stringify(['notch', 'limits', key, 'account']);
          overflowText.bind(accountName);
          sub.append(accountName);
        }
        if (account?.active) {
          const live = text('notch-limit-active', '✓', t('limits.codex.activeAccountHint'));
          live.setAttribute('aria-label', t('limits.codex.activeAccountHint'));
          sub.append(live);
        }
      }
      // The Limits view's freshness reading, so an offline cached row says
      // Stale rather than passing for a fresh one.
      const freshness = record ? limitPresentation.limitProviderFreshness(record, { nowMs }) : null;
      if (freshness?.tone === 'stale') column.dataset.tone = 'stale';
      const rememberedText = freshness?.tone === 'cached'
        ? (() => {
            const age = limitPresentation.formatRememberedAge?.(record, t, { nowMs });
            return age ? t('limits.remembered.lastSeen', { age }) : t('limits.remembered.signedOutBadge');
          })()
        : '';
      if (records.length > 1) {
        // The Limits view's own word: its freshness line is English on every
        // locale, and the translated status tag belongs to Settings.
        if (freshness?.tone === 'stale') sub.append(text('notch-limit-stale', 'Stale', freshness.text));
        else if (freshness?.tone === 'cached') sub.append(text('notch-limit-stale', t('limits.remembered.signedOutBadge'), rememberedText));
      } else if (freshness) {
        sub.append(text('notch-limit-updated', freshness.tone === 'cached' ? rememberedText : freshness.text));
      }
      column.append(head, sub);
      // The column fits up to four windows, drawing them tighter as there are
      // more, so Command Code's grant or Antigravity's second group need no
      // page of their own. Only a longer list pages, three at a time beside
      // its page button.
      const allReadings = usable ? accountReadings(record, nowMs) : [];
      const perPage = allReadings.length > 4 ? 3 : 4;
      const windowCount = Math.ceil(allReadings.length / perPage);
      const windowPage = Math.min(windowPages.get(key) || 0, Math.max(0, windowCount - 1));
      const readings = allReadings.slice(windowPage * perPage, windowPage * perPage + perPage);
      const list = el('div', 'notch-limit-windows');
      list.dataset.count = String(Math.max(1, readings.length + (windowCount > 1 ? 1 : 0)));
      for (const reading of readings) {
        const row = el('div', 'notch-limit-window');
        row.dataset.key = JSON.stringify([reading.window.kind, reading.window.label]);
        const tone = appearance().notchWarnColors === true ? severity(reading.remaining) : '';
        if (tone) row.dataset.tone = tone;
        // Long labels (Antigravity's "Claude/GPT 5-hour") fade and scroll into
        // view on hover, as session titles do, instead of ending in an ellipsis.
        const label = text('notch-limit-label', windowLabels.limitWindowLabel(entry.provider, reading.window, t('notch.quota')));
        label.dataset.key = JSON.stringify(['notch', 'limits', key, 'window', windowPage, readings.indexOf(reading)]);
        overflowText.bind(label);
        const value = el('span', 'notch-limit-value');
        const description = windowText.limitWindowText(reading.record, reading.window, { showLimitUsed: appearance().showLimitUsed, formatCompact: formatTokens });
        const note = String(reading.window.detail || '').toLowerCase() === 'unlimited'
          ? t('settings.thirdparty.unlimited') : description.value || (reading.remaining === null ? reading.window.detail : '');
        // Money leads only where the Limits view leads with it: a balance with
        // no allowance. A grant measured against one reads as its percentage,
        // with the amounts on hover, as the Limits view prints them.
        if (description.detail) value.setAttribute('aria-label', description.detail);
        const creditsAmount = reading.credits && !description.percentLeads
          ? balance.creditsAmount(reading.record, reading.window) : null;
        if (creditsAmount !== null) {
          value.append(text('notch-limit-money', balance.formatCompactMoney(creditsAmount, balance.creditsCurrency(reading.record, reading.window),
            appearance().compactTokenUnits, locale())));
        } else if (note) {
          value.append(text('notch-limit-detail', note));
        } else {
          const shown = reading.remaining === null ? null : appearance().showLimitUsed ? 100 - reading.remaining : reading.remaining;
          value.append(text('notch-limit-number', shown === null ? '—' : String(shown)));
          if (shown !== null) value.append(text('notch-limit-percent', '%'));
        }
        // The Limits view's own boundary line: an expiring grant says Expires
        // and a mixed one Changes in, never a Reset that implies a refill.
        row.append(label, value, text('notch-limit-reset', limitPresentation.limitBoundaryText(reading.window, {
          unverifiedResetText: t('limits.remembered.resetPassedReady')
        })));
        list.append(row);
      }
      if (!readings.length) {
        const stale = record ? record.status === 'stale' : entry.status === 'stale';
        list.append(text('notch-limit-note', t(stale ? 'settings.limits.status.stale' : 'edgeDock.unavailable')));
      }
      column.append(list);
      if (windowCount > 1) {
        const more = el('button', 'notch-window-page', `${windowPage + 1} / ${windowCount}`);
        more.type = 'button';
        more.dataset.focusKey = `windows:${key}`;
        domApi.data(more, { key, windowCount });
        more.setAttribute('aria-label', `${providerLabel(entry.provider)} · ${t('notch.pageLabel', { page: (windowPage + 1) % windowCount + 1, count: windowCount })}`);
        activateOnPress(more, () => {
          const { key, windowCount } = domApi.data(dom.resolve(more));
          windowPages.set(key, ((windowPages.get(key) || 0) + 1) % windowCount);
          renderPage('limits', { force: true });
        });
        column.append(more);
      }
      return column;
    }

    const limitWheel = { sum: 0, stepped: false, timer: null };

    function limitPageWidth(strip) {
      const starts = strip.querySelectorAll('.is-page-start');
      return starts.length > 1 ? starts[1].offsetLeft - starts[0].offsetLeft : 0;
    }

    // A name that does not fit beside its plan keeps the full width; the plan
    // drops to the line below. Measured, so a short name keeps the chip up.
    let fitLimitPlans = () => {};

    function renderLimits(pageNode, nowMs) {
      const columns = limitColumns();
      const pageCount = Math.max(1, Math.ceil(columns.length / LIMIT_COLUMNS));
      view.limitPage = Math.min(view.limitPage, pageCount - 1);
      const strip = el('div', 'notch-limits');
      domApi.data(strip, { pageCount });
      strip.classList.toggle('is-paged', pageCount > 1);
      columns.forEach((column, index) => {
        const node = limitColumn(column, nowMs);
        if (index % LIMIT_COLUMNS === 0) node.classList.add('is-page-start');
        strip.append(node);
      });
      // Fillers complete the last page, and the tail spacer gives back the
      // peek, so every page - the last one too - can snap flush to the left.
      if (pageCount > 1) {
        for (let index = columns.length; index < pageCount * LIMIT_COLUMNS; index += 1) strip.append(el('div', 'notch-limit notch-limit-filler'));
        strip.append(el('div', 'notch-limits-tail'));
      }
      if (!columns.length) strip.append(text('notch-empty', t('notch.noLimits')));
      pageNode.replaceChildren(strip);
      fitLimitPlans = () => {
        for (const column of dom.resolve(strip).querySelectorAll('.notch-limit')) {
          const head = column.querySelector('.notch-limit-head');
          const name = column.querySelector('.notch-limit-name');
          const chip = column.querySelector('.notch-chip');
          if (!head || !name || !chip || !(name.clientWidth > 0)) continue;
          if (chip.parentNode !== head) head.append(chip);
          if (name.scrollWidth > name.clientWidth + 1) column.querySelector('.notch-limit-sub').append(chip);
        }
      };
      fitLimitPlans();
      const goTo = (index) => {
        const live = dom.resolve(strip);
        const page = Math.max(0, Math.min(domApi.data(live).pageCount - 1, index));
        live.scrollTo({ left: page * limitPageWidth(live), behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
      };
      const sync = () => {
        const live = dom.resolve(strip);
        const pageCount = domApi.data(live).pageCount;
        // A strip that is not laid out (the panel is closed) keeps its page.
        const width = limitPageWidth(live);
        if (width > 0) view.limitPage = Math.max(0, Math.min(pageCount - 1, Math.round(live.scrollLeft / width)));
        [...pageNodes.get('limits').querySelectorAll('.notch-pager button')].forEach((dot, index) => {
          dot.classList.toggle('is-selected', index === view.limitPage);
          dot.setAttribute('aria-pressed', String(index === view.limitPage));
        });
        live.classList.toggle('has-after', view.limitPage < pageCount - 1);
      };
      strip.addEventListener('scroll', sync, { passive: true });
      strip.addEventListener('wheel', (event) => {
        if (domApi.data(dom.resolve(strip)).pageCount <= 1) return;
        if (Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
        event.preventDefault();
        clearTimeout(limitWheel.timer);
        limitWheel.timer = setTimeout(() => { limitWheel.sum = 0; limitWheel.stepped = false; }, 180);
        if (limitWheel.stepped) return;
        limitWheel.sum += event.deltaY;
        if (Math.abs(limitWheel.sum) < 24) return;
        limitWheel.stepped = true;
        goTo(view.limitPage + Math.sign(limitWheel.sum));
      }, { passive: false });
      if (pageCount <= 1) return;
      const pager = el('div', 'notch-pager');
      for (let index = 0; index < pageCount; index += 1) {
        const dot = el('button');
        dot.type = 'button';
        dot.setAttribute('aria-label', t('notch.pageLabel', { page: index + 1, count: pageCount }));
        dot.dataset.focusKey = `limits:${index}`;
        dot.classList.toggle('is-selected', index === view.limitPage);
        dot.setAttribute('aria-pressed', String(index === view.limitPage));
        activateOnPress(dot, () => goTo(index));
        pager.append(dot);
      }
      pageNode.append(pager);
      strip.scrollLeft = view.limitPage * limitPageWidth(strip);
      sync();
    }

    // ---- Sessions -------------------------------------------------------------

    function sessionTitle(row) {
      return sessionRows.sessionTitleForDisplay(row) || row.projectLabel || String(row.sessionId || '').slice(0, 12) || '—';
    }

    function sessionHeading(row, className) {
      const heading = el('div', 'notch-session-heading');
      const title = text(className, sessionTitle(row));
      title.dataset.key = JSON.stringify(['notch', view.page, row.key || `${row.client}:${row.sessionId}`]);
      overflowText.bind(title);
      // The mark is a painted mask. Say the tool beside it, out of the visual
      // line, the same way the Edge Dock does. The meta row has no room for it.
      heading.append(mark(row.client), text('sr-only', `${clientLabel(row.client)} `), title);
      return heading;
    }

    function sessionTokens(row, className, compact = true) {
      const format = compact ? formatBreakdownTokens : formatCardTokens;
      return rolling(text(`${className} row-value notch-session-tokens`, format(row.totalTokens), formatCardTokens(row.totalTokens)),
        `session:${view.page}:${row.key || `${row.client}:${row.sessionId}`}`, row.totalTokens, format);
    }

    // The same status node the Home list and Edge Dock card draw.
    function sessionStatus(row, nowMs) {
      return sessionRows.sessionStatusNode(document, row, { prefix: 'notch-session', translate: t, view: limitWindowsView,
        showUsed: appearance().sessionContextMetric !== 'remaining', now: nowMs });
    }

    function sessionModelMetadata(row) {
      return sessionRows.sessionModelMetadataNode(document, row, {
        translate: t, view: limitWindowsView, formatTokens: formatBreakdownTokens,
        latestModelLabel: t('session.latestModel'),
        unattributedLabel: t('dashboard.tooltip.unclassified')
      });
    }

    function appendSessionMetadata(meta, row, nowMs, { live = false, running = false, showCache = false } = {}) {
      if (row.remoteDevice) meta.append(window.TokenMonitorDeviceIcons.sessionDeviceNode(document, row.remoteDevice, {
        settings: appearance(),
        bindOverflow: node => overflowText.bind(node)
      }));
      const description = el('span', 'session-compact-description');
      const model = sessionModelMetadata(row);
      if (model.childElementCount) description.append(model);
      const percent = showCache && !row.tokenDataUnavailable ? sessionRows.cacheHitLabel(row) : '';
      if (percent) {
        if (description.childElementCount) description.append(document.createTextNode(' · '));
        description.append(text('notch-session-cache-hit', `${running ? 'Cache ' : ''}${percent}`));
      }
      const shortAge = sessionRows.sessionAgeShort(row.lastUsedAt, nowMs);
      if (shortAge && (!live || shortAge !== '<1m')) {
        const age = text('notch-session-age', shortAge, relativeAgo(row.lastUsedAt, nowMs));
        age.setAttribute('role', 'img');
        if (description.childElementCount) description.append(document.createTextNode(' · '));
        description.append(age);
      }
      if (description.childElementCount) {
        overflowText.bind(description);
        meta.append(description);
      }
    }

    function activeRow(row, stateName, nowMs) {
      const node = el('div', `notch-active is-${stateName}`);
      node.dataset.key = row.key || `${row.client}:${row.sessionId}`;
      node.setAttribute('role', 'listitem');
      node.style.setProperty('--notch-accent', clientColor(row.client));
      const head = el('div', 'notch-active-head');
      head.append(sessionHeading(row, 'notch-active-title'), sessionTokens(row, 'notch-active-tokens', false));
      const meta = el('div', 'notch-active-meta');
      if (stateName === 'running') meta.append(wave());
      else meta.append(text('notch-pill', t('notch.waiting')));
      appendSessionMetadata(meta, row, nowMs, { live: true, running: stateName === 'running', showCache: true });
      const reading = el('div', 'notch-active-reading');
      reading.append(meta);
      const status = sessionStatus(row, nowMs);
      if (status) reading.append(status);
      node.append(head, reading);
      return node;
    }

    function renderSessions(pageNode, nowMs) {
      const sessions = cell('stat:sessions')?.sessions || [];
      const states = sessions.map((row) => presentation.sessionActivityState(row, nowMs));
      // The shared session projection already orders these rows. Partition the
      // columns without changing the relative order inside either one.
      const active = sessions.map((row, index) => ({ row, state: states[index] }))
        .filter((entry) => entry.state === 'running' || entry.state === 'waiting');
      const recent = sessions.filter((_row, index) => states[index] !== 'running' && states[index] !== 'waiting');
      const left = el('div', 'notch-sessions-active');
      const leftHead = el('div', 'notch-section-head');
      leftHead.append(text('notch-kicker', t('notch.active')), text('notch-section-count', active.length ? t('notch.activeCount', { count: active.length }) : ''));
      left.append(leftHead);
      let activeList;
      if (active.length) {
        activeList = el('div', 'notch-active-list');
        activeList.setAttribute('role', 'list');
        activeList.setAttribute('aria-label', t('notch.active'));
        activeList.tabIndex = 0;
        activeList.dataset.focusKey = 'active:list';
        for (const entry of active) activeList.append(activeRow(entry.row, entry.state, nowMs));
        left.append(activeList);
      } else {
        const empty = el('div', 'notch-sessions-empty');
        empty.append(text('notch-empty-title', t('notch.idle')));
        const time = relativeAgo(sessions[0]?.lastUsedAt, nowMs);
        if (time) empty.append(text('', t('notch.lastActive', { time })));
        left.append(empty);
      }
      const right = el('div', 'notch-sessions-recent');
      const rightHead = el('div', 'notch-section-head');
      rightHead.append(text('notch-kicker', t('notch.recent')));
      if (recent.length) rightHead.append(text('notch-section-count', String(recent.length)));
      right.append(rightHead);
      const list = el('div', 'notch-recent-list');
      list.setAttribute('role', 'list');
      list.setAttribute('aria-label', t('notch.recent'));
      if (recent.length) list.tabIndex = 0;
      list.dataset.focusKey = 'recent:list';
      for (const row of recent) {
        const line = el('div', 'notch-recent');
        line.dataset.key = row.key || `${row.client}:${row.sessionId}`;
        line.setAttribute('role', 'listitem');
        const body = el('div', 'notch-recent-body');
        const meta = el('span', 'notch-recent-meta');
        appendSessionMetadata(meta, row, nowMs);
        body.append(sessionHeading(row, 'notch-recent-title'), meta);
        const value = el('div', 'notch-recent-value');
        value.append(sessionTokens(row, 'notch-recent-tokens'));
        const status = sessionStatus(row, nowMs);
        if (status) value.append(status);
        line.append(body, value);
        list.append(line);
      }
      if (!recent.length) list.append(text('notch-empty', t('notch.noSessions')));
      right.append(list);
      pageNode.replaceChildren(left, el('div', 'notch-rule'), right);
    }

    // ---- Breakdown --------------------------------------------------------------

    function segmented(className, options, selected, onSelect) {
      const group = el('div', `notch-segmented ${className}`);
      const pill = el('span', 'notch-segmented-pill');
      group.append(pill);
      for (const [value, label] of options) {
        const button = el('button', value === selected ? 'is-selected' : '', label);
        button.type = 'button';
        button.setAttribute('aria-pressed', String(value === selected));
        button.dataset.focusKey = `${className}:${value}`;
        activateOnPress(button, () => onSelect(value));
        group.append(button);
      }
      requestAnimationFrame(() => {
        const target = dom.resolve(group);
        const livePill = dom.resolve(pill);
        const on = target.querySelector('button.is-selected');
        if (!on) return;
        livePill.style.width = `${on.offsetWidth}px`;
        livePill.style.transform = `translateX(${on.offsetLeft - 2}px)`;
      });
      return group;
    }

    function breakdownColumn(by, period) {
      const column = el('section', `notch-breakdown-column notch-breakdown-${by}`);
      column.setAttribute('aria-label', t(by === 'tool' ? 'notch.tools' : 'notch.models'));
      const heading = el('div', 'notch-breakdown-column-head');
      heading.append(el('h3', 'notch-breakdown-label', t(by === 'tool' ? 'notch.tools' : 'notch.models')));
      column.append(heading);
      const entries = by === 'tool'
        ? (period?.clients || []).map((entry) => ({ key: entry.client, tokens: entry.tokens, client: entry.client, unattributed: entry.unattributed }))
        : (period?.models || []).map((entry) => ({ key: entry.model, tokens: entry.tokens, model: entry.model, unattributed: entry.unattributed }));
      const rows = breakdownRows(entries);
      // Both columns describe this same period, rather than separate subtotals.
      const total = period?.totalTokens || 0;
      const colorFor = (row) => row.other || row.unattributed ? 'var(--notch-faint)' : row.client ? clientColor(row.client) : readableColor(modelColor(row.model));
      const labelFor = (row) => row.other ? t('notch.other') : row.unattributed ? t('dashboard.tooltip.unclassified') : row.client ? clientLabel(row.client) : row.model;
      const spectrum = el('div', 'notch-spectrum');
      spectrum.setAttribute('aria-hidden', 'true');
      const rank = el('div', 'notch-rank');
      rank.setAttribute('role', 'list');
      rows.forEach((row, index) => {
        const color = colorFor(row);
        const segment = el('i');
        segment.style.flex = String(row.tokens);
        segment.style.background = color;
        segment.dataset.index = index;
        segment.dataset.key = row.key;
        spectrum.append(segment);
        const line = el('div', 'notch-rank-row');
        line.dataset.index = index;
        line.dataset.focusKey = JSON.stringify(['breakdown', by, row.other === true, row.key]);
        line.tabIndex = 0;
        line.setAttribute('role', 'listitem');
        if (row.client && !row.unattributed && hasMask(row.client)) line.append(mark(row.client));
        else {
          const swatch = el('span', 'notch-swatch');
          swatch.style.background = color;
          line.append(swatch);
        }
        line.append(text('notch-rank-name', labelFor(row), labelFor(row)), text('notch-rank-tokens row-value', formatBreakdownTokens(row.tokens)),
          text('notch-rank-share', total > 0 ? `${Math.round(row.tokens / total * 100)}%` : ''));
        line.addEventListener('pointerenter', event => highlight(event.currentTarget.closest('.notch-breakdown-column'), Number(event.currentTarget.dataset.index)));
        line.addEventListener('pointerleave', event => highlight(event.currentTarget.closest('.notch-breakdown-column'), null));
        line.addEventListener('focus', event => highlight(event.currentTarget.closest('.notch-breakdown-column'), Number(event.currentTarget.dataset.index)));
        line.addEventListener('blur', event => highlight(event.currentTarget.closest('.notch-breakdown-column'), null));
        rank.append(line);
      });
      function highlight(column, index) {
        const spectrum = column.querySelector('.notch-spectrum');
        const rank = column.querySelector('.notch-rank');
        spectrum.classList.toggle('is-hovering', index !== null);
        rank.classList.toggle('is-hovering', index !== null);
        for (const node of [...spectrum.children, ...rank.children]) node.classList.toggle('is-highlighted', Number(node.dataset.index) === index);
      }
      column.append(...(rows.length ? [spectrum, rank]
        : [text('notch-empty', t(period?.available ? 'notch.noUsage' : 'edgeDock.unavailable'))]));
      return column;
    }

    function renderBreakdown(pageNode) {
      const period = cell(`stat:${view.breakdownPeriod}`);
      const head = el('div', 'notch-breakdown-head');
      const total = el('div', 'notch-breakdown-total');
      const tokens = rolling(text('notch-breakdown-tokens total-number', period?.available ? formatCardTokens(period.totalTokens) : '—'), `breakdown:${view.breakdownPeriod}`, period?.totalTokens);
      total.append(tokens, text('sr-only', t('dashboard.heatmap.tokens')),
        period?.available ? usageCost('notch-breakdown-cost', period) : text('notch-breakdown-cost', ''));
      head.append(total, segmented('notch-breakdown-period', [['today', t('notch.today')], ['month', t('notch.month')]], view.breakdownPeriod,
        (value) => { view.breakdownPeriod = value; renderPage('breakdown'); }));
      const columns = el('div', 'notch-breakdown-columns');
      const rule = el('div', 'notch-rule');
      rule.setAttribute('aria-hidden', 'true');
      columns.append(breakdownColumn('tool', period), rule, breakdownColumn('model', period));
      pageNode.replaceChildren(head, columns);
    }

    // ---- Shared ---------------------------------------------------------------

    function wave() {
      const node = el('span', 'notch-wave');
      node.setAttribute('aria-hidden', 'true');
      for (let index = 0; index < 5; index += 1) node.append(el('i'));
      return node;
    }

    // Each page rebuilds only when what it draws changes. Live counters still
    // move with each push because tokens are part of the page key.
    function pageKey(page, nowMs) {
      const minute = Math.floor(nowMs / 60000);
      const sessions = cell('stat:sessions')?.sessions || [];
      const status = sessions.map(row => [presentation.sessionActivityState(row, nowMs),
        sessionLive.sessionPromptCacheForRow(row.groupRows?.[0] || row, nowMs)?.minutes || 0]);
      const base = [state.appearanceKey, state.locale, minute];
      if (page === 'home') return JSON.stringify([...base, cell('stat:today'), cell('stat:sessions')?.sessions, payload?.panel?.week,
        status, providerCells().map((entry) => [entry.id, entry.remainingPercent, entry.headlineAccount, entry.accounts?.map((account) => account.record)])]);
      if (page === 'limits') return JSON.stringify([...base, providerCells().map((entry) => [entry.id, entry.status, entry.accounts?.map((account) => [account.record, account.active])])]);
      // Plugin content repaints itself in place; the page only needs mounting.
      if (page.startsWith(PLUGIN_PAGE_PREFIX)) return JSON.stringify([state.appearanceKey, state.locale, page]);
      if (page === 'sessions') return JSON.stringify([...base, cell('stat:sessions')?.sessions, status]);
      return JSON.stringify([...base, view.breakdownPeriod, cell(`stat:${view.breakdownPeriod}`)]);
    }

    function renderPage(page, { force = false } = {}) {
      if (!page || !pageNodes.has(page)) return;
      const nowMs = Date.now();
      const key = pageKey(page, nowMs);
      if (!force && pageKeys.get(page) === key) return;
      // A swipe owns its measured page geometry until the gesture settles.
      if (page === 'limits' && gesture?.strip && !force) return;
      if (pageKeys.has(page)) node.classList.remove('is-entering');
      pageKeys.set(page, key);
      const pageNode = pageNodes.get(page);
      const previousLimitStrip = page === 'limits' ? pageNode.querySelector('.notch-limits') : null;
      const scroll = page === 'sessions' ? captureSessionScroll(pageNode) : null;
      const snapshot = page === view.page ? captureRolls(pageNode) : new Map();
      const next = el('div');
      if (page.startsWith(PLUGIN_PAGE_PREFIX)) renderPluginPage(pageNode, page.slice(PLUGIN_PAGE_PREFIX.length));
      else if (page === 'home') renderHome(next, nowMs);
      else if (page === 'limits') renderLimits(next, nowMs);
      else if (page === 'sessions') renderSessions(next, nowMs);
      else renderBreakdown(next, nowMs);
      if (!page.startsWith(PLUGIN_PAGE_PREFIX) && pluginContent?.hasTarget(`notch.${page}.content`)) {
        const native = el('div', 'plugin-native-content'); native.append(...next.childNodes); next.append(native);
      }
      if (!page.startsWith(PLUGIN_PAGE_PREFIX)) dom.reconcileChildren(pageNode, [...next.childNodes]);
      if (page === 'sessions') {
        const active = pageNode.querySelector('.notch-active-list'), recent = pageNode.querySelector('.notch-recent-list');
        if (active) active.scrollTop = scroll.active;
        if (recent) recent.scrollTop = scroll.recent;
      }
      if (!page.startsWith(PLUGIN_PAGE_PREFIX) && pluginContent?.hasTarget(`notch.${page}.content`)) {
        pluginContent.render(`notch.${page}.content`, pageNode.querySelector('.plugin-native-content'), { surface: 'notch', page, period: view.breakdownPeriod, nativeData: payload });
      }
      pluginContent?.retain(['notch.summary.content', ...[...pageNodes.keys()].filter(key => !key.startsWith(PLUGIN_PAGE_PREFIX)).map(key => `notch.${key}.content`)]);
      pluginHost?.refreshDemand();
      overflowText.refresh();
      playRolls(pageNode, snapshot);
      if (page === 'home') { fitTokenFigure(pageNode.querySelector('.notch-big'), 40); fitHomeFuel(); }
      if (page === 'limits') {
        fitLimitPlans();
        const strip = pageNode.querySelector('.notch-limits');
        if (strip !== previousLimitStrip) strip.scrollLeft = view.limitPage * limitPageWidth(strip);
      }
      if (page === 'breakdown') fitTokenFigure(pageNode.querySelector('.notch-breakdown-tokens'), 30);
    }

    function renderPluginPage(pageNode, ref) {
      const page = `${PLUGIN_PAGE_PREFIX}${ref}`;
      unmountPluginPage(page);
      const headerActions = el('div', 'notch-plugin-header-actions');
      headerActions.hidden = page !== view.page || !shown;
      trailLane.append(headerActions);
      const mount = el('div', 'notch-plugin-body');
      pluginMounts.set(page, { body: mount, headerActions });
      pageNode.replaceChildren(mount);
      pluginHost?.mount(mount, ref, 'notch', { headerActions });
    }

    // Plugin pushes refresh tab titles and icons that arrived after mount.
    function pluginViewsChanged() {
      paintTabs();
      if (!view.page.startsWith(PLUGIN_PAGE_PREFIX)) renderPage(view.page, { force: true });
    }

    function scrollEnv(hit) {
      const stripNode = node.querySelector('.notch-limits');
      const strip = hit === 'strip' && stripNode?.classList.contains('is-paged') ? {
        origin: view.limitPage,
        pageWidth: limitPageWidth(stripNode),
        pageCount: stripNode.querySelectorAll('.is-page-start').length
      } : null;
      return { page: pageOrder.indexOf(view.page), strip };
    }
    function hitFromPoint(record) {
      const target = document.elementFromPoint?.(record.x, record.y);
      return view.page === 'limits' && target?.closest('.notch-page-limits') ? 'strip' : 'page';
    }
    function finishSwipe() {
      if (!gesture) return;
      const { destination, decision = 0, strip: held } = gesture;
      const page = destination?.lane === 'outer' && decision ? pageOrder[destination.target] : view.page;
      if (gesture.strip) {
        const strip = node.querySelector('.notch-limits');
        view.limitPage = destination?.lane === 'strip' && decision ? destination.target : gesture.strip.origin;
        if (strip) strip.scrollLeft = view.limitPage * gesture.strip.pageWidth;
      }
      dropGesture();
      if (page !== view.page) commitPage(page);
      else {
        paintTabs();
        if (held) renderPage('limits');
      }
      clearPageMotion();
    }
    function paintSwipe() {
      const { destination, amount } = gesture;
      if (!destination) return;
      const strip = gesture.strip && node.querySelector('.notch-limits');
      if (strip) {
        strip.classList.add('is-handoff');
        const position = destination.lane === 'strip'
          ? destination.origin + (destination.target - destination.origin) * Math.abs(amount) : gesture.strip.origin;
        strip.scrollLeft = position * gesture.strip.pageWidth;
      }
      showDrag(gesture.page, destination.lane === 'outer' ? destination.target : gesture.page, amount);
    }
    function applyScroll(record) {
      if (!shown || !record || !pageOrder.length) return;
      if (record.phase === 'began') {
        finishSwipe();
        const env = scrollEnv(hitFromPoint(record));
        const style = window.getComputedStyle(pages);
        gesture = { id: record.id, ...env,
          pageStep: parseFloat(style.width) + parseFloat(style.getPropertyValue('--notch-page-gap')) };
      }
      if (!gesture || gesture.id !== record.id) return;
      const amount = Math.max(-1, Math.min(1, record.amount));
      if (amount) {
        const previous = gesture.destination;
        const destination = swipeDestination(gesture.page, pageOrder.length, gesture.strip, amount);
        if (destination.lane === 'outer' && destination.target !== gesture.page
          && (previous?.lane !== 'outer' || previous.target !== destination.target)) renderPage(pageOrder[destination.target]);
        gesture.destination = destination;
      }
      if (record.phase === 'ended' || record.phase === 'cancelled') {
        gesture.decision = record.phase === 'ended' ? Math.sign(amount) : 0;
        if (prefersReducedMotion()) { finishSwipe(); return; }
      }
      gesture.amount = amount;
      paintSwipe();
      if (record.complete) finishSwipe();
    }

    function render(next, { opening = false } = {}) {
      shown = true;
      payload = next;
      syncPluginPages(next?.panel?.pluginPages, next?.panel?.builtinPages, next?.panel?.pageOrder);
      bridge.setLimitsDemand?.(['home', 'limits'].includes(view.page));
      node.classList.toggle('is-reduced-motion', prefersReducedMotion());
      if (opening) {
        view.scrub = null; view.monthDate = null;
        dropHiddenPages();
        pageKeys = new Map();
        // Entrance motion plays once per reveal, never on a data push.
        node.classList.add('is-entering');
        clearTimeout(enteringTimer);
        enteringTimer = setTimeout(() => node.classList.remove('is-entering'), 1200);
      }
      paintTabs();
      paintStatus();
      // The visible page owns the hover reading.
      const preview = gesture?.destination;
      if (preview?.lane === 'outer' && preview.target !== preview.origin) renderPage(pageOrder[preview.target]);
      renderPage(view.page);
      if (gesture) paintSwipe();
    }

    function place(geometry, zoom) {
      const attached = geometry?.notched === true && geometry.gapWidth > 0;
      node.style.setProperty('--notch-band-height', `${attached ? geometry.height / zoom : PANEL_METRICS.band}px`);
      node.style.setProperty('--notch-gap-width', `${attached ? geometry.gapWidth / zoom : 0}px`);
      node.classList.toggle('is-attached', attached);
      reserveStatus();
      fitTabs();
    }

    node.addEventListener('pointerleave', () => { if (view.scrub || view.monthDate) { view.scrub = null; view.monthDate = null; renderPage('home', { force: true }); } });
    function stopTitleReading() {
      for (const title of node.querySelectorAll('.fade-overflow')) overflowText.stop(title);
    }
    function suspend() {
      releasePluginPage(view.page);
      shown = false;
      bridge.setLimitsDemand?.(false);
      clearTimeout(limitWheel.timer);
      Object.assign(limitWheel, { sum: 0, stepped: false, timer: null });
      settleRolls();
      stopTitleReading();
      clearTimeout(enteringTimer);
      dropGesture();
      clearPageMotion();
      node.classList.remove('is-entering');
      view.scrub = null; view.monthDate = null;
      dropHiddenPages();
    }
    const fuelObserver = typeof window.ResizeObserver === 'function'
      ? new window.ResizeObserver(() => { fitHomeFuel(); fitLimitPlans(); }) : null;
    fuelObserver?.observe(pageNodes.get('home'));
    fuelObserver?.observe(pageNodes.get('limits'));
    const tabObserver = typeof window.ResizeObserver === 'function' ? new window.ResizeObserver(fitTabs) : null;
    tabObserver?.observe(leadRail);
    tabObserver?.observe(trailRail);
    const removeScroll = bridge.onScroll?.(applyScroll);
    window.addEventListener('pagehide', () => { suspend(); removeScroll?.(); fuelObserver?.disconnect(); tabObserver?.disconnect(); }, { once: true });
    paintTabs();
    return { node, render, place, selectPage, suspend, pluginViewsChanged, contentHeight: panelContentHeight, view };
  }

  return { PANEL_METRICS, PAGES, breakdownRows, createNotchPanel, panelContentHeight };
});
