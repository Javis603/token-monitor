'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tokenMonitorRecapVideo', {
  getJob: () => ipcRenderer.invoke('recapVideo:getJob'),
  progress: (id, progress) => ipcRenderer.invoke('recapVideo:progress', { id, progress }),
  chunk: (id, data) => ipcRenderer.invoke('recapVideo:chunk', { id, data }),
  done: (id, ext) => ipcRenderer.invoke('recapVideo:done', { id, ext }),
  fail: (id, code) => ipcRenderer.invoke('recapVideo:fail', { id, code }),
  onCancel: (callback) => {
    const listener = (_event, payload) => {
      try { callback(payload); } catch (_) {}
    };
    ipcRenderer.on('recapVideo:cancel', listener);
    return () => ipcRenderer.removeListener('recapVideo:cancel', listener);
  }
});
