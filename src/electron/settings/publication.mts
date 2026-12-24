import type { createDefaultSettings } from './defaults.mts';

type Presentation = Pick<ReturnType<typeof createDefaultSettings>,
  | 'currency' | 'language' | 'compactTokenUnits'
  | 'trayMode' | 'trayContent' | 'trayCustomLayout' | 'floatingBubbleCustomLayout' | 'showTrayProviderBadge'
  | 'modelAliases' | 'modelAliasGrouping' | 'opencodeLocalLimitsEnabled' | 'antigravityQuotaSource'
  | 'antigravityRememberSignedOutAccounts'
  | 'sessionTitlesEnabled' | 'hubSyncSessionTitles' | 'projectsEnabled'
>;

// Compare committed settings. Only a currency edit needs to distinguish an
// explicit re-save (retry a stale rate lookup) from an unchanged preference.
export function planSettingsPublication(previous: Presentation, current: Presentation,
  patch: { currency?: unknown, currencyRates?: unknown }) {
  const ratesTouched = patch.currency !== undefined || patch.currencyRates !== undefined;
  const formatChanged = ratesTouched || current.currency !== previous.currency
    || current.compactTokenUnits !== previous.compactTokenUnits || current.language !== previous.language;
  const aliasesChanged = current.modelAliasGrouping !== previous.modelAliasGrouping
    || JSON.stringify(current.modelAliases) !== JSON.stringify(previous.modelAliases);
  const titlesChanged = current.sessionTitlesEnabled !== previous.sessionTitlesEnabled;
  const trayChanged = formatChanged || current.trayContent !== previous.trayContent
    || current.showTrayProviderBadge !== previous.showTrayProviderBadge
    || JSON.stringify(current.trayCustomLayout || {}) !== JSON.stringify(previous.trayCustomLayout || {})
    || JSON.stringify(current.floatingBubbleCustomLayout || {}) !== JSON.stringify(previous.floatingBubbleCustomLayout || {});
  return {
    ratesTouched,
    formatChanged,
    // Tray mode transitions manage their own bitmap. A rate edit also
    // needs to reach a tray retained when leaving tray-only mode.
    refreshTray: ratesTouched || (current.trayMode === previous.trayMode && trayChanged),
    refreshStats: aliasesChanged || titlesChanged
      || (current.opencodeLocalLimitsEnabled === true) !== (previous.opencodeLocalLimitsEnabled === true)
      || current.antigravityQuotaSource !== previous.antigravityQuotaSource
      || (current.antigravityRememberSignedOutAccounts === true) !== (previous.antigravityRememberSignedOutAccounts === true),
    invalidateDashboardHistory: aliasesChanged,
    clearFixedRanges: titlesChanged || current.hubSyncSessionTitles !== previous.hubSyncSessionTitles
      || current.projectsEnabled !== previous.projectsEnabled
  };
}
