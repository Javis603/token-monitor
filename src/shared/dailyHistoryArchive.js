'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { sharedDataDir, writeJsonAtomic } = require('./config');
const {
  normalizeTokscaleClientName, normalizeTokscaleModelNameForClient,
  normalizeTokscaleModelComponentSummary, num, sumOutputTokens, sumTokens
} = require('./history');
const {
  CLIENT_IDENTITY_GENERATION, CLIENT_IDENTITY_SPLITS, isPreSplitEntry
} = require('./clientIdentitySplits');

const ARCHIVE_VERSION = 1;
const FX_UNKNOWN_KEY = JSON.stringify(['fx', 'fx-unknown']);
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function observationKey(value) {
  return JSON.stringify([
    normalizeTokscaleClientName(value?.client) || 'unknown',
    normalizeTokscaleModelNameForClient(value?.modelId || value?.model || value?.model_id || 'unknown', value?.client)
  ]);
}

function normalizeObservation(value) {
  if (!value || typeof value !== 'object') return null;
  const client = normalizeTokscaleClientName(value.client) || 'unknown';
  const modelId = normalizeTokscaleModelNameForClient(value.modelId || value.model || value.model_id || 'unknown', client);
  const tokens = Math.max(0, Math.round(num(value.tokens)));
  const cost = Math.max(0, num(value.cost));
  const messages = Math.max(0, Math.round(num(value.messages)));
  const reasoningTokens = Math.max(0, Math.round(num(value.reasoningTokens ?? value.reasoning_tokens)));
  const rawCacheReadTokens = Math.max(0, Math.round(num(value.cacheReadTokens ?? value.cache_read_tokens)));
  const rawCacheWriteTokens = Math.max(0, Math.round(num(value.cacheWriteTokens ?? value.cache_write_tokens)));
  const rawOutputTokens = Math.max(0, Math.round(num(value.outputTokens ?? value.output_tokens)));
  const rawComponentTokens = rawCacheReadTokens + rawCacheWriteTokens + rawOutputTokens;
  const componentsFit = rawComponentTokens <= tokens;
  const cacheReadTokens = componentsFit ? rawCacheReadTokens : 0;
  const cacheWriteTokens = componentsFit ? rawCacheWriteTokens : 0;
  const outputTokens = componentsFit ? rawOutputTokens : 0;
  const componentTokens = cacheReadTokens + cacheWriteTokens + outputTokens;
  const hasExplicitUnclassified = Object.prototype.hasOwnProperty.call(value, 'unclassifiedTokens')
    || Object.prototype.hasOwnProperty.call(value, 'unclassified_tokens');
  const unclassifiedTokens = Math.min(Math.max(0, tokens - componentTokens), Math.max(0, Math.round(
    hasExplicitUnclassified
      ? num(value.unclassifiedTokens ?? value.unclassified_tokens)
      : (value.tokenComponentsAvailable === true && componentsFit ? 0 : tokens)
  )));
  // A zero-token synthetic observation has an exact zero component breakdown
  // even when it predates the provenance field. Do not let bookkeeping-only
  // rows make an otherwise exact fixed-range breakdown unavailable.
  const tokenComponentsAvailable = componentsFit
    && componentTokens + unclassifiedTokens <= tokens
    && unclassifiedTokens === 0
    && (tokens === 0 || value.tokenComponentsAvailable === true);
  if (tokens === 0 && cost === 0 && messages === 0) return null;
  return {
    client,
    modelId,
    ...(String(value.providerId || value.provider_id || '').trim()
      ? { providerId: String(value.providerId || value.provider_id).trim() }
      : {}),
    tokens,
    cost,
    messages,
    ...(client === 'fx' && modelId === 'fx-unknown' && validFxParts(value.fxPending, tokens, true)
      ? { fxPending: value.fxPending } : {}),
    ...(client === 'fx' && modelId !== 'fx-unknown' && validFxParts(value.fxNamed, tokens, false)
      ? { fxNamed: value.fxNamed } : {}),
    ...(typeof value.pricingRevision === 'string' ? { pricingRevision: value.pricingRevision } : {}),
    ...(unclassifiedTokens > 0 ? { unclassifiedTokens } : {}),
    ...(tokenComponentsAvailable ? {
      tokenComponentsAvailable: true,
      ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
      ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
      ...(outputTokens > 0 ? { outputTokens } : {})
    } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {})
  };
}

function addObservation(previous, candidate) {
  if (!previous) return candidate;
  return normalizeObservation({
    ...candidate,
    providerId: candidate.providerId || previous.providerId,
    tokens: previous.tokens + candidate.tokens,
    cost: previous.cost + candidate.cost,
    messages: previous.messages + candidate.messages,
    reasoningTokens: num(previous.reasoningTokens) + num(candidate.reasoningTokens),
    tokenComponentsAvailable: previous.tokenComponentsAvailable === true
      && candidate.tokenComponentsAvailable === true,
    cacheReadTokens: num(previous.cacheReadTokens) + num(candidate.cacheReadTokens),
    cacheWriteTokens: num(previous.cacheWriteTokens) + num(candidate.cacheWriteTokens),
    outputTokens: num(previous.outputTokens) + num(candidate.outputTokens),
    unclassifiedTokens: num(previous.unclassifiedTokens) + num(candidate.unclassifiedTokens)
  });
}

function normalizeComponentValues(value, totalTokens, exact) {
  const cacheReadTokens = Math.max(0, Math.round(num(value?.cacheReadTokens)));
  const cacheWriteTokens = Math.max(0, Math.round(num(value?.cacheWriteTokens)));
  const outputTokens = Math.max(0, Math.round(num(value?.outputTokens)));
  if (cacheReadTokens + cacheWriteTokens + outputTokens > totalTokens) return null;
  const unclassifiedTokens = Math.min(
    totalTokens - cacheReadTokens - cacheWriteTokens - outputTokens,
    Math.max(0, Math.round(num(value?.unclassifiedTokens
      ?? (exact ? 0 : totalTokens - cacheReadTokens - cacheWriteTokens - outputTokens))))
  );
  return {
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    ...(outputTokens > 0 ? { outputTokens } : {}),
    ...(unclassifiedTokens > 0 ? { unclassifiedTokens } : {})
  };
}

function observationTokenMaps(observations) {
  const perClient = {};
  const perModel = {};
  let totalTokens = 0;
  for (const observation of Object.values(observations || {})) {
    const tokens = Math.max(0, Math.round(num(observation?.tokens)));
    totalTokens += tokens;
    perClient[observation.client] = num(perClient[observation.client]) + tokens;
    perModel[observation.modelId] = num(perModel[observation.modelId]) + tokens;
  }
  return { totalTokens, perClient, perModel };
}

function normalizeComponentSummary(value, observations) {
  if (!value || typeof value !== 'object') return null;
  const exact = value.tokenComponentsAvailable === true;
  const tokenMaps = observationTokenMaps(observations);
  const totals = normalizeComponentValues(value, tokenMaps.totalTokens, exact);
  if (!totals) return null;

  const normalizeMap = (source, tokensByKey) => {
    const result = {};
    for (const [key, tokens] of Object.entries(tokensByKey)) {
      const normalized = normalizeComponentValues(source?.[key], tokens, exact);
      if (!normalized) return null;
      if (Object.keys(normalized).length > 0) result[key] = normalized;
    }
    return result;
  };
  const foldComponentMapByClient = (map) => {
    if (!map || typeof map !== 'object') return map;
    const folded = {};
    for (const [rawClient, comp] of Object.entries(map)) {
      const client = normalizeTokscaleClientName(rawClient) || rawClient;
      if (!folded[client]) {
        folded[client] = { ...comp };
      } else {
        folded[client] = {
          cacheReadTokens: num(folded[client].cacheReadTokens) + num(comp?.cacheReadTokens),
          cacheWriteTokens: num(folded[client].cacheWriteTokens) + num(comp?.cacheWriteTokens),
          outputTokens: num(folded[client].outputTokens) + num(comp?.outputTokens),
          unclassifiedTokens: num(folded[client].unclassifiedTokens) + num(comp?.unclassifiedTokens)
        };
      }
    }
    return folded;
  };
  const perClient = normalizeMap(foldComponentMapByClient(value.perClient), tokenMaps.perClient);
  const perModel = normalizeMap(value.perModel, tokenMaps.perModel);
  if (!perClient || !perModel) return null;
  return {
    tokenComponentsAvailable: exact
      && num(totals.unclassifiedTokens) === 0
      && Object.values(perClient).every((entry) => num(entry.unclassifiedTokens) === 0)
      && Object.values(perModel).every((entry) => num(entry.unclassifiedTokens) === 0),
    ...totals,
    perClient,
    perModel
  };
}

function normalizeDay(value, fallbackDate = '') {
  const date = String(value?.date || fallbackDate).slice(0, 10);
  if (!DAY_KEY_RE.test(date)) return null;
  const observations = {};
  const source = Array.isArray(value?.observations)
    ? value.observations
    : Object.values(value?.observations || {});
  for (const raw of source) {
    const observation = normalizeObservation(raw);
    if (!observation) continue;
    const key = observationKey(observation);
    observations[key] = addObservation(observations[key], observation);
  }
  if (Object.keys(observations).length === 0 && num(value?.activeTimeMs) <= 0) return null;
  const componentSummary = normalizeComponentSummary(
    normalizeTokscaleModelComponentSummary(value?.componentSummary, source), observations
  );
  return {
    date,
    activeTimeMs: Math.max(0, Math.round(num(value?.activeTimeMs))),
    // Provenance travels with the day. An archive written before the split has
    // no marker, which is what makes it recognizable as merged-era; a day this
    // version writes carries the current generation and is taken at face value.
    ...(value?.clientIdentityGeneration !== undefined
      ? { clientIdentityGeneration: num(value.clientIdentityGeneration) }
      : {}),
    observations,
    ...normalizeFxLedger(value),
    ...(componentSummary ? { componentSummary } : {})
  };
}

function normalizeDailyHistoryArchive(value, includeCalendars = true) {
  const normalized = { version: ARCHIVE_VERSION, days: {} };
  if (typeof value?.pricingRevision === 'string') normalized.pricingRevision = value.pricingRevision;
  if (includeCalendars && typeof value?.activeCalendar === 'string') normalized.activeCalendar = value.activeCalendar;
  if (includeCalendars && value?.selectedCalendars) normalized.selectedCalendars = { ...value.selectedCalendars };
  const source = value?.days && typeof value.days === 'object' ? value.days : {};
  for (const [date, rawDay] of Object.entries(source)) {
    const day = normalizeDay(rawDay, date);
    if (day) normalized.days[day.date] = day;
  }
  const liveSource = value?.liveDays && typeof value.liveDays === 'object' ? value.liveDays : {};
  const liveDays = {};
  for (const [date, rawDay] of Object.entries(liveSource)) {
    const day = normalizeDay(rawDay, date);
    if (day) liveDays[day.date] = day;
  }
  if (Object.keys(liveDays).length > 0) normalized.liveDays = liveDays;
  if (includeCalendars && value?.calendars) {
    normalized.calendars = Object.fromEntries(Object.entries(value.calendars).map(([zone, scope]) => [zone, {
      ...normalizeDailyHistoryArchive(scope, false),
      since: scope.since
    }]));
  }
  return normalized;
}

// Keep unknown legacy data unchanged. New observations only compete with
// captures from the same named calendar; a timezone switch is not usage growth.
function captureCalendar(existing, options, capture) {
  const archive = normalizeDailyHistoryArchive(existing);
  const savedScope = archive.calendars?.[options.timeZone];
  // Upgrade continuity is a one-time handoff, not a timezone conversion. The
  // legacy archive has no calendar provenance, so keep its cutover-day maximum
  // in the first calendar only. Sources may already be deleted. Past dates stay
  // in the untouched legacy section; later calendars start independently.
  const firstCalendar = Object.keys(archive.calendars || {}).length === 0;
  const date = options.todayKey;
  const scope = {
    days: firstCalendar && archive.days[date] ? { [date]: archive.days[date] } : {},
    liveDays: firstCalendar && archive.liveDays?.[date] ? { [date]: archive.liveDays[date] } : {},
    ...(firstCalendar && archive.pricingRevision ? { pricingRevision: archive.pricingRevision } : {}),
    ...savedScope,
    since: archive.activeCalendar === options.timeZone ? savedScope.since : date
  };
  archive.activeCalendar = options.timeZone;
  const next = capture(mergeLiveDaysIntoArchive(scope, options.liveDays), scope.since, archive);
  archive.calendars = {
    ...archive.calendars,
    [options.timeZone]: { ...next, since: scope.since }
  };
  const selectedCalendars = { ...archive.selectedCalendars };
  for (const date of new Set([...Object.keys(next.days), ...Object.keys(next.liveDays || {})])) {
    if (date >= scope.since || !Object.hasOwn(selectedCalendars, date)) selectedCalendars[date] = options.timeZone;
  }
  archive.selectedCalendars = selectedCalendars;
  return archive;
}

function graphsArray(graphs) {
  return (Array.isArray(graphs) ? graphs : [graphs]).filter((graph) => graph && typeof graph === 'object');
}

// A day that was first observed while two clients shared one row keeps that
// merged identity: the archived row already contains both products' usage, so
// replaying a post-split scan of the same day as two rows would count the split
// client twice. Folding is decided by the day's own provenance rather than by
// its current contents, because "holds the merged id and not the split id" is a
// legal post-split state: a day whose first scan sees only Pi looks exactly like
// a merged-era day, and folding it would permanently absorb Oh My Pi into Pi for
// every later scan of that day. A day with no generation marker predates the
// split and is the only kind that may be folded; a day this version wrote carries
// the current generation and is taken at face value.
function foldClientForDate(client, date, options = {}) {
  if (!client) return client;
  const day = options.archive?.days?.[date];
  if (!day || !isPreSplitEntry(day)) return client;
  for (const { merged, split } of CLIENT_IDENTITY_SPLITS) {
    if (client !== split) continue;
    return merged;
  }
  return client;
}

function observationsFromGraphs(graphs, options = {}) {
  const days = new Map();
  for (const graph of graphsArray(graphs)) {
    for (const row of (Array.isArray(graph.contributions) ? graph.contributions : [])) {
      const date = String(row?.date || '').slice(0, 10);
      if (!DAY_KEY_RE.test(date)) continue;
      const day = days.get(date) || { date, activeTimeMs: 0, observations: {} };
      day.activeTimeMs += Math.max(0, Math.round(num(row.activeTimeMs ?? row.active_time_ms)));
      for (const raw of (Array.isArray(row?.clients) ? row.clients : [])) {
        const client = foldClientForDate(normalizeTokscaleClientName(raw?.client), date, options) || 'unknown';
        const candidate = normalizeObservation({
          ...raw,
          client,
          tokens: sumTokens(raw?.tokens, client),
          reasoningTokens: raw?.tokens?.reasoning,
          tokenComponentsAvailable: raw?.tokenComponentsAvailable !== false,
          cacheReadTokens: raw?.tokens?.cacheRead ?? raw?.tokens?.cache_read,
          cacheWriteTokens: raw?.tokens?.cacheWrite ?? raw?.tokens?.cache_write,
          outputTokens: sumOutputTokens(raw?.tokens, client)
        });
        if (!candidate) continue;
        if (client === 'fx' && raw.sessionId) {
          day.fxSessions ||= new Map();
          recordFxUsage(day.fxSessions, raw.sessionId, candidate);
        }
        const key = observationKey(candidate);
        day.observations[key] = addObservation(day.observations[key], candidate);
      }
      days.set(date, day);
    }
  }
  return days;
}

function shouldReplaceObservation(previous, incoming) {
  if (!previous) return true;
  if (incoming.tokens !== previous.tokens) return incoming.tokens > previous.tokens;
  if (incoming.messages !== previous.messages) return incoming.messages > previous.messages;
  // Equal usage can legitimately receive corrected pricing or richer metadata.
  // Replace the whole observation so token and cost values always share a source.
  return true;
}

function clientObservations(observations, client) {
  return Object.entries(observations).filter(([, observation]) => observation.client === client);
}

function observationTotals(entries) {
  return entries.reduce((sum, [, observation]) => ({
    tokens: sum.tokens + observation.tokens,
    messages: sum.messages + observation.messages
  }), { tokens: 0, messages: 0 });
}

// A Qoder migration can move measured usage between model keys. Keep one
// snapshot of the client for the day instead of adding two model distributions.
function reconcileQoderObservations(observations, scanned) {
  const incoming = clientObservations(scanned, 'qoder');
  if (incoming.length === 0) return false;
  const previous = clientObservations(observations, 'qoder');
  if (!shouldReplaceObservation(observationTotals(previous), observationTotals(incoming))) return false;
  for (const [key] of previous) delete observations[key];
  for (const [key, observation] of incoming) observations[key] = observation;
  return true;
}

function reconcileQoderLiveDay(liveDay, scanned) {
  const previous = clientObservations(liveDay.observations, 'qoder');
  const incoming = clientObservations(scanned, 'qoder');
  const { tokens } = observationTotals(previous);
  if (tokens === 0 || tokens !== observationTotals(incoming).tokens
    || (previous.length === incoming.length && incoming.every(([key, row]) => liveDay.observations[key]?.tokens === row.tokens))) {
    return liveDay;
  }
  return replaceLiveClient(liveDay, 'qoder', previous, incoming);
}

// Read the partial shares written before the archive kept whole sessions.
function validFxParts(rows, tokens, pending) {
  if (!Array.isArray(rows) || !rows.length) return false;
  let total = 0;
  const ids = new Set();
  for (const row of rows) {
    if (typeof row?.sessionId !== 'string' || !row.sessionId || ids.has(row.sessionId)
      || !Number.isSafeInteger(row.tokens) || row.tokens <= 0
      || (pending && (!Number.isSafeInteger(row.named) || row.named < 0))) return false;
    ids.add(row.sessionId);
    total += row.tokens;
  }
  return pending ? total === tokens : total <= tokens;
}

// A session is an atomic day snapshot. Keep the same normalized model rows
// used by the graph, indexed locally by session only, never by a model total.
function recordFxUsage(sessions, id, row) {
  const models = sessions.get(id) || [];
  const index = models.findIndex(model => model.modelId === row.modelId);
  if (index === -1) models.push(row);
  else models[index] = addObservation(models[index], row);
  sessions.set(id, models);
}

function normalizeFxLedger(day) {
  if (!day.fxSessions) return {};
  const sessions = [];
  for (const [id, models] of Object.entries(day.fxSessions)) {
    if (!id || !Array.isArray(models) || !models.length) continue;
    const rows = models.map(normalizeObservation);
    if (rows.every(row => row?.client === 'fx')) sessions.push([id, rows]);
  }
  if (!sessions.length) return {};
  const result = { fxSessions: Object.fromEntries(sessions) };
  const legacy = day.fxLegacy;
  if (Array.isArray(legacy?.rows) && Array.isArray(legacy.known)) {
    const rows = legacy.rows.map(normalizeObservation).filter(row => row?.client === 'fx');
    if (rows.length) result.fxLegacy = { rows, known: legacy.known.filter(id => typeof id === 'string') };
  }
  return result;
}

// The graph owns a complete model's price and components. A live
// summary may omit message and reasoning counts present in the sessions.
function fxCompleteModel(row, aggregate) {
  if (!aggregate?.tokenComponentsAvailable || aggregate.tokens !== row.tokens) return row;
  return normalizeObservation({
    ...aggregate, messages: aggregate.messages || row.messages,
    reasoningTokens: aggregate.reasoningTokens ?? row.reasoningTokens
  });
}

// The period and graph are separate reads. Only attach daily identities
// when all model totals match, including the provisional bucket.
function fxSessionsForDay(entries, period, sessions = new Map()) {
  if (!sessions.size && period?.sessions) {
    for (const session of Object.values(period.sessions)) {
      if (session?.client !== 'fx' || !session.sessionId) continue;
      const models = Object.entries(session.models || {});
      const named = models.filter(([id]) => id !== 'fx-unknown');
      for (const [modelId, tokens] of models) {
        const components = session.modelTokenComponents?.[modelId];
        const row = normalizeObservation({
          client: 'fx', modelId, tokens, cost: session.modelCosts?.[modelId],
          messages: named.length === 1 && modelId !== 'fx-unknown' ? session.messageCount : 0,
          reasoningTokens: models.length === 1 ? session.reasoningTokens : 0,
          tokenComponentsAvailable: components?.totalTokens === tokens,
          ...components
        });
        if (row) recordFxUsage(sessions, session.sessionId, row);
      }
    }
  }
  if (!sessions.size) return null;
  const totals = new Map(entries.map(([, row]) => [row.modelId, row]));
  const balances = new Map(entries.map(([, row]) => [row.modelId, row.tokens]));
  for (const models of sessions.values()) {
    for (const row of models) {
      balances.set(row.modelId, num(balances.get(row.modelId)) - row.tokens);
    }
  }
  if ([...balances.values()].some(balance => balance !== 0)) return null;
  for (const models of sessions.values()) {
    for (const [i, row] of models.entries()) {
      models[i] = fxCompleteModel(row, totals.get(row.modelId));
    }
  }
  return sessions;
}

function fxWithComponents(day, row) {
  const summary = day?.componentSummary;
  if (!summary || row.tokenComponentsAvailable) return row;
  if (Object.values(day.observations).some(other => other.client !== 'fx' && other.modelId === row.modelId)) return row;
  return normalizeObservation({
    ...row, unclassifiedTokens: 0, tokenComponentsAvailable: summary.tokenComponentsAvailable,
    ...summary.perModel[row.modelId]
  });
}

// Pre-4.29 native snapshots counted requests on fx-unknown. Their inclusive
// counters can shrink and move across dates. A zai fallback is independent.
function legacyFxRows(day, incoming, archived = day) {
  const rows = new Map(clientObservations(day.observations, 'fx'));
  const old = rows.get(FX_UNKNOWN_KEY);
  const graph = archived.observations[FX_UNKNOWN_KEY];
  const source = graph && graph.tokens === old?.tokens ? graph : old;
  if (!day.fxSessions && source && !source.fxPending && source.messages > 0 && (!source.providerId || source.providerId === 'unknown')
    && incoming.some(([key, row]) => key !== FX_UNKNOWN_KEY && row.tokens && !archived.observations[key])) {
    rows.delete(FX_UNKNOWN_KEY);
  }
  return rows;
}

// Earlier versions sometimes stored just a named token count, either
// beside the provisional row or in a token-only share of the named row.
function legacyNamedShares(model, pending, fresh) {
  const shares = new Map((model.fxNamed || []).map(part => [part.sessionId, part]));
  for (const { sessionId, named } of pending) {
    if (!named || named > model.tokens || shares.has(sessionId)) continue;
    const calls = fresh.get(sessionId)?.filter(row => row.modelId !== 'fx-unknown') || [];
    if (calls.length === 1 && calls[0].modelId === model.modelId) {
      shares.set(sessionId, { sessionId, tokens: named, unclassifiedTokens: named });
    }
  }
  for (const [id, part] of shares) {
    if (part.unclassifiedTokens !== part.tokens) continue;
    const call = fresh.get(id)?.find(row => row.modelId === model.modelId);
    if (!call?.tokens) continue;
    // When the unit prices disagree, retain the larger cost without
    // summing the overlap. The old call was already counted once.
    const sameRate = model.cost / model.tokens === call.cost / call.tokens;
    shares.set(id, {
      ...part,
      cost: part.cost ?? (sameRate ? model.cost * part.tokens / model.tokens : Math.min(model.cost, call.cost)),
      messages: part.messages ?? Math.min(1, model.messages, call.messages)
    });
  }
  return shares.values();
}

// Convert the partial-share format once. Known IDs are removed from the
// historical minimum so the same calls cannot be added twice.
function migrateFxDay(day, incoming, fresh) {
  const prior = legacyFxRows(day, incoming);
  const pending = prior.get(FX_UNKNOWN_KEY)?.fxPending || [];
  const sessions = new Map();
  const rows = [];
  for (const [key, old] of prior) {
    const model = fxWithComponents(day, old);
    const shares = key === FX_UNKNOWN_KEY ? pending : legacyNamedShares(model, pending, fresh);
    const { fxPending: _pending, fxNamed: _named, ...rest } = model;
    for (const share of shares) {
      if (share.tokens > rest.tokens) continue;
      recordFxUsage(sessions, share.sessionId, normalizeObservation({
        ...share, client: 'fx', modelId: model.modelId, providerId: model.providerId,
        tokenComponentsAvailable: !share.unclassifiedTokens
      }));
      for (const field of ['tokens', 'cost', 'messages', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens',
        'reasoningTokens', 'unclassifiedTokens']) {
        rest[field] = Math.max(0, num(rest[field]) - num(share[field]));
      }
    }
    if (rest.tokens > 0) rows.push(normalizeObservation(rest));
  }
  return { sessions, legacy: rows.length ? { rows, known: [...sessions.keys()] } : null };
}

function sumFxModel(models, row) {
  const key = observationKey(row);
  models.set(key, addObservation(models.get(key), row));
}

function projectFxDay(target, source) {
  const projected = replaceLiveClient(target, 'fx', clientObservations(target.observations, 'fx'),
    clientObservations(source.observations, 'fx'));
  projected.fxSessions = source.fxSessions;
  if (source.fxLegacy) projected.fxLegacy = source.fxLegacy;
  else delete projected.fxLegacy;
  return projected;
}

function reconcileFxDay(day, incoming, fresh, { target = day, archived = day, liveSessions } = {}) {
  const previous = clientObservations(target.observations, 'fx');
  if (!fresh) {
    // Graph-only scans can raise a displayed total but never establish
    // which sessions survived. Leave the last verified ledger intact.
    const next = legacyFxRows(day, incoming, archived);
    for (const [key, row] of incoming) {
      if (shouldReplaceObservation(next.get(key), row)) next.set(key, row);
    }
    if (target !== day) {
      for (const [key, row] of next) {
        if (row === day.observations[key]) next.set(key, fxWithComponents(day, row));
      }
    }
    const result = replaceLiveClient(target, 'fx', previous, [...next]);
    return day.fxSessions ? { ...result, fxSessions: day.fxSessions, fxLegacy: day.fxLegacy } : result;
  }

  const { sessions, legacy } = day.fxSessions
    ? { sessions: new Map(Object.entries(day.fxSessions)), legacy: day.fxLegacy }
    : migrateFxDay(day, incoming, fresh);
  // Watch ticks can see sessions between graph scans. Only the verified
  // session's full replacement can retire its prior models.
  for (const [id, models] of Object.entries(liveSessions || {})) sessions.set(id, models);
  for (const [id, models] of fresh) sessions.set(id, models);

  const known = new Set(legacy?.known);
  const totals = new Map();
  const separate = new Map();
  for (const [id, models] of sessions) {
    for (const row of models) sumFxModel(known.has(id) ? separate : totals, row);
  }
  // A legacy aggregate with no session IDs can overlap returning logs.
  // Retire its floor as soon as the identified observations cover it.
  const floors = (legacy?.rows || []).filter(row => {
    const key = observationKey(row);
    if (num(totals.get(key)?.tokens) >= row.tokens) return false;
    totals.set(key, row);
    return true;
  });
  for (const row of separate.values()) sumFxModel(totals, row);
  // A model shared by several sessions can have graph-only metadata
  // (notably message counts). Use it when the scan covers the whole row.
  for (const [key, row] of incoming) {
    const total = totals.get(key);
    if (total) totals.set(key, fxCompleteModel(total, row));
  }
  const result = replaceLiveClient(target, 'fx', previous, [...totals]);
  result.fxSessions = Object.fromEntries(sessions);
  if (floors.length) result.fxLegacy = { known: legacy.known, rows: floors };
  else delete result.fxLegacy;
  return result;
}

function replaceLiveClient(liveDay, client, previous, incoming) {
  const observations = { ...liveDay.observations };
  for (const [key] of previous) delete observations[key];
  for (const [key, row] of incoming) observations[key] = row;

  const summary = liveDay.componentSummary;
  if (!summary) return { ...liveDay, observations };
  // A summary with ambiguous shared models cannot describe a corrected Fx
  // total. Keep the individual observations even when the split is unknown.
  const unresolved = client === 'fx' ? { ...liveDay, observations, componentSummary: undefined } : liveDay;

  // Move the client's contribution between the saved model buckets. A later scan
  // can have different component counts for other clients with the same usage.
  const fields = ['cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'unclassifiedTokens'];
  const adjust = (saved, removed, added) => Object.fromEntries(fields.map(field => [
    field, num(saved?.[field]) - num(removed?.[field]) + num(added?.[field])
  ]));
  const savedClient = summary.perClient[client];
  const otherModels = new Set(Object.values(liveDay.observations)
    .filter(row => row.client !== client && row.tokens > 0).map(row => row.modelId));
  const perModel = { ...summary.perModel };
  let remainder = savedClient || {};
  let replacement = {};
  let sharedModel;
  let unknownShared = 0;
  for (const [key, row] of previous) {
    if (row.tokens === 0) continue;
    // Retained live rows have their components only in the saved summary.
    const retained = observations[key] === row;
    const shared = otherModels.has(row.modelId);
    if (shared && !row.tokenComponentsAvailable) {
      unknownShared++;
      if (!retained) sharedModel = row;
      continue;
    }
    const components = shared ? row : perModel[row.modelId];
    remainder = adjust(remainder, components);
    if (retained) {
      replacement = adjust(replacement, undefined, components);
      continue;
    }
    if (shared) perModel[row.modelId] = adjust(perModel[row.modelId], components);
    else delete perModel[row.modelId];
  }
  // After accounting for known models, one shared model owns the remaining
  // client components. Two unresolved shared models cannot be split safely.
  if (sharedModel) {
    const values = Object.values(remainder);
    if (unknownShared > 1 || values.some(value => value < 0)
      || values.reduce((sum, value) => sum + value, 0) > sharedModel.tokens) {
      return unresolved;
    }
    perModel[sharedModel.modelId] = adjust(perModel[sharedModel.modelId], remainder);
  } else if (unknownShared) {
    // All unresolved shared models stayed in place. Only their sum is needed.
    replacement = adjust(replacement, undefined, remainder);
  }
  if (Object.values(perModel).some(model => Object.values(model).some(value => value < 0))) return unresolved;
  for (const [key, row] of incoming) {
    if (liveDay.observations[key] === row) continue;
    perModel[row.modelId] = adjust(perModel[row.modelId], undefined, row);
    replacement = adjust(replacement, undefined, row);
  }
  const totals = adjust(summary, savedClient, replacement);
  return {
    ...liveDay,
    observations,
    componentSummary: { ...summary, ...totals, perClient: { ...summary.perClient, [client]: replacement }, perModel }
  };
}

function captureDailyHistoryArchive(existingArchive, graphs, options = {}) {
  if (options.timeZone) {
    return captureCalendar(existingArchive, options, (scope, since, archive) => {
      // Preserve prior calendars' recorded dates, but still retain a newly
      // discovered historical day before its source transcript disappears.
      const retainedDates = new Set([archive, ...Object.values(archive.calendars || {})]
        .flatMap(retained => [...Object.keys(retained.days), ...Object.keys(retained.liveDays || {})]));
      const incoming = graphsArray(graphs).map(graph => ({
        ...graph,
        contributions: (graph.contributions || []).filter(row => row.date >= since
          || scope.days[row.date] || scope.liveDays?.[row.date] || !retainedDates.has(row.date))
      }));
      return captureDailyHistoryArchive(scope, incoming, { ...options, timeZone: undefined });
    });
  }
  const archive = normalizeDailyHistoryArchive(existingArchive);
  const reprice = options.reprice === true;
  if (typeof options.pricingRevision === 'string') {
    // Stamp each retained observation before adopting the new revision. A
    // source absent from this scan must still be repriced when it reappears.
    const previousRevision = archive.pricingRevision ?? 'legacy';
    for (const day of Object.values(archive.liveDays || {})) {
      for (const observation of Object.values(day.observations)) {
        observation.pricingRevision ??= previousRevision;
      }
    }
  }
  const todayKey = String(options.todayKey || '').slice(0, 10);
  const hasTodayKey = DAY_KEY_RE.test(todayKey);
  const incomingDays = observationsFromGraphs(graphs, { archive });
  // A failed/empty graph did not confirm any current prices. Keep the old
  // revision so a later successful scan still reconciles retained live costs.
  if (incomingDays.size > 0 && typeof options.pricingRevision === 'string') archive.pricingRevision = options.pricingRevision;

  for (const [date, incoming] of incomingDays) {
    if (hasTodayKey && date > todayKey) continue;
    const existing = archive.days[date] || null;
    const fx = clientObservations(incoming.observations, 'fx');
    const previous = existing || { date, activeTimeMs: 0, observations: {} };
    // A day already stored without a marker predates the split, so it keeps that
    // status: its observations genuinely span both products and must keep folding.
    // Anything else is written at the current generation, which is what stops a
    // post-split day from being absorbed into the merged id when Pi happens to be
    // scanned first.
    const legacy = existing !== null && isPreSplitEntry(existing);
    let next = {
      ...previous,
      date,
      activeTimeMs: Math.max(previous.activeTimeMs, incoming.activeTimeMs),
      ...(legacy ? {} : { clientIdentityGeneration: CLIENT_IDENTITY_GENERATION }),
      observations: { ...previous.observations }
    };
    for (const [key, observation] of Object.entries(incoming.observations)) {
      if (observation.client === 'fx' || (options.reconcileQoderHistory && observation.client === 'qoder')) continue;
      if (shouldReplaceObservation(previous.observations[key], observation)) next.observations[key] = observation;
    }
    let liveDay = archive.liveDays?.[date];
    const sessions = fx.length ? fxSessionsForDay(fx, options.dailyScanPeriods?.[date], incoming.fxSessions) : null;
    const hasLiveFx = liveDay && fx.length && clientObservations(liveDay.observations, 'fx').length;
    if (fx.length) {
      const useLive = sessions && hasLiveFx && !clientObservations(previous.observations, 'fx').length;
      next = reconcileFxDay(useLive ? liveDay : next, fx, sessions, { target: next, liveSessions: liveDay?.fxSessions });
    }
    const reconciledQoder = options.reconcileQoderHistory && reconcileQoderObservations(next.observations, incoming.observations);
    const normalized = normalizeDay(next, date);
    if (normalized) archive.days[date] = normalized;
    // When the collector rescans with current pricing, matching source usage
    // owns its price (including explicit zero). Keep archive-only usage and
    // richer live metadata, but do not let an older live cost undo repricing.
    if (hasLiveFx) {
      liveDay = archive.liveDays[date] = sessions
        ? projectFxDay(liveDay, next)
        : reconcileFxDay(liveDay, fx, null, { archived: previous });
    }
    if (liveDay && reconciledQoder) {
      liveDay = archive.liveDays[date] = reconcileQoderLiveDay(liveDay, incoming.observations);
    }
    if (liveDay && (reprice || typeof options.pricingRevision === 'string')) {
      archive.liveDays[date] = withReconciledGraphCosts(liveDay, incoming, liveDay, reprice, options.pricingRevision);
    }
  }

  // Presentation and sync windows are intentionally applied later by
  // normalizeHistory(). The local archive keeps every observed past day so a
  // future year selector can read it without depending on source transcripts.
  if (hasTodayKey) {
    for (const date of Object.keys(archive.days)) {
      if (date > todayKey) delete archive.days[date];
    }
  }
  return archive;
}

function periodLiveDay(period, date) {
  if (!period || typeof period !== 'object' || !DAY_KEY_RE.test(date)) return null;
  const observations = new Map();
  const addObservation = (client, modelId, tokens, cost) => {
    const observation = {
      client,
      modelId,
      tokens: Math.max(0, Math.round(num(tokens))),
      cost: Math.max(0, num(cost)),
      messages: 0
    };
    // Keep source labels until normalizeDay can fold their component buckets too.
    const key = JSON.stringify([client, modelId]);
    const previous = observations.get(key);
    if (!previous) {
      observations.set(key, observation);
      return;
    }
    previous.tokens += observation.tokens;
    previous.cost += observation.cost;
  };
  const clientModels = period.clientModels && typeof period.clientModels === 'object'
    ? period.clientModels
    : {};
  const clientModelCosts = period.clientModelCosts && typeof period.clientModelCosts === 'object'
    ? period.clientModelCosts
    : {};
  const clients = period.clients && typeof period.clients === 'object' ? period.clients : {};
  const clientCosts = period.clientCosts && typeof period.clientCosts === 'object' ? period.clientCosts : {};
  const clientIds = new Set([...Object.keys(clientModels), ...Object.keys(clients), ...Object.keys(clientCosts)]);

  for (const client of clientIds) {
    const models = clientModels[client] && typeof clientModels[client] === 'object'
      ? clientModels[client]
      : {};
    const modelIds = Object.keys(models);
    let modeledTokens = 0;
    let modeledCost = 0;
    for (const modelId of modelIds) {
      const modelTokens = Math.max(0, Math.round(num(models[modelId])));
      const modelCost = Math.max(0, num(clientModelCosts[client]?.[modelId]));
      addObservation(client, modelId, modelTokens, modelCost);
      modeledTokens += modelTokens;
      modeledCost += modelCost;
    }
    const clientTokens = Math.max(0, Math.round(num(clients[client])));
    const clientCost = Math.max(0, num(clientCosts[client]));
    const remainderTokens = Math.max(0, clientTokens - modeledTokens);
    const remainderCost = Math.max(0, clientCost - modeledCost);
    if (modelIds.length === 0 || remainderTokens > 0 || remainderCost > 0) {
      addObservation(client, 'unknown', remainderTokens, remainderCost);
    }
  }

  const totalTokens = Math.max(0, Math.round(num(period.totalTokens)));
  const totalCost = Math.max(0, num(period.costUsd));
  const observed = [...observations.values()];
  const observedTokens = observed.reduce((sum, observation) => sum + observation.tokens, 0);
  const observedCost = observed.reduce((sum, observation) => sum + observation.cost, 0);
  if (totalTokens > observedTokens || totalCost > observedCost) {
    addObservation(
      'unknown',
      'unknown',
      Math.max(0, totalTokens - observedTokens),
      Math.max(0, totalCost - observedCost)
    );
  }

  const hasKnownComponents = num(period.cacheReadTokens)
    + num(period.cacheWriteTokens)
    + num(period.outputTokens) > 0;
  const componentSummary = totalTokens > 0
    && (period.capabilities?.tokenComponents === true || hasKnownComponents)
    ? {
        tokenComponentsAvailable: period.capabilities?.tokenComponents === true,
        cacheReadTokens: num(period.cacheReadTokens),
        cacheWriteTokens: num(period.cacheWriteTokens),
        outputTokens: num(period.outputTokens),
        unclassifiedTokens: num(period.unclassifiedTokens),
        perClient: Object.fromEntries([...clientIds].map((client) => [client, {
          cacheReadTokens: num(period.clientCacheReads?.[client]),
          cacheWriteTokens: num(period.clientCacheWrites?.[client]),
          outputTokens: num(period.clientOutputs?.[client]),
          unclassifiedTokens: num(period.clientUnclassifiedTokens?.[client])
        }])),
        perModel: Object.fromEntries(Object.keys(period.models || {}).map((model) => [model, {
          cacheReadTokens: num(period.modelCacheReads?.[model]),
          cacheWriteTokens: num(period.modelCacheWrites?.[model]),
          outputTokens: num(period.modelOutputs?.[model]),
          unclassifiedTokens: num(period.modelUnclassifiedTokens?.[model])
        }]))
      }
    : null;
  const day = normalizeDay({
    date,
    activeTimeMs: 0,
    observations: [...observations.values()],
    ...(componentSummary ? { componentSummary } : {})
  }, date);
  return day && Object.keys(day.observations).length > 0 ? day : null;
}

function dayTokens(day) {
  return Object.values(day?.observations || {}).reduce((sum, observation) => sum + num(observation.tokens), 0);
}

function dayCost(day) {
  return Object.values(day?.observations || {}).reduce((sum, observation) => sum + num(observation.cost), 0);
}

function dayComponentQuality(day) {
  if (day?.componentSummary?.tokenComponentsAvailable === true) return 2;
  if (day?.componentSummary) return 1;
  const usage = Object.values(day?.observations || {}).filter((observation) => num(observation.tokens) > 0);
  if (usage.length === 0 || usage.every((observation) => observation.tokenComponentsAvailable === true)) return 2;
  return usage.some((observation) => (
    num(observation.cacheReadTokens) > 0
    || num(observation.cacheWriteTokens) > 0
    || num(observation.outputTokens) > 0
  )) ? 1 : 0;
}

function liveDayIsGreater(incoming, previous) {
  const incomingTokens = dayTokens(incoming);
  const previousTokens = dayTokens(previous);
  if (incomingTokens !== previousTokens) return incomingTokens > previousTokens;
  const qualityDifference = dayComponentQuality(incoming) - dayComponentQuality(previous);
  if (qualityDifference !== 0) return qualityDifference > 0;
  // Equal usage can receive a corrected price in either direction. The later
  // live observation is authoritative once its provenance quality is equal.
  return dayCost(incoming) !== dayCost(previous);
}

// A changed pricing revision makes matching graph usage authoritative, even
// when its new cost is zero. Otherwise preserve live prices, with Cursor's
// existing positive-graph-price preference and live fallback for missing cost.
function withReconciledGraphCosts(day, graphDay, liveDay, reprice = false, pricingRevision) {
  let changed = false;
  const observations = Object.fromEntries(Object.entries(day.observations).map(([key, observation]) => {
    const graphObservation = graphDay.observations[key];
    const liveObservation = liveDay.observations[key];
    const revisionChanged = typeof pricingRevision === 'string'
      && liveObservation?.pricingRevision !== pricingRevision;
    const useGraphPrice = reprice || revisionChanged;
    const isCursor = normalizeTokscaleClientName(observation.client) === 'cursor';
    if ((!useGraphPrice && typeof pricingRevision !== 'string' && !isCursor)
      || !graphObservation
      || !liveObservation
      || num(graphObservation.tokens) !== num(liveObservation.tokens)) {
      return [key, observation];
    }
    const cost = useGraphPrice || (isCursor && num(graphObservation.cost) > 0)
      ? graphObservation.cost : liveObservation.cost;
    if (num(cost) === num(observation.cost)
      && (typeof pricingRevision !== 'string' || observation.pricingRevision === pricingRevision)) return [key, observation];
    changed = true;
    return [key, {
      ...observation, cost,
      ...(typeof pricingRevision === 'string' ? { pricingRevision } : {})
    }];
  }));
  return changed ? { ...day, observations } : day;
}

function mergeLiveDayMetadata(liveDay, previousDay) {
  if (!previousDay) return liveDay;
  const observations = Object.fromEntries(Object.entries(liveDay.observations).map(([key, observation]) => {
    const previous = previousDay.observations[key];
    if (!previous) return [key, observation];
    if (liveDay.componentSummary) {
      return [key, {
        ...observation,
        messages: Math.max(observation.messages, previous.messages),
        ...(Math.max(num(observation.reasoningTokens), num(previous.reasoningTokens)) > 0
          ? { reasoningTokens: Math.max(num(observation.reasoningTokens), num(previous.reasoningTokens)) }
          : {})
      }];
    }
    const incomingTokens = num(observation.tokens);
    const previousTokens = num(previous.tokens);
    const canRetainPreviousComponents = incomingTokens >= previousTokens;
    const previousUnclassified = Math.min(previousTokens, num(previous.unclassifiedTokens));
    const unclassifiedTokens = canRetainPreviousComponents
      ? previousUnclassified + (incomingTokens - previousTokens)
      : incomingTokens;
    return [key, {
      ...observation,
      messages: Math.max(observation.messages, previous.messages),
      ...(canRetainPreviousComponents && previousTokens - previousUnclassified > 0 ? {
        cacheReadTokens: num(previous.cacheReadTokens),
        cacheWriteTokens: num(previous.cacheWriteTokens),
        outputTokens: num(previous.outputTokens)
      } : {}),
      unclassifiedTokens,
      tokenComponentsAvailable: unclassifiedTokens === 0,
      ...(Math.max(num(observation.reasoningTokens), num(previous.reasoningTokens)) > 0
        ? { reasoningTokens: Math.max(num(observation.reasoningTokens), num(previous.reasoningTokens)) }
        : {})
    }];
  }));
  return {
    ...liveDay,
    activeTimeMs: Math.max(liveDay.activeTimeMs, previousDay.activeTimeMs),
    observations
  };
}

// A watch tick can replace the live maximum before the next graph scan.
// Merge only Fx into the fresh day, leaving other clients' snapshots alone.
function retainLiveFx(incoming, previous, period) {
  const fresh = clientObservations(incoming.observations, 'fx')
    .map(([key, row]) => [key, fxWithComponents(incoming, row)]);
  const sessions = fxSessionsForDay(fresh, period);
  if (!previous && !sessions) return incoming;
  return reconcileFxDay(previous || { observations: {} }, fresh, sessions, { target: incoming });
}

// The live-day half of captureLiveDailyHistory, without the archive read or
// normalization. A watch tick that may not write only needs the in-memory live
// maximum; keeping this pure lets that path avoid a synchronous read, parse and
// two normalizations every few seconds.
function captureLiveDay(previous, period, options = {}) {
  const date = String(options.todayKey || '').slice(0, 10);
  let incoming = periodLiveDay(period, date);
  if (!incoming) return previous || null;
  if (typeof options.pricingRevision === 'string') {
    for (const observation of Object.values(incoming.observations)) {
      observation.pricingRevision = options.pricingRevision;
    }
  }
  if (previous?.fxSessions || incoming.observations[FX_UNKNOWN_KEY] || previous?.observations[FX_UNKNOWN_KEY] || period.clientModels?.fx) {
    incoming = retainLiveFx(incoming, previous, period);
  }
  if (!previous) return incoming;
  const equalUsage = dayTokens(incoming) === dayTokens(previous);
  // Revision provenance comes from the retained rows, not a missing model key.
  // Equal totals can also be reattributed by a parser correction independently
  // of pricing. Keep the incoming identities and merge only matching metadata.
  const revisionChanged = equalUsage && typeof options.pricingRevision === 'string'
    && Object.values(previous.observations).some(observation => (
      observation.pricingRevision !== options.pricingRevision
    ));
  const attributionChanged = equalUsage && (
    Object.keys(incoming.observations).length !== Object.keys(previous.observations).length
    || Object.entries(incoming.observations).some(([key, observation]) => (
      observation.tokens !== previous.observations[key]?.tokens
    ))
  );
  if (!liveDayIsGreater(incoming, previous) && !revisionChanged && !attributionChanged) {
    if (incoming.fxSessions && !isDeepStrictEqual(incoming.fxSessions, previous.fxSessions)) {
      return projectFxDay(previous, incoming);
    }
    return previous;
  }
  let selected = incoming;
  if (equalUsage && dayComponentQuality(incoming) < dayComponentQuality(previous)) {
    selected = mergeLiveDayMetadata(incoming, previous);
    // A whole-day component summary is reusable only for identical attribution.
    if (!attributionChanged && previous.componentSummary) {
      selected.componentSummary = previous.componentSummary;
    }
  }
  return selected;
}

function captureLiveDays(liveDays, period, options = {}) {
  const date = String(options.todayKey || '').slice(0, 10);
  const next = { ...(liveDays || {}) };
  if (DAY_KEY_RE.test(date)) {
    for (const liveDate of Object.keys(next)) {
      if (liveDate > date) delete next[liveDate];
    }
  }
  const selected = captureLiveDay(next[date], period, options);
  if (selected) next[date] = selected;
  return next;
}

function captureLiveDailyHistory(existingArchive, period, options = {}) {
  if (options.timeZone) {
    return captureCalendar(existingArchive, options, scope => captureLiveDailyHistory(scope, period, { ...options, timeZone: undefined }));
  }
  const archive = normalizeDailyHistoryArchive(existingArchive);
  const date = String(options.todayKey || '').slice(0, 10);
  if (DAY_KEY_RE.test(date) && archive.liveDays) {
    for (const liveDate of Object.keys(archive.liveDays)) {
      if (liveDate > date) delete archive.liveDays[liveDate];
    }
  }
  const previous = archive.liveDays?.[date];
  const selected = captureLiveDay(previous, period, options);
  if (selected && selected !== previous) {
    archive.liveDays = { ...(archive.liveDays || {}), [date]: selected };
  }
  return archive;
}

function graphTimeMetrics(graphs, activeTimeMs) {
  const source = graphsArray(graphs)
    .map((graph) => graph.timeMetrics ?? graph.time_metrics)
    .find((value) => value && typeof value === 'object');
  if (!source) return null;
  return {
    ...source,
    totalActiveTimeMs: Math.max(
      num(source.totalActiveTimeMs ?? source.total_active_time_ms),
      activeTimeMs
    )
  };
}

function graphFromDailyHistoryArchive(graphs, archive, options = {}) {
  if (options.timeZone) {
    const normalized = normalizeDailyHistoryArchive(archive);
    const scope = normalized.calendars?.[options.timeZone];
    const since = scope?.since || options.todayKey;
    const plainOptions = { ...options, timeZone: undefined };
    const visible = graphFromDailyHistoryArchive(graphs, scope, plainOptions);
    const days = new Map(visible.contributions.map(row => [row.date, row]));
    // Past observations remain as recorded. Their selection belongs to the
    // date's capture, not to a calendar's most recent activation.
    for (const row of graphFromDailyHistoryArchive([], normalized, plainOptions).contributions) {
      if (row.date < since) days.set(row.date, row);
    }
    for (const [zone, retained] of Object.entries(normalized.calendars || {})) {
      for (const row of graphFromDailyHistoryArchive([], retained, plainOptions).contributions) {
        if (row.date < since && normalized.selectedCalendars?.[row.date] === zone) days.set(row.date, row);
      }
    }
    const contributions = [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
    const activeTimeMs = contributions.reduce((sum, day) => sum + num(day.activeTimeMs), 0);
    const timeMetrics = graphTimeMetrics(graphs, activeTimeMs);
    return { ...visible, contributions, ...(timeMetrics ? { timeMetrics } : {}) };
  }
  const normalizedArchive = normalizeDailyHistoryArchive(archive);
  const currentDays = observationsFromGraphs(graphs, { archive: normalizedArchive });
  const todayKey = String(options.todayKey || '').slice(0, 10);
  const hasTodayKey = DAY_KEY_RE.test(todayKey);

  for (const [date, day] of Object.entries(normalizedArchive.days)) {
    if (hasTodayKey && date > todayKey) continue;
    currentDays.set(date, day);
  }
  for (const [date, liveDay] of Object.entries(normalizedArchive.liveDays || {})) {
    if (hasTodayKey && date > todayKey) continue;
    const previous = currentDays.get(date);
    if (!previous) {
      currentDays.set(date, liveDay);
    } else {
      const selected = liveDayIsGreater(liveDay, previous) ? mergeLiveDayMetadata(liveDay, previous) : previous;
      currentDays.set(date, withReconciledGraphCosts(selected, previous, liveDay, options.reprice === true));
    }
  }

  const contributions = [...currentDays.values()]
    .sort((left, right) => left.date.localeCompare(right.date))
    .map((day) => ({
      date: day.date,
      activeTimeMs: day.activeTimeMs,
      ...(day.componentSummary ? { tokenComponentSummary: day.componentSummary } : {}),
      clients: Object.values(day.observations)
        .sort((left, right) => observationKey(left).localeCompare(observationKey(right)))
        .map((observation) => ({
          client: observation.client,
          modelId: observation.modelId,
          ...(observation.providerId ? { providerId: observation.providerId } : {}),
          tokens: {
            input: Math.max(0, observation.tokens
              - num(observation.outputTokens)
              - num(observation.cacheReadTokens)
              - num(observation.cacheWriteTokens)),
            output: num(observation.outputTokens),
            cacheRead: num(observation.cacheReadTokens),
            cacheWrite: num(observation.cacheWriteTokens),
            // Archive observations store one already-aggregated output family.
            // Re-emitting reasoning separately would count it twice.
            reasoning: 0
          },
          tokenComponentsAvailable: observation.tokenComponentsAvailable === true,
          ...(num(observation.unclassifiedTokens) > 0
            ? { unclassifiedTokens: num(observation.unclassifiedTokens) }
            : {}),
          cost: observation.cost,
          messages: observation.messages
        }))
    }));
  const activeTimeMs = contributions.reduce((sum, day) => sum + num(day.activeTimeMs), 0);
  const timeMetrics = graphTimeMetrics(graphs, activeTimeMs);
  return { contributions, ...(timeMetrics ? { timeMetrics } : {}) };
}

function dailyHistoryArchivePath(options = {}) {
  return options.path || path.join(sharedDataDir(options), options.timeZone
    ? 'daily-history-calendars.json' : 'daily-history-archive.json');
}

function validateDailyHistoryArchiveDocument(value, filePath) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Could not parse JSON in ${filePath}: archive root must be an object`);
  }
  for (const key of ['days', 'liveDays', 'calendars', 'selectedCalendars']) {
    if (Object.prototype.hasOwnProperty.call(value, key)
      && (!value[key] || typeof value[key] !== 'object' || Array.isArray(value[key]))) {
      throw new Error(`Could not parse JSON in ${filePath}: ${key} must be an object`);
    }
  }
  if (value.activeCalendar !== undefined && (typeof value.activeCalendar !== 'string'
    || !Object.hasOwn(value.calendars || {}, value.activeCalendar))) {
    throw new Error(`Could not parse JSON in ${filePath}: active calendar is missing`);
  }
  for (const [date, zone] of Object.entries(value.selectedCalendars || {})) {
    if (!DAY_KEY_RE.test(date) || typeof zone !== 'string' || !Object.hasOwn(value.calendars || {}, zone)) {
      throw new Error(`Could not parse JSON in ${filePath}: invalid calendar selection ${date}`);
    }
  }
  for (const [zone, scope] of Object.entries(value.calendars || {})) {
    if (!scope || !DAY_KEY_RE.test(scope.since) || scope.calendars) {
      throw new Error(`Could not parse JSON in ${filePath}: invalid calendar scope ${zone}`);
    }
    validateDailyHistoryArchiveDocument(scope, filePath);
    try { new Intl.DateTimeFormat('en', { timeZone: zone }); } catch (cause) {
      throw new Error(`Could not parse JSON in ${filePath}: invalid calendar timezone ${zone}`, { cause });
    }
  }
  return value;
}

function readDailyHistoryArchive(options = {}) {
  const filePath = dailyHistoryArchivePath(options);
  if (typeof options.readJson === 'function') {
    return normalizeDailyHistoryArchive(
      validateDailyHistoryArchiveDocument(options.readJson(filePath, {}), filePath)
    );
  }
  let content;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      // The legacy file stays untouched, including when an older agent owns it.
      // Import its observations verbatim on the first calendar-aware capture.
      return options.timeZone && !options.path
        ? readDailyHistoryArchive({ ...options, timeZone: undefined })
        : normalizeDailyHistoryArchive({});
    }
    throw error;
  }
  if (!content.trim()) {
    throw new Error(`Could not parse JSON in ${filePath}: archive is empty`);
  }
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    const parseError = new Error(`Could not parse JSON in ${filePath}: ${error.message}`);
    parseError.cause = error;
    throw parseError;
  }
  return normalizeDailyHistoryArchive(validateDailyHistoryArchiveDocument(parsed, filePath));
}

function writeDailyHistoryArchive(archive, options = {}) {
  const write = options.writeJsonAtomic || writeJsonAtomic;
  write(dailyHistoryArchivePath(options), normalizeDailyHistoryArchive(archive));
}

function clearDailyHistoryArchive(options = {}) {
  const unlink = options.unlinkSync || fs.unlinkSync;
  const paths = options.path
    ? [options.path]
    : [dailyHistoryArchivePath({ ...options, timeZone: undefined }), dailyHistoryArchivePath({ ...options, timeZone: 'UTC' })];
  let removed = false;
  for (const file of paths) {
    try {
      unlink(file);
      removed = true;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  return removed;
}

function mergeLiveDaysIntoArchive(existingArchive, liveDays) {
  const archive = normalizeDailyHistoryArchive(existingArchive);
  const incoming = normalizeDailyHistoryArchive({ liveDays }).liveDays || {};
  for (const [date, liveDay] of Object.entries(incoming)) {
    const previous = archive.liveDays?.[date];
    if (!previous || liveDayIsGreater(liveDay, previous)) {
      archive.liveDays = { ...(archive.liveDays || {}), [date]: liveDay };
    }
  }
  return archive;
}

function archiveWriteEnabled(options = {}) {
  return typeof options.writeEnabled === 'function'
    ? options.writeEnabled() !== false
    : options.writeEnabled !== false;
}

function retainDailyHistory(graphs, options = {}) {
  const previous = readDailyHistoryArchive(options);
  const capture = (archive) => captureDailyHistoryArchive(
    options.timeZone ? archive : mergeLiveDaysIntoArchive(archive, options.liveDays),
    graphs,
    options
  );
  let next = capture(previous);
  // Resolve lazy write permission immediately before committing the capture.
  if (archiveWriteEnabled(options) && !isDeepStrictEqual(previous, next)) {
    // The graph scan can take long enough for the other collector to update the
    // shared archive. Rebase on the latest file immediately before writing so
    // this scan cannot put that newer observation back on disk.
    const latest = readDailyHistoryArchive(options);
    next = capture(latest);
    if (archiveWriteEnabled(options) && !isDeepStrictEqual(latest, next)) {
      writeDailyHistoryArchive(next, options);
    }
  }
  const graph = graphFromDailyHistoryArchive(graphs, next, options);
  if (options.onReconciledLiveDays) {
    const scope = options.timeZone ? next.calendars?.[options.timeZone] : next;
    options.onReconciledLiveDays(scope?.liveDays || {});
  }
  return graph;
}

function retainLiveDailyHistory(period, options = {}) {
  // Watch ticks may update the in-memory live maximum but must not write. Once
  // the collector holds that maximum, they need not read either: the archive
  // already holds every older live day and the next writing tick rebases on it.
  // The first tick still reads so an empty in-memory map is populated exactly
  // as the writing path would.
  const knownLiveDays = options.liveDays || {};
  if (!archiveWriteEnabled(options) && Object.keys(knownLiveDays).length > 0) {
    const liveDays = captureLiveDays(knownLiveDays, period, options);
    // Write-disabled callers must read only liveDays from this result; it is
    // not a complete archive. The next writing tick rebases on the stored one.
    return options.timeZone
      ? { calendars: { [options.timeZone]: { liveDays } } }
      : { liveDays };
  }
  const previous = readDailyHistoryArchive(options);
  const capture = (archive) => captureLiveDailyHistory(
    options.timeZone ? archive : mergeLiveDaysIntoArchive(archive, options.liveDays),
    period,
    options
  );
  let next = capture(previous);
  if (archiveWriteEnabled(options) && !isDeepStrictEqual(previous, next)) {
    const latest = readDailyHistoryArchive(options);
    next = capture(latest);
    if (archiveWriteEnabled(options) && !isDeepStrictEqual(latest, next)) {
      writeDailyHistoryArchive(next, options);
    }
  }
  return next;
}

module.exports = {
  captureDailyHistoryArchive,
  clearDailyHistoryArchive,
  dailyHistoryArchivePath,
  graphFromDailyHistoryArchive,
  captureLiveDailyHistory,
  normalizeDailyHistoryArchive,
  observationKey,
  readDailyHistoryArchive,
  retainDailyHistory,
  retainLiveDailyHistory,
  shouldReplaceObservation,
  writeDailyHistoryArchive
};
