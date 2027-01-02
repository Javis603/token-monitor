'use strict';

const charts = window.TokenMonitorUsageCharts;
const themePresetsApi = window.TokenMonitorThemePresets;
const i18n = window.TokenMonitorI18n;
const currencyApi = window.TokenMonitorCurrency;
const compactMoneyApi = window.TokenMonitorCompactMoney;
const compactTokenApi = window.TokenMonitorCompactTokens;
const motionPreferenceApi = window.TokenMonitorMotionPreference;
const fontSettingsApi = window.TokenMonitorFontSettings;
const statsRenderSchedulerApi = window.TokenMonitorStatsRenderScheduler;
const reducedMotionMedia = window.matchMedia?.('(prefers-reduced-motion: reduce)');
const glassRenderingApi = window.TokenMonitorGlassRendering;
const contentBlurApi = window.TokenMonitorContentBlur;
const modelApi = window.TokenMonitorDashboardModel;
const numberAnimationApi = window.TokenMonitorTokenNumberAnimation;
const tokenRateApi = window.TokenMonitorTokenRate;
const homeLimitMotionApi = window.TokenMonitorHomeLimitMotion;
const limitResetMotionApi = window.TokenMonitorLimitResetMotion;
const limitResetAnimatorApi = window.TokenMonitorLimitResetAnimator;
const sessionLiveApi = window.TokenMonitorSessionLive;
const sessionRowsApi = window.TokenMonitorSessionRows;
const sessionActivityProjectionApi = window.TokenMonitorSessionActivityProjection;
const sessionTitleDisplayApi = window.TokenMonitorSessionTitleDisplay;
const allTimeSessionsApi = window.TokenMonitorAllTimeSessions;
const fixedPeriodRangesApi = window.TokenMonitorFixedPeriodRanges;
const readAllTimeProjects = window.TokenMonitorProjectRows?.createPagedProjectReader(
  (snapshot, deviceId) => window.tokenMonitor.getSyncedFixedPeriod?.(snapshot.id, snapshot.source, 'allTimeProjects', deviceId),
  render
);

const skylineApi = window.TokenMonitorActivitySkyline3D;
const topologyBeamsApi = window.TokenMonitorTopologyBeams;
const topologyMotionApi = window.TokenMonitorTopologyMotion;
const recapViewApi = window.TokenMonitorRecapView;
const rendererDom = window.TokenMonitorDomReconcile.create();

// Canonical brand colours captured before overrides (clientColors is shared by reference).
const BRAND_VENDOR_COLORS = { ...charts.modelColors };

const els = {
  body: document.body,
  shell: document.getElementById('dashShell'),
  workspace: document.getElementById('dashWorkspace'),
  stage: document.querySelector('.dash-stage'),
  deviceScope: document.getElementById('dashDeviceScope'),
  deviceTrigger: document.getElementById('dashDeviceTrigger'),
  deviceMenu: document.getElementById('dashDeviceMenu'),
  periodSelect: document.getElementById('periodSelect'),
  refreshBtn: document.getElementById('refreshBtn'),
  loadStatus: document.getElementById('dashLoadStatus'),
  loadMessage: document.getElementById('dashLoadMessage'),
  retryLoad: document.getElementById('dashRetryLoad'),
  minBtn: document.getElementById('minBtn'),
  closeBtn: document.getElementById('closeBtn'),
  tabsContainer: document.querySelector('.dash-tabs'),
  trendsPane: document.getElementById('trendsPane'),
  activityPane: document.getElementById('activityPane'),
  subscriptionsPane: document.getElementById('subscriptionsPane'),
  leaderboardPane: document.getElementById('leaderboardPane'),
  recapPane: document.getElementById('recapPane'),
  heroBand: document.getElementById('dashHero'),
  lowerCards: document.querySelectorAll('.dash-lower-band > .dash-glass-card'),
  heroActive: document.getElementById('dashHeroActive'),
  heroTokens: document.getElementById('dashHeroTokens'),
  heroApprox: document.getElementById('dashHeroApprox'),
  heroCost: document.getElementById('dashHeroCost'),
  heroCoverage: document.getElementById('dashHeroCoverage'),
  heroActiveTime: document.getElementById('dashHeroActiveTime'),
  heroMessages: document.getElementById('dashHeroMessages'),
  heroSessions: document.getElementById('dashHeroSessions'),
  heroCacheItem: document.getElementById('dashHeroCacheItem'),
  heroCache: document.getElementById('dashHeroCache'),
  heroRibbon: document.getElementById('dashHeroRibbon'),
  heroAnatomy: document.getElementById('dashHeroAnatomy'),
  velocity: document.getElementById('dashVelocity'),
  velocityStatus: document.getElementById('dashVelocityStatus'),
  velocityStatusText: document.getElementById('dashVelocityStatusText'),
  velocityOverview: document.querySelector('#dashVelocity .dash-velocity-overview'),
  velocityFigure: document.getElementById('dashVelocityFigure'),
  velocityValue: document.getElementById('dashVelocityValue'),
  velocityUnit: document.getElementById('dashVelocityUnit'),
  velocitySecondary: document.getElementById('dashVelocitySecondary'),
  velocitySpark: document.getElementById('dashVelocitySpark'),
  velocityModels: document.getElementById('dashVelocityModels'),
  stageTitle: document.getElementById('dashStageTitle'),
  activityCol: document.getElementById('dashActivityCol'),
  heatmapMeta: document.getElementById('dashHeatmapMeta'),
  heatmapMetricControl: document.getElementById('dashHeatmapMetricControl'),
  visualBand: document.querySelector('.dash-visual-band'),
  topology: document.getElementById('dashTopology'),
  topologyToggle: document.getElementById('dashTopologyToggle'),
  skylineStage: document.getElementById('dashSkylineStage'),
  skylineCanvasHost: document.getElementById('dashSkylineCanvasHost'),
  skylineToolLegend: document.getElementById('dashSkylineToolLegend'),
  skylineHint: document.getElementById('dashSkylineHint'),
  skylineReset: document.getElementById('skylineReset'),
  quotasCard: document.getElementById('dashQuotasCard'),
  quotasCount: document.getElementById('dashQuotasCount'),
  quotas: document.getElementById('dashQuotas'),
  workTitle: document.getElementById('dashWorkTitle'),
  workSummary: document.getElementById('dashWorkSummary'),
  workPanel: document.getElementById('dashWorkPanel'),
  breakdown: document.getElementById('dashBreakdown'),
  breakdownSummary: document.getElementById('dashBreakdownSummary'),
  dailyLedger: document.getElementById('dashDailyLedger'),
  ledgerMeta: document.getElementById('dashLedgerMeta'),
  rangeSelect: document.getElementById('rangeSelect'),
  chart: document.getElementById('dashChart'),
  legend: document.getElementById('dashLegend'),
  trendFilter: document.getElementById('dashTrendFilter'),
  trendFilterTrigger: document.getElementById('dashTrendFilterTrigger'),
  trendFilterSearch: document.getElementById('dashTrendFilterSearch'),
  trendFilterOptions: document.getElementById('dashTrendFilterOptions'),
  trendFilterClear: document.getElementById('dashTrendFilterClear'),
  heatmap: document.getElementById('dashHeatmap'),
  heatFooter: document.getElementById('dashHeatFooter'),
  heatSummary: document.getElementById('dashHeatSummary'),
  heatLegend: document.getElementById('dashHeatLegend'),
  cards: document.getElementById('dashCards'),
  empty: document.getElementById('dashEmpty'),
  tooltip: document.getElementById('dashTooltip'),
  drawerScrim: document.getElementById('dashDrawerScrim'),
  drawer: document.getElementById('dashDrawer'),
  drawerIcon: document.getElementById('dashDrawerIcon'),
  drawerTitle: document.getElementById('dashDrawerTitle'),
  drawerSubtitle: document.getElementById('dashDrawerSubtitle'),
  drawerBody: document.getElementById('dashDrawerBody'),
  drawerClose: document.getElementById('dashDrawerClose'),
  stackBtns: Array.from(document.querySelectorAll('[data-control="stack"] .seg-btn')),
  modeBtns: Array.from(document.querySelectorAll('[data-control="mode"] .seg-btn')),
  trendMetricBtns: Array.from(document.querySelectorAll('[data-control="trendMetric"] .seg-btn')),
  stageViewBtns: Array.from(document.querySelectorAll('[data-control="stageView"] .seg-btn')),
  heatmapMetricBtns: Array.from(document.querySelectorAll('[data-control="heatmapMetric"] .seg-btn')),
  skylineColorBtns: Array.from(document.querySelectorAll('[data-control="skylineColor"] .seg-btn')),
  breakdownMetricBtns: Array.from(document.querySelectorAll('[data-control="breakdownMetric"] .seg-btn')),
  breakdownModeBtns: Array.from(document.querySelectorAll('[data-control="breakdownMode"] .seg-btn')),
  workModeBtns: Array.from(document.querySelectorAll('[data-control="workMode"] .seg-btn'))
};

contentBlurApi?.create?.({
  document,
  window,
  root: els.shell || els.body
});

const heightMotion = window.TokenMonitorDashboardHeightMotion.create(() => !document.hidden && !prefersReducedMotion(), els.stage);
const PERIODS = ['today', 'yesterday', 'week', 'last7', 'last30', 'month', 'allTime'];
const dashboardSettings = {
  popover: document.getElementById('dashSettings'),
  trigger: document.getElementById('dashSettingsTrigger'),
  choices: document.getElementById('dashPeriodChoices'),
  follow: document.getElementById('dashFollowPeriods'),
  velocity: document.getElementById('dashShowVelocity'),
  quotas: document.getElementById('dashShowQuotas'),
  highlightLowLimits: document.getElementById('dashHighlightLowLimits'),
  main: document.getElementById('dashSettingsMain'),
  backdrop: document.getElementById('dashBackdrop'),
  windowBehavior: document.getElementById('dashWindowBehavior'),
  quotaOrder: document.getElementById('dashQuotaOrder'),
  quotaOrderOpen: document.getElementById('dashQuotaOrderOpen'),
  quotaOrderBack: document.getElementById('dashQuotaOrderBack'),
  quotaOrderList: document.getElementById('dashQuotaOrderList'),
  quotaOrderReset: document.getElementById('dashQuotaOrderReset'),
  flowMode: document.getElementById('dashFlowMode'),
  flowTooltips: document.getElementById('dashShowFlowTooltips'),
  ribbonMode: document.getElementById('dashRibbonMode'),
  error: document.getElementById('dashSettingsError'),
  shortcutError: document.getElementById('dashShortcutSaveError')
};
let dashboardSettingsSave = Promise.resolve();
let queuedDashboardPeriods = null;
let queuedDashboardQuotaOrder = null;
let periodTabsSignature = '';
let dashboardBackdropOptionsMarkup = '';
const RANGES = ['7', '30', '90', '365', 'all'];
const state = {
  tab: 'activity',
  periodKey: 'today',
  selectedDeviceId: 'all',
  deviceMenuOpen: false,
  range: '30',
  stackBy: 'client',
  mode: 'bars',
  trendMetric: 'tokens',
  stageView: 'flow',
  flowMode: 'sync',
  // What Live Flow draws from overview.topology, and how many idle sessions it reveals.
  flowView: null,
  flowOpen: false,
  flowIdleLimit: 0,
  flowTooltipWarmUntil: 0,
  workspaceFlowOffsets: new Map(),
  heatmapView: '3d',
  heatmapMetric: 'cost',
  skylineColorMode: 'heat',
  rateMode: 'speed',
  breakdownMode: 'both',
  breakdownMetric: 'tokens',
  workMode: 'sessions',
  soloKey: null,
  trendSelection: { client: new Set(), model: new Set() },
  locale: 'en',
  currency: 'USD',
  compactTokenUnits: 'western',
  settings: {},
  stats: null,
  history: null,
  failedStatsRequestSeq: 0,
  lastStreamPushSeq: 0,
  failedHistoryRequestSeq: 0,
  chartModel: null,
  chartKind: 'bars',
  motion: 'none',
  reduceMotion: 'system',
  streamConnected: false,
  statsMode: '',
  overview: null,
  drawer: null
};

let nativeMaterialState = glassRenderingApi?.normalizeNativeMaterialState?.()
  || { type: 'transparent', reducedTransparency: false, highContrast: false };
let nativeMaterialRevision = 0;

const DATA_MOTION_MS = 800;
const KLINE_MOTION_MS = 560;
const HEATMAP_MOTION_MS = 720;
const HEAT_CELL_MOTION_MS = 280;
let heatmapMotionGeneration = 0;
let dashboardReady = false;
let dashboardRefreshFrame = 0;
let lastHeroRender = { text: '', value: 0, scopeKey: '' };
let settleHeroNumber = null;
let heroSettleTimer = 0;
let drawerRequestToken = 0;
let lastHeatmapGridSig = '';
let lastHeatmapValuesSig = '';
let lastQuotasStructureSig = '';
let lastWorkStructureSig = '';
let lastBreakdownStructureSig = '';
const metricTextAnimations = new WeakMap();
let topologyLayoutFrame = 0;
let topologyResizeObserver = null;
let topologyBeams = null;
let topologyBeamsWereReduced = false;
let topologyMotion = null;
const topologyBeamEdgeEls = new Map();
let skylineController = null;
let skylineResizeObserver = null;
let skylineHintDismissed = false;
let recapController = null;
let recapPlayWanted = false;
let lastRenderedTab = state.tab;
let activeHover = null;
let spotlightFrame = 0;
let spotlightVisible = false;
let spotlightGradient = null;
const spotlightCurrent = { x: -200, y: -200 };
const spotlightTarget = { x: -200, y: -200 };

// Match rateHistory's epoch clock (`Date.now`) so sample timestamps share one time base.
const deviceRateTracker = tokenRateApi?.createLiveTokenRateGroupTracker
  ? tokenRateApi.createLiveTokenRateGroupTracker({ now: Date.now, activeMs: 12_000 })
  : null;
// The web demo has no Electron rate publisher and keeps its simulated history here.
let desktopLiveRates = window.tokenMonitor.onDashboardLiveRates ? { all: null, devices: {} } : null;
const rateHistory = !desktopLiveRates && tokenRateApi?.createLiveTokenRateHistory
  ? tokenRateApi.createLiveTokenRateHistory()
  : null;
const deviceRateTrackers = new Map();
let rateExpiryTimer = null;

const homeLimitMotion = homeLimitMotionApi && limitResetMotionApi && limitResetAnimatorApi && numberAnimationApi
  ? homeLimitMotionApi.createHomeLimitMotion({
      motion: limitResetMotionApi,
      resetEasing: limitResetAnimatorApi.EASING,
      numbers: numberAnimationApi,
      numberMode: () => numberAnimationApi.normalize(state.settings?.tokenNumberAnimation),
      prefersReducedMotion: () => prefersReducedMotion(),
      formatPercent: (value) => `${Math.round(Number(value || 0))}%`
    })
  : null;

function prefersReducedMotion() {
  return motionPreferenceApi.shouldReduceMotion(state.reduceMotion, reducedMotionMedia?.matches);
}

function applyReduceMotionPreference(value) {
  state.reduceMotion = motionPreferenceApi.normalize(value);
  document.documentElement.dataset.reduceMotion = state.reduceMotion;
  if (!prefersReducedMotion()) return;
  heatmapMotionGeneration += 1;
  revealHeatmapEntry();
  state.motion = 'none';
  settleHeroNumber?.();
  homeLimitMotion?.settle?.();
  for (const animation of document.getAnimations?.() || []) {
    try { animation.finish(); } catch (_) { animation.cancel(); }
  }
}

function captureGeometry(root, selector = '[data-motion-key]') {
  const geometry = new Map();
  for (const el of root?.querySelectorAll(selector) || []) {
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) geometry.set(el.dataset.motionKey, rect);
  }
  return geometry;
}

function animateBarGeometry(previous, { fromZero, root = els.chart }) {
  const shapes = Array.from(root.querySelectorAll('.bar-stack[data-motion-key]'));
  shapes.forEach((shape, index) => {
    for (const animation of shape.getAnimations()) animation.cancel();
    const target = shape.getBoundingClientRect();
    const old = !fromZero && previous.get(shape.dataset.motionKey);
    let first;
    if (old && target.width > 0 && target.height > 0) {
      const sx = old.width / target.width;
      const sy = old.height / target.height;
      const dx = old.left - target.left;
      const dy = old.top - target.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(sx - 1) < 0.01 && Math.abs(sy - 1) < 0.01) return;
      first = { transformOrigin: '0 0', transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})` };
    } else {
      first = { transformOrigin: 'center bottom', transform: 'scaleY(0)' };
    }
    shape.animate([first, { transformOrigin: first.transformOrigin, transform: 'none' }], {
      duration: DATA_MOTION_MS,
      delay: old ? 0 : Math.min(index, 18) * 12,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
      fill: 'backwards'
    });
  });
}

function animateCandles() {
  const candles = Array.from(els.chart.querySelectorAll('.candle-stack'));
  candles.forEach((candle, index) => {
    const delay = Math.min(index, 18) * 10;
    const body = candle.querySelector('.candle-body');
    body?.animate([
      { transform: 'scaleY(0)', transformOrigin: 'center center' },
      { transform: 'scaleY(1)', transformOrigin: 'center center' }
    ], {
      duration: KLINE_MOTION_MS,
      delay,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
      fill: 'backwards'
    });
    for (const wick of candle.querySelectorAll('.candle-wick')) {
      const length = wick.getTotalLength?.() || 0;
      if (length <= 0) continue;
      wick.animate([
        { strokeDasharray: `${length} ${length}`, strokeDashoffset: length },
        { strokeDasharray: `${length} ${length}`, strokeDashoffset: 0 }
      ], {
        duration: KLINE_MOTION_MS,
        delay,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        fill: 'backwards'
      });
    }
  });
}

function revealHeatmapEntry() {
  els.heatmap?.querySelectorAll('[data-motion-hidden]').forEach(column => {
    column.removeAttribute('data-motion-hidden');
    column.removeAttribute('opacity');
  });
  els.heatmap?.classList.remove('is-motion-pending');
}

function animateHeatmapEntry() {
  if (prefersReducedMotion()) {
    revealHeatmapEntry();
    return;
  }
  const continuingEntry = els.heatmap.classList.contains('is-motion-pending');
  if (state.motion !== 'entry' && !continuingEntry) return;
  els.heatmap.classList.add('is-motion-pending');
  const generation = ++heatmapMotionGeneration;
  const startWhenVisible = () => {
    if (generation !== heatmapMotionGeneration) return;
    if (state.tab !== 'activity' || state.stageView === 'flow') {
      els.heatmap.classList.remove('is-motion-pending');
      return;
    }
    // The document reports visible before the window is first shown, and a shown
    // window may never get focus. Main reveals it once the Dashboard is ready.
    if (!dashboardReady || refreshRunning) {
      setTimeout(startWhenVisible, 16);
      return;
    }
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (generation !== heatmapMotionGeneration || state.tab !== 'activity' || state.stageView === 'flow') return;
      const isoCols = Array.from(els.heatmap.querySelectorAll('.iso-col'));
      if (isoCols.length) {
        const cols = isoCols.map((node) => Number(node.getAttribute('data-col') || 0));
        const first = Math.min(...cols);
        const last = Math.max(...cols);
        const span = Math.max(1, last - first);
        isoCols.forEach((node, idx) => {
          const lvl = Number(node.getAttribute('data-lvl') || 0);
          const delay = ((cols[idx] - first) / span) * (HEATMAP_MOTION_MS - 300);
          const liftY = lvl > 0 ? 12 : 4;
          const anim = node.animate(
            [{ opacity: 0, transform: `translateY(${liftY}px)` }, { opacity: 1, transform: 'none' }],
            { duration: 320, delay, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'both' }
          );
          anim.finished.then(() => {
            if (!node.isConnected) return;
            node.removeAttribute('data-motion-hidden');
            anim.cancel();
          }).catch(() => {});
        });
        requestAnimationFrame(() => {
          if (generation === heatmapMotionGeneration && state.tab === 'activity') {
            els.heatmap.classList.remove('is-motion-pending');
          }
        });
        return;
      }

      const columns = Array.from(els.heatmap.querySelectorAll('.heat-base-layer .heat-column'));
      if (!columns.length) {
        els.heatmap.classList.remove('is-motion-pending');
        return;
      }
      const columnDelay = (HEATMAP_MOTION_MS - HEAT_CELL_MOTION_MS) / Math.max(1, columns.length - 1);
      columns.forEach((column, index) => {
        const animation = column.animate([{ opacity: 0 }, { opacity: 1 }], {
          duration: HEAT_CELL_MOTION_MS,
          delay: index * columnDelay,
          easing: 'ease',
          fill: 'both'
        });
        animation.finished.then(() => {
          if (!column.isConnected) return;
          column.removeAttribute('data-motion-hidden');
          column.removeAttribute('opacity');
          animation.cancel();
        }).catch(() => {});
      });
      requestAnimationFrame(() => {
        if (generation === heatmapMotionGeneration && state.tab === 'activity') {
          els.heatmap.classList.remove('is-motion-pending');
        }
      });
    }));
  };
  startWhenVisible();
}

function animateSectionReveal(targets) {
  if (prefersReducedMotion() || document.hidden) return;
  const list = Array.from(targets || []).filter((el) => el && el.isConnected && !el.classList?.contains('hidden'));
  list.forEach((node) => {
    node.animate?.(
      [{ opacity: 0.72 }, { opacity: 1 }],
      { duration: 160, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'backwards' }
    );
  });
}

function syncSegIndicator(container, { animate = true } = {}) {
  if (!container) return;
  if (container.classList?.contains('hidden')) {
    container.querySelector(':scope > .seg-indicator')?.classList.remove('is-ready');
    return;
  }
  const active = container.querySelector('.seg-btn.active, .dash-tab.active, .range-btn.active');
  let indicator = container.querySelector(':scope > .seg-indicator');
  if (!indicator) {
    indicator = document.createElement('span');
    indicator.className = 'seg-indicator';
    indicator.setAttribute('aria-hidden', 'true');
    container.prepend(indicator);
  }
  container.classList.add('has-indicator');
  if (!active || active.offsetWidth <= 0) {
    indicator.classList.remove('is-ready');
    return;
  }
  const width = `${active.offsetWidth}px`;
  const transform = `translate3d(${active.offsetLeft}px, 0px, 0px)`;
  // A resize notification can arrive during a slide. Do not cancel a transition
  // that is already heading to the correct position.
  if (indicator.classList.contains('is-ready') && indicator.style.width === width && indicator.style.transform === transform) return;
  const instant = !animate || prefersReducedMotion() || !indicator.classList.contains('is-ready');
  if (instant) indicator.classList.add('is-instant');
  indicator.style.width = width;
  indicator.style.transform = transform;
  indicator.classList.add('is-ready');
  if (instant) {
    void indicator.offsetWidth;
    indicator.classList.remove('is-instant');
  }
}

function syncAllSegIndicators({ animate = true } = {}) {
  syncSegIndicator(els.periodSelect, { animate });
  syncSegIndicator(els.tabsContainer, { animate });
  syncSegIndicator(els.rangeSelect, { animate });
  document.querySelectorAll('.seg[data-control]').forEach((seg) => syncSegIndicator(seg, { animate }));
}

function segmentButtonsHtml(values, selected, attribute, labelPrefix, className = 'seg-btn') {
  return values.map(value => {
    const active = value === selected;
    return `<button type="button" class="${className}${active ? ' active' : ''}" data-${attribute}="${escapeHtml(value)}" aria-pressed="${active}">${escapeHtml(t(labelPrefix + value))}</button>`;
  }).join('');
}

function setSegmentPressed(button, active) {
  button.classList.toggle('active', active);
  button.setAttribute('aria-pressed', String(active));
}

function syncSegmentSelection(buttons, field, selected) {
  buttons.forEach(button => setSegmentPressed(button, button.dataset[field] === selected));
}

function activateSegButton(buttons, activeBtn) {
  buttons.forEach(button => setSegmentPressed(button, button === activeBtn));
  syncSegIndicator(activeBtn?.parentElement || null);
}

function t(key, params) { return i18n.translate(state.locale, key, params); }

function effectiveCompactTokenUnits() {
  return compactTokenApi.effectiveCompactTokenUnits(state.compactTokenUnits, state.locale);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function applyTranslations() {
  document.querySelectorAll('[data-i18n]').forEach((node) => { node.textContent = t(node.getAttribute('data-i18n')); });
  els.trendFilter.setAttribute('aria-label', t('dashboard.filter.title'));
  els.trendFilterSearch.placeholder = t('dashboard.filter.search');
  els.trendFilterSearch.setAttribute('aria-label', els.trendFilterSearch.placeholder);
  const brandMark = document.querySelector('.dash-brand-mark');
  if (brandMark) brandMark.setAttribute('aria-label', t('dashboard.title'));
  if (els.refreshBtn && !manualRefreshBusy && !refreshFeedbackTimer) {
    els.refreshBtn.setAttribute('aria-label', t('refreshButton.label'));
  }
  if (els.skylineReset) els.skylineReset.setAttribute('aria-label', t('dashboard.skyline.reset'));
  els.periodSelect?.setAttribute('aria-label', t('periodRange.tabsTitle'));
  document.documentElement.lang = state.locale;
}

function applyAppearance(settings) {
  glassRenderingApi?.applyNativeMaterialClasses?.(nativeMaterialState);
  const opacity = Math.min(100, Math.max(0, settings?.glassOpacity ?? 35)) / 100;
  const depth = (glassRenderingApi?.usesNativeMaterial?.(nativeMaterialState) ? 32 : Math.min(100, Math.max(0, settings?.glassBlur ?? 0))) / 100;
  const root = document.documentElement.style;
  root.setProperty('--glass-alpha', opacity.toFixed(2));
  root.setProperty('--line-alpha', (0.1 + depth * 0.09).toFixed(3));
  applyReduceMotionPreference(settings?.reduceMotion);
  applyFontSettings(settings);
  const paletteKey = themePresetsApi.themePaletteKey(settings, nativeMaterialState.colorScheme);
  applyThemeColors(themePresetsApi.themePalette(settings, paletteKey));
  applyVendorColorOverrides(settings?.vendorColors);
  els.body.classList.toggle('flat', settings?.dashboardBackdrop === 'solid');
  els.body.classList.toggle('desktop-mode', settings?.dashboardWindowBehavior === 'desktop');
  skylineController?.refreshTheme?.();
  if (state.stageView === 'flow' && state.flowView) {
    layoutTopologyLinks(state.flowView);
  }
}

function applyFontSettings(settings) {
  const root = document.documentElement.style;
  const { interfaceFont, displayFont } = fontSettingsApi.resolveEffectiveFontSettings(settings, {
    ...settings?.fontContext,
    interfaceDefault: fontSettingsApi.DEFAULT_DASHBOARD_INTERFACE_FONT
  });
  root.setProperty('--ui-font', interfaceFont);
  root.setProperty('--display-font', displayFont);
  root.setProperty('--ui-text-scale', String(fontSettingsApi.textScaleForSize(settings?.textSize)));
}

function applyThemeColors(overrides) {
  const root = document.documentElement.style;
  for (const { name, value } of themePresetsApi.themeCssVarEntries(overrides)) {
    if (value) root.setProperty(name, value);
    else root.removeProperty(name);
  }
}

function applyVendorColorOverrides(overrides) {
  const merged = themePresetsApi.mergeVendorColors(BRAND_VENDOR_COLORS, overrides);
  charts.applyVendorColors(merged);
}

function formatCompact(value) {
  return compactTokenApi.formatCompactTokens(value, effectiveCompactTokenUnits(), state.locale);
}

function formatExactTokens(value) {
  return Math.max(0, Math.round(Number(value || 0))).toLocaleString('en-US');
}

function formatRate(value) {
  return window.TokenMonitorLiveRateCard.formatRate(value, state.locale, effectiveCompactTokenUnits());
}

function formatDurationCompact(ms) {
  const totalMinutes = Math.max(0, Math.round(Number(ms || 0) / 60000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return '0m';
}

function formatCost(usd, unpricedTokens) {
  if (unpricedTokens > 0 && !(usd > 0)) return '—';
  return currencyApi.formatCurrencyFromUsd(usd, currencyApi.normalizeCurrency(state.currency));
}

function formatCostCompact(usd, unpricedTokens) {
  if (unpricedTokens > 0 && !(usd > 0)) return '—';
  return compactMoneyApi.formatCompactCurrencyFromUsd(
    usd,
    state.currency,
    effectiveCompactTokenUnits(),
    state.locale
  );
}

// Cents say nothing beside three whole digits, and the recap sets money large.
function formatRecapCost(usd) {
  const amount = currencyApi.convertUsd(usd, state.currency);
  const units = effectiveCompactTokenUnits();
  const whole = amount >= 100 && amount < compactTokenApi.compactTokenUnitThreshold(units, state.locale);
  return compactMoneyApi.formatCompactCurrencyFromUsd(usd, state.currency, units, state.locale, whole ? { fractionDigits: 0 } : {});
}

// Beside a token count written out in full. Cents are kept or dropped by where
// the running amount ends, so its last digits do not vanish on the way there.
function formatRecapCostInFull(usd, finalUsd) {
  const whole = currencyApi.convertUsd(finalUsd, state.currency) >= 100;
  return currencyApi.formatCurrencyAmount(currencyApi.convertUsd(usd, state.currency), state.currency, whole ? 0 : undefined);
}

function formatResetShort(resetsAt) {
  const ms = Date.parse(String(resetsAt || ''));
  if (!Number.isFinite(ms)) return '';
  const diffMs = ms - Date.now();
  if (diffMs <= 0) return diffMs >= -60_000 ? '<1m' : '';
  const totalMinutes = Math.max(0, Math.round(diffMs / 60_000));
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  if (minutes > 0) return `${minutes}m`;
  return '<1m';
}

function shortDate(key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(key));
  return m ? `${Number(m[2])}/${Number(m[3])}` : String(key);
}

function axisEvery(list) { return Math.max(1, Math.ceil(list.length / 9)); }
function todayKey() { return charts.localDayKey(); }

function daysBetween(a, b) {
  return Math.round((Date.parse(`${String(b).slice(0, 10)}T00:00:00Z`) - Date.parse(`${String(a).slice(0, 10)}T00:00:00Z`)) / 86400000);
}

function monthLabel(ym) {
  const mo = Number(String(ym).slice(5));
  if (state.locale.startsWith('zh')) return `${mo}月`;
  return new Date(Date.UTC(2000, mo - 1, 1)).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
}

function longDate(key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(key));
  if (!m) return String(key);
  const mo = Number(m[2]), d = Number(m[3]);
  if (state.locale.startsWith('zh')) return `${mo}月${d}日`;
  return new Date(Date.UTC(2000, mo - 1, d)).toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function chartSize() {
  return { w: Math.max(320, els.chart.clientWidth || 860), h: Math.max(220, els.chart.clientHeight || 290) };
}

function dashboardPeriodChoices(settings) {
  return settings.dashboardVisiblePeriods?.length
    ? PERIODS.filter(period => settings.dashboardVisiblePeriods.includes(period))
    : PERIODS;
}

function dashboardPeriodTabs(settings) {
  if (!settings.dashboardFollowPeriodTabs) return dashboardPeriodChoices(settings);
  const order = fixedPeriodRangesApi.normalizePeriodTabOrder(settings.periodTabOrder);
  if (order.length) return order;
  return ['today', fixedPeriodRangesApi.normalizeMonthMode(settings.periodMonthMode), 'allTime'];
}

function syncDashboardSettings(settings) {
  if (!dashboardSettings.popover) return;
  const visible = queuedDashboardPeriods || dashboardPeriodChoices(settings);
  dashboardSettings.follow.checked = settings.dashboardFollowPeriodTabs === true;
  dashboardSettings.velocity.checked = settings.dashboardShowVelocity !== false;
  dashboardSettings.quotas.checked = settings.dashboardShowQuotas !== false;
  dashboardSettings.flowTooltips.checked = settings.dashboardShowFlowTooltips !== false;
  dashboardSettings.highlightLowLimits.checked = settings.dashboardHighlightLowLimits !== false;
  if (dashboardSettings.flowMode) dashboardSettings.flowMode.value = state.flowMode;
  if (dashboardSettings.ribbonMode) dashboardSettings.ribbonMode.value = settings.dashboardRibbonMode === 'tokens' ? 'tokens' : 'tools';
  if (dashboardSettings.quotaOrder?.classList.contains('hidden') === false) renderDashboardQuotaOrder(settings);
  if (dashboardSettings.backdrop) renderDashboardBackdrop(settings);
  if (dashboardSettings.windowBehavior) dashboardSettings.windowBehavior.value = settings.dashboardWindowBehavior || 'normal';
  const displayed = dashboardSettings.follow.checked ? dashboardPeriodTabs(settings) : visible;
  for (const button of dashboardSettings.choices.querySelectorAll('button')) {
    const selected = displayed.includes(button.value);
    button.setAttribute('aria-pressed', String(selected));
    button.disabled = dashboardSettings.follow.checked || (selected && visible.length === 1);
  }
}

function populateDashboardSettings() {
  if (!dashboardSettings.choices) return;
  dashboardSettings.trigger.setAttribute('aria-label', t('dashboard.settings.title'));
  dashboardSettings.choices.innerHTML = PERIODS.map(period =>
    `<button type="button" class="tab period-tab-chip" value="${period}" aria-pressed="false">${escapeHtml(t(`dashboard.period.${period}`))}</button>`
  ).join('');
}

function saveDashboardSettings(patchOrRead, { shortcut = false } = {}) {
  dashboardSettings.error.classList.add('hidden');
  dashboardSettings.shortcutError.classList.add('hidden');
  dashboardSettingsSave = dashboardSettingsSave.then(async () => {
    const patch = typeof patchOrRead === 'function' ? patchOrRead() : patchOrRead;
    if (!patch) return;
    try {
      await window.tokenMonitor.updateSettings(patch);
    } catch (_) {
      const error = shortcut && !dashboardSettings.popover.matches(':popover-open')
        ? dashboardSettings.shortcutError : dashboardSettings.error;
      error.classList.remove('hidden');
      syncDashboardSettings(state.settings);
    } finally {
      if (patch.dashboardVisiblePeriods && queuedDashboardPeriods === patch.dashboardVisiblePeriods) {
        queuedDashboardPeriods = null;
        syncDashboardSettings(state.settings);
      }
      if (patch === queuedDashboardQuotaOrder) {
        queuedDashboardQuotaOrder = null;
        syncDashboardSettings(state.settings);
      }
    }
  });
  return dashboardSettingsSave;
}

function populatePeriodSelect() {
  if (!els.periodSelect) return;
  const periods = dashboardPeriodTabs(state.settings);
  const selectionChanged = !periods.includes(state.periodKey);
  if (selectionChanged) state.periodKey = periods.includes(state.settings.defaultUsageRange)
    ? state.settings.defaultUsageRange
    : periods[0];
  const signature = JSON.stringify([state.locale, periods]);
  if (periodTabsSignature === signature) return false;
  periodTabsSignature = signature;
  els.periodSelect.innerHTML = segmentButtonsHtml(periods, state.periodKey, 'period', 'dashboard.period.');
  const buttons = els.periodSelect.querySelectorAll('.seg-btn');
  buttons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextPeriod = btn.dataset.period;
      if (!nextPeriod || state.periodKey === nextPeriod) return;
      hideTooltip();
      closeDrawer();
      state.periodKey = nextPeriod;
      state.motion = 'update';
      activateSegButton(buttons, btn);
      if (nextPeriod === 'allTime') allTimeSessions?.ensure?.();
      ensureSyncedSessionPages?.();
      render();
    });
  });
  syncSegIndicator(els.periodSelect, { animate: false });
  return selectionChanged;
}

function populateRangeSelect() {
  els.rangeSelect.innerHTML = segmentButtonsHtml(RANGES, state.range, 'val', 'dashboard.range.', 'range-btn');
  const buttons = els.rangeSelect.querySelectorAll('.range-btn');
  buttons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextRange = btn.dataset.val;
      if (state.range === nextRange) return;
      hideTooltip();
      state.range = nextRange;
      state.motion = 'range';
      activateSegButton(buttons, btn);
      render();
    });
  });
  syncSegIndicator(els.rangeSelect, { animate: false });
}

function displayColor(hex) {
  const m = /^#([0-9a-fA-F]{6})$/.exec(String(hex || ''));
  if (!m) return hex || '#6ab4f0';
  const r = parseInt(m[1].slice(0, 2), 16), g = parseInt(m[1].slice(2, 4), 16), b = parseInt(m[1].slice(4, 6), 16);
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  if (lum >= 42) return hex;
  const lift = (c) => Math.round(c + (205 - c) * 0.62);
  return `rgb(${lift(r)}, ${lift(g)}, ${lift(b)})`;
}

function colorFor(key) {
  const base = state.stackBy === 'model' ? charts.modelColor(key) : (charts.clientColors[key] || charts.clientColors.default);
  return displayColor(base);
}

// CSP (style-src 'self') forbids inline style attributes. Dynamic colours,
// bar scales, node accents, and quota track percentages travel via data-* through CSSOM.
function applySwatchColors(root) {
  if (!root) return;
  root.querySelectorAll('[data-c]').forEach((el) => {
    const color = el.getAttribute('data-c');
    if (el.classList.contains('row-icon') || el.classList.contains('limit-icon')) {
      el.style.color = color;
    } else {
      el.style.background = color;
    }
  });
  root.querySelectorAll('[data-w]').forEach((el) => { el.style.setProperty('--bar-scale', el.getAttribute('data-w')); });
  root.querySelectorAll('[data-h]').forEach((el) => { el.style.setProperty('--bar-h', el.getAttribute('data-h')); });
  root.querySelectorAll('[data-weight]').forEach((el) => { el.style.setProperty('--seg-weight', el.getAttribute('data-weight')); });
  root.querySelectorAll('[data-bg]').forEach((el) => { el.style.background = el.getAttribute('data-bg'); });
  root.querySelectorAll('[data-node-accent]').forEach((el) => { el.style.setProperty('--node-accent', el.getAttribute('data-node-accent')); });
  root.querySelectorAll('[data-flow-phase]').forEach((el) => { el.style.setProperty('--topo-flow-phase', el.getAttribute('data-flow-phase')); });
  root.querySelectorAll('[data-workspace-gradient]').forEach((el) => {
    el.style.setProperty('--workspace-gradient', el.getAttribute('data-workspace-gradient'));
  });
  root.querySelectorAll('[data-limit-fill]').forEach((el) => { el.style.setProperty('--home-limit-fill', `${el.getAttribute('data-limit-fill')}%`); });
  root.querySelectorAll('[data-limit-pace]').forEach((el) => { el.style.setProperty('--home-limit-pace', `${el.getAttribute('data-limit-pace')}%`); });
  root.querySelectorAll('[data-vendor-color]').forEach((el) => {
    const vc = el.getAttribute('data-vendor-color');
    if (vc) el.style.setProperty('--home-vendor-color', vc);
  });
  root.querySelectorAll('[data-limit-color]').forEach((el) => {
    const color = el.getAttribute('data-limit-color');
    if (color) {
      el.style.setProperty('--home-limit-bar', color);
      el.style.setProperty('--home-limit-tail', color);
    }
  });
}

function findByDataset(root, selector, predicate) {
  if (!root) return null;
  for (const el of root.querySelectorAll(selector)) {
    if (predicate(el)) return el;
  }
  return null;
}

function withPreservedFocus(container, rowSelector, keyOf, renderFn) {
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  const inside = Boolean(container && active && container.contains?.(active));
  const matchedRow = inside ? active.closest?.(rowSelector) : null;
  const focusKey = matchedRow ? keyOf(matchedRow) : '';
  renderFn();
  if (!focusKey || !container) return;
  const nextRow = findByDataset(container, rowSelector, (el) => keyOf(el) === focusKey);
  if (nextRow && nextRow !== active) nextRow.focus?.({ preventScroll: true });
}

function handleKeyboardClick(ev) {
  if (ev.key !== 'Enter' && ev.key !== ' ') return;
  const target = ev.target?.closest?.('[role="button"][tabindex="0"]');
  if (!target) return;
  // Opening the drawer moves focus to Close before Enter's default action.
  ev.preventDefault();
  target.click();
}

function renderLegend(model, daily) {
  const totals = {};
  for (const bar of model.bars) for (const s of bar.segments) totals[s.key] = (totals[s.key] || 0) + s.value;
  const grand = Object.values(totals).reduce((a, b) => a + b, 0) || 1;
  const rows = (model.keys || []).map((k) => ({ key: k, value: totals[k] || 0 }))
    .filter((r) => r.value > 0)
    .sort((a, b) => b.value - a.value);
  withPreservedFocus(els.legend, '.dash-legend-row[data-legend-key]', (r) => r.dataset.legendKey || '', () => {
    els.legend.innerHTML = rows.map((r) => {
      const soloCls = state.soloKey === r.key ? ' is-solo' : (state.soloKey && state.soloKey !== r.key ? ' is-dimmed' : '');
      return `<div class="dash-legend-row${soloCls}" data-legend-key="${escapeHtml(r.key)}" tabindex="0" role="button">`
        + `<span class="dash-legend-name"><span class="dash-legend-swatch" data-c="${colorFor(r.key)}"></span>${escapeHtml(r.key)}</span>`
        + `<span class="dash-legend-val">${state.trendMetric === 'cost' ? formatCost(r.value) : formatCompact(r.value)}</span>`
        + `<span class="dash-legend-pct">${(r.value / grand * 100).toFixed(1)}%</span>`
        + `</div>`;
    }).join('');
    applySwatchColors(els.legend);
    els.legend.querySelectorAll('.dash-legend-row').forEach((row) => {
      row.addEventListener('click', () => {
        const key = row.dataset.legendKey;
        state.soloKey = state.soloKey === key ? null : key;
        renderTrends(daily);
      });
    });
  });
}

function renderDailyLedger(overview, axis = 'client', selection = null) {
  if (!els.dailyLedger) return;
  const allRows = overview?.dailyLedger || [];
  let rows = allRows;
  if (state.range !== 'all') {
    const rangeDays = Math.max(1, Number(state.range) || 0);
    const calendarWindow = charts.dailyWindow
      ? charts.dailyWindow(allRows, { days: rangeDays, todayKey: todayKey() })
      : [];
    if (calendarWindow.length > 0) {
      const startDate = calendarWindow[0].date;
      const endDate = calendarWindow[calendarWindow.length - 1].date;
      rows = allRows.filter((r) => r.date >= startDate && r.date <= endDate);
    } else {
      rows = [];
    }
  }
  if (selection?.size && !rows.some(row => row.tokens > 0 || row.cost > 0)) rows = [];
  // Only confirmed empty history claims "no usage history yet"; pending loads,
  // active filters, and ranges outside older history leave the head blank.
  const confirmedEmpty = rows.length === 0 && !selection?.size && allRows.length === 0 && Boolean(state.history);
  if (els.ledgerMeta) els.ledgerMeta.textContent = rows.length ? `${rows.length}d` : (confirmedEmpty ? t('dashboard.empty') : '');
  const head = `<div class="dash-ledger-row is-head">`
    + `<span>${escapeHtml(t('dashboard.ledger.date'))}</span>`
    + `<span>${escapeHtml(t(axis === 'model' ? 'dashboard.filter.topModel' : 'dashboard.ledger.topTool'))}</span>`
    + `<span class="dash-ledger-num">${escapeHtml(t('dashboard.heatmap.tokens'))}</span>`
    + `<span class="dash-ledger-num">${escapeHtml(t('dashboard.heatmap.cost'))}</span>`
    + `<span class="dash-ledger-num">${escapeHtml(t('dashboard.ledger.delta'))}</span>`
    + `</div>`;
  if (rows.length === 0) {
    if (selection?.size) {
      els.dailyLedger.innerHTML = `<div class="dash-quotas-empty">${escapeHtml(t('dashboard.filter.empty'))}</div>`;
      return;
    }
    const ghostRow = `<div class="dash-ledger-row is-ghost">`
      + `<span><span class="ghost-bar is-label"></span></span>`
      + `<span class="dash-ledger-tool"><span class="dash-bd-swatch ghost-fill"></span><span class="ghost-bar is-name"></span></span>`
      + `<span class="dash-ledger-num"><span class="ghost-bar is-num"></span></span>`
      + `<span class="dash-ledger-num"><span class="ghost-bar is-num"></span></span>`
      + `<span class="dash-ledger-delta"><span class="ghost-bar is-num-sm"></span></span>`
      + `</div>`;
    els.dailyLedger.innerHTML = head + `<div class="ghost-list dash-ghost-list--ledger" aria-hidden="true">${ghostRow.repeat(5)}</div>`;
    return;
  }
  const scope = JSON.stringify([state.range, state.selectedDeviceId, axis, [...(selection || [])].sort()]);
  const lastPage = Math.ceil(rows.length / 60) - 1;
  const page = state.ledgerPage?.scope === scope ? Math.min(state.ledgerPage.index, lastPage) : 0;
  const start = page * 60;
  const body = rows.slice(start, start + 60).map((row) => {
    const delta = row.deltaPercent;
    const deltaCls = delta == null ? '' : delta > 0 ? ' is-up' : delta < 0 ? ' is-down' : '';
    const deltaText = delta == null ? '—' : `${delta > 0 ? '+' : ''}${Math.round(delta)}%`;
    const toolHtml = row.topClient
      ? `<span class="dash-bd-swatch" data-c="${displayColor(row.topClient.color)}"></span><span>${escapeHtml(row.topClient.label)}</span>`
      : '—';
    return `<div class="dash-ledger-row" data-day="${escapeHtml(row.date)}" tabindex="0" role="button">`
      + `<span>${escapeHtml(shortDate(row.date))}</span>`
      + `<span class="dash-ledger-tool">${toolHtml}</span>`
      + `<span class="dash-ledger-num">${escapeHtml(formatCompact(row.tokens))}</span>`
      + `<span class="dash-ledger-num">${escapeHtml(formatCost(row.cost, row.unpricedTokens))}</span>`
      + `<span class="dash-ledger-delta${deltaCls}">${escapeHtml(deltaText)}</span>`
      + `</div>`;
  }).join('');
  withPreservedFocus(els.dailyLedger, '[data-day], [data-ledger-page]', (node) => node.dataset.day || node.dataset.ledgerPage || '', () => {
    const navigation = lastPage > 0
      ? `<nav class="dash-ledger-pages" aria-label="${escapeHtml(t('dashboard.ledger.title'))}">`
        + `<button class="seg-btn" type="button" data-ledger-page="${page - 1}"${page === 0 ? ' disabled' : ''}>${escapeHtml(t('sessions.pagePrevious'))}</button>`
        + `<span>${escapeHtml(t('sessions.pageRange', { start: start + 1, end: Math.min(start + 60, rows.length), total: rows.length }))}</span>`
        + `<button class="seg-btn" type="button" data-ledger-page="${page + 1}"${page === lastPage ? ' disabled' : ''}>${escapeHtml(t('sessions.pageNext'))}</button></nav>`
      : '';
    els.dailyLedger.innerHTML = head + body + navigation;
    els.dailyLedger.querySelectorAll('[data-ledger-page]').forEach(button => {
      button.addEventListener('click', () => {
        state.ledgerPage = { scope, index: Number(button.dataset.ledgerPage) };
        renderDailyLedger(overview, axis, selection);
        els.dailyLedger.querySelector('[data-day]')?.focus();
      });
    });
    applySwatchColors(els.dailyLedger);
    els.dailyLedger.querySelectorAll('.dash-ledger-row[data-day]').forEach((row) => {
      row.addEventListener('click', () => {
        const target = rows.find((d) => d.date === row.dataset.day);
        if (target) openDrawer({ kind: 'day', day: target, axis });
      });
    });
  });
}

const renderedMarkup = new WeakMap();

function patchDashboardMarkup(container, html, beforePatch) {
  if (renderedMarkup.get(container) === html) return false;
  beforePatch?.();
  const staged = container.cloneNode(false);
  staged.innerHTML = html;
  rendererDom.reconcileChildren(container, Array.from(staged.childNodes));
  renderedMarkup.set(container, html);
  return true;
}

function trendHistory() {
  const effectiveDeviceId = state.overview?.fleet
    ? (state.overview.fleet.isFleetMode && state.overview.activeMachine ? state.overview.activeMachine.deviceId : 'all')
    : state.selectedDeviceId;
  const scopedHistory = effectiveDeviceId === 'all'
    ? null
    : (state.overview?.scopedHistory || modelApi.selectScopedHistory(state.history, effectiveDeviceId));
  return (effectiveDeviceId === 'all' ? state.history?.daily : scopedHistory?.daily) || [];
}

function renderTrendFilter(history) {
  const axis = state.stackBy;
  const selection = state.trendSelection[axis];
  const labelFor = axis === 'model' ? (id) => id : modelApi.clientDisplayLabel;
  const label = selection.size === 0
    ? t(axis === 'model' ? 'dashboard.filter.allModels' : 'dashboard.filter.allTools')
    : selection.size === 1
      ? labelFor(selection.values().next().value)
      : t('dashboard.filter.selected', { count: selection.size });
  const trigger = els.trendFilterTrigger;
  trigger.firstElementChild.textContent = label;
  trigger.classList.toggle('is-filtered', selection.size > 0);
  els.trendFilterClear.disabled = selection.size === 0;
  if (!els.trendFilter.matches(':popover-open')) return;

  const keys = new Set(selection);
  for (const row of history) {
    for (const [key, usage] of Object.entries(modelApi.trendSeriesMap(row, axis))) {
      if (usage?.tokens > 0 || usage?.cost > 0) keys.add(key);
    }
  }
  const query = els.trendFilterSearch.value.trim().toLocaleLowerCase(state.locale);
  const options = [...keys].map(id => ({ id, label: labelFor(id) }))
    .filter(option => option.label.toLocaleLowerCase(state.locale).includes(query) || option.id.toLowerCase().includes(query))
    .sort((a, b) => a.label.localeCompare(b.label, state.locale) || a.id.localeCompare(b.id));
  const html = options.map(option =>
    `<label class="dash-trend-filter-option" data-key="${escapeHtml(option.id)}"><input type="checkbox" data-trend-series="${escapeHtml(option.id)}"><span>${escapeHtml(option.label)}</span></label>`
  ).join('') || `<div class="dash-quotas-empty">${escapeHtml(t('settings.search.noMatches'))}</div>`;
  patchDashboardMarkup(els.trendFilterOptions, html);
  for (const input of els.trendFilterOptions.querySelectorAll('[data-trend-series]')) {
    input.checked = selection.has(input.dataset.trendSeries);
  }
}

function renderTrends(daily) {
  const previousKind = state.chartKind;
  const entering = lastRenderedTab !== state.tab;
  const entryMotion = entering || state.motion === 'entry';
  const animate = (entering || state.motion !== 'none') && !prefersReducedMotion();
  const selection = state.trendSelection[state.stackBy];
  const hasRecorded = daily.some((day) => day.hasRecord !== false);
  const noMatch = selection.size > 0 && !daily.some(day => day.tokens > 0 || day.cost > 0);
  if (daily.length === 0 || !hasRecorded || noMatch) {
    if (noMatch) {
      patchDashboardMarkup(els.chart, `<div class="dash-trend-filter-empty">${escapeHtml(t('dashboard.filter.empty'))}</div>`);
    } else {
      const { w, h } = chartSize();
      const pad = { padTop: 10, padRight: 14, padBottom: 24, padLeft: 18 };
      const innerW = Math.max(1, w - pad.padLeft - pad.padRight);
      const innerH = Math.max(1, h - pad.padTop - pad.padBottom);
      const spanDays = state.range === 'all' ? 30 : Math.max(7, Number(state.range) || 30);
      const count = spanDays <= 7 ? 7 : 24;
      const endMs = Date.parse(`${todayKey()}T00:00:00Z`);
      const stepDays = count > 1 ? (spanDays - 1) / (count - 1) : 1;
      const labels = Array.from({ length: count }, (_, i) => {
        const dayMs = endMs - Math.round((count - 1 - i) * stepDays) * 86400000;
        return new Date(dayMs).toISOString().slice(0, 10);
      });
      const grid = [0.25, 0.5, 0.75, 1].map((f) => {
        const y = (pad.padTop + innerH * (1 - f)).toFixed(1);
        return `<line class="grid-line" x1="${pad.padLeft}" y1="${y}" x2="${(pad.padLeft + innerW).toFixed(1)}" y2="${y}"></line>`;
      }).join('');
      const baseline = `<line class="axis-base" x1="${pad.padLeft}" y1="${(pad.padTop + innerH).toFixed(1)}" x2="${(pad.padLeft + innerW).toFixed(1)}" y2="${(pad.padTop + innerH).toFixed(1)}"></line>`;
      const slot = innerW / count;
      const every = axisEvery(labels);
      const ratios = [0.24, 0.36, 0.3, 0.48, 0.42, 0.56, 0.38, 0.62, 0.5, 0.44, 0.68, 0.54, 0.4, 0.58, 0.46, 0.34, 0.52, 0.64, 0.48, 0.38, 0.56, 0.44, 0.52, 0.36];
      const marks = labels.map((day, index) => {
        const cx = pad.padLeft + index * slot + slot / 2;
        const axis = index % every === 0
          ? `<text class="axis-label" x="${cx.toFixed(1)}" y="${h - 4}" text-anchor="middle">${escapeHtml(shortDate(day))}</text>`
          : '';
        if (state.mode === 'kline') {
          const bodyW = Math.max(6, slot * 0.44);
          const high = ratios[index % ratios.length];
          const low = Math.max(0.08, high - 0.24);
          const top = Math.max(low + 0.06, high - 0.05);
          const bottom = Math.min(top - 0.04, low + 0.06);
          const yHigh = pad.padTop + innerH * (1 - high);
          const yLow = pad.padTop + innerH * (1 - low);
          const yTop = pad.padTop + innerH * (1 - top);
          const bodyH = Math.max(6, (top - bottom) * innerH);
          return `<line class="dash-trend-ghost-wick" x1="${cx.toFixed(1)}" y1="${yHigh.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${yLow.toFixed(1)}"></line>`
            + `<rect class="dash-trend-ghost-body" x="${(cx - bodyW / 2).toFixed(1)}" y="${yTop.toFixed(1)}" width="${bodyW.toFixed(1)}" height="${bodyH.toFixed(1)}" rx="2"></rect>`
            + axis;
        }
        const barW = Math.max(6, slot * 0.58);
        const barH = Math.max(6, innerH * ratios[index % ratios.length]);
        const y = pad.padTop + innerH - barH;
        return `<rect class="dash-subs-ghost-bar" x="${(cx - barW / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" rx="3"></rect>` + axis;
      }).join('');
      patchDashboardMarkup(
        els.chart,
        `<svg class="dash-chart dash-subs-ghost-chart" viewBox="0 0 ${w} ${h}" width="100%" height="100%" aria-hidden="true">${grid}${baseline}${marks}</svg>`
      );
    }
    els.legend.innerHTML = '';
    state.chartModel = null;
    state.chartKind = state.mode === 'kline' ? 'candle' : 'bars';
    return;
  }
  const pad = { padTop: 10, padRight: 14, padBottom: 24, padLeft: 56 };
  const metric = state.trendMetric === 'cost' ? 'cost' : 'tokens';
  const formatAxisTick = metric === 'cost' ? formatCostCompact : formatCompact;

  if (state.mode === 'kline') {
    els.legend.innerHTML = '';
    const { w, h } = chartSize();
    const span = daysBetween(daily[0].date, daily[daily.length - 1].date) + 1;
    const target = Math.max(8, Math.round((w - pad.padLeft - pad.padRight) / 24));
    const bucketDays = span <= 10 ? 2 : Math.max(3, Math.round(span / target));
    const model = charts.candleChart(daily, { width: w, height: h, gap: 0.4, metric, bucketDays, ...pad });
    state.chartModel = model; state.chartKind = 'candle';
    const every = axisEvery(model.candles);
    const html = charts.candleChartSvg(model, { yTicks: 4, formatTick: formatAxisTick, axisLabel: (c, i) => (i % every === 0 ? shortDate(c.key) : '') });
    const changed = patchDashboardMarkup(els.chart, html);
    const replay = animate && (state.motion === 'range' || (changed && (entryMotion || previousKind !== 'candle')));
    if (changed || replay) {
      // Retained wicks may have new lengths after reconciliation.
      for (const animation of els.chart.getAnimations({ subtree: true })) animation.cancel();
    }
    if (replay) animateCandles();
    return;
  }

  const tempModel = charts.dailyBarsChart(daily, { width: 100, height: 100, gap: 0.3, stackBy: state.stackBy, metric, ...pad });
  renderLegend(tempModel, daily);

  const { w, h } = chartSize();
  const model = charts.dailyBarsChart(daily, { width: w, height: h, gap: 0.3, stackBy: state.stackBy, metric, ...pad });
  state.chartModel = model; state.chartKind = 'bars';
  const every = axisEvery(model.bars);
  const html = charts.barsChartSvg(model, { colorFor, yTicks: 4, formatTick: formatAxisTick, axisLabel: (bar, i) => (i % every === 0 ? shortDate(bar.label) : '') });
  const fromZero = entryMotion || state.motion === 'series' || previousKind !== 'bars';
  let previousGeometry;
  const captureBars = animate && !fromZero
    ? () => { previousGeometry = captureGeometry(els.chart, '.bar-stack[data-motion-key]'); }
    : undefined;
  const changed = patchDashboardMarkup(els.chart, html, captureBars);
  const soloColor = state.soloKey ? colorFor(state.soloKey) : '';
  els.chart.querySelectorAll('.bar-seg').forEach((seg) => {
    seg.classList.toggle('is-dimmed', Boolean(soloColor && seg.getAttribute('fill') !== soloColor));
  });
  if (animate && (changed || entering)) animateBarGeometry(previousGeometry, { fromZero });
}

function breakdownSessionMeta(row) {
  if (!(row.sessionCount > 0)) return '';
  return t(row.sessionCount === 1 ? 'dashboard.tools.sessionMetaOne' : 'dashboard.tools.sessionMeta', {
    count: row.sessionCount.toLocaleString(state.locale)
  });
}

function shareText(share) {
  return share == null ? '—' : `${(100 * share).toFixed(1)}%`;
}

// Callers own the row's interaction, focus and reconciliation.
function breakdownRowContent({ label, meta, icon, color, width, value, share = '' }) {
  const swatch = icon || `<span class="dash-bd-swatch" data-c="${escapeHtml(color)}"></span>`;
  const detail = meta ? `<span class="dash-bd-name-meta">${escapeHtml(meta)}</span>` : '';
  return `<span class="dash-bd-name">${swatch}<span class="dash-bd-name-text">${escapeHtml(label)}</span>${detail}</span>`
    + `<div class="dash-bd-bar-bg"><div class="dash-bd-bar-fill" data-w="${width}" data-c="${escapeHtml(color)}"></div></div>`
    + `<span class="dash-bd-val">${escapeHtml(value)}</span><span class="dash-bd-pct">${escapeHtml(share)}</span>`;
}

function renderBreakdown(overview) {
  const elsBreakdown = els.breakdown || document.getElementById('dashBreakdown');
  if (!elsBreakdown) return;
  const byCost = state.breakdownMetric === 'cost';
  const ranked = (rows) => {
    const sorted = byCost ? rows.slice().sort((a, b) => b.cost - a.cost) : rows.filter(row => row.tokens > 0);
    return state.breakdownMode === 'both' ? sorted.slice(0, 6) : sorted;
  };
  const tools = ranked(overview?.tools || []);
  const models = ranked(overview?.models || []);
  const groups = [];
  if (state.breakdownMode !== 'model' && tools.length > 0) {
    groups.push({ kind: 'client', titleKey: 'dashboard.stack.client', rows: tools });
  }
  if (state.breakdownMode !== 'client' && models.length > 0) {
    groups.push({ kind: 'model', titleKey: 'dashboard.stack.model', rows: models });
  }
  // Only confirmed zero usage reads as "no history"; missing detail or a
  // filtered-out kind leaves the ghosts without a claim.
  const confirmedEmpty = overview?.hero?.accountingStatus === 'ready' && overview.hero.tokens === 0 && !overview.hero.cost;
  if (els.breakdownSummary) els.breakdownSummary.textContent = !groups.length && confirmedEmpty ? t('dashboard.empty') : '';
  if (groups.length === 0) {
    lastBreakdownStructureSig = '';
    const ghostGroups = [
      state.breakdownMode !== 'model' ? 'dashboard.stack.client' : '',
      state.breakdownMode !== 'client' ? 'dashboard.stack.model' : ''
    ].filter(Boolean);
    elsBreakdown.innerHTML = '<div class="ghost-list dash-ghost-list dash-ghost-list--attribution" aria-hidden="true">'
      + ghostGroups.map((titleKey) => `<div class="dash-breakdown-group"><div class="dash-breakdown-title">${escapeHtml(t(titleKey))}</div>`
        + ghostRowHtml('attribution').repeat(ghostGroups.length > 1 ? 3 : 5) + '</div>').join('')
      + '</div>';
    return;
  }

  const nextSig = JSON.stringify([
    state.breakdownMode,
    state.breakdownMetric,
    state.locale,
    groups.map((g) => [g.kind, g.rows.map((r) => [r.id, r.sessionCount > 0])])
  ]);

  const measure = row => {
    const total = overview.hero.cost;
    const share = byCost ? (total > 0 && !overview.hero.unpricedTokens ? row.cost / total : null) : row.share;
    const value = byCost ? formatCost(row.cost, row.unpricedTokens) : formatCompact(row.tokens);
    return { value, share: shareText(share), width: (share || 0).toFixed(4) };
  };

  if (nextSig === lastBreakdownStructureSig) {
    const rowMap = new Map();
    elsBreakdown.querySelectorAll('.dash-bd-row').forEach((rowEl) => {
      rowMap.set(`${rowEl.dataset.bdKind}:${rowEl.dataset.bdId}`, rowEl);
    });
    for (const g of groups) {
      for (const row of g.rows) {
        const rowEl = rowMap.get(`${g.kind}:${row.id}`);
        if (!rowEl) continue;
        const color = displayColor(row.color);
        for (const el of rowEl.querySelectorAll('.dash-bd-bar-fill, .dash-bd-swatch')) {
          if (el.dataset.c !== color) {
            el.dataset.c = color;
            el.style.background = color;
          }
        }
        const { value, share, width } = measure(row);
        const fill = rowEl.querySelector('.dash-bd-bar-fill');
        fill.dataset.w = width;
        fill.style.setProperty('--bar-scale', width);
        rowEl.querySelector('.dash-bd-val').textContent = value;
        rowEl.querySelector('.dash-bd-pct').textContent = share;
        const metaEl = rowEl.querySelector('.dash-bd-name-meta');
        if (metaEl) metaEl.textContent = breakdownSessionMeta(row);
      }
    }
    return;
  }

  const keyOf = (rowEl) => `${rowEl.dataset.bdKind}:${rowEl.dataset.bdId}`;
  const snapshot = captureListSnapshot(elsBreakdown, '.dash-bd-row', keyOf, '.dash-bd-bar-fill');
  lastBreakdownStructureSig = nextSig;

  withPreservedFocus(elsBreakdown, '.dash-bd-row[data-bd-kind]', keyOf, () => {
    elsBreakdown.innerHTML = groups.map((g) => {
      const html = g.rows.map((row) => {
        const color = displayColor(row.color);
        const icon = row.iconClass
          ? `<span class="dash-bd-icon row-icon ${escapeHtml(row.iconClass)}" aria-hidden="true"></span>` : '';
        return `<div class="dash-bd-row" data-bd-kind="${g.kind}" data-bd-id="${escapeHtml(row.id)}" tabindex="0" role="button">`
          + breakdownRowContent({ label: row.label, meta: breakdownSessionMeta(row), icon, color, ...measure(row) })
          + '</div>';
      }).join('');
      return `<div class="dash-breakdown-group"><div class="dash-breakdown-title">${escapeHtml(t(g.titleKey))}</div>${html}</div>`;
    }).join('');
    applySwatchColors(elsBreakdown);
  });
  animateListSnapshot(elsBreakdown, '.dash-bd-row', keyOf, '.dash-bd-bar-fill', snapshot);
}

function captureListSnapshot(container, rowSelector, keyFn, barSelector) {
  const rowTops = new Map();
  const barScales = new Map();
  if (!container) return { scrollTop: 0, rowTops, barScales };
  container.querySelectorAll(rowSelector).forEach((row) => {
    const key = keyFn(row);
    if (!key) return;
    const rect = row.getBoundingClientRect();
    if (rect.height > 0) rowTops.set(key, rect.top);
    if (barSelector) {
      const fill = row.querySelector(barSelector);
      const trackWidth = fill?.parentElement?.getBoundingClientRect().width || 0;
      const fillWidth = fill?.getBoundingClientRect().width || 0;
      const fallback = Number(fill?.dataset?.w || 0);
      barScales.set(key, trackWidth > 0 ? Math.max(0, Math.min(1, fillWidth / trackWidth)) : fallback);
    }
  });
  return { scrollTop: container.scrollTop || 0, rowTops, barScales };
}

const LIST_MOVE = { duration: 300, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' };

function animateListSnapshot(container, rowSelector, keyFn, barSelector, snapshot, { staggerMs = 8, enterDelay = 0, move = LIST_MOVE, perColumn = false } = {}) {
  if (!container || prefersReducedMotion() || document.hidden || state.motion === 'none') return;
  const entered = new Map();
  container.querySelectorAll(rowSelector).forEach((row) => {
    const key = keyFn(row);
    const oldTop = key ? snapshot?.rowTops?.get(key) : undefined;
    if (oldTop !== undefined) {
      const dy = oldTop - row.getBoundingClientRect().top;
      if (Math.abs(dy) >= 0.5) {
        row.animate?.(
          [{ transform: `translateY(${dy}px)` }, { transform: 'none' }],
          { ...move, fill: 'backwards' }
        );
      }
    } else {
      const list = perColumn ? row.parentElement : container;
      const enterIndex = entered.get(list) ?? 0;
      entered.set(list, enterIndex + 1);
      // No end keyframe: the fade lands on the row's own CSS opacity (stale, focus dimming).
      row.animate?.(
        [{ opacity: 0, offset: 0 }],
        { duration: 160, delay: enterDelay + Math.min(enterIndex, 6) * staggerMs, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'backwards' }
      );
    }
    if (barSelector) {
      const fill = row.querySelector(barSelector);
      const targetScale = Number(fill?.dataset?.w || 0);
      const fromScale = state.motion === 'entry' ? 0 : (snapshot?.barScales?.get(key) ?? 0);
      if (fill && Math.abs(targetScale - fromScale) >= 0.002) {
        for (const anim of fill.getAnimations?.() || []) anim.cancel();
        fill.animate?.(
          [{ transform: `scaleX(${fromScale})` }, { transform: `scaleX(${targetScale})` }],
          { duration: DATA_MOTION_MS, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'backwards' }
        );
      }
    }
  });
}

let statCardMeasureCanvas = null;

function canvasFontFor(node) {
  const style = window.getComputedStyle(node);
  return `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
}

function transformedText(node) {
  const metricNode = node?.matches?.('[data-metric-text]') ? node : node?.querySelector?.('[data-metric-text]');
  const readingEl = node?.querySelector?.('.token-number-reading');
  const text = metricNode?.dataset?.metricText ?? readingEl?.textContent ?? node?.textContent ?? '';
  return window.getComputedStyle(node).textTransform === 'uppercase' ? text.toUpperCase() : text;
}

function measureTextWidth(node) {
  if (!node) return 0;
  statCardMeasureCanvas ||= document.createElement('canvas');
  const ctx = statCardMeasureCanvas.getContext('2d');
  ctx.font = canvasFontFor(node);
  return ctx.measureText(transformedText(node)).width;
}

function statCardContentWidth(card) {
  const style = window.getComputedStyle(card);
  const padding = Number.parseFloat(style.paddingLeft || '0') + Number.parseFloat(style.paddingRight || '0');
  return Math.max(
    measureTextWidth(card.querySelector('.dash-card-v')),
    measureTextWidth(card.querySelector('.dash-card-k'))
  ) + padding;
}

function balanceStatCards() {
  const cards = Array.from(els.cards.querySelectorAll('.dash-card'));
  if (!cards.length) return;
  els.cards.style.setProperty('--stat-count', String(cards.length));
  const columns = charts.statCardColumnWidths(cards.map(statCardContentWidth), {
    totalWidth: els.cards.clientWidth || 0,
    minWidth: 92,
    safety: 10
  });
  if (columns.length) els.cards.style.gridTemplateColumns = columns.map((width) => `${width}px`).join(' ');
}

function setDeviceMenuOpen(nextOpen) {
  state.deviceMenuOpen = Boolean(nextOpen);
  if (!els.deviceScope || !els.deviceMenu || !els.deviceTrigger) return;
  els.deviceScope.classList.toggle('is-open', state.deviceMenuOpen);
  els.deviceTrigger.setAttribute('aria-expanded', String(state.deviceMenuOpen));
  els.deviceMenu.setAttribute('aria-hidden', String(!state.deviceMenuOpen));

  if (state.deviceMenuOpen) {
    const triggerRect = els.deviceTrigger.getBoundingClientRect?.();
    if (triggerRect) {
      els.deviceMenu.style.left = `${Math.round(triggerRect.left)}px`;
      els.deviceMenu.style.top = `${Math.round(triggerRect.bottom + 6)}px`;
    }
    if (typeof els.deviceMenu.showPopover === 'function' && !els.deviceMenu.matches?.(':popover-open')) {
      try { els.deviceMenu.showPopover(); } catch (_) {}
    }
  } else if (typeof els.deviceMenu.hidePopover === 'function' && els.deviceMenu.matches?.(':popover-open')) {
    try { els.deviceMenu.hidePopover(); } catch (_) {}
  }
}

function renderDeviceSelector(fleet) {
  if (!els.deviceScope || !els.deviceTrigger || !els.deviceMenu) return;
  const machines = fleet?.machines || [];
  if (machines.length === 0 || (!fleet.isFleetMode && !isSyncedStatsContext())) {
    state.selectedDeviceId = 'all';
    els.deviceScope.classList.add('hidden');
    setDeviceMenuOpen(false);
    return;
  }
  els.deviceScope.classList.remove('hidden');

  if (!fleet.isFleetMode) {
    state.selectedDeviceId = 'all';
    setDeviceMenuOpen(false);
    const m = machines[0];
    els.deviceTrigger.innerHTML = `<span class="device-kind-icon device-kind-${escapeHtml(m.deviceKind)}" aria-hidden="true"></span>`
      + `<span class="dash-device-trigger-label">${escapeHtml(m.name)}</span>`;
    els.deviceTrigger.onclick = () => openDrawer({ kind: 'machine', machine: m });
    return;
  }

  const active = machines.find((m) => m.deviceId === state.selectedDeviceId) || null;
  if (!active && state.selectedDeviceId !== 'all') {
    state.selectedDeviceId = 'all';
  }
  const triggerLabel = active?.name || t('dashboard.fleet.all');
  const triggerKind = active ? (active.deviceKind || 'desktop') : 'fleet';

  els.deviceTrigger.innerHTML = `<span class="device-kind-icon device-kind-${escapeHtml(triggerKind)}" aria-hidden="true"></span>`
    + `<span class="dash-device-trigger-label">${escapeHtml(triggerLabel)}</span>`
    + `<span class="dash-device-trigger-chevron" aria-hidden="true"></span>`;

  els.deviceTrigger.onclick = (ev) => {
    ev.stopPropagation();
    if (!state.deviceMenuOpen) renderDeviceMenu(fleet);
    setDeviceMenuOpen(!state.deviceMenuOpen);
    if (state.deviceMenuOpen && ev.detail === 0) els.deviceMenu.querySelector('[aria-checked="true"]')?.focus();
  };

  if (state.deviceMenuOpen) renderDeviceMenu(fleet);
}

function formatAccountingValue(status, text) {
  if (status === 'unavailable') return '—';
  return status === 'partial' ? `${text} · ${t('dashboard.accounting.partial')}` : text;
}

function renderDeviceMenu(fleet) {
  const machines = fleet.machines;
  const allSelected = state.selectedDeviceId === 'all';
  const aggregate = fleet.aggregateAccounting;
  const hasFleetShares = aggregate?.hasShares === true;
  const allItem = `<button type="button" class="dash-device-menu-item is-all${allSelected ? ' is-selected' : ''}" data-device="all" data-key="all" role="menuitemradio" aria-checked="${allSelected}">`
    + '<span class="device-kind-icon device-kind-fleet" aria-hidden="true"></span>'
    + `<span class="dash-device-menu-meta"><span class="dash-device-menu-name">${escapeHtml(t('dashboard.fleet.all'))}</span><span class="dash-device-menu-sub">${escapeHtml(t('settings.sync.panel.onlineCount', { online: fleet.fleetTotals.onlineCount, total: machines.length }))}</span></span>`
    + `<span class="dash-device-menu-val">${escapeHtml(formatAccountingValue(aggregate?.accountingStatus, formatCompact(aggregate?.tokens ?? fleet.fleetTotals.tokens)))}</span>`
    + `<span class="dash-device-menu-share">${hasFleetShares ? '100%' : '—'}</span>`
    + `</button>`;

  const machineItems = machines.map((m) => {
    const selected = state.selectedDeviceId === m.deviceId;
    const subParts = [];
    if (m.isLocal) subParts.push(t('dashboard.devices.you'));
    if (m.liveTokPerSec > 0) subParts.push(`${Math.round(m.liveTokPerSec)} tok/s`);
    else if (m.activeWorkspace) subParts.push(m.activeWorkspace);
    else if (m.platformLabel) subParts.push(m.platformLabel);
    const pct = hasFleetShares ? `${Math.round(m.share * 100)}%` : '—';
    return `<button type="button" class="dash-device-menu-item${selected ? ' is-selected' : ''}" data-device="${escapeHtml(m.deviceId)}" data-key="${escapeHtml(m.deviceId)}" role="menuitemradio" aria-checked="${selected}">`
      + `<span class="device-kind-icon device-kind-${escapeHtml(m.deviceKind)}" aria-hidden="true"></span>`
      + `<span class="dash-device-menu-meta"><span class="dash-device-menu-name">${escapeHtml(m.name)}</span><span class="dash-device-menu-sub">${escapeHtml(subParts.join(' · ') || '—')}</span></span>`
      + `<span class="dash-device-menu-val">${escapeHtml(formatAccountingValue(m.accountingStatus, formatCompact(m.tokens)))}</span>`
      + `<span class="dash-device-menu-share">${escapeHtml(pct)}</span>`
      + `</button>`;
  }).join('');

  patchDashboardMarkup(els.deviceMenu, `${allItem}<div class="dash-device-menu-sep" role="separator"></div>${machineItems}`);
}

function animateMetricText(el, nextText, { value = null, format = null, period = false, whole = false, immediate = false } = {}) {
  if (!el) return;
  const text = String(nextText ?? '');
  const prev = metricTextAnimations.get(el) || { text: '', value: null, settle: null, timer: 0 };
  if (el.dataset) el.dataset.metricText = text;
  if (prev.text === text && !immediate && !prefersReducedMotion() && !document.hidden) {
    prev.value = value;
    return;
  }

  const canAnimate = !immediate
    && numberAnimationApi
    && prev.text
    && prev.text !== text
    && !prefersReducedMotion()
    && !document.hidden;

  if (!canAnimate) {
    clearTimeout(prev.timer);
    prev.settle?.();
    metricTextAnimations.set(el, { text, value, settle: null, timer: 0 });
    el.textContent = text;
    return;
  }

  const mode = numberAnimationApi.normalize(state.settings?.tokenNumberAnimation);
  if (mode === 'none') {
    clearTimeout(prev.timer);
    prev.settle?.();
    metricTextAnimations.set(el, { text, value, settle: null, timer: 0 });
    el.textContent = text;
    return;
  }

  clearTimeout(prev.timer);
  let settle;
  if (mode === 'count' && typeof format === 'function' && Number.isFinite(value) && Number.isFinite(prev.value)) {
    const activeVal = numberAnimationApi.currentCountValue?.(el);
    const fromVal = Number.isFinite(activeVal) ? activeVal : prev.value;
    settle = numberAnimationApi.beginCount(el, fromVal, value, format, { toText: text });
  } else {
    const snapshot = numberAnimationApi.capture?.(el) || null;
    const increasing = Number.isFinite(value) && Number.isFinite(prev.value) ? value >= prev.value : text >= prev.text;
    settle = numberAnimationApi.beginRoll(el, prev.text, text, increasing, null, snapshot, { period, whole });
  }

  const entry = { text, value, settle, timer: 0 };
  entry.timer = setTimeout(() => {
    if (metricTextAnimations.get(el) !== entry) return;
    entry.settle?.();
    entry.settle = null;
    entry.timer = 0;
  }, numberAnimationApi.duration + 40);
  metricTextAnimations.set(el, entry);
}

function updateHeroTokens(text, value, scopeKey) {
  if (!els.heroTokens) return;
  const previous = lastHeroRender;
  const canAnimate = numberAnimationApi
    && previous.text
    && previous.text !== text
    && Number.isFinite(previous.value)
    && Number.isFinite(value)
    && !prefersReducedMotion()
    && !document.hidden;
  lastHeroRender = { text, value, scopeKey };
  if (previous.text === text && previous.scopeKey === scopeKey && !prefersReducedMotion() && !document.hidden) return;

  if (!canAnimate) {
    settleHeroNumber?.();
    settleHeroNumber = null;
    els.heroTokens.textContent = text;
    return;
  }

  const mode = numberAnimationApi.normalize(state.settings?.tokenNumberAnimation);
  if (mode === 'none') {
    settleHeroNumber?.();
    settleHeroNumber = null;
    els.heroTokens.textContent = text;
    return;
  }

  clearTimeout(heroSettleTimer);
  let settle;
  if (mode === 'count') {
    const activeVal = numberAnimationApi.currentCountValue?.(els.heroTokens);
    const fromVal = Number.isFinite(activeVal) ? activeVal : previous.value;
    settle = numberAnimationApi.beginCount(els.heroTokens, fromVal, value, formatExactTokens, { toText: text });
  } else {
    const snapshot = numberAnimationApi.capture?.(els.heroTokens) || null;
    settle = numberAnimationApi.beginRoll(
      els.heroTokens,
      previous.text,
      text,
      value >= previous.value,
      null,
      snapshot,
      { period: previous.scopeKey !== scopeKey }
    );
  }
  settleHeroNumber = settle;
  heroSettleTimer = setTimeout(() => {
    if (settleHeroNumber !== settle) return;
    settleHeroNumber?.();
    settleHeroNumber = null;
  }, numberAnimationApi.duration + 40);
}

function formatHeroPercent(share) {
  const percent = Math.min(100, share * 100);
  if (percent < 100 && percent >= 99.95) return '>99.9%';
  if (percent < 100 && percent >= 99.5) return `${percent.toFixed(1)}%`;
  return `${Math.round(percent)}%`;
}

function renderHero(overview) {
  if (!overview) return;
  const { hero, tools } = overview;

  // The Live Velocity card carries the running count; the hero shows it only
  // while that card is hidden.
  const activeCount = state.settings?.dashboardShowVelocity !== false ? 0 : overview.runningSessions;
  if (els.heroActive) {
    if (activeCount > 0) {
      els.heroActive.classList.remove('hidden');
      els.heroActive.textContent = t('dashboard.fleet.activeAgents', { count: activeCount });
    } else {
      els.heroActive.classList.add('hidden');
      els.heroActive.textContent = '';
    }
  }

  const prevScopeKey = lastHeroRender.scopeKey;
  const scopeKey = `${state.selectedDeviceId}:${state.periodKey}`;
  const scopeChanged = Boolean(prevScopeKey && prevScopeKey !== scopeKey);
  const unavailable = overview.accountingExpired || hero.accountingStatus === 'unavailable';
  const coverage = hero.accountingStatus === 'partial' ? t('dashboard.accounting.partial') : '';
  if (els.heroCoverage) {
    els.heroCoverage.classList.toggle('hidden', !coverage);
    if (els.heroCoverage.textContent !== coverage) els.heroCoverage.textContent = coverage;
  }
  updateHeroTokens(unavailable ? '—' : formatExactTokens(hero.tokens), unavailable ? null : hero.tokens, scopeKey);

  if (els.heroApprox) {
    if (!unavailable && hero.tokens >= 1000) {
      els.heroApprox.classList.remove('hidden');
      els.heroApprox.textContent = `≈ ${formatCompact(hero.tokens)}`;
    } else {
      els.heroApprox.classList.add('hidden');
      els.heroApprox.textContent = '';
    }
  }

  if (els.heroCost) {
    animateMetricText(els.heroCost, unavailable ? '—' : formatCost(hero.cost, hero.unpricedTokens), {
      value: unavailable ? null : hero.cost,
      immediate: unavailable,
      period: scopeChanged,
      whole: hero.unpricedTokens > 0 && !(hero.cost > 0)
    });
  }
  const activeTime = hero.activeTimeMs == null ? '—' : formatDurationCompact(hero.activeTimeMs);
  const messages = hero.messages == null ? '—' : hero.messages.toLocaleString(state.locale);
  if (els.heroActiveTime && els.heroActiveTime.textContent !== activeTime) els.heroActiveTime.textContent = activeTime;
  if (els.heroMessages && els.heroMessages.textContent !== messages) els.heroMessages.textContent = messages;
  const sessionCount = formatSessionCount(overview.sessionSummary);
  if (els.heroSessions && els.heroSessions.textContent !== sessionCount) els.heroSessions.textContent = sessionCount;
  const hasCacheHit = hero.cacheHitRate != null;
  if (els.heroCache) {
    els.heroCache.textContent = hasCacheHit ? formatHeroPercent(hero.cacheHitRate) : '—';
  }
  els.heroCacheItem?.classList.toggle('hidden', !hasCacheHit);

  const segments = (hero.anatomy?.segments || []).map(({ key, tokens, labelKey }) => ({
    key,
    tokens,
    label: t(labelKey),
    exact: tokens.toLocaleString(state.locale)
  }));

  const byTokenType = state.settings?.dashboardRibbonMode === 'tokens';
  if (els.heroRibbon) {
    const ribbon = byTokenType
      ? segments.map(seg => ribbonSegmentHtml(seg.key, seg.tokens, { label: seg.label, value: seg.exact }))
      : (tools || []).filter(tool => tool.tokens > 0).slice(0, 8).map(tool =>
        ribbonSegmentHtml(tool.id, Math.max(1, Math.round(tool.share * 1000)), {
          label: tool.label, value: formatCompact(tool.tokens)
        }, displayColor(tool.color)));
    const changed = patchDashboardMarkup(els.heroRibbon, ribbon.join(''));
    if (changed) applySwatchColors(els.heroRibbon);
  }

  if (els.heroAnatomy) {
    els.heroAnatomy.tabIndex = segments.length > 0 ? 0 : -1;
    els.heroAnatomy.setAttribute('aria-label', t('dashboard.anatomy.title'));
    els.heroAnatomy.setAttribute('aria-description', segments.map(seg => `${seg.label}: ${seg.exact}`).join(' · '));
    patchDashboardMarkup(els.heroAnatomy, segments.map((seg) => {
      const kind = escapeHtml(seg.key);
      return `<span class="dash-anatomy-item" data-kind="${kind}" data-key="${kind}" data-exact="${escapeHtml(seg.exact)}">`
        + `<span class="dash-anatomy-dot dash-token-swatch kind-${kind}" aria-hidden="true"></span>`
        + `<span class="dash-anatomy-label">${escapeHtml(seg.label)}</span>`
        + `<strong>${escapeHtml(formatCompact(seg.tokens))}</strong>`
        + `</span>`;
    }).join(''));
  }
}

// Conversations as the session list counts them; an incomplete list is not a zero.
function formatSessionCount(summary) {
  if (!summary || summary.status === 'unavailable') return '—';
  return summary.conversations.toLocaleString(state.locale);
}

function renderVelocity(overview) {
  const vel = overview?.velocity;
  if (!els.velocity || !vel) return;
  const burn = vel.rateMode === 'burn';
  const live = vel.hasSample && !vel.idle;
  const primaryUnit = t(burn ? 'edgeDock.rate.burnUnit' : 'edgeDock.rate.speedUnit') || (burn ? 'TPM' : 'tok/s');
  const otherUnit = t(burn ? 'edgeDock.rate.speedUnit' : 'edgeDock.rate.burnUnit') || (burn ? 'tok/s' : 'TPM');

  // Session activity answers "is anything running"; the rate sample lags behind
  // it (no tokens while a model thinks or a tool runs), so it only drives the figure.
  const running = overview.runningSessions;
  if (els.velocityStatus) {
    els.velocityStatus.classList.toggle('is-live', running > 0 || live);
    els.velocityStatus.classList.toggle('is-idle', running === 0 && !live);
  }
  if (els.velocityStatusText) {
    els.velocityStatusText.textContent = running > 0
      ? t('dashboard.fleet.activeAgents', { count: running })
      : !vel.hasSample
        ? t('dashboard.velocity.noSample')
        : live ? t('dashboard.velocity.live') : t('dashboard.velocity.idle');
  }
  if (els.velocityOverview) {
    els.velocityOverview.classList.toggle('is-idle', !live);
  }
  if (els.velocityValue) {
    animateMetricText(els.velocityValue, vel.hasSample ? formatRate(vel.primaryValue) : '—', {
      value: vel.hasSample ? vel.primaryValue : null,
      format: vel.hasSample ? formatRate : null,
      whole: !vel.hasSample
    });
  }
  if (els.velocityUnit) els.velocityUnit.textContent = primaryUnit;
  if (els.velocitySecondary) {
    els.velocitySecondary.textContent = vel.hasSample && vel.secondaryValue != null
      ? `≈ ${formatRate(vel.secondaryValue)} ${otherUnit}`
      : '—';
  }

  if (els.velocitySpark) {
    let svg = els.velocitySpark.querySelector('svg.dash-vel-svg');
    if (!svg) {
      els.velocitySpark.innerHTML = `<svg class="dash-vel-svg" viewBox="-3 0 150 64" preserveAspectRatio="none" aria-hidden="true">`
        + `<defs><linearGradient id="dashVelGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" class="dash-velocity-stop-a"></stop><stop offset="100%" class="dash-velocity-stop-b"></stop></linearGradient></defs>`
        + `<path class="dash-velocity-baseline" d="M0 59H144"></path>`
        + `<path class="dash-velocity-area" fill="url(#dashVelGrad)" d=""></path>`
        + `<path class="dash-velocity-line" d=""></path>`
        + `<circle class="dash-velocity-endpoint-halo" cx="-99" cy="-99" r="5" opacity="0"></circle>`
        + `<circle class="dash-velocity-endpoint" cx="-99" cy="-99" r="2.3" opacity="0"></circle>`
        + `</svg>`;
      svg = els.velocitySpark.querySelector('svg.dash-vel-svg');
    }
    const pts = vel.points || [];
    const lastPt = pts.at(-1);
    const halo = svg.querySelector('.dash-velocity-endpoint-halo');
    const circle = svg.querySelector('.dash-velocity-endpoint');
    circle.setAttribute('opacity', lastPt ? '1' : '0');
    halo.setAttribute('opacity', lastPt && live ? '0.25' : '0');
    if (lastPt) {
      for (const marker of [circle, halo]) {
        marker.setAttribute('cx', '144');
        marker.setAttribute('cy', lastPt.y.toFixed(2));
      }
    }
    window.TokenMonitorLiveRateCard.updatePlot(svg, {
      mode: vel.rateMode, points: pts, scope: state.selectedDeviceId
    }, {
      now: Date.now(), live, animate: !prefersReducedMotion(), circle, halo,
      path: svg.querySelector('.dash-velocity-line'),
      area: svg.querySelector('.dash-velocity-area')
    });
  }

  if (els.velocityModels) {
    const models = vel.models || [];
    // Rows rebuild on every tick; keep the reader's place in a scrolled list.
    const scrollTop = els.velocityModels.scrollTop;
    els.velocityModels.innerHTML = models.map((m) => {
      const color = displayColor(m.color);
      const iconHtml = m.iconClass
        ? `<span class="row-icon ${escapeHtml(m.iconClass)}" aria-hidden="true"></span>`
        : `<span class="dash-bd-swatch" data-c="${color}"></span>`;
      // With rates from several devices, name where each model runs; a model
      // on several devices lists their shares on hover.
      const devices = m.deviceRates || [];
      const deviceLabel = devices.length === 1
        ? devices[0].name
        : devices.length > 1 ? t('edgeDock.rate.devices', { count: devices.length }) : '';
      const deviceHtml = deviceLabel
        ? `<span class="dash-velocity-model-device">${escapeHtml(deviceLabel)}</span>`
        : '';
      return `<div class="dash-velocity-model" data-model="${escapeHtml(m.id)}">`
        + iconHtml
        + `<span class="dash-velocity-model-label"><span class="dash-velocity-model-name">${escapeHtml(m.id)}</span>${deviceHtml}</span>`
        + `<span class="dash-velocity-model-val">${escapeHtml(`${formatRate(m.value)} ${primaryUnit}`)}</span>`
        + `</div>`;
    }).join('');
    applySwatchColors(els.velocityModels);
    els.velocityModels.scrollTop = scrollTop;
    syncScrollFades(els.velocityModels);
  }
}

function formatQuotaWindowLabel(win, providerId = '', visibleWindows = []) {
  const label = String(win?.label || '').trim();
  if (providerId === 'antigravity') {
    return label.replace(/\bweekly$/i, 'Weekly');
  }
  if (providerId === 'zai' && win?.kind === 'daily' && label) return label;
  if (win?.kind === 'billing') {
    if (providerId === 'cursor' && label === 'Included usage') return t('home.limit.monthly');
    if (label) return label;
  }
  const periodKey = {
    session: 'home.limit.session',
    daily: 'home.limit.daily',
    weekly: 'home.limit.weekly',
    billing: 'home.limit.billing',
    monthly: 'home.limit.monthly'
  }[win?.kind];
  if (!periodKey) return label;
  const period = t(periodKey);
  const generic = ['', 'session', '5-hour', '5h', 'daily', 'weekly', 'monthly', 'billing', period.toLowerCase()];
  const named = !generic.includes(label.toLowerCase());
  const sharesPeriod = visibleWindows.some((candidate) => candidate !== win && candidate?.kind === win.kind);
  return named && sharesPeriod ? `${label} ${period}` : period;
}

function quotaWindowFlags(win, highlightLow) {
  const warning = highlightLow ? window.TokenMonitorHomeOverview.limitWarning(win.remainingPercent) : null;
  return {
    isExhausted: warning === 'exhausted',
    isLow: warning === 'low',
    isUntouched: Boolean(win.untouched && !win.isCredits)
  };
}

function quotaMotionKey(acc, win) {
  return JSON.stringify([acc?.key ?? '', acc?.name ?? '', win?.windowKey || win?.label || '']);
}

function formatQuotaWindowReading(win, shownPct) {
  if (win?.planStatus === 'expired') return t('limits.mimo.planExpired');
  if (String(win?.detail || '').toLowerCase() === 'unlimited') return t('settings.thirdparty.unlimited');
  if (win?.value) return win.value;
  if (win?.isCredits) return win.creditsText || win.detail || '—';
  if (win?.remainingPercent == null) return win?.detail || '—';
  return `${shownPct}%`;
}

function renderQuotas(overview) {
  if (!els.quotas) return;
  const accounts = overview?.quotas || [];
  const prevScrollTop = els.quotas.scrollTop || 0;
  const motionSnapshot = homeLimitMotion ? homeLimitMotion.capture(els.quotas) : null;
  const showUsed = Boolean(state.settings?.showLimitUsed);
  const highlightLow = state.settings?.dashboardHighlightLowLimits !== false;
  if (els.quotasCount) {
    els.quotasCount.textContent = accounts.length
      ? t(showUsed ? 'settings.limits.barsUsed' : 'settings.limits.barsRemaining')
      : t('dashboard.quotas.empty');
  }

  if (accounts.length === 0) {
    lastQuotasStructureSig = '';
    els.quotas.innerHTML = ghostListHtml('quotas', 3);
    return;
  }

  const nextSig = JSON.stringify([
    state.locale,
    accounts.map((acc) => [
      acc.key,
      acc.name,
      acc.plan,
      acc.iconClass,
      displayColor(acc.color || charts.clientColors[acc.providerId] || '#6ab4f0'),
      Math.max(0, Number(acc.resetCount || 0)),
      (acc.windows || []).map((w) => [
        w.windowKey,
        formatQuotaWindowLabel(w, acc.providerId, acc.windows),
        Boolean(w.pacePercent != null),
        Boolean(w.isCredits),
        Boolean(w.showMeter !== false && w.remainingPercent != null),
        Boolean(!w.isCredits && !w.value && w.planStatus !== 'expired' && w.remainingPercent != null),
        String(w.planStatus || '')
      ])
    ])
  ]);

  if (nextSig === lastQuotasStructureSig) {
    const rowByKey = new Map();
    els.quotas.querySelectorAll('.home-limit-window[data-limit-motion-key]').forEach((row) => {
      rowByKey.set(row.dataset.limitMotionKey, row);
    });
    for (const acc of accounts) {
      for (const win of acc.windows || []) {
        const motionKey = quotaMotionKey(acc, win);
        const row = rowByKey.get(motionKey);
        if (!row) continue;
        const resetShort = formatResetShort(win.resetsAt);
        const hasMeter = win.showMeter !== false && win.remainingPercent != null;
        const isPercent = !win.isCredits && !win.value && win.planStatus !== 'expired' && win.remainingPercent != null;
        const shownPct = win.remainingPercent != null
          ? (win.showUsed ? Math.round(100 - win.remainingPercent) : Math.round(win.remainingPercent))
          : 0;
        const readingText = formatQuotaWindowReading(win, shownPct);
        const flags = quotaWindowFlags(win, highlightLow);

        row.classList.toggle('is-low', flags.isLow);
        row.classList.toggle('is-exhausted', flags.isExhausted);
        row.classList.toggle('is-untouched', flags.isUntouched);
        if (win.remainingPercent != null) row.setAttribute('data-limit-remaining-percent', String(win.remainingPercent));
        else row.removeAttribute('data-limit-remaining-percent');
        if (win.resetsAt) row.setAttribute('data-limit-reset-at', String(win.resetsAt));
        else row.removeAttribute('data-limit-reset-at');

        const resetEl = row.querySelector('.home-limit-reset');
        if (resetEl) resetEl.textContent = resetShort;

        const track = row.querySelector('.home-limit-track');
        if (track && hasMeter) {
          track.setAttribute('data-limit-fill', win.fillPercent.toFixed(1));
          if (win.pacePercent != null) track.setAttribute('data-limit-pace', win.pacePercent.toFixed(1));
          else {
            track.removeAttribute('data-limit-pace');
            track.style.removeProperty('--home-limit-pace');
          }
        }

        const valEl = row.querySelector('.home-list-value');
        if (valEl) {
          valEl.classList.toggle('home-limit-value-critical', flags.isExhausted);
          valEl.classList.toggle('home-limit-value-low', flags.isLow);
          if (isPercent) {
            valEl.setAttribute('data-limit-motion-value', String(shownPct));
            valEl.setAttribute('data-limit-motion-text', readingText);
          } else {
            valEl.removeAttribute('data-limit-motion-value');
            valEl.removeAttribute('data-limit-motion-text');
          }
          valEl.textContent = readingText;
        }
      }
    }
    applySwatchColors(els.quotas);
    if (homeLimitMotion) {
      homeLimitMotion.animate(els.quotas, motionSnapshot, { entry: state.motion === 'entry' });
    }
    return;
  }

  const isFirstMount = !lastQuotasStructureSig;
  lastQuotasStructureSig = nextSig;

  els.quotas.innerHTML = accounts.map((acc) => {
    const accColor = displayColor(acc.color || charts.clientColors[acc.providerId] || '#6ab4f0');
    const iconHtml = acc.iconClass
      ? `<span class="${escapeHtml(acc.iconClass)}" aria-hidden="true"></span>`
      : `<span class="home-list-mark dash-quota-mark" aria-hidden="true"></span>`;
    const resetsCount = Math.max(0, Number(acc.resetCount || 0));
    const accountDisplayName = escapeHtml(acc.name || acc.providerId);
    const titleHtml = resetsCount > 0
      ? `<span class="home-limit-account-title"><span class="home-list-name">${accountDisplayName}</span><span class="home-limit-resets" role="img" aria-label="${escapeHtml(t('home.limitResets', { count: resetsCount }))}"><span class="home-limit-resets-icon" aria-hidden="true"></span><span class="home-limit-resets-count">${resetsCount}</span></span></span>`
      : `<span class="home-list-name">${accountDisplayName}</span>`;
    const planHtml = acc.plan
      ? `<span class="home-limit-plan" aria-label="${escapeHtml(acc.plan)}">${escapeHtml(acc.plan)}</span>`
      : '';

    const windowsHtml = (acc.windows || []).map((win) => {
      const labelText = formatQuotaWindowLabel(win, acc.providerId, acc.windows);
      const resetShort = formatResetShort(win.resetsAt);
      const hasMeter = win.showMeter !== false && win.remainingPercent != null;
      const isPercent = !win.isCredits && !win.value && win.planStatus !== 'expired' && win.remainingPercent != null;
      const shownPct = win.remainingPercent != null
        ? (win.showUsed ? Math.round(100 - win.remainingPercent) : Math.round(win.remainingPercent))
        : 0;
      const readingText = formatQuotaWindowReading(win, shownPct);
      const flags = quotaWindowFlags(win, highlightLow);
      const rowClasses = [
        'home-limit-window',
        flags.isLow ? 'is-low' : '',
        flags.isExhausted ? 'is-exhausted' : '',
        flags.isUntouched ? 'is-untouched' : ''
      ].filter(Boolean).join(' ');
      const motionKey = quotaMotionKey(acc, win);
      const paceHtml = win.pacePercent != null
        ? `<span class="home-limit-pace" aria-hidden="true"></span>`
        : '';
      const trackAttrs = [
        'class="home-limit-track' + (win.pacePercent != null ? ' has-pace' : '') + '"',
        `data-limit-fill="${win.fillPercent.toFixed(1)}"`,
        win.pacePercent != null ? `data-limit-pace="${win.pacePercent.toFixed(1)}"` : '',
        `data-limit-color="${accColor}"`
      ].filter(Boolean).join(' ');
      const trackHtml = hasMeter
        ? `<div ${trackAttrs}><div class="home-limit-meter" aria-hidden="true"><span class="home-limit-ghost"></span><span class="home-limit-fill"></span></div><span class="home-limit-tip" aria-hidden="true"></span>${paceHtml}</div>`
        : '';
      const valClasses = [
        'home-list-value',
        (flags.isExhausted) ? 'home-limit-value-critical' : '',
        (flags.isLow) ? 'home-limit-value-low' : ''
      ].filter(Boolean).join(' ');
      const readingAttrs = [
        `class="${valClasses}"`,
        isPercent ? `data-limit-motion-value="${shownPct}" data-limit-motion-text="${escapeHtml(readingText)}"` : ''
      ].filter(Boolean).join(' ');

      return `<div class="${rowClasses}" data-limit-motion-key="${escapeHtml(motionKey)}"${win.remainingPercent != null ? ` data-limit-remaining-percent="${win.remainingPercent}"` : ''}${win.resetsAt ? ` data-limit-reset-at="${escapeHtml(win.resetsAt)}"` : ''}>`
        + `<span class="home-limit-window-label">${escapeHtml(labelText)}</span>`
        + `<span class="home-limit-reset">${escapeHtml(resetShort)}</span>`
        + trackHtml
        + `<span ${readingAttrs}>${escapeHtml(readingText)}</span>`
        + `</div>`;
    }).join('');

    return `<div class="home-limit-account" data-vendor-color="${escapeHtml(accColor)}">`
      + `<div class="home-limit-account-head">${iconHtml}${titleHtml}${planHtml}</div>`
      + `<div class="home-limit-windows">${windowsHtml}</div>`
      + `</div>`;
  }).join('');

  applySwatchColors(els.quotas);
  if (prevScrollTop > 0) els.quotas.scrollTop = prevScrollTop;
  if (homeLimitMotion) {
    homeLimitMotion.animate(els.quotas, motionSnapshot, { entry: state.motion === 'entry' || isFirstMount });
  }
}

function sessionGroupBadgeLabel(s) {
  if (!s) return '';
  if (s.subagentCount > 0) return t('sessions.subagentCount', { count: s.subagentCount });
  if (s.groupKind === 'background-review' && s.groupCount > 0) {
    return t('sessions.backgroundReviewCount', { count: s.groupCount });
  }
  if (s.groupKind === 'grok-bot' && s.groupCount > 0) {
    return t('sessions.grokBotCount', { count: s.groupCount });
  }
  return '';
}

function isAutomatedSessionGroup(s) {
  return (s?.groupKind === 'background-review' || s?.groupKind === 'grok-bot') && s.groupCount > 0;
}

function sessionEffortHtml(effort) {
  const label = escapeHtml(t('session.reasoningEffortLabel', { effort }));
  return `<span class="dash-session-effort" aria-label="${label}">${escapeHtml(effort)}</span>`;
}

function topologyEndpointSubHtml(ep, isSessionMode) {
  if (!isSessionMode) {
    const text = ep.latestModel && ep.latestModel !== ep.title ? ep.latestModel : (ep.clientLabel || '');
    return `<span class="topo-node-sub-text">${escapeHtml(text)}</span>`;
  }
  const automated = isAutomatedSessionGroup(ep);
  // An automated group's run count takes the right-hand slot instead, and drawn
  // subagents already show what the count would say.
  const countLabel = automated || ep.branches > 0 ? '' : sessionGroupBadgeLabel(ep);
  const rawModel = ep.mainModelLabel ?? (ep.modelLabel || ep.latestModel);
  const modelOrClient = automated
    ? (rawModel && rawModel !== ep.title ? rawModel : '')
    : (rawModel && rawModel !== ep.title ? rawModel : (ep.clientLabel || ''));
  const effort = sessionRowsApi.sessionReasoningEffortForRow(ep);
  if (!effort) {
    return `<span class="topo-node-sub-text">${escapeHtml([modelOrClient, countLabel].filter(Boolean).join(' · '))}</span>`;
  }
  const model = modelOrClient ? `<span class="topo-node-sub-text">${escapeHtml(modelOrClient)}</span>` : '';
  const count = countLabel ? `<span class="topo-node-sub-text"> · ${escapeHtml(countLabel)}</span>` : '';
  return `<span class="topo-session-meta">${model}${model ? ' · ' : ''}${sessionEffortHtml(effort)}${count}</span>`;
}

const CLIENT_MARK_LIMIT = 3;

function sharePercent(share) {
  const percent = share * 100;
  return percent > 0 && percent < 1 ? '<1%' : `${Math.round(percent)}%`;
}

// Brand marks replace the "claude · codex" text, which truncated in narrow cards.
// With `shares`, each mark also gets its bar colour (unlifted, exactly as the bar
// draws it) and token share (Work Panel).
function clientMarksHtml(marks, { shares = false } = {}) {
  if (!marks?.length) return '';
  const withShares = shares && marks.every(mark => mark.share !== null && mark.share !== undefined);
  const names = marks.map(mark => (withShares ? `${mark.label} ${sharePercent(mark.share)}` : mark.label)).join(', ');
  const items = marks.slice(0, CLIENT_MARK_LIMIT).map((mark) => {
    const icon = mark.iconClass
      ? `<span class="dash-client-mark row-icon ${escapeHtml(mark.iconClass)}"></span>`
      : `<span class="dash-client-mark dash-client-mark--initial">${escapeHtml(mark.label.slice(0, 1).toUpperCase())}</span>`;
    if (!withShares) return icon;
    return `<span class="dash-client-share"><span class="dash-client-share-swatch" data-c="${escapeHtml(mark.color)}"></span>${icon}<span class="dash-client-share-value">${sharePercent(mark.share)}</span></span>`;
  }).join('');
  const more = marks.length > CLIENT_MARK_LIMIT ? `<span class="dash-client-mark-more">+${marks.length - CLIENT_MARK_LIMIT}</span>` : '';
  return `<span class="dash-client-marks${withShares ? ' has-shares' : ''}" role="img" aria-label="${escapeHtml(names)}">${items}${more}</span>`;
}

function setClientMarks(container, marks, options) {
  const html = clientMarksHtml(marks, options);
  if (container.dataset.marks !== html) {
    container.dataset.marks = html;
    container.innerHTML = html;
    applySwatchColors(container);
  }
}

function sessionStateIconHtml(activityState) {
  if (!sessionLiveApi?.sessionStateMarkup) return '';
  return `<span class="home-session-state" data-state="${escapeHtml(activityState)}">`
    + sessionLiveApi.sessionStateMarkup({
      spin: 'home-session-spin',
      arc: 'home-session-spin-arc',
      check: 'home-session-check',
      idle: 'home-session-idle',
      waiting: 'home-session-waiting'
    })
    + `</span>`;
}

// A rebuilt panel inserts fresh state marks, which would show their new state
// with no transition. Like the context bars after a reorder, the marks that
// changed start from their previous state, so the ring still closes, folds or
// unfolds when the change also moved the row.
function replaySessionStateChanges(container, previousStates) {
  const changed = [];
  container.querySelectorAll('.dash-session-row[data-session-key] .home-session-state').forEach((node) => {
    const before = previousStates.get(node.closest('.dash-session-row').dataset.sessionKey);
    if (!before || before === node.dataset.state) return;
    changed.push([node, node.dataset.state]);
    node.dataset.state = before;
  });
  if (!changed.length) return;
  void container.offsetWidth; // commit the previous state so the change below transitions
  for (const [node, activityState] of changed) node.dataset.state = activityState;
}

function sessionRowParts(s, overview) {
  const showDevice = overview?.fleet?.isFleetMode && state.selectedDeviceId === 'all';
  const metaParts = [];
  // A conversation with subagents on other devices still began on one: its main row comes first.
  const from = (s.subagentGroup && s.groupRows?.[0]) || s;
  if (showDevice && (from.deviceName || from.sourceDevice?.name)) {
    const devIcon = from.deviceKind
      ? `<span class="dash-session-dev-icon device-kind-icon device-kind-${escapeHtml(from.deviceKind)}" aria-hidden="true"></span>`
      : '';
    metaParts.push(`${devIcon}<span>${escapeHtml(from.deviceName || from.sourceDevice?.name)}</span>`);
  }
  if (s.projectLabel) metaParts.push(`<span>${escapeHtml(s.projectLabel)}</span>`);
  const modelText = s.modelLabel || s.latestModel;
  if (modelText) metaParts.push(`<span>${escapeHtml(modelText)}</span>`);
  const effort = sessionRowsApi.sessionReasoningEffortForRow({ client: s.client, reasoningEffort: s.reasoningEffort });
  if (effort) metaParts.push(sessionEffortHtml(effort));

  const subExtras = [];
  const groupBadge = sessionGroupBadgeLabel(s);
  if (groupBadge) {
    subExtras.push(`<span class="dash-session-badge">${escapeHtml(groupBadge)}</span>`);
  }
  if (s.context) {
    const toneAttr = s.context.tone ? ` data-tone="${escapeHtml(s.context.tone)}"` : '';
    const scale = Math.max(0, Math.min(1, Number(s.context.displayPercent || 0) / 100)).toFixed(3);
    subExtras.push(
      `<span class="home-session-context"${toneAttr}>`
      + `<span class="home-session-context-meter"><span class="home-session-context-fill" data-w="${scale}"></span></span>`
      + `<span class="home-session-context-value">${s.context.displayPercent}%</span>`
      + `</span>`
    );
  } else if (s.promptCache) {
    subExtras.push(`<span class="dash-session-badge is-warm">${escapeHtml(t('session.cacheEstimate', { minutes: s.promptCache.minutes }))}</span>`);
  }

  return {
    joinedMeta: metaParts.join('<span class="dash-meta-dot" aria-hidden="true">·</span>'),
    subExtrasHtml: subExtras.join('')
  };
}

function renderSessionRowsHtml(list, overview) {
  return list.map((s) => {
    const iconHtml = s.iconClass
      ? `<span class="dash-session-brand row-icon ${escapeHtml(s.iconClass)}" aria-hidden="true"></span>`
      : `<span class="dash-bd-swatch" data-c="${displayColor(s.color)}"></span>`;
    const stateHtml = sessionStateIconHtml(s.activityState);
    const { joinedMeta, subExtrasHtml } = sessionRowParts(s, overview);
    return `<div class="dash-session-row state-${escapeHtml(s.activityState)}" data-session-key="${escapeHtml(s.key)}" tabindex="0" role="button">`
      + `<span class="dash-session-lead">${iconHtml}${stateHtml}</span>`
      + `<div class="dash-session-body">`
      + `<div class="dash-session-title"><span class="dash-session-title-text">${escapeHtml(s.title)}</span></div>`
      + `<div class="dash-session-sub"><span class="dash-session-meta-text">${joinedMeta}</span>${subExtrasHtml}</div>`
      + `</div>`
      + `<div class="dash-session-metrics">`
      + `<span class="dash-row-tokens">${escapeHtml(formatCompact(s.totalTokens))}</span>`
      + `<span class="dash-row-cost">${escapeHtml(formatCost(s.costUsd, s.unpricedTokens))}</span>`
      + `</div>`
      + `</div>`;
  }).join('');
}

function ghostBar(cls) {
  return `<span class="ghost-bar ${cls}"></span>`;
}

// Empty states draw static, non-interactive ghosts of the real rows (same
// classes, so they keep the live geometry); the card head's subtitle says
// why. They never shimmer: a shimmer would read as loading, not "nothing here".
function ghostRowHtml(kind) {
  if (kind === 'quotas') {
    return '<div class="home-limit-account is-ghost">'
      + `<div class="home-limit-account-head"><span class="home-list-mark dash-quota-mark"></span><span class="home-list-name">${ghostBar('is-name')}</span></div>`
      + '<div class="home-limit-windows"><div class="home-limit-window">'
      + `<span class="home-limit-window-label">${ghostBar('is-label')}</span><span class="home-limit-reset"></span>`
      + `<div class="home-limit-track"></div><span class="home-list-value">${ghostBar('is-num')}</span>`
      + '</div></div></div>';
  }
  if (kind === 'attribution') {
    return '<div class="dash-bd-row is-ghost">'
      + `<span class="dash-bd-name"><span class="dash-bd-swatch ghost-fill"></span>${ghostBar('is-name')}</span>`
      + '<div class="dash-bd-bar-bg"></div>'
      + `<span class="dash-bd-val">${ghostBar('is-num')}</span><span class="dash-bd-pct">${ghostBar('is-num-sm')}</span>`
      + '</div>';
  }
  return '<div class="dash-session-row is-ghost">'
    + '<span class="dash-session-lead"><span class="dash-session-brand ghost-fill"></span></span>'
    + `<div class="dash-session-body">${ghostBar('is-title')}${ghostBar('is-sub')}</div>`
    + `<div class="dash-session-metrics">${ghostBar('is-num')}${ghostBar('is-num-sm')}</div>`
    + '</div>';
}

function ghostListHtml(kind, count) {
  return `<div class="ghost-list dash-ghost-list dash-ghost-list--${kind}" aria-hidden="true">${ghostRowHtml(kind).repeat(count)}</div>`;
}

function showWorkEmpty(key, incomplete = false) {
  if (incomplete) {
    if (els.workSummary) els.workSummary.textContent = '';
    els.workPanel.innerHTML = `<div class="dash-quotas-empty">${escapeHtml(t('sessions.incomplete'))}</div>`;
    return;
  }
  if (els.workSummary) els.workSummary.textContent = t(key);
  els.workPanel.innerHTML = ghostListHtml('work', 4);
}

function ghostTopologyNodeHtml(withBar) {
  return '<div class="topo-node is-ghost" aria-hidden="true">'
    + `<div class="topo-node-top"><span class="topo-node-ident"><span class="dash-bd-swatch ghost-fill"></span>${ghostBar('is-name')}</span>${ghostBar('is-num-sm')}</div>`
    + `<div class="topo-node-sub">${ghostBar('is-sub')}</div>`
    + (withBar ? '<div class="topo-mini-bar"></div>' : '')
    + '</div>';
}

// Keep the first render bounded even for All Time. Grow the list as the
// user approaches the end, including when tabbing through session buttons.
const SESSION_BATCH_SIZE = 48;

function revealMoreSessions() {
  const panel = els.workPanel;
  const page = state.sessionPage;
  if (!page || page.limit >= page.total || panel.scrollHeight - panel.scrollTop > panel.clientHeight * 1.5) return;
  page.limit += SESSION_BATCH_SIZE;
  renderWorkPanel(state.overview);
}

function renderWorkPanel(overview) {
  if (!els.workPanel) return;
  const scope = JSON.stringify([state.workMode, state.periodKey, state.selectedDeviceId]);
  if (state.sessionPage && state.sessionPage.scope !== scope) {
    els.workPanel.scrollTop = 0;
    state.sessionPage = null;
  }
  const titleKey = state.workMode === 'devices'
    ? 'dashboard.work.devices'
    : (state.workMode === 'workspaces' ? 'dashboard.work.workspaces' : 'dashboard.work.sessions');
  if (els.workTitle) els.workTitle.textContent = t(titleKey);

  if (state.workMode === 'devices') {
    const fleet = overview?.fleet;
    const machines = fleet?.machines || [];
    const hasFleetShares = fleet?.aggregateAccounting?.hasShares === true;
    if (machines.length === 0) {
      lastWorkStructureSig = '';
      showWorkEmpty('dashboard.empty');
      return;
    }
    if (els.workSummary) els.workSummary.textContent = `${fleet.fleetTotals?.onlineCount || 0}/${machines.length}`;
    const nextSig = JSON.stringify(['devices', state.locale, state.selectedDeviceId, machines.map((m) => [m.deviceId, m.name, m.isLocal, m.deviceKind])]);
    if (nextSig === lastWorkStructureSig) {
      machines.forEach((m) => {
        const row = findByDataset(els.workPanel, '.dash-device-row[data-device-id]', (r) => r.dataset.deviceId === m.deviceId);
        if (!row) return;
        row.classList.toggle('is-selected', state.selectedDeviceId === m.deviceId);
        row.classList.toggle('is-stale', Boolean(m.stale));
        row.classList.toggle('is-running', m.activeSessionCount > 0);
        const subParts = [];
        if (m.activeSessionCount > 0) subParts.push(t('dashboard.fleet.activeAgents', { count: m.activeSessionCount }));
        if (m.liveTokPerSec > 0) subParts.push(`${Math.round(m.liveTokPerSec)} tok/s`);
        if (m.activeWorkspace) subParts.push(m.activeWorkspace);
        else if (m.platformLabel) subParts.push(m.platformLabel);
        const pct = hasFleetShares ? `${Math.round(m.share * 100)}%` : '—';
        const relW = !hasFleetShares ? '0' : Math.max(0.02, Math.min(1, m.share || 0)).toFixed(4);
        const metaEl = row.querySelector('.dash-session-meta-text');
        const fillEl = row.querySelector('.dash-project-bar-fill');
        const tokEl = row.querySelector('.dash-row-tokens');
        const costEl = row.querySelector('.dash-row-cost');
        if (metaEl) metaEl.textContent = subParts.join(' · ') || '—';
        if (fillEl) {
          fillEl.setAttribute('data-w', relW);
          fillEl.style.setProperty('--bar-scale', relW);
        }
        if (tokEl) tokEl.textContent = formatAccountingValue(m.accountingStatus, formatCompact(m.tokens));
        if (costEl) costEl.textContent = pct;
      });
      return;
    }

    const rowKey = (r) => r.dataset.deviceId || r.dataset.wsKey || r.dataset.sessionKey || '';
    const snapshot = captureListSnapshot(els.workPanel, '.dash-device-row, .dash-project-row, .dash-session-row', rowKey, '.dash-project-bar-fill');
    lastWorkStructureSig = nextSig;

    withPreservedFocus(els.workPanel, '.dash-device-row[data-device-id]', (r) => r.dataset.deviceId || '', () => {
      els.workPanel.innerHTML = machines.map((m) => {
        const selected = state.selectedDeviceId === m.deviceId;
        const cls = [
          'dash-device-row',
          selected ? 'is-selected' : '',
          m.stale ? 'is-stale' : '',
          m.activeSessionCount > 0 ? 'is-running' : ''
        ].filter(Boolean).join(' ');
        const subParts = [];
        if (m.activeSessionCount > 0) subParts.push(t('dashboard.fleet.activeAgents', { count: m.activeSessionCount }));
        if (m.liveTokPerSec > 0) subParts.push(`${Math.round(m.liveTokPerSec)} tok/s`);
        if (m.activeWorkspace) subParts.push(m.activeWorkspace);
        else if (m.platformLabel) subParts.push(m.platformLabel);
        const badge = m.isLocal ? `<span class="dash-session-badge">${escapeHtml(t('dashboard.devices.you'))}</span>` : '';
        const pct = hasFleetShares ? `${Math.round(m.share * 100)}%` : '—';
        const relW = !hasFleetShares ? '0' : Math.max(0.02, Math.min(1, m.share || 0)).toFixed(4);
        return `<div class="${cls}" data-device-id="${escapeHtml(m.deviceId)}" tabindex="0" role="button">`
          + `<span class="dash-session-lead"><span class="device-kind-icon device-kind-${escapeHtml(m.deviceKind)}" aria-hidden="true"></span><span class="dash-session-live-ring" aria-hidden="true"></span></span>`
          + `<div class="dash-session-body">`
          + `<div class="dash-session-title"><span class="dash-session-title-text">${escapeHtml(m.name)}</span>${badge}</div>`
          + `<div class="dash-session-sub"><span class="dash-session-meta-text">${escapeHtml(subParts.join(' · ') || '—')}</span></div>`
          + `<div class="dash-project-bar"><div class="dash-project-bar-fill" data-w="${relW}" data-c="var(--accent, #b7ead4)"></div></div>`
          + `</div>`
          + `<div class="dash-session-metrics">`
          + `<span class="dash-row-tokens">${escapeHtml(formatAccountingValue(m.accountingStatus, formatCompact(m.tokens)))}</span>`
          + `<span class="dash-row-cost">${escapeHtml(pct)}</span>`
          + `</div>`
          + `</div>`;
      }).join('');
      applySwatchColors(els.workPanel);
    });
    animateListSnapshot(els.workPanel, '.dash-device-row', (r) => r.dataset.deviceId, '.dash-project-bar-fill', snapshot);
    return;
  }

  if (state.workMode === 'workspaces') {
    const workspaces = overview?.workspaces || [];
    if (workspaces.length === 0) {
      lastWorkStructureSig = '';
      showWorkEmpty('dashboard.work.emptyWorkspaces', overview?.sessionsIncomplete);
      return;
    }
    const visibleWs = workspaces.slice(0, 12);
    if (els.workSummary) els.workSummary.textContent = String(visibleWs.length);
    // A device name only distinguishes rows when more than one device appears.
    const showDevices = new Set(visibleWs.flatMap((w) => w.devices || [])).size > 1;
    const deviceKinds = new Map((overview?.fleet?.machines || []).map((m) => [m.name, m.deviceKind]));
    // Devices sit beside the name (where the work ran); the second row is the tool mix.
    const devicesHtml = (ws) => {
      if (!showDevices) return '';
      const names = ws.devices || [];
      const shown = names.slice(0, 2).map((name) => `<span class="dash-project-device">`
        + `<span class="dash-session-dev-icon device-kind-icon device-kind-${escapeHtml(deviceKinds.get(name) || 'desktop')}" aria-hidden="true"></span>`
        + `<span class="dash-project-device-name">${escapeHtml(name)}</span></span>`).join('');
      return shown + (names.length > 2 ? `<span class="dash-project-device">+${names.length - 2}</span>` : '');
    };
    const nextSig = JSON.stringify(['workspaces', state.locale, showDevices, visibleWs.map((w) => [w.key, w.activeSessionCount > 0])]);
    if (nextSig === lastWorkStructureSig) {
      const rowMap = new Map();
      els.workPanel.querySelectorAll('.dash-project-row').forEach((r) => rowMap.set(r.dataset.wsKey, r));
      visibleWs.forEach((ws) => {
        const row = rowMap.get(ws.key);
        if (!row) return;
        const devsHtml = devicesHtml(ws);
        const devicesEl = row.querySelector('.dash-project-devices');
        const marksEl = row.querySelector('.dash-project-marks');
        const chipEl = row.querySelector('.dash-live-chip');
        const fillEl = row.querySelector('.dash-project-bar-fill');
        const tokEl = row.querySelector('.dash-row-tokens');
        const costEl = row.querySelector('.dash-row-cost');
        if (devicesEl && devicesEl.dataset.devices !== devsHtml) {
          devicesEl.dataset.devices = devsHtml;
          devicesEl.innerHTML = devsHtml;
        }
        if (marksEl) setClientMarks(marksEl, ws.clientMarks, { shares: true });
        if (chipEl && ws.activeSessionCount > 0) chipEl.textContent = t('dashboard.fleet.activeAgents', { count: ws.activeSessionCount });
        if (fillEl) {
          const w = ws.relWidth.toFixed(4);
          fillEl.setAttribute('data-w', w);
          fillEl.style.setProperty('--bar-scale', w);
          if (fillEl.getAttribute('data-bg') !== ws.barBackground) {
            fillEl.setAttribute('data-bg', ws.barBackground);
            fillEl.style.background = ws.barBackground;
          }
        }
        if (tokEl) tokEl.textContent = formatCompact(ws.tokens);
        if (costEl) costEl.textContent = formatCost(ws.cost, ws.unpricedTokens);
      });
      return;
    }

    const rowKey = (r) => r.dataset.deviceId || r.dataset.wsKey || r.dataset.sessionKey || '';
    const snapshot = captureListSnapshot(els.workPanel, '.dash-device-row, .dash-project-row, .dash-session-row', rowKey, '.dash-project-bar-fill');
    lastWorkStructureSig = nextSig;

    withPreservedFocus(els.workPanel, '.dash-project-row[data-ws-key]', (r) => r.dataset.wsKey || '', () => {
      els.workPanel.innerHTML = visibleWs.map((ws) => {
        const devsHtml = devicesHtml(ws);
        const marksHtml = clientMarksHtml(ws.clientMarks, { shares: true });
        const liveChip = ws.activeSessionCount > 0
          ? `<span class="dash-live-chip">${escapeHtml(t('dashboard.fleet.activeAgents', { count: ws.activeSessionCount }))}</span>`
          : '';
        // Left column: name, devices and status, then the tool mix. Right column: tokens, then cost.
        return `<div class="dash-project-row" data-ws-key="${escapeHtml(ws.key)}" tabindex="0" role="button">`
          + `<div class="dash-project-body">`
          + `<div class="dash-project-line">`
          + `<div class="dash-project-title"><span class="dash-session-title-text">${escapeHtml(ws.name)}</span>`
          + `<span class="dash-project-devices" data-devices="${escapeHtml(devsHtml)}">${devsHtml}</span>${liveChip}</div>`
          + `<span class="dash-row-tokens">${escapeHtml(formatCompact(ws.tokens))}</span>`
          + `</div>`
          + `<div class="dash-project-line">`
          + `<div class="dash-project-sub"><span class="dash-project-marks" data-marks="${escapeHtml(marksHtml)}">${marksHtml}</span></div>`
          + `<span class="dash-row-cost">${escapeHtml(formatCost(ws.cost, ws.unpricedTokens))}</span>`
          + `</div>`
          + `<div class="dash-project-bar"><div class="dash-project-bar-fill" data-w="${ws.relWidth.toFixed(4)}" data-bg="${escapeHtml(ws.barBackground)}"></div></div>`
          + `</div>`
          + `</div>`;
      }).join('');
      applySwatchColors(els.workPanel);
    });
    animateListSnapshot(els.workPanel, '.dash-project-row', (r) => r.dataset.wsKey, '.dash-project-bar-fill', snapshot);
    return;
  }

  const allSessions = overview?.sessions || [];
  const runningSessions = allSessions.filter((s) => s.activityState === 'running' || s.activityState === 'waiting');

  const list = state.workMode === 'running' ? runningSessions : allSessions;
  const incompleteFooter = state.workMode === 'sessions' && overview?.sessionsIncomplete
    ? `<div class="dash-quotas-empty">${escapeHtml(t('sessions.incomplete'))}</div>`
    : '';
  if (list.length === 0) {
    state.sessionPage = null;
    lastWorkStructureSig = '';
    const emptyKey = state.workMode === 'running' ? 'dashboard.work.emptyRunning' : 'dashboard.work.emptySessions';
    showWorkEmpty(emptyKey, overview?.sessionsIncomplete);
    return;
  }

  if (els.workSummary) {
    els.workSummary.textContent = runningSessions.length
      ? t('dashboard.fleet.activeAgents', { count: runningSessions.length })
      : String(allSessions.length);
  }
  state.sessionPage ??= { scope, limit: SESSION_BATCH_SIZE };
  state.sessionPage.total = list.length;
  // A refresh can add rows past the loaded batch while the list is already
  // scrolled to its end, where no further scroll event would reveal them.
  if (state.sessionPage.limit < list.length) Promise.resolve().then(revealMoreSessions);
  const visibleSessions = list.slice(0, state.sessionPage.limit);
  const nextSig = JSON.stringify([state.workMode, state.locale, Boolean(overview?.sessionsIncomplete), visibleSessions.map((s) => s.key)]);
  if (nextSig === lastWorkStructureSig) {
    const rowMap = new Map();
    els.workPanel.querySelectorAll('.dash-session-row').forEach((r) => rowMap.set(r.dataset.sessionKey, r));
    visibleSessions.forEach((s) => {
      const row = rowMap.get(s.key);
      if (!row) return;
      const lead = row.querySelector('.dash-session-lead');
      const stateNode = lead?.querySelector('.home-session-state');
      // Every state shares one markup, so only the attribute changes: keeping the
      // node lets the ring close, fold or unfold instead of popping to the new state.
      if (stateNode && stateNode.dataset.state !== s.activityState) {
        row.classList.replace(`state-${stateNode.dataset.state}`, `state-${s.activityState}`);
        stateNode.dataset.state = s.activityState;
      }
      const titleEl = row.querySelector('.dash-session-title-text');
      if (titleEl) titleEl.textContent = s.title;
      const subEl = row.querySelector('.dash-session-sub');
      const prevContextFill = subEl?.querySelector('.home-session-context-fill');
      const groupBadge = sessionGroupBadgeLabel(s);
      const badgeEl = subEl?.querySelector?.('.dash-session-badge:not(.is-warm)') || null;
      const { joinedMeta, subExtrasHtml } = sessionRowParts(s, overview);
      if (subEl && s.context && prevContextFill && Boolean(groupBadge) === Boolean(badgeEl)) {
        const metaSpan = subEl.querySelector('.dash-session-meta-text');
        if (metaSpan) metaSpan.innerHTML = joinedMeta;
        if (badgeEl) badgeEl.textContent = groupBadge;
        const scale = Math.max(0, Math.min(1, Number(s.context.displayPercent || 0) / 100)).toFixed(3);
        const ctxWrap = subEl.querySelector('.home-session-context');
        if (ctxWrap) {
          if (s.context.tone) ctxWrap.setAttribute('data-tone', s.context.tone);
          else ctxWrap.removeAttribute('data-tone');
        }
        prevContextFill.setAttribute('data-w', scale);
        prevContextFill.style.setProperty('--bar-scale', scale);
        const ctxVal = subEl.querySelector('.home-session-context-value');
        if (ctxVal) ctxVal.textContent = `${s.context.displayPercent}%`;
      } else if (subEl) {
        subEl.innerHTML = `<span class="dash-session-meta-text">${joinedMeta}</span>${subExtrasHtml}`;
        applySwatchColors(subEl);
      }
      const tokEl = row.querySelector('.dash-row-tokens');
      const costEl = row.querySelector('.dash-row-cost');
      if (tokEl) tokEl.textContent = formatCompact(s.totalTokens);
      if (costEl) costEl.textContent = formatCost(s.costUsd, s.unpricedTokens);
    });
    return;
  }

  const rowKey = (r) => r.dataset.deviceId || r.dataset.wsKey || r.dataset.sessionKey || '';
  const snapshot = captureListSnapshot(els.workPanel, '.dash-device-row, .dash-project-row, .dash-session-row', rowKey, '.home-session-context-fill');
  const previousStates = new Map();
  els.workPanel.querySelectorAll('.dash-session-row[data-session-key] .home-session-state').forEach((node) => {
    previousStates.set(node.closest('.dash-session-row').dataset.sessionKey, node.dataset.state);
  });
  lastWorkStructureSig = nextSig;

  withPreservedFocus(els.workPanel, '.dash-session-row[data-session-key]', (r) => r.dataset.sessionKey || '', () => {
    els.workPanel.innerHTML = renderSessionRowsHtml(visibleSessions, overview) + incompleteFooter;
    applySwatchColors(els.workPanel);
    // Before focus is restored: focusing a row commits its new state first.
    replaySessionStateChanges(els.workPanel, previousStates);
  });
  animateListSnapshot(els.workPanel, '.dash-session-row', (r) => r.dataset.sessionKey, '.home-session-context-fill', snapshot);
}

function topologyLineage(graph, kind, id) {
  const relatedNodes = new Set([`${kind}:${id}`]);
  const relatedEdges = new Set();
  if (!graph) return { relatedNodes, relatedEdges };

  if (kind === 'subagent') {
    const branch = (graph.endToSub || []).find((edge) => edge.to === id);
    if (!branch) return { relatedNodes, relatedEdges };
    // Siblings stay dimmed: only this branch belongs to the route.
    return topologyLineage({ ...graph, endToSub: [branch] }, 'endpoint', branch.from);
  }
  if (kind === 'device') {
    for (const edge of graph.devToHub || []) {
      if (edge.from !== id) continue;
      relatedEdges.add(edge.id);
      relatedNodes.add(`hub:${edge.to}`);
    }
    for (const edge of graph.hubToEnd || []) {
      const matchesDev = graph.mode === 'sessions'
        ? edge.deviceIds?.includes(id)
        : relatedNodes.has(`hub:${edge.from}`);
      if (matchesDev && relatedNodes.has(`hub:${edge.from}`)) {
        relatedEdges.add(edge.id);
        relatedNodes.add(`endpoint:${edge.to}`);
      }
    }
  } else if (kind === 'hub') {
    for (const edge of graph.devToHub || []) {
      if (edge.to !== id) continue;
      relatedEdges.add(edge.id);
      relatedNodes.add(`device:${edge.from}`);
    }
    for (const edge of graph.hubToEnd || []) {
      if (edge.from !== id) continue;
      relatedEdges.add(edge.id);
      relatedNodes.add(`endpoint:${edge.to}`);
    }
  } else if (kind === 'endpoint') {
    const matchedHubs = new Map();
    for (const edge of graph.hubToEnd || []) {
      if (edge.to !== id) continue;
      relatedEdges.add(edge.id);
      relatedNodes.add(`hub:${edge.from}`);
      matchedHubs.set(edge.from, edge.deviceIds);
    }
    for (const edge of graph.devToHub || []) {
      if (!matchedHubs.has(edge.to)) continue;
      if (graph.mode !== 'sessions' || matchedHubs.get(edge.to)?.includes(edge.from)) {
        relatedEdges.add(edge.id);
        relatedNodes.add(`device:${edge.from}`);
      }
    }
  }
  // Every route that reaches a session runs on into the subagents it spawned.
  for (const edge of graph.endToSub || []) {
    if (!relatedNodes.has(`endpoint:${edge.from}`)) continue;
    relatedEdges.add(edge.id);
    relatedNodes.add(`subagent:${edge.to}`);
  }
  return { relatedNodes, relatedEdges };
}

function applyTopologyFocus(kind, id) {
  const canvas = els.topology?.querySelector('.dash-topo-canvas');
  const graph = state.flowView;
  if (!canvas || !graph) return;
  const { relatedNodes, relatedEdges } = topologyLineage(graph, kind, id);
  canvas.setAttribute('data-focus', 'true');
  canvas.querySelectorAll('.topo-node').forEach((node) => {
    const key = `${node.dataset.topoKind}:${node.dataset.topoId}`;
    if (relatedNodes.has(key)) node.setAttribute('data-related', 'true');
    else node.removeAttribute('data-related');
  });
  canvas.querySelectorAll('.topo-edge').forEach((edge) => {
    if (relatedEdges.has(edge.dataset.edgeId)) edge.setAttribute('data-related', 'true');
    else edge.removeAttribute('data-related');
  });
}

function clearTopologyFocus() {
  const canvas = els.topology?.querySelector('.dash-topo-canvas');
  if (!canvas) return;
  canvas.removeAttribute('data-focus');
  canvas.querySelectorAll('[data-related]').forEach((el) => el.removeAttribute('data-related'));
}

// Workspace totals can include rollups without session ownership. Only show
// device shares when the known amounts account for the whole workspace.
function workspaceDeviceRows(workspace, machines) {
  if (!(workspace?.tokens > 0) || !workspace.deviceTokens) return [];
  const rows = (machines || []).map(machine => ({
    label: machine.name, deviceKind: machine.deviceKind,
    tokens: Object.hasOwn(workspace.deviceTokens, machine.deviceId) ? workspace.deviceTokens[machine.deviceId] : 0
  })).filter(row => row.tokens > 0);
  if (rows.reduce((sum, row) => sum + row.tokens, 0) !== workspace.tokens) return [];
  return rows.sort((a, b) => b.tokens - a.tokens);
}

function workspaceToolRows(workspace) {
  if (workspace.accordionRows) {
    return workspace.accordionRows.map(row => ({ label: row.name, tokens: row.value, color: row.color }));
  }
  // A session-derived hub may exist before the workspace rollup arrives.
  return modelApi.buildToolRows({ clients: workspace.clientTokens }, [], workspace.tokens);
}

function usageRowIcon(row) {
  return row.deviceKind
    ? `<span class="device-kind-icon device-kind-${escapeHtml(row.deviceKind)}" aria-hidden="true"></span>`
    : `<i class="dash-bd-swatch" data-c="${escapeHtml(displayColor(row.color))}"></i>`;
}

function flowSessionDetails(node) {
  const model = sessionRowsApi.sessionModelMetadataLabel(node);
  const group = sessionGroupBadgeLabel(node);
  const labels = [model, group].filter(Boolean).map(label => `<span>${escapeHtml(label)}</span>`).join('');
  const info = labels ? `<div class="tt-flow-session">${labels}</div>` : '';
  if (!node.context) return info;
  const { displayPercent, tone } = node.context;
  const scale = Math.max(0, Math.min(1, displayPercent / 100));
  return info + `<div class="tt-flow-context home-session-context" data-tone="${escapeHtml(tone || '')}">`
    + `<span>${escapeHtml(t('dashboard.sessions.context'))}</span>`
    + `<span class="home-session-context-meter"><span class="home-session-context-fill" data-w="${scale}"></span></span>`
    + `<span class="home-session-context-value">${escapeHtml(displayPercent)}%</span></div>`;
}

function showTopologyTooltip(kind, id, anchorEl) {
  if (state.settings?.dashboardShowFlowTooltips === false) return;
  const graph = state.flowView;
  if (!graph || !anchorEl) return;
  const nodes = kind === 'device' ? graph.devices : kind === 'hub' ? graph.hubs
    : kind === 'subagent' ? graph.subagents : graph.endpoints;
  const node = nodes?.find(item => item.id === id);
  if (!node) return;
  const endpoint = kind === 'endpoint' || kind === 'subagent';
  const tokens = endpoint ? node.totalTokens : node.tokens;
  const cost = endpoint ? node.costUsd : node.cost;
  const name = node.isGeneral ? t('dashboard.topology.generalWorkspace') : endpoint ? node.title : node.name;
  const available = node.accountingStatus !== 'unavailable';
  const meta = [];
  let rows = [];
  if (kind === 'device') {
    if (available) rows = node.topClients || [];
    if (node.activeWorkspace) meta.push(node.activeWorkspace);
    if (node.liveTokPerSec > 0) meta.push(`${Math.round(node.liveTokPerSec)} tok/s`);
  } else if (kind === 'hub' && graph.mode === 'sessions') {
    const devices = workspaceDeviceRows(node.raw, state.overview.fleet?.machines);
    rows = devices.length > 1 ? devices : workspaceToolRows(node.raw || node);
    if (devices.length === 1) meta.push(devices[0].label);
    if (node.activeSessionCount > 0) meta.push(t('dashboard.fleet.activeAgents', { count: node.activeSessionCount }));
  } else if (kind === 'subagent') {
    meta.push(t('sessions.subagent'));
    if (node.remoteDevice) meta.push(node.remoteDevice.name);
    if (node.clientLabel) meta.push(node.clientLabel);
    if (node.projectLabel) meta.push(node.projectLabel);
  } else if (endpoint && graph.mode === 'sessions') {
    const device = node.deviceId && graph.devices.find(d => d.id === node.deviceId);
    if (device && node.raw?.sourceDevice?.ambiguous !== true) meta.push(device.name);
    if (node.projectLabel) meta.push(node.projectLabel);
  } else if (node.raw) {
    rows = relatedBreakdown(state.overview, endpoint ? 'model' : 'client', node.raw);
  }

  const line = parts => parts.length ? `<div class="tt-flow-meta">${escapeHtml(parts.join(' · '))}</div>` : '';
  const amounts = available
    ? `<strong>${escapeHtml(formatCompact(tokens))} <small>${escapeHtml(t('dashboard.heatmap.tokens'))}</small></strong>`
      + `<span>${escapeHtml(formatCost(cost, node.unpricedTokens))}</span>` : '—';
  if (node.accountingStatus === 'partial') meta.push(t('dashboard.accounting.partial'));
  const sources = tokens > 0 ? rows.slice(0, 3).map(row =>
    `<div class="tt-flow-source">${usageRowIcon(row)}<span class="tt-name">${escapeHtml(row.label || row.id)}</span>`
    + `<span>${escapeHtml(formatCompact(row.tokens))}</span><span>${shareText(row.tokens / tokens)}</span></div>`
  ).join('') : '';
  const details = endpoint && graph.mode === 'sessions' ? flowSessionDetails(node) : sources;
  activeHover = { kind: 'topo', nodeKind: kind, nodeId: id };
  els.tooltip.innerHTML = `<div class="tt-flow"><div class="tt-head">${escapeHtml(name)}</div>${line(meta)}`
    + `<div class="tt-flow-amounts">${amounts}</div>`
    + (details ? `<div class="tt-flow-detail">${details}</div>` : '') + '</div>';
  if (details) applySwatchColors(els.tooltip);
  positionTooltip(anchorEl);
}

function syncScrollFades(scroller) {
  const overflow = scroller.scrollHeight > scroller.clientHeight + 2;
  scroller.classList.toggle('has-top-fade', overflow && scroller.scrollTop > 3);
  scroller.classList.toggle('has-bottom-fade', overflow && scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 3);
}

function syncTopologyAnimationClock(canvas) {
  // Join the document's clock even when a card or link appears mid-cycle.
  for (const animation of canvas.getAnimations?.({ subtree: true }) || []) {
    if (animation.animationName?.startsWith('topo') && animation.startTime !== 0) {
      animation.startTime = 0;
    }
  }
}

function layoutTopologyLinks(graph) {
  if (!els.topology || !graph) return;
  const canvas = els.topology.querySelector('.dash-topo-canvas');
  const svg = els.topology.querySelector('.dash-topo-links');
  if (!canvas || !svg) return;
  const rect = canvas.getBoundingClientRect?.();
  if (!rect || rect.width <= 0 || rect.height <= 0) return;

  const viewBox = `0 0 ${Math.round(rect.width)} ${Math.round(rect.height)}`;
  if (svg.getAttribute('viewBox') !== viewBox) svg.setAttribute('viewBox', viewBox);

  layoutTopologyBranches(canvas);
  const ports = new Map();
  canvas.querySelectorAll('[data-port]').forEach((el) => {
    const pr = el.getBoundingClientRect();
    if (pr.width <= 0 && pr.height <= 0) return;
    const x = pr.left + pr.width / 2 - rect.left;
    const y = pr.top + pr.height / 2 - rect.top;
    ports.set(el.getAttribute('data-port'), { x, y });
  });

  const edgeSpecs = [
    ...(graph.devToHub || []).map((e) => ({ edge: e, hop: 1, fromKey: `dev:${e.from}`, toKey: `hub-in:${e.to}` })),
    ...(graph.hubToEnd || []).map((e) => ({ edge: e, hop: 2, fromKey: `hub-out:${e.from}`, toKey: `end:${e.to}` })),
    ...(graph.endToSub || []).map((e) => ({ edge: e, hop: 3, fromKey: `end-out:${e.from}`, toKey: `sub:${e.to}` }))
  ].map((spec) => {
    const p1 = ports.get(spec.fromKey);
    const p2 = ports.get(spec.toKey);
    if (!p1 || !p2) return null;
    const dx = Math.max(24, (p2.x - p1.x) * 0.48);
    const d = `M${p1.x.toFixed(1)},${p1.y.toFixed(1)} C${(p1.x + dx).toFixed(1)},${p1.y.toFixed(1)} ${(p2.x - dx).toFixed(1)},${p2.y.toFixed(1)} ${p2.x.toFixed(1)},${p2.y.toFixed(1)}`;
    const color = displayColor(spec.edge.color || '#6ab4f0');
    const swNum = 1.15 + Math.max(0, Math.min(1, Number(spec.edge.share || 0))) * 0.85;
    const sw = swNum.toFixed(2);
    return { ...spec, p1, p2, d, color, swNum, sw };
  }).filter(Boolean);

  const reduced = prefersReducedMotion();
  const stagger = graph.flowMode === 'stagger' || (!graph.flowMode && state.flowMode === 'stagger');
  const railDefs = [];
  const edgesHtml = edgeSpecs.map(({ edge, hop, p1, p2, d, color, sw }) => {
    const active = Boolean(edge.active);
    const classes = ['topo-edge'];
    let stroke = escapeHtml(color);
    if (active) {
      classes.push('is-active');
      // Device ports are neutral, so the first hop warms into the tool colour. A
      // multi-tool link traces its pulse's bands, tail to head, so it lands on the
      // first tool colour like the workspace border gradient starts.
      if (hop === 1) {
        const id = `dashTopoRail${railDefs.length}`;
        const tools = (edge.toolColors || []).length > 1 ? edge.toolColors.map((c) => escapeHtml(displayColor(c))).reverse() : [stroke, stroke];
        const toolStops = tools.map((c, i) => `<stop offset="${(0.28 + 0.72 * (i / (tools.length - 1))).toFixed(3)}" stop-color="${c}"></stop>`).join('');
        railDefs.push(`<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${p1.x.toFixed(1)}" y1="${p1.y.toFixed(1)}" x2="${p2.x.toFixed(1)}" y2="${p2.y.toFixed(1)}">`
          + `<stop offset="0" class="topo-rail-neutral"></stop>${toolStops}</linearGradient>`);
        stroke = `url(#${id})`;
      }
    }
    return `<g class="${classes.join(' ')}" data-edge-id="${escapeHtml(edge.id)}" data-key="${escapeHtml(edge.id)}">`
      + `<path class="topo-edge-base" stroke="${stroke}" stroke-width="${sw}" d="${d}"></path>`
      + `</g>`;
  }).join('');

  const linksChanged = patchDashboardMarkup(svg, `<defs>${railDefs.join('')}</defs>${edgesHtml}`);

  const motionResumed = !reduced && topologyBeamsWereReduced;
  if (!reduced && (linksChanged || motionResumed)) syncTopologyAnimationClock(canvas);
  layoutTopologyBeams(canvas, rect, edgeSpecs, svg, stagger, reduced);
  topologyBeamsWereReduced = reduced;

  if (activeHover?.kind === 'topo') {
    applyTopologyFocus(activeHover.nodeKind, activeHover.nodeId);
  }
}

// Offsets ignore transforms, so cards sliding to a new rank do not disturb this.
function layoutTopologyBranches(root) {
  const branches = Array.from(root.querySelectorAll('.topo-branch'));
  if (!branches.length) return;
  const list = branches[0].parentElement;
  const sessions = new Map(Array.from(root.querySelectorAll('.topo-node--endpoint'), (node) => [node.dataset.topoId, node]));
  const shifts = modelApi.alignTopologyBranches(branches.map((branch) => {
    const session = sessions.get(branch.dataset.branchOf);
    return session.offsetTop + session.offsetHeight / 2 - (branch.offsetTop + branch.offsetHeight / 2);
  }), list.parentElement.clientHeight - list.offsetTop - list.offsetHeight);
  branches.forEach((branch, i) => { branch.style.translate = `0 ${shifts[i].toFixed(1)}px`; });
  list.previousElementSibling.style.translate = branches[0].style.translate;
}

function destroyTopologyBeams() {
  topologyBeams?.destroy();
  topologyBeams = null;
  topologyBeamsWereReduced = false;
  topologyBeamEdgeEls.clear();
}

function topologyDurationMs(canvas) {
  const m = /^\s*([\d.]+)(ms|s)\s*$/.exec(getComputedStyle(canvas).getPropertyValue('--topo-dur'));
  return m ? Number(m[1]) * (m[2] === 's' ? 1000 : 1) : 2900;
}

// Beams follow the card sweeps: hop 1 lands on the hub at 38%, hop 2 on the endpoint at 84%,
// and hop 3 leaves as the next cycle opens, landing on the subagent at 30%.
const TOPOLOGY_HOP_DELAY = { 1: 0.16, 2: 0.62, 3: 1.08 };

function layoutTopologyBeams(canvas, rect, edgeSpecs, svg, stagger, reduced) {
  const beamCanvas = canvas.querySelector('.dash-topo-beams');
  if (!beamCanvas || !topologyBeamsApi) return;
  if (topologyBeams?.canvas !== beamCanvas) {
    destroyTopologyBeams();
    topologyBeams = topologyBeamsApi.createTopologyBeamRenderer(beamCanvas, {
      paused: () => prefersReducedMotion() || document.hidden,
      edgeAlpha: (id) => {
        if (canvas.getAttribute('data-focus') !== 'true') return 1;
        return topologyBeamEdgeEls.get(id)?.getAttribute('data-related') === 'true' ? 1 : 0.12;
      }
    });
  }
  topologyBeamEdgeEls.clear();
  svg.querySelectorAll('g.topo-edge[data-edge-id]').forEach((g) => topologyBeamEdgeEls.set(g.getAttribute('data-edge-id'), g));
  const beams = reduced ? [] : edgeSpecs
    .filter((spec) => spec.edge.active)
    .map((spec) => ({
      id: spec.edge.id,
      p1: spec.p1,
      p2: spec.p2,
      color: spec.color,
      // A link carrying several tools sweeps one pulse banded with each tool's colour.
      colors: (spec.edge.toolColors || []).map(displayColor),
      width: spec.swNum,
      rate: Number(spec.edge.liveRate || 0),
      delay: (stagger ? Number(spec.edge.flowPhase || 0) : 0) + TOPOLOGY_HOP_DELAY[spec.hop]
    }));
  topologyBeams.update(beams, {
    width: rect.width,
    height: rect.height,
    dpr: window.devicePixelRatio || 1,
    durationMs: topologyDurationMs(canvas),
    dark: getComputedStyle(document.documentElement).colorScheme.trim() !== 'light'
  });
}

const topologySweepHtml = '<span class="topo-sweep-border" aria-hidden="true"><span class="topo-sweep-gradient"></span></span>'
  + '<span class="topo-sweep-sheen" aria-hidden="true"><span class="topo-sweep-gradient"></span></span>';

// Cards, the frames around delegated ones, and the column heads all slide.
const TOPOLOGY_NODE_SELECTOR = ':is(.topo-node, .topo-remote, .dash-topo-col-head)[data-key]';
const topologyNodeKey = (node) => node.dataset.key;

// Only the card slides and fades are script animations; the sweep, pulses and bars are CSS.
function topologyNodeMotions(root) {
  return Array.from(root.querySelectorAll(TOPOLOGY_NODE_SELECTOR)).flatMap((node) => node.getAnimations()
    .filter((animation) => !animation.animationName && !animation.transitionProperty));
}

// The folded rest of a column: its last card, on the same links as the others.
function topologyFoldHtml({ kind, id, port, action, label, tokens = 0, helpers = '', live = null }) {
  return `<div class="topo-node topo-node--${kind} topo-fold${live ? ' is-active' : ''}"${live ? ` data-node-accent="${live.accent}" data-flow-phase="${live.phase}"` : ''} data-topo-kind="${kind}" data-topo-id="${escapeHtml(id)}" data-key="${kind}:${escapeHtml(id)}" data-topo-more="${action}" tabindex="0" role="button">`
    + `<span class="topo-port topo-port--in${live ? ' is-live' : ''}" data-port="${escapeHtml(port)}"></span>`
    + `<span class="topo-fold-label">${escapeHtml(label)}</span>${helpers}`
    + (action === 'finished' ? topologySubagentTokensHtml(tokens) : '<span class="topo-fold-chevron" aria-hidden="true"></span>')
    + (live ? topologySweepHtml : '')
    + `</div>`;
}

// Where a subagent runs, when there is no room for that device's frame.
const topologyHelperIconHtml = (device) =>
  `<span class="topo-fold-device device-kind-icon device-kind-${escapeHtml(device.deviceKind)}" role="img" aria-label="${escapeHtml(device.name)}"></span>`;

// A run that has reported no usage yet shows nothing rather than a zero.
const topologySubagentTokensHtml = (tokens) => (tokens > 0 ? `<span class="topo-node-val">${escapeHtml(formatCompact(tokens))}</span>` : '');

// What a session's branch leaves out: finished subagents, those past the ones named, or all of them.
function topologySubagentFoldHtml(ep, stagger) {
  const { foldedBranches: total, foldedLive: live } = ep;
  const partial = live > 0 && ep.branches > 1;
  const label = partial ? t('dashboard.topology.moreRunning', { count: live })
    : live > 0 ? t('dashboard.fleet.activeAgents', { count: live < total ? `${live}/${total}` : total })
    : t('dashboard.topology.moreFinished', { count: total });
  const helpers = ep.foldedHelpers.map(topologyHelperIconHtml).join('');
  return topologyFoldHtml({
    kind: 'subagent', id: `more:${ep.id}`, port: `sub:more:${ep.id}`, action: 'finished', label, helpers,
    // The total covers the finished ones too, so it does not belong beside a count of the running ones.
    tokens: partial ? 0 : ep.foldedTokens,
    live: live > 0 ? { accent: displayColor(ep.color || '#6ab4f0'), phase: stagger ? Number(ep.foldedPhase || 0) : 0 } : null
  });
}

// One session's subagents. Branches keep the session order, so links never cross.
function topologyBranchHtml(ep, subagents, stagger) {
  const rows = subagents.filter((sub) => sub.parentId === ep.id);
  const frameOf = (sub) => (sub.framed ? sub.remoteDevice : null);
  const chipsFor = (deviceId) => rows.filter((sub) => (frameOf(sub)?.id ?? '') === deviceId).map((sub) => {
    const accent = displayColor(sub.color || '#6ab4f0');
    const iconHtml = sub.iconClass
      ? `<span class="dash-session-brand row-icon ${escapeHtml(sub.iconClass)}" aria-hidden="true"></span>`
      : `<span class="dash-bd-swatch" data-c="${accent}"></span>`;
    // The name needs the room: the border and beam already say running, and dimming
    // says finished.
    const stateHtml = sub.activityState === 'waiting' ? sessionStateIconHtml(sub.activityState) : '';
    const tokensHtml = topologySubagentTokensHtml(sub.totalTokens);
    return `<div class="topo-node topo-node--subagent${sub.isActive ? ' is-active' : ' is-finished'}${sub.compact ? ' is-compact' : ''}" data-topo-kind="subagent" data-topo-id="${escapeHtml(sub.id)}" data-key="subagent:${escapeHtml(sub.id)}" data-node-accent="${accent}" data-flow-phase="${stagger ? Number(sub.flowPhase || 0) : 0}" tabindex="0" role="button">`
      + `<span class="topo-port topo-port--in${sub.isActive ? ' is-live' : ''}" data-port="sub:${escapeHtml(sub.id)}"></span>`
      + `<div class="topo-node-top">`
      + `<span class="topo-node-ident">${iconHtml}${stateHtml}<span class="topo-node-title">${escapeHtml(sub.title)}</span></span>`
      + (sub.remoteDevice && !frameOf(sub) ? topologyHelperIconHtml(sub.remoteDevice) : '')
      + (sub.compact ? tokensHtml : '')
      + `</div>`
      + (sub.compact ? '' : `<div class="topo-node-sub">${topologyEndpointSubHtml(sub, true)}${tokensHtml}</div>`)
      + (sub.isActive ? topologySweepHtml : '')
      + `</div>`;
  }).join('');
  // A subagent on another device says where it runs; the device column says where work began.
  const helpers = new Map(rows.filter(frameOf).map((sub) => [sub.remoteDevice.id, sub.remoteDevice]));
  const frames = Array.from(helpers.values(), (device) =>
    `<div class="topo-remote" data-key="remote:${escapeHtml(ep.id)}:${escapeHtml(device.id)}"><div class="topo-remote-head">`
    + `<span class="device-kind-icon device-kind-${escapeHtml(device.deviceKind)}" aria-hidden="true"></span><span>${escapeHtml(device.name)}</span></div>`
    + `${chipsFor(device.id)}</div>`).join('');
  const more = ep.foldedBranches > 0 ? topologySubagentFoldHtml(ep, stagger) : '';
  return `<div class="topo-branch" data-branch-of="${escapeHtml(ep.id)}" data-key="branch:${escapeHtml(ep.id)}">${chipsFor('')}${frames}${more}</div>`;
}

function topologyMoreHtml(graph, hiddenConversations) {
  const { revealable, running } = graph.more;
  const isSessionMode = graph.mode === 'sessions';
  // Agree with the column head, which leaves automated groups out, unless they are all that is left.
  const idleOnly = isSessionMode && hiddenConversations !== 0;
  const hidden = hiddenConversations || graph.more.hidden;
  const fold = (action, label, live = null) => topologyFoldHtml({ kind: 'endpoint', id: 'more', port: 'end:more', action, label, live });
  if (running > 0) {
    const edge = graph.hubToEnd.find((link) => link.to === 'more' && link.active);
    return fold('open', t('dashboard.topology.moreRunning', { count: running }),
      { accent: displayColor(edge?.color || '#6ab4f0'), phase: Number(edge?.flowPhase || 0) });
  }
  if (revealable > 0) return fold('reveal', t(idleOnly ? 'dashboard.topology.moreIdle' : 'dashboard.topology.more', { count: hidden }));
  return hidden > 0 && isSessionMode ? fold('list', t('dashboard.topology.moreInList', { count: hidden })) : '';
}

// On the edge of the frame: down for what its height holds back, up to close whatever is open.
function renderTopologyToggle(more) {
  const button = els.topologyToggle;
  if (!button) return;
  const expanded = Boolean(more?.expanded);
  button.classList.toggle('hidden', !expanded && !more?.squeezed);
  button.dataset.topoMore = expanded ? 'less' : 'open';
  button.setAttribute('aria-expanded', String(expanded));
  button.setAttribute('aria-label', t(expanded ? 'dashboard.topology.showLess' : 'dashboard.topology.showMore'));
}

function renderTopology(overview, revealed = false, cardRateSamples = {}) {
  if (!els.topology) return;
  if (!overview?.topology?.devices?.length) {
    Object.assign(state, { flowView: null, flowOpen: false, flowIdleLimit: 0 });
    renderTopologyToggle(null);
    topologyResizeObserver?.disconnect();
    topologyResizeObserver = null;
    destroyTopologyBeams();
    patchDashboardMarkup(els.topology, `<div class="dash-quotas-empty">${escapeHtml(t('dashboard.topology.empty'))}</div>`);
    return;
  }

  const graph = modelApi.buildTopologyFlowView(overview.topology, {
    open: state.flowOpen, idleLimit: state.flowIdleLimit, subagentStep: state.flowView?.subagentStep, places: state.flowView?.places
  });
  state.flowView = graph;
  renderTopologyToggle(graph.more);
  const isSessionMode = graph.mode === 'sessions';
  // The subagent column narrows every card, so totals move under the name.
  const branched = graph.endToSub.length > 0;
  const flowMode = graph.flowMode === 'stagger' || (!graph.flowMode && state.flowMode === 'stagger') ? 'stagger' : 'sync';
  const stagger = flowMode === 'stagger';
  const maxHubTokens = graph.hubs.reduce((mx, h) => Math.max(mx, h.tokens), 0) || 1;
  const existingCanvas = els.topology.querySelector('.dash-topo-canvas');

  const liveDevices = new Set((graph.devToHub || []).filter(edge => edge.active).map(edge => edge.from));
  const activeHubColorMap = new Map();
  for (const e of graph.hubToEnd || []) {
    if (e.active && e.color && !activeHubColorMap.has(e.from)) {
      activeHubColorMap.set(e.from, e.color);
    }
  }
  for (const e of graph.devToHub || []) {
    if (e.active && e.color && !activeHubColorMap.has(e.to)) {
      activeHubColorMap.set(e.to, e.color);
    }
  }
  const devicesHtml = graph.devices.map((d) => {
    const colors = (d.activeToolColors || []).map(color => `color-mix(in srgb, ${displayColor(color)} 72%, var(--text))`);
    const hasLiveFlow = liveDevices.has(d.id) || colors.length > 0;
    const selected = state.selectedDeviceId === d.id;
    const accent = 'rgba(var(--overlay-rgb), 0.45)';
    const barColor = hasLiveFlow || d.liveTokPerSec > 0
      ? 'rgba(var(--overlay-rgb), 0.56)' : 'rgba(var(--overlay-rgb), 0.34)';
    const borderColor = colors.length ? `linear-gradient(180deg, transparent, ${colors.join(', ')}, transparent)` : '';
    const cls = ['topo-node', 'topo-node--device', hasLiveFlow ? 'is-active' : '', stagger && d.flowPhase === null ? 'has-split-flow' : '', d.compact ? 'is-compact' : '', selected ? 'is-selected' : '', d.stale ? 'is-stale' : ''].filter(Boolean).join(' ');
    const rateDeviceId = d.raw === null ? String(state.stats?.localDeviceId || 'local') : d.id;
    const rateSample = cardRateSamples[rateDeviceId];
    const rate = rateSample?.speed ?? d.liveTokPerSec;
    const subLeft = rate > 0
      ? `<span class="topo-live-rate is-rate${rateSample?.idle ? ' is-idle' : ''}">${Math.round(rate)} tok/s</span>`
      : escapeHtml(d.cardProject);
    const subRight = d.activeSessionCount > 0 ? t('dashboard.fleet.activeAgents', { count: d.activeSessionCount }) : '';
    const total = escapeHtml(formatAccountingValue(d.accountingStatus, formatCompact(d.tokens)));
    const shareScale = Math.min(1, d.share || 0).toFixed(3);
    return `<div class="${cls}" data-topo-kind="device" data-topo-id="${escapeHtml(d.id)}" data-key="device:${escapeHtml(d.id)}" data-node-accent="${accent}" data-flow-phase="${stagger ? Number(d.flowPhase || 0) : 0}" tabindex="0" role="button">`
      + `<div class="topo-node-top">`
      + `<span class="topo-node-ident"><span class="device-kind-icon device-kind-${escapeHtml(d.deviceKind)}" aria-hidden="true"></span><span class="topo-node-title">${escapeHtml(d.name)}</span></span>`
      + (branched && !d.compact ? '' : `<span class="topo-node-val">${total}</span>`)
      + `</div>`
      + `<div class="topo-node-sub"><span class="topo-node-sub-text">${subLeft}</span><span>${branched ? total : escapeHtml(subRight)}</span></div>`
      + `<div class="topo-mini-bar"><div class="topo-mini-bar-fill" data-w="${shareScale}" data-c="${barColor}"></div></div>`
      + (hasLiveFlow ? topologySweepHtml : '')
      + (borderColor ? `<span class="topo-device-edge" data-bg="${escapeHtml(borderColor)}" aria-hidden="true"></span>` : '')
      + `<span class="topo-port topo-port--out${hasLiveFlow ? ' is-live' : ''}" data-port="dev:${escapeHtml(d.id)}"></span>`
      + `</div>`;
  }).join('');

  const hubsHtml = graph.hubs.map((h) => {
    const active = h.activeSessionCount > 0;
    const titleText = h.isGeneral ? t('dashboard.topology.generalWorkspace') : h.name;
    const accent = displayColor((active && h.activeToolColors?.[0]) || activeHubColorMap.get(h.id) || h.color || '#73bdf5');
    const colors = h.activeToolColors || [];
    const border = active && colors.length > 1
      ? `linear-gradient(115deg, ${colors.map(color => `color-mix(in srgb, ${displayColor(color)} 54%, transparent)`).join(', ')})`
      : '';
    const hubCls = ['topo-node', 'topo-node--hub', active ? 'is-active' : '', border ? 'has-tool-gradient' : '', h.compact ? 'is-compact' : ''].filter(Boolean).join(' ');
    const iconHtml = isSessionMode
      ? `<span class="row-icon row-icon-project" aria-hidden="true"></span>`
      : (h.iconClass ? `<span class="dash-bd-icon row-icon ${escapeHtml(h.iconClass)}" aria-hidden="true"></span>` : `<span class="dash-bd-swatch" data-c="${accent}"></span>`);
    const subLeft = isSessionMode ? clientMarksHtml(h.clientMarks) : '';
    // Running counts live on the device card and the session column; the active
    // border marks this workspace, so the right column stays tokens over cost.
    const subRight = escapeHtml(branched && !h.compact ? formatCompact(h.tokens) : formatCost(h.cost, h.unpricedTokens));
    const fillScale = Math.max(0.04, Math.min(1, h.tokens / maxHubTokens)).toFixed(3);
    const barAttr = h.barBackground ? `data-bg="${escapeHtml(h.barBackground)}"` : `data-c="${accent}"`;
    const borderAttr = border ? ` data-workspace-gradient="${escapeHtml(border)}"` : '';
    return `<div class="${hubCls}" data-topo-kind="hub" data-topo-id="${escapeHtml(h.id)}" data-key="hub:${escapeHtml(h.id)}" data-node-accent="${accent}" data-flow-phase="${stagger ? Number(h.flowPhase || 0) : 0}"${borderAttr} tabindex="0" role="button">`
      + `<span class="topo-port topo-port--in${active ? ' is-live' : ''}" data-port="hub-in:${escapeHtml(h.id)}"></span>`
      + `<div class="topo-node-top">`
      + `<span class="topo-node-ident">${iconHtml}<span class="topo-node-title">${escapeHtml(titleText)}</span></span>`
      + (branched && !h.compact ? '' : `<span class="topo-node-val">${escapeHtml(formatCompact(h.tokens))}</span>`)
      + `</div>`
      + `<div class="topo-node-sub"><span class="topo-node-sub-text">${subLeft}</span><span>${subRight}</span></div>`
      + `<div class="topo-mini-bar"><div class="topo-mini-bar-fill" data-w="${fillScale}" ${barAttr}></div></div>`
      + (active && !border ? topologySweepHtml : '')
      + (border ? '<span class="topo-workspace-border" aria-hidden="true"></span>' : '')
      + `<span class="topo-port topo-port--out${active ? ' is-live' : ''}" data-port="hub-out:${escapeHtml(h.id)}"></span>`
      + `</div>`;
  }).join('');

  const liveBranches = new Set(graph.endToSub.filter((edge) => edge.active).map((edge) => edge.from));
  const endsHtml = graph.endpoints.map((ep) => {
    const accent = displayColor(ep.color || '#6ab4f0');
    const epCls = ['topo-node', 'topo-node--endpoint', ep.isActive ? 'is-active' : '', ep.compact ? 'is-compact' : '', stagger && ep.flowPhase === null ? 'has-split-flow' : ''].filter(Boolean).join(' ');
    const iconHtml = ep.iconClass
      ? `<span class="dash-session-brand row-icon ${escapeHtml(ep.iconClass)}" aria-hidden="true"></span>`
      : `<span class="dash-bd-swatch" data-c="${accent}"></span>`;
    const stateHtml = isSessionMode ? sessionStateIconHtml(ep.activityState) : '';
    const subLeft = topologyEndpointSubHtml(ep, isSessionMode);
    // Keep context in the hover details so the model and effort have room.
    const total = escapeHtml(formatCompact(ep.totalTokens));
    const totalBelow = branched && !ep.compact;
    const rightMeta = isSessionMode && isAutomatedSessionGroup(ep)
      ? `<span class="topo-node-runs">${escapeHtml(sessionGroupBadgeLabel(ep))}</span>`
      : totalBelow ? '' : `<span>${escapeHtml(formatCost(ep.costUsd, ep.unpricedTokens))}</span>`;
    return `<div class="${epCls}" data-topo-kind="endpoint" data-topo-id="${escapeHtml(ep.id)}" data-key="endpoint:${escapeHtml(ep.id)}" data-node-accent="${accent}" data-flow-phase="${stagger ? Number(ep.flowPhase || 0) : 0}" tabindex="0" role="button">`
      + (!isSessionMode || ep.hubId ? `<span class="topo-port topo-port--in${ep.isActive ? ' is-live' : ''}" data-port="end:${escapeHtml(ep.id)}"></span>` : '')
      + `<div class="topo-node-top">`
      + `<span class="topo-node-ident">${iconHtml}${stateHtml}<span class="topo-node-title">${escapeHtml(ep.title)}</span></span>`
      + (totalBelow ? '' : `<span class="topo-node-val">${total}</span>`)
      + `</div>`
      + `<div class="topo-node-sub">${subLeft}${totalBelow ? `<span class="topo-node-sub-right">${rightMeta}<span>${total}</span></span>` : rightMeta}</div>`
      + (ep.isActive ? topologySweepHtml : '')
      + (ep.branches ? `<span class="topo-port topo-port--out${liveBranches.has(ep.id) ? ' is-live' : ''}" data-port="end-out:${escapeHtml(ep.id)}"></span>` : '')
      + `</div>`;
  }).join('');
  const branchesHtml = graph.endpoints.filter((ep) => ep.branches > 0)
    .map((ep) => topologyBranchHtml(ep, graph.subagents, stagger)).join('');

  const hubColTitle = t(isSessionMode ? 'dashboard.topology.colWorkspaces' : 'dashboard.topology.colTools');
  const endColTitle = t(isSessionMode ? 'dashboard.topology.colSessions' : 'dashboard.topology.colModels');
  const partCount = (shown, total) => shown < total ? `${shown}/${total}` : String(total);
  // Sessions count conversations like the hero; automated groups are not one.
  const summary = isSessionMode ? overview.sessionSummary : null;
  const shownConversations = graph.endpoints.filter((ep) => !isAutomatedSessionGroup(ep)).length;
  const endColCount = !summary ? partCount(graph.counts.endpoints, graph.totals.endpoints)
    : summary.conversations > shownConversations && summary.status !== 'unavailable'
      ? `${shownConversations}/${formatSessionCount(summary)}` : formatSessionCount(summary);
  const emptyFlow = overview.hero?.accountingStatus === 'ready' && overview.hero.tokens === 0
    && graph.hubs.length === 0 && graph.endpoints.length === 0;
  const ghostHub = emptyFlow ? ghostTopologyNodeHtml(true) : '';
  const ghostEndpoint = emptyFlow ? ghostTopologyNodeHtml(false) : '';

  // Keep the scroll containers and focused nodes on membership/rank changes.
  // The link layer owns its SVG children and stays mounted through node updates.
  // Cards slide to a new rank and fade in like the session list (FLIP), and the
  // links follow the moving ports for the length of that motion.
  let motionSnapshot = null;
  let sizes = null;
  const changed = patchDashboardMarkup(els.topology, `<div class="dash-topo-canvas${branched ? ' has-branches' : ''}" data-flow-mode="${flowMode}">`
    + `<svg class="dash-topo-links" data-dom-island aria-hidden="true"></svg>`
    + `<canvas class="dash-topo-beams" data-dom-island aria-hidden="true"></canvas>`
    + `<div class="dash-topo-col"><div class="dash-topo-col-head" data-key="head:devices"><span>${escapeHtml(t('dashboard.topology.colDevices'))}</span><span>${partCount(graph.counts.devices, graph.totals.devices)}</span></div><div class="dash-topo-col-list" data-topo-col="devices">${devicesHtml}</div></div>`
    + `<div class="dash-topo-col"><div class="dash-topo-col-head" data-key="head:hubs"><span>${escapeHtml(hubColTitle)}</span><span>${partCount(graph.counts.hubs, graph.totals.hubs)}</span></div><div class="dash-topo-col-list" data-topo-col="hubs">${hubsHtml || ghostHub}</div></div>`
    + `<div class="dash-topo-col"><div class="dash-topo-col-head" data-key="head:endpoints"><span>${escapeHtml(endColTitle)}</span><span>${escapeHtml(endColCount)}</span></div>`
    + `<div class="dash-topo-col-list" data-topo-col="endpoints">${endsHtml || ghostEndpoint}${topologyMoreHtml(graph, summary ? Math.max(0, summary.conversations - shownConversations) : undefined)}</div></div>`
    + (branched ? `<div class="dash-topo-col dash-topo-col--subagents"><div class="dash-topo-col-head" data-key="head:subagents"><span>${escapeHtml(t('dashboard.topology.colSubagents'))}</span><span>${graph.counts.subagents}</span></div><div class="dash-topo-col-list" data-topo-col="subagents">${branchesHtml}</div></div>` : '')
    + `</div>`, () => {
    if (!existingCanvas || revealed) return;
    // Start from where the cards are drawn now, then drop any slide still in
    // flight so the new one measures untransformed targets.
    topologyMotion.dropLeaving();
    motionSnapshot = captureListSnapshot(els.topology, TOPOLOGY_NODE_SELECTOR, topologyNodeKey);
    sizes = topologyMotion.capture();
    for (const animation of topologyNodeMotions(els.topology)) {
      if (animation.effect?.getKeyframes?.().some((frame) => frame.transform)) animation.cancel();
    }
  });

  if (changed) {
    applySwatchColors(els.topology);
    layoutTopologyBranches(els.topology);
  }
  if (sizes) {
    topologyMotion.play(sizes);
    layoutTopologyBranches(els.topology);
  }
  if (motionSnapshot?.rowTops?.size) {
    animateListSnapshot(els.topology, TOPOLOGY_NODE_SELECTOR, topologyNodeKey, null, motionSnapshot, {
      // New cards follow the fold card down instead of showing through it.
      staggerMs: 24, perColumn: true, enterDelay: topologyMotionApi.ENTER_DELAY, move: topologyMotionApi.GLIDE
    });
  }
  const canvas = els.topology.querySelector('.dash-topo-canvas');
  if ((changed || revealed) && canvas && !prefersReducedMotion()) syncTopologyAnimationClock(canvas);
  if (canvas && canvas !== existingCanvas && typeof ResizeObserver === 'function') {
    topologyResizeObserver?.disconnect();
    topologyResizeObserver = new ResizeObserver(() => {
      // Hidden by another view or tab. The next layout creates the beams again.
      if (!canvas.clientWidth) destroyTopologyBeams();
      else if (state.stageView === 'flow' && state.flowView) layoutTopologyLinks(state.flowView);
    });
    topologyResizeObserver.observe(canvas);
  }

  if (topologyLayoutFrame) cancelAnimationFrame(topologyLayoutFrame);
  const layoutFrame = () => {
    topologyLayoutFrame = 0;
    if (state.stageView !== 'flow') return;
    layoutTopologyLinks(graph);
    // Ports are measured with their card's transform, so re-laying out each
    // frame keeps the links attached while the cards slide.
    if (canvas?.isConnected && (topologyMotion.isRunning()
      || topologyNodeMotions(canvas).some((animation) => animation.playState === 'running'))) {
      topologyLayoutFrame = requestAnimationFrame(layoutFrame);
    }
  };
  topologyLayoutFrame = requestAnimationFrame(layoutFrame);
}

function dismissSkylineHint() {
  if (skylineHintDismissed) return;
  skylineHintDismissed = true;
  els.skylineHint?.classList.add('is-dismissed');
}

function ensureSkylineController() {
  if (skylineController || !els.skylineCanvasHost || typeof skylineApi?.createSkylineController !== 'function') {
    return skylineController;
  }
  skylineController = skylineApi.createSkylineController(els.skylineCanvasHost, {
    onHover(hit) {
      if (!hit || state.stageView !== '3d' || state.tab !== 'activity') {
        if (activeHover?.kind === 'skyline') hideTooltip();
        return;
      }
      const date = hit.cell?.date;
      if (!date) return;
      activeHover = { kind: 'skyline', date };
      showHeatTooltip(date, state.dayMap?.get(date), hit.anchorRect);
    },
    onSelect(cell) {
      if (!cell?.date) return;
      const day = (state.overview?.dailyLedger || []).find((d) => d.date === cell.date);
      if (day) openDrawer({ kind: 'day', day });
    },
    onInteract() {
      dismissSkylineHint();
    }
  });
  if (skylineController && typeof ResizeObserver === 'function' && !skylineResizeObserver) {
    // Also runs when the stage is hidden or shown, to release or repaint the canvas.
    skylineResizeObserver = new ResizeObserver(() => skylineController?.resize?.());
    skylineResizeObserver.observe(els.skylineCanvasHost);
  }
  return skylineController;
}

function renderSkylineToolLegend(cells) {
  if (!els.skylineToolLegend) return;
  const visible = state.skylineColorMode === 'tool' && Array.isArray(cells) && cells.length > 0;
  if (!visible) {
    els.skylineToolLegend.classList.add('hidden');
    els.skylineToolLegend.innerHTML = '';
    return;
  }
  const counts = new Map();
  for (const c of cells) {
    if (!c?.topClient?.id || !(c.tokens > 0 || c.cost > 0)) continue;
    const prev = counts.get(c.topClient.id);
    if (prev) prev.count += 1;
    else counts.set(c.topClient.id, { ...c.topClient, count: 1 });
  }
  const topTools = Array.from(counts.values())
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
    .slice(0, 5);
  if (!topTools.length) {
    els.skylineToolLegend.classList.add('hidden');
    els.skylineToolLegend.innerHTML = '';
    return;
  }
  els.skylineToolLegend.classList.remove('hidden');
  els.skylineToolLegend.innerHTML = topTools.map((tool) =>
    `<span class="dash-skyline-tool-item"><span class="dash-bd-swatch" data-c="${escapeHtml(displayColor(tool.color))}"></span><span>${escapeHtml(tool.label)}</span></span>`
  ).join('');
  applySwatchColors(els.skylineToolLegend);
}

function renderHeatLegend(visible) {
  if (!els.heatLegend) return;
  els.heatLegend.classList.toggle('hidden', !visible);
  if (!visible) return;
  const lessLabel = t('home.less') || 'Less';
  const moreLabel = t('home.more') || 'More';
  const existing = els.heatLegend.querySelectorAll('.dash-heat-legend-label');
  if (existing.length === 2) {
    existing[0].textContent = lessLabel;
    existing[1].textContent = moreLabel;
    return;
  }
  els.heatLegend.innerHTML = `<span class="dash-heat-legend-label">${escapeHtml(lessLabel)}</span>`
    + [0, 1, 2, 3, 4].map((lvl) => `<span class="dash-heat-legend-swatch lvl-${lvl}"></span>`).join('')
    + `<span class="dash-heat-legend-label">${escapeHtml(moreLabel)}</span>`;
}

const HEATMAP_DAY_SELECTOR = '.heat-base-layer .heat[data-d]';

function syncHeatmapKeyboard(preferredDate) {
  const cells = [...els.heatmap.querySelectorAll(HEATMAP_DAY_SELECTOR)];
  const recorded = cells.filter(cell => state.dayMap.has(cell.getAttribute('data-d')));
  const current = recorded.find(cell => cell.getAttribute('data-d') === preferredDate)
    || recorded.find(cell => cell.getAttribute('tabindex') === '0')
    || recorded.at(-1);
  const available = new Set(recorded);
  const focused = document.activeElement;
  const lostFocusedDay = cells.includes(focused) && !available.has(focused);
  for (const cell of cells) {
    if (!available.has(cell)) {
      if (cell.hasAttribute('tabindex')) {
        for (const attr of ['tabindex', 'role', 'aria-label']) cell.removeAttribute(attr);
      }
      continue;
    }
    const index = cell === current ? '0' : '-1';
    if (cell.getAttribute('tabindex') !== index) cell.setAttribute('tabindex', index);
    if (cell.hasAttribute('role')) continue;
    cell.setAttribute('role', 'button');
    const date = cell.getAttribute('data-d');
    cell.setAttribute('aria-label', new Date(`${date}T00:00:00Z`).toLocaleDateString(state.locale, {
      dateStyle: 'long', timeZone: 'UTC'
    }));
  }
  if (lostFocusedDay) current?.focus({ preventScroll: true });
  return current;
}

function setHeatmapMarkup(markup) {
  const active = document.activeElement;
  const restoreFocus = active?.matches(HEATMAP_DAY_SELECTOR) && els.heatmap.contains(active);
  const selected = els.heatmap.querySelector(`${HEATMAP_DAY_SELECTOR}[tabindex="0"]`)?.getAttribute('data-d');
  if (spotlightGradient) hideHeatmapHover();
  els.heatmap.innerHTML = markup;
  spotlightGradient = els.heatmap.querySelector('#dashActivitySpotlightGradient');
  const current = syncHeatmapKeyboard(selected);
  if (restoreFocus) current?.focus({ preventScroll: true });
}

function renderActivity(overview, cardRateSamples) {
  const velocity = state.settings.dashboardShowVelocity !== false;
  const quotas = state.settings.dashboardShowQuotas !== false;
  const previous = els.activityCol?.dataset.stage;
  const updating = previous && lastRenderedTab === 'activity';
  // Stacked cards fold away with their row gap. Side-by-side cards resize
  // together, so measure the entire row when its column count changes.
  const stacked = window.matchMedia('(max-width: 960px)').matches;
  const layout = [stacked ? els.heroBand.firstElementChild : els.heroBand, els.cards, ...els.lowerCards];
  const hadQuotas = !els.visualBand.classList.contains('dash-band-single');
  if (stacked && quotas && hadQuotas) layout.push(els.quotasCard);
  if (!stacked && quotas !== hadQuotas) layout.push(els.visualBand);
  const settle = updating ? heightMotion.capture(...layout) : null;
  const fold = { animate: stacked && Boolean(settle), timing: heightMotion.timing };
  window.TokenMonitorSubscriptionUi.reveal(els.velocity, velocity, fold);
  window.TokenMonitorSubscriptionUi.reveal(els.quotasCard, quotas, fold);
  els.heroBand.classList.toggle('dash-band-single', !velocity);
  els.visualBand.classList.toggle('dash-band-single', !quotas);

  topologyMotion ??= topologyMotionApi.create({
    root: els.topology, frame: els.activityCol,
    enabled: () => !prefersReducedMotion() && !document.hidden && state.motion !== 'none'
  });
  const switching = updating && previous !== state.stageView;
  const height = switching ? topologyMotion.captureHeight() : 0;
  renderActivityStage(overview, cardRateSamples);
  if (height) topologyMotion.playHeight(height);
  // Live Flow measures its own cards before their individual animations start.
  else if (updating && state.stageView !== 'flow') topologyMotion.reconcileHeight();
  renderActivitySummary(overview);
  settle?.();
}

function renderActivityStage(overview, cardRateSamples) {
  const isFlow = state.stageView === 'flow';
  const flowRevealed = isFlow && (lastRenderedTab === 'trends' || Boolean(els.topology?.classList.contains('hidden')));
  els.activityCol?.setAttribute('data-stage', state.stageView);
  els.topology?.classList.toggle('hidden', !isFlow);
  if (!isFlow) renderTopologyToggle(null);
  els.heatmapMetricControl?.classList.toggle('hidden', isFlow);

  if (els.stageTitle) {
    els.stageTitle.textContent = t(isFlow ? 'dashboard.topology.title' : 'dashboard.heatmap.title');
  }

  if (isFlow) {
    if (els.heatmapMeta) els.heatmapMeta.textContent = '';
    heatmapMotionGeneration += 1;
    els.heatmap?.classList.remove('is-motion-pending');
    els.heatmap?.classList.add('hidden');
    els.skylineStage?.classList.add('hidden');
    els.heatFooter?.classList.add('hidden');
    renderHeatLegend(false);
    renderTopology(overview, flowRevealed, cardRateSamples);
  } else {
    state.heatmapView = state.stageView === '2d' ? '2d' : '3d';
    const scopedDailySource = state.selectedDeviceId === 'all'
      ? (state.history?.daily || [])
      : (overview?.scopedHistory?.daily || []);
    const daily = state.selectedDeviceId === 'all'
      ? charts.computeHeatmapIntensities(state.history?.daily || [])
      : charts.computeHeatmapIntensities(scopedDailySource);

    const end = todayKey();
    const now = new Date(`${end}T00:00:00Z`);
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1)).toISOString().slice(0, 10);
    const intensityKey = state.heatmapMetric === 'cost' ? 'costIntensity' : 'tokenIntensity';
    const gap = 3;
    let heat = charts.contribHeatmap(daily, { cell: 12, gap, startDate: start, endDate: end, intensityKey });

    if (els.heatmapMeta) {
      const peak = overview?.scopedHistory?.summary?.peakDayTokens || 0;
      els.heatmapMeta.textContent = peak > 0 ? `${t('trends.peakDay')}: ${formatCompact(peak)}` : '';
    }

    const insights = modelApi?.buildActivityInsights
      ? modelApi.buildActivityInsights(scopedDailySource, {
          metric: state.heatmapMetric,
          startDate: start,
          endDate: end,
          topLimit: 3
        })
      : null;

    const ledgerByDate = new Map();
    for (const row of overview?.dailyLedger || []) {
      if (row?.date) ledgerByDate.set(row.date, row);
    }

    state.dayMap = new Map(scopedDailySource.map((d) => {
      const date = String(d.date).slice(0, 10);
      const ledgerRow = ledgerByDate.get(date);
      return [date, {
        tokens: Number(d.tokens || 0),
        cost: Number(d.cost || 0),
        unpricedTokens: Number(d.unpricedTokens || 0),
        topClient: ledgerRow?.topClient || null
      }];
    }));

    if (state.heatmapView === '3d') {
      const controller = ensureSkylineController();
      if (controller) {
        heatmapMotionGeneration += 1;
        els.heatmap?.classList.remove('is-motion-pending');
        els.heatmap?.classList.add('hidden');
        els.heatFooter?.classList.add('hidden');
        renderHeatLegend(false);
        els.skylineStage?.classList.remove('hidden');

        const enrichedCells = heat.cells.map((c) => {
          const dayRec = state.dayMap.get(c.date);
          return {
            ...c,
            tokens: dayRec ? dayRec.tokens : c.tokens,
            cost: dayRec ? dayRec.cost : c.cost,
            unpricedTokens: dayRec ? dayRec.unpricedTokens : 0,
            topClient: dayRec?.topClient || null
          };
        });
        renderSkylineToolLegend(enrichedCells);
        controller.setData({
          cells: enrichedCells,
          monthLabels: heat.monthLabels,
          weeks: heat.weeks,
          metric: state.heatmapMetric,
          colorMode: state.skylineColorMode,
          reducedMotion: prefersReducedMotion(),
          animateEntry: state.motion === 'entry',
          monthLabel: (m) => monthLabel(m.label)
        });
      } else {
        // Fallback when Canvas 2D is unavailable
        els.skylineStage?.classList.add('hidden');
        els.heatFooter?.classList.add('hidden');
        renderHeatLegend(false);
        els.heatmap?.classList.remove('hidden');
        if (heat.cells.length && modelApi?.isometricHeatmapSvg) {
          setHeatmapMarkup(modelApi.isometricHeatmapSvg(heat, {
            monthLabel: (m) => monthLabel(m.label),
            dayMap: state.dayMap,
            metric: state.heatmapMetric,
            uid: 'dashIso',
            initialHidden: false
          }));
        } else {
          setHeatmapMarkup('');
        }
      }
    } else {
      els.skylineStage?.classList.add('hidden');
      els.heatmap?.classList.remove('hidden');

      const avail = Math.max(0, (els.heatmap.clientWidth || 0) - 4);
      if (heat.weeks > 0 && avail > 0) {
        const cell = Math.max(8, Math.min(20, (avail - heat.weeks * gap) / heat.weeks));
        heat = charts.contribHeatmap(daily, { cell, gap, startDate: start, endDate: end, intensityKey });
      }

      const hideHeatmapForEntry = !prefersReducedMotion()
        && (state.motion === 'entry' || els.heatmap.classList.contains('is-motion-pending'));

      const heatGridSig = JSON.stringify([
        state.selectedDeviceId,
        state.heatmapView,
        state.locale,
        Math.round(avail),
        start,
        end
      ]);
      const heatValuesSig = JSON.stringify([
        state.heatmapMetric,
        daily.map((d) => [d.date, d.tokens, d.cost])
      ]);

      if (!heat.cells.length) {
        lastHeatmapGridSig = '';
        lastHeatmapValuesSig = '';
        setHeatmapMarkup('');
      } else if (
        heatGridSig === lastHeatmapGridSig
        && !hideHeatmapForEntry
        && els.heatmap.querySelector('svg.dash-heatmap:not(.dash-heatmap--iso)')
      ) {
        if (heatValuesSig !== lastHeatmapValuesSig) {
          lastHeatmapValuesSig = heatValuesSig;
          const baseCells = els.heatmap.querySelectorAll('.heat-base-layer .heat[data-d]');
          const brightCells = els.heatmap.querySelectorAll('.heat-bright-layer .heat-bright');
          const setLevel = (el, lvl) => {
            for (let i = 0; i <= 4; i++) el.classList.remove(`lvl-${i}`);
            el.classList.add(`lvl-${lvl}`);
          };
          heat.cells.forEach((c, idx) => {
            const baseEl = baseCells[idx];
            if (baseEl && baseEl.getAttribute('data-d') === c.date) {
              setLevel(baseEl, c.intensity);
              baseEl.setAttribute('data-t', String(Math.round((c.tokens || 0) * 100) / 100));
              baseEl.setAttribute('data-cost', String(Math.round((c.cost || 0) * 100) / 100));
            }
            const brightEl = brightCells[idx];
            if (brightEl) setLevel(brightEl, c.intensity);
          });
          syncHeatmapKeyboard();
        }
      } else if (heatGridSig !== lastHeatmapGridSig || heatValuesSig !== lastHeatmapValuesSig || hideHeatmapForEntry) {
        lastHeatmapGridSig = heatGridSig;
        lastHeatmapValuesSig = heatValuesSig;
        setHeatmapMarkup(charts.heatmapSvg(heat, {
          monthLabel: (m) => monthLabel(m.label),
          radius: 2.5,
          glowFilterId: 'dashActivityHeatGlow',
          spotlightId: 'dashActivitySpotlight',
          spotlightRadius: 82,
          initialHidden: hideHeatmapForEntry
        }));
      }

      const show2dExtras = heat.cells.length > 0;
      if (els.heatSummary) {
        if (show2dExtras && insights && insights.activeDays > 0) {
          const avgVal = state.heatmapMetric === 'cost'
            ? formatCostCompact(insights.dailyAvgCost)
            : formatCompact(insights.dailyAvgTokens);
          els.heatSummary.textContent = `${t('dashboard.heatmap.activeSummary', { days: insights.activeDays })} · ${t('dashboard.heatmap.dailyAvg', { value: avgVal })}`;
        } else {
          els.heatSummary.textContent = '';
        }
      }
      els.heatFooter?.classList.toggle('hidden', !show2dExtras);
      renderHeatLegend(show2dExtras);
      animateHeatmapEntry();
    }
  }
}

function renderActivitySummary(overview) {
  const summary = overview?.scopedHistory?.summary || {};
  const cards = charts.statsCards(summary);
  const LABELS = {
    totalTokens: 'dashboard.stat.totalTokens', totalCost: 'dashboard.stat.totalCost',
    activeDays: 'trends.activeDays', currentStreak: 'trends.currentStreak',
    activeTimeMs: 'trends.activeTime', peakDayTokens: 'trends.peakDay',
    favoriteModel: 'dashboard.stat.favoriteModel', messages: 'dashboard.stat.messages'
  };
  const formatStatCard = (c) => (c.kind === 'cost' ? formatCostCompact(c.value, summary.unpricedTokens)
    : c.kind === 'duration' ? formatDurationCompact(c.value)
      : c.kind === 'model' ? (c.value || '—') : formatCompact(c.value));
  const missing = Number(summary.unpricedTokens || 0);
  const costInfoLabel = t('usage.excludedFromCost', { tokens: Math.round(missing).toLocaleString('en-US') });

  const existingCards = Array.from(els.cards.querySelectorAll('.dash-card[data-stat]'));
  const sameCards = existingCards.length === cards.length
    && cards.every((c, idx) => existingCards[idx]?.dataset?.stat === c.key);

  if (sameCards && cards.length > 0) {
    cards.forEach((c, idx) => {
      const cardEl = existingCards[idx];
      const keyEl = cardEl.querySelector('.dash-card-k');
      if (keyEl) keyEl.textContent = t(LABELS[c.key] || c.key);
      const valWrap = cardEl.querySelector('.dash-card-v');
      let valText = valWrap?.querySelector('.dash-card-v-text');
      if (valWrap && !valText) {
        valText = document.createElement('span');
        valText.className = 'dash-card-v-text';
        valText.textContent = valWrap.textContent || '';
        valWrap.prepend(valText);
      }
      if (valText) {
        animateMetricText(valText, formatStatCard(c), {
          value: typeof c.value === 'number' ? c.value : null,
          whole: c.kind === 'model' || c.kind === 'duration' || c.kind === 'cost'
        });
      }
      if (c.key === 'totalCost' && valWrap) {
        let info = valWrap.querySelector('.usage-cost-info');
        if (missing > 0) {
          if (!info) {
            info = document.createElement('span');
            info.className = 'usage-cost-info';
            info.tabIndex = 0;
            valWrap.append(info);
          }
          info.setAttribute('aria-label', costInfoLabel);
        } else if (info) {
          info.remove();
        }
      }
    });
  } else {
    els.cards.innerHTML = charts.statsCardsHtml(cards, {
      label: (k) => t(LABELS[k] || k),
      format: formatStatCard
    });
    els.cards.querySelectorAll('.dash-card-v').forEach((valWrap, idx) => {
      const text = valWrap.textContent || '';
      valWrap.textContent = '';
      const span = document.createElement('span');
      span.className = 'dash-card-v-text';
      valWrap.append(span);
      const c = cards[idx];
      animateMetricText(span, text, {
        value: typeof c?.value === 'number' ? c.value : null,
        immediate: true
      });
    });
    const costValue = els.cards.querySelector('[data-stat="totalCost"] .dash-card-v');
    if (costValue && missing > 0) {
      const info = document.createElement('span');
      info.className = 'usage-cost-info';
      info.setAttribute('aria-label', costInfoLabel);
      info.tabIndex = 0;
      costValue.append(info);
    }
  }

  balanceStatCards();
  renderHero(overview);
  if (state.settings?.dashboardShowVelocity !== false) renderVelocity(overview);
  if (state.settings?.dashboardShowQuotas !== false) renderQuotas(overview);
  renderWorkPanel(overview);
  renderBreakdown(overview);
}

function drawerStatGrid(pairs) {
  return `<div class="dash-drawer-grid">${pairs.map(([k, v]) =>
    `<div class="dash-drawer-stat"><span class="dash-drawer-stat-k">${escapeHtml(k)}</span><span class="dash-drawer-stat-v">${escapeHtml(v)}</span></div>`
  ).join('')}</div>`;
}

function closeDrawer({ restoreFocus = true } = {}) {
  const focusDate = state.drawer?.returnHeatmapDate;
  const opener = state.drawer?.kind === 'subscription' ? state.drawer.opener : null;
  state.subscriptionColorPicker?.close();
  drawerRequestToken += 1;
  state.drawer = null;
  if (typeof els.drawer?.hidePopover === 'function' && els.drawer.matches?.(':popover-open')) {
    try { els.drawer.hidePopover(); } catch (_) {}
  }
  els.drawerScrim?.classList.add('hidden');
  if (restoreFocus && focusDate && state.tab === 'activity' && state.stageView === '2d') {
    els.heatmap?.querySelector(`${HEATMAP_DAY_SELECTOR}[data-d="${focusDate}"][tabindex]`)?.focus({ preventScroll: true });
  }
  // After a save the pane redraws on the next frame; the control is found then.
  if (restoreFocus && opener && state.tab === 'subscriptions') {
    requestAnimationFrame(() => {
      const matches = els.subscriptionsPane?.querySelectorAll(opener.selector) || [];
      // A deleted record leaves no row of its own; Add is the next useful stop.
      (matches[opener.index] || matches[0] || els.subscriptionsPane?.querySelector('.dash-subs-overview-head .dash-subs-add, .home-empty-action'))?.focus({ preventScroll: true });
    });
  }
}

function isRemoteSession(session) {
  if (!session) return true;
  if (session.sourceDevice?.ambiguous === true) return true;
  const srcId = String(session.sourceDevice?.deviceId || '').trim();
  const localId = String(state.stats?.localDeviceId || state.settings?.deviceId || '').trim();
  if (srcId) {
    return !localId || srcId !== localId;
  }
  if (session.sourceDevice) return true;
  if (session.isNativeLocal === true) return false;
  return isSyncedStatsContext(state.stats, state.settings, state.statsMode);
}

function isSyncedStatsContext(stats = state.stats, settings = state.settings, statsMode = state.statsMode) {
  const devices = Array.isArray(stats?.devices) ? stats.devices : [];
  const localId = String(stats?.localDeviceId || settings?.deviceId || '').trim();
  if (devices.length > 1) return true;
  if (devices.length === 1) {
    const onlyId = String(devices[0]?.deviceId || devices[0]?.id || '').trim();
    if (onlyId && (!localId || onlyId !== localId)) return true;
  }
  const activeMode = String(stats?.mode || statsMode || '').trim();
  if (activeMode === 'local') return false;
  if (activeMode === 'sync') return true;
  const hubMode = String(settings?.hubMode || '').trim();
  if (hubMode === 'local') return false;
  if (hubMode === 'client' || hubMode === 'host' || hubMode === 'icloud') return true;
  return Boolean(String(settings?.hubUrl || '').trim());
}

function hasPendingSyncedOwnership(stats = state.stats, periodKey = state.periodKey) {
  const derived = Boolean(typeof fixedPeriodRangesApi !== 'undefined' && fixedPeriodRangesApi?.isDerived?.(periodKey));
  if (periodKey === 'allTime') return !allTimeSessions?.current();
  if (periodKey !== 'today' && periodKey !== 'month' && !derived) return false;
  if (!isSyncedStatsContext(stats, state.settings, state.statsMode)) return false;
  if (derived) {
    return Boolean(typeof syncedSessionPagesKeyFor === 'function' && syncedSessionPagesKeyFor(stats, periodKey))
      && !isSyncedSessionPagesLoaded(stats, periodKey);
  }
  if (!(stats?.sessionDetailsOmitted?.[periodKey] > 0)) return false;
  return !isSyncedSessionPagesLoaded(stats, periodKey);
}

function hasUnresolvedSyncedOmissions(stats = state.stats, periodKey = state.periodKey) {
  return hasPendingSyncedOwnership(stats, periodKey);
}

function reconcileSyncedSessionOwnership(displayedSession, authoritativeSession, { allowAdoptUnowned = false } = {}) {
  if (displayedSession?.sourceDevice?.ambiguous === true) {
    return { session: { ...displayedSession, deviceName: '' }, confirmedOwner: false };
  }
  const localId = String(state.stats?.localDeviceId || state.settings?.deviceId || '').trim();
  const displayedOwnerId = displayedSession?.sourceDevice?.ambiguous === true
    ? ''
    : String(displayedSession?.sourceDevice?.deviceId || '').trim();
  const confirmedNextOwner = Boolean(authoritativeSession?.sourceDevice?.deviceId)
    && authoritativeSession?.sourceDevice?.ambiguous !== true;
  const nextOwnerId = confirmedNextOwner ? String(authoritativeSession.sourceDevice.deviceId).trim() : '';
  const ownerMatches = Boolean(nextOwnerId) && (
    displayedOwnerId ? nextOwnerId === displayedOwnerId : allowAdoptUnowned
  );
  if (ownerMatches) {
    return {
      session: {
        ...displayedSession,
        sourceDevice: authoritativeSession.sourceDevice,
        deviceName: authoritativeSession.sourceDevice.name || displayedSession.deviceName || ''
      },
      confirmedOwner: true
    };
  }
  if (displayedOwnerId && (!localId || displayedOwnerId !== localId)) {
    return {
      session: {
        ...displayedSession,
        sourceDevice: displayedSession.sourceDevice,
        deviceName: displayedSession.deviceName || displayedSession.sourceDevice?.name || ''
      },
      confirmedOwner: false
    };
  }
  return {
    session: {
      ...displayedSession,
      sourceDevice: null,
      deviceName: ''
    },
    confirmedOwner: false
  };
}

function loadSessionDrawerDetail(s, token, baseGrid) {
  if (typeof window.tokenMonitor?.getSessionDetail !== 'function') return;
  // A carried row keeps its previous ownership period, but its usage is for Today.
  const periodKey = s.resumedFromPriorPeriod ? 'today' : s.sourcePeriodKey || state.periodKey;
  const owner = String(s.sourceDevice?.deviceId || state.stats?.localDeviceId || state.settings?.deviceId || '');
  const deviceWindows = state.stats?.syncedFixedPeriodDeviceWindows?.[periodKey];
  const nativeWindow = deviceWindows ? (Object.hasOwn(deviceWindows, owner) ? deviceWindows[owner] : null)
    : state.stats?.nativeRangeWindows?.[periodKey];
  const fixedRange = fixedPeriodRangesApi?.isDerived?.(periodKey)
    ? (nativeWindow?.start && nativeWindow?.end
      ? nativeWindow
      : fixedPeriodRangesApi.rangeForSelection?.(periodKey, { locale: state.settings?.locale || state.locale }))
    : null;
  const detailPeriod = fixedRange?.start && fixedRange?.end
    ? `range:${fixedRange.start}:${fixedRange.end}`
    : (periodKey === 'allTime' ? 'total' : periodKey);
  void window.tokenMonitor.getSessionDetail({
    client: s.client,
    sessionId: s.sessionId,
    period: detailPeriod,
    sessionCost: s.costUsd,
    snapshotSource: state.stats?.snapshot?.source
  }).then((detail) => {
    if (token !== drawerRequestToken || !detail || detail.found !== true) return;
    const anatomy = modelApi?.computeSessionDetailAnatomy?.(detail) || modelApi?.computeTokenAnatomy?.(detail);
    const currentBaseGrid = typeof state.drawer?.detailBaseGrid === 'string'
      ? state.drawer.detailBaseGrid
      : baseGrid;
    els.drawerBody.innerHTML = currentBaseGrid + drawerTokenComposition(anatomy?.segments);
    applySwatchColors(els.drawerBody);
  }).catch(() => {});
}

function drawerUsageSummary(tokens, cost, details) {
  const layers = '<path d="m2 6 10-5 10 5-10 5zM2 11.5l10 5 10-5M2 17l10 5 10-5"/>';
  const coins = '<ellipse cx="10" cy="6" rx="7.5" ry="3.5"/><path d="M2.5 6v5c0 1.8 3.5 3.5 7.5 3.5M2.5 11v5c0 2 3.5 3.5 7.5 3.5M17.5 6v2"/><circle cx="17" cy="16" r="5.5"/>';
  const cell = (icon, label, value, length) =>
    '<div class="dash-usage-cell"><span><svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.7" fill="none" stroke-linejoin="round" stroke-linecap="round">'
    + `${icon}</svg>${escapeHtml(label)}</span><strong${length > 10 ? ' class="is-long"' : ''}>${value}</strong></div>`;
  const amount = /^([^\d-]+)(-?\d.*)$/.exec(cost);
  const costHtml = amount ? `<small>${escapeHtml(amount[1])}</small>${escapeHtml(amount[2])}` : escapeHtml(cost);
  const meta = details.filter(([, value]) => value != null).map(([label, value]) =>
    `<span>${escapeHtml(label)}<b>${escapeHtml(value)}</b></span>`
  ).join('');
  return '<div class="dash-usage-summary"><div class="dash-usage-totals">'
    + cell(layers, t('dashboard.heatmap.tokens'), escapeHtml(tokens), tokens.length)
    + cell(coins, t('dashboard.hero.cost'), costHtml, cost.length) + '</div>'
    + (meta ? `<div class="dash-usage-meta">${meta}</div>` : '') + '</div>';
}

// The hero supplies tooltip data and stable keys. Drawer ribbons are decorative.
function ribbonSegmentHtml(key, weight, tip, toolColor) {
  const id = escapeHtml(key);
  const swatch = toolColor ? '' : ` dash-token-swatch kind-${id}`;
  const identity = tip ? ` data-key="${toolColor ? 'tool' : 'token'}-${id}"` : '';
  const color = toolColor ? ` data-c="${escapeHtml(toolColor)}"` : '';
  const tooltip = tip
    ? ` data-tip-id="${id}" data-tip-name="${escapeHtml(tip.label)}" data-tip-val="${escapeHtml(tip.value)}"` : '';
  return `<span class="dash-ribbon-seg${swatch}"${identity} data-weight="${weight}"${color}${tooltip}></span>`;
}

function drawerTokenComposition(segments) {
  if (!segments?.length) return '';
  const ribbon = segments.map(seg => ribbonSegmentHtml(seg.key, seg.tokens)).join('');
  const parts = segments.map(seg =>
    `<div class="dash-component"><span><i class="dash-bd-swatch dash-token-swatch kind-${seg.key}"></i>${escapeHtml(t(seg.labelKey))}</span>`
    + `<span class="dash-bd-val">${escapeHtml(formatCompact(seg.tokens))}</span><span class="dash-bd-pct">${(100 * seg.share).toFixed(1)}%</span></div>`
  ).join('');
  return `<div class="dash-drawer-composition"><div class="dash-drawer-section-title">${escapeHtml(t('dashboard.anatomy.title'))}</div>`
    + `<div class="dash-ribbon" aria-hidden="true">${ribbon}</div>${parts}</div>`;
}

function drawerGroupMembers(session) {
  const rows = session.groupRows;
  const maxTokens = rows.reduce((max, row) => Math.max(max, row.totalTokens), 1);
  const model = row => row.modelLabel || row.latestModel;
  const commonModel = rows.every(row => model(row) === model(rows[0])) ? model(rows[0]) : '';
  const date = new Intl.DateTimeFormat(state.locale, { month: 'short', day: 'numeric', year: 'numeric' });
  const time = new Intl.DateTimeFormat(state.locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const dates = rows.map(row => Date.parse(row.lastUsedAt));
  const days = dates.map(ms => Number.isFinite(ms) ? date.format(ms) : '');
  const commonDay = days.every(day => day === days[0]) ? days[0] : '';
  const main = [];
  const members = [];
  rows.forEach((row, index) => {
    const activity = days[index] ? time.format(dates[index]) : '—';
    const title = row.title !== session.projectLabel && row.title;
    const metadata = [
      !commonDay && days[index],
      row.deviceName !== rows[0].deviceName && row.deviceName,
      row.projectLabel !== session.projectLabel && row.projectLabel,
      !commonModel && model(row)
    ].filter(label => label && label !== title);
    const meta = [...new Set(metadata)].join(' · ');
    const target = session.subagentGroup && row.groupRole === 'main' ? main : members;
    target.push(`<button type="button" class="dash-drawer-member-row" data-drawer-member-idx="${index}">`
      + '<span class="dash-member-name">'
      + (title ? `<span class="dash-drawer-member-title">${escapeHtml(title)}</span>` : '')
      + (meta ? `<span class="dash-drawer-member-meta">${escapeHtml(meta)}</span>` : '')
      + `<span class="dash-member-activity">${escapeHtml(activity)}`
      + `<span class="dash-bd-bar-bg"><span class="dash-bd-bar-fill" data-c="${escapeHtml(session.color || '#70aeb8')}" data-w="${(row.totalTokens / maxTokens).toFixed(4)}"></span></span></span></span>`
      + `<span>${escapeHtml(formatCompact(row.totalTokens))}</span>`
      + `<span class="dash-drawer-member-cost">${escapeHtml(formatCost(row.costUsd, row.unpricedTokens))}</span></button>`);
  });
  const heading = session.subagentGroup && members.length
    ? [t('sessions.subagent'), session.subagentCount].filter(Boolean).join(' · ') : '';
  return '<div class="dash-drawer-members">'
    + (commonModel || commonDay ? `<div class="dash-member-summary"><span>${escapeHtml(commonModel || '')}</span><span>${escapeHtml(commonDay)}</span></div>` : '')
    + `<div class="dash-member-columns"><span>${escapeHtml(t('dashboard.sessions.lastActivity'))}</span>`
    + `<span>${escapeHtml(t('dashboard.heatmap.tokens'))}</span><span>${escapeHtml(t('dashboard.hero.cost'))}</span></div>`
    + main.join('') + (heading ? `<div class="dash-drawer-section-title">${escapeHtml(heading)}</div>` : '')
    + members.join('') + '</div>';
}

// A subscription opened from a row (or the add button) hands focus back to
// that control when its drawer closes, found again in the redrawn pane by
// what it stands for and where it sat among controls for the same thing.
function subscriptionDrawerOpener() {
  const active = document.activeElement;
  if (!active || !els.subscriptionsPane?.contains(active)) return null;
  const id = active.closest?.('[data-subscription-id]')?.dataset.subscriptionId;
  const selector = id ? `[data-subscription-id="${CSS.escape(id)}"]` : active.matches?.('.dash-subs-add, .home-empty-action') ? '.dash-subs-add, .home-empty-action' : '';
  if (!selector) return null;
  return { selector, index: Math.max(0, [...els.subscriptionsPane.querySelectorAll(selector)].indexOf(active)) };
}

function relatedBreakdown(overview, kind, item) {
  if (kind === 'client') return item.models || [];
  return overview.tools.flatMap(tool => {
    const match = tool.models.find(m => m.id === item.id);
    return match ? [{ id: tool.id, label: tool.label, tokens: match.tokens, color: tool.color }] : [];
  }).sort((a, b) => b.tokens - a.tokens);
}

function renderAttributionDrawer(kind, item) {
  const overview = state.overview;
  const anatomy = modelApi.attributionAnatomy(overview.periodData, kind, item.id);
  const known = anatomy.totalTokens > anatomy.unclassified;
  const cache = anatomy.cacheHitRate != null && !anatomy.unclassified;
  let html = drawerUsageSummary(formatCompact(item.tokens), formatCost(item.cost, item.unpricedTokens), [
    [t('dashboard.breakdown.tokenShare'), shareText(item.share)],
    [t('dashboard.hero.cacheHit'), cache ? formatHeroPercent(anatomy.cacheHitRate) : null]
  ]);
  if (known) html += drawerTokenComposition(anatomy.segments);
  const axis = kind === 'client' ? 'model' : 'client';
  const linked = relatedBreakdown(overview, kind, item).slice(0, 8);
  const relatedIds = new Set((axis === 'model' ? overview.models : overview.tools).map(row => row.id));
  html += drawerUsageBreakdown('dashboard.stack.' + axis, linked, item.tokens, { relatedKind: axis, relatedIds });
  const sessions = modelApi.attributionSessions(overview, kind, item.id).slice(0, 6).map(row =>
    `<button type="button" class="dash-related-session" data-related-session="${escapeHtml(row.key)}">`
    + `<span class="dash-bd-name-text">${escapeHtml(row.title)}</span><span class="dash-bd-val">${escapeHtml(formatCompact(row.tokens))}</span></button>`
  ).join('');
  html += drawerRelatedSection('dashboard.breakdown.sessions', sessions);
  els.drawerTitle.textContent = item.label;
  els.drawerSubtitle.textContent = t('dashboard.stack.' + kind);
  if (els.drawerIcon && item.iconClass) els.drawerIcon.className = `dash-drawer-icon row-icon ${item.iconClass}`;
  if (patchDashboardMarkup(els.drawerBody, html)) applySwatchColors(els.drawerBody);
}

function drawerRelatedSection(key, body, switcher = '') {
  return body
    ? `<div class="dash-drawer-related"><div class="dash-drawer-section-title">${escapeHtml(t(key))}${switcher}</div>${body}</div>` : '';
}

function drawerUsageBreakdown(key, rows, total, { workspaceAxis, relatedKind, relatedIds } = {}) {
  if (!rows.length || !(total > 0)) return '';
  const items = rows.map(row => {
    const share = row.tokens / total;
    const linkable = relatedKind && relatedIds?.has(row.id);
    const content = breakdownRowContent({
      label: row.label || row.id,
      icon: linkable ? '' : usageRowIcon(row),
      color: row.deviceKind ? 'currentColor' : displayColor(row.color),
      width: share.toFixed(4), value: formatCompact(row.tokens), share: shareText(share)
    });
    return linkable
      ? `<button type="button" class="dash-bd-row" data-related-kind="${relatedKind}" data-related-id="${escapeHtml(row.id)}">${content}</button>`
      : `<div class="dash-bd-row">${content}</div>`;
  }).join('');
  const switcher = workspaceAxis
    ? '<div class="seg seg--sm" role="group" aria-label="' + escapeHtml(t(key)) + '">'
      + segmentButtonsHtml(['client', 'model'], workspaceAxis, 'workspace-axis', 'dashboard.stack.') + '</div>'
    : '';
  return drawerRelatedSection(key, items, switcher);
}

function machineUsageHtml(m) {
  let html = drawerUsageSummary(
    formatAccountingValue(m.accountingStatus, formatCompact(m.tokens)),
    formatAccountingValue(m.accountingStatus, formatCost(m.cost, m.unpricedTokens)), [
      [t('dashboard.work.sessions'), String(m.sessionCount)],
      m.liveTokPerSec > 0
        ? [t('dashboard.hero.liveRate'), `${Math.round(m.liveTokPerSec)} tok/s`]
        : [t('dashboard.work.running'), String(m.activeSessionCount)]
    ]);
  if (m.accountingStatus === 'unavailable') return html;
  const period = m.periodData;
  if (period?.totalTokens === m.tokens && (period.capabilities?.tokenComponents || period.inputTokens != null
    || period.cacheReadTokens || period.cacheWriteTokens || period.outputTokens)) {
    const anatomy = modelApi.computeTokenAnatomy(period);
    if (anatomy.totalTokens > anatomy.unclassified) html += drawerTokenComposition(anatomy.segments);
  }
  const tools = period?.clients ? modelApi.buildToolRows(period, [], m.tokens) : m.topClients || [];
  return html + drawerUsageBreakdown('dashboard.stack.client', tools.filter(row => row.tokens > 0), m.tokens);
}

function workspaceUsageHtml(ws) {
  const devices = workspaceDeviceRows(ws, state.overview?.fleet?.machines);
  const axis = state.drawer?.workspaceAxis || 'client';
  const rows = axis === 'model' ? modelApi.workspaceModelRows(ws, state.overview.sessions) : workspaceToolRows(ws);
  const missing = ws.tokens - rows.reduce((sum, row) => sum + row.tokens, 0);
  if (missing > 0) rows.push({
    label: t(axis === 'model' ? 'projects.unknownModel' : 'projects.unknownTool'), tokens: missing, color: 'var(--muted)'
  });
  const anatomy = modelApi.computeWorkspaceAnatomy(ws, state.overview.sessions);
  return drawerUsageSummary(formatCompact(ws.tokens), formatCost(ws.cost, ws.unpricedTokens), [
    [t('dashboard.breakdown.tokenShare'), ws.share != null ? shareText(ws.share) : null],
    [t('dashboard.hero.cacheHit'), anatomy?.cacheHitRate != null ? formatHeroPercent(anatomy.cacheHitRate) : null]
  ]) + drawerTokenComposition(anatomy?.segments)
    + drawerUsageBreakdown('dashboard.breakdown.title', rows, ws.tokens, { workspaceAxis: axis })
    + drawerUsageBreakdown('dashboard.work.devices', devices, ws.tokens);
}

function renderUsageDrawer(kind, item) {
  const machine = kind === 'machine';
  if (!machine) state.drawer.workspace = item;
  els.drawerTitle.textContent = item.isGeneral ? t('dashboard.topology.generalWorkspace') : item.name;
  els.drawerSubtitle.textContent = machine ? item.platformLabel || item.deviceId : t('dashboard.work.workspaces');
  if (els.drawerIcon) els.drawerIcon.className = machine
    ? `dash-drawer-icon device-kind-icon device-kind-${item.deviceKind}` : 'dash-drawer-icon row-icon row-icon-project';
  const html = machine ? machineUsageHtml(item) : workspaceUsageHtml(item);
  if (patchDashboardMarkup(els.drawerBody, html)) applySwatchColors(els.drawerBody);
}

function openDrawer(payload) {
  state.subscriptionColorPicker?.close();
  // Moving to another record inside the drawer keeps the control it came from.
  if (payload.kind === 'subscription') {
    payload = { ...payload, opener: subscriptionDrawerOpener() || (state.drawer?.kind === 'subscription' ? state.drawer.opener : null) };
  }
  state.drawer = payload;
  const token = ++drawerRequestToken;
  if (!els.drawer) return;

  els.drawer.dataset.kind = payload.kind;
  els.drawerScrim?.classList.remove('hidden');
  if (typeof els.drawer.showPopover === 'function' && !els.drawer.matches?.(':popover-open')) {
    try { els.drawer.showPopover(); } catch (_) {}
  }
  if (els.drawerIcon) {
    els.drawerIcon.className = 'dash-drawer-icon hidden';
    els.drawerIcon.style.color = '';
  }

  if (payload.kind === 'subscription' && typeof window !== 'undefined' && window.TokenMonitorDashboardSubscriptionsDrawer) {
    state.subscriptionColorPicker ??= window.TokenMonitorAppearanceColorPicker.create({ document, window, t });
    const subsCtrl = getDashboardSubscriptions();
    const sub = payload.id ? subsCtrl?.getList?.().find((e) => e.id === payload.id) : null;
    els.drawerTitle.textContent = sub
      ? window.TokenMonitorSubscriptionText.serviceLabel(sub, t)
      : t('settings.subscriptions.add');
    els.drawerSubtitle.textContent = sub
      ? ((window.TokenMonitorSubscriptionDisplay.currentPeriod(sub, window.TokenMonitorSubscriptionDisplay.todayString()) || sub).planName
        || t(sub.kind === 'topup' ? 'settings.subscriptions.kindTopUp' : 'settings.subscriptions.kindSubscription'))
      : t('dashboard.tab.subscriptions');
    window.TokenMonitorDashboardSubscriptionsDrawer.renderDrawer(els.drawerBody, payload, {
      t,
      colorPicker: state.subscriptionColorPicker,
      currencyApi,
      brandColors: BRAND_VENDOR_COLORS,
      getLocale: () => state.locale,
      getSettings: () => state.settings,
      getList: () => subsCtrl.getList(),
      getAccountChoices: () => subsCtrl.getAccountChoices(),
      saveList: (nextList, base) => subsCtrl.saveList(nextList, base),
      openSubscriptionDrawer: (nextPayload) => openDrawer({ kind: 'subscription', ...nextPayload }),
      prefersReducedMotion,
      closeDrawer
    });
    return;
  }

  const usage = payload.kind === 'machine' || payload.kind === 'workspace';
  if (usage || payload.kind === 'client' || payload.kind === 'model') {
    // Sessions and days replace the body directly. Retire the previous DOM
    // snapshot on open, while keeping it for live updates of the same drawer.
    rendererDom.clear(els.drawerBody);
    renderedMarkup.delete(els.drawerBody);
    if (usage) renderUsageDrawer(payload.kind, payload.machine || payload.workspace);
    else renderAttributionDrawer(payload.kind, payload.item);
    els.drawerBody.scrollTop = 0;
    return;
  }

  if (payload.kind === 'day') {
    const day = payload.day;
    els.drawerTitle.textContent = longDate(day.date);
    els.drawerSubtitle.textContent = day.date;
    const axis = payload.axis || 'client';
    const breakdown = Object.entries(modelApi.trendSeriesMap(day.raw, axis))
      .map(([id, v]) => ({
        label: axis === 'model' ? id : modelApi.clientDisplayLabel(id),
        tokens: Number(v?.tokens || 0),
        color: axis === 'model' ? charts.modelColor(id) : (Object.hasOwn(charts.clientColors, id) ? charts.clientColors[id] : charts.clientColors.default)
      }))
      .filter((c) => c.tokens > 0)
      .sort((a, b) => b.tokens - a.tokens);
    const breakdownHtml = breakdown.map((c) =>
      `<div class="dash-bd-row"><span class="dash-bd-name"><span class="dash-bd-swatch" data-c="${displayColor(c.color)}"></span><span class="dash-bd-name-text">${escapeHtml(c.label)}</span></span><div class="dash-bd-bar-bg"><div class="dash-bd-bar-fill" data-w="${(day.tokens > 0 ? c.tokens / day.tokens : 0).toFixed(4)}" data-c="${displayColor(c.color)}"></div></div><span class="dash-bd-val">${escapeHtml(formatCompact(c.tokens))}</span><span class="dash-bd-pct"></span></div>`
    ).join('');
    els.drawerBody.innerHTML = drawerStatGrid([
      [t('dashboard.hero.tokens'), formatCompact(day.tokens)],
      [t('dashboard.hero.cost'), formatCost(day.cost, day.unpricedTokens)]
    ]) + (breakdownHtml ? `<div><div class="dash-drawer-section-title">${escapeHtml(t(axis === 'model' ? 'dashboard.stack.model' : 'dashboard.stack.client'))}</div>${breakdownHtml}</div>` : '');
    applySwatchColors(els.drawerBody);
    return;
  }

  if (payload.kind === 'session') {
    const s = payload.session;
    const isGroupSession = Boolean(s.sessionGroup && Array.isArray(s.groupRows) && s.groupRows.length > 0);
    const ownershipPeriodKey = s.sourcePeriodKey || (s.resumedFromPriorPeriod ? 'month' : state.periodKey);
    const isSyncedPeriodSession = !isGroupSession
      && s.isNativeLocal !== true
      && (typeof isSyncedSessionPeriodKey === 'function' ? isSyncedSessionPeriodKey(ownershipPeriodKey) : (ownershipPeriodKey === 'today' || ownershipPeriodKey === 'month'))
      && isSyncedStatsContext(state.stats, state.settings, state.statsMode);
    const syncedPeriodNeedsPaging = isSyncedPeriodSession
      && (ownershipPeriodKey === 'today' || ownershipPeriodKey === 'month')
      && state.stats?.sessionDetailsOmitted?.[ownershipPeriodKey] > 0;
    const syncedDerivedNeedsLoad = isSyncedPeriodSession
      && typeof isSyncedDerivedPeriod === 'function'
      && isSyncedDerivedPeriod(ownershipPeriodKey)
      && Boolean(typeof syncedSessionPagesKeyFor === 'function' && syncedSessionPagesKeyFor(state.stats, ownershipPeriodKey));
    const allTimeOwnership = isSyncedPeriodSession && ownershipPeriodKey === 'allTime';
    const ownershipPending = allTimeOwnership
      ? !allTimeSessions?.current()
      : (syncedPeriodNeedsPaging || syncedDerivedNeedsLoad) && !isSyncedSessionPagesLoaded(state.stats, ownershipPeriodKey);
    const snapshotMismatch = s.snapshotId != null && state.stats?.snapshot && (
      s.snapshotId !== state.stats.snapshot.id
      || s.snapshotSource !== state.stats.snapshot.source
    );
    let effectiveSession = s;
    if (syncedPeriodNeedsPaging && !ownershipPending) {
      const sessionKey = s.key || `${s.client}:${s.sessionId}`;
      const pagedSession = resolvedSyncedPageSession(state.stats, ownershipPeriodKey, sessionKey);
      effectiveSession = reconcileSyncedSessionOwnership(s, pagedSession, { allowAdoptUnowned: true }).session;
    } else if (isSyncedPeriodSession && !syncedPeriodNeedsPaging && !ownershipPending && (allTimeOwnership || Boolean(payload.returnToGroup) || snapshotMismatch)) {
      const sessionKey = s.key || `${s.client}:${s.sessionId}`;
      const currentSessions = state.stats?.periods?.[ownershipPeriodKey]?.sessions;
      const currentSession = currentSessions && Object.hasOwn(currentSessions, sessionKey)
        ? currentSessions[sessionKey]
        : null;
      effectiveSession = reconcileSyncedSessionOwnership(s, currentSession, { allowAdoptUnowned: syncedDerivedNeedsLoad || allTimeOwnership }).session;
    } else if (!ownershipPending && (s.sourceDevice?.ambiguous === true || (s.sourceDevice && !s.sourceDevice.deviceId))) {
      effectiveSession = { ...s, deviceName: '' };
    }

    const subtitleDevice = effectiveSession.sourceDevice?.ambiguous === true
      || (effectiveSession.sourceDevice && !effectiveSession.sourceDevice.deviceId)
      ? ''
      : (effectiveSession.deviceName || effectiveSession.sourceDevice?.name);
    const groupBadge = isGroupSession && typeof sessionGroupBadgeLabel === 'function'
      ? sessionGroupBadgeLabel(effectiveSession)
      : '';
    els.drawerTitle.textContent = effectiveSession.title;
    els.drawerSubtitle.textContent = [!effectiveSession.backgroundReview && effectiveSession.clientLabel, effectiveSession.projectLabel, groupBadge, subtitleDevice].filter(Boolean).join(' · ');
    if (els.drawerIcon && effectiveSession.iconClass) {
      els.drawerIcon.className = `dash-drawer-icon row-icon ${effectiveSession.iconClass}`;
    }
    const backHtml = payload.returnToGroup
      ? `<button type="button" class="dash-drawer-back" data-drawer-back="true">← ${escapeHtml(payload.returnToGroup.title || payload.returnToGroup.projectLabel || payload.returnToGroup.clientLabel || '')}</button>`
      : '';
    const baseGrid = backHtml + drawerUsageSummary(
      formatCompact(effectiveSession.totalTokens), formatCost(effectiveSession.costUsd, effectiveSession.unpricedTokens), [
        [t('dashboard.sessions.context'), effectiveSession.context ? `${effectiveSession.context.percentUsed}%` : null],
        [t('dashboard.sessions.cacheWarm'), effectiveSession.promptCache
          ? t('dashboard.sessions.cacheRemaining', { minutes: effectiveSession.promptCache.minutes }) : null]
      ]
    );

    if (isGroupSession) {
      state.drawer = {
        ...payload,
        session: effectiveSession,
        groupMembers: effectiveSession.groupRows,
        rawGroupSession: effectiveSession,
        pendingOwnershipDetail: false,
        detailRequested: false
      };
      const anatomy = modelApi.computeSessionGroupAnatomy(effectiveSession);
      els.drawerBody.innerHTML = baseGrid + drawerTokenComposition(anatomy?.segments) + drawerGroupMembers(effectiveSession);
      els.drawerBody.scrollTop = payload.groupScrollTop ?? 0;
      if (typeof applySwatchColors === 'function') applySwatchColors(els.drawerBody);
      return;
    }

    els.drawerBody.innerHTML = baseGrid;
    els.drawerBody.scrollTop = 0;
    const baseDrawer = {
      ...payload,
      session: effectiveSession,
      pendingOwnershipDetail: false,
      detailRequested: false,
      detailPeriodKey: ownershipPeriodKey,
      detailSource: state.stats?.snapshot?.source ?? null,
      detailSourceGen: statsSourceGeneration,
      detailToken: token,
      detailBaseGrid: baseGrid
    };
    state.drawer = baseDrawer;

    if (!isRemoteSession(effectiveSession)) {
      if (ownershipPending) {
        state.drawer = {
          ...baseDrawer,
          pendingOwnershipDetail: true
        };
        if (allTimeOwnership) allTimeSessions?.ensure();
        else ensureSyncedSessionPages(ownershipPeriodKey);
      } else {
        state.drawer = {
          ...baseDrawer,
          detailRequested: true
        };
        loadSessionDrawerDetail(effectiveSession, token, baseGrid);
      }
    }
  }
}

function refreshActiveHover() {
  const isOpen = els.tooltip.matches?.(':popover-open') || !els.tooltip.classList?.contains('hidden');
  if (!activeHover || (!isOpen && activeHover.kind !== 'topo')) return;
  if (activeHover.kind === 'heat' && activeHover.date) {
    const day = state.dayMap?.get(activeHover.date);
    const hit = findByDataset(els.heatmap, '.heat[data-d], .iso-col[data-d]', (el) => el.getAttribute('data-d') === activeHover.date);
    if (hit) {
      hit.setAttribute('data-active', 'true');
      const anchor = hit.querySelector('.iso-face-top') || hit;
      showHeatTooltip(activeHover.date, day, anchor);
    } else hideTooltip();
  } else if (activeHover.kind === 'anatomy') {
    showHeroAnatomyTooltip();
  } else if (activeHover.kind === 'subscriptions') {
    if (state.tab !== 'subscriptions' || !getDashboardSubscriptions()?.refreshTooltip()) hideTooltip();
  } else if (activeHover.kind === 'ribbon' && activeHover.id) {
    const seg = findByDataset(els.heroRibbon, '.dash-ribbon-seg[data-tip-id]', (el) => el.getAttribute('data-tip-id') === activeHover.id);
    if (seg) showRibbonTooltip(seg);
    else hideTooltip();
  } else if (activeHover.kind === 'topo' && state.stageView === 'flow') {
    const node = findByDataset(
      els.topology,
      '.topo-node[data-topo-kind]',
      (el) => el.dataset.topoKind === activeHover.nodeKind && el.dataset.topoId === activeHover.nodeId
    );
    if (node) {
      applyTopologyFocus(activeHover.nodeKind, activeHover.nodeId);
      if (isOpen && activeHover.timer == null) showTopologyTooltip(activeHover.nodeKind, activeHover.nodeId, node);
    } else {
      clearTopologyFocus();
      hideTooltip();
    }
  } else if (activeHover.kind === 'velocity') {
    const row = findByDataset(els.velocityModels, '.dash-velocity-model[data-model]', (el) => el.dataset.model === activeHover.model);
    if (row) showVelocityModelTooltip(row);
    else hideTooltip();
  } else if (activeHover.kind === 'trend' && state.chartKind === activeHover.chartKind) {
    const candles = state.chartKind === 'candle';
    const entries = candles ? state.chartModel?.candles : state.chartModel?.bars;
    const index = entries?.findIndex(entry => (candles ? entry.key : entry.label) === activeHover.key) ?? -1;
    const hit = index >= 0 ? els.chart.querySelector(`.bar-hover[data-i="${index}"]`) : null;
    if (hit) (candles ? showCandleTooltip : showBarTooltip)(entries[index], activeHover.point);
    else hideTooltip();
  }
}

let localSessionActivity = null;
let latestBaseStats = null;
let latestAcceptedSnapshot = null;
let statsPushSeq = 0;
let statsSourceGeneration = 0;
const syncedSessionPagesByPeriod = new Map();
const syncedSessionPagesRequests = new Map();

function applyLocalSessionActivity(stats) {
  const incoming = localSessionActivity;
  if (!stats || !incoming || !sessionActivityProjectionApi?.applyActivityPatch) return stats;
  if (incoming.snapshot?.id !== stats.snapshot?.id
    || incoming.snapshot?.source !== stats.snapshot?.source) {
    return stats;
  }
  let patch = incoming.patch;
  if (state.settings?.sessionTitlesEnabled === false && patch?.nativeSessions && sessionTitleDisplayApi?.withoutSessionTitles) {
    const redactedNative = Object.fromEntries(
      Object.entries(patch.nativeSessions).map(([periodName, sessions]) => [
        periodName,
        sessionTitleDisplayApi.withoutSessionTitles(sessions)
      ])
    );
    patch = { ...patch, nativeSessions: redactedNative };
  }
  const patched = sessionActivityProjectionApi.applyActivityPatch(stats, patch);
  if (state.settings?.sessionTitlesEnabled === false && sessionTitleDisplayApi?.withoutSessionTitleStats) {
    return sessionTitleDisplayApi.withoutSessionTitleStats(patched);
  }
  return patched;
}

function isSyncedDerivedPeriod(periodKey) {
  return Boolean(typeof fixedPeriodRangesApi !== 'undefined' && fixedPeriodRangesApi?.isDerived?.(periodKey));
}

function isSyncedSessionPeriodKey(periodKey) {
  return periodKey === 'today' || periodKey === 'month' || periodKey === 'allTime' || isSyncedDerivedPeriod(periodKey);
}

function syncedPeriodCalendarKey(stats, periodKey, now = Date.now()) {
  const devices = (stats.devices || []).map(device => [
    String(device.deviceId || device.id || ''),
    fixedPeriodRangesApi.deviceDayState(device, { now })?.currentKey
      || (Date.parse(device.periodWindows?.today?.endsAt || '') <= now ? '' : device.periodWindows?.today?.key || '')
  ]);
  return JSON.stringify([stats.snapshot?.source, periodKey, fixedPeriodRangesApi.localDayKey(now), devices.sort()]);
}

function syncedSessionPagesRevisionsKey(stats, periodKey) {
  if (!stats?.snapshot) return '';
  const revisions = stats.fixedRangeRevisions || {};
  if (!Object.keys(revisions).length && !stats.localFixedRangeRevision) return '';
  if (isSyncedDerivedPeriod(periodKey)) {
    const dayKeys = (stats.devices || []).map((d) => {
      const id = String(d?.deviceId || d?.id || '');
      const hasRev = Object.hasOwn(revisions, id) && Boolean(revisions[id]);
      return [id, hasRev ? '' : (d?.updatedAt || '')];
    });
    return JSON.stringify([
      stats.snapshot.source,
      periodKey,
      Object.entries(revisions).sort(),
      stats.localFixedRangeRevision || '',
      stats.deviceHistoryRevision || '',
      dayKeys.sort(),
      syncedPeriodCalendarKey(stats, periodKey),
      state.settings?.sessionTitlesEnabled !== false,
      state.settings?.syncWeekStartsOn || ''
    ]);
  }
  const now = Date.now();
  const expiredDevices = (stats.devices || [])
    .filter(device => typeof modelApi !== 'undefined' && modelApi?.isDevicePeriodExpired?.(device, periodKey, now))
    .map(device => String(device.deviceId || device.id || ''))
    .sort();
  return JSON.stringify([
    stats.snapshot.source,
    periodKey,
    Object.entries(revisions).sort(),
    stats.localFixedRangeRevision || '',
    expiredDevices
  ]);
}

function syncedSessionPagesKeyFor(stats, periodKey) {
  const derived = isSyncedDerivedPeriod(periodKey);
  if (!derived && periodKey !== 'today' && periodKey !== 'month') return '';
  if (!stats?.snapshot) return '';
  if (!derived && !(stats?.sessionDetailsOmitted?.[periodKey] > 0)) return '';
  const activeMode = String(stats?.mode || state.statsMode || '').trim();
  const hasDevices = Array.isArray(stats?.devices) && stats.devices.length > 0;
  if (activeMode === 'local' || (!activeMode && !hasDevices && state.settings?.hubMode === 'local')) return '';
  const revisionsKey = syncedSessionPagesRevisionsKey(stats, periodKey);
  if (!revisionsKey) return '';
  return derived ? revisionsKey : `${stats.snapshot.id}:${revisionsKey}`;
}

function isSyncedSessionPagesLoaded(stats = state.stats, periodKey = state.periodKey) {
  const key = syncedSessionPagesKeyFor(stats, periodKey);
  const entry = syncedSessionPagesByPeriod.get(periodKey);
  if (!key || entry?.key !== key) return false;
  return !entry.derived || entry.detailsAvailable
    || (state.selectedDeviceId !== 'all' && entry.detailDeviceIds?.includes(state.selectedDeviceId) === true);
}

let renderedFixedCalendar = null;

function revalidateSyncedPeriodOnRender() {
  const periodKey = state.periodKey;
  const stats = latestBaseStats;
  if (!isSyncedDerivedPeriod(periodKey)) {
    renderedFixedCalendar = null;
    const entry = syncedSessionPagesByPeriod.get(periodKey);
    if (stats && entry && entry.revisionsKey !== syncedSessionPagesRevisionsKey(stats, periodKey)) {
      const base = allTimeSessions ? allTimeSessions.attach(stats) : stats;
      state.stats = applyLocalSessionActivity(attachSyncedSessionPages(base));
      ensureSyncedSessionPages();
    }
    return 0;
  }
  const now = Date.now();
  const midnight = new Date(now);
  midnight.setHours(24, 0, 0, 0);
  let deadline = midnight.getTime();
  const previous = renderedFixedCalendar;
  if (!isSyncedStatsContext(stats)) {
    const calendarKey = fixedPeriodRangesApi.localDayKey(now);
    renderedFixedCalendar = { periodKey, calendarKey, local: true };
    if (previous?.local && previous.periodKey === periodKey && previous.calendarKey !== calendarKey
      && (state.drawer?.kind === 'session' || state.drawer?.kind === 'workspace')) {
      closeDrawer({ restoreFocus: false });
    }
    return deadline;
  }
  const calendarKey = stats ? syncedPeriodCalendarKey(stats, periodKey, now) : '';
  const source = stats?.snapshot?.source;
  renderedFixedCalendar = { periodKey, source, calendarKey };
  const entry = syncedSessionPagesByPeriod.get(periodKey);
  const calendarChanged = previous?.periodKey === periodKey && !previous.local
    && previous.source === source && previous.calendarKey !== calendarKey;
  if (stats && (calendarChanged || (entry?.derived && entry.calendarKey !== calendarKey))) {
    const base = allTimeSessions ? allTimeSessions.attach(stats) : stats;
    state.stats = applyLocalSessionActivity(attachSyncedSessionPages(base));
    if (state.drawer?.kind === 'session' || state.drawer?.kind === 'workspace') closeDrawer({ restoreFocus: false });
    ensureSyncedSessionPages();
  }

  const devices = fixedPeriodRangesApi.joinDeviceHistorySources(state.history?.deviceHistories, stats?.devices);
  for (const device of devices) {
    const endsAt = fixedPeriodRangesApi.nextDeviceDayBoundary(device, now);
    if (endsAt > now && endsAt < deadline) deadline = endsAt;
  }
  return deadline;
}

function resolvedSyncedPageSession(stats, periodKey, sessionKey) {
  if (!sessionKey || !isSyncedSessionPagesLoaded(stats, periodKey)) return null;
  const entry = syncedSessionPagesByPeriod.get(periodKey);
  if (!entry?.sessions || !Object.hasOwn(entry.sessions, sessionKey)) return null;
  return entry.sessions[sessionKey] || null;
}

function attachSyncedSessionPages(stats) {
  if (!stats?.snapshot || !syncedSessionPagesByPeriod.size) return stats;
  let nextStats = stats;
  for (const [periodKey, entry] of [...syncedSessionPagesByPeriod.entries()]) {
    const revisionsKey = syncedSessionPagesRevisionsKey(stats, periodKey);
    if (entry?.derived === true) {
      // Keep the last available projection during a refresh of the same calendar range.
      // The exact revision check still blocks transcript reads while ownership is pending.
      if (!revisionsKey || (entry.devicesOnly && entry.revisionsKey !== revisionsKey)
        || entry.calendarKey !== syncedPeriodCalendarKey(stats, periodKey)) {
        syncedSessionPagesByPeriod.delete(periodKey);
        continue;
      }
      const rawPeriod = entry.period;
      if (!rawPeriod || typeof rawPeriod !== 'object') continue;
      const attachedSessions = state.settings?.sessionTitlesEnabled === false && sessionTitleDisplayApi?.withoutSessionTitles && rawPeriod.sessions
        ? sessionTitleDisplayApi.withoutSessionTitles(rawPeriod.sessions)
        : rawPeriod.sessions;
      const attachedPeriod = attachedSessions === rawPeriod.sessions
        ? rawPeriod
        : { ...rawPeriod, sessions: attachedSessions };
      const devPeriodsById = new Map(
        (entry.devices || []).map((d) => [String(d?.deviceId || d?.id || '').trim(), d?.period || null])
      );
      const nextDevices = devPeriodsById.size > 0 && Array.isArray(nextStats.devices)
        ? nextStats.devices.map((dev) => {
            const devId = String(dev?.deviceId || dev?.id || '').trim();
            const devPeriod = devPeriodsById.get(devId);
            return devPeriod
              ? { ...dev, periods: { ...(dev.periods || {}), [periodKey]: devPeriod } }
              : dev;
          })
        : nextStats.devices;
      nextStats = {
        ...nextStats,
        ...(nextDevices !== nextStats.devices ? { devices: nextDevices } : {}),
        ...(entry.devicesOnly ? {
          syncedFixedPeriodDeviceSessions: {
            ...nextStats.syncedFixedPeriodDeviceSessions, [periodKey]: attachedSessions
          }
        } : {
          periods: { ...nextStats.periods, [periodKey]: attachedPeriod }
        }),
        syncedFixedPeriodDeviceWindows: {
          ...(nextStats.syncedFixedPeriodDeviceWindows || {}),
          [periodKey]: Object.fromEntries(entry.devices.filter(device => device.range)
            .map(device => [device.deviceId, device.range]))
        },
        syncedFixedPeriodDetailDeviceIds: {
          ...nextStats.syncedFixedPeriodDetailDeviceIds,
          [periodKey]: entry.revisionsKey === revisionsKey ? entry.detailDeviceIds : []
        },
        syncedFixedPeriodDetailsAvailable: {
          ...(nextStats.syncedFixedPeriodDetailsAvailable || {}),
          [periodKey]: entry.detailsAvailable === true
        },
        ...(entry.range ? {
          nativeRangeWindows: {
            ...(nextStats.nativeRangeWindows || {}),
            [periodKey]: entry.range
          }
        } : {})
      };
      continue;
    }
    if (!(stats.sessionDetailsOmitted?.[periodKey] > 0) || !revisionsKey || entry.revisionsKey !== revisionsKey) {
      syncedSessionPagesByPeriod.delete(periodKey);
      continue;
    }
    const period = nextStats.periods?.[periodKey];
    if (!period || typeof period !== 'object') continue;
    const paged = state.settings?.sessionTitlesEnabled === false && sessionTitleDisplayApi?.withoutSessionTitles
      ? sessionTitleDisplayApi.withoutSessionTitles(entry.sessions)
      : entry.sessions;
    if (!paged || typeof paged !== 'object') continue;
    const inlineSessions = period.sessions || {};
    const mergedSessions = {};
    for (const [sessionKey, pagedSession] of Object.entries(paged)) {
      const inlineSession = inlineSessions[sessionKey];
      const sourceDevice = pagedSession?.sourceDevice?.ambiguous === true
        ? pagedSession.sourceDevice
        : (inlineSession?.sourceDevice?.ambiguous === true
          ? inlineSession.sourceDevice
          : (pagedSession?.sourceDevice || null));
      mergedSessions[sessionKey] = {
        ...(inlineSession || {}),
        ...pagedSession,
        sourceDevice
      };
    }
    nextStats = {
      ...nextStats,
      periods: {
        ...nextStats.periods,
        [periodKey]: {
          ...period,
          sessions: mergedSessions
        }
      }
    };
  }
  return nextStats;
}

function syncOpenSessionDrawer(periodKey, periodSessions, snapshot) {
  if (state.drawer?.kind !== 'session'
    || state.drawer.session?.sessionGroup
    || state.drawer.session?.isNativeLocal === true
    || !isSyncedSessionPeriodKey(periodKey)
    || state.drawer.detailPeriodKey !== periodKey
    || state.drawer.detailSourceGen !== statsSourceGeneration
    || (state.drawer.detailSource != null && state.drawer.detailSource !== snapshot?.source)
    || (typeof drawerRequestToken === 'number' && state.drawer.detailToken !== drawerRequestToken)) {
    return;
  }
  const syncedContext = typeof isSyncedStatsContext === 'function'
    ? isSyncedStatsContext(state.stats, state.settings, state.statsMode)
    : false;
  if (state.drawer.pendingOwnershipDetail !== true && !syncedContext) {
    return;
  }
  const prevSession = state.drawer.session;
  const sessionKey = prevSession.key || `${prevSession.client}:${prevSession.sessionId}`;
  const mergedEntry = state.stats?.periods?.[periodKey]?.sessions?.[sessionKey];
  const displayedSession = mergedEntry?.sourceDevice?.ambiguous === true
    ? { ...prevSession, sourceDevice: mergedEntry.sourceDevice }
    : prevSession;
  const rawEntry = periodSessions && Object.hasOwn(periodSessions, sessionKey)
    ? periodSessions[sessionKey]
    : null;
  const wasPending = state.drawer.pendingOwnershipDetail === true;
  const { session: resolvedSession } = reconcileSyncedSessionOwnership(displayedSession, rawEntry, {
    allowAdoptUnowned: wasPending
  });
  const displayDevice = resolvedSession.sourceDevice?.ambiguous === true
    || (resolvedSession.sourceDevice && !resolvedSession.sourceDevice.deviceId)
    ? ''
    : (resolvedSession.deviceName || resolvedSession.sourceDevice?.name || '');
  if (typeof els !== 'undefined' && els?.drawerSubtitle) {
    els.drawerSubtitle.textContent = [
      resolvedSession.clientLabel,
      resolvedSession.projectLabel,
      displayDevice
    ].filter(Boolean).join(' · ');
  }
  const omissionsUnresolved = typeof hasUnresolvedSyncedOmissions === 'function'
    ? hasUnresolvedSyncedOmissions(state.stats, periodKey)
    : false;
  const stillConfirmedLocal = typeof isRemoteSession === 'function'
    && !isRemoteSession(resolvedSession)
    && !omissionsUnresolved;
  if (!stillConfirmedLocal) {
    if (state.drawer.detailRequested === true) {
      if (typeof drawerRequestToken === 'number') drawerRequestToken += 1;
      if (typeof els !== 'undefined' && els?.drawerBody && typeof state.drawer.detailBaseGrid === 'string') {
        els.drawerBody.innerHTML = state.drawer.detailBaseGrid;
      }
    }
    state.drawer = {
      ...state.drawer,
      session: resolvedSession,
      pendingOwnershipDetail: false,
      detailRequested: false,
      detailToken: typeof drawerRequestToken === 'number' ? drawerRequestToken : state.drawer.detailToken
    };
  } else if (wasPending && typeof loadSessionDrawerDetail === 'function') {
    state.drawer = {
      ...state.drawer,
      session: resolvedSession,
      pendingOwnershipDetail: false,
      detailRequested: true,
      detailToken: typeof drawerRequestToken === 'number' ? drawerRequestToken : state.drawer.detailToken
    };
    loadSessionDrawerDetail(resolvedSession, drawerRequestToken, state.drawer.detailBaseGrid);
  } else {
    state.drawer = {
      ...state.drawer,
      session: resolvedSession,
      pendingOwnershipDetail: false
    };
  }
}

function ensureSyncedSessionPages(targetPeriodKey = state.periodKey) {
  if (typeof window.tokenMonitor?.getSyncedFixedPeriod !== 'function') return;
  const snapshot = state.stats?.snapshot;
  const periodKey = targetPeriodKey;
  const derived = isSyncedDerivedPeriod(periodKey);
  const key = syncedSessionPagesKeyFor(state.stats, periodKey);
  const revisionsKey = syncedSessionPagesRevisionsKey(state.stats, periodKey);
  if (!key || !revisionsKey || !snapshot) return;
  const existing = syncedSessionPagesByPeriod.get(periodKey);
  if (existing?.key === key && (!derived || existing.detailsAvailable)) return;
  const calendarKey = derived ? syncedPeriodCalendarKey(state.stats, periodKey) : '';
  const pending = syncedSessionPagesRequests.get(periodKey);
  if (pending && (pending.key === key || (derived && pending.calendarKey === calendarKey))) return;
  const request = { key, calendarKey };
  syncedSessionPagesRequests.set(periodKey, request);
  void Promise.resolve()
    .then(() => window.tokenMonitor.getSyncedFixedPeriod(snapshot.id, snapshot.source, periodKey, { includeDevicePeriods: derived }))
    .catch(() => null)
    .then((result) => {
      if (syncedSessionPagesRequests.get(periodKey) !== request) return;
      syncedSessionPagesRequests.delete(periodKey);
      if (syncedSessionPagesKeyFor(state.stats, periodKey) !== key) {
        if (state.periodKey === periodKey) ensureSyncedSessionPages();
        return;
      }
      const devicesOnly = result?.status === 'devicesOnly';
      if (derived && result?.period && (result.status === 'ready' || devicesOnly)) {
        // Preserve a complete projection through a temporary failure. Partial totals
        // are still useful on a cold load, and the next refresh can retry this revision.
        if (result.detailsAvailable !== true && existing?.detailsAvailable && existing.calendarKey === calendarKey) return;
        syncedSessionPagesByPeriod.set(periodKey, {
          key,
          revisionsKey,
          derived: true,
          devicesOnly,
          detailDeviceIds: result.detailDeviceIds,
          calendarKey,
          snapshot: { id: snapshot.id, source: snapshot.source },
          period: result.period,
          devices: Array.isArray(result.devices) ? result.devices : [],
          range: result.range || null,
          detailsAvailable: result.detailsAvailable === true,
          sessions: result.period.sessions || {}
        });
        const base = latestBaseStats || state.stats;
        const attached = attachSyncedSessionPages(allTimeSessions ? allTimeSessions.attach(base) : base);
        state.stats = applyLocalSessionActivity(attached);
        state.motion = 'update';
        render();
        if (isSyncedSessionPagesLoaded(state.stats, periodKey)) syncOpenSessionDrawer(periodKey, result.period.sessions || null, snapshot);
      } else if (!derived && result?.detailsAvailable && result?.period?.sessions) {
        syncedSessionPagesByPeriod.set(periodKey, {
          key,
          revisionsKey,
          snapshot: { id: snapshot.id, source: snapshot.source },
          sessions: result.period.sessions
        });
        const base = latestBaseStats || state.stats;
        const attached = attachSyncedSessionPages(allTimeSessions ? allTimeSessions.attach(base) : base);
        state.stats = applyLocalSessionActivity(attached);
        state.motion = 'update';
        render();
        syncOpenSessionDrawer(periodKey, result.period.sessions, snapshot);
      }
    });
}

const allTimeSessions = allTimeSessionsApi?.createAllTimeSessionsLoader
  ? allTimeSessionsApi.createAllTimeSessionsLoader({
      fetchSessions: (snapshotId) => window.tokenMonitor.getAllTimeSessions(snapshotId),
      currentSnapshot: () => state.stats?.snapshot,
      needed: () => (state.periodKey === 'allTime' || state.tab === 'recap' || state.drawer?.detailPeriodKey === 'allTime')
        && typeof window.tokenMonitor?.getAllTimeSessions === 'function',
      projectSessions: (sessions) => (
        state.settings?.sessionTitlesEnabled === false && sessionTitleDisplayApi?.withoutSessionTitles
          ? sessionTitleDisplayApi.withoutSessionTitles(sessions)
          : sessions
      ),
      projectionKey: () => state.settings?.sessionTitlesEnabled !== false,
      onLoaded: () => {
        if (!state.stats) return;
        const attached = allTimeSessions.attach(latestBaseStats || state.stats);
        state.stats = applyLocalSessionActivity(attachSyncedSessionPages(attached));
        if (allTimeSessions.current()) syncOpenSessionDrawer('allTime', state.stats.periods?.allTime?.sessions, state.stats.snapshot);
        state.motion = 'update';
        render();
      },
      onError: (error) => console.log(`[dashboard] all-time sessions failed: ${error?.message || error}`)
    })
  : null;

function isStaleStatsSnapshot(nextStats, expectedPushSeq = null, { fromPush = false } = {}) {
  const prev = latestAcceptedSnapshot || state.stats?.snapshot || null;
  const next = nextStats?.snapshot || null;
  if (prev && next) {
    if (typeof prev.source === 'number' && typeof next.source === 'number' && next.source < prev.source) {
      return true;
    }
    if (prev.source === next.source && typeof prev.id === 'number' && typeof next.id === 'number') {
      if (next.id < prev.id) return true;
      if (!fromPush && expectedPushSeq != null && statsPushSeq !== expectedPushSeq && next.id === prev.id) {
        return true;
      }
    }
    return false;
  }
  if (!fromPush && expectedPushSeq != null && statsPushSeq !== expectedPushSeq) {
    return true;
  }
  return false;
}

function shouldAcceptPulledHistory(pulledStats, statsAccepted, { pullSource = null, pullSourceGen = statsSourceGeneration } = {}) {
  if (statsSourceGeneration !== pullSourceGen) return false;
  const currentSource = latestAcceptedSnapshot?.source ?? state.stats?.snapshot?.source ?? null;
  if (pulledStats?.snapshot?.source != null && currentSource != null && pulledStats.snapshot.source !== currentSource) {
    return false;
  }
  if (pullSource != null && currentSource != null && currentSource !== pullSource && !statsAccepted) {
    return false;
  }
  return true;
}

function resetDashboardSource() {
  statsSourceGeneration += 1;
  state.overview = null;
  state.history = null;
  state.failedStatsRequestSeq = 0;
  state.failedHistoryRequestSeq = 0;
  localSessionActivity = null;
  syncedSessionPagesByPeriod.clear();
  syncedSessionPagesRequests.clear();
  if (state.drawer) closeDrawer({ restoreFocus: false });
  deviceRateTracker?.reset?.();
  rateHistory?.reset?.();
  deviceRateTrackers.clear();
  if (rateExpiryTimer) {
    clearTimeout(rateExpiryTimer);
    rateExpiryTimer = null;
  }
  if (typeof refreshQueued !== 'undefined') refreshQueued = true;
  if (typeof dashboardReady !== 'undefined' && dashboardReady && !document.hidden
    && (typeof refreshRunning === 'undefined' || !refreshRunning)) {
    scheduleDashboardRefresh();
  }
}

function applyIncomingStats(nextStats, { expectedPushSeq = null, fromPush = false, mode = '' } = {}) {
  if (!nextStats || isStaleStatsSnapshot(nextStats, expectedPushSeq, { fromPush })) {
    return false;
  }
  const prevSnap = latestAcceptedSnapshot || state.stats?.snapshot || null;
  const nextSnap = nextStats?.snapshot || null;
  const sourceChanged = Boolean(prevSnap && nextSnap && prevSnap.source !== nextSnap.source);
  if (sourceChanged) {
    resetDashboardSource();
    state.statsMode = mode || nextStats?.mode || '';
  } else if (mode || nextStats?.mode) {
    state.statsMode = mode || nextStats.mode;
  }
  if (nextSnap) {
    latestAcceptedSnapshot = { id: nextSnap.id, source: nextSnap.source };
  }
  if (fromPush) {
    statsPushSeq += 1;
  }
  allTimeSessions?.invalidate?.();
  latestBaseStats = nextStats;
  const withAllTime = allTimeSessions ? allTimeSessions.attach(nextStats) : nextStats;
  const withPages = attachSyncedSessionPages(withAllTime);
  state.stats = applyLocalSessionActivity(withPages);
  observeStatsRates(state.stats);
  allTimeSessions?.ensure?.();
  ensureSyncedSessionPages();
  const syncedCtx = typeof isSyncedStatsContext === 'function'
    ? isSyncedStatsContext(state.stats, state.settings, state.statsMode)
    : false;
  if (state.drawer?.kind === 'session'
    && !state.drawer.session?.sessionGroup
    && state.drawer.session?.isNativeLocal !== true
    && (typeof isSyncedSessionPeriodKey === 'function' ? isSyncedSessionPeriodKey(state.drawer.detailPeriodKey) : (state.drawer.detailPeriodKey === 'today' || state.drawer.detailPeriodKey === 'month'))
    && state.drawer.detailSourceGen === statsSourceGeneration
    && (state.drawer.detailSource == null || state.drawer.detailSource === state.stats?.snapshot?.source)
    && (state.drawer.pendingOwnershipDetail === true || syncedCtx)) {
    const drawerPeriodKey = state.drawer.detailPeriodKey;
    const stillPending = typeof hasPendingSyncedOwnership === 'function'
      ? hasPendingSyncedOwnership(state.stats, drawerPeriodKey)
      : (state.stats?.sessionDetailsOmitted?.[drawerPeriodKey] > 0 && !isSyncedSessionPagesLoaded(state.stats, drawerPeriodKey));
    if (stillPending) {
      if (state.drawer.detailRequested === true) {
        if (typeof drawerRequestToken === 'number') drawerRequestToken += 1;
        if (typeof els !== 'undefined' && els?.drawerBody && typeof state.drawer.detailBaseGrid === 'string') {
          els.drawerBody.innerHTML = state.drawer.detailBaseGrid;
        }
        state.drawer = {
          ...state.drawer,
          pendingOwnershipDetail: true,
          detailRequested: false,
          detailToken: drawerRequestToken
        };
      }
      if (state.drawer.pendingOwnershipDetail === true && drawerPeriodKey !== state.periodKey) {
        ensureSyncedSessionPages(drawerPeriodKey);
      }
    } else {
      const stillOmitted = state.stats?.sessionDetailsOmitted?.[drawerPeriodKey] > 0;
      const authoritativeSessions = stillOmitted || syncedSessionPagesByPeriod.get(drawerPeriodKey)?.devicesOnly
        ? (syncedSessionPagesByPeriod.get(drawerPeriodKey)?.sessions || null)
        : (state.stats?.periods?.[drawerPeriodKey]?.sessions || null);
      syncOpenSessionDrawer(drawerPeriodKey, authoritativeSessions, state.stats?.snapshot || null);
    }
  }
  return true;
}

function closeRolledOverAccountingDrawer(previous, current) {
  const drawer = state.drawer;
  if (!previous || !current || previous.periodKey !== current.periodKey
    || !['session', 'workspace', 'machine', 'client', 'model'].includes(drawer?.kind)) return;
  const selectedDeviceId = current.activeMachine?.deviceId;
  if (previous.activeMachine?.deviceId !== selectedDeviceId) return;
  const session = drawer.session;
  const sourceId = session?.sourceDevice?.ambiguous !== true ? session?.sourceDevice?.deviceId : undefined;
  const deviceId = selectedDeviceId || drawer.machine?.deviceId || sourceId;
  const members = session?.groupRows?.map(member => member.sourceDevice?.ambiguous !== true && member.sourceDevice?.deviceId);
  const deviceIds = deviceId ? new Set([deviceId]) : members?.length && members.every(Boolean) ? new Set(members) : null;
  for (const [id, window] of current.accountingWindows || []) {
    if (deviceIds && !deviceIds.has(id)) continue;
    const prior = previous.accountingWindows?.get(id);
    if (prior && ((!prior.expired && window.expired)
      || (prior.endsAt !== window.endsAt && Date.now() >= prior.endsAt))) {
      closeDrawer({ restoreFocus: false });
      return;
    }
  }
}

let dashboardSubscriptionsInstance = null;
function getDashboardSubscriptions() {
  if (dashboardSubscriptionsInstance) return dashboardSubscriptionsInstance;
  if (typeof window === 'undefined' || !window.TokenMonitorDashboardSubscriptions) return null;
  dashboardSubscriptionsInstance = window.TokenMonitorDashboardSubscriptions.createDashboardSubscriptionsController({
    t,
    currencyApi,
    brandColors: BRAND_VENDOR_COLORS,
    getLocale: () => state.locale,
    getCurrency: () => state.currency,
    getSettings: () => state.settings,
    getStats: () => state.stats,
    getHistory: () => state.history,
    applySettings: (next) => {
      state.settings = { ...(state.settings || {}), ...next };
      render();
    },
    rerender: () => render(),
    openSubscriptionDrawer: (payload) => openDrawer({ kind: 'subscription', ...payload }),
    // The spend chart draws with the Trends chart's builders and moves the way
    // it does between ranges; the tooltip is the Dashboard's own.
    charts,
    heightMotion,
    chartMotion: {
      patch: patchDashboardMarkup,
      capture: captureGeometry,
      animate: animateBarGeometry,
      reduced: prefersReducedMotion
    },
    showTooltip: (content, point) => {
      activeHover = { kind: 'subscriptions' };
      els.tooltip.replaceChildren(...content);
      positionTooltip(point);
    },
    hideTooltip
  });
  return dashboardSubscriptionsInstance;
}

let dashboardLeaderboard = null;
function connectDashboardLeaderboard() {
  const tabs = document.getElementById('leaderboardPeriods');
  document.getElementById('leaderboardTab').classList.remove('hidden');
  const selects = window.TokenMonitorAppSelects.mount({ document, t, fonts: fontSettingsApi, root: document.getElementById('leaderboardBody') });
  window.addEventListener('unload', () => selects.destroy(), { once: true });
  dashboardLeaderboard = window.TokenMonitorLeaderboardView.createLeaderboardView({
    document, api: window.tokenMonitor, storage: localStorage, charts, domApi: window.TokenMonitorDomReconcile,
    els: { panel: document.getElementById('leaderboardBody'), headline: document.getElementById('leaderboardHeadline'), tabs, shell: els.leaderboardPane, scroller: els.stage },
    translate: t, getLocale: () => state.locale, formatTokens: formatCompact, formatFullTokens: formatExactTokens,
    formatCost: window.TokenMonitorLeaderboardView.costFormatter(currencyApi, () => state.currency, effectiveCompactTokenUnits, () => state.locale),
    toolLabel: id => window.TokenMonitorClientCatalog.CLIENT_LABELS[id] || id, toolColor: id => charts.clientColors[id] || charts.clientColors.default,
    hasToolIcon: id => window.TokenMonitorVendorPresentation.VENDOR_IDS.includes(id), monthLabel,
    counters: window.TokenMonitorRowNumberMotion.create({
      numbers: window.TokenMonitorTokenNumberAnimation, mode: () => state.settings?.tokenNumberAnimation, reducedMotion: prefersReducedMotion, format: formatExactTokens, clock: window
    }),
    wide: { onPaint: syncSegIndicator }
  });
}

function scopedRecapHistory() {
  const effectiveDeviceId = state.overview?.fleet
    ? (state.overview.fleet.isFleetMode && state.overview.activeMachine ? state.overview.activeMachine.deviceId : 'all')
    : state.selectedDeviceId;
  const history = effectiveDeviceId === 'all'
    ? state.history
    : (state.history?.deviceHistories?.find((d) => String(d?.deviceId || '').trim() === effectiveDeviceId)?.history
        || state.overview?.scopedHistory
        || modelApi?.selectScopedHistory?.(state.history, effectiveDeviceId));
  return { effectiveDeviceId, history };
}

// What a year's recap can only learn during that year, by device and year. Kept
// on this device: losing it costs a finished year two of its figures.
const RECAP_YEAR_NOTES_KEY = 'tokenMonitor.recapYearNotes';

function storedRecapYearNotes() {
  try {
    const parsed = JSON.parse(localStorage.getItem(RECAP_YEAR_NOTES_KEY) || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

// Two hubs can each know a device by the same id, usually its host name.
function recapNotesKey(deviceId) {
  const { hubMode, hubUrl } = state.settings || {};
  return `${hubMode === 'client' ? hubUrl : hubMode}:${deviceId}`;
}

function noteRecapYears(history) {
  const noteYear = window.TokenMonitorRecapModel?.noteYear;
  if (!noteYear) return;
  const notes = storedRecapYearNotes();
  let changed = false;
  for (const { deviceId, history: own } of [{ deviceId: 'all', history }, ...(history?.deviceHistories || [])]) {
    const key = recapNotesKey(deviceId);
    const kept = notes[key];
    const next = noteYear(own, kept);
    if (!next || next === kept) continue;
    notes[key] = next;
    changed = true;
  }
  if (!changed) return;
  try {
    localStorage.setItem(RECAP_YEAR_NOTES_KEY, JSON.stringify(notes));
  } catch (_) {}
}

function renderRecap() {
  if (!els.recapPane || !recapViewApi) return;
  recapController ??= recapViewApi.createRecapController({
    container: els.recapPane,
    t,
    getTodayKey: todayKey,
    formatTokens: formatCompact,
    formatDuration: formatDurationCompact,
    formatCost: formatRecapCost,
    formatCostInFull: formatRecapCostInFull,
    clientLabel: modelApi.clientDisplayLabel,
    clientIcon: (id) => (window.TokenMonitorVendorPresentation?.ROW_ICON_MASKS?.[id] ? `row-icon-${id}` : ''),
    vendorColor: (id) => (Object.hasOwn(charts.clientColors, id) ? charts.clientColors[id] : charts.clientColors.default),
    copyImage: window.tokenMonitor.dashboard?.copyImage,
    saveImage: window.tokenMonitor.dashboard?.saveImage,
    saveVideo: window.tokenMonitor.dashboard?.saveVideo,
    cancelVideo: window.tokenMonitor.dashboard?.cancelVideo,
    onVideoProgress: window.tokenMonitor.dashboard?.onVideoProgress,
    reduceMotion: prefersReducedMotion
  });
  const { effectiveDeviceId, history } = scopedRecapHistory();
  allTimeSessions?.ensure?.();
  ensureSyncedSessionPages?.('allTime');
  const recapStats = state.stats?.allTimeProjectRevisions && readAllTimeProjects
    ? readAllTimeProjects(state.stats, state.settings)
    : state.stats;
  const periodData = recapStats?.periods?.allTime;
  // Asked for only when the story is told anew: a row for every session there
  // has ever been would hold up the picture each time usage arrives.
  const recapSessions = () => (periodData
    ? modelApi.buildSessionList({
        stats: recapStats,
        periodData,
        periodKey: 'allTime',
        selectedDeviceId: effectiveDeviceId,
        settings: state.settings,
        statsMode: state.statsMode
      })
    : []);
  /** @type {Record<string, string>} */
  const deviceNames = {};
  for (const dev of [...(state.stats?.devices || []), ...(state.overview?.fleet?.devices || [])]) {
    const id = String(dev?.deviceId || dev?.id || '').trim();
    const name = String(dev?.displayName || dev?.deviceName || dev?.name || '').trim();
    if (id && name) deviceNames[id] ??= name;
  }
  // Subscriptions are bought for every device, so one device has no return of its own.
  const values = effectiveDeviceId === 'all' ? getDashboardSubscriptions()?.getYearValues() || {} : {};
  const paletteKey = themePresetsApi.themePaletteKey(state.settings, nativeMaterialState.colorScheme);
  if (recapPlayWanted) {
    recapPlayWanted = false;
    recapController.playFromStart();
  }
  recapController.update({
    history,
    sessions: recapSessions,
    sessionWeight: window.TokenMonitorRecapModel.weighSessions(recapStats, effectiveDeviceId, window.TokenMonitorSessionLive?.isGrokBotSession),
    titlesKey: String(state.settings?.sessionTitlesEnabled !== false),
    deviceNames,
    namesKey: JSON.stringify(deviceNames),
    sourceKey: state.stats?.snapshot?.source ?? null,
    deviceId: effectiveDeviceId,
    values,
    yearNotes: storedRecapYearNotes()[recapNotesKey(effectiveDeviceId)],
    locale: state.locale,
    currency: state.currency,
    currencyRates: state.settings?.currencyRatesEffective || null,
    compactTokenUnits: effectiveCompactTokenUnits(),
    formatKey: `${state.currency}:${effectiveCompactTokenUnits()}`,
    lookKey: JSON.stringify([themePresetsApi.themePalette(state.settings, paletteKey), state.settings?.vendorColors, state.settings?.textSize, document.documentElement.style.getPropertyValue('--display-font')])
  });
  recapController.setActive(!document.hidden && state.tab === 'recap');
}

function renderDashboardLoadStatus() {
  const usageTab = ['activity', 'trends', 'recap'].includes(state.tab);
  const waiting = usageTab && !state.stats && !state.history;
  const statsFailed = state.failedStatsRequestSeq > 0;
  const historyFailed = state.failedHistoryRequestSeq > 0;
  const failed = statsFailed || historyFailed;
  els.stage.hidden = waiting;
  els.loadStatus.hidden = !usageTab || (!waiting && !failed);
  els.retryLoad.hidden = els.loadStatus.hidden || !failed;
  if (els.loadStatus.hidden) return;
  const key = statsFailed && historyFailed ? 'dashboard.load.failed'
    : statsFailed ? 'dashboard.load.statsFailed'
      : historyFailed ? 'dashboard.load.historyFailed' : 'refreshButton.refreshing';
  const message = t(key);
  if (els.loadMessage.textContent !== message) els.loadMessage.textContent = message;
}

function renderNow() {
  const nextFixedPeriodExpiryAt = revalidateSyncedPeriodOnRender();
  const sample = rateHistory ? deviceRateTracker?.getSample?.() || null : null;
  const deviceRateSamples = {};
  const cardRateSamples = {};
  const rateSamplesByDevice = {};
  for (const [devId, devState] of deviceRateTrackers.entries()) {
    const cardSample = devState.cardTracker.getSample();
    if (cardSample) cardRateSamples[devId] = cardSample;
    if (devState.history) {
      const devSample = devState.tracker.getSample?.();
      if (devSample) deviceRateSamples[devId] = devSample;
      rateSamplesByDevice[devId] = devState.history.getSamples();
    }
  }
  const overview = modelApi?.buildScopedOverview?.({
    stats: state.periodKey === 'allTime' && state.stats?.allTimeProjectRevisions && readAllTimeProjects
      ? readAllTimeProjects(state.stats, state.settings) : state.stats,
    history: state.history,
    periodKey: state.periodKey,
    selectedDeviceId: state.selectedDeviceId,
    settings: state.settings,
    statsMode: state.statsMode,
    liveRatesByDevice: currentLiveRatesByDevice(),
    desktopLiveRates,
    rateSample: sample,
    deviceRateSamples,
    rateSamples: rateHistory?.getSamples?.() || [],
    rateSamplesByDevice,
    syncedPagesLoaded: isSyncedSessionPagesLoaded(),
    sessionsPending: hasPendingSyncedOwnership(),
    rateMode: state.rateMode,
    topology: { workspaceFlowOffsets: state.workspaceFlowOffsets, endedPlaces: state.overview?.topology?.endedPlaces },
    sessionLabels: {
      subagent: t('sessions.subagent'),
      subagentCount: (count) => t('sessions.subagentCount', { count }),
      backgroundReviews: t('sessions.backgroundReviews'),
      backgroundReviewCount: (count) => t('sessions.backgroundReviewCount', { count }),
      grokBot: t('sessions.grokBot'),
      grokBotCount: (count) => t('sessions.grokBotCount', { count })
    }
  }) || null;
  if (overview) overview.nextFixedPeriodExpiryAt = nextFixedPeriodExpiryAt;
  const justExpired = overview?.fleet?.accountingExpired && !state.overview?.fleet?.accountingExpired;
  closeRolledOverAccountingDrawer(state.overview, overview);
  state.overview = overview;
  if (justExpired) void refreshAfterAccountingRollover();
  if (overview?.fleet && state.selectedDeviceId !== 'all') {
    const hasSelected = overview.fleet.isFleetMode && Boolean(overview.activeMachine);
    if (!hasSelected) {
      if (state.drawer) closeDrawer({ restoreFocus: false });
      state.selectedDeviceId = 'all';
    }
  }

  if (state.drawer?.kind === 'client' || state.drawer?.kind === 'model') {
    const { kind, item } = state.drawer;
    const current = (kind === 'model' ? overview.models : overview.tools).find(row => row.id === item.id);
    if (current) renderAttributionDrawer(kind, current);
    else closeDrawer();
  } else if (state.drawer?.kind === 'machine' || state.drawer?.kind === 'workspace') {
    const { kind, machine, workspace, hubId } = state.drawer;
    const current = machine ? overview.fleet.machines.find(row => row.deviceId === machine.deviceId)
      : hubId ? overview.topology.hubs.find(hub => hub.id === hubId)
        : overview.workspaces.find(row => row.key === workspace.key);
    if (current) renderUsageDrawer(kind, hubId && current.raw ? current.raw : current);
    else closeDrawer();
  }

  renderDeviceSelector(overview?.fleet);

  const hasHistory = (state.history?.daily || []).length > 0 || (state.history?.monthly || []).length > 0;
  const accountingStatus = overview?.hero.accountingStatus;
  const hasStats = accountingStatus === 'ready' || accountingStatus === 'partial';
  renderDashboardLoadStatus();
  els.empty.classList.toggle('hidden', !els.loadStatus.hidden || hasHistory || hasStats || state.tab !== 'activity');
  els.trendsPane.classList.toggle('hidden', state.tab !== 'trends');
  els.activityPane.classList.toggle('hidden', state.tab !== 'activity');
  els.subscriptionsPane?.classList.toggle('hidden', state.tab !== 'subscriptions');
  const systemOpen = state.tab === 'system';
  const systemRateSamples = systemOpen && desktopLiveRates
    ? Object.fromEntries(Object.entries(desktopLiveRates.devices).map(([id, { sample }]) => [id, sample]))
    : cardRateSamples;
  globalThis.SystemMonitor?.dashboard(systemOpen, state.selectedDeviceId, overview?.fleet?.machines || [],
    systemRateSamples, effectiveCompactTokenUnits());
  els.recapPane?.classList.toggle('hidden', state.tab !== 'recap');
  els.leaderboardPane?.classList.toggle('hidden', state.tab !== 'leaderboard');
  if (state.tab !== 'leaderboard') dashboardLeaderboard?.hide();
  dashboardPlugins?.sync();
  if (els.periodSelect) {
    const periodOff = ['subscriptions', 'system', 'recap', 'leaderboard'].includes(state.tab);
    els.periodSelect.classList.toggle('is-off', periodOff);
    els.periodSelect.inert = periodOff;
  }

  syncSegmentSelection(els.modeBtns, 'mode', state.mode);
  syncSegmentSelection(els.stackBtns, 'stack', state.stackBy);
  syncSegmentSelection(els.trendMetricBtns, 'tmetric', state.trendMetric);
  syncSegmentSelection(els.stageViewBtns, 'view', state.stageView);
  syncSegmentSelection(els.heatmapMetricBtns, 'val', state.heatmapMetric);
  if (els.skylineColorBtns) syncSegmentSelection(els.skylineColorBtns, 'color', state.skylineColorMode);
  syncSegmentSelection(els.breakdownMetricBtns, 'sort', state.breakdownMetric);
  syncSegmentSelection(els.breakdownModeBtns, 'bd', state.breakdownMode);
  syncSegmentSelection(els.workModeBtns, 'work', state.workMode);

  if (state.tab === 'subscriptions') {
    if (typeof recapController !== 'undefined') recapController?.setActive?.(false);
    heatmapMotionGeneration += 1;
    els.heatmap.classList.remove('is-motion-pending');
    getDashboardSubscriptions()?.render(els.subscriptionsPane, { entry: lastRenderedTab !== state.tab });
  } else if (state.tab === 'trends') {
    if (typeof recapController !== 'undefined') recapController?.setActive?.(false);
    heatmapMotionGeneration += 1;
    els.heatmap.classList.remove('is-motion-pending');
    const settle = lastRenderedTab === 'trends' ? heightMotion.capture(els.chart.parentElement) : null;
    const history = trendHistory();
    const selection = state.trendSelection[state.stackBy];
    renderTrendFilter(history);
    const projected = modelApi.filterTrendDaily(history, state.stackBy, selection);
    // Pad after projecting the selected series so missing days keep their meaning.
    const daily = charts.dailyWindow(projected, { days: state.range === 'all' ? 0 : Number(state.range) });
    renderTrends(daily);
    const dailyLedger = state.stackBy === 'client' && !selection.size
      ? overview.dailyLedger
      : modelApi.buildDailyLedger(projected, state.stackBy);
    renderDailyLedger({ dailyLedger }, state.stackBy, selection);
    settle?.();
  } else if (state.tab === 'recap') {
    heatmapMotionGeneration += 1;
    els.heatmap.classList.remove('is-motion-pending');
    if (typeof renderRecap === 'function') renderRecap();
  } else if (state.tab === 'activity') {
    if (typeof recapController !== 'undefined') recapController?.setActive?.(false);
    renderActivity(overview, cardRateSamples);
  } else {
    if (typeof recapController !== 'undefined') recapController?.setActive?.(false);
    if (state.tab === 'leaderboard') dashboardLeaderboard?.show();
  }

  syncAllSegIndicators({ animate: !prefersReducedMotion() });
  if (lastRenderedTab !== state.tab) {
    lastRenderedTab = state.tab;
    const targets = state.tab === 'leaderboard' ? els.leaderboardPane.children : state.tab === 'subscriptions'
      ? (els.subscriptionsPane?.querySelectorAll('.dash-subs-top > *, .dash-subs-catalog') || [])
      : state.tab === 'trends'
        ? els.trendsPane.querySelectorAll('.dash-trends-open, .dash-ledger-open')
        : state.tab === 'recap'
          ? els.recapPane?.querySelectorAll('.dash-recap-shell') || []
        : els.activityPane.querySelectorAll('.dash-hero-band, .dash-visual-band, .dash-cards, .dash-lower-band');
    if (!state.tab.startsWith('plugin:')) animateSectionReveal(targets);
  }

  refreshActiveHover();
  scheduleRateExpiry?.();
  state.motion = 'none';
}

const dashboardRenderScheduler = statsRenderSchedulerApi.createStatsRenderScheduler({
  isHidden: () => dashboardReady && document.hidden,
  render: () => {
    renderNow();
    if (dashboardSettings.quotaOrder?.classList.contains('hidden') === false) renderDashboardQuotaOrder(state.settings);
  }
});

function render() {
  dashboardRenderScheduler.request();
}

function scheduleDashboardRefresh() {
  if (dashboardRefreshFrame) cancelAnimationFrame(dashboardRefreshFrame);
  dashboardRefreshFrame = requestAnimationFrame(() => {
    dashboardRefreshFrame = 0;
    if (document.hidden || refreshRunning) return;
    refreshQueued = false;
    void refresh();
  });
}

function handleDashboardVisibilityChange() {
  if (!dashboardRenderScheduler.visibilityChanged()) return;
  if (!document.hidden) {
    dashboardRenderScheduler.flush();
    scheduleDashboardRefresh();
    if (typeof scheduleRateExpiry === 'function') scheduleRateExpiry();
    if (typeof state !== 'undefined' && state.stageView === 'flow' && state.flowView) {
      layoutTopologyLinks(state.flowView);
    }
    if (typeof recapController !== 'undefined') recapController?.setActive?.(typeof state !== 'undefined' && state.tab === 'recap');
    return;
  }
  state.flowTooltipWarmUntil = 0;
  if (activeHover?.kind === 'topo') {
    clearTopologyFocus();
    hideTooltip();
  }
  if (typeof recapController !== 'undefined') recapController?.setActive?.(false);
  if (typeof topologyBeams !== 'undefined') topologyBeams?.stop?.(true);
  if (dashboardRefreshFrame) cancelAnimationFrame(dashboardRefreshFrame);
  dashboardRefreshFrame = 0;
  if (typeof rateExpiryTimer !== 'undefined' && rateExpiryTimer) {
    clearTimeout(rateExpiryTimer);
    rateExpiryTimer = null;
  }
}

document.addEventListener('visibilitychange', handleDashboardVisibilityChange);

function hideTooltip({ keepPath = false } = {}) {
  if (activeHover?.timer != null) clearTimeout(activeHover.timer);
  if (keepPath && activeHover?.kind === 'topo') activeHover.timer = null;
  else activeHover = null;
  if (els.tooltip.dataset) els.tooltip.dataset.visible = 'false';
  els.tooltip.setAttribute?.('aria-hidden', 'true');
  if (typeof els.tooltip.hidePopover === 'function' && els.tooltip.matches?.(':popover-open')) {
    try { els.tooltip.hidePopover(); } catch (_) {}
  }
  els.tooltip.classList?.add('hidden');
  if (els.tooltip.style) els.tooltip.style.transform = 'translate3d(-9999px, -9999px, 0)';
}

function positionTooltip(evOrAnchor) {
  els.tooltip.classList?.remove('hidden');
  if (typeof els.tooltip.showPopover === 'function' && !els.tooltip.matches?.(':popover-open')) {
    try { els.tooltip.showPopover(); } catch (_) {}
  }
  if (els.tooltip.dataset) els.tooltip.dataset.visible = 'true';
  els.tooltip.setAttribute?.('aria-hidden', 'false');
  const tipRect = typeof els.tooltip.getBoundingClientRect === 'function'
    ? els.tooltip.getBoundingClientRect()
    : { width: 140, height: 48 };
  const rectWidth = tipRect.width || 0;
  const rectHeight = tipRect.height || 0;

  let anchorX;
  let anchorY;
  let bottomY;
  if (evOrAnchor && typeof evOrAnchor.getBoundingClientRect === 'function') {
    const r = evOrAnchor.getBoundingClientRect();
    anchorX = r.left + r.width / 2;
    anchorY = r.top;
    bottomY = r.bottom;
  } else if (evOrAnchor && evOrAnchor.left !== undefined && evOrAnchor.top !== undefined) {
    anchorX = evOrAnchor.left + (evOrAnchor.width || 0) / 2;
    anchorY = evOrAnchor.top;
    bottomY = evOrAnchor.bottom ?? evOrAnchor.top;
  } else if (evOrAnchor && evOrAnchor.x !== undefined && evOrAnchor.y !== undefined) {
    anchorX = evOrAnchor.x;
    anchorY = evOrAnchor.y;
    bottomY = evOrAnchor.y;
  } else {
    anchorX = Number(evOrAnchor?.clientX || 0);
    anchorY = Number(evOrAnchor?.clientY || 0);
    bottomY = anchorY;
  }

  const gap = 11;
  const winW = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1200;
  const winH = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 800;
  const x = Math.max(8, Math.min(winW - 8 - rectWidth, anchorX - rectWidth / 2));
  const aboveY = anchorY - gap - rectHeight;
  const y = Math.max(8, Math.min(winH - 8 - rectHeight, aboveY >= 8 ? aboveY : (bottomY + gap)));

  if (els.tooltip.style) {
    els.tooltip.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
  }
}

function showBarTooltip(bar, ev) {
  const formatVal = typeof state !== 'undefined' && state?.trendMetric === 'cost' ? formatCost : formatCompact;
  if (bar.hasRecord === false) {
    els.tooltip.innerHTML = `<div class="tt-head">${escapeHtml(shortDate(bar.label))} · ${escapeHtml(t('dashboard.noRecord'))}</div>`;
    positionTooltip(ev);
    return;
  }
  const segs = bar.segments.slice().reverse();
  const rows = segs.map((s) =>
    `<div class="tt-row"><span class="tt-dot" data-c="${escapeHtml(colorFor(s.key))}"></span><span class="tt-name">${escapeHtml(s.key)}</span><span class="tt-val">${escapeHtml(formatVal(s.value))}</span></div>`
  ).join('');
  els.tooltip.innerHTML = `<div class="tt-head">${escapeHtml(shortDate(bar.label))} · ${escapeHtml(formatVal(bar.total))}</div>${rows}`;
  applySwatchColors(els.tooltip);
  positionTooltip(ev);
}

function showCandleTooltip(c, ev) {
  const formatVal = typeof state !== 'undefined' && state?.trendMetric === 'cost' ? formatCost : formatCompact;
  const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const head = c.endKey && c.endKey !== c.key ? `${longDate(c.key)} – ${longDate(c.endKey)}` : longDate(c.key);
  if (c.hasRecord === false) {
    els.tooltip.innerHTML = `<div class="tt-head">${esc(head)}</div><div class="tt-row"><span class="tt-name">${esc(t('dashboard.noRecord'))}</span></div>`;
    positionTooltip(ev);
    return;
  }
  const ohlc = [['O', c.open], ['H', c.high], ['L', c.low], ['C', c.close]];
  els.tooltip.innerHTML = `<div class="tt-head">${esc(head)}</div>`
    + ohlc.map(([k, v]) => `<div class="tt-row"><span class="tt-name">${esc(k)}</span><span class="tt-val">${esc(formatVal(v))}</span></div>`).join('');
  positionTooltip(ev);
}

function showHeatTooltip(date, day, evOrCell) {
  const make = (className, text = '') => {
    const node = document.createElement('div');
    node.className = className;
    node.textContent = text;
    return node;
  };
  const row = (label, value, color) => {
    const node = make('tt-row');
    if (color) {
      const swatch = make('tt-dot');
      swatch.style.backgroundColor = displayColor(color);
      node.append(swatch);
    }
    node.append(make('tt-name', label), make('tt-val', value));
    return node;
  };
  const tokens = day?.tokens || 0;
  const cost = day?.cost || 0;
  const missing = Number(day?.unpricedTokens || 0);
  const content = [
    make('tt-head', longDate(date)),
    day ? row(t('dashboard.heatmap.tokens'), formatCompact(tokens)) : make('tt-sub', t('dashboard.noRecord'))
  ];
  if (cost > 0 || missing > 0) content.push(row(t('dashboard.heatmap.cost'), formatCost(cost, missing)));
  if (day?.topClient?.label) {
    content.push(row(t('dashboard.ledger.topTool'), day.topClient.label, day.topClient.color));
  }
  if (missing > 0) {
    content.push(make('tt-sub', t('usage.excludedFromCost', { tokens: Math.round(missing).toLocaleString('en-US') })));
  }
  els.tooltip.replaceChildren(...content);
  positionTooltip(evOrCell);
}

function showRibbonTooltip(seg) {
  const name = seg.getAttribute('data-tip-name') || '';
  const val = seg.getAttribute('data-tip-val') || '';
  const kind = seg.getAttribute('data-tip-id') || '';
  const color = seg.getAttribute('data-c');
  const swatch = color ? `<span class="tt-dot" data-c="${escapeHtml(color)}"></span>`
    : `<span class="tt-dot dash-token-swatch kind-${escapeHtml(kind)}"></span>`;
  activeHover = { kind: 'ribbon', id: kind };
  els.tooltip.innerHTML = `<div class="tt-row">${swatch}<span class="tt-name">${escapeHtml(name)}</span><span class="tt-val">${escapeHtml(val)}</span></div>`;
  if (color) applySwatchColors(els.tooltip);
  positionTooltip(seg);
}

// A model that runs on several devices shows each device's share of its rate.
function showVelocityModelTooltip(row) {
  const vel = state.overview?.velocity;
  const model = vel?.models?.find((m) => m.id === row.dataset.model);
  if (!model || !(model.deviceRates?.length > 1)) {
    if (activeHover?.kind === 'velocity') hideTooltip();
    return;
  }
  const unit = t(vel.rateMode === 'burn' ? 'edgeDock.rate.burnUnit' : 'edgeDock.rate.speedUnit');
  activeHover = { kind: 'velocity', model: model.id };
  els.tooltip.innerHTML = `<div class="tt-head">${escapeHtml(model.id)}</div>`
    + model.deviceRates.map((d) => `<div class="tt-row"><span class="tt-name">${escapeHtml(d.name)}</span>`
      + `<span class="tt-val">${escapeHtml(`${formatRate(d.value)} ${unit}`)}</span></div>`).join('');
  positionTooltip(row);
}

function showHeroAnatomyTooltip() {
  const items = els.heroAnatomy.querySelectorAll('.dash-anatomy-item');
  if (!items.length) {
    hideTooltip();
    return;
  }
  const rows = Array.from(items, item => {
    const label = item.querySelector('.dash-anatomy-label').textContent;
    return `<div class="tt-row"><span class="tt-name">${escapeHtml(label)}</span><span class="tt-val">${escapeHtml(item.dataset.exact)}</span></div>`;
  });
  activeHover = { kind: 'anatomy' };
  els.tooltip.innerHTML = rows.join('');
  positionTooltip(els.heroAnatomy);
}

function moveHeatmapSpotlight(x, y) {
  spotlightTarget.x = x;
  spotlightTarget.y = y;
  const gradient = spotlightGradient;
  if (!gradient) return;
  if (!spotlightVisible) {
    spotlightVisible = true;
    spotlightCurrent.x = x;
    spotlightCurrent.y = y;
    gradient.setAttribute('cx', String(Math.round(x * 10) / 10));
    gradient.setAttribute('cy', String(Math.round(y * 10) / 10));
    return;
  }
  if (spotlightFrame) return;
  const step = () => {
    spotlightFrame = 0;
    const g = spotlightGradient;
    if (!g) return;
    const dx = spotlightTarget.x - spotlightCurrent.x;
    const dy = spotlightTarget.y - spotlightCurrent.y;
    if (Math.abs(dx) < 0.12 && Math.abs(dy) < 0.12) {
      spotlightCurrent.x = spotlightTarget.x;
      spotlightCurrent.y = spotlightTarget.y;
    } else {
      spotlightCurrent.x += dx * 0.32;
      spotlightCurrent.y += dy * 0.32;
      spotlightFrame = requestAnimationFrame(step);
    }
    g.setAttribute('cx', String(Math.round(spotlightCurrent.x * 10) / 10));
    g.setAttribute('cy', String(Math.round(spotlightCurrent.y * 10) / 10));
  };
  spotlightFrame = requestAnimationFrame(step);
}

function hideHeatmapHover() {
  if (spotlightFrame) cancelAnimationFrame(spotlightFrame);
  spotlightFrame = 0;
  spotlightVisible = false;
  spotlightTarget.x = -200;
  spotlightTarget.y = -200;
  spotlightCurrent.x = -200;
  spotlightCurrent.y = -200;
  const g = spotlightGradient;
  if (g) {
    g.setAttribute('cx', '-200');
    g.setAttribute('cy', '-200');
  }
  els.heatmap.querySelectorAll('[data-active="true"]').forEach((c) => c.removeAttribute('data-active'));
  if (activeHover?.kind === 'heat') hideTooltip();
}

function scheduleRateExpiry() {
  if (rateExpiryTimer) {
    clearTimeout(rateExpiryTimer);
    rateExpiryTimer = null;
  }
  if (typeof document !== 'undefined' && document.hidden) return;
  const expiries = [];
  const collect = (ts) => {
    if (Number.isFinite(ts) && ts > 0) expiries.push(ts);
  };
  collect(state.overview?.nextAccountingExpiryAt);
  collect(state.overview?.nextFixedPeriodExpiryAt);
  collect(deviceRateTracker?.nextExpiryAt?.());
  collect(rateHistory?.nextExpiryAt?.());
  if (typeof sessionLiveApi !== 'undefined' && sessionLiveApi?.nextSessionStatusChangeAt) {
    const rows = [...(state.overview?.sessions || []), ...(state.overview?.liveSessions || [])];
    collect(sessionLiveApi.nextSessionStatusChangeAt(rows.flatMap(row => (row.groupRows || [row]).map(member => member.raw))));
  }
  for (const devState of deviceRateTrackers.values()) {
    collect(devState.tracker?.nextExpiryAt?.());
    collect(devState.cardTracker.nextExpiryAt());
    collect(devState.history?.nextExpiryAt?.());
  }
  if (!expiries.length) return;
  const earliest = Math.min(...expiries);
  const delayMs = Math.min(2_147_483_647, Math.max(50, earliest - Date.now() + 20));
  rateExpiryTimer = setTimeout(() => {
    rateExpiryTimer = null;
    if (typeof document !== 'undefined' && document.hidden) return;
    state.motion = 'none';
    render();
  }, delayMs);
  rateExpiryTimer?.unref?.();
}

function observeStatsRates(stats) {
  if (!deviceRateTracker || !stats) return;
  const settings = state?.settings;
  const localId = String(stats?.localDeviceId || settings?.deviceId || '').trim();
  const devicesList = Array.isArray(stats?.devices) ? stats.devices : [];
  const activeMode = String(stats?.mode || state?.statsMode || '').trim();
  const hubMode = String(settings?.hubMode || '').trim();
  const synced = typeof isSyncedStatsContext === 'function'
    ? isSyncedStatsContext(stats, settings, state?.statsMode)
    : (devicesList.length > 1
      || (devicesList.length === 1 && (() => {
        const onlyId = String(devicesList[0]?.deviceId || devicesList[0]?.id || '').trim();
        return Boolean(onlyId && (!localId || onlyId !== localId));
      })())
      || (activeMode !== 'local' && (
        activeMode === 'sync'
        || (hubMode !== 'local' && (Boolean(hubMode) || Boolean(String(settings?.hubUrl || '').trim())))
      )));
  const entries = (stats.devices || []).map((device) => ({
    id: String(device?.deviceId || '').trim(),
    name: String(device?.displayName || device?.deviceId || '').trim(),
    period: device?.periods?.today || device?.today || null
  })).filter((entry) => entry.id && entry.period);
  if (!synced && entries.length === 0 && stats.periods?.today) {
    entries.push({ id: String(stats.localDeviceId || 'local'), name: 'Local', period: stats.periods.today });
  }
  const activeIds = new Set(entries.map((entry) => entry.id));
  for (const existingId of Array.from(deviceRateTrackers.keys())) {
    if (!activeIds.has(existingId)) deviceRateTrackers.delete(existingId);
  }
  const result = deviceRateTracker.observe(entries);
  if (result?.sample && !result.sample.idle) {
    rateHistory?.observe(result.sample);
  }
  if (entries.length > 0 && tokenRateApi?.createLiveTokenRateGroupTracker && tokenRateApi?.createLiveTokenRateHistory) {
    for (const entry of entries) {
      let devState = deviceRateTrackers.get(entry.id);
      if (!devState) {
        devState = {
          tracker: tokenRateApi.createLiveTokenRateGroupTracker({ now: Date.now, activeMs: 12_000 }),
          cardTracker: tokenRateApi.createLiveTokenRateGroupTracker({ now: Date.now }),
          history: rateHistory ? tokenRateApi.createLiveTokenRateHistory() : null
        };
        deviceRateTrackers.set(entry.id, devState);
      }
      devState.cardTracker.observe([entry]);
      const devRes = devState.tracker.observe([entry]);
      if (devRes?.sample && !devRes.sample.idle) {
        devState.history?.observe(devRes.sample);
      }
    }
  }
  if (typeof scheduleRateExpiry === 'function') scheduleRateExpiry();
}

function currentLiveRatesByDevice() {
  const out = {};
  if (deviceRateTrackers.size > 0) {
    for (const [id, devState] of deviceRateTrackers.entries()) {
      const s = devState.tracker?.getSample?.();
      if (s && !s.idle && Number(s.speed) > 0) {
        out[id] = Number(s.speed);
      }
    }
    return out;
  }
  if (!deviceRateTracker) return out;
  const settings = state?.settings;
  const localId = String(state?.stats?.localDeviceId || settings?.deviceId || '').trim();
  const devicesList = Array.isArray(state?.stats?.devices) ? state.stats.devices : [];
  const activeMode = String(state?.stats?.mode || state?.statsMode || '').trim();
  const hubMode = String(settings?.hubMode || '').trim();
  const synced = typeof isSyncedStatsContext === 'function'
    ? isSyncedStatsContext(state?.stats, settings, state?.statsMode)
    : (devicesList.length > 1
      || (devicesList.length === 1 && (() => {
        const onlyId = String(devicesList[0]?.deviceId || devicesList[0]?.id || '').trim();
        return Boolean(onlyId && (!localId || onlyId !== localId));
      })())
      || (activeMode !== 'local' && (
        activeMode === 'sync'
        || (hubMode !== 'local' && (Boolean(hubMode) || Boolean(String(settings?.hubUrl || '').trim())))
      )));
  const sample = deviceRateTracker.getSample();
  if (!sample || sample.idle) return out;
  for (const dev of sample.devices || []) {
    if (!dev?.id) continue;
    const devSpeed = dev?.speed != null
      ? Number(dev.speed)
      : (sample.speed && sample.devices.length === 1
          ? sample.speed
          : Number(dev.models?.reduce((s, m) => s + Number(m.speed || 0), 0) || 0));
    if (devSpeed > 0) out[dev.id] = devSpeed;
  }
  if (Object.keys(out).length === 0 && !synced && state.stats?.localDeviceId && sample.speed > 0) {
    out[state.stats.localDeviceId] = sample.speed;
  }
  return out;
}

const REFRESH_BUTTON_FEEDBACK_MS = 1400;
let refreshFeedbackTimer = null;
let manualRefreshBusy = false;

function clearRefreshBtnFeedbackTimer() {
  if (!refreshFeedbackTimer) return;
  clearTimeout(refreshFeedbackTimer);
  refreshFeedbackTimer = null;
}

function setRefreshBtnState(status = 'idle') {
  if (!els?.refreshBtn) return;
  if (els.retryLoad) els.retryLoad.disabled = status === 'refreshing';
  els.refreshBtn.classList.toggle('is-refreshing', status === 'refreshing');
  els.refreshBtn.classList.toggle('is-refreshed', status === 'refreshed');
  els.refreshBtn.classList.toggle('is-refresh-error', status === 'error');
  els.refreshBtn.disabled = status === 'refreshing';
  if (status === 'refreshing') {
    els.refreshBtn.setAttribute('aria-label', t('refreshButton.refreshing'));
    els.refreshBtn.setAttribute('aria-busy', 'true');
  } else if (status === 'refreshed') {
    els.refreshBtn.setAttribute('aria-label', t('refreshButton.refreshed'));
    els.refreshBtn.setAttribute('aria-busy', 'false');
  } else if (status === 'error') {
    els.refreshBtn.setAttribute('aria-label', t('refreshButton.failed'));
    els.refreshBtn.setAttribute('aria-busy', 'false');
  } else {
    els.refreshBtn.setAttribute('aria-label', t('refreshButton.label'));
    els.refreshBtn.removeAttribute('aria-busy');
  }
}

function settleRefreshBtnState(status) {
  clearRefreshBtnFeedbackTimer();
  setRefreshBtnState(status);
  refreshFeedbackTimer = setTimeout(() => {
    refreshFeedbackTimer = null;
    setRefreshBtnState('idle');
  }, REFRESH_BUTTON_FEEDBACK_MS);
}

let historyRequestSeq = 0;
let appliedHistoryRequestSeq = 0;
let statsRequestSeq = 0;
let silentStatsRequest = null;

async function pullDashboardData({ manual = false } = {}) {
  const pullPushSeq = typeof statsPushSeq === 'number' ? statsPushSeq : null;
  let pullSource = state.stats?.snapshot?.source ?? null;
  let pullSourceGen = typeof statsSourceGeneration === 'number' ? statsSourceGeneration : 0;
  const sourceIsCurrent = () => typeof statsSourceGeneration !== 'number' || pullSourceGen === statsSourceGeneration;
  let stats = null;
  let statsAccepted = false;
  let statsError;
  const readStats = async () => {
    const requestSeq = ++statsRequestSeq;
    const streamAtStart = state.lastStreamPushSeq;
    try {
      if (typeof window.tokenMonitor.getStats !== 'function') return;
      stats = await window.tokenMonitor.getStats(manual
        ? { force: true, feedback: true }
        : { streamCache: true });
      if (!stats) return;
      if (typeof applyIncomingStats === 'function') {
        if (statsSourceGeneration === pullSourceGen) {
          statsAccepted = applyIncomingStats(stats, { expectedPushSeq: pullPushSeq });
          if (manual && statsAccepted) {
            pullSource = state.stats?.snapshot?.source ?? null;
            pullSourceGen = statsSourceGeneration;
          }
        }
      } else {
        state.stats = stats;
        observeStatsRates(stats);
        statsAccepted = true;
      }
      // Main can push the same snapshot before the read returns. Only the
      // response identifies which request succeeded, even if already displayed.
      const recovered = state.failedStatsRequestSeq > 0 && requestSeq >= state.failedStatsRequestSeq
        && sourceIsCurrent() && (statsAccepted || !isStaleStatsSnapshot(stats));
      if (recovered) state.failedStatsRequestSeq = 0;
      if (statsAccepted || recovered) {
        state.motion = state.overview ? 'update' : 'entry';
        render();
      }
    } catch (error) {
      statsError = error;
      if (sourceIsCurrent() && requestSeq === statsRequestSeq && streamAtStart === state.lastStreamPushSeq) {
        state.failedStatsRequestSeq = requestSeq;
        render();
      }
    }
  };

  // A manual scan updates History in main. Read it after that scan settles.
  if (manual) {
    await readStats();
  } else if (silentStatsRequest?.sourceGen !== pullSourceGen) {
    const request = { sourceGen: pullSourceGen };
    silentStatsRequest = request;
    request.promise = readStats().finally(() => {
      if (silentStatsRequest === request) silentStatsRequest = null;
    });
  }
  let seq;
  const history = await Promise.resolve().then(() => {
    seq = ++historyRequestSeq;
    return window.tokenMonitor.getDashboardHistory({ includeDevices: true });
  }).catch(error => {
    if (sourceIsCurrent() && seq === historyRequestSeq) {
      state.failedHistoryRequestSeq = seq;
      render();
    }
    throw error;
  });
  const acceptHistory = typeof shouldAcceptPulledHistory !== 'function'
    || shouldAcceptPulledHistory(stats, statsAccepted, { pullSource, pullSourceGen });
  if (seq > appliedHistoryRequestSeq && acceptHistory) {
    appliedHistoryRequestSeq = seq;
    // An older response can fill in History while a newer failure still needs Retry.
    if (seq >= state.failedHistoryRequestSeq) state.failedHistoryRequestSeq = 0;
    state.history = history;
    if (typeof noteRecapYears === 'function') noteRecapYears(history);
    state.motion = state.overview ? 'update' : 'entry';
    render();
  }
  if (manual && statsError) throw statsError;
  return acceptHistory;
}

async function manualRefresh() {
  if (manualRefreshBusy) return;
  manualRefreshBusy = true;
  clearRefreshBtnFeedbackTimer();
  setRefreshBtnState('refreshing');
  try {
    const historyCurrent = await pullDashboardData({ manual: true });
    settleRefreshBtnState(historyCurrent ? 'refreshed' : 'error');
  } catch (error) {
    console.log(`[dashboard] manual refresh failed: ${error.message}`);
    settleRefreshBtnState('error');
  } finally {
    manualRefreshBusy = false;
  }
}

let refreshRunning = false;
let refreshQueued = false;

async function refresh() {
  if (refreshRunning) {
    refreshQueued = true;
    return;
  }
  refreshRunning = true;
  try {
    await pullDashboardData();
  } catch (error) {
    console.log(`[dashboard] history failed: ${error.message}`);
  } finally {
    refreshRunning = false;
    if (refreshQueued && !document.hidden) {
      refreshQueued = false;
      void refresh();
    }
  }
}

async function refreshAfterAccountingRollover() {
  if (silentStatsRequest) await silentStatsRequest.promise;
  if (!document.hidden && state.overview?.fleet?.accountingExpired) await refresh();
}

async function syncSystemTab() {
  const tab = document.getElementById('systemTab');
  if (state.settings?.systemMonitorEnabled !== true) {
    tab.classList.add('hidden');
    window.SystemMonitor?.stop();
    if (state.tab === 'system') openTab('activity');
  } else {
    await import('../systemMonitor/load.mjs');
    if (!state.settings.systemMonitorEnabled) return;
    window.SystemMonitor.start();
    tab.classList.remove('hidden');
  }
  syncSegIndicator(els.tabsContainer);
}

async function boot() {
  const materialPush = window.tokenMonitor.onNativeMaterialState;
  if (typeof materialPush === 'function') {
    materialPush((next) => {
      nativeMaterialRevision += 1;
      nativeMaterialState = glassRenderingApi.normalizeNativeMaterialState(next);
      glassRenderingApi.applyNativeMaterialClasses(nativeMaterialState);
      applyAppearance(state.settings || {});
    });
  }
  const materialQueryRevision = nativeMaterialRevision;
  try {
    const initialMaterial = await window.tokenMonitor.getNativeMaterialState?.();
    if (materialQueryRevision === nativeMaterialRevision && initialMaterial) {
      nativeMaterialState = glassRenderingApi.normalizeNativeMaterialState(initialMaterial);
      glassRenderingApi.applyNativeMaterialClasses(nativeMaterialState);
    }
  } catch (_) {}
  const [initialSettings, appInfo] = await Promise.all([
    window.tokenMonitor.getSettings().catch(() => null),
    window.tokenMonitor.getAppInfo?.().catch(() => null)
  ]);
  state.platform = appInfo?.platform;
  state.osRelease = appInfo?.osRelease;
  if (state.platform === 'darwin') document.documentElement.classList.add('system-window-buttons');
  const settings = { ...initialSettings, ...state.settings };
  state.locale = i18n.resolveLocale(settings.locale || settings.language, navigator.languages);
  state.settings = settings;
  if (settings.systemMonitorEnabled === true) await syncSystemTab();
  state.currency = settings.currency || 'USD';
  state.compactTokenUnits = compactTokenApi.normalizeCompactTokenUnits(settings.compactTokenUnits);
  if (settings.currencyRatesEffective && window.TokenMonitorCurrency?.configureRates) {
    window.TokenMonitorCurrency.configureRates(settings.currencyRatesEffective);
  }
  state.heatmapMetric = settings.dashboardHeatmapMetric || settings.heatmapMetric || 'cost';
  state.stageView = settings.dashboardStageView === '2d' || settings.dashboardStageView === '3d' || settings.dashboardStageView === 'flow'
    ? settings.dashboardStageView
    : 'flow';
  state.flowMode = settings.dashboardFlowMode === 'stagger' ? 'stagger' : 'sync';
  state.heatmapView = state.stageView === '2d' ? '2d' : '3d';
  state.rateMode = settings.tokenRateMode === 'burn' ? 'burn' : 'speed';
  if (settings.defaultUsageRange && PERIODS.includes(settings.defaultUsageRange)) {
    state.periodKey = settings.defaultUsageRange;
  }
  applyAppearance(settings);
  applyTranslations();
  populateDashboardSettings();
  syncDashboardSettings(settings);
  populatePeriodSelect();
  populateRangeSelect();
  if (appInfo?.leaderboardAvailable) connectDashboardLeaderboard();
  const streamSourceGeneration = statsSourceGeneration;
  try {
    const streamStatus = await window.tokenMonitor.getStreamStatus?.();
    if (streamSourceGeneration === statsSourceGeneration && streamStatus?.mode) state.statsMode = streamStatus.mode;
  } catch (_) {}
  if (new URLSearchParams(window.location.search).get('recap') === 'play') playRecap();
  else render();
  document.fonts?.ready?.then?.(() => syncAllSegIndicators({ animate: false })).catch(() => {});
  await refresh();
  dashboardReady = true;
  window.tokenMonitor.dashboard.ready();
}

window.tokenMonitor.onSettingsPush?.((next) => {
  if (!next) return;
  const previousSettings = state.settings;
  const prevHubMode = previousSettings?.hubMode;
  const prevHubUrl = previousSettings?.hubUrl;
  state.settings = { ...(state.settings || {}), ...next };
  if (previousSettings?.systemMonitorEnabled !== state.settings.systemMonitorEnabled) void syncSystemTab();
  const destinationChanged = ('hubMode' in next && next.hubMode !== prevHubMode)
    || (state.settings.hubMode === 'client' && 'hubUrl' in next && next.hubUrl !== prevHubUrl);
  if (destinationChanged) {
    state.stats = null;
    state.statsMode = state.settings.hubMode === 'local' ? 'local' : 'sync';
    latestBaseStats = null;
    allTimeSessions?.invalidate?.();
    resetDashboardSource();
  }
  // applyAppearance applies the motion preference itself; remember the old one
  // so a changed preference still repaints below.
  const previousReduceMotion = state.reduceMotion;
  applyAppearance(state.settings);
  let needsRender = destinationChanged;
  const nextLocale = i18n.resolveLocale(state.settings.locale || state.settings.language, navigator.languages);
  if (state.locale !== nextLocale) {
    state.locale = nextLocale;
    applyTranslations();
    populateDashboardSettings();
    populateRangeSelect();
    needsRender = true;
  }
  if (typeof populatePeriodSelect === 'function' && populatePeriodSelect()) {
    closeDrawer();
    if (!destinationChanged) {
      allTimeSessions?.ensure?.();
      ensureSyncedSessionPages();
    }
    needsRender = true;
  }
  const nextCompactTokenUnits = compactTokenApi.normalizeCompactTokenUnits(state.settings.compactTokenUnits);
  if (state.compactTokenUnits !== nextCompactTokenUnits) {
    state.compactTokenUnits = nextCompactTokenUnits;
    needsRender = true;
  }
  if (next.currencyRatesEffective && window.TokenMonitorCurrency?.configureRates) {
    window.TokenMonitorCurrency.configureRates(next.currencyRatesEffective);
    needsRender = true;
  }
  if (next.currency && state.currency !== next.currency) {
    state.currency = next.currency;
    needsRender = true;
  }
  if (state.reduceMotion !== previousReduceMotion) needsRender = true;
  if ('subscriptions' in next || 'subscriptionsUpdatedAt' in next || 'subscriptionsOrphaned' in next) needsRender = true;
  if (state.settings.historyEnabled !== previousSettings?.historyEnabled) needsRender = true;
  const nextMetric = state.settings.dashboardHeatmapMetric || state.settings.heatmapMetric || 'cost';
  if (state.heatmapMetric !== nextMetric) {
    state.heatmapMetric = nextMetric;
    state.motion = 'update';
    needsRender = true;
  }
  if ('dashboardStageView' in next) {
    const nextStage = next.dashboardStageView === '2d' || next.dashboardStageView === '3d' || next.dashboardStageView === 'flow'
      ? next.dashboardStageView
      : 'flow';
    if (state.stageView !== nextStage) {
      state.stageView = nextStage;
      if (nextStage === '2d' || nextStage === '3d') {
        state.heatmapView = nextStage;
        state.motion = 'entry';
      } else {
        state.motion = 'update';
      }
      needsRender = true;
    }
  }
  if ('dashboardRibbonMode' in next && state.settings.dashboardRibbonMode !== previousSettings?.dashboardRibbonMode) {
    hideTooltip();
    needsRender = true;
  }
  if (next.dashboardShowFlowTooltips === false && previousSettings?.dashboardShowFlowTooltips !== false) {
    state.flowTooltipWarmUntil = 0;
    if (activeHover?.kind === 'topo') hideTooltip({ keepPath: true });
  }
  if ('dashboardFlowMode' in next) {
    const nextFlowMode = next.dashboardFlowMode === 'stagger' ? 'stagger' : 'sync';
    if (state.flowMode !== nextFlowMode) {
      state.flowMode = nextFlowMode;
      state.motion = 'update';
      needsRender = true;
    }
  }
  if ('tokenRateMode' in next) {
    const nextRateMode = next.tokenRateMode === 'burn' ? 'burn' : 'speed';
    if (state.rateMode !== nextRateMode) {
      state.rateMode = nextRateMode;
      state.motion = 'update';
      needsRender = true;
    }
  }
  if (['syncWeekStartsOn', 'modelAliases', 'modelAliasGrouping', 'projectsEnabled'].some(key =>
    key in next && JSON.stringify(next[key]) !== JSON.stringify(previousSettings?.[key]))) {
    if (state.periodKey === 'week' && state.drawer
      && next.syncWeekStartsOn !== undefined && next.syncWeekStartsOn !== previousSettings?.syncWeekStartsOn) {
      closeDrawer();
    }
    syncedSessionPagesByPeriod.clear();
    syncedSessionPagesRequests.clear();
    if (latestBaseStats) state.stats = applyLocalSessionActivity(allTimeSessions ? allTimeSessions.attach(latestBaseStats) : latestBaseStats);
    if (!destinationChanged) ensureSyncedSessionPages();
    needsRender = true;
  }
  if ('showLimitUsed' in next || 'homeVendorColors' in next || 'showToolIcons' in next
    || 'sessionContextMetric' in next || 'homeLimitAccountCount' in next
    || 'showHomeLimitProviderNames' in next || 'limitProviders' in next || 'limitProviderOrder' in next || 'limitsEnabled' in next
    || 'maskLimitAccountEmails' in next || 'showHomeLimitBars' in next
    || 'limitProviderHiddenItems' in next || 'sessionTitlesEnabled' in next) {
    if ('sessionTitlesEnabled' in next && next.sessionTitlesEnabled !== previousSettings?.sessionTitlesEnabled) {
      syncedSessionPagesByPeriod.clear();
      syncedSessionPagesRequests.clear();
      let base = latestBaseStats || state.stats;
      if (next.sessionTitlesEnabled === false && base && sessionTitleDisplayApi?.withoutSessionTitleStats) {
        base = sessionTitleDisplayApi.withoutSessionTitleStats(base);
        latestBaseStats = base;
      }
      if (base) state.stats = applyLocalSessionActivity(allTimeSessions ? allTimeSessions.attach(base) : base);
      if (!destinationChanged) ensureSyncedSessionPages();
      if (state.drawer?.kind === 'session') {
        const s = state.drawer.session;
        const redactMember = (m) => ({
          ...m,
          title: m.projectLabel || m.modelLabel || m.clientLabel || m.sessionId || m.key || ''
        });
        const redactGroup = (grp) => (grp ? {
          ...grp,
          title: grp.subagentGroup
            ? (grp.projectLabel || grp.clientLabel || grp.sessionId || grp.key || '')
            : grp.title,
          ...(Array.isArray(grp.groupRows) ? { groupRows: grp.groupRows.map(redactMember) } : {})
        } : grp);
        const updateBackButtonLabel = (grp) => {
          if (!grp || !els.drawerBody) return;
          const nextBackText = `← ${escapeHtml(grp.title || grp.projectLabel || grp.clientLabel || '')}`;
          const backPattern = /(<button[^>]*class="dash-drawer-back"[^>]*>)[\s\S]*?(<\/button>)/;
          if (typeof els.drawerBody.innerHTML === 'string' && backPattern.test(els.drawerBody.innerHTML)) {
            els.drawerBody.innerHTML = els.drawerBody.innerHTML.replace(backPattern, (_, open, close) => `${open}${nextBackText}${close}`);
          }
          if (typeof state.drawer.detailBaseGrid === 'string' && backPattern.test(state.drawer.detailBaseGrid)) {
            state.drawer.detailBaseGrid = state.drawer.detailBaseGrid.replace(backPattern, (_, open, close) => `${open}${nextBackText}${close}`);
          }
        };
        if (next.sessionTitlesEnabled === false) {
          const fallbackTitle = s.sessionGroup && !s.subagentGroup
            ? s.title
            : (s.projectLabel || s.clientLabel || s.sessionId || s.key || '');
          const redactedRows = Array.isArray(s.groupRows)
            ? s.groupRows.map(redactMember)
            : s.groupRows;
          const nextSession = {
            ...s,
            title: fallbackTitle,
            ...(Array.isArray(redactedRows) ? { groupRows: redactedRows } : {})
          };
          const prevTitle = state.drawer.redactedFromTitle ?? s.title;
          const prevRows = state.drawer.redactedFromGroupRows ?? s.groupRows;
          const prevReturnToGroup = state.drawer.redactedFromReturnToGroup ?? state.drawer.returnToGroup;
          const nextReturnToGroup = prevReturnToGroup ? redactGroup(prevReturnToGroup) : undefined;
          if (s.sessionGroup && Array.isArray(redactedRows) && typeof openDrawer === 'function') {
            openDrawer({ kind: 'session', session: nextSession, groupScrollTop: els.drawerBody.scrollTop });
            state.drawer = {
              ...state.drawer,
              redactedFromTitle: prevTitle,
              redactedFromGroupRows: prevRows
            };
          } else {
            state.drawer = {
              ...state.drawer,
              session: nextSession,
              redactedFromTitle: prevTitle,
              ...(Array.isArray(prevRows) ? { redactedFromGroupRows: prevRows } : {}),
              ...(nextReturnToGroup ? { returnToGroup: nextReturnToGroup, redactedFromReturnToGroup: prevReturnToGroup } : {})
            };
            if (els.drawerTitle) els.drawerTitle.textContent = fallbackTitle;
            if (nextReturnToGroup) updateBackButtonLabel(nextReturnToGroup);
          }
        } else if (state.drawer.redactedFromTitle || state.drawer.redactedFromGroupRows || state.drawer.redactedFromReturnToGroup) {
          const restoredReturnToGroup = state.drawer.redactedFromReturnToGroup || state.drawer.returnToGroup;
          const restoredSession = {
            ...s,
            title: state.drawer.redactedFromTitle || s.title,
            ...(Array.isArray(state.drawer.redactedFromGroupRows) ? { groupRows: state.drawer.redactedFromGroupRows } : {})
          };
          if (s.sessionGroup && Array.isArray(restoredSession.groupRows) && typeof openDrawer === 'function') {
            openDrawer({ kind: 'session', session: restoredSession, groupScrollTop: els.drawerBody.scrollTop });
          } else {
            state.drawer = {
              ...state.drawer,
              session: restoredSession,
              ...(restoredReturnToGroup ? { returnToGroup: restoredReturnToGroup } : {})
            };
            if (els.drawerTitle) els.drawerTitle.textContent = restoredSession.title;
            if (restoredReturnToGroup) updateBackButtonLabel(restoredReturnToGroup);
          }
        }
      }
    }
    needsRender = true;
  }
  if (typeof syncDashboardSettings === 'function') syncDashboardSettings(state.settings);
  if (next.liveTokenRateScope !== undefined && next.liveTokenRateScope !== previousSettings?.liveTokenRateScope) needsRender = true;
  if (next.dashboardShowVelocity !== undefined && next.dashboardShowVelocity !== previousSettings?.dashboardShowVelocity
    || next.dashboardShowQuotas !== undefined && next.dashboardShowQuotas !== previousSettings?.dashboardShowQuotas
    || next.dashboardHighlightLowLimits !== undefined && next.dashboardHighlightLowLimits !== previousSettings?.dashboardHighlightLowLimits
    || next.dashboardQuotaProviderOrder !== undefined && next.dashboardQuotaProviderOrder !== previousSettings?.dashboardQuotaProviderOrder) needsRender = true;
  if (needsRender) render();
});

window.tokenMonitor.onStatsPush?.((payload) => {
  if (!payload) return;
  if (payload.event === 'status') {
    state.streamConnected = Boolean(payload.data?.connected);
    if (payload.data?.mode) state.statsMode = payload.data.mode;
    return;
  }
  if (payload.event === 'session-activity') {
    localSessionActivity = payload.data || null;
    if (state.stats) {
      const next = applyLocalSessionActivity(state.stats);
      if (next !== state.stats) {
        state.stats = next;
        state.motion = 'update';
        render();
      }
    }
    return;
  }
  if (payload.data?.stats) {
    const streamUpdate = !['local', 'presentation', 'read'].includes(payload.data.reason);
    if (streamUpdate) state.streamConnected = true;
    if (applyIncomingStats(payload.data.stats, { fromPush: true, mode: payload.data?.mode || '' })) {
      if (streamUpdate) {
        state.lastStreamPushSeq = statsPushSeq;
        state.failedStatsRequestSeq = 0;
      }
      state.motion = 'update';
      render();
    }
  }
});

reducedMotionMedia?.addEventListener?.('change', () => {
  if (state.reduceMotion !== 'system') return;
  applyReduceMotionPreference('system');
  render();
});

function handleDashboardHistoryChanged() {
  if (document.hidden) {
    refreshQueued = true;
    return;
  }
  void refresh();
}

window.tokenMonitor.onDashboardHistoryChanged?.(handleDashboardHistoryChanged);

window.tokenMonitor.onDashboardLiveRates?.((readings) => {
  desktopLiveRates = readings;
  render();
});

els.velocityFigure?.addEventListener('click', () => {
  void saveDashboardSettings(() => ({
    tokenRateMode: state.rateMode === 'burn' ? 'speed' : 'burn'
  }), { shortcut: true });
});

document.addEventListener('pointerdown', (ev) => {
  if (state.deviceMenuOpen
    && !ev.target.closest?.('#dashDeviceScope')
    && !ev.target.closest?.('#dashDeviceMenu')) {
    setDeviceMenuOpen(false);
  }
});

els.stage?.addEventListener('scroll', hideTooltip, { passive: true });

window.tokenMonitor.onSystemMetric?.(async metric => {
  if (!state.settings?.systemMonitorEnabled) return;
  if (!globalThis.SystemMonitor?.active) await syncSystemTab();
  if (!globalThis.SystemMonitor?.active) return;
  closeDrawer({ restoreFocus: false });
  state.selectedDeviceId = 'all';
  globalThis.SystemMonitor.focus(metric, state.settings?.deviceId);
  openTab('system');
});

document.getElementById('recapTab')?.addEventListener('pointerdown', () => {
  if (!recapController) recapViewApi?.prime();
});

els.tabsContainer.addEventListener('click', event => {
  const tab = event.target.closest('.dash-tab[data-tab]');
  if (!tab) return;
  if (state.tab === tab.dataset.tab) return;
  openTab(tab.dataset.tab);
  // Found without the widget's invitation, which then has nothing left to say.
  if (state.tab === 'recap') window.tokenMonitor.recap?.seen();
});

function openTab(id) {
  if (id === 'recap' && !recapController) recapViewApi?.prime();
  hideTooltip();
  state.tab = id;
  state.motion = 'entry';
  syncSegmentSelection(els.tabsContainer.querySelectorAll('[data-tab]'), 'tab', state.tab);
  syncSegIndicator(els.tabsContainer);
  render();
}

/** Asked for outside the Dashboard, where the year on offer is that of every device. */
function playRecap() {
  closeDrawer({ restoreFocus: false });
  state.selectedDeviceId = 'all';
  recapPlayWanted = true;
  openTab('recap');
}
window.tokenMonitor.recap?.onPlay(playRecap);

function updateTrendSelection() {
  hideTooltip();
  state.soloKey = null;
  state.motion = 'series';
  render();
}

els.trendFilter.addEventListener('toggle', (event) => {
  const open = event.newState === 'open';
  els.trendFilterTrigger.setAttribute('aria-expanded', String(open));
  if (!open) els.trendFilterSearch.value = '';
  else renderTrendFilter(trendHistory());
});
els.trendFilterSearch.addEventListener('input', () => renderTrendFilter(trendHistory()));
els.trendFilterOptions.addEventListener('change', (event) => {
  const input = event.target.closest('[data-trend-series]');
  if (!input) return;
  const selection = state.trendSelection[state.stackBy];
  if (input.checked) selection.add(input.dataset.trendSeries);
  else selection.delete(input.dataset.trendSeries);
  updateTrendSelection();
});
els.trendFilterClear.addEventListener('click', () => {
  state.trendSelection[state.stackBy].clear();
  els.trendFilterSearch.focus();
  updateTrendSelection();
});

els.stackBtns.forEach((b) => b.addEventListener('click', () => {
  if (state.stackBy === b.dataset.stack) return;
  hideTooltip();
  state.stackBy = b.dataset.stack;
  state.soloKey = null;
  state.motion = 'series';
  activateSegButton(els.stackBtns, b);
  render();
}));

els.modeBtns.forEach((b) => b.addEventListener('click', () => {
  if (state.mode === b.dataset.mode) return;
  hideTooltip();
  state.mode = b.dataset.mode;
  state.motion = 'update';
  activateSegButton(els.modeBtns, b);
  render();
}));

els.trendMetricBtns.forEach((b) => b.addEventListener('click', () => {
  if (state.trendMetric === b.dataset.tmetric) return;
  hideTooltip();
  state.trendMetric = b.dataset.tmetric;
  state.motion = 'update';
  activateSegButton(els.trendMetricBtns, b);
  render();
}));

const dashboardQuotaOrderDrag = window.TokenMonitorRowDragController?.createRowDragController({
  dragSort: window.TokenMonitorVerticalDragSort,
  getList: () => dashboardSettings.quotaOrderList,
  getScrollPanel: () => dashboardSettings.popover,
  rowSelector: '[data-quota-provider]',
  idKey: 'quotaProvider',
  dragStartSelector: '.preference-order-handle',
  applyOrder: applyDashboardQuotaOrder,
  mirrorOrder: order => void saveDashboardQuotaOrder(order),
  requestRender: () => renderDashboardQuotaOrder(state.settings)
});

function dashboardQuotaOrderRows() {
  return Array.from(dashboardSettings.quotaOrderList.querySelectorAll('[data-quota-provider]'));
}

function applyDashboardQuotaOrder(order) {
  const list = dashboardSettings.quotaOrderList;
  const rows = new Map(dashboardQuotaOrderRows().map(row => [row.dataset.quotaProvider, row]));
  const focused = list.contains(document.activeElement) ? document.activeElement : null;
  for (const id of order) list.append(rows.get(id));
  renderedMarkup.delete(list);
  focused?.focus({ preventScroll: true });
}

function saveDashboardQuotaOrder(order) {
  let value = '';
  if (order) {
    const current = queuedDashboardQuotaOrder?.dashboardQuotaProviderOrder
      ?? state.settings.dashboardQuotaProviderOrder;
    const full = [...new Set([...(current || '').split(',').filter(Boolean), ...order])];
    value = window.TokenMonitorSettingsListFilter.mergeSubsetOrder(full, order).join(',');
  }
  queuedDashboardQuotaOrder = { dashboardQuotaProviderOrder: value };
  dashboardSettings.quotaOrderReset.disabled = !value;
  if (!order) renderDashboardQuotaOrder(state.settings);
  return saveDashboardSettings(queuedDashboardQuotaOrder);
}

function renderDashboardQuotaOrder(settings) {
  if (dashboardQuotaOrderDrag?.deferRender()) return;
  const list = dashboardSettings.quotaOrderList;
  const order = queuedDashboardQuotaOrder?.dashboardQuotaProviderOrder ?? settings.dashboardQuotaProviderOrder;
  const options = modelApi.dashboardQuotaProviders(state.stats, { ...settings, dashboardQuotaProviderOrder: order });
  dashboardSettings.quotaOrderReset.disabled = !order;
  const changed = patchDashboardMarkup(list, options.map(({ id, label }) =>
    `<div class="home-limit-provider-row" data-key="${escapeHtml(id)}" data-quota-provider="${escapeHtml(id)}">`
    + `<span class="tool-preference-name">${escapeHtml(label)}</span>`
    + `<button type="button" class="preference-order-handle" aria-label="${escapeHtml(t('settings.views.reorderView', { name: label }))}" aria-keyshortcuts="ArrowUp ArrowDown Home End"${options.length < 2 ? ' disabled' : ''}></button></div>`
  ).join(''));
  if (!changed) return;
  for (const row of dashboardQuotaOrderRows()) {
    row.onpointerdown = event => dashboardQuotaOrderDrag?.startRowDrag(event, row.dataset.quotaProvider);
  }
}

function renderDashboardBackdrop(settings) {
  const options = [
    ['inherit', 'settings.edgeDock.macBackdropInherit'],
    ['solid', 'dashboard.settings.backdropSolid']
  ];
  if (state.platform === 'darwin') {
    options.push(['vibrancy', 'settings.appearance.macBackdropVibrancy']);
    if (nativeMaterialState.liquidGlassSupported) {
      options.push(['liquid-glass', 'settings.appearance.macBackdropLiquidGlass'],
        ['liquid-glass-clear', 'settings.appearance.macBackdropLiquidGlassClear']);
    }
  } else if (state.platform === 'win32') {
    options.push(['acrylic', 'settings.appearance.windowsBackdropAcrylic']);
    if (window.TokenMonitorWindowsBackdropMode.supportsWindowsMica(state.osRelease)) {
      options.push(['mica', 'settings.appearance.windowsBackdropMica'],
        ['mica-alt', 'settings.appearance.windowsBackdropMicaAlt']);
    }
    options.push(['accent', 'settings.appearance.windowsBackdropAccent']);
  }
  const select = dashboardSettings.backdrop;
  const markup = options.map(([mode, key]) => `<option value="${mode}">${escapeHtml(t(key))}</option>`).join('');
  if (markup !== dashboardBackdropOptionsMarkup) {
    select.innerHTML = markup;
    dashboardBackdropOptionsMarkup = markup;
  }
  const mode = settings?.dashboardBackdrop || 'inherit';
  select.value = options.some(([value]) => value === mode)
    ? mode
    : state.platform === 'darwin' && mode.startsWith('liquid-glass') ? 'vibrancy'
      : state.platform === 'win32' && (mode === 'mica' || mode === 'mica-alt') ? 'acrylic'
        : 'inherit';
}

function showDashboardQuotaOrder(open, { focus = true } = {}) {
  dashboardSettings.main.classList.toggle('hidden', open);
  dashboardSettings.quotaOrder.classList.toggle('hidden', !open);
  dashboardSettings.popover.setAttribute('aria-labelledby', open ? 'dashQuotaOrderTitle' : 'dashSettingsTitle');
  dashboardSettings.popover.scrollTop = 0;
  if (open) renderDashboardQuotaOrder(state.settings);
  if (focus) (open ? dashboardSettings.quotaOrderBack : dashboardSettings.quotaOrderOpen).focus();
}

dashboardSettings.quotaOrderOpen?.addEventListener('click', () => showDashboardQuotaOrder(true));
dashboardSettings.quotaOrderBack?.addEventListener('click', () => showDashboardQuotaOrder(false));
dashboardSettings.quotaOrderReset?.addEventListener('click', () => {
  void saveDashboardQuotaOrder(null);
});
dashboardSettings.quotaOrderList?.addEventListener('keydown', event => {
  const handle = event.target.closest('.preference-order-handle');
  if (!handle) return;
  const order = dashboardQuotaOrderRows().map(row => row.dataset.quotaProvider);
  const id = handle.closest('[data-quota-provider]').dataset.quotaProvider;
  const from = order.indexOf(id);
  const to = { ArrowUp: from - 1, ArrowDown: from + 1, Home: 0, End: order.length - 1 }[event.key];
  if (to === undefined) return;
  event.preventDefault();
  if (to < 0 || to >= order.length || from === to) return;
  order.splice(from, 1);
  order.splice(to, 0, id);
  applyDashboardQuotaOrder(order);
  void saveDashboardQuotaOrder(order);
});

const dashboardSelectControls = [dashboardSettings.ribbonMode, dashboardSettings.flowMode, dashboardSettings.backdrop, dashboardSettings.windowBehavior].map(select =>
  window.TokenMonitorSelectControl?.enhance(select, { align: 'end' }));
// The drawer builds its forms on demand, so its selects follow the main
// window's auto-enhancement rather than a fixed list.
if (els.drawerBody && window.TokenMonitorAppSelects) {
  const drawerSelects = window.TokenMonitorAppSelects.mount({ document, t, fonts: fontSettingsApi, root: els.drawerBody });
  window.addEventListener('unload', () => drawerSelects.destroy(), { once: true });
}
dashboardSettings.popover?.addEventListener('toggle', event => {
  if (event.newState === 'closed') {
    dashboardSelectControls.forEach(control => control?.close());
    showDashboardQuotaOrder(false, { focus: false });
  }
});
dashboardSettings.choices?.addEventListener('click', event => {
  const button = event.target.closest('.period-tab-chip');
  if (!button || button.disabled) return;
  const selected = new Set(queuedDashboardPeriods || dashboardPeriodChoices(state.settings));
  const wasSelected = selected.has(button.value);
  if (wasSelected && selected.size === 1) return;
  if (wasSelected) selected.delete(button.value);
  else selected.add(button.value);
  queuedDashboardPeriods = [...selected];
  syncDashboardSettings(state.settings);
  saveDashboardSettings({ dashboardVisiblePeriods: queuedDashboardPeriods });
});
dashboardSettings.popover?.addEventListener('change', (event) => {
  const input = event.target;
  if (input === dashboardSettings.follow) {
    void saveDashboardSettings({ dashboardFollowPeriodTabs: input.checked });
  } else if (input === dashboardSettings.velocity) {
    void saveDashboardSettings({ dashboardShowVelocity: input.checked });
  } else if (input === dashboardSettings.quotas) {
    void saveDashboardSettings({ dashboardShowQuotas: input.checked });
  } else if (input === dashboardSettings.highlightLowLimits) {
    void saveDashboardSettings({ dashboardHighlightLowLimits: input.checked });
  } else if (input === dashboardSettings.windowBehavior) {
    void saveDashboardSettings({ dashboardWindowBehavior: input.value });
  } else if (input === dashboardSettings.backdrop) {
    void saveDashboardSettings({ dashboardBackdrop: input.value });
  } else if (input === dashboardSettings.ribbonMode) {
    void saveDashboardSettings({ dashboardRibbonMode: input.value });
  } else if (input === dashboardSettings.flowMode) {
    void saveDashboardSettings({ dashboardFlowMode: input.value });
  } else if (input === dashboardSettings.flowTooltips) {
    void saveDashboardSettings({ dashboardShowFlowTooltips: input.checked });
  }
});
document.getElementById('dashOpenAppSettings')?.addEventListener('click', () => {
  dashboardSettings.popover.hidePopover();
  window.tokenMonitor.dashboard.openAppSettings();
});

els.stageViewBtns.forEach((b) => b.addEventListener('click', () => {
  const nextView = b.dataset.view;
  if (!nextView) return;
  void saveDashboardSettings(() => {
    if (state.stageView === nextView) return null;
    hideTooltip();
    clearTopologyFocus();
    return { dashboardStageView: nextView };
  }, { shortcut: true });
}));

els.heatmapMetricBtns.forEach((b) => b.addEventListener('click', () => {
  void saveDashboardSettings(() => {
    if (state.heatmapMetric === b.dataset.val) return null;
    hideTooltip();
    return { dashboardHeatmapMetric: b.dataset.val };
  }, { shortcut: true });
}));

els.skylineColorBtns?.forEach((b) => b.addEventListener('click', () => {
  const nextColor = b.dataset.color === 'tool' ? 'tool' : 'heat';
  if (state.skylineColorMode === nextColor) return;
  hideTooltip();
  state.skylineColorMode = nextColor;
  state.motion = 'update';
  activateSegButton(els.skylineColorBtns, b);
  render();
}));

els.skylineReset?.addEventListener('click', () => {
  dismissSkylineHint();
  skylineController?.resetCamera?.();
});

els.breakdownMetricBtns.forEach(button => button.addEventListener('click', () => {
  if (state.breakdownMetric === button.dataset.sort) return;
  state.breakdownMetric = button.dataset.sort;
  activateSegButton(els.breakdownMetricBtns, button);
  state.motion = 'update';
  render();
}));

els.breakdownModeBtns.forEach((b) => b.addEventListener('click', () => {
  if (state.breakdownMode === b.dataset.bd) return;
  state.breakdownMode = b.dataset.bd;
  state.motion = 'update';
  activateSegButton(els.breakdownModeBtns, b);
  render();
}));

els.workModeBtns.forEach((b) => b.addEventListener('click', () => {
  if (state.workMode === b.dataset.work) return;
  state.workMode = b.dataset.work;
  state.motion = 'update';
  activateSegButton(els.workModeBtns, b);
  render();
}));

els.deviceMenu?.addEventListener('keydown', (event) => {
  const items = Array.from(els.deviceMenu.querySelectorAll('.dash-device-menu-item'));
  fixedPeriodRangesApi.handlePeriodMenuNavigation(event, {
    currentIndex: items.indexOf(document.activeElement),
    itemCount: items.length,
    focusIndex: index => items[index].focus()
  });
});
function selectDashboardDevice(id) {
  if (state.selectedDeviceId === id) return;
  hideTooltip();
  closeDrawer();
  state.selectedDeviceId = id;
  state.motion = 'update';
  render();
}

els.deviceMenu?.addEventListener('click', (ev) => {
  const item = ev.target.closest('.dash-device-menu-item');
  if (!item) return;
  ev.stopPropagation();
  setDeviceMenuOpen(false);
  els.deviceTrigger.focus({ preventScroll: true });
  selectDashboardDevice(item.dataset.device);
});

function previewTopologyNode(ev) {
  const node = ev.target.closest('.topo-node[data-topo-kind]');
  if (!node) return;
  const kind = node.dataset.topoKind;
  const id = node.dataset.topoId;
  if (!kind || !id || ev.relatedTarget?.closest?.('.topo-node[data-topo-kind]') === node) return;
  const warm = (activeHover?.kind === 'topo' && els.tooltip.dataset.visible === 'true')
    || performance.now() < state.flowTooltipWarmUntil;
  state.flowTooltipWarmUntil = 0;
  if (activeHover?.kind === 'topo') hideTooltip();
  applyTopologyFocus(kind, id);
  // Keep the path highlighted across live refreshes even without a popover.
  const hover = { kind: 'topo', nodeKind: kind, nodeId: id };
  activeHover = hover;
  if (state.settings.dashboardShowFlowTooltips === false) return;
  if (warm || (ev.type === 'focusin' && node.matches(':focus-visible'))) {
    showTopologyTooltip(kind, id, node);
    return;
  }
  hover.timer = setTimeout(() => {
    if (activeHover !== hover) return;
    if (state.tab !== 'activity' || state.stageView !== 'flow' || !node.isConnected
      || node.dataset.topoId !== id || node.dataset.topoKind !== kind) {
      clearTopologyFocus();
      hideTooltip();
      return;
    }
    showTopologyTooltip(kind, id, node);
  }, 350);
}

// Idle sessions unfold a batch at a time; opening the flow for running ones adds none.
const TOPOLOGY_IDLE_BATCH = 12;

function handleTopologyMore(more) {
  const action = more.dataset.topoMore;
  if (action === 'finished') {
    // The parent's details list every subagent, however many have finished.
    const parent = state.flowView?.endpoints.find((ep) => `more:${ep.id}` === more.dataset.topoId);
    if (parent?.raw) openDrawer({ kind: 'session', session: parent.raw });
    return;
  }
  if (action === 'list') {
    if (state.workMode !== 'sessions') els.workModeBtns.find((b) => b.dataset.work === 'sessions')?.click();
    els.workPanel?.closest('.dash-work-col')?.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
    return;
  }
  state.flowOpen = action !== 'less';
  if (action !== 'open') state.flowIdleLimit = action === 'less' ? 0 : state.flowIdleLimit + TOPOLOGY_IDLE_BATCH;
  state.motion = 'update';
  render();
}

function leaveTopologyNode(ev) {
  const left = ev.target.closest('.topo-node[data-topo-kind]');
  const entered = ev.relatedTarget?.closest?.('.topo-node[data-topo-kind]');
  if (left && !entered) {
    clearTopologyFocus();
    if (activeHover?.kind === 'topo') {
      // Only an open preview earns a fast switch across the gaps between nodes.
      if (ev.type === 'pointerout' && els.tooltip.dataset.visible === 'true') {
        state.flowTooltipWarmUntil = performance.now() + 500;
      }
      hideTooltip();
    }
  }
}

els.topology?.addEventListener('pointerover', previewTopologyNode);
els.topology?.addEventListener('pointerout', leaveTopologyNode);
els.topology?.addEventListener('focusin', previewTopologyNode);
els.topology?.addEventListener('focusout', leaveTopologyNode);
els.topology?.addEventListener('pointerleave', () => {
  clearTopologyFocus();
  if (activeHover?.kind === 'topo') hideTooltip();
});

els.velocityModels?.addEventListener('scroll', () => {
  syncScrollFades(els.velocityModels);
  if (activeHover?.kind === 'velocity') hideTooltip();
}, { passive: true });
els.velocityModels?.addEventListener('pointerover', (ev) => {
  const row = ev.target.closest('.dash-velocity-model[data-model]');
  if (row) showVelocityModelTooltip(row);
  else if (activeHover?.kind === 'velocity') hideTooltip();
});
els.velocityModels?.addEventListener('pointerleave', () => {
  if (activeHover?.kind === 'velocity') hideTooltip();
});

els.topologyToggle?.addEventListener('click', () => handleTopologyMore(els.topologyToggle));
els.topology?.addEventListener('click', (ev) => {
  const more = ev.target.closest('[data-topo-more]');
  if (more) {
    clearTopologyFocus();
    if (activeHover?.kind === 'topo') hideTooltip();
    handleTopologyMore(more);
    return;
  }
  const node = ev.target.closest('.topo-node[data-topo-kind]');
  const graph = state.flowView;
  if (!node || !graph) return;
  clearTopologyFocus();
  if (activeHover?.kind === 'topo') hideTooltip();
  const kind = node.dataset.topoKind;
  const id = node.dataset.topoId;
  if (kind === 'device') {
    const device = graph.devices.find((d) => d.id === id);
    if (!device) return;
    if (state.overview?.fleet?.isFleetMode) {
      selectDashboardDevice(state.selectedDeviceId === device.id ? 'all' : device.id);
      return;
    }
    if (device.raw) openDrawer({ kind: 'machine', machine: device.raw });
    return;
  }
  if (kind === 'hub') {
    const hub = graph.hubs.find((h) => h.id === id);
    if (!hub) return;
    if (graph.mode === 'sessions') {
      openDrawer({ kind: 'workspace', workspace: hub.raw || hub, hubId: hub.raw ? null : hub.id });
    } else if (hub.raw) {
      openDrawer({ kind: 'client', item: hub.raw });
    }
    return;
  }
  if (kind === 'endpoint') {
    const ep = graph.endpoints.find((item) => item.id === id);
    if (!ep?.raw) return;
    if (graph.mode === 'sessions') openDrawer({ kind: 'session', session: ep.raw });
    else openDrawer({ kind: 'model', item: ep.raw });
    return;
  }
  if (kind === 'subagent') {
    const sub = graph.subagents.find((item) => item.id === id);
    const parent = graph.endpoints.find((item) => item.id === sub?.parentId);
    if (!sub?.raw || !parent?.raw) return;
    // Open it as a member of its parent, so Back leads to the whole group.
    openDrawer({
      kind: 'session', session: sub.raw, returnToGroup: parent.raw, groupScrollTop: 0,
      memberIndex: parent.raw.groupRows.indexOf(sub.raw)
    });
  }
});
els.topology?.addEventListener('keydown', handleKeyboardClick);

function highlightAttribution(row) {
  const overview = state.overview;
  if (!overview) return;
  const kind = row?.dataset.bdKind;
  const id = row?.dataset.bdId;
  const item = (kind === 'client' ? overview.tools : overview.models).find(entry => entry.id === id);
  const related = new Set(item ? relatedBreakdown(overview, kind, item).map(entry => entry.id) : []);
  for (const el of els.breakdown.querySelectorAll('[data-bd-kind]')) {
    el.classList.toggle('is-linked', el.dataset.bdKind !== kind && related.has(el.dataset.bdId));
  }
  for (const el of els.workPanel.querySelectorAll('[data-session-key]')) {
    const session = item && overview.sessions.find(s => s.key === el.dataset.sessionKey);
    el.classList.toggle('is-linked', Boolean(session && modelApi.attributedTokens(session, overview.periodKey, kind, id) > 0));
  }
}

for (const event of ['pointerover', 'focusin']) {
  els.breakdown?.addEventListener(event, ev => {
    const row = ev.target.closest('[data-bd-kind]');
    if (row && !row.contains(ev.relatedTarget)) highlightAttribution(row);
  });
}
for (const event of ['pointerout', 'focusout']) {
  els.breakdown?.addEventListener(event, ev => {
    const row = ev.target.closest('[data-bd-kind]');
    if (row && !row.contains(ev.relatedTarget)) highlightAttribution(null);
  });
}

els.breakdown?.addEventListener('click', (ev) => {
  const rowEl = ev.target.closest('.dash-bd-row[data-bd-kind]');
  if (!rowEl || !state.overview) return;
  const kind = rowEl.dataset.bdKind;
  const id = rowEl.dataset.bdId;
  const list = kind === 'model' ? state.overview.models : state.overview.tools;
  const item = (list || []).find((entry) => entry.id === id);
  if (item) openDrawer({ kind, item });
});
els.breakdown?.addEventListener('keydown', handleKeyboardClick);

els.workPanel?.addEventListener('scroll', revealMoreSessions, { passive: true });
els.workPanel?.addEventListener('click', (ev) => {
  if (!state.overview) return;
  const devRow = ev.target.closest('.dash-device-row[data-device-id]');
  if (devRow) {
    const fleet = state.overview.fleet;
    const machine = (fleet?.machines || []).find((m) => m.deviceId === devRow.dataset.deviceId);
    if (!machine) return;
    if (fleet?.isFleetMode && state.selectedDeviceId !== machine.deviceId) {
      selectDashboardDevice(machine.deviceId);
      return;
    }
    openDrawer({ kind: 'machine', machine });
    return;
  }
  const wsRow = ev.target.closest('.dash-project-row[data-ws-key]');
  if (wsRow) {
    const ws = (state.overview.workspaces || []).find((w) => w.key === wsRow.dataset.wsKey);
    if (ws) openDrawer({ kind: 'workspace', workspace: ws });
    return;
  }
  const sessRow = ev.target.closest('.dash-session-row[data-session-key]');
  if (sessRow) {
    const session = (state.overview.sessions || []).find((s) => s.key === sessRow.dataset.sessionKey);
    if (session) openDrawer({ kind: 'session', session });
  }
});
els.workPanel?.addEventListener('keydown', handleKeyboardClick);
els.dailyLedger?.addEventListener('keydown', handleKeyboardClick);
els.legend?.addEventListener('keydown', handleKeyboardClick);

els.drawerClose?.addEventListener('click', closeDrawer);
els.drawerScrim?.addEventListener('click', closeDrawer);
els.drawerBody?.addEventListener('click', (ev) => {
  const axis = ev.target.closest('[data-workspace-axis]')?.dataset.workspaceAxis;
  if (axis && state.drawer?.kind === 'workspace') {
    state.drawer.workspaceAxis = axis;
    renderUsageDrawer('workspace', state.drawer.workspace);
    return;
  }
  const row = ev.target.closest('[data-related-kind], [data-related-session]');
  if (!row) return;
  const kind = row.dataset.relatedKind;
  if (kind) {
    const list = kind === 'model' ? state.overview.models : state.overview.tools;
    const item = list.find(entry => entry.id === row.dataset.relatedId);
    if (item) openDrawer({ kind, item });
  } else {
    const session = state.overview.sessions.find(entry => entry.key === row.dataset.relatedSession);
    if (session) openDrawer({ kind: 'session', session });
  }
});

els.drawerBody?.addEventListener?.('click', (ev) => {
  const backBtn = ev.target?.closest?.('.dash-drawer-back');
  if (backBtn && state.drawer?.returnToGroup) {
    const origGroup = state.drawer.redactedFromReturnToGroup;
    const { returnToGroup, groupScrollTop, memberIndex } = state.drawer;
    openDrawer({ kind: 'session', session: returnToGroup, groupScrollTop });
    els.drawerBody.querySelector?.(`[data-drawer-member-idx="${memberIndex}"]`)?.focus?.({ preventScroll: true });
    if (origGroup && state.drawer?.kind === 'session') {
      state.drawer = {
        ...state.drawer,
        redactedFromTitle: origGroup.title,
        redactedFromGroupRows: origGroup.groupRows
      };
    }
    return;
  }
  const memberRow = ev.target?.closest?.('.dash-drawer-member-row[data-drawer-member-idx]');
  if (memberRow) {
    const idx = Number(memberRow.dataset.drawerMemberIdx);
    const member = state.drawer?.groupMembers?.[idx];
    if (member) {
      const origRows = state.drawer.redactedFromGroupRows;
      const origGroup = origRows
        ? {
            ...(state.drawer.rawGroupSession || state.drawer.session),
            title: state.drawer.redactedFromTitle || state.drawer.session?.title,
            groupRows: origRows
          }
        : null;
      openDrawer({
        kind: 'session',
        session: member,
        groupScrollTop: els.drawerBody.scrollTop,
        memberIndex: idx,
        returnToGroup: state.drawer.rawGroupSession || state.drawer.session
      });
      if (origGroup && state.drawer?.kind === 'session') {
        state.drawer = {
          ...state.drawer,
          redactedFromTitle: origRows[idx]?.title || member.title,
          redactedFromReturnToGroup: origGroup
        };
      }
    }
  }
});
els.drawerBody?.addEventListener?.('keydown', handleKeyboardClick);
window.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    state.flowTooltipWarmUntil = 0;
    if (state.drawer) {
      ev.preventDefault();
      closeDrawer();
    }
    if (state.deviceMenuOpen) {
      setDeviceMenuOpen(false);
      els.deviceTrigger.focus({ preventScroll: true });
    }
    if (activeHover?.kind === 'topo') clearTopologyFocus();
    hideTooltip();
  }
});

els.refreshBtn.addEventListener('click', () => {
  if (state.tab === 'leaderboard') void dashboardLeaderboard?.refresh();
  void manualRefresh();
});
els.retryLoad.addEventListener('click', manualRefresh);
els.minBtn.addEventListener('click', () => window.tokenMonitor.dashboard.minimize());
els.closeBtn.addEventListener('click', () => window.tokenMonitor.dashboard.close());

els.chart.addEventListener('mousemove', (ev) => {
  const hit = ev.target.closest('.bar-hover');
  if (!hit || !state.chartModel) { hideTooltip(); return; }
  const i = Number(hit.getAttribute('data-i'));
  const candles = state.chartKind === 'candle';
  const entry = candles ? state.chartModel.candles[i] : state.chartModel.bars[i];
  if (!entry) { hideTooltip(); return; }
  const point = { x: ev.clientX, y: ev.clientY };
  activeHover = { kind: 'trend', chartKind: state.chartKind, key: candles ? entry.key : entry.label, point };
  if (candles) showCandleTooltip(entry, point);
  else showBarTooltip(entry, point);
});
els.chart.addEventListener('mouseleave', hideTooltip);

els.heatmap.addEventListener('pointermove', (ev) => {
  const svg = els.heatmap.querySelector('svg.dash-heatmap');
  if (svg && !svg.classList.contains('dash-heatmap--iso')) {
    const rect = svg.getBoundingClientRect();
    const view = svg.viewBox?.baseVal;
    if (rect.width > 0 && view && view.width > 0) {
      const vx = view.x + (ev.clientX - rect.left) * view.width / rect.width;
      const vy = view.y + (ev.clientY - rect.top) * view.height / rect.height;
      moveHeatmapSpotlight(vx, vy);
    }
  }
  const hit = ev.target.closest('.heat[data-d], .iso-col[data-d]');
  const rawDate = hit?.getAttribute('data-d');
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(rawDate || '')) ? rawDate : null;
  if (!hit || !date) {
    els.heatmap.querySelectorAll('[data-active="true"]').forEach((c) => c.removeAttribute('data-active'));
    if (activeHover?.kind === 'heat') hideTooltip();
    return;
  }
  if (activeHover?.kind !== 'heat' || activeHover.date !== date) {
    els.heatmap.querySelectorAll('[data-active="true"]').forEach((c) => c.removeAttribute('data-active'));
    hit.setAttribute('data-active', 'true');
  }
  activeHover = { kind: 'heat', date };
  const anchor = hit.querySelector('.iso-face-top') || hit;
  showHeatTooltip(date, state.dayMap && state.dayMap.get(date), anchor);
});
els.heatmap.addEventListener('pointerleave', hideHeatmapHover);
function openHeatmapDay(hit, keyboard = false) {
  const rawDate = hit?.getAttribute('data-d');
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(rawDate || '')) ? rawDate : null;
  if (!date) return;
  const day = (state.overview?.dailyLedger || []).find((d) => d.date === date);
  if (day) openDrawer({ kind: 'day', day, returnHeatmapDate: keyboard ? date : null });
}

els.heatmap.addEventListener('click', (ev) => openHeatmapDay(ev.target.closest('.heat[data-d], .iso-col[data-d]')));
els.heatmap.addEventListener('keydown', (ev) => {
  const selector = `${HEATMAP_DAY_SELECTOR}[tabindex]`;
  const hit = ev.target.closest(selector);
  if (!hit || ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
  if (ev.key === 'Enter' || ev.key === ' ') {
    ev.preventDefault();
    if (!ev.repeat) openHeatmapDay(hit, true);
    return;
  }
  const delta = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[ev.key];
  if (!delta && ev.key !== 'Home' && ev.key !== 'End') return;
  ev.preventDefault();
  const cells = [...els.heatmap.querySelectorAll(selector)];
  const last = cells.length - 1;
  const index = ev.key === 'Home' ? 0 : ev.key === 'End' ? last
    : Math.max(0, Math.min(last, cells.indexOf(hit) + delta));
  const next = cells[index];
  if (next === hit) return;
  els.heatmap.querySelector(`${selector}[tabindex="0"]`)?.setAttribute('tabindex', '-1');
  next.setAttribute('tabindex', '0');
  next.focus();
});

els.heroRibbon?.addEventListener('pointermove', (ev) => {
  const seg = ev.target.closest('.dash-ribbon-seg');
  if (!seg) {
    if (activeHover?.kind === 'ribbon') hideTooltip();
    return;
  }
  showRibbonTooltip(seg);
});
els.heroRibbon?.addEventListener('pointerleave', () => {
  if (activeHover?.kind === 'ribbon') hideTooltip();
});

els.heroAnatomy?.addEventListener('pointerenter', showHeroAnatomyTooltip);
els.heroAnatomy?.addEventListener('pointerleave', () => {
  if (activeHover?.kind === 'anatomy' && document.activeElement !== els.heroAnatomy) hideTooltip();
});
els.heroAnatomy?.addEventListener('focus', showHeroAnatomyTooltip);
els.heroAnatomy?.addEventListener('blur', () => {
  if (activeHover?.kind === 'anatomy') hideTooltip();
});

let resizeTimer = null;
window.addEventListener('resize', () => {
  hideTooltip();
  setDeviceMenuOpen(false);
  syncAllSegIndicators({ animate: false });
  skylineController?.resize?.();
  recapController?.resize?.();
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { state.motion = 'none'; render(); }, 120);
});

window.addEventListener('blur', hideTooltip);

function handleDashboardFocus() {
  if (!document.hidden) scheduleDashboardRefresh();
}

window.addEventListener('focus', handleDashboardFocus);

let dashboardPlugins = null;
boot().then(() => { dashboardPlugins = window.createDashboardPlugins?.({ state, t, syncSegIndicator }); });
