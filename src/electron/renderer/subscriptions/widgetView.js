// @ts-check
'use strict';

// The widget's read-only Home card and Subscriptions page. Folds and number
// animation belong to this view. The host owns navigation, editor and writes.
(function () {
  /** @typedef {ReturnType<typeof import('./widgetModel.js').createWidgetModel>} Model */
  /** @typedef {ReturnType<Model['overview']>} Overview */
  /** @typedef {ReturnType<Model['indexAccounts']>} AccountIndex */
  /** @typedef {AccountIndex['services'][number]} Service */
  /** @typedef {Service['peers']} Peers */
  /** @typedef {AccountIndex['accounts'][number]} Account */
  /** @typedef {Overview['groups'][number]} Group */
  /** @typedef {Group['records'][number]} ServiceRecord */
  /** @typedef {ServiceRecord['subscription']} Subscription */
  /** @typedef {typeof import('../../../shared/subscriptionDisplay.js')} Display */
  /** @typedef {ReturnType<Display['upcomingCharges']>[number]} Charge */
  /** @typedef {{text:string, fraction:number|null, days:number|null}} Balance */
  /**
   * @typedef {object} PanelInput
   * @property {HTMLElement} panel
   * @property {HTMLElement|null} totalPanel
   * @property {HTMLElement|null} scopeTabs
   * @property {Subscription[]} list
   * @property {string} today
   * @property {Overview['scope']} scope
   * @property {Parameters<Model['overview']>[3]} usage
   */

  /**
   * @param {object} deps
   * @param {Model} deps.model
   * @param {Display} deps.subscriptionApi
   * @param {typeof import('../../../shared/subscriptionText.js')} deps.subscriptionText
   * @param {typeof import('../subscriptionUi.js')} deps.subscriptionUi
   * @param {typeof import('../../../shared/currency.js')} deps.currencyApi
   * @param {typeof import('../../tokenNumberAnimation.js')} deps.tokenNumberAnimationApi
   * @param {Record<string,string>} deps.clientColors
   * @param {(key:string, args?:object) => string} deps.t
   * @param {() => string} deps.currentLocale
   * @param {() => string} deps.currentCurrency
   * @param {() => boolean} deps.prefersReducedMotion
   * @param {() => string} deps.numberAnimation
   * @param {(meta:string) => {module:HTMLElement, body:HTMLElement}} deps.homeShell
   * @param {(action:'add'|'edit', id?:string) => void} deps.openSubscriptionSheet
   * @param {() => Account[]} deps.subscriptionDisplayAccounts
   * @param {(record:Subscription, size:string) => HTMLElement} deps.subscriptionTile
   * @param {(record:Subscription, account:Account|null, peers:Peers|null) => string} deps.subscriptionRowAccountLabel
   * @param {(record:Subscription, account:Account|null, today:string, peers:Peers) => string} deps.subscriptionRecordTitle
   * @param {(record:Subscription, today:string) => Pick<Subscription,'planName'|'currency'|'amountMinor'>} deps.subscriptionCurrentPlan
   * @param {(win:object) => boolean} deps.isCreditsWindow
   * @param {(account:Account, win:object) => number|null} deps.creditsAmount
   * @param {(value:number, currency:string) => string} deps.formatMoney
   */
  function createWidgetSubscriptions(deps) {
    const {
      model, subscriptionApi, subscriptionText, subscriptionUi, currencyApi, tokenNumberAnimationApi,
      clientColors, t, currentLocale, currentCurrency, prefersReducedMotion, numberAnimation, homeShell,
      openSubscriptionSheet, subscriptionDisplayAccounts, subscriptionTile, subscriptionRowAccountLabel,
      subscriptionRecordTitle, subscriptionCurrentPlan, isCreditsWindow, creditsAmount, formatMoney
    } = deps;
    const endedOpen = new Set();
    let showEnded = false;

    // The hero's figures follow a scope switch the way the headline follows a
    // period switch: counted or rolled, per the number-animation setting. The page
    // is rebuilt on every render, so what each figure last read is kept by name and
    // the motion starts once the new page is in place.
    /** @type {Map<string, {value: number, text: string}>} */
    const subscriptionFigures = new Map();
    /** @type {Array<() => void>} */
    let subscriptionFigurePlays = [];
    /** @param {HTMLElement} el @param {string} key @param {number} value */
    function subscriptionFigure(el, key, value, format = subscriptionTotalText) {
      const text = format(value);
      const previous = subscriptionFigures.get(key);
      subscriptionFigures.set(key, { value, text });
      el.textContent = text;
      if (!previous || previous.text === text || prefersReducedMotion()) return;
      subscriptionFigurePlays.push(() => {
        if (!el.isConnected) return;
        const settle = tokenNumberAnimationApi.normalize(numberAnimation()) === 'count'
          ? tokenNumberAnimationApi.beginCount(el, previous.value, value, format, { toText: text })
          : (() => {
              el.textContent = previous.text;
              return tokenNumberAnimationApi.beginRoll(el, previous.text, text, value > previous.value, null, null, { period: true });
            })();
        setTimeout(settle, tokenNumberAnimationApi.duration);
      });
    }
    function playSubscriptionFigures() {
      const plays = subscriptionFigurePlays;
      subscriptionFigurePlays = [];
      for (const play of plays) play();
    }

    // Subscriptions read in the display currency: headline totals as whole units,
    // a single record at its own currency's precision.
    /** @param {number} usd */
    function subscriptionTotalText(usd) {
      return subscriptionText.usdText(currencyApi, currentCurrency(), usd, { whole: true });
    }

    /** @param {string} label @param {HTMLElement|null} [action] */
    function subscriptionSectionHead(label, meta = '', action = null) {
      const head = document.createElement('div');
      head.className = 'subs-head';
      const title = document.createElement('span');
      title.className = 'subs-head-title';
      title.textContent = label;
      head.append(title);
      if (meta) {
        const metaEl = document.createElement('span');
        metaEl.className = 'subs-head-meta';
        metaEl.textContent = meta;
        head.append(metaEl);
      }
      if (action) head.append(action);
      return head;
    }

    // The detail line: the next date that matters (cadence already sits beside the
    // price on the right), or for a ledger this month's top-ups and the last one.
    /** @param {Subscription} subscription @param {string} status @param {string} today */
    function subscriptionRecordDetail(subscription, status, today) {
      const locale = currentLocale();
      const parts = [];
      if (status === 'topup') {
        parts.push(t('settings.subscriptions.topUpMonthMeta', {
          total: subscriptionText.priceMinorText(currencyApi, subscription.currency, subscriptionApi.topUpMonthMinor(subscription, today))
        }));
        const last = subscriptionApi.lastTopUp(subscription);
        if (last) parts.push(t('settings.subscriptions.topUpLastMeta', { date: subscriptionText.shortDateText(locale, last.date) }));
        return { text: parts.join(' · '), urgent: false };
      }
      if (status === 'ended') {
        const stop = subscriptionApi.coverageStopDate(subscription);
        if (stop) parts.push(t('subscriptions.record.endedOn', { date: subscriptionText.shortDateText(locale, stop) }));
        return { text: parts.join(' · '), urgent: false };
      }
      if (status === 'scheduled') {
        parts.push(t('subscriptions.record.startsOn', { date: subscriptionText.shortDateText(locale, subscriptionApi.scheduledStartDate(subscription, today)) }));
        return { text: parts.join(' · '), urgent: false };
      }
      const endDate = subscriptionApi.coverageEndDate(subscription, today);
      const days = subscriptionApi.daysUntilRenewal(subscription, today);
      if (endDate) {
        const date = subscriptionText.shortDateText(locale, endDate);
        parts.push(t(status === 'cancelling' ? 'settings.subscriptions.endsOn' : 'settings.subscriptions.renewsOn', { date }));
      }
      return { text: parts.join(' · '), urgent: days !== null && days <= 3 };
    }

    // What a record costs, in its own currency, and per what.
    /** @param {Subscription} subscription @param {string} status @param {string} today */
    function subscriptionRecordReading(subscription, status, today) {
      if (status === 'topup') {
        const total = subscriptionApi.topUpTotalMinor(subscription);
        return { value: subscriptionText.priceMinorText(currencyApi, subscription.currency, total), aux: t('subscriptions.record.topUpTotal') };
      }
      const plan = subscriptionCurrentPlan(subscription, today);
      return {
        value: subscriptionText.priceMinorText(currencyApi, plan.currency, plan.amountMinor),
        aux: `/ ${subscriptionText.cadenceText(t, plan)}`
      };
    }

    /** @param {string} date @param {number} days */
    function subscriptionDatePlusDays(date, days) {
      const [year, month, day] = date.split('-').map(Number);
      const shifted = new Date(Date.UTC(year, month - 1, day + days));
      return shifted.toISOString().slice(0, 10);
    }

    // The current cycle as a ring with the days left inside; yellow inside three
    // days. A plan yet to start counts down to its first day, and a finished one
    // shows a stop mark, so the state always sits in the ring's place.
    /** @param {Subscription} subscription @param {string} status @param {string} today @param {Balance|null} [balance] */
    function subscriptionCycleRing(subscription, status, today, balance = null) {
      const color = subscriptionText.serviceColor(subscription, clientColors);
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
        const stop = subscriptionApi.coverageStopDate(subscription);
        return subscriptionUi.cycleRing({
          ended: true,
          color,
          title: stop ? t('subscriptions.record.endedOn', { date: subscriptionText.shortDateText(currentLocale(), stop) }) : t('subscriptions.status.ended')
        });
      }
      if (status === 'scheduled') {
        const start = subscriptionApi.scheduledStartDate(subscription, today);
        return subscriptionUi.cycleRing({
          scheduled: true,
          label: String(subscriptionApi.daysBetween(today, start)),
          color,
          title: t('subscriptions.record.startsOn', { date: subscriptionText.shortDateText(currentLocale(), start) })
        });
      }
      if (status !== 'active' && status !== 'cancelling') return null;
      const progress = subscriptionApi.currentCycleProgress(subscription, today);
      const days = subscriptionApi.daysUntilRenewal(subscription, today);
      if (!progress || days === null) return null;
      return subscriptionUi.cycleRing({
        fraction: progress.elapsedDays / progress.totalDays,
        label: String(days),
        urgent: days <= 3,
        color,
        title: subscriptionText.daysText(t, days)
      });
    }

    // A top-up ledger's remaining balance against what was put in, when the limits
    // page reads a balance for the bound account.
    /** @param {Subscription} subscription @param {Account|null} account @param {string} today */
    function subscriptionBalanceReading(subscription, account, today) {
      const win = account?.windows?.find(isCreditsWindow);
      if (!account || !win) return null;
      const balance = creditsAmount(account, win);
      if (balance === null || balance === undefined) return null;
      const currency = String(win.currency || account?.balance?.currency || subscription.currency);
      const poured = subscriptionApi.topUpCreditTotalInCurrency(subscription, currency, currencyApi);
      const projection = subscriptionApi.topUpProjection(subscription, balance, today, { currencyApi, balanceCurrency: currency });
      return {
        text: formatMoney(balance, currency),
        // Points cannot be set against money put in; the balance still shows.
        fraction: poured > 0 && subscriptionApi.isMoneyCurrency(currency, currencyApi) ? Math.max(0, Math.min(1, balance / poured)) : null,
        days: projection?.daysRemaining ?? null
      };
    }

    /** @param {boolean} interactive */
    function subscriptionRowNode(interactive) {
      const row = document.createElement(interactive ? 'button' : 'div');
      if (interactive) row.setAttribute('type', 'button');
      row.className = 'subs-row';
      return row;
    }

    /** @param {string} nameText @param {string} subText @param {{tags?:HTMLElement[],urgent?:boolean}} [options] */
    function subscriptionRowText(nameText, subText, { tags = [], urgent = false } = {}) {
      const main = document.createElement('span');
      main.className = 'subs-row-main';
      const name = document.createElement('span');
      name.className = 'subs-row-name';
      const label = document.createElement('span');
      label.textContent = nameText;
      name.append(label, ...tags);
      main.append(name);
      if (subText) {
        const sub = document.createElement('span');
        sub.className = 'subs-row-sub';
        const text = document.createElement('span');
        text.textContent = subText;
        if (urgent) text.className = 'is-urgent';
        sub.append(text);
        main.append(sub);
      }
      return main;
    }

    /** @param {string} value @param {string} aux */
    function subscriptionReadingNode(value, aux, { urgent = false } = {}) {
      const reading = document.createElement('span');
      reading.className = 'subs-row-reading';
      const valueEl = document.createElement('span');
      valueEl.className = 'subs-row-value';
      valueEl.textContent = value;
      reading.append(valueEl);
      if (aux) {
        const auxEl = document.createElement('span');
        auxEl.className = `subs-row-aux${urgent ? ' is-urgent' : ''}`;
        auxEl.textContent = aux;
        reading.append(auxEl);
      }
      return reading;
    }

    /** @param {Subscription} subscription @param {string} baseSub @param {AccountIndex} index */
    function subscriptionUpcomingLabels(subscription, baseSub, { multiIds, accounts, peersBySubId }) {
      const service = subscriptionText.serviceLabel(subscription, t);
      const bound = subscriptionApi.isBoundSubscription(subscription);
      const namedUnbound = !bound && subscription.customAccountName && !subscriptionApi.isCustomProvider(subscription.provider);
      if (!namedUnbound && !multiIds?.has(subscription.id)) return { title: service, sub: baseSub };
      const account = bound ? subscriptionApi.matchProviderAccount(subscription, accounts) : null;
      const peers = peersBySubId?.get(subscription.id) || null;
      const label = subscriptionRowAccountLabel(subscription, account, peers) || String(subscription.note || '').trim();
      if (!label || label === service) return { title: service, sub: baseSub };
      return { title: label, sub: [service, baseSub].filter(Boolean).join(' · ') };
    }

    /** @param {Charge} item @param {AccountIndex} accountIndex */
    function subscriptionUpcomingRow(item, accountIndex, interactive = true) {
      const { subscription } = item;
      const row = subscriptionRowNode(interactive);
      row.dataset.key = `${subscription.id}:${item.date}`;
      const day = subscriptionText.dayText(currentLocale(), item.date);
      const { title, sub } = subscriptionUpcomingLabels(
        subscription,
        day,
        accountIndex
      );
      const main = subscriptionRowText(
        title,
        sub,
        { tags: item.planName && item.planName !== title ? [subscriptionUi.planTag(item.planName)] : [] }
      );
      const value = item.ends ? t('subscriptions.upcoming.ends') : subscriptionText.priceMinorText(currencyApi, item.currency, item.amountMinor);
      row.append(subscriptionTile(subscription, 'sm'), main, subscriptionReadingNode(value, subscriptionText.daysText(t, item.days), { urgent: item.days <= 3 }));
      if (interactive) row.addEventListener('click', () => openSubscriptionSheet('edit', subscription.id));
      return row;
    }

    // The next 30 days as a line: today at the left, a pin per charge day.
    /** @param {Charge[]} items @param {string} today */
    function subscriptionRunway(items, today, horizonDays = 30) {
      const locale = currentLocale();
      const mid = Math.round(horizonDays / 2);
      return subscriptionUi.runway({
        horizonDays,
        todayLabel: t('subscriptions.editor.today'),
        ticks: [
          { days: mid, label: subscriptionText.shortDateText(locale, subscriptionDatePlusDays(today, mid)) },
          { days: horizonDays, label: subscriptionText.shortDateText(locale, subscriptionDatePlusDays(today, horizonDays)) }
        ],
        items: items.map((item) => ({
          days: item.days,
          urgent: item.days <= 3,
          tiles: [subscriptionTile(item.subscription, 'sm')]
        })),
        ariaLabel: t('subscriptions.upcoming.title')
      });
    }

    /** @param {ServiceRecord} record @param {Account[]} accounts @param {string} today @param {Peers} peers */
    function subscriptionAccountRow(record, accounts, today, peers) {
      const { subscription, status } = record;
      const account = subscriptionApi.isBoundSubscription(subscription) ? subscriptionApi.matchProviderAccount(subscription, accounts) : null;
      const unbound = !subscriptionApi.isBoundSubscription(subscription) && !subscriptionApi.isCustomProvider(subscription.provider);
      const row = subscriptionRowNode(true);
      row.classList.add('subs-acc', `is-${status}`);
      row.dataset.key = subscription.id;
      const tags = [];
      const title = subscriptionRecordTitle(subscription, account, today, peers);
      const planName = subscriptionCurrentPlan(subscription, today).planName;
      if (planName && planName !== title) tags.push(subscriptionUi.planTag(planName));
      if (status === 'topup' && title !== t('settings.subscriptions.kindTopUp')) tags.push(subscriptionUi.planTag(t('settings.subscriptions.kindTopUp'), 'topup'));
      if (unbound) tags.push(subscriptionUi.planTag(t('subscriptions.summary.unbound')));
      const detail = subscriptionRecordDetail(subscription, status, today);
      let detailText = detail.text;
      const balance = status === 'topup' ? subscriptionBalanceReading(subscription, account, today) : null;
      if (balance) {
        detailText = [t('subscriptions.record.balance', { balance: balance.text }),
          balance.days !== null ? t('subscriptions.record.lastsDays', { days: balance.days }) : ''].filter(Boolean).join(' · ');
      }
      const main = subscriptionRowText(title, detailText, { tags, urgent: detail.urgent });
      if (subscription.note) {
        const note = document.createElement('span');
        note.className = 'subs-row-sub';
        note.textContent = subscription.note;
        main.append(note);
      }
      const reading = subscriptionRecordReading(subscription, status, today);
      const end = document.createElement('span');
      end.className = 'subs-row-end';
      end.append(subscriptionReadingNode(reading.value, reading.aux));
      const ring = subscriptionCycleRing(subscription, status, today, balance);
      if (ring) end.append(ring);
      else {
        const spacer = document.createElement('span');
        spacer.className = 'subs-ring-spacer';
        end.append(spacer);
      }
      row.append(main, end);
      row.setAttribute('aria-label', [subscriptionText.serviceLabel(subscription, t), main.textContent, reading.value].join(', '));
      row.addEventListener('click', () => openSubscriptionSheet('edit', subscription.id));
      return row;
    }

    /** @param {Service} group @param {Account[]} accounts @param {string} today @param {Record<string,number>} monthClientCosts */
    function subscriptionServiceCard(group, accounts, today, monthClientCosts, paidUsd = 0) {
      const lead = group.records[0].subscription;
      const card = document.createElement('section');
      card.className = `subs-card subs-service${group.ended ? ' is-ended' : ''}`;
      card.dataset.key = group.key;
      const head = document.createElement('div');
      head.className = 'subs-row subs-service-head';
      const facts = [];
      const { accountCount, peers } = group;
      if (accountCount > 1) facts.push(t('subscriptions.group.accounts', { count: accountCount }));
      const usage = group.ended ? null : model.monthUsage(group.provider, monthClientCosts);
      const multiple = usage === null ? null : subscriptionApi.valueMultiple(group.monthlyUsd, usage);
      if (multiple !== null) facts.push(t('subscriptions.group.value', { multiple: multiple.toFixed(1) }));
      // What this service has cost so far, beside what it costs a month; for a
      // finished service that total is the only figure left to show.
      if (paidUsd > 0 && group.monthlyUsd > 0) facts.push(t('subscriptions.group.paidTotal', { total: subscriptionTotalText(paidUsd) }));
      const main = subscriptionRowText(subscriptionText.serviceLabel(lead, t), facts.join(' · '));
      head.append(subscriptionTile(lead, 'md'), main);
      if (group.monthlyUsd > 0) {
        head.append(subscriptionReadingNode(subscriptionTotalText(group.monthlyUsd), `/ ${t('settings.subscriptions.unitMonth')}`));
      } else if (paidUsd > 0) {
        head.append(subscriptionReadingNode(subscriptionTotalText(paidUsd), t('subscriptions.group.paidLabel')));
      } else {
        head.append(document.createElement('span'));
      }
      card.append(head);
      // A live service folds its finished records under a count at its foot, as
      // the page folds finished services; a finished service shows them all.
      const ended = group.ended ? [] : group.records.filter(({ status }) => status === 'ended');
      for (const record of group.records) {
        if (!ended.includes(record)) card.append(subscriptionAccountRow(record, accounts, today, peers));
      }
      if (ended.length) {
        const { toggle, body } = subscriptionUi.foldSection({
          label: t('subscriptions.view.endedServices', { count: ended.length }),
          open: endedOpen.has(group.key),
          className: 'subs-acc-fold',
          reducedMotion: prefersReducedMotion,
          onToggle: (open) => {
            if (open) endedOpen.add(group.key);
            else endedOpen.delete(group.key);
          }
        });
        for (const record of ended) body.append(subscriptionAccountRow(record, accounts, today, peers));
        card.append(toggle, body);
      }
      return card;
    }

    // The hero answers one of three questions — what this costs a month, what has
    // gone out this year, what has gone out since the first payment — chosen in the
    // title bar's range tabs; the primary total pins above Back to Home like
    // TOTAL TOKENS while the share bar, legend and value row scroll with the page.
    /** @param {Overview} overview */
    function subscriptionHero(overview) {
      const { scope, monthlyUsd, totalUsd, paid, paying, groupUsd, roi, today, live, ledgers } = overview;
      const [year, month] = today.split('-').map(Number);
      const eyebrow = document.createElement('div');
      eyebrow.className = 'subs-eyebrow';
      const eyebrowLabel = document.createElement('span');
      eyebrowLabel.textContent = t({ month: 'subscriptions.hero.monthlySpend', year: 'subscriptions.dashboard.yearToDate', all: 'subscriptions.dashboard.lifetime' }[scope]);
      eyebrow.append(eyebrowLabel);
      if (scope === 'month') {
        const eyebrowMonth = document.createElement('span');
        eyebrowMonth.textContent = subscriptionUi.monthTitle(currentLocale(), year, month);
        eyebrow.append(eyebrowMonth);
      }

      const figure = document.createElement('div');
      figure.className = 'subs-hero-figure';
      const amount = document.createElement('div');
      amount.className = 'subs-amount';
      const amountValue = document.createElement('span');
      amountValue.className = 'subs-amount-value';
      subscriptionFigure(amountValue, 'total', totalUsd);
      amount.append(amountValue);
      if (scope === 'month') {
        const amountUnit = document.createElement('span');
        amountUnit.className = 'subs-amount-unit';
        amountUnit.textContent = `/ ${t('settings.subscriptions.unitMonth')}`;
        amount.append(amountUnit);
      }
      const sub = document.createElement('div');
      sub.className = 'subs-hero-sub';
      const since = overview.since ? overview.since.split('-').map(Number) : null;
      sub.textContent = (scope === 'month'
        ? [
            t('subscriptions.hero.annualized', { total: subscriptionTotalText(monthlyUsd * 12) }),
            t('subscriptions.hero.liveCount', { count: live }),
            ledgers ? t('subscriptions.hero.ledgerCount', { count: ledgers }) : ''
          ]
        : [
            scope === 'year'
              ? t('subscriptions.dashboard.yearToDateSub', { year })
              : since ? t('subscriptions.hero.paidSince', { date: subscriptionUi.monthTitle(currentLocale(), since[0], since[1]) }) : '',
            t('subscriptions.hero.paymentCount', { count: paid.count })
          ]).filter(Boolean).join(' · ');
      figure.append(amount, sub);

      const summary = [eyebrow, figure];
      if (paying.length) {
        summary.push(subscriptionUi.shareBar(paying.map((group) => ({
          weight: groupUsd(group),
          color: subscriptionText.serviceColor(group.records[0].subscription, clientColors),
          customColor: subscriptionApi.isCustomProvider(group.provider)
        }))));
        const legend = document.createElement('div');
        legend.className = 'subs-legend';
        for (const group of paying.slice(0, 4)) {
          const item = document.createElement('span');
          item.className = 'subs-legend-item';
          const label = document.createElement('span');
          label.textContent = subscriptionTotalText(groupUsd(group));
          item.append(subscriptionTile(group.records[0].subscription, 'xs'), label);
          item.setAttribute('aria-label', `${subscriptionText.serviceLabel(group.records[0].subscription, t)} ${label.textContent}`);
          legend.append(item);
        }
        if (paying.length > 4) {
          const more = document.createElement('span');
          more.className = 'subs-legend-item subs-legend-more';
          more.textContent = `+${paying.length - 4}`;
          legend.append(more);
        }
        summary.push(legend);
      }

      const details = document.createElement('section');
      details.className = 'subs-card subs-hero';

      if (roi) {
        const row = document.createElement('div');
        row.className = 'subs-roi';
        const label = document.createElement('span');
        label.className = 'subs-roi-label';
        const labelText = document.createElement('span');
        labelText.textContent = t('subscriptions.hero.usageValue');
        const labelValue = document.createElement('strong');
        subscriptionFigure(labelValue, 'usage', roi.usageUsd);
        label.append(labelText, labelValue);
        const value = document.createElement('span');
        value.className = `subs-roi-value${roi.multiple >= 1 ? ' is-good' : ''}`;
        const multiple = document.createElement('strong');
        subscriptionFigure(multiple, 'multiple', roi.multiple, (current) => `${current.toFixed(1)}×`);
        const caption = document.createElement('span');
        caption.textContent = t('subscriptions.hero.valueMultiple');
        value.append(multiple, caption);
        row.append(label, value);
        details.append(row);
      }
      return { summary, details: details.childNodes.length ? details : null };
    }

    // The last twelve months as each month's share of what was running, stacked by
    // service in the colours the hero uses.
    /** @param {Subscription[]} list @param {Group[]} groups @param {string} today */
    function subscriptionSpendBars(list, groups, today) {
      const colorByKey = new Map(groups.map((group) => [group.key, subscriptionText.serviceColor(group.records[0].subscription, clientColors)]));
      const history = subscriptionApi.monthlySpendHistory(list, currencyApi, 12, today);
      return subscriptionUi.spendBars({
        ariaLabel: t('subscriptions.chart.title'),
        columns: history.map((bucket, index) => {
          const month = Number(bucket.month.slice(5, 7));
          return {
            value: bucket.totalUsd,
            valueText: bucket.totalUsd > 0 ? subscriptionTotalText(bucket.totalUsd) : '',
            label: String(month),
            current: index === history.length - 1,
            segments: Object.entries(bucket.byProvider || {}).map(([key, usd]) => ({
              weight: usd,
              color: colorByKey.get(key.startsWith('custom:') ? key.toLowerCase() : key) || '',
              customColor: key.startsWith('custom:')
            }))
          };
        })
      });
    }

    /** @param {Subscription[]} list @param {string} today @param {number} count */
    function renderHome(list, today, count) {
      // Unobtrusive when empty: don't take space on Home until the user records a subscription.
      if (list.length === 0) return null;
      const monthlyUsd = subscriptionApi.monthlyTotalUsd(list, currencyApi, today);
      const meta = `${subscriptionTotalText(monthlyUsd)} / ${t('settings.subscriptions.unitMonth')}`;
      const { module, body } = homeShell(meta);
      const upcoming = subscriptionApi.upcomingCharges(list, today, 30);
      if (upcoming.length === 0) {
        const quiet = document.createElement('div');
        quiet.className = 'subs-row subs-upcoming-empty';
        const text = document.createElement('span');
        text.className = 'subs-row-sub';
        text.textContent = t('subscriptions.upcoming.empty');
        quiet.append(text);
        body.append(quiet);
        return module;
      }
      const runway = document.createElement('div');
      runway.className = 'home-subs-runway';
      runway.append(subscriptionRunway(upcoming, today));
      body.append(runway);
      // The module itself is the link to the page; rows here are not buttons.
      const accounts = subscriptionDisplayAccounts();
      const groups = subscriptionApi.groupSubscriptionsByService(list, currencyApi, today);
      const accountIndex = model.indexAccounts(groups, accounts);
      for (const item of upcoming.slice(0, count)) body.append(subscriptionUpcomingRow(item, accountIndex, false));
      return module;
    }

    /** @param {HTMLElement|null} nav @param {string} scope */
    function syncSubscriptionScopeTabs(nav, scope) {
      if (!nav) return;
      const tabs = /** @type {HTMLElement[]} */ ([...nav.querySelectorAll('.tab')]);
      const index = Math.max(0, tabs.findIndex((tab) => tab.dataset.scope === scope));
      tabs.forEach((tab, i) => {
        tab.classList.toggle('active', i === index);
        tab.setAttribute('aria-pressed', String(i === index));
      });
      nav.style.setProperty('--period-index', String(index));
    }

    /** @param {PanelInput} input */
    function renderPanel({ panel, totalPanel, scopeTabs, list, today, scope, usage }) {
      syncSubscriptionScopeTabs(scopeTabs, scope);
      const frag = document.createDocumentFragment();
      const overview = model.overview(list, today, scope, usage);
      const { groups, all } = overview;
      const { summary, details } = subscriptionHero(overview);
      totalPanel?.replaceChildren(...summary);
      totalPanel?.classList.remove('hidden');

      if (list.length === 0) {
        const empty = document.createElement('section');
        empty.className = 'subs-card subs-empty-card';
        const title = document.createElement('div');
        title.className = 'home-empty-title';
        title.textContent = t('subscriptions.empty.title');
        const body = document.createElement('div');
        body.className = 'home-empty-body';
        body.textContent = t('subscriptions.empty.body');
        const add = document.createElement('button');
        add.type = 'button';
        add.className = 'home-empty-action';
        add.dataset.icon = 'plus';
        add.textContent = t('settings.subscriptions.add');
        add.addEventListener('click', () => openSubscriptionSheet('add'));
        empty.append(title, body, add);

        const ghostWrap = document.createElement('div');
        ghostWrap.className = 'subs-empty-ghost';
        ghostWrap.setAttribute('aria-hidden', 'true');
        ghostWrap.append(subscriptionSectionHead(t('subscriptions.view.services'), ''));
        const ghostList = document.createElement('div');
        ghostList.className = 'ghost-list subs-ghost-list';
        ghostList.append(
          subscriptionUi.ghostServiceCard({ size: 'md', rows: 2 }),
          subscriptionUi.ghostServiceCard({ size: 'md', rows: 1 })
        );
        ghostWrap.append(ghostList);

        frag.append(empty, ghostWrap);
        // Focus on a record that is gone moves to the one thing left to do.
        const hadFocus = panel.contains(document.activeElement);
        panel.replaceChildren(frag);
        if (hadFocus) add.focus({ preventScroll: true });
        playSubscriptionFigures();
        return;
      }

      const accounts = subscriptionDisplayAccounts();
      const accountIndex = model.indexAccounts(groups, accounts);
      if (details) frag.append(details);

      const upcoming = subscriptionApi.upcomingCharges(list, today, 30);
      if (upcoming.length) {
        frag.append(subscriptionSectionHead(t('subscriptions.upcoming.title'), t('subscriptions.upcoming.next30', { total: subscriptionTotalText(subscriptionApi.upcomingChargesUsd(list, currencyApi, today, 30)) })));
        const card = document.createElement('section');
        card.className = 'subs-card subs-upcoming';
        card.append(subscriptionRunway(upcoming, today));
        for (const item of upcoming.slice(0, 3)) card.append(subscriptionUpcomingRow(item, accountIndex));
        frag.append(card);
      }

      const live = accountIndex.services.filter((group) => !group.ended);
      const ended = accountIndex.services.filter((group) => group.ended);
      // Adding sits on the list it adds to, small like a service group's own add,
      // rather than as a button at the foot of a long page.
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'subscription-group-add subs-head-add';
      add.textContent = '+';
      add.setAttribute('aria-label', t('settings.subscriptions.add'));
      add.addEventListener('click', () => openSubscriptionSheet('add'));
      frag.append(subscriptionSectionHead(t('subscriptions.view.services'), t('subscriptions.view.servicesMeta', { services: live.length, records: list.length }), add));
      for (const group of live) frag.append(subscriptionServiceCard(group, accounts, today, usage.monthClientCosts, all.byGroup[group.key]));
      if (ended.length) {
        const { toggle, body } = subscriptionUi.foldSection({
          label: t('subscriptions.view.endedServices', { count: ended.length }),
          lead: subscriptionUi.tileStack(ended.map((group) => subscriptionTile(group.records[0].subscription, 'xs')), 4),
          open: showEnded === true,
          className: 'subs-services-fold',
          reducedMotion: prefersReducedMotion,
          onToggle: (open) => { showEnded = open; }
        });
        for (const group of ended) body.append(subscriptionServiceCard(group, accounts, today, usage.monthClientCosts, all.byGroup[group.key]));
        frag.append(toggle, body);
      }

      frag.append(subscriptionSectionHead(t('subscriptions.chart.title'), t('subscriptions.chart.months', { count: 12 })));
      const chartCard = document.createElement('section');
      chartCard.className = 'subs-card subs-spend';
      chartCard.append(subscriptionSpendBars(list, groups, today));
      frag.append(chartCard);

      // A redraw replaces every control; keyboard focus stays on the same one,
      // found by the record it belongs to, or by its place among its kind.
      const active = panel.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement) : null;
      const activeKey = active?.closest('[data-key]')?.getAttribute('data-key') || '';
      const activeClass = active?.classList.length ? `.${[...active.classList].map((name) => CSS.escape(name)).join('.')}` : '';
      const activeIndex = activeClass && active ? [...panel.querySelectorAll(activeClass)].indexOf(active) : -1;
      const scrollTop = panel.scrollTop;
      panel.replaceChildren(frag);
      panel.scrollTop = scrollTop;
      if (activeClass) {
        const scope = activeKey ? panel.querySelector(`[data-key="${CSS.escape(activeKey)}"]`) : null;
        const same = scope ? (scope.matches(activeClass) ? scope : scope.querySelector(activeClass)) : panel.querySelectorAll(activeClass)[activeIndex];
        /** @type {HTMLElement | null | undefined} */ (same)?.focus({ preventScroll: true });
      }
      playSubscriptionFigures();
    }

    return { renderHome, renderPanel };
  }

  const api = { createWidgetSubscriptions };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') Object.assign(window, { TokenMonitorWidgetSubscriptions: api });
})();
