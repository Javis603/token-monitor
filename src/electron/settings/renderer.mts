import credentials from '../../shared/credentialStore.js';
import currency from '../../shared/currency.js';
import exchange from '../../shared/exchangeRates.js';
import sync from '../../shared/fixedRangeSync.js';
import limits from '../../shared/limits/collector.js';
import antigravity from '../../shared/providers/antigravity/oauth.js';
import dock from '../edgeDock/geometry.js';
import profiles from '../hubProfiles.js';
import accounts from '../limits/accountSettings.js';
import proxy from '../networkProxy.js';
import plugins from '../plugins/runtime.js';

type Settings = Record<string, unknown> & {
  antigravityLocalAccount?: { accountEmail?: string } | null
};

type RendererContext = {
  windowsAppliedBackdrop: string;
  windowsBackdropFallback: boolean;
  syncContentStatus: object;
  locale: string;
  calendarLocale: string;
  fontContext?: { platform: string, locale: string, preferredLanguages?: string[] };
  hub: string;
  subscriptions: readonly unknown[];
  subscriptionsShared: boolean;
  subscriptionsUpdatedAt: string;
  subscriptionsOrphaned: readonly unknown[];
  claudeManagedAccounts: readonly unknown[];
  codexManagedAccounts: readonly unknown[];
  antigravityManagedAccounts: readonly unknown[];
  antigravityRememberedAccounts: readonly unknown[];
  workbuddyManagedAccounts: readonly unknown[];
  mimoManagedAccounts: readonly unknown[];
  claudeWebLegacyAccount: object | null;
  claudeWebLoginStatuses: Record<string, unknown>;
  effectiveRates: Record<string, number> | null;
  rateCache: { rates: Record<string, number>, date: string, source: string, fetchedAt: number } | null;
  windowToggleShortcutStatus: object;
};

// Only registry declarations are static. Freeze detached data so a main-process
// consumer cannot change another window's forms or the provider registry.
function freezeSchema<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) freezeSchema(item);
    Object.freeze(value);
  }
  return value;
}

function accountSchema() {
  return freezeSchema({
    limitAccountForms: accounts.limitAccountFormsForRenderer(),
    limitConnectionSources: structuredClone(accounts.limitConnectionSourcesForRenderer())
  });
}

let schema: ReturnType<typeof accountSchema> | undefined;
const mainOnly = new Set([
  'edgeDockAllDisplaysSide', 'edgeDockDisplayPlacements', 'icloudRetiredDeviceIds', 'icloudWriterId',
  'limitAccountPresentationCacheIdentity', 'limitAccountPresentationPending', 'syncContentState',
  'pluginSkinRef', 'antigravityLocalAccount', 'archivedClientUsage', ...accounts.rendererOmittedAccountKeys()
]);

function localAntigravityAccount(settings: Settings) {
  const email = String(settings.antigravityLocalAccount?.accountEmail || '').trim().toLowerCase();
  if (settings.antigravityQuotaSource !== 'auto' || settings.limitsEnabled === false
    || !limits.parseLimitProviders(settings.limitProviders).includes('antigravity') || !email.includes('@')) return null;
  return { provider: 'antigravity', accountEmail: email, accountKey: antigravity.accountKey(email) };
}

export function projectRendererSettings(settings: Settings, runtime: RendererContext, env: NodeJS.ProcessEnv) {
  // Only the sync UI can prefill/copy these two secrets. Start with the
  // credential store's projection even for fields later replaced by markers.
  const redacted: Record<string, unknown> = credentials.credentialSettingsForRenderer(settings, {
    expose: ['hubHostSecret', 'secret']
  });
  const preferences: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(settings)) {
    if (mainOnly.has(key)) continue;
    preferences[key] = Object.hasOwn(credentials.CREDENTIAL_SETTING_PATHS, key) ? redacted[key] : settings[key];
  }
  preferences.edgeDockSide = dock.edgeDockSideForMode(settings);
  preferences.pluginAuthorSkin = plugins.normalizePluginAuthorSkin(settings.pluginAuthorSkin);
  schema ??= accountSchema();
  return {
    ...preferences,
    antigravityLocalAccount: localAntigravityAccount(settings),
    windowsAppliedBackdrop: runtime.windowsAppliedBackdrop,
    windowsBackdropFallback: runtime.windowsBackdropFallback,
    syncContentStatus: runtime.syncContentStatus,
    locale: runtime.locale,
    calendarLocale: runtime.calendarLocale,
    syncWeekStartsOn: sync.SYNC_WEEK_STARTS_ON,
    fontContext: runtime.fontContext,
    deviceIconScope: runtime.hub || 'local',
    ...redacted,
    hubProfiles: profiles.hubProfilesForRenderer(settings),
    subscriptions: runtime.subscriptions,
    subscriptionsShared: runtime.subscriptionsShared,
    subscriptionsHub: runtime.hub,
    subscriptionsUpdatedAt: runtime.subscriptionsUpdatedAt,
    subscriptionsOrphaned: runtime.subscriptionsOrphaned,
    ...accounts.accountFieldProjection(settings, env),
    claudeManagedAccounts: runtime.claudeManagedAccounts,
    codexManagedAccounts: runtime.codexManagedAccounts,
    antigravityManagedAccounts: runtime.antigravityManagedAccounts,
    antigravityRememberedAccounts: runtime.antigravityRememberedAccounts,
    workbuddyManagedAccounts: runtime.workbuddyManagedAccounts,
    mimoManagedAccounts: runtime.mimoManagedAccounts,
    ...accounts.accountStatusProjection(settings, env),
    claudeWebLegacyAccount: runtime.claudeWebLegacyAccount,
    claudeWebLoginStatuses: runtime.claudeWebLoginStatuses,
    ...schema,
    currencyRatesEffective: runtime.effectiveRates || currency.resolveEffectiveRates(runtime.rateCache?.rates || {}, settings.currencyRates || {}),
    currencyRateInfo: exchange.cachedRateInfo(runtime.rateCache, currency.normalizeCurrency(settings.currency)),
    windowToggleShortcutStatus: runtime.windowToggleShortcutStatus,
    networkProxySource: proxy.networkProxySource(settings, env)
  };
}
