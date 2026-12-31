// @ts-check
'use strict';

/**
 * @param {{ipcMain: Pick<import('electron').IpcMain, 'handle'>,
 *   getWindow: () => import('electron').BrowserWindow | null,
 *   accounts: ReturnType<typeof import('./cliAccounts').createCliAccounts>}} options
 */
function registerCliAccounts({ ipcMain, getWindow, accounts }) {
  // Dashboard shares the preload, but account management belongs to Settings and Limits.
  /** @param {string} channel @param {(event: import('electron').IpcMainInvokeEvent, ...args: any[]) => unknown} handler */
  function handle(channel, handler) {
    ipcMain.handle(channel, (event, ...args) => {
      const win = getWindow();
      if (!win || win.isDestroyed() || event.sender !== win.webContents
        || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
        throw new Error('CLI account access requires the main window');
      }
      return handler(event, ...args);
    });
  }

  handle('antigravity:cliAccounts', (_event, savedOnly) => accounts.state(savedOnly === true));
  handle('antigravity:addCliAccount', event => accounts.add(url => {
    if (!event.sender.isDestroyed()) event.sender.send('antigravity:cliLoginUrl', url);
  }));
  handle('antigravity:cancelCliLogin', () => accounts.cancelLogin());
  handle('antigravity:switchCliAccount', (_event, id) => accounts.switchTo(id));
  handle('antigravity:removeCliAccount', (_event, id) => accounts.remove(id));
  handle('antigravity:setCliAccountEnabled', (_event, id, enabled) => accounts.setEnabled(id, enabled === true));
}

module.exports = { registerCliAccounts };
