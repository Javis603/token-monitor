'use strict';

// The Dashboard drawer's frame for the subscription editor. The editor itself
// (subscriptionEditor.js) is the one Settings opens in its sheet; this only
// says where its data comes from and what saving and closing do here.
(function exposeDashboardSubscriptionsDrawer(root, factory) {
  const api = factory(
    root?.TokenMonitorSubscriptionEditor,
    root?.TokenMonitorSubscriptionDisplay,
    root?.TokenMonitorSubscriptionText,
    root?.TokenMonitorSubscriptionUi,
    root?.TokenMonitorLimitProviders
  );
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TokenMonitorDashboardSubscriptionsDrawer = api;
})(typeof window !== 'undefined' ? window : globalThis, function createDashboardSubscriptionsDrawerApi(
  editorApi,
  subscriptionApi,
  subscriptionText,
  subscriptionUi,
  limitProviders
) {
  // `payload` is the drawer's: `{ id }` a saved record, `{ provider,
  // customColor, recordKind, account }` a new record already on a service, `{}`
  // the service picker.
  function renderDrawer(container, payload, deps) {
    const settings = deps.getSettings();
    // What the form was filled from, held while it is open: a push landing
    // mid-edit must not make the save look like it saw that change.
    const version = (from) => ({ hub: from?.subscriptionsHub || '', updatedAt: from?.subscriptionsUpdatedAt || '' });
    let formBase = version(settings);
    const catalog = (limitProviders?.LIMIT_PROVIDER_CATALOG || []).map((provider) => provider.id);
    const start = payload.id
      ? { id: payload.id }
      : { provider: payload.provider || '', customColor: payload.customColor || '', kind: payload.recordKind || '', account: payload.account || '' };
    return editorApi.mount(container, {
      t: deps.t,
      colorPicker: deps.colorPicker,
      currencyApi: deps.currencyApi,
      locale: deps.getLocale(),
      start,
      providers: catalog,
      getList: deps.getList,
      getChoices: deps.getAccountChoices,
      defaultCurrency: settings?.currency,
      maskAccountEmails: settings?.maskLimitAccountEmails === true,
      tile: (record, size) => subscriptionUi.brandTile({
        iconClass: !subscriptionApi.isCustomProvider(record.provider) && catalog.includes(record.provider) ? `row-icon row-icon-${record.provider}` : '',
        customIcon: record.customIcon,
        customIconMonochrome: record.customIconMonochrome,
        customColor: subscriptionApi.isCustomProvider(record.provider),
        color: subscriptionText.serviceColor(record, deps.brandColors),
        label: subscriptionText.serviceLabel(record, deps.t),
        size
      }),
      serviceColor: (record) => subscriptionText.serviceColor(record, deps.brandColors),
      // The plan a live account reports. Settings also asks each provider's
      // presentation policy, which lives with the main window's limits view;
      // here an account label that is not an address stands in for it.
      suggestedPlan: (account) => {
        if (!(account?.status === 'ok' || account?.stale)) return '';
        const label = String(account.planLabel || '').trim() || String(account.accountLabel || '').trim();
        return label.includes('@') ? '' : label;
      },
      // A delete (`live`) pairs the list it read now with the version now, but
      // only on the hub the form was opened on.
      save: async (list, { live = false } = {}) => {
        if (live && version(deps.getSettings()).hub !== formBase.hub) return deps.t('settings.subscriptions.errorHubChanged');
        const result = await deps.saveList(list, live ? version(deps.getSettings()) : formBase);
        if (result === true) return true;
        // Refused, and the list has been read again. The form re-anchors on
        // it, as Settings' does, so the user can look and save again instead
        // of every retry being refused. A form opened on another hub keeps that
        // hub as its base, so it stays open saying so and never writes here.
        const now = version(deps.getSettings());
        if (now.hub !== formBase.hub) return deps.t('settings.subscriptions.errorHubChanged');
        formBase = now;
        return deps.t(result || 'settings.subscriptions.errorHubWrite');
      },
      rebase: () => {
        const now = version(deps.getSettings());
        if (now.hub === formBase.hub) formBase = now;
      },
      close: deps.closeDrawer,
      openRecord: (id) => deps.openSubscriptionDrawer({ id }),
      startAdd: (preset) => deps.openSubscriptionDrawer({ provider: preset.provider, recordKind: preset.kind, account: preset.account }),
      prefersReducedMotion: deps.prefersReducedMotion
    });
  }

  return { renderDrawer };
});
