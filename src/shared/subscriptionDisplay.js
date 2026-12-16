'use strict';

// Manual subscription metadata: the single entry point for normalizing, matching
// and deriving everything shown from a user-entered subscription. Home, the
// limits page and the settings section all read from here.
//
// Everything in this module is display-layer derivation, deliberately kept out of
// the wire shape — the same rule that keeps `creditsMeterPercent()` in
// limits/balanceDisplay.js rather than in a collector.
(function exposeSubscriptionDisplay(root, factory) {
  const node = typeof module === 'object' && module.exports;
  const api = factory(node ? require('./limits/providers') : root?.TokenMonitorLimitProviders);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TokenMonitorSubscriptionDisplay = api;
})(typeof window !== 'undefined' ? window : globalThis, function createSubscriptionDisplayApi(limitProviders) {
  const INTERVALS = Object.freeze(['month', 'year']);
  // What the user is recording. A subscription is one recurring charge, fully
  // described by a price and a cadence (and optionally a history of periods for
  // cancellations, resubscriptions and plan changes). A top-up is not: it is a
  // series of irregular payments of varying size, and the only faithful record
  // of it is the list of those payments. Same record, two shapes.
  //
  // The kind is chosen by the user, seeded from the account's balance marker but
  // never dictated by it — z.ai bills a coding plan and API credits through one
  // account, so no per-provider rule gets this right for everyone.
  const KINDS = Object.freeze(['subscription', 'topup']);
  const BINDING_MODES = Object.freeze(['none', 'account']);
  const CUSTOM_PROVIDER_ID = 'custom';
  const CUSTOM_SERVICE_COLORS = Object.freeze([
    '#6366f1', '#10b981', '#f59e0b', '#f43f5e',
    '#8b5cf6', '#06b6d4', '#f97316', '#64748b'
  ]);
  const CUSTOM_ICON_SIZE = 64;
  const MAX_CUSTOM_ICON_LENGTH = 24 * 1024;
  const PNG_DATA_PREFIX = 'data:image/png;base64,';
  // PNG signature, IHDR length/type and the 64 × 64 dimensions, in base64.
  const CUSTOM_ICON_PNG_HEADER = 'iVBORw0KGgoAAAANSUhEUgAAAEAAAABA';
  const MS_PER_DAY = 86400000;

  function finiteNumber(value) {
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }

  function cleanText(value) {
    return String(value === null || value === undefined ? '' : value).trim();
  }

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  // ---------------------------------------------------------------------------
  // Calendar dates
  //
  // Dates are plain 'YYYY-MM-DD' strings throughout, never Date objects or
  // timestamps. A subscription date is a square on a calendar, not a point on a
  // timeline: storing it as an instant makes "12 days left" shift by one whenever
  // the user travels, and that misreads every day rather than twice a year.
  //
  // The fixed-width format also means lexicographic order is chronological order,
  // so comparisons never need parsing at all.
  // ---------------------------------------------------------------------------

  function isDateString(value) {
    return /^\d{4}-\d{2}-\d{2}$/.test(cleanText(value));
  }

  function parseDate(value) {
    if (!isDateString(value)) return null;
    const [year, month, day] = cleanText(value).split('-').map(Number);
    if (month < 1 || month > 12) return null;
    if (day < 1 || day > daysInMonth(year, month)) return null;
    return { year, month, day };
  }

  function formatDate(parts) {
    return parts ? `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}` : '';
  }

  function daysInMonth(year, month) {
    // Day 0 of the next month is the last day of this one.
    return new Date(Date.UTC(year, month, 0)).getUTCDate();
  }

  function todayString(now = new Date()) {
    // Local calendar fields on purpose — the user's "today" is their wall
    // calendar, not UTC's.
    return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
  }

  // Both endpoints are UTC midnight, so the difference is always a whole number
  // of days with no DST or offset drift.
  function daysBetween(fromDate, toDate) {
    const from = parseDate(fromDate);
    const to = parseDate(toDate);
    if (!from || !to) return null;
    const fromMs = Date.UTC(from.year, from.month - 1, from.day);
    const toMs = Date.UTC(to.year, to.month - 1, to.day);
    return Math.round((toMs - fromMs) / MS_PER_DAY);
  }

  // Add months to an anchor, clamping to the target month's last day.
  //
  // The anchor day is always the ORIGINAL day of month, never the previous
  // period's clamped result. This is what makes a Jan-31 subscription read
  // 1/31 → 2/28 → 3/31 → 4/30 → 5/31 rather than collapsing to the 28th forever
  // after its first short month. Stripe calls this the billing cycle anchor, and
  // Apple and Google Play behave the same way — most AI subscriptions bill
  // through one of the three.
  function addMonthsAnchored(anchor, monthsToAdd) {
    const totalMonths = (anchor.year * 12) + (anchor.month - 1) + monthsToAdd;
    const year = Math.floor(totalMonths / 12);
    const month = (totalMonths % 12) + 1;
    return { year, month, day: Math.min(anchor.day, daysInMonth(year, month)) };
  }

  // ---------------------------------------------------------------------------
  // Normalization
  // ---------------------------------------------------------------------------

  function normalizeInterval(value) {
    const interval = cleanText(value).toLowerCase();
    return INTERVALS.includes(interval) ? interval : 'month';
  }

  function normalizeIntervalCount(value) {
    const count = finiteNumber(value);
    if (count === null) return 1;
    return Math.max(1, Math.min(24, Math.round(count)));
  }

  // Amounts are integer hundredths of a unit so that summing many subscriptions
  // never accumulates float error. The fixed ×100 storage scale applies even
  // to currencies displayed without decimals.
  // An amount field as minor units. Blank is no answer rather than zero: a free
  // plan is written as 0 on purpose, an empty field is a field not yet filled.
  function amountMinorFromField(value) {
    const text = String(value ?? '').trim();
    if (!text) return null;
    const amount = Number(text);
    return Number.isFinite(amount) && amount >= 0 ? Math.round(amount * 100) : null;
  }

  function hasAmountMinor(value) {
    return value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)) && Number(value) >= 0;
  }

  function normalizeAmountMinor(value) {
    const amount = finiteNumber(value);
    if (amount === null) return 0;
    return Math.max(0, Math.round(amount));
  }

  function normalizeBinding(input) {
    return {
      profileName: cleanText(input?.profileName),
      accountKey: cleanText(input?.accountKey),
      accountEmail: cleanText(input?.accountEmail).toLowerCase()
    };
  }

  function isCustomProvider(provider) {
    return cleanText(provider).toLowerCase() === CUSTOM_PROVIDER_ID;
  }

  function normalizeCustomColor(value) {
    const color = cleanText(value).toLowerCase();
    return /^#[0-9a-f]{6}$/.test(color) ? color : '';
  }

  function normalizeCustomIcon(value) {
    if (typeof value !== 'string') return '';
    if (value.length > MAX_CUSTOM_ICON_LENGTH || !value.startsWith(PNG_DATA_PREFIX + CUSTOM_ICON_PNG_HEADER)) return '';
    const encoded = value.slice(PNG_DATA_PREFIX.length);
    if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return '';
    const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
    const data = new DataView(bytes.buffer);
    let hasImageData = false;
    // Skip the signature and IHDR. A valid header alone cannot render a logo.
    for (let offset = 33; offset + 12 <= bytes.length;) {
      const length = data.getUint32(offset);
      const type = data.getUint32(offset + 4);
      offset += length + 12; // Header, chunk data and CRC.
      if (offset > bytes.length) return '';
      if (type === 0x49444154 && length > 0) hasImageData = true; // IDAT
      if (type === 0x49454e44) return hasImageData && length === 0 && offset === bytes.length ? value : ''; // IEND
    }
    return '';
  }

  // Legacy records written before `bindingMode` existed were always created
  // against a provider account, so an omitted mode defaults to `'account'` for
  // built-in providers and `'none'` for custom services. Explicit `'none'` is
  // respected strictly and never hijacked by the sole-account fallback.
  function normalizeBindingMode(value, provider) {
    if (isCustomProvider(provider)) return 'none';
    const mode = cleanText(value).toLowerCase();
    return BINDING_MODES.includes(mode) ? mode : 'account';
  }

  function isBoundSubscription(record) {
    if (!record || isCustomProvider(record.provider)) return false;
    return normalizeBindingMode(record.bindingMode, record.provider) === 'account';
  }

  function normalizeDateField(value) {
    return isDateString(value) && parseDate(value) ? cleanText(value) : null;
  }

  // Currency is validated against the shared display currencies, which is the
  // only set carrying exchange rates — subscriptions have to be summable and
  // comparable against usage cost, so a code with no rate is not usable here.
  // The caller passes the currency API so this module stays dependency-free in
  // both the CommonJS and browser-global loading paths.
  function normalizeSubscriptionCurrency(value, currencyApi) {
    if (currencyApi && typeof currencyApi.normalizeCurrency === 'function') {
      return currencyApi.normalizeCurrency(value, 'USD');
    }
    const code = cleanText(value).toUpperCase();
    return /^[A-Z]{3}$/.test(code) ? code : 'USD';
  }

  function normalizeOptionalCurrency(value, currencyApi) {
    const raw = cleanText(value).toUpperCase();
    if (!raw) return '';
    return normalizeSubscriptionCurrency(raw, currencyApi);
  }

  function normalizeKind(value) {
    const kind = cleanText(value).toLowerCase();
    return KINDS.includes(kind) ? kind : 'subscription';
  }

  function isTopUp(record) {
    return normalizeKind(record?.kind) === 'topup';
  }

  function normalizePeriod(input, options = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const startDate = normalizeDateField(input.startDate);
    if (!startDate) return null;
    const autoRenew = input.autoRenew !== false;
    const rawEnd = normalizeDateField(input.endDate);
    const endDate = rawEnd && rawEnd > startDate ? rawEnd : null;
    const rawOverride = normalizeDateField(input.nextRenewalOverride);
    // A renewal comes after the first payment; on a stopping plan only a move
    // paid before its explicit stop stays in its history.
    const nextRenewalOverride = rawOverride && rawOverride > startDate
      && (autoRenew || (endDate && rawOverride < endDate))
      ? rawOverride
      : null;
    return {
      id: cleanText(input.id) || `per_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      planName: cleanText(input.planName),
      amountMinor: normalizeAmountMinor(input.amountMinor),
      currency: normalizeSubscriptionCurrency(input.currency, options.currencyApi),
      interval: normalizeInterval(input.interval),
      intervalCount: normalizeIntervalCount(input.intervalCount),
      startDate,
      endDate,
      autoRenew,
      nextRenewalOverride
    };
  }

  // Chronological ascending order so `periods[0]` is always the first period
  // and `periods[periods.length - 1]` is the latest (active or most recent).
  function normalizePeriods(input, options = {}) {
    if (!Array.isArray(input)) return [];
    const seen = new Set();
    const out = [];
    for (const entry of input) {
      const period = normalizePeriod(entry, options);
      if (!period || seen.has(period.id)) continue;
      seen.add(period.id);
      out.push(period);
    }
    out.sort((a, b) => (a.startDate === b.startDate ? 0 : (a.startDate < b.startDate ? -1 : 1)));
    // Plans follow one another: one still open, or running past the start of
    // the next, ends where the next begins — the rule the editor saves by, held
    // here too for a list that arrives from elsewhere. A gap is kept.
    // Two plans starting the same day leave the earlier-listed one with no time
    // of its own, rather than both billing that month.
    return out.map((period, index) => {
      const next = out[index + 1];
      if (!next || next.startDate < period.startDate) return period;
      const stop = periodCoverageStopDate(period);
      if (stop && stop <= next.startDate) return period;
      return { ...period, endDate: next.startDate, autoRenew: false, nextRenewalOverride: paidOverride(period, next.startDate) };
    });
  }

  function normalizeTopUp(input, options = {}) {
    const date = normalizeDateField(input?.date);
    if (!date) return null;
    const rawCredit = finiteNumber(input?.creditAmountMinor);
    const creditAmountMinor = rawCredit !== null && rawCredit > 0 ? Math.round(rawCredit) : null;
    const creditCurrency = creditAmountMinor !== null
      ? normalizeOptionalCurrency(input?.creditCurrency, options.currencyApi)
      : '';
    return {
      id: cleanText(input?.id) || `top_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      date,
      amountMinor: normalizeAmountMinor(input?.amountMinor),
      creditAmountMinor,
      creditCurrency
    };
  }

  // Newest first, so "the last top-up" is always entry zero and the window a
  // burn rate is measured over always ends at the array's head.
  function normalizeTopUps(input, options = {}) {
    if (!Array.isArray(input)) return [];
    const out = [];
    for (const entry of input) {
      const topUp = normalizeTopUp(entry, options);
      if (topUp) out.push(topUp);
    }
    return out.sort((a, b) => (a.date === b.date ? 0 : (a.date < b.date ? 1 : -1)));
  }

  function normalizeSubscription(input, options = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const provider = cleanText(input.provider).toLowerCase();
    const kind = normalizeKind(input.kind);
    const topUps = normalizeTopUps(input.topUps, options);
    if (!provider) return null;

    let periods = [];
    if (kind === 'subscription') {
      periods = normalizePeriods(input.periods, options);
      if (periods.length === 0) {
        const legacyPeriod = normalizePeriod({
          id: 'per_1',
          planName: input.planName,
          amountMinor: input.amountMinor,
          currency: input.currency,
          interval: input.interval,
          intervalCount: input.intervalCount,
          startDate: input.startDate,
          endDate: input.endDate,
          autoRenew: input.autoRenew,
          nextRenewalOverride: input.nextRenewalOverride
        }, options);
        if (legacyPeriod) periods = [legacyPeriod];
      }
    }

    // Each kind has its own anchor, and a record without one derives nothing.
    if (kind === 'topup' ? topUps.length === 0 : periods.length === 0) return null;

    const latest = kind === 'subscription' ? periods[periods.length - 1] : null;
    const bindingMode = normalizeBindingMode(input.bindingMode, provider);
    const binding = bindingMode === 'none'
      ? { profileName: '', accountKey: '', accountEmail: '' }
      : normalizeBinding(input.binding);

    const isCustom = isCustomProvider(provider);
    const customIcon = isCustom ? normalizeCustomIcon(input.customIcon) : '';
    const customAccountName = bindingMode === 'none' && typeof input.customAccountName === 'string' ? input.customAccountName.trim() : '';
    return {
      id: cleanText(input.id) || `sub_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      provider,
      customName: isCustom ? cleanText(input.customName) : '',
      customColor: isCustom ? normalizeCustomColor(input.customColor) : '',
      ...(customAccountName ? { customAccountName } : {}),
      ...(customIcon ? { customIcon } : {}),
      ...(customIcon && input.customIconMonochrome === true ? { customIconMonochrome: true } : {}),
      kind,
      bindingMode,
      binding,
      periods,
      // Top-level fields mirror the latest period: the current plan, as the UI
      // reads it, and the whole record to a reader built before plan history.
      planName: latest ? latest.planName : cleanText(input.planName),
      amountMinor: latest ? latest.amountMinor : normalizeAmountMinor(input.amountMinor),
      currency: latest ? latest.currency : normalizeSubscriptionCurrency(input.currency, options.currencyApi),
      interval: latest ? latest.interval : normalizeInterval(input.interval),
      intervalCount: latest ? latest.intervalCount : normalizeIntervalCount(input.intervalCount),
      startDate: latest ? latest.startDate : null,
      topUps: kind === 'topup' ? topUps : [],
      autoRenew: latest ? latest.autoRenew : input.autoRenew !== false,
      nextRenewalOverride: latest ? latest.nextRenewalOverride : null,
      endDate: latest ? latest.endDate : null,
      note: cleanText(input.note),
      updatedAt: cleanText(input.updatedAt) || new Date().toISOString()
    };
  }

  function findUnsupportedCurrency(subscriptions, currencyCodes) {
    if (!Array.isArray(subscriptions) || !Array.isArray(currencyCodes)) return '';
    const allowed = new Set(currencyCodes.map((code) => cleanText(code).toUpperCase()));
    const check = (value) => {
      const code = cleanText(value).toUpperCase();
      return code && !allowed.has(code) ? code : '';
    };
    for (const entry of subscriptions) {
      if (!entry || typeof entry !== 'object') continue;
      const top = check(entry.currency);
      if (top) return top;
      if (Array.isArray(entry.periods)) {
        for (const period of entry.periods) {
          const bad = check(period?.currency);
          if (bad) return bad;
        }
      }
      if (Array.isArray(entry.topUps)) {
        for (const topUp of entry.topUps) {
          const bad = check(topUp?.creditCurrency);
          if (bad) return bad;
        }
      }
    }
    return '';
  }

  function normalizeSubscriptions(input, options = {}) {
    if (!Array.isArray(input)) return [];
    const seen = new Set();
    const out = [];
    for (const entry of input) {
      const subscription = normalizeSubscription(entry, options);
      if (!subscription || seen.has(subscription.id)) continue;
      seen.add(subscription.id);
      out.push(subscription);
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Shared document
  //
  // A subscription describes an account, not a machine, so when devices share a
  // hub they share ONE list rather than each carrying their own copy inside its
  // device record. That choice is what keeps the arithmetic honest: account keys
  // are not stable across platforms (see the collapse pass in limits/core.js — the
  // same OAuth login hashes differently on macOS and Windows), so a per-device
  // copy could not be reliably deduped and the monthly total would double on
  // exactly the two-machine setup this exists for. One list also means a delete
  // is a delete, with no tombstone needed to stop another device resurrecting it.
  // ---------------------------------------------------------------------------

  // The version 2 writer preserves plan history, custom service appearance,
  // explicit unbinding and credited top-ups (see docs/API.md).
  const SUBSCRIPTION_DOCUMENT_VERSION = 2;

  // A hub that has never been written to. The empty `updatedAt` is meaningful:
  // it is what lets the very first write through the staleness check below.
  function emptySubscriptionDocument() {
    return { version: SUBSCRIPTION_DOCUMENT_VERSION, updatedAt: '', subscriptions: [] };
  }

  // Both hubs build the stored document through here so the Node and Worker
  // implementations cannot drift, and so a list is re-normalized on the way in
  // rather than trusted — it arrives from a device, over the network.
  function subscriptionDocument(subscriptions, options = {}) {
    const explicit = cleanText(options.updatedAt);
    const previous = cleanText(options.previousUpdatedAt);
    let updatedAt = explicit || new Date().toISOString();
    // updatedAt doubles as the optimistic-concurrency token below, so two writes
    // landing in the same millisecond must not produce the same one — the second
    // would read as "not stale" against the first and overwrite it unnoticed.
    // Both are fixed-width UTC ISO strings, so lexicographic order is chronological.
    if (!explicit && previous && updatedAt <= previous) {
      // A stored document could carry a malformed or legacy timestamp, and
      // Date.parse would then hand toISOString() a NaN and throw — turning a
      // save into a crash. An unparseable previous simply cannot be compared
      // against, so the fresh stamp stands.
      const bumped = Date.parse(previous) + 1;
      if (Number.isFinite(bumped)) updatedAt = new Date(bumped).toISOString();
    }
    return { version: SUBSCRIPTION_DOCUMENT_VERSION, updatedAt, subscriptions: normalizeSubscriptions(subscriptions, options) };
  }

  // Optimistic concurrency, and the reason writes are a full list rather than a
  // patch. A device that has been showing a stale copy would otherwise erase
  // every record added elsewhere since it last looked, silently and with no way
  // to get them back — this data exists nowhere else. An empty base is the first
  // write against an empty hub, which cannot clobber anything.
  function isStaleSubscriptionWrite(stored, baseUpdatedAt) {
    const storedAt = cleanText(stored?.updatedAt);
    if (!storedAt) return false;
    return cleanText(baseUpdatedAt) !== storedAt;
  }

  // ---------------------------------------------------------------------------
  // Multi-period schedule & lifecycle
  // ---------------------------------------------------------------------------

  function intervalMonths(entry) {
    const count = normalizeIntervalCount(entry?.intervalCount);
    return normalizeInterval(entry?.interval) === 'year' ? count * 12 : count;
  }

  // Returns the chronological periods for a subscription. Legacy or partial
  // objects without `periods` synthesize a single period from top-level fields
  // so every helper accepts both normalized and raw records seamlessly.
  function subscriptionPeriods(subscription, options = {}) {
    if (!subscription || isTopUp(subscription)) return [];
    if (Array.isArray(subscription.periods) && subscription.periods.length > 0) {
      return normalizePeriods(subscription.periods, options);
    }
    const single = normalizePeriod({
      id: 'per_1',
      planName: subscription.planName,
      amountMinor: subscription.amountMinor,
      currency: subscription.currency,
      interval: subscription.interval,
      intervalCount: subscription.intervalCount,
      startDate: subscription.startDate,
      endDate: subscription.endDate,
      autoRenew: subscription.autoRenew,
      nextRenewalOverride: subscription.nextRenewalOverride
    }, options);
    return single ? [single] : [];
  }

  function latestPeriod(subscription) {
    const periods = subscriptionPeriods(subscription);
    return periods.length > 0 ? periods[periods.length - 1] : null;
  }

  function firstStartDate(subscription) {
    const periods = subscriptionPeriods(subscription);
    return periods.length > 0 ? periods[0].startDate : '';
  }

  // When a scheduled record starts: its first plan after today, which for a
  // resumption is not the record's first plan.
  function scheduledStartDate(subscription, today = todayString()) {
    return subscriptionPeriods(subscription).find((period) => period.startDate > today)?.startDate || '';
  }

  // The boundary where a single period's charges stop for good, or '' while it
  // still renews. Coverage runs [startDate, stop) and the renewal falling on
  // `stop` is the one that does not happen.
  function periodCoverageStopDate(period) {
    if (!period) return '';
    const endDate = normalizeDateField(period.endDate);
    if (endDate) return endDate;
    if (period.autoRenew !== false) return '';
    const anchor = parseDate(period.startDate);
    return anchor ? formatDate(addMonthsAnchored(anchor, intervalMonths(period))) : '';
  }

  function firstAnchorOnOrAfter(anchor, step, todayParts, today) {
    const monthsElapsed = ((todayParts.year - anchor.year) * 12) + (todayParts.month - anchor.month);
    let periods = Math.max(0, Math.floor(monthsElapsed / step));
    let candidate = formatDate(addMonthsAnchored(anchor, periods * step));
    while (candidate < today) {
      periods += 1;
      candidate = formatDate(addMonthsAnchored(anchor, periods * step));
    }
    while (periods > 0) {
      const previous = formatDate(addMonthsAnchored(anchor, (periods - 1) * step));
      if (previous < today) break;
      periods -= 1;
      candidate = previous;
    }
    return candidate;
  }

  function periodScheduledRenewalDate(period, today = todayString()) {
    if (!period) return '';
    const todayParts = parseDate(today);
    const schedule = periodSchedule(period);
    if (!todayParts || !schedule) return '';
    if (schedule.overrideAnchor) {
      const override = normalizeDateField(period.nextRenewalOverride);
      if (override && today <= override) {
        for (let index = 0; index < schedule.replaced; index += 1) {
          const charge = schedule.chargeAt(index);
          if (charge >= today) return charge;
        }
        return override;
      }
      return firstAnchorOnOrAfter(schedule.overrideAnchor, schedule.step, todayParts, today);
    }
    return firstAnchorOnOrAfter(schedule.anchor, schedule.step, todayParts, today);
  }

  function activePeriod(subscription, today = todayString()) {
    return activePeriodOf(subscriptionPeriods(subscription), today);
  }

  // The plan a record is on: the running one, else the next to start, else the
  // last it had. A record's top-level fields mirror its latest plan, which a
  // scheduled switch has not reached yet, so displays read this instead.
  function currentPeriod(subscription, today = todayString()) {
    const periods = subscriptionPeriods(subscription);
    return activePeriodOf(periods, today) || periods.find((period) => period.startDate > today) || periods[periods.length - 1] || null;
  }

  // The plan that takes over on the day `period` stops, if one does: a switch,
  // not an end. Its first payment is the record's next one after the old
  // plan's last renewal.
  function successorOf(periods, period) {
    const stop = periodCoverageStopDate(period);
    return stop ? periods.find((next) => next !== period && next.startDate === stop) || null : null;
  }

  function handoverRenewalDate(period, successor, today) {
    const renewal = periodScheduledRenewalDate(period, today);
    return renewal && renewal < successor.startDate ? renewal : successor.startDate;
  }

  // Takes the periods already in hand: a raw period without an id is given a
  // fresh one on every normalization, so matching against a second pass fails.
  function activePeriodOf(periods, today) {
    for (let i = periods.length - 1; i >= 0; i -= 1) {
      const period = periods[i];
      if (period.startDate > today) continue;
      const stop = periodCoverageStopDate(period);
      if (!stop || stop > today) return period;
    }
    return null;
  }

  // The next payment on the billed schedule, as the calendar has it, or ''
  // when none is left. Unlike the coverage end, a plan cancelled for later
  // still names its next charge before then.
  function nextChargeDate(subscription, today = todayString()) {
    const todayParts = parseDate(today);
    const periods = subscriptionPeriods(subscription);
    if (!todayParts || periods.length === 0) return '';
    // One more month than the record's longest cycle always reaches a renewal;
    // a plan that starts later bills on its start, and a moved renewal on its
    // moved date.
    let until = formatDate(addMonthsAnchored(todayParts, Math.max(...periods.map(intervalMonths)) + 1));
    for (const period of periods) {
      const override = normalizeDateField(period.nextRenewalOverride);
      for (const date of [period.startDate, override]) if (date && date > until) until = date;
    }
    return chargesBetween([subscription], today, until, today)
      .find((event) => event.kind === 'charge' && event.amountMinor > 0)?.date || '';
  }

  // The next charge, which only exists while the latest/active period renews.
  // Deliberately does not consult `endDate` when `autoRenew !== false`, matching
  // the shared business-data accounting contract.
  function nextRenewalDate(subscription, today = todayString()) {
    if (isTopUp(subscription)) return '';
    const periods = subscriptionPeriods(subscription);
    const target = activePeriodOf(periods, today) || periods[periods.length - 1];
    if (!target) return '';
    const successor = successorOf(periods, target);
    if (successor) return handoverRenewalDate(target, successor, today);
    if (target.autoRenew === false) return '';
    return periodScheduledRenewalDate(target, today);
  }

  function coverageStopDate(subscription) {
    if (isTopUp(subscription)) return '';
    return periodCoverageStopDate(latestPeriod(subscription));
  }

  // How long the current money lasts: the stop date once there is one, and the
  // next renewal while the plan keeps going.
  function coverageEndDate(subscription, today = todayString()) {
    if (isTopUp(subscription)) return '';
    const periods = subscriptionPeriods(subscription);
    const target = activePeriodOf(periods, today) || periods[periods.length - 1];
    if (!target) return '';
    const successor = successorOf(periods, target);
    if (successor) return handoverRenewalDate(target, successor, today);
    return periodCoverageStopDate(target) || periodScheduledRenewalDate(target, today);
  }

  function daysUntilRenewal(subscription, today = todayString()) {
    const target = coverageEndDate(subscription, today);
    return target ? daysBetween(today, target) : null;
  }

  // A moved renewal a stopping plan keeps: one paid before the stop, which
  // stays in its history. One on or after the stop never happened.
  function paidOverride(period, stop) {
    const override = normalizeDateField(period?.nextRenewalOverride);
    return override && stop && override < stop ? override : null;
  }

  // The renewal a moved date stands in for: the period's own renewal nearest
  // it (the earlier on a tie), or 0 when there is no move. Read from the dates
  // alone, never from `today`, so the schedule never shifts overnight: from
  // this index onward the moved date becomes the new billing cycle anchor
  // (matching Stripe's billing_cycle_anchor, Apple and Google Play).
  function movedRenewalIndex(period) {
    const override = normalizeDateField(period?.nextRenewalOverride);
    const anchor = parseDate(period?.startDate);
    if (!override || !anchor || override <= period.startDate) return 0;
    // A plan with a coverage stop counts a move only before its explicit stop;
    // a single non-renewing cycle (no endDate) never bills a second charge.
    const stop = periodCoverageStopDate(period);
    if (stop && (!normalizeDateField(period.endDate) || !paidOverride(period, stop))) return 0;
    const step = intervalMonths(period);
    let index = 1;
    while (index < 1200 && formatDate(addMonthsAnchored(anchor, (index + 1) * step)) <= override) index += 1;
    const before = formatDate(addMonthsAnchored(anchor, index * step));
    if (before > override) return index;
    const after = formatDate(addMonthsAnchored(anchor, (index + 1) * step));
    return /** @type {number} */ (daysBetween(before, override)) <= /** @type {number} */ (daysBetween(override, after)) ? index : index + 1;
  }

  // One deterministic charge schedule for a period, independent of `today`.
  // Paid totals, cashflow, the calendar, the cycle ring and next-renewal
  // projections all read this single sequence.
  function periodSchedule(period) {
    const anchor = parseDate(period?.startDate);
    if (!anchor) return null;
    const step = intervalMonths(period);
    const stop = periodCoverageStopDate(period);
    const replaced = movedRenewalIndex(period);
    const overrideAnchor = replaced ? parseDate(period.nextRenewalOverride) : null;
    /** @param {number} index */
    const chargeAt = (index) => formatDate(
      overrideAnchor && index >= replaced
        ? addMonthsAnchored(overrideAnchor, (index - replaced) * step)
        : addMonthsAnchored(anchor, index * step)
    );
    return { anchor, step, stop, replaced, overrideAnchor, chargeAt };
  }

  // Charge dates a single period has billed up through `asOf`: the one
  // schedule that paid totals, cashflow and the calendar all read.
  function periodChargeDates(period, asOf = todayString()) {
    if (!period || !parseDate(asOf)) return [];
    const schedule = periodSchedule(period);
    if (!schedule || period.startDate > asOf) return [];
    const dates = [];
    for (let index = 0; index < 1200; index += 1) {
      const charge = schedule.chargeAt(index);
      if (charge > asOf || (schedule.stop && charge >= schedule.stop)) break;
      dates.push(charge);
    }
    return dates;
  }

  function periodElapsedCharges(period, today = todayString()) {
    return periodChargeDates(period, today).length;
  }

  function elapsedPeriods(subscription, today = todayString()) {
    if (isTopUp(subscription)) return 0;
    return subscriptionPeriods(subscription)
      .reduce((total, period) => total + periodElapsedCharges(period, today), 0);
  }

  function paidToDateMinor(subscription, today = todayString()) {
    if (isTopUp(subscription)) return 0;
    return subscriptionPeriods(subscription)
      .reduce((total, period) => total + (normalizeAmountMinor(period.amountMinor) * periodElapsedCharges(period, today)), 0);
  }

  function paidToDateUsd(subscription, currencyApi, today = todayString()) {
    if (isTopUp(subscription)) {
      return amountUsd({ amountMinor: topUpTotalMinor(subscription), currency: subscription?.currency }, currencyApi);
    }
    return subscriptionPeriods(subscription).reduce((total, period) => {
      const charges = periodElapsedCharges(period, today);
      if (charges <= 0) return total;
      return total + amountUsd({ amountMinor: period.amountMinor * charges, currency: period.currency }, currencyApi);
    }, 0);
  }

  function hasMixedPeriodCurrencies(subscription) {
    const periods = subscriptionPeriods(subscription);
    if (periods.length <= 1) return false;
    const first = periods[0].currency;
    return periods.some((period) => period.currency !== first);
  }

  function subscribedDays(subscription, today = todayString()) {
    if (isTopUp(subscription)) return 0;
    let total = 0;
    for (const period of subscriptionPeriods(subscription)) {
      if (period.startDate > today) continue;
      const stop = periodCoverageStopDate(period);
      const end = stop && stop < today ? stop : today;
      const days = daysBetween(period.startDate, end);
      if (days !== null && days > 0) total += days;
    }
    return total;
  }

  function periodWholeMonths(period, asOf) {
    const anchor = parseDate(period?.startDate);
    const endParts = parseDate(asOf);
    if (!anchor || !endParts) return 0;
    let months = ((endParts.year - anchor.year) * 12) + (endParts.month - anchor.month);
    if (endParts.day < anchor.day) months -= 1;
    return Math.max(0, months);
  }

  // Whole months of active coverage across all periods (skipping cancelled gaps).
  function subscribedMonths(subscription, today = todayString()) {
    if (isTopUp(subscription)) return 0;
    const periods = subscriptionPeriods(subscription);
    if (periods.length === 0) return 0;
    if (periods.length === 1) {
      const stop = periodCoverageStopDate(periods[0]);
      return periodWholeMonths(periods[0], stop && stop < today ? stop : today);
    }
    let wholeMonths = 0;
    let leftoverDays = 0;
    for (const period of periods) {
      if (period.startDate > today) continue;
      const stop = periodCoverageStopDate(period);
      const end = stop && stop < today ? stop : today;
      if (end <= period.startDate) continue;
      const months = periodWholeMonths(period, end);
      wholeMonths += months;
      const afterMonths = formatDate(addMonthsAnchored(parseDate(period.startDate), months));
      const rem = daysBetween(afterMonths, end);
      if (rem !== null && rem > 0) leftoverDays += rem;
    }
    return wholeMonths + Math.floor(leftoverDays / 30);
  }

  // Subscription lifecycle status as of `today`.
  function subscriptionStatus(subscription, today = todayString()) {
    if (isTopUp(subscription)) return 'topup';
    const periods = subscriptionPeriods(subscription);
    const latest = periods[periods.length - 1];
    if (!latest) return 'ended';
    const active = activePeriodOf(periods, today);
    if (active) {
      if (successorOf(periods, active)) return 'active';
      const stop = periodCoverageStopDate(active);
      return stop || active.autoRenew === false ? 'cancelling' : 'active';
    }
    if (latest.startDate > today) return 'scheduled';
    return 'ended';
  }

  // Progress through the current billing cycle for an active/cancelling plan.
  function currentCycleProgress(subscription, today = todayString()) {
    if (isTopUp(subscription)) return null;
    const active = activePeriod(subscription, today);
    if (!active) return null;
    if (!parseDate(active.startDate)) return null;
    const stop = periodCoverageStopDate(active);
    const nextBoundary = periodScheduledRenewalDate(active, today);
    let cycleEnd = stop && (!nextBoundary || stop <= nextBoundary) ? stop : nextBoundary;
    if (!cycleEnd) return null;

    // The cycle started on the latest payment, read off the same schedule as
    // the calendar, so a renewal a move replaced does not restart it.
    const todayParts = parseDate(today);
    if (!todayParts) return null;
    const charges = periodChargeDates(active, today);
    const cycleStart = charges[charges.length - 1];
    if (!cycleStart) return null;
    if (cycleEnd === today) {
      // Paid today: the cycle runs to the next scheduled payment.
      cycleEnd = periodScheduledRenewalDate(active, formatDate(shiftDays(todayParts, 1)));
      if (stop && stop < cycleEnd) cycleEnd = stop;
    }
    const totalDays = daysBetween(cycleStart, cycleEnd);
    const elapsedDays = daysBetween(cycleStart, today);
    if (totalDays === null || totalDays <= 0 || elapsedDays === null) return null;
    const clampedElapsed = Math.max(0, Math.min(totalDays, elapsedDays));
    return {
      cycleStart,
      cycleEnd,
      elapsedDays: clampedElapsed,
      totalDays,
      percent: Math.round((clampedElapsed / totalDays) * 100)
    };
  }

  // ---------------------------------------------------------------------------
  // Plan history editing
  //
  // An editor holds a record's plans as drafts: an earlier plan may leave its
  // end blank, meaning it ran until the next plan began (Plus until the switch
  // to Pro). Only the latest plan renews or carries a next-charge override.
  // ---------------------------------------------------------------------------

  function sortPeriodDrafts(drafts) {
    return [...drafts].sort((a, b) => (a.startDate === b.startDate ? 0 : (a.startDate < b.startDate ? -1 : 1)));
  }

  // A record's plans as an editor holds them: an earlier plan that ran into
  // the next one keeps no end of its own, so moving the next start moves it.
  function periodDrafts(subscription) {
    const periods = subscriptionPeriods(subscription);
    return periods.map((period, index) => {
      const next = periods[index + 1];
      if (!next) return { ...period };
      const stop = periodCoverageStopDate(period);
      return { ...period, autoRenew: false, nextRenewalOverride: paidOverride(period, stop || next.startDate), endDate: stop && stop !== next.startDate ? stop : null };
    });
  }

  // Drafts in date order, finished for saving: an earlier plan stops where it
  // was said to stop or, left open, where the next one starts.
  function settlePeriodDrafts(drafts) {
    const sorted = sortPeriodDrafts(drafts);
    return sorted.map((period, index) => {
      const next = sorted[index + 1];
      if (!next) return { ...period };
      const endDate = normalizeDateField(period.endDate) || next.startDate;
      return { ...period, autoRenew: false, endDate, nextRenewalOverride: paidOverride(period, endDate) };
    });
  }

  // The first draft that cannot be saved, as { id, code }, or null. Codes:
  // amount, wholeAmount, startDate, futureDate, sameStart, endDate (an end on or
  // before its own start), overlap (an end after the next plan began) and
  // renewalDate (an override on or before the start).
  function periodDraftError(drafts, options = {}) {
    const today = options.today || todayString();
    const currencyApi = options.currencyApi;
    const sorted = sortPeriodDrafts(drafts);
    for (let index = 0; index < sorted.length; index += 1) {
      const period = sorted[index];
      const next = sorted[index + 1];
      const fail = (code) => ({ id: period.id, code });
      if (!hasAmountMinor(period.amountMinor)) return fail('amount');
      if (currencyApi?.currencyFractionDigits?.(period.currency) === 0 && period.amountMinor % 100 !== 0) return fail('wholeAmount');
      if (!isDateString(period.startDate)) return fail('startDate');
      if (period.startDate > today) return fail('futureDate');
      if (next && next.startDate === period.startDate) return fail('sameStart');
      const end = normalizeDateField(period.endDate);
      if (end && end <= period.startDate) return fail('endDate');
      if (end && next && end > next.startDate) return fail('overlap');
      const override = next ? '' : normalizeDateField(period.nextRenewalOverride);
      if (override && override <= period.startDate) return fail('renewalDate');
    }
    return null;
  }

  // A fresh draft next to an existing plan. A later plan starts today; an
  // earlier one ends where the first plan begins and starts a cycle before it.
  function newPeriodDraft(neighbour, position, today = todayString()) {
    const base = {
      id: `per_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      planName: '',
      amountMinor: null,
      currency: neighbour?.currency || 'USD',
      interval: normalizeInterval(neighbour?.interval),
      intervalCount: normalizeIntervalCount(neighbour?.intervalCount),
      autoRenew: position !== 'earlier',
      nextRenewalOverride: null,
      endDate: null
    };
    if (position === 'earlier' && neighbour) {
      const anchor = parseDate(neighbour.startDate);
      const start = anchor ? formatDate(addMonthsAnchored(anchor, -intervalMonths(base))) : today;
      return { ...base, startDate: start < today ? start : today };
    }
    return { ...base, startDate: today };
  }

  // ---------------------------------------------------------------------------
  // Money
  // ---------------------------------------------------------------------------

  function amountUnits(subscription) {
    return normalizeAmountMinor(subscription?.amountMinor) / 100;
  }

  // currency.js only converts USD → X, so the inverse divides by the same active
  // rate. Kept here rather than inlined at call sites so every subscription
  // total goes through one conversion path.
  function amountUsd(subscription, currencyApi) {
    const units = amountUnits(subscription);
    const code = normalizeSubscriptionCurrency(subscription?.currency, currencyApi);
    if (code === 'USD' || !currencyApi?.convertUsd) return units;
    const oneUnitInCurrency = currencyApi.convertUsd(1, code);
    return oneUnitInCurrency > 0 ? units / oneUnitInCurrency : units;
  }

  // Move money between two of the display currencies. currency.js only converts
  // USD → X, so anything else is two hops through USD. A ledger is kept in the
  // user's own currency while a provider reports its balance in whatever it
  // bills in; subtracting one from the other unconverted is what would make a
  // "runs out on" date meaningless.
  function convertMinor(amountMinor, fromCurrency, toCurrency, currencyApi) {
    const usd = amountUsd({ amountMinor, currency: fromCurrency }, currencyApi);
    const target = normalizeSubscriptionCurrency(toCurrency, currencyApi);
    if (target === 'USD' || !currencyApi?.convertUsd) return Math.round(usd * 100);
    return Math.round(currencyApi.convertUsd(usd, target) * 100);
  }

  // ---------------------------------------------------------------------------
  // Top-up ledger
  // ---------------------------------------------------------------------------

  function topUpEntries(record) {
    return normalizeTopUps(record?.topUps);
  }

  function lastTopUp(record) {
    return topUpEntries(record)[0] || null;
  }

  function firstTopUpDate(record) {
    const entries = topUpEntries(record);
    return entries.length > 0 ? entries[entries.length - 1].date : '';
  }

  function topUpTotalMinor(record) {
    return topUpEntries(record).reduce((total, entry) => total + entry.amountMinor, 0);
  }

  function hasCreditConversion(record) {
    return topUpEntries(record).some((entry) => entry.creditAmountMinor !== null);
  }

  // Effective credited balance poured into the account, in `targetCurrency`.
  // Entries without an explicit credit amount default 1:1 to what was paid.
  function topUpCreditTotalInCurrency(record, targetCurrency, currencyApi) {
    const target = normalizeSubscriptionCurrency(targetCurrency || record?.currency, currencyApi);
    let totalMinor = 0;
    for (const entry of topUpEntries(record)) {
      const creditedMinor = entry.creditAmountMinor !== null ? entry.creditAmountMinor : entry.amountMinor;
      const creditedCurrency = entry.creditAmountMinor !== null && entry.creditCurrency
        ? entry.creditCurrency
        : record?.currency;
      totalMinor += convertMinor(creditedMinor, creditedCurrency, target, currencyApi);
    }
    return totalMinor / 100;
  }

  // Everything put in during the calendar month `today` falls in. Calendar month
  // on purpose: this is the figure compared against a month's usage cost, and a
  // trailing window would compare two different spans.
  function topUpMonthMinor(record, today = todayString()) {
    const month = cleanText(today).slice(0, 7);
    return topUpEntries(record)
      .filter((entry) => entry.date.slice(0, 7) === month)
      .reduce((total, entry) => total + entry.amountMinor, 0);
  }

  // Every record reduced to a common monthly figure so mixed shapes can be
  // summed. A yearly plan is shown as its yearly price in the tooltip; only the
  // aggregate normalizes. A ledger contributes what it actually took this month,
  // which is the same question asked of a subscription: what is this costing me
  // this month.
  function monthlyAmountUsd(subscription, currencyApi, today = todayString()) {
    if (isTopUp(subscription)) {
      return amountUsd(
        { amountMinor: topUpMonthMinor(subscription, today), currency: subscription?.currency },
        currencyApi
      );
    }
    const target = activePeriod(subscription, today) || latestPeriod(subscription);
    if (!target) return 0;
    const months = intervalMonths(target);
    return months > 0 ? amountUsd(target, currencyApi) / months : 0;
  }

  // What is still being paid for. A plan whose coverage has run out costs
  // nothing this month, so it drops out of every total while its record stays on
  // the list as history.
  function activeSubscriptions(subscriptions, today = todayString()) {
    // A plan that has not started yet is not being paid for either.
    return (subscriptions || []).filter((subscription) => isTopUp(subscription) || activePeriod(subscription, today) !== null);
  }

  function monthlyTotalUsd(subscriptions, currencyApi, today = todayString()) {
    return activeSubscriptions(subscriptions, today)
      .reduce((total, subscription) => total + monthlyAmountUsd(subscription, currencyApi, today), 0);
  }

  // Reconstructs calendar-month spend history (oldest -> newest) across
  // `monthsCount` months ending in `today`'s calendar month. Cancelled gaps
  // drop to 0, upgrades step up on their effective month, yearly plans amortize
  // across active months while also reporting exact cashflow charges.
  function monthlySpendHistory(subscriptions, currencyApi, monthsCount = 6, today = todayString()) {
    const count = Math.max(1, Math.min(120, Math.round(Number(monthsCount) || 6)));
    const todayParts = parseDate(today);
    if (!todayParts) return [];
    const list = Array.isArray(subscriptions) ? subscriptions : [];
    const buckets = [];
    for (let offset = count - 1; offset >= 0; offset -= 1) {
      const anchor = addMonthsAnchored({ year: todayParts.year, month: todayParts.month, day: 1 }, -offset);
      const ym = `${anchor.year}-${pad2(anchor.month)}`;
      const monthStart = `${ym}-01`;
      const monthEnd = `${ym}-${pad2(daysInMonth(anchor.year, anchor.month))}`;
      const effectiveEnd = monthEnd > today ? today : monthEnd;
      let recurringUsd = 0;
      let topUpUsd = 0;
      let cashflowUsd = 0;
      const byProvider = {};
      const addProvider = (key, usd) => {
        if (usd <= 0) return;
        byProvider[key] = (byProvider[key] || 0) + usd;
      };

      for (const sub of list) {
        const providerKey = isCustomProvider(sub?.provider)
          ? `custom:${cleanText(sub?.customName) || sub?.id || 'custom'}`
          : cleanText(sub?.provider).toLowerCase();
        if (isTopUp(sub)) {
          for (const entry of topUpEntries(sub)) {
            if (entry.date.slice(0, 7) !== ym) continue;
            const usd = amountUsd({ amountMinor: entry.amountMinor, currency: sub.currency }, currencyApi);
            topUpUsd += usd;
            cashflowUsd += usd;
            addProvider(providerKey, usd);
          }
          continue;
        }
        const periods = subscriptionPeriods(sub);
        // For recurring amortized spend, pick the latest period active during
        // this month (handles mid-month upgrades without double-counting).
        let activeInMonth = null;
        for (const period of periods) {
          if (period.startDate > effectiveEnd) continue;
          const stop = periodCoverageStopDate(period);
          if (stop && stop <= monthStart) continue;
          activeInMonth = period;
          // Exact cashflow charges landing in this month, on the schedule as
          // it stands today, which is the one the calendar shows.
          for (const chargeDate of periodChargeDates(period, today)) {
            if (chargeDate.slice(0, 7) === ym) {
              cashflowUsd += amountUsd(period, currencyApi);
            }
          }
        }
        if (activeInMonth) {
          const months = intervalMonths(activeInMonth);
          const usd = months > 0 ? amountUsd(activeInMonth, currencyApi) / months : 0;
          recurringUsd += usd;
          addProvider(providerKey, usd);
        }
      }
      buckets.push({
        month: ym,
        recurringUsd,
        topUpUsd,
        totalUsd: recurringUsd + topUpUsd,
        cashflowUsd,
        byProvider
      });
    }
    return buckets;
  }

  // ---------------------------------------------------------------------------
  // Account binding
  //
  // `accountKey` is a stable identifier for only some providers. For anything
  // keyed on the credential itself — openrouter hashes the API key, qoder and
  // opencode hash the cookie, grok and kimi hash the token — it is really a
  // credential fingerprint, and re-pasting an expired cookie changes it. Those
  // are exactly the providers whose credentials rotate most often, so binding on
  // accountKey alone would orphan a subscription every time.
  //
  // So match through a ladder and write the current key back on a hit.
  // ---------------------------------------------------------------------------

  function providerAccounts(providers, providerId) {
    const id = cleanText(providerId).toLowerCase();
    return (providers || []).filter((provider) => cleanText(provider?.provider).toLowerCase() === id);
  }

  function accountIdentityKeys(account) {
    return new Set([
      account?.accountKey,
      account?.webAccountKey,
      ...(Array.isArray(account?.accountKeyAliases) ? account.accountKeyAliases : [])
    ].map(cleanText).filter(Boolean));
  }

  function matchProviderAccount(subscription, providers) {
    if (!isBoundSubscription(subscription)) return null;
    const accounts = providerAccounts(providers, subscription?.provider);
    if (accounts.length === 0) return null;
    const binding = normalizeBinding(subscription?.binding);
    const provider = cleanText(subscription?.provider).toLowerCase();
    const isDevin = provider === 'devin';
    const isAntigravity = provider === 'antigravity';

    // Exact identifiers first. A key that has rotated simply fails to match and
    // falls through to the rungs below, so the healing this ladder exists for is
    // unaffected — but while a precise identifier is available it has to win, or
    // two accounts sharing a profile name bind to whichever happens to be first.
    if (binding.accountKey) {
      const byKey = accounts.find((account) => accountIdentityKeys(account).has(binding.accountKey));
      if (byKey) return byKey;
      // WorkBuddy's realm/user/enterprise key is a stable context identity.
      // Missing credentials cannot rotate it into a sibling's identity, so a
      // saved key never heals through email/name or sole-account fallback.
      if (subscription?.provider === 'workbuddy') return null;
    }
    // The same Devin login can belong to multiple quota organizations.
    if (binding.accountEmail && !isDevin) {
      const byEmail = accounts.find(
        (account) => cleanText(account?.accountEmail || account?.email).toLowerCase() === binding.accountEmail
      );
      if (byEmail) return byEmail;
    }
    // Antigravity's account keys and emails identify an account (or a device's
    // CLI slot). A different sole account cannot stand in for that binding.
    if (isAntigravity && (binding.accountKey || binding.accountEmail)) return null;
    // A named profile is the user's own label for the account, so it survives
    // credential changes that every hashed key does not — but only when it names
    // exactly one account. Two profiles called "work" is a real ambiguity, and
    // guessing puts the cost on the wrong row; returning nothing surfaces the
    // rebind prompt, which asks the one person who knows.
    if (binding.profileName) {
      const named = accounts.filter((account) => cleanText(account?.accountName) === binding.profileName);
      if (named.length === 1) return named[0];
      if (isDevin || isAntigravity) return null;
    }
    // Nothing matched, but the provider has exactly one account, so there is no
    // ambiguity about what the user meant. This is the case that silently heals
    // a re-pasted cookie.
    return accounts.length === 1 ? accounts[0] : null;
  }

  function bindingFromAccount(account) {
    return normalizeBinding({
      profileName: account?.accountName,
      accountKey: account?.accountKey,
      accountEmail: account?.accountEmail || account?.email
    });
  }

  // True only when the provider is present with several accounts and none of
  // them match — the one case where the user genuinely has to choose. A provider
  // that is simply not configured right now is not an orphan; the subscription
  // is kept and re-binds as soon as the account reappears. Explicitly unbound
  // records never trigger rebinding.
  function needsRebinding(subscription, providers) {
    if (!isBoundSubscription(subscription)) return false;
    const accounts = providerAccounts(providers, subscription?.provider);
    if (accounts.length <= 1) return false;
    return matchProviderAccount(subscription, providers) === null;
  }

  // ---------------------------------------------------------------------------
  // Balance accounts
  // ---------------------------------------------------------------------------

  // True only when an account's ENTIRE quota is money, which is what makes it a
  // top-up rather than a subscription.
  //
  // Carrying a credits window is not enough: Claude Pro reports session and
  // weekly quotas plus a prepaid balance for overflow usage, and z.ai bills API
  // credits alongside a coding plan. Those are subscriptions that happen to have
  // a balance attached, and treating them as balance accounts would hide the
  // very accounts most people want to record.
  //
  // `metric` is the wire marker owned by limits/balanceDisplay.js — 'credits' is
  // remaining money, 'spend' is money already used, and a window with neither is
  // a real percentage quota.
  function isBalanceOnlyAccount(provider) {
    const windows = Array.isArray(provider?.windows) ? provider.windows : [];
    if (!windows.some((window) => window?.metric === 'credits')) return false;
    return !windows.some((window) => window?.metric !== 'credits' && window?.metric !== 'spend');
  }

  // ---------------------------------------------------------------------------
  // Provider rollup
  //
  // tokscale reads local transcripts, which record which CLIENT produced the
  // tokens but never which signed-in ACCOUNT did. Three Codex logins all land in
  // month.clientCosts['codex'] as one figure, and switching accounts mid-month
  // is invisible.
  //
  // So a value multiple must never be shown per account: three accounts would
  // each claim the whole usage, counting it three times. Aggregate to the
  // provider — the granularity the usage data actually has — and label it.
  // ---------------------------------------------------------------------------

  // A custom service is its own group per name, so "Midjourney" and
  // "Perplexity" never fold into one "Custom" row.
  function serviceGroupKey(subscription) {
    const provider = cleanText(subscription?.provider).toLowerCase();
    if (!isCustomProvider(provider)) return provider;
    return `${CUSTOM_PROVIDER_ID}:${cleanText(subscription?.customName).toLowerCase()}`;
  }

  // Records a group lists first: running plans, then ledgers, then plans that
  // are winding down or scheduled, and finished history last.
  const RECORD_STATUS_RANK = { active: 0, topup: 1, cancelling: 2, scheduled: 3, ended: 4 };

  // Every surface lists subscriptions by service, with each account's records
  // under it. Groups are ordered by what they cost a month, so the service that
  // matters most leads; a group whose every plan has ended sinks to the end.
  function groupSubscriptionsByService(subscriptions, currencyApi, today = todayString()) {
    const groups = new Map();
    for (const subscription of subscriptions || []) {
      const key = serviceGroupKey(subscription);
      if (!key) continue;
      let group = groups.get(key);
      if (!group) {
        group = {
          key,
          provider: cleanText(subscription.provider).toLowerCase(),
          records: [],
          monthlyUsd: 0,
          activeCount: 0,
          topUpCount: 0,
          endedCount: 0
        };
        groups.set(key, group);
      }
      const status = subscriptionStatus(subscription, today);
      const monthlyUsd = status === 'ended' || status === 'scheduled'
        ? 0
        : monthlyAmountUsd(subscription, currencyApi, today);
      group.records.push({ subscription, status, monthlyUsd });
      group.monthlyUsd += monthlyUsd;
      if (status === 'topup') group.topUpCount += 1;
      else if (status === 'ended') group.endedCount += 1;
      else group.activeCount += 1;
    }
    const list = [...groups.values()];
    for (const group of list) {
      group.records.sort((a, b) => (RECORD_STATUS_RANK[a.status] - RECORD_STATUS_RANK[b.status])
        || (b.monthlyUsd - a.monthlyUsd));
      group.ended = group.activeCount === 0 && group.topUpCount === 0;
    }
    return list.sort((a, b) => (Number(a.ended) - Number(b.ended)) || (b.monthlyUsd - a.monthlyUsd)
      || (b.activeCount + b.topUpCount) - (a.activeCount + a.topUpCount)
      || a.key.localeCompare(b.key));
  }

  // The charges coming due within `horizonDays`, soonest first: each record's
  // next payment, read off the same schedule as the calendar (a plan's first
  // payment, the renewals before a scheduled switch). A record with no payment
  // left in that time but a last day in it is listed on that day, flagged
  // `ends`, because that date is just as much something to act on.
  function upcomingCharges(subscriptions, today = todayString(), horizonDays = 30) {
    const todayParts = parseDate(today);
    if (!todayParts) return [];
    const until = formatDate(shiftDays(todayParts, horizonDays));
    /** @type {Map<any, any>} */
    const next = new Map();
    for (const event of chargesBetween((subscriptions || []).filter((record) => !isTopUp(record)), today, until, today)) {
      if (event.kind !== 'charge' && event.kind !== 'ends') continue;
      // A free cycle is not a payment to plan for; the paid one after it is.
      if (event.kind === 'charge' && !(event.amountMinor > 0)) continue;
      const held = next.get(event.subscription);
      if (held && (held.kind === 'charge' || event.kind === 'ends')) continue;
      next.set(event.subscription, event);
    }
    return [...next.values()].map((event) => ({
      subscription: event.subscription,
      date: event.date,
      days: /** @type {number} */ (daysBetween(today, event.date)),
      ends: event.kind === 'ends',
      amountMinor: event.kind === 'ends' ? 0 : event.amountMinor,
      currency: event.currency,
      planName: event.planName || ''
    })).sort((a, b) => a.days - b.days || serviceGroupKey(a.subscription).localeCompare(serviceGroupKey(b.subscription)));
  }

  // What every charge due within `horizonDays` adds up to, in USD: a plan that
  // bills twice in that time counts twice, though the list shows its next one.
  function upcomingChargesUsd(subscriptions, currencyApi, today = todayString(), horizonDays = 30) {
    const todayParts = parseDate(today);
    if (!todayParts) return 0;
    const until = formatDate(shiftDays(todayParts, horizonDays));
    return chargesBetween((subscriptions || []).filter((record) => !isTopUp(record)), today, until, today)
      .reduce((total, event) => total + (event.kind === 'charge' ? amountUsd(event, currencyApi) : 0), 0);
  }

  // Every dated money event between `from` and `to` (inclusive), for a calendar
  // or a timeline: charges already billed, charges still to come, the day a plan
  // that will not renew runs out, and top-ups as they were entered. Past charges
  // follow each period's own schedule; the next one honours a renewal override,
  // and later ones step from it.
  function chargesBetween(subscriptions, from, to, today = todayString()) {
    const events = [];
    if (!parseDate(from) || !parseDate(to) || from > to) return events;
    for (const subscription of subscriptions || []) {
      if (isTopUp(subscription)) {
        for (const entry of topUpEntries(subscription)) {
          if (entry.date < from || entry.date > to) continue;
          events.push({ subscription, date: entry.date, kind: 'topup', amountMinor: entry.amountMinor, currency: subscription.currency, projected: false });
        }
        continue;
      }
      const periods = subscriptionPeriods(subscription);
      const active = activePeriodOf(periods, today);
      for (const period of periods) {
        const schedule = periodSchedule(period);
        if (!schedule) continue;
        const { stop, chargeAt } = schedule;
        // Each charge names the plan it bills, not the record's latest one.
        const amount = { amountMinor: normalizeAmountMinor(period.amountMinor), currency: period.currency, planName: period.planName };
        // Historical periods only report charges already billed; the running
        // period and any scheduled future period also project upcoming ones.
        const project = period === active || period.startDate > today;
        const limit = project ? to : (to < today ? to : today);
        for (let index = 0; index < 1200; index += 1) {
          const charge = chargeAt(index);
          if (charge > limit || (stop && charge >= stop)) break;
          if (charge >= from) {
            events.push({ subscription, date: charge, kind: 'charge', ...amount, projected: charge > today });
          }
        }
        // A plan handing over to the next one has not ended.
        if (project && stop && stop > today && stop >= from && stop <= to && !successorOf(periods, period)) {
          events.push({ subscription, date: stop, kind: 'ends', amountMinor: 0, currency: period.currency, planName: period.planName, projected: true });
        }
      }
    }
    return events.sort((a, b) => a.date.localeCompare(b.date) || serviceGroupKey(a.subscription).localeCompare(serviceGroupKey(b.subscription)));
  }

  // What has actually gone out between two dates — each billed charge and each
  // top-up — in USD, in total and per service group. "This year" and "paid to
  // date" are both this with a different `from`.
  function paidBetween(subscriptions, currencyApi, from, to, today = todayString()) {
    const byGroup = {};
    let totalUsd = 0;
    let count = 0;
    for (const event of chargesBetween(subscriptions, from, to, today)) {
      if (event.projected || event.kind === 'ends') continue;
      const usd = amountUsd(event, currencyApi);
      if (!(usd > 0)) continue;
      const key = serviceGroupKey(event.subscription);
      byGroup[key] = (byGroup[key] || 0) + usd;
      totalUsd += usd;
      count += 1;
    }
    return { totalUsd, count, byGroup };
  }

  // The day the first money went out: where "paid to date" starts counting. A
  // free plan (a student or open-source seat) started earlier, a paid plan
  // replaced on its very start day before billing, or a future start beyond
  // `today` (when provided) is not a payment yet.
  function firstPaidDate(subscriptions, today = '') {
    let first = '';
    for (const subscription of subscriptions || []) {
      const dates = isTopUp(subscription)
        ? topUpEntries(subscription)
          .filter((entry) => entry.amountMinor > 0 && (!today || entry.date <= today))
          .map((entry) => entry.date)
        : subscriptionPeriods(subscription)
          .filter((period) => {
            if (normalizeAmountMinor(period.amountMinor) <= 0) return false;
            if (today && period.startDate > today) return false;
            const stop = periodCoverageStopDate(period);
            return !stop || stop > period.startDate;
          })
          .map((period) => period.startDate);
      for (const date of dates) if (date && (!first || date < first)) first = date;
    }
    return first;
  }

  function providerRollup(subscriptions, providerId, currencyApi, today = todayString()) {
    const id = cleanText(providerId).toLowerCase();
    const matching = activeSubscriptions(subscriptions, today)
      .filter((subscription) => cleanText(subscription?.provider).toLowerCase() === id);
    return {
      count: matching.length,
      monthlyUsd: matching.reduce(
        (total, subscription) => total + monthlyAmountUsd(subscription, currencyApi, today),
        0
      )
    };
  }

  // How many times over the month's equivalent API cost covers what was paid.
  // `usageCostUsd` is tokscale's equivalent pricing, not money owed — under a
  // subscription nothing is billed per token — so this is a ratio and never a
  // difference or a sum.
  function valueMultiple(monthlyUsd, usageCostUsd) {
    const paid = finiteNumber(monthlyUsd);
    const usage = finiteNumber(usageCostUsd);
    if (paid === null || usage === null || paid <= 0 || usage <= 0) return null;
    return usage / paid;
  }

  // What a provider's tracked usage would have cost at API prices from `from`
  // (a date) to now. The running month comes from the live month total, which
  // the archived history trails; earlier months come from history's monthly
  // rollup. `providerOf(client)` maps a tool to the provider that bills it.
  // Returns null when nothing was used, so a service without tracked usage
  // stays out of a value ratio rather than dragging it to zero.
  function providerUsageUsd({ providerId, from, today = todayString(), monthClientCosts, monthClientModelCosts = {}, monthly, daily, providerOf }) {
    const id = cleanText(providerId).toLowerCase();
    if (!id || isCustomProvider(id) || typeof providerOf !== 'function') return null;
    const current = String(today).slice(0, 7);
    const day = String(from || today);
    const start = day.slice(0, 7);
    const clientsCost = (/** @type {any} */ perClient, /** @type {(value: any) => number} */ costOf) => {
      let sum = 0;
      for (const [client, value] of Object.entries(perClient || {})) {
        if (providerOf(client) === id) sum += finiteNumber(costOf(value)) || 0;
      }
      return sum;
    };
    let total = clientsCost(monthClientCosts, (value) => value);
    // History lacks client/model pairs to subtract the part before a mid-month start.
    if (start < current || day === current + '-01') {
      total += limitProviders?.limitProviderUsageTotal(id, null, monthClientModelCosts) || 0;
    }
    for (const bucket of Array.isArray(monthly) ? monthly : []) {
      const month = String(bucket?.month || '');
      if (month < start || month >= current) continue;
      total += clientsCost(bucket.perClient, (usage) => usage?.cost);
    }
    // A first payment mid-month leaves out that month's days before it, as far
    // as daily history has them.
    for (const row of Array.isArray(daily) ? daily : []) {
      const date = String(row?.date || '');
      if (date.slice(0, 7) === start && date < day) total -= clientsCost(row.perClient, (usage) => usage?.cost);
    }
    // Only rounding left over from the subtraction counts as nothing used.
    return total > 1e-9 ? total : null;
  }

  // Whether the usage behind the subscriptions was worth the money, over the
  // same window on both sides: this month's run rate against this month's
  // usage, or what was actually paid this year / since each service's first
  // payment against the usage over that stretch. Only providers with both a
  // payment and tracked usage count. `usageUsd(providerId, from)` supplies the
  // usage side (see providerUsageUsd).
  function subscriptionValue(subscriptions, { scope = 'month', today = todayString(), currencyApi, usageUsd }) {
    const list = Array.isArray(subscriptions) ? subscriptions : [];
    const providers = new Set(list.map((entry) => cleanText(entry?.provider).toLowerCase())
      .filter((id) => id && !isCustomProvider(id)));
    let paidUsd = 0;
    let usageTotal = 0;
    for (const providerId of providers) {
      const records = list.filter((entry) => cleanText(entry?.provider).toLowerCase() === providerId);
      // A year starts at January or the service's first payment, whichever is later.
      const first = firstPaidDate(records, today);
      const yearStart = `${String(today).slice(0, 4)}-01-01`;
      const from = scope === 'month' ? `${String(today).slice(0, 7)}-01`
        : scope === 'year' ? (first > yearStart ? first : yearStart)
          : first;
      const paid = scope === 'month'
        ? providerRollup(records, providerId, currencyApi, today).monthlyUsd
        : from ? paidBetween(records, currencyApi, from, today, today).totalUsd : 0;
      if (!(paid > 0)) continue;
      const usage = usageUsd(providerId, from);
      if (usage === null || !(usage > 0)) continue;
      paidUsd += paid;
      usageTotal += usage;
    }
    const multiple = valueMultiple(paidUsd, usageTotal);
    return multiple !== null ? { multiple, usageUsd: usageTotal, paidUsd } : null;
  }

  // ---------------------------------------------------------------------------
  // Top-up projection (credits accounts)
  // ---------------------------------------------------------------------------

  // Pairing the recorded ledger with the live balance gives a burn rate and a
  // projected exhaustion date — a real forecast, and the only reason this
  // feature earns its place on a credits account at all, since the balance
  // itself is already on the limits page.
  //
  // Measured across the WHOLE ledger, never just the last entry: with two
  // top-ups on the books, "last top-up minus current balance" goes negative and
  // silently reports no burn at all.
  //
  // When entries carry an effective credited amount (e.g. third-party relays
  // where paying ¥100 yields $50 credit), the projection uses credited balance
  // while spend/ROI continues to use what was actually paid.
  // Whether a balance is money a ledger can be set against. A provider's
  // points or credits (CREDITS) are not, even where a currency lookup would
  // fall back to USD for them.
  function isMoneyCurrency(value, currencyApi) {
    const code = cleanText(value).toUpperCase();
    return Boolean(code) && normalizeSubscriptionCurrency(code, currencyApi) === code;
  }

  function topUpProjection(record, balanceAmount, today = todayString(), options = {}) {
    const from = firstTopUpDate(record);
    const remaining = finiteNumber(balanceAmount);
    if (!from || remaining === null) return null;

    const balanceCurrency = options.balanceCurrency || record?.currency;
    if (!isMoneyCurrency(balanceCurrency, options.currencyApi)) return null;
    const poured = topUpCreditTotalInCurrency(record, balanceCurrency, options.currencyApi);
    if (poured <= 0) return null;

    const elapsedDays = daysBetween(from, today);
    if (elapsedDays === null || elapsedDays <= 0) return null;
    const spent = poured - remaining;
    if (spent <= 0) return { dailyBurn: 0, exhaustDate: '', daysRemaining: null };

    const dailyBurn = spent / elapsedDays;
    const daysRemaining = Math.floor(remaining / dailyBurn);
    const todayParts = parseDate(today);
    const exhaustDate = todayParts ? formatDate(shiftDays(todayParts, daysRemaining)) : '';
    return { dailyBurn, exhaustDate, daysRemaining };
  }

  function shiftDays(parts, days) {
    const shifted = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
    return {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate()
    };
  }

  return {
    BINDING_MODES,
    CUSTOM_PROVIDER_ID,
    CUSTOM_SERVICE_COLORS,
    CUSTOM_ICON_SIZE,
    PNG_DATA_PREFIX,
    INTERVALS,
    KINDS,
    activePeriod,
    activeSubscriptions,
    addMonthsAnchored,
    amountMinorFromField,
    amountUnits,
    amountUsd,
    bindingFromAccount,
    convertMinor,
    hasAmountMinor,
    coverageEndDate,
    currentPeriod,
    isMoneyCurrency,
    nextChargeDate,
    coverageStopDate,
    currentCycleProgress,
    daysBetween,
    daysUntilRenewal,
    elapsedPeriods,
    emptySubscriptionDocument,
    findUnsupportedCurrency,
    firstPaidDate,
    firstStartDate,
    scheduledStartDate,
    paidOverride,
    firstTopUpDate,
    chargesBetween,
    groupSubscriptionsByService,
    hasCreditConversion,
    hasMixedPeriodCurrencies,
    intervalMonths,
    isBalanceOnlyAccount,
    isBoundSubscription,
    isCustomProvider,
    isStaleSubscriptionWrite,
    isTopUp,
    lastTopUp,
    latestPeriod,
    matchProviderAccount,
    monthlyAmountUsd,
    monthlySpendHistory,
    monthlyTotalUsd,
    needsRebinding,
    newPeriodDraft,
    nextRenewalDate,
    normalizeBindingMode,
    normalizeCustomColor,
    normalizeCustomIcon,
    normalizePeriod,
    normalizePeriods,
    normalizeSubscription,
    providerUsageUsd,
    subscriptionValue,
    normalizeSubscriptions,
    normalizeTopUps,
    paidBetween,
    paidToDateMinor,
    paidToDateUsd,
    periodChargeDates,
    periodCoverageStopDate,
    periodDrafts,
    periodDraftError,
    periodElapsedCharges,
    providerRollup,
    serviceGroupKey,
    subscribedDays,
    subscribedMonths,
    settlePeriodDrafts,
    subscriptionDocument,
    subscriptionPeriods,
    subscriptionStatus,
    todayString,
    topUpCreditTotalInCurrency,
    topUpEntries,
    topUpMonthMinor,
    topUpProjection,
    topUpTotalMinor,
    upcomingCharges,
    upcomingChargesUsd,
    valueMultiple
  };
});
