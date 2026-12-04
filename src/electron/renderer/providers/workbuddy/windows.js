// @ts-check
'use strict';

/** @param {any} root @param {any} factory */
(function expose(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory;
  if (root) (root.TokenMonitorProviderWindows ||= {}).workbuddy = factory;
})(/** @type {any} */ (typeof window !== 'undefined' ? window : globalThis), /** @param {Record<string, any>} deps */ function createWindows(deps) {
  const { windowForKind, creditsBalanceValue, limitWindowNode, tagUsageItem, usageItems, providerSpendNode, settings, presentationApi, subscriptionAccounts, renderProviderWindows } = deps;

  /** @param {any} provider @param {any} color @param {any} windows @returns {any} */ function renderWindows(provider, color, windows) {
    const credits = windowForKind(provider, 'billing');
    const balance = provider.balance || null;
    const value = creditsBalanceValue(provider, credits);
    if (credits && value) {
      const displayWindow = {
        ...credits,
        label: credits.label || 'Credits'
      };
      const node = limitWindowNode(
        displayWindow.label,
        displayWindow,
        color,
        0.95,
        value
      );
      tagUsageItem(node, usageItems.limitUsageItemId(credits), displayWindow.label);
      node.classList.add('limit-window-wide');
      if (!displayWindow.resetsAt && !displayWindow.resetDescription) {
        node.classList.add('limit-window-no-reset');
      }
      windows.append(node);
      const spendNode = providerSpendNode(balance);
      if (spendNode) windows.append(spendNode);
    }
  }

  // A local coercion rather than the injected optionalFiniteNumber: every host
  // that renders WorkBuddy totals must be able to sum them, including ones
  // that inject only the presentation API.
  /** @param {any} value @returns {any} */ function spendNumber(value) {
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }

  // The combined row keeps the per-account Spend figures: sum every period
  // at least one account reports and stay partial while any account's figure
  // is incomplete. Rows from a device that predates spend tracking contribute
  // nothing rather than zeros.
  /** @param {any} providers @param {any} remaining @returns {any} */ function combinedWorkbuddyBalance(providers, remaining) {
    /** @type {Record<string, any>} */ const spend = {};
    let tracked = false;
    for (const field of ['todaySpend', 'weekSpend', 'monthSpend', 'allTimeSpend']) {
      let sum = null;
      for (const provider of providers) {
        const value = spendNumber(provider?.balance?.[field]);
        if (value === null) continue;
        sum = (sum === null ? 0 : sum) + value;
      }
      if (sum !== null) {
        spend[field] = sum;
        tracked = true;
      }
    }
    if (tracked) {
      // The ledger reports no trackingSince: a month is partial when the 31-day
      // window cannot reach its first day (monthSinceTracking) or when any
      // account reports no Spend at all — that row contributes nothing to the
      // sum, so a complete-looking total would be understated.
      spend.monthSinceTracking = providers.some(/** @param {any} provider @returns {any} */ (provider) => provider?.balance?.monthSinceTracking === true
        || spendNumber(provider?.balance?.todaySpend) === null);
    }
    return { amount: remaining, currency: 'CREDITS', ...(tracked ? spend : {}) };
  }

  /** @param {any} providers @returns {any} */ function workbuddyCombinedProvider(providers) {
    if (settings()?.workbuddyQuotaTotalEnabled !== true) return null;
    const windows = presentationApi.workbuddyCreditTotals(providers);
    if (!windows || windows.length !== 1 || windows[0].currency !== 'CREDITS') return null;
    const first = providers[0];
    const remaining = windows[0].remaining;
    return {
      ...first, accountKey: '', accountName: '', accountEmail: '', accountLabel: '',
      accountGroup: true, groupAccounts: providers,
      updatedAt: providers.map(/** @param {any} provider @returns {any} */ (provider) => provider.updatedAt || '').sort()[0],
      windows,
      balance: combinedWorkbuddyBalance(providers, remaining)
    };
  }

  /** @param {any} providers @returns {any} */ function collapseWorkbuddyAccounts(providers) {
    const accounts = providers.filter(/** @param {any} provider @returns {any} */ (provider) => provider.provider === 'workbuddy');
    const combined = workbuddyCombinedProvider(accounts);
    if (!combined) return providers;
    let inserted = false;
    return providers.flatMap(/** @param {any} provider @returns {any} */ (provider) => {
      if (provider.provider !== 'workbuddy') return [provider];
      if (inserted) return [];
      inserted = true;
      return [combined];
    });
  }

  const rowPolicy = /** @param {any} provider @param {any} color @param {any} options2 @returns {any} */ (provider, color, { grouped }) => ({
    options: grouped ? { showIcon: false } : {}
  });

  /** @param {any} row @param {any} accountList @param {any} providers @param {any} color @returns {any} */ function decorateGroup(row, accountList, providers, color) {
    // Dock visibility/reporting filters may omit a failed or unlimited
    // sibling. A total is eligible only when this group covers the complete
    // known identity pool supplied beside the drawn rows.
    const known = subscriptionAccounts().filter(/** @param {any} account @returns {any} */ (account) => account?.provider === 'workbuddy'
        && !presentationApi.isWorkbuddyPlaceholder(account));
    const drawnKeys = new Set(providers.map(/** @param {any} account @returns {any} */ (account) => account.accountKey));
    const complete = known.every(/** @param {any} account @returns {any} */ (account) => account.accountKey && drawnKeys.has(account.accountKey));
    const combined = complete ? workbuddyCombinedProvider(providers) : null;
    if (combined) row.insertBefore(renderProviderWindows(combined, color), accountList);
  }

  return { renderWindows, workbuddyCombinedProvider, collapseWorkbuddyAccounts, rowPolicy, decorateGroup };
});
