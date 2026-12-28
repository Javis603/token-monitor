// @ts-check
'use strict';

/** @param {any} root @param {(root: any) => any} factory */
(function exposeSessionRows(root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) /** @type {any} */ (root).TokenMonitorSessionRows = api;
})(typeof window !== 'undefined' ? window : null, /** @param {any} root */ function createSessionRowsApi(root) {
  const reasonixSessionGuard = typeof module === 'object' && module.exports
    ? require('../../shared/providers/reasonix/sessionGuard')
    : root?.TokenMonitorReasonixSessionGuard;
  const isReasonixSyntheticSession = reasonixSessionGuard?.isReasonixSyntheticSession || (() => false);
  // Running/archived and the context pair are shared with the Edge Dock's
  // session rows: both render the same session record, so the predicate cannot
  // live in only one of the two renderers.
  /** @type {any} */
  const sessionLive = typeof module === 'object' && module.exports
    ? require('../../shared/sessionLive')
    : root?.TokenMonitorSessionLive;
  const {
    formatNumber, validDate, compactSessionTime, sessionModelLabel, messageLabel,
    sessionTokenRate, tokenRateLabel, sessionCacheHitPercent, cacheHitLabel
  } = sessionLive;
  /** @type {any} */
  const rowPinPreferences = typeof module === 'object' && module.exports
    ? require('./rowPinPreferences')
    : root?.TokenMonitorRowPinPreferences;
  const orderRowsWithPins = rowPinPreferences?.orderRowsWithPins || ((/** @type {any[]} */ rows) => rows);
  const t3AliasesByThread = rowPinPreferences?.t3AliasesByThread || (() => new Map());
  const conversationPinFields = rowPinPreferences?.conversationPinFields || (() => null);
  const subagentGroupPinFields = rowPinPreferences?.subagentGroupPinFields || ((/** @type {{ groupKey: string, main: any[] }} */ { groupKey, main }) => ({
    pinKey: main?.[0]?.key || groupKey,
    pinMatchKeys: [groupKey, ...(main || []).map((/** @type {any} */ row) => row?.key).filter(Boolean)]
  }));
  const sessionActivityState = sessionLive.sessionActivityState;
  const sessionContextForRow = sessionLive.sessionContextForRow;
  const isGrokBotSession = sessionLive.isGrokBotSession;
  const fallbackColors = ['#6ab4f0', '#cc7c5e', '#a57df0', '#49a3b0', '#f0d66a', '#f06a7b'];
  const sessionSearchHaystackCache = new WeakMap();

  /**
   * @param {any} node
   * @param {any} context
   * @param {any} promptCache
   * @param {(key: string, params?: Record<string, any>) => string} translate
   * @param {any} view
   */
  function setSessionTooltip(node, context, promptCache, translate, view) {
    const entries = [];
    if (context?.contextTokens > 0 && context?.contextWindow > 0) {
      const compact = (/** @type {number} */ value) => new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(value);
      entries.push({ full: `${compact(context.contextTokens)} / ${compact(context.contextWindow)}` });
    }
    if (promptCache) entries.push({ full: translate('session.cacheEstimateTooltip', { minutes: promptCache.minutes }) });
    view.setDetailTooltip(node, entries);
  }

  /** @param {any} row @returns {string | null} */
  function sessionReasoningEffortForRow(row) {
    const main = row?.groupRows?.[0] || row;
    return sessionLive.isSessionReasoningEffortClient(main?.client) ? sessionLive.normalizeReasoningEffort(main.reasoningEffort) : null;
  }

  /** @param {any} row @returns {string} */
  function sessionModelMetadataLabel(row) {
    return [row?.modelLabel ?? sessionModelLabel(row), sessionReasoningEffortForRow(row)].filter(Boolean).join(' · ');
  }

  /** @param {any} sourceDevice @param {string} [localDeviceId] @returns {any} */
  function remoteSessionDevice(sourceDevice, localDeviceId) {
    return localDeviceId && sourceDevice?.deviceId && sourceDevice.deviceId !== localDeviceId && sourceDevice.name
      ? sourceDevice : null;
  }

  /** @param {any} row @param {string} subtitle @param {{ keepClient?: boolean }} [options] @returns {string} */
  function sessionSubtitleForDisplay(row, subtitle, { keepClient = false } = {}) {
    const text = subtitle || '';
    const client = row.clientLabel || row.client;
    if (!keepClient && text === client) return '';
    if (!keepClient && client && text.startsWith(`${client} · `)) return text.slice(client.length + 3);
    return text;
  }

  // Search covers the labels a row prints, including every folded subagent's
  // title and identity, so a child session stays findable under its parent.
  /** @param {any} row @returns {string} */
  function sessionSearchHaystack(row) {
    const cacheable = row !== null && typeof row === 'object';
    if (cacheable) {
      const cached = sessionSearchHaystackCache.get(row);
      if (cached !== undefined) return cached;
    }
    const fields = ['name', 'title', 'detail', 'subtitle', 'subtitleIdentity', 'activity',
      'activitySummary', 'client', 'clientLabel', 'modelLabel', 'groupDetail', 'subagentLabel',
      'archivedLabel'];
    const members = Array.isArray(row?.groupRows) && row.groupRows.length > 0 ? row.groupRows : [row];
    const values = [];
    for (const member of members) {
      for (const field of fields) {
        const value = textValue(member?.[field]);
        if (value) values.push(value);
      }
    }
    for (const field of fields) {
      const value = textValue(row?.[field]);
      if (value) values.push(value);
    }
    const haystack = values.join('\n').toLocaleLowerCase();
    if (cacheable) sessionSearchHaystackCache.set(row, haystack);
    return haystack;
  }

  /** @param {any[]} rows @param {string} query @returns {any[]} */
  function filterSessionRows(rows, query) {
    const list = Array.isArray(rows) ? rows : [];
    const terms = textValue(query).toLocaleLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return list;
    return list.filter((row) => {
      const haystack = sessionSearchHaystack(row);
      return terms.every((term) => haystack.includes(term));
    });
  }

  // Shared by full session rows and compact Home/Dock/Notch rows. Settings
  // remain visible after live metrics expire, including archived sessions.
  /**
   * @param {any} document
   * @param {any} row
   * @param {{ translate: (key: string, params?: Record<string, any>) => string, view: any, [key: string]: any }} options
   */
  function sessionModelMetadataNode(document, row, { translate, view, ...options }) {
    const node = document.createElement('span');
    node.className = 'session-model-metadata';
    const modelLabel = row?.modelLabel ?? sessionModelLabel(row);
    const entries = row?.modelTooltipEntries ?? sessionModelTooltipEntries(row, { latestModelLabel: translate('session.latestModel'), ...options });
    if (modelLabel) {
      const model = document.createElement('span');
      model.className = 'session-models';
      // Plain labels and tooltip controls have different listener lifecycles.
      model.setAttribute('data-key', entries.length > 1 ? 'models-tooltip' : 'model-label');
      model.textContent = modelLabel;
      if (entries.length > 1) view.setDetailTooltip(model, entries);
      node.append(model);
    }
    const effort = sessionReasoningEffortForRow(row);
    if (effort) {
      if (modelLabel) node.append(document.createTextNode(' · '));
      const setting = document.createElement('span');
      setting.className = 'session-reasoning-effort';
      setting.textContent = effort;
      const label = translate('session.reasoningEffortLabel', { effort });
      setting.setAttribute('aria-label', label);
      node.append(setting);
    }
    return node;
  }

  // The compact status every glanceable session row shows (Home list, Edge Dock
  // card, Notch Panel): a context gauge while the session is live, otherwise the
  // prompt-cache estimate. The cache badge's tooltip still names the context
  // size when the transcript reported one. Surfaces differ only in class names.
  /**
   * @param {any} document
   * @param {any} row
   * @param {{ prefix: string, translate: (key: string, params?: Record<string, any>) => string, view: any, showUsed?: boolean, now?: number }} options
   */
  function sessionStatusNode(document, row, { prefix, translate, view, showUsed = true, now = Date.now() }) {
    const statusRow = row?.groupRows?.[0] || row;
    if (!statusRow) return null;
    const context = sessionActivityState(statusRow, now) !== 'idle'
      ? statusRow.context || sessionContextForRow(statusRow, now) || null : null;
    const promptCache = sessionLive.sessionPromptCacheForRow(statusRow, now);
    if (!context && !promptCache) return null;
    /** @param {string} className @param {string} [text] */
    const span = (className, text) => {
      const node = document.createElement('span');
      node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    };
    if (!context) {
      const badge = span(`${prefix}-cache`, translate('session.cacheEstimate', { minutes: promptCache.minutes }));
      setSessionTooltip(badge, statusRow, promptCache, translate, view);
      return badge;
    }
    const percent = showUsed ? context.percentUsed : context.percentLeft;
    const node = span(`${prefix}-context`);
    node.dataset.tone = String(context.tone || '');
    node.setAttribute('role', 'meter');
    node.setAttribute('aria-valuemin', '0');
    node.setAttribute('aria-valuemax', '100');
    node.setAttribute('aria-valuenow', String(percent));
    node.setAttribute('aria-label', translate(showUsed ? 'session.contextUsed' : 'session.contextLeft', { percent }));
    const meter = span(`${prefix}-context-meter`);
    meter.setAttribute('aria-hidden', 'true');
    const fill = span(`${prefix}-context-fill`);
    fill.style.setProperty('--bar-scale', String(percent / 100));
    meter.append(fill);
    node.append(meter, span(`${prefix}-context-value`, `${percent}%`));
    setSessionTooltip(node, context, promptCache, translate, view);
    return node;
  }

  /** @param {any} value @returns {number} */
  function finiteNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }

  /** @param {any} value @param {string[]} [colors] @returns {string} */
  function stableColor(value, colors = fallbackColors) {
    let hash = 0;
    for (const char of String(value || '')) hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0;
    return colors[Math.abs(hash) % colors.length] || fallbackColors[0];
  }

  /** @param {any} id @returns {string[]} */
  function sessionIds(id) {
    const raw = String(id || '').trim().replace(/^reasonix:/i, '');
    if (!raw) return [];
    const lower = raw.toLowerCase();
    if (lower.startsWith('reasonix-stats:')) return [];
    const uuids = raw.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi) || [];
    // Rollout filenames can contain multiple UUIDs. These are display labels,
    // not proof that each UUID is a conversation identity.
    if (uuids.length > 1) return uuids;
    const rollout = raw.match(/^rollout-\d{4}-\d{2}-\d{2}T\d{2}[:-]\d{2}[:-]\d{2}-(.+)$/);
    if (rollout) return [uuids[0] || rollout[1]];
    if (/^\d{4}-\d{2}-\d{2}T\d{2}[:-]\d{2}/.test(raw)) return [];
    return [raw];
  }

  /** @param {any} id @returns {string} */
  function sessionIdLabel(id) {
    return sessionIds(id).join(' · ');
  }

  /** @param {string} client @param {any} id @param {any} detail @returns {string} */
  function sessionDetailIdLabel(client, id, detail) {
    if (client !== 'codex') return sessionIdLabel(id);
    const canonical = detail?.found === true ? detail.canonicalSessionId : '';
    if (typeof canonical === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(canonical)) return canonical;
    const candidates = sessionIds(id);
    return candidates.length === 1 ? candidates[0] : '';
  }

  // The rows a session model label opens on hover: every model behind the count,
  // heaviest first, with its tokens and share of the session. A session can
  // hold tokens no model claimed (a log written before the model field
  // existed, say), so the remainder is reported as one last row rather than
  // letting the shares sum under the label's promise.
  /**
   * @param {any} session
   * @param {{ formatTokens?: (n: number) => string, latestModelLabel?: string, unattributedLabel?: string }} [options]
   * @returns {any[]}
   */
  function sessionModelTooltipEntries(session, options = {}) {
    const entries = Object.entries(session?.models || {})
      .map(([model, tokens]) => ({ model: String(model || ''), tokens: finiteNumber(tokens) }))
      .filter((entry) => entry.tokens > 0);
    const latest = textValue((session?.groupRows?.[0] || session)?.latestModel);
    if (entries.length < 2 && (!latest || entries.every(entry => entry.model === latest))) return [];
    entries.sort((a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model));
    const total = finiteNumber(session?.totalTokens);
    const attributed = entries.reduce((sum, entry) => sum + entry.tokens, 0);
    const denominator = Math.max(total, attributed);
    const formatTokens = typeof options.formatTokens === 'function' ? options.formatTokens : formatNumber;
    // The same share label the tool-detail accordion prints for model rows: a
    // real sliver reads "<1%" rather than rounding to a misleading 0.
    /** @param {number} percent */
    const percentLabel = (percent) => (
      percent > 0 && percent < 1 ? '<1%' : `${Math.round(Math.min(100, percent))}%`
    );
    const named = entries.filter((entry) => entry.model);
    /** @type {any[]} */
    const rows = named.map((entry) => [
      entry.model,
      formatTokens(entry.tokens),
      percentLabel(denominator > 0 ? entry.tokens / denominator * 100 : 0)
    ]);
    if (latest) {
      rows.unshift({ full: `${textValue(options.latestModelLabel) || 'Last used'}: ${latest}` });
    }
    const unlabeled = attributed - named.reduce((sum, entry) => sum + entry.tokens, 0);
    const unattributed = unlabeled + Math.max(0, total - attributed);
    if (unattributed > 0) {
      rows.push([
        textValue(options.unattributedLabel) || 'Unclassified',
        formatTokens(unattributed),
        percentLabel(unattributed / denominator * 100)
      ]);
    }
    return rows;
  }

  /** @param {any} session @returns {number} */
  function sessionTimestampValue(session) {
    const date = validDate(session?.lastUsedAt || session?.startedAt);
    return date ? date.getTime() : 0;
  }

  /** @param {any} session @param {number} [now] @returns {string} */
  function sessionActivityLabel(session, now) {
    return compactSessionTime(session?.lastUsedAt || session?.startedAt, now);
  }

  // The one-line age a row carries ("<1m", "28m", "3h", "2d"), in the same units
  // as the limit countdowns. Shared so Home, the edge dock and the notch read
  // alike; each row keeps the full localized phrase as its accessible name.
  /** @param {any} value @param {number} [now] @returns {string} */
  function sessionAgeShort(value, now = Date.now()) {
    const ms = typeof value === 'number' ? value : Date.parse(value || '');
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const minutes = Math.round(Math.max(0, now - ms) / 60000);
    if (minutes < 1) return '<1m';
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours}h`;
    return `${Math.round(hours / 24)}d`;
  }

  /** @param {any} value @returns {string} */
  function textValue(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  /** @param {any} session @returns {string} */
  function sessionTitleForDisplay(session) {
    const title = textValue(session?.title);
    // OMP persists its title card as <icon> <CODE>: <title>, including /rename
    // titles. Hide only a private-use icon in that prefix; retain the code,
    // body and original record for archives/sync, and leave other clients alone.
    return session?.client === 'omp'
      ? title.replace(/^[\uE000-\uF8FF\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}] (?=[A-Z0-9]{1,6}: \S)/u, '')
      : title;
  }

  /** @param {any} element */
  function clearButtonSemantics(element) {
    for (const attribute of ['tabindex', 'role', 'aria-expanded', 'aria-label']) {
      element.removeAttribute(attribute);
    }
  }

  /** @param {any} row @param {any} rowHead @param {{ hasAccordion?: boolean, expanded?: boolean, interactive?: boolean, ariaLabel?: string }} [options] */
  function applyBreakdownRowSemantics(row, rowHead, options = {}) {
    clearButtonSemantics(row);
    clearButtonSemantics(rowHead);
    if (options.hasAccordion === true) {
      rowHead.setAttribute('tabindex', '0');
      rowHead.setAttribute('role', 'button');
      rowHead.setAttribute('aria-expanded', String(options.expanded === true));
      rowHead.setAttribute('aria-label', textValue(options.ariaLabel));
      return;
    }
    if (options.interactive !== true) return;
    row.setAttribute('tabindex', '0');
    row.setAttribute('role', 'button');
    row.setAttribute('aria-label', textValue(options.ariaLabel));
  }

  /**
   * @param {{
   *   key?: string,
   *   target?: { dataset?: { detailTokenToggle?: string, rowPin?: string }, closest?: (selector: string) => ({ click: () => void } | null) } | null,
   *   preventDefault?: () => void
   * } | null | undefined} event
   * @returns {boolean}
   */
  function handleBreakdownRowKeydown(event) {
    if (event?.key !== 'Enter' && event?.key !== ' ') return false;
    if (event.target?.dataset?.detailTokenToggle === 'true' || event.target?.dataset?.rowPin === 'true') return false;
    const row = event.target?.closest?.('.row[role="button"]');
    if (!row) return false;
    event.preventDefault?.();
    row.click();
    return true;
  }

  /** @param {any} session @param {Record<string, string>} labels @param {string} [fallbackLabel] @param {string} [explicitModel] */
  function sessionTitleParts(session, labels, fallbackLabel = 'Session', explicitModel = '') {
    const client = textValue(session?.client);
    const clientLabel = labels[client] || client || fallbackLabel;
    const modelLabel = textValue(explicitModel) || sessionModelLabel(session);
    return {
      client,
      clientLabel,
      modelLabel,
      titleParts: [clientLabel, modelLabel, sessionReasoningEffortForRow(session)].filter(Boolean)
    };
  }

  // Preserve raw counters on presentation rows so a family divides only after
  // summing its disjoint accounting members. Clamp timed output per member:
  // untimed or malformed output must not borrow another member's duration.
  /** @param {any} session */
  function sessionUsageMetrics(session) {
    const positive = (/** @type {string} */ field) => Math.max(0, finiteNumber(session?.[field]));
    const timedDurationMs = positive('timedDurationMs');
    return {
      messageCount: positive('messageCount'),
      inputTokens: positive('inputTokens'),
      cacheReadTokens: positive('cacheReadTokens'),
      cacheWriteTokens: positive('cacheWriteTokens'),
      outputTokens: positive('outputTokens'),
      timedOutputTokens: timedDurationMs > 0
        ? Math.min(positive('outputTokens'), positive('timedOutputTokens')) : 0,
      timedDurationMs,
      cacheReported: session?.cacheReported === true
    };
  }

  /** @param {any} session @returns {boolean} */
  function isBackgroundReviewSession(session) {
    return textValue(session?.sessionKind) === 'background-review';
  }

  const botIdentityCache = new WeakMap();
  const botIdSets = new WeakMap();

  // Accounting maps use client:sessionId keys. Only inspect the visible
  // candidates' historical rows: enumerating history would make a DAY repaint
  // scale with the lifetime session count. Snapshot maps are immutable.
  /** @param {any[]} visibleMaps @param {any[]} [historyMaps] @returns {string[]} */
  function grokBotSessionIdsForMaps(visibleMaps, historyMaps = []) {
    const maps = visibleMaps.filter(map => map && typeof map === 'object');
    const history = historyMaps.filter(map => map && typeof map === 'object');
    if (maps.length === 0) return [];
    const cached = botIdentityCache.get(maps[0]);
    const sameMaps = (/** @type {any[]} */ a, /** @type {any[]} */ b) => a.length === b.length && a.every((map, index) => map === b[index]);
    if (cached && sameMaps(cached.maps, maps) && sameMaps(cached.history, history)) return cached.ids;
    const candidates = new Set();
    const bots = new Set();
    for (const map of maps) {
      for (const [key, session] of Object.entries(map)) {
        if (session?.client !== 'cursor') continue;
        const id = textValue(session.sessionId) || key.replace(/^cursor:/, '');
        candidates.add(id);
        if (isGrokBotSession(session, key)) bots.add(id);
      }
    }
    for (const id of candidates) {
      if (bots.has(id)) continue;
      const key = `cursor:${id}`;
      if (history.some(map => isGrokBotSession(map[key], key))) bots.add(id);
    }
    const ids = [...bots];
    botIdentityCache.set(maps[0], { maps, history, ids });
    return ids;
  }

  /** @param {any} period @param {any} options @returns {Set<string>} */
  function grokBotIdsForPeriod(period, options) {
    // A pushed compact list is authoritative, including an empty one. Never
    // revive identity from a stale TOTAL list attached by the renderer loader.
    const ids = Array.isArray(options.grokBotSessionIds) ? options.grokBotSessionIds
      : grokBotSessionIdsForMaps([period?.sessions],
        Object.values(options.sourcePeriods || {}).map((/** @type {any} */ value) => value?.sessions));
    let result = botIdSets.get(ids);
    if (!result) {
      result = new Set(ids);
      botIdSets.set(ids, result);
    }
    return result;
  }

  /** @param {any} row @returns {boolean} */
  function sessionRowDetailAvailable(row) {
    return ['antigravity', 'claude', 'codebuddy', 'codex', 'opencode', 'dsh', 'workbuddy', 'pi', 'omp', 'senpi'].includes(row?.client)
      || (row?.client === 'reasonix' && row.sessionDetailAvailable === true);
  }

  /** @param {any} session @param {string} key @param {any} options @param {any} now */
  function nativeSessionRow(session, key, options, now) {
    const tokenDataUnavailable = session?.tokenDataUnavailable === true;
    const value = tokenDataUnavailable ? 0 : finiteNumber(session?.totalTokens);
    const hasReasonixDetail = session?.client === 'reasonix' && sessionRowDetailAvailable(session);
    if (value <= 0 && !tokenDataUnavailable && !hasReasonixDetail) return null;
    const labels = options.clientLabels || {};
    const colors = options.clientColors || {};
    const stable = typeof options.stableColor === 'function' ? options.stableColor : stableColor;
    const palette = options.fallbackColors || fallbackColors;
    const client = textValue(session?.client);
    if (!client) return null;
    const { clientLabel, titleParts, modelLabel } = sessionTitleParts(
      { ...session, client },
      labels,
      client === 'codex' ? 'Codex' : client === 'claude' ? 'Claude' : client,
      session?.model
    );
    const cacheLabel = tokenDataUnavailable ? '' : cacheHitLabel(session);
    const usageMetrics = sessionUsageMetrics(
      tokenDataUnavailable
        ? { ...session, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
            outputTokens: 0, timedOutputTokens: 0, timedDurationMs: 0 }
        : session
    );
    const activityTime = sessionActivityLabel(session, now);
    const subtitleParts = [
      activityTime,
      messageLabel(session),
      cacheLabel,
      tokenRateLabel(session)
    ].filter(Boolean);
    // One derivation, not two: the boolean is a projection of the three-state
    // value, so a row can never be marked running by one reading and idle by the
    // other. `isRunningSession` itself delegates to `sessionActivityState` for the
    // same reason.
    const activityState = sessionActivityState(session, now);
    const running = activityState === 'running';
    const parentClient = textValue(session?.parentClient) || client;
    const parentSessionId = textValue(session?.parentSessionId);
    const subagent = Boolean(parentSessionId) && (parentClient !== client || parentSessionId !== session.sessionId)
      && !isBackgroundReviewSession(session);
    const sessionTitle = client === 'reasonix' ? sessionTitleForDisplay(session) : '';
    return {
      key: `session:${key}`,
      kind: 'session',
      name: sessionTitle || titleParts.join(' · '),
      modelLabel,
      modelTooltipEntries: sessionModelTooltipEntries(session, {
        unattributedLabel: options.unattributedLabel,
        latestModelLabel: options.latestModelLabel,
        formatTokens: options.formatTokens
      }),
      subtitle: (sessionTitle ? titleParts : subtitleParts).join(' · '),
      activity: sessionTitle ? subtitleParts.join(' · ') : undefined,
      activitySummary: subtitleParts.join(' · '),
      activityTime,
      usageMetrics,
      running: running || undefined,
      activityState,
      // Decided by the shared gate, not by `running`: it follows the recency
      // window so the reading survives the turn ending, and the dock's card
      // calls the same function so the two cannot disagree.
      context: sessionContextForRow(session, now),
      latestModel: session.latestModel,
      reasoningEffort: session.reasoningEffort,
      detail: sessionIdLabel(session?.sessionId || key),
      value,
      tokenDataUnavailable,
      cost: tokenDataUnavailable ? 0 : finiteNumber(session?.costUsd ?? session?.reportedCostUsd),
      sessionDetailAvailable: session?.sessionDetailAvailable === true,
      color: colors[client] || stable(key, palette),
      stale: false,
      client,
      clientLabel,
      sourceDevice: session.sourceDevice || options.localSourceDevice,
      nativeSessionId: textValue(session?.nativeSessionId),
      t3ThreadId: textValue(session?.t3ThreadId),
      ...conversationPinFields(`session:${key}`, client, textValue(session?.t3ThreadId), textValue(session?.nativeSessionId), t3AliasesByThread(undefined, options)),
      modelTokens: session?.models || (session?.model ? { [session.model]: value } : {}),
      parentKey: subagent ? `session:${parentClient}:${parentSessionId}` : undefined,
      subagent: subagent || undefined,
      subagentLabel: subagent ? options.subagentLabel || 'Subagent' : undefined,
      backgroundReview: isBackgroundReviewSession(session) || undefined,
      sortTime: sessionTimestampValue(session),
      title: `${clientLabel} session ${sessionIdLabel(session?.sessionId || key)}`
    };
  }

  // Reuse the static display fields across IPC snapshots with fresh object
  // identities. Activity, context, and prompt-cache expiry are derived below.
  /** @param {any} session @param {string} key @param {any} options @param {Map<string, any> | undefined} previous @param {Map<string, any> | undefined} next */
  function sessionRowLabels(session, key, options, previous, next) {
    const clientLabel = options.clientLabels?.[textValue(session.client)];
    const id = session.sessionId || key;
    const signature = next && JSON.stringify([
      session.client, clientLabel, id, session.models, session.latestModel, session.reasoningEffort,
      session.title, session.totalTokens, session.messageCount, session.cacheReadTokens,
      session.cacheWriteTokens, session.cacheReported, session.inputTokens, session.outputTokens,
      session.timedOutputTokens, session.timedDurationMs, options.unattributedLabel, options.latestModelLabel,
      options.formatTokensKey ?? ''
    ]);
    const cached = previous?.get(key);
    if (cached && cached.signature === signature) {
      next?.set(key, cached);
      return cached.data;
    }
    const data = {
      ...sessionTitleParts(session, options.clientLabels || {}),
      sessionTitle: sessionTitleForDisplay(session),
      detail: sessionIdLabel(id),
      message: messageLabel(session),
      cacheHit: cacheHitLabel(session),
      tokenRate: tokenRateLabel(session),
      usageMetrics: sessionUsageMetrics(session),
      modelTooltipEntries: sessionModelTooltipEntries(session, {
        unattributedLabel: options.unattributedLabel,
        latestModelLabel: options.latestModelLabel,
        formatTokens: options.formatTokens
      })
    };
    if (next) next.set(key, { signature, data });
    return data;
  }

  // Collect deadlines from the same inputs that made it into the list, before
  // grouping. A child can expire before its parent. Keep raw records out of the
  // row cache and use one clock reading for both the labels and the deadline.
  /** @param {any} period @param {any} [options] */
  function sessionListSnapshot(period, options = {}) {
    const presentation = { ...options, now: options.now || new Date() };
    const statusSessions = options.trackStatus === false ? null : [];
    const rows = sessionRowsForPeriod(period, presentation, statusSessions);
    return {
      rows: sessionListRows(rows, presentation),
      nextChangeAt: statusSessions ? sessionLive.nextSessionStatusChangeAt(statusSessions, presentation.now) : 0
    };
  }

  /** @param {any} period @param {any} [options] @param {any[] | null} [statusSessions] @returns {any[]} */
  function sessionRowsForPeriod(period, options = {}, statusSessions) {
    const previousLabels = options.rowLabelCache?.entries;
    const nextLabels = options.rowLabelCache && new Map();
    const colors = options.clientColors || {};
    const colorForModel = typeof options.modelColor === 'function' ? options.modelColor : null;
    const stable = typeof options.stableColor === 'function' ? options.stableColor : stableColor;
    const palette = options.fallbackColors || fallbackColors;
    const archivedLabel = options.archivedLabel || 'Archived';
    const subagentLabel = options.subagentLabel || 'Subagent';
    const now = options.now || new Date();
    // A day may contain only Claude usage from a bot conversation that used a
    // grok-bot model earlier. Join evidence by conversation id, never by model.
    const botIds = grokBotIdsForPeriod(period, options);
    const t3Aliases = t3AliasesByThread(period, options);
    const rows = /** @type {any[]} */ (Object.entries(period?.sessions || {})
      .map(([key, session]) => {
        session = sessionLive.sessionWithActivity(period, key, session, now);
        const grokBot = isGrokBotSession(session, key) || (session?.client === 'cursor'
          && botIds.has(textValue(session.sessionId) || key.replace(/^cursor:/, '')));
        if (grokBot && session.grokBotSession !== true) session = { ...session, grokBotSession: true };
        const native = options.nativeSessions?.[key];
        // A resumed source can be active before accounting replaces its archive.
        // Join only presentation activity; the retained token/cost values stay put.
        if (sessionLive.isArchivedSession(session) && native?.client === session.client
          && native.sessionId === session.sessionId && ['running', 'waiting'].includes(sessionActivityState(native, now))) {
          session = { ...session, archived: false, deleted: false, sourceDeleted: false,
            latestModel: native.latestModel ?? null,
            lastUsedAt: native.lastUsedAt, liveActivity: native.liveActivity,
            turnEnded: native.turnEnded, waitingForInput: native.waitingForInput,
            ...(sessionLive.isSessionReasoningEffortClient(session.client) ? { reasoningEffort: native.reasoningEffort ?? null } : {}) };
        }
        if (isReasonixSyntheticSession(session, key)) return null;
        const value = finiteNumber(session?.totalTokens);
        if (value <= 0) return null;
        statusSessions?.push(session);
        const { client, titleParts, clientLabel, modelLabel, sessionTitle, detail, message,
          cacheHit, tokenRate, usageMetrics, modelTooltipEntries } =
          sessionRowLabels(session, key, options, previousLabels, nextLabels);
        const sessionId = session?.sessionId || key;
        const archived = session?.archived === true || session?.deleted === true || session?.sourceDeleted === true;
        // One derivation, as above. An archived session is idle whatever its
        // timestamp says: the source it was read from is gone, so nothing can
        // still be appending, which is what `sessionActivityState` already
        // enforces through `isArchivedSession`.
        const activityState = sessionActivityState(session, now);
        const running = activityState === 'running';
        const backgroundReview = isBackgroundReviewSession(session);
        const parentSessionId = textValue(session?.parentSessionId);
        const parentClient = textValue(session?.parentClient) || client;
        const subagent = Boolean(parentSessionId) && (parentClient !== client || parentSessionId !== sessionId) && !backgroundReview;
        const activityTime = sessionActivityLabel(session, now);
        const activityParts = [
          archived ? archivedLabel : '',
          activityTime,
          message,
          cacheHit,
          tokenRate
        ].filter(Boolean);
        const activitySummary = activityParts.join(' · ');
        if (subagent) activityParts.splice(archived ? 1 : 0, 0, subagentLabel);
        return {
          key: `session:${key}`,
          kind: 'session',
          name: sessionTitle || titleParts.join(' · '),
          projectLabel: textValue(session.projectLabel),
          modelLabel,
          modelTooltipEntries,
          subtitle: (sessionTitle ? titleParts : activityParts).join(' · '),
          activity: sessionTitle ? activityParts.join(' · ') : undefined,
          // Group members show their role beside the tool/model, separately
          // from the activity line. Keep archive status with the activity.
          activitySummary,
          activityTime,
          archivedLabel: archived ? archivedLabel : '',
          usageMetrics,
          detail,
          value,
          cost: finiteNumber(session?.costUsd),
          ...(session?.unpricedTokens > 0 ? { unpricedTokens: finiteNumber(session.unpricedTokens) } : {}),
          color: colors[client] || (modelLabel && colorForModel ? colorForModel(modelLabel) : stable(key, palette)),
          stale: false,
          archived: archived || undefined,
          running: running || undefined,
          activityState,
          context: activityState === 'idle' ? undefined : sessionLive.sessionContextRow(session),
          latestModel: session.latestModel,
          reasoningEffort: session.reasoningEffort,
          contextSnapshot: !archived ? sessionLive.sessionContextRow(session) : undefined,
          promptCache: sessionLive.sessionPromptCacheForRow(session, now),
          client,
          clientLabel,
          sourceDevice: session.sourceDevice,
          nativeSessionId: textValue(session?.nativeSessionId),
          t3ThreadId: textValue(session?.t3ThreadId),
          ...conversationPinFields(`session:${key}`, client, textValue(session?.t3ThreadId), textValue(session?.nativeSessionId), t3Aliases),
          titled: Boolean(sessionTitle) || undefined,
          // Raw per-model tokens, so a group row can rebuild its model label and
          // tooltip from every member rather than from one of them.
          modelTokens: session?.models,
          backgroundReview: backgroundReview || undefined,
          subagent: subagent || undefined,
          subagentLabel: subagent ? subagentLabel : undefined,
          parentKey: subagent ? `session:${parentClient}:${parentSessionId}` : undefined,
          grokBot: grokBot || undefined,
          sortTime: sessionTimestampValue(session),
          title: `${clientLabel} session${detail ? ` ${detail}` : ''}`
        };
      })
      .filter(Boolean));
    if (nextLabels) options.rowLabelCache.entries = nextLabels;
    const usageKeys = new Set(rows.map((/** @type {any} */ row) => row.key));
    const nativeOptions = { ...options, _t3Aliases: t3Aliases };
    for (const [key, session] of Object.entries(options.nativeSessions || {})) {
      if (isReasonixSyntheticSession(session, key)) continue;
      if (usageKeys.has(`session:${key}`)) continue;
      const row = nativeSessionRow(session, key, nativeOptions, now);
      if (!row) continue;
      rows.push(row);
      statusSessions?.push(session);
    }
    for (const [key, session] of Object.entries(options.reasonixSessions || {})) {
      const row = nativeSessionRow(session, key, nativeOptions, now);
      if (!row) continue;
      rows.push(row);
      statusSessions?.push(session);
    }
    return rows.sort((/** @type {any} */ a, /** @type {any} */ b) => b.sortTime - a.sortTime || b.value - a.value || b.cost - a.cost || a.name.localeCompare(b.name));
  }

  /** @param {any[]} rows @param {any} [options] @returns {any[]} */
  function groupBackgroundReviewRows(rows, options = {}) {
    /** @type {any[]} */
    const primary = [];
    /** @type {any[]} */
    const reviews = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      (row?.backgroundReview === true ? reviews : primary).push(row);
    }
    if (reviews.length === 0) return primary;
    return [...primary, sessionSummaryRow(reviews, {
      ...options, id: 'codex-auto-review', client: 'codex',
      label: options.label || 'Codex Auto Review'
    })];
  }

  // A subagent session folds under the session that started it while that
  // parent is visible in the same list. Background reviews keep their own
  // global group and Grok Bot runs theirs, so neither side of a link may be one.
  // A child whose parent is outside the period stays a row of its own.
  /** @param {any[]} rows @param {any} [options] @returns {any[]} */
  function groupSubagentRows(rows, options = {}) {
    const list = Array.isArray(rows) ? rows : [];
    const eligible = (/** @type {any} */ row) => row?.kind === 'session' && row.backgroundReview !== true && row.grokBot !== true;
    // Independent conversations need neither alias resolution nor parent walks.
    // Keep the full algorithm for repeated native/app identities and any link,
    // including missing or cross-client parents.
    const identities = new Set();
    let needsGrouping = false;
    for (const row of list) {
      if (!eligible(row)) continue;
      const id = sessionConversationIdentity(row);
      if (row.parentKey || identities.has(id)) { needsGrouping = true; break; }
      identities.add(id);
    }
    if (!needsGrouping) return list;
    const byKey = new Map(list.filter(eligible).map(row => [row.key, row]));
    // A verified native conversation can have several independent accounting
    // rollouts. Resolve links through any visible alias, without changing those
    // keys or pretending a continuation is a delegated child.
    const identity = sessionConversationIdentity;
    const aliases = new Map();
    for (const row of byKey.values()) {
      const id = identity(row);
      const previous = aliases.get(id);
      if (!previous || row.key.localeCompare(previous.key) < 0) aliases.set(id, row);
    }
    const parentLinks = new Map();
    const conflicts = new Set();
    for (const row of byKey.values()) {
      if (!row.parentKey) continue;
      const id = identity(row);
      const parent = byKey.get(row.parentKey);
      const link = parent ? identity(parent) : row.parentKey;
      if (link === id) continue;
      if (parentLinks.has(id) && parentLinks.get(id).link !== link) conflicts.add(id);
      else parentLinks.set(id, { link, parentKey: row.parentKey, subagentLabel: row.subagentLabel });
    }
    // Contradictory relationship facts never justify collapsing identities.
    /** @type {any} */
    const canonical = (/** @type {any} */ row) => conflicts.has(identity(row)) ? row : aliases.get(identity(row));
    const rootOf = (/** @type {any} */ row) => {
      const seen = new Set();
      let current = canonical(row);
      while (!seen.has(current.key)) {
        const parentKey = conflicts.has(identity(current)) ? current.parentKey
          : parentLinks.get(identity(current))?.parentKey;
        if (!parentKey) break;
        seen.add(current.key);
        const parent = byKey.get(parentKey);
        if (!parent) break;
        const next = canonical(parent);
        if (seen.has(next.key)) return canonical(row);
        current = next;
      }
      return current;
    };
    /** @type {Map<string, any[]>} */
    const children = new Map();
    const grouped = new Set();
    for (const row of byKey.values()) {
      const root = rootOf(row);
      if (root.key === row.key) continue;
      if (!children.has(root.key)) children.set(root.key, []);
      children.get(root.key)?.push(row);
      grouped.add(row.key);
    }
    if (grouped.size === 0 && conflicts.size === 0) return list;
    return list
      .filter(row => !grouped.has(row?.key))
      .map(row => {
        if (children.has(row?.key)) {
          return subagentGroupRow(row, children.get(row.key) || [], options,
            conflicts.has(identity(row)), conflicts.has(identity(row)) ? undefined : parentLinks.get(identity(row))?.subagentLabel);
        }
        return conflicts.has(identity(row))
          ? { ...row, pinKey: row.key, pinMatchKeys: [row.key] }
          : row;
      });
  }

  // The group row is the parent's own row with the group's totals: members are
  // disjoint sessions, so their sum is the whole group and nothing is counted
  // twice. Its id moves to the group page, where the parent is listed first.
  /** @param {any} row @returns {string} */
  function sessionConversationIdentity(row) {
    if (row.t3ThreadId) return `t3:${row.t3ThreadId}`;
    return row.client === 'codex' && row.nativeSessionId ? `codex:${row.nativeSessionId}` : row.key;
  }

  /** @param {any} parent @param {any[]} members @param {any} options @param {boolean} [splitIdentity] @param {string} [rootSubagentLabel] */
  function subagentGroupRow(parent, members, options, splitIdentity = false, rootSubagentLabel) {
    const sameConversation = (/** @type {any} */ row) => sessionConversationIdentity(row) === sessionConversationIdentity(parent);
    const all = [parent, ...members];
    const main = all.filter(sameConversation).sort((a, b) => finiteNumber(b.sortTime) - finiteNumber(a.sortTime));
    const ordered = all.filter(row => !sameConversation(row)).sort((a, b) => finiteNumber(b.sortTime) - finiteNumber(a.sortTime));
    const groupRows = [...main, ...ordered].map(row => ({ ...row, groupRole: sameConversation(row) ? 'main' : 'subagent' }));
    const subagentCount = new Set(ordered.map(sessionConversationIdentity)).size;
    const value = groupRows.reduce((sum, row) => sum + finiteNumber(row.value), 0);
    const cost = groupRows.reduce((sum, row) => sum + finiteNumber(row.cost), 0);
    const unpricedTokens = groupRows.reduce((sum, row) => sum + finiteNumber(row.unpricedTokens), 0);
    const activityState = ['running', 'waiting'].find(state => groupRows.some(row => row.activityState === state))
      || parent.activityState;
    const countLabel = subagentCount === 0 ? '' : (typeof options.countLabel === 'function'
      ? options.countLabel(subagentCount) : `${subagentCount} subagents`);
    const id = `subagents:${sessionConversationIdentity(parent).replace(/^session:/, '')}${splitIdentity ? `:root:${encodeURIComponent(parent.key)}` : ''}`;
    // The model label and its tooltip describe the tokens the row shows, which
    // are the whole group's, so they are rebuilt from every member's models.
    /** @type {Record<string, number>} */
    const models = {};
    for (const row of groupRows) {
      for (const [model, tokens] of Object.entries(row.modelTokens || {})) {
        models[model] = (models[model] || 0) + finiteNumber(tokens);
      }
    }
    const group = { client: parent.client, models, totalTokens: value, latestModel: main[0].latestModel };
    const modelLabel = sessionModelLabel(group);
    const display = main[0];
    const titleParts = [display.clientLabel || display.client, modelLabel, sessionReasoningEffortForRow(display)].filter(Boolean).join(' · ');
    /** @type {Record<string, any>} */
    const usageMetrics = sessionUsageMetrics(null);
    for (const row of groupRows) {
      const metrics = row.usageMetrics;
      if (!metrics) continue;
      for (const field of Object.keys(usageMetrics)) {
        if (field === 'cacheReported') usageMetrics.cacheReported ||= metrics.cacheReported === true;
        else usageMetrics[field] += finiteNumber(metrics[field]);
      }
    }
    const latest = groupRows.reduce((a, b) => finiteNumber(b.sortTime) > finiteNumber(a.sortTime) ? b : a);
    const activityTime = latest.activityTime || '';
    const archivedLabel = groupRows.every(row => row.archived === true) ? display.archivedLabel : '';
    const activityParts = [
      archivedLabel,
      activityTime,
      messageLabel(usageMetrics),
      cacheHitLabel(usageMetrics),
      tokenRateLabel(usageMetrics)
    ].filter(Boolean);
    const activitySummary = activityParts.join(' · ');
    // Role follows the root conversation's non-conflicting external link, even
    // when its display/canonical continuation has no parent of its own.
    if (rootSubagentLabel) activityParts.splice(archivedLabel ? 1 : 0, 0, rootSubagentLabel);
    const activity = activityParts.join(' · ');
    const base = { ...main[0] };
    delete base.unpricedTokens;
    const conversationId = sessionConversationIdentity(parent);
    const groupKey = `session-group:${id}`;
    const { pinKey, pinMatchKeys } = subagentGroupPinFields({ groupKey, conversationId, main, splitIdentity });
    return {
      ...base,
      key: groupKey,
      pinKey,
      pinMatchKeys,
      kind: 'summary',
      // An untitled row is named by client and model, so its name follows the
      // group's models too.
      name: display.titled ? display.name : titleParts,
      modelLabel,
      modelTooltipEntries: options.includeModelTooltip === false ? []
        : sessionModelTooltipEntries(group, {
          unattributedLabel: options.unattributedLabel,
          latestModelLabel: options.latestModelLabel,
          formatTokens: options.formatTokens
        }),
      modelTokens: models,
      // Keep the tool/model reading order; the renderer reserves space for the
      // count while the preceding text can shrink in a narrow window.
      subtitle: [display.titled ? titleParts : activity, countLabel].filter(Boolean).join(' · '),
      subtitleIdentity: display.titled ? titleParts : activity,
      activity: display.titled ? activity : undefined,
      subagentLabel: rootSubagentLabel || undefined,
      activitySummary,
      activityTime,
      usageMetrics,
      subagentCountLabel: countLabel,
      subagentCount,
      detail: display.activity ? '' : display.detail,
      groupDetail: countLabel,
      value,
      cost,
      tokenDataUnavailable: groupRows.every(row => row.tokenDataUnavailable === true),
      ...(unpricedTokens > 0 ? { unpricedTokens } : {}),
      barValue: value,
      running: groupRows.some(row => row.running === true) || undefined,
      activityState,
      sortTime: Math.max(...groupRows.map(row => finiteNumber(row.sortTime))),
      sessionGroup: id,
      subagentGroup: true,
      groupRows
    };
  }

  /** @param {any[]} rows @param {any} options */
  function sessionSummaryRow(rows, options) {
    const value = rows.reduce((sum, row) => sum + finiteNumber(row.value), 0);
    const cost = rows.reduce((sum, row) => sum + finiteNumber(row.cost), 0);
    const unpricedTokens = rows.reduce((sum, row) => sum + finiteNumber(row.unpricedTokens), 0);
    const ordered = [...rows].sort((a, b) => finiteNumber(b.sortTime) - finiteNumber(a.sortTime));
    const latest = ordered[0];
    const sortTime = finiteNumber(latest?.sortTime);
    const countLabel = typeof options.countLabel === 'function'
      ? options.countLabel(rows.length) : `${rows.length} sessions`;
    return {
      key: `session-group:${options.id}`,
      kind: 'summary',
      name: options.label,
      subtitle: typeof options.summaryLabel === 'function'
        ? options.summaryLabel({
          count: rows.length, countLabel,
          latestTime: compactSessionTime(sortTime, options.now || new Date()),
          latestValue: finiteNumber(latest?.value)
        }) : '',
      detail: countLabel,
      value,
      cost,
      ...(unpricedTokens > 0 ? { unpricedTokens } : {}),
      barValue: value,
      color: rows[0]?.color || fallbackColors[0],
      stale: false,
      client: options.client,
      sortTime,
      sessionGroup: options.id,
      groupRows: ordered
    };
  }

  /** @param {any[]} rows @param {any} [options] @returns {any[]} */
  function groupSessionRows(rows, options = {}) {
    /** @type {any[]} */
    const primary = [];
    /** @type {any[]} */
    const bots = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      (row?.grokBot === true ? bots : primary).push(row);
    }
    const grouped = groupBackgroundReviewRows(groupSubagentRows(primary, options.subagents), options.backgroundReviews);
    if (bots.length > 0) grouped.push(sessionSummaryRow(bots, {
      // These source ids include internal subagents, not just user chat rooms.
      countLabel: (/** @type {number} */ count) => `${count} activity records`,
      ...options.grokBot, id: 'cursor-grok-bot', client: 'cursor',
      label: options.grokBot?.label || 'Grok Bot'
    }));
    const sorted = grouped.sort((a, b) => {
      const recent = finiteNumber(b.sortTime) - finiteNumber(a.sortTime);
      const tokens = finiteNumber(b.value) - finiteNumber(a.value);
      return (options.sortBy === 'tokens' ? tokens || recent : recent || tokens)
        || finiteNumber(b.cost) - finiteNumber(a.cost) || a.name.localeCompare(b.name);
    });
    return orderRowsWithPins(sorted, options.pinnedKeys);
  }

  /** @param {any[]} rows @param {any} [options] @returns {any[]} */
  function sessionListRows(rows, options) {
    const grouped = groupSessionRows(rows, options);
    // Keep the tool/model presentation when the user hides session titles.
    if (options?.sessionTitlesEnabled === false) return grouped;
    // A project identifies a standalone row on the list. Group members and
    // transcript headings still use the session's own title or tool/model.
    return grouped.map(row => {
      if (row.kind !== 'session' || row.titled || !row.projectLabel) return row;
      return { ...row, name: row.projectLabel, subtitle: row.name, activity: row.subtitle,
        sessionDetailHeading: row.name };
    });
  }

  /** @param {any} period @param {any[]} rows @param {string} client @param {boolean} [incomplete] */
  function sessionToolSubtotal(period, rows, client, incomplete) {
    const tokens = Object.hasOwn(period.clients || {}, client) ? period.clients[client] : null;
    const cost = Object.hasOwn(period.clientCosts || {}, client) ? period.clientCosts[client] : null;
    const unpriced = Object.hasOwn(period.clientUnpricedTokens || {}, client)
      ? period.clientUnpricedTokens[client] : null;
    // Sparse period cost maps omit zero entries. A zero total with attributed
    // charges can still reflect offsetting adjustments.
    const zeroCost = period.costUsd === 0 && Object.values(period.clientCosts || {}).every(value => value === 0);
    const periodTotals = { tokens, cost: cost ?? (zeroCost ? 0 : null), unpriced };
    // Reasonix session telemetry is separate from Tokscale period accounting.
    if (incomplete || client === 'reasonix' || (tokens !== null && cost !== null && unpriced !== null)) {
      return periodTotals;
    }
    let rowTokens = 0;
    let rowCost = 0;
    let rowUnpriced = 0;
    for (const row of rows) {
      const members = row.kind === 'summary' ? row.groupRows : [row];
      for (const member of members) {
        if (member.kind !== 'session' || member.client !== client) continue;
        if (member.tokenDataUnavailable) return periodTotals;
        rowTokens += member.value;
        rowCost += member.cost;
        rowUnpriced += member.unpricedTokens || 0;
      }
    }
    return { tokens: tokens ?? rowTokens, cost: cost ?? rowCost, unpriced: unpriced ?? rowUnpriced };
  }

  /** @param {any} stats @param {string} periodName @returns {boolean} */
  function sessionBreakdownIncomplete(stats, periodName) {
    const omitted = stats?.sessionDetailsOmitted || {};
    if (periodName === 'today') return finiteNumber(omitted.today) > 0;
    if (periodName === 'month') return finiteNumber(omitted.month) > 0;
    return false;
  }

  /** @param {any} stats @returns {number} */
  function archivedSessionCount(stats) {
    const periods = stats?.periods && typeof stats.periods === 'object' ? stats.periods : stats;
    const archivedKeys = new Set();
    for (const periodName of ['today', 'month', 'allTime']) {
      for (const [key, session] of Object.entries(periods?.[periodName]?.sessions || {})) {
        if (isReasonixSyntheticSession(session, key)) continue;
        if (session?.archived !== true && session?.deleted !== true && session?.sourceDeleted !== true) continue;
        archivedKeys.add(`${session?.client || ''}:${session?.sessionId || key}`);
      }
    }
    return archivedKeys.size;
  }

  return {
    setSessionTooltip,
    sessionStatusNode,
    sessionReasoningEffortForRow,
    sessionModelMetadataLabel,
    remoteSessionDevice,
    sessionSubtitleForDisplay,
    sessionModelMetadataNode,
    applyBreakdownRowSemantics,
    archivedSessionCount,
    compactSessionTime,
    filterSessionRows,
    groupBackgroundReviewRows,
    groupSessionRows,
    sessionListRows,
    groupSubagentRows,
    grokBotSessionIdsForMaps,
    isGrokBotSession,
    sessionRowDetailAvailable,
    handleBreakdownRowKeydown,
    sessionBreakdownIncomplete,
    sessionToolSubtotal,
    sessionCacheHitPercent,
    cacheHitLabel,
    sessionIdLabel,
    sessionDetailIdLabel,
    sessionTitleForDisplay,
    sessionAgeShort,
    // Exported for the edge dock's session rows: a card that shows the top
    // model reads a different name than the list's "N models" for the same
    // session, so both surfaces compose the label from this one helper.
    sessionModelLabel,
    sessionModelTooltipEntries,
    sessionListSnapshot,
    sessionRowsForPeriod,
    sessionTokenRate
  };
});
