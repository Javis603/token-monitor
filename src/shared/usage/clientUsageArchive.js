'use strict';

const { normalizeUsageTimeZone, zonedUsageDay } = require('../usageCalendar');

const { PERIODS, isPeriodExpired, normalizeClientName, normalizePeriod } = require('../usage');
const { normalizeTokscaleModelNameForClient } = require('../history');
const {
  CLIENT_IDENTITY_GENERATION, CLIENT_IDENTITY_SPLITS, isPreSplitEntry
} = require('../clientIdentitySplits');
const {
  archivedSessionInput,
  cloneJson,
  cloneSummaryWithSharedSessions,
  hasSummaryPeriod,
  localDay,
  localMonth,
  numberValue,
  periodFor,
  toDate
} = require('../archiveHelpers');

function normalizeClientId(value) {
  return normalizeClientName(value);
}

function clientSet(value) {
  if (value instanceof Set) return new Set(Array.from(value).map(normalizeClientId).filter(Boolean));
  if (Array.isArray(value)) return new Set(value.map(normalizeClientId).filter(Boolean));
  return new Set(String(value || '').split(',').map(normalizeClientId).filter(Boolean));
}

function archivedPeriod(input, client, ledgerKeys = new Set()) {
  const normalized = normalizePeriod({ sessions: input?.sessions });
  const period = {
    totalTokens: Math.max(0, Math.round(numberValue(input?.totalTokens))),
    costUsd: numberValue(input?.costUsd),
    models: normalizedModelMap(input?.models, client),
    modelCosts: normalizedModelMap(input?.modelCosts, client, false),
    sessions: normalized.sessions
  };
  // The Dots ledger already retains these requests. A frozen client snapshot
  // would bypass visibility and native-rollout precedence on later replay.
  // Also scrub older snapshots, using their explicit session provenance only.
  for (const [key, session] of Object.entries(period.sessions)) {
    if (session.usageSource !== 'codex-dots-local' && !ledgerKeys.has(key)) continue;
    period.totalTokens = Math.max(0, period.totalTokens - numberValue(session.totalTokens));
    period.costUsd = Math.max(0, period.costUsd - numberValue(session.costUsd));
    for (const [field, sessionField] of [['models', 'models'], ['modelCosts', 'modelCosts']]) {
      for (const [model, value] of Object.entries(session[sessionField] || {})) {
        const name = normalizeTokscaleModelNameForClient(model, client);
        period[field][name] = Math.max(0, numberValue(period[field][name]) - numberValue(value));
        if (!period[field][name]) delete period[field][name];
      }
    }
    delete period.sessions[key];
  }
  return period;
}

function hasUsage(period) {
  if (numberValue(period?.totalTokens) > 0 || numberValue(period?.costUsd) > 0) return true;
  return Object.values(period?.sessions || {}).some((session) => numberValue(session?.totalTokens) > 0 || numberValue(session?.costUsd) > 0);
}

function normalizedModelMap(input, client, roundTokens = true) {
  const result = {};
  if (!input || typeof input !== 'object') return result;
  for (const [model, value] of Object.entries(input)) {
    const key = normalizeTokscaleModelNameForClient(model, client);
    if (!key) continue;
    const next = roundTokens ? Math.max(0, Math.round(numberValue(value))) : numberValue(value);
    if (next > 0) result[key] = (result[key] || 0) + next;
  }
  return result;
}

function clientUsageFromPeriod(period, client, ledgerKeys) {
  const sessions = {};
  for (const [key, session] of Object.entries(period?.sessions || {})) {
    if (session?.client === client) sessions[key] = session;
  }
  return archivedPeriod({
    totalTokens: period?.clients?.[client],
    costUsd: period?.clientCosts?.[client],
    models: period?.clientModels?.[client],
    modelCosts: period?.clientModelCosts?.[client],
    sessions
  }, client, ledgerKeys);
}

// The session id half of a `client:sessionId` key, preferring the session's own
// field. The id is written by the client that produced the session, so the bare
// id is what lets a merged `pi` row and a split `omp` row name the same session.
function sessionIdFromKey(key, session) {
  const raw = String(key || '');
  const separator = raw.indexOf(':');
  return String(session?.sessionId || (separator >= 0 ? raw.slice(separator + 1) : raw)).trim();
}

function normalizeArchivedClientUsage(value) {
  const source = value?.clients && typeof value.clients === 'object' ? value.clients : value;
  const normalized = { version: 1, clients: {} };
  if (!source || typeof source !== 'object') return normalized;

  for (const [key, rawEntry] of Object.entries(source)) {
    if (!rawEntry || typeof rawEntry !== 'object') continue;
    const client = normalizeClientId(rawEntry.client || key);
    if (!client) continue;
    const capturedAt = toDate(rawEntry.capturedAt);
    const timeZone = normalizeUsageTimeZone(rawEntry.timeZone);
    const entry = {
      client,
      capturedAt: capturedAt.toISOString(),
      day: String(rawEntry.day || localDay(capturedAt)),
      month: String(rawEntry.month || localMonth(capturedAt)),
      ...(timeZone ? { timeZone } : {}),
      // Provenance survives normalization. An entry with no generation predates
      // the split, which is the only thing that lets a merged snapshot be told
      // from a genuinely single-client one written afterwards.
      ...(rawEntry.clientIdentityGeneration !== undefined
        ? { clientIdentityGeneration: numberValue(rawEntry.clientIdentityGeneration) }
        : {}),
      periods: {}
    };
    let includesUsage = false;
    for (const periodName of PERIODS) {
      const period = archivedPeriod(rawEntry.periods?.[periodName] || rawEntry[periodName], client);
      entry.periods[periodName] = period;
      includesUsage = includesUsage || hasUsage(period);
    }
    for (const [zone, saved] of Object.entries(rawEntry.calendars || {})) {
      const calendar = normalizeUsageTimeZone(zone);
      if (!calendar || !saved?.periods) continue;
      const today = archivedPeriod(saved.periods.today, client);
      const month = archivedPeriod(saved.periods.month, client);
      if (!hasUsage(today) && !hasUsage(month)) continue;
      (entry.calendars ||= Object.create(null))[calendar] = {
        day: saved.day, month: saved.month, periods: { today, month }
      };
      includesUsage = true;
    }
    if (includesUsage) normalized.clients[client] = entry;
  }

  return normalized;
}

function captureArchivedClientUsage(existingArchive, deviceRecord, clients, capturedAt = new Date()) {
  const archive = normalizeArchivedClientUsage(existingArchive);
  if (!deviceRecord || typeof deviceRecord !== 'object') return archive;

  const captureDate = toDate(capturedAt);
  const systemTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const timeZone = deviceRecord.periodWindows?.timeZone || systemTimeZone;
  const captureDay = deviceRecord.periodWindows?.today?.key || localDay(captureDate);
  const ledgerKeys = new Set(deviceRecord.codexLocalSessionKeys || []);
  for (const client of clientSet(clients)) {
    const periods = {};
    let includesUsage = false;
    for (const periodName of PERIODS) {
      // A record from before midnight (a cold-start seed, a device that last
      // reported yesterday) still carries that day's Today. The entry is dated
      // at capture, so that window would be counted again as today's. Only a
      // record's own local windows can say so; the UTC fallback cannot.
      const ended = Boolean(deviceRecord.periodWindows?.[periodName]?.endsAt)
        && isPeriodExpired(deviceRecord, periodName, captureDate.getTime());
      const usage = ended
        ? clientUsageFromPeriod(null, client, ledgerKeys)
        : clientUsageFromPeriod(periodFor(deviceRecord, periodName), client, ledgerKeys);
      periods[periodName] = usage;
      includesUsage = includesUsage || hasUsage(usage);
    }
    if (!includesUsage) continue;
    const previous = archive.clients[client];
    const entry = {
      client,
      capturedAt: captureDate.toISOString(),
      day: captureDay,
      month: captureDay.slice(0, 7),
      ...(timeZone ? { timeZone } : {}),
      // Written by this version, so the client id means what it says.
      clientIdentityGeneration: CLIENT_IDENTITY_GENERATION,
      periods
    };
    // Recapturing a merged id must not discard the half of the snapshot the new
    // capture does not contain: an untracked split client's residue exists only
    // in this entry. Sessions the capture reports again are replaced; the rest
    // carry forward, and an entry still holding two products stays unmarked so
    // net-out keeps reconciling it against the split id on every apply.
    if (previous && mergedSnapshotFor(client, previous)) {
      const previousZone = previous.timeZone || systemTimeZone;
      const calendars = { ...previous.calendars };
      const rolling = previousZone === timeZone ? previous : calendars[timeZone];
      if (previousZone !== timeZone) {
        const { today, month } = previous.periods;
        calendars[previousZone] = { day: previous.day, month: previous.month, periods: { today, month } };
      }
      delete calendars[timeZone];
      for (const [zone, saved] of Object.entries(calendars)) {
        const currentDay = zonedUsageDay(captureDate, zone);
        if (saved.day !== currentDay) delete saved.periods.today;
        if (saved.month !== currentDay.slice(0, 7)) delete saved.periods.month;
        if (!hasUsage(saved.periods.today) && !hasUsage(saved.periods.month)) delete calendars[zone];
      }
      let carriesResidue = false;
      for (const periodName of PERIODS) {
        const prior = periodName === 'allTime' ? previous : rolling;
        const oldPeriod = prior?.periods?.[periodName];
        if (!hasUsage(oldPeriod) || !samePeriodWindow(periodName, prior, entry)) continue;
        const merged = mergeResidueIntoPeriod(oldPeriod, periods[periodName]);
        if (!merged) continue;
        periods[periodName] = merged;
        carriesResidue = true;
      }
      if (Object.keys(calendars).length) entry.calendars = calendars;
      if (carriesResidue || entry.calendars) delete entry.clientIdentityGeneration;
    }
    archive.clients[client] = entry;
  }

  return archive;
}

// A rolling-window period only carries residue inside the window it was captured
// for: yesterday's `today` residue is not today's. `allTime` never expires.
function samePeriodWindow(periodName, oldEntry, newEntry) {
  if (periodName === 'today') return oldEntry.day === newEntry.day;
  if (periodName === 'month') return oldEntry.month === newEntry.month;
  return true;
}

// The residue of a merged snapshot is what the new capture does not contain:
// the sessions the live scan no longer reports under this id, which are the
// split client's only copy. Sessions the capture reports again are replaced
// rather than summed, or the same usage would count twice.
function mergeResidueIntoPeriod(oldPeriod, newPeriod) {
  const oldSessions = Object.entries(oldPeriod?.sessions || {});
  // An aggregate-only snapshot cannot be decomposed at all: no session id says
  // which part the new capture replaces. The old period stands whole and the
  // aggregate fallback in netOutLiveUsage reconciles it at apply time.
  if (oldSessions.length === 0) return oldPeriod;
  const newSessionIds = new Set();
  for (const [key, session] of Object.entries(newPeriod?.sessions || {})) {
    const id = sessionIdFromKey(key, session);
    if (id) newSessionIds.add(id);
  }
  const sessions = { ...(newPeriod?.sessions || {}) };
  const matchedModels = {};
  const matchedModelCosts = {};
  let matchedTokens = 0;
  let matchedCost = 0;
  let residue = false;
  for (const [key, session] of oldSessions) {
    const id = sessionIdFromKey(key, session);
    if (id && newSessionIds.has(id)) {
      matchedTokens += Math.max(0, Math.round(numberValue(session?.totalTokens)));
      matchedCost += numberValue(session?.costUsd);
      for (const [model, tokens] of Object.entries(session?.models || {})) {
        matchedModels[model] = (matchedModels[model] || 0) + numberValue(tokens);
      }
      for (const [model, cost] of Object.entries(session?.modelCosts || {})) {
        matchedModelCosts[model] = (matchedModelCosts[model] || 0) + numberValue(cost);
      }
      continue;
    }
    sessions[key] = session;
    residue = true;
  }
  if (!residue) return null;
  // The matched sessions' share of the old totals is replaced by the new
  // capture; everything else — residue sessions plus any unattributed remainder
  // — carries. Model rows shrink by the same rule so the breakdown cannot count
  // what the totals no longer do.
  const models = { ...(newPeriod?.models || {}) };
  for (const [model, tokens] of Object.entries(oldPeriod?.models || {})) {
    const carried = Math.max(0, Math.round(numberValue(tokens) - numberValue(matchedModels[model])));
    if (carried > 0) models[model] = (models[model] || 0) + carried;
  }
  const modelCosts = { ...(newPeriod?.modelCosts || {}) };
  for (const [model, cost] of Object.entries(oldPeriod?.modelCosts || {})) {
    const carried = Math.max(0, numberValue(cost) - numberValue(matchedModelCosts[model]));
    if (carried > 0) modelCosts[model] = (modelCosts[model] || 0) + carried;
  }
  return {
    totalTokens: Math.max(0, Math.round(numberValue(newPeriod?.totalTokens)))
      + Math.max(0, Math.round(numberValue(oldPeriod?.totalTokens)) - matchedTokens),
    costUsd: numberValue(newPeriod?.costUsd)
      + Math.max(0, numberValue(oldPeriod?.costUsd) - matchedCost),
    models,
    modelCosts,
    sessions
  };
}

function addClientUsage(period, client, usage, shareSessions = false) {
  const tokens = Math.max(0, Math.round(numberValue(usage?.totalTokens)));
  const cost = numberValue(usage?.costUsd);
  const beforeComponents = {
    cacheRead: period.cacheReadTokens,
    cacheWrite: period.cacheWriteTokens,
    output: period.outputTokens,
    models: Object.fromEntries(Object.keys(usage?.models || {}).map((model) => [model, {
      cacheRead: numberValue(period.modelCacheReads?.[model]),
      cacheWrite: numberValue(period.modelCacheWrites?.[model]),
      output: numberValue(period.modelOutputs?.[model])
    }]))
  };
  period.totalTokens += tokens;
  period.costUsd += cost;
  if (tokens > 0) period.clients[client] = (period.clients[client] || 0) + tokens;
  if (cost > 0) period.clientCosts[client] = (period.clientCosts[client] || 0) + cost;
  for (const [model, modelTokens] of Object.entries(usage?.models || {})) {
    period.models[model] = (period.models[model] || 0) + Math.max(0, Math.round(numberValue(modelTokens)));
    if (!period.clientModels[client]) period.clientModels[client] = {};
    period.clientModels[client][model] = (period.clientModels[client][model] || 0) + Math.max(0, Math.round(numberValue(modelTokens)));
  }
  for (const [model, modelCost] of Object.entries(usage?.modelCosts || {})) {
    period.modelCosts[model] = (period.modelCosts[model] || 0) + numberValue(modelCost);
    if (!period.clientModelCosts[client]) period.clientModelCosts[client] = {};
    period.clientModelCosts[client][model] = (period.clientModelCosts[client][model] || 0) + numberValue(modelCost);
  }
  let inputTokens = 0;
  const modelInputs = Object.create(null);
  for (const [key, session] of Object.entries(usage?.sessions || {})) {
    period.sessions[key] = shareSessions ? session : cloneJson(session);
    addSessionBreakdown(period, client, session);
    const input = archivedSessionInput(session);
    inputTokens += input;
    // Session input is attributable to a model only with a single model bucket.
    const models = Object.entries(session.models || {}).filter(([, count]) => numberValue(count) > 0);
    if (models.length === 1) {
      const [model, count] = models[0];
      const remaining = Math.max(0, numberValue(count) - numberValue(session.cacheReadTokens)
        - numberValue(session.cacheWriteTokens) - numberValue(session.outputTokens));
      modelInputs[model] = (modelInputs[model] || 0) + Math.min(input, remaining);
    } else if (session.modelTokenComponents) {
      for (const [model, row] of Object.entries(session.modelTokenComponents)) {
        modelInputs[model] = (modelInputs[model] || 0) + row.inputTokens;
      }
    }
  }
  const known = Math.min(tokens,
    period.cacheReadTokens - beforeComponents.cacheRead
    + period.cacheWriteTokens - beforeComponents.cacheWrite
    + period.outputTokens - beforeComponents.output
    + inputTokens);
  const unclassified = Math.max(0, tokens - known);
  if (unclassified > 0) {
    period.unclassifiedTokens += unclassified;
    period.clientUnclassifiedTokens[client] = (period.clientUnclassifiedTokens[client] || 0) + unclassified;
    period.capabilities.tokenComponents = false;
  }
  for (const [model, modelTokens] of Object.entries(usage?.models || {})) {
    const before = beforeComponents.models[model] || {};
    const modelKnown = Math.min(Math.max(0, Math.round(numberValue(modelTokens))),
      numberValue(period.modelCacheReads?.[model]) - numberValue(before.cacheRead)
      + numberValue(period.modelCacheWrites?.[model]) - numberValue(before.cacheWrite)
      + numberValue(period.modelOutputs?.[model]) - numberValue(before.output)
      + numberValue(modelInputs[model]));
    const modelUnclassified = Math.max(0, Math.round(numberValue(modelTokens)) - modelKnown);
    if (modelUnclassified > 0) {
      period.modelUnclassifiedTokens[model] = (period.modelUnclassifiedTokens[model] || 0) + modelUnclassified;
      period.capabilities.tokenComponents = false;
    }
  }
}

// The archived period keeps only token/cost totals, but its sessions still carry
// the full cache hit/write/output split. Rebuild the client- and model-level
// breakdown dicts from them on apply, so an archived (untracked) client's rows
// expand with a real cache split instead of dumping everything into "cache miss".
function addSessionBreakdown(period, client, session) {
  const cacheRead = Math.max(0, Math.round(numberValue(session?.cacheReadTokens)));
  const cacheWrite = Math.max(0, Math.round(numberValue(session?.cacheWriteTokens)));
  const output = Math.max(0, Math.round(numberValue(session?.outputTokens)));
  if (cacheRead === 0 && cacheWrite === 0 && output === 0 && !session.modelTokenComponents) return;

  if (cacheRead > 0) period.clientCacheReads[client] = (period.clientCacheReads[client] || 0) + cacheRead;
  if (cacheWrite > 0) period.clientCacheWrites[client] = (period.clientCacheWrites[client] || 0) + cacheWrite;
  if (output > 0) period.clientOutputs[client] = (period.clientOutputs[client] || 0) + output;
  period.cacheReadTokens += cacheRead;
  period.cacheWriteTokens += cacheWrite;
  period.outputTokens += output;

  const modelTokens = Object.entries(session?.models || {})
    .map(([model, tokens]) => [model, numberValue(tokens)])
    .filter(([, tokens]) => tokens > 0);
  const totalModelTokens = modelTokens.reduce((sum, [, tokens]) => sum + tokens, 0);
  if (totalModelTokens === 0) return;
  for (const [model, tokens] of modelTokens) {
    const observed = modelTokens.length === 1 ? null : session.modelTokenComponents?.[model];
    if (!observed && modelTokens.length > 1) continue;
    const cr = observed ? observed.cacheReadTokens : Math.min(tokens, cacheRead);
    const cw = observed ? observed.cacheWriteTokens : Math.min(tokens - cr, cacheWrite);
    const ou = observed ? observed.outputTokens : Math.min(tokens - cr - cw, output);
    if (cr > 0) period.modelCacheReads[model] = (period.modelCacheReads[model] || 0) + cr;
    if (cw > 0) period.modelCacheWrites[model] = (period.modelCacheWrites[model] || 0) + cw;
    if (ou > 0) period.modelOutputs[model] = (period.modelOutputs[model] || 0) + ou;
  }
}

function retainedPeriod(periodName, entry, getCalendar) {
  const usage = entry.periods?.[periodName];
  if (periodName === 'allTime' || (!entry.calendars && !hasUsage(usage))) return usage;
  const { day, timeZone, systemTimeZone } = getCalendar();
  const calendar = (entry.timeZone || systemTimeZone) === timeZone ? entry : entry.calendars?.[timeZone];
  if (calendar && (periodName === 'today' ? calendar.day === day : calendar.month === day.slice(0, 7))) {
    return calendar.periods?.[periodName];
  }
  return null;
}

// An entry recorded under a merged id on or after the day the two ids began
// resolving to one row. Its numbers may include the split client, which is what
// makes it different from every other entry here: an ordinary archived client is
// wholly that client, while a merged snapshot cannot be decomposed from its own
// contents.
//
// Decided by the entry's own generation, not by its client id. Tokscale has
// scanned `.omp/agent/sessions` under `pi` since v2.0.19 and Token Monitor has
// shipped that scanner continuously since these archives existed, so every `pi`
// snapshot written before the split covers both products. That says nothing about
// a `pi` snapshot written after it: a user who untracks Pi today stores a
// genuinely Pi-only entry, and treating that as merged would subtract the live
// split client from usage which never contained it.
function mergedSnapshotFor(client, entry) {
  for (const splitDef of CLIENT_IDENTITY_SPLITS) {
    if (client !== splitDef.merged) continue;
    if (!isPreSplitEntry(entry)) continue;
    return splitDef;
  }
  return null;
}

function normalizePeriodAggregates(period) {
  const sessions = period?.sessions;
  const normalized = normalizePeriod({ ...period, sessions: {} });
  normalized.sessions = sessions && typeof sessions === 'object' ? sessions : {};
  return normalized;
}

function indexSessions(index, sessions) {
  if (!sessions || typeof sessions !== 'object') return index;
  for (const key in sessions) {
    if (!Object.hasOwn(sessions, key)) continue;
    const session = sessions[key];
    if (session?.client) index.rawClients.add(session.client);
    const separator = key.indexOf(':');
    const rawClient = session?.client || (separator >= 0 ? key.slice(0, separator) : '');
    let client = index.normalizedClients.get(rawClient);
    if (client === undefined) {
      client = normalizeClientId(rawClient);
      index.normalizedClients.set(rawClient, client);
    }
    const sessionId = sessionIdFromKey(key, session);
    if (!sessionId) continue;
    let ids = index.sessionIdsByClient.get(client);
    if (!ids) {
      ids = new Set();
      index.sessionIdsByClient.set(client, ids);
    }
    ids.add(sessionId);
  }
  return index;
}

// Only the pair's own sessions can overlap the snapshot; matching on bare
// session ids across unrelated clients would erase usage the snapshot never held.
function liveSessionIdsForPair(index, splitDef) {
  const mergedIds = index.sessionIdsByClient.get(splitDef.merged);
  if (splitDef.merged === splitDef.split) return mergedIds;
  const splitIds = index.sessionIdsByClient.get(splitDef.split);
  if (!mergedIds?.size) return splitIds;
  if (!splitIds?.size) return mergedIds;
  return new Set([...mergedIds, ...splitIds]);
}

// Drop the archived sessions the live scan is now reporting, and keep the rest.
//
// A merged-window snapshot cannot be divided into "this much was Pi, this much was
// Oh My Pi", so subtracting a live aggregate is not an option: live usage grows
// while the snapshot is frozen, and subtracting the current total would keep
// eating into the half only the archive still holds. A session id is different -
// it is written by the client that produced the session, so the same id appearing
// on either side of a pair names the same session. Matching by id removes exactly
// the overlap and leaves the residue with the merged id, which is the only owner
// that data actually has. A live session that has since grown past its archived
// size still removes only its own archived contribution, so the growth survives.
function netOutLiveUsage(usage, livePeriod, splitDef, liveSessionIds) {
  const archivedSessions = Object.entries(usage?.sessions || {});

  // Without session detail on either side there is no identity to match on, so
  // fall back to subtracting the live total. That is exact at the moment of the
  // split and decays toward the live figure as live usage grows, which
  // under-reports rather than inflates: the archive exists to stop usage from
  // disappearing, and a figure that is too low is a smaller error than one that
  // counts the same tokens twice. Real captures carry session detail for every
  // period, so this path is a guard rather than the normal route.
  if (archivedSessions.length === 0 || !liveSessionIds?.size) {
    let liveTokens = 0;
    let liveCost = 0;
    const models = { ...(usage?.models || {}) };
    const modelCosts = { ...(usage?.modelCosts || {}) };
    for (const liveClientId of [splitDef.merged, splitDef.split]) {
      liveTokens += Math.max(0, Math.round(numberValue(livePeriod?.clients?.[liveClientId])));
      liveCost += numberValue(livePeriod?.clientCosts?.[liveClientId]);
      // The model breakdown has to shrink with the totals or the summary would
      // add back usage the aggregate just removed. Without session detail the
      // live client's own model map is the closest answer to which models left.
      for (const [model, tokens] of Object.entries(livePeriod?.clientModels?.[liveClientId] || {})) {
        if (models[model] === undefined) continue;
        models[model] = Math.max(0, Math.round(numberValue(models[model]) - numberValue(tokens)));
        if (models[model] === 0) delete models[model];
      }
      for (const [model, cost] of Object.entries(livePeriod?.clientModelCosts?.[liveClientId] || {})) {
        if (modelCosts[model] === undefined) continue;
        modelCosts[model] = Math.max(0, numberValue(modelCosts[model]) - numberValue(cost));
        if (modelCosts[model] === 0) delete modelCosts[model];
      }
    }
    if (liveTokens === 0 && liveCost === 0) return usage;
    return {
      ...usage,
      totalTokens: Math.max(0, Math.round(numberValue(usage?.totalTokens)) - liveTokens),
      costUsd: Math.max(0, numberValue(usage?.costUsd) - liveCost),
      models,
      modelCosts
    };
  }

  const sessions = {};
  const models = { ...(usage?.models || {}) };
  const modelCosts = { ...(usage?.modelCosts || {}) };
  let removedTokens = 0;
  let removedCost = 0;
  let matchedSession = false;
  for (const [key, session] of archivedSessions) {
    const sessionId = sessionIdFromKey(key, session);
    if (sessionId && liveSessionIds.has(sessionId)) {
      matchedSession = true;
      removedTokens += Math.max(0, Math.round(numberValue(session?.totalTokens)));
      removedCost += numberValue(session?.costUsd);
      // Removing the session but not its model rows would leave the breakdown
      // counting usage the totals no longer do — the live scan adds the same
      // models back under the split id.
      for (const [model, tokens] of Object.entries(session?.models || {})) {
        if (models[model] === undefined) continue;
        models[model] = Math.max(0, Math.round(numberValue(models[model]) - numberValue(tokens)));
        if (models[model] === 0) delete models[model];
      }
      for (const [model, cost] of Object.entries(session?.modelCosts || {})) {
        if (modelCosts[model] === undefined) continue;
        modelCosts[model] = Math.max(0, numberValue(modelCosts[model]) - numberValue(cost));
        if (modelCosts[model] === 0) delete modelCosts[model];
      }
      continue;
    }
    sessions[key] = session;
  }
  if (!matchedSession) return usage;
  return {
    ...usage,
    totalTokens: Math.max(0, Math.round(numberValue(usage?.totalTokens)) - removedTokens),
    costUsd: Math.max(0, numberValue(usage?.costUsd) - removedCost),
    sessions,
    models,
    modelCosts
  };
}

function applyArchivedClientUsage(summary, archive, options = {}) {
  const normalizedArchive = normalizeArchivedClientUsage(archive);
  const activeClients = clientSet(options.activeClients);
  const now = toDate(options.now);
  const windows = summary?.periodWindows;
  let calendar;
  const getCalendar = () => {
    if (!calendar) {
      const systemTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      calendar = { day: windows?.today?.key || localDay(now), timeZone: windows?.timeZone || systemTimeZone, systemTimeZone };
    }
    return calendar;
  };
  const shareSessions = options.shareSessions === true;
  const canonicalSummary = options.canonicalSummary === true;
  const next = shareSessions ? cloneSummaryWithSharedSessions(summary, canonicalSummary) : cloneJson(summary);
  const container = next.periods && typeof next.periods === 'object' ? next.periods : next;

  // Keep per-client aggregate normalization exact without re-normalizing
  // already-canonical session rows on every archived client.
  const cachedPeriods = new Map();
  const cachedSessionIndexes = new Map();
  const dirtyAggregates = new Set();
  const readPeriod = (periodName) => {
    if (cachedPeriods.has(periodName)) {
      let period = cachedPeriods.get(periodName);
      if (dirtyAggregates.has(periodName)) {
        period = normalizePeriodAggregates(period);
        cachedPeriods.set(periodName, period);
        dirtyAggregates.delete(periodName);
      }
      return period;
    }
    const raw = container[periodName];
    const period = canonicalSummary && raw && typeof raw === 'object'
      && Object.hasOwn(raw, 'projects') && !raw.sessionActivity
      ? normalizePeriodAggregates(raw)
      : normalizePeriod(raw);
    cachedPeriods.set(periodName, period);
    return period;
  };
  const writePeriod = (periodName) => {
    const period = readPeriod(periodName);
    container[periodName] = period;
    return period;
  };
  const liveSessionsFor = (periodName, livePeriod) => {
    let index = cachedSessionIndexes.get(periodName);
    if (!index) {
      index = indexSessions({
        rawClients: new Set(),
        sessionIdsByClient: new Map(),
        normalizedClients: new Map()
      }, livePeriod.sessions);
      cachedSessionIndexes.set(periodName, index);
    }
    return index;
  };

  // Merged snapshots replay after every ordinary entry. An archived split-id
  // entry and a merged snapshot can hold the same session under two ids, and
  // the snapshot recognises that overlap only once the split id's rows are in
  // the period — insertion order puts the older merged entry first.
  const orderedEntries = Object.entries(normalizedArchive.clients)
    .map(([client, entry]) => [client, entry, mergedSnapshotFor(client, entry)])
    .sort((left, right) => Number(Boolean(left[2])) - Number(Boolean(right[2])));
  for (const [client, entry, splitDef] of orderedEntries) {
    // An ordinary entry is skipped once its client is tracked: the live scan now
    // reports it, so adding the archived copy back would double count. A merged
    // snapshot cannot be skipped that way, because becoming tracked covers only
    // part of it — the live scan reports whichever of the pair is on disk today,
    // while the snapshot holds both products. Netting the live rows out is what
    // leaves the remainder, and that remainder belongs to the merged id whether
    // or not that id is tracked. When the pair is fully live the remainder is
    // empty and the entry contributes nothing, which is the correct answer rather
    // than a special case.
    if (activeClients.has(client) && !splitDef) continue;
    for (const periodName of PERIODS) {
      const usage = retainedPeriod(periodName, entry, getCalendar);
      if (!hasUsage(usage)) continue;
      if (!hasSummaryPeriod(next, periodName)) continue;
      const livePeriod = readPeriod(periodName);
      // Native observations (including explicit zero/lower corrections) win by
      // identity even if the caller's tracked-client selection has changed.
      // Aggregate-only legacy snapshots cannot prove overlap and stay retained.
      const hasUsageSessions = Object.keys(usage.sessions || {}).length > 0;
      const liveIndex = (splitDef || hasUsageSessions) ? liveSessionsFor(periodName, livePeriod) : null;
      const pair = splitDef
        || (hasUsageSessions && liveIndex.rawClients.has(client) ? { merged: client, split: client } : null);
      const effective = pair
        ? netOutLiveUsage(usage, livePeriod, pair, liveSessionIdsForPair(liveIndex, pair))
        : usage;
      if (!hasUsage(effective)) continue;
      addClientUsage(writePeriod(periodName), client, effective, shareSessions);
      dirtyAggregates.add(periodName);
      const indexed = cachedSessionIndexes.get(periodName);
      if (indexed) indexSessions(indexed, effective.sessions);
    }
  }

  return next;
}

function pruneArchivedClientUsage(archive, activeClients) {
  const normalizedArchive = normalizeArchivedClientUsage(archive);
  const active = clientSet(activeClients);
  for (const client of active) {
    // Pruning is per-client and means "the live scan owns this id now". That is
    // true of an ordinary client but not of a merged snapshot, which holds two
    // products under one id: pruning it would discard whatever the live scan does
    // not report, and the archive is the only place that usage exists. A merged
    // entry is left in place and nets itself out against the live rows on every
    // apply instead, which is also what keeps a later untrack from resurfacing it.
    if (mergedSnapshotFor(client, normalizedArchive.clients[client])) continue;
    delete normalizedArchive.clients[client];
  }
  return normalizedArchive;
}

module.exports = {
  applyArchivedClientUsage,
  captureArchivedClientUsage,
  normalizeArchivedClientUsage,
  pruneArchivedClientUsage
};
