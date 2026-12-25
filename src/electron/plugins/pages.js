// @ts-check
'use strict';
const path = require('node:path');
const { themePaletteKey, themePalette } = require('../renderer/themePresets');
const { parseRef } = require('../../shared/plugins/placements');

/** @import * as Electron from 'electron' */
/**
 * Native window ownership for detached pages using the main window's renderer adapter.
 * @typedef {{ id: string, ref: string, win: Electron.BrowserWindow, demanded: boolean }} Page
 * @typedef {ReturnType<typeof import('./manager').createPluginManager>} Manager
 * @typedef {ReturnType<Manager['payload']>} Payload
 * @typedef {{ ref: string, surfaces: string[] }} PageView
 * @typedef {{ name: string, status: string, description?: string, views?: PageView[] }} CatalogEntry
 * @param {{
 *   BrowserWindow: typeof Electron.BrowserWindow, ipcMain: Electron.IpcMain, nativeTheme?: Electron.NativeTheme,
 *   manager: Manager, getSettings: () => Record<string, unknown>, getLocale: () => string,
 *   getFontContext?: (locale: string) => unknown, onDemand?: (refs: string[]) => void,
 *   onWindowClosed?: () => void
 * }} options
 */
function createPluginPages({ BrowserWindow, ipcMain, nativeTheme, manager, getSettings, getLocale, getFontContext,
  onDemand = refs => manager.setSurfaceDemand('page', refs), onWindowClosed }) {
  /** @type {Map<string, Page>} */
  const windows = new Map();
  let disposed = false;
  /** @param {string} id @returns {CatalogEntry | undefined} */
  function catalog(id) { return manager.list().plugins.find(plugin => plugin.id === id); }
  /** @param {Electron.IpcMainInvokeEvent} event */
  function recordFor(event) {
    const record = [...windows.values()].find(entry => entry.win.webContents === event.sender);
    if (!record || (event.senderFrame && event.senderFrame !== event.sender.mainFrame)) throw new Error('not a plugin page');
    return record;
  }
  /** @param {Page} record */
  function metadata(record) {
    const plugin = catalog(record.id);
    const locale = getLocale();
    const settings = getSettings();
    const key = themePaletteKey(settings, nativeTheme?.shouldUseDarkColors ? 'dark' : 'light');
    return { id: record.id, ref: record.ref, name: plugin?.name || record.id, status: plugin?.status || 'missing',
      description: plugin?.description || '', views: (plugin?.views || []).filter(view => view.surfaces.includes('page')),
      locale, fontContext: getFontContext?.(locale), themeColors: themePalette(settings, key) || {},
      appearance: Object.fromEntries(['interfaceFontFamily', 'displayFontFamily', 'textSize', 'reduceMotion', 'tokenNumberAnimation'].map(key => [key, settings?.[key]])) };
  }
  /** @param {Page} record */
  function visible(record) { return !record.win.isDestroyed() && record.win.isVisible() && !record.win.isMinimized(); }
  function syncDemand() {
    const refs = [];
    for (const record of windows.values()) {
      record.demanded = visible(record);
      if (record.demanded) refs.push(record.ref);
    }
    onDemand(refs);
    const payload = manager.payload('page');
    for (const record of windows.values()) if (visible(record)) sendViews(record, payload);
  }
  /** @param {Page} record */
  function sendMeta(record) {
    if (record.win.isDestroyed()) return;
    record.win.webContents.send('pluginPage:meta', metadata(record));
  }
  /** @param {Page} record @param {Payload} payload */
  function sendViews(record, payload) {
    record.win.webContents.send('pluginPage:views', { surface: 'page', appearance: payload.appearance, views: { [record.ref]: payload.views[record.ref] || { ref: record.ref, status: 'missing' } } });
  }
  /** @param {string} surface @param {Payload} payload */
  function publishViews(surface, payload) {
    if (surface !== 'page') return;
    for (const record of windows.values()) {
      if (!visible(record)) continue;
      sendViews(record, payload);
    }
  }
  const offViews = manager.onViews(publishViews);
  function refresh() { for (const record of windows.values()) sendMeta(record); }
  nativeTheme?.on('updated', refresh);
  const offChanged = manager.onChanged(() => { refresh(); syncDemand(); });
  ipcMain.handle('pluginPage:metadata', event => metadata(recordFor(event)));
  ipcMain.handle('pluginPage:select', (event, ref) => {
    const record = recordFor(event);
    if (!catalog(record.id)?.views?.some(view => view.ref === ref && view.surfaces.includes('page'))) throw new Error('page does not belong to this plugin');
    record.ref = ref;
    syncDemand();
    sendMeta(record);
    return metadata(record);
  });
  return {
    /** @param {Electron.WebContents} sender */
    ownsSender(sender) { return [...windows.values()].some(record => record.win.webContents === sender); },
    /** @param {string} channel @param {unknown} value */
    broadcast(channel, value) { for (const record of windows.values()) if (!record.win.isDestroyed()) record.win.webContents.send(channel, value); },
    /** @param {string} ref */
    open(ref) {
      if (disposed) throw new Error('plugin pages are closed');
      const parsed = parseRef(ref);
      const plugin = parsed && catalog(parsed.pluginId);
      if (!parsed || !plugin?.views?.some(view => view.ref === ref && view.surfaces.includes('page'))) throw new Error('plugin page is unavailable');
      const existing = windows.get(parsed.pluginId);
      if (existing && !existing.win.isDestroyed()) {
        existing.ref = ref; existing.win.restore(); existing.win.show(); existing.win.focus(); sendMeta(existing); syncDemand(); return;
      }
      const win = new BrowserWindow({ width: 880, height: 640, minWidth: 380, minHeight: 360, show: false,
        title: `${plugin.name} — Token Monitor`, backgroundColor: '#303438',
        webPreferences: { preload: path.join(__dirname, 'pagePreload.js'), sandbox: true, contextIsolation: true,
          nodeIntegration: false, webviewTag: false, webSecurity: true } });
      const record = { id: parsed.pluginId, ref, win, demanded: false };
      windows.set(record.id, record);
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      win.webContents.on('will-navigate', event => event.preventDefault());
      win.webContents.on('will-attach-webview', event => event.preventDefault());
      function syncVisibility() {
        if (visible(record) !== record.demanded) syncDemand();
      }
      win.once('ready-to-show', () => {
        if (win.isDestroyed()) return;
        win.show();
        // A page can call its backend before the native 'show' event arrives.
        syncVisibility();
      });
      win.on('show', syncVisibility);
      win.on('hide', syncVisibility);
      win.on('minimize', syncVisibility);
      win.on('restore', syncVisibility);
      win.on('closed', () => {
        if (windows.get(record.id) === record) windows.delete(record.id);
        syncDemand();
        onWindowClosed?.();
      });
      win.loadFile(path.join(__dirname, '../renderer/plugins/page.html')).catch(() => { if (!win.isDestroyed()) win.close(); });
    },
    reloadHosts() { for (const record of windows.values()) if (!record.win.isDestroyed()) record.win.webContents.reload(); },
    refreshVisibility: syncDemand,
    refresh,
    dispose() {
      if (disposed) return;
      disposed = true; offViews(); offChanged();
      nativeTheme?.off('updated', refresh);
      for (const record of windows.values()) if (!record.win.isDestroyed()) record.win.destroy();
      windows.clear(); onDemand([]);
      ipcMain.removeHandler('pluginPage:metadata'); ipcMain.removeHandler('pluginPage:select');
    }
  };
}
module.exports = { createPluginPages };
