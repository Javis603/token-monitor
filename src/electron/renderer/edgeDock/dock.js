'use strict';

// Shared renderer for EdgeDock and the macOS top entry. Their independent
// main-process controllers own placement and hover decisions; this page paints
// projected data and reports input and measured content size.

const bridge = window.tokenMonitorEdgeDock;
const presentation = window.TokenMonitorEdgeDockPresentation;
// The running reading is derived from the projected rows at paint time rather than
// frozen into the cell, so the rail and the card answer at the same clock (see
// runningSessionSummary).
const runningSessionSummary = presentation.runningSessionSummary;
const i18n = window.TokenMonitorI18n;
const themePresetsApi = window.TokenMonitorThemePresets;
const fontSettingsApi = window.TokenMonitorFontSettings;
const motionPreferenceApi = window.TokenMonitorMotionPreference;
const currencyApi = window.TokenMonitorCurrency;
const compactTokenApi = window.TokenMonitorCompactTokens;
const compactMoneyApi = window.TokenMonitorCompactMoney;
const balanceDisplay = window.TokenMonitorLimitBalanceDisplay;
const accountIdentityApi = window.TokenMonitorAccountIdentity;
const glassRenderingApi = window.TokenMonitorGlassRendering;
const limitPresentationApi = window.TokenMonitorLimitProviderPresentation;
const limitWindowLabels = window.TokenMonitorLimitWindowLabels;
const { mimoAccountGroups, mimoProductLabel } = limitWindowLabels;
const limitWindowTextApi = window.TokenMonitorLimitWindowText;
const limitResetMotionApi = window.TokenMonitorLimitResetMotion;
const limitResetAnimatorApi = window.TokenMonitorLimitResetAnimator;
const limitWindowsViewApi = window.TokenMonitorLimitWindowsView;
const subscriptionDisplayApi = window.TokenMonitorSubscriptionDisplay;
const subscriptionTextApi = window.TokenMonitorSubscriptionText;
const { limitFillPercent, limitModeSuffix } = window.TokenMonitorLimitDisplayMode;
const accountControlApi = window.TokenMonitorAccountControl;
const { activateOnPress } = window.TokenMonitorPressActivation;
const { clientColors, limitProviderBrandColor, modelColor, modelVendorFor } = window.TokenMonitorUsageCharts;
const { UNATTRIBUTED_KEY } = window.TokenMonitorUsageAttributionRows;
const { LIMIT_PROVIDER_IDS, LIMIT_PROVIDER_LABELS } = window.TokenMonitorLimitProviders;
const { CLIENT_LABELS } = window.TokenMonitorClientCatalog;
// The same predicate the Sessions list uses. The card repaints from its last
// payload on a timer, so whether a session is still running has to be answered
// at paint time rather than frozen at push time.
const sessionLive = window.TokenMonitorSessionLive;
const sessionRowsApi = window.TokenMonitorSessionRows;
const overflowText = window.TokenMonitorOverflowText.create({
  document, window, prefersReducedMotion
});
const SESSION_STATE_GLYPHS = sessionLive.sessionStateMarkup({
  spin: 'edge-dock-session-spin',
  arc: 'edge-dock-session-spin-arc',
  check: 'edge-dock-session-check',
  idle: 'edge-dock-session-idle',
  waiting: 'edge-dock-session-waiting'
});

const BRAND_VENDOR_COLORS = { ...window.TokenMonitorUsageCharts.modelColors };
const SVG_NS = 'http://www.w3.org/2000/svg';
// Inset the thicker quota stroke so its outer edge stays within the 42px ring.
const RING_RADIUS = 18.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const DRAG_THRESHOLD_PX = 4;
const BREAKDOWN_VISIBLE_ROWS = 6;

const root = document.getElementById('edgeDockRoot');
const query = new URLSearchParams(window.location.search);
// The stage is a second rail page, on screen while the rail is between edges.
const surface = query.get('surface') === 'stage' ? 'rail' : query.get('surface') || 'rail';
const reducedMotionMedia = window.matchMedia?.('(prefers-reduced-motion: reduce)');
const tokenNumberAnimationApi = window.TokenMonitorTokenNumberAnimation;
const railNumberRollApi = window.TokenMonitorEdgeDockRailNumberRoll;
const railNumberRoll = railNumberRollApi.create({ animation: tokenNumberAnimationApi, selector: '[data-roll-key]:not([data-plugin-roll])', mode: () => tokenNumberAnimationApi.normalize(appearance().tokenNumberAnimation) });
const markRoll = railNumberRollApi.mark;

const state = {
  payload: null,
  locale: 'en',
  appearanceKey: '',
  breakdownMode: 'tools',
  fleetLayout: 'compact'
};
const maskSupport = new Map();

root.dataset.surface = surface;

// Two persistent layers: the silhouette and the content. Rebuilding the whole
// root on every update replaced the painted shape too, which flickered on
// macOS; the shape is now only touched when its path actually changes, and
// the rail keeps one element so an in-progress pointer capture survives.
const shapeLayer = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
shapeLayer.setAttribute('class', 'edge-dock-shape');
shapeLayer.setAttribute('aria-hidden', 'true');
const contentLayer = document.createElement('div');
contentLayer.className = 'edge-dock-content';
root.append(shapeLayer, contentLayer);

function t(key, params) {
  return i18n.translate(state.locale, key, params);
}

// Plugin views drawn on this surface. Each dock window keeps its own copy of
// the resolved views it shows and reports which are on screen; main pushes
// updates on a channel separate from cell renders, so a plugin's live value
// repaints only its own node.
const pluginSurface = surface === 'notch' ? 'notch' : 'edgeDock';
const pluginViewsApi = window.TokenMonitorPluginViews;
const pluginHost = pluginViewsApi && bridge.onPluginViews ? pluginViewsApi.createPluginViewHost({
  document,
  window,
  t,
  services: { app: bridge, native: { get quota() { return limitWindowsView; } } },
  getContext: () => ({ nativeData: state.payload, surfaceVariant: surface }),
  onLoaded: () => { if (surface === 'notch') notchRenderer?.paintSummaryPlugins(); },
  isSurfaceActive: (_surface, container) => !container.closest('.notch-page')?.inert,
  onDemand: (_surface, refs) => bridge.setPluginDemand(refs),
  motionAllowed: () => !prefersReducedMotion(),
  motionMode: () => tokenNumberAnimationApi.normalize(appearance().tokenNumberAnimation)
}) : null;
let contentSelections = {};
const pluginContent = pluginHost ? window.TokenMonitorPluginContent.create({ document,
  host: { mount: (container, view, context) => pluginHost.mount(container, view.ref, pluginSurface, context), unmount: container => pluginHost.unmount(container) },
  getViews: () => pluginHost.descriptors(pluginSurface), selection: target => contentSelections[target]
}) : null;
// Settings previews have no preload/plugin host; keep native ready/render wiring
// independent of trusted plugin APIs.
if (pluginHost) void window.tokenMonitorTrustedPlugins.contentSelections().then(value => { contentSelections = value; if (state.payload) render(state.payload); });
let pluginContentsKey = '';
function updatePluginViews(payload) {
  if (payload?.surface !== pluginSurface) return;
  pluginHost?.update(payload);
  if (surface === 'notch') notchRenderer?.paintSummaryPlugins();
  if (surface === 'rail') refreshPluginCellLabels(railNode);
  const key = JSON.stringify(Object.values(payload.views || {}).map(view => [view.ref, view.revision, view.targets, view.mode, view.selector, view.contentOrder]));
  void window.tokenMonitorTrustedPlugins.contentSelections().then(value => {
    const next = key + JSON.stringify(value);
    if (pluginContentsKey === next) return;
    pluginContentsKey = next; contentSelections = value;
    if (surface === 'notch') notchRenderer?.pluginViewsChanged();
    else if (state.payload) render(state.payload);
  });
}
if (pluginHost) {
  bridge.onPluginViews(updatePluginViews);
  void window.tokenMonitorTrustedPlugins.views(pluginSurface).then(updatePluginViews);
}

function pluginCellLabel(ref) {
  const view = pluginHost?.state('edgeDock', ref);
  return view?.title || ref;
}

// Plugin values repaint in place between rail renders; keep the spoken label
// in step with the painted value.
function refreshPluginCellLabels(rail) {
  for (const node of rail?.querySelectorAll('.edge-dock-cell-plugin[data-plugin-ref]') || []) {
    node.setAttribute('aria-label', pluginCellLabel(node.dataset.pluginRef));
  }
}

function pluginCellNode(cell, retained) {
  const node = retained || el('div', 'edge-dock-cell edge-dock-cell-plugin');
  node.dataset.pluginRef = cell.ref;
  const mount = retained?.firstElementChild || el('div', 'edge-dock-plugin-cell');
  if (!retained) node.append(mount);
  pluginHost?.mount(mount, cell.ref, 'edgeDock', { variant: 'compact' });
  node.setAttribute('aria-label', pluginCellLabel(cell.ref));
  return node;
}

function pluginCard(cell) {
  const card = el('section', 'edge-dock-card edge-dock-card-plugin');
  card.dataset.pluginRef = cell.ref;
  const head = el('header', 'edge-dock-card-head');
  const view = pluginHost?.state('edgeDock', cell.ref);
  const identity = el('div', 'edge-dock-plugin-identity');
  identity.append(el('span', 'edge-dock-stat-caption', view?.title || cell.ref));
  if (view?.pluginName && view.pluginName !== view.title) identity.append(el('span', 'edge-dock-plugin-owner', view.pluginName));
  const headerActions = el('div', 'edge-dock-plugin-header-actions');
  head.append(identity, headerActions);
  const body = el('div', 'edge-dock-plugin-card');
  card.append(head, body);
  pluginHost?.mount(body, cell.ref, 'edgeDock', { variant: 'full', headerActions });
  return card;
}

function createDockAccountControl(provider, label) {
  return accountControlApi.createAccountControl({
    providerLabel: label,
    document,
    requestAnimationFrame,
    translate: t,
    switchAccount: (accountId) => bridge.switchAccount(provider, accountId),
    requestRender: () => {
      if (surface === 'bubble' && state.payload?.cell) renderBubble(state.payload);
      if (surface === 'notch' && state.payload) notchRenderer.render(state.payload);
    },
    onSwitchFailure: (message) => {
      console.log(`[edge-dock] ${provider} account switch failed: ${message}`);
    },
    onPostSwitchError: (error) => {
      console.log(`[edge-dock] ${provider} post-switch update failed: ${error?.message || error}`);
    }
  });
}
const codexAccountControl = createDockAccountControl('codex', 'Codex');
const antigravityAccountControl = createDockAccountControl('antigravity', 'Antigravity CLI');

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

// ---- Appearance -----------------------------------------------------------

function isMacLegacy(payload) {
  if (payload?.platform !== 'darwin') return false;
  const major = Number.parseInt(String(payload.osRelease || '').split('.')[0], 10);
  // macOS 26 (Tahoe) is Darwin 25; older releases use the smaller window radius.
  return Number.isFinite(major) && major < 25;
}

function applyAppearance(payload) {
  const appearance = payload?.appearance || {};
  const key = JSON.stringify([appearance, payload?.platform, payload?.glass, payload?.liquidGlass, payload?.style]);
  if (key === state.appearanceKey) return;
  state.appearanceKey = key;

  const docEl = document.documentElement;
  const style = docEl.style;
  const opacity = glassRenderingApi.renderedGlassOpacity(appearance, { platform: payload?.platform });
  const depth = Math.max(0, Math.min(100, Number(appearance.glassBlur ?? 0))) / 100;
  style.setProperty('--glass-alpha', opacity.toFixed(2));
  style.setProperty('--line-alpha', (0.1 + depth * 0.09).toFixed(3));
  style.setProperty('--line-strong-alpha', (0.18 + depth * 0.14).toFixed(3));
  for (const { name, value } of themePresetsApi.themeCssVarEntries(appearance.themeColors)) {
    if (value) style.setProperty(name, value);
    else style.removeProperty(name);
  }
  const vendors = themePresetsApi.mergeVendorColors(BRAND_VENDOR_COLORS, appearance.vendorColors);
  window.TokenMonitorUsageCharts.applyVendorColors(vendors);
  const { interfaceFont, displayFont } = fontSettingsApi.resolveEffectiveFontSettings(appearance, appearance.fontContext);
  style.setProperty('--ui-font', interfaceFont);
  style.setProperty('--display-font', displayFont);

  docEl.classList.toggle('system-glass-disabled', appearance.systemGlass === false);
  docEl.classList.toggle('edge-dock-no-material', payload?.glass !== true);
  docEl.classList.toggle('edge-dock-liquid-glass', payload?.glass === true && payload?.liquidGlass === true);
  docEl.classList.toggle('is-windows', payload?.platform === 'win32');
  docEl.classList.toggle('is-mac-legacy', isMacLegacy(payload));
  docEl.dataset.reduceMotion = motionPreferenceApi.normalize(appearance.reduceMotion);
  const reduceMotion = motionPreferenceApi.shouldReduceMotion(docEl.dataset.reduceMotion, reducedMotionMedia?.matches);
  docEl.classList.toggle('edge-dock-reduced-motion', reduceMotion);
  if (reduceMotion) settleDockMotions();
  pluginHost?.refreshMotion();

  state.locale = appearance.fontContext?.locale || i18n.resolveLocale(appearance.language, navigator.languages);
  docEl.lang = state.locale;
  if (appearance.currencyRatesEffective) currencyApi.configureRates(appearance.currencyRatesEffective);
}

// ---- Formatting -----------------------------------------------------------

function parseColor(value) {
  const text = String(value || '').trim();
  let match = /^#([0-9a-f]{3})$/i.exec(text);
  if (match) return match[1].split('').map((digit) => Number.parseInt(digit + digit, 16));
  match = /^#([0-9a-f]{6})$/i.exec(text);
  if (match) return [0, 2, 4].map((index) => Number.parseInt(match[1].slice(index, index + 2), 16));
  match = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i.exec(text);
  return match ? match.slice(1, 4).map(Number) : null;
}

function luminance(rgb) {
  const [r, g, b] = rgb.map((channel) => {
    const value = channel / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// Keep chart accents readable against the current glass tint.
function readableColor(color) {
  const rgb = parseColor(color);
  const surface = parseColor(`rgb(${getComputedStyle(document.documentElement).getPropertyValue('--glass-rgb')})`);
  if (!rgb || !surface) return color;
  const a = luminance(rgb);
  const b = luminance(surface);
  const contrast = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  return contrast < 1.8 ? 'var(--text)' : color;
}

// The provider's own colour, as the Limits view resolves it.
function pluginQuotaMetadata(id) {
  return state.payload?.cells?.find(cell => cell.provider === id)?.pluginQuota
    || state.payload?.cell?.pluginQuota
    || state.payload?.summary?.items?.find(item => item.providerCell?.provider === id)?.providerCell.pluginQuota
    || state.payload?.summary?.items?.find(item => item.provider === id || item.iconProvider === id)?.pluginQuota;
}

function limitProviderColor(id) {
  const module = pluginQuotaMetadata(id);
  if (module) return pluginViewsApi.presentationColor(module.presentation, clientColors);
  if (id === 'factory') return clientColors.droid;
  return limitProviderBrandColor(id);
}

function providerLabel(id) {
  return pluginQuotaMetadata(id)?.label || LIMIT_PROVIDER_LABELS[id] || CLIENT_LABELS[id] || id;
}

function clientLabel(id) {
  return CLIENT_LABELS[id] || LIMIT_PROVIDER_LABELS[id] || id;
}

// Whether `.row-icon-<id>` has a mask — a vendor mark installed by
// rowIconMasks.js, or one of the few styles.css keeps (token-monitor). Probed
// rather than listed so the dock can never drift from the rules it borrows.
function hasMask(id) {
  if (maskSupport.has(id)) return maskSupport.get(id);
  const probe = el('span', `row-icon-${id}`);
  probe.style.position = 'absolute';
  probe.style.visibility = 'hidden';
  document.body.append(probe);
  const computed = getComputedStyle(probe);
  const mask = computed.webkitMaskImage || computed.maskImage || 'none';
  const image = mask !== 'none' ? mask : computed.backgroundImage;
  probe.remove();
  const supported = Boolean(id) && image !== 'none';
  maskSupport.set(id, supported);
  return supported;
}

// limit: the mark stands for a limits provider, whose mark can differ from the
// tracked client sharing the id (Grok, Gemini); styles.css keys that off .limit-icon.
function markNode(id, color, model = false, { limit = false } = {}) {
  const mark = el('span', 'edge-dock-mark');
  const module = pluginQuotaMetadata(id);
  if (module) { mark.classList.add('is-plugin'); mark.append(pluginViewsApi.navigationIcon(document, module, 14)); return mark; }
  if (hasMask(id)) mark.classList.add(`row-icon-${id}`, ...(limit ? ['limit-icon'] : []));
  else mark.classList.add('is-fallback');
  if (model) mark.classList.add('model-icon');
  if (color) mark.style.setProperty('--ring-color', color);
  return mark;
}

function appearance() {
  return state.payload?.appearance || {};
}

function prefersReducedMotion() {
  return motionPreferenceApi.shouldReduceMotion(appearance().reduceMotion, reducedMotionMedia?.matches);
}

function formatTokens(value) {
  const units = compactTokenApi.effectiveCompactTokenUnits(appearance().compactTokenUnits, state.locale);
  return compactTokenApi.formatCompactTokens(value, units, state.locale, { style: 'tray' });
}

function formatCardTokens(value) {
  return Math.round(Number(value || 0)).toLocaleString('en-US');
}

// Breakdown rows copy the widget's home list: a compact token reading, then the
// share. The rail keeps its own tray style (two-decimal B, trailing zeros);
// the card uses the widget's plainer single-decimal reading instead.
function formatBreakdownTokens(value) {
  const units = compactTokenApi.effectiveCompactTokenUnits(appearance().compactTokenUnits, state.locale);
  return compactTokenApi.formatCompactTokens(value, units, state.locale);
}

function compactCardTotal(value) {
  if (appearance().showCompactTotalTokens !== true) return '';
  const units = compactTokenApi.effectiveCompactTokenUnits(appearance().compactTokenUnits, state.locale);
  const tokens = Math.round(Number(value || 0));
  if (Math.abs(tokens) < compactTokenApi.compactTokenUnitThreshold(units, state.locale)) return '';
  return `≈ ${compactTokenApi.formatCompactTokens(tokens, units, state.locale)}`;
}

function formatCost(value) {
  return currencyApi.formatCurrencyFromUsd(value, appearance().currency || 'USD');
}

// Keep the known subtotal compact; the shared info tooltip explains its omissions.
function usageCostNode(className, usage) {
  const node = el('span', className);
  node.classList.add('edge-dock-cost-reading');
  const missing = Number(usage.unpricedTokens || 0);
  node.append(el('span', '', missing > 0 && !(usage.costUsd > 0) ? '—' : formatCost(usage.costUsd)));
  if (missing > 0) {
    const info = el('span', 'usage-cost-info');
    limitWindowsView.setDetailTooltip(info, [{ full: t('usage.excludedFromCost', {
      tokens: formatCardTokens(missing)
    }) }], { centered: true });
    node.append(info);
  }
  return node;
}

// Low and critical colours are opt-in (edgeDockWarnColors): by default every
// figure reads in the normal text colour. Unknown values stay muted either way,
// since `--` is an absence of data rather than a warning.
function displaySeverity(remainingPercent) {
  const severity = presentation.remainingSeverity(remainingPercent);
  if (severity === 'unknown' || appearance().edgeDockWarnColors === true) return severity;
  return 'ok';
}

// The account the card can switch to, resolved from the cell projection
// rather than from settings: the dock renderer has none. The shared row asks
// about the collector record, so the projection is looked up by it.
const accountSummaries = new WeakMap();
let cardForecast = null;

const projectedAccounts = {
  matchesActive: (provider) => accountSummaries.get(provider)?.active === true,
  switchTarget: (provider) => {
    const id = String(accountSummaries.get(provider)?.switchAccountId || '');
    return id ? { id } : null;
  },
  canSwitchSystemAccount: () => typeof bridge.switchAccount === 'function'
};

// The card's quota rows are the Limits page's quota rows: the same builder,
// the same DOM, the same CSS (this page loads ../styles.css for exactly that).
// It used to be a second implementation that had been told less — no spend
// line under a balance, no denominator under a money pool, no info tooltips at
// all — and every provider that needed special treatment had to be taught twice.
//
// Everything the builder reads from a page is handed to it here. The dock has
// no renderer state of its own beyond the last pushed payload, so the settings
// accessor is the appearance projection and the formatting is this page's.
function optionalFiniteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function colorWithAlpha(color, alpha) {
  const rgb = parseColor(color);
  return rgb ? `rgba(${rgb.join(', ')}, ${alpha})` : `rgba(183, 234, 212, ${alpha})`;
}

// The widget animates a meter from zero when a view is entered; the dock card
// is built in a hidden staging layer and measured before it is shown, so it
// only sets the value.
function applyBarScale(fill, scale) {
  fill.style.setProperty('--bar-scale', String(Math.max(0, Math.min(1, Number(scale) || 0))));
}

// Track first opening for tooltip entrance motion across retained cards.
const limitTooltip = { opened: false };

function cardTooltipTop() {
  return surface === 'bubble' ? (state.payload?.shape?.contentBounds?.y ?? 0) / (state.payload?.zoom || 1) : 0;
}

function spendReadingKey(entries) {
  return JSON.stringify([entries, state.payload?.appearance?.themeColors]);
}

let detachedSpendReading = null;
const detachedSpendTooltip = surface === 'bubble' && bridge.showSpendTooltip ? {
  openIfClipped(anchor, tooltip, entries, keyboard, remeasure) {
    const rect = tooltip.getBoundingClientRect();
    const card = state.payload?.shape?.contentBounds;
    const zoom = state.payload?.zoom || 1;
    const top = cardTooltipTop();
    const bottom = card ? top + card.height / zoom : document.documentElement.clientHeight;
    if (rect.top >= top && rect.bottom <= bottom && rect.left >= 0
      && rect.right <= document.documentElement.clientWidth) {
      this.close();
      detachedSpendReading = { anchor, remeasure };
      return false;
    }
    const { x, y, width, height } = anchor.getBoundingClientRect();
    const style = getComputedStyle(anchor);
    const payload = {
      cellId: state.payload?.cell?.id,
      anchor: { x, y, width, height },
      prefersBelow: tooltip.classList.contains('is-below'),
      entries,
      keyboard,
      font: style.fontFamily
    };
    detachedSpendReading = { anchor, payload, key: spendReadingKey(entries) };
    bridge.showSpendTooltip(payload);
    return true;
  },
  close(anchor) {
    if (anchor && detachedSpendReading?.anchor !== anchor) return;
    const wasDetached = Boolean(detachedSpendReading?.payload);
    detachedSpendReading = null;
    if (wasDetached) bridge.hideSpendTooltip();
  },
  sync(card) {
    if (!detachedSpendReading) return;
    const { anchor, payload, remeasure } = detachedSpendReading;
    const entries = window.TokenMonitorDomReconcile.data(anchor);
    if (!card?.contains(anchor) || !entries?.length) {
      this.close();
      return;
    }
    if (remeasure) {
      remeasure();
      return;
    }
    const key = spendReadingKey(entries);
    if (key === detachedSpendReading.key) return;
    detachedSpendReading.key = key;
    bridge.showSpendTooltip({ ...payload, entries, update: true });
  }
} : null;

let inlineHistory = null;
let pendingHistory = null;
let inlineHistoryView = null;
let paintedHistory = null;
// Height motions of the inline history: the section unfolding under its row, and
// a static copy of an outgoing section folding away. `to` is the final height,
// so the card reports its settled size while the section is still moving.
const historyMotions = new Set();
const HISTORY_MOTION = { duration: 260, easing: 'cubic-bezier(0.2, 0, 0, 1)' };

function clearHistoryMotions() {
  for (const motion of historyMotions) {
    motion.animation.cancel();
    if (motion.ghost) motion.node.remove();
  }
  historyMotions.clear();
}

function settledHistoryDelta(card) {
  let delta = 0;
  for (const motion of historyMotions) {
    if (motion.node.isConnected && card.contains(motion.node)) delta += motion.to - motion.node.getBoundingClientRect().height;
  }
  return delta;
}

function animateHistoryHeight(node, from, to, { ghostKey } = {}) {
  const frames = [{ height: `${from}px`, opacity: from > 0 ? 1 : 0 }, { height: `${to}px`, opacity: to > 0 ? 1 : 0 }];
  const ghost = ghostKey !== undefined;
  // A folding copy holds its zero height until it is removed.
  const motion = { node, to, ghost, key: ghostKey,
    animation: node.animate(frames, ghost ? { ...HISTORY_MOTION, fill: 'forwards' } : HISTORY_MOTION) };
  historyMotions.add(motion);
  const finish = () => {
    if (!historyMotions.delete(motion)) return;
    if (ghost) node.remove();
    // The settled size was reported up front; confirm it once the section rests.
    const card = contentLayer.querySelector('.edge-dock-card');
    if (!card || state.payload?.cell?.id !== card.dataset.cellId) return;
    reserveAccountHeight(card, state.payload.maxCardHeight);
    bubbleLayout.prepare({ card, payload: state.payload });
  };
  motion.animation.finished.then(finish, () => {});
}

function historyRow(card, key) {
  return [...card.querySelectorAll('[data-limit-history]')].find(row => row.dataset.limitHistory === key);
}

// In-card transitions (view switches like Tools/Models or Compact/Detailed, and
// session subagent family expand/collapse) follow the card's own spring, crossfade
// and disclosure rhythm rather than snapping the frame or popping rows in place.
const VIEW_BODY_SELECTOR = '.edge-dock-clients, system-meter';
const VIEW_FADE = { duration: 160, easing: 'ease-in-out', fill: 'both' };

const cardInnerMotion = surface === 'bubble' ? (() => {
  const familyMotions = new Set();
  let viewMotion = null;
  let anchored = false;
  let pendingAnimate = false;

  const familyByKey = (card, key) => [...card.querySelectorAll('details.edge-dock-session-family[data-key]')]
    .find(node => node.dataset.key === key);
  const liveFamilyBody = (family) => [...family.children]
    .find(child => child.classList?.contains('edge-dock-sessions') && child.getAttribute('aria-hidden') !== 'true');

  function clearView() {
    const motion = viewMotion;
    viewMotion = null;
    if (!motion) return;
    motion.incoming?.cancel();
    motion.outgoing?.cancel();
    motion.ghost?.remove();
  }

  function clearFamilies() {
    for (const motion of familyMotions) {
      motion.animation.cancel();
      if (motion.ghost) {
        motion.node.remove();
        if (motion.family) {
          delete motion.family.dataset.folding;
          if (!expandedSessionGroups.has(sessionGroupExpansionKey(motion.key))) motion.family.open = false;
        }
      }
    }
    familyMotions.clear();
  }

  function clear() {
    clearView();
    clearFamilies();
  }

  function reset() {
    clear();
    anchored = false;
    pendingAnimate = false;
  }

  function settledDelta(card) {
    let delta = 0;
    for (const motion of familyMotions) {
      if (motion.node.isConnected && card.contains(motion.node)) {
        delta += motion.to - motion.node.getBoundingClientRect().height;
      }
    }
    return delta;
  }

  function animateFamilyHeight(node, from, to, { ghostKey, family } = {}) {
    const ghost = ghostKey !== undefined;
    if (!node?.animate) {
      if (ghost) {
        node?.remove();
        if (family) {
          delete family.dataset.folding;
          if (!expandedSessionGroups.has(sessionGroupExpansionKey(ghostKey))) family.open = false;
        }
      }
      return;
    }
    const frames = [{ height: `${from}px`, opacity: from > 0 ? 1 : 0 }, { height: `${to}px`, opacity: to > 0 ? 1 : 0 }];
    const motion = {
      node, to, ghost, key: ghostKey, family,
      animation: node.animate(frames, ghost ? { ...HISTORY_MOTION, fill: 'forwards' } : HISTORY_MOTION)
    };
    familyMotions.add(motion);
    const finish = () => {
      if (!familyMotions.delete(motion)) return;
      if (ghost) {
        node.remove();
        if (motion.family) {
          delete motion.family.dataset.folding;
          if (!expandedSessionGroups.has(sessionGroupExpansionKey(ghostKey))) motion.family.open = false;
        }
      }
      const card = contentLayer.querySelector('.edge-dock-card');
      if (!card || state.payload?.cell?.id !== card.dataset.cellId) return;
      overflowText.refresh();
      if (state.payload.cell.kind === 'provider') reserveAccountHeight(card, state.payload.maxCardHeight);
      bubbleLayout.prepare({ card, payload: state.payload });
    };
    motion.animation.finished.then(finish, () => {});
  }

  function cloneViewGhost(previous, outgoingBody) {
    const cardRect = previous.getBoundingClientRect();
    const bodyRect = outgoingBody.getBoundingClientRect();
    const scrollTargets = [outgoingBody, ...outgoingBody.querySelectorAll('.sm-fleet, .edge-dock-accounts')];
    const scrollTops = scrollTargets.map(node => node.scrollTop || 0);
    const ghost = outgoingBody.cloneNode(true);
    ghost.inert = true;
    ghost.setAttribute('aria-hidden', 'true');
    ghost.removeAttribute('id');
    ghost.removeAttribute('data-dom-island');
    ghost.removeAttribute('data-dom-kind');
    for (const node of ghost.querySelectorAll('[id]')) node.removeAttribute('id');
    Object.assign(ghost.style, {
      position: 'absolute',
      top: `${bodyRect.top - cardRect.top + (previous.scrollTop || 0)}px`,
      left: `${bodyRect.left - cardRect.left + (previous.scrollLeft || 0)}px`,
      width: `${bodyRect.width}px`,
      height: `${bodyRect.height}px`,
      margin: '0',
      pointerEvents: 'none'
    });
    return { ghost, scrollTops };
  }

  function capture(previous, nextCard, { sameCard, viewSwitched, platform }) {
    if (!sameCard) {
      reset();
      return null;
    }
    if (viewSwitched) {
      pendingAnimate = true;
      const outgoingBody = previous.querySelector(VIEW_BODY_SELECTOR);
      const outgoingOpacity = outgoingBody && typeof getComputedStyle === 'function'
        ? getComputedStyle(outgoingBody).opacity || '1' : '1';
      clearView();
      clearFamilies();
      const view = !prefersReducedMotion() && outgoingBody
        ? { opacity: outgoingOpacity, ...(platform === 'win32' ? { ghost: null, scrollTops: [] } : cloneViewGhost(previous, outgoingBody)) }
        : null;
      return { view, previousOpen: new Set(), collapsing: [], interruptedFrom: new Map() };
    }
    const nextFamilies = [...nextCard.querySelectorAll('details.edge-dock-session-family[data-key]')];
    const nextKeys = new Set(nextFamilies.map(node => node.dataset.key));
    const nextOpen = new Set(nextFamilies.filter(node => node.open && liveFamilyBody(node)).map(node => node.dataset.key));
    const previousOpen = new Set();
    const collapsing = [];
    const interruptedFrom = new Map();
    for (const family of previous.querySelectorAll('details.edge-dock-session-family[data-key]')) {
      const key = family.dataset.key;
      const live = liveFamilyBody(family);
      if (live) {
        previousOpen.add(key);
        if (!nextOpen.has(key)) {
          const height = live.getBoundingClientRect().height;
          for (const motion of [...familyMotions]) {
            if (!motion.ghost && motion.node === live) {
              motion.animation.cancel();
              familyMotions.delete(motion);
            }
          }
          if (nextKeys.has(key)) {
            pendingAnimate = true;
            if (!prefersReducedMotion() && height > 0) {
              const ghost = live.cloneNode(true);
              ghost.inert = true;
              ghost.setAttribute('aria-hidden', 'true');
              for (const node of ghost.querySelectorAll('[id]')) node.removeAttribute('id');
              collapsing.push({ key, ghost, height });
            }
          }
        }
      } else if (nextOpen.has(key)) {
        for (const motion of [...familyMotions]) {
          if (motion.ghost && motion.key === key) {
            interruptedFrom.set(key, motion.node.getBoundingClientRect().height);
            motion.animation.cancel();
            motion.node.remove();
            familyMotions.delete(motion);
          }
        }
      }
    }
    for (const motion of [...familyMotions]) {
      if (motion.ghost && !nextKeys.has(motion.key)) {
        motion.animation.cancel();
        motion.node.remove();
        familyMotions.delete(motion);
      }
    }
    return { view: null, previousOpen, collapsing, interruptedFrom };
  }

  function keepGhosts(card, captured) {
    if (viewMotion?.ghost && viewMotion.ghost.parentNode !== card) card.append(viewMotion.ghost);
    for (const motion of [...familyMotions]) {
      if (!motion.ghost) continue;
      const family = familyByKey(card, motion.key);
      if (!family) {
        motion.animation.cancel();
        motion.node.remove();
        familyMotions.delete(motion);
        continue;
      }
      motion.family = family;
      family.dataset.folding = 'true';
      family.open = true;
      if (motion.node.parentNode !== family) family.append(motion.node);
    }
    if (!captured) return;
    for (const item of captured.collapsing) {
      const family = familyByKey(card, item.key);
      if (!family) continue;
      family.dataset.folding = 'true';
      family.open = true;
      family.append(item.ghost);
      animateFamilyHeight(item.ghost, item.height, 0, { ghostKey: item.key, family });
    }
  }

  function play(card, captured) {
    if (!captured) return;
    if (captured.view) {
      if (card.scrollTop > 0) card.scrollTop = 0;
      const incoming = card.querySelector(VIEW_BODY_SELECTOR);
      if (incoming?.animate && !prefersReducedMotion()) {
        const { opacity, ghost, scrollTops } = captured.view;
        const incomingAnim = incoming.animate([{ opacity: 0 }, { opacity: 1 }], VIEW_FADE);
        const motion = { incoming: incomingAnim, outgoing: null, ghost, card };
        if (ghost) {
          card.append(ghost);
          const targets = [ghost, ...ghost.querySelectorAll('.sm-fleet, .edge-dock-accounts')];
          targets.forEach((node, index) => { if (scrollTops[index]) node.scrollTop = scrollTops[index]; });
          motion.outgoing = ghost.animate([{ opacity }, { opacity: 0 }], VIEW_FADE);
          motion.outgoing.finished.then(() => { if (viewMotion === motion) ghost.remove(); }, () => {});
        }
        viewMotion = motion;
        incomingAnim.finished.then(() => {
          if (viewMotion !== motion) return;
          motion.ghost?.remove();
          viewMotion = null;
        }, () => {});
      }
      return;
    }
    for (const family of card.querySelectorAll('details.edge-dock-session-family[data-key]')) {
      const key = family.dataset.key;
      const live = liveFamilyBody(family);
      if (!live || captured.previousOpen.has(key)) continue;
      pendingAnimate = true;
      delete family.dataset.folding;
      if (card.parentNode === contentLayer && !prefersReducedMotion()) {
        const to = live.getBoundingClientRect().height;
        const from = captured.interruptedFrom.get(key) ?? 0;
        if (to > 0 && Math.abs(to - from) > 0.5) animateFamilyHeight(live, from, to, { family });
      }
    }
  }

  function placement(cellId, height, payload, historyExpanded) {
    const sizeChanged = payload.placed?.cellId === cellId && payload.placed.height !== height;
    if (pendingAnimate && sizeChanged) anchored = true;
    const shouldAnchor = historyExpanded || anchored;
    const placed = payload.placed?.cellId === cellId && payload.placed.height === height
      && (payload.placed.historyAnchor !== undefined) === shouldAnchor;
    if (placed) {
      pendingAnimate = false;
      return { placed: true, anchored: shouldAnchor, animating: false };
    }
    const animating = (dockHistory ? historyMotions.size > 0 : false) || familyMotions.size > 0 || pendingAnimate;
    pendingAnimate = false;
    return { placed: false, anchored: shouldAnchor, animating };
  }

  return { clear, reset, settledDelta, capture, keepGhosts, play, placement };
})() : null;

const isPluginProvider = id => typeof window.TokenMonitorLimitProviders?.isPluginLimitModuleId === 'function'
  && window.TokenMonitorLimitProviders.isPluginLimitModuleId(String(id || ''));
const dockHistory = surface === 'bubble' && bridge.readLimitHistory ? {
  key: provider => LIMIT_PROVIDER_IDS.includes(provider.provider) || isPluginProvider(provider.provider)
    ? window.TokenMonitorLimitsHistoryIdentity.historyRowKey(provider) : null,
  activeKey: () => inlineHistory?.data.key,
  switchImmediately: false,
  open: openDockHistory,
  rememberWindow(_provider, windowKey) {
    if (!inlineHistory) return;
    const { cell, reveal } = state.payload;
    const { data, interactive } = inlineHistory;
    bridge.rememberLimitHistoryWindow?.({ key: data.key, cellId: cell.id, reveal, interactive, windowKey });
  },
  // Entering another account switches to it, so only leaving towards something
  // else folds a hover expansion away; a clicked one stays until clicked again.
  enter() { clearTimeout(historyCollapseTimer); },
  leave(key) {
    if (pendingHistory?.key === key && !pendingHistory.interactive) pendingHistory = null;
    const expansion = inlineHistory;
    if (!expansion || expansion.interactive) return;
    clearTimeout(historyCollapseTimer);
    historyCollapseTimer = setTimeout(() => {
      if (inlineHistory !== expansion || expansion.interactive) return;
      if (pendingHistory?.expansion === expansion) pendingHistory = null;
      inlineHistory = null;
      renderBubble(state.payload);
    }, 160);
  }
} : null;
let historyCollapseTimer = null;

async function readDockHistory(key, interactive, expansion = null) {
  const { cell, reveal } = state.payload;
  const request = { key, interactive, cellId: cell.id, reveal };
  const pending = { ...request, expansion };
  pendingHistory = pending;
  try {
    // A quota publication or settings change can supersede a read without
    // invalidating the account.
    while (pendingHistory === pending && (!expansion || inlineHistory === expansion)) {
      pending.invalidated = false;
      const data = await bridge.readLimitHistory(request);
      if (pendingHistory !== pending || (expansion && inlineHistory !== expansion)) return;
      if (pending.invalidated || data === undefined) continue;
      if (data && expansion) expansion.data = data;
      else if (data) inlineHistory = { data, interactive };
      else if (inlineHistory?.data.key === key) inlineHistory = null;
      else return;
      renderBubble(state.payload);
      return;
    }
  } finally {
    if (pendingHistory === pending) pendingHistory = null;
  }
}

async function openDockHistory(key, _rect, interactive) {
  const row = [...contentLayer.querySelectorAll('[data-limit-history]')].find(node => node.dataset.limitHistory === key);
  const payload = state.payload;
  const card = row?.closest('.edge-dock-card');
  if (!card || card.dataset.cellId !== payload.cell?.id || card.dataset.reveal !== String(payload.reveal)
      || payload.cell?.kind !== 'provider' || appearance().limitsHistoryOpenMode === 'off') return;
  if (key === inlineHistory?.data.key) {
    if (!interactive) return;
    pendingHistory = null;
    if (inlineHistory.interactive) {
      inlineHistory = null;
      renderBubble(payload);
    } else inlineHistory.interactive = true;
    return;
  }
  if (!interactive && (inlineHistory?.interactive || pendingHistory?.interactive)) return;
  await readDockHistory(key, interactive);
}

function createCardWindowsView(cell = () => state.payload?.cell, forecast = () => cardForecast) {
  return limitWindowsViewApi.createLimitWindowsView({
    document,
    t,
    settings: appearance,
    history: dockHistory,
    tooltipTop: cardTooltipTop,
    detachedSpendTooltip,
    currentLocale: () => state.locale,
    presentation: limitPresentationApi,
    // Which device a row's reading came from — "· imac-m1" beside the provider's
    // own source label. The card has no settings and no device list, so both
    // facts ride the cell it is rendering, the same way its account set does.
    provenanceContext: () => cell()?.provenanceContext || {},
    motion: limitResetMotionApi,
    tooltip: {
      hasOpened: () => limitTooltip.opened,
      markOpened() {
        limitTooltip.opened = true;
      },
      release() {}
    },
    formatCompact: formatTokens,
    compactTokenThreshold: () => compactTokenApi.compactTokenUnitThreshold(
      compactTokenApi.effectiveCompactTokenUnits(appearance().compactTokenUnits, state.locale),
      state.locale
    ),
    formatMoney: balanceDisplay.formatMoney,
    formatCompactMoney: (value, currency) => balanceDisplay.formatCompactMoney(
      value, currency, appearance().compactTokenUnits, state.locale
    ),
    formatPercent: (value) => (Number.isFinite(Number(value)) ? `${Math.round(Number(value))}%` : '--'),
    formatDuration: presentation.formatResetDuration,
    formatLimitBoundary: limitPresentationApi.limitBoundaryText,
    limitFillPercent,
    limitModeSuffix,
    optionalFiniteNumber,
    colorWithAlpha,
    applyBarScale,
    creditsAmount: balanceDisplay.creditsAmount,
    creditsCurrency: balanceDisplay.creditsCurrency,
    creditsMeterPercent: balanceDisplay.creditsMeterPercent,
    isCreditsWindow: balanceDisplay.isCreditsWindow,
    spendWindow: balanceDisplay.spendWindow,
    limitWindowLabel: limitWindowLabels.limitWindowLabel,
    mimoAccountGroups,
    mimoProductLabel,
    limitWindowText: limitWindowTextApi.limitWindowText,
    accountIdentity: accountIdentityApi,
    accountControl: codexAccountControl,
    codexAccounts: projectedAccounts,
    antigravityAccounts: { control: antigravityAccountControl, ...projectedAccounts },
    // Probed off the stylesheet the dock borrows, so the card can never disagree
    // with the page about which providers have a mark.
    pluginMark: id => { const module = pluginQuotaMetadata(id); return module ? pluginViewsApi.navigationIcon(document, module, 12) : null; },
  hasMark: hasMask,
    formatAgo: relativeAgo,
    // The renderer names the intent; the main process owns the URL.
    openExternal: () => bridge.openResetForecastSource?.(),
    // The subscription records the widget holds, pushed with the appearance. The
    // card's plan cell decorates itself from them exactly as the page's does —
    // same rows, same wording — so a recorded subscription shows the same hover
    // card here as it does there. What is not pushed is nothing: an empty list
    // renders a plain plan label on both surfaces.
    subscriptionApi: subscriptionDisplayApi,
    subscriptionText: subscriptionTextApi,
    currencyApi,
    formatCost,
    subscriptions: () => appearance().subscriptions,
    // The row being decorated is one of this card's own accounts, and a record
    // binds through the same list the page matches against — every account the
    // provider has, never the rows this card happens to draw, or
    // matchProviderAccount()'s sole-account fallback would bind a record to
    // whichever row asked. The composer can hide an account from the card without
    // it leaving the provider, so the cell carries that list beside its rows.
    subscriptionAccounts: () => cell()?.subscriptionAccounts || [],
    // What this month's tokens would have cost, which the subscription card
    // compares the plan's price against. It rides the cell because it changes with
    // every stats push, while the appearance is only re-pushed on a settings edit.
    monthClientCosts: () => cell()?.monthClientCosts,
    resetForecast: () => ({ busy: false, forecast: forecast() }),
    // The same row button as the Limits page. Available when the card's bridge
    // carries it; built-in providers refresh the limits runtime and plugin
    // module rows refresh through their plugin runtime.
    accountRefresh: {
      available: (provider) => typeof bridge.refreshLimitAccount === 'function'
        && (LIMIT_PROVIDER_IDS.includes(provider?.provider) || isPluginProvider(provider?.provider)),
      probes: () => limitProbes,
      refresh: (provider) => bridge.refreshLimitAccount(provider.provider, {
        accountKey: provider.accountKey,
        accountEmail: provider.accountEmail,
        accountName: provider.accountName,
        accountLabel: provider.accountLabel,
        sourceDetail: provider.sourceDetail
      })
    }
  });
}
// Probes the limits runtime is running right now, whoever started them.
let limitProbes = [];
const limitWindowsView = createCardWindowsView();
bridge.onLimitProbes?.((probes) => {
  limitProbes = Array.isArray(probes) ? probes : [];
  limitWindowsView.syncLimitRefreshButtons();
});

// ---- Edges --------------------------------------------------------------------

const isHorizontal = (side) => side === 'top' || side === 'bottom';

// ---- Silhouette -------------------------------------------------------------

// The path arrives from the main process, which derived it together with the
// native mask, so the painted tint and the clipped glass cannot disagree.
function updateShape(payload) {
  const shape = payload.shape;
  const key = shape?.key || '';
  if (shapeLayer.dataset.key === key) return;
  shapeLayer.dataset.key = key;
  shapeLayer.replaceChildren();
  if (surface === 'rail') {
    // While the rail unfurls, its cells fade in at the body's growing ends
    // rather than sitting past the silhouette's edge on bare desktop.
    const body = shape?.body;
    const zoom = payload.zoom || 1;
    contentLayer.classList.toggle('is-unfurling', Boolean(body));
    contentLayer.style.setProperty('--edge-dock-unfurl-top', body ? `${body.top / zoom}px` : '');
    contentLayer.style.setProperty('--edge-dock-unfurl-bottom', body ? `${body.bottom / zoom}px` : '');
  }
  if (surface === 'bubble') {
    // The whole reading travels with the painted frame. The clip is offset
    // into the same local space, so content cannot vanish between distant cells.
    contentLayer.style.transform = shape?.contentBounds ? `translateY(${shape.contentBounds.y / (payload.zoom || 1)}px)` : '';
    contentLayer.style.height = '';
    contentLayer.style.overflow = '';
    contentLayer.style.clipPath = shape?.contentBounds ? 'url(#edge-dock-card-clip)' : '';
    if (shape?.contentBounds) {
      const defs = document.createElementNS(SVG_NS, 'defs');
      const clip = document.createElementNS(SVG_NS, 'clipPath');
      clip.setAttribute('id', 'edge-dock-card-clip');
      clip.setAttribute('clipPathUnits', 'userSpaceOnUse');
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', shape.d);
      path.setAttribute('transform', `translate(0 ${-shape.contentBounds.y / (payload.zoom || 1)}) scale(${1 / (payload.zoom || 1)})`);
      clip.append(path);
      defs.append(clip);
      shapeLayer.append(defs);
    }
  }
  if (!shape?.d) return;
  shapeLayer.setAttribute('viewBox', `0 0 ${shape.width} ${shape.height}`);
  shapeLayer.setAttribute('preserveAspectRatio', 'none');
  const fill = document.createElementNS(SVG_NS, 'path');
  fill.setAttribute('class', 'edge-dock-shape-fill');
  fill.setAttribute('d', shape.d);
  const line = document.createElementNS(SVG_NS, 'path');
  line.setAttribute('class', 'edge-dock-shape-line');
  line.setAttribute('d', shape.outline || shape.d);
  shapeLayer.append(fill, line);
}

// ---- Peek ----------------------------------------------------------------

let refreshButton = null;
let refreshBusy = false;
let refreshResult = '';
let refreshFeedbackTimer = null;
let refreshVisit = 0;

function ensureRefreshButton() {
  if (!refreshButton) {
    refreshButton = el('button', 'edge-dock-refresh');
    refreshButton.type = 'button';
    const icon = el('span', 'edge-dock-refresh-icon');
    icon.setAttribute('aria-hidden', 'true');
    refreshButton.append(icon);
    refreshButton.addEventListener('click', (event) => {
      event.stopPropagation();
      void refreshDockLimits();
    });
  }
  paintRefreshButton();
  return refreshButton;
}

function resetRefreshVisit() {
  refreshVisit++; clearTimeout(refreshFeedbackTimer);
  refreshBusy = false; refreshResult = '';
}

function paintRefreshButton() {
  if (!refreshButton) return;
  const key = refreshBusy ? 'refreshButton.refreshing'
    : refreshResult === 'success' ? 'refreshButton.refreshed'
      : refreshResult === 'error' ? 'refreshButton.failed' : 'edgeDock.refreshLimits';
  refreshButton.setAttribute('aria-label', t(key));
  refreshButton.setAttribute('aria-busy', String(refreshBusy));
  refreshButton.disabled = refreshBusy || state.payload?.refreshable !== true;
  refreshButton.dataset.state = refreshBusy ? 'busy' : refreshResult;
}

async function refreshDockLimits() {
  const allowed = surface === 'notch'
    ? state.payload?.expanded === true && state.payload?.refreshEnabled === true
    : state.payload?.peekMode === 'refresh';
  if (refreshBusy || !allowed || state.payload?.refreshable !== true) return;
  const visit = refreshVisit;
  clearTimeout(refreshFeedbackTimer);
  refreshBusy = true;
  refreshResult = '';
  paintRefreshButton();
  try {
    const result = await bridge.refreshLimits();
    if (visit === refreshVisit) refreshResult = result?.ok === true ? 'success' : 'error';
  } catch {
    if (visit === refreshVisit) refreshResult = 'error';
  } finally {
    if (visit === refreshVisit) {
      refreshBusy = false;
      paintRefreshButton();
      refreshFeedbackTimer = setTimeout(() => {
        refreshResult = '';
        paintRefreshButton();
      }, 1800);
    }
  }
}

function renderPeek(payload) {
  root.dataset.side = payload.side;
  root.dataset.peekMode = payload.peekMode || 'handle';
  // Sized to the window's own geometry rather than the viewport, in case AppKit
  // clamped the window wider than asked and the extra pixels lie off-screen.
  // The geometry is in window pixels and the page is zoomed to the dock's size.
  const zoom = payload.zoom || 1;
  root.style.width = `${(payload.shape?.width || 10) / zoom}px`;
  root.style.height = `${(payload.shape?.height || 88) / zoom}px`;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (state.payload === payload) bridge.peekPainted?.(payload.peekMode || 'handle', payload.shape?.key);
  }));
  if (payload.peekMode === 'refresh') {
    root.setAttribute('aria-label', '');
    root.classList.remove('is-handle-hidden');
    ensureRefreshButton();
    if (contentLayer.firstChild !== refreshButton) contentLayer.replaceChildren(refreshButton);
    paintRefreshButton();
    return;
  }
  root.setAttribute('aria-label', t('settings.display.edgeDock'));
  // The handle is the silhouette itself (updateShape), tinted and outlined as the
  // rail is; the refresh button is the only content this window carries.
  if (contentLayer.firstChild) contentLayer.replaceChildren();
  // The handle's exit is a move, not a blink, so the withdrawn pose is held as a
  // class and one transition carries it both ways (see the handle's rules). The
  // class goes on with the first render, which is what keeps a page that loads
  // with the rail already open from animating into a pose it starts in.
  root.classList.toggle('is-handle-hidden', payload.peeking !== true);
}

if (surface === 'peek') root.addEventListener('click', () => {
  if (state.payload?.peekMode !== 'refresh') bridge.click(null);
});

// On macOS the handle and floating rail pass the pointer through with moves still
// forwarded here, so reporting them lets the main process take the pointer as
// it reaches the handle rather than at its next cursor poll. The report carries
// no position: the main process reads the cursor itself.
if (surface === 'peek' || surface === 'rail' || surface === 'bubble') {
  const reportPointer = () => {
    if (surface !== 'peek' ? state.payload?.platform === 'darwin' : state.payload?.peekMode !== 'refresh') bridge.pointer();
  };
  document.addEventListener('mousemove', reportPointer);
  document.documentElement.addEventListener('mouseleave', reportPointer);
}

// The notch window passes the pointer through, with its moves forwarded, until
// the main process sees the pointer on the shell. Moves are reported once a
// frame so the shell takes input as the pointer arrives; presses and wheel
// events only reach the page while it does, and the main process decides what
// they mean from the cursor position.
if (surface === 'notch') {
  let pointerFrame = 0;
  const reportPointer = () => {
    if (pointerFrame) return;
    pointerFrame = requestAnimationFrame(() => { pointerFrame = 0; bridge.pointer(); });
  };
  document.addEventListener('mousemove', reportPointer);
  document.documentElement.addEventListener('mouseleave', () => bridge.pointer());
  document.addEventListener('mousedown', (event) => { if (event.button === 0) bridge.press(); });
  // Line-based deltas are rare on macOS; scale them to points like Chromium.
  window.addEventListener('wheel', (event) => {
    const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerHeight : 1;
    bridge.wheel(event.deltaX * scale, event.deltaY * scale);
  }, { passive: true });
}

// ---- Rail ----------------------------------------------------------------

function ringNode(remainingPercent, color, mark) {
  const ring = el('div', 'edge-dock-ring');
  ring.style.setProperty('--ring-color', color);
  // Chromium interpolates color-mix() filter colours near black. Supply legacy
  // RGBA so the hover shadow keeps the ring's colour throughout the transition.
  const glowColor = color === 'var(--text)' ? getComputedStyle(document.documentElement).getPropertyValue('--text') : color;
  ring.style.setProperty('--mark-glow-color', colorWithAlpha(glowColor, 0.55));
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 42 42');
  svg.setAttribute('aria-hidden', 'true');
  const track = document.createElementNS(SVG_NS, 'circle');
  track.setAttribute('class', 'edge-dock-ring-track');
  // The consumed part of the ring is a tint of the provider's own colour, the
  // same treatment as the limit meters' track.
  const trackRgb = parseColor(color);
  if (trackRgb) track.style.stroke = `rgba(${trackRgb.join(', ')}, 0.2)`;
  const fill = document.createElementNS(SVG_NS, 'circle');
  fill.setAttribute('class', 'edge-dock-ring-fill');
  for (const circle of [track, fill]) {
    circle.setAttribute('cx', '21');
    circle.setAttribute('cy', '21');
    circle.setAttribute('r', String(RING_RADIUS));
  }
  // The ring always shows what is left, whatever the text mode: a ring that
  // emptied as a quota recovered would read backwards next to its neighbours.
  const remaining = remainingPercent === null ? 0 : Math.max(0, Math.min(100, remainingPercent));
  fill.setAttribute('stroke-dasharray', String(RING_CIRCUMFERENCE));
  fill.setAttribute('stroke-dashoffset', String(RING_CIRCUMFERENCE * (1 - remaining / 100)));
  if (remainingPercent === null) fill.style.opacity = '0';
  svg.append(track, fill);
  // The two activity indicators animate an HTML <span> around their <svg>:
  // Chromium runs that on the compositor, but the same animation on the <svg>
  // itself restyles the page on the main thread every frame.
  const waiting = el('span', 'edge-dock-ring-waiting');
  waiting.setAttribute('aria-hidden', 'true');
  const waitingSvg = document.createElementNS(SVG_NS, 'svg');
  waitingSvg.setAttribute('viewBox', '0 0 42 42');
  const waitingCircle = document.createElementNS(SVG_NS, 'circle');
  waitingCircle.setAttribute('cx', '21');
  waitingCircle.setAttribute('cy', '21');
  waitingCircle.setAttribute('r', '14');
  waitingSvg.append(waitingCircle);
  waiting.append(waitingSvg);
  if (appearance().edgeDockRunningIndicatorEnabled === false) {
    ring.append(svg, mark, waiting);
    return ring;
  }
  // A separate inner arc reports work without moving the quota reading. The DOM
  // is retained across pushes; let CSS keep its timeline without retiming it.
  const spinner = el('span', 'edge-dock-ring-spinner');
  spinner.setAttribute('aria-hidden', 'true');
  const spinnerSvg = document.createElementNS(SVG_NS, 'svg');
  spinnerSvg.setAttribute('viewBox', '0 0 42 42');
  const arc = document.createElementNS(SVG_NS, 'circle');
  arc.setAttribute('cx', '21');
  arc.setAttribute('cy', '21');
  arc.setAttribute('r', '14');
  arc.setAttribute('stroke-dasharray', `${7 * Math.PI} ${21 * Math.PI}`);
  spinnerSvg.append(arc);
  spinner.append(spinnerSvg);
  ring.append(svg, spinner, mark, waiting);
  return ring;
}

function providerCellNode(cell) {
  const node = el('div', 'edge-dock-cell');
  node.dataset.status = cell.status;
  // Work in flight for this provider's tools, asked of the rows at paint time for
  // same reason the sessions cell asks: running expires on a clock. The inner
  // spinner is independent of quota, since tokens may be billed to another
  // endpoint. It also remains visible when the quota is empty or stale. Hiding
  // the card's session list does not hide the running signal.
  const running = runningSessionSummary(cell.sessions).count;
  const waiting = presentation.waitingSessionSummary(cell.sessions).count;
  if (running > 0) node.dataset.running = 'yes';
  if (waiting > 0) node.dataset.waiting = 'yes';
  const color = limitProviderColor(cell.provider);
  const shown = presentation.displayPercent(cell.remainingPercent, appearance().showLimitUsed === true);
  const value = el('span', 'edge-dock-value');
  const unlimited = cell.creditsUnlimited ? t('settings.thirdparty.unlimited') : '';
  const hasCreditsAmount = Boolean(cell.credits) && cell.credits.amount !== null && cell.credits.amount !== undefined;
  if (hasCreditsAmount) {
    value.textContent = balanceDisplay.formatCompactMoney(
      cell.credits.amount, cell.credits.currency, appearance().compactTokenUnits, state.locale
    );
  } else if (unlimited) {
    value.textContent = '∞';
  } else {
    value.textContent = shown === null ? '--' : `${Math.round(shown)}%`;
  }
  // What a refill motion compares against to recognise a real reset on this
  // cell: the headline's account and window identities ride the key, so a
  // headline that swapped to another account or pool is never animated as one.
  // The figure's roll keys on the same identity for the same reason.
  node.dataset.ringMotionKey = `${cell.id}\0${cell.headlineAccount || ''}\0${cell.headlineWindowKey || ''}`;
  markRoll(value, `${node.dataset.ringMotionKey}:value`, hasCreditsAmount ? Number(cell.credits.amount) : shown, reading => hasCreditsAmount
    ? balanceDisplay.formatCompactMoney(reading, cell.credits.currency, appearance().compactTokenUnits, state.locale) : `${Math.round(reading)}%`);
  node.dataset.ringRemaining = cell.remainingPercent === null || cell.remainingPercent === undefined
    ? ''
    : String(cell.remainingPercent);
  node.dataset.ringDisplay = cell.credits || shown === null ? '' : String(shown);
  node.dataset.ringResetAt = cell.resetsAt || '';
  // Colour answers "how close is the closest quota to empty"; the figure itself
  // answers "what does the primary window say" (0% when a quota is spent).
  // Splitting the two lets a tight secondary window warn without turning the
  // headline into whichever window is lowest this minute.
  // A cell printing a balance has no quota percentage behind it, and `unknown`
  // would grey the figure out as if nothing had answered. The money is the answer,
  // so it keeps the normal ink; a balance that does carry a reading — OpenRouter's
  // derived percentage — is still coloured by how tight that reading is.
  const severitySource = cell.severityPercent ?? cell.remainingPercent;
  value.dataset.severity = (hasCreditsAmount || unlimited) && (severitySource === null || severitySource === undefined)
    ? 'ok'
    : displaySeverity(severitySource);
  node.append(ringNode(cell.remainingPercent, color, markNode(cell.provider, null, false, { limit: true })), value);
  // The spinner is decorative and carries no text, so the state it announces is
  // spoken here instead, from the same reading it is drawn from.
  const spoken = [providerLabel(cell.provider), unlimited || value.textContent];
  if (running > 0) spoken.push(t('edgeDock.runningCount', { count: running }));
  if (waiting > 0) spoken.push(t('edgeDock.waitingCount', { count: waiting }));
  node.setAttribute('aria-label', spoken.join(' '));
  return node;
}

function formatRate(rate) {
  const value = Math.max(0, Number(rate) || 0);
  if (value > 0 && value < 0.1) return '<0.1';
  if (value > 0 && value < 1) return value.toLocaleString(state.locale, { maximumFractionDigits: 1 });
  return formatTokens(value);
}

function formatCacheHitRate(rate) {
  if (!Number.isFinite(rate)) return '—';
  const value = Math.max(0, rate);
  const percent = (number) => number.toLocaleString(state.locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1
  }) + '%';
  if (value > 0 && value < 0.1) return '<' + percent(0.1);
  return percent(value);
}

function cacheHitDetail(cell) {
  return t('edgeDock.cacheHit.detail', {
    hit: formatTokens(cell.hit),
    miss: formatTokens(cell.miss)
  });
}

function statLabel(metric) {
  if (metric.startsWith('sys')) return window.SystemMonitor.label(metric);
  if (metric === 'liveRate') return t('edgeDock.stat.liveRate');
  if (metric === presentation.SESSIONS_METRIC) return t('edgeDock.sessions');
  return t(`edgeDock.period.${metric}`);
}

// Rail-width money: whole units past 100 and compact notation past 10k, so a
// figure like HK$569.82 does not overflow a 56px readout. The card keeps the
// full-precision figure. The compact form goes through the same shared helper
// as the tray and dashboard, so it follows the token unit system — a localized
// user sees 萬/億 here too, never 億 beside K.
function formatRailCost(value, unpricedTokens) {
  if (unpricedTokens > 0) return '—';
  const code = currencyApi.normalizeCurrency(appearance().currency);
  const amount = Math.abs(currencyApi.convertUsd(value, code));
  if (amount >= 10_000) {
    return compactMoneyApi.formatCompactCurrencyFromUsd(
      Math.abs(value), code, appearance().compactTokenUnits, state.locale
    );
  }
  const symbol = currencyApi.CURRENCY_RATES[code].symbol;
  const digits = Math.min(currencyApi.currencyFractionDigits(code), amount >= 100 ? 0 : amount >= 10 ? 1 : 2);
  if (digits === 2) return currencyApi.formatCurrencyAmount(amount, code);
  return `${symbol}${amount.toFixed(digits)}`;
}

function statShortLabel(cell) {
  if (cell.metric === 'liveRate') return t(cell.rateMode === 'burn' ? 'edgeDock.rate.burnUnit' : 'edgeDock.rate.speedUnit');
  if (cell.metric === presentation.SESSIONS_METRIC) return t('edgeDock.statGlyph.sessions');
  return t(`edgeDock.periodShort.${cell.metric}`);
}

// The live token rate on a sessions cell's third line, shaped like the live-rate
// item's own readout so the two cards read alike. Muted while idle rather than
// blank: "no traffic right now" is a reading, not an absence of one.
function cellRateNode(cell) {
  const missing = cell.rate === null || cell.rate === undefined;
  const node = el('span', 'edge-dock-cell-rate');
  node.classList.toggle('is-idle', missing || cell.rateIdle === true);
  // No tooltip on this line. A `title` needs the pointer to rest on the node, but
  // hovering this cell opens its card after bubbleDelayMs (70ms), so the tooltip
  // is never reached - and the wording it would carry describes the live-rate
  // item's readout, which really does toggle rate mode on click while this cell
  // opens its card. A tooltip nobody can read is not worth five translations.
  node.append(
    markRoll(el('span', 'edge-dock-cell-rate-value', missing ? '—' : formatRate(cell.rate)), `${cell.id}:rate`, cell.rate, formatRate),
    el('span', 'edge-dock-cell-rate-unit', t(cell.rateMode === 'burn' ? 'edgeDock.rate.burnUnit' : 'edgeDock.rate.speedUnit'))
  );
  return node;
}

// The tools with a session running right now, as their own marks. This is what the
// cell can say that no other cell can: which tools are working, in one glance,
// including the tools that have no quota to draw a ring from. The count beside
// them covers the marks that did not fit. Drawn only when the item's cell detail
// asks for marks rather than a rate (see statCellNode).
// How many tool marks fit the 56px cell beside its headline. Past this the
// remainder is a count rather than a mark shrunk past legibility. A drawing
// limit, so it lives here rather than in the projection.
const CELL_MARK_LIMIT = 3;

function runningMarksNode(cell, now = Date.now()) {
  // Derived from the rows at paint time, not from a count frozen into the cell:
  // running expires on a clock, so a rail that never re-projects would keep
  // drawing marks for work that has stopped (see presentation.js).
  const { clients, clientCount } = runningSessionSummary(cell.sessions, now);
  if (!clients.length) return null;
  const row = el('span', 'edge-dock-cell-marks');
  for (const client of clients.slice(0, CELL_MARK_LIMIT)) {
    row.append(markNode(client, clientColors[client] || clientColors.default));
  }
  const rest = clientCount - Math.min(clients.length, CELL_MARK_LIMIT);
  if (rest > 0) row.append(el('span', 'edge-dock-cell-more', `+${rest}`));
  return row;
}

// Caption, tokens, and the period's cost in a smaller line beneath: one item
// per period rather than separate token and cost items, since the two are read
// together. Usage has no quota to measure against, so it gets text, not a ring.
function statCellNode(cell, rollSnapshot) {
  const node = el('div', 'edge-dock-cell');
  node.dataset.metric = cell.metric;
  if (cell.metric.startsWith('sys')) {
    if (cell.metric === 'sysFleet') node.classList.add('edge-dock-cell-stat');
    node.append(window.SystemMonitor.meter('rail', cell.metric, ringNode));
    return node;
  }
  node.classList.add('edge-dock-cell-stat');
  node.append(el('span', 'edge-dock-stat-label', statShortLabel(cell)));
  if (cell.metric === 'liveRate') {
    node.classList.toggle('is-idle', cell.idle === true);
    node.setAttribute('aria-description', t('edgeDock.rate.switch'));
    const rate = markRoll(el('span', 'edge-dock-stat-value', cell.rate === null || cell.rate === undefined ? '—' : formatRate(cell.rate)),
      `${cell.id}:value`, cell.rate, formatRate);
    // Keep the integer reels across comparable updates. The normal roll owns
    // its text nodes, so give that path a separate reconciliation identity.
    const previous = rollSnapshot.get(rate.dataset.rollKey)?.text;
    if (state.payload?.platform === 'darwin' && !cell.idle && !prefersReducedMotion()
      && tokenNumberAnimationApi.normalize(appearance().tokenNumberAnimation) === 'roll'
      && /^\d{1,4}$/.test(rate.dataset.rollText)
      && (!previous || (/^\d+$/.test(previous) && previous.length === rate.dataset.rollText.length))) {
      rate.dataset.domKind = 'rate-digits';
      rate.replaceChildren(el('span', 'sr-only', rate.dataset.rollText));
      for (const digit of rate.dataset.rollText) {
        const place = el('span', 'rail-digit');
        place.setAttribute('aria-hidden', 'true');
        place.style.setProperty('--reading', digit);
        place.append(el('span', 'rail-out'), el('span', 'rail-in'));
        rate.append(place);
      }
    }
    node.append(rate);
  } else if (cell.metric === presentation.SESSIONS_METRIC) {
    // Nothing running is a real reading, not a missing one, so the zero is
    // shown - muted, exactly as the live-rate cell mutes its own idle state.
    // Asked of the rows at paint time, so a cell left on screen stops claiming a
    // running session the moment that session crosses the ten-minute window.
    const running = runningSessionSummary(cell.sessions).count;
    node.classList.toggle('is-idle', running === 0);
    node.append(markRoll(el('span', 'edge-dock-stat-value', String(running)), `${cell.id}:value`, running, value => String(Math.round(value))));
    // The third line is the item's own choice: the tools with work in flight, or
    // the live token rate. Rate mode keeps its line even with nothing running, so
    // the cell does not change height as work starts and stops.
    if (cell.cellDetail === 'rate') {
      node.append(cellRateNode(cell));
    } else {
      const marks = runningMarksNode(cell);
      if (marks) node.append(marks);
    }
  } else if (cell.metric === 'cacheHit') {
    node.classList.toggle('is-idle', cell.available !== true);
    const value = el('span', 'edge-dock-stat-value', formatCacheHitRate(cell.rate));
    node.append(value);
  } else if (!cell.available) {
    node.classList.add('is-idle');
    node.append(el('span', 'edge-dock-stat-value', '—'));
  } else {
    node.append(
      markRoll(el('span', 'edge-dock-stat-value', formatTokens(cell.totalTokens)), `${cell.id}:value`, cell.totalTokens, formatTokens),
      markRoll(el('span', 'edge-dock-stat-cost', formatRailCost(cell.costUsd, cell.unpricedTokens)), `${cell.id}:cost`, cell.costUsd, value => formatRailCost(value, cell.unpricedTokens))
    );
  }
  // The tool marks are decorative: the count beside them already says how many
  // are running, so folding their (empty) text into the label would only add
  // whitespace. Everything else keeps contributing to it.
  const readout = [...node.children]
    .filter((child) => !child.classList.contains('edge-dock-cell-marks'))
    .slice(1)
    .map((child) => child.textContent)
    .filter(Boolean)
    .join(' ');
  // The marks themselves are mask-painted spans with no text, so the tools they
  // name are spoken here instead: which tools are working is the whole point of
  // this cell, and it cannot ride on the marks alone. Named from the same summary
  // the marks are drawn from, so the label and the picture cannot disagree, and
  // read from the rows rather than from a frozen field so it ages with them.
  const workingTools = cell.metric === presentation.SESSIONS_METRIC
    ? runningSessionSummary(cell.sessions).clients.map((client) => clientLabel(client))
    : [];
  const spokenParts = cell.metric === presentation.SESSIONS_METRIC
    // The count already reads as a number in `readout`; the tools are appended only
    // when there are any, so a quiet cell does not end with an empty clause.
    ? [statLabel(cell.metric), readout, workingTools.join(', ')]
    : [statLabel(cell.metric), readout];
  if (cell.metric === 'cacheHit' && cell.available) spokenParts.push(cacheHitDetail(cell));
  const spoken = spokenParts.filter(Boolean).join(' ').trim();
  node.setAttribute('aria-label', spoken);
  return node;
}

// ---- Reset refill motion --------------------------------------------------
// A quota resetting to full plays the same refill the Limits page's meters
// play: the arc sweeps to full, the figure counts up to meet it, and a flare
// lands with the last of the sweep. Whether a push is a real reset is
// resetMotion.js's call — this only paints its answer. The card's quota rows
// go through the shared animator itself (commitCard); the ring is the dock's
// own DOM, so its half of the same motion lives here, paced by the same
// constants.

const ringResetMotions = new WeakMap();
const ringArcAnimations = new WeakMap();
const ringNumberAnimations = new Map();
const RING_MOTION_EASING = limitResetAnimatorApi.EASING;
const RING_GLOW_MS = limitResetAnimatorApi.GLOW_MS;
const RING_GLOW_LEAD_MS = limitResetAnimatorApi.GLOW_LEAD_MS;

function captureRingResetMotion(scope = railNode) {
  const snapshot = new Map();
  for (const cell of scope?.querySelectorAll('.edge-dock-cell[data-ring-motion-key]') || []) {
    const key = cell.dataset.ringMotionKey;
    const circle = cell.querySelector('.edge-dock-ring-fill');
    const entry = {
      remainingPercent: cell.dataset.ringRemaining,
      displayPercent: cell.dataset.ringDisplay,
      resetsAt: cell.dataset.ringResetAt,
      motion: ringResetMotions.get(circle)
    };
    // The next render owns the reading, including non-reset updates. Valid
    // resumed motions are registered again by animateRingResets below.
    ringResetMotions.delete(circle);
    const ring = cell.querySelector('.edge-dock-ring');
    // Only retire our refill effect. CSS owns live quota and hover transitions.
    ringArcAnimations.get(circle)?.cancel();
    ringArcAnimations.delete(circle);
    for (const flare of ring?.querySelectorAll('.edge-dock-ring-complete') || []) {
      for (const animation of flare.getAnimations()) animation.cancel();
      flare.remove();
    }
    const value = cell.querySelector('.edge-dock-value');
    const number = ringNumberAnimations.get(value);
    if (number) cancelAnimationFrame(number.handle);
    ringNumberAnimations.delete(value);
    // Ambiguous identities are safer left static than animated on the wrong cell.
    snapshot.set(key, snapshot.has(key) ? null : entry);
  }
  return snapshot;
}

// The arc itself. stroke-dashoffset is the property the circle already paints
// from; a WAAPI pass on it overrides the ring's 420ms CSS transition for the
// run, then lets go — the attribute already holds the target.
function animateRingArc(circle, from, to, duration, startedAt) {
  if (!circle?.animate) return;
  ringArcAnimations.get(circle)?.cancel();
  ringArcAnimations.delete(circle);
  const fromOffset = RING_CIRCUMFERENCE * (1 - Math.max(0, Math.min(100, from)) / 100);
  const toOffset = RING_CIRCUMFERENCE * (1 - Math.max(0, Math.min(100, to)) / 100);
  if (Math.abs(toOffset - fromOffset) < 0.001) return;
  const animation = circle.animate([
    { strokeDashoffset: `${fromOffset}px` },
    { strokeDashoffset: `${toOffset}px` }
  ], {
    duration,
    easing: RING_MOTION_EASING,
    fill: 'backwards'
  });
  ringArcAnimations.set(circle, animation);
  if (startedAt !== null) animation.startTime = startedAt;
}

function animateRingPercent(el, from, to, duration, startedAt = performance.now()) {
  if (!el) return;
  const previous = ringNumberAnimations.get(el);
  if (previous) cancelAnimationFrame(previous.handle);
  ringNumberAnimations.delete(el);
  if (prefersReducedMotion() || !Number.isFinite(from) || !Number.isFinite(to) || from === to) {
    el.textContent = `${Math.round(to)}%`;
    return;
  }
  const delta = to - from;
  const entry = { handle: 0, target: to };
  const initialProgress = Math.max(0, Math.min(1, (performance.now() - startedAt) / duration));
  let renderedText = `${Math.round(from + delta * (1 - ((1 - initialProgress) ** 2)))}%`;
  el.textContent = renderedText;
  function frame(now) {
    if (!el.isConnected) {
      if (ringNumberAnimations.get(el) === entry) ringNumberAnimations.delete(el);
      return;
    }
    if (prefersReducedMotion()) {
      el.textContent = `${Math.round(to)}%`;
      if (ringNumberAnimations.get(el) === entry) ringNumberAnimations.delete(el);
      return;
    }
    const progress = Math.min(1, (now - startedAt) / duration);
    const eased = 1 - ((1 - progress) * (1 - progress));
    const nextText = `${Math.round(from + delta * eased)}%`;
    if (nextText !== renderedText) {
      renderedText = nextText;
      el.textContent = nextText;
    }
    if (progress < 1) {
      entry.handle = requestAnimationFrame(frame);
    } else if (ringNumberAnimations.get(el) === entry) {
      ringNumberAnimations.delete(el);
    }
  }
  entry.handle = requestAnimationFrame(frame);
  ringNumberAnimations.set(el, entry);
}

// The flare the sweep lands with — the ring's counterpart to the meter's
// .limit-meter-completion.
function animateRingCompletion(ring, duration, startedAt = null) {
  if (!ring || prefersReducedMotion()) return;
  const flare = document.createElement('span');
  flare.className = 'edge-dock-ring-complete';
  ring.append(flare);
  const animation = flare.animate([
    { opacity: 0 },
    { offset: RING_GLOW_LEAD_MS / RING_GLOW_MS, opacity: 0.55 },
    { opacity: 0 }
  ], {
    duration: RING_GLOW_MS,
    delay: Math.max(0, duration - RING_GLOW_LEAD_MS),
    easing: 'linear'
  });
  if (startedAt !== null) animation.startTime = startedAt;
  const remove = () => flare.remove();
  animation.onfinish = remove;
  animation.oncancel = remove;
}

// Returns the figures a refill counts up, including ones whose count-up starts
// on the next frame, so nothing else animates them in the meantime.
function animateRingResets(snapshot, scope = railNode) {
  const owned = new Set();
  if (!snapshot?.size || prefersReducedMotion()) return owned;
  const motions = [];
  for (const cell of scope?.querySelectorAll('.edge-dock-cell[data-ring-motion-key]') || []) {
    const key = cell.dataset.ringMotionKey;
    const previous = snapshot.get(key);
    const current = {
      remainingPercent: cell.dataset.ringRemaining,
      displayPercent: cell.dataset.ringDisplay,
      resetsAt: cell.dataset.ringResetAt
    };
    if (!previous) continue;
    const circle = cell.querySelector('.edge-dock-ring-fill');
    const active = previous.motion;
    // Unchanged readings keep their timeline, including the flare. Fresh
    // ownership prevents an older queued start from running on this ring too.
    if (
      active
      && circle
      && previous.remainingPercent === current.remainingPercent
      && previous.displayPercent === current.displayPercent
      && previous.resetsAt === current.resetsAt
      && (active.startedAt === null || performance.now() - active.startedAt < active.duration + RING_GLOW_MS - RING_GLOW_LEAD_MS)
    ) {
      motions.push({ cell, circle, motion: { ...active } });
      continue;
    }
    if (!limitResetMotionApi.shouldAnimateReset(previous, current)) continue;
    const fromRemaining = Number(previous.remainingPercent);
    const toRemaining = Number(current.remainingPercent);
    const from = Number(previous.displayPercent);
    const to = Number(current.displayPercent);
    if (
      !Number.isFinite(fromRemaining)
      || !Number.isFinite(toRemaining)
      || !circle
    ) continue;
    const duration = limitResetMotionApi.durationMs(fromRemaining, toRemaining);
    motions.push({
      cell,
      circle,
      motion: {
        fromRemaining,
        toRemaining,
        // A cell whose figure is not a percent — a credits balance — still
        // sweeps its arc; it just has no count to run up.
        display: previous.displayPercent !== '' && current.displayPercent !== ''
          && Number.isFinite(from) && Number.isFinite(to)
          ? { from, to }
          : null,
        duration,
        startedAt: null
      }
    });
  }
  if (!motions.length) return owned;
  // The same batch rule the meters follow: refills land on full together,
  // paced by the longest member.
  const duration = limitResetMotionApi.groupDurationMs(
    motions.filter(({ motion }) => motion.startedAt === null).map(({ motion }) => motion.duration)
  );
  for (const { circle, motion } of motions) {
    if (motion.startedAt === null) motion.duration = duration;
    ringResetMotions.set(circle, motion);
  }
  function startMotion({ cell, circle, motion }, now) {
    if (!circle.isConnected || !cell.isConnected || prefersReducedMotion() || ringResetMotions.get(circle) !== motion) return;
    if (motion.startedAt === null) motion.startedAt = now;
    const { fromRemaining, toRemaining, display, duration, startedAt } = motion;
    animateRingArc(circle, fromRemaining, toRemaining, duration, startedAt);
    animateRingCompletion(cell.querySelector('.edge-dock-ring'), duration, startedAt);
    if (display) animateRingPercent(cell.querySelector('.edge-dock-value'), display.from, display.to, duration, startedAt);
  }
  // Resumed effects must cover the replacement DOM before it can paint its
  // static target; new refills still begin after the rest of this render.
  const pending = [];
  for (const entry of motions) {
    if (entry.motion.startedAt === null) pending.push(entry);
    else startMotion(entry, entry.motion.startedAt);
  }
  if (pending.length) requestAnimationFrame((now) => {
    for (const entry of pending) startMotion(entry, now);
  });
  for (const { cell, motion } of motions) {
    if (motion.display) owned.add(cell.querySelector('.edge-dock-value'));
  }
  return owned;
}

// Snapping running effects to their end state when reduced motion turns on —
// the same settle the widget's limits panel gets, for both the rail's own
// motions and the card animator's.
function settleDockMotions() {
  clearCardSwitch();
  for (const animation of root.getAnimations({ subtree: true })) {
    try { animation.finish(); } catch (_) { animation.cancel(); }
  }
  for (const [el, entry] of ringNumberAnimations) {
    cancelAnimationFrame(entry.handle);
    el.textContent = `${Math.round(entry.target)}%`;
  }
  ringNumberAnimations.clear();
  railNumberRoll.settle();
  cardResetAnimator.settle(contentLayer);
}

// The card's quota rows are the Limits page's rows — including their refill
// motion, driven by the animator the page itself uses, scoped to the card.
const cardResetAnimator = limitResetAnimatorApi.createLimitResetAnimator({
  document,
  motion: limitResetMotionApi,
  prefersReducedMotion,
  formatPercent: (value) => (Number.isFinite(Number(value)) ? `${Math.round(Number(value))}%` : '--'),
  requestAnimationFrame: (frame) => requestAnimationFrame(frame),
  cancelAnimationFrame: (handle) => cancelAnimationFrame(handle),
  performance
});

let railNode = null;
// `null` until a payload has said: the entrance is keyed to a reveal this page has
// not seen, so a page that loads with the rail already up shows it instead of
// replaying the slide.
let railReveal = null;
// The reveal whose unfurl has already swept the rings in, so the renders that
// follow it during the motion do not start the sweep again.
let sweptReveal = null;

// An unfurl ends on the quota rings filling in from empty, from the middle of
// the rail outward as one wave. Only the arcs move: each figure is already its
// reading and settles in once its arc is under way, since a column of counting
// numbers reads as busy rather than finished. Kept apart from the refill
// animations: the render that closes the unfurl lands mid-sweep, and
// captureRingResetMotion would otherwise cut every arc short.
const RING_SWEEP_DELAY_MS = 140;
const RING_SWEEP_SPREAD_MS = 160;
const RING_SWEEP_MS = 560;
const RING_SWEEP_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
const RING_FIGURE_LEAD = 0.4;
const RING_FIGURE_MS = 280;

// Built paused, before the opening paint, so that paint already shows empty
// arcs and hidden figures; the returned start sets their clocks from the frame
// that shows the reveal.
function sweepRingsIn() {
  if (prefersReducedMotion() || !railNode) return () => {};
  const horizontal = isHorizontal(root.dataset.side);
  const half = (horizontal ? root.clientWidth : root.clientHeight) / 2 || 1;
  const runs = [];
  const hold = (animation, delay) => {
    animation.pause();
    runs.push({ animation, delay });
  };
  for (const cell of railNode.querySelectorAll('.edge-dock-cell[data-ring-motion-key], system-meter[mode=rail][data-ring-remaining]')) {
    const circle = cell.querySelector('.edge-dock-ring-fill');
    const remaining = Number(cell.dataset.ringRemaining);
    const slot = cell.closest('.edge-dock-cell');
    const middle = horizontal ? slot.offsetLeft + slot.offsetWidth / 2 : slot.offsetTop + slot.offsetHeight / 2;
    const distance = Math.abs(middle - half);
    const delay = RING_SWEEP_DELAY_MS + Math.min(1, distance / half) * RING_SWEEP_SPREAD_MS;
    // An empty ring has no arc to draw, but its figure still arrives with the wave.
    if (circle?.animate && remaining > 0) hold(circle.animate([
      { strokeDashoffset: `${RING_CIRCUMFERENCE}px` },
      { strokeDashoffset: `${RING_CIRCUMFERENCE * (1 - Math.min(100, remaining) / 100)}px` }
    ], { duration: RING_SWEEP_MS, easing: RING_SWEEP_EASING, fill: 'backwards' }), delay);
    const figure = cell.querySelector('.edge-dock-value');
    if (figure?.animate) hold(figure.animate([
      { opacity: 0, transform: 'translateY(2px)' },
      { opacity: 1, transform: 'none' }
    ], { duration: RING_FIGURE_MS, easing: RING_SWEEP_EASING, fill: 'backwards' }), delay + RING_SWEEP_MS * RING_FIGURE_LEAD);
  }
  return (now) => {
    for (const { animation, delay } of runs) animation.startTime = now + delay;
  };
}

// The motion itself is CSS (`edge-dock-rail-in`); this only decides when it
// plays. The root wraps both the silhouette and the cells, so sliding it moves
// the rail as one unit, and the window — which is the screen edge — is what
// clips the part that starts off-screen.
function playRailReveal() {
  if (document.documentElement.classList.contains('edge-dock-reduced-motion')) return;
  // The class is dropped on animationend; clearing it first and flushing the
  // style is what makes a second reveal replay the animation rather than re-add
  // a class whose animation has already finished.
  root.classList.remove('is-revealing');
  void root.offsetWidth;
  root.classList.add('is-revealing');
}

root.addEventListener('animationend', (event) => {
  if (event.animationName === 'edge-dock-rail-in') root.classList.remove('is-revealing');
});

// A compact ring is drawn at this share of a full one (dock.css), which the sizes
// the main process sends for a rail between edges already include.
const COMPACT_RING_SCALE = 34 / 42;

// Cells are placed on the main process's layout so hover hit-testing and what is
// painted can never drift apart. Between edges each has a centre and a size of
// its own instead of a slot.
function placeCell(node, index, { shape, cellLayout, side, zoom = 1 }) {
  const { style } = node;
  const pose = shape?.cells?.[index];
  for (const property of ['top', 'height', 'left', 'width', 'transform']) style[property] = '';
  for (const part of ['caption', 'figure']) style.setProperty(`--edge-dock-${part}`, pose ? String(Math.round(pose[part] * 100) / 100) : '');
  if (pose) {
    const scale = pose.scale / zoom / (cellLayout?.compact ? COMPACT_RING_SCALE : 1);
    style.transform = `translate(${pose.x / zoom}px, ${pose.y / zoom}px) translate(-50%, -50%) scale(${scale})`;
  } else if (cellLayout) {
    const [start, size] = isHorizontal(side) ? ['left', 'width'] : ['top', 'height'];
    style[start] = `${cellLayout.tops[index]}px`;
    style[size] = `${cellLayout.heights[index]}px`;
  }
}

function placeCells(payload) {
  if (!railNode) return;
  railNode.classList.toggle('is-staged', Boolean(payload.shape?.cells));
  [...railNode.children].forEach((node, index) => placeCell(node, index, payload));
}

// Cell centres in window pixels, wherever the rail is.
function cellCentres({ shape, cellLayout, side, zoom = 1 }) {
  if (shape?.cells) return shape.cells;
  return (cellLayout?.tops || []).map((top, index) => {
    const along = (top + cellLayout.heights[index] / 2) * zoom;
    return isHorizontal(side) ? { x: along, y: shape.height / 2 } : { x: shape.width / 2, y: along };
  });
}

// A rail let go after rounding a corner that turned its order over: every cell
// leaves toward the place it reads in order and arrives there. Travelling the
// whole way would pile them all up in the middle.
const REORDER_MS = 280;
const REORDER_SHIFT = 10;
let railOrder = null;
let shownRail = null;

function restoreReadingOrder(payload) {
  if (prefersReducedMotion() || !shownRail?.shape || !payload.shape) return;
  const zoom = payload.zoom || 1;
  const before = cellCentres(shownRail);
  const after = cellCentres(payload);
  [...railNode.children].forEach((node, index) => {
    if (!before[index] || !after[index]) return;
    const x = (before[index].x - after[index].x) / zoom;
    const y = (before[index].y - after[index].y) / zoom;
    const distance = Math.hypot(x, y);
    if (distance < 1) return;
    const step = Math.min(0.5, REORDER_SHIFT / distance);
    const at = (share, opacity, offset) => ({ transform: `translate(${x * share}px, ${y * share}px)`, opacity, offset });
    node.animate([
      { ...at(1, 1, 0), easing: 'ease-in' }, at(1 - step, 0, 0.4),
      { ...at(step, 0, 0.4), easing: 'cubic-bezier(0.33, 1, 0.68, 1)' }, at(0, 1, 1)
    ], { duration: REORDER_MS });
  });
}

// The rail and the stage take turns showing the same cells, so their spinners turn
// on the wall clock: the one taking over is where the other had got to.
const SPIN_MS = 1400;

function alignSpinners() {
  for (const spinner of railNode.querySelectorAll('[data-running="yes"] .edge-dock-ring-spinner')) {
    for (const animation of spinner.getAnimations?.() || []) animation.startTime = -(performance.timeOrigin % SPIN_MS);
  }
}

function renderRail(payload) {
  root.dataset.side = payload.side;
  root.classList.toggle('is-always', payload.always === true);
  // Stats arrive every few seconds and each one re-renders this surface, so the
  // slide belongs to the reveal rather than to every payload that follows it: the
  // count moves only on a real reveal, and this plays when it has moved on.
  const reveal = payload.reveal;
  const revealing = railReveal !== null && reveal !== railReveal;
  // An unfurling rail grows out of the edge where it stands; the slide is the
  // entrance of one the pointer pulled out.
  if (revealing && payload.unfurling !== true) playRailReveal();
  railReveal = reveal;
  if (!railNode) {
    railNode = el('div', 'edge-dock-rail');
    contentLayer.append(railNode);
    bindRailGestures(railNode);
  }
  const layout = payload.cellLayout || null;
  railNode.classList.toggle('is-compact', layout?.compact === true);
  railNode.classList.toggle('is-staged', Boolean(payload.shape?.cells));
  const retainedPlugins = new Map([...railNode.children].filter(node => node.dataset.pluginRef).map(node => [node.dataset.cellId, node]));
  const ringSnapshot = captureRingResetMotion();
  const rollSnapshot = railNumberRoll.capture(railNode);
  const nodes = [];
  (payload.cells || []).forEach((cell, index) => {
    const node = cell.kind === 'stat' ? statCellNode(cell, rollSnapshot) : cell.kind === 'plugin' ? pluginCellNode(cell, retainedPlugins.get(cell.id)?.dataset.pluginRef === cell.ref ? retainedPlugins.get(cell.id) : null) : providerCellNode(cell);
    node.dataset.cellId = cell.id;
    node.dataset.key = cell.id;
    node.dataset.index = String(index);
    placeCell(node, index, payload);
    node.classList.toggle('is-focused', payload.focusCellId === cell.id);
    if (cell.kind !== 'plugin' && pluginContent?.hasTarget(`edgeDock.rail.${cell.kind}.content`)) {
      const native = el('div', 'plugin-native-content'); native.append(...node.childNodes); node.append(native);
    }
    nodes.push(node);
  });
  const retained = cardDom.reconcileChildren(railNode, nodes);
  if (railOrder !== null && payload.reorder !== railOrder) restoreReadingOrder(payload);
  railOrder = payload.reorder;
  shownRail = payload;
  alignSpinners();
  const targets = [];
  (payload.cells || []).forEach((cell, index) => {
    if (cell.kind === 'plugin') return;
    const target = `edgeDock.rail.${cell.kind}.content`;
    targets.push(target);
    if (!pluginContent?.hasTarget(target)) return;
    const native = retained[index].querySelector(':scope > .plugin-native-content');
    pluginContent.render(target, native, { surface: 'edgeDock', surfaceVariant: 'rail', targetInstance: cell.id, cell, nativeData: payload });
  });
  pluginContent?.retain(targets);
  pluginHost?.refreshDemand();
  const refilling = animateRingResets(ringSnapshot);
  if (payload.unfurling === true && payload.reveal !== sweptReveal) {
    // The rail holds on its nub until this reveal is on screen, so both the
    // growth and the rings start from the frame that shows it.
    const reveal = payload.reveal;
    sweptReveal = reveal;
    const startSweep = sweepRingsIn();
    requestAnimationFrame(() => requestAnimationFrame((now) => {
      // Started either way: a paused sweep left behind would hold its rings empty.
      startSweep(now);
      if (state.payload?.reveal === reveal) bridge.railPainted?.(reveal);
    }));
  }
  // A retracted rail is not repainted, so a reveal shows the latest readings at
  // once rather than rolling from ones left on screen minutes ago. A refill's
  // count-up owns its figure.
  if (!revealing && !prefersReducedMotion()) {
    railNumberRoll.play(railNode, rollSnapshot, { skip: (node) => refilling.has(node) });
  }
}

const cardFrames = window.TokenMonitorCardMotion.createCardFrameLoop({ sendFrame: id => bridge.cardFrame(id) });
bridge.onCardMotion?.(next => {
  if (state.payload?.platform === 'win32') cardFrames.update(next);
});

let gesture = null;
let nextGestureId = 0;

function startDragFrames() {
  if (state.payload?.platform !== 'win32') return;
  // Windows can round a main-process 16ms timeout up to two system ticks
  // (~31ms). Follow the display's paint clock while dragging instead; the
  // main process still reads the native cursor and owns release/cancellation.
  const id = gesture.id;
  const frame = () => {
    if (gesture?.id !== id || !gesture.dragging) return;
    bridge.dragFrame(id);
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

bridge.onDragEnded?.(({ gestureId }) => {
  if (gesture?.id !== gestureId) return;
  gesture = null;
  railNode?.classList.remove('is-dragging');
});

function bindRailGestures(rail) {
  rail.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || gesture) return;
    gesture = {
      id: ++nextGestureId,
      pointerId: event.pointerId,
      startX: event.screenX,
      startY: event.screenY,
      grabOffsetY: event.clientY,
      grabOffsetX: event.clientX,
      cellIndex: indexFromTarget(event.target),
      dragging: false
    };
    rail.setPointerCapture(event.pointerId);
  });
  rail.addEventListener('pointermove', (event) => {
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    // A later move can prove release even if capture was lost and the native
    // button reader is unavailable. Capture loss alone still proves nothing.
    if (event.buttons === 0) {
      if (gesture.dragging && state.payload?.platform === 'darwin') {
        // A queued move can report button-up before pointerup supplies the drop.
        if (!gesture.releaseReported) {
          gesture.releaseReported = true;
          bridge.dragEnd(gesture.id);
        }
      } else {
        finish(event);
      }
      return;
    }
    if (gesture.dragging) return;
    if (Math.hypot(event.screenX - gesture.startX, event.screenY - gesture.startY) < DRAG_THRESHOLD_PX) return;
    gesture.dragging = true;
    rail.classList.add('is-dragging');
    bridge.dragStart(gesture.grabOffsetY, gesture.grabOffsetX, gesture.id);
    startDragFrames();
  });
  const finish = (event) => {
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const ended = gesture;
    gesture = null;
    rail.classList.remove('is-dragging');
    if (ended.dragging) {
      // An unpressed move can end a drag, but its coordinates belong to hover.
      const releasePoint = event.type === 'pointerup' ? { x: event.screenX, y: event.screenY } : undefined;
      bridge.dragEnd(ended.id, releasePoint);
    } else if (event.type === 'pointerup') bridge.click(ended.cellIndex);
  };
  rail.addEventListener('pointerup', finish);
  // Cancellation and capture loss do not prove physical release. Main continues
  // while native tracking works, or restores saved placement when it cannot.
  const captureLost = (event) => {
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    if (gesture.dragging) bridge.dragCaptureLost?.(gesture.id);
    else finish(event);
  };
  rail.addEventListener('pointercancel', captureLost);
  rail.addEventListener('lostpointercapture', captureLost);
}

function indexFromTarget(target) {
  const cell = target?.closest?.('.edge-dock-cell');
  if (!cell) return null;
  const index = Number(cell.dataset.index);
  return Number.isInteger(index) ? index : null;
}

// ---- Detail card ------------------------------------------------------------

function usageTile(label, usage) {
  const tile = el('div', 'edge-dock-usage-tile');
  tile.append(
    el('span', 'edge-dock-usage-label', label),
    el('span', 'edge-dock-usage-tokens', usage ? formatBreakdownTokens(usage.tokens) : '—')
  );
  if (usage) tile.append(usageCostNode('edge-dock-usage-cost', usage));
  return tile;
}

function relativeAgo(value, now = Date.now()) {
  const ms = Date.parse(value || '');
  if (!Number.isFinite(ms)) return '';
  const minutes = Math.round(Math.max(0, now - ms) / 60000);
  if (minutes < 1) return t('edgeDock.agoNow');
  if (minutes < 60) return t('edgeDock.agoMinutes', { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t('edgeDock.agoHours', { count: hours });
  return t('edgeDock.agoDays', { count: Math.round(hours / 24) });
}

// The provider's newest sessions: what the session was (title, else project,
// else a short id), its main model, how long ago, and its tokens.
//
// The session's context headroom is drawn as a small bar plus its percentage on
// the meta line. It ADDS to the row rather than taking the right column: the
// token total is what the row was already for, and headroom is extra, not a
// replacement. Same Remaining/Used preference as the limits meters and the same
// colour rule as the Sessions list - neutral while healthy, a colour only as it
// runs out. Absent for a session whose transcript states no window, which is the
// normal case rather than an error.
// Last activity seen for each session, so the running dot can flare on an
// actual transcript write instead of pulsing forever. Module state on purpose:
// the comparison is against the previous payload.
const lastActivityBySession = new Map();

// Only the sessions this card currently lists keep their entry. A session that
// drops out of the list can never flare again, so holding it would leak one
// entry per session for the life of the process.
function pruneActivity(sessions) {
  const live = new Set([...sessions, ...presentation.sessionMembers(sessions)].map(sessionKey));
  for (const key of lastActivityBySession.keys()) {
    if (!live.has(key)) lastActivityBySession.delete(key);
  }
}

// The canonical key the projection carried, so the state map, the flare cache
// and the row lookup all identify a record the same way. Two clients can carry
// the same sessionId, and keying on it alone let one client's state paint onto
// the other's row.
function sessionKey(session) {
  return String(session?.key || session?.sessionId || '');
}

// The state mark, rendered on every row so all titles start at the same x.
// Three states matching the Sessions list: a spinner while the agent works, a
// check once the transcript said the turn finished, and a faint dot for a
// session that has simply gone quiet.
function stateMark(session, key, state) {
  const dot = el('span', 'edge-dock-session-dot');
  // The glyphs come from the shared builder, so this card and the Sessions list
  // cannot drift into different spinner or check shapes.
  dot.innerHTML = SESSION_STATE_GLYPHS;
  dot.dataset.state = state;
  const labelKey = { running: 'session.running', waiting: 'session.waiting', ended: 'session.finished' }[state];
  dot.setAttribute('aria-hidden', labelKey ? 'false' : 'true');
  if (labelKey) {
    dot.setAttribute('role', 'img');
    dot.setAttribute('aria-label', t(labelKey));
  }
  const { previous, next } = rememberActivity(session, key);
  // Never on a first paint: a card that flares every row as it opens says
  // nothing about which session just moved. The flare is a one-shot animation
  // rather than an `infinite` pulse, matching the titlebar dot and the Sessions
  // list, so an open-but-idle card costs the compositor nothing.
  if (state === 'running' && previous && next > previous) dot.dataset.activityPulse = String(next);
  return dot;
}

// Remembers a session's latest write and returns the one seen before it.
function rememberActivity(session, key = sessionKey(session)) {
  const previous = lastActivityBySession.get(key) || 0;
  const next = Date.parse(session.lastUsedAt || '') || 0;
  if (next > 0) lastActivityBySession.set(key, next);
  return { previous, next };
}

const sessionActivityPulses = new WeakMap();
function animateSessionActivity(card) {
  const pending = [];
  for (const dot of card.querySelectorAll('.edge-dock-session-dot')) {
    if (dot.dataset.state !== 'running' || prefersReducedMotion()) {
      dot.classList.remove('pulse');
      continue;
    }
    const activity = dot.dataset.activityPulse;
    if (!activity || sessionActivityPulses.get(dot) === activity) continue;
    sessionActivityPulses.set(dot, activity);
    dot.classList.remove('pulse');
    pending.push(dot);
  }
  // The class belongs to the live DOM, so unchanged pushes leave the pulse alone.
  // Restart once per new write, including when the previous pulse is still running.
  if (pending.length) {
    void card.offsetWidth;
    for (const dot of pending) dot.classList.add('pulse');
  }
}

function sessionsNode(sessions) {
  sessions = Array.isArray(sessions) ? sessions : [];
  pruneActivity(sessions);
  pruneSessionGroupExpansion(sessions);
  if (!sessions.length) return null;
  // A provider card's rows are all one client, so their marks would only repeat
  // the card's own header; the standalone Sessions card lists every client and
  // names each row's tool (see sessionsCard).
  const node = sessionsContainer(sessions, { title: t('edgeDock.sessions'), showClientMark: false });
  return node;
}

const expandedSessionGroups = new Set();

function sessionGroupExpansionKey(key) {
  return `${state.payload?.cell?.id || ''}|${key}`;
}

function pruneSessionGroupExpansion(sessions) {
  const prefix = sessionGroupExpansionKey('');
  const live = new Set(sessions.filter(row => row.groupRows).map(row => sessionGroupExpansionKey(sessionKey(row))));
  for (const key of expandedSessionGroups) {
    if (key.startsWith(prefix) && !live.has(key)) expandedSessionGroups.delete(key);
  }
}

function sessionsContainer(sessions, options = {}) {
  // Re-derived rather than trusted from the pushed cell: the card repaints
  // every 30s from its last payload, and a session that stopped in between must
  // stop reading as running (and must stop being counted).
  // One derivation serves both the count and the marks, from the same shared
  // predicate the Sessions list uses.
  const stateByKey = new Map(sessions.map((session) => [sessionKey(session), presentation.sessionActivityState(session)]));
  const liveCount = [...stateByKey.values()].filter((activityState) => activityState === 'running').length;
  const node = el('div', 'edge-dock-sessions');
  // The feathered rule above a section separates it from a quota row. A nested
  // list already sits under its group's own header, so it draws none: one line
  // per group would be a rule under every header instead of between sections.
  if (options.separator === false) node.classList.add('is-plain');
  // "Recent" was doing no work - every row already carries its own `3m ago` -
  // while the running count is the one thing the section can say that the rows
  // cannot. Shown only when something is running: "none running" is noise.
  const head = el('div', 'edge-dock-section-head');
  if (options.title) head.append(el('span', 'edge-dock-section-title', options.title));
  // A grouped section states the count beside its tool name one line up, so the
  // nested list stays silent rather than repeating the same number.
  if (liveCount > 0 && options.showCount !== false) {
    head.append(el('span', 'edge-dock-section-count', t('edgeDock.runningCount', { count: liveCount })));
  }
  if (head.childElementCount) node.append(head);
  const list = el('div', 'edge-dock-session-list');
  for (const session of sessions) {
    const row = el(session.groupRows ? 'summary' : 'div', 'edge-dock-session');
    const key = sessionKey(session);
    const activityState = stateByKey.get(key) || 'idle';
    row.classList.toggle('is-running', activityState === 'running');
    const name = session.title || session.projectLabel || String(session.sessionId || '').slice(0, 12) || '—';
    const nameNode = el('span', 'edge-dock-session-name');
    // The row's tool, as the same mark the rest of the widget draws for it. A
    // mixed list has to name each row's client somewhere and the meta line has
    // no room left for a label beside the model, the age and the gauge.
    if (options.showClientMark && session.client) {
      nameNode.append(markNode(session.client));
      // The mark is a mask-painted span with no text, so the tool it stands for is
      // invisible to assistive technology unless the name is said out loud. The
      // client's own label, not its id: this is read as prose.
      nameNode.append(el('span', 'sr-only', `${clientLabel(session.client)} `));
    }
    // The dot sits with the name rather than recolouring it: a green title
    // made the row read as a different kind of row, and the colour carried no
    // more information than the dot does.
    nameNode.append(stateMark(session, key, activityState));
    const title = el('span', 'edge-dock-session-title', name);
    title.dataset.key = key;
    row.dataset.key = key;
    overflowText.bind(title);
    nameNode.append(title);
    // The glyph is decorative and its `title` only reaches pointer users, so the
    // translated state is rendered as real text for assistive technology. It
    // cannot go on the row itself: a plain `div` has the generic role and
    // Chromium ignores an accessible name set on one.
    const stateLabel = activityState === 'waiting' ? t('session.waiting') : activityState === 'running' ? t('session.running')
      : activityState === 'ended' ? t('session.finished')
        : t('session.idle');
    nameNode.append(el('span', 'sr-only', ` ${stateLabel}`));
    const meta = el('span', 'edge-dock-session-meta');
    // The model label is composed by the Sessions list's own helper, so a
    // multi-model session reads "N models" here exactly as it does there —
    // projecting only the top model showed a different name than the list's
    // for the same session. The label is the tooltip trigger there too: one
    // row per model with its tokens and share.
    const modelLabel = sessionRowsApi.sessionModelLabel(session);
    // A live row keeps its age once it is a minute old: running covers up to ten
    // minutes of quiet, so "8m" separates an active session from a stalled one
    // where "<1m" would only repeat the state mark.
    const ageSource = session.lastUsedAt || session.startedAt;
    const now = Date.now();
    const liveRow = activityState === 'running' || activityState === 'waiting';
    const shortAge = sessionRowsApi.sessionAgeShort(ageSource, now);
    const age = shortAge && (!liveRow || shortAge !== '<1m') ? relativeAgo(ageSource, now) : '';
    const description = sessionRowsApi.sessionModelMetadataNode(document, { ...session, modelLabel }, {
      translate: t, view: limitWindowsView,
      latestModelLabel: t('session.latestModel'),
      unattributedLabel: t('dashboard.tooltip.unclassified'),
      formatTokens: formatBreakdownTokens
    });
    if (session.remoteDevice) meta.append(window.TokenMonitorDeviceIcons.sessionDeviceNode(document, session.remoteDevice, {
      settings: appearance(),
      bindOverflow: node => overflowText.bind(node)
    }));
    if (session.sessionGroup === 'cursor-grok-bot') {
      if (description.childElementCount) description.append(document.createTextNode(' · '));
      description.append(el('span', '', t('sessions.grokBotCount', { count: session.groupRows.length })));
    }
    if (age) {
      const node = el('span', 'edge-dock-session-age', shortAge);
      node.setAttribute('role', 'img');
      node.setAttribute('aria-label', age);
      if (description.childElementCount) description.append(document.createTextNode(' · '));
      description.append(node);
    }
    if (description.childElementCount) {
      description.classList.add('session-compact-description');
      overflowText.bind(description);
      meta.append(description);
    }
    const status = sessionRowsApi.sessionStatusNode(document, session, { prefix: 'edge-dock-session', translate: t,
      view: limitWindowsView, showUsed: appearance().sessionContextMetric !== 'remaining' });
    if (status) meta.append(status);
    row.append(
      nameNode,
      el('span', 'edge-dock-session-tokens', formatBreakdownTokens(session.totalTokens)),
      meta
    );
    if (session.groupRows) {
      const family = el('details', 'edge-dock-session-family');
      family.dataset.key = key;
      const expansionKey = sessionGroupExpansionKey(key);
      family.open = expandedSessionGroups.has(expansionKey);
      row.dataset.sessionGroupKey = key;
      row.setAttribute('role', 'button');
      row.setAttribute('aria-expanded', String(family.open));
      family.addEventListener('toggle', () => {
        if (!family.isConnected || family.dataset.folding === 'true' || family.open === expandedSessionGroups.has(expansionKey)) return;
        row.setAttribute('aria-expanded', String(family.open));
        if (family.open) expandedSessionGroups.add(expansionKey);
        else expandedSessionGroups.delete(expansionKey);
        // Reuse the existing measured-size handshake so expansion fits the
        // native bubble window as well as this document.
        if (state.payload?.cell && surface === 'bubble') renderBubble(state.payload);
      });
      family.append(row);
      // The bubble's toggle handler rebuilds the group on expansion. Hidden
      // rows of collapsed groups would only slow every card switch, but their
      // writes still count as seen, so opening the group flares only new ones.
      if (surface !== 'bubble' || family.open) {
        family.append(sessionsContainer(session.groupRows, { showClientMark: true, showCount: false, separator: false }));
      } else {
        for (const member of session.groupRows) rememberActivity(member);
      }
      list.append(family);
    } else list.append(row);
  }
  node.append(list);
  return node;
}

function providerCard(cell, view = limitWindowsView) {
  const card = el('section', 'edge-dock-card');
  const color = limitProviderColor(cell.provider);
  const label = providerLabel(cell.provider);
  const records = [];
  for (const account of cell.accounts) {
    if (!account.record) continue;
    accountSummaries.set(account.record, account);
    records.push(account.record);
  }
  cardForecast = cell.forecast || null;

  // The card is the Limits page's provider row: one row for a single account,
  // the page's group header and account list for several. Everything the card
  // used to build by hand — the mark, the plan pill, the "Updated · OAuth" meta
  // line, the account count, the switch affordance, the meters, the spend and
  // balance lines, the reset forecast and its tooltip — is that row, and the
  // per-provider choices the page makes are the view's own policy now, so this
  // caller passes the provider and nothing else.
  const accounts = el('div', 'edge-dock-accounts');
  if (records.length > 1) {
    accounts.append(view.renderLimitProviderGroup(cell.provider, label, records, color));
  } else if (records.length === 1) {
    accounts.append(view.renderLimitProviderSolo(cell.provider, label, records[0], color));
  } else {
    // No record yet (first probe pending, or no device synced one): still the
    // Limits page's row, so the card keeps its mark and name.
    accounts.append(view.renderLimitProviderSolo(cell.provider, label, { provider: cell.provider, status: 'unavailable', windows: [] }, color));
  }
  card.append(accounts);

  // The rows are the cell's activity reading as well as this card's list, so the
  // switch decides what is drawn here rather than whether the cell has them.
  const sessions = cell.showSessions === false ? null : sessionsNode(cell.sessions);
  if (sessions) card.append(sessions);

  if (cell.usage) card.append(providerUsageNode(cell.usage));
  return card;
}

function providerUsageNode(usage) {
  const node = el('div', 'edge-dock-usage');
  node.append(usageTile(t('edgeDock.period.today'), usage?.today), usageTile(t('edgeDock.period.month'), usage?.month));
  return node;
}

/** @typedef {NonNullable<Parameters<typeof import('../liveRateCard').describe>[0]['sample']>} RateSample */
/** @param {HTMLElement} card
 * @param {{ rate: number | null, rateMode: 'speed' | 'burn', speed: number | null, burn: number | null,
 *   idle: boolean, deviceCount: number, rateDevices: RateSample['devices'],
 *   rateHistory: Parameters<typeof import('../liveRateCard').render>[1]['history'] }} cell */
function appendLiveRate(card, cell) {
  card.classList.add('live-rate-card');
  const sample = cell.rate === null || cell.rate === undefined ? null : {
    speed: cell.speed, burn: cell.burn, idle: cell.idle,
    devices: cell.rateDevices, deviceCount: cell.deviceCount
  };
  const cardApi = window.TokenMonitorLiveRateCard;
  const details = cardApi.describe({
    t, locale: state.locale, compactUnits: appearance().compactTokenUnits,
    sample, mode: cell.rateMode
  });
  const { figure, unitNode } = cardApi.render(card, {
    t, details, history: cell.rateHistory, resolve: cardDom.resolve, animate: !prefersReducedMotion()
  });
  // Read the reconciled figure so a retained button uses the currently shown mode.
  activateOnPress(figure, () => {
    unitNode.textContent = t(figure.dataset.rateMode === 'burn' ? 'edgeDock.rate.speedUnit' : 'edgeDock.rate.burnUnit');
    bridge.toggleRateMode();
  });
}

function cardViewSwitcher(stateKey, label, choices) {
  const switcher = el('div', 'edge-dock-breakdown-switch');
  switcher.setAttribute('role', 'group');
  switcher.setAttribute('aria-label', label);
  for (const [value, text] of choices) {
    const active = state[stateKey] === value;
    const option = el('button', 'edge-dock-breakdown-option', text);
    option.type = 'button';
    option.classList.toggle('is-active', active);
    option.setAttribute('aria-pressed', String(active));
    // A repaint between press and release could replace the button.
    activateOnPress(option, () => {
      if (state[stateKey] === value) return;
      state[stateKey] = value;
      renderBubble(state.payload);
    });
    switcher.append(option);
  }
  return switcher;
}

function statCard(cell) {
  const card = el('section', 'edge-dock-card');
  if (cell.metric.startsWith('sys')) {
    if (cell.metric === 'sysFleet') {
      card.dataset.viewMode = state.fleetLayout;
      const head = el('header', 'edge-dock-card-head is-breakdown');
      const title = el('span', 'sm-title');
      title.append(window.SystemMonitor.icon('sysFleet'), el('span', '', t('system.fleet')));
      head.append(title, cardViewSwitcher('fleetLayout', t('edgeDock.fleetLayout'), [
        ['compact', t('edgeDock.fleetLayout.compact')],
        ['detailed', t('edgeDock.fleetLayout.detailed')]
      ]));
      card.append(head, window.SystemMonitor.meter('bubble', 'sysFleet', undefined, state.fleetLayout));
      return card;
    }
    card.append(window.SystemMonitor.meter('bubble', cell.metric));
    return card;
  }
  if (cell.metric === 'liveRate') {
    appendLiveRate(card, cell);
    return card;
  }
  const head = el('header', 'edge-dock-card-head');
  head.append(el('span', 'edge-dock-stat-caption', statLabel(cell.metric)));
  card.append(head);
  if (cell.metric === presentation.SESSIONS_METRIC) return sessionsCard(cell, card, head);
  if (cell.metric === 'cacheHit') {
    head.classList.add('is-inline');
    head.append(el('span', 'edge-dock-card-status', t('edgeDock.period.today')));
    limitWindowsView.setDetailTooltip(head.firstElementChild, [{ full: t('edgeDock.cacheHit.description') }]);
    const headline = el('div', 'edge-dock-stat-headline');
    headline.append(el('strong', '', formatCacheHitRate(cell.rate)));
    card.append(headline);
    if (!cell.available) {
      card.append(el('div', 'edge-dock-note', t('edgeDock.cacheHit.unavailable')));
      return card;
    }
    const bar = el('div', 'edge-dock-cache-hit-bar');
    bar.setAttribute('role', 'img');
    bar.setAttribute('aria-label', cacheHitDetail(cell));
    const fill = el('div', 'edge-dock-cache-hit-fill');
    fill.style.width = `${cell.rate}%`;
    bar.append(fill);
    card.append(bar);
    const totals = el('div', 'edge-dock-cache-hit-totals');
    for (const kind of ['hit', 'miss']) {
      const reading = el('div', `edge-dock-cache-hit-reading is-${kind}`);
      reading.append(el('span', 'edge-dock-cache-hit-label', t(`edgeDock.cacheHit.${kind}`)),
        el('span', 'edge-dock-cache-hit-value', formatTokens(cell[kind])));
      totals.append(reading);
    }
    card.append(totals);
    if (cell.cacheSessions.length) {
      const details = el('div', 'edge-dock-sessions edge-dock-cache-hit-details');
      const sectionHead = el('div', 'edge-dock-section-head');
      sectionHead.append(el('span', 'edge-dock-section-title', t('edgeDock.sessions')),
        el('span', 'edge-dock-section-count', String(cell.cacheSessions.length)));
      details.append(sectionHead);
      const list = el('div', 'edge-dock-session-list edge-dock-cache-hit-sessions');
      for (const session of cell.cacheSessions) {
        const row = el('div', 'edge-dock-session');
        row.dataset.key = session.key;
        const name = el('span', 'edge-dock-session-name');
        name.append(markNode(session.client), el('span', 'sr-only', `${clientLabel(session.client)} `));
        const title = el('span', 'edge-dock-session-title', session.title);
        title.dataset.key = session.key;
        overflowText.bind(title);
        name.append(title);
        row.append(name, el('span', 'edge-dock-session-tokens', formatCacheHitRate(session.rate)),
          el('span', 'edge-dock-session-meta', cacheHitDetail(session)));
        list.append(row);
      }
      details.append(list);
      card.append(details);
    }
    return card;
  }
  if (!cell.available) {
    card.append(el('div', 'edge-dock-note', t('edgeDock.periodUnavailable')));
    return card;
  }
  // Keep the exact total, with the optional compact reading beside it as in the widget.
  const total = el('div', 'edge-dock-stat-headline');
  const totalRow = el('div', 'edge-dock-total-row');
  totalRow.append(el('strong', '', formatCardTokens(cell.totalTokens)));
  const compact = compactCardTotal(cell.totalTokens);
  if (compact) {
    const compactNode = el('span', 'edge-dock-total-compact', compact);
    compactNode.setAttribute('aria-hidden', 'true');
    totalRow.append(compactNode);
  }
  total.append(totalRow, usageCostNode('', cell));
  card.append(total);
  if (!cell.clients.length && !(cell.models || []).length) {
    card.append(el('div', 'edge-dock-note', t('edgeDock.noUsagePeriod')));
    return card;
  }
  const breakdownMode = state.breakdownMode === 'models' ? 'models' : 'tools';
  card.dataset.viewMode = breakdownMode;
  head.classList.add('is-breakdown');
  head.append(cardViewSwitcher('breakdownMode', `${t('home.tools')} / ${t('home.models')}`, [
    ['tools', t('home.tools')],
    ['models', t('home.models')]
  ]));

  // Both breakdowns keep the widget's list rhythm: mark, name, tokens and share,
  // followed by the same meter. The model view borrows the main renderer's vendor
  // and fallback colours so one model never changes identity between surfaces.
  const rows = breakdownMode === 'models'
    ? (cell.models || []).map((model) => ({
      // Match the main widget: an unknown model uses the Token Monitor mark.
      // Passing null to markNode would instead select its generic dot fallback.
      id: modelVendorFor(model.model) || 'token-monitor',
      name: model.model === UNATTRIBUTED_KEY ? t('dashboard.tooltip.unclassified') : model.model,
      tokens: model.tokens,
      color: readableColor(model.unattributed ? clientColors.default : modelColor(model.model))
    }))
    : cell.clients.map((client) => ({
      id: client.unattributed ? 'token-monitor' : client.client,
      name: client.client === UNATTRIBUTED_KEY ? t('dashboard.tooltip.unclassified') : clientLabel(client.client),
      tokens: client.tokens,
      color: readableColor(clientColors[client.client] || clientColors.default)
    }));
  const list = el('div', 'edge-dock-accounts edge-dock-clients');
  list.dataset.domKind = breakdownMode;
  const top = rows[0]?.tokens || 1;
  const sum = cell.totalTokens || rows.reduce((value, row) => value + row.tokens, 0) || 1;
  for (const entry of rows) {
    const row = el('div', 'edge-dock-client');
    row.dataset.key = entry.id;
    // The same bar as the quota meters above it, built by the same helper.
    const meter = el('div', 'limit-meter');
    meter.style.background = colorWithAlpha(entry.color, 0.16);
    const fill = el('div', 'limit-meter-fill');
    fill.style.background = entry.color;
    fill.style.opacity = '0.95';
    applyBarScale(fill, Math.max(0.02, entry.tokens / top));
    meter.append(fill);
    row.append(
      markNode(entry.id, entry.color, breakdownMode === 'models'),
      el('span', 'edge-dock-client-name', entry.name),
      el('span', 'edge-dock-client-tokens', formatBreakdownTokens(entry.tokens)),
      el('span', 'edge-dock-client-share', `${Math.round((entry.tokens / sum) * 100)}%`),
      meter
    );
    list.append(row);
  }
  card.append(list);
  return card;
}

// The standalone Sessions card: the widget's sessions across every tracked
// client, including the clients that have no limits provider and therefore no
// other card to appear on. Rows are the same rows a provider card draws, so the
// two surfaces cannot disagree about what running means (see sessionsContainer).
function sessionsCard(cell, card, head) {
  const pushed = Array.isArray(cell.sessions) ? cell.sessions : [];
  const running = runningSessionSummary(pushed).rows;
  // A running-only card re-applies its own filter at paint time. The main process
  // filters when it projects, but the renderer repaints from the payload it already
  // holds when a running window expires, and this card is repainted before the
  // re-projection arrives - so a row that has just gone idle would stay in a card that
  // says it only shows running sessions. The same summary the count and the marks come
  // from decides membership, so the list cannot disagree with the header above it.
  // An empty result is a real reading, and the note below already says so.
  const sessions = cell.runningOnly === true ? running : pushed;
  // The flare cache is pruned against the whole list, not per group: a grouped card
  // renders one section per tool, and pruning inside each of those would delete the
  // entries belonging to every other section. Pruning here is what stops a long-lived
  // card from keeping one entry per session that ever scrolled through it.
  // Pruned against everything the card was handed, not the filtered list: a row that
  // is merely quiet keeps its flare entry, so a session that starts running again flares
  // on its next write rather than being treated as newly seen.
  pruneActivity(pushed);
  pruneSessionGroupExpansion(pushed);
  // The count lives in exactly one place per layout. Grouped, each section states
  // its own, and a card total above them printed the very same number whenever one
  // tool happened to be the only one running. Ungrouped there are no section heads,
  // so the card states it. Running rows keep their spinners either way.
  if (running.length > 0 && cell.groupBy !== 'client') {
    head.classList.add('is-inline');
    head.append(el('span', 'edge-dock-card-status', t('edgeDock.runningCount', { count: running.length })));
  }
  if (!sessions.length) {
    card.append(el('div', 'edge-dock-note', t(cell.runningOnly ? 'edgeDock.sessionsNoneRunning' : 'edgeDock.sessionsNone')));
    return card;
  }
  if (cell.groupBy !== 'client') {
    card.append(sessionsContainer(sessions, { showClientMark: true, showCount: false }));
    return card;
  }
  // Grouped: one section per tool, in the order the tools first appear in the
  // list (which is newest-activity order), so the header names the tool once
  // instead of the mark repeating down every row.
  const groups = new Map();
  for (const session of sessions) {
    const client = String(session.client || '');
    if (!groups.has(client)) groups.set(client, []);
    groups.get(client).push(session);
  }
  const grouped = el('div', 'edge-dock-accounts edge-dock-session-groups');
  for (const [client, rows] of groups) {
    const section = el('div', 'edge-dock-session-group');
    section.dataset.key = client;
    // Its own header class rather than the shared section head: that one is a
    // two-item caption row aligned on the baseline, and a mask-drawn mark has no
    // baseline, so it floated above its label. This row centers its three parts.
    const groupHead = el('div', 'edge-dock-session-group-head');
    groupHead.append(markNode(client), el('span', 'edge-dock-section-title', clientLabel(client)));
    const liveCount = runningSessionSummary(rows).count;
    if (liveCount > 0) groupHead.append(el('span', 'edge-dock-section-count', t('edgeDock.runningCount', { count: liveCount })));
    section.append(groupHead, sessionsContainer(rows, { showCount: false, separator: false }));
    grouped.append(section);
  }
  card.append(grouped);
  return card;
}

// New cards stage until the main process accepts their measured size; live
// readings reconcile in place. Switch motion keeps text unscaled inside the clip.
const CARD_SCROLL_SELECTOR = '.edge-dock-accounts, .edge-dock-session-list, .live-rate-models';

let observedResizableCard = null;
const stagingLayer = document.createElement('div');
stagingLayer.className = 'edge-dock-staging';
if (surface === 'bubble') root.append(stagingLayer);

const cardSwitch = window.TokenMonitorCardSwitch.createCardSwitch({ contentLayer, scrollSelector: CARD_SCROLL_SELECTOR,
  enabled: () => surface === 'bubble', reducedMotion: prefersReducedMotion });
function clearCardSwitch() { cardSwitch.cancel(); }
function captureCardSwitch(previous, sameCard, opening, card) {
  const { side, platform } = state.payload || {};
  // On Windows the clone and its scroll restore force layout while the card
  // springs, which stalls frames; there only the incoming reading may move.
  const light = platform === 'win32';
  // Along a top or bottom rail a reading goes the way the pointer went, from one cell
  // to the next. Beside a rail the readings change over in place.
  if (side !== 'top' && side !== 'bottom') return light ? null : cardSwitch.capture(previous, sameCard, opening);
  const direction = Math.sign(Number(card.dataset.cellIndex) - Number(previous?.dataset.cellIndex)) || 0;
  return cardSwitch.capture(previous, sameCard, opening, { direction, light });
}
function animateCardSwitch(card, motion) { cardSwitch.play(card, motion); }

const cardDom = window.TokenMonitorDomReconcile.create({ nodesFor: node => pluginContent?.nodesFor(node) || [] });
const pendingResetSnapshots = new WeakMap();
function commitCard(card, cellId) {
  const previous = contentLayer.querySelector('.edge-dock-card');
  const sameCard = previous?.dataset.cellId === cellId
    && previous?.dataset.viewMode === card.dataset.viewMode;
  // The native window stays visible at zero opacity between hovers, so page
  // visibility cannot distinguish a new opening from a continuous switch.
  const opening = previous?.dataset.reveal !== card.dataset.reveal;
  const switchMotion = captureCardSwitch(previous, sameCard, opening, card);
  const resetSnapshot = pendingResetSnapshots.get(card);
  pendingResetSnapshots.delete(card);
  if (previous !== card) contentLayer.replaceChildren(card);
  detachedSpendTooltip?.sync(card);
  animateSessionActivity(card);
  overflowText.refresh();
  cardResetAnimator.animate(card, resetSnapshot);
  animateCardSwitch(card, switchMotion);
  reportCardPainted(card);
}

// Main keeps an opening card transparent until its reading has painted, and
// ignores the report once the card is visible. Every commit reports, so a card
// main hides and re-places within one reveal is still revealed; only the latest
// commit may report, since a retained plugin card is reused in place. Windows can
// withhold animation frames from a transparent window, so a timer bounds it.
let cardPaintReport = 0;
function reportCardPainted(card) {
  const report = ++cardPaintReport;
  const { reveal } = card.dataset;
  let fallback = null;
  const send = () => {
    if (fallback === null) return;
    clearTimeout(fallback);
    fallback = null;
    if (report !== cardPaintReport || contentLayer.querySelector('.edge-dock-card') !== card) return;
    bridge.bubblePainted?.(Number(reveal), card.dataset.cellId);
  };
  fallback = setTimeout(send, 50);
  requestAnimationFrame(() => requestAnimationFrame(send));
}

// The period card and cache-hit card stay compact even with many tools, models or
// sessions. Keep their natural height at six rows, but leave every row in the list so
// the existing overflow container can reveal the rest. Measuring the rendered
// rows avoids baking the current font metrics and meter spacing into a second
// magic pixel height.
function clampBreakdownList(card) {
  const list = card.querySelector('.edge-dock-clients, .edge-dock-cache-hit-sessions, .live-rate-models');
  const rows = Array.from(list?.children || []);
  if (rows.length <= BREAKDOWN_VISIBLE_ROWS) return;
  const first = rows[0].getBoundingClientRect();
  const last = rows[BREAKDOWN_VISIBLE_ROWS - 1].getBoundingClientRect();
  const height = Math.ceil(last.bottom - first.top);
  if (height > 0) list.style.maxHeight = `${height}px`;
}

// Provider details and sessions have separate existing scroll containers. A
// long session list must not squeeze even a short account/forecast block into
// an unreadable strip. Measure its natural height before flex shrink, reserving
// at most half the card so multiple accounts still leave room for sessions.
function reserveAccountHeight(card, maxHeight) {
  const native = card.querySelector(':scope > .plugin-native-content') || card;
  const accounts = native.querySelector(':scope > .edge-dock-accounts');
  if (!accounts || !native.querySelector(':scope > .edge-dock-sessions') || !(maxHeight > 0)) return;
  // Expanding a live scroller to its natural height would clamp scrollTop to
  // zero. Read its content extent while keeping flex constraints in place.
  accounts.style.minHeight = '';
  // Reserve the settled height: an unfolding or folding history section is
  // still moving when this runs, and its current height would stay reserved.
  // While one is present the list does not shrink or scroll (dock.css), so its
  // box is its content; its scrollHeight keeps the section's full height.
  const historyDelta = dockHistory ? settledHistoryDelta(accounts) : 0;
  const naturalHeight = Math.ceil(historyDelta
    ? accounts.getBoundingClientRect().height + historyDelta : accounts.scrollHeight);
  if (naturalHeight > 0) accounts.style.minHeight = `${Math.min(naturalHeight, maxHeight / 2)}px`;
}

function fitCardTotal(card, scale = 1) {
  const row = card.querySelector('.edge-dock-total-row');
  if (!row) return;
  const number = row.querySelector('strong');
  const compact = row.querySelector('.edge-dock-total-compact');
  number.style.fontSize = '';
  const gap = compact ? parseFloat(getComputedStyle(row).columnGap) || 0 : 0;
  const available = row.clientWidth - (compact ? compact.getBoundingClientRect().width / scale : 0) - gap;
  const natural = number.getBoundingClientRect().width / scale;
  if (!(available > 0 && natural > available)) return;
  const base = parseFloat(getComputedStyle(number).fontSize);
  if (base > 0) number.style.fontSize = `${Math.max(12, Math.floor(base * (available - 1) / natural))}px`;
}

const bubbleLayout = window.TokenMonitorCardLayout.createCardLayout({
  measure({ card, payload }) {
    const limit = payload.maxCardHeight || Infinity;
    const delta = (dockHistory ? settledHistoryDelta(card) : 0)
      + (typeof cardInnerMotion === 'object' && cardInnerMotion ? cardInnerMotion.settledDelta(card) : 0);
    let height = card.getBoundingClientRect().height;
    // A capped card can still be full after a fold. Measure its natural extent
    // before subtracting the outgoing history, then reapply the work-area cap.
    if (delta < 0 && Math.ceil(height) >= limit) {
      const scroll = [card, ...card.querySelectorAll('.edge-dock-accounts, .edge-dock-session-list')]
        .map(node => [node, node.scrollTop]).filter(([, top]) => top > 0);
      const { maxHeight } = card.style;
      card.style.maxHeight = 'none';
      height = card.getBoundingClientRect().height;
      card.style.maxHeight = maxHeight;
      for (const [node, top] of scroll) node.scrollTop = top;
    }
    return Math.min(Math.ceil(height + delta), limit);
  },
  report(height, { card, payload, commit = false }) {
    if (!(height > 0)) return;
    const cellId = payload.cell.id;
    const historyExpanded = card.dataset.historyExpanded === 'true';
    const next = typeof cardInnerMotion === 'object' && cardInnerMotion
      ? cardInnerMotion.placement(cellId, height, payload, historyExpanded)
      : {
        placed: payload.placed?.cellId === cellId && payload.placed.height === height
          && (payload.placed.historyAnchor !== undefined) === historyExpanded,
        anchored: historyExpanded,
        animating: historyExpanded && historyMotions.size > 0
      };
    if (commit && next.placed) commitCard(card, cellId);
    else if (!next.placed) {
      // Main re-places the card on this size, so a pending paint report for the
      // reading it replaces must not reveal the new placement.
      cardPaintReport += 1;
      bridge.reportBubbleSize(cellId, height, next.anchored, next.animating);
    }
  }
});

function renderBubble(payload) {
  const contentTransform = '';
  root.dataset.side = payload.side;
  root.style.setProperty('--edge-dock-card-width', `${payload.cardWidth || 280}px`);
  const cell = payload.cell;
  if (!cell) {
    detachedSpendTooltip?.sync(null);
    clearCardSwitch();
    if (dockHistory) clearHistoryMotions();
    if (typeof cardInnerMotion === 'object' && cardInnerMotion) cardInnerMotion.reset();
    bubbleLayout.cancel();
    if (observedResizableCard) bubbleSizeObserver?.unobserve(observedResizableCard);
    observedResizableCard = null;
    for (const body of root.querySelectorAll('.edge-dock-plugin-card')) pluginHost?.unmount(body);
    pluginContent?.retain([]);
    contentLayer.replaceChildren();
    stagingLayer.replaceChildren();
    return;
  }
  const previous = contentLayer.querySelector('.edge-dock-card');
  if (previous && previous.dataset.reveal !== String(payload.reveal)) {
    // Native fade-in can start before the placement ACK reaches this page.
    // Hide the old reading before reporting a size, even with reduced motion.
    clearCardSwitch();
    previous.style.visibility = 'hidden';
  }
  const retained = cell.kind === 'plugin' && contentLayer.querySelector('.edge-dock-card-plugin:not([aria-hidden="true"])');
  if (retained && retained.dataset.pluginRef === cell.ref && retained.dataset.cellId === cell.id) {
    retained.dataset.reveal = String(payload.reveal);
    retained.dataset.cellIndex = String(payload.cellIndex);
    retained.style.visibility = '';
    retained.style.transform = contentTransform;
    const view = pluginHost?.state('edgeDock', cell.ref);
    const caption = retained.querySelector('.edge-dock-stat-caption'); if (caption) caption.textContent = view?.title || cell.ref;
    retained.style.maxHeight = payload.maxCardHeight ? `${payload.maxCardHeight}px` : '';
    bubbleLayout.prepare({ card: retained, payload, commit: true });
    return;
  }
  let card = cell.kind === 'stat' ? statCard(cell) : cell.kind === 'plugin' ? pluginCard(cell) : providerCard(cell);
  card.dataset.cellId = cell.id;
  card.dataset.reveal = String(payload.reveal);
  card.dataset.cellIndex = String(payload.cellIndex);
  card.style.transform = contentTransform;
  pluginContent?.retain(cell.kind === 'plugin' ? [] : [`edgeDock.${cell.kind}.content`]);
  if (cell.kind !== 'plugin' && pluginContent?.hasTarget(`edgeDock.${cell.kind}.content`)) {
    const native = document.createElement('div'); native.className = 'plugin-native-content';
    native.append(...card.childNodes); card.append(native);
    const target = `edgeDock.${cell.kind}.content`;
    pluginContent.retain([target]);

  }
  if (payload.maxCardHeight) card.style.maxHeight = `${payload.maxCardHeight}px`;
  if (dockHistory && cell.kind === 'provider') {
    const keys = new Set([...card.querySelectorAll('[data-limit-history]')].map(row => row.dataset.limitHistory));
    if (inlineHistory && !keys.has(inlineHistory.data.key)) inlineHistory = null;
    if (pendingHistory && !keys.has(pendingHistory.key)) pendingHistory = null;
    const row = inlineHistory && historyRow(card, inlineHistory.data.key);
    if (row) {
      // It unfolds inside its account row, under the quota bars. The reconciler
      // retains this host while live readings update the rows around it.
      const historyHost = el('div', 'edge-dock-history');
      historyHost.dataset.domIsland = 'quota-history';
      card.dataset.historyExpanded = 'true';
      row.querySelector(':scope > .limit-windows').after(historyHost);
    }
  }
  const resetSnapshot = cardResetAnimator.capture(previous || contentLayer);
  const sameCard = previous?.dataset.cellId === card.dataset.cellId
    && previous?.dataset.reveal === card.dataset.reveal;
  const viewSwitched = sameCard && previous?.dataset.viewMode !== card.dataset.viewMode;
  if (dockHistory && (!sameCard || viewSwitched)) clearHistoryMotions();
  const innerTransition = typeof cardInnerMotion === 'object' && cardInnerMotion
    ? cardInnerMotion.capture(previous, card, { sameCard, viewSwitched, platform: payload.platform }) : null;
  // A section leaving its row (collapsed, or another account selected) folds
  // away as a static copy while the live view moves on.
  const outgoingHost = dockHistory && sameCard && !viewSwitched ? previous.querySelector('.edge-dock-history[data-dom-island]') : null;
  const openingKey = dockHistory && sameCard && !viewSwitched && !outgoingHost ? inlineHistory?.data.key : null;
  const previousRow = openingKey && historyRow(previous, openingKey);
  const previousTop = previousRow && previousRow.getBoundingClientRect().top - previous.getBoundingClientRect().top;
  const outgoingKey = outgoingHost?.parentNode.dataset.limitHistory;
  let outgoing = null;
  if (outgoingHost && outgoingKey !== inlineHistory?.data.key && !prefersReducedMotion()) {
    const ghost = outgoingHost.cloneNode(true);
    ghost.removeAttribute('data-dom-island');
    ghost.inert = true;
    ghost.setAttribute('aria-hidden', 'true');
    for (const node of ghost.querySelectorAll('[id]')) node.removeAttribute('id');
    outgoing = { ghost, key: outgoingKey, height: outgoingHost.getBoundingClientRect().height };
  }
  card = cardDom.reconcile(sameCard ? previous : null, card);
  // The reconciler drops children it did not render; keep folding copies in place.
  if (dockHistory) for (const motion of historyMotions) {
    const row = motion.ghost && historyRow(card, motion.key);
    if (row && motion.node.parentNode !== row) row.querySelector(':scope > .limit-windows').after(motion.node);
  }
  if (outgoing) {
    const row = historyRow(card, outgoing.key);
    if (row) {
      row.querySelector(':scope > .limit-windows').after(outgoing.ghost);
      animateHistoryHeight(outgoing.ghost, outgoing.height, 0, { ghostKey: outgoing.key });
    }
  }
  if (typeof cardInnerMotion === 'object' && cardInnerMotion) cardInnerMotion.keepGhosts(card, innerTransition);
  // A retained card is already visible; do not lose its activity signal if a
  // size acknowledgement renders the same reading again before commitCard.
  if (card.parentNode === contentLayer) animateSessionActivity(card);
  pendingResetSnapshots.set(card, resetSnapshot);
  if (cell.kind !== 'plugin' && pluginContent?.hasTarget(`edgeDock.${cell.kind}.content`)) {
    pluginContent.render(`edgeDock.${cell.kind}.content`, card.querySelector(':scope > .plugin-native-content'),
      { surface: 'edgeDock', cell, nativeData: payload });
  }
  if (card.parentNode !== contentLayer) stagingLayer.replaceChildren(card);
  fitCardTotal(card);
  clampBreakdownList(card);
  if (typeof cardInnerMotion === 'object' && cardInnerMotion) cardInnerMotion.play(card, innerTransition);
  const historyHost = dockHistory && card.querySelector('.edge-dock-history[data-dom-island]');
  if (historyHost) {
    if (!inlineHistoryView) {
      inlineHistoryView = window.TokenMonitorLimitsHistoryView.create({ layout: 'dock', rememberWindow: dockHistory.rememberWindow });
      // The section sits inside the row; its clicks must not toggle the row.
      inlineHistoryView.element.addEventListener('click', event => event.stopPropagation());
    }
    const entering = inlineHistoryView.element.parentNode !== historyHost;
    if (entering) historyHost.replaceChildren(inlineHistoryView.element);
    historyHost.style.setProperty('--quota-history-accent', limitProviderColor(cell.provider));
    const opening = paintedHistory?.expansion !== inlineHistory;
    if (opening || paintedHistory.data !== inlineHistory.data || paintedHistory.locale !== state.locale) {
      paintedHistory = { expansion: inlineHistory, data: inlineHistory.data, locale: state.locale };
      inlineHistoryView.update({ ...paintedHistory.data, locale: paintedHistory.locale }, { opening });
    } else inlineHistoryView.drawTrend();
    if (entering && card.parentNode === contentLayer && !prefersReducedMotion()) {
      animateHistoryHeight(historyHost, 0, historyHost.getBoundingClientRect().height);
    }
  } else if (dockHistory) inlineHistoryView = paintedHistory = null;
  const resizable = cell.kind === 'plugin' || cell.metric?.startsWith('sys') || card.dataset.historyExpanded === 'true' ? card : null;
  if (observedResizableCard !== resizable) {
    if (observedResizableCard) bubbleSizeObserver?.unobserve(observedResizableCard);
    observedResizableCard = resizable;
    if (resizable) bubbleSizeObserver?.observe(resizable);
  }
  if (cell.kind === 'provider') reserveAccountHeight(card, payload.maxCardHeight);
  if (previousRow && historyHost) {
    const top = historyHost.parentNode.getBoundingClientRect().top - card.getBoundingClientRect().top;
    card.scrollTop += top - previousTop;
  }
  bubbleLayout.prepare({ card, payload, commit: true });
}


const bubbleSizeObserver = surface === 'bubble' && window.ResizeObserver ? new ResizeObserver(() => {
  const card = observedResizableCard?.isConnected ? observedResizableCard : contentLayer.querySelector('.edge-dock-card') || stagingLayer.querySelector('.edge-dock-card');
  const payload = state.payload;
  if (card && payload?.cell?.id === card.dataset.cellId) {
    bubbleLayout.prepare({ card, payload });
  }
}) : null;
bubbleSizeObserver?.observe(root);
window.addEventListener('pagehide', () => {
  cardFrames.cancel();
  bubbleLayout.cancel();
  clearCardSwitch();
  cardInnerMotion?.reset();
  bubbleSizeObserver?.disconnect();
}, { once: true });

const notchRenderer = surface === 'notch'
  ? window.TokenMonitorNotchRenderer.createNotchRenderer({
    document, window, bridge, state, root, shapeLayer, contentLayer,
    shared: {
      el, t, appearance, prefersReducedMotion, readableColor, providerLabel, limitProviderColor,
      markNode, hasMask, providerCellNode, formatTokens, formatCardTokens, formatBreakdownTokens, formatCost, usageCostNode, formatRate, overflowText, limitWindowsView,
      limitAccountTitle: (...args) => limitWindowsView.limitAccountTitle(...args),
      captureRingResetMotion, animateRingResets, updateShape, ensureRefreshButton, paintRefreshButton, resetRefreshVisit, pluginHost, pluginContent
    }
  }) : null;

// ---- Wiring ---------------------------------------------------------------

let pendingSystemRender;
function render(payload) {
  if (!payload || payload.surface !== surface) return;
  pendingSystemRender = null;
  if (!window.SystemMonitor?.active && (payload.cell?.metric?.startsWith('sys') ||
      payload.cells?.some(cell => cell.metric?.startsWith('sys')))) {
    pendingSystemRender = payload;
    void import('../systemMonitor/load.mjs').then(() => {
      if (pendingSystemRender !== payload) return;
      pendingSystemRender = null;
      window.SystemMonitor.start();
      window.SystemMonitor.visibility(root.classList.contains('is-surface-hidden'));
      render(payload);
    });
    return;
  }
  if (payload.reveal !== state.payload?.reveal || payload.cell?.id !== state.payload?.cell?.id) {
    cardInnerMotion?.reset();
  }
  if (payload.reveal !== state.payload?.reveal || payload.cell?.id !== state.payload?.cell?.id
      || payload.appearance?.limitsHistoryOpenMode !== state.payload?.appearance?.limitsHistoryOpenMode) {
    inlineHistory = pendingHistory = null;
  }
  state.payload = payload;
  applyAppearance(payload);
  notchRenderer?.applyAppearance(payload);
  if (surface === 'notch') notchRenderer.applyMotion(payload.motion, { syncWave: deferBubbleRender() });
  else updateShape(payload);
  if (surface === 'peek') renderPeek(payload);
  else if (surface === 'rail') renderRail(payload);
  else if (surface === 'notch' && !deferBubbleRender()) notchRenderer.render(payload);
  else if (!deferBubbleRender()) renderBubble(payload);
  // A push carries fresh expiry times, so the self-repaint is re-armed from what
  // was just painted rather than left on the schedule the previous payload set.
  scheduleSelfRepaint();
}

// Account switching still owns its asynchronous native-control gesture.
function deferBubbleRender() {
  return [codexAccountControl, antigravityAccountControl].some((control) => control.deferRender(contentLayer));
}

bridge.onRender(render);
reducedMotionMedia?.addEventListener?.('change', () => {
  if (surface !== 'bubble' || state.payload?.cell?.metric !== 'liveRate') return;
  if (motionPreferenceApi.normalize(appearance().reduceMotion) === 'system') render(state.payload);
});
if (dockHistory) {
  bridge.onLimitHistoryChanged(() => {
    if (pendingHistory) {
      pendingHistory.invalidated = true;
      return;
    }
    if (!inlineHistory) return;
    const { data, interactive } = inlineHistory;
    void readDockHistory(data.key, interactive, inlineHistory).catch(() => {});
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || (!inlineHistory && !pendingHistory)) return;
    event.preventDefault();
    inlineHistory = pendingHistory = null;
    renderBubble(state.payload);
  });
}
if (detachedSpendTooltip) root.addEventListener('scroll', () => {
  if (detachedSpendReading?.payload) detachedSpendTooltip.close();
}, true);
if (surface === 'bubble') contentLayer.addEventListener('click', (event) => {
  const summary = event.target?.closest?.('details.edge-dock-session-family > summary');
  if (!summary) return;
  const family = summary.parentElement;
  const key = family?.dataset.key;
  if (!key || !family.open) return;
  // Closing a native <details> hides its children before `toggle` fires; intercept
  // closing clicks so the folding copy can collapse smoothly inside the card.
  const expansionKey = sessionGroupExpansionKey(key);
  event.preventDefault();
  if (expandedSessionGroups.has(expansionKey)) {
    expandedSessionGroups.delete(expansionKey);
    summary.setAttribute('aria-expanded', 'false');
  } else {
    expandedSessionGroups.add(expansionKey);
    summary.setAttribute('aria-expanded', 'true');
  }
  if (state.payload?.cell) renderBubble(state.payload);
});
// Another window's turn to show the rail comes once this one has painted it, at the
// size it was given. Windows can withhold animation frames from a transparent window,
// so a timer bounds each.
const FRAME_WAIT_MS = 50;
const RESIZE_WAIT_MS = 250;
// Main has stopped waiting by then, so an answer without frames goes out before.
const PAINT_WAIT_MS = 500;
const ANSWER_BY_MS = 450;
// Windows puts the first picture at a new size on screen a few frames after the page has
// painted it. Until then the window still holds the last one, cut to its new size. Frames
// and not a time: none come while the pictures before them are held up.
const PAINTED_FRAMES = query.get('platform') === 'win32' ? 6 : 2;

function nextFrame(callback) {
  let done = false;
  const once = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    callback();
  };
  const timer = setTimeout(once, FRAME_WAIT_MS);
  requestAnimationFrame(once);
}

// One timer for all of them: only frames that did come are counted.
function afterFrames(count, waited, callback) {
  let left = count;
  const finish = () => {
    left = 0;
    clearTimeout(timer);
    callback();
  };
  // However late it starts, there is time for the frames of a page that does get them.
  const timer = setTimeout(finish, Math.min(count * FRAME_WAIT_MS, Math.max(count * 20, ANSWER_BY_MS - waited)));
  const frame = () => {
    if (left === 0) return;
    left -= 1;
    if (left === 0) finish();
    else requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

let paintRequest = 0;
bridge.onPaintRequest?.(({ token, width, height }) => {
  paintRequest = token;
  const asked = performance.now();
  const check = () => {
    const waited = performance.now() - asked;
    if (paintRequest !== token || waited >= PAINT_WAIT_MS) return;
    const sized = Math.abs(window.innerWidth - width) <= 1.5 && Math.abs(window.innerHeight - height) <= 1.5;
    // A size may round differently and never match, but without its cells there is nothing to show.
    if (!pendingSystemRender && (sized || waited >= RESIZE_WAIT_MS)) {
      afterFrames(PAINTED_FRAMES, waited, () => bridge.windowPainted(token));
    } else nextFrame(check);
  };
  check();
});

// Main sets the native outline to go with what is on screen: the frame painted last,
// and the one being painted now. One more report follows the last frame.
let stageFrame = 0;
let stageFrameShown = 0;
let reportingFrames = false;

function reportStageFrame(frame) {
  stageFrame = frame;
  if (reportingFrames) return;
  reportingFrames = true;
  const report = () => {
    const settled = stageFrameShown === stageFrame;
    bridge.stageFrame(stageFrameShown || stageFrame, stageFrame);
    stageFrameShown = stageFrame;
    if (settled) reportingFrames = false;
    else nextFrame(report);
  };
  nextFrame(report);
}

bridge.onShapeFrame?.(({ shape, side, frame }) => {
  if ((surface !== 'rail' && surface !== 'bubble') || !state.payload) return;
  // Geometry can arrive before the next reading. A timer repaint in between
  // must keep the current reading's destination until its full payload arrives.
  const nextShape = surface === 'bubble'
    ? { ...shape, contentTarget: state.payload.shape?.contentTarget } : shape;
  state.payload = { ...state.payload, shape: nextShape, side };
  root.dataset.side = side;
  updateShape(state.payload);
  if (surface === 'rail') {
    placeCells(state.payload);
    shownRail = state.payload;
  }
  if (frame !== undefined) reportStageFrame(frame);
});
// A repaint that no push triggers, because two readings here move on a clock
// rather than on data: a session stops being running when its window expires
// (sessionLive.RUNNING_WINDOW_MS) even with no new stats at all, and reset
// countdowns tick down on their own. Without this the rail kept the count and the
// tool marks it was pushed with, and a card opened later would disagree with the
// cell that opened it. Every surface re-derives from the payload it already holds,
// so this costs no IPC and asks the main process for nothing.
// A cell whose reading moves with the sessions clock. Asked by "does it carry
// rows" rather than by metric: the sessions item is not the only cell that reads
// them any more - a provider cell spins its inner arc while that tool is working,
// and that has to stop on the same clock the count does.
function cellReadsSessions(cell) {
  return Array.isArray(cell?.sessions) && cell.sessions.length > 0;
}

function surfacesShowingSessions() {
  if (surface === 'notch') return notchRenderer.sessionCells().some(cellReadsSessions);
  if (surface === 'rail') return (state.payload?.cells || []).some(cellReadsSessions);
  if (surface === 'bubble') return cellReadsSessions(state.payload?.cell);
  return false;
}

// How long until the reading this surface holds could change by itself. A sessions
// cell carries the moment its newest running row expires; anything else falls back
// to the minute that reset countdowns need. Both ends are clamped so a payload
// whose expiry has just passed does not spin the timer.
// The one floor every wait respects, so a payload whose expiry has just passed cannot
// produce a zero-length timer.
const SELF_REPAINT_FLOOR_MS = 1_000;

// The card has always repainted on a period, because its reset countdowns move on the
// clock alone; thirty seconds is that period, unchanged by this feature.
const BUBBLE_REPAINT_MS = 30_000;

// How long until the soonest sessions reading on this surface changes by itself. 0
// when there is nothing to wake for, which is a real answer rather than a fallback: a
// quiet cell never becomes running on its own, so a caller reading 0 must not arm a
// timer at all. The floor keeps a payload whose expiry has just passed from spinning.
function sessionsExpiryDelayMs() {
  if (!surfacesShowingSessions()) return 0;
  const cells = surface === 'notch' ? notchRenderer.sessionCells()
    : surface === 'rail' ? state.payload?.cells || [] : [state.payload?.cell].filter(Boolean);
  let soonest = 0;
  const now = Date.now();
  for (const cell of cells) {
    if (!cellReadsSessions(cell)) continue;
    // Asked of the rows rather than read off the cell. `runningExpiresAt` describes the
    // payload as it was projected, and a repaint does not re-project: once the soonest
    // expiry passes, that field is in the past for good, so a later row's expiry would
    // never wake anything and the cell would keep drawing it as running. The rows are
    // what a repaint re-derives from, so they are what the next wait is computed from -
    // recomputed each time, which is also what makes a second and third expiry wake the
    // surface in turn. Only an expiry still ahead can shorten a wait; a stale one would
    // otherwise pin the delay to the floor and re-arm on every pass.
    const runningExpiry = presentation.nextRunningExpiryAt(cell.sessions, now);
    const cacheExpiry = sessionLive.nextSessionStatusChangeAt(presentation.sessionMembers(cell.sessions), now);
    const expiresAt = [runningExpiry, cacheExpiry].filter((at) => at > now).sort((a, b) => a - b)[0] || 0;
    if (expiresAt > now && (!soonest || expiresAt < soonest)) soonest = expiresAt;
  }
  if (!soonest) return 0;
  return Math.max(SELF_REPAINT_FLOOR_MS, soonest - Date.now() + 50);
}

// Per surface, because the two surfaces have different reasons to wake. The card keeps
// its own period and lets an expiry shorten it; a rail that is not showing sessions
// gets no timer at all, since it was push-driven before this feature and polling it
// would rebuild its children for nothing. Both are re-armed after every repaint, so a
// shortened wait does not lower the period that follows it.
function selfRepaintDelayMs() {
  if (surface !== 'notch' && root.classList.contains('is-surface-hidden')) return 0;
  const expiry = sessionsExpiryDelayMs();
  const clockNeeded = surface === 'bubble' && Boolean(state.payload?.cell)
    || surface === 'notch' && notchRenderer.needsClock();
  const period = clockNeeded ? BUBBLE_REPAINT_MS : 0;
  const waits = [period, expiry].filter((value) => value > 0);
  return waits.length ? Math.min(...waits) : 0;
}

function repaintSelf() {
  // The card defers while a gesture or an open tooltip is inside it, and asks
  // again once that clears (limitTooltip.pending); the rail has nothing to defer.
  if (surface === 'bubble') {
    if (state.payload?.cell && !deferBubbleRender()) renderBubble(state.payload);
    return;
  }
  if (surface === 'rail' && state.payload) renderRail(state.payload);
  if (surface === 'notch' && state.payload && !deferBubbleRender()) {
    notchRenderer.repaint();
  }
}

// Re-armed after every repaint rather than fixed at one interval, so a surface
// wakes exactly when its reading can change instead of polling on a fixed period
// and still being late. A stats push re-enters render() with a fresh payload and
// reschedules from it.
let selfRepaintTimer = null;
function scheduleSelfRepaint() {
  if (selfRepaintTimer) clearTimeout(selfRepaintTimer);
  selfRepaintTimer = null;
  const delay = selfRepaintDelayMs();
  // 0 means this surface has nothing to wake for: a rail with no sessions expiry, or
  // the peek handle. Leaving the timer unarmed is what keeps the rail push-driven.
  if (!delay) return;
  selfRepaintTimer = setTimeout(() => {
    selfRepaintTimer = null;
    repaintSelf();
    scheduleSelfRepaint();
  }, delay);
}
bridge.onVisibility?.((payload) => {
  const hidden = payload?.hidden === true;
  root.classList.toggle('is-surface-hidden', hidden);
  globalThis.SystemMonitor?.visibility(hidden);
  if (surface === 'notch') return;
  if (!hidden) repaintSelf();
  scheduleSelfRepaint();
});
scheduleSelfRepaint();
bridge.ready();
