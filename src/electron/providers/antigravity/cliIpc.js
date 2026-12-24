// @ts-check
'use strict';

const { normalizeAntigravityQuotaSource } = require('../../../shared/providers/antigravity/quotaSource');

/** @typedef {ReturnType<typeof import('./cliAccountService').createAntigravityCliAccountService>} Service */
/**
 * @param {{ipcMain: Pick<import('electron').IpcMain, 'handle'>,
 *   getWindow: () => import('electron').BrowserWindow | null, getService: () => Service,
 *   getQuotaSource: () => unknown,
 *   limitInvalidations: ReturnType<typeof import('../../deviceRuntimeCoordinator').createLimitInvalidationQueue>}} options
 */
function registerCliAccounts({ ipcMain, getWindow, getService, getQuotaSource, limitInvalidations }) {
  // Dashboard shares the preload, but account management belongs to Settings and Limits.
  /** @param {import('electron').IpcMainInvokeEvent} event */
  function service(event) {
    const win = getWindow();
    if (!win || win.isDestroyed() || event.sender !== win.webContents
      || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
      throw new Error('CLI account access requires the main window');
    }
    return getService();
  }

  /** @param {Awaited<ReturnType<Service['remove']>>} result */
  function reconcile(result) {
    if ('accounts' in result) {
      // A saved or active login can return before the replacement runtime starts.
      const keys = new Set(result.accounts.map(account => account.accountKey));
      if (result.activeAccountKey) keys.add(result.activeAccountKey);
      for (const accountKey of keys) {
        limitInvalidations.cancelPending({ provider: 'antigravity', accountKey }, 'cli-account-removed');
      }
    }
    return result;
  }

  /** @param {Awaited<ReturnType<Service['remove']>>} result */
  function refresh(result) {
    if (result.ok && normalizeAntigravityQuotaSource(getQuotaSource()) === 'cli') {
      const { queueLimitInvalidation } = limitInvalidations;
      if ('removedAccountKey' in result && result.removedAccountKey) {
        const scope = { provider: 'antigravity', accountKey: result.removedAccountKey };
        void queueLimitInvalidation(scope, 'cli-account-removed', { clear: true, refresh: false }).catch(() => {});
      }
      void queueLimitInvalidation({ provider: 'antigravity' }, 'credential-change').catch(() => {});
    }
    return reconcile(result);
  }

  ipcMain.handle('antigravity:cliAccounts', (event, savedOnly) => service(event).state(savedOnly === true));
  ipcMain.handle('antigravity:addCliAccount', event => service(event).addAccount().then(refresh));
  ipcMain.handle('antigravity:cancelCliLogin', event => service(event).cancelLogin());
  ipcMain.handle('antigravity:switchCliAccount', (event, id) => service(event).switchTo(id).then(reconcile));
  ipcMain.handle('antigravity:removeCliAccount', (event, id) => service(event).remove(id).then(refresh));
}

module.exports = { registerCliAccounts };
