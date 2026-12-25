'use strict';

// What a recorded subscription reads: its price, its cadence, the dates it
// runs between, and what it has cost so far.
//
// This is the third of the wording modules the limits surfaces share, beside
// `limits/windowLabels.js` (what a window is called) and `limits/windowText.js`
// (what a window reads). The split is the same: formatting only, no DOM, no
// renderer state. `t`, the currency table and the locale are handed in at call
// time, because the widget and the edge dock each hold their own.
//
// It exists because the Subscriptions settings list and the plan-cell tooltip
// describe the same record, and having each build its own sentence is how the
// two came to disagree — the settings row quoting a price the tooltip did not,
// the tooltip a date the settings row rounded differently. One record, one
// wording, whichever surface is asking.
(function exposeSubscriptionText(root, factory) {
  const node = typeof module === 'object' && module.exports;
  const api = factory(
    node ? require('./limits/providers') : root?.TokenMonitorLimitProviders,
    node ? require('./subscriptionDisplay') : root?.TokenMonitorSubscriptionDisplay
  );
  if (node) module.exports = api;
  if (root) root.TokenMonitorSubscriptionText = api;
})(typeof window !== 'undefined' ? window : globalThis, function createSubscriptionTextApi(limitProviders, subscriptionApi) {
  const CATALOG = limitProviders?.LIMIT_PROVIDER_CATALOG || [];

  // Configured/paid provider name (uses `settingsLabel` when present, e.g.
  // "Z.ai / GLM", and falls back to the catalog's display `label`).
  function providerLabel(providerId, t) {
    if (subscriptionApi?.isCustomProvider?.(providerId)) {
      return typeof t === 'function' ? t('settings.subscriptions.customService') : 'Custom';
    }
    const entry = CATALOG.find((provider) => provider.id === providerId);
    return entry?.settingsLabel || entry?.label || providerId;
  }

  function serviceLabel(subscription, t) {
    if (subscriptionApi?.isCustomProvider?.(subscription?.provider)) {
      return String(subscription?.customName || '').trim()
        || (typeof t === 'function' ? t('settings.subscriptions.customService') : 'Custom');
    }
    return providerLabel(subscription?.provider, t);
  }

  function recordRowTitle(subscription, accountLabel, planName, t) {
    if (accountLabel || planName) return accountLabel || planName;
    if (subscriptionApi.isBoundSubscription(subscription)) return serviceLabel(subscription, t);
    return t(subscriptionApi.isTopUp(subscription) ? 'settings.subscriptions.kindTopUp' : 'subscriptions.plans.untitled');
  }

  function serviceColor(subscription, brandColors) {
    if (subscriptionApi?.isCustomProvider?.(subscription?.provider)) {
      if (subscription?.customColor) return subscription.customColor;
      const palette = subscriptionApi.CUSTOM_SERVICE_COLORS || ['#6366f1'];
      const seed = String(subscription?.customName || subscription?.id || 'custom');
      let hash = 0;
      for (let i = 0; i < seed.length; i += 1) hash = ((hash * 31) + seed.charCodeAt(i)) >>> 0;
      return palette[hash % palette.length];
    }
    const id = String(subscription?.provider || '').trim().toLowerCase();
    const mapped = brandColors?.[id];
    if (mapped) return mapped;
    const palette = subscriptionApi?.CUSTOM_SERVICE_COLORS || ['#6366f1'];
    let hash = 0;
    for (let i = 0; i < id.length; i += 1) hash = ((hash * 31) + id.charCodeAt(i)) >>> 0;
    return palette[hash % palette.length];
  }

  function symbolFor(currencyApi, currency) {
    const code = currencyApi.normalizeCurrency(currency);
    return currencyApi.CURRENCY_RATES[code]?.symbol || `${code} `;
  }

  function unitsText(currencyApi, currency, units) {
    return `${symbolFor(currencyApi, currency)}${units.toFixed(currencyApi.currencyFractionDigits(currency))}`;
  }

  // A total worked out in USD, shown in the display currency. A sum of several
  // plans reads as a headline figure, so it is whole units with grouped
  // thousands ("HK$1,506"); a single price keeps its currency's precision.
  function usdText(currencyApi, displayCurrency, usd, { whole = false } = {}) {
    const code = currencyApi.normalizeCurrency(displayCurrency);
    const units = currencyApi.convertUsd(Number(usd) || 0, code);
    if (!whole) return unitsText(currencyApi, code, units);
    return `${symbolFor(currencyApi, code)}${Math.round(units).toLocaleString('en-US')}`;
  }

  // Stored amounts are integer hundredths.
  function minorText(currencyApi, currency, amountMinor) {
    return unitsText(currencyApi, currency, amountMinor / 100);
  }

  // A price as people say it: grouped thousands, and no ".00" on a whole
  // amount ("HK$1,389", "$20", "$12.40"). Forms and ledgers keep minorText's
  // fixed precision; this is for reading surfaces.
  function priceMinorText(currencyApi, currency, amountMinor) {
    const digits = currencyApi.currencyFractionDigits(currency);
    const units = (Number(amountMinor) || 0) / 100;
    const fraction = Number.isInteger(units) ? 0 : digits;
    const number = units.toLocaleString('en-US', { minimumFractionDigits: fraction, maximumFractionDigits: fraction });
    return `${symbolFor(currencyApi, currency)}${number}`;
  }

  // Every N months reads as a frequency on a record's own line ("Monthly",
  // "Every 3 months"), not as the bare unit a price is quoted per.
  function frequencyText(t, subscription) {
    const count = Number(subscription?.intervalCount) || 1;
    if (count !== 1) return t('settings.subscriptions.everyN', { count, unit: cadenceText(t, { interval: subscription?.interval }) });
    return t(subscription?.interval === 'year' ? 'subscriptions.editor.yearly' : 'subscriptions.editor.monthly');
  }

  function amountText(currencyApi, subscription) {
    return unitsText(currencyApi, subscription?.currency, subscriptionApi.amountUnits(subscription));
  }

  function cadenceText(t, subscription) {
    const count = Number(subscription?.intervalCount) || 1;
    const unit = subscription?.interval === 'year'
      ? t('settings.subscriptions.unitYear')
      : t('settings.subscriptions.unitMonth');
    return count === 1 ? unit : t('settings.subscriptions.everyN', { count, unit });
  }

  function priceText(t, currencyApi, subscription) {
    return `${amountText(currencyApi, subscription)} / ${cadenceText(t, subscription)}`;
  }

  // A record's plans as an editor lists them, newest first: name, price and
  // the span each one covered. Earlier plans left open run to the next start.
  function periodSummaries(t, currencyApi, locale, drafts, today) {
    const settled = subscriptionApi.settlePeriodDrafts(drafts);
    return settled.map((period, index) => {
      const stop = subscriptionApi.periodCoverageStopDate(period);
      const live = index === settled.length - 1 && !stop;
      const start = shortDateText(locale, period.startDate);
      return {
        id: period.id,
        title: period.planName || t('subscriptions.plans.untitled'),
        price: subscriptionApi?.hasAmountMinor?.(period.amountMinor)
          ? `${priceMinorText(currencyApi, period.currency, period.amountMinor)} / ${cadenceText(t, period)}`
          : '',
        dates: live ? t('subscriptions.plans.since', { date: start }) : `${start} → ${shortDateText(locale, stop)}`,
        live,
        ended: Boolean(stop && stop <= today)
      };
    }).reverse();
  }

  // What a saved record is, read at a glance before anything is edited: rows
  // keyed so each surface can hang its own action on one (switch plan beside
  // the plan, stop renewing beside the next charge).
  function recordSummary(t, currencyApi, locale, record, today, accountLabel) {
    const rows = [];
    const custom = subscriptionApi.isCustomProvider(record.provider);
    const usesAccountName = custom || (Boolean(accountLabel) && !subscriptionApi.isBoundSubscription(record));
    const account = { key: 'account', label: t(usesAccountName ? 'settings.subscriptions.customAccountName' : 'settings.subscriptions.account'), value: accountLabel || t('subscriptions.summary.unbound'), muted: !accountLabel };
    if (subscriptionApi.isTopUp(record)) {
      const last = subscriptionApi.lastTopUp(record);
      if (last) {
        rows.push({
          key: 'lastTopUp',
          label: t('subscriptions.summary.lastTopUp'),
          value: `${shortDateText(locale, last.date)} · ${priceMinorText(currencyApi, record.currency, last.amountMinor)}`
        });
      }
      rows.push({
        key: 'entries',
        label: t('subscriptions.summary.entries'),
        value: t('subscriptions.summary.entryCount', { count: subscriptionApi.topUpEntries(record).length })
      });
      if (!custom || accountLabel) rows.push(account);
      if (record.note) rows.push({ key: 'note', label: t('settings.subscriptions.noteField'), value: record.note });
      return { rows, plans: [] };
    }
    // The plan it is on today; a switch still to come is listed with the plans.
    const plan = subscriptionApi.currentPeriod(record, today) || record;
    rows.push({
      key: 'plan',
      label: t('subscriptions.summary.plan'),
      value: [plan.planName, `${priceMinorText(currencyApi, plan.currency, plan.amountMinor)} / ${cadenceText(t, plan)}`].filter(Boolean).join(' · ')
    });
    const next = subscriptionApi.nextRenewalDate(record, today);
    const stop = subscriptionApi.coverageStopDate(record);
    if (next) {
      const days = subscriptionApi.daysBetween(today, next);
      rows.push({ key: 'next', label: t('subscriptions.summary.next'), value: `${shortDateText(locale, next)} · ${daysText(t, days)}`, urgent: days <= 3, state: 'renewing' });
    } else if (stop && stop > today) {
      rows.push({ key: 'next', label: t('settings.subscriptions.coverageEnd'), value: `${shortDateText(locale, stop)} · ${daysText(t, subscriptionApi.daysBetween(today, stop))}`, state: 'ending' });
    } else if (stop) {
      rows.push({ key: 'next', label: t('subscriptions.summary.ended'), value: shortDateText(locale, stop), muted: true, state: 'ended' });
    }
    if (!custom || accountLabel) rows.push(account);
    if (record.note) rows.push({ key: 'note', label: t('settings.subscriptions.noteField'), value: record.note });
    const periods = subscriptionApi.subscriptionPeriods(record);
    return { rows, plans: periods.length > 1 ? periodSummaries(t, currencyApi, locale, subscriptionApi.periodDrafts(record), today) : [] };
  }

  const PERIOD_ERROR_KEYS = {
    amount: 'errorAmount',
    wholeAmount: 'errorWholeAmount',
    startDate: 'errorStartDate',
    futureDate: 'errorFutureDate',
    sameStart: 'errorSameStart',
    endDate: 'errorEndDate',
    overlap: 'errorOverlap',
    renewalDate: 'errorRenewalDate'
  };

  // The message for subscriptionApi.periodDraftError()'s result.
  function periodErrorText(t, error, period) {
    return t(`settings.subscriptions.${PERIOD_ERROR_KEYS[error.code] || 'errorStartDate'}`, { currency: period?.currency || '' });
  }

  // "0 days left" reads like a bug on the day itself, which is exactly the day
  // the user is most likely to be looking.
  function daysText(t, days) {
    return days === 0
      ? t('subscription.tooltip.today')
      : t('subscription.tooltip.daysLeft', { days });
  }

  function localDate(dateString) {
    const [year, month, day] = String(dateString).split('-').map(Number);
    if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null;
    // Construct in local time from the calendar parts so the rendered day always
    // matches the stored one, whatever the timezone.
    return new Date(year, month - 1, day);
  }

  function dateText(locale, dateString) {
    if (!dateString) return '';
    return localDate(dateString)?.toLocaleDateString(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric'
    }) || '';
  }

  // For dense lines, like the two-line settings rows in a ~300px panel: month
  // and day, plus the year only when it is not this one. The month is named
  // because the editor's native date fields follow the OS region rather than the
  // UI language, and beside those a numeric date can be read either way round.
  // Everywhere with room for the full date, the tooltip above all, uses dateText().
  function shortDateText(locale, dateString, today = subscriptionApi.todayString()) {
    if (!dateString) return '';
    const sameYear = String(dateString).slice(0, 4) === String(today).slice(0, 4);
    return localDate(dateString)?.toLocaleDateString(locale, {
      ...(sameYear ? {} : { year: 'numeric' }),
      month: 'short',
      day: 'numeric'
    }) || '';
  }

  // A day the user plans around — a charge, an expiry — reads with its weekday,
  // because "Mon 14 Dec" is what a calendar shows.
  function dayText(locale, dateString) {
    if (!dateString) return '';
    return localDate(dateString)?.toLocaleDateString(locale, {
      month: 'short',
      day: 'numeric',
      weekday: 'short'
    }) || '';
  }

  // How long the user has been paying, plus what that adds up to. Months is the
  // unit people quote a subscription in, but it rounds a three-week-old plan
  // down to "0 months" — which reads as a bug beside a non-zero total, and does
  // so for most of the first month of every subscription anyone records. Below a
  // month the honest unit is days. A start date that has not arrived yet has no
  // elapsed time and nothing paid, so it says so instead of reporting zero of
  // both.
  //
  // Once coverage has lapsed the clock stops there: a plan bought for one month
  // and never renewed stays "1 month", it does not keep ageing after it ended.
  function elapsedText(t, currencyApi, subscription, today, displayCurrency) {
    const periods = subscriptionApi.subscriptionPeriods(subscription);
    const firstStart = subscriptionApi.firstStartDate(subscription) || subscription.startDate;
    const stop = subscriptionApi.coverageStopDate(subscription);
    const asOf = stop && stop < today ? stop : today;
    const daysSinceStart = subscriptionApi.daysBetween(firstStart, asOf);
    if (daysSinceStart !== null && daysSinceStart < 0) return t('subscription.tooltip.notStarted');

    const months = subscriptionApi.subscribedMonths(subscription, asOf);
    const days = periods.length > 1
      ? subscriptionApi.subscribedDays(subscription, today)
      : Math.max(0, daysSinceStart || 0);
    const elapsed = months >= 1
      ? t('subscription.tooltip.months', { months })
      : t('subscription.tooltip.daysCount', { days });

    return `${elapsed} · ${t('subscription.tooltip.paidTotal', { total: paidToDateText(currencyApi, subscription, today, displayCurrency) })}`;
  }

  // Only the message survives the IPC boundary, so the outcome of a refused
  // write is read off it: each one needs a different answer from the user.
  function writeErrorKey(message) {
    const text = String(message || '');
    if (/stale_write/.test(text)) return 'settings.subscriptions.errorStaleWrite';
    if (/icloud_adoption_unconfirmed/.test(text)) return 'settings.subscriptions.errorIcloudAdoptionUnconfirmed';
    if (/hub_rejected/.test(text)) return 'settings.subscriptions.errorHubRejected';
    if (/hub_outdated/.test(text)) return 'settings.subscriptions.errorHubOutdated';
    if (/icloud_(?:unavailable|stopped)|icloud_write_failed|root-create-failed|subscription-write-failed/.test(text)) {
      return 'settings.subscriptions.errorIcloudWrite';
    }
    if (/write_failed/.test(text)) return 'settings.subscriptions.errorWriteFailed';
    if (/hub_changed/.test(text)) return 'settings.subscriptions.errorHubChanged';
    return 'settings.subscriptions.errorHubWrite';
  }

  // What a plan history has cost so far. Plans in different currencies are
  // each converted before they are added, then shown in `displayCurrency` (or
  // the latest plan's); a single currency keeps its exact amount. `reading`
  // writes it the way reading surfaces do (priceMinorText) rather than a ledger.
  function paidToDateText(currencyApi, subscription, today, displayCurrency = '', { reading = false } = {}) {
    const format = reading ? priceMinorText : minorText;
    if (subscriptionApi.hasMixedPeriodCurrencies(subscription)) {
      const target = displayCurrency || subscription.currency || 'USD';
      const usd = subscriptionApi.paidToDateUsd(subscription, currencyApi, today);
      const converted = target === 'USD' || !currencyApi?.convertUsd ? usd : currencyApi.convertUsd(usd, target);
      return format(currencyApi, target, Math.round(converted * 100));
    }
    return format(currencyApi, subscription.currency, subscriptionApi.paidToDateMinor(subscription, today));
  }

  // A top-up is stored in minor units, like every amount the record holds.
  function topUpMinorText(currencyApi, subscription, amountMinor) {
    return minorText(currencyApi, subscription?.currency, amountMinor);
  }

  function topUpEntryDetailText(currencyApi, subscription, entry) {
    const paid = minorText(currencyApi, subscription?.currency, entry?.amountMinor || 0);
    if (entry?.creditAmountMinor !== null && entry?.creditAmountMinor !== undefined) {
      const creditCurrency = entry.creditCurrency || subscription?.currency;
      const credited = minorText(currencyApi, creditCurrency, entry.creditAmountMinor);
      return `${paid} → ${credited}`;
    }
    return paid;
  }

  return {
    amountText,
    cadenceText,
    dateText,
    dayText,
    daysText,
    elapsedText,
    paidToDateText,
    writeErrorKey,
    frequencyText,
    localDate,
    minorText,
    periodErrorText,
    periodSummaries,
    priceMinorText,
    priceText,
    providerLabel,
    recordRowTitle,
    recordSummary,
    serviceColor,
    serviceLabel,
    shortDateText,
    topUpEntryDetailText,
    topUpMinorText,
    unitsText,
    usdText
  };
});
