'use strict';

const { contextBridge, ipcRenderer, webFrame } = require('electron');

ipcRenderer.on('window:mainHibernated', () => webFrame.clearCache());

// The dock is a glance surface floating over other apps, so its renderer gets a
// deliberately narrow bridge for pushed readings and dock actions and reports.
contextBridge.exposeInMainWorld('tokenMonitorEdgeDock', {
  systemRead: (options) => ipcRenderer.invoke('system:read', options),
  onSystemPrefs: (callback) => {
    const listener = (_event, prefs) => callback(prefs);
    ipcRenderer.on('system:prefs', listener);
    return () => ipcRenderer.removeListener('system:prefs', listener);
  },
  ready: () => ipcRenderer.send('edgeDock:ready'),
  click: (cellIndex) => ipcRenderer.send('edgeDock:click', { cellIndex }),
  openMainWindow: () => ipcRenderer.send('edgeDock:openMainWindow'),
  pointer: () => ipcRenderer.send('edgeDock:pointer'),
  dragStart: (grabOffsetY, grabOffsetX, gestureId) => ipcRenderer.send('edgeDock:dragStart', { grabOffsetY, grabOffsetX, gestureId }),
  dragFrame: (gestureId) => ipcRenderer.send('edgeDock:dragFrame', { gestureId }),
  dragEnd: (gestureId, releasePoint) => ipcRenderer.send('edgeDock:dragEnd', { gestureId, releasePoint }),
  dragCaptureLost: (gestureId) => ipcRenderer.send('edgeDock:dragCaptureLost', { gestureId }),
  onDragEnded: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('edgeDock:dragEnded', listener);
    return () => ipcRenderer.removeListener('edgeDock:dragEnded', listener);
  },
  onShapeFrame: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('edgeDock:shapeFrame', listener);
    return () => ipcRenderer.removeListener('edgeDock:shapeFrame', listener);
  },
  stageFrame: (onScreen, painting) => ipcRenderer.send('edgeDock:stageFrame', { onScreen, painting }),
  onPaintRequest: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('edgeDock:paintRequest', listener);
    return () => ipcRenderer.removeListener('edgeDock:paintRequest', listener);
  },
  windowPainted: (token) => ipcRenderer.send('edgeDock:windowPainted', { token }),
  cardFrame: (motionId) => ipcRenderer.send('edgeDock:cardFrame', { motionId }),
  onCardMotion: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('edgeDock:cardMotion', listener);
    return () => ipcRenderer.removeListener('edgeDock:cardMotion', listener);
  },
  reportBubbleSize: (cellId, height, historyExpanded, historyAnimating) => ipcRenderer.send('edgeDock:bubbleSize', { cellId, height, historyExpanded, historyAnimating }),
  bubblePainted: (reveal, cellId) => ipcRenderer.send('edgeDock:bubblePainted', { reveal, cellId }),
  // Read history on demand for an account in the currently open quota card.
  readLimitHistory: (request) => ipcRenderer.invoke('edgeDock:readLimitHistory', request),
  rememberLimitHistoryWindow: (request) => ipcRenderer.send('edgeDock:rememberLimitHistoryWindow', request),
  onLimitHistoryChanged(callback) {
    const listener = () => callback();
    ipcRenderer.on('edgeDock:limitHistoryChanged', listener);
    return () => ipcRenderer.removeListener('edgeDock:limitHistoryChanged', listener);
  },
  showSpendTooltip: (payload) => ipcRenderer.send('edgeDock:showSpendTooltip', payload),
  hideSpendTooltip: () => ipcRenderer.send('edgeDock:hideSpendTooltip'),
  dismiss: () => ipcRenderer.send('edgeDock:dismiss'),
  toggleRateMode: () => ipcRenderer.send('edgeDock:toggleRateMode'),
  refreshLimits: () => ipcRenderer.invoke('edgeDock:refreshLimits'),
  peekPainted: (mode, shapeKey) => ipcRenderer.send('edgeDock:peekPainted', { mode, shapeKey }),
  railPainted: (reveal) => ipcRenderer.send('edgeDock:railPainted', { reveal }),
  // Switching a local account runs through the same action as the widget; it
  // is the same call the Limits view's Switch button makes, and the main
  // process re-projects the cards once it lands.
  switchAccount: (provider, accountId) => ipcRenderer.invoke('edgeDock:switchAccount', { provider, accountId }),
  // A quota row's own refresh button, and the probes that spin it.
  refreshLimitAccount: (provider, account) => ipcRenderer.invoke('edgeDock:refreshLimitAccount', { provider, account }),
  onLimitProbes: (callback) => {
    const listener = (_event, probes) => callback(probes);
    ipcRenderer.on('edgeDock:limitProbes', listener);
    return () => ipcRenderer.removeListener('edgeDock:limitProbes', listener);
  },
  // The Codex reset forecast row is a link on the Limits page, and the card is
  // that row. The renderer names the intent rather than a URL, so widening this
  // bridge did not hand a floating surface a general "open anything" verb.
  openResetForecastSource: () => ipcRenderer.send('edgeDock:openResetForecastSource'),
  onRender: (callback) => {
    const listener = (_event, payload) => { try { callback(payload); } catch (_) {} };
    ipcRenderer.on('edgeDock:render', listener);
    return () => ipcRenderer.removeListener('edgeDock:render', listener);
  },
  onVisibility: (callback) => {
    const listener = (_event, payload) => { try { callback(payload); } catch (_) {} };
    ipcRenderer.on('edgeDock:visibility', listener);
    return () => ipcRenderer.removeListener('edgeDock:visibility', listener);
  },
  // Plugin cells: which views this window shows, and their resolved content.
  setPluginDemand: (refs) => ipcRenderer.send('edgeDock:pluginDemand', { refs }),
  onPluginViews: (callback) => {
    const listener = (_event, payload) => { try { callback(payload); } catch (_) {} };
    ipcRenderer.on('plugins:views', listener);
    return () => ipcRenderer.removeListener('plugins:views', listener);
  }
});

// Trusted plugin UI shares this renderer. This is routing, not plugin isolation.
contextBridge.exposeInMainWorld('tokenMonitorTrustedPlugins', {
  uiLoading: id => ipcRenderer.send('plugins:uiLoading', id),
  onLifecycle(callback) {
    const listener = async (_event, request) => {
      try { ipcRenderer.send('plugins:lifecycleReply', { request: request.request, value: await callback(request) }); }
      catch (error) { ipcRenderer.send('plugins:lifecycleReply', { request: request.request, error: String(error?.message || error) }); }
    };
    ipcRenderer.on('plugins:lifecycle', listener);
    ipcRenderer.send('plugins:lifecycleHost', true);
    return () => { ipcRenderer.removeListener('plugins:lifecycle', listener); ipcRenderer.send('plugins:lifecycleHost', false); };
  },
  contentSelections: () => ipcRenderer.invoke('plugins:contentSelections'),
  selectContent: (target, ref) => ipcRenderer.invoke('plugins:selectContent', target, ref),
  call: (id, method, args) => ipcRenderer.invoke('plugins:call', id, method, args),
  host: (id, method, args) => ipcRenderer.invoke('plugins:host', id, method, args),
  views: surface => ipcRenderer.invoke('plugins:views', { surface }),
  subscribe(id, callback) {
    const listener = (_event, message) => { if (message.id === id) callback(message.value); };
    ipcRenderer.on('plugins:backend', listener);
    return () => ipcRenderer.removeListener('plugins:backend', listener);
  },
  subscribeData: (id, query) => ipcRenderer.invoke('plugins:subscribe', id, query),
  unsubscribeData: subscription => ipcRenderer.invoke('plugins:unsubscribe', subscription),
  onData(callback) {
    const listener = (_event, message) => callback(message);
    ipcRenderer.on('plugins:data', listener);
    return () => ipcRenderer.removeListener('plugins:data', listener);
  }
});
