import type { IpcMain } from 'electron';
import { createRecapInvite, type RecapInviteDeps, type RecapSettings } from './dashboard/recapInvite.mts';
import type { OnboardingGateDecision } from './onboardingState.mts';

export type WidgetOffer =
  | { kind: 'recap'; year: string; as: 'dialog' | 'card' }
  | { kind: 'leaderboard'; as: 'dialog' | 'card' };

type InviteSettings = RecapSettings & { leaderboardInvite?: string };
type InviteChange = RecapSettings & { leaderboardInvite?: 'later' | 'seen' };
type InviteDeps = Omit<RecapInviteDeps, 'getSettings' | 'recordYear' | 'onSettled'> & {
  getSettings: () => InviteSettings | null;
  saveSettings: () => boolean;
  canInviteLeaderboard: () => boolean;
  /** Withdraw the prompt in this session. Only a successful flush survives a restart. */
  onSettled: (kind: 'recap' | 'leaderboard') => void;
};

/** One dialog and one Home slot, shared by both invitations. */
export function createWidgetInvites(deps: InviteDeps) {
  // A fresh launch or a new day gives the other invitation another chance.
  let onboardingActive = false;
  let onboardingDay = '';
  let recapDay = '';
  let leaderboardDay = '';
  // A failed save replaces the settings object. Keep only the unsaved fields
  // so a retry never rolls back unrelated changes or recalculates the year.
  let pending: InviteChange | undefined;

  function choices() {
    const settings = deps.getSettings();
    if (!settings || !pending) return settings;
    return {
      recapSeenYear: pending.recapSeenYear ?? settings.recapSeenYear,
      recapLaterYear: pending.recapLaterYear ?? settings.recapLaterYear,
      leaderboardInvite: settings.leaderboardInvite === 'seen' ? 'seen' : pending.leaderboardInvite ?? settings.leaderboardInvite
    };
  }

  function flushPending(): boolean {
    if (!pending) return true;
    const settings = deps.getSettings();
    if (!settings) return false;
    if (settings.leaderboardInvite === 'seen' && pending.leaderboardInvite) {
      delete pending.leaderboardInvite;
      if (!Object.keys(pending).length) {
        pending = undefined;
        return true;
      }
    }
    Object.assign(settings, pending);
    if (!deps.saveSettings()) return false;
    pending = undefined;
    return true;
  }

  function record(change: InviteChange) {
    pending = { ...pending, ...change };
    flushPending();
  }

  const recap = createRecapInvite({
    ...deps,
    getSettings: choices,
    recordYear: (key, year) => record({ [key]: year }),
    onSettled() {
      recapDay = deps.getTodayKey();
      deps.onSettled('recap');
    }
  });

  function deferForStartupOnboarding({ show, mode }: Pick<OnboardingGateDecision, 'show' | 'mode'>) {
    if (show && mode === 'first-launch') onboardingActive = true;
  }

  function onboardingClosed() {
    if (!onboardingActive) return;
    onboardingDay = deps.getTodayKey();
    onboardingActive = false;
  }

  async function due(): Promise<WidgetOffer | null> {
    flushPending();
    if (onboardingActive || onboardingDay === deps.getTodayKey()) return null;
    const annual = await recap.due();
    const today = deps.getTodayKey();
    if (onboardingActive || onboardingDay === today) return null;
    if (annual && !(annual.as === 'dialog' && leaderboardDay === today)) {
      recapDay = today;
      return { kind: 'recap', ...annual };
    }
    const settings = choices();
    if (!settings || recapDay === today || settings.leaderboardInvite === 'seen' || !deps.canInviteLeaderboard()) return null;
    return { kind: 'leaderboard', as: settings.leaderboardInvite === 'later' ? 'card' : 'dialog' };
  }

  // Save on display so quitting with the dialog open also leaves only the card.
  function leaderboardShown() {
    const settings = choices();
    if (!settings || settings.leaderboardInvite) return;
    leaderboardDay = deps.getTodayKey();
    record({ leaderboardInvite: 'later' });
  }

  function leaderboardSeen() {
    const settings = choices();
    if (!settings || settings.leaderboardInvite === 'seen') return;
    record({ leaderboardInvite: 'seen' });
    deps.onSettled('leaderboard');
  }

  return { due, deferForStartupOnboarding, onboardingClosed, recap, leaderboardShown, leaderboardSeen, flushPending };
}

export function registerWidgetInviteIpc(ipcMain: Pick<IpcMain, 'handle' | 'on'>, invites: ReturnType<typeof createWidgetInvites>): void {
  ipcMain.handle('widgetInvite:due', () => invites.due());
  ipcMain.on('widgetInvite:leaderboardShown', invites.leaderboardShown);
  ipcMain.on('widgetInvite:dismissLeaderboard', invites.leaderboardSeen);
  ipcMain.handle('recap:open', () => invites.recap.open());
  ipcMain.on('recap:later', invites.recap.later);
  ipcMain.on('recap:seen', invites.recap.seen);
}
