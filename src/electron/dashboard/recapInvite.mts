import type { IpcMain } from 'electron';
import recapModel from '../renderer/dashboard/recap/model.js';

// The recap itself picks a year only once it holds this many active days.
const MIN_ACTIVE_DAYS = 7;

type InviteSettings = { recapSeenYear?: unknown; recapLaterYear?: unknown };

/** Asked once in a dialog; after "Later" a card on Home keeps the offer open. */
export type RecapOffer = { year: string; as: 'dialog' | 'card' };

export type RecapInviteDeps = {
  getSettings: () => InviteSettings | null | undefined;
  saveSettings: () => unknown;
  getTodayKey: () => string;
  getHistory: () => Promise<unknown>;
  /** Changes whenever `getHistory` starts to read from somewhere else. */
  getHistorySource: () => string;
  /** False when no window may open right now. */
  openRecap: () => boolean;
  /** The year was watched or turned down, here or elsewhere, so nothing should offer it any more. */
  onSettled: () => void;
};

export function normalizeRecapYear(value: unknown): string {
  return /^\d{4}$/.test(String(value ?? '')) ? String(value) : '';
}

/** The year to look back on: from 15 December the one that is ending, through January the one that just did. */
export function recapSeasonYear(todayKey: string): string | null {
  const [year, month, day] = todayKey.split('-').map(Number);
  if (month === 12 && day >= 15) return String(year);
  if (month === 1) return String(year - 1);
  return null;
}

export function createRecapInvite({ getSettings, saveSettings, getTodayKey, getHistory, getHistorySource, openRecap, onSettled }: RecapInviteDeps) {
  // The history may be a full download from a remote Hub, and whether the year
  // qualifies changes by the day, so each source is judged once a day.
  let judged = { day: '', source: '', qualifies: false };

  async function qualifies(year: string, todayKey: string): Promise<boolean> {
    const source = getHistorySource();
    if (judged.day === todayKey && judged.source === source) return judged.qualifies;
    const history = await getHistory().catch(() => null);
    // The source can change while it is being read.
    if (!history || getHistorySource() !== source) return false;
    const recap = recapModel.buildRecapSnapshot(history, { todayKey });
    // Nothing at all may only mean that the first collection is still running.
    if (!recap.hasData) return false;
    // A January recap falls back to the last 365 days when days of the finished
    // year are missing. The invitation names a year, so it has to be that one.
    judged = { day: todayKey, source, qualifies: recap.isYear && recap.rangeId === year && recap.activeDays >= MIN_ACTIVE_DAYS };
    return judged.qualifies;
  }

  /** The year still on offer. History is read only while there is one. */
  async function due(): Promise<RecapOffer | null> {
    const todayKey = getTodayKey();
    const year = recapSeasonYear(todayKey);
    const settled = () => getSettings()?.recapSeenYear === year;
    // It can be settled while the history is being read.
    if (!year || settled() || !await qualifies(year, todayKey) || settled()) return null;
    return { year, as: getSettings()?.recapLaterYear === year ? 'card' : 'dialog' };
  }

  /** Records the season's year under `key`; false when it already was, or there is none. */
  function record(key: keyof InviteSettings): boolean {
    const settings = getSettings();
    const year = recapSeasonYear(getTodayKey());
    if (!settings || !year || settings[key] === year) return false;
    settings[key] = year;
    saveSettings();
    return true;
  }

  function later(): void {
    record('recapLaterYear');
  }

  function seen(): void {
    if (record('recapSeenYear')) onSettled();
  }

  function open(): boolean {
    if (!openRecap()) return false;
    seen();
    return true;
  }

  return { due, later, seen, open };
}

export function registerRecapInviteIpc(ipcMain: Pick<IpcMain, 'handle' | 'on'>, invite: ReturnType<typeof createRecapInvite>): void {
  ipcMain.handle('recap:due', () => invite.due());
  ipcMain.handle('recap:open', () => invite.open());
  ipcMain.on('recap:later', () => invite.later());
  ipcMain.on('recap:seen', () => invite.seen());
}
