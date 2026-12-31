import fs from 'node:fs';
import path from 'node:path';
import type { IpcMain, IpcMainInvokeEvent, WebContents } from 'electron';
import githubProfileUrl from '../../shared/githubProfileUrl.js';
import credentialStore from '../../shared/credentialStore.js';
import { createLeaderboardService, type BoardQuery, type JoinChoice, type Membership, type ServiceOptions } from './service.mts';

const STATE_FILE = 'leaderboard.json';
const MAX_AVATAR_BYTES = 256 * 1024;
const MAX_AVATARS = 100;
const AVATAR_TTL_MS = 60 * 60_000;

type Host = Pick<ServiceOptions, 'url' | 'socketDirect' | 'fetch' | 'openExternal' | 'language' | 'localDeviceId' | 'loadDevices' | 'lookupPrice'> & {
  userData: string;
  ipcMain: Pick<IpcMain, 'handle'>;
  getCredentialStore: () => { readLeaderboardKey(): string; writeLeaderboardKey(key: string): unknown };
  /** Whether a call comes from a page of the App that shows the leaderboard. */
  isOwnPage: (event: IpcMainInvokeEvent) => boolean;
  push: (status: object) => void;
  historyState: () => 'disabled' | 'loading' | 'ready' | 'unavailable';
  onOpened: () => void;
};

/** Released Apps keep this address, so the service has to go on answering it. */
const SERVICE_URL = 'https://leaderboard.javis-ai.com';

/**
 * The service address, or '' to leave the leaderboard out. `value` replaces the public
 * service, and an empty one turns it off. Plain http is for a service running on this
 * computer.
 */
export function leaderboardUrl(value: string = SERVICE_URL): string {
  try {
    const url = new URL(value);
    const local = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
    return url.protocol === 'https:' || local ? url.origin : '';
  } catch {
    return '';
  }
}

// Custom servers may only implement the HTTP API.
export function leaderboardSessionsEnabled(url: string, flag?: string): boolean {
  return flag === undefined ? url === SERVICE_URL : flag === '1';
}

function isAccountId(id: unknown): id is number {
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
}

/** A GitHub picture as a data URL: the renderer may not load remote images. */
async function avatar(request: typeof fetch, id: number): Promise<string> {
  const response = await request(`https://avatars.githubusercontent.com/u/${id}?s=80&v=4`, { signal: AbortSignal.timeout(15_000) });
  const type = (response.headers.get('content-type') || '').split(';')[0];
  if (!response.ok || !/^image\/(?:png|jpeg|gif|webp)$/.test(type)) return '';
  const bytes = Buffer.from(await response.arrayBuffer());
  return bytes.length > 0 && bytes.length <= MAX_AVATAR_BYTES ? `data:${type};base64,${bytes.toString('base64')}` : '';
}

/** Share pending downloads and two pages of recent pictures across desktop windows. */
function sharedAvatars(request: typeof fetch) {
  const pictures = new Map<number, { expires: number; source: Promise<string> }>();
  return async (id: unknown) => {
    if (!isAccountId(id)) return '';
    const now = Date.now();
    const held = pictures.get(id);
    if (held) pictures.delete(id);
    if (held && held.expires > now) {
      pictures.set(id, held);
      return held.source;
    }
    const source = avatar(request, id);
    pictures.set(id, { expires: now + AVATAR_TTL_MS, source });
    if (pictures.size > MAX_AVATARS) pictures.delete(pictures.keys().next().value!);
    let result;
    try {
      result = await source;
      return result;
    } finally {
      if (!result && pictures.get(id)?.source === source) pictures.delete(id);
    }
  };
}

function readState(file: string): Membership | null {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    return state && typeof state.source === 'string' && state.sent && Array.isArray(state.excluded) ? state : null;
  } catch {
    // Missing or damaged: the next upload sends everything again, which changes nothing.
    return null;
  }
}

/** Connects the leaderboard service to the desktop App and its renderer channels. */
export function connectLeaderboard({ url, socketDirect, userData, fetch: request, ipcMain, openExternal, getCredentialStore, language, localDeviceId, loadDevices, historyState, lookupPrice, isOwnPage, push, onOpened }: Host) {
  const file = path.join(userData, STATE_FILE);
  const service = url ? createLeaderboardService({
    url, socketDirect, fetch: request, openExternal, language, localDeviceId, loadDevices, lookupPrice,
    credentials: {
      read: () => {
        // A damaged store is reported by its owner; here it only means signing in again.
        try { return getCredentialStore().readLeaderboardKey(); } catch { return ''; }
      },
      write: (key) => getCredentialStore().writeLeaderboardKey(key),
      remove: () => getCredentialStore().writeLeaderboardKey('')
    },
    readState: () => readState(file),
    writeState: (state) => (state ? credentialStore.writePrivateJsonAtomic(file, state) : fs.rmSync(file, { force: true })),
    onChange: pushStatus
  }) : null;
  const currentStatus = (history = service && historyState()) => (service ? { available: true, ...service.status(), history } : { available: false });
  let lastHistory = service && historyState();
  function pushStatus(history = historyState()) {
    lastHistory = history;
    push(currentStatus(history));
  }
  function historyChanged() {
    const next = service && historyState();
    if (next && next !== lastHistory) pushStatus(next);
  }

  // The renderer's arguments are checked here or where the service takes them.
  const actions: Record<string, (...args: any[]) => unknown> = {
    status: () => currentStatus(),
    refresh: async () => { await service?.refreshAccount(); return currentStatus(); },
    preview: () => service?.preview(),
    // Opening the page sends anything still waiting, so the person sees themselves up to date.
    opened: () => {
      if (!service) return;
      onOpened();
      void service.uploadSoon();
    },
    board: (query: BoardQuery) => service?.board(query),
    person: (id, refresh) => isAccountId(id) ? service?.person(id, refresh === true) : undefined,
    avatar: sharedAvatars(request),
    openProfile: (login) => {
      const profile = githubProfileUrl(login);
      if (service && profile) return openExternal(profile);
    },
    join: async (choice: JoinChoice) => { await service?.join(choice); return currentStatus(); },
    cancelJoin: () => service?.cancelJoin(),
    setDeviceIncluded: async (source, included) => { await service?.setDeviceIncluded(String(source), included === true); return currentStatus(); },
    setPaused: (paused) => { service?.setPaused(paused === true); return currentStatus(); },
    setPace: (every) => { service?.setPace(Number(every)); return currentStatus(); },
    setShowLive: async (showLive) => { await service?.setShowLive(showLive === true); return currentStatus(); },
    signOut: async () => { await service?.signOut(); return currentStatus(); },
    leave: async () => { await service?.leave(); return currentStatus(); }
  };
  // The widget and Dashboard can be visible together. A lost renderer cannot send a final hide.
  const viewers = new Map<WebContents, () => void>();
  function setViewing(sender: WebContents, visible: boolean) {
    if (!visible) return viewers.get(sender)?.();
    if (viewers.has(sender)) return;
    const hide = () => {
      viewers.delete(sender);
      sender.off('destroyed', hide);
      sender.off('render-process-gone', hide);
      sender.off('did-navigate', hide);
      service?.setViewing(viewers.size > 0);
    };
    viewers.set(sender, hide);
    sender.once('destroyed', hide);
    sender.once('render-process-gone', hide);
    sender.once('did-navigate', hide);
    service?.setViewing(true);
  }

  ipcMain.handle('leaderboard:call', async (event, action, ...args) => {
    if (!isOwnPage(event)) return { ok: false, code: 'unknown' };
    try {
      if (action === 'viewing') return { ok: true, value: setViewing(event.sender, args[0] === true) };
      if (!Object.hasOwn(actions, action)) return { ok: false, code: 'unknown' };
      return { ok: true, value: await actions[action](...args) };
    } catch (error) {
      return { ok: false, code: (error as { code?: string })?.code || 'unavailable' };
    }
  });
  service?.start();
  return {
    canInvite: () => service?.status().phase === 'out',
    historyChanged,
    usageChanged() {
      historyChanged();
      service?.usageChanged();
    },
    disconnect: () => service?.disconnect(),
    stop: () => service?.stop()
  };
}
