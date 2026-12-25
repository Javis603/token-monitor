'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_WIDGET_KIND = 'com.tokenmonitor.dashboard';
const DEFAULT_MIN_INTERVAL_MS = 30_000;

let lastReloadAt = null;
let pendingReload = null;
let trailingTimer = null;
let trailingClearTimeout = clearTimeout;
let nativeReload;

function resolveWidgetReloadLibrary(resourcesPath = process.resourcesPath) {
  if (!resourcesPath) return null;
  const libraryPath = path.join(resourcesPath, '..', 'Frameworks', 'libTokenMonitorWidgetReload.dylib');
  return fs.existsSync(libraryPath) ? libraryPath : null;
}

function loadWidgetReload(libraryPath) {
  // Keep the native binding alive for the lifetime of the main process.
  nativeReload ??= require('koffi').load(libraryPath)
    .func('void token_monitor_reload_widget_timelines(str kind)');
  return nativeReload;
}

function schedulerFor(options = {}) {
  const scheduler = options.scheduler || {};
  return {
    now: typeof scheduler.now === 'function' ? scheduler.now.bind(scheduler) : Date.now,
    setTimeout: typeof scheduler.setTimeout === 'function'
      ? scheduler.setTimeout.bind(scheduler)
      : setTimeout,
    clearTimeout: typeof scheduler.clearTimeout === 'function'
      ? scheduler.clearTimeout.bind(scheduler)
      : clearTimeout
  };
}

function clearTrailingTimer() {
  if (trailingTimer !== null) {
    try { trailingClearTimeout(trailingTimer); } catch (_) {}
    trailingTimer = null;
  }
}

function log(logger, message) {
  try { logger?.(message); } catch (_) {}
}

function dispatchReload(request, now) {
  if (request.isCurrent && !request.isCurrent()) {
    return { ok: false, reason: 'superseded' };
  }
  const libraryPath = resolveWidgetReloadLibrary(request.resourcesPath);
  if (!libraryPath) return { ok: false, reason: 'library-missing' };
  const widgetKind = String(request.widgetKind || DEFAULT_WIDGET_KIND).trim() || DEFAULT_WIDGET_KIND;
  try {
    const reload = (request.loadWidgetReload || loadWidgetReload)(libraryPath);
    reload(widgetKind);
  } catch (error) {
    log(request.logger, `[mac-widget] timeline reload failed: ${error.message || error}`);
    return { ok: false, reason: 'reload-failed', error };
  }
  // WidgetKit's void API confirms dispatch only, with scheduling left to macOS.
  lastReloadAt = now;
  return { ok: true, widgetKind };
}

function scheduleTrailingReload(request, minIntervalMs, now, scheduler) {
  if (trailingTimer !== null) return;
  const delay = lastReloadAt === null
    ? 0
    : Math.max(0, lastReloadAt + minIntervalMs - now);
  trailingClearTimeout = scheduler.clearTimeout;
  trailingTimer = scheduler.setTimeout(() => {
    trailingTimer = null;
    const pending = pendingReload;
    if (!pending) return;
    const pendingScheduler = schedulerFor(pending);
    const pendingNow = Number(pendingScheduler.now());
    if (lastReloadAt !== null && pendingNow - lastReloadAt < pending.minIntervalMs) {
      scheduleTrailingReload(pending, pending.minIntervalMs, pendingNow, pendingScheduler);
      return;
    }
    dispatchReload(pending, pendingNow);
    pendingReload = null;
  }, delay);
}

function requestMacWidgetReload(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'darwin') return { ok: false, reason: 'unsupported-platform' };
  if (options.runtimeSupported === false) return { ok: false, reason: 'unsupported-os' };
  const scheduler = schedulerFor(options);
  const schedulerNow = Number(scheduler.now());
  const now = Number.isFinite(options.now) ? options.now : schedulerNow;
  const minIntervalMs = Number.isFinite(options.minIntervalMs)
    ? Math.max(0, options.minIntervalMs)
    : DEFAULT_MIN_INTERVAL_MS;
  const request = { ...options, scheduler, now, minIntervalMs };
  if (lastReloadAt === null || now - lastReloadAt >= minIntervalMs) {
    const result = dispatchReload(request, now);
    if (result.ok) {
      pendingReload = null;
      clearTrailingTimer();
    }
    return result;
  }

  pendingReload = request;
  scheduleTrailingReload(request, minIntervalMs, now, scheduler);
  return { ok: false, reason: 'throttled', pending: true };
}

function resetMacWidgetReloadThrottle() {
  clearTrailingTimer();
  pendingReload = null;
  lastReloadAt = null;
}

module.exports = {
  DEFAULT_WIDGET_KIND,
  requestMacWidgetReload,
  resetMacWidgetReloadThrottle
};
