// @ts-check
'use strict';

const { projectRendererSettings } = require('../../src/electron/settings/renderer.mts');

/**
 * @param {Parameters<typeof projectRendererSettings>[0]} [settings]
 * @param {Partial<Parameters<typeof projectRendererSettings>[1]>} [runtime]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {ReturnType<typeof projectRendererSettings> & Record<string, unknown>}
 */
function rendererSettings(settings = {}, runtime = {}, env = {}) {
  return projectRendererSettings(settings, {
    windowsAppliedBackdrop: 'transparent', windowsBackdropFallback: false,
    syncContentStatus: { enabled: {} }, locale: 'en', calendarLocale: 'en-GB',
    hub: '', subscriptions: [], subscriptionsShared: false, subscriptionsUpdatedAt: '',
    subscriptionsOrphaned: [], claudeManagedAccounts: [], codexManagedAccounts: [],
    antigravityManagedAccounts: [], antigravityRememberedAccounts: [], workbuddyManagedAccounts: [], mimoManagedAccounts: [],
    claudeWebLegacyAccount: null, claudeWebLoginStatuses: {},
    effectiveRates: { USD: 1 }, rateCache: null, windowToggleShortcutStatus: {},
    ...runtime
  }, env);
}

module.exports = { rendererSettings };
