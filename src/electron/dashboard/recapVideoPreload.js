'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tokenMonitorRecapVideo', {
  getJob: () => ipcRenderer.invoke('recapVideo:getJob'),
  progress: (id, progress) => ipcRenderer.invoke('recapVideo:progress', { id, progress }),
  done: (id, ext, data) => ipcRenderer.invoke('recapVideo:done', { id, ext, data }),
  fail: (id, code) => ipcRenderer.invoke('recapVideo:fail', { id, code }),
  onCancel: (callback) => {
    const listener = (_event, payload) => {
      try { callback(payload); } catch (_) {}
    };
    ipcRenderer.on('recapVideo:cancel', listener);
    return () => ipcRenderer.removeListener('recapVideo:cancel', listener);
  }
});
