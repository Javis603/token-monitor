import type { IpcMain } from 'electron';
import { createRecapInvite, type RecapInviteDeps } from './dashboard/recapInvite.mts';

export type WidgetOffer =
  | { kind: 'recap'; year: string; as: 'dialog' | 'card' }
  | { kind: 'leaderboard'; as: 'dialog' | 'card' };

type InviteDeps = Omit<RecapInviteDeps, 'getSettings' | 'onSettled'> & {
  getSettings: () => (NonNullable<ReturnType<RecapInviteDeps['getSettings']>> & { leaderboardInvite?: string }) | null;
  canInviteLeaderboard: () => boolean;
  onSettled: (kind: 'recap' | 'leaderboard') => void;
};

/** One dialog and one Home slot, shared by both invitations. */
export function createWidgetInvites(deps: InviteDeps) {
  // A fresh launch or a new day gives the other invitation another chance.
  let recapDay = '';
  let leaderboardDay = '';
  const recap = createRecapInvite({
    ...deps,
    onSettled() {
      recapDay = deps.getTodayKey();
      deps.onSettled('recap');
    }
  });

  async function due(): Promise<WidgetOffer | null> {
    const annual = await recap.due();
    const today = deps.getTodayKey();
    if (annual && !(annual.as === 'dialog' && leaderboardDay === today)) {
      recapDay = today;
      return { kind: 'recap', ...annual };
    }
    const settings = deps.getSettings();
    if (!settings || recapDay === today || settings.leaderboardInvite === 'seen' || !deps.canInviteLeaderboard()) return null;
    return { kind: 'leaderboard', as: settings.leaderboardInvite === 'later' ? 'card' : 'dialog' };
  }

  // Save on display so quitting with the dialog open also leaves only the card.
  function leaderboardShown() {
    const settings = deps.getSettings();
    if (!settings || settings.leaderboardInvite) return;
    leaderboardDay = deps.getTodayKey();
    settings.leaderboardInvite = 'later';
    deps.saveSettings();
  }

  function leaderboardSeen() {
    const settings = deps.getSettings();
    if (!settings || settings.leaderboardInvite === 'seen') return;
    settings.leaderboardInvite = 'seen';
    deps.saveSettings();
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
