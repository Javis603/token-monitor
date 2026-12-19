// @ts-check
'use strict';

// The one subscription editor: Settings opens it in a bottom sheet, the
// Dashboard in its drawer. Each host owns only its frame (opening, closing,
// where saving goes); what the editor shows and checks lives here, so a fix or
// a new field reaches both at once.
//
// It covers picking a service, binding an account, a record's plans over time
// (switch plan, add an earlier plan, edit any of them), the top-up ledger with
// an optional credited amount, the note, the summary a saved record opens on,
// and deleting. The account rules and the save are plain functions beside it
// so they can be checked without a page.
(function exposeSubscriptionEditor(root, factory) {
  const node = typeof module === 'object' && module.exports;
  const api = factory(
    node ? require('../../shared/subscriptionDisplay') : root?.TokenMonitorSubscriptionDisplay,
    node ? require('../../shared/subscriptionText') : root?.TokenMonitorSubscriptionText,
    node ? require('./accountIdentity') : root?.TokenMonitorAccountIdentity,
    node ? require('./subscriptionUi') : root?.TokenMonitorSubscriptionUi,
    node ? require('./subscriptionAppearance') : root?.TokenMonitorSubscriptionAppearance
  );
  if (node) module.exports = api;
  if (root) root.TokenMonitorSubscriptionEditor = api;
})(/** @type {any} */ (typeof window !== 'undefined' ? window : globalThis), function createSubscriptionEditor(
  /** @type {any} */ subscriptionApi,
  /** @type {any} */ subscriptionText,
  /** @type {any} */ accountIdentityApi,
  /** @type {any} */ subscriptionUi,
  /** @type {typeof import('./subscriptionAppearance')} */ subscriptionAppearance
) {
  // A known key stays stable through renamed profiles, changed email metadata and
  // failed quota reads. Address-only accounts retain the older disambiguation.
  /** @param {any} account */
  function accountValue(account) {
    const id = String(account?.provider || '').trim().toLowerCase();
    const key = String(account?.accountKey || '').trim();
    if (key) return [id, key].join('\0');
    return [
      id,
      key,
      String(account?.accountEmail || account?.email || '').trim(),
      String(account?.accountName || '').trim()
    ].join('\0');
  }

  // Every account a record can be bound to, as { provider, value, label }.
  //
  // `observed` is every account the limits pages render, deduped, this
  // device's own first: a shared list names accounts that may be signed in on
  // another machine, and preferring only this device's list would leave one
  // local account as the sole candidate, which matchProviderAccount()'s
  // sole-account fallback would then bind a remote record to. `configured`
  // keeps accounts selectable before a first reading and while paused: a paused
  // account still names a plan the user may be paying for. Balance accounts are
  // included; the record kind says which shape is being recorded.
  /**
   * @param {{ observed?: any[], configured?: any[], saved?: any[], maskEmail?: boolean, isPlaceholder?: (account: any) => boolean, applyDisplayNames?: ((accounts: any[]) => any[]) | null }} [input]
   */
  function accountChoices({ observed = [], configured = [], saved = [], maskEmail = false, isPlaceholder = () => false, applyDisplayNames = null } = {}) {
    const live = observed.filter((account) => !isPlaceholder(account)).map((account) => ({ ...account }));
    const knownBase = accountIdentityApi.withConfiguredAccounts(live, configured);
    const known = typeof applyDisplayNames === 'function' ? applyDisplayNames(knownBase) : knownBase;
    const knownLive = known.slice(0, live.length);
    const savedOnly = new Set();
    // A stored binding also names an account while a device or credential is gone.
    for (const subscription of saved) {
      if (!subscription?.provider || !subscription.binding) continue;
      if (!subscriptionApi.isBoundSubscription(subscription)) continue;
      const binding = subscription.binding;
      const account = { provider: subscription.provider, status: 'notConfigured', windows: [],
        accountKey: binding.accountKey || '', accountEmail: binding.accountEmail || '', accountName: binding.profileName || '' };
      // Token/cookie-based providers heal rotated keys against the observed pool
      // before a saved-only row can claim the obsolete exact key. Antigravity
      // can also match a saved email to the remembered local account.
      const isAntigravity = subscription.provider === 'antigravity';
      if (hasUnspecifiedAccount(subscription)) continue;
      const healed = subscription.provider === 'workbuddy' ? null
        : subscriptionApi.matchProviderAccount(subscription, isAntigravity ? known : knownLive);
      const existing = healed || known.find((/** @type {any} */ provider) => {
        if (provider.provider !== account.provider) return false;
        if (account.accountKey) return accountIdentityApi.accountKeyFamily(provider).has(account.accountKey);
        if (account.accountEmail) return String(provider.accountEmail || provider.email || '').toLowerCase() === account.accountEmail.toLowerCase();
        if (account.accountName) return provider.accountName === account.accountName;
        return !provider.accountKey && !provider.accountEmail && !provider.email && !provider.accountName;
      });
      if (existing) {
        if (!existing.accountName && !existing.displayNameCleared && account.accountName) {
          const rotatedClear = Boolean(
            account.accountKey && account.accountKey !== existing.accountKey
            && !existing.accountDisplayName && typeof applyDisplayNames === 'function'
            && applyDisplayNames([...known, account]).at(-1)?.displayNameCleared
          );
          if (!rotatedClear) existing.accountName = account.accountName;
        }
        if (!existing.accountEmail) existing.accountEmail = account.accountEmail;
      } else {
        // Defer saved-only decoration until the full `visible` pool is built so
        // binding order never changes slot ownership; keep `accountName` intact
        // on the choice for binding persistence and mask cleared names for display.
        savedOnly.add(account);
        known.push(account);
      }
    }
    const visible = known.filter((/** @type {any} */ provider) => {
      if (!provider?.provider) return false;
      if (provider.accountKey || provider.accountEmail || provider.email || provider.accountName) return true;
      if (provider.provider === 'antigravity') return false;
      if (provider.status === 'ok') return true;
      return saved.some((subscription) => subscription.provider === provider.provider && subscription.binding
        && !subscription.binding.accountKey && !subscription.binding.accountEmail && !subscription.binding.profileName);
    });
    const savedOnlyFlags = visible.map((/** @type {any} */ provider) => savedOnly.has(provider));
    const decorated = typeof applyDisplayNames === 'function' ? applyDisplayNames(visible) : visible;
    const displayPeers = decorated.map((/** @type {any} */ provider, /** @type {number} */ index) => (
      savedOnlyFlags[index] && provider?.displayNameCleared
        ? { ...provider, accountName: '' }
        : provider
    ));
    const choices = decorated.map((/** @type {any} */ provider, /** @type {number} */ index) => {
      // A label only needs to tell apart accounts of the same service: one email
      // on Codex and Grok is two different records, not a collision to hash.
      const displayProvider = displayPeers[index];
      const peers = displayPeers.filter((/** @type {any} */ peer) => peer.provider === provider.provider);
      const titled = accountIdentityApi.accountTitleLabel(displayProvider, peers, { maskEmail, index: peers.indexOf(displayProvider) });
      // MiniMax lane labels distinguish Code from API when no email or name does.
      const lane = provider.provider === 'minimax' ? String(provider.accountLabel || '').trim() : '';
      return { provider, value: accountValue(provider), label: titled || lane || subscriptionText.providerLabel(provider.provider),
        observed: knownLive.includes(visible[index]) };
    });
    // Accounts in use lead; paused ones follow, still bindable.
    choices.sort((/** @type {any} */ a, /** @type {any} */ b) => Number(a.provider.paused === true) - Number(b.provider.paused === true));
    const seenLabels = new Map();
    for (const choice of choices) {
      if (choice.provider.provider !== 'minimax') continue;
      const count = (seenLabels.get(choice.label) || 0) + 1;
      seenLabels.set(choice.label, count);
      if (count > 1) choice.label = `${choice.label} (${count})`;
    }
    return choices;
  }

  /** @param {any} record */
  function hasUnspecifiedAccount(record) {
    const { accountKey, accountEmail, profileName } = record.binding || {};
    return record.provider === 'antigravity' && !accountKey && !accountEmail && !profileName;
  }

  /** @param {any} record @param {any[]} choices */
  function matchedChoice(record, choices) {
    // For an empty Antigravity binding, follow the quota view's observed accounts.
    // A configured account is selectable, but it should not shadow a sole reading.
    const candidates = hasUnspecifiedAccount(record) ? choices.filter((choice) => choice.observed) : choices;
    const matched = subscriptionApi.matchProviderAccount(record, candidates.map((choice) => choice.provider));
    return candidates.find((choice) => choice.provider === matched);
  }

  // The record already held against an account for the same kind, if any. An
  // account may hold one recurring subscription AND one top-up ledger at the
  // same time (Claude Max + Extra Credits, a coding plan + API credits).
  // Explicitly unbound records never collide with account bindings.
  /**
   * @param {any[]} list @param {string} providerId @param {any} account
   * @param {string | undefined} excludeId @param {string | undefined} kind @param {any[]} choices
   */
  function recordForAccount(list, providerId, account, excludeId, kind, choices) {
    if (!account) return null;
    return list.find((entry) => {
      if (entry.id === excludeId || entry.provider !== providerId) return false;
      if (kind && entry.kind !== kind) return false;
      if (!subscriptionApi.isBoundSubscription(entry)) return false;
      const bound = matchedChoice(entry, choices)?.provider;
      return Boolean(bound) && accountIdentityApi.sameAccount(bound, account);
    }) || null;
  }

  // The choice a saved record opens on: the account its binding resolves to now,
  // which may be a saved-only row or an account whose key has since rotated.
  /** @param {any} record @param {any[]} choices */
  function boundChoice(record, choices) {
    if (!subscriptionApi.isBoundSubscription(record)) return '';
    // null keeps the original binding on save. An empty string explicitly unbinds it.
    return hasUnspecifiedAccount(record) ? null : matchedChoice(record, choices)?.value || '';
  }

  // One ledger entry from the add row, or why it cannot be added. Amounts are
  // in hundredths whatever the currency; a whole-unit currency takes whole
  // amounts only, so switching to one later is caught again at save.
  /**
   * @param {{ date: string, paid: string, credit?: string, creditCurrency?: string, currency: string, currencyApi: any, today: string }} input
   * @returns {{ entry: any } | { error: string, params?: any }}
   */
  function topUpEntry({ date, paid, credit = '', creditCurrency = '', currency, currencyApi, today }) {
    const day = String(date || '').trim();
    const paidAmount = Number(paid);
    const creditRaw = String(credit || '').trim();
    const creditAmount = creditRaw ? Number(creditRaw) : null;
    if (!day) return { error: 'settings.subscriptions.errorTopUpDate' };
    if (day > today) return { error: 'settings.subscriptions.errorFutureDate' };
    if (!String(paid || '').trim() || !Number.isFinite(paidAmount) || paidAmount <= 0) return { error: 'settings.subscriptions.errorAmount' };
    if (creditAmount !== null && (!Number.isFinite(creditAmount) || creditAmount <= 0)) return { error: 'settings.subscriptions.errorAmount' };
    if (currencyApi.currencyFractionDigits(currency) === 0 && !Number.isInteger(paidAmount)) {
      return { error: 'settings.subscriptions.errorWholeAmount', params: { currency } };
    }
    // A credit with no currency of its own is read in the ledger's.
    const creditIn = creditCurrency || currency;
    if (creditAmount !== null && currencyApi.currencyFractionDigits(creditIn) === 0 && !Number.isInteger(creditAmount)) {
      return { error: 'settings.subscriptions.errorWholeAmount', params: { currency: creditIn } };
    }
    return {
      entry: {
        date: day,
        amountMinor: Math.round(paidAmount * 100),
        creditAmountMinor: creditAmount !== null ? Math.round(creditAmount * 100) : null,
        creditCurrency: creditAmount !== null ? creditCurrency : ''
      }
    };
  }

  // The record a filled-in form describes, or why it cannot be saved yet.
  // `fields` is what the form reads; `periods` the record's plans with the open
  // one's fields folded in (empty for a new record's only plan); `openId` the
  // plan the fields belong to.
  /**
   * @param {{ fields: any, periods?: any[], openId?: string, editing?: any, list: any[], choices: any[], currencyApi: any, today: string }} input
   * @returns {{ record: any } | { error: string, params?: any, periodId?: string }}
   */
  function buildRecord({ fields, periods = [], openId = '', editing = null, list, choices, currencyApi, today }) {
    const providerId = String(fields.provider || '').trim();
    const isCustom = subscriptionApi.isCustomProvider(providerId);
    const customName = String(fields.customName || '').trim();
    const accountChoice = isCustom ? '' : String(fields.account || '').trim();
    const currency = String(fields.currency || 'USD');
    const kind = fields.kind === 'topup' ? 'topup' : 'subscription';
    const startDate = String(fields.startDate || '').trim();
    const autoRenew = fields.autoRenew !== false;
    const date = String(fields.date || '').trim();
    const planName = String(fields.planName || '').trim();
    const note = String(fields.note || '').trim();
    const whole = currencyApi.currencyFractionDigits(currency) === 0;

    if (!providerId) return { error: 'settings.subscriptions.errorAccount' };
    if (isCustom && !customName) return { error: 'settings.subscriptions.errorCustomName' };
    const topUps = subscriptionApi.normalizeTopUps(fields.topUps || []);
    const amountMinor = subscriptionApi.amountMinorFromField(fields.amount);
    if (kind === 'topup') {
      if (topUps.length === 0) return { error: 'settings.subscriptions.errorTopUpEntries' };
      if (whole && topUps.some((/** @type {any} */ entry) => entry.amountMinor % 100 !== 0)) {
        return { error: 'settings.subscriptions.errorWholeAmount', params: { currency } };
      }
      // What a top-up credited is held to its currency's precision too; a
      // credit with no currency of its own is read in the ledger's.
      const credit = topUps.find((/** @type {any} */ entry) => entry.creditAmountMinor !== null
        && currencyApi.currencyFractionDigits(entry.creditCurrency || currency) === 0 && entry.creditAmountMinor % 100 !== 0);
      if (credit) return { error: 'settings.subscriptions.errorWholeAmount', params: { currency: credit.creditCurrency || currency } };
    } else {
      // A free plan is a real record; only a blank or negative amount is not.
      if (amountMinor === null) return { error: 'settings.subscriptions.errorAmount' };
      if (whole && !Number.isInteger(Number(fields.amount))) return { error: 'settings.subscriptions.errorWholeAmount', params: { currency } };
      if (!startDate) return { error: 'settings.subscriptions.errorStartDate' };
      if (startDate > today) return { error: 'settings.subscriptions.errorFutureDate' };
      if (date && date <= startDate) {
        return { error: fields.earlier ? 'settings.subscriptions.errorEndDate' : 'settings.subscriptions.errorRenewalDate' };
      }
    }

    const account = accountChoice ? choices.find((choice) => choice.value === accountChoice)?.provider || null : null;
    if (account && recordForAccount(list, providerId, account, editing?.id, kind, choices)) {
      return { error: 'settings.subscriptions.errorDuplicate' };
    }

    const keepBinding = fields.account === null && editing?.provider === providerId && subscriptionApi.isBoundSubscription(editing);
    const bindingMode = accountChoice || keepBinding ? 'account' : 'none';
    const binding = bindingMode === 'none'
      ? { profileName: '', accountKey: '', accountEmail: '' }
      : (account ? subscriptionApi.bindingFromAccount(account) : editing?.binding);
    // A renewing plan takes the date as its move; a stopping one keeps the move
    // it already has (one paid before its stop), which is its own, not the
    // record's latest plan's.
    const nextRenewalOverride = kind === 'topup' ? null : autoRenew ? date || null : editing?.nextRenewalOverride || null;
    const endDate = kind === 'topup' || autoRenew ? null : date || null;
    const base = {
      ...(editing || {}),
      id: editing?.id,
      provider: providerId,
      customName,
      customAccountName: fields.customAccountName,
      customColor: fields.customColor || '',
      customIcon: fields.customIcon || '',
      customIconMonochrome: fields.customIconMonochrome,
      bindingMode,
      binding,
      note,
      updatedAt: new Date().toISOString()
    };

    let record;
    if (kind === 'topup') {
      record = subscriptionApi.normalizeSubscription({
        ...base,
        kind: 'topup',
        planName,
        amountMinor: 0,
        currency,
        periods: [],
        startDate: null,
        topUps,
        nextRenewalOverride,
        endDate
      }, { currencyApi });
    } else {
      const period = {
        planName,
        amountMinor,
        currency,
        interval: String(fields.interval || 'month'),
        intervalCount: Number(fields.intervalCount) || 1,
        startDate,
        autoRenew,
        ...(autoRenew ? { nextRenewalOverride } : {}),
        endDate
      };
      // The fields hold the open plan; the record's other plans are drafts. A
      // record with one plan keeps that plan's id, so its history stays its own.
      const open = periods.findIndex((entry) => entry.id === openId);
      const index = open >= 0 ? open : periods.length - 1;
      const drafts = periods.length > 0
        ? periods.map((entry, i) => (i === index ? { ...entry, ...period } : entry))
        : [{ nextRenewalOverride, ...period, id: 'per_1' }];
      const periodError = subscriptionApi.periodDraftError(drafts, { currencyApi, today });
      if (periodError) return { error: 'period', params: periodError, periodId: periodError.id };
      record = subscriptionApi.normalizeSubscription({
        ...base,
        kind: 'subscription',
        periods: subscriptionApi.settlePeriodDrafts(drafts),
        startDate,
        autoRenew,
        nextRenewalOverride,
        endDate,
        topUps: []
      }, { currencyApi });
    }
    if (!record) return { error: kind === 'topup' ? 'settings.subscriptions.errorTopUpEntries' : 'settings.subscriptions.errorStartDate' };
    return { record };
  }

  /**
   * @template {keyof HTMLElementTagNameMap} K
   * @param {K} tag @param {string} [className] @param {string} [text]
   * @returns {HTMLElementTagNameMap[K]}
   */
  function el(tag, className = '', text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  /** @param {string} type @param {string} [className] */
  function field(type, className = 'subs-editor-input') {
    const input = el('input', className);
    input.type = type;
    return input;
  }

  /** @param {string[]} codes @param {string} value */
  function currencySelect(codes, value) {
    const select = el('select', 'subs-editor-input subs-editor-currency');
    for (const code of codes) {
      const option = el('option', '', code);
      option.value = code;
      select.append(option);
    }
    select.value = value;
    return select;
  }

  // Steps read as navigation: going deeper (service → form, summary → edit)
  // brings the content in from the right, going back from the left, on the
  // app's popover entrance curve. The actions at the foot stay put.
  /** @param {Element} root @param {number} direction @param {boolean} reduced */
  function enterStep(root, direction, reduced) {
    if (reduced) return;
    for (const child of root.children) {
      if (child.classList.contains('subs-editor-footer') || !child.getClientRects().length) continue;
      child.animate([
        { opacity: 0, transform: `translateX(${direction * 14}px)` },
        { opacity: 1, transform: 'none' }
      ], { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
    }
  }

  /** @param {any[]} list @param {any} service @param {any} currencyApi @param {string} today */
  function serviceLead(list, service, currencyApi, today) {
    const key = subscriptionApi.serviceGroupKey(service);
    const peers = list.filter((entry) => subscriptionApi.serviceGroupKey(entry) === key);
    return subscriptionApi.groupSubscriptionsByService(peers, currencyApi, today)[0]?.records[0].subscription;
  }

  /** @param {any[]} current @param {any} record @param {boolean} appearanceChanged @param {any} currencyApi @param {string} today */
  function replaceRecord(current, record, appearanceChanged, currencyApi, today) {
    const next = current.some((entry) => entry.id === record.id)
      ? current.map((entry) => (entry.id === record.id ? record : entry))
      : [...current, record];
    if (!subscriptionApi.isCustomProvider(record.provider)) return next;

    const key = subscriptionApi.serviceGroupKey(record);
    const lead = serviceLead(current, record, currencyApi, today);
    if (!lead) return next;

    // A plan added to an existing service inherits its appearance. An explicit
    // appearance edit updates the service through whichever plan was opened.
    const { customColor, customIcon, customIconMonochrome } = appearanceChanged ? record : lead;
    return next.map((entry) => entry.id === record.id || (appearanceChanged && subscriptionApi.serviceGroupKey(entry) === key)
      ? { ...entry, customColor, customIcon, customIconMonochrome }
      : entry);
  }

  /**
   * Builds the editor into `container` (replacing what is there).
   *
   * `start` says what it opens on: `{ id }` a saved record's summary;
   * `{ provider, kind, account, customColor, customIcon, customName }` a new record already on a
   * service (and account); `{}` a new record from the service picker.
   *
   * @param {HTMLElement} container
   * @param {{
   *   t: (key: string, params?: any) => string,
   *   currencyApi: any,
   *   locale: string,
   *   start?: any,
   *   providers: string[],
   *   getList: () => any[],
   *   getChoices: () => any[],
   *   defaultCurrency?: string,
   *   maskAccountEmails?: boolean,
   *   tile: (record: any, size: string) => HTMLElement,
   *   serviceColor: (record: any) => string,
   *   colorPicker: ReturnType<typeof import('./appearanceColorPicker').create>,
   *   suggestedPlan?: (account: any) => string,
   *   save: (list: any[], how?: { live?: boolean }) => Promise<boolean>,
   *   rebase?: () => void,
   *   close: () => void,
   *   openRecord: (id: string) => void,
   *   startAdd: (start: any) => void,
   *   prefersReducedMotion?: () => boolean
   * }} options
   */
  function mount(container, options) {
    const { t, currencyApi, locale } = options;
    const start = options.start || {};
    const reduced = () => options.prefersReducedMotion?.() === true;
    const today = subscriptionApi.todayString();
    const list = options.getList();
    const choices = options.getChoices();
    const accounts = choices.map((choice) => choice.provider);
    const editing = start.id ? list.find((entry) => entry.id === start.id) || null : null;
    const source = editing || start;
    const existingService = subscriptionApi.isCustomProvider(source.provider) && (editing || start.customName)
      ? serviceLead(list, source, currencyApi, today)
      : null;
    const service = existingService || source;
    const initialColor = service.customColor || (existingService ? options.serviceColor(service) : subscriptionApi.CUSTOM_SERVICE_COLORS[0]);
    const initialIcon = service.customIcon || '';
    const initialMonochrome = service.customIconMonochrome === true;
    /** @type {{ provider: string, kind: string, periods: any[], openId: string, topUps: any[] }} */
    const draft = {
      provider: editing?.provider || start.provider || '',
      kind: editing?.kind || start.kind || 'subscription',
      // The record's plans; the fields edit the open one (the latest when the
      // editor opens). A new record keeps none until a second is added.
      periods: editing && !subscriptionApi.isTopUp(editing) ? subscriptionApi.periodDrafts(editing) : /** @type {any[]} */ ([]),
      openId: '',
      topUps: editing ? subscriptionApi.topUpEntries(editing).map((/** @type {any} */ entry) => ({ ...entry })) : /** @type {any[]} */ ([])
    };
    // A kind the caller named or the user picked stands; an account only
    // suggests one while neither has.
    let kindChosen = Boolean(start.kind);
    // Adding starts at the service picker unless the service is already known;
    // a service reached through the picker can go back to it.
    let picking = !editing && !draft.provider;
    const pickedHere = picking;
    // A saved record opens on what it is — plan, next charge, account — with
    // the form one press away.
    let mode = editing ? 'summary' : 'form';
    let live = false;
    /** @param {Element} node @param {boolean} on */
    const show = (node, on) => subscriptionUi.reveal(node, on, { animate: live && !reduced() });
    // A new step arrives whole. What it shows or hides on the way in (the
    // custom service's name and colour, the account list, a kind's fields) is
    // settled before the step slides in; easing it open afterwards would grow
    // the sheet a second time after it has already resized for the step.
    /** @param {() => void} change */
    const settled = (change) => {
      const was = live;
      live = false;
      try { change(); } finally { live = was; }
    };

    container.replaceChildren();
    const form = el('form', 'subs-editor');
    form.noValidate = true;

    const errorBanner = el('p', 'subs-editor-error hidden');
    errorBanner.setAttribute('role', 'alert');
    errorBanner.setAttribute('aria-atomic', 'true');
    /** @param {string} [message] */
    const setError = (message = '') => {
      errorBanner.textContent = message;
      show(errorBanner, Boolean(message));
    };

    // One label | value line of a grouped sheet: the form reads as a list, the
    // way a settings screen does, rather than a stack of boxed fields.
    /** @param {string} labelText @param {...Node} controls */
    const sheetRow = (labelText, ...controls) => {
      const row = el('div', 'subs-sheet-row');
      // The label beside a field is its name too, not just text near it.
      const field = /** @type {any} */ (controls[0]);
      if (labelText && field?.matches?.('input, select, textarea') && !field.hasAttribute('aria-label')) field.setAttribute('aria-label', labelText);
      row.append(el('span', 'subs-sheet-label', labelText), ...controls);
      return row;
    };
    /** @param {string} labelText @param {(() => void) | null} onClick @param {string} [icon] */
    const sheetLink = (labelText, onClick, icon = '') => {
      const button = el('button', 'subs-sheet-link', labelText);
      button.type = 'button';
      if (icon) button.dataset.icon = icon;
      if (onClick) button.addEventListener('click', onClick);
      return button;
    };
    // A native date input writes its value in the OS region's order whatever the
    // UI language, so it only holds the value and anchors the system picker;
    // what shows is a button in the app's own wording.
    /** @param {HTMLInputElement} input @param {string} label */
    const dateControl = (input, label) => {
      input.tabIndex = -1;
      input.setAttribute('aria-hidden', 'true');
      const button = sheetLink('', () => input.showPicker(), 'calendar');
      const node = el('span', 'subs-editor-date');
      node.append(button, input);
      // Writing input.value fires no change event: call this after doing so.
      const sync = (nextLabel = label) => {
        label = nextLabel;
        const text = input.value ? subscriptionText.dateText(locale, input.value) : t('subscriptions.editor.setDate');
        button.textContent = text;
        button.setAttribute('aria-label', `${label} · ${text}`);
      };
      input.addEventListener('change', () => sync());
      return { node, sync };
    };
    // Date controls can move below the row label when space is tight.
    /** @param {string} labelText @param {...Node} controls */
    const dateSheetRow = (labelText, ...controls) => {
      const group = el('span', 'subs-editor-date-group');
      group.append(...controls);
      const row = sheetRow(labelText, group);
      row.classList.add('is-date');
      return row;
    };
    /** @param {...Node} rows */
    const sheet = (...rows) => {
      const node = el('div', 'subs-sheet');
      node.append(...rows);
      return node;
    };

    // The service. The picker sets it; a hidden select would add nothing.
    const customNameInput = field('text');
    customNameInput.value = editing?.customName || start.customName || '';
    customNameInput.placeholder = t('settings.subscriptions.customNamePlaceholder');
    const customNameRow = sheetRow(t('settings.subscriptions.customName'), customNameInput);
    const accountNameInput = field('text');
    accountNameInput.value = editing?.customAccountName || '';
    accountNameInput.placeholder = t('settings.subscriptions.customAccountNamePlaceholder');
    const accountNameRow = sheetRow(t('settings.subscriptions.customAccountName'), accountNameInput);
    const accountNameDrafts = new Map();
    const appearance = subscriptionAppearance.create({
      t, colorPicker: options.colorPicker, color: initialColor, icon: initialIcon, monochrome: initialMonochrome,
      onChange: () => renderHead()
    });
    const iconStyleRow = sheetRow(t('subscriptions.appearance.iconStyle'), appearance.iconStyle);
    const customSheet = sheet(
      customNameRow,
      accountNameRow,
      sheetRow(t('settings.subscriptions.customColor'), appearance.swatches),
      iconStyleRow
    );

    // What the editor is about: the service, its plan, and for a saved record
    // how long it has run and what it has cost so far.
    const head = el('div', 'subs-editor-head');
    const back = el('button', 'subs-editor-back', t('subscriptions.editor.services'));
    back.type = 'button';
    back.dataset.icon = 'chevron-left';
    back.addEventListener('click', () => {
      settled(() => {
        picking = true;
        setError('');
        syncStep();
      });
      enterStep(form, -1, reduced());
      pickerHost.querySelector('input')?.focus({ preventScroll: true });
    });
    const renderHead = () => {
      iconStyleRow.hidden = !appearance.hasUploadedIcon;
      head.replaceChildren();
      if (picking) return;
      const record = {
        provider: draft.provider, customName: customNameInput.value.trim(),
        customColor: appearance.color, customIcon: appearance.icon, customIconMonochrome: appearance.monochrome
      };
      const custom = subscriptionApi.isCustomProvider(record.provider);
      const title = el('div', 'subs-editor-title');
      const name = custom && !record.customName ? t('subscriptions.settings.customService') : subscriptionText.serviceLabel(record, t);
      title.append(el('strong', '', [name, planInput.value.trim()].filter(Boolean).join(' · ')));
      const facts = [];
      if (editing && subscriptionApi.isTopUp(editing)) {
        const first = subscriptionApi.firstTopUpDate(editing);
        if (first) facts.push(t('subscriptions.editor.since', { date: subscriptionText.dateText(locale, first) }));
        facts.push(t('subscriptions.editor.toppedUp', { total: subscriptionText.priceMinorText(currencyApi, editing.currency, subscriptionApi.topUpTotalMinor(editing)) }));
      } else if (editing) {
        const first = subscriptionApi.firstStartDate(editing);
        if (first) facts.push(t('subscriptions.editor.since', { date: subscriptionText.dateText(locale, first) }));
        facts.push(t('subscriptions.editor.paid', { total: subscriptionText.paidToDateText(currencyApi, editing, today, '', { reading: true }) }));
      } else {
        facts.push(t('subscriptions.editor.new'));
      }
      title.append(el('span', '', facts.join(' · ')));
      if (custom && mode === 'form') {
        appearance.paintTile(name);
        head.append(appearance.iconActions, title);
      } else {
        head.append(options.tile(record, 'lg'), title);
      }
    };

    const pickerHost = el('div', 'subs-editor-picker');
    const renderPicker = () => {
      if (!picking) {
        pickerHost.replaceChildren();
        return;
      }
      if (pickerHost.firstChild) return;
      const counts = new Map();
      for (const account of accounts) counts.set(account.provider, (counts.get(account.provider) || 0) + 1);
      const ids = [...new Set([...counts.keys(), ...options.providers])].filter((id) => !subscriptionApi.isCustomProvider(id));
      /** @param {string} id */
      const item = (id) => ({ id, label: subscriptionText.providerLabel(id, t), tile: options.tile({ provider: id }, 'md'), badge: counts.get(id) ? String(counts.get(id)) : '' });
      /** @param {any} a @param {any} b */
      const byLabel = (a, b) => a.label.localeCompare(b.label, locale);
      /** @type {any[]} */
      const rest = ids.filter((id) => !counts.has(id)).map(item).sort(byLabel);
      rest.push({ id: subscriptionApi.CUSTOM_PROVIDER_ID, label: t('subscriptions.settings.customService'), tile: subscriptionUi.brandTile({ label: '+', size: 'md' }), badge: '', custom: true });
      pickerHost.append(subscriptionUi.pickerGrid({
        sections: [
          { label: t('subscriptions.settings.detected'), items: ids.filter((id) => counts.has(id)).map(item).sort(byLabel) },
          { label: t('subscriptions.settings.allServices'), items: rest }
        ],
        searchLabel: t('subscriptions.settings.searchServices'),
        emptyLabel: t('settings.search.noMatches'),
        onPick: (/** @type {string} */ id) => {
          settled(() => {
            picking = false;
            setProvider(id);
            syncStep();
          });
          enterStep(form, 1, reduced());
          (subscriptionApi.isCustomProvider(id) ? customNameInput : amountInput).focus({ preventScroll: true });
        }
      }));
    };

    // What is being recorded, chosen when adding. A subscription is one
    // recurring charge; a top-up is a ledger of irregular payments. The
    // account's balance marker only seeds it — one account can bill a plan and
    // API credits — so the user has the last word.
    const kindHost = el('div', 'subs-editor-kind');
    const renderKind = () => {
      kindHost.replaceChildren(subscriptionUi.segmented({
        label: t('settings.subscriptions.kind'),
        value: draft.kind,
        options: [
          { value: 'subscription', label: t('settings.subscriptions.kindSubscription') },
          { value: 'topup', label: t('settings.subscriptions.kindTopUp') }
        ],
        onChange: (/** @type {string} */ kind) => {
          draft.kind = kind;
          kindChosen = true;
          syncKind();
          /** @type {HTMLElement | null} */ (kindHost.querySelector('.subs-seg-btn.is-on'))?.focus({ preventScroll: true });
        }
      }));
    };

    // The plan's fields.
    const planInput = field('text');
    planInput.value = editing?.planName || '';
    planInput.placeholder = t('settings.subscriptions.planNamePlaceholder');
    const planRow = sheetRow(t('settings.subscriptions.planName'), planInput);
    const amountInput = field('number');
    amountInput.min = '0';
    amountInput.value = editing ? String(subscriptionApi.amountUnits(editing)) : '';
    // One record, one currency: the select sits beside whichever money field is
    // on screen — the plan's amount, or the ledger's own currency row.
    const currencyInput = currencySelect(currencyApi.CURRENCY_CODES, editing?.currency || currencyApi.normalizeCurrency(options.defaultCurrency));
    currencyInput.setAttribute('aria-label', t('settings.subscriptions.currency'));
    const amountRow = sheetRow(t('settings.subscriptions.amount'), amountInput, currencyInput);

    const intervalCountInput = field('number');
    intervalCountInput.min = '1';
    intervalCountInput.max = '24';
    intervalCountInput.step = '1';
    intervalCountInput.value = String(editing?.intervalCount || 1);
    intervalCountInput.setAttribute('aria-label', t('settings.subscriptions.every'));
    const intervalInput = el('select', 'subs-editor-input');
    intervalInput.setAttribute('aria-label', t('settings.subscriptions.interval'));
    for (const [value, key] of [['month', 'settings.subscriptions.intervalMonth'], ['year', 'settings.subscriptions.intervalYear']]) {
      const option = el('option', '', t(key));
      option.value = value;
      intervalInput.append(option);
    }
    intervalInput.value = editing?.interval || 'month';
    const customCycleRow = sheetRow(t('settings.subscriptions.every'), intervalCountInput, intervalInput);
    // Month and year cover nearly every plan; anything else opens the pair the
    // record stores.
    let customCycle = Number(intervalCountInput.value) !== 1;
    const cycleHost = el('div', 'subs-editor-seg');
    const renderCycle = () => {
      const value = customCycle || Number(intervalCountInput.value) !== 1 ? 'custom' : (intervalInput.value === 'year' ? 'year' : 'month');
      show(customCycleRow, value === 'custom');
      cycleHost.replaceChildren(subscriptionUi.segmented({
        label: t('settings.subscriptions.interval'),
        value,
        options: [
          { value: 'month', label: t('subscriptions.editor.monthly') },
          { value: 'year', label: t('subscriptions.editor.yearly') },
          { value: 'custom', label: t('subscriptions.editor.customCycle') }
        ],
        onChange: (/** @type {string} */ next) => {
          customCycle = next === 'custom';
          if (!customCycle) {
            intervalCountInput.value = '1';
            intervalInput.value = next;
          }
          renderCycle();
          renderDateFields();
          refreshPlans();
          if (customCycle) intervalCountInput.focus({ preventScroll: true });
          else /** @type {HTMLElement | null} */ (cycleHost.querySelector('.subs-seg-btn.is-on'))?.focus({ preventScroll: true });
        }
      }));
    };

    const startDateInput = field('date', 'subs-editor-date-input');
    startDateInput.value = editing?.startDate || (editing ? '' : today);
    const startControl = dateControl(startDateInput, t('settings.subscriptions.startDate'));

    // Only the latest plan renews or is cancelled; an earlier one just has an
    // end. `renewing` is the stored auto-renew flag; the status control drives it.
    let renewing = editing ? editing.autoRenew !== false : true;
    const statusHost = el('div', 'subs-editor-seg');
    const statusRow = sheetRow(t('subscriptions.editor.status'), statusHost);

    // One date, three meanings: the next charge while the latest plan renews,
    // where coverage ends once it is cancelled, where an earlier plan stopped.
    // Where it can be worked out it reads as the worked-out value, with Set
    // beside it, until the user sets one.
    const dateInput = field('date', 'subs-editor-date-input');
    const endControl = dateControl(dateInput, '');
    // A renewal override in the past has become this plan's ongoing billing
    // anchor: keep it behind the scenes so the "Next renewal" field shows the
    // next upcoming charge instead of a past date, unless the user resets it.
    let carriedOverride = '';
    const effectiveRenewalOverride = (/** @type {string} */ start) => {
      const explicit = String(dateInput.value || '').trim();
      if (explicit) return explicit;
      return carriedOverride && start && carriedOverride > start ? carriedOverride : null;
    };
    dateInput.value = (editing ? (editing.autoRenew !== false ? (editing.nextRenewalOverride && editing.nextRenewalOverride > today ? editing.nextRenewalOverride : '') : editing.endDate) : '') || '';
    const dateAutoText = el('span', 'subs-sheet-value is-auto');
    const dateReset = sheetLink(t('subscriptions.editor.autoReset'), () => {
      dateInput.value = '';
      if (!earlierOpen && renewing) {
        carriedOverride = '';
        const current = draft.periods[periodIndex()];
        if (current) current.nextRenewalOverride = null;
      }
      renderDateFields();
      refreshPlans();
    }, 'undo-2');
    const dateActions = el('span', 'subs-editor-date-actions');
    dateActions.append(endControl.node, dateReset);
    const dateRow = dateSheetRow('', dateAutoText, dateActions);
    // Whether the open plan is an earlier one (see the plans below).
    let earlierOpen = false;
    const scheduledCharge = () => {
      const period = periodFromFields({ autoRenew: true });
      // A charge due today, or on a start still ahead, is a payment already
      // made, not a renewal the plan could stop at; the next one is.
      const after = new Date(`${period.startDate > today ? period.startDate : today}T00:00:00Z`);
      after.setUTCDate(after.getUTCDate() + 1);
      return subscriptionApi.nextRenewalDate({ ...period, autoRenew: true }, after.toISOString().slice(0, 10));
    };
    /** @param {boolean} next */
    const setRenewing = (next) => {
      // Cancelling keeps the plan until the charge that will no longer happen,
      // so the end starts at the next scheduled charge; renewing clears it.
      if (!next && renewing) {
        const current = draft.periods[periodIndex()];
        const typed = String(dateInput.value || '').trim();
        if (current && typed) current.nextRenewalOverride = typed;
        dateInput.value = scheduledCharge() || '';
      } else if (next && !renewing) {
        const current = draft.periods[periodIndex()];
        const stored = current?.nextRenewalOverride || '';
        const passed = Boolean(stored && stored <= today);
        carriedOverride = passed ? stored : '';
        dateInput.value = passed ? '' : stored;
      }
      renewing = next;
      renderDateFields();
      refreshPlans();
    };
    const renderDateFields = () => {
      const renews = !earlierOpen && renewing;
      show(statusRow, !earlierOpen);
      if (!earlierOpen) {
        statusHost.replaceChildren(subscriptionUi.segmented({
          label: t('subscriptions.editor.status'),
          value: renews ? 'renewing' : 'cancelled',
          options: [
            { value: 'renewing', label: t('subscriptions.editor.renewing') },
            { value: 'cancelled', label: t('subscriptions.editor.cancelled') }
          ],
          onChange: (/** @type {string} */ next) => {
            setRenewing(next === 'renewing');
            /** @type {HTMLElement | null} */ (statusHost.querySelector('.subs-seg-btn.is-on'))?.focus({ preventScroll: true });
          }
        }));
      }
      const label = t(earlierOpen ? 'subscriptions.plans.endDate' : renews ? 'settings.subscriptions.nextRenewal' : 'settings.subscriptions.coverageEnd');
      const rowLabel = dateRow.querySelector('.subs-sheet-label');
      if (rowLabel) rowLabel.textContent = label;
      startControl.sync();
      endControl.sync(label);
      const automatic = (earlierOpen || renews) && !dateInput.value;
      dateAutoText.classList.toggle('hidden', !automatic);
      // A passed renewal date leaves the field empty while the schedule still
      // runs from it, so Auto stays to clear it.
      const carried = renews && Boolean(effectiveRenewalOverride(String(startDateInput.value || '').trim()));
      dateReset.classList.toggle('hidden', !((earlierOpen || renews) && (dateInput.value || carried)));
      syncDateBounds();
      if (!automatic) return;
      const next = earlierOpen ? '' : scheduledCharge();
      dateAutoText.textContent = earlierOpen
        ? t('subscriptions.plans.runsToNext')
        : next ? t('subscriptions.editor.autoDate', { date: subscriptionText.dateText(locale, next) }) : '—';
    };

    // A first charge cannot be in the future, and a later date only means
    // anything after it — bounding the picker makes its Today button land on a
    // date the form accepts. Only a bound that actually changed is written.
    /** @param {HTMLInputElement} input @param {string} attribute @param {string} value */
    const setBound = (input, attribute, value) => {
      if (input.getAttribute(attribute) !== value) input.setAttribute(attribute, value);
    };
    const syncDateBounds = () => {
      setBound(startDateInput, 'max', today);
      setBound(dateInput, 'min', startDateInput.value || today);
    };

    // The money fields are typed in the record's own currency, at its precision.
    const syncPrecision = () => {
      const digits = currencyApi.currencyFractionDigits(currencyInput.value);
      for (const input of [amountInput, topUpPaidInput]) {
        input.step = digits === 0 ? '1' : `0.${'0'.repeat(digits - 1)}1`;
        input.placeholder = digits === 0 ? '0' : `0.${'0'.repeat(digits)}`;
      }
    };

    const planSheet = sheet(
      planRow,
      amountRow,
      sheetRow(t('settings.subscriptions.interval'), cycleHost),
      customCycleRow,
      dateSheetRow(t('settings.subscriptions.startDate'), startControl.node),
      statusRow,
      dateRow
    );
    const removePlan = sheetLink(t('subscriptions.plans.remove'), null, 'trash');
    removePlan.classList.add('is-danger', 'subs-editor-plan-remove');
    const planForm = el('div', 'subs-editor-plan');
    planForm.append(planSheet, removePlan);

    // Plans over time. One plan reads as a plain form; two or more become a
    // timeline whose open card holds the same fields (moved, not rebuilt, so
    // typing keeps its focus). Only the latest plan renews; an earlier plan's
    // date is where it stopped, blank when it ran into the next one.
    const periodIndex = () => {
      const index = draft.periods.findIndex((period) => period.id === draft.openId);
      return index >= 0 ? index : draft.periods.length - 1;
    };
    /** @param {any} [base] */
    const periodFromFields = (base = {}) => {
      const autoRenew = !earlierOpen && renewing;
      const startDate = String(startDateInput.value || '').trim();
      const date = String(dateInput.value || '').trim();
      return {
        ...base,
        id: base.id || 'per_1',
        planName: planInput.value.trim(),
        amountMinor: subscriptionApi.amountMinorFromField(amountInput.value),
        currency: currencyInput.value || 'USD',
        interval: intervalInput.value || 'month',
        intervalCount: Number(intervalCountInput.value) || 1,
        startDate,
        autoRenew,
        nextRenewalOverride: autoRenew ? effectiveRenewalOverride(startDate) : (base.nextRenewalOverride || null),
        endDate: autoRenew ? null : date || null
      };
    };
    const livePeriods = () => {
      if (draft.periods.length === 0) return [periodFromFields({ id: draft.openId || 'per_1' })];
      const index = periodIndex();
      return draft.periods
        .map((period, i) => (i === index ? periodFromFields(period) : period))
        .sort((a, b) => (a.startDate === b.startDate ? 0 : (a.startDate < b.startDate ? -1 : 1)));
    };
    const loadPeriod = () => {
      const index = periodIndex();
      const period = draft.periods[index];
      if (!period) return;
      draft.openId = period.id;
      earlierOpen = index < draft.periods.length - 1;
      planInput.value = period.planName || '';
      amountInput.value = subscriptionApi.hasAmountMinor(period.amountMinor) ? String(period.amountMinor / 100) : '';
      currencyInput.value = period.currency;
      intervalInput.value = period.interval || 'month';
      intervalCountInput.value = String(period.intervalCount || 1);
      customCycle = Number(period.intervalCount) !== 1;
      startDateInput.value = period.startDate || '';
      renewing = !earlierOpen && period.autoRenew !== false;
      const storedOverride = !earlierOpen && period.autoRenew !== false ? (period.nextRenewalOverride || '') : '';
      const passedOverride = Boolean(storedOverride && storedOverride <= today);
      carriedOverride = passedOverride ? storedOverride : '';
      dateInput.value = (earlierOpen || period.autoRenew === false ? period.endDate : (passedOverride ? '' : storedOverride)) || '';
      renderCycle();
      renderDateFields();
      syncPrecision();
      renderHead();
    };
    /** @param {string} id */
    const openPeriod = (id) => {
      draft.periods = livePeriods();
      draft.openId = id;
      setError('');
      loadPeriod();
      renderPlans();
    };
    // A plan added by "Switch plan" → the schedule the plan before it had, so
    // removing the new plan again before saving gives that schedule back.
    /** @type {Map<string, any>} */
    const scheduleBefore = new Map();
    // "Switch plan" ends the latest plan where the new one starts (today, until
    // the user says otherwise); "earlier" slots a plan in before the first.
    /** @param {'later' | 'earlier'} position */
    const addPeriod = (position) => {
      const periods = livePeriods();
      const neighbour = position === 'earlier' ? periods[0] : periods[periods.length - 1];
      const created = subscriptionApi.newPeriodDraft(neighbour, position, today);
      if (position === 'earlier') {
        draft.periods = [created, ...periods];
      } else {
        // A plan that had already stopped keeps where it stopped, whether that
        // was a date set on it or the end of a cycle it chose not to renew.
        const stop = subscriptionApi.periodCoverageStopDate(neighbour);
        const kept = stop && stop < created.startDate ? stop : null;
        scheduleBefore.set(created.id, { id: neighbour.id, autoRenew: neighbour.autoRenew, endDate: neighbour.endDate, nextRenewalOverride: neighbour.nextRenewalOverride });
        draft.periods = [...periods.slice(0, -1), { ...neighbour, autoRenew: false, nextRenewalOverride: subscriptionApi.paidOverride(neighbour, kept || created.startDate), endDate: kept }, created];
      }
      draft.openId = created.id;
      setError('');
      loadPeriod();
      renderPlans();
      planInput.focus({ preventScroll: true });
      planForm.scrollIntoView({ block: 'nearest', behavior: reduced() ? 'auto' : 'smooth' });
    };
    removePlan.addEventListener('click', () => {
      const periods = livePeriods();
      if (periods.length < 2) return;
      const index = periods.findIndex((period) => period.id === draft.openId);
      const rest = periods.filter((_, i) => i !== index);
      // The plan left at the end is the latest again. Removing a plan this
      // form just switched to gives the one before it the schedule it had;
      // otherwise one that simply ran into the removed plan goes back to
      // renewing rather than reading as cancelled.
      const last = rest[rest.length - 1];
      const before = scheduleBefore.get(periods[index].id);
      if (index === periods.length - 1 && before?.id === last.id) {
        const { id: _id, ...schedule } = before;
        rest[rest.length - 1] = { ...last, ...schedule };
      } else if (index === periods.length - 1 && !last.endDate) {
        rest[rest.length - 1] = { ...last, autoRenew: true };
      }
      draft.periods = rest;
      draft.openId = rest[Math.min(Math.max(index, 0), rest.length - 1)].id;
      setError('');
      loadPeriod();
      renderPlans();
    });

    const plansHead = el('span', 'subs-editor-label', t('subscriptions.summary.history'));
    const plansList = el('div', 'subs-editor-timeline');
    const planActions = el('div', 'subs-editor-links');
    planActions.append(
      sheetLink(t('subscriptions.plans.switch'), () => addPeriod('later'), 'arrow-left-right'),
      sheetLink(t('subscriptions.plans.addEarlier'), () => addPeriod('earlier'), 'history')
    );
    const plansSection = el('div', 'subs-editor-section subs-editor-plans');
    plansSection.append(plansHead, plansList, planForm, planActions);

    const planItems = () => subscriptionText.periodSummaries(t, currencyApi, locale, livePeriods(), today);
    const renderPlans = () => {
      const many = draft.periods.length > 1;
      show(plansHead, many);
      removePlan.classList.toggle('hidden', !many);
      if (!many) {
        if (planForm.previousElementSibling !== plansList) plansList.after(planForm);
        plansList.replaceChildren();
        if (earlierOpen) {
          earlierOpen = false;
          renderDateFields();
        }
        return;
      }
      plansList.replaceChildren(subscriptionUi.periodTimeline({
        items: planItems(),
        openId: draft.periods[periodIndex()].id,
        detail: planForm,
        onOpen: openPeriod,
        color: options.serviceColor({ provider: draft.provider, customColor: appearance.color })
      }));
    };
    const refreshPlans = () => {
      if (draft.periods.length < 2) return;
      subscriptionUi.refreshPeriodTimeline(plansList.firstElementChild, planItems());
    };
    for (const input of [planInput, amountInput, intervalCountInput]) input.addEventListener('input', refreshPlans);
    for (const input of [intervalInput, startDateInput, dateInput]) input.addEventListener('change', refreshPlans);
    for (const input of [startDateInput, dateInput, intervalCountInput, intervalInput]) input.addEventListener('change', renderDateFields);
    // A start date moved past another plan's changes which plan is the latest,
    // and with it which fields the open plan shows. The plan that becomes the
    // latest renews unless it was ended on a date of its own; an end it had
    // only because the next plan began goes with that plan.
    startDateInput.addEventListener('change', () => {
      if (draft.periods.length < 2) return;
      const byStart = (/** @type {any} */ a, /** @type {any} */ b) => (a.startDate === b.startDate ? 0 : (a.startDate < b.startDate ? -1 : 1));
      const before = [...draft.periods].sort(byStart);
      const after = livePeriods();
      const latest = after[after.length - 1].id;
      if (before[before.length - 1].id === latest) return;
      const boundary = before[before.findIndex((period) => period.id === latest) + 1]?.startDate || '';
      draft.periods = after.map((period) => (
        period.id !== latest || (period.endDate && period.endDate !== boundary)
          ? period
          : { ...period, autoRenew: true, endDate: null }
      ));
      loadPeriod();
      renderPlans();
    });

    // The top-up ledger, each entry with what it credited when that differs (#1382).
    const currencyRow = sheetRow(t('settings.subscriptions.currency'));
    const topUpNameSheet = sheet(currencyRow);
    const topUpList = el('div', 'subs-editor-topups');
    const renderTopUps = () => {
      if (draft.topUps.length === 0) {
        topUpList.replaceChildren(el('div', 'subs-editor-empty', t('settings.subscriptions.topUpEmpty')));
        return;
      }
      const proxy = { currency: currencyApi.normalizeCurrency(currencyInput.value) };
      topUpList.replaceChildren(...draft.topUps.map((entry) => {
        const row = el('div', 'subs-editor-topup');
        row.append(
          el('span', 'subs-editor-topup-date', subscriptionText.dateText(locale, entry.date)),
          el('span', 'subs-editor-topup-amount', subscriptionText.topUpEntryDetailText(currencyApi, proxy, entry))
        );
        // Removing an entry takes a second press, like deleting the record.
        const remove = el('button', 'subs-editor-topup-remove');
        remove.type = 'button';
        remove.dataset.icon = 'x';
        remove.setAttribute('aria-label', t('settings.subscriptions.topUpRemove'));
        /** @type {ReturnType<typeof setTimeout> | null} */
        let armed = null;
        remove.addEventListener('click', () => {
          if (!armed) {
            remove.dataset.icon = 'check';
            remove.setAttribute('aria-label', t('settings.subscriptions.topUpRemoveConfirm'));
            remove.classList.add('is-armed');
            armed = setTimeout(() => {
              armed = null;
              remove.dataset.icon = 'x';
              remove.setAttribute('aria-label', t('settings.subscriptions.topUpRemove'));
              remove.classList.remove('is-armed');
            }, 4000);
            return;
          }
          clearTimeout(armed);
          draft.topUps = draft.topUps.filter((other) => other.id !== entry.id);
          setError('');
          renderTopUps();
        });
        row.append(remove);
        return row;
      }));
    };

    const topUpDateInput = field('date', 'subs-editor-date-input');
    topUpDateInput.max = today;
    topUpDateInput.value = today;
    const topUpControl = dateControl(topUpDateInput, t('settings.subscriptions.topUpDate'));
    topUpControl.sync();
    const topUpPaidInput = field('number');
    topUpPaidInput.min = '0';
    const topUpCreditInput = field('number');
    topUpCreditInput.min = '0';
    topUpCreditInput.step = '0.01';
    topUpCreditInput.placeholder = t('subscriptions.editor.optional');
    const topUpCreditCurrency = currencySelect(currencyApi.CURRENCY_CODES, 'USD');
    topUpCreditCurrency.setAttribute('aria-label', `${t('subscriptions.editor.credited')} · ${t('settings.subscriptions.currency')}`);
    const addTopUp = sheetLink(t('subscriptions.editor.addEntry'), () => {
      const result = topUpEntry({
        date: topUpDateInput.value,
        paid: topUpPaidInput.value,
        credit: topUpCreditInput.value,
        creditCurrency: topUpCreditCurrency.value,
        currency: currencyInput.value,
        currencyApi,
        today
      });
      if ('error' in result) return setError(t(result.error, result.params));
      draft.topUps = subscriptionApi.normalizeTopUps([...draft.topUps, result.entry], { currencyApi });
      topUpPaidInput.value = '';
      topUpCreditInput.value = '';
      setError('');
      renderTopUps();
    }, 'plus');
    const topUpActions = el('div', 'subs-editor-links');
    topUpActions.append(addTopUp);
    const topUpSection = el('div', 'subs-editor-section');
    topUpSection.append(
      topUpNameSheet,
      el('span', 'subs-editor-label', t('settings.subscriptions.topUpEntries')),
      topUpList,
      sheet(
        dateSheetRow(t('settings.subscriptions.topUpDate'), topUpControl.node),
        sheetRow(t('subscriptions.editor.paidLabel'), topUpPaidInput),
        sheetRow(t('subscriptions.editor.credited'), topUpCreditInput, topUpCreditCurrency)
      ),
      topUpActions
    );
    currencyInput.addEventListener('change', () => {
      syncPrecision();
      renderTopUps();
      refreshPlans();
    });

    const noteInput = field('text');
    noteInput.value = editing?.note || '';
    noteInput.placeholder = t('settings.subscriptions.notePlaceholder');
    const noteSheet = sheet(sheetRow(t('settings.subscriptions.noteField'), noteInput));

    // The account: one row naming the bound account, and Change opens the list
    // of this service's accounts, each saying whether it already holds a record
    // of this kind (which then leads to that record) or which plan it reports.
    let accountChoice = editing ? boundChoice(editing, choices) : String(start.account || '');
    const accountCurrent = el('span', 'subs-sheet-value');
    const accountChange = sheetLink(t('subscriptions.editor.changeAccount'), () => setAccountListOpen(accountChange.getAttribute('aria-expanded') !== 'true'), 'arrow-left-right');
    accountChange.setAttribute('aria-expanded', 'false');
    const accountList = el('div', 'subscription-accounts');
    accountList.setAttribute('role', 'radiogroup');
    accountList.setAttribute('aria-label', t('settings.subscriptions.accountOptional'));
    // A radio group is one Tab stop; the arrow keys move between its choices
    // (roving focus), and Space or Enter picks the one focused. Rows that open
    // an existing record are ordinary buttons with their own Tab stops.
    accountList.addEventListener('keydown', (event) => {
      const keys = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1, Home: -Infinity, End: Infinity };
      if (!(event.key in keys)) return;
      const radios = /** @type {HTMLElement[]} */ ([...accountList.querySelectorAll('[role="radio"]')]);
      const index = radios.indexOf(/** @type {HTMLElement} */ (event.target));
      if (index < 0) return;
      event.preventDefault();
      const delta = keys[/** @type {keyof typeof keys} */ (event.key)];
      const next = radios[Number.isFinite(delta) ? (index + delta + radios.length) % radios.length : (delta < 0 ? 0 : radios.length - 1)];
      for (const radio of radios) radio.tabIndex = radio === next ? 0 : -1;
      next.focus();
    });
    /** @param {boolean} open */
    const setAccountListOpen = (open) => {
      show(accountList, open);
      accountList.inert = !open;
      accountChange.setAttribute('aria-expanded', String(open));
    };
    const accountSheet = sheet(sheetRow(t('settings.subscriptions.account'), accountCurrent, accountChange));
    const accountSection = el('div', 'subs-editor-section subs-editor-account');
    accountSection.append(accountSheet, accountList);
    const serviceChoices = () => (subscriptionApi.isCustomProvider(draft.provider) ? [] : choices.filter((choice) => choice.provider.provider === draft.provider));
    /** @param {any} choice */
    const takenBy = (choice) => (choice ? recordForAccount(list, draft.provider, choice.provider, editing?.id, draft.kind, choices) : null);
    const renderAccounts = () => {
      const available = serviceChoices();
      // Switching the kind or service can leave the selection on an account
      // that is no longer a choice.
      const selected = available.find((choice) => choice.value === accountChoice);
      if (accountChoice !== null && (!selected || takenBy(selected))) accountChoice = '';
      const rows = [...available, null].map((choice) => {
        const record = takenBy(choice);
        let hint = '';
        if (record) hint = t('subscriptions.editor.accountTaken');
        else if (choice?.provider.paused) hint = t('settings.slots.paused');
        else if (choice) {
          const plan = options.suggestedPlan?.(choice.provider) || '';
          if (plan) hint = t('subscriptions.editor.accountPlan', { plan });
        }
        const value = choice?.value || '';
        const checked = accountChoice === value;
        const button = subscriptionUi.accountOption({
          tile: choice ? options.tile({ provider: draft.provider }, 'sm') : null,
          name: choice ? choice.label : t('subscriptions.binding.noneOption'),
          hint,
          checked,
          record: Boolean(record),
          openLabel: record ? t('subscriptions.settings.editRecord', { record: choice.label }) : '',
          onOpen: () => options.openRecord(record.id),
          onSelect: () => {
            setAccountListOpen(false);
            if (accountChoice === value) return;
            accountChoice = value;
            applyAccount();
          }
        });
        if (!record) button.tabIndex = checked ? 0 : -1;
        return button;
      });
      rows.sort((a, b) => subscriptionUi.accountOptionRank(a) - subscriptionUi.accountOptionRank(b));
      // With nothing checked the group still needs its one Tab stop.
      const radios = rows.filter((row) => row.getAttribute('role') === 'radio');
      if (radios.length && !radios.some((row) => row.tabIndex === 0)) radios[0].tabIndex = 0;
      accountList.replaceChildren(...rows);
      const current = available.find((choice) => choice.value === accountChoice);
      const keepBinding = accountChoice === null;
      accountCurrent.textContent = current ? current.label : t(keepBinding ? 'subscriptions.summary.accountUnspecified' : 'subscriptions.summary.unbound');
      accountCurrent.classList.toggle('is-muted', !current);
      const custom = subscriptionApi.isCustomProvider(draft.provider);
      if (accountNameRow.parentElement !== (custom ? customSheet : accountSheet)) {
        if (custom) customNameRow.after(accountNameRow);
        else accountSheet.append(accountNameRow);
      }
      accountNameRow.classList.toggle('hidden', Boolean(current) || keepBinding);
      // With nothing to choose between there is nothing to change.
      accountChange.classList.toggle('hidden', available.length === 0 && !keepBinding);
    };
    // The account's reported plan ("Pro", "Plus") is nearly always what the
    // user would type, and its balance marker picks the kind — both only as a
    // starting point, seeded on an explicit choice and never on a redraw, so
    // neither overwrites a deliberate edit made after it. Switching the account
    // mid-edit is as deliberate as while adding: the previous account's plan
    // name staying behind would be the surprise.
    const applyAccount = () => {
      const account = choices.find((choice) => choice.value === accountChoice)?.provider || null;
      planInput.value = (account && options.suggestedPlan?.(account)) || '';
      if (!editing && !kindChosen) draft.kind = subscriptionApi.isBalanceOnlyAccount(account) ? 'topup' : 'subscription';
      syncKind();
    };

    /** @param {string} id */
    const setProvider = (id) => {
      if (id !== draft.provider) {
        accountNameDrafts.set(draft.provider, accountNameInput.value);
        accountNameInput.value = accountNameDrafts.get(id) || '';
      }
      draft.provider = id;
      accountChoice = '';
      setAccountListOpen(false);
      show(customSheet, subscriptionApi.isCustomProvider(id));
      show(accountSection, !subscriptionApi.isCustomProvider(id));
      applyAccount();
    };

    // A top-up is not a subscription with different words on it — it is a
    // ledger of irregular payments — so the form swaps whole field groups.
    const syncKind = () => {
      const topUp = draft.kind === 'topup';
      show(plansSection, !topUp);
      show(topUpSection, topUp);
      // A plan's name travels with its fields; a ledger has one name above it.
      const nameSlot = topUp ? topUpNameSheet : planSheet;
      if (planRow.parentElement !== nameSlot) nameSlot.prepend(planRow);
      const moneySlot = topUp ? currencyRow : amountRow;
      if (currencyInput.parentElement !== moneySlot) moneySlot.append(currencyInput);
      renderKind();
      renderAccounts();
      renderPlans();
      renderTopUps();
      syncPrecision();
      renderHead();
    };

    const summaryHost = el('div', 'subs-editor-summary');

    // The foot: Delete apart on the left, then Cancel, and one framed button —
    // Edit on the summary, Save on the form.
    const footer = el('div', 'subs-editor-footer');
    const saveButton = el('button', 'subs-editor-primary', t(editing ? 'settings.subscriptions.update' : 'settings.subscriptions.save'));
    saveButton.type = 'submit';
    saveButton.dataset.icon = 'check';
    const editButton = el('button', 'subs-editor-primary', t('subscriptions.summary.edit'));
    editButton.type = 'button';
    editButton.dataset.icon = 'pencil-line';
    const cancelButton = el('button', 'subs-editor-button is-quiet', t('settings.subscriptions.cancelEdit'));
    cancelButton.type = 'button';
    // Cancelling an edit goes back to the record's summary without what was
    // typed; when adding, it closes. The summary closes from the host's ×.
    cancelButton.addEventListener('click', () => {
      appearance.close();
      if (!editing) {
        options.close();
        return;
      }
      // The summary is drawn from the list as it is now, so the write base moves
      // with it; a draft that stays open keeps the base it was filled from.
      options.rebase?.();
      const next = mount(container, { ...options, start: { id: editing.id } });
      enterStep(next.root, -1, reduced());
      /** @type {HTMLElement | null} */ (next.root.querySelector('.subs-editor-footer .subs-editor-primary:not(.hidden)'))?.focus({ preventScroll: true });
    });
    footer.append(cancelButton, editButton, saveButton);
    if (editing) {
      // A bare trash icon until its first press spells the confirmation out.
      const deleteButton = el('button', 'subs-editor-button is-danger is-icon-only');
      deleteButton.type = 'button';
      deleteButton.dataset.icon = 'trash';
      /** @type {ReturnType<typeof setTimeout> | null} */
      let armed = null;
      const disarm = () => {
        armed = null;
        deleteButton.textContent = '';
        deleteButton.setAttribute('aria-label', t('settings.subscriptions.delete'));
        deleteButton.classList.remove('is-armed');
      };
      disarm();
      deleteButton.addEventListener('click', async () => {
        if (!armed) {
          const confirm = t('settings.subscriptions.deleteConfirm');
          deleteButton.textContent = confirm;
          deleteButton.setAttribute('aria-label', confirm);
          deleteButton.classList.add('is-armed');
          armed = setTimeout(disarm, 4000);
          return;
        }
        clearTimeout(armed);
        disarm();
        const current = options.getList().find((entry) => entry.id === editing.id) || null;
        if (!current) {
          setError(t('subscriptions.editor.recordGone'));
          return;
        }
        // The press confirms the record this sheet shows; one another device
        // changed since is not what the user agreed to delete.
        if (JSON.stringify(current) !== JSON.stringify(editing)) {
          setError(t('subscriptions.editor.recordChanged'));
          return;
        }
        // An edit is sent against the version the form opened on, because it
        // writes back every field it was shown. A delete writes nothing of the
        // record: the list is read now and paired with the version on screen
        // now (`live`), so a change pushed to another record since stays in it
        // and does not refuse the delete.
        await finishSave(options.getList().filter((entry) => entry.id !== editing.id), { live: true });
      });
      footer.prepend(deleteButton);
    }

    /** @param {(() => void) | null} [then] */
    const toForm = (then) => () => {
      settled(() => {
        mode = 'form';
        syncStep();
        then?.();
      });
      enterStep(form, 1, reduced());
    };
    editButton.addEventListener('click', toForm(() => planInput.focus({ preventScroll: true })));
    const renderSummary = () => {
      if (!editing) return;
      const selected = matchedChoice(editing, choices);
      const bound = subscriptionApi.isBoundSubscription(editing);
      const accountLabel = bound
        ? (selected?.label || (hasUnspecifiedAccount(editing) ? t('subscriptions.summary.accountUnspecified') : ''))
        : accountIdentityApi.manualSubscriptionAccountLabel(editing, options.maskAccountEmails);
      const { rows, plans } = subscriptionText.recordSummary(t, currencyApi, locale, editing, today, accountLabel);
      /** @type {Record<string, any>} */
      const actions = {};
      if (subscriptionApi.isTopUp(editing)) {
        actions[rows.some((/** @type {any} */ row) => row.key === 'lastTopUp') ? 'lastTopUp' : 'entries'] = {
          label: t('subscriptions.summary.addTopUp'),
          icon: 'plus',
          onClick: toForm(() => topUpPaidInput.focus({ preventScroll: true }))
        };
      } else {
        actions.plan = { label: t('subscriptions.plans.switch'), icon: 'arrow-left-right', onClick: toForm(() => addPeriod('later')) };
        const next = rows.find((/** @type {any} */ row) => row.key === 'next');
        if (next?.state === 'renewing') actions.next = { label: t('subscriptions.summary.stopRenewing'), icon: 'circle-pause', onClick: toForm(() => setRenewing(false)) };
        if (next?.state === 'ending') actions.next = { label: t('subscriptions.summary.resume'), icon: 'rotate-cw', onClick: toForm(() => setRenewing(true)) };
        if (next?.state === 'ended') actions.next = { label: t('subscriptions.summary.resubscribe'), icon: 'rotate-cw', onClick: toForm(() => addPeriod('later')) };
      }
      // One account can hold a plan and a top-up ledger, each its own record;
      // the other kind starts here, on this service and account, until it has one.
      const otherKind = subscriptionApi.isTopUp(editing) ? 'subscription' : 'topup';
      if (selected && accountLabel && !recordForAccount(list, editing.provider, selected.provider, editing.id, otherKind, choices)) {
        actions.account = {
          label: t(otherKind === 'topup' ? 'subscriptions.summary.addTopUp' : 'subscriptions.summary.addSubscription'),
          icon: 'plus',
          onClick: () => options.startAdd({ provider: editing.provider, kind: otherKind, account: selected.value })
        };
      }
      summaryHost.replaceChildren(subscriptionUi.summarySheet({
        rows,
        actions,
        plans,
        plansLabel: t('subscriptions.summary.history'),
        color: options.serviceColor(service)
      }));
    };

    // Which step is on screen: the service picker, a saved record's summary,
    // or the form. The step lives on the root so each host can style its frame.
    const syncStep = () => {
      const step = picking ? 'picker' : mode;
      form.dataset.step = step;
      back.classList.toggle('hidden', !pickedHere || step !== 'form');
      renderPicker();
      renderHead();
      editButton.classList.toggle('hidden', step !== 'summary');
      saveButton.classList.toggle('hidden', step !== 'form');
      cancelButton.classList.toggle('hidden', step === 'summary');
      if (step !== 'form') {
        appearance.close();
        setAccountListOpen(false);
      }
      if (step === 'summary') renderSummary();
    };

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      // Enter in the picker's search or on the summary is not a save.
      if (form.dataset.step !== 'form' || appearance.importing) return;
      appearance.close();
      setError('');
      // A payment typed but not yet added is part of what Save means; one that
      // Add entry took has already cleared these inputs, so it counts once.
      let topUps = draft.topUps;
      if (draft.kind === 'topup' && (topUpPaidInput.value.trim() !== '' || topUpCreditInput.value.trim() !== '')) {
        const pending = topUpEntry({
          date: topUpDateInput.value,
          paid: topUpPaidInput.value,
          credit: topUpCreditInput.value,
          creditCurrency: topUpCreditCurrency.value,
          currency: currencyInput.value,
          currencyApi,
          today
        });
        if ('error' in pending) return setError(t(pending.error, pending.params));
        topUps = subscriptionApi.normalizeTopUps([...topUps, pending.entry], { currencyApi });
      }
      const autoRenew = !earlierOpen && renewing;
      const customName = customNameInput.value.trim();
      // Keep automatic color when it still matches the preview after a rename.
      const keepAutomaticColor = existingService && !service.customColor && appearance.color === initialColor
        && options.serviceColor({ ...service, customName }) === initialColor;
      const fields = {
        provider: draft.provider,
        customName,
        customAccountName: accountNameInput.value,
        customColor: keepAutomaticColor ? '' : appearance.color,
        customIcon: appearance.icon,
        customIconMonochrome: appearance.monochrome,
        account: accountChoice,
        kind: draft.kind,
        planName: planInput.value,
        amount: amountInput.value,
        currency: currencyInput.value,
        interval: intervalInput.value,
        intervalCount: intervalCountInput.value,
        startDate: startDateInput.value,
        autoRenew,
        date: autoRenew ? (effectiveRenewalOverride(String(startDateInput.value || '').trim()) || '') : dateInput.value,
        earlier: earlierOpen,
        topUps,
        note: noteInput.value
      };
      const result = buildRecord({
        fields,
        periods: draft.kind === 'topup' ? [] : (draft.periods.length > 0 ? livePeriods() : []),
        openId: draft.openId,
        editing,
        list: options.getList(),
        choices,
        currencyApi,
        today
      });
      if ('error' in result) {
        if (result.error === 'period') {
          if (draft.periods.length > 1 && result.periodId) openPeriod(result.periodId);
          const periods = livePeriods();
          setError(subscriptionText.periodErrorText(t, result.params, periods.find((period) => period.id === result.periodId)));
        } else {
          setError(t(result.error, result.params));
        }
        return;
      }
      const current = options.getList();
      // Deleted on another device while this was open: saving would bring it
      // back without anyone deciding to. Changed there: the form still holds
      // the fields it opened on, and saving would write them over that change.
      const stored = editing ? current.find((entry) => entry.id === editing.id) : null;
      if (editing && !stored) {
        setError(t('subscriptions.editor.recordGone'));
        return;
      }
      if (editing && JSON.stringify(stored) !== JSON.stringify(editing)) {
        setError(t('subscriptions.editor.recordChanged'));
        return;
      }
      // A color pinned during a rename also belongs to the rest of the same service.
      const pinWithinGroup = existingService && !service.customColor && result.record.customColor
        && subscriptionApi.serviceGroupKey(service) === subscriptionApi.serviceGroupKey(result.record);
      const appearanceChanged = Boolean(pinWithinGroup) || appearance.color !== initialColor || appearance.icon !== initialIcon
        || appearance.monochrome !== initialMonochrome;
      const next = replaceRecord(current, result.record, appearanceChanged, currencyApi, today);
      await finishSave(next);
    });

    // `options.save` answers true, or the reason it did not save. A refused
    // write keeps the form open with that reason in it. Closing is for this
    // form only: if another record was opened while the write was in flight,
    // that one stays.
    let saving = false;
    /** @param {any[]} next @param {{ live?: boolean }} [saveOptions] */
    async function finishSave(next, saveOptions) {
      if (saving) return;
      saving = true;
      form.inert = true;
      let closed = false;
      try {
        const result = await options.save(next, saveOptions);
        if (!form.isConnected) return;
        closed = result === true;
        if (result === true) options.close();
        else if (typeof result === 'string' && result) setError(result);
      } finally {
        saving = false;
        form.inert = false;
        if (!closed && form.isConnected && !form.contains(document.activeElement)) {
          /** @type {HTMLElement | null} */ (footer.querySelector('.subs-editor-primary:not(.hidden)'))?.focus({ preventScroll: true });
        }
      }
    }

    customNameInput.addEventListener('input', renderHead);
    planInput.addEventListener('input', renderHead);
    startDateInput.addEventListener('change', syncDateBounds);

    form.append(back, pickerHost, head, appearance.fileInput, appearance.status, summaryHost, customSheet, kindHost, accountSection, plansSection, topUpSection, noteSheet, errorBanner, footer);
    container.append(form);

    // The kind is chosen when adding; an edit does not turn a plan into a ledger.
    kindHost.classList.toggle('hidden', Boolean(editing));
    customSheet.classList.toggle('hidden', !subscriptionApi.isCustomProvider(draft.provider));
    accountSection.classList.toggle('hidden', !draft.provider || subscriptionApi.isCustomProvider(draft.provider));
    setAccountListOpen(false);
    renderCycle();
    if (draft.periods.length > 0) {
      draft.openId = draft.periods[draft.periods.length - 1].id;
      loadPeriod();
    } else {
      renderDateFields();
    }
    // A new record already on an account takes what that account suggests.
    if (!editing && start.account) {
      const account = choices.find((choice) => choice.value === accountChoice)?.provider || null;
      planInput.value = (account && options.suggestedPlan?.(account)) || '';
      if (!kindChosen) draft.kind = subscriptionApi.isBalanceOnlyAccount(account) ? 'topup' : 'subscription';
    }
    syncKind();
    syncStep();
    live = true;

    return {
      root: form,
      closeAppearance: appearance.close,
      /** Which step is showing: 'picker', 'summary' or 'form'. */
      step: () => form.dataset.step || ''
    };
  }

  return { accountChoices, accountValue, boundChoice, buildRecord, mount, recordForAccount, replaceRecord, topUpEntry };
});
