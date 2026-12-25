import type { IpcMain } from 'electron';
import type { createCursorAccountService } from '../providers/cursor/accountService.js';
import type { createOpencodeAccountService } from '../providers/opencode/accountService.js';
import type { createThirdpartyAccountService } from '../providers/thirdparty/accountService.js';

type Services = {
  cursor: () => ReturnType<typeof createCursorAccountService>;
  opencode: () => ReturnType<typeof createOpencodeAccountService>;
  thirdparty: () => ReturnType<typeof createThirdpartyAccountService>;
};

// Only these commands forward renderer arguments unchanged. Never enumerate
// a service: it also owns main-only probes, credentials and renewal callbacks.
export function registerProviderAccountIpc(ipcMain: Pick<IpcMain, 'handle'>, services: Services) {
  function register<Method extends string>(
    provider: keyof Services,
    getService: () => Record<Method, (...args: any[]) => Promise<unknown>>,
    methods: Method[]
  ) {
    for (const method of methods) {
      ipcMain.handle(`${provider}:${method}`, (_event, ...args) => getService()[method](...args));
    }
  }

  register('cursor', services.cursor, ['isKeychainEnabled', 'setKeychainEnabled', 'loginManual', 'loginBrowser', 'cancelBrowserLogin', 'setAccountEnabled', 'logout', 'status']);
  // The service defaults two-argument saves to cookies and requires explicit
  // confirmation to merge profiles. An ambient toggle never creates a profile.
  register('opencode', services.opencode, [
    'saveCookie', 'logout', 'status', 'getProfiles', 'saveProfile', 'deleteProfile',
    'removeCredential', 'moveCredential', 'renameProfile', 'setProfileEnabled', 'setAmbientEnabled'
  ]);
  register('thirdparty', services.thirdparty, [
    'getProfiles', 'saveProfile', 'deleteProfile', 'renameProfile', 'setProfileEnabled'
  ]);
}
