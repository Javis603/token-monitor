// @ts-check
'use strict';

const { normalizeAntigravityQuotaSource } = require('../../../shared/providers/antigravity/quotaSource');
const { accountId } = require('./cliAccountService');

/** @typedef {ReturnType<typeof import('./cliAccountService').createAntigravityCliAccountService>} Service */
/**
 * @param {{ipcMain: Pick<import('electron').IpcMain, 'handle'>,
 *   getWindow: () => import('electron').BrowserWindow | null, getService: () => Service,
 *   getQuotaSource: () => unknown, getLinkedAccounts: () => { accountEmail: string }[],
 *   clearLimits: (scope: {provider: string, source: string, accountKey: string}, reason: string) => void,
 *   queueLimitInvalidation: ReturnType<typeof import('../../deviceRuntimeCoordinator').createLimitInvalidationQueue>['queueLimitInvalidation']}} options
 */
function registerCliAccounts({ ipcMain, getWindow, getService, getQuotaSource, getLinkedAccounts, clearLimits, queueLimitInvalidation }) {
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

  const cliOnly = () => normalizeAntigravityQuotaSource(getQuotaSource()) === 'cli';

  /** @param {Awaited<ReturnType<Service['remove']>>} result */
  function refresh(result) {
    // A returned inventory also covers a rename followed by a sync error.
    if ('accounts' in result && cliOnly()) {
      // A replacement runtime reconciles its snapshot from the latest logins.
      // Never replay a removal that may have been undone in the meantime.
      if (result.removedAccountKey) {
        clearLimits({ provider: 'antigravity', source: 'cli', accountKey: result.removedAccountKey }, 'cli-account-removed');
      }
      void queueLimitInvalidation({ provider: 'antigravity' }, 'credential-change').catch(() => {});
    }
    return result;
  }

  ipcMain.handle('antigravity:cliAccounts', (event, savedOnly) => service(event).state(savedOnly === true));
  ipcMain.handle('antigravity:addCliAccount', event => {
    const cli = service(event);
    return cliOnly() ? cli.addAccount().then(refresh) : { ok: false, errorCode: 'sourceChanged' };
  });
  ipcMain.handle('antigravity:cancelCliLogin', event => service(event).cancelLogin());
  ipcMain.handle('antigravity:switchCliAccount', (event, id) => service(event).switchTo(id));
  ipcMain.handle('antigravity:removeCliAccount', (event, id, email) => {
    const cli = service(event);
    // A standalone CLI row stays removable. On a shared row, Auto and
    // linked-only target OAuth. Match the ID against main's own inventory.
    if (!cliOnly() && getLinkedAccounts().some(account => accountId(account.accountEmail) === id)) {
      return { ok: false, errorCode: 'sourceChanged' };
    }
    return cli.remove(id, email).then(refresh);
  });
}

module.exports = { registerCliAccounts };
