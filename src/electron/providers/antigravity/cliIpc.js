// @ts-check
'use strict';

const { antigravityReadsCli, normalizeAntigravityQuotaSource } = require('../../../shared/providers/antigravity/quotaSource');
const { accountId } = require('./cliHomes');

/** @typedef {ReturnType<typeof import('./cliAccountService').createAntigravityCliAccountService>} Service */
/**
 * @param {{ipcMain: Pick<import('electron').IpcMain, 'handle'>,
 *   getWindow: () => import('electron').BrowserWindow | null, getService: () => Service,
 *   getQuotaSource: () => unknown, getLinkedAccounts: () => { accountEmail: string, enabled?: boolean }[],
 *   queueLimitInvalidation: (scope: {provider: string, source?: string, accountKey?: string}, reason: string,
 *     options?: {clear?: boolean, refresh?: boolean}) => Promise<unknown>}} options
 */
function registerCliAccounts({ ipcMain, getWindow, getService, getQuotaSource, getLinkedAccounts, queueLimitInvalidation }) {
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

  const quotaSource = () => normalizeAntigravityQuotaSource(getQuotaSource());

  // A failed change can still have stopped a quota check or taken effect.
  /** @template {Awaited<ReturnType<Service['remove']>>} T @param {T} result */
  function refresh(result) {
    if ('accounts' in result) {
      // Paused accounts lose their quota rows. The login in use keeps its row,
      // so a switch away from a paused account has to retire it too.
      const retired = result.accounts.filter(account => !account.enabled).map(account => account.accountKey);
      if (result.removedAccountKey) retired.push(result.removedAccountKey);
      for (const accountKey of retired) {
        if (accountKey === result.activeAccountKey) continue;
        void queueLimitInvalidation({ provider: 'antigravity', source: 'cli', accountKey },
          'cli-account-retired', { clear: true, refresh: false }).catch(() => {});
      }
    }
    // Linked-account refreshes never read the CLI. Leave them running.
    if (antigravityReadsCli(quotaSource(), getLinkedAccounts())) {
      void queueLimitInvalidation({ provider: 'antigravity' }, 'system-account-switch').catch(() => {});
    }
    return result;
  }

  ipcMain.handle('antigravity:cliAccounts', (event, savedOnly) => service(event).state(savedOnly === true));
  ipcMain.handle('antigravity:addCliAccount', event => {
    const cli = service(event);
    if (quotaSource() !== 'cli') return { ok: false, errorCode: 'sourceChanged' };
    return cli.addAccount(url => {
      if (!event.sender.isDestroyed()) event.sender.send('antigravity:cliLoginUrl', url);
    }).then(refresh);
  });
  ipcMain.handle('antigravity:cancelCliLogin', event => service(event).cancelLogin());
  ipcMain.handle('antigravity:switchCliAccount', (event, id) => service(event).switchTo(id).then(refresh));

  /** @param {import('electron').IpcMainInvokeEvent} event @param {string} id @param {(cli: Service) => ReturnType<Service['remove']>} change */
  async function changeSaved(event, id, change) {
    const cli = service(event);
    // A standalone CLI row can always be changed. On a shared row, Auto and
    // linked-only target OAuth. Match the ID against main's own inventory.
    if (quotaSource() !== 'cli' && getLinkedAccounts().some(account => accountId(account.accountEmail) === id)) {
      return { ok: false, errorCode: 'sourceChanged' };
    }
    return refresh(await change(cli));
  }

  ipcMain.handle('antigravity:removeCliAccount', (event, id) => changeSaved(event, id, cli => cli.remove(id)));
  ipcMain.handle('antigravity:setCliAccountEnabled', (event, id, enabled) =>
    changeSaved(event, id, cli => cli.setEnabled(id, enabled === true)));
}

module.exports = { registerCliAccounts };
