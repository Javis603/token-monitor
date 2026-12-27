import type { IpcMain } from 'electron';
import { createRecapInvite, type RecapInviteDeps } from './dashboard/recapInvite.mts';

export type WidgetOffer =
  | { kind: 'recap'; year: string; as: 'dialog' | 'card' }
  | { kind: 'leaderboard'; as: 'dialog' | 'card' };

type InviteDeps = Omit<RecapInviteDeps, 'getSettings' | 'saveSettings' | 'onSettled'> & {
  getSettings: () => (NonNullable<ReturnType<RecapInviteDeps['getSettings']>> & { leaderboardInvite?: string }) | null;
  saveSettings: () => boolean;
  canInviteLeaderboard: () => boolean;
  onSettled: (kind: 'recap' | 'leaderboard') => void;
};

/** One dialog and one Home slot, shared by both invitations. */
export function createWidgetInvites(deps: InviteDeps) {
  // A fresh launch or a new day gives the other invitation another chance.
  let recapDay = '';
  let leaderboardDay = '';
  let pendingLeaderboard: 'later' | 'seen' | undefined;
  const recap = createRecapInvite({
    ...deps,
    onSettled() {
      recapDay = deps.getTodayKey();
      deps.onSettled('recap');
    }
  });

  // A failed save replaces the settings object. Keep just the latest choice in
  // main and retry on the next invitation check using the current settings.
  function saveLeaderboard(choice: 'later' | 'seen') {
    const settings = deps.getSettings();
    if (!settings) return;
    if (settings.leaderboardInvite === 'seen') {
      pendingLeaderboard = undefined;
      return;
    }
    settings.leaderboardInvite = choice;
    pendingLeaderboard = deps.saveSettings() ? undefined : choice;
  }

  async function due(): Promise<WidgetOffer | null> {
    if (pendingLeaderboard) saveLeaderboard(pendingLeaderboard);
    const annual = await recap.due();
    const today = deps.getTodayKey();
    if (annual && !(annual.as === 'dialog' && leaderboardDay === today)) {
      recapDay = today;
      return { kind: 'recap', ...annual };
    }
    const settings = deps.getSettings();
    const choice = pendingLeaderboard ?? settings?.leaderboardInvite;
    if (!settings || recapDay === today || choice === 'seen' || !deps.canInviteLeaderboard()) return null;
    return { kind: 'leaderboard', as: choice === 'later' ? 'card' : 'dialog' };
  }

  // Save on display so quitting with the dialog open also leaves only the card.
  function leaderboardShown() {
    const settings = deps.getSettings();
    if (!settings || pendingLeaderboard || settings.leaderboardInvite) return;
    leaderboardDay = deps.getTodayKey();
    saveLeaderboard('later');
  }

  function leaderboardSeen() {
    const settings = deps.getSettings();
    if (!settings || pendingLeaderboard === 'seen' || settings.leaderboardInvite === 'seen') return;
    saveLeaderboard('seen');
    deps.onSettled('leaderboard');
  }

  return { due, recap, leaderboardShown, leaderboardSeen };
}

export function registerWidgetInviteIpc(ipcMain: Pick<IpcMain, 'handle' | 'on'>, invites: ReturnType<typeof createWidgetInvites>): void {
  ipcMain.handle('widgetInvite:due', () => invites.due());
  ipcMain.on('widgetInvite:leaderboardShown', invites.leaderboardShown);
  ipcMain.on('widgetInvite:dismissLeaderboard', invites.leaderboardSeen);
  ipcMain.handle('recap:open', () => invites.recap.open());
  ipcMain.on('recap:later', invites.recap.later);
  ipcMain.on('recap:seen', invites.recap.seen);
}
