'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tokenMonitorOnboarding', {
  getInitialState: () => ipcRenderer.invoke('onboarding:get-state'),
  signalReady: () => ipcRenderer.send('onboarding:ready'),
  startScan: () => ipcRenderer.invoke('onboarding:start-scan'),
  setLanguage: (language) => ipcRenderer.invoke('onboarding:set-language', language),
  previewPresence: (presence) => ipcRenderer.invoke('onboarding:preview-presence', presence),
  previewAppearance: (selection) => ipcRenderer.invoke('onboarding:preview-appearance', selection),
  complete: (selection) => ipcRenderer.invoke('onboarding:complete', selection),
  skip: (options) => ipcRenderer.invoke('onboarding:skip', options),
  getNativeMaterialState: () => ipcRenderer.invoke('onboarding:get-native-material'),
  onScanProgress: (callback) => {
    const listener = (_event, payload) => { try { callback(payload); } catch (_) {} };
    ipcRenderer.on('onboarding:scan-progress', listener);
    return () => ipcRenderer.removeListener('onboarding:scan-progress', listener);
  },
  onNativeMaterialState: (callback) => {
    const listener = (_event, state) => { try { callback(state); } catch (_) {} };
    ipcRenderer.on('appearance:nativeMaterial', listener);
    return () => ipcRenderer.removeListener('appearance:nativeMaterial', listener);
  },
  onSystemThemeChange: (callback) => {
    const listener = (_event, payload) => { try { callback(payload); } catch (_) {} };
    ipcRenderer.on('onboarding:system-theme', listener);
    return () => ipcRenderer.removeListener('onboarding:system-theme', listener);
  }
});
