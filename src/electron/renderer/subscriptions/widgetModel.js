// @ts-check
'use strict';

// Derived for one render only. Account names, rates and history can all change
// while the subscriptions themselves stay identical.
(function () {
  /** @typedef {typeof import('../../../shared/subscriptionDisplay.js')} Display */
  /** @typedef {NonNullable<ReturnType<Display['normalizeSubscription']>>} Subscription */
  /** @typedef {{subscription: Subscription, status: string}} ServiceRecord */
  /** @typedef {{key: string, provider: string, monthlyUsd: number, ended: boolean, records: ServiceRecord[]}} Group */
  /** @typedef {{peers: object[], bySubId: Map<string, object>}} Peers */
  /** @typedef {{windows?: {currency?: string}[], balance?: {currency?: string}}} Account */
  /** @typedef {{totalUsd: number, count: number, byGroup: Record<string, number>}} Paid */
  /** @typedef {{monthClientCosts: Record<string, number>, monthClientModelCosts?: ModelCosts, monthly?: object[], daily?: object[]}} Usage */
  /** @typedef {Record<string, Record<string, number>>} ModelCosts */
  /** @typedef {'month' | 'year' | 'all'} Scope */

  /**
   * @param {Display} subscriptions
   * @param {typeof import('../../../shared/currency.js')} currency
   * @param {(client:string) => string|null} providerOf
   * @param {(group:Group, accounts:Account[]) => Peers} groupPeers
   */
  function createWidgetModel(subscriptions, currency, providerOf, groupPeers) {
    // Count records linked to the same account once. Each unbound record
    // represents a separate account, including manual entries.
    /** @param {Group[]} groups @param {Account[]} accounts */
    function indexAccounts(groups, accounts) {
      /** @type {Set<string>} */
      const multiIds = new Set();
      /** @type {Map<string, Peers>} */
      const peersBySubId = new Map();
      const services = groups.map(group => {
        const peers = groupPeers(group, accounts);
        const unbound = group.records.filter(({ subscription }) => !subscriptions.isBoundSubscription(subscription)).length;
        const accountCount = peers.peers.length + unbound;
        for (const { subscription } of group.records) {
          peersBySubId.set(subscription.id, peers);
          if (accountCount > 1) multiIds.add(subscription.id);
        }
        return { ...group, peers, accountCount };
      });
      return { services, multiIds, peersBySubId, accounts };
    }

    /** @param {Subscription[]} list @param {string} today @param {Scope} scope @param {Usage} usage */
    function value(list, today, scope, { monthClientCosts, monthClientModelCosts, monthly, daily }) {
      // A year's or lifetime's payments must never be compared to just one month of usage.
      if (scope !== 'month' && !(Array.isArray(monthly) && monthly.length)) return null;
      return subscriptions.subscriptionValue(list, {
        scope, today, currencyApi: currency,
        usageUsd: (/** @type {string} */ providerId, /** @type {string} */ from) =>
          subscriptions.providerUsageUsd({ providerId, from, today, monthClientCosts, monthClientModelCosts, monthly, daily, providerOf })
      });
    }

    /** @param {string} providerId @param {Usage} usage @param {string} today */
    function monthUsage(providerId, { monthClientCosts, monthClientModelCosts }, today) {
      return subscriptions.providerUsageUsd({
        providerId, from: today.slice(0, 7) + '-01', today,
        monthClientCosts, monthClientModelCosts, providerOf, monthly: undefined, daily: undefined
      });
    }

    /** @param {Subscription[]} list @param {string} today @param {Scope} scope @param {Usage} usage */
    function overview(list, today, scope, usage) {
      /** @type {Group[]} */
      const groups = subscriptions.groupSubscriptionsByService(list, currency, today);
      const since = subscriptions.firstPaidDate(list, today);
      /** @type {Paid} */
      const all = subscriptions.paidBetween(list, currency, since || today, today, today);
      // Lifetime spending also appears on service cards in monthly and yearly views.
      /** @type {Paid} */
      const paid = scope === 'year'
        ? subscriptions.paidBetween(list, currency, today.slice(0, 4) + '-01-01', today, today)
        : all;
      const monthlyUsd = groups.reduce((total, group) => total + group.monthlyUsd, 0);
      const totalUsd = scope === 'month' ? monthlyUsd : paid.totalUsd;
      const groupUsd = (/** @type {Group} */ group) => scope === 'month' ? group.monthlyUsd : paid.byGroup[group.key] || 0;
      const paying = groups.filter(group => groupUsd(group) > 0).sort((a, b) => groupUsd(b) - groupUsd(a));
      const statuses = groups.flatMap(group => group.records.map(record => record.status));
      const live = statuses.filter(status => status === 'active' || status === 'cancelling').length;
      const ledgers = statuses.filter(status => status === 'topup').length;
      return {
        today, scope, groups, since, paid, all, monthlyUsd, totalUsd, groupUsd, paying, live, ledgers,
        roi: value(list, today, scope, usage)
      };
    }

    return { indexAccounts, monthUsage, overview };
  }

  const api = { createWidgetModel };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') Object.assign(window, { TokenMonitorWidgetSubscriptionModel: api });
})();
