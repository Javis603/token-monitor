'use strict';

// Share session timestamps, usage labels, activity and context headroom
// across the desktop and terminal views of the same scan.
//
// These are deliberately NOT the collector's decisions. src/shared/
// sessionContext.js owns when a transcript is worth reading (a wider window,
// so a session that pauses mid-task keeps its reading) and what a valid pair
// looks like; this module owns what the UI does with the answer.
(function exposeSessionLive(root, factory) {
  const providers = typeof module === 'object' && module.exports
    ? require('./sessionActivityProviders') : root.TokenMonitorSessionActivityProviders;
  const api = factory(providers);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TokenMonitorSessionLive = api;
})(typeof window !== 'undefined' ? window : null, function createSessionLiveApi(providers) {
  function finiteNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : 0;
  }

  function formatNumber(value) {
    return Math.round(finiteNumber(value)).toLocaleString('en-US');
  }

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  function validDate(value) {
    const date = value ? new Date(value) : null;
    return date && !Number.isNaN(date.getTime()) ? date : null;
  }

  function sameLocalDay(a, b) {
    return a.getFullYear() === b.getFullYear()
      && a.getMonth() === b.getMonth()
      && a.getDate() === b.getDate();
  }

  function compactSessionTime(value, now = new Date()) {
    const date = validDate(value);
    if (!date) return '';
    const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
    return sameLocalDay(date, now)
      ? time
      : `${pad2(date.getMonth() + 1)}/${pad2(date.getDate())} ${time}`;
  }

  function sessionModelLabel(session) {
    const models = Object.entries(session?.models || {})
      .filter(([, value]) => finiteNumber(value) > 0)
      .map(([model]) => model)
      .sort();
    const raw = (session?.groupRows?.[0] || session)?.latestModel;
    const latest = typeof raw === 'string' ? raw.trim() : '';
    if (latest) {
      const others = models.filter(model => model !== latest).length;
      return `${latest}${others ? ` +${others}` : ''}`;
    }
    if (models.length === 0) return '';
    if (models.length === 1) return models[0];
    return `${models.length} models`;
  }

  function messageLabel(session) {
    const count = finiteNumber(session?.messageCount);
    if (count <= 0) return '';
    // A session's "message count" is tokscale's count of usage-bearing replies,
    // not conversation messages: Claude writes one API response as several
    // content-block lines de-duplicated by message id, and Codex counts
    // token_count events. `calls` is what the number actually is (a request
    // count) and keeps this row a spending readout rather than a transcript
    // readout; Session Detail resolves the same records into "turns" and
    // Reply #N instead, because it has the boundaries to group them by.
    // Deliberately NOT localized, matching the Limits view's fixed English
    // wording: this is a billing unit, and a translated counter reads as a
    // different measure in each locale (the Chinese candidates all read as
    // something closer to "invocations" than to billable calls).
    return `${formatNumber(count)} ${count === 1 ? 'call' : 'calls'}`;
  }

  // The session's own generation speed: the footer's tok/s ratio over just
  // this session's timed entries. A client that reports no durations leaves
  // both counters at 0 and the row without a reading.
  function sessionTokenRate(session) {
    const durationMs = finiteNumber(session?.timedDurationMs);
    const output = Math.min(
      Math.max(0, finiteNumber(session?.outputTokens)),
      Math.max(0, finiteNumber(session?.timedOutputTokens))
    );
    return durationMs > 0 && output > 0 ? output * 1000 / durationMs : 0;
  }

  // Not localized, like the footer's rate and `calls`: tok/s is a unit.
  function tokenRateLabel(session) {
    const rate = Math.round(sessionTokenRate(session));
    return rate > 0 ? `${formatNumber(rate)} tok/s` : '';
  }

  // Share of the session's input the provider served from cache - the same
  // split the Tool detail prints as "Input (Cache Hit)". A session with no
  // cache traffic either way says nothing about caching (several clients never
  // report it), so it gets no reading rather than a 0% that reads as a miss.
  function sessionCacheHitPercent(session) {
    const cacheRead = Math.max(0, finiteNumber(session?.cacheReadTokens));
    const cacheWrite = Math.max(0, finiteNumber(session?.cacheWriteTokens));
    if (cacheRead <= 0 && cacheWrite <= 0 && session?.cacheReported !== true) return null;
    const input = Math.max(0, finiteNumber(session?.inputTokens)) + cacheRead + cacheWrite;
    return input > 0 ? cacheRead / input * 100 : null;
  }

  // A bare percentage: the line has no room for a label in a narrow window, and
  // an icon would either look like a clock beside the time or borrow the
  // footer's ⚡, which already means speed.
  function cacheHitLabel(session) {
    const percent = sessionCacheHitPercent(session);
    if (percent === null) return '';
    return percent > 0 && percent < 1 ? '<1%' : `${Math.round(Math.min(100, percent))}%`;
  }

  function timestampMs(value) {
    const parsed = Date.parse(String(value || ''));
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function nowMs(value) {
    if (value instanceof Date) return value.getTime();
    const number = Number(value);
    return Number.isFinite(number) ? number : Date.now();
  }

  // How recently a session's transcript must have been written to for it to
  // count as running. Sized to outlast one model turn: the collector's watcher
  // reacts to a transcript write within seconds, so nothing here waits on a
  // poll, and a mid-turn pause does not blink the row out.
  const RUNNING_WINDOW_MS = 10 * 60 * 1000;
  const LIVE_ACTIVITY_TTL_MS = 30_000;

  function isSessionReasoningEffortClient(client) {
    return client === 'codex' || client === 'claude';
  }

  function normalizeReasoningEffort(value) {
    if (typeof value !== 'string') return null;
    const effort = value.trim();
    return /^[a-z][a-z0-9_-]{0,31}$/i.test(effort) && effort.toLowerCase() !== 'unknown' ? effort : null;
  }

  function normalizeLiveActivity(value) {
    if (!value || !['running', 'waiting', 'idle', 'unknown'].includes(value.state)) return null;
    const observedAt = timestampMs(value.observedAt);
    return observedAt ? { state: value.state, observedAt: new Date(observedAt).toISOString() } : null;
  }

  // A future peer clock is not newer evidence. Apply the same ordering at the
  // aggregate, local overlay and renderer joins so it cannot poison a cache.
  function canReplaceLiveActivity(previous, next, now = Date.now()) {
    const incoming = timestampMs(next?.observedAt);
    const prior = timestampMs(previous?.observedAt);
    const clock = nowMs(now);
    return incoming > 0 && incoming <= clock && (prior > clock || incoming >= prior);
  }

  // Local activity overlays leave the accounting session map untouched. Resolve
  // one row at the presentation/normalization boundary; wire rows stay ordinary.
  // `now` is optional; canReplaceLiveActivity() reads the clock only when needed.
  function sessionWithActivity(period, key, session = period?.sessions?.[key], now) {
    if (!session || isArchivedSession(session)) return session;
    const observation = normalizeLiveActivity(period?.sessionActivity?.[key]);
    if (!observation || !providers.isSessionActivityClient(session.client)
      || !canReplaceLiveActivity(session.liveActivity, observation, now)) return session;
    return { ...session, liveActivity: observation };
  }

  function liveActivityExpiryAt(session, now = Date.now()) {
    if (!providers.isSessionActivityClient(session?.client) || isArchivedSession(session)) return 0;
    const reading = normalizeLiveActivity(session.liveActivity);
    if (!reading || reading.state === 'unknown') return 0;
    const observedAt = timestampMs(reading.observedAt);
    const clock = nowMs(now);
    if (observedAt > clock || observedAt + LIVE_ACTIVITY_TTL_MS <= clock) return 0;
    return observedAt + LIVE_ACTIVITY_TTL_MS;
  }

  // An archived session is never running whatever its timestamp says: the
  // source it was read from is gone, so nothing can still be appending to it.
  function isArchivedSession(session) {
    return session?.archived === true || session?.deleted === true || session?.sourceDeleted === true;
  }

  // Bot conversations keep their identity across models, period snapshots and
  // display aliases. The optional flag is an Electron presentation projection.
  function isGrokBotSession(session, key) {
    if (session?.client !== 'cursor') return false;
    if (typeof session.grokBotSession === 'boolean') return session.grokBotSession;
    const id = String(session.sessionId || '').trim() || String(key || '').replace(/^cursor:/, '');
    return /^sand-subagent-.+/.test(id) || Object.entries(session.models || {})
      .some(([model, tokens]) => /^grok-bot-.+/.test(model) && finiteNumber(tokens) > 0);
  }

  // Accounting records stay distinct; glanceable activity counts conversations.
  // This graph is shared with the desktop's groupSubagentRows and Hub pushes.
  function sessionConversationIdentity(row) {
    if (row.t3ThreadId) return `t3:${row.t3ThreadId}`;
    return row.client === 'codex' && row.nativeSessionId ? `codex:${row.nativeSessionId}` : row.key;
  }

  function sessionGroupingPlan(rows) {
    const list = Array.isArray(rows) ? rows : [];
    const eligible = row => row?.kind === 'session' && row.backgroundReview !== true && row.grokBot !== true;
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
    if (!needsGrouping) return {
      children: new Map(), grouped: new Set(), conflicts: new Set(), parentLinks: new Map()
    };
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
    const canonical = row => conflicts.has(identity(row)) ? row : aliases.get(identity(row));
    const rootOf = (row) => {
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
    const children = new Map();
    const grouped = new Set();
    for (const row of byKey.values()) {
      const root = rootOf(row);
      if (root.key === row.key) continue;
      if (!children.has(root.key)) children.set(root.key, []);
      children.get(root.key).push(row);
      grouped.add(row.key);
    }
    return { children, grouped, conflicts, parentLinks };
  }

  function isRunningSession(session, now = Date.now()) {
    // Delegates rather than repeating the window check: a session that reported
    // its turn finished is not running, and two predicates answering that
    // differently is exactly the drift this module exists to prevent.
    return sessionActivityState(session, now) === 'running';
  }

  // Transcript activity is running, ended or idle. A validated live provider
  // observation can override it with explicit running, waiting or idle while
  // its short lease is current. Unknown and expired observations fall back.
  // A live session's transcript says whether the agent
  // is still working on a turn, and reading that is strictly better than a
  // timeout for the clients that report it: the run ends when it ends, not up
  // to ten minutes later. `turnEnded` is that report, set by the provider
  // readers when the last thing the transcript did was finish a turn.
  //
  //   running - transcript moved recently AND no turn-end after it
  //   ended   - the transcript said the turn finished
  //   idle    - quiet for longer than the window; nothing claims it is live
  //
  // `ended` matters because it is the difference between "the agent is
  // generating" and "the window is still open" — which is the distinction the
  // single dot could not make, and why a finished run used to keep its green
  // for the rest of the window.
  function sessionActivityState(session, now = Date.now()) {
    if (isArchivedSession(session)) return 'idle';
    if (liveActivityExpiryAt(session, now)) return session.liveActivity.state;
    // An ACP display row uses its live lease even when it carries archived counters.
    if (session?.client === 'antigravity' && session.native === true) return 'idle';
    const last = timestampMs(session?.lastUsedAt);
    if (!last) return 'idle';
    const recent = nowMs(now) - last <= RUNNING_WINDOW_MS;
    if (session?.turnEnded === true) return recent ? 'ended' : 'idle';
    // Cloud usage records can arrive after a bot run has finished. Recency
    // alone cannot prove it is running; only an explicit open turn can.
    if (isGrokBotSession(session) && session.turnEnded !== false) return 'idle';
    if (recent && session?.client === 'codex' && session.waitingForInput === true) return 'waiting';
    return recent ? 'running' : 'idle';
  }

  // Both halves come from the client's own transcript and only for a session
  // recent enough to still be open, so their absence is the normal case (every
  // client whose transcript we do not read, and every session that has gone
  // quiet) rather than an error worth showing.
  function sessionContextWindow(session) {
    const contextTokens = finiteNumber(session?.contextTokens);
    const contextWindow = finiteNumber(session?.contextWindow);
    if (contextTokens <= 0 || contextWindow <= 0) return null;
    // A transcript reporting more than its window fits means the two disagree;
    // report no headroom rather than a negative one.
    const percentLeft = Math.max(0, Math.round(((contextWindow - contextTokens) / contextWindow) * 100));
    // Derived rather than rounded a second time, so the two readings of the
    // same gauge can never disagree by a point at a .5 boundary.
    return { contextTokens, contextWindow, percentLeft, percentUsed: 100 - percentLeft };
  }

  // Colour is reserved for headroom that is actually running out. A gauge that
  // is coloured while healthy spends most of a window's life saying nothing -
  // and on a running row it would be the same green as the live dot beside it,
  // so one colour would carry two unrelated meanings. Neutral until it matters
  // leaves green meaning exactly one thing in a list: this session is alive.
  //
  // 'low' is where a client stops merely being tight: Codex auto-compacts at
  // model_auto_compact_token_limit, which its own tooling defaults to a tenth
  // of the window. 'caution' is the heads-up before that.
  const CONTEXT_TONES = [
    { tone: 'low', maxPercentLeft: 10 },
    { tone: 'caution', maxPercentLeft: 30 }
  ];

  function contextTone(percentLeft) {
    for (const { tone, maxPercentLeft } of CONTEXT_TONES) {
      if (percentLeft <= maxPercentLeft) return tone;
    }
    return '';
  }

  function sessionContextRow(session) {
    const context = sessionContextWindow(session);
    if (!context) return undefined;
    return { ...context, tone: contextTone(context.percentLeft) };
  }

  // Whether a row should show its headroom reading, decided in one place because
  // two surfaces render the same session and disagreeing about this is visible:
  // the dock card was showing a gauge for a session the Sessions list had already
  // stopped showing one for.
  //
  // The reading is current while the session is still within the recency window,
  // so it survives the moment a turn ends - a gauge that vanishes the instant
  // work stops is worse than one that stays until the session goes quiet. Once
  // idle, nothing about the reading is still actionable and the row drops it.
  function sessionContextForRow(session, now = Date.now()) {
    if (sessionActivityState(session, now) === 'idle') return undefined;
    return sessionContextRow(session);
  }

  function sessionPromptCacheForRow(session, now = Date.now()) {
    // Ignore legacy Codex estimates received from older devices or archives.
    if (isArchivedSession(session) || session?.client !== 'claude') return null;
    const observedAt = timestampMs(session?.promptCache?.observedAt);
    const ttlSeconds = session?.promptCache?.ttlSeconds;
    if (!observedAt || ![300, 1800, 3600].includes(ttlSeconds)) return null;
    const clock = nowMs(now);
    if (observedAt > clock) return null;
    const expiresAt = observedAt + ttlSeconds * 1000;
    if (expiresAt <= clock) return null;
    return { expiresAt, ttlSeconds, minutes: Math.ceil((expiresAt - clock) / 60_000) };
  }

  function nextPromptCacheChangeAt(sessions, now = Date.now()) {
    const clock = nowMs(now);
    let next = 0;
    for (const session of sessions || []) {
      const reading = sessionPromptCacheForRow(session, clock);
      if (!reading) continue;
      const boundary = reading.expiresAt - (reading.minutes - 1) * 60_000;
      if (!next || boundary < next) next = boundary;
    }
    return next;
  }

  // Context survives a finished turn until inactivity, then the same slot can
  // show cache time. Include ended sessions: running expiry alone misses them.
  function nextSessionStatusChangeAt(sessions, now = Date.now()) {
    const clock = nowMs(now);
    let next = nextPromptCacheChangeAt(sessions, clock);
    for (const session of sessions || []) {
      if (isArchivedSession(session)) continue;
      const activityExpiry = liveActivityExpiryAt(session, clock);
      if (activityExpiry && (!next || activityExpiry < next)) next = activityExpiry;
      const last = timestampMs(session?.lastUsedAt);
      const expiry = last + RUNNING_WINDOW_MS + 1;
      if (last && expiry > clock && (!next || expiry < next)) next = expiry;
    }
    return next;
  }

  // State glyphs, as markup, so both renderers draw the same shapes
  // and only name their CSS classes differently. All strokes: a filled ring
  // scaled down to 10px leaves its edges about half a pixel apart, which reads as
  // roughness, and the repo's other action icons are stroke-based too. Nothing
  // here is copied from an icon set, so there is no third-party notice to add.
  //
  // Running and ended share one ring, so finishing a turn closes the ring the
  // spinner was turning instead of swapping in a second picture. The ring is
  // an open circle wrapped in a <span> that CSS rotates: Chromium runs a
  // transform animation on an HTML box on the compositor, but
  // the same animation on the <svg> element itself restyles the page on the
  // main thread every frame. pathLength makes the dash values percentages.
  const RING_PATH = '<circle cx="12" cy="12" r="9" pathLength="100"/>';
  const TICK_PATH = '<path d="m8.7 12.2 2.1 2.1 4.5-4.6" pathLength="1"/>';

  function sessionStateMarkup(classes = {}) {
    const turn = String(classes.spin || 'spin');
    const arcClass = String(classes.arc || 'arc');
    const check = String(classes.check || 'check');
    const idle = String(classes.idle || 'idle');
    const waiting = String(classes.waiting || 'waiting');
    const stroke = 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"'
      + ' stroke-linecap="round" stroke-linejoin="round"';
    const arc = `<span class="${arcClass}"><svg ${stroke}>${RING_PATH}</svg></span>`;
    return `<span class="${turn}">${arc}<svg class="${check}" ${stroke}>${TICK_PATH}</svg></span>`
      + `<span class="${idle}"></span>`
      + `<svg class="${waiting}" viewBox="0 0 24 24" fill="none" stroke="currentColor"`
      + ' stroke-width="3" stroke-linecap="round"><path d="M8 5v14M16 5v14" pathLength="1"/></svg>';
  }

  return {
    formatNumber, validDate, compactSessionTime, sessionModelLabel, messageLabel,
    sessionTokenRate, tokenRateLabel, sessionCacheHitPercent, cacheHitLabel,
    CONTEXT_TONES,
    RUNNING_WINDOW_MS,
    LIVE_ACTIVITY_TTL_MS,
    normalizeLiveActivity,
    normalizeReasoningEffort,
    isSessionReasoningEffortClient,
    canReplaceLiveActivity,
    sessionWithActivity,
    liveActivityExpiryAt,
    contextTone,
    isArchivedSession,
    isGrokBotSession,
    isRunningSession,
    sessionActivityState,
    sessionConversationIdentity,
    sessionGroupingPlan,
    sessionContextForRow,
    sessionPromptCacheForRow,
    nextPromptCacheChangeAt,
    nextSessionStatusChangeAt,
    sessionContextRow,
    sessionContextWindow,
    sessionStateMarkup
  };
});
