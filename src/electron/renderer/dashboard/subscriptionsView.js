'use strict';

// Dashboard Subscriptions tab: the Overview hero (monthly figure, value reading,
// a ribbon by service) beside the next charges, a spend history stacked in the
// same service colours, then one card per service with its accounts as rows.
// Rows open the drawer, which holds every lifecycle action.
(function exposeDashboardSubscriptionsView(root, factory) {
  const api = factory(
    root?.TokenMonitorSubscriptionDisplay,
    root?.TokenMonitorSubscriptionText,
    root?.TokenMonitorLimitProviders,
    root?.TokenMonitorAccountIdentity,
    root?.TokenMonitorLimitBalanceDisplay,
    root?.TokenMonitorSubscriptionUi,
    root?.TokenMonitorSubscriptionEditor
  );
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TokenMonitorDashboardSubscriptions = api;
})(typeof window !== 'undefined' ? window : globalThis, function createDashboardSubscriptionsApi(
  subscriptionApi,
  subscriptionText,
  limitProviders,
  accountIdentityApi,
  balanceDisplayApi,
  subscriptionUi,
  subscriptionEditorApi
) {
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function formatMonthLabel(locale, ym) {
    const [y, m] = String(ym).split('-').map(Number);
    if (!Number.isFinite(y) || !Number.isFinite(m)) return ym;
    return new Date(y, m - 1, 1).toLocaleDateString(locale, { month: 'short' });
  }

  function createDashboardSubscriptionsController(deps) {
    const viewState = {
      chartMonths: 6,
      chartMode: 'amortized',
      calendarMonth: '',
      calendarDay: '',
      filter: 'all',
      sort: 'cost',
      endedOpen: new Set(),
      syncError: ''
    };
    // Nodes kept from one render to the next: the controls, so their indicator
    // slides to a new choice, and the chart, so its bars move between ranges
    // instead of being drawn afresh.
    const view = { chart: null, chartInput: null, chartMotion: false, controls: new Map(), calendarMonthShown: '', calendarListKey: '', calendarCardEl: null, hover: null };
    const segHandlers = new WeakMap();

    function getList() {
      return subscriptionApi.normalizeSubscriptions(deps.getSettings()?.subscriptions, { currencyApi: deps.currencyApi });
    }

    // Paused credential slots are held by main, not settings, so they are
    // fetched beside the render and repaint only when they change.
    let slotLists = {};
    let slotListsFetchedAt = 0;
    function refreshSlotLists() {
      const ipc = typeof window !== 'undefined' ? window.tokenMonitor?.limits?.accountSlots : null;
      if (typeof ipc?.list !== 'function' || Date.now() - slotListsFetchedAt < 15000) return;
      slotListsFetchedAt = Date.now();
      const forms = (deps.getSettings()?.limitAccountForms || []).filter((form) => form.accountSlots && !form.accountSlotOwner);
      Promise.all(forms.map(async ({ id }) => [id, await ipc.list(id)])).then((results) => {
        const next = Object.fromEntries(results.filter(([, result]) => result?.ok).map(([id, result]) => [id, result.accounts]));
        if (JSON.stringify(next) === JSON.stringify(slotLists)) return;
        slotLists = next;
        deps.rerender();
      }).catch(() => {});
    }

    // Every account the user configured, paused ones included, beside what
    // reports right now — the same pool the widget's account picker offers.
    function getAccounts() {
      const settings = deps.getSettings();
      const combined = accountIdentityApi.withConfiguredAccounts(deps.getStats()?.limits?.providers || [],
        accountIdentityApi.configuredAccounts(settings, slotLists));
      const deduped = accountIdentityApi.dedupeAccounts(combined);
      return accountIdentityApi?.withAccountDisplayNames
        ? accountIdentityApi.withAccountDisplayNames(deduped, settings, slotLists)
        : deduped;
    }

    // What the editor offers to bind a record to, by the rules Settings uses.
    function getAccountChoices() {
      const settings = deps.getSettings();
      return subscriptionEditorApi.accountChoices({
        observed: accountIdentityApi.dedupeAccounts(deps.getStats()?.limits?.providers || []),
        configured: accountIdentityApi.configuredAccounts(settings, slotLists),
        saved: settings?.subscriptions || [],
        maskEmail: settings?.maskLimitAccountEmails === true,
        applyDisplayNames: accountIdentityApi?.withAccountDisplayNames
          ? (list) => accountIdentityApi.withAccountDisplayNames(list, settings, slotLists)
          : null
      });
    }

    // Usage at API prices for one provider since `from`: the running month from
    // the live stats, earlier months from the history's monthly rollup.
    function providerUsageUsd(providerId, from) {
      const today = subscriptionApi.todayString();
      return subscriptionApi.providerUsageUsd({
        providerId,
        from: from || `${today.slice(0, 7)}-01`,
        today,
        monthClientCosts: deps.getStats()?.periods?.month?.clientCosts || {},
        monthly: deps.getHistory?.()?.monthly,
        daily: deps.getHistory?.()?.daily,
        providerOf: (client) => limitProviders?.limitProviderForClient?.(client)
      });
    }

    function subscriptionValue(list, today, scope) {
      // Until the history has arrived a year would read as this month alone.
      const monthly = deps.getHistory?.()?.monthly;
      if (scope !== 'month' && !(Array.isArray(monthly) && monthly.length > 0)) return null;
      return subscriptionApi.subscriptionValue(list, { scope, today, currencyApi: deps.currencyApi, usageUsd: providerUsageUsd });
    }

    function versionBase() {
      const s = deps.getSettings();
      return { hub: s?.subscriptionsHub || '', updatedAt: s?.subscriptionsUpdatedAt || '' };
    }

    // True, or the i18n key of why the write was refused.
    async function saveList(nextList, base = versionBase()) {
      try {
        const nextSettings = await window.tokenMonitor.saveSubscriptions(nextList, base);
        viewState.syncError = '';
        deps.applySettings(nextSettings);
        return true;
      } catch (error) {
        const msg = error?.message || '';
        viewState.syncError = subscriptionText.writeErrorKey(msg);
        try { deps.applySettings(await window.tokenMonitor.getSettings()); } catch (_) {}
        deps.rerender();
        return viewState.syncError;
      }
    }

    // Adopting or discarding set-aside records is a write like any other: a
    // refusal says why, as saveList() does, and the list is read again.
    /** @param {() => Promise<any>} call */
    async function orphanAction(call) {
      try {
        const nextSettings = await call();
        viewState.syncError = '';
        deps.applySettings(nextSettings);
      } catch (error) {
        viewState.syncError = subscriptionText.writeErrorKey(error?.message || '');
        try { deps.applySettings(await window.tokenMonitor.getSettings()); } catch (_) {}
        deps.rerender();
      }
    }

    function money(usd) {
      return subscriptionText.usdText(deps.currencyApi, deps.getCurrency(), usd, { whole: true });
    }

    function accountSlotKey(sub) {
      const binding = sub.binding || {};
      return binding.accountKey
        ? `key\0${binding.accountKey}`
        : ['', binding.accountEmail, binding.profileName].join('\0');
    }

    function accountIdentityFor(sub, account) {
      const identity = {
        ...(account || {}),
        provider: account?.provider || sub.provider,
        accountKey: account?.accountKey || sub.binding?.accountKey || '',
        accountName: account?.accountName || (account?.displayNameCleared ? '' : sub.binding?.profileName || ''),
        accountEmail: account?.accountEmail || sub.binding?.accountEmail || ''
      };
      if (!account && !identity.accountDisplayName && !identity.displayNameCleared && identity.accountKey && accountIdentityApi?.withAccountDisplayNames) {
        const decorated = accountIdentityApi.withAccountDisplayNames([identity], deps.getSettings(), slotLists)[0];
        return decorated?.displayNameCleared ? { ...decorated, accountName: '' } : decorated;
      }
      return identity;
    }

    function groupAccountPeers(group, accounts = []) {
      const slots = [];
      const entries = [];
      for (const { subscription } of group.records) {
        if (!subscriptionApi.isBoundSubscription(subscription)) continue;
        const matched = subscriptionApi.matchProviderAccount(subscription, accounts);
        entries.push({ subscription, matched, savedKey: String(subscription.binding?.accountKey || '').trim() });
      }
      const mergeInto = (slot, subscription, next, savedKey) => {
        const prev = slot.identity;
        const cleared = slot.matched
          ? Boolean(!prev.accountDisplayName && (prev.displayNameCleared || next.displayNameCleared))
          : Boolean(prev.displayNameCleared || next.displayNameCleared);
        slot.identity = {
          ...next,
          ...prev,
          provider: prev.provider || next.provider,
          accountKey: prev.accountKey || next.accountKey,
          // A matched live account's presentation (including an explicit clear)
          // wins over stale renames attached to an offline saved-key peer; when an
          // old key was explicitly cleared, drop stale binding profile names while
          // preserving any live provider-reported accountName.
          accountDisplayName: slot.matched
            ? (prev.accountDisplayName || '')
            : (prev.accountDisplayName || next.accountDisplayName || ''),
          displayNameCleared: cleared,
          accountName: cleared ? (slot.matchedAccountName || '') : (prev.accountName || next.accountName),
          accountEmail: prev.accountEmail || next.accountEmail
        };
        if (savedKey) slot.savedKeys.add(savedKey);
        slot.subIds.push(subscription.id);
      };
      for (const { subscription, matched, savedKey } of entries) {
        if (!matched) continue;
        const next = accountIdentityFor(subscription, matched);
        const existing = slots.find((slot) => (
          slot.matched === matched || Boolean(slot.matched && accountIdentityApi?.sameAccount?.(slot.matched, matched))
        ));
        if (existing) mergeInto(existing, subscription, next, savedKey);
        else slots.push({ matched, matchedAccountName: String(matched?.accountName || '').trim(), key: '', savedKeys: new Set(savedKey ? [savedKey] : []), identity: next, subIds: [subscription.id] });
      }
      for (const { subscription, matched, savedKey } of entries) {
        if (matched) continue;
        const next = accountIdentityFor(subscription, null);
        const key = accountSlotKey(subscription);
        const resolvedMatches = savedKey ? slots.filter((slot) => slot.matched && slot.savedKeys.has(savedKey)) : [];
        const existing = resolvedMatches.length === 1
          ? resolvedMatches[0]
          : slots.find((slot) => !slot.matched && slot.key === key);
        if (existing) mergeInto(existing, subscription, next, savedKey);
        else slots.push({ matched: null, matchedAccountName: '', key, savedKeys: new Set(savedKey ? [savedKey] : []), identity: next, subIds: [subscription.id] });
      }
      const peers = slots.map((slot) => slot.identity);
      const bySubId = new Map();
      slots.forEach((slot, index) => {
        for (const id of slot.subIds) bySubId.set(id, { identity: slot.identity, index });
      });
      return { peers, bySubId };
    }

    function accountLabel(sub, account, peerGroup = null) {
      if (!subscriptionApi.isBoundSubscription(sub)) return '';
      const entry = peerGroup?.bySubId?.get(sub.id);
      const identity = entry?.identity || accountIdentityFor(sub, account);
      const maskEmail = deps.getSettings()?.maskLimitAccountEmails === true;
      const resolvedPeers = peerGroup?.peers?.length ? peerGroup.peers : [identity];
      const index = entry?.index;
      if (accountIdentityApi?.accountTitleLabel) {
        return accountIdentityApi.accountTitleLabel(identity, resolvedPeers, { maskEmail, index }) || '';
      }
      return String(identity.accountName || (maskEmail ? '' : identity.accountEmail) || '').trim();
    }

    function topUpBalance(sub, account, today) {
      const creditsWin = (account?.windows || []).find((w) => balanceDisplayApi?.isCreditsWindow?.(w));
      const balance = creditsWin ? balanceDisplayApi.creditsAmount(account, creditsWin) : null;
      if (balance === null || balance === undefined) return null;
      const currency = String(creditsWin.currency || account?.balance?.currency || sub.currency);
      const poured = subscriptionApi.topUpCreditTotalInCurrency(sub, currency, deps.currencyApi);
      const projection = subscriptionApi.topUpProjection(sub, balance, today, { currencyApi: deps.currencyApi, balanceCurrency: currency });
      return {
        text: balanceDisplayApi.formatMoney(balance, currency),
        fraction: poured > 0 && subscriptionApi.isMoneyCurrency(currency, deps.currencyApi) ? Math.max(0, Math.min(1, balance / poured)) : null,
        days: projection?.daysRemaining ?? null,
        exhaustDate: projection && projection.dailyBurn > 0 ? projection.exhaustDate : ''
      };
    }

    // A ledger bound to an account that reports a balance can say how long
    // that balance lasts at this month's pace.
    function topUpForecast(sub, account, today, reading = null) {
      const t = deps.t;
      const balance = reading || topUpBalance(sub, account, today);
      if (!balance) return '';
      const parts = [`${t('subscription.tooltip.balance')} ${balance.text}`];
      if (balance.exhaustDate) {
        parts.push(`${t('subscription.tooltip.exhausts')} ${subscriptionText.shortDateText(deps.getLocale(), balance.exhaustDate)}`);
      }
      return parts.join(' · ');
    }

    function tile(sub, size = 'md') {
      const known = !subscriptionApi.isCustomProvider(sub.provider)
        && (limitProviders?.LIMIT_PROVIDER_CATALOG || []).some((p) => p.id === sub.provider);
      return subscriptionUi.brandTile({
        iconClass: known ? `row-icon row-icon-${sub.provider}` : '',
        color: subscriptionText.serviceColor(sub, deps.brandColors),
        label: subscriptionText.serviceLabel(sub, deps.t),
        size
      });
    }

    function price(currency, amountMinor) {
      return subscriptionText.priceMinorText(deps.currencyApi, currency, amountMinor);
    }

    function minorUsd(currency, amountMinor) {
      return subscriptionApi.amountUsd({ amountMinor, currency }, deps.currencyApi);
    }

    function textRow(nameText, subText, { tags = [], nameClass = '', urgent = false } = {}) {
      const main = el('span', 'subs-row-main');
      const name = el('span', 'subs-row-name');
      name.append(el('span', nameClass, nameText), ...tags);
      main.append(name);
      if (subText) {
        const sub = el('span', 'subs-row-sub');
        sub.append(el('span', urgent ? 'is-urgent' : '', subText));
        main.append(sub);
      }
      return main;
    }

    function reading(value, aux, urgent = false) {
      const node = el('span', 'subs-row-reading');
      node.append(el('span', 'subs-row-value', value));
      if (aux) node.append(el('span', `subs-row-aux${urgent ? ' is-urgent' : ''}`, aux));
      return node;
    }

    function kpi(label, value, sub, valueClass = '') {
      const item = el('div', 'dash-subs-kpi');
      item.append(el('span', 'dash-subs-kpi-label', label), el('span', `dash-subs-kpi-value ${valueClass}`.trim(), value));
      if (sub) item.append(el('span', 'dash-subs-kpi-sub', sub));
      return item;
    }

    // What has gone out — this calendar year and since the first payment —
    // in total and per service: every billed charge and every top-up.
    function spendTotals(list, today) {
      const since = subscriptionApi.firstPaidDate(list, today);
      return {
        since,
        year: subscriptionApi.paidBetween(list, deps.currencyApi, `${today.slice(0, 4)}-01-01`, today, today),
        all: subscriptionApi.paidBetween(list, deps.currencyApi, since || today, today, today)
      };
    }

    function renderKpis(list, groups, today, spend) {
      const t = deps.t;
      const monthlyUsd = groups.reduce((total, group) => total + group.monthlyUsd, 0);
      // The value pair sits beside this year's spend and reads over the same
      // year; the multiple names the running month's beside it.
      const monthRoi = subscriptionValue(list, today, 'month');
      const yearRoi = subscriptionValue(list, today, 'year');
      const strip = el('div', 'dash-subs-kpis');
      const lead = kpi(t('subscriptions.hero.monthlySpend'), money(monthlyUsd), t('subscriptions.hero.annualized', { total: money(monthlyUsd * 12) }), 'is-lead');
      lead.querySelector('.dash-subs-kpi-value').append(el('span', 'dash-subs-kpi-unit', ` / ${t('settings.subscriptions.unitMonth')}`));
      strip.append(lead);
      strip.append(kpi(t('subscriptions.dashboard.yearToDate'), money(spend.year.totalUsd), t('subscriptions.dashboard.yearToDateSub', { year: today.slice(0, 4) })));
      if (spend.since) {
        const [year, month] = spend.since.split('-').map(Number);
        strip.append(kpi(t('subscriptions.dashboard.lifetime'), money(spend.all.totalUsd), t('subscriptions.hero.paidSince', {
          date: subscriptionUi.monthTitle(deps.getLocale(), year, month)
        })));
      }
      const roi = yearRoi || monthRoi;
      if (roi) {
        const multipleText = (value) => `${value.toFixed(1)}×`;
        strip.append(kpi(t('subscriptions.hero.usageValue'), money(roi.usageUsd), yearRoi
          ? t('subscriptions.dashboard.usageValueSub', { year: today.slice(0, 4) })
          : t('subscriptions.dashboard.usageValueMonthSub')));
        strip.append(kpi(t('subscriptions.hero.valueMultiple'), multipleText(roi.multiple),
          yearRoi && monthRoi ? t('subscriptions.dashboard.valueMultipleSub', { multiple: multipleText(monthRoi.multiple) }) : '',
          roi.multiple >= 1 ? 'is-good' : ''));
      }
      return strip;
    }

    // Where a plan changed inside the chart's window: a record's later period
    // starting (an upgrade, a downgrade, a return after a pause).
    function planChanges(list, firstMonth) {
      const marks = new Map();
      for (const sub of list) {
        const periods = subscriptionApi.subscriptionPeriods(sub);
        periods.forEach((period, index) => {
          if (index === 0) return;
          const month = period.startDate.slice(0, 7);
          if (month < firstMonth) return;
          const label = [subscriptionText.serviceLabel(sub, deps.t), period.planName].filter(Boolean).join(' · ');
          marks.set(month, [...(marks.get(month) || []), label]);
        });
      }
      return marks;
    }

    // Amortised months stack by service in the cards' colours; cash-flow
    // months have no split and draw in ink.
    // How many months "All" reaches back: to the month of the first payment,
    // never fewer than the shortest fixed range.
    function monthsSince(since, today) {
      if (!since) return 6;
      const months = ((Number(today.slice(0, 4)) - Number(since.slice(0, 4))) * 12) + (Number(today.slice(5, 7)) - Number(since.slice(5, 7))) + 1;
      return Math.max(6, Math.min(120, months));
    }

    // A Dashboard segmented control. The page slides its indicator after every
    // render, so the node is kept and only its buttons follow the options.
    function segControl(name, label, options, value, onChange, { small = false } = {}) {
      let seg = view.controls.get(name);
      if (!seg) {
        seg = el('div', `seg${small ? ' seg--sm' : ''}`);
        seg.dataset.control = name;
        seg.setAttribute('role', 'group');
        view.controls.set(name, seg);
      }
      seg.setAttribute('aria-label', label);
      segHandlers.set(seg, onChange);
      const signature = options.map((option) => [option.value, option.label, option.count ?? ''].join('\u0000')).join('\u0001');
      if (seg.dataset.signature !== signature) {
        for (const button of seg.querySelectorAll('.seg-btn')) button.remove();
        for (const option of options) {
          const button = el('button', 'seg-btn', option.label);
          button.type = 'button';
          button.dataset.value = option.value;
          if (option.count !== undefined) button.append(el('span', 'dash-subs-seg-count', option.count));
          button.addEventListener('click', () => segHandlers.get(seg)?.(option.value));
          seg.append(button);
        }
        seg.dataset.signature = signature;
      }
      for (const button of seg.querySelectorAll('.seg-btn')) {
        const on = button.dataset.value === value;
        button.classList.toggle('active', on);
        button.setAttribute('aria-pressed', String(on));
      }
      return seg;
    }

    // Charts paint SVG fills, which cannot read a CSS variable: a service with
    // no usable brand colour draws in the page's ink, read once per draw.
    function inkColor(node) {
      const rgb = getComputedStyle(node).getPropertyValue('--overlay-rgb').trim();
      return rgb ? `rgba(${rgb}, 0.55)` : 'rgba(255, 255, 255, 0.55)';
    }

    function monthName(locale, ym) {
      const [year, month] = String(ym).split('-').map(Number);
      return subscriptionUi.monthTitle(locale, year, month);
    }

    function chartNodes() {
      if (view.chart) return view.chart;
      const wrap = el('div', 'dash-subs-chart');
      const head = el('div', 'dash-subs-chart-head');
      const title = el('span', 'dash-subs-chart-title');
      const controls = el('div', 'dash-subs-chart-controls');
      head.append(title, controls);
      const plot = el('div', 'dash-subs-plot');
      const legend = el('div', 'subs-legend dash-subs-chart-legend');
      wrap.append(head, plot, legend);
      view.chart = { wrap, title, controls, plot, legend, model: null, width: 0, height: 0, drawn: false };
      plot.addEventListener('mousemove', (event) => showChartTooltip(event));
      plot.addEventListener('mouseleave', () => { view.hover = null; deps.hideTooltip?.(); });
      if (typeof ResizeObserver === 'function') {
        new ResizeObserver(() => {
          const chart = view.chart;
          if (chart && (chart.plot.clientWidth !== chart.width || chart.plot.clientHeight !== chart.height)) drawChart();
        }).observe(plot);
      }
      return view.chart;
    }

    // The Trends chart's bars on a month axis: stacked by service when the
    // months are amortised, one ink column when they are what left the account.
    // Bars are keyed by month, so a new range or mode moves the months both
    // show and grows the ones only the new view has.
    // A service's key in the chart, matching its group's key.
    const chartKey = (rawKey) => (rawKey.startsWith('custom:') ? rawKey.toLowerCase() : rawKey);

    function drawChart({ animate = false } = {}) {
      const chart = view.chart;
      const input = view.chartInput;
      if (!chart || !input || !deps.charts) return;
      const width = chart.plot.clientWidth;
      const height = chart.plot.clientHeight;
      // A hidden tab has no size; the observer draws once it has one.
      if (!(width > 0 && height > 0)) return;
      chart.width = width;
      chart.height = height;
      const { list, groups, history } = input;
      const t = deps.t;
      const locale = deps.getLocale();
      if (list.length === 0) {
        const pad = { padTop: 12, padRight: 4, padBottom: 30, padLeft: 12 };
        const innerW = Math.max(1, width - pad.padLeft - pad.padRight);
        const innerH = Math.max(1, height - pad.padTop - pad.padBottom);
        const slot = innerW / Math.max(1, history.length);
        const barW = slot * 0.55;
        const ratios = [0.22, 0.34, 0.3, 0.44, 0.38, 0.52, 0.46, 0.58, 0.52, 0.62, 0.54, 0.44];
        const grid = [0.25, 0.5, 0.75, 1].map((f) => {
          const y = (pad.padTop + innerH * (1 - f)).toFixed(1);
          return `<line class="grid-line" x1="${pad.padLeft}" y1="${y}" x2="${(pad.padLeft + innerW).toFixed(1)}" y2="${y}"></line>`;
        }).join('');
        const baseline = `<line class="axis-base" x1="${pad.padLeft}" y1="${(pad.padTop + innerH).toFixed(1)}" x2="${(pad.padLeft + innerW).toFixed(1)}" y2="${(pad.padTop + innerH).toFixed(1)}"></line>`;
        const crossesYears = history.length > 0 && history[0].month.slice(0, 4) !== history[history.length - 1].month.slice(0, 4);
        const cols = history.map((bucket, index) => {
          const x = pad.padLeft + index * slot + (slot - barW) / 2;
          const h = Math.max(4, innerH * ratios[index % ratios.length]);
          const y = pad.padTop + innerH - h;
          const month = Number(bucket.month.slice(5, 7));
          const label = month === 1 && crossesYears ? bucket.month.slice(0, 4) : formatMonthLabel(locale, bucket.month);
          const cx = (x + barW / 2).toFixed(1);
          return `<rect class="dash-subs-ghost-bar" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="3"></rect>`
            + `<text class="axis-label" x="${cx}" y="${height - 4}" text-anchor="middle">${label}</text>`;
        }).join('');
        const html = `<svg class="dash-chart dash-subs-ghost-chart" viewBox="0 0 ${width} ${height}" width="100%" height="100%" aria-hidden="true">${grid}${baseline}${cols}</svg>`;
        chart.model = null;
        chart.changes = new Map();
        chart.drawn = false;
        if (deps.chartMotion) deps.chartMotion.patch(chart.plot, html);
        else chart.plot.innerHTML = html;
        return;
      }
      const cashflow = viewState.chartMode === 'cashflow';
      const ink = inkColor(chart.plot);
      const colorByKey = new Map();
      const labelByKey = new Map([['cashflow', t('subscriptions.chart.cashflow')]]);
      for (const group of groups) {
        const lead = group.records[0].subscription;
        colorByKey.set(group.key, subscriptionUi.usableBrandColor(subscriptionText.serviceColor(lead, deps.brandColors)) || ink);
        labelByKey.set(group.key, subscriptionText.serviceLabel(lead, t));
      }
      const series = history.map((bucket) => {
        const perModel = {};
        if (cashflow) {
          if (bucket.cashflowUsd > 0) perModel.cashflow = { cost: bucket.cashflowUsd };
        } else {
          for (const [rawKey, usd] of Object.entries(bucket.byProvider || {})) {
            const key = chartKey(rawKey);
            perModel[key] = { cost: (perModel[key]?.cost || 0) + usd };
          }
        }
        return { date: bucket.month, perModel };
      });
      const dense = history.length > 12;
      const pad = { padTop: 12, padRight: 4, padBottom: 30, padLeft: 64 };
      // `perModel` is read as given; the client field would fold names as tools.
      const model = deps.charts.dailyBarsChart(series, { width, height, gap: dense ? 0.3 : history.length > 6 ? 0.45 : 0.55, stackBy: 'model', metric: 'cost', labelKey: 'date', ...pad });
      const colorFor = (key) => colorByKey.get(key) || ink;
      const crossesYears = history.length > 0 && history[0].month.slice(0, 4) !== history[history.length - 1].month.slice(0, 4);
      // A year of months labels each; past that, quarters. January carries
      // its year whenever the range spans more than one.
      const axisLabel = (bar) => {
        const month = Number(bar.label.slice(5, 7));
        if (dense && (month - 1) % 3 !== 0) return '';
        return month === 1 && crossesYears ? bar.label.slice(0, 4) : formatMonthLabel(locale, bar.label);
      };
      const changes = planChanges(list, history[0]?.month || '');
      const marks = model.bars.filter((bar) => changes.has(bar.label))
        .map((bar) => `<circle class="dash-subs-change-dot" cx="${(bar.x + (bar.width / 2)).toFixed(1)}" cy="${(model.plot.y + model.plot.h + 7).toFixed(1)}" r="2.25"></circle>`)
        .join('');
      const html = deps.charts.barsChartSvg(model, { colorFor, yTicks: 4, formatTick: (value) => money(value), axisLabel })
        .replace(/<\/svg>$/, `${marks}</svg>`);
      chart.model = model;
      chart.colorFor = colorFor;
      chart.labelFor = (key) => labelByKey.get(key) || key;
      chart.changes = changes;

      const motion = deps.chartMotion;
      const play = Boolean(motion) && !motion.reduced() && (animate || !chart.drawn);
      const fromZero = !chart.drawn;
      chart.drawn = true;
      let previous = new Map();
      const changed = motion
        ? motion.patch(chart.plot, html, play && !fromZero ? () => { previous = motion.capture(chart.plot, '.bar-stack[data-motion-key]'); } : undefined)
        : (chart.plot.innerHTML = html, true);
      // Entering again redraws the same markup; it still grows from the baseline.
      if (play && (changed || fromZero)) motion.animate(previous, { fromZero, root: chart.plot });
    }

    function showChartTooltip(event) {
      const chart = view.chart;
      const hit = event.target?.closest?.('.bar-hover');
      const bar = hit && chart?.model ? chart.model.bars[Number(hit.dataset.i)] : null;
      if (!bar || !deps.showTooltip) {
        view.hover = null;
        deps.hideTooltip?.();
        return;
      }
      view.hover = { label: bar.label, point: { x: event.clientX, y: event.clientY } };
      deps.showTooltip(chartTooltip(bar), view.hover.point);
    }

    // After a redraw the tooltip reads the bar now under it, by month; a month
    // no longer drawn closes it. False when there is nothing to show.
    function refreshTooltip() {
      const bar = view.hover && view.chart?.model?.bars.find((entry) => entry.label === view.hover.label);
      if (!bar || !deps.showTooltip) {
        view.hover = null;
        return false;
      }
      deps.showTooltip(chartTooltip(bar), view.hover.point);
      return true;
    }

    function chartTooltip(bar) {
      const chart = view.chart;
      const content = [el('div', 'tt-head', `${monthName(deps.getLocale(), bar.label)} · ${money(bar.total)}`)];
      for (const segment of [...bar.segments].reverse()) {
        if (!(segment.value > 0)) continue;
        const row = el('div', 'tt-row');
        const dot = el('span', 'tt-dot');
        dot.style.background = chart.colorFor(segment.key);
        row.append(dot, el('span', 'tt-name', chart.labelFor(segment.key)), el('span', 'tt-val', money(segment.value)));
        content.push(row);
      }
      for (const plan of chart.changes.get(bar.label) || []) {
        content.push(el('div', 'tt-sub', deps.t('subscriptions.chart.planChange', { plan })));
      }
      return content;
    }

    function renderChart(list, groups, today, spend) {
      const t = deps.t;
      const chart = chartNodes();
      chart.title.textContent = t('subscriptions.chart.title');
      if (list.length === 0) {
        chart.controls.replaceChildren();
        const history = subscriptionApi.monthlySpendHistory(list, deps.currencyApi, 12, today);
        view.chartInput = { list, groups, history };
        chart.legend.replaceChildren();
        chart.legend.classList.add('is-empty');
        return chart.wrap;
      }
      const rerenderChart = () => { view.chartMotion = true; deps.rerender(); };
      chart.controls.replaceChildren(
        segControl('subscriptionChartMode', t('subscriptions.chart.title'), [
          { value: 'amortized', label: t('subscriptions.chart.amortized') },
          { value: 'cashflow', label: t('subscriptions.chart.cashflow') }
        ], viewState.chartMode, (value) => { viewState.chartMode = value; rerenderChart(); }),
        segControl('subscriptionChartRange', t('subscriptions.chart.title'), [
          ...[6, 12].map((count) => ({ value: String(count), label: t('subscriptions.chart.months', { count }) })),
          { value: 'all', label: t('subscriptions.chart.all') }
        ], String(viewState.chartMonths), (value) => { viewState.chartMonths = value === 'all' ? 'all' : Number(value); rerenderChart(); })
      );
      const months = viewState.chartMonths === 'all' ? monthsSince(spend.since, today) : viewState.chartMonths;
      const history = subscriptionApi.monthlySpendHistory(list, deps.currencyApi, months, today);
      view.chartInput = { list, groups, history };
      const items = [];
      if (viewState.chartMode !== 'cashflow') {
        // Every service with a bar in the range, including one that has since
        // ended or a ledger topped up back then.
        const stacked = new Set();
        for (const bucket of history) {
          for (const [rawKey, usd] of Object.entries(bucket.byProvider || {})) if (usd > 0) stacked.add(chartKey(rawKey));
        }
        for (const group of groups.filter((entry) => stacked.has(entry.key))) {
          const item = el('span', 'subs-legend-item');
          item.append(tile(group.records[0].subscription, 'xs'), el('span', '', subscriptionText.serviceLabel(group.records[0].subscription, t)));
          items.push(item);
        }
      }
      chart.legend.replaceChildren(...items);
      // Kept in the layout when empty, so the plot keeps its height and the
      // bars move rather than jump when the mode changes.
      chart.legend.classList.toggle('is-empty', items.length === 0);
      return chart.wrap;
    }

    // The plan a payment bills, named beside its service as the cards name it.
    function planTags(planName) {
      return planName ? [subscriptionUi.planTag(planName)] : [];
    }

    function multiAccountIds(groups, accounts = []) {
      const ids = new Set();
      for (const group of groups) {
        if (accountCount(group, accounts) <= 1) continue;
        for (const { subscription } of group.records) ids.add(subscription.id);
      }
      return ids;
    }

    // When a service has several accounts, upcoming and calendar rows name the
    // account on the primary line and keep the service in the subtitle so each
    // charge is distinguishable at a glance.
    function chargeRowLabels(sub, baseSub) {
      const t = deps.t;
      const service = subscriptionText.serviceLabel(sub, t);
      if (!view.multiAccountIds?.has(sub.id)) return { title: service, sub: baseSub };
      const accounts = view.accounts || [];
      const account = subscriptionApi.isBoundSubscription(sub) ? subscriptionApi.matchProviderAccount(sub, accounts) : null;
      const peers = view.peersBySubId?.get(sub.id) || null;
      const label = accountLabel(sub, account, peers) || String(sub.note || '').trim();
      if (!label || label === service) return { title: service, sub: baseSub };
      return { title: label, sub: [service, baseSub].filter(Boolean).join(' · ') };
    }

    function upcomingRow(item) {
      const t = deps.t;
      const sub = item.subscription;
      const row = el('button', 'subs-row');
      row.type = 'button';
      row.dataset.subscriptionId = sub.id;
      row.addEventListener('click', () => deps.openSubscriptionDrawer({ id: sub.id }));
      const day = subscriptionText.dayText(deps.getLocale(), item.date);
      const { title, sub: subtitle } = chargeRowLabels(sub, day);
      row.append(
        tile(sub, 'sm'),
        textRow(title, subtitle, { tags: planTags(item.planName) }),
        reading(item.ends ? t('subscriptions.upcoming.ends') : price(item.currency, item.amountMinor), subscriptionText.daysText(t, item.days), item.days <= 3)
      );
      return row;
    }

    // A month of charges at a glance, beside the next ones as a list. Picking a
    // day lists what happens on it instead.
    function renderCalendarCard(list, upcoming, today) {
      const t = deps.t;
      const card = el('section', 'dash-glass-card dash-subs-calendar-card');
      const month = viewState.calendarMonth || today.slice(0, 7);
      const [year, monthNumber] = month.split('-').map(Number);
      const last = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
      const from = `${month}-01`;
      const to = `${month}-${String(last).padStart(2, '0')}`;
      const events = subscriptionApi.chargesBetween(list, from, to, today);
      const byDay = new Map();
      for (const event of events) {
        byDay.set(event.date, [...(byDay.get(event.date) || []), { tile: tile(event.subscription, 'xs'), event }]);
      }
      // The card is redrawn on every press; render() hands focus back to the
      // control pressed.
      const step = (delta) => {
        const shifted = new Date(Date.UTC(year, monthNumber - 1 + delta, 1));
        viewState.calendarMonth = shifted.toISOString().slice(0, 7);
        viewState.calendarDay = '';
        deps.rerender();
      };
      card.append(subscriptionUi.monthCalendar({
        year,
        month: monthNumber,
        today,
        locale: deps.getLocale(),
        events: byDay,
        selected: viewState.calendarDay,
        prevLabel: t('subscriptions.dashboard.prevMonth'),
        nextLabel: t('subscriptions.dashboard.nextMonth'),
        onPrev: () => step(-1),
        onNext: () => step(1),
        onSelect: (date) => {
          viewState.calendarDay = viewState.calendarDay === date ? '' : date;
          deps.rerender();
        }
      }));
      const monthTotal = events.filter((event) => event.kind !== 'ends')
        .reduce((total, event) => total + minorUsd(event.currency, event.amountMinor), 0);
      const listHead = el('div', 'dash-subs-calendar-head');
      const body = el('div', 'dash-subs-calendar-list');
      if (viewState.calendarDay && byDay.has(viewState.calendarDay)) {
        listHead.append(
          el('span', 'subs-head-title', subscriptionText.dayText(deps.getLocale(), viewState.calendarDay)),
          el('span', 'subs-head-meta', '')
        );
        for (const { event } of byDay.get(viewState.calendarDay)) {
          const sub = event.subscription;
          const row = el('button', 'subs-row');
          row.type = 'button';
          row.dataset.subscriptionId = sub.id;
          row.addEventListener('click', () => deps.openSubscriptionDrawer({ id: sub.id }));
          const kindText = event.kind === 'topup' ? t('settings.subscriptions.kindTopUp')
            : event.kind === 'ends' ? t('subscriptions.upcoming.ends')
              : event.projected ? t('subscriptions.dashboard.projected') : t('subscriptions.dashboard.charged');
          const { title, sub: subtitle } = chargeRowLabels(sub, kindText);
          row.append(
            tile(sub, 'sm'),
            textRow(title, subtitle, { tags: planTags(event.kind === 'topup' ? sub.planName : event.planName) }),
            reading(event.kind === 'ends' ? '—' : price(event.currency, event.amountMinor), '')
          );
          body.append(row);
        }
      } else {
        listHead.append(
          el('span', 'subs-head-title', t('subscriptions.upcoming.title')),
          el('span', 'subs-head-meta', t('subscriptions.dashboard.monthTotal', { total: money(monthTotal) }))
        );
        if (upcoming.length === 0) body.append(el('p', 'dash-subs-quiet', t('subscriptions.upcoming.empty')));
        for (const item of upcoming) body.append(upcomingRow(item));
      }
      card.append(listHead, body);

      // Only what a press changed moves, and quietly: a new month's grid slides a
      // little the way it was stepped, the list under it crossfades when its
      // content changed, and the card eases to its new height instead of jumping.
      // The picked day's highlight is a state change and lands at once.
      const listKey = viewState.calendarDay && byDay.has(viewState.calendarDay) ? viewState.calendarDay : '';
      const previous = { month: view.calendarMonthShown, list: view.calendarListKey, card: view.calendarCardEl };
      const fromHeight = previous.card?.isConnected ? previous.card.getBoundingClientRect().height : 0;
      // A redraw that shows the same list keeps where it was scrolled to.
      const scrollTop = previous.list === listKey ? previous.card?.querySelector('.dash-subs-calendar-list')?.scrollTop || 0 : 0;
      if (scrollTop) queueMicrotask(() => { body.scrollTop = scrollTop; });
      view.calendarMonthShown = month;
      view.calendarListKey = listKey;
      view.calendarCardEl = card;
      if (previous.card && !deps.chartMotion?.reduced?.()) {
        if (previous.month !== month) {
          const shift = month > previous.month ? 8 : -8;
          card.querySelector('.subs-cal-grid')?.animate(
            [{ opacity: 0.4, transform: `translateX(${shift}px)` }, { opacity: 1, transform: 'none' }],
            { duration: 180, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
          );
        }
        if (previous.list !== listKey) {
          for (const node of [listHead, body]) node.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: 'ease-out' });
        }
        // Measured once the card is in place, before it paints.
        queueMicrotask(() => {
          if (!card.isConnected || !fromHeight) return;
          const toHeight = card.getBoundingClientRect().height;
          if (Math.abs(toHeight - fromHeight) < 1) return;
          card.style.overflow = 'hidden';
          card.animate([{ height: `${fromHeight}px` }, { height: `${toHeight}px` }], { duration: 250, easing: 'cubic-bezier(0.4, 0, 0.2, 1)' })
            .finished.catch(() => {}).finally(() => { card.style.overflow = ''; });
        });
      }
      return card;
    }

    function accountCount(group, accounts = []) {
      const { peers } = groupAccountPeers(group, accounts);
      const unbound = group.records.filter(({ subscription }) => !subscriptionApi.isBoundSubscription(subscription)).length;
      return peers.length + unbound;
    }

    function recordRow(record, accounts, today, peers = null) {
      const t = deps.t;
      const { subscription: sub, status } = record;
      const locale = deps.getLocale();
      const account = subscriptionApi.isBoundSubscription(sub) ? subscriptionApi.matchProviderAccount(sub, accounts) : null;
      const label = accountLabel(sub, account, peers);
      const unbound = !subscriptionApi.isBoundSubscription(sub) && !subscriptionApi.isCustomProvider(sub.provider);
      // The plan it is on today, not a switch still to come.
      const plan = subscriptionApi.currentPeriod(sub, today) || sub;
      const name = unbound ? t('subscriptions.binding.unbound') : (label || plan.planName || subscriptionText.serviceLabel(sub, t));
      const tags = [];
      if (plan.planName && name !== plan.planName) tags.push(subscriptionUi.planTag(plan.planName));
      if (status === 'topup') tags.push(subscriptionUi.planTag(t('settings.subscriptions.kindTopUp'), 'topup'));
      if (unbound) tags.push(subscriptionUi.planTag(t('subscriptions.settings.bind'), 'warn'));
      const parts = [];
      let urgent = false;
      const balance = status === 'topup' ? topUpBalance(sub, account, today) : null;
      if (status === 'topup') {
        parts.push(t('settings.subscriptions.topUpMonthMeta', { total: price(sub.currency, subscriptionApi.topUpMonthMinor(sub, today)) }));
        const forecast = topUpForecast(sub, account, today, balance);
        if (forecast) parts.push(forecast);
      } else {
        if (status === 'ended') {
          const stop = subscriptionApi.coverageStopDate(sub);
          if (stop) parts.push(t('subscriptions.record.endedOn', { date: subscriptionText.shortDateText(locale, stop) }));
        } else if (status === 'scheduled') {
          parts.push(t('subscriptions.record.startsOn', { date: subscriptionText.shortDateText(locale, subscriptionApi.scheduledStartDate(sub, today)) }));
        } else {
          const endDate = subscriptionApi.coverageEndDate(sub, today);
          const days = subscriptionApi.daysUntilRenewal(sub, today);
          urgent = days !== null && days <= 3;
          if (endDate) parts.push(t(status === 'cancelling' ? 'settings.subscriptions.endsOn' : 'settings.subscriptions.renewsOn', { date: subscriptionText.shortDateText(locale, endDate) }));
        }
      }
      if (sub.note) parts.push(sub.note);
      const row = el('button', `subs-row subs-acc is-${status}`);
      row.type = 'button';
      row.dataset.subscriptionId = sub.id;
      row.addEventListener('click', () => deps.openSubscriptionDrawer({ id: sub.id }));
      const main = textRow(name, parts.join(' · '), { tags, nameClass: unbound ? 'is-unbound' : '', urgent });
      if (subscriptionApi.isBoundSubscription(sub) && subscriptionApi.needsRebinding(sub, accounts)) {
        main.append(el('span', 'subs-row-sub dash-subs-warn', t('settings.subscriptions.needsRebind')));
      }
      const end = el('span', 'subs-row-end');
      end.append(status === 'topup'
        ? reading(price(sub.currency, subscriptionApi.topUpTotalMinor(sub)), t('subscriptions.record.topUpTotal'))
        : reading(price(plan.currency, plan.amountMinor), `/ ${subscriptionText.cadenceText(t, plan)}`));
      end.append(recordRing(sub, status, today, balance) || el('span', 'subs-ring-spacer'));
      row.append(main, end);
      return row;
    }

    // The record's state where its cycle ring sits: days left in the cycle,
    // remaining share of a top-up ledger, days until a plan starts, or a stop
    // mark once it has ended.
    function recordRing(sub, status, today, balance = null) {
      const t = deps.t;
      const locale = deps.getLocale();
      const color = subscriptionText.serviceColor(sub, deps.brandColors);
      if (status === 'topup') {
        if (balance?.fraction !== null && balance?.fraction !== undefined) {
          return subscriptionUi.cycleRing({
            fraction: balance.fraction,
            label: `${Math.round(balance.fraction * 100)}%`,
            urgent: balance.fraction < 0.2,
            color,
            title: t('subscriptions.record.balance', { balance: balance.text })
          });
        }
        return subscriptionUi.cycleRing({
          fraction: 0,
          label: '—',
          quiet: true,
          color,
          title: balance?.text ? t('subscriptions.record.balance', { balance: balance.text }) : t('settings.subscriptions.kindTopUp')
        });
      }
      if (status === 'ended') {
        const stop = subscriptionApi.coverageStopDate(sub);
        return subscriptionUi.cycleRing({
          ended: true,
          color,
          title: stop ? t('subscriptions.record.endedOn', { date: subscriptionText.shortDateText(locale, stop) }) : t('subscriptions.status.ended')
        });
      }
      if (status === 'scheduled') {
        const start = subscriptionApi.scheduledStartDate(sub, today);
        return subscriptionUi.cycleRing({
          scheduled: true,
          label: String(subscriptionApi.daysBetween(today, start)),
          color,
          title: t('subscriptions.record.startsOn', { date: subscriptionText.shortDateText(locale, start) })
        });
      }
      if (status !== 'active' && status !== 'cancelling') return null;
      const progress = subscriptionApi.currentCycleProgress(sub, today);
      const days = subscriptionApi.daysUntilRenewal(sub, today);
      if (!progress || days === null) return null;
      return subscriptionUi.cycleRing({
        fraction: progress.elapsedDays / progress.totalDays,
        label: String(days),
        urgent: days <= 3,
        color,
        title: subscriptionText.daysText(t, days)
      });
    }

    // One card per service: what it costs against what its usage is worth,
    // then each account hanging off it.
    function renderServiceCard(group, accounts, today, paidUsd = 0) {
      const t = deps.t;
      const lead = group.records[0].subscription;
      const card = el('section', `subs-card subs-service dash-subs-service${group.ended ? ' is-ended' : ''}`);
      const head = el('div', 'subs-row subs-service-head');
      const facts = [];
      const count = accountCount(group, accounts);
      if (count > 1) facts.push(t('subscriptions.group.accounts', { count }));
      if (group.records.length > count) facts.push(t('subscriptions.dashboard.records', { count: group.records.length }));
      if (paidUsd > 0) facts.push(t('subscriptions.group.paidTotal', { total: money(paidUsd) }));
      head.append(tile(lead, 'lg'), textRow(subscriptionText.serviceLabel(lead, t), facts.join(' · ')));
      head.append(group.monthlyUsd > 0
        ? reading(money(group.monthlyUsd), `/ ${t('settings.subscriptions.unitMonth')}`)
        : el('span'));
      card.append(head);

      const usage = group.ended ? null : providerUsageUsd(group.provider);
      if (usage !== null && group.monthlyUsd > 0) {
        const multiple = subscriptionApi.valueMultiple(group.monthlyUsd, usage);
        const value = el('div', 'dash-subs-value');
        const bar = el('div', 'dash-subs-value-bar');
        const fill = el('span', 'dash-subs-value-fill');
        const brand = subscriptionUi.usableBrandColor(subscriptionText.serviceColor(lead, deps.brandColors));
        if (brand) fill.style.setProperty('--sub-brand', brand);
        fill.style.width = `${Math.max(3, Math.min(100, (group.monthlyUsd / Math.max(usage, group.monthlyUsd)) * 100)).toFixed(1)}%`;
        bar.append(fill);
        const caption = el('div', 'dash-subs-value-caption');
        caption.append(
          el('span', '', t('subscriptions.dashboard.paidVsUsage', { paid: money(group.monthlyUsd), usage: money(usage) })),
          el('strong', multiple >= 1 ? 'is-good' : '', `${multiple.toFixed(1)}×`)
        );
        value.append(bar, caption);
        card.append(value);
      }
      // Finished records of a live service fold under a count, as on the
      // widget page; the Ended filter opens them.
      const peers = groupAccountPeers(group, accounts);
      const ended = group.ended ? [] : group.records.filter(({ status }) => status === 'ended');
      for (const record of group.records) {
        if (!ended.includes(record)) card.append(recordRow(record, accounts, today, peers));
      }
      if (ended.length) {
        const { toggle, body } = subscriptionUi.foldSection({
          label: t('subscriptions.view.endedServices', { count: ended.length }),
          open: viewState.filter === 'ended' || viewState.endedOpen.has(group.key),
          className: 'subs-acc-fold',
          reducedMotion: deps.chartMotion?.reduced,
          onToggle: (open) => {
            if (open) viewState.endedOpen.add(group.key);
            else viewState.endedOpen.delete(group.key);
          }
        });
        for (const record of ended) body.append(recordRow(record, accounts, today, peers));
        card.append(toggle, body);
      }
      return card;
    }

    const FILTERS = ['all', 'active', 'topup', 'unbound', 'ended'];

    function groupMatches(group, filter) {
      if (filter === 'all') return !group.ended;
      if (filter === 'ended') return group.ended || group.records.some(({ status }) => status === 'ended');
      if (filter === 'topup') return group.records.some(({ status }) => status === 'topup');
      if (filter === 'unbound') {
        return group.records.some(({ subscription }) => !subscriptionApi.isBoundSubscription(subscription) && !subscriptionApi.isCustomProvider(subscription.provider));
      }
      return group.records.some(({ status }) => status === 'active' || status === 'cancelling');
    }

    // The service's next payment; one with nothing left to pay sorts last.
    function nextDateOf(group, today) {
      const dates = group.records.map(({ subscription }) => subscriptionApi.nextChargeDate(subscription, today)).filter(Boolean);
      return dates.sort()[0] || '9999-12-31';
    }

    function sortGroups(groups, sort, today) {
      const sorted = [...groups];
      if (sort === 'name') sorted.sort((a, b) => subscriptionText.serviceLabel(a.records[0].subscription, deps.t).localeCompare(subscriptionText.serviceLabel(b.records[0].subscription, deps.t), deps.getLocale()));
      else if (sort === 'next') sorted.sort((a, b) => nextDateOf(a, today).localeCompare(nextDateOf(b, today)));
      return sorted;
    }

    // Cards flow into CSS columns, so a tall service leaves no hole beside it.
    function masonry(cards) {
      const grid = el('div', 'dash-subs-grid');
      grid.append(...cards);
      return grid;
    }

    // Puts `nodes` in `parent` in order, leaving any already in place where it
    // is: a node taken out and put back loses its running transitions.
    function placeChildren(parent, nodes) {
      for (const child of [...parent.children]) {
        if (!nodes.includes(child)) child.remove();
      }
      nodes.forEach((node, index) => {
        if (parent.children[index] !== node) parent.insertBefore(node, parent.children[index] || null);
      });
    }

    // The control that has the keyboard, by what it stands for and where it sits
    // among controls for the same thing, so a redraw can find it again.
    /** @param {Element} container */
    function focusedControl(container) {
      const active = /** @type {HTMLElement | null} */ (container.ownerDocument?.activeElement || null);
      if (!active || active === container || !container.contains(active)) return null;
      const selector = active.dataset.subscriptionId
        ? `.${active.classList[0]}[data-subscription-id="${CSS.escape(active.dataset.subscriptionId)}"]`
        : active.dataset.date
          ? `.subs-cal-cell[data-date="${CSS.escape(active.dataset.date)}"]`
          : ['subs-cal-step', 'subs-fold', 'dash-subs-add', 'home-empty-action']
            .filter((name) => active.classList.contains(name)).map((name) => `.${name}`)[0] || '';
      if (!selector) return null;
      return { selector, index: Math.max(0, [...container.querySelectorAll(selector)].indexOf(active)) };
    }

    /** @param {Element} container @param {{ selector: string, index: number } | null} focus */
    function restoreFocus(container, focus) {
      if (!focus || container.contains(container.ownerDocument.activeElement)) return;
      const matches = container.querySelectorAll(focus.selector);
      /** @type {HTMLElement | undefined} */ (matches[focus.index] || matches[0])?.focus({ preventScroll: true });
    }

    // `entry`: the tab was just switched to. The chart then grows in from the
    // baseline again, as the Trends chart does when its tab is opened.
    function render(container, { entry = false } = {}) {
      if (!container) return;
      // Most controls are rebuilt, and pushes redraw the pane every few seconds
      // while tokens are being used; the keyboard stays where it was.
      const focus = focusedControl(container);
      if (entry && view.chart) {
        view.chart.drawn = false;
        view.chartMotion = true;
      }
      const t = deps.t;
      const today = subscriptionApi.todayString();
      const list = getList();
      refreshSlotLists();
      const accounts = getAccounts();
      const nodes = [];

      if (viewState.syncError) {
        nodes.push(el('div', 'dash-glass-card dash-subs-banner is-error', t(viewState.syncError)));
      }
      const orphans = deps.getSettings()?.subscriptionsOrphaned || [];
      if (orphans.length > 0) {
        const notice = el('div', 'dash-glass-card dash-subs-banner');
        notice.append(el('span', '', t('settings.subscriptions.orphanNotice', { count: orphans.length })));
        const btns = el('div', 'dash-subs-banner-actions');
        const adopt = el('button', 'dash-subs-add', t('settings.subscriptions.orphanAdopt'));
        adopt.dataset.icon = 'plus';
        adopt.type = 'button';
        adopt.addEventListener('click', () => orphanAction(() => window.tokenMonitor.adoptOrphanedSubscriptions()));
        const discard = el('button', 'dash-subs-add is-quiet', t('settings.subscriptions.orphanDiscard'));
        discard.dataset.icon = 'trash';
        discard.type = 'button';
        discard.addEventListener('click', () => orphanAction(() => window.tokenMonitor.discardOrphanedSubscriptions()));
        btns.append(adopt, discard);
        notice.append(btns);
        nodes.push(notice);
      }

      const groups = subscriptionApi.groupSubscriptionsByService(list, deps.currencyApi, today);
      const upcoming = subscriptionApi.upcomingCharges(list, today, 30);
      const spend = spendTotals(list, today);
      view.accounts = accounts;
      view.multiAccountIds = multiAccountIds(groups, accounts);
      view.peersBySubId = new Map();
      for (const group of groups) {
        const peers = groupAccountPeers(group, accounts);
        for (const { subscription } of group.records) view.peersBySubId.set(subscription.id, peers);
      }

      // The top row, the chart in it and the catalogue's head stay; what they
      // hold is refreshed. Keeping the real overview and calendar in the empty
      // state avoids collapsing the Dashboard into a single blank box.
      if (!view.top) {
        view.top = el('div', 'dash-subs-top');
        view.overview = el('section', 'dash-glass-card dash-subs-overview');
        view.overviewHead = el('div', 'dash-subs-overview-head');
        view.catalog = el('section', 'dash-subs-catalog');
        view.catalogHead = el('div', 'dash-subs-catalog-head');
        view.catalogTitle = el('div', 'dash-subs-catalog-title');
        view.catalogTools = el('div', 'dash-subs-catalog-tools');
        view.catalogHead.append(view.catalogTitle, view.catalogTools);
      }
      const add = el('button', 'dash-subs-add', t('settings.subscriptions.add'));
      add.dataset.icon = 'plus';
      add.type = 'button';
      add.addEventListener('click', () => deps.openSubscriptionDrawer({}));
      view.overviewHead.replaceChildren(renderKpis(list, groups, today, spend), add);
      placeChildren(view.overview, [view.overviewHead, renderChart(list, groups, today, spend)]);
      placeChildren(view.top, [view.overview, renderCalendarCard(list, upcoming, today)]);

      const live = groups.filter((group) => !group.ended);
      view.catalogTitle.replaceChildren(
        el('h2', 'dash-section-title', t('subscriptions.view.services')),
        el('span', 'dash-surface-sub', t('subscriptions.view.servicesMeta', { services: live.length, records: list.length }))
      );

      if (list.length === 0) {
        placeChildren(view.catalogTools, []);
        const grid = el('div', 'dash-subs-empty-grid');
        const callout = el('section', 'dash-glass-card dash-subs-empty-callout');
        callout.append(
          el('div', 'home-empty-title', t('subscriptions.empty.title')),
          el('div', 'home-empty-body', t('subscriptions.empty.body'))
        );
        const cta = el('button', 'home-empty-action', t('settings.subscriptions.add'));
        cta.dataset.icon = 'plus';
        cta.type = 'button';
        cta.addEventListener('click', () => deps.openSubscriptionDrawer({}));
        callout.append(cta);
        const leftGhost = subscriptionUi.ghostServiceCard({ size: 'lg', rows: 2, className: 'dash-subs-service dash-subs-ghost-card' });
        const rightGhost = subscriptionUi.ghostServiceCard({ size: 'lg', rows: 2, className: 'dash-subs-service dash-subs-ghost-card' });
        grid.append(leftGhost, callout, rightGhost);
        placeChildren(view.catalog, [view.catalogHead, grid]);
      } else {
        const counts = Object.fromEntries(FILTERS.map((filter) => [filter, groups.filter((group) => groupMatches(group, filter)).length]));
        // A filter whose last match went away loses its control, so it stops
        // applying too rather than hiding everything with nothing selected.
        if (viewState.filter !== 'all' && !(counts[viewState.filter] > 0)) viewState.filter = 'all';
        placeChildren(view.catalogTools, [
          segControl('subscriptionFilter', t('subscriptions.dashboard.filter'), FILTERS.filter((filter) => filter === 'all' || counts[filter] > 0).map((filter) => (
            filter === 'all'
              ? { value: filter, label: t('subscriptions.dashboard.filterAll') }
              : { value: filter, label: t(`subscriptions.dashboard.filter.${filter}`), count: counts[filter] }
          )), viewState.filter, (value) => { viewState.filter = value; deps.rerender(); }, { small: true }),
          segControl('subscriptionSort', t('subscriptions.dashboard.sort'), [
            { value: 'cost', label: t('subscriptions.dashboard.sortCost') },
            { value: 'next', label: t('subscriptions.dashboard.sortNext') },
            { value: 'name', label: t('subscriptions.dashboard.sortName') }
          ], viewState.sort, (value) => { viewState.sort = value; deps.rerender(); }, { small: true })
        ]);
        const shown = sortGroups(groups.filter((group) => groupMatches(group, viewState.filter)), viewState.sort, today);
        placeChildren(view.catalog, [view.catalogHead, masonry(shown.map((group) => renderServiceCard(group, accounts, today, spend.all.byGroup[group.key])))]);
      }

      placeChildren(container, [...nodes, view.top, view.catalog]);
      restoreFocus(container, focus);
      drawChart({ animate: view.chartMotion });
      view.chartMotion = false;
    }

    return { render, saveList, getAccounts, getAccountChoices, getList, refreshTooltip };
  }

  return { createDashboardSubscriptionsController };
});
