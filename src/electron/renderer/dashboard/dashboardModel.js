// @ts-check
'use strict';

(function exposeDashboardModel(root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  /** @type {any} */
  const win = root;
  const api = factory(
    isNode ? require('../../../shared/dashboardUsage') : win?.TokenMonitorDashboardUsage,
    isNode ? require('../usageCharts') : win?.TokenMonitorUsageCharts,
    isNode ? require('../../../shared/vendorPresentation') : win?.TokenMonitorVendorPresentation,
    isNode ? require('../../../shared/deviceKind') : win?.TokenMonitorDeviceKind,
    isNode ? require('../deviceBreakdown') : win?.TokenMonitorDeviceBreakdown,
    isNode ? require('../projectRows') : win?.TokenMonitorProjectRows,
    isNode ? require('../homeOverview') : win?.TokenMonitorHomeOverview,
    isNode ? require('../../../shared/limits/balanceDisplay') : win?.TokenMonitorLimitBalanceDisplay,
    isNode ? require('../../../shared/sessionLive') : win?.TokenMonitorSessionLive,
    isNode ? require('../../../shared/clientCatalog') : win?.TokenMonitorClientCatalog,
    isNode ? require('../fixedPeriodRanges') : win?.TokenMonitorFixedPeriodRanges,
    isNode ? require('../../../shared/limits/providers') : win?.TokenMonitorLimitProviders,
    isNode ? require('../../../shared/limits/usageItems') : win?.TokenMonitorLimitUsageItems,
    isNode ? require('../limits/providerOrder') : win?.TokenMonitorLimitProviderOrder,
    isNode ? require('../tokenRatePresentation') : win?.TokenMonitorTokenRate,
    isNode ? require('../accountIdentity') : win?.TokenMonitorAccountIdentity,
    isNode ? require('../sessionRows') : win?.TokenMonitorSessionRows,
    isNode ? require('../../../shared/providers/reasonix/sessionGuard') : win?.TokenMonitorReasonixSessionGuard,
    isNode ? require('../../../shared/limits/accountScope') : win?.TokenMonitorLimitAccountScope
  );
  if (isNode) module.exports = api;
  if (win) win.TokenMonitorDashboardModel = api;
})(typeof window !== 'undefined' ? window : null, /** @param {typeof import('../../../shared/dashboardUsage')} dashboardUsage @param {any} usageCharts @param {any} vendorPresentation @param {any} deviceKindApi @param {any} deviceBreakdown @param {any} projectRowsApi @param {any} homeOverviewApi @param {any} balanceDisplay @param {any} sessionLive @param {any} clientCatalog @param {any} fixedPeriodRanges @param {any} limitProvidersApi @param {any} limitUsageItemsApi @param {any} limitProviderOrderApi @param {any} tokenRateApi @param {any} accountIdentityApi @param {any} sessionRowsApi @param {any} reasonixSessionGuard @param {typeof import('../../../shared/limits/accountScope')} accountScope */ function createDashboardModelApi(
  dashboardUsage,
  usageCharts,
  vendorPresentation,
  deviceKindApi,
  deviceBreakdown,
  projectRowsApi,
  homeOverviewApi,
  balanceDisplay,
  sessionLive,
  clientCatalog,
  fixedPeriodRanges,
  limitProvidersApi,
  limitUsageItemsApi,
  limitProviderOrderApi,
  tokenRateApi,
  accountIdentityApi,
  sessionRowsApi,
  reasonixSessionGuard,
  accountScope
) {
  const { summarizeHeroActivity, computeTokenAnatomy } = dashboardUsage;

  /** @param {unknown} value */
  function n(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  /** @param {any} period */
  function periodHasUsage(period) {
    return n(period?.totalTokens) > 0 || n(period?.costUsd ?? period?.totalCost) > 0;
  }

  /** @param {any} device @param {string} periodKey @param {number} nowMs */
  function isDevicePeriodExpired(device, periodKey, nowMs) {
    if (!device || (periodKey !== 'today' && periodKey !== 'month')) return false;
    // Match aggregateDevices' expiry rules for both stamped and legacy snapshots.
    const endsAt = Date.parse(device.periodWindows?.[periodKey]?.endsAt || '');
    if (endsAt > 0) return nowMs >= endsAt;
    const recordedAt = new Date(device.updatedAt || device.receivedAt || '');
    if (!Number.isFinite(recordedAt.getTime())) return false;
    const length = periodKey === 'today' ? 10 : 7;
    return recordedAt.toISOString().slice(0, length) !== new Date(nowMs).toISOString().slice(0, length);
  }

  /** @param {any} stats @param {string} periodKey @param {number} nowMs */
  function aggregatePeriodFreshness(stats, periodKey, nowMs) {
    let expired = false;
    let nextExpiryAt = 0;
    const windows = new Map();
    const nativePeriod = periodKey === 'today' || periodKey === 'month';
    if (!nativePeriod) return { expired, nextExpiryAt, windows };
    const publishedAt = Date.parse(stats?.updatedAt || '');
    const devices = stats?.devices?.length ? stats.devices : stats?.periodWindows ? [stats] : [];
    for (const device of devices) {
      const period = device.periods?.[periodKey];
      if (!period) continue;
      let endsAt = Date.parse(device.periodWindows?.[periodKey]?.endsAt || '');
      if (!(endsAt > 0)) {
        const date = new Date(device.updatedAt || device.receivedAt || '');
        date.setUTCHours(0, 0, 0, 0);
        endsAt = periodKey === 'today' ? date.setUTCDate(date.getUTCDate() + 1) : date.setUTCMonth(date.getUTCMonth() + 1, 1);
      }
      const deviceExpired = isDevicePeriodExpired(device, periodKey, nowMs);
      const id = String(device.deviceId || device.id || '');
      if (endsAt > 0) windows.set(id, { endsAt, expired: deviceExpired });
      // A newer publication has already excluded devices expired at its clock.
      if (deviceExpired) {
        if (!Number.isFinite(publishedAt) || !isDevicePeriodExpired(device, periodKey, publishedAt)) {
          expired ||= periodHasUsage(period);
        }
        continue;
      }
      if (endsAt > nowMs && (!nextExpiryAt || endsAt < nextExpiryAt)) nextExpiryAt = endsAt;
    }
    return { expired, nextExpiryAt, windows };
  }

  /** @param {any} device @param {string} periodKey */
  function deviceProjectsIncomplete(device, periodKey) {
    if (n(device.periodProjectsOmitted?.[periodKey]) > 0) return true;
    return periodKey === 'allTime' && Boolean(device.allTimeProjectsOmitted || device.allTimeProjectsIncomplete
      || (device.projectsEnabled === false && device.periods?.allTime?.totalTokens > 0));
  }

  /** @param {string} client */
  function canonicalClientKey(client) {
    return client === 'antigravity-cli' ? 'antigravity' : String(client || '');
  }

  /** @param {string} id */
  function hasBrandMask(id) {
    return Boolean(id && vendorPresentation?.ROW_ICON_MASKS && Object.prototype.hasOwnProperty.call(vendorPresentation.ROW_ICON_MASKS, id));
  }

  /** @param {string} id */
  function clientDisplayLabel(id) {
    if (!id) return '';
    // Unknown client slugs pass normalization, so `constructor` must not hit Object.prototype.
    return ownValue(vendorPresentation?.VENDOR_LABELS, id)
      || ownValue(clientCatalog?.CLIENT_LABELS, id)
      || id;
  }

  /** @param {Record<string, any> | undefined} map @param {string} key */
  function ownValue(map, key) {
    return map && Object.hasOwn(map, key) ? map[key] : undefined;
  }

  /**
   * Brand marks for the tools used in a workspace, largest share first.
   * @param {string[]} ids
   * @param {Record<string, number>} [tokensById]
   * @param {{ total?: number, colors?: Map<string, string> }} [options] share denominator
   *   (defaults to the attributed sum) and the colours the usage bar already drew
   */
  function clientMarks(ids, tokensById = {}, { total: totalTokens, colors } = {}) {
    /** @type {Map<string, number>} */
    const tokens = new Map();
    for (const raw of ids || []) {
      const id = canonicalClientKey(raw);
      if (id) tokens.set(id, (tokens.get(id) || 0) + n(tokensById?.[raw]));
    }
    const total = totalTokens ?? [...tokens.values()].reduce((sum, value) => sum + value, 0);
    return [...tokens]
      .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
      .map(([id, value]) => ({
        id,
        label: clientDisplayLabel(id),
        iconClass: hasBrandMask(id) ? `row-icon-${id}` : '',
        color: colors?.get(id) || clientColor(id),
        share: total > 0 ? value / total : null
      }));
  }

  /** @param {string} id */
  function clientColor(id) {
    return ownValue(usageCharts?.clientColors, id)
      || usageCharts?.clientColors?.default
      || '#6ab4f0';
  }

  /** @param {string} model */
  function modelColor(model) {
    return usageCharts?.modelColor?.(model) || '#6ab4f0';
  }

  /**
   * Returns true when the active snapshot/source represents a multi-device or Hub-synced view
   * rather than local single-device mode.
   *
   * @param {any} stats
   * @param {any} [settings]
   * @param {string} [statsMode]
   */
  function isSyncedStatsContext(stats, settings, statsMode = '') {
    const devices = Array.isArray(stats?.devices) ? stats.devices : [];
    const localId = String(stats?.localDeviceId || settings?.deviceId || '').trim();
    if (devices.length > 1) return true;
    if (devices.length === 1) {
      const onlyId = String(devices[0]?.deviceId || devices[0]?.id || '').trim();
      if (onlyId && (!localId || onlyId !== localId)) return true;
    }
    const activeMode = String(stats?.mode || statsMode || '').trim();
    if (activeMode === 'local') return false;
    if (activeMode === 'sync') return true;
    const hubMode = String(settings?.hubMode || '').trim();
    if (hubMode === 'local') return false;
    if (hubMode === 'client' || hubMode === 'host' || hubMode === 'icloud') return true;
    return Boolean(String(settings?.hubUrl || '').trim());
  }

  /**
   * Single ownership rule shared by fleet summaries, session rows, and topology attribution.
   *
   * @param {any} session
   * @param {{ isNativeLocal?: boolean, localId?: string, synced?: boolean }} [options]
   */
  function resolveOwnedSessionDeviceId(session, options = {}) {
    if (session?.sourceDevice?.ambiguous === true) return '';
    const explicitId = String(session?.sourceDevice?.deviceId || '').trim();
    if (explicitId) return explicitId;
    if (session?.sourceDevice) return '';
    const localId = String(options.localId || '').trim();
    if ((options.isNativeLocal === true || options.synced !== true) && localId) return localId;
    return '';
  }

  /**
   * Collects deduplicated session entries for `periodKey` with `sessionWithActivity` applied,
   * plus still-active (`running` / `waiting`) cross-day sessions from `month` / `allTime`
   * when viewing `today` (with today accounting zeroed out).
   *
   * @param {any} stats
   * @param {string} periodKey
   * @param {any} aggregatePeriod
   * @param {number} nowMs
   * @param {{
   *   includeNative?: boolean,
   *   activeNativeOnly?: boolean,
   *   onFilteredActivityExpiry?: (expiresAt: number, session: any, isNativeLocal: boolean) => void
   * }} [options]
   * @returns {Array<[string, any, boolean, string]>}
   */
  function collectPeriodSessionEntries(stats, periodKey, aggregatePeriod, nowMs, options = {}) {
    const includeNative = options.includeNative !== false;
    /** @type {Array<[string, any, boolean, string]>} */
    const collected = [];
    const seen = new Set();

    /** @param {string} key @param {any} rawSession @param {any} periodObj */
    const resolveSession = (key, rawSession, periodObj) => (
      sessionLive?.sessionWithActivity
        ? sessionLive.sessionWithActivity(periodObj, key, rawSession, nowMs)
        : rawSession
    );

    /** @param {any} session @param {boolean} isNativeLocal */
    const isActiveCandidate = (session, isNativeLocal) => {
      const state = sessionLive?.sessionActivityState?.(session, nowMs);
      if (state === 'running' || state === 'waiting') return true;
      if (options.onFilteredActivityExpiry && state === 'idle' && session.liveActivity?.state === 'idle') {
        // An idle lease can mask timestamp-based activity until it expires.
        const expiry = sessionLive?.liveActivityExpiryAt?.(session, nowMs);
        if (expiry) options.onFilteredActivityExpiry(expiry, session, isNativeLocal);
      }
      return false;
    };

    for (const [key, rawSession] of Object.entries(aggregatePeriod?.sessions || {})) {
      if (!rawSession || typeof rawSession !== 'object' || seen.has(key)) continue;
      if (reasonixSessionGuard?.isReasonixSyntheticSession?.(rawSession, key)) continue;
      seen.add(key);
      collected.push([key, resolveSession(key, rawSession, aggregatePeriod), false, periodKey]);
    }

    if (includeNative) {
      for (const [key, rawSession] of Object.entries(stats?.nativeSessions?.[periodKey] || {})) {
        if (!rawSession || typeof rawSession !== 'object' || seen.has(key)) continue;
        if (reasonixSessionGuard?.isReasonixSyntheticSession?.(rawSession, key)) continue;
        const resolved = resolveSession(key, rawSession, aggregatePeriod);
        if (options.activeNativeOnly && !isActiveCandidate(resolved, true)) continue;
        seen.add(key);
        collected.push([key, resolved, true, periodKey]);
      }
    }

    if (periodKey === 'today') {
      for (const fallbackKey of ['month', 'allTime']) {
        const retainedPeriod = stats?.periods?.[fallbackKey];
        if (!retainedPeriod || typeof retainedPeriod !== 'object') continue;
        for (const [key, rawSession] of Object.entries(retainedPeriod.sessions || {})) {
          if (!rawSession || typeof rawSession !== 'object' || seen.has(key)) continue;
          if (reasonixSessionGuard?.isReasonixSyntheticSession?.(rawSession, key)) continue;
          if (rawSession.sessionKind === 'background-review') continue;
          const resolved = resolveSession(key, rawSession, retainedPeriod);
          if (!isActiveCandidate(resolved, false)) continue;
          seen.add(key);
          collected.push([
            key,
            {
              ...resolved,
              totalTokens: 0,
              costUsd: 0,
              unpricedTokens: 0,
              resumedFromPriorPeriod: true
            },
            false,
            fallbackKey
          ]);
        }
      }
    }

    return collected;
  }

  /**
   * Resolves a period object (`today`, `yesterday`, `week`, `last7`, `last30`, `month`, `allTime`)
   * from native `source.periods[periodKey]` when available, or derives fixed ranges via
   * `fixedPeriodRanges.fixedPeriodSnapshot` from `historyDaily`.
   *
   * @param {any} source
   * @param {any[]} historyDaily
   * @param {string} periodKey
   * @param {{ locale?: string, todayKey?: string, synced?: boolean, historyAvailable?: boolean, historyEnabled?: boolean, historySummary?: any, nowMs?: number }} [options]
   */
  function resolvePeriodData(source, historyDaily, periodKey, options = {}) {
    const todayKey = options.todayKey || fixedPeriodRanges?.localDayKey?.() || '';
    const direct = fixedPeriodRanges?.isDerived(periodKey) && !options.synced
      ? fixedPeriodRanges.nativeRangeSnapshot(periodKey, source, { todayKey, locale: options.locale })?.period
      : source?.periods?.[periodKey] || source?.[periodKey];
    if (direct && typeof direct === 'object') return direct;

    const daily = Array.isArray(historyDaily) ? historyDaily : [];

    if (fixedPeriodRanges?.isDerived?.(periodKey)) {
      const liveTodayKey = source?.periodWindows?.today?.key || todayKey;
      const todayPeriod = liveTodayKey === todayKey && !isDevicePeriodExpired(source, 'today', options.nowMs ?? Date.now())
        ? source?.periods?.today || source?.today || null
        : null;
      const rangeOptions = { todayKey, liveTodayKey, todayPeriod, locale: options.locale || 'en' };
      const snapshot = fixedPeriodRanges.fixedPeriodSnapshot(periodKey, {
        ...rangeOptions,
        historyAvailable: options.historyAvailable === true,
        historyEnabled: options.historyEnabled,
        daily
      });
      if (snapshot.status === 'ready') {
        return { ...snapshot.period, derivedFromHistory: true };
      }

      // Today Stats can confirm one day even when History cannot cover the range.
      const range = fixedPeriodRanges.rangeForSelection(periodKey, rangeOptions);
      if (todayPeriod && range && todayKey >= range.start && todayKey <= range.end) {
        const rows = fixedPeriodRanges.dailyForRange([], { start: todayKey, end: todayKey }, rangeOptions);
        return {
          ...fixedPeriodRanges.derivePeriod(rows, range),
          derivedFromHistory: true,
          accountingStatus: 'partial'
        };
      }
    }

    if (periodKey === 'month' && daily.length > 0 && todayKey) {
      const prefix = todayKey.slice(0, 7);
      const inMonth = daily.filter((row) => String(row?.date || '').slice(0, 7) === prefix);
      if (inMonth.length > 0 && fixedPeriodRanges?.derivePeriod) {
        return { ...fixedPeriodRanges.derivePeriod(inMonth, { start: `${prefix}-01`, end: todayKey }), derivedFromHistory: true };
      }
    }

    if (periodKey === 'allTime' && options.historyEnabled !== false && fixedPeriodRanges?.derivePeriod) {
      const summary = options.historySummary;
      const period = daily.length
        ? fixedPeriodRanges.derivePeriod(daily, { start: daily[0].date, end: daily[daily.length - 1].date })
        : { totalTokens: 0, costUsd: 0, unclassifiedTokens: 0 };
      const totalTokens = Math.max(period.totalTokens, n(summary?.totalTokens));
      const costUsd = Math.max(period.costUsd, n(summary?.totalCost));
      const complete = summary?.activeDaysComplete === true;
      if (!complete && !periodHasUsage({ totalTokens, costUsd })) return null;
      return {
        ...period,
        totalTokens,
        costUsd,
        unpricedTokens: Math.max(n(period.unpricedTokens), n(summary?.unpricedTokens)),
        unclassifiedTokens: period.unclassifiedTokens + totalTokens - period.totalTokens,
        derivedFromHistory: true,
        accountingStatus: complete ? 'ready' : 'partial'
      };
    }

    return null;
  }

  /**
   * Folds per-client token/cost maps while mapping legacy `antigravity-cli` to `antigravity`.
   *
   * @param {Record<string, unknown> | undefined} map
   */
  function foldClientNumbers(map) {
    /** @type {Record<string, number>} */
    const out = {};
    for (const [rawKey, value] of Object.entries(map || {})) {
      const key = canonicalClientKey(rawKey);
      if (!key) continue;
      out[key] = (out[key] || 0) + Math.max(0, n(value));
    }
    return out;
  }

  /**
   * Computes a concise summary from daily rows when a scoped device history omits `summary`.
   *
   * @param {any[]} daily
   * @param {any} [existingSummary]
   */
  function summarizeDaily(daily, existingSummary) {
    const base = existingSummary && typeof existingSummary === 'object' ? existingSummary : {};
    const rows = Array.isArray(daily) ? daily.slice().sort((a, b) => String(a?.date || '').localeCompare(String(b?.date || ''))) : [];
    if (rows.length === 0) {
      return {
        totalTokens: n(base.totalTokens),
        totalCost: n(base.totalCost),
        unpricedTokens: n(base.unpricedTokens),
        activeDays: n(base.activeDays),
        activeDaysComplete: base.activeDaysComplete,
        currentStreak: n(base.currentStreak),
        activeTimeMs: n(base.activeTimeMs),
        peakDayTokens: n(base.peakDayTokens),
        favoriteModel: String(base.favoriteModel || ''),
        messages: n(base.messages)
      };
    }

    let totalTokens = 0;
    let totalCost = 0;
    let unpricedTokens = 0;
    let activeDays = 0;
    let activeTimeMs = 0;
    let peakDayTokens = 0;
    let messages = 0;
    /** @type {Record<string, number>} */
    const modelTotals = {};

    for (const row of rows) {
      const tokens = Math.max(0, n(row?.tokens));
      const cost = Math.max(0, n(row?.cost));
      totalTokens += tokens;
      totalCost += cost;
      unpricedTokens += Math.max(0, n(row?.unpricedTokens));
      if (tokens > 0) activeDays += 1;
      activeTimeMs += Math.max(0, n(row?.activeTimeMs));
      if (tokens > peakDayTokens) peakDayTokens = tokens;
      messages += Math.max(0, n(row?.messages));
      for (const [model, entry] of Object.entries(row?.perModel || {})) {
        const modelTokens = typeof entry === 'object' && entry ? n(/** @type {any} */ (entry).tokens) : n(entry);
        if (model && modelTokens > 0) modelTotals[model] = (modelTotals[model] || 0) + modelTokens;
      }
    }

    let currentStreak = 0;
    const today = usageCharts?.localDayKey?.() || '';
    let expectedDate = today;
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const date = String(rows[i]?.date || '').slice(0, 10);
      const tokens = Math.max(0, n(rows[i]?.tokens));
      if (i === rows.length - 1 && tokens <= 0) break;
      if (currentStreak === 0 && tokens > 0) {
        currentStreak = 1;
        expectedDate = date;
        continue;
      }
      if (currentStreak > 0 && tokens > 0 && date) {
        const gap = Math.round((Date.parse(`${expectedDate}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / 86400000);
        if (gap === 1) {
          currentStreak += 1;
          expectedDate = date;
          continue;
        }
        break;
      }
      if (tokens <= 0) break;
    }

    const favoriteModel = Object.entries(modelTotals).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0]
      || String(base.favoriteModel || '');

    return {
      totalTokens: Math.max(totalTokens, n(base.totalTokens)),
      totalCost: Math.max(totalCost, n(base.totalCost)),
      unpricedTokens: Math.max(unpricedTokens, n(base.unpricedTokens)),
      activeDays: base.activeDays != null ? n(base.activeDays) : activeDays,
      activeDaysComplete: base.activeDaysComplete,
      currentStreak: base.currentStreak != null ? n(base.currentStreak) : currentStreak,
      activeTimeMs: base.activeTimeMs != null ? n(base.activeTimeMs) : activeTimeMs,
      peakDayTokens: Math.max(peakDayTokens, n(base.peakDayTokens)),
      favoriteModel,
      messages: Math.max(messages, n(base.messages))
    };
  }

  /** @param {any[]} sessions */
  function deviceCardProject(sessions) {
    let project = null;
    for (const row of sessions) {
      for (const session of row.groupRows || [row]) {
        const label = session.projectLabel;
        if (!label) continue;
        // Its own work names the card before work another device handed it.
        const rank = (session.isActive ? 2 : 0) + (session.raw?.t3ParentThreadId ? 0 : 1);
        const time = n(session.sortTime);
        if (!project || rank > project.rank || (rank === project.rank && time >= project.time)) {
          project = { label, rank, time };
        }
      }
    }
    return project?.label || '';
  }

  /**
   * Builds the Fleet model across all synced or history-bearing devices.
   * `isFleetMode` is true only when more than 1 machine is known, keeping single-device setups pure.
   *
   * @param {{
   *   stats?: any,
   *   history?: any,
   *   periodKey?: string,
   *   liveRatesByDevice?: Record<string, number>,
   *   settings?: any,
   *   statsMode?: string,
   *   fixedHistorySnapshot?: { devices?: Array<{ deviceId: string, period: any }>, zeroDeviceIds?: Set<string> } | null,
   *   nowMs?: number
   * }} options
   */
  function buildFleetModel(options = {}) {
    const stats = options.stats || null;
    const history = options.history || null;
    const periodKey = options.periodKey || 'today';
    const settings = options.settings || {};
    const synced = isSyncedStatsContext(stats, settings, options.statsMode);
    const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
    const liveRatesByDevice = options.liveRatesByDevice || {};

    /** @type {Map<string, any>} */
    const deviceMap = new Map();
    for (const d of stats?.devices || []) {
      const id = String(d?.deviceId || d?.id || '').trim();
      if (id) deviceMap.set(id, d);
    }

    /** @type {Map<string, any>} */
    const historyMap = new Map();
    for (const h of history?.deviceHistories || []) {
      const id = String(h?.deviceId || h?.id || '').trim();
      if (id) historyMap.set(id, h);
    }

    const ids = new Set([...deviceMap.keys(), ...historyMap.keys()]);
    const localId = String(stats?.localDeviceId || settings?.deviceId || '').trim();

    const rangeOptions = {
      locale: synced ? settings.locale : settings.calendarLocale || settings.locale,
      todayKey: fixedPeriodRanges?.localDayKey(nowMs),
      historyEnabled: settings.historyEnabled !== false,
      nowMs,
      synced
    };
    const localFixed = !synced && fixedPeriodRanges?.isDerived(periodKey);
    const livePeriod = localFixed
      ? fixedPeriodRanges.nativeRangeSnapshot(periodKey, stats, rangeOptions)?.period
      : stats?.periods?.[periodKey];
    const sessionDeviceIds = localFixed && !livePeriod ? [] : ids;
    /** @type {Map<string, any[]>} */
    const sessionsByDevice = new Map();
    for (const deviceId of sessionDeviceIds) {
      const scoped = buildSessionList({
        stats,
        periodData: livePeriod,
        periodKey,
        selectedDeviceId: deviceId,
        settings,
        statsMode: options.statsMode,
        nowMs
      });
      if (scoped.length > 0) sessionsByDevice.set(deviceId, scoped);
    }

    const fixedHistoryById = new Map((options.fixedHistorySnapshot?.devices || []).map(device => [device.deviceId, device.period]));
    const machinesRaw = Array.from(ids).map((deviceId) => {
      const device = deviceMap.get(deviceId) || {};
      const devHistory = historyMap.get(deviceId) || null;
      const mergedDevice = { ...devHistory, ...device, deviceId };
      const devDaily = devHistory?.history?.daily || [];
      /** @param {string} key */
      const resolveDevicePeriod = (key) => isDevicePeriodExpired(device, key, nowMs)
        ? null
        : resolvePeriodData(mergedDevice, devDaily, key, {
          ...rangeOptions,
          historyAvailable: history?.fixedPeriods?.historyTransportAvailable === true && devHistory?.historyAvailable === true,
          historySummary: devHistory?.history?.summary
        });
      const resolvedPeriod = options.fixedHistorySnapshot
        ? mergedDevice.periods?.[periodKey] || fixedHistoryById.get(deviceId)
          || (options.fixedHistorySnapshot.zeroDeviceIds?.has(deviceId) ? { totalTokens: 0, costUsd: 0 } : null)
        : (localFixed && (deviceId === localId || ids.size === 1) ? livePeriod : null)
          || resolveDevicePeriod(periodKey);
      const todayPeriod = periodKey === 'today' ? resolvedPeriod : resolveDevicePeriod('today');
      const tokens = Math.max(0, n(resolvedPeriod?.totalTokens));
      const cost = Math.max(0, n(resolvedPeriod?.costUsd ?? resolvedPeriod?.totalCost));
      const unpricedTokens = Math.max(0, n(resolvedPeriod?.unpricedTokens));
      const devSessions = sessionsByDevice.get(deviceId) || [];
      const activeRows = devSessions.filter((s) => s.isActive);
      let activeWorkspace = '';
      let newestTs = 0;

      for (const s of devSessions) {
        const ts = n(s?.sortTime) || Date.parse(String(s?.lastUsedAt || s?.updatedAt || '')) || 0;
        const label = String(s?.projectLabel || s?.title || '').trim();
        if (label && (ts >= newestTs || !activeWorkspace)) {
          newestTs = ts;
          activeWorkspace = label;
        }
      }

      const clients = foldClientNumbers(resolvedPeriod?.clients);
      const topClients = Object.entries(clients)
        .filter(([, v]) => v > 0)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 3)
        .map(([id, value]) => ({
          id,
          label: clientDisplayLabel(id),
          tokens: value,
          color: clientColor(id)
        }));

      const rawKind = deviceBreakdown?.deviceLabel
        ? (settings?.deviceIconOverrides?.[settings?.deviceIconScope || 'local']?.[deviceId] || mergedDevice.deviceKind || 'computer')
        : (mergedDevice.deviceKind || 'computer');
      const normalizedKind = deviceKindApi?.normalizeDeviceKind?.(rawKind) || 'computer';
      const iconKind = normalizedKind === 'computer' ? 'desktop' : normalizedKind;

      return {
        deviceId,
        name: deviceBreakdown?.deviceLabel?.(mergedDevice) || deviceId,
        platformLabel: deviceBreakdown?.devicePlatformLabel?.(mergedDevice.platform, mergedDevice.osName, mergedDevice.osVersion) || '',
        deviceKind: iconKind,
        isLocal: Boolean(
          (localId && deviceId === localId)
          || mergedDevice.isLocal === true
          || (!synced && !localId && ids.size === 1)
        ),
        stale: mergedDevice.stale === true,
        online: deviceMap.has(deviceId) && mergedDevice.stale !== true,
        updatedAt: mergedDevice.updatedAt || '',
        tokens,
        cost,
        unpricedTokens,
        share: 0,
        liveTokPerSec: Math.max(0, n(liveRatesByDevice[deviceId])),
        activeSessionCount: activeRows.length,
        activeRows,
        sessionCount: devSessions.length,
        // Rows carried over from an earlier period prove nothing about this
        // period's session detail.
        periodSessionCount: devSessions.filter((s) => !s.resumedFromPriorPeriod).length,
        activeWorkspace,
        cardProject: deviceCardProject(devSessions),
        topClients,
        periodData: resolvedPeriod,
        accountingStatus: resolvedPeriod ? resolvedPeriod.accountingStatus || 'ready' : 'unavailable',
        accountingExpired: isDevicePeriodExpired(device, periodKey, nowMs),
        todayPeriod,
        historyAvailable: devHistory?.historyAvailable === true || devDaily.length > 0,
        history: devHistory?.history || null
      };
    });

    const fleetPeriodTokens = machinesRaw.reduce((sum, m) => sum + m.tokens, 0);
    const fleetCost = machinesRaw.reduce((sum, m) => sum + m.cost, 0);
    const denominator = fleetPeriodTokens > 0 ? fleetPeriodTokens : 1;

    const machines = machinesRaw
      .map((m) => ({ ...m, share: fleetPeriodTokens > 0 ? m.tokens / denominator : 0 }))
      .sort((a, b) =>
        b.activeSessionCount - a.activeSessionCount
        || b.tokens - a.tokens
        || Number(b.isLocal) - Number(a.isLocal)
        || a.name.localeCompare(b.name));

    return {
      isFleetMode: machines.length > 1,
      machines,
      accountingComplete: machines.every(machine => machine.accountingStatus === 'ready'),
      fleetTotals: {
        tokens: fleetPeriodTokens,
        cost: fleetCost,
        onlineCount: machines.filter((m) => m.online).length,
        activeSessions: machines.reduce((sum, m) => sum + m.activeSessionCount, 0)
      }
    };
  }

  /**
   * Returns history scoped to `selectedDeviceId` (`'all'` returns aggregate history).
   *
   * @param {any} history
   * @param {string} [selectedDeviceId]
   */
  function selectScopedHistory(history, selectedDeviceId = 'all') {
    const empty = { daily: [], monthly: [], summary: summarizeDaily([], null) };
    if (!history || typeof history !== 'object') return empty;
    if (!selectedDeviceId || selectedDeviceId === 'all') {
      return {
        daily: Array.isArray(history.daily) ? history.daily : [],
        monthly: Array.isArray(history.monthly) ? history.monthly : [],
        summary: summarizeDaily(history.daily || [], history.summary),
        deviceHistories: history.deviceHistories
      };
    }

    const match = (history.deviceHistories || []).find(
      /** @param {any} entry */
      (entry) => String(entry?.deviceId || '').trim() === selectedDeviceId
    );
    if (!match || !match.history) return empty;
    const devDaily = Array.isArray(match.history.daily) ? match.history.daily : [];
    const devMonthly = Array.isArray(match.history.monthly) ? match.history.monthly : [];
    return {
      daily: devDaily,
      monthly: devMonthly,
      summary: summarizeDaily(devDaily, match.history.summary)
    };
  }

  /**
   * Computes Token Anatomy from a `session:getDetail` IPC payload (`totals` + `exchanges[].tokens`).
   * In `sessionDetail.js`, each exchange's `tokens.input` is already uncached prompt input
   * (excluding `cacheRead` and `cacheWrite`).
   *
   * @param {any} detail
   */
  function computeSessionDetailAnatomy(detail) {
    if (!detail || detail.found !== true) return computeTokenAnatomy(null);
    const exchanges = Array.isArray(detail.exchanges) ? detail.exchanges : [];
    let uncachedInput = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let exchangeTotal = 0;
    for (const ex of exchanges) {
      const tok = ex?.tokens;
      if (!tok || typeof tok !== 'object') continue;
      uncachedInput += Math.max(0, n(tok.input));
      outputTokens += Math.max(0, n(tok.output));
      cacheReadTokens += Math.max(0, n(tok.cacheRead));
      cacheWriteTokens += Math.max(0, n(tok.cacheWrite));
      exchangeTotal += Math.max(0, n(tok.total));
    }
    const componentSum = uncachedInput + outputTokens + cacheReadTokens + cacheWriteTokens;
    const totalTokens = Math.max(exchangeTotal, Math.max(0, n(detail.totals?.totalTokens)));
    if (componentSum === 0 && totalTokens > 0) {
      return computeTokenAnatomy({ totalTokens, unclassifiedTokens: totalTokens });
    }
    const normalizedTotal = Math.max(totalTokens, componentSum);
    return computeTokenAnatomy({
      totalTokens: normalizedTotal,
      inputTokens: uncachedInput + cacheReadTokens + cacheWriteTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      unclassifiedTokens: Math.max(0, normalizedTotal - componentSum)
    });
  }

  /** @param {any} group */
  function computeSessionGroupAnatomy(group) {
    let totalTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let outputTokens = 0;
    for (const member of group.groupRows) {
      // A zero-usage carryover may still have last period's raw counters.
      if (!member.totalTokens) continue;
      const raw = member.raw;
      // Session input excludes cached tokens. Reconcile each member separately
      // so an overcount cannot mask missing components on another member.
      const read = n(raw?.cacheReadTokens);
      const write = n(raw?.cacheWriteTokens);
      const output = n(raw?.outputTokens);
      if (n(raw?.inputTokens) + read + write + output !== member.totalTokens) return null;
      totalTokens += member.totalTokens;
      cacheReadTokens += read;
      cacheWriteTokens += write;
      outputTokens += output;
    }
    if (!totalTokens || totalTokens !== group.totalTokens) return null;
    return computeTokenAnatomy({ totalTokens, cacheReadTokens, cacheWriteTokens, outputTokens });
  }

  /** @param {any} workspace @param {any[]} sessions */
  function workspaceMembers(workspace, sessions) {
    const key = projectRowsApi.canonicalProjectKey(workspace.name);
    if (!key || !workspace.tokens) return [];
    // The overview already scopes sessions to the current period and device.
    // A parent and its agents can belong to different workspaces.
    const groupRows = [];
    for (const session of sessions) {
      for (const member of session.groupRows || [session]) {
        if (projectRowsApi.canonicalProjectKey(member.projectLabel) === key) groupRows.push(member);
      }
    }
    return groupRows;
  }

  /** @param {any} workspace @param {any[]} sessions */
  function computeWorkspaceAnatomy(workspace, sessions) {
    return computeSessionGroupAnatomy({ groupRows: workspaceMembers(workspace, sessions), totalTokens: workspace.tokens });
  }

  /** @param {any} workspace @param {any[]} sessions */
  function workspaceModelRows(workspace, sessions) {
    let models = workspace.modelTokens;
    // Live Flow may have a session-only hub before its workspace rollup arrives.
    // Use the same per-session bounds as the workspace list in that case.
    if (!models) {
      const members = workspaceMembers(workspace, sessions);
      const [row] = projectRowsApi.projectRowsForPeriod({ sessions: members });
      models = row?.modelTokens;
    }
    return buildModelRows({ models }, [], workspace.tokens);
  }

  /** @param {any} period @param {'client'|'model'} kind @param {string} id */
  function attributionAnatomy(period, kind, id) {
    const totals = { totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, unclassifiedTokens: 0 };
    for (const [key, tokens] of Object.entries(period?.[kind + 's'] || {})) {
      if ((kind === 'client' ? canonicalClientKey(key) : key) !== id) continue;
      const parts = fixedPeriodRanges.attributionComponents(period, kind, key, tokens);
      totals.totalTokens += n(tokens);
      totals.cacheReadTokens += parts.cacheReadTokens;
      totals.cacheWriteTokens += parts.cacheWriteTokens;
      totals.outputTokens += parts.outputTokens;
      totals.unclassifiedTokens += parts.unclassifiedTokens;
    }
    return computeTokenAnatomy(totals);
  }

  /** @param {any} session @param {string} periodKey @param {string} kind @param {string} id @returns {number} */
  function attributedTokens(session, periodKey, kind, id) {
    // A live group may contain a resumed member carrying historical model totals.
    if (session.groupRows) {
      return session.groupRows.reduce((/** @type {number} */ sum, /** @type {any} */ member) =>
        sum + attributedTokens(member, periodKey, kind, id), 0);
    }
    if (session.sourcePeriodKey && session.sourcePeriodKey !== periodKey) return 0;
    return kind === 'client' ? (session.client === id ? session.totalTokens : 0)
      : n(ownValue(session.models, id));
  }

  /** @param {any} overview @param {string} kind @param {string} id */
  function attributionSessions(overview, kind, id) {
    const matches = [];
    for (const session of overview.sessions) {
      const tokens = attributedTokens(session, overview.periodKey, kind, id);
      if (tokens > 0) matches.push({ key: session.key, title: session.title, tokens });
    }
    return matches.sort((a, b) => b.tokens - a.tokens);
  }

  /**
   * Builds ranked tool (client) breakdown rows for a period (or daily series fallback).
   *
   * @param {any} periodData
   * @param {any[]} dailyFallback
   * @param {number} totalTokens
   */
  function buildToolRows(periodData, dailyFallback, totalTokens) {
    /** @type {Record<string, { tokens: number, cost: number, unpricedTokens: number }>} */
    const map = {};
    if (periodData?.clients || periodData?.clientCosts) {
      const foldedTokens = foldClientNumbers(periodData.clients);
      const foldedCosts = foldClientNumbers(periodData.clientCosts);
      const foldedUnpriced = foldClientNumbers(periodData.clientUnpricedTokens);
      for (const id of new Set([...Object.keys(foldedTokens), ...Object.keys(foldedCosts)])) {
        const tokens = n(foldedTokens[id]);
        const cost = n(foldedCosts[id]);
        if (!tokens && !cost) continue;
        map[id] = {
          tokens,
          cost,
          unpricedTokens: Math.max(0, n(foldedUnpriced[id]))
        };
      }
    } else {
      for (const d of dailyFallback || []) {
        for (const [rawId, v] of Object.entries(d?.perClient || {})) {
          const id = canonicalClientKey(rawId);
          const tokens = Math.max(0, n(/** @type {any} */ (v)?.tokens));
          if (!id || (tokens <= 0 && !(v?.cost > 0))) continue;
          if (!map[id]) map[id] = { tokens: 0, cost: 0, unpricedTokens: 0 };
          map[id].tokens += tokens;
          map[id].cost += Math.max(0, n(/** @type {any} */ (v)?.cost));
          map[id].unpricedTokens += Math.max(0, n(/** @type {any} */ (v)?.unpricedTokens));
        }
      }
    }

    /** @type {Map<string, Map<string, number>>} */
    const modelsByClient = new Map();
    for (const [rawClient, models] of Object.entries(periodData?.clientModels || {})) {
      const client = canonicalClientKey(rawClient);
      if (!client) continue;
      const totals = modelsByClient.get(client) || new Map();
      for (const [model, count] of Object.entries(models || {})) totals.set(model, (totals.get(model) || 0) + Math.max(0, n(count)));
      modelsByClient.set(client, totals);
    }
    const rows = Object.entries(map)
      .map(([id, data]) => ({
        id,
        label: clientDisplayLabel(id),
        tokens: data.tokens,
        cost: data.cost,
        unpricedTokens: data.unpricedTokens,
        color: clientColor(id),
        iconClass: hasBrandMask(id) ? `row-icon-${id}` : '',
        models: Array.from(modelsByClient.get(id) || [])
          .map(([m, t]) => ({ id: m, tokens: Math.max(0, n(t)), color: modelColor(m) }))
          .filter((m) => m.tokens > 0)
          .sort((a, b) => b.tokens - a.tokens)
      }))
      .sort((a, b) => b.tokens - a.tokens || a.label.localeCompare(b.label));

    const maxTokens = rows[0]?.tokens || 1;
    const sumTokens = totalTokens > 0 ? totalTokens : rows.reduce((s, r) => s + r.tokens, 0) || 1;
    return rows.map((row) => ({
      ...row,
      share: row.tokens / sumTokens,
      relWidth: row.tokens / maxTokens
    }));
  }

  /**
   * Builds ranked model breakdown rows for a period (or daily series fallback).
   *
   * @param {any} periodData
   * @param {any[]} dailyFallback
   * @param {number} totalTokens
   */
  function buildModelRows(periodData, dailyFallback, totalTokens) {
    /** @type {Record<string, { tokens: number, cost: number, unpricedTokens: number }>} */
    const map = {};
    if (periodData?.models || periodData?.modelCosts) {
      for (const model of new Set([...Object.keys(periodData.models || {}), ...Object.keys(periodData.modelCosts || {})])) {
        const tokens = Math.max(0, n(periodData.models?.[model]));
        const cost = Math.max(0, n(periodData.modelCosts?.[model]));
        if (!model || (!tokens && !cost)) continue;
        map[model] = {
          tokens,
          cost,
          unpricedTokens: Math.max(0, n(periodData.modelUnpricedTokens?.[model]))
        };
      }
    } else {
      for (const d of dailyFallback || []) {
        for (const [model, v] of Object.entries(d?.perModel || {})) {
          const tokens = Math.max(0, n(/** @type {any} */ (v)?.tokens));
          if (!model || (tokens <= 0 && !(v?.cost > 0))) continue;
          if (!map[model]) map[model] = { tokens: 0, cost: 0, unpricedTokens: 0 };
          map[model].tokens += tokens;
          map[model].cost += Math.max(0, n(/** @type {any} */ (v)?.cost));
          map[model].unpricedTokens += Math.max(0, n(/** @type {any} */ (v)?.unpricedTokens));
        }
      }
    }

    const rows = Object.entries(map)
      .map(([id, data]) => {
        const vendor = usageCharts?.modelVendorFor?.(id) || '';
        return {
          id,
          label: id,
          vendor,
          tokens: data.tokens,
          cost: data.cost,
          unpricedTokens: data.unpricedTokens,
          color: modelColor(id),
          iconClass: vendor && hasBrandMask(vendor) ? `row-icon-${vendor} model-icon` : ''
        };
      })
      .sort((a, b) => b.tokens - a.tokens || a.label.localeCompare(b.label));

    const maxTokens = rows[0]?.tokens || 1;
    const sumTokens = totalTokens > 0 ? totalTokens : rows.reduce((s, r) => s + r.tokens, 0) || 1;
    return rows.map((row) => ({
      ...row,
      share: row.tokens / sumTokens,
      relWidth: row.tokens / maxTokens
    }));
  }

  /** @param {any} stats @param {any} settings @returns {{ id: string, label: string }[]} */
  function dashboardQuotaProviders(stats, settings) {
    const providers = Array.isArray(stats?.limits?.providers) ? stats.limits.providers : [];
    const catalog = limitProvidersApi?.LIMIT_PROVIDER_CATALOG || [];
    /** @type {{ id: string, label: string }[]} */
    const providerOptions = catalog.length > 0
      ? catalog.map((/** @type {any} */ p) => ({ id: String(p.id || '').toLowerCase(), label: p.label }))
      : providers.map((/** @type {any} */ p) => ({ id: String(p.provider || '').toLowerCase(), label: p.provider }));
    const knownOptionIds = new Set(providerOptions.map(opt => opt.id));
    for (const p of providers) {
      const pid = String(p?.provider || '').trim().toLowerCase();
      if (pid && !knownOptionIds.has(pid)) {
        knownOptionIds.add(pid);
        providerOptions.push({ id: pid, label: p.provider });
      }
    }

    const hasExplicitSelection = settings?.limitProviders !== undefined && settings?.limitProviders !== null;
    const enabled = hasExplicitSelection
      ? (limitProviderOrderApi?.normalizeLimitProviderSelection
          ? limitProviderOrderApi.normalizeLimitProviderSelection(settings.limitProviders, providerOptions)
          : (Array.isArray(settings.limitProviders)
              ? settings.limitProviders
              : String(settings.limitProviders || '').split(',').map((/** @type {string} */ s) => s.trim().toLowerCase()).filter(Boolean)))
      : providerOptions.map(/** @param {any} p */ (p) => p.id);
    const enabledIds = new Set(enabled);
    const options = providerOptions.filter(option => enabledIds.has(option.id));
    return limitProviderOrderApi.orderedLimitProviders(options, settings?.dashboardQuotaProviderOrder);
  }

  /** @param {any} stats @param {any} settings @param {number} [nowMs] */
  function buildQuotaAccounts(stats, settings, nowMs = Date.now()) {
    if (settings?.limitsEnabled === false) return [];
    const providers = stats?.limits?.providers;
    if (!Array.isArray(providers) || providers.length === 0) return [];
    const providerOptions = dashboardQuotaProviders(stats, settings);
    if (providerOptions.length === 0) return [];
    const showUsed = Boolean(settings?.showLimitUsed);

    const colors = { ...(usageCharts?.clientColors || {}), ...(usageCharts?.modelColors || {}), factory: usageCharts?.clientColors?.droid || '#888888' };
    const maskEmail = settings?.maskLimitAccountEmails === true;
    const showProviderTitle = settings?.showHomeLimitProviderNames === true || settings?.showToolIcons === false;
    /** @param {unknown} value */
    const formatPlanDisplayLabel = (value) => {
      const label = String(value || '').trim();
      if (!label || label.includes('@')) return '';
      return label.replace(/^[a-z]/, (letter) => letter.toUpperCase());
    };
    /** @param {string} providerId @param {any} win */
    const isWindowHidden = (providerId, win) => (
      limitUsageItemsApi?.isLimitWindowHidden
        ? limitUsageItemsApi.isLimitWindowHidden(settings?.limitProviderHiddenItems, providerId, win)
        : false
    );

    const accounts = homeOverviewApi?.homeLimitAccountsForProviders
      ? homeOverviewApi.homeLimitAccountsForProviders({
          providers,
          providerOptions,
          colors,
          limit: 24,
          sort: settings?.dashboardQuotaProviderOrder ? 'configured' : 'remaining',
          isWindowHidden,
          compact: false,
          accountPlan: (/** @type {any} */ provider) => {
            const explicit = String(provider?.planLabel || provider?.plan || '').trim();
            if (explicit) return formatPlanDisplayLabel(explicit);
            const legacy = String(provider?.accountLabel || '').trim();
            return legacy && !legacy.includes('@') ? formatPlanDisplayLabel(legacy) : '';
          },
          accountName: (/** @type {any} */ provider, /** @type {number} */ index, /** @type {any[]} */ providerEntries) => {
            const id = String(provider?.provider || '').trim().toLowerCase();
            const option = providerOptions.find(entry => entry.id === id);
            const label = option?.label || String(provider?.provider || id);
            if (!Array.isArray(providerEntries) || providerEntries.length <= 1) {
              // Stats reach this page without the user's renames, which the settings hold.
              const [named] = accountIdentityApi.withAccountDisplayNames([provider], settings);
              const soleTitle = accountScope.soleAccountTitle(named);
              if (!soleTitle) return label;
              return showProviderTitle ? `${label} · ${soleTitle}` : soleTitle;
            }
            const source = String(provider?.source || '').trim().toLowerCase();
            const museSource = id === 'muse'
              ? (source === 'cli' ? 'Code' : source === 'web' ? 'Web' : '')
              : '';
            const accountTitle = accountIdentityApi?.accountTitleLabel?.(provider, providerEntries, { maskEmail, index })
              || String(provider?.accountLabel || provider?.accountName || provider?.label || provider?.region || '').trim()
              || museSource;
            if (!accountTitle) return label;
            return showProviderTitle ? `${label} · ${accountTitle}` : accountTitle;
          }
        })
      : [];

    return accounts.map(/** @param {any} account */ (account) => {
      const providerId = String(account.providerId || '').toLowerCase();
      const iconId = String(account.iconId || providerId || '').toLowerCase();
      const iconClass = hasBrandMask(iconId) ? `home-list-mark row-icon row-icon-${iconId} limit-icon` : '';
      const rawWindows = Array.isArray(account.windows) ? account.windows : [];
      const windows = rawWindows.map(/** @param {any} win */ (win) => {
        const isCredits = balanceDisplay ? balanceDisplay.isCreditsWindow(win) : win.metric === 'credits';
        const remainingPct = win.remainingPercent == null ? null : Math.max(0, Math.min(100, Number(win.remainingPercent)));
        const showMeter = win.showMeter !== false && remainingPct != null;
        const planStatus = String(win.planStatus || '');
        const usedPct = remainingPct == null ? null : 100 - remainingPct;
        const fillPct = remainingPct == null
          ? 0
          : showUsed && !isCredits && !win.value
            ? usedPct
            : remainingPct;
        const paceRaw = homeOverviewApi?.limitWindowPaceRemainingPercent?.(win, nowMs) ?? null;
        const pacePct = paceRaw == null ? null : (showUsed ? 100 - paceRaw : paceRaw);
        const creditsText = isCredits && win.remaining != null && balanceDisplay?.formatMoney
          ? balanceDisplay.formatMoney(win.remaining, win.currency)
          : '';
        const exhausted = remainingPct != null && remainingPct <= 0;
        const low = remainingPct != null && remainingPct > 0 && remainingPct < 20;
        const untouched = remainingPct != null && remainingPct >= 99.5;
        return {
          ...win,
          windowKey: limitUsageItemsApi.limitWindowKey(win),
          isCredits,
          showUsed,
          showMeter,
          planStatus,
          remainingPercent: remainingPct,
          fillPercent: fillPct,
          pacePercent: pacePct,
          creditsText,
          low,
          exhausted,
          untouched
        };
      });
      return {
        ...account,
        iconClass,
        windows
      };
    });
  }

  /** @param {any[]} members */
  function sessionModelTotals(members) {
    /** @type {Record<string, number>} */
    const models = {};
    for (const member of members) {
      for (const [model, tokens] of Object.entries(member.models || {})) {
        models[model] = (models[model] || 0) + Math.max(0, n(tokens));
      }
    }
    return models;
  }

  /**
   * Builds live and recent sessions for the selected period & device scope.
   *
   * @param {{
   *   stats?: any,
   *   periodData?: any,
   *   periodKey?: string,
   *   selectedDeviceId?: string,
   *   settings?: any,
   *   statsMode?: string,
   *   accountingExpired?: boolean,
   *   onFilteredActivityExpiry?: (expiresAt: number) => void,
   *   labels?: {
   *     subagent?: string,
   *     subagentCount?: (count: number) => string,
   *     backgroundReviews?: string,
   *     backgroundReviewCount?: (count: number) => string,
   *     grokBot?: string,
   *     grokBotCount?: (count: number) => string
   *   },
   *   nowMs?: number
   * }} options
   */
  function buildSessionList(options = {}) {
    const stats = options.stats || null;
    const periodKey = options.periodKey || 'today';
    const selectedDeviceId = options.selectedDeviceId || 'all';
    const labels = options.labels || {};
    const titlesHidden = options.settings?.sessionTitlesEnabled === false;
    const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
    const showContextUsed = options.settings?.sessionContextMetric !== 'remaining';

    const aggregatePeriod = stats?.periods?.[periodKey]
      || (options.periodData && options.periodData.derivedFromHistory !== true ? options.periodData : null);
    const localId = String(stats?.localDeviceId || options.settings?.deviceId || '').trim();
    const includeNative = selectedDeviceId === 'all' || (Boolean(localId) && selectedDeviceId === localId);
    const selectedDevice = selectedDeviceId !== 'all' && (stats?.devices || []).find((/** @type {any} */ item) =>
      String(item.deviceId || item.id || '').trim() === selectedDeviceId);
    const expired = options.accountingExpired === true || isDevicePeriodExpired(selectedDevice, periodKey, nowMs);
    const nativeDevice = includeNative && (selectedDevice
      || stats?.devices?.find((/** @type {any} */ device) => String(device.deviceId || device.id || '').trim() === localId)
      || (!stats?.devices?.length ? stats : null));
    const synced = isSyncedStatsContext(stats, options.settings, options.statsMode);
    const onFilteredActivityExpiry = options.onFilteredActivityExpiry;
    // During rollover, keep live native rows and Today's zero-usage carryovers.
    const collectedSessions = collectPeriodSessionEntries(stats, periodKey, expired ? null : aggregatePeriod, nowMs, {
      includeNative,
      activeNativeOnly: expired || isDevicePeriodExpired(nativeDevice, periodKey, nowMs),
      onFilteredActivityExpiry: onFilteredActivityExpiry && ((expiresAt, session, isNativeLocal) => {
        if (selectedDeviceId === 'all' || resolveOwnedSessionDeviceId(session, { isNativeLocal, localId, synced }) === selectedDeviceId) {
          onFilteredActivityExpiry(expiresAt);
        }
      })
    });

    /** @type {Map<string, { name: string, deviceKind: string, isLocal: boolean }>} */
    const deviceLookup = new Map();
    for (const dev of stats?.devices || []) {
      const id = String(dev?.deviceId || dev?.id || '').trim();
      if (!id) continue;
      const rawKind = options.settings?.deviceIconOverrides?.[options.settings?.deviceIconScope || 'local']?.[id]
        || dev.deviceKind
        || 'computer';
      const normalizedKind = deviceKindApi?.normalizeDeviceKind?.(rawKind) || 'computer';
      deviceLookup.set(id, {
        name: deviceBreakdown?.deviceLabel?.(dev) || id,
        deviceKind: normalizedKind === 'computer' ? 'desktop' : normalizedKind,
        isLocal: Boolean((stats?.localDeviceId && id === stats.localDeviceId) || dev.isLocal === true)
      });
    }

    const isGrokBotFn = sessionRowsApi?.isGrokBotSession || sessionLive?.isGrokBotSession;
    const periodSessionMap = Object.fromEntries(collectedSessions.map(([k, s]) => [k, s]));
    const botIdSet = new Set(
      Array.isArray(stats?.grokBotSessionIds)
        ? stats.grokBotSessionIds
        : (sessionRowsApi?.grokBotSessionIdsForMaps
            ? sessionRowsApi.grokBotSessionIdsForMaps(
                [periodSessionMap],
                Object.values(stats?.periods || {}).map((p) => p?.sessions)
              )
            : [])
    );

    /** @type {any[]} */
    const rawEntries = [];
    /** @type {Map<string, any>} */
    const rawEntryByKey = new Map();
    /** @type {any[]} */
    const groupInputs = [];
    for (const [key, session, isNativeLocal, sourcePeriodKey] of collectedSessions) {
      const devId = resolveOwnedSessionDeviceId(session, { isNativeLocal, localId, synced });
      if (selectedDeviceId !== 'all' && devId !== selectedDeviceId) continue;

      const rawClient = String(session.client || key.split(':')[0] || '').trim();
      const client = canonicalClientKey(rawClient);
      const activityState = sessionLive?.sessionActivityState?.(session, nowMs) || 'idle';
      const context = activityState !== 'idle'
        ? (session.context || sessionLive?.sessionContextForRow?.(session, nowMs) || null)
        : null;
      const promptCache = sessionLive?.sessionPromptCacheForRow?.(session, nowMs) || null;
      const isActive = activityState === 'running' || activityState === 'waiting';
      const ts = Date.parse(String(session.lastUsedAt || session.updatedAt || '')) || 0;
      const models = session.models || (session.model ? { [session.model]: n(session.totalTokens) } : {});
      const latestModel = String(session.latestModel || Object.keys(models)[0] || '');
      const modelLabel = sessionRowsApi?.sessionModelLabel
        ? sessionRowsApi.sessionModelLabel({ client, models, latestModel })
        : latestModel;
      const rawTitle = titlesHidden
        ? ''
        : String(sessionRowsApi?.sessionTitleForDisplay?.(session) || session.title || session.name || '').trim();
      const titled = Boolean(rawTitle);
      const projectLabel = String(session.projectLabel || '').trim();
      const rawSessionId = String(session.sessionId || '').trim()
        || (key.startsWith(`${rawClient}:`) ? key.slice(rawClient.length + 1) : (key.startsWith(`${client}:`) ? key.slice(client.length + 1) : key));
      const sessionId = session.sessionId || key;
      const title = rawTitle || projectLabel || sessionId;
      const matchedDevice = devId ? deviceLookup.get(devId) : null;
      const rawSrcKind = session?.sourceDevice?.deviceKind ? deviceKindApi?.normalizeDeviceKind?.(session.sourceDevice.deviceKind) : '';
      const deviceKind = matchedDevice?.deviceKind || (rawSrcKind === 'computer' ? 'desktop' : rawSrcKind) || '';
      const deviceName = matchedDevice?.name || String(session?.sourceDevice?.name || '').trim();
      const isLocalDevice = Boolean(matchedDevice?.isLocal || (stats?.localDeviceId && devId && devId === stats.localDeviceId));

      const clientLabel = session.clientLabel || clientDisplayLabel(client);
      const color = clientColor(client);
      const archived = sessionLive?.isArchivedSession?.(session) === true;
      const backgroundReview = String(session.sessionKind || '').trim() === 'background-review';
      const parentSessionId = String(session.parentSessionId || '').trim();
      const rawParentClient = String(session.parentClient || rawClient).trim();
      const parentClient = canonicalClientKey(rawParentClient);
      const linked = Boolean(parentSessionId)
        && (parentClient !== client || parentSessionId !== rawSessionId);
      const t3ParentThreadId = String(session.t3ParentThreadId || '').trim();
      const subagent = (linked || Boolean(t3ParentThreadId)) && !backgroundReview;
      const rawParentKey = subagent && linked ? `session:${rawParentClient}:${parentSessionId}` : undefined;
      const grokBot = client === 'cursor'
        && (Boolean(isGrokBotFn?.(session, key)) || botIdSet.has(rawSessionId));
      const reasoningEffort = sessionLive?.isSessionReasoningEffortClient?.(client)
        ? sessionLive?.normalizeReasoningEffort?.(session.reasoningEffort)
        : null;

      const nativeSessionId = String(session.nativeSessionId || '').trim();
      const t3ThreadId = String(session.t3ThreadId || '').trim();
      const rawEntry = {
        key,
        conversationId: sessionRowsApi?.sessionConversationIdentity?.({ key, client, nativeSessionId, t3ThreadId }) || key,
        parentKey: rawParentKey ?? (t3ParentThreadId ? `t3:${t3ParentThreadId}` : undefined),
        sessionId,
        client,
        clientLabel,
        color,
        iconClass: hasBrandMask(client) ? `row-icon-${client}` : '',
        title,
        titled,
        projectLabel,
        latestModel,
        modelLabel,
        models,
        reasoningEffort,
        totalTokens: Math.max(0, n(session.totalTokens)),
        costUsd: Math.max(0, n(session.costUsd)),
        unpricedTokens: Math.max(0, n(session.unpricedTokens)),
        activityState,
        isActive,
        archived,
        resumedFromPriorPeriod: session.resumedFromPriorPeriod === true,
        context: context ? {
          ...context,
          displayPercent: showContextUsed ? context.percentUsed : context.percentLeft
        } : null,
        promptCache,
        subagentCount: Math.max(0, n(session.subagentCount)),
        isSubagent: subagent,
        backgroundReview,
        grokBot,
        groupCount: 0,
        groupKind: '',
        groupDetail: '',
        sessionGroup: '',
        subagentGroup: false,
        groupRows: null,
        sourceDevice: session.sourceDevice || null,
        deviceName,
        deviceKind,
        isLocalDevice,
        isNativeLocal: Boolean(isNativeLocal),
        sourcePeriodKey: String(sourcePeriodKey || periodKey),
        snapshotId: stats?.snapshot?.id ?? null,
        snapshotSource: stats?.snapshot?.source ?? null,
        lastUsedAt: session.lastUsedAt || session.updatedAt || '',
        sortTime: ts,
        raw: session
      };

      rawEntries.push(rawEntry);
      const rowKey = `session:${key}`;
      rawEntryByKey.set(rowKey, rawEntry);
      groupInputs.push({
        key: rowKey,
        kind: 'session',
        client,
        clientLabel,
        nativeSessionId,
        t3ThreadId,
        t3ParentThreadId,
        name: titled ? rawTitle : [clientLabel, modelLabel, reasoningEffort].filter(Boolean).join(' · '),
        titled,
        projectLabel,
        latestModel: latestModel || undefined,
        reasoningEffort: reasoningEffort || undefined,
        modelTokens: models,
        value: rawEntry.totalTokens,
        cost: rawEntry.costUsd,
        ...(rawEntry.unpricedTokens > 0 ? { unpricedTokens: rawEntry.unpricedTokens } : {}),
        tokenDataUnavailable: session.tokenDataUnavailable === true,
        backgroundReview: backgroundReview || undefined,
        subagent: subagent || undefined,
        subagentLabel: subagent ? (labels.subagent || 'Subagent') : undefined,
        parentKey: rawParentKey,
        rawParentKey,
        canonicalParentKey: subagent && linked ? `session:${parentClient}:${parentSessionId}` : undefined,
        grokBot: grokBot || undefined,
        activityState,
        running: activityState === 'running' || undefined,
        archived: archived || undefined,
        color,
        sourceDevice: session.sourceDevice || null,
        sortTime: ts
      });
    }

    for (const item of groupInputs) {
      if (!item.subagent || !item.rawParentKey) continue;
      item.parentKey = rawEntryByKey.has(item.rawParentKey)
        ? item.rawParentKey
        : (item.canonicalParentKey && rawEntryByKey.has(item.canonicalParentKey) ? item.canonicalParentKey : item.rawParentKey);
      delete item.rawParentKey;
      delete item.canonicalParentKey;
    }

    /** @type {any[]} */
    let entries;
    if (sessionRowsApi?.groupSessionRows && groupInputs.length > 0) {
      const groupedRows = sessionRowsApi.groupSessionRows(groupInputs, {
        sortBy: 'recent',
        subagents: {
          countLabel: typeof labels.subagentCount === 'function' ? labels.subagentCount : undefined,
          includeModelTooltip: false
        },
        backgroundReviews: {
          label: labels.backgroundReviews || 'Codex Auto Review',
          countLabel: typeof labels.backgroundReviewCount === 'function' ? labels.backgroundReviewCount : undefined
        },
        grokBot: {
          label: labels.grokBot || 'Grok Bot',
          countLabel: typeof labels.grokBotCount === 'function' ? labels.grokBotCount : undefined
        }
      });
      entries = groupedRows.map((/** @type {any} */ grouped) => {
        if (!grouped?.sessionGroup) {
          return rawEntryByKey.get(grouped?.key) || null;
        }
        const members = (grouped.groupRows || [])
          .map((/** @type {any} */ row) => {
            const base = rawEntryByKey.get(row.key);
            return base ? { ...base, groupRole: row.groupRole || 'member' } : null;
          })
          .filter(Boolean);
        const mainMember = members[0];
        if (!mainMember) return null;
        const isSubagentGroup = grouped.subagentGroup === true;
        const aggModels = sessionModelTotals(members);
        const groupModelLabel = String(
          grouped.modelLabel
          || (sessionRowsApi?.sessionModelLabel ? sessionRowsApi.sessionModelLabel({
            client: grouped.client || mainMember.client,
            models: aggModels,
            latestModel: mainMember.latestModel
          }) : '')
          || mainMember.modelLabel
          || ''
        );
        const distinctProjects = new Set(
          members.map((/** @type {any} */ m) => m.projectLabel).filter(Boolean)
        );
        const groupProjectLabel = isSubagentGroup
          ? (mainMember.projectLabel || members.find((/** @type {any} */ m) => m.projectLabel)?.projectLabel || '')
          : (distinctProjects.size === 1 ? Array.from(distinctProjects)[0] : '');

        let groupSourceDevice = null;
        let groupDeviceName = '';
        let groupDeviceKind = '';
        let groupIsLocalDevice = false;
        let groupIsNativeLocal = false;
        const groupSourcePeriodKey = mainMember.sourcePeriodKey || periodKey;
        const groupResumedFromPriorPeriod = isSubagentGroup
          && Boolean(mainMember.resumedFromPriorPeriod)
          && members.every((/** @type {any} */ m) => m.resumedFromPriorPeriod === true);
        const devIds = members.map((/** @type {any} */ m) => resolveOwnedSessionDeviceId(m, {
          isNativeLocal: m.isNativeLocal,
          localId,
          synced
        }));
        const uniqueDevIds = new Set(devIds);
        if (uniqueDevIds.size === 1 && devIds[0]) {
          groupSourceDevice = mainMember.sourceDevice || null;
          groupDeviceName = mainMember.deviceName || '';
          groupDeviceKind = mainMember.deviceKind || '';
          groupIsLocalDevice = Boolean(mainMember.isLocalDevice);
          groupIsNativeLocal = Boolean(mainMember.isNativeLocal);
        }

        const aggActivityState = ['running', 'waiting'].find((st) => members.some((/** @type {any} */ m) => m.activityState === st))
          || mainMember.activityState
          || 'idle';
        const groupSortTime = members.reduce((/** @type {number} */ mx, /** @type {any} */ m) => Math.max(mx, n(m.sortTime)), 0);
        const groupLastUsedAt = groupSortTime > 0
          ? new Date(groupSortTime).toISOString()
          : (mainMember.lastUsedAt || '');
        const groupKind = isSubagentGroup
          ? 'subagents'
          : (grouped.sessionGroup === 'cursor-grok-bot' ? 'grok-bot' : 'background-review');

        return {
          key: grouped.key,
          sessionId: isSubagentGroup ? mainMember.sessionId : grouped.sessionGroup,
          client: mainMember.client,
          clientLabel: mainMember.clientLabel,
          color: mainMember.color,
          iconClass: mainMember.iconClass,
          title: isSubagentGroup ? (mainMember.title || String(grouped.name || '')) : String(grouped.name || ''),
          titled: isSubagentGroup ? Boolean(mainMember.titled) : true,
          projectLabel: groupProjectLabel,
          latestModel: mainMember.latestModel,
          modelLabel: groupModelLabel,
          models: aggModels,
          reasoningEffort: isSubagentGroup ? mainMember.reasoningEffort : null,
          totalTokens: Math.max(0, n(grouped.value)),
          costUsd: Math.max(0, n(grouped.cost)),
          unpricedTokens: Math.max(0, n(grouped.unpricedTokens)),
          activityState: aggActivityState,
          isActive: aggActivityState === 'running' || aggActivityState === 'waiting',
          archived: members.every((/** @type {any} */ m) => m.archived === true),
          resumedFromPriorPeriod: groupResumedFromPriorPeriod,
          context: isSubagentGroup ? mainMember.context : null,
          promptCache: isSubagentGroup ? mainMember.promptCache : null,
          subagentCount: isSubagentGroup ? Math.max(0, n(grouped.subagentCount)) : 0,
          // A root whose own parent is not listed is still delegated work.
          isSubagent: Boolean(grouped.subagentLabel),
          backgroundReview: groupKind === 'background-review',
          grokBot: groupKind === 'grok-bot',
          groupCount: members.length,
          groupKind,
          groupDetail: String(grouped.groupDetail || grouped.detail || ''),
          sessionGroup: String(grouped.sessionGroup),
          subagentGroup: isSubagentGroup,
          groupRows: members,
          sourceDevice: groupSourceDevice,
          deviceName: groupDeviceName,
          deviceKind: groupDeviceKind,
          isLocalDevice: groupIsLocalDevice,
          isNativeLocal: groupIsNativeLocal,
          sourcePeriodKey: groupSourcePeriodKey,
          snapshotId: stats?.snapshot?.id ?? null,
          snapshotSource: stats?.snapshot?.source ?? null,
          lastUsedAt: groupLastUsedAt,
          sortTime: groupSortTime,
          raw: mainMember.raw
        };
      }).filter(Boolean);
    } else {
      entries = rawEntries;
    }

    entries.sort((a, b) => {
      /** @param {any} s */
      const rank = (s) => (s.activityState === 'running' ? 0 : s.activityState === 'waiting' ? 1 : s.activityState === 'ended' ? 2 : 3);
      return rank(a) - rank(b)
        || b.sortTime - a.sortTime
        || b.totalTokens - a.totalTokens
        || a.title.localeCompare(b.title);
    });

    return entries;
  }

  /**
   * Counts the rows `buildSessionList` returned. A conversation is a top-level
   * row (subagents already fold into their parent); background-review and Grok
   * bot groups are automated runs, never conversations. A conversation whose
   * subagents ran in another tool counts once under each tool.
   *
   * @param {any[]} sessions
   */
  function summarizeSessionRows(sessions) {
    let conversations = 0;
    /** @type {Record<string, { conversations: number }>} */
    const byClient = Object.create(null);
    for (const s of sessions) {
      if (s.backgroundReview || s.grokBot) continue;
      conversations += 1;
      const clients = new Set((s.groupRows || [s]).map((/** @type {any} */ member) => String(member.client || '')));
      for (const client of clients) {
        const bucket = byClient[client] || (byClient[client] = { conversations: 0 });
        bucket.conversations += 1;
      }
    }
    return { conversations, byClient };
  }

  /**
   * Counts running rows per device, except that work delegated to another device
   * counts with the session that started it, as it does in the session list.
   *
   * @param {any[][]} rowsByDevice
   * @param {any[]} sessions the list covering all of those devices
   */
  function countRunningSessions(rowsByDevice, sessions) {
    /** @type {Map<string, string>} */
    const listedAs = new Map();
    for (const s of sessions) {
      if (s.subagentGroup || !s.sessionGroup) for (const member of s.groupRows || [s]) listedAs.set(member.key, s.key);
    }
    // Read from each running member: the full list can split a group that one device's list shows.
    return new Set(rowsByDevice.flatMap((rows, device) => rows.flatMap((row) => (row.groupRows || [row])
      .filter((/** @type {any} */ member) => member.isActive)
      .map((/** @type {any} */ member) => listedAs.get(member.key) || `${device}:${row.key}`)))).size;
  }

  /**
   * Builds ranked workspace/project rows for the selected period and machine scope.
   *
   * @param {{
   *   stats?: any,
   *   periodData?: any,
   *   periodKey?: string,
   *   selectedDeviceId?: string,
   *   sessions?: any[],
   *   settings?: any,
   *   statsMode?: string,
   *   nowMs?: number,
   *   colorFor?: (id: string) => string
   * }} options
   */
  function buildWorkspaceList(options = {}) {
    const stats = options.stats || null;
    const periodKey = options.periodKey || 'today';
    const selectedDeviceId = options.selectedDeviceId || 'all';
    const nowMs = options.nowMs ?? Date.now();
    const aggregatePeriod = stats?.periods?.[periodKey] || options.periodData || null;
    if (!aggregatePeriod || !projectRowsApi?.projectRowsForPeriod) return [];

    const localId = String(stats?.localDeviceId || options.settings?.deviceId || '').trim();
    const synced = isSyncedStatsContext(stats, options.settings, options.statsMode);

    let scopedPeriod = aggregatePeriod;
    let scopedRollupDevice = null;
    let projectsIncomplete = projectRowsApi.projectBreakdownIncomplete(stats, periodKey);
    if (selectedDeviceId !== 'all') {
      const device = (stats?.devices || []).find((/** @type {any} */ item) =>
        String(item.deviceId || item.id || '').trim() === selectedDeviceId);
      if (isDevicePeriodExpired(device, periodKey, nowMs)) return [];
      if (device) projectsIncomplete = deviceProjectsIncomplete(device, periodKey);
      const deviceProjects = projectsIncomplete ? undefined : device?.periods?.[periodKey]?.projects;
      if (deviceProjects && Object.keys(deviceProjects).length) scopedRollupDevice = device;
      const filteredSessions = Object.fromEntries(
        Object.entries(aggregatePeriod.sessions || {})
          .filter(([, s]) => resolveOwnedSessionDeviceId(s, { isNativeLocal: false, localId, synced }) === selectedDeviceId)
      );
      scopedPeriod = { sessions: filteredSessions, projects: deviceProjects };
    }

    /** @type {Record<string, string>} */
    const clientColorsMap = {};
    for (const key of Object.keys(usageCharts?.clientColors || {})) {
      clientColorsMap[key] = options.colorFor ? options.colorFor(key) : clientColor(key);
    }

    const rows = projectRowsApi.projectRowsForPeriod(scopedPeriod, {
      clientKey: canonicalClientKey,
      allowSessionModelAttribution: !projectsIncomplete,
      clientColors: clientColorsMap,
      clientLabels: clientCatalog?.CLIENT_LABELS || {},
      modelColor,
      fallbackColors: usageCharts?.fallbackModelColors || ['#6ab4f0'],
      nativeProjects: selectedDeviceId === 'all' || (Boolean(localId) && selectedDeviceId === localId)
        ? stats?.nativeProjects?.[periodKey]
        : undefined
    });

    /** @type {Map<string, { activeSessionCount: number, devices: Set<string>, deviceTokens: Map<string, number>, activeDeviceIds: Set<string> }>} */
    const metaByProject = new Map();
    const sessionSource = Array.isArray(options.sessions) && options.sessions.length > 0
      ? options.sessions
      : Object.values(scopedPeriod?.sessions || {});
    /** @param {string} labelKey */
    const metaFor = (labelKey) => {
      let meta = metaByProject.get(labelKey);
      if (!meta) {
        meta = { activeSessionCount: 0, devices: new Set(), deviceTokens: new Map(), activeDeviceIds: new Set() };
        metaByProject.set(labelKey, meta);
      }
      return meta;
    };
    for (const s of sessionSource) {
      const activeWorkspaces = new Set();
      /** @param {any} entry */
      const recordMemberDevice = (entry) => {
        const memberLabel = projectRowsApi.canonicalProjectKey(entry?.projectLabel);
        if (!memberLabel) return;
        const meta = metaFor(memberLabel);
        const confirmedDevId = resolveOwnedSessionDeviceId(entry, {
          isNativeLocal: entry?.isNativeLocal === true,
          localId,
          synced
        });
        const confirmedDevName = String(
          entry?.deviceName
          || (entry?.sourceDevice?.ambiguous !== true ? entry?.sourceDevice?.name : '')
          || ''
        ).trim();
        if (confirmedDevName) meta.devices.add(confirmedDevName);
        if (confirmedDevId) {
          meta.deviceTokens.set(confirmedDevId, (meta.deviceTokens.get(confirmedDevId) || 0) + Math.max(0, n(entry?.totalTokens)));
        }
        const entryAct = entry?.activityState || sessionLive?.sessionActivityState?.(entry, nowMs);
        if (entry?.isActive === true || entryAct === 'running' || entryAct === 'waiting') {
          activeWorkspaces.add(memberLabel);
          if (confirmedDevId) meta.activeDeviceIds.add(confirmedDevId);
        }
      };
      if (Array.isArray(s?.groupRows) && s.groupRows.length > 0) {
        for (const member of s.groupRows) recordMemberDevice(member);
      } else {
        recordMemberDevice(s);
      }
      for (const workspace of activeWorkspaces) metaFor(workspace).activeSessionCount += 1;
    }

    const maxTokens = rows[0]?.value || 1;
    const totalTokens = rows.reduce(/** @param {number} sum @param {any} r */ (sum, r) => sum + n(r.value), 0) || 1;
    return rows.map(/** @param {any} row */ (row) => {
      const meta = metaByProject.get(row.key);
      return {
        ...row,
        // Marks are the bar's legend: same attribution, same colours, and
        // unattributed tokens stay in the share denominator.
        clientMarks: clientMarks(row.clients, row.clientTokens, {
          total: n(row.value),
          colors: new Map((row.accordionRows || []).map(/** @param {any} share */ (share) => [share.key, share.color]))
        }),
        tokens: n(row.value),
        share: n(row.value) / totalTokens,
        relWidth: n(row.value) / maxTokens,
        activeSessionCount: meta?.activeSessionCount || 0,
        devices: scopedRollupDevice
          ? [deviceBreakdown?.deviceLabel?.(scopedRollupDevice) || selectedDeviceId]
          : meta ? Array.from(meta.devices) : [],
        deviceIds: scopedRollupDevice ? [selectedDeviceId] : meta ? Array.from(meta.deviceTokens.keys()) : [],
        deviceTokens: scopedRollupDevice ? { [selectedDeviceId]: n(row.value) } : meta ? Object.fromEntries(meta.deviceTokens) : {},
        activeDeviceIds: meta ? Array.from(meta.activeDeviceIds) : []
      };
    });
  }

  /**
   * Shapes Edge Dock-style Live Velocity state (`tok/s` / `TPM`, 5-minute sparkline, and active model breakdown).
   *
   * @param {{
   *   sample?: any,
   *   deviceRateSamples?: Record<string, any> | Map<string, any>,
   *   rateSamples?: any[],
   *   rateSamplesByDevice?: Record<string, any[]> | Map<string, any[]>,
   *   rateMode?: 'speed' | 'burn',
   *   selectedDeviceId?: string,
   *   now?: number
   * }} options
   */
  function buildLiveVelocityModel(options = {}) {
    const sample = options.sample || null;
    const burn = options.rateMode === 'burn';
    const selectedDeviceId = String(options.selectedDeviceId || 'all').trim();
    const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
    const rateSamples = Array.isArray(options.rateSamples) ? options.rateSamples : [];
    const deviceSamples = Array.isArray(sample?.devices) ? sample.devices : [];

    /** @param {any} mapOrObj @param {string} key */
    const mapLookup = (mapOrObj, key) => {
      if (!mapOrObj || !key) return null;
      if (mapOrObj instanceof Map) return mapOrObj.get(key) ?? null;
      if (typeof mapOrObj === 'object' && Object.hasOwn(mapOrObj, key)) return mapOrObj[key];
      return null;
    };

    const directDeviceSample = selectedDeviceId !== 'all'
      ? mapLookup(options.deviceRateSamples, selectedDeviceId)
      : null;

    const matchingDevices = selectedDeviceId !== 'all'
      ? (Array.isArray(directDeviceSample?.devices) && directDeviceSample.devices.length > 0
          ? directDeviceSample.devices
          : deviceSamples.filter((/** @type {any} */ d) => String(d?.id || '') === selectedDeviceId))
      : deviceSamples;

    let speed = n(sample?.speed);
    let burnVal = n(sample?.burn);
    let hasSample = Boolean(sample);
    let idle = Boolean(sample?.idle);

    if (selectedDeviceId !== 'all') {
      if (directDeviceSample) {
        hasSample = true;
        idle = Boolean(directDeviceSample.idle);
        speed = n(directDeviceSample.speed);
        burnVal = n(directDeviceSample.burn);
      } else {
        speed = 0;
        burnVal = 0;
        for (const dev of matchingDevices) {
          if (dev?.speed != null || dev?.burn != null) {
            speed += n(dev?.speed);
            burnVal += n(dev?.burn);
          } else {
            for (const m of dev?.models || []) {
              speed += n(m?.speed);
              burnVal += n(m?.burn);
            }
          }
        }
        hasSample = Boolean(sample) && matchingDevices.length > 0;
      }
    }

    const primaryValue = hasSample ? (burn ? burnVal : speed) : null;
    const secondaryValue = hasSample ? (burn ? speed : burnVal) : null;

    /** @type {any[]} */
    const rawModels = [];
    for (const dev of matchingDevices) {
      for (const m of dev?.models || []) {
        const value = burn ? n(m?.burn) : n(m?.speed);
        if (!m?.model || value <= 0) continue;
        rawModels.push({
          id: String(m.model),
          deviceKey: String(dev?.id || dev?.name || ''),
          deviceName: String(dev?.name || ''),
          value,
          speed: n(m?.speed),
          burn: n(m?.burn)
        });
      }
    }

    // Fold duplicate models across multiple devices when viewing All Devices.
    // The model total leads; each device's share stays for the row's device label.
    /** @type {Map<string, { id: string, value: number, speed: number, burn: number, deviceName: string, deviceRates: Map<string, { name: string, value: number }> }>} */
    const folded = new Map();
    for (const item of rawModels) {
      const existing = folded.get(item.id);
      const target = existing || { id: item.id, deviceName: item.deviceName, value: 0, speed: 0, burn: 0, deviceRates: new Map() };
      target.value += item.value;
      target.speed += item.speed;
      target.burn += item.burn;
      if (item.deviceKey) {
        const device = target.deviceRates.get(item.deviceKey);
        if (device) device.value += item.value;
        else target.deviceRates.set(item.deviceKey, { name: item.deviceName, value: item.value });
      }
      if (!existing) folded.set(item.id, target);
    }
    // Labels only distinguish rows when more than one device is producing. A
    // fleet sample lists only devices with a model breakdown; its deviceCount
    // includes the rest.
    const producingDevices = matchingDevices.filter((/** @type {any} */ dev) => n(burn ? dev?.burn : dev?.speed) > 0
      || (dev?.models || []).some((/** @type {any} */ m) => n(burn ? m?.burn : m?.speed) > 0)).length;
    const multiDevice = Math.max(producingDevices, selectedDeviceId === 'all' ? n(sample?.deviceCount) : 0) > 1;

    const models = Array.from(folded.values())
      .sort((a, b) => b.value - a.value || a.id.localeCompare(b.id))
      .map((entry) => {
        const vendor = usageCharts?.modelVendorFor?.(entry.id) || '';
        return {
          ...entry,
          deviceRates: multiDevice ? [...entry.deviceRates.values()].sort((a, b) => b.value - a.value || a.name.localeCompare(b.name)) : [],
          vendor,
          color: modelColor(entry.id),
          iconClass: vendor && hasBrandMask(vendor) ? `row-icon-${vendor} model-icon` : ''
        };
      });

    let scopedRateSamples = rateSamples;
    if (selectedDeviceId !== 'all') {
      const directSeries = mapLookup(options.rateSamplesByDevice, selectedDeviceId);
      if (Array.isArray(directSeries)) {
        scopedRateSamples = directSeries;
      } else {
        scopedRateSamples = rateSamples
          .filter((/** @type {any} */ entry) => Array.isArray(entry?.devices))
          .map((/** @type {any} */ entry) => {
            const dev = entry.devices.find((/** @type {any} */ d) => String(d?.id || '') === selectedDeviceId);
            if (!dev) return null;
            if (dev.speed != null || dev.burn != null) {
              return { at: entry.at, speed: n(dev.speed), burn: n(dev.burn) };
            }
            let devSpeed = 0;
            let devBurn = 0;
            for (const m of dev?.models || []) {
              devSpeed += n(m?.speed);
              devBurn += n(m?.burn);
            }
            return { at: entry.at, speed: devSpeed, burn: devBurn };
          })
          .filter(Boolean);
      }
    }

    const chart = tokenRateApi?.liveTokenRateChart
      ? tokenRateApi.liveTokenRateChart(scopedRateSamples, now, burn ? 'burn' : 'speed')
      : { points: [], peak: 1 };

    return {
      hasSample,
      idle,
      rateMode: /** @type {'speed' | 'burn'} */ (burn ? 'burn' : 'speed'),
      primaryValue,
      secondaryValue,
      speed,
      burn: burnVal,
      deviceCount: selectedDeviceId !== 'all' ? (hasSample ? 1 : 0) : n(sample?.deviceCount || matchingDevices.length),
      points: Array.isArray(chart?.points) ? chart.points : [],
      models
    };
  }

  /**
   * Renders a museum-grade shallow axonometric 3D skyline SVG from a `contribHeatmap` model.
   * Zero inline `style=` attributes (CSP `style-src 'self'`).
   *
   * @param {{ cells?: any[], monthLabels?: any[], weeks?: number }} heatModel
   * @param {{
   *   monthLabel?: (m: any) => string,
   *   dayMap?: Map<string, any> | Record<string, any>,
   *   metric?: 'tokens' | 'cost' | string,
   *   uid?: string,
   *   initialHidden?: boolean
   * }} [options]
   */
  function isometricHeatmapSvg(heatModel, options = {}) {
    const cells = Array.isArray(heatModel?.cells) ? heatModel.cells.slice() : [];
    if (cells.length === 0) return '';

    /** @param {unknown} v */
    const escXml = (v) => String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
    /** @param {number} v */
    const r2 = (v) => Math.round(v * 100) / 100;

    const metric = options.metric === 'tokens' ? 'tokens' : 'cost';
    const dayMap = options.dayMap || null;
    const prefix = escXml(options.uid || 'dashIso');
    const weeks = Math.max(1, Number(heatModel?.weeks) || (Math.max(...cells.map((c) => n(c.col))) + 1));

    // Shallow axonometric basis chosen so 52+ weeks × 7 days fit a tight ~3.2:1 landscape panorama.
    const UX = 11.4;
    const UY = 2.05;
    const VX = -7.6;
    const VY = 4.95;
    const S = 0.78;
    const PAD = (1 - S) / 2;
    const MIN_H = 5.5;
    const MAX_H = 44;
    const INACTIVE_H = 1.6;

    /** @param {number} col @param {number} row */
    const px = (col, row) => col * UX + row * VX;
    /** @param {number} col @param {number} row */
    const py = (col, row) => col * UY + row * VY;

    /** @param {any} c */
    const lookupValue = (c) => {
      const rec = dayMap
        ? (dayMap instanceof Map ? dayMap.get(c.date) : /** @type {Record<string, any>} */ (dayMap)[c.date])
        : null;
      const tokens = n(rec ? rec.tokens : c.tokens);
      const cost = n(rec ? rec.cost : c.cost);
      return {
        tokens,
        cost,
        val: metric === 'cost' ? cost : tokens
      };
    };

    const enriched = cells.map((c) => ({ ...c, ...lookupValue(c) }));
    const maxVal = enriched.reduce((mx, c) => Math.max(mx, c.val), 0);

    // Base plate bounds slightly expanded outside the 7xN grid.
    const bx0 = -0.35;
    const bx1 = weeks - 0.15;
    const by0 = -0.35;
    const by1 = 7.15;
    const basePts = [
      [px(bx0, by0), py(bx0, by0)],
      [px(bx1, by0), py(bx1, by0)],
      [px(bx1, by1), py(bx1, by1)],
      [px(bx0, by1), py(bx0, by1)]
    ];

    const labelRow = 7.72;
    const allXs = [...basePts.map((p) => p[0]), px(0, labelRow), px(weeks, labelRow)];
    const minX = r2(Math.min(...allXs) - 8);
    const maxX = r2(Math.max(...allXs) + 8);
    let minYBound = Math.min(...basePts.map((p) => p[1]));
    let maxYBound = Math.max(...basePts.map((p) => p[1]), py(weeks, labelRow) + 8);

    const defs = [1, 2, 3, 4].map((lvl) =>
      `<linearGradient id="${prefix}-top-${lvl}" x1="0%" y1="0%" x2="100%" y2="100%">`
      + `<stop offset="0%" class="iso-stop-top-a lvl-${lvl}"></stop>`
      + `<stop offset="100%" class="iso-stop-top-b lvl-${lvl}"></stop>`
      + `</linearGradient>`
      + `<linearGradient id="${prefix}-left-${lvl}" x1="0%" y1="0%" x2="0%" y2="100%">`
      + `<stop offset="0%" class="iso-stop-left-a lvl-${lvl}"></stop>`
      + `<stop offset="100%" class="iso-stop-left-b lvl-${lvl}"></stop>`
      + `</linearGradient>`
      + `<linearGradient id="${prefix}-right-${lvl}" x1="0%" y1="0%" x2="0%" y2="100%">`
      + `<stop offset="0%" class="iso-stop-right-a lvl-${lvl}"></stop>`
      + `<stop offset="100%" class="iso-stop-right-b lvl-${lvl}"></stop>`
      + `</linearGradient>`
    ).join('');

    const plateSvg = `<polygon class="iso-base-plate" points="${basePts.map((p) => `${r2(p[0])},${r2(p[1])}`).join(' ')}"></polygon>`;

    const gridLines = [];
    for (let w = 0; w <= weeks; w += 4) {
      gridLines.push(
        `<line class="iso-grid-line" x1="${r2(px(w, 0))}" y1="${r2(py(w, 0))}" x2="${r2(px(w, 7))}" y2="${r2(py(w, 7))}"></line>`
      );
    }

    // Painter's order: back-to-front so front columns cleanly occlude back columns.
    enriched.sort((a, b) => a.col - b.col || a.row - b.row);
    const hiddenAttr = options.initialHidden ? ' data-motion-hidden="true"' : '';

    const columnsSvg = enriched.map((c) => {
      const level = Math.max(0, Math.min(4, Math.round(n(c.intensity))));
      const active = level > 0 || c.val > 0;
      const ratio = active
        ? (maxVal > 0 && c.val > 0 ? Math.min(1, c.val / maxVal) : Math.max(0.15, level / 4))
        : 0;
      const h = active ? MIN_H + Math.pow(ratio, 0.65) * (MAX_H - MIN_H) : INACTIVE_H;

      const c0 = c.col + PAD;
      const c1 = c.col + 1 - PAD;
      const ro0 = c.row + PAD;
      const ro1 = c.row + 1 - PAD;

      const bx = [px(c0, ro0), px(c1, ro0), px(c1, ro1), px(c0, ro1)];
      const by = [py(c0, ro0), py(c1, ro0), py(c1, ro1), py(c0, ro1)];
      minYBound = Math.min(minYBound, Math.min(...by) - h - 4);
      /** @param {number} i */
      const bPt = (i) => `${r2(bx[i])},${r2(by[i])}`;
      /** @param {number} i */
      const tPt = (i) => `${r2(bx[i])},${r2(by[i] - h)}`;

      const leftFace = level > 0
        ? `<polygon class="iso-face-left lvl-${level}" fill="url(#${prefix}-left-${level})" points="${tPt(3)} ${tPt(2)} ${bPt(2)} ${bPt(3)}"></polygon>`
        : `<polygon class="iso-face-left lvl-0" points="${tPt(3)} ${tPt(2)} ${bPt(2)} ${bPt(3)}"></polygon>`;
      const rightFace = level > 0
        ? `<polygon class="iso-face-right lvl-${level}" fill="url(#${prefix}-right-${level})" points="${tPt(2)} ${tPt(1)} ${bPt(1)} ${bPt(2)}"></polygon>`
        : `<polygon class="iso-face-right lvl-0" points="${tPt(2)} ${tPt(1)} ${bPt(1)} ${bPt(2)}"></polygon>`;
      const topFace = level > 0
        ? `<polygon class="iso-face-top lvl-${level}" fill="url(#${prefix}-top-${level})" points="${tPt(0)} ${tPt(1)} ${tPt(2)} ${tPt(3)}"></polygon>`
        : `<polygon class="iso-face-top lvl-0" points="${tPt(0)} ${tPt(1)} ${tPt(2)} ${tPt(3)}"></polygon>`;
      const rim = level >= 3
        ? `<polyline class="iso-cap-rim lvl-${level}" points="${tPt(3)} ${tPt(2)} ${tPt(1)}"></polyline>`
        : '';

      return `<g class="iso-col lvl-${level}" data-d="${escXml(c.date)}" data-col="${c.col}" data-row="${c.row}" data-lvl="${level}" data-t="${Math.round(c.tokens)}" data-cost="${r2(c.cost)}"${hiddenAttr}>`
        + leftFace + rightFace + topFace + rim
        + `</g>`;
    }).join('');

    let lastLabelX = -Infinity;
    const monthsSvg = (heatModel?.monthLabels || []).map((m) => {
      const lx = px(n(m.col) + 0.5, labelRow);
      if (lx - lastLabelX < 28) return '';
      lastLabelX = lx;
      const ly = py(n(m.col) + 0.5, labelRow);
      maxYBound = Math.max(maxYBound, ly + 6);
      const label = options.monthLabel ? options.monthLabel(m) : String(m.label || '');
      return `<text class="heat-month iso-month" x="${r2(lx)}" y="${r2(ly)}" text-anchor="start">${escXml(label)}</text>`;
    }).join('');

    const minY = r2(minYBound - 5);
    const maxY = r2(maxYBound + 4);
    const vbWidth = r2(maxX - minX);
    const vbHeight = r2(maxY - minY);

    return `<svg class="dash-heatmap dash-heatmap--iso" viewBox="${minX} ${minY} ${vbWidth} ${vbHeight}" preserveAspectRatio="xMidYMid meet" aria-hidden="false">`
      + `<defs>${defs}</defs>`
      + `<g class="iso-plate-layer">${plateSvg}${gridLines.join('')}</g>`
      + `<g class="iso-towers-layer">${columnsSvg}</g>`
      + `<g class="iso-months-layer">${monthsSvg}</g>`
      + `</svg>`;
  }

  /**
   * Computes 2D/3D activity insights over a daily series:
   * per-weekday rhythm (`dayOfWeek: 0..6`), busiest weekday, top peak days with
   * top tool attribution, and rolling active-day averages.
   *
   * @param {any[]} daily
   * @param {{ metric?: 'tokens' | 'cost' | string, startDate?: string, endDate?: string, topLimit?: number }} [options]
   */
  function buildActivityInsights(daily, options = {}) {
    const metric = options.metric === 'cost' ? 'cost' : 'tokens';
    const startDate = options.startDate ? String(options.startDate).slice(0, 10) : '';
    const endDate = options.endDate ? String(options.endDate).slice(0, 10) : '';
    const topLimit = Math.max(1, Number(options.topLimit) || 3);

    /** @type {Array<{ dayOfWeek: number, total: number, count: number, avg: number, totalTokens: number, totalCost: number, share: number }>} */
    const weekdays = Array.from({ length: 7 }, (_, dayOfWeek) => ({
      dayOfWeek,
      total: 0,
      count: 0,
      avg: 0,
      totalTokens: 0,
      totalCost: 0,
      share: 0
    }));

    /** @type {any[]} */
    const activeEntries = [];
    let totalTokens = 0;
    let totalCost = 0;

    for (const row of Array.isArray(daily) ? daily : []) {
      const date = String(row?.date || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      if (startDate && date < startDate) continue;
      if (endDate && date > endDate) continue;

      const tokens = Math.max(0, n(row?.tokens));
      const cost = Math.max(0, n(row?.cost));
      const unpricedTokens = Math.max(0, n(row?.unpricedTokens));
      const value = metric === 'cost' ? cost : tokens;
      if (tokens <= 0 && cost <= 0) continue;

      totalTokens += tokens;
      totalCost += cost;

      const parsedDate = new Date(`${date}T00:00:00Z`);
      const dayOfWeek = Number.isNaN(parsedDate.getTime()) ? -1 : parsedDate.getUTCDay();
      if (dayOfWeek >= 0 && dayOfWeek <= 6) {
        const bucket = weekdays[dayOfWeek];
        bucket.total += value;
        bucket.totalTokens += tokens;
        bucket.totalCost += cost;
        bucket.count += 1;
      }

      let topClient = metric === 'cost' ? null : row?.topClient || null;
      if (!topClient && row?.perClient && typeof row.perClient === 'object') {
        const rawMetricMap = Object.fromEntries(
          Object.entries(row.perClient).map(([k, v]) => {
            const entry = /** @type {any} */ (v);
            const metricVal = metric === 'cost' ? n(entry?.cost) : n(entry?.tokens);
            return [k, metricVal];
          })
        );
        const topEntry = Object.entries(foldClientNumbers(rawMetricMap))
          .filter(([, val]) => val > 0)
          .sort((a, b) => b[1] - a[1])[0];
        if (topEntry) {
          topClient = {
            id: topEntry[0],
            label: clientDisplayLabel(topEntry[0]),
            color: clientColor(topEntry[0])
          };
        }
      }

      activeEntries.push({
        date,
        tokens,
        cost,
        unpricedTokens,
        value,
        topClient
      });
    }

    let maxWeekdayAvg = 0;
    for (const bucket of weekdays) {
      bucket.avg = bucket.count > 0 ? bucket.total / bucket.count : 0;
      if (bucket.avg > maxWeekdayAvg) maxWeekdayAvg = bucket.avg;
    }
    /** @type {typeof weekdays[0] | null} */
    let busiestWeekday = null;
    for (const bucket of weekdays) {
      bucket.share = maxWeekdayAvg > 0 ? bucket.avg / maxWeekdayAvg : 0;
      if (bucket.avg > 0 && (!busiestWeekday || bucket.avg > busiestWeekday.avg)) {
        busiestWeekday = bucket;
      }
    }

    const sortedPeaks = activeEntries
      .slice()
      .sort((a, b) => b.value - a.value || b.tokens - a.tokens || b.date.localeCompare(a.date))
      .slice(0, topLimit);
    const maxPeakVal = sortedPeaks[0]?.value || 0;
    const peakDays = sortedPeaks.map((entry) => ({
      ...entry,
      share: maxPeakVal > 0 ? entry.value / maxPeakVal : 0
    }));

    const activeDays = activeEntries.length;
    return {
      metric,
      weekdays,
      busiestWeekday,
      peakDays,
      activeDays,
      totalTokens,
      totalCost,
      dailyAvgTokens: activeDays > 0 ? totalTokens / activeDays : 0,
      dailyAvgCost: activeDays > 0 ? totalCost / activeDays : 0
    };
  }

  /**
   * Computes deterministic animation `flowPhase` offsets per connected component of active topology nodes.
   * Nodes and edges in the same connected path stay phase-locked; disjoint active components stagger
   * smoothly so separate workflows do not pulse in mechanical unison.
   *
   * @param {{ devices: any[], hubs: any[], endpoints: any[], devToHub: any[], hubToEnd: any[] } & Record<string, any>} graph
   */
  function assignTopologyFlowPhases(graph) {
    /** @type {Set<string>} */
    const activeNodes = new Set();
    /** @type {Map<string, Set<string>>} */
    const adj = new Map();
    /** @param {string} a @param {string} b */
    const link = (a, b) => {
      activeNodes.add(a);
      activeNodes.add(b);
      if (!adj.has(a)) adj.set(a, new Set());
      if (!adj.has(b)) adj.set(b, new Set());
      adj.get(a)?.add(b);
      adj.get(b)?.add(a);
    };

    for (const d of graph.devices) {
      if ((d.activeToolColors && d.activeToolColors.length > 0) || d.liveTokPerSec > 0) {
        activeNodes.add(`device:${d.id}`);
      }
    }
    for (const h of graph.hubs) {
      if (h.activeSessionCount > 0) activeNodes.add(`hub:${h.id}`);
    }
    for (const ep of graph.endpoints) {
      if (ep.isActive) activeNodes.add(`endpoint:${ep.id}`);
    }
    for (const e of graph.devToHub) {
      if (e.active) link(`device:${e.from}`, `hub:${e.to}`);
    }
    for (const e of graph.hubToEnd) {
      if (e.active) link(`hub:${e.from}`, `endpoint:${e.to}`);
    }

    /** @type {Map<string, number>} */
    const nodePhase = new Map();
    /** @type {Set<string>} */
    const visited = new Set();
    /** @param {string} key */
    const anchorPriorityKey = (key) => {
      if (key.startsWith('device:')) return `0:${key}`;
      if (key.startsWith('hub:')) return `1:${key}`;
      return `2:${key}`;
    };

    for (const start of activeNodes) {
      if (visited.has(start)) continue;
      const queue = [start];
      const nodes = [];
      let bestAnchor = anchorPriorityKey(start);
      visited.add(start);
      while (queue.length > 0) {
        const cur = /** @type {string} */ (queue.shift());
        nodes.push(cur);
        const cand = anchorPriorityKey(cur);
        if (cand < bestAnchor) bestAnchor = cand;
        for (const next of adj.get(cur) || []) {
          if (!visited.has(next)) {
            visited.add(next);
            queue.push(next);
          }
        }
      }
      // An unrelated path entering or leaving must not change this path's phase.
      let hash = 2166136261;
      for (let i = 0; i < bestAnchor.length; i++) {
        hash = Math.imul(hash ^ bestAnchor.charCodeAt(i), 16777619);
      }
      const phase = -1 - ((hash >>> 0) % 10000) / 10000;
      for (const nodeKey of nodes) nodePhase.set(nodeKey, phase);
    }

    for (const d of graph.devices) d.flowPhase = nodePhase.get(`device:${d.id}`) ?? 0;
    for (const h of graph.hubs) h.flowPhase = nodePhase.get(`hub:${h.id}`) ?? 0;
    for (const ep of graph.endpoints) ep.flowPhase = nodePhase.get(`endpoint:${ep.id}`) ?? 0;
    for (const e of graph.devToHub) {
      e.flowPhase = e.active
        ? (nodePhase.get(`device:${e.from}`) ?? nodePhase.get(`hub:${e.to}`) ?? 0)
        : 0;
    }
    for (const e of graph.hubToEnd) {
      e.flowPhase = e.active
        ? (nodePhase.get(`hub:${e.from}`) ?? nodePhase.get(`endpoint:${e.to}`) ?? 0)
        : 0;
    }
    return graph;
  }

  /**
   * Give each active workspace one phase for both legs of its route. Shared
   * devices and grouped sessions have one card, so keep their accents steady
   * when their routes run at different phases.
   *
   * @param {{ devices: any[], hubs: any[], endpoints: any[], devToHub: any[], hubToEnd: any[] } & Record<string, any>} graph
   * @param {any[]} workspaceCandidates
   * @param {Map<string, number>} offsets
   */
  function assignWorkspaceFlowPhases(graph, workspaceCandidates, offsets) {
    // Include active workspaces beyond the display cap so ranking changes cannot move their phases.
    const activeIds = new Set(workspaceCandidates
      .filter((hub) => hub.activeCount > 0 || hub.activeSessionCount > 0 || hub.raw?.activeDeviceIds?.length > 0)
      .map((hub) => hub.id));
    for (const id of offsets.keys()) {
      if (!activeIds.has(id)) offsets.delete(id);
    }
    const newIds = [...activeIds].filter((id) => !offsets.has(id)).sort();
    if (offsets.size === 0) {
      const slots = Math.max(4, newIds.length);
      newIds.forEach((id, index) => offsets.set(id, index / slots));
    } else if (newIds.length > 0) {
      const occupied = [...offsets.values()].sort((a, b) => a - b);
      for (const id of newIds) {
        // Split the longest gap on the cycle without changing any existing phase.
        let widest = 0;
        let startIndex = 0;
        for (let index = 0; index < occupied.length; index++) {
          const end = occupied[index + 1] ?? occupied[0] + 1;
          const gap = end - occupied[index];
          if (gap > widest) {
            widest = gap;
            startIndex = index;
          }
        }
        const midpoint = occupied[startIndex] + widest / 2;
        const offset = midpoint % 1;
        occupied.splice(midpoint >= 1 ? 0 : startIndex + 1, 0, offset);
        offsets.set(id, offset);
      }
    }

    const hubPhases = new Map([...offsets].map(([id, offset]) => [id, -1 - offset]));
    for (const hub of graph.hubs) hub.flowPhase = hubPhases.get(hub.id) ?? 0;

    /** @type {Map<string, number | null>} */
    const devicePhases = new Map();
    /** @type {Map<string, number | null>} */
    const endpointPhases = new Map();
    /** @param {Map<string, number | null>} phases @param {string} id @param {number} phase */
    const recordPhase = (phases, id, phase) => {
      const previous = phases.get(id);
      phases.set(id, previous === undefined || previous === phase ? phase : null);
    };
    for (const edge of graph.devToHub) {
      edge.flowPhase = edge.active ? hubPhases.get(edge.to) : 0;
      if (edge.active) recordPhase(devicePhases, edge.from, edge.flowPhase);
    }
    for (const edge of graph.hubToEnd) {
      edge.flowPhase = edge.active ? hubPhases.get(edge.from) : 0;
      if (edge.active) recordPhase(endpointPhases, edge.to, edge.flowPhase);
    }
    for (const device of graph.devices) {
      device.flowPhase = devicePhases.has(device.id) ? devicePhases.get(device.id) : 0;
    }
    for (const endpoint of graph.endpoints) {
      endpoint.flowPhase = endpointPhases.has(endpoint.id) ? endpointPhases.get(endpoint.id) : 0;
    }
    return graph;
  }

  /**
   * Session members that did not come from another device's delegation.
   *
   * @param {any} session
   * @param {Set<any>} remote
   */
  function ownRows(session, remote) {
    const rows = session.groupRows?.length ? session.groupRows : [session];
    return rows.filter((/** @type {any} */ row) => !remote.has(row));
  }

  /**
   * Finds subagents that ran on a different device from the conversation that
   * started them, and what is live only because of them. A device, workspace or
   * `device->workspace` route with live work of its own is never `only`. Any of
   * them is `helperOnly` when all its sessions, live or not, were delegated to it, and
   * `subagentOnly` when all of them are subagents, wherever they ran.
   *
   * @param {any[]} sessions
   * @param {(row: any) => string} deviceIdOf
   * @param {(row: any) => string} hubIdOf
   */
  function readDelegation(sessions, deviceIdOf, hubIdOf) {
    const remote = new Set();
    const own = new Set();
    const delegated = new Set();
    const started = new Set();
    const helped = new Set();
    const main = new Set();
    for (const session of sessions) {
      const rows = session.groupRows?.length ? session.groupRows : [session];
      const home = new Set(session.subagentGroup === true
        ? rows.filter((/** @type {any} */ row) => row.groupRole !== 'subagent').map(deviceIdOf).filter(Boolean) : []);
      for (const row of rows) {
        const deviceId = deviceIdOf(row);
        const away = row.groupRole === 'subagent' && home.size > 0 && Boolean(deviceId) && !home.has(deviceId);
        if (away) remote.add(row);
        const hubId = hubIdOf(row);
        // A just-finished run still shows, so it still explains its device's rate.
        const live = row.isActive || row.activityState === 'ended';
        // Device ids are free text, so each kind of key is kept apart.
        for (const key of [deviceId && `device:${deviceId}`, hubId && `hub:${hubId}`, deviceId && hubId && `route:${deviceId}->${hubId}`]) {
          if (!key) continue;
          (away ? helped : started).add(key);
          if (row.groupRole !== 'subagent') main.add(key);
          if (live) (away ? delegated : own).add(key);
        }
      }
    }
    return {
      remote,
      only: (/** @type {string} */ key) => delegated.has(key) && !own.has(key),
      helperOnly: (/** @type {string} */ key) => helped.has(key) && !started.has(key),
      subagentOnly: (/** @type {string} */ key) => (helped.has(key) || started.has(key)) && !main.has(key)
    };
  }

  /**
   * Builds a 3-tier Live Neural Flow graph linking Devices -> Workspaces/Tools -> Sessions/Models.
   * Uses workspace/session data when available and falls back to Tools -> Models.
   *
   * @param {{
   *   fleet?: any,
   *   activeMachine?: any,
   *   hero?: any,
   *   tools?: any[],
   *   models?: any[],
   *   sessions?: any[],
   *   workspaces?: any[],
   *   isSynced?: boolean
   * }} [overview]
   * @param {{
   *   maxDevices?: number,
   *   maxHubs?: number,
   *   maxEndpoints?: number,
   *   flowMode?: 'sync' | 'stagger',
   *   workspaceFlowOffsets?: Map<string, number>
   * }} [options]
   */
  function buildTopologyGraph(overview = {}, options = {}) {
    const flowMode = options.flowMode === 'stagger' ? 'stagger' : 'sync';
    const fleet = overview?.fleet || {};
    const hero = overview?.hero || {};
    const tools = Array.isArray(overview?.tools) ? overview.tools.filter(row => row.tokens > 0) : [];
    const models = Array.isArray(overview?.models) ? overview.models.filter(row => row.tokens > 0) : [];
    const sessions = Array.isArray(overview?.sessions) ? overview.sessions : [];
    const workspaces = Array.isArray(overview?.workspaces) ? overview.workspaces : [];
    const workspaceFlowOffsets = options.workspaceFlowOffsets ?? new Map();
    if (flowMode === 'sync' || (!sessions.length && !workspaces.length)) workspaceFlowOffsets.clear();

    /** @param {unknown} val @param {number} fallback */
    const clampCap = (val, fallback) => {
      const num = Math.floor(Number(val));
      return Number.isFinite(num) && num > 0 ? num : fallback;
    };
    const maxDevices = clampCap(options?.maxDevices, 32);
    const maxHubs = clampCap(options?.maxHubs, 32);
    const maxEndpoints = clampCap(options?.maxEndpoints, 40);

    /** @type {any[]} */
    const candidateMachines = overview?.activeMachine
      ? [overview.activeMachine]
      : (Array.isArray(fleet?.machines) ? fleet.machines : []);

    /** @type {any[]} */
    let devices = candidateMachines
      .slice()
      .sort((/** @type {any} */ a, /** @type {any} */ b) =>
        (n(b?.activeSessionCount) - n(a?.activeSessionCount))
        || (Number(n(b?.liveTokPerSec) > 0) - Number(n(a?.liveTokPerSec) > 0))
        || (n(b?.tokens) - n(a?.tokens))
        || String(a?.name || '').localeCompare(String(b?.name || ''))
      )
      .slice(0, maxDevices)
      .map((/** @type {any} */ m) => ({
        id: String(m.deviceId || 'local'),
        deviceId: String(m.deviceId || 'local'),
        name: String(m.name || m.deviceId || 'Device'),
        deviceKind: String(m.deviceKind || 'desktop'),
        isLocal: Boolean(m.isLocal),
        online: m.online !== false && m.stale !== true,
        stale: m.stale === true,
        tokens: Math.max(0, n(m.tokens)),
        cost: Math.max(0, n(m.cost)),
        unpricedTokens: Math.max(0, n(m.unpricedTokens)),
        accountingStatus: m.accountingStatus,
        share: fleet.aggregateAccounting?.hasShares === false ? 0 : Math.max(0, n(m.share)),
        liveTokPerSec: Math.max(0, n(m.liveTokPerSec)),
        activeSessionCount: Math.max(0, n(m.activeSessionCount)),
        activeWorkspace: String(m.activeWorkspace || ''),
        cardProject: String(m.cardProject || ''),
        topClients: Array.isArray(m.topClients) ? m.topClients : [],
        activeToolColors: /** @type {string[]} */ ([]),
        raw: m
      }));

    if (devices.length === 0 && !overview?.isSynced && (n(hero.tokens) > 0 || sessions.length > 0 || tools.length > 0)) {
      devices = [{
        id: 'local',
        deviceId: 'local',
        name: 'Local',
        deviceKind: 'desktop',
        isLocal: true,
        online: true,
        stale: false,
        tokens: Math.max(0, n(hero.tokens)),
        cost: Math.max(0, n(hero.cost)),
        unpricedTokens: Math.max(0, n(hero.unpricedTokens)),
        accountingStatus: hero.accountingStatus,
        share: fleet.aggregateAccounting?.hasShares ? 1 : 0,
        liveTokPerSec: Math.max(0, n(hero.liveTokPerSec)),
        activeSessionCount: sessions.filter((s) => s.isActive).length,
        activeWorkspace: String(workspaces[0]?.name || ''),
        cardProject: deviceCardProject(sessions),
        topClients: tools.slice(0, 3),
        activeToolColors: [],
        raw: null
      }];
    }

    const totalDevices = candidateMachines.length || devices.length;

    /** @type {Map<string, any>} */
    const deviceById = new Map(devices.map((d) => [d.id, d]));
    const singleLocalFallbackId = !overview?.isSynced && devices.length === 1 && devices[0]?.isLocal
      ? devices[0].id
      : '';
    /** @param {any} session */
    const resolveSessionDeviceId = (session) => {
      if (session?.sourceDevice?.ambiguous === true) return '';
      const explicitId = String(session?.sourceDevice?.deviceId || '').trim();
      if (explicitId) return deviceById.has(explicitId) ? explicitId : '';
      if (session?.sourceDevice) return '';
      if (session?.isNativeLocal === true) {
        const localDev = devices.find((d) => d.isLocal);
        return localDev ? localDev.id : '';
      }
      return singleLocalFallbackId;
    };

    if (devices.length === 0) {
      workspaceFlowOffsets.clear();
      return {
        mode: 'sessions',
        devices: [],
        hubs: [],
        endpoints: [],
        devToHub: [],
        hubToEnd: [],
        counts: { devices: 0, hubs: 0, endpoints: 0, activeEdges: 0 },
        totals: { devices: 0, hubs: 0, endpoints: 0 },
        overflow: { devices: 0, hubs: 0, endpoints: 0 }
      };
    }

    if (sessions.length > 0 || workspaces.length > 0) {
      /** @type {Map<string, Map<string, number>>} */
      const activeTools = new Map();
      for (const session of sessions) {
        const rows = session.groupRows?.length ? session.groupRows : [session];
        for (const row of rows) {
          if (!row.isActive) continue;
          const deviceId = resolveSessionDeviceId(row);
          const client = canonicalClientKey(row.client);
          if (!deviceId || !client) continue;
          const counts = activeTools.get(deviceId) || new Map();
          counts.set(client, (counts.get(client) || 0) + 1);
          activeTools.set(deviceId, counts);
        }
      }
      for (const device of devices) {
        const tools = [...(activeTools.get(device.id) || [])]
          .sort(([a, countA], [b, countB]) => countB - countA || a.localeCompare(b));
        device.activeToolColors = [...new Set(tools.map(([client]) => clientColor(client)))].slice(0, 3);
      }

      /** @type {Map<string, any>} */
      const wsLookup = new Map();
      for (const ws of workspaces) {
        const nameKey = projectRowsApi.canonicalProjectKey(ws?.name);
        if (nameKey && !wsLookup.has(nameKey)) wsLookup.set(nameKey, ws);
      }

      /** @param {any} s */
      const sessionHubKey = (s) => {
        const key = projectRowsApi.canonicalProjectKey(s?.projectLabel);
        return key ? `ws:${key}` : '';
      };

      const delegation = readDelegation(sessions, resolveSessionDeviceId, sessionHubKey);

      // Rank workspace hubs across all sessions/workspaces in scope by live activity then volume.
      /** @type {Map<string, any>} */
      const candidateHubs = new Map();
      // Active tool colours per device->workspace link, from every session in scope
      // (not only the visible endpoints) so a link names all the tools running on it.
      /** @type {Map<string, Set<string>>} */
      const linkToolColors = new Map();
      for (const s of sessions) {
        const activeHubs = new Set();
        for (const member of s.groupRows?.length ? s.groupRows : [s]) {
          const hubId = sessionHubKey(member);
          if (!hubId) continue;
          const label = String(member?.projectLabel || '').trim();
          const ws = wsLookup.get(projectRowsApi.canonicalProjectKey(label));
          let hub = candidateHubs.get(hubId);
          if (!hub) {
            hub = {
              id: hubId,
              name: ws?.name || label || '',
              isGeneral: !label,
              tokens: ws ? n(ws.tokens) : 0,
              cost: ws ? n(ws.cost) : 0,
              unpricedTokens: ws ? n(ws.unpricedTokens) : 0,
              activeSessionCount: ws ? n(ws.activeSessionCount) : 0,
              barBackground: String(ws?.barBackground || ''),
              clients: Array.isArray(ws?.clients) ? ws.clients : [],
              clientTokens: /** @type {Record<string, number>} */ ({ ...ws?.clientTokens }),
              color: member.color || '#6ab4f0',
              activeToolColors: /** @type {string[]} */ ([]),
              sessionTokens: 0,
              activeCount: 0,
              raw: ws || null
            };
            candidateHubs.set(hubId, hub);
          }
          hub.sessionTokens += Math.max(0, n(member.totalTokens));
          if (member.isActive) {
            const client = canonicalClientKey(member.client);
            if (client) {
              const color = clientColor(client);
              if (!hub.activeToolColors.includes(color)) hub.activeToolColors.push(color);
              const devId = resolveSessionDeviceId(member);
              if (devId && !delegation.remote.has(member)) {
                const linkKey = `${devId}->${hubId}`;
                const colors = linkToolColors.get(linkKey) || new Set();
                colors.add(color);
                linkToolColors.set(linkKey, colors);
              }
            }
            if (!activeHubs.has(hubId)) {
              activeHubs.add(hubId);
              hub.activeCount += 1;
              if (!ws) hub.activeSessionCount += 1;
            }
          }
          if (!ws) {
            hub.tokens += Math.max(0, n(member.totalTokens));
            hub.cost += Math.max(0, n(member.costUsd));
            hub.unpricedTokens += Math.max(0, n(member.unpricedTokens));
          }
          const memberClient = String(member.client || '');
          if (memberClient && !hub.clients.includes(memberClient)) {
            hub.clients = [...hub.clients, memberClient];
          }
          if (memberClient && !ws) {
            hub.clientTokens[memberClient] = n(hub.clientTokens[memberClient]) + Math.max(0, n(member.totalTokens));
          }
        }
      }

      // Include every ranked workspace even if its sessions fell outside the visible slice.
      for (const ws of workspaces) {
        const label = String(ws?.name || '').trim();
        if (!label) continue;
        const hubId = `ws:${projectRowsApi.canonicalProjectKey(label)}`;
        if (!candidateHubs.has(hubId)) {
          candidateHubs.set(hubId, {
            id: hubId,
            name: label,
            isGeneral: false,
            tokens: n(ws.tokens),
            cost: n(ws.cost),
            unpricedTokens: n(ws.unpricedTokens),
            activeSessionCount: n(ws.activeSessionCount),
            barBackground: String(ws.barBackground || ''),
            clients: Array.isArray(ws.clients) ? ws.clients : [],
            clientTokens: { ...ws.clientTokens },
            color: '#6ab4f0',
            activeToolColors: [],
            sessionTokens: 0,
            activeCount: 0,
            raw: ws
          });
        }
      }

      const sortedHubs = Array.from(candidateHubs.values())
        .sort((a, b) =>
          (b.activeCount - a.activeCount)
          || (b.activeSessionCount - a.activeSessionCount)
          || (b.tokens - a.tokens)
          || (b.sessionTokens - a.sessionTokens)
        );
      // A session without a drawn workspace is dropped, so the cap keeps live workspaces and
      // those of the most recent sessions before large old ones.
      const recentHubIds = [...new Set(sessions.map((s) => sessionHubKey(s.groupRows?.[0] || s)).filter(Boolean))];
      const keepOrder = new Set([
        ...sortedHubs.filter((hub) => hub.activeCount > 0 || hub.activeSessionCount > 0).map((hub) => hub.id),
        ...recentHubIds,
        ...sortedHubs.map((hub) => hub.id)
      ]);
      const keptHubIds = new Set([...keepOrder].slice(0, maxHubs));
      const hubs = sortedHubs.filter((hub) => keptHubIds.has(hub.id));
      for (const hub of hubs) {
        hub.activeToolColors.sort();
        hub.clientMarks = clientMarks(hub.clients, hub.clientTokens);
        hub.delegatedOnly = delegation.only(`hub:${hub.id}`);
        hub.helperOnly = delegation.helperOnly(`hub:${hub.id}`);
        // Where its latest session ranks, also for sessions past the endpoint cap. -1 has none listed.
        hub.recentRank = recentHubIds.indexOf(hub.id);
        hub.subagentOnly = hub.recentRank < 0 && delegation.subagentOnly(`hub:${hub.id}`);
      }
      const visibleHubSet = new Set(hubs.map((h) => h.id));

      /** @param {any} session */
      const memberHubKeys = (session) => (session.groupRows?.length ? session.groupRows : [session]).map(sessionHubKey);
      const endpoints = sessions
        .filter((s) => memberHubKeys(s).some(/** @param {string} key */ key => !key || visibleHubSet.has(key)))
        .slice(0, maxEndpoints)
        .map((s) => {
          // Unknown owners disqualify the group label but not individual edges.
          const owners = new Set((s.groupRows?.length ? s.groupRows : [s]).map(resolveSessionDeviceId));
          const memberDeviceIds = Array.from(owners).filter(Boolean);
          return {
            id: String(s.key),
            hubId: memberHubKeys(s).find(/** @param {string} key */ key => visibleHubSet.has(key)) || '',
            deviceId: owners.size === 1 ? memberDeviceIds[0] || '' : '',
            memberDeviceIds,
            ownDeviceIds: Array.from(new Set(ownRows(s, delegation.remote).map(resolveSessionDeviceId))).filter(Boolean),
            remoteDeviceIds: new Map((s.groupRows || []).filter((/** @type {any} */ row) => delegation.remote.has(row))
              .map((/** @type {any} */ row) => [row.key, resolveSessionDeviceId(row)])),
            title: String(s.title || s.sessionId || s.key),
            client: String(s.client || ''),
            clientLabel: String(s.clientLabel || ''),
            projectLabel: String(s.projectLabel || ''),
            latestModel: String(s.latestModel || ''),
            modelLabel: String(s.modelLabel || s.latestModel || ''),
            // The card follows every run of the main conversation, even when
            // branches fold. The hover label and token total cover the group.
            mainModelLabel: s.subagentGroup ? sessionRowsApi.sessionModelLabel({
              latestModel: s.latestModel,
              models: sessionModelTotals(s.groupRows.filter((/** @type {any} */ row) => row.groupRole === 'main'))
            }) : undefined,
            reasoningEffort: s.reasoningEffort,
            iconClass: String(s.iconClass || ''),
            color: String(s.color || '#6ab4f0'),
            totalTokens: Math.max(0, n(s.totalTokens)),
            costUsd: Math.max(0, n(s.costUsd)),
            unpricedTokens: Math.max(0, n(s.unpricedTokens)),
            activityState: String(s.activityState || 'idle'),
            isActive: Boolean(s.isActive),
            context: s.context || null,
            subagentCount: Math.max(0, n(s.subagentCount)),
            groupCount: Math.max(0, n(s.groupCount)),
            groupKind: String(s.groupKind || ''),
            groupDetail: String(s.groupDetail || ''),
            sessionGroup: String(s.sessionGroup || ''),
            deviceName: String(s.deviceName || s.sourceDevice?.name || ''),
            raw: s
          };
        });

      const totalEndTokens = endpoints.reduce((sum, ep) => sum + ep.totalTokens, 0) || 1;

      /** @type {Map<string, any>} */
      const devToHubMap = new Map();
      /**
       * Accumulates directed device-to-workspace tokens and activity onto the Live Flow edge map.
       *
       * @param {string} devId
       * @param {string} hubId
       * @param {number} edgeTokens
       * @param {string} edgeColor
       * @param {boolean} isEdgeActive
       * @param {number} countIncrement
       */
      const addDevToHubEdge = (devId, hubId, edgeTokens, edgeColor, isEdgeActive, countIncrement) => {
        if (!devId || !hubId) return;
        const edgeKey = `${devId}->${hubId}`;
        let edge = devToHubMap.get(edgeKey);
        if (!edge) {
          const dev = deviceById.get(devId);
          edge = {
            id: `d2h:${edgeKey}`,
            from: devId,
            to: hubId,
            tokens: 0,
            share: 0,
            active: false,
            liveRate: dev ? n(dev.liveTokPerSec) : 0,
            color: edgeColor,
            sessionCount: 0
          };
          devToHubMap.set(edgeKey, edge);
        }
        edge.tokens += Math.max(0, n(edgeTokens));
        edge.sessionCount += countIncrement;
        if (isEdgeActive) {
          edge.active = true;
          edge.color = edgeColor;
        }
      };

      const hubToEnd = [];
      for (const ep of endpoints) {
        const seenDeviceEdges = new Set();
        const endpointEdges = new Map();
        const members = ep.raw.groupRows?.length ? ep.raw.groupRows : [ep.raw];
        for (const member of members) {
          const hubId = sessionHubKey(member);
          if (!visibleHubSet.has(hubId)) continue;
          const devId = resolveSessionDeviceId(member);
          const tokens = Math.max(0, n(member.totalTokens));
          const color = String(member.color || ep.color);
          if (devId) {
            const key = `${devId}->${hubId}`;
            addDevToHubEdge(devId, hubId, tokens, color, Boolean(member.isActive), seenDeviceEdges.has(key) ? 0 : 1);
            seenDeviceEdges.add(key);
          }
          let edge = endpointEdges.get(hubId);
          if (!edge) {
            edge = {
              id: `h2e:${hubId}->${ep.id}`, from: hubId, to: ep.id,
              tokens: 0, share: 0, active: false, state: 'idle', liveRate: 0, color: ep.color,
              deviceIds: [], ownDeviceIds: [], delegatedOnly: true, current: false
            };
            endpointEdges.set(hubId, edge);
          }
          edge.tokens += tokens;
          // The first row stands for the group. Older ones only say where it once ran.
          if (member === members[0] || member.isActive || member.activityState === 'ended') edge.current = true;
          if (devId && !edge.deviceIds.includes(devId)) edge.deviceIds.push(devId);
          if (!delegation.remote.has(member)) {
            edge.delegatedOnly = false;
            if (devId && !edge.ownDeviceIds.includes(devId)) edge.ownDeviceIds.push(devId);
          }
          if (member.isActive) {
            edge.active = true;
            edge.state = member.activityState || ep.activityState;
            edge.liveRate = Math.max(1, edge.liveRate, n(deviceById.get(devId)?.liveTokPerSec));
          }
        }
        for (const edge of endpointEdges.values()) {
          edge.share = edge.tokens / totalEndTokens;
          hubToEnd.push(edge);
        }
      }

      // Use the workspace total even when some of its session endpoints are hidden.
      for (const hub of hubs) {
        const confirmedDeviceIds = Array.isArray(hub.raw?.deviceIds) ? hub.raw.deviceIds : [];
        const wsDeviceTokens = hub.raw?.deviceTokens && typeof hub.raw.deviceTokens === 'object' ? hub.raw.deviceTokens : {};
        const wsActiveDeviceIds = new Set(Array.isArray(hub.raw?.activeDeviceIds) ? hub.raw.activeDeviceIds : []);
        for (const devId of confirmedDeviceIds) {
          const matchedDev = deviceById.get(devId);
          if (!matchedDev) continue;
          const edgeKey = `${matchedDev.id}->${hub.id}`;
          const edge = devToHubMap.get(edgeKey);
          const hasDeviceTotal = Object.hasOwn(wsDeviceTokens, matchedDev.id);
          const devTokens = Math.max(0, n(wsDeviceTokens[matchedDev.id]));
          if (edge) {
            if (hasDeviceTotal) edge.tokens = devTokens;
            if (wsActiveDeviceIds.has(matchedDev.id)) edge.active = true;
          } else {
            const active = wsActiveDeviceIds.has(matchedDev.id);
            devToHubMap.set(edgeKey, {
              id: `d2h:${edgeKey}`,
              from: matchedDev.id,
              to: hub.id,
              tokens: hasDeviceTotal ? devTokens : Math.round(hub.tokens / Math.max(1, confirmedDeviceIds.length)),
              share: 0,
              active,
              liveRate: active ? n(matchedDev.liveTokPerSec) : 0,
              color: hub.color,
              sessionCount: 0
            });
          }
        }
      }

      const devToHub = Array.from(devToHubMap.values());
      const maxD2H = devToHub.reduce((mx, e) => Math.max(mx, e.tokens), 0) || 1;
      for (const edge of devToHub) {
        edge.share = edge.tokens / maxD2H;
        // Same order as the workspace border gradient, so the primary colour is stable
        // instead of whichever active session the endpoint loop happened to visit last.
        edge.toolColors = edge.active ? [...(linkToolColors.get(`${edge.from}->${edge.to}`) || [])].sort() : [];
        if (edge.toolColors.length) edge.color = edge.toolColors[0];
        edge.delegatedOnly = delegation.only(`route:${edge.from}->${edge.to}`);
        edge.helperOnly = delegation.helperOnly(`route:${edge.from}->${edge.to}`);
      }
      for (const device of devices) {
        device.delegatedOnly = delegation.only(`device:${device.id}`);
      }

      const activeEdges = devToHub.filter((e) => e.active).length + hubToEnd.filter((e) => e.active).length;
      const graph = {
        mode: 'sessions',
        flowMode,
        devices,
        hubs,
        endpoints,
        devToHub,
        hubToEnd,
        counts: {
          devices: devices.length,
          hubs: hubs.length,
          endpoints: endpoints.length,
          activeEdges
        },
        totals: {
          devices: totalDevices,
          hubs: sortedHubs.length,
          endpoints: sessions.length
        },
        overflow: {
          devices: Math.max(0, totalDevices - devices.length),
          hubs: Math.max(0, sortedHubs.length - hubs.length),
          endpoints: Math.max(0, sessions.length - endpoints.length)
        }
      };
      return flowMode === 'stagger' ? assignWorkspaceFlowPhases(graph, sortedHubs, workspaceFlowOffsets) : graph;
    }

    // Fallback without workspace or session data: Devices -> Tools -> Models.
    const hubs = tools.slice(0, maxHubs).map((row) => ({
      id: `tool:${row.id}`,
      toolId: row.id,
      name: String(row.label || row.id),
      isGeneral: false,
      tokens: Math.max(0, n(row.tokens)),
      cost: Math.max(0, n(row.cost)),
      unpricedTokens: Math.max(0, n(row.unpricedTokens)),
      activeSessionCount: 0,
      iconClass: String(row.iconClass || ''),
      color: String(row.color || '#6ab4f0'),
      barBackground: '',
      clients: [],
      raw: row
    }));

    const endpoints = models.slice(0, maxEndpoints).map((m) => ({
      id: `model:${m.id}`,
      modelId: m.id,
      title: String(m.label || m.id),
      client: String(m.vendor || ''),
      clientLabel: String(m.vendor || ''),
      projectLabel: '',
      latestModel: String(m.id),
      iconClass: String(m.iconClass || ''),
      color: String(m.color || '#6ab4f0'),
      totalTokens: Math.max(0, n(m.tokens)),
      costUsd: Math.max(0, n(m.cost)),
      unpricedTokens: Math.max(0, n(m.unpricedTokens)),
      activityState: 'idle',
      isActive: false,
      context: null,
      subagentCount: 0,
      deviceName: '',
      raw: m
    }));

    /** @type {any[]} */
    const devToHub = [];
    const hubByToolId = new Map(hubs.map((h) => [h.toolId, h]));
    for (const dev of devices) {
      /** @type {any[]} */
      const rawClients = Array.isArray(dev.topClients) ? dev.topClients : [];
      const matchedClients = rawClients.filter((/** @type {any} */ c) => hubByToolId.has(c.id));
      const clientList = matchedClients.length > 0
        ? matchedClients
        : (dev.raw == null ? hubs.map((h) => ({ id: h.toolId, tokens: h.tokens, color: h.color })) : []);
      for (const c of clientList) {
        const hub = hubByToolId.get(c.id);
        if (!hub) continue;
        devToHub.push({
          id: `d2h:${dev.id}->${hub.id}`,
          from: dev.id,
          to: hub.id,
          tokens: Math.max(0, n(c.tokens)),
          share: 0,
          active: dev.liveTokPerSec > 0,
          liveRate: n(dev.liveTokPerSec),
          color: hub.color,
          sessionCount: 0
        });
      }
    }
    const maxD2H = devToHub.reduce((mx, e) => Math.max(mx, e.tokens), 0) || 1;
    for (const edge of devToHub) edge.share = edge.tokens / maxD2H;

    /** @type {any[]} */
    const hubToEnd = [];
    for (const hub of hubs) {
      for (const mod of hub.raw?.models || []) {
        const epId = `model:${mod.id}`;
        const ep = endpoints.find((item) => item.id === epId);
        if (!ep) continue;
        hubToEnd.push({
          id: `h2e:${hub.id}->${ep.id}`,
          from: hub.id,
          to: ep.id,
          tokens: Math.max(0, n(mod.tokens)),
          share: ep.totalTokens > 0 ? Math.min(1, n(mod.tokens) / ep.totalTokens) : 0,
          active: false,
          state: 'idle',
          liveRate: 0,
          color: ep.color
        });
      }
    }

    const activeEdges = devToHub.filter((e) => e.active).length;
    const graph = {
      mode: 'tools',
      flowMode,
      devices,
      hubs,
      endpoints,
      devToHub,
      hubToEnd,
      counts: {
        devices: devices.length,
        hubs: hubs.length,
        endpoints: endpoints.length,
        activeEdges
      },
      totals: {
        devices: totalDevices,
        hubs: tools.length,
        endpoints: models.length
      },
      overflow: {
        devices: Math.max(0, totalDevices - devices.length),
        hubs: Math.max(0, tools.length - hubs.length),
        endpoints: Math.max(0, models.length - endpoints.length)
      }
    };
    return flowMode === 'stagger' ? assignTopologyFlowPhases(graph) : graph;
  }

  // Live Flow fits a frame of one height (`.dash-topo-wrap`), so work that starts or
  // ends never moves the page. A column has room for four two-line cards, or for
  // seven one-line ones, above its fold card. Only opening the flow makes it taller.
  const FLOW_FULL_CARDS = 4;
  const FLOW_SESSION_LIMIT = 7;
  // The workspace and device columns have no fold card, so four two-line cards leave
  // room for a one-line one. Heights are in px, with the gap, at the standard text size.
  const FLOW_NODE_LIMIT = 8;
  const FLOW_NODE_HEIGHT = 62;
  const FLOW_NODE_LINE_HEIGHT = 34;
  const FLOW_FINISHED_SUBAGENT_ROWS = 3;
  // The subagent column in px, gaps included, as dashboard.css draws it at the standard
  // text size. It gives way past the room, and takes a step back only below the return,
  // so one subagent starting or finishing does not flip it back and forth.
  const FLOW_SUBAGENT_ROOM = 284;
  const FLOW_SUBAGENT_RETURN = 230;
  const FLOW_SUBAGENT_HEIGHT = 45;
  const FLOW_SUBAGENT_LINE_HEIGHT = 29;
  const FLOW_SUBAGENT_FRAME_HEIGHT = 31;
  const FLOW_SUBAGENT_FOLD_HEIGHT = 34;
  const FLOW_SUBAGENT_BRANCH_GAP = 7;
  // An opened flow has the room, but a list of dozens would bury the sessions. Past these,
  // a session's subagents fold, except a lone one: its card is no taller than a fold card.
  const FLOW_OPEN_SUBAGENTS = 12;
  // How the column gives way, finished subagents first: they fold, then leave, the running
  // ones take one line, and a device's frame becomes an icon. When that is not enough, the
  // session with the most names folds its last ones, until the rest fit.
  const FLOW_SUBAGENT_STEPS = [
    { finished: 'shown', compact: false, framed: true },
    { finished: 'folded', compact: false, framed: true },
    { finished: 'left out', compact: false, framed: true },
    { finished: 'left out', compact: true, framed: true },
    { finished: 'left out', compact: true, framed: false }
  ];

  /**
   * One session's subagents: the running ones, then finished ones in the few rows left
   * over. Folding just one would save nothing, so it is shown.
   *
   * @param {any[]} rows
   * @param {number} liveRoom
   * @param {number} finishedRoom
   */
  function flowSubagents(rows, liveRoom, finishedRoom) {
    const live = rows.filter((row) => row.isActive);
    const finished = rows.filter((row) => !row.isActive);
    const named = live.length - liveRoom === 1 ? live.length : liveRoom;
    const spare = Math.min(finishedRoom, Math.max(0, FLOW_FINISHED_SUBAGENT_ROWS - live.length));
    const folded = [...live.slice(named), ...finished.slice(spare)];
    return folded.length === 1 ? { shown: [...live, ...finished], folded: [] }
      : { shown: [...live.slice(0, named), ...finished.slice(0, spare)], folded };
  }

  /**
   * The same in a closed flow, at one of FLOW_SUBAGENT_STEPS. Once finished subagents
   * give way, a session with nothing else to show has no branch.
   *
   * @param {any[]} rows
   * @param {string} finished
   */
  function closedFlowSubagents(rows, finished) {
    if (finished === 'shown') return flowSubagents(rows, Infinity, Infinity);
    const live = rows.filter((row) => row.isActive);
    return finished === 'folded' && live.length > 0 ? flowSubagents(rows, Infinity, 0) : { shown: live, folded: [] };
  }

  /** @param {any} ep */
  const flowGroupRows = (ep) => (ep.raw?.subagentGroup === true && Array.isArray(ep.raw.groupRows) ? ep.raw.groupRows : []);
  /** @param {any} ep */
  const flowSubagentRows = (ep) => flowGroupRows(ep).filter((/** @type {any} */ row) => row.groupRole === 'subagent');

  /** @param {any} row */
  const flowSubagentPlaceKey = (row) => String(row.conversationId || row.key);

  /**
   * What a session's place is kept under: its conversation. Its own id changes with its
   * first subagent, and one conversation can go on under a new usage row.
   *
   * @param {any} ep
   * @returns {string}
   */
  function flowPlaceKey(ep) {
    return String((flowGroupRows(ep)[0] || ep.raw)?.conversationId || ep.id);
  }

  /**
   * The running sessions and subagents, newest start first. `places` is the last draw's
   * own result: whatever still runs keeps its place, however much usage it reports, and
   * whatever started since goes on top. Stopping gives the place up. One that is not
   * listed at all, such as under another device's filter, has not stopped.
   *
   * @param {string[]} places
   * @param {any[]} endpoints
   */
  function flowPlaces(places, endpoints) {
    const cards = endpoints.flatMap((ep) => [
      { key: flowPlaceKey(ep), isActive: ep.isActive },
      ...flowSubagentRows(ep).map((/** @type {any} */ row) => ({ key: flowSubagentPlaceKey(row), isActive: row.isActive }))
    ]);
    const listed = new Set(cards.map((card) => card.key));
    const running = new Set(cards.filter((card) => card.isActive).map((card) => card.key));
    const known = new Set(places);
    return [...[...running].filter((key) => !known.has(key)), ...places.filter((key) => running.has(key) || !listed.has(key))];
  }

  /**
   * Running rows by their place, then the others as they came. Usage must not swap two rows
   * of one conversation either.
   *
   * @param {any[]} rows
   * @param {string[]} places
   * @param {(row: any) => string} keyOf
   */
  function inFlowPlace(rows, places, keyOf) {
    const placeByKey = new Map(places.map((key, index) => [key, index]));
    return rows
      .map((row) => ({ row, place: (row.isActive ? placeByKey.get(keyOf(row)) : undefined) ?? places.length }))
      .sort((a, b) => a.place - b.place
        || (a.place < places.length ? String(a.row.id ?? a.row.key).localeCompare(String(b.row.id ?? b.row.key)) : 0))
      .map(({ row }) => row);
  }

  /**
   * Workspaces or devices in the order of the sessions they lead to, so they move only
   * when a session does and links cross less. Active ones without a running session of
   * their own come next, then the rest.
   *
   * @param {any[]} nodes
   * @param {any[]} endpoints
   * @param {any[]} hubToEnd
   * @param {(edge: any) => string[]} nodeIdsOf
   */
  function inSessionOrder(nodes, endpoints, hubToEnd, nodeIdsOf) {
    const rankByEnd = new Map(endpoints.map((ep, index) => [ep.id, index]));
    /** @type {Map<string, number>} */
    const running = new Map();
    /** @type {Map<string, number>} */
    const recent = new Map();
    for (const edge of hubToEnd) {
      const rank = rankByEnd.get(edge.to);
      if (rank === undefined || !edge.current || edge.delegatedOnly) continue;
      const ranks = edge.active ? running : recent;
      for (const id of nodeIdsOf(edge)) ranks.set(id, Math.min(rank, ranks.get(id) ?? rank));
    }
    const past = endpoints.length;
    /** @param {any} node */
    const rankOf = (node) => running.get(node.id)
      ?? (node.activeSessionCount > 0 ? past : past + 1 + (recent.get(node.id) ?? past));
    // Several can lead to one running session, and usage must not swap those either.
    return nodes.slice().sort((a, b) => rankOf(a) - rankOf(b)
      || (rankOf(a) <= past ? String(a.id).localeCompare(String(b.id)) : 0));
  }

  /**
   * One line per card once a column holds more than four: the idle ones first, and
   * the running ones too when that alone does not make them fit the frame.
   *
   * @param {any[]} nodes
   */
  function compactFlowNodes(nodes) {
    if (nodes.length <= FLOW_FULL_CARDS) return nodes;
    const active = nodes.filter((node) => node.activeSessionCount > 0).length;
    const height = active * FLOW_NODE_HEIGHT + (nodes.length - active) * FLOW_NODE_LINE_HEIGHT;
    const dense = height > FLOW_FULL_CARDS * FLOW_NODE_HEIGHT + FLOW_NODE_LINE_HEIGHT;
    return nodes.map((node) => ({ ...node, compact: dense || !(node.activeSessionCount > 0) }));
  }

  /**
   * Narrows the full topology to what fits Live Flow's frame: what is running, then
   * the most recent sessions and workspaces and the idle devices, up to four cards.
   * Only more running ones than fit shrink to one line, never an idle card beside
   * them. The rest folds into one card, linked as `more`.
   *
   * `open` lifts what the frame's height holds back: every running session and every
   * device is drawn, and in full, and twelve subagents are named. `idleLimit`
   * adds that many more sessions in one line, which outgrows the frame, so it opens
   * the flow too. Neither ever shrinks a card, and it stays open until it is closed.
   *
   * Subagents branch off their parent and give way to the frame in steps. What a branch
   * leaves out folds into `more:<session>`. Device routes lead to where a conversation
   * started. A device that has only helped with delegated tasks has none: it is named
   * beside those subagents, and its card takes a place that is left.
   *
   * Cards move only when work starts or stops, see `flowPlaces`.
   *
   * @param {any} graph
   * @param {{ open?: boolean, idleLimit?: number, subagentStep?: number, places?: string[] }} [options] `subagentStep` and `places` are the last view's own values
   */
  function buildTopologyFlowView(graph, options = {}) {
    const allDevToHub = graph?.devToHub || [];
    const allHubToEnd = graph?.hubToEnd || [];
    const requested = Math.max(0, Math.floor(n(options.idleLimit)));
    const sessionMode = graph?.mode !== 'tools';
    const places = sessionMode ? flowPlaces(options.places || [], graph?.endpoints || []) : options.places || [];
    const allEndpoints = sessionMode ? inFlowPlace(graph?.endpoints || [], places, flowPlaceKey) : graph?.endpoints || [];
    const allHubs = sessionMode ? inSessionOrder(graph?.hubs || [], allEndpoints, allHubToEnd, (edge) => [edge.from]) : graph?.hubs || [];
    const allDevices = sessionMode
      ? inSessionOrder(graph?.devices || [], allEndpoints, allHubToEnd, (edge) => edge.ownDeviceIds || []) : graph?.devices || [];

    const open = options.open === true || requested > 0;

    const liveIds = new Set(allEndpoints.filter((/** @type {any} */ ep) => sessionMode && (ep.isActive || ep.activityState === 'ended'))
      .map((/** @type {any} */ ep) => ep.id));
    const running = allEndpoints.filter((/** @type {any} */ ep) => ep.isActive);
    const primaryIds = new Set((open ? running : running.slice(0, FLOW_SESSION_LIMIT)).map((/** @type {any} */ ep) => ep.id));
    for (const ep of allEndpoints) if (primaryIds.size < FLOW_FULL_CARDS) primaryIds.add(ep.id);
    const primary = allEndpoints.filter((/** @type {any} */ ep) => primaryIds.has(ep.id));
    const rest = allEndpoints.filter((/** @type {any} */ ep) => !primaryIds.has(ep.id));
    // Folding a lone session saves nothing, except a running one: its subagents need room too.
    const extra = rest.length - requested === 1 && !rest[requested].isActive ? rest.length : requested;
    const shownEndpoints = [...primary, ...rest.slice(0, extra)];
    // The fold card's room fits a fifth one in full when there is nothing to fold.
    const fullCards = Math.max(allEndpoints.length, n(graph?.totals?.endpoints)) > FLOW_FULL_CARDS + 1 ? FLOW_FULL_CARDS : FLOW_FULL_CARDS + 1;
    const dense = !open && running.length > fullCards;

    /** @type {any[]} */
    const subagents = [];
    /** @type {any[]} */
    const endToSub = [];
    let subagentTotal = 0;
    const deviceById = new Map(allDevices.map((/** @type {any} */ device) => [device.id, device]));
    /** @param {any} ep @param {any} row */
    const helperOf = (ep, row) => deviceById.get(ep.remoteDeviceIds?.get(row.key)) || null;
    const branching = shownEndpoints.filter((ep) => liveIds.has(ep.id)).map((/** @type {any} */ ep) => ({
      ep,
      rows: inFlowPlace(flowSubagentRows(ep), places, flowSubagentPlaceKey)
    }));
    /** @type {Map<string, { shown: any[], folded: any[] }>} */
    let branchById = new Map();
    let subagentStep = 0;
    let lineSubagents = false;
    let framed = true;
    if (open) {
      // Every session's running subagents come before anyone's finished ones.
      let room = FLOW_OPEN_SUBAGENTS;
      const liveRooms = branching.map(({ rows }) => {
        const live = rows.filter((/** @type {any} */ row) => row.isActive).length;
        const named = Math.min(live, room);
        room -= named;
        return named;
      });
      branching.forEach(({ ep, rows }, i) => {
        const branch = flowSubagents(rows, liveRooms[i], room);
        room = Math.max(0, room - branch.shown.filter((row) => !row.isActive).length);
        branchById.set(ep.id, branch);
      });
    } else {
      const columnHeight = () => {
        let height = 0;
        for (const { ep } of branching) {
          const { shown, folded } = /** @type {{ shown: any[], folded: any[] }} */ (branchById.get(ep.id));
          if (!shown.length && !folded.length) continue;
          const frames = framed ? new Set(shown.map((row) => helperOf(ep, row)?.id).filter(Boolean)).size : 0;
          height += shown.reduce((sum, row) => sum + (row.isActive && !lineSubagents ? FLOW_SUBAGENT_HEIGHT : FLOW_SUBAGENT_LINE_HEIGHT), 0)
            + frames * FLOW_SUBAGENT_FRAME_HEIGHT + (folded.length ? FLOW_SUBAGENT_FOLD_HEIGHT : 0) + FLOW_SUBAGENT_BRANCH_GAP;
        }
        return height;
      };
      // One-line sessions do not get two-line subagents.
      for (subagentStep = dense ? 1 : 0; ; subagentStep += 1) {
        const step = FLOW_SUBAGENT_STEPS[subagentStep];
        lineSubagents = dense || step.compact;
        framed = step.framed;
        branchById = new Map(branching.map(({ ep, rows }) => [ep.id, closedFlowSubagents(rows, step.finished)]));
        if (subagentStep === FLOW_SUBAGENT_STEPS.length - 1
          || columnHeight() <= (subagentStep < n(options.subagentStep) ? FLOW_SUBAGENT_RETURN : FLOW_SUBAGENT_ROOM)) break;
      }
      // Folding just one saves nothing, so a session's fold starts at two.
      const foldable = branching
        .map(({ ep, rows }) => ({ id: ep.id, rows, named: rows.filter((/** @type {any} */ row) => row.isActive).length }))
        .filter(({ named }) => named > 1)
        .map((item) => ({ ...item, next: item.named - 2 }));
      while (columnHeight() > FLOW_SUBAGENT_ROOM) {
        const most = foldable.reduce((/** @type {any} */ a, b) => (b.named > (a?.named ?? 0) ? b : a), null);
        if (!most) break;
        branchById.set(most.id, flowSubagents(most.rows, most.next, 0));
        most.named = most.next;
        most.next -= 1;
      }
      // Folding another session can leave room to undo a fold of two, whose card goes with it.
      for (const { id, rows } of foldable) {
        const branch = /** @type {{ shown: any[], folded: any[] }} */ (branchById.get(id));
        if (!branch.folded.some((row) => row.isActive)) continue;
        branchById.set(id, closedFlowSubagents(rows, 'left out'));
        if (columnHeight() > FLOW_SUBAGENT_ROOM) branchById.set(id, branch);
      }
    }
    const endpoints = shownEndpoints.map((/** @type {any} */ ep) => {
      const compact = dense || !primaryIds.has(ep.id);
      if (!liveIds.has(ep.id)) return { ...ep, compact, branches: 0, foldedBranches: 0 };
      const { shown, folded } = /** @type {{ shown: any[], folded: any[] }} */ (branchById.get(ep.id));
      const foldedLive = folded.filter((/** @type {any} */ row) => row.isActive);
      subagentTotal += branching.find((item) => item.ep === ep)?.rows.length ?? 0;
      // A card fed by several workspaces has no phase of its own; follow a live route in.
      const flowPhase = ep.flowPhase
        ?? allHubToEnd.find((/** @type {any} */ edge) => edge.to === ep.id && edge.active)?.flowPhase ?? 0;
      const branchRows = shown.map((/** @type {any} */ row) => ({ row, remote: helperOf(ep, row) }));
      // One frame per device: the parent's own subagents, then each helper's.
      const helpers = [null, ...new Set(branchRows.map((/** @type {any} */ item) => item.remote).filter(Boolean))];
      branchRows.sort((/** @type {any} */ a, /** @type {any} */ b) => helpers.indexOf(a.remote) - helpers.indexOf(b.remote));
      for (const { row, remote } of branchRows) {
        const id = String(row.key);
        subagents.push({
          id,
          parentId: ep.id,
          title: String(row.title || row.sessionId || row.key),
          client: String(row.client || ''),
          clientLabel: String(row.clientLabel || ''),
          projectLabel: String(row.projectLabel || ''),
          latestModel: String(row.latestModel || ''),
          modelLabel: String(row.modelLabel || row.latestModel || ''),
          reasoningEffort: row.reasoningEffort,
          iconClass: String(row.iconClass || ''),
          color: String(row.color || ep.color),
          totalTokens: Math.max(0, n(row.totalTokens)),
          costUsd: Math.max(0, n(row.costUsd)),
          unpricedTokens: Math.max(0, n(row.unpricedTokens)),
          activityState: String(row.activityState || 'idle'),
          isActive: Boolean(row.isActive),
          compact: lineSubagents || !row.isActive,
          context: row.context || null,
          framed,
          remoteDevice: remote ? { id: remote.id, name: remote.name, deviceKind: remote.deviceKind } : null,
          flowPhase,
          raw: row
        });
        endToSub.push({
          id: `e2s:${ep.id}->${id}`,
          from: ep.id,
          to: id,
          share: ep.totalTokens > 0 ? Math.min(1, Math.max(0, n(row.totalTokens)) / ep.totalTokens) : 0,
          active: Boolean(row.isActive),
          liveRate: row.isActive ? 1 : 0,
          color: String(row.color || ep.color),
          flowPhase
        });
      }
      if (folded.length > 0) {
        endToSub.push({
          id: `e2s:${ep.id}->more`, from: ep.id, to: `more:${ep.id}`,
          share: 0, active: foldedLive.length > 0, liveRate: foldedLive.length > 0 ? 1 : 0, color: ep.color, flowPhase
        });
      }
      return {
        ...ep,
        compact,
        branches: shown.length + (folded.length ? 1 : 0),
        foldedBranches: folded.length,
        foldedLive: foldedLive.length,
        foldedPhase: flowPhase,
        foldedHelpers: [...new Set(foldedLive.map((/** @type {any} */ row) => helperOf(ep, row)).filter(Boolean))],
        foldedTokens: folded.reduce((/** @type {number} */ sum, /** @type {any} */ row) => sum + Math.max(0, n(row.totalTokens)), 0)
      };
    });
    const endpointIds = new Set(endpoints.map((/** @type {any} */ ep) => ep.id));

    const hubToEnd = allHubToEnd
      .filter((/** @type {any} */ edge) => endpointIds.has(edge.to) && !edge.delegatedOnly)
      .map((/** @type {any} */ edge) => (edge.ownDeviceIds ? { ...edge, deviceIds: edge.ownDeviceIds } : edge));
    // Every session keeps a link to a workspace, whatever else has to go.
    const hubIds = new Set(endpoints.flatMap((/** @type {any} */ ep) => {
      const edges = hubToEnd.filter((/** @type {any} */ edge) => edge.to === ep.id);
      const main = edges.find((/** @type {any} */ edge) => edge.active) || edges.find((/** @type {any} */ edge) => edge.current) || edges[0];
      return main ? [main.from] : [];
    }));
    // A group such as automatic reviews spans every workspace it ever ran in.
    // Only its current ones earn a card; the others link to it if already drawn.
    // A workspace can also be live through a device whose sessions are not listed here.
    const wanted = [
      ...allHubs.filter((/** @type {any} */ hub) => hub.activeSessionCount > 0 && !hub.delegatedOnly).map((/** @type {any} */ hub) => hub.id),
      ...hubToEnd.filter((/** @type {any} */ edge) => sessionMode ? edge.current : open).map((/** @type {any} */ edge) => edge.from)
    ];
    for (const id of wanted) if (open || hubIds.size < FLOW_NODE_LIMIT) hubIds.add(id);
    // A workspace that only subagents worked in has no session to link to.
    const spareHubs = allHubs.filter((/** @type {any} */ hub) => !hub.delegatedOnly && !hub.helperOnly && !hub.subagentOnly && !hubIds.has(hub.id));
    if (sessionMode) {
      const rank = (/** @type {any} */ hub) => (hub.recentRank < 0 ? Infinity : hub.recentRank);
      spareHubs.sort((/** @type {any} */ a, /** @type {any} */ b) => (rank(a) === rank(b) ? 0 : rank(a) - rank(b)));
    }
    // Tools have no fold card of their own, so opening the flow draws them all.
    const hubFloor = !sessionMode && open ? Infinity : FLOW_FULL_CARDS;
    const filledHubIds = new Set(spareHubs.slice(0, Math.max(0, hubFloor - hubIds.size)).map((/** @type {any} */ hub) => hub.id));
    const hubs = allHubs.filter((/** @type {any} */ hub) => hubIds.has(hub.id) || filledHubIds.has(hub.id));
    const shownHubIds = new Set(hubs.map((/** @type {any} */ hub) => hub.id));
    /** @type {Map<string, any>} */
    const foldEdges = new Map();
    for (const edge of allHubToEnd) {
      if (endpointIds.has(edge.to) || !shownHubIds.has(edge.from) || edge.delegatedOnly) continue;
      const fold = foldEdges.get(edge.from) || {
        id: `h2e:${edge.from}->more`, from: edge.from, to: 'more', share: 0, active: false, liveRate: 0,
        color: edge.color, deviceIds: []
      };
      fold.deviceIds = [...new Set([...fold.deviceIds, ...(edge.ownDeviceIds || edge.deviceIds || [])])];
      if (edge.active && !fold.active) Object.assign(fold, { active: true, liveRate: edge.liveRate, color: edge.color, flowPhase: edge.flowPhase });
      foldEdges.set(edge.from, fold);
    }
    // Past the topology's session cap a filled workspace has no edge, though the fold card counts its sessions.
    for (const hub of hubs) {
      if (!filledHubIds.has(hub.id) || hub.recentRank < 0 || foldEdges.has(hub.id) || hubToEnd.some((/** @type {any} */ edge) => edge.from === hub.id)) continue;
      foldEdges.set(hub.id, {
        id: `h2e:${hub.id}->more`, from: hub.id, to: 'more', share: 0, active: false, liveRate: 0, color: hub.color, deviceIds: []
      });
    }
    const routes = new Set(hubToEnd.flatMap((/** @type {any} */ edge) =>
      (edge.deviceIds || []).map((/** @type {string} */ deviceId) => `${deviceId}->${edge.from}`)));
    const routeless = !sessionMode || endpoints.length === 0;
    const devRoutes = allDevToHub
      .map((/** @type {any} */ edge) => (edge.delegatedOnly ? { ...edge, active: false, liveRate: 0 } : edge))
      .filter((/** @type {any} */ edge) => shownHubIds.has(edge.to));
    /** @param {any} edge */
    const isCurrentRoute = (edge) => routeless || edge.active || routes.has(`${edge.from}->${edge.to}`)
      || (filledHubIds.has(edge.to) && !edge.helperOnly);

    // Likewise every workspace keeps a device.
    const deviceIds = new Set(hubs.flatMap((/** @type {any} */ hub) => {
      const edges = devRoutes.filter((/** @type {any} */ edge) => edge.to === hub.id && isCurrentRoute(edge));
      const main = edges.find((/** @type {any} */ edge) => edge.active) || edges[0];
      return main ? [main.from] : [];
    }));
    const wantedDevices = [
      ...allDevices.filter((/** @type {any} */ device) => !device.delegatedOnly && (device.activeSessionCount > 0
        || device.liveTokPerSec > 0 || device.activeToolColors?.length > 0)).map((/** @type {any} */ device) => device.id),
      ...endpoints.flatMap((/** @type {any} */ ep) => ep.ownDeviceIds || ep.memberDeviceIds || []),
      ...devRoutes.filter(isCurrentRoute).map((/** @type {any} */ edge) => edge.from)
    ];
    for (const id of wantedDevices) if (open || deviceIds.size < FLOW_NODE_LIMIT) deviceIds.add(id);
    // The other devices fill the column like the other two, on whatever routes are drawn.
    // One that only helps has a card but no route, since its work began elsewhere.
    const quietDevices = allDevices.filter((/** @type {any} */ device) => !deviceIds.has(device.id));
    const filledDeviceIds = new Set(quietDevices.slice(0, open ? Infinity : Math.max(0, FLOW_FULL_CARDS - deviceIds.size))
      .map((/** @type {any} */ device) => device.id));
    const devices = allDevices.filter((/** @type {any} */ device) => deviceIds.has(device.id) || filledDeviceIds.has(device.id));
    const shownDeviceIds = new Set(devices.map((/** @type {any} */ device) => device.id));
    const devToHub = devRoutes.filter((/** @type {any} */ edge) => shownDeviceIds.has(edge.from)
      && (isCurrentRoute(edge) || (filledDeviceIds.has(edge.from) && !edge.helperOnly)));

    const [deviceCards, hubCards] = open ? [devices, hubs] : [compactFlowNodes(devices), compactFlowNodes(hubs)];

    const totals = {
      devices: Math.max(devices.length, n(graph?.totals?.devices)),
      hubs: Math.max(hubs.length, n(graph?.totals?.hubs)),
      endpoints: Math.max(endpoints.length, n(graph?.totals?.endpoints))
    };
    return {
      ...graph,
      devices: deviceCards,
      hubs: hubCards,
      endpoints,
      subagents,
      devToHub,
      hubToEnd: [...hubToEnd.filter((/** @type {any} */ edge) => shownHubIds.has(edge.from)), ...foldEdges.values()],
      endToSub,
      subagentStep,
      places,
      counts: { ...graph?.counts, devices: devices.length, hubs: hubs.length, endpoints: endpoints.length, subagents: subagentTotal },
      totals,
      more: {
        // Sessions this view leaves out, and how many of those it can still reveal.
        hidden: totals.endpoints - endpoints.length,
        revealable: allEndpoints.length - endpoints.length,
        running: running.filter((/** @type {any} */ ep) => !endpointIds.has(ep.id)).length,
        expanded: open,
        // Whether the frame's height holds anything back. Folded idle sessions do not count.
        squeezed: dense || [...deviceCards, ...hubCards].some((card) => card.compact) || wanted.some((id) => !shownHubIds.has(id))
          || (!sessionMode && hubs.length < allHubs.length)
          || subagentStep > 0
          || quietDevices.length > filledDeviceIds.size || wantedDevices.some((id) => !deviceIds.has(id))
      }
    };
  }

  /**
   * How far each packed branch moves down to sit closest to its session without
   * reordering or overlapping: branches that would collide share their mean shift.
   *
   * @param {number[]} wanted shift that would centre each branch on its session
   * @param {number} room free space below the packed column
   */
  function alignTopologyBranches(wanted, room) {
    /** @type {{ sum: number, count: number }[]} */
    const blocks = [];
    for (const shift of wanted) {
      let block = { sum: shift, count: 1 };
      let previous = blocks.at(-1);
      while (previous && previous.sum / previous.count > block.sum / block.count) {
        block = { sum: previous.sum + block.sum, count: previous.count + block.count };
        blocks.pop();
        previous = blocks.at(-1);
      }
      blocks.push(block);
    }
    return blocks.flatMap(({ sum, count }) =>
      Array(count).fill(Math.max(0, Math.min(Math.max(0, room), sum / count))));
  }

  /** @param {any} exact @param {any} history */
  function mergeFixedPeriodAccounting(exact, history) {
    const merged = { ...exact };
    // A History period contains flat accounting maps and no session/project details.
    for (const [field, value] of Object.entries(history)) {
      if (typeof value === 'number') {
        merged[field] = n(exact[field]) + value;
      } else if (value && typeof value === 'object'
        && field !== 'capabilities' && field !== 'sessions' && field !== 'projects') {
        const amounts = new Map(Object.entries(exact[field] || {}));
        for (const [key, amount] of Object.entries(value)) amounts.set(key, n(amounts.get(key)) + n(amount));
        merged[field] = Object.fromEntries(amounts);
      }
    }
    const exactAnatomy = computeTokenAnatomy(exact);
    const historyAnatomy = computeTokenAnatomy(history);
    merged.unclassifiedTokens = exactAnatomy.unclassified + historyAnatomy.unclassified;
    if (exact.inputTokens != null) {
      merged.inputTokens = n(exact.inputTokens) + historyAnatomy.cacheMiss + historyAnatomy.cacheRead + historyAnatomy.cacheWrite;
    }
    return merged;
  }

  /**
   * @param {any} row
   * @param {'client' | 'model'} axis
   * @returns {Record<string, any>}
   */
  function trendSeriesMap(row, axis) {
    return (axis === 'model' ? row?.perModel : usageCharts.foldClientMap(row?.perClient)) || {};
  }

  /**
   * Project accounting before padding the calendar so an absent day stays
   * distinct from a recorded day with zero usage for the selected series.
   * @param {any[]} daily
   * @param {'client' | 'model'} axis
   * @param {Set<string>} selected
   */
  function filterTrendDaily(daily, axis, selected) {
    if (!selected.size) return daily;
    const field = axis === 'model' ? 'perModel' : 'perClient';
    return daily.map(row => {
      const entries = Object.entries(trendSeriesMap(row, axis)).filter(([id]) => selected.has(id));
      let tokens = 0;
      let cost = 0;
      let unpricedTokens = 0;
      for (const [, value] of entries) {
        tokens += n(value?.tokens);
        cost += n(value?.cost);
        unpricedTokens += n(value?.unpricedTokens);
      }
      return { date: row.date, tokens, cost, unpricedTokens, [field]: Object.fromEntries(entries) };
    });
  }

  /**
   * @param {any[]} daily
   * @param {'client' | 'model'} [axis]
   */
  function buildDailyLedger(daily, axis = 'client') {
    return daily
      .slice()
      .sort(/** @param {any} a @param {any} b */ (a, b) => String(b?.date || '').localeCompare(String(a?.date || '')))
      .map(/** @param {any} row @param {number} index @param {any[]} list */ (row, index, list) => {
        const curDate = String(row?.date || '').slice(0, 10);
        const prev = list[index + 1];
        const prevDate = String(prev?.date || '').slice(0, 10);
        const expectedPrevDate = fixedPeriodRanges?.dayKeyAddDays ? fixedPeriodRanges.dayKeyAddDays(curDate, -1) : '';
        const isConsecutiveDay = Boolean(expectedPrevDate && prevDate === expectedPrevDate);
        const prevTokens = n(prev?.tokens);
        const curTokens = n(row?.tokens);
        const deltaPercent = isConsecutiveDay && prev && prevTokens > 0 ? ((curTokens - prevTokens) / prevTokens) * 100 : null;
        const tokensBySeries = Object.fromEntries(Object.entries(axis === 'model' ? row?.perModel || {} : row?.perClient || {})
          .map(([id, value]) => [id, n(/** @type {any} */ (value)?.tokens)]));
        const topEntry = Object.entries(axis === 'model' ? tokensBySeries : foldClientNumbers(tokensBySeries))
          .sort(([, a], [, b]) => b - a)[0];
        const topId = topEntry && topEntry[1] > 0 ? topEntry[0] : '';
        const topClient = topId ? {
          id: topId,
          label: axis === 'model' ? topId : clientDisplayLabel(topId),
          color: axis === 'model' ? modelColor(topId) : clientColor(topId)
        } : null;
        return {
          date: curDate,
          tokens: curTokens,
          cost: n(row?.cost),
          unpricedTokens: n(row?.unpricedTokens),
          topClient,
          deltaPercent,
          raw: row
        };
      });
  }

  /** @typedef {{ key: string, conversationId?: string }} EndedPlace */

  /**
   * Keep ended cards in order before the graph caps workspaces and sessions.
   * Match the main row when thread metadata arrives late, or the conversation
   * when a different run represents it. Newly visible cards enter by recency.
   *
   * @param {any[]} sessions
   * @param {EndedPlace[]} [previous]
   * @param {boolean} [pending]
   */
  function orderEndedFlowSessions(sessions, previous = [], pending = false) {
    /** @param {any} session */
    const main = (session) => session.subagentGroup ? session.groupRows[0] : session;
    // The same thread can have separate cards under different missing parents.
    /** @param {any} row */
    const conversationKey = (row) => row.parentKey ? JSON.stringify([row.conversationId, row.parentKey]) : row.conversationId;
    const previousKeys = new Set();
    const previousConversations = new Set();
    const ambiguous = new Set();
    for (const { key, conversationId } of previous) {
      previousKeys.add(key);
      if (!conversationId) continue;
      if (previousConversations.has(conversationId)) ambiguous.add(conversationId);
      previousConversations.add(conversationId);
    }
    const byKey = new Map();
    const byConversation = new Map();
    for (const session of sessions) {
      const row = main(session);
      // A replacement run can restart the conversation while its old row is missing.
      const replacesMissing = pending && (previousKeys.has(row.key) || previousConversations.has(conversationKey(row)));
      if (session.activityState !== 'ended' && !replacesMissing) continue;
      byKey.set(row.key, session);
      if (!row.conversationId || previousKeys.has(row.key)) continue;
      const id = conversationKey(row);
      if (byConversation.has(id)) ambiguous.add(id);
      byConversation.set(id, session);
    }
    // A fallback must identify one prior slot and one replacement.
    for (const id of ambiguous) byConversation.delete(id);

    // Missing rows on a partial sync page keep their places beside the next
    // known card. Only identities survive the gap, never the old card data.
    const retained = new Set();
    const before = new Map();
    /** @type {EndedPlace[]} */
    let missing = [];
    for (const place of previous) {
      const session = byKey.get(place.key) ?? byConversation.get(place.conversationId);
      if (!session && pending) missing.push(place);
      if (session?.activityState !== 'ended' || retained.has(session)) continue;
      retained.add(session);
      if (missing.length) {
        before.set(session, missing);
        missing = [];
      }
    }

    // Refill only the slots of continuously ended cards, in their prior order.
    const priorOrder = retained.values();
    const ordered = retained.size > 1 ? sessions.map((s) => retained.has(s) ? priorOrder.next().value : s) : sessions;
    /** @type {EndedPlace[]} */
    const endedPlaces = [];
    for (const session of ordered) {
      if (session.activityState !== 'ended') continue;
      if (before.has(session)) endedPlaces.push(...before.get(session));
      const row = main(session);
      endedPlaces.push({ key: row.key, conversationId: conversationKey(row) });
    }
    return { ordered, endedPlaces: endedPlaces.concat(missing) };
  }

  /**
   * Builds the full overview projection for the selected machine & period.
   *
   * @param {{
   *   stats?: any,
   *   history?: any,
   *   periodKey?: string,
   *   selectedDeviceId?: string,
   *   settings?: any,
   *   statsMode?: string,
   *   liveRatesByDevice?: Record<string, number>,
   *   desktopLiveRates?: { all: { sample: any, history: any[] } | null, devices: Record<string, { sample: any, history: any[] }> } | null,
   *   rateSample?: any,
   *   deviceRateSamples?: Record<string, any> | Map<string, any>,
   *   rateSamples?: any[],
   *   rateSamplesByDevice?: Record<string, any[]> | Map<string, any[]>,
   *   syncedPagesLoaded?: boolean,
   *   sessionsPending?: boolean,
   *   rateMode?: 'speed' | 'burn',
   *   sessionLabels?: any,
   *   topology?: { maxDevices?: number, maxHubs?: number, maxEndpoints?: number, flowMode?: 'sync' | 'stagger', workspaceFlowOffsets?: Map<string, number>, endedPlaces?: EndedPlace[] },
   *   nowMs?: number
   * }} options
   */
  function buildScopedOverview(options = {}) {
    const stats = options.stats || null;
    const history = options.history || null;
    const periodKey = options.periodKey || 'today';
    const selectedDeviceId = options.selectedDeviceId || 'all';
    const settings = options.settings || {};
    const statsMode = String(options.statsMode || '');
    const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();

    const synced = isSyncedStatsContext(stats, settings, statsMode);
    const fixed = fixedPeriodRanges?.isDerived(periodKey);
    /** @type {any[]} */
    const deviceHistorySources = synced
      ? fixedPeriodRanges.joinDeviceHistorySources(history?.deviceHistories || [], stats?.devices || [])
      : [];
    const syncedPage = fixed && synced ? stats?.periods?.[periodKey] : null;
    const pageWindows = stats?.syncedFixedPeriodDeviceWindows?.[periodKey];
    const deviceSessions = fixed && synced && !syncedPage && stats?.syncedFixedPeriodDeviceSessions?.[periodKey];
    const coveredDevices = syncedPage || deviceSessions ? new Set([
      ...Object.keys(pageWindows || {}),
      ...(stats?.devices || []).filter((/** @type {any} */ device) => !pageWindows || device.periods?.[periodKey])
        .map((/** @type {any} */ device) => device.deviceId)
    ]) : null;
    const historyOptions = {
      historyAvailable: history?.fixedPeriods?.historyTransportAvailable === true,
      historyEnabled: settings.historyEnabled !== false,
      now: nowMs,
      locale: settings.locale,
      weekStartsOn: settings.syncWeekStartsOn ?? 1
    };
    const fixedHistorySnapshot = fixed && synced && !syncedPage
      ? fixedPeriodRanges.fixedPeriodSnapshotFromDevices(periodKey, deviceHistorySources, historyOptions)
      : null;
    // A missing History blocks the fleet total, but each device can still
    // establish its own coverage using the same calendar and History rules.
    const isolateHistory = fixedHistorySnapshot?.status === 'unavailable';
    const uncoveredSnapshots = new Map(deviceHistorySources
      .filter(device => (coveredDevices || isolateHistory) && !coveredDevices?.has(device.deviceId))
      .map(device => [device.deviceId, fixedPeriodRanges.fixedPeriodSnapshotFromDevices(periodKey, [device], historyOptions)]));
    let syncedAccounting = syncedPage;
    for (const snapshot of uncoveredSnapshots.values()) {
      if (syncedPage && snapshot.status === 'ready' && periodHasUsage(snapshot.period)) {
        syncedAccounting = mergeFixedPeriodAccounting(syncedAccounting, snapshot.period);
      }
    }
    let fleetHistorySnapshot = null;
    if (syncedPage || fixedHistorySnapshot) {
      const devices = fixedHistorySnapshot?.status === 'ready' ? fixedHistorySnapshot.devices
        : [...uncoveredSnapshots.values()].flatMap(snapshot => snapshot.devices);
      const fixedDeviceIds = new Set(devices.map((/** @type {any} */ device) => device.deviceId));
      // Ready History snapshots omit devices that have no accounting to add.
      const zeroDeviceIds = new Set(deviceHistorySources
        .filter(device => !fixedDeviceIds.has(device.deviceId)
          && (fixedHistorySnapshot?.status === 'ready' || uncoveredSnapshots.get(device.deviceId)?.status === 'ready'))
        .map(device => device.deviceId));
      fleetHistorySnapshot = { devices, zeroDeviceIds };
    }
    const freshness = aggregatePeriodFreshness(stats, periodKey, nowMs);
    // Ownership filtering needs the verified rows, even though the
    // accounting snapshot has no fleet period for this selection.
    const detailStats = deviceSessions ? {
      ...stats, periods: { ...stats.periods, [periodKey]: { sessions: deviceSessions } }
    } : stats;
    const fleet = { ...buildFleetModel({
      fixedHistorySnapshot: fleetHistorySnapshot,
      stats: detailStats,
      history,
      periodKey,
      liveRatesByDevice: options.liveRatesByDevice,
      settings,
      statsMode,
      nowMs
    }), accountingExpired: freshness.expired };

    const activeMachine = fleet.isFleetMode && selectedDeviceId !== 'all'
      ? fleet.machines.find((m) => m.deviceId === selectedDeviceId) || null
      : null;
    const accountingExpired = activeMachine ? activeMachine.accountingExpired : freshness.expired;

    const todayKey = fixedPeriodRanges.localDayKey(nowMs);
    /** @param {string} day */
    const activityRange = (day) => fixed ? fixedPeriodRanges.rangeForSelection(periodKey, {
      todayKey: day,
      locale: synced ? settings.locale : settings.calendarLocale || settings.locale,
      weekStartsOn: synced ? settings.syncWeekStartsOn ?? 1 : undefined
    }) : {
      start: periodKey === 'month' ? `${day.slice(0, 7)}-01` : day,
      end: day
    };
    const activitySources = deviceHistorySources.length
      ? deviceHistorySources
        .filter(device => !activeMachine || device.deviceId === activeMachine.deviceId)
        .map(device => {
          const deviceDay = fixedPeriodRanges.deviceDayState(device, { now: nowMs })?.currentKey;
          const day = deviceDay || todayKey;
          const uncovered = uncoveredSnapshots.get(device.deviceId);
          const range = uncovered || fixedHistorySnapshot
            ? ((!uncovered || uncovered.status === 'ready') && deviceDay ? activityRange(deviceDay) : null)
            : stats?.syncedFixedPeriodDeviceWindows?.[periodKey]?.[device.deviceId] || activityRange(day);
          const devicePeriod = device.periods?.[periodKey] || uncovered?.period
            || fixedHistorySnapshot?.devices.find((/** @type {any} */ entry) => entry.deviceId === device.deviceId)?.period;
          const hasUnverifiedActivity = !range && device.history?.daily?.some((/** @type {any} */ row) =>
            n(row.messages) > 0 || n(row.activeTimeMs) > 0);
          return {
            history: device.history,
            range,
            liveUsageDay: periodHasUsage(device.periods?.today)
              ? device.periodWindows?.today?.key || day : undefined,
            // An inactive device with no matching rows has nothing to add.
            empty: !hasUnverifiedActivity && (devicePeriod
              ? !periodHasUsage(devicePeriod)
              : fixedHistorySnapshot?.status === 'ready')
          };
        })
      : [{
        history: activeMachine ? activeMachine.history : history,
        range: activityRange(todayKey),
        liveUsageDay: periodHasUsage(stats?.periods?.today) ? stats?.periodWindows?.today?.key || todayKey : undefined
      }];
    const activity = summarizeHeroActivity(
      accountingExpired || settings.historyEnabled === false || (isolateHistory && !activeMachine?.periodData)
        ? []
        : activitySources,
      periodKey
    );

    const scopedHistory = selectScopedHistory(history, activeMachine ? activeMachine.deviceId : 'all');
    const aggregatePeriod = freshness.expired ? null : syncedPage
      ? syncedAccounting
      : fixedHistorySnapshot ? fixedHistorySnapshot.period : resolvePeriodData(stats, history?.daily, periodKey, {
        locale: synced ? settings.locale : settings.calendarLocale || settings.locale,
        todayKey,
        historyAvailable: historyOptions.historyAvailable,
        historyEnabled: historyOptions.historyEnabled,
        historySummary: history?.summary,
        nowMs,
        synced
      });
    const aggregateStatus = !aggregatePeriod ? 'unavailable'
      : aggregatePeriod.accountingStatus === 'partial'
        || [...uncoveredSnapshots.values()].some(snapshot => snapshot.status !== 'ready')
        ? 'partial' : 'ready';
    const aggregateTokens = Math.max(0, n(aggregatePeriod?.totalTokens));
    const aggregateAccounting = {
      accountingStatus: aggregateStatus,
      hasShares: aggregateStatus === 'ready' && fleet.accountingComplete && aggregateTokens > 0
        && (fleet.machines.length ? fleet.fleetTotals.tokens === aggregateTokens : !synced),
      tokens: aggregateTokens
    };
    const periodData = activeMachine ? (accountingExpired ? null : activeMachine.periodData) : aggregatePeriod;
    const selectedHistory = activeMachine ? uncoveredSnapshots.get(activeMachine.deviceId) : null;
    const accountingStatus = activeMachine
      ? (!periodData || (selectedHistory && selectedHistory.status !== 'ready')
        ? 'unavailable' : periodData.accountingStatus || 'ready')
      : aggregateStatus;

    const anatomy = computeTokenAnatomy(periodData);
    const totalTokens = Math.max(0, n(periodData?.totalTokens));
    const totalCost = Math.max(0, n(periodData?.costUsd ?? periodData?.totalCost));
    const unpricedTokens = Math.max(0, n(periodData?.unpricedTokens));

    const tools = buildToolRows(periodData, [], totalTokens);
    const models = buildModelRows(periodData, [], totalTokens);
    const uncoveredDetails = [...uncoveredSnapshots.entries()].some(([deviceId, snapshot]) =>
      (!activeMachine || activeMachine.deviceId === deviceId)
      && (snapshot.status !== 'ready' || periodHasUsage(snapshot.period)));
    const exactDevice = activeMachine && stats?.syncedFixedPeriodDetailDeviceIds?.[periodKey]?.includes(activeMachine.deviceId);
    const derivedIncomplete = !exactDevice && Boolean(
      uncoveredDetails
      || (!syncedPage && fixedHistorySnapshot) || stats?.syncedFixedPeriodDetailsAvailable?.[periodKey] === false
      || (fixed && !synced && (!periodData || periodData.derivedFromHistory))
    );
    const sessions = derivedIncomplete ? [] : buildSessionList({
      stats: detailStats,
      periodData,
      periodKey,
      selectedDeviceId: activeMachine ? activeMachine.deviceId : 'all',
      settings,
      statsMode,
      accountingExpired,
      labels: options.sessionLabels,
      nowMs
    });
    const workspaces = derivedIncomplete || accountingExpired ? [] : buildWorkspaceList({
      stats: detailStats,
      periodData,
      periodKey,
      selectedDeviceId: activeMachine ? activeMachine.deviceId : 'all',
      settings,
      statsMode,
      sessions,
      nowMs
    });
    const quotas = buildQuotaAccounts(stats, settings, nowMs);

    const desktopLiveRates = options.desktopLiveRates;
    // With only the local machine visible, the device picker is unavailable
    // and the local and fleet scopes cover the same live usage.
    const [firstMachine] = fleet.machines;
    const singleLocalScope = !fleet.isFleetMode && firstMachine?.isLocal && firstMachine.online
      && settings.liveTokenRateScope === 'device';
    const rateDeviceId = activeMachine?.deviceId || (singleLocalScope ? firstMachine.deviceId : null);
    let scopedRate = desktopLiveRates?.all;
    if (desktopLiveRates && rateDeviceId) {
      const { devices } = desktopLiveRates;
      scopedRate = Object.hasOwn(devices, rateDeviceId) ? devices[rateDeviceId] : null;
    }
    const velocity = buildLiveVelocityModel({
      ...(desktopLiveRates ? {
        sample: scopedRate?.sample,
        rateSamples: scopedRate?.history
      } : {
        sample: options.rateSample,
        deviceRateSamples: options.deviceRateSamples,
        rateSamples: options.rateSamples,
        rateSamplesByDevice: options.rateSamplesByDevice,
        selectedDeviceId: activeMachine?.deviceId
      }),
      rateMode: options.rateMode === 'burn' ? 'burn' : 'speed',
      now: nowMs
    });

    const activeRawDevice = activeMachine && Array.isArray(stats?.devices)
      ? stats.devices.find((/** @type {any} */ d) => String(d?.deviceId || d?.id || '').trim() === activeMachine.deviceId)
      : null;
    const omittedSessionCount = activeMachine
      ? Math.max(0, n(activeRawDevice?.sessionDetailsOmitted?.[periodKey]))
      : Math.max(0, n(stats?.sessionDetailsOmitted?.[periodKey]));
    const sessionsIncomplete = (omittedSessionCount > 0 && options.syncedPagesLoaded !== true) || derivedIncomplete;

    // Only a complete list is counted. A device with usage but no rows did not
    // deliver its session detail (an all-time list still loading, a Hub record
    // without detail). A synced all-time list joins the Hub's month sessions to
    // this machine's history, so other devices' older sessions are missing.
    const scopeMachines = activeMachine ? [activeMachine] : fleet.machines;
    const sessionSummary = {
      status: !periodData || sessionsIncomplete || accountingExpired || options.sessionsPending === true
        || (synced && periodKey === 'allTime')
        || (sessions.length === 0 && periodHasUsage(periodData))
        || scopeMachines.some((m) => (m.tokens > 0 || m.cost > 0) && m.periodSessionCount === 0)
        ? 'unavailable'
        : 'ready',
      ...summarizeSessionRows(sessions)
    };
    // The live card reports what runs now, whatever period is selected, counted
    // per device as the fleet does for Today. Off Today, the rows behind that
    // count are returned so their status changes can be scheduled too.
    /** @type {any[]} */
    let liveSessions = [];
    let runningSessions;
    if (periodKey === 'today') {
      runningSessions = scopeMachines.length
        ? countRunningSessions(scopeMachines.map((m) => m.activeRows), sessions)
        : sessions.filter((s) => s.isActive).length;
    } else {
      const todaySessions = (/** @type {string} */ deviceId) => buildSessionList({
        stats,
        periodData: stats?.periods?.today,
        periodKey: 'today',
        selectedDeviceId: deviceId,
        settings,
        statsMode,
        nowMs
      });
      const byDevice = (scopeMachines.length ? scopeMachines.map((m) => m.deviceId) : ['all']).map(todaySessions);
      liveSessions = byDevice.flat();
      runningSessions = countRunningSessions(byDevice, byDevice.length > 1 ? todaySessions('all') : []);
    }
    const toolRows = sessionSummary.status === 'ready'
      ? tools.map((row) => {
        const bucket = sessionSummary.byClient[row.id];
        return bucket?.conversations > 0
          ? { ...row, sessionCount: bucket.conversations }
          : row;
      })
      : tools;

    const dailyLedger = buildDailyLedger(scopedHistory.daily);

    const baseOverview = {
      fleet: { ...fleet, aggregateAccounting },
      activeMachine,
      scopedHistory,
      periodData,
      periodKey,
      accountingExpired,
      nextAccountingExpiryAt: freshness.nextExpiryAt,
      accountingWindows: freshness.windows,
      isSynced: synced,
      omittedSessionCount,
      sessionsIncomplete,
      hero: {
        accountingStatus,
        tokens: totalTokens,
        cost: totalCost,
        unpricedTokens,
        anatomy,
        cacheHitRate: anatomy.cacheHitRate,
        ...activity,
        streak: n(scopedHistory.summary.currentStreak),
        activeDays: n(scopedHistory.summary.activeDays),
        liveTokPerSec: activeMachine
          ? activeMachine.liveTokPerSec
          : fleet.machines.reduce((sum, m) => sum + n(m.liveTokPerSec), 0)
      },
      velocity,
      tools: toolRows,
      models,
      sessions,
      sessionSummary,
      runningSessions,
      liveSessions,
      workspaces,
      quotas,
      dailyLedger
    };

    const flowMode = options.topology?.flowMode === 'stagger'
      || (!options.topology?.flowMode && settings.dashboardFlowMode === 'stagger')
      ? 'stagger'
      : 'sync';
    const { ordered, endedPlaces } = orderEndedFlowSessions(sessions, options.topology?.endedPlaces, options.sessionsPending);
    const topology = buildTopologyGraph({ ...baseOverview, sessions: ordered }, { ...options.topology, flowMode });
    return { ...baseOverview, topology: { ...topology, endedPlaces } };
  }

  return {
    isDevicePeriodExpired,
    resolvePeriodData,
    summarizeDaily,
    buildFleetModel,
    selectScopedHistory,
    attributionAnatomy,
    attributionSessions,
    attributedTokens,
    computeTokenAnatomy,
    computeSessionDetailAnatomy,
    computeSessionGroupAnatomy,
    computeWorkspaceAnatomy,
    workspaceModelRows,
    buildToolRows,
    buildModelRows,
    buildQuotaAccounts,
    dashboardQuotaProviders,
    buildSessionList,
    buildWorkspaceList,
    buildLiveVelocityModel,
    buildTopologyGraph,
    buildTopologyFlowView,
    alignTopologyBranches,
    isometricHeatmapSvg,
    buildActivityInsights,
    buildDailyLedger,
    clientDisplayLabel,
    filterTrendDaily,
    trendSeriesMap,
    buildScopedOverview
  };
});
