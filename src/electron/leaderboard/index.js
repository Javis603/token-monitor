// @ts-check
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { writePrivateJsonAtomic } = require('../../shared/credentialStore');
const { createLeaderboardService } = require('./service');

const STATE_FILE = 'leaderboard.json';
const MAX_AVATAR_BYTES = 256 * 1024;

/**
 * The service address, or '' while the leaderboard is not open yet. Plain http is
 * for a service running on this computer.
 * @param {string | undefined} value
 */
function leaderboardUrl(value) {
  try {
    const url = new URL(String(value || ''));
    const local = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
    return url.protocol === 'https:' || local ? url.origin : '';
  } catch {
    return '';
  }
}

/**
 * A GitHub picture as a data URL: the renderer may not load remote images.
 * @param {typeof fetch} request @param {unknown} id
 */
async function avatar(request, id) {
  if (!Number.isInteger(id)) return '';
  const response = await request(`https://avatars.githubusercontent.com/u/${id}?s=80&v=4`, { signal: AbortSignal.timeout(15_000) });
  const type = (response.headers.get('content-type') || '').split(';')[0];
  if (!response.ok || !/^image\/(?:png|jpeg|gif|webp)$/.test(type)) return '';
  const bytes = Buffer.from(await response.arrayBuffer());
  return bytes.length <= MAX_AVATAR_BYTES ? `data:${type};base64,${bytes.toString('base64')}` : '';
}

/** @param {string} file */
function readState(file) {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    return state && typeof state.source === 'string' && state.sent && Array.isArray(state.excluded) ? state : null;
  } catch {
    // Missing or damaged: the next upload sends everything again, which changes nothing.
    return null;
  }
}

/**
 * Connects the leaderboard service to the desktop App and its renderer channels.
 * @param {{
 *   url: string, userData: string, fetch: typeof fetch, ipcMain: import('electron').IpcMain,
 *   openExternal: (url: string) => Promise<void>, getCredentialStore: () => any,
 *   language: () => string, localDeviceId: () => string,
 *   loadDevices: () => Promise<any[]>, lookupPrice: (model: string) => Promise<any>, push: (status: object) => void
 * }} options
 */
function connectLeaderboard({ url, userData, fetch: request, ipcMain, openExternal, getCredentialStore, language, localDeviceId, loadDevices, lookupPrice, push }) {
  const file = path.join(userData, STATE_FILE);
  const service = url ? createLeaderboardService({
    url, fetch: request, openExternal, language, localDeviceId, loadDevices, lookupPrice,
    credentials: {
      read: () => {
        // A damaged store is reported by its owner; here it only means signing in again.
        try { return getCredentialStore().readLeaderboardKey(); } catch { return ''; }
      },
      write: (key) => getCredentialStore().writeLeaderboardKey(key),
      remove: () => getCredentialStore().writeLeaderboardKey('')
    },
    readState: () => readState(file),
    writeState: (state) => (state ? writePrivateJsonAtomic(file, state) : fs.rmSync(file, { force: true })),
    onChange: () => push(currentStatus())
  }) : null;
  const currentStatus = () => (service ? { available: true, ...service.status() } : { available: false });

  /** @type {Record<string, (...args: any[]) => any>} */
  const actions = {
    status: () => currentStatus(),
    refresh: async () => { await service?.refreshAccount(); return currentStatus(); },
    preview: () => service?.preview(),
    // Opening the page sends anything still waiting, so the person sees themselves up to date.
    opened: () => { void service?.uploadSoon(); },
    board: (query) => service?.board(query || {}),
    person: (login) => service?.person(String(login)),
    avatar: (id) => avatar(request, id),
    openProfile: (login) => (/^[a-z\d-]{1,39}$/i.test(login) ? openExternal(`https://github.com/${login}`) : undefined),
    join: async (choice) => { await service?.join(choice); return currentStatus(); },
    cancelJoin: () => service?.cancelJoin(),
    setDeviceIncluded: (source, included) => { service?.setDeviceIncluded(String(source), included === true); return currentStatus(); },
    setPaused: (paused) => { service?.setPaused(paused === true); return currentStatus(); },
    setPace: (every) => { service?.setPace(Number(every)); return currentStatus(); },
    setShowLive: async (showLive) => { await service?.setShowLive(showLive === true); return currentStatus(); },
    leave: async () => { await service?.leave(); return currentStatus(); }
  };
  ipcMain.handle('leaderboard:call', async (_event, action, ...args) => {
    if (!Object.hasOwn(actions, action)) return { ok: false, code: 'unknown' };
    try {
      return { ok: true, value: await actions[action](...args) };
    } catch (error) {
      return { ok: false, code: /** @type {any} */ (error)?.code || 'unavailable' };
    }
  });
  service?.start();
  return { usageChanged: () => service?.usageChanged(), stop: () => service?.stop() };
}

module.exports = { connectLeaderboard, leaderboardUrl };
