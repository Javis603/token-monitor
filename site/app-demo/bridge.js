// Stands in for the Electron preload bridges (src/electron/preload.js and
// edgeDock/preload.js) so the App's real renderer pages run on the website.
// Usage comes from demoFleet.js through the Hub's own aggregation; anything the
// demo does not model resolves to "nothing to show", like a fresh install.
//
// Edge Dock windows are separate pages, as in the App. Here the landing page's
// dock host (scripts/components/RealEdgeDock.jsx) plays the main process: it
// owns geometry and pointer focus, and this bridge fills in what only the page
// can build — the cells, from the renderer's own edgeDock/presentation.js.
import { DEMO_UPDATE_MS, demoStatsWithThroughputAt, demoStats, homepageDemoStats } from "./demoFleet.js";
import vendors from "../../src/shared/vendorPresentation.js";
import tokenRate from "../../src/electron/renderer/tokenRatePresentation.js";
import { demoUsageHistory } from "./demoHistoryData.js";

var params = new URLSearchParams(window.location.search);
var surface = params.get("surface") || "";
var embed = params.get("embed");
var heroPreview = embed === "hero" || embed === "hero-widget";
var hostedHero = heroPreview && window.frameElement?.closest("[data-hero-preview]");
var trayPreview = params.get("presentation") === "tray";
var composerPreview = params.get("presentation") === "composer";
var listeners = Object.create(null);
function getDemoHost() {
  try {
    if (window.parent !== window) return window.parent.tokenMonitorSiteDemo;
  } catch {
    // The standalone preview can also be framed by a different origin.
  }
}
var current = heroPreview
  ? (getDemoHost()?.opening?.() ?? homepageDemoStats(new Date()))
  : (getDemoHost()?.read() ?? demoStats(new Date()));
var widgetRateHistory = tokenRate.createLiveTokenRateHistory();
var DEMO_DOCK_LIMIT_PROVIDERS = ["claude", "codex", "antigravity"];
var DEMO_LIMIT_PROVIDERS = [...DEMO_DOCK_LIMIT_PROVIDERS, "opencode", "devin"];
// The website presents the App in dark appearance, including standalone demo pages.
var demoColorScheme = "dark";
var siteVendorColors = Object.fromEntries(vendors.VENDOR_PRESENTATION
  .filter(entry => ["#000000", "#16191e", "#1c1c1c"].includes(entry.color?.toLowerCase()))
  .map(entry => [entry.id, "#ffffff"]));
var settings = demoSettings();
var hostLayout = null;

// The hero's dashboard is a product preview fixed at its top; leaving any of
// its overflow regions scrollable would capture the page's wheel gestures.
if (embed === "hero") {
  // The poster already shows the initial readings at rest. Suppress the
  // Dashboard's entrance motion until the first populated frame is visible.
  settings.reduceMotion = "on";
  var heroEmbedStyle = document.createElement("style");
  heroEmbedStyle.textContent = ".dash-stage,.dash-topo-col-scroll,.dash-quotas-list,.dash-legend,.dash-ledger{overflow:hidden!important;}";
  document.head.appendChild(heroEmbedStyle);
  function enableDashboardScroll() {
    heroEmbedStyle.remove();
    document.removeEventListener("pointerdown", enableDashboardScroll, true);
    document.removeEventListener("keydown", enableDashboardScroll, true);
  }
  document.addEventListener("pointerdown", enableDashboardScroll, true);
  document.addEventListener("keydown", enableDashboardScroll, true);
}

function nativeMaterialState() {
  return { type: "vibrancy", colorScheme: demoColorScheme, reducedTransparency: false, highContrast: false, liquidGlassSupported: false };
}

// Start with the desktop defaults injected at build time and follow the
// website's language when it passes one.
function demoSettings() {
  var lang = params.get("lang");
  var demoLimitProviders = DEMO_LIMIT_PROVIDERS.join(",");
  return Object.assign({}, __TM_DEFAULT_SETTINGS__, {
    vendorColors: siteVendorColors,
    limitProviders: demoLimitProviders,
    limitProviderOrder: demoLimitProviders,
    homeLimitProviderOrder: demoLimitProviders,
    homeLimitAccountCount: DEMO_LIMIT_PROVIDERS.length,
    dashboardQuotaProviderOrder: demoLimitProviders,
    dashboardFlowMode: "stagger"
  }, trayPreview ? { trayMode: true } : {}, lang ? { language: lang } : {});
}

function clone(value) { return value == null ? value : JSON.parse(JSON.stringify(value)); }

function emit(name, payload) {
  (listeners[name] || []).forEach(function (fn) {
    try {
      if (payload && payload.__tmDemoArgs) fn.apply(null, payload.args);
      else fn(payload);
    } catch (error) { console.error(error); }
  });
}

function subscribe(name) {
  return function (fn) {
    (listeners[name] || (listeners[name] = [])).push(fn);
    return function unsubscribe() {
      listeners[name] = (listeners[name] || []).filter(function (other) { return other !== fn; });
    };
  };
}

function toHost(message) {
  if (window.parent !== window) window.parent.postMessage(Object.assign({ type: "tm-demo-event", surface: surface }, message), window.location.origin);
}

// ---- Edge Dock pages --------------------------------------------------------
function dockCells() {
  var presentation = window.TokenMonitorEdgeDockPresentation;
  if (!presentation) return [];
  return presentation.buildEdgeDockCells(current.stats, {
    items: dockItems(),
    limitsEnabled: settings.limitsEnabled !== false,
    limitProviders: settings.limitProviders,
    limitProviderOrder: settings.limitProviderOrder,
    localDeviceId: "macbook-pro",
    syncActive: true,
    tokenRateMode: settings.tokenRateMode,
    liveRate: current.liveRate,
    liveRateHistory: []
  });
}

// The website's rail: today's usage, quota accounts, sessions by tool and the
// live rate — normalized by the App's own edgeDock/items.js.
var DEMO_DOCK_ITEMS = [
  { type: "stat", metric: "today" },
  ...DEMO_DOCK_LIMIT_PROVIDERS.map(provider => ({ type: "limit", provider })),
  { type: "stat", metric: "sessions", cellDetail: "clients" },
  { type: "stat", metric: "liveRate" }
];

function dockItems() {
  var items = window.TokenMonitorEdgeDockItems;
  return items ? items.normalizeEdgeDockItems(DEMO_DOCK_ITEMS) : DEMO_DOCK_ITEMS;
}

function dockAppearance() {
  var presets = window.TokenMonitorThemePresets;
  var themeColors = presets ? presets.themePalette(settings, presets.themePaletteKey(settings, demoColorScheme)) : settings.themeColors;
  // macOS has no font context (main.js windowsFontContext() is Windows-only).
  var appearance = Object.assign({}, settings, { themeColors: themeColors });
  delete appearance.fontContext;
  return appearance;
}

var notchPoster = surface === "notch" && window.frameElement?.closest('[data-demo-surface="notch"]');
function renderNotch() {
  var notch = window.__TM_NOTCH__;
  var presentation = window.TokenMonitorEdgeDockPresentation;
  if (!notch || !presentation) return;
  var cells = presentation.buildEdgeDockCells(current.stats, {
    items: notch.notchPanelItems(current.stats, settings),
    includeUnavailableAccounts: true,
    limitsEnabled: settings.limitsEnabled !== false,
    limitProviders: settings.limitProviders,
    limitProviderOrder: settings.limitProviderOrder,
    localDeviceId: "macbook-pro",
    syncActive: true,
    tokenRateMode: settings.tokenRateMode,
    liveRate: current.liveRate,
    liveRateHistory: []
  });
  var data = notch.buildNotchData(current.stats, cells, settings, { nowMs: Date.now() });
  var appearance = Object.assign(dockAppearance(), { zoomFactor: 1, notchWarnColors: false, edgeDockWarnColors: false, edgeDockRunningIndicatorEnabled: false });
  emit("onRender", Object.assign({
    surface: "notch",
    notch: true,
    platform: "darwin",
    osRelease: "25.1.0",
    appearance: appearance,
    style: "inherit",
    // macOS draws these windows over vibrancy; the host page supplies it.
    glass: true,
    liquidGlass: false,
    nativeHardwareShade: false,
    quietFullScreen: false,
    summaryMeasurement: null,
    refreshEnabled: false,
    refreshable: false,
    cells: data.cells,
    summary: data.summary,
    panel: data.panel
  }, hostLayout));
  // The compact poster already shows the complete week. Replaying the
  // entrance here would collapse the seven bars just as the frame appears.
  if (notchPoster && hostLayout.expanded) {
    document.querySelector(".notch-panel")?.classList.remove("is-entering");
    notchPoster = null;
  }
}

// The renderer measures the summary and body separately in one render.
// Publish a single layout before the host replaces the poster. Later
// measurements can still update just the summary or just the body.
var notchSize;
function reportNotchSize(height, slots) {
  if (!notchSize) {
    notchSize = { event: "notchSize", height: 0 };
    queueMicrotask(function () {
      toHost(notchSize);
      notchSize = undefined;
    });
  }
  if (height > 0) notchSize.height = height;
  if (slots) notchSize.slots = slots;
}

function renderDock() {
  if (!hostLayout || !surface) return;
  if (surface === "notch") { renderNotch(); return; }
  var cells = dockCells();
  var payload = Object.assign({
    surface: surface,
    platform: "darwin",
    osRelease: "25.1.0",
    appearance: dockAppearance(),
    // macOS draws these windows over vibrancy; the host page supplies it.
    glass: true,
    liquidGlass: false,
    zoom: 1
  }, hostLayout);
  if (surface === "rail") payload.cells = cells;
  if (surface === "bubble") payload.cell = hostLayout.cellIndex == null ? null : cells[hostLayout.cellIndex] || null;
  delete payload.cellIndex;
  emit("onRender", payload);
  if (surface === "rail") toHost({ event: "cells", cells: cells.map(function (cell) { return { id: cell.id, kind: cell.kind }; }) });
}

// Screen coordinates stay fixed when the host moves the captured rail iframe.
var railPress = null;
var releaseDelta = null;
function dragDelta(event) {
  return railPress ? { dx: event.screenX - railPress.x, dy: event.screenY - railPress.y } : {};
}
if (surface === "rail") {
  document.addEventListener("pointerdown", function (event) {
    if (!event.isPrimary || event.button !== 0) return;
    railPress = { x: event.screenX, y: event.screenY };
    releaseDelta = null;
  }, true);
  document.addEventListener("pointerup", function (event) {
    if (event.isPrimary) releaseDelta = dragDelta(event);
  }, true);
}
if (surface) {
  document.addEventListener("pointermove", function (event) {
    if (!event.isPrimary || event.pointerType === "touch" && !railPress) return;
    toHost({ event: "pointer", x: event.clientX, y: event.clientY, pointerType: event.pointerType, ...dragDelta(event) });
  });
  document.addEventListener("pointerleave", function (event) {
    if (event.pointerType !== "touch") toHost({ event: "leave" });
  });
  document.documentElement.addEventListener("mouseleave", function () { toHost({ event: "leave" }); });
}


// ---- Quota history demo -----------------------------------------------------
// The App opens this card in a separate frameless window. In the browser demo
// the main window forwards its placement to the host page, which layers the
// same renderer beside the widget as a sibling desktop window.
var historyListeners = Object.create(null);
var lastHistoryPayload = null;

function historyWindowKey(win) {
  var legacy = JSON.stringify([String(win.kind || ""), String(win.label || ""), String(win.metric || ""), win.additional === true]);
  var limitId = String(win.limitId || "").trim();
  if (!limitId) return legacy;
  var minutes = Number(win.windowMinutes);
  return JSON.stringify(["id", limitId, String(win.kind || ""), String(win.metric || ""), win.additional === true, Number.isFinite(minutes) && minutes > 0 ? minutes : null]);
}
function historyRowKey(provider) {
  var accountKey = JSON.stringify([
    provider.provider, provider.adapterId || "",
    provider.accountKey || [provider.accountEmail || "", provider.accountName || ""],
    provider.region || "", provider.workspaceKind || ""
  ]);
  return JSON.stringify([accountKey, provider.sourceDetail || "", provider.sourceDeviceId || ""]);
}
function demoHistoryProvider(key) {
  var parsed = null;
  try { parsed = JSON.parse(key); } catch (_error) { return null; }
  var accountIdentity = parsed && parsed[0];
  return ((current.stats.limits || {}).providers || []).find(function (provider) {
    if (historyRowKey(provider) === key) return true;
    try {
      var account = JSON.parse(JSON.parse(historyRowKey(provider))[0]);
      var wanted = JSON.parse(accountIdentity);
      return account && wanted && account[0] === wanted[0] && JSON.stringify(account[2]) === JSON.stringify(wanted[2]);
    } catch (_error) { return false; }
  }) || null;
}
function demoHistoryPayload(key, width, opening, renderToken, language) {
  var provider = demoHistoryProvider(key);
  if (!provider) return null;
  var now = Date.now();
  var windows = (provider.windows || []).filter(function (win) {
    return typeof win.usedPercent === "number" || typeof win.remainingPercent === "number";
  }).map(function (win) {
    var generated = demoUsageHistory(win, provider.provider, now);
    var wkey = ["credits", "spend"].includes(win.metric)
      ? JSON.stringify([historyWindowKey(win), win.currency || "credits"]) : historyWindowKey(win);
    return {
      key: wkey,
      window: clone(win),
      unit: "pp",
      balance: false,
      points: generated.points,
      distribution: generated.distribution
    };
  });
  if (!windows.length) return null;
  var palette = { ...vendors.vendorColors(), ...settings.vendorColors };
  var colorId = provider.provider === "factory" ? "droid" : provider.provider;
  return {
    persistent: true,
    range: { grain: "day", day: new Date(now).toISOString().slice(0, 10) },
    detailSince: now - 180 * 86400000,
    since: now - 730 * 86400000,
    windows: windows,
    key: key,
    source: "demo",
    provider: provider.provider,
    label: provider.provider.charAt(0).toUpperCase() + provider.provider.slice(1),
    account: provider.accountEmail || provider.accountName || "",
    updatedAt: provider.updatedAt,
    locale: language || (settings.language && settings.language !== "auto" ? settings.language : "en"),
    textScale: 1,
    color: palette[colorId] || palette.default,
    interfaceFont: "",
    layoutWidth: width,
    renderToken: renderToken,
    opening: opening === true,
    nativeMaterial: nativeMaterialState(),
    appearance: settings
  };
}
function emitHistory(name, payload) {
  (historyListeners[name] || []).forEach(function (fn) {
    try { fn(payload); } catch (error) { console.error(error); }
  });
}
function historySubscribe(name) {
  return function (fn) {
    (historyListeners[name] || (historyListeners[name] = [])).push(fn);
    if (name === "render" && lastHistoryPayload) {
      window.setTimeout(function () { fn(lastHistoryPayload); }, 0);
    }
    return function unsubscribe() {
      historyListeners[name] = (historyListeners[name] || []).filter(function (other) { return other !== fn; });
    };
  };
}
function closeDemoHistory(notifyHost) {
  emit("onHistoryState", { __tmDemoArgs: true, args: [false, ""] });
  if (notifyHost !== false) toHost({ event: "limitsHistoryClose" });
}
function openDemoHistory(key, rect) {
  emit("onHistoryState", { __tmDemoArgs: true, args: [true, key] });
  toHost({ event: "limitsHistoryOpen", key: key, rect: rect || {}, language: settings.language || "en" });
  return true;
}

window.limitsHistory = {
  platform: "darwin",
  onRender: historySubscribe("render"),
  onShapeFrame: historySubscribe("shapeFrame"),
  onNativeMaterial: historySubscribe("nativeMaterial"),
  onCardMotion: historySubscribe("cardMotion"),
  cardFrame: function () {},
  resize: function (height, renderToken, animate, reduce) {
    if (window.parent !== window) window.parent.postMessage({ type: "tm-demo-history-resize", height: height, renderToken: renderToken, animate: animate === true, reduce: reduce === true }, window.location.origin);
  },
  close: function () {
    if (window.parent !== window) window.parent.postMessage({ type: "tm-demo-history-close" }, window.location.origin);
  },
  enter: function () {
    if (window.parent !== window) window.parent.postMessage({ type: "tm-demo-history-enter" }, window.location.origin);
  },
  leave: function () {
    if (window.parent !== window) window.parent.postMessage({ type: "tm-demo-history-leave" }, window.location.origin);
  },
  pointer: function () {}
};

// This deferred bridge runs before the App's deferred dictionaries and UI.
// The parent may already be sending messages while those are downloading.
const rendererReady = new Promise(resolve => window.addEventListener("DOMContentLoaded", resolve, { once: true }));
if (window.location.pathname.includes("/limits/history.")) {
  window.addEventListener("message", async function (event) {
    if (event.source !== window.parent || !event.data || event.data.type !== "tm-demo-history-render") return;
    await changeLanguage(event.data.language);
    if (requestedLanguage !== event.data.language) return;
    var payload = demoHistoryPayload(
      String(event.data.key || ""),
      Number(event.data.layoutWidth) || 310,
      event.data.opening === true,
      event.data.renderToken,
      String(event.data.language || "en")
    );
    if (!payload) return;
    lastHistoryPayload = payload;
    emitHistory("render", payload);
  });
  rendererReady.then(function () {
    if (window.parent !== window) window.parent.postMessage({ type: "tm-demo-history-ready" }, window.location.origin);
  });
}

// ---- Bridge -----------------------------------------------------------------
var rateHistorySeeded = false;
function seedDashboardRates() {
  if (rateHistorySeeded || surface || window.location.pathname.indexOf("/dashboard/") === -1) return;
  if (typeof observeStatsRates !== "function" || typeof rateHistory === "undefined" || !rateHistory
    || typeof deviceRateTrackers === "undefined" || !window.TokenMonitorTokenRate) return;
  rateHistorySeeded = true;
  // The dashboard's classic script shares this page scope. Seed its reading
  // baseline and chart directly, leaving the stream for real demo snapshots.
  var now = Date.parse(current.records[0].updatedAt);
  observeStatsRates(demoStatsWithThroughputAt(current.stats, current.rateBaselineAt, current.activityDay));
  rateHistory.reset();
  var replayTime;
  function replayTracker() {
    return window.TokenMonitorTokenRate.createLiveTokenRateGroupTracker({ now: () => replayTime, activeMs: 12000 });
  }
  function observeHistory(tracker, history, entries) {
    var sample = tracker.observe(entries).sample;
    if (sample && !sample.idle) history.observe({ ...sample, revision: -sample.sampledAt });
  }
  var fleetTracker = replayTracker();
  var replayDevices = new Map();
  for (var [id, device] of deviceRateTrackers) {
    device.history.reset();
    replayDevices.set(id, replayTracker());
  }
  for (var offset = 32; offset > 0; offset--) {
    replayTime = now - offset * DEMO_UPDATE_MS;
    var frame = demoStatsWithThroughputAt(current.stats, current.sampleAt - offset * DEMO_UPDATE_MS, current.activityDay);
    var entries = frame.devices.map(device => ({
      id: device.deviceId, period: device.periods.today
    }));
    observeHistory(fleetTracker, rateHistory, entries);
    for (var entry of entries) {
      observeHistory(replayDevices.get(entry.id), deviceRateTrackers.get(entry.id).history, [entry]);
    }
  }
}

function heroReady() {
  toHost({ event: "heroReady" });
  if (!hostedHero) startHeroUpdates();
}

function widgetRateScope() {
  return tokenRate.isSharedSyncMode(settings.hubMode) && settings.liveTokenRateScope !== "device" ? "all" : "device";
}

function publishWidgetLiveRate() {
  if (settings.showLiveTokenRate !== true) {
    widgetRateHistory.reset();
    return;
  }
  // The demo derives each reading from a pair of snapshots. Its timestamp
  // identifies the tick when the temporary tracker starts at revision one.
  var rate = widgetRateScope() === "device" ? current.localLiveRate : current.liveRate;
  var sample = rate ? { ...rate, revision: rate.sampledAt } : null;
  if (sample) widgetRateHistory.observe(sample);
  emit("onLiveTokenRatePush", { sample: sample, history: widgetRateHistory.getSamples() });
}

// A frame can outlive a change to the site's language. Reuse the same
// cacheable dictionary as a fresh localized frame, preserving frame state.
var requestedLanguage;
function resolveDemoLocale(language) {
  const api = window.TokenMonitorI18n;
  if (!api) return null;
  const preferred = typeof navigator !== "undefined" ? (navigator.languages || [navigator.language]) : undefined;
  return api.resolveLocale(language, preferred);
}

async function loadLanguageDictionary(lang) {
  const api = window.TokenMonitorI18n;
  if (!api) return false;
  if (api.MESSAGES[lang]) return true;
  const script = document.querySelector?.('script[src*="/i18n-base.js?"]');
  if (!script) return false;
  try {
    await import(script.src.replace("i18n-base.js", "i18n-" + lang + ".js"));
  } catch {
    // Keep the current translation on a failed download.
    return false;
  }
  return Boolean(api.MESSAGES[lang]);
}

async function changeLanguage(language) {
  await rendererReady;
  const lang = resolveDemoLocale(language);
  if (!lang) return;
  requestedLanguage = lang;
  if (!window.TokenMonitorI18n.MESSAGES[lang] && !(await loadLanguageDictionary(lang))) return;
  if (lang === requestedLanguage && lang !== settings.language) updateDemoSettings({ language: lang });
}

function updateDemoSettings(patch) {
  var rateWasEnabled = settings.showLiveTokenRate;
  var previousRateScope = widgetRateScope();
  settings = Object.assign({}, settings, patch);
  emit("onSettingsPush", clone(settings));
  var scopeChanged = previousRateScope !== widgetRateScope();
  if (scopeChanged) widgetRateHistory.reset();
  if (rateWasEnabled !== settings.showLiveTokenRate || scopeChanged) publishWidgetLiveRate();
  if (surface) renderDock();
  return settings;
}

var handlers = {
  "getSettings": function () { return settings; },
  "updateSettings": async function (patch) {
    if (patch && Object.hasOwn(patch, "vendorColors")) {
      patch = { ...patch, vendorColors: { ...siteVendorColors, ...patch.vendorColors } };
    }
    if (patch && Object.hasOwn(patch, "language")) {
      const lang = resolveDemoLocale(patch.language);
      if (lang) {
        requestedLanguage = lang;
        if (!window.TokenMonitorI18n.MESSAGES[lang]) {
          const loaded = await loadLanguageDictionary(lang);
          if (!loaded || requestedLanguage !== lang) {
            const { language: _ignored, ...rest } = patch;
            if (!Object.keys(rest).length) return settings;
            patch = rest;
          }
        }
      }
    }
    return updateDemoSettings(patch);
  },
  "getStats": function () {
    seedDashboardRates();
    return current.stats;
  },
  "dashboard.ready": function () {
    if (embed === "hero") requestAnimationFrame(() => requestAnimationFrame(heroReady));
  },
  "signalContentReady": function () {
    if (embed === "hero-widget") heroReady();
    else if (trayPreview) toHost({ event: "trayReady" });
  },
  "openDashboard": function () {
    var url = new URL("dashboard/dashboard.html", window.location.href);
    url.searchParams.set("lang", settings.language);
    window.open(url.href, "_blank", "noopener");
  },
  "openDashboardDay": function (day) {
    var url = new URL("dashboard/dashboard.html", window.location.href);
    url.searchParams.set("lang", settings.language);
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(day))) url.searchParams.set("day", day);
    window.open(url.href, "_blank", "noopener");
  },
  "getDashboardHistory": function (options) {
    // As in the App, Home only needs the aggregate. Omit the individual
    // device histories before the bridge clones the response for the widget.
    if (options?.includeDevices === true) return current.history;
    var { deviceHistories, ...history } = current.history;
    return history;
  },
  "getStreamStatus": function () { return { connected: true, mode: "client" }; },
  "getAppInfo": function () { return { version: "0.102.0", platform: "darwin", systemDarkUi: true }; },
  "getNativeMaterialState": function () { return nativeMaterialState(); },
  "getAllTimeSessions": function () { return { sessions: [] }; },
  "getArchivedSessionCount": function () { return 0; },
  "limits.probes": function () { return { probes: [], local: false }; },
  "limits.openHistory": function (key, rect) { return openDemoHistory(String(key || ""), rect || {}); },
  "limits.closeHistory": function () { closeDemoHistory(); return true; },
  "limits.enterHistory": function (key) { toHost({ event: "limitsHistoryEnter", key: key || "" }); return true; },
  "limits.leaveHistory": function (key) { toHost({ event: "limitsHistoryLeave", key: key || "" }); return true; },
  "limits.accountSlots": function () { return []; },
  "plugins.list": function () { return []; },
  "plugins.views": function () { return []; },
  "codex.accounts": function () { return []; },
  "claude.accounts": function () { return []; },
  "antigravity.accounts": function () { return []; },
  "workbuddy.accounts": function () { return []; },
  "mimo.accounts": function () { return []; },
  "copilot.getAccounts": function () { return []; },
  "opencode.getProfiles": function () { return []; },
  "thirdparty.getProfiles": function () { return []; },
  "minimax.getKeys": function () { return []; },
  "getAppUpdateState": function () { return { status: "idle", currentVersion: "0.102.0" }; },
  "copyText": function (text) {
    if (navigator.clipboard) navigator.clipboard.writeText(String(text || "")).catch(function () {});
    return true;
  },
  "openExternal": function (url) {
    if (/^https:\/\//.test(String(url || ""))) window.open(String(url), "_blank", "noopener");
    return true;
  },
  // The demo has no community ranking.
  "leaderboard": function () { return { available: false }; },
  // Edge Dock window events, forwarded to the host page.
  "ready": function () {
    // Size the already-open preview before sending its first layout. The App
    // owns the fixed body height, including its current padding and page rows.
    if (!notchPoster) return toHost({ event: "ready" });
    var height = window.TokenMonitorNotchPanel.panelContentHeight({ attached: true });
    // Let the browser paint between loading the App scripts and laying out
    // the populated panel. The parent replies in a separate message task.
    requestAnimationFrame(() => toHost({ event: "ready", height }));
  },
  "click": function (cellIndex) { toHost({ event: "click", cellIndex: cellIndex }); },
  "dragStart": function (grabOffsetY, grabOffsetX) { toHost({ event: "dragStart", grabOffsetX, grabOffsetY }); },
  "dragEnd": function () { toHost({ event: "dragEnd", ...releaseDelta }); railPress = null; },
  "dragCaptureLost": function (gestureId) {
    toHost({ event: "dragCancel" });
    emit("onDragEnded", { gestureId });
  },
  "reportBubbleSize": function (cellId, height) { toHost({ event: "bubbleSize", cellId: cellId, height: height }); },
  "dismiss": function () { toHost({ event: "dismiss" }); },
  "reportNotchSize": reportNotchSize,
  "press": function () { toHost({ event: "press" }); },
  "toggleRateMode": function () {
    handlers.updateSettings({ tokenRateMode: settings.tokenRateMode === "burn" ? "speed" : "burn" });
  }
};

// The App normally awaits IPC between startup phases. Resolving all those
// reads in microtasks blocks the page until the entire first render is done.
// Yield once per phase, without delaying later interactions or live updates.
var startupReads = heroPreview || trayPreview || composerPreview
  ? new Set(["getSettings", "getAppUpdateState", "getStats", "getDashboardHistory"])
  : null;

function api(path) {
  return new Proxy(function () {}, {
    get: function (_target, key) {
      if (key === "then" || typeof key === "symbol") return undefined;
      if (path === "limits" && key === "openHistory" && embed === "hero-widget") return undefined;
      if (key === "onDashboardLiveRates") return undefined;
      if (/^on[A-Z]/.test(key)) return subscribe(key);
      return api(path ? path + "." + key : key);
    },
    apply: async function (_target, _self, args) {
      if (startupReads?.delete(path)) {
        if (window.scheduler?.yield) await window.scheduler.yield();
        else await new Promise(resolve => window.setTimeout(resolve, 0));
        // The poster still covers this renderer. Leave room for a second
        // swipe between startup phases without delaying a live control.
        if (window.frameElement?.inert) await getDemoHost()?.waitForScroll?.();
      }
      var handler = handlers[path];
      return handler ? clone(await handler.apply(null, args)) : undefined;
    }
  });
}

window.tokenMonitor = api("");
window.tokenMonitorEdgeDock = api("");
window.tokenMonitorTrustedPlugins = api("trusted");

// Live usage: readings move every few seconds, as the collector's 3–5 s watch
// ticks do in the App.
window.setTimeout(function () {
  emit("onStatsPush", { event: "status", data: { connected: true, mode: "client" } });
}, 0);
function refreshDemo(snapshot) {
  if (snapshot === current) return;
  current = snapshot;
  if (listeners.onStatsPush?.length) emit("onStatsPush", { event: "stats", data: { stats: clone(current.stats) } });
  publishWidgetLiveRate();
  if (surface) renderDock();
}
var unsubscribeDemo;
var localDemoTimer;
var heroVisibleAt;
var heroFirstTick;
function startHeroUpdates() {
  if (!heroPreview || heroVisibleAt !== undefined) return;
  heroVisibleAt = performance.now();
  if (embed === "hero") updateDemoSettings({ reduceMotion: __TM_DEFAULT_SETTINGS__.reduceMotion });
  // Give the matched first frame one normal tick before changing its numbers.
  heroFirstTick = window.setTimeout(function () {
    heroFirstTick = undefined;
    startDemoUpdates();
  }, DEMO_UPDATE_MS);
}
function tickLocalDemo() {
  if (document.hidden) return;
  var now = new Date();
  refreshDemo(heroPreview
    ? homepageDemoStats(now, performance.now() - heroVisibleAt, current)
    : demoStats(now, current));
}
function startDemoUpdates() {
  // The menu card passes its own live sample directly to the tray composer.
  if (composerPreview) return;
  if (unsubscribeDemo || (heroPreview && (heroVisibleAt === undefined || heroFirstTick !== undefined))) return;
  var host = getDemoHost();
  if (host) {
    window.clearInterval(localDemoTimer);
    localDemoTimer = undefined;
    var section = window.frameElement?.closest("[data-demo-surface], [data-react-island], [data-hero-preview]");
    unsubscribeDemo = host.subscribe(refreshDemo, section);
  } else if (localDemoTimer === undefined) {
    if (heroPreview) tickLocalDemo();
    localDemoTimer = window.setInterval(tickLocalDemo, DEMO_UPDATE_MS);
  }
}
startDemoUpdates();
window.addEventListener("pagehide", function () {
  unsubscribeDemo?.();
  unsubscribeDemo = undefined;
  window.clearInterval(localDemoTimer);
  localDemoTimer = undefined;
  window.clearTimeout(heroFirstTick);
  heroFirstTick = undefined;
});
window.addEventListener("pageshow", function (event) { if (event.persisted) startDemoUpdates(); });

window.addEventListener("message", function (event) {
  if (event.origin !== window.location.origin || !event.data) return;
  if (event.data.type === "tm-demo-host-ready" && event.source === window.parent) {
    startDemoUpdates();
  } else if (event.data.type === "tm-demo-hero-visible" && event.source === window.parent) {
    startHeroUpdates();
  } else if (event.data.type === "token-monitor-demo-language") {
    changeLanguage(event.data.language);
  } else if (event.data.type === "tm-demo-history-close") {
    closeDemoHistory();
  } else if (event.data.type === "token-monitor-demo-history-closed") {
    closeDemoHistory(false);
  } else if (event.data.type === "tm-demo-layout" && surface) {
    hostLayout = event.data.layout;
    renderDock();
  } else if (event.data.type === "tm-demo-notch-motion" && surface === "notch" && hostLayout && event.data.motion?.shape) {
    // A live sample or language change during a spring must render at the
    // current position, even though only the first frame carried a layout.
    hostLayout.motion = event.data.motion;
    hostLayout.shape = hostLayout.motion.shape;
    emit("onMotion", hostLayout.motion);
  } else if (event.data.type === "tm-demo-shape-frame" && surface === "bubble" && hostLayout?.shape) {
    hostLayout.shape = event.data.shape;
    emit("onShapeFrame", { shape: event.data.shape, side: event.data.side });
  }
});
