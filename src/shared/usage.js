'use strict';

const { isSessionActivityClient } = require('./sessionActivityProviders');

const PERIODS = ['today', 'month', 'allTime'];
const { normalizeLiveActivity, normalizeReasoningEffort, isSessionReasoningEffortClient, canReplaceLiveActivity, sessionWithActivity } = require('./sessionLive');
const { aggregateLimits, normalizeLimitsSummary } = require('./limits/core');
const { normalizeClientHealth } = require('./clientHealth');
const { normalizeDeviceKind } = require('./deviceKind');
const {
  coerceHistory, dayKeyAddDays, hasDisjointReasoning, localDayKey, mergeHistories,
  normalizeTokscaleClientName, normalizeTokscaleModelNameForClient
} = require('./history');
const { REASONIX_CLIENT } = require('./providers/reasonix/paths');
const { filterReasonixSyntheticSessions, isReasonixSyntheticSession } = require('./providers/reasonix/sessionGuard');
const { canonicalProjectKey, deterministicProjectLabel } = require('./projectKey');
const { normalizeSyncUploadIntervalMs, staleAfterMsForSyncUpload } = require('./syncUploadInterval');
const TOKEN_KEYS = ['totalTokens', 'total_tokens', 'totalTokenCount', 'total_token_count', 'tokens', 'tokenCount', 'token_count'];
// Additive components for a token total. `reasoning` is deliberately excluded
// from the generic fallback because most Tokscale clients either leave it at 0
// or already include it in output. A small client allowlist below opts into
// Tokscale's disjoint output/reasoning JSON contract.
const TOKEN_COMPONENT_KEYS = [
  'input', 'inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens',
  'output', 'outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens',
  'cacheRead', 'cacheReadTokens', 'cache_read_tokens',
  'cacheWrite', 'cacheWriteTokens', 'cache_write_tokens',
  'cachedTokens', 'cached_tokens',
  'cacheCreationInputTokens', 'cache_creation_input_tokens',
  'cacheReadInputTokens', 'cache_read_input_tokens',
  'totalInput', 'totalOutput', 'totalCacheRead', 'totalCacheWrite'
];
const COST_KEYS = ['costUsd', 'cost_usd', 'costUSD', 'cost', 'totalCost', 'total_cost'];
const MESSAGE_COUNT_KEYS = ['messageCount', 'message_count', 'messages', 'totalMessages', 'total_messages'];
const SESSION_ID_KEYS = ['sessionId', 'session_id', 'session', 'conversationId', 'conversation_id', 'threadId', 'thread_id'];
const INPUT_TOKEN_KEYS = ['input', 'inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens', 'totalInput'];
const OUTPUT_TOKEN_KEYS = ['output', 'outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens', 'totalOutput'];
const CACHE_READ_TOKEN_KEYS = ['cacheRead', 'cacheReadTokens', 'cache_read_tokens', 'cachedTokens', 'cached_tokens', 'cacheReadInputTokens', 'totalCacheRead'];
const CACHE_WRITE_TOKEN_KEYS = ['cacheWrite', 'cacheWriteTokens', 'cache_write_tokens', 'cacheCreationInputTokens', 'totalCacheWrite'];
const REASONING_TOKEN_KEYS = ['reasoning', 'reasoningTokens', 'reasoning_tokens'];
// Read off tokscale's per-entry `performance` block. `msPer1KTokens` is deliberately ignored:
// it is a pre-divided ratio, and only raw sums survive being added across rows and devices.
const TIMED_DURATION_KEYS = ['totalDurationMs', 'total_duration_ms', 'timedDurationMs', 'timed_duration_ms'];
const TIMED_TOKEN_KEYS = ['timedTokens', 'timed_tokens'];
const STARTED_AT_KEYS = ['startedAt', 'started_at', 'createdAt', 'created_at'];
const LAST_USED_AT_KEYS = ['lastUsedAt', 'last_used_at', 'updatedAt', 'updated_at', 'lastActivityAt', 'last_activity_at', 'timestamp'];
const SESSION_TITLE_KEYS = ['sessionTitle', 'session_title'];
const SESSION_TITLE_MAX_LENGTH = 160;
const SESSION_TEXT_KEYS = [
  'title', 'sessionTitle', 'session_title',
  'name', 'preview', 'firstUserMessage', 'first_user_message',
  'customTitle', 'custom_title', 'aiTitle', 'ai_title'
];
const GUI_SECRET_LIMIT_PROVIDERS = new Set(['copilot', 'deepseek', 'factory', 'minimax']);

function asNumber(value, fallback = 0) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.replace(/[$,]/g, ''));
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function firstNumber(obj, keys) {
  if (!obj || typeof obj !== 'object') return 0;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      const value = asNumber(obj[key]);
      if (value !== 0) return value;
    }
  }
  return 0;
}

function firstPresent(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) return obj[key];
  }
  return undefined;
}

function firstString(obj, keys) {
  if (!obj || typeof obj !== 'object') return '';
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      const value = String(obj[key] || '').trim();
      if (value) return value;
    }
  }
  return '';
}

function tokenValue(obj) {
  const direct = firstNumber(obj, TOKEN_KEYS);
  if (direct !== 0) return direct;
  let sum = 0;
  for (const key of TOKEN_COMPONENT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) sum += asNumber(obj[key]);
  }
  return sum;
}

// Most clients do not expose a separate additive reasoning bucket, so the
// generic total intentionally leaves it out. Tokscale emits disjoint output
// and reasoning for these clients; add reasoning only when no explicit total
// is present.
function tokenValueForClient(obj, client) {
  const base = tokenValue(obj);
  if (!hasDisjointReasoning(client)) return base;
  const direct = firstNumber(obj, TOKEN_KEYS);
  return direct !== 0 ? base : base + Math.max(0, firstNumber(obj, REASONING_TOKEN_KEYS));
}

// The public breakdown uses one reasoning-inclusive output-family bucket.
// Fold Tokscale's independent reasoning component into it so cache-hit +
// cache-miss + output still closes over totalTokens.
function outputValueForClient(obj, client) {
  const output = Math.max(0, firstNumber(obj, OUTPUT_TOKEN_KEYS));
  return hasDisjointReasoning(client)
    ? output + Math.max(0, firstNumber(obj, REASONING_TOKEN_KEYS))
    : output;
}

function costValue(obj) {
  return firstNumber(obj, COST_KEYS);
}

function timestampMs(value) {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.getTime() : 0;
}

function normalizeIsoTimestamp(value) {
  const ms = timestampMs(value);
  return ms > 0 ? new Date(ms).toISOString() : '';
}

function normalizeSessionTitle(value) {
  return Array.from(String(value || '').replace(/\s+/g, ' ').trim())
    .slice(0, SESSION_TITLE_MAX_LENGTH)
    .join('')
    .trimEnd();
}

function normalizeSessionKind(value) {
  return String(value || '').trim() === 'background-review' ? 'background-review' : '';
}

// The id of the session that started this one (a subagent or a background
// review). parentClient defaults to the child's client. Absent for top-level sessions and for
// forks the user made themselves, so the field is only set when present.
function normalizeParentSessionId(value, sessionId, parentClient, client) {
  const parent = normalizeSessionId(value);
  return parent && (parent !== sessionId || (parentClient && parentClient !== client)) ? parent : '';
}

const conflictingNativeIdentities = new WeakSet();
function applyNativeSessionId(target, source) {
  // Only the Codex header reader establishes this optional conversation identity.
  // Keep the accounting key separate and reject conflicts across device sources.
  const id = source.client === 'codex' && typeof source.nativeSessionId === 'string'
    && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(source.nativeSessionId)
    ? source.nativeSessionId.toLowerCase() : '';
  if (!id || conflictingNativeIdentities.has(target)) return;
  if (target.nativeSessionId && target.nativeSessionId !== id) {
    delete target.nativeSessionId;
    conflictingNativeIdentities.add(target);
  } else target.nativeSessionId = id;
}

const conflictingT3Identities = new WeakSet();
function t3ThreadIdValue(value) {
  return typeof value === 'string' && value.length <= 1024 && /^[a-z0-9][a-z0-9:%_.-]*$/i.test(value) ? value : '';
}

// t3ParentThreadId names the delegating thread on another device. It belongs
// to t3ThreadId, so either one conflicting discards both.
function applyT3ThreadId(target, source) {
  const id = t3ThreadIdValue(source.t3ThreadId);
  if (!id || conflictingT3Identities.has(target)) return;
  const parentId = t3ThreadIdValue(source.t3ParentThreadId);
  if ((target.t3ThreadId && target.t3ThreadId !== id)
    || (parentId && target.t3ParentThreadId && target.t3ParentThreadId !== parentId)) {
    delete target.t3ThreadId;
    delete target.t3ParentThreadId;
    conflictingT3Identities.add(target);
    return;
  }
  target.t3ThreadId = id;
  if (parentId && parentId !== id) target.t3ParentThreadId = parentId;
}

// Object spreads retain this local provenance. JSON and structured clone omit
// symbol keys, and field-by-field copies carry it with the parent link below.
const inferredWorkBuddyParent = Symbol('inferredWorkBuddyParent');

function copyParentProvenance(target, source) {
  if (source[inferredWorkBuddyParent] && source[inferredWorkBuddyParent] === source.parentSessionId
    && !source.t3ParentLink && !source.parentClient) {
    target[inferredWorkBuddyParent] = source.parentSessionId;
  } else delete target[inferredWorkBuddyParent];
}

function applyParentLink(target, source) {
  const parentClient = normalizeClientName(source.parentClient ?? source.parent_client) || target.client;
  const parentSessionId = normalizeParentSessionId(source.parentSessionId ?? source.parent_session_id, target.sessionId, parentClient, target.client);
  if (!parentSessionId) return;
  target.parentSessionId = parentSessionId;
  copyParentProvenance(target, source);
  if (source.t3ParentLink === true) target.t3ParentLink = true;
  else delete target.t3ParentLink;
  if (parentClient !== target.client) target.parentClient = parentClient;
  else delete target.parentClient;
}

function stripSessionTextFromRow(value, { preserveSessionTitles = false } = {}) {
  if (!value || typeof value !== 'object') return value;
  const session = { ...value };
  for (const field of SESSION_TEXT_KEYS) delete session[field];
  if (preserveSessionTitles && typeof value.title === 'string' && value.title) {
    session.title = normalizeSessionTitle(value.title);
  }
  return session;
}

function stripSessionTextFromPeriod(period, { preserveSessionTitles = false } = {}) {
  if (!period || typeof period !== 'object' || !period.sessions || typeof period.sessions !== 'object') {
    return period;
  }
  const sessions = {};
  for (const [key, value] of Object.entries(period.sessions)) {
    sessions[key] = stripSessionTextFromRow(value, { preserveSessionTitles });
  }
  return { ...period, sessions };
}

// Hub ingress is a trust boundary. Only explicitly permitted canonical titles
// may survive; compatibility title fields, previews and messages never do.
// Preserve non-text classification such as `sessionKind`.
function stripSessionTextFromDeviceRecord(record, { preserveSessionTitles = false } = {}) {
  if (!record || typeof record !== 'object') return record;
  const stripped = { ...record };
  for (const periodName of PERIODS) {
    if (hasOwn(stripped, periodName)) {
      stripped[periodName] = stripSessionTextFromPeriod(stripped[periodName], { preserveSessionTitles });
    }
  }
  if (stripped.periods && typeof stripped.periods === 'object') {
    stripped.periods = { ...stripped.periods };
    for (const periodName of PERIODS) {
      if (hasOwn(stripped.periods, periodName)) {
        stripped.periods[periodName] = stripSessionTextFromPeriod(stripped.periods[periodName], { preserveSessionTitles });
      }
    }
  }
  return stripped;
}

function emptyPeriod() {
  return {
    capabilities: { tokenComponents: true, throughput: true },
    totalTokens: 0,
    costUsd: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    unclassifiedTokens: 0,
    // tokscale's per-entry `performance` block, summed. `timedDurationMs` is the sum of
    // per-message durations (NOT a wall-clock span — concurrent sessions count twice), and
    // `timedTokens` covers only the messages that carried a duration, and `timedOutputTokens`
    // is the output of the entries that carried one — an entry contributes its output exactly
    // when it contributes its duration, so numerator and denominator always describe the same
    // entries. That gate has to be applied per row: whole clients report no durations at all,
    // so anything rebuilt from period totals would let one client's output ride on another
    // client's clock.
    //
    // tokscale reports a per-entry `tokenCoverage` and this deliberately ignores it. Scaling
    // output by it assumes output is spread evenly across an entry's tokens, but output is
    // ~0.3–3% of tokens while the untimed remainder measures 3–11x an entry's entire output —
    // it is cache and input, not generation. Scaling would therefore discount output that was
    // almost certainly timed. Ignoring it also keeps this a plain integer counter that merges
    // and deltas like every other token field, instead of a ratio that has to be re-derived.
    //
    // Keep all three as raw sums: a rate is a ratio and ratios cannot be summed across devices
    // or periods, so every consumer divides at the point of display.
    timedTokens: 0,
    timedOutputTokens: 0,
    timedDurationMs: 0,
    modelThroughput: Object.create(null),
    clients: {},
    clientCosts: {},
    clientCacheReads: {},
    clientCacheWrites: {},
    clientOutputs: {},
    clientUnclassifiedTokens: {},
    models: {},
    modelCosts: {},
    modelCacheReads: {},
    modelCacheWrites: {},
    modelOutputs: {},
    modelUnclassifiedTokens: {},
    clientModels: {},
    clientModelCosts: {},
    projects: Object.create(null),
    sessions: {}
  };
}

function normalizeClientName(value) {
  const raw = normalizeTokscaleClientName(value);
  if (!raw) return null;
  if (raw.includes('claude')) return 'claude';
  if (raw.includes('codex')) return 'codex';
  if (raw.includes('hermes')) return 'hermes';
  if (raw === 'goose') return 'goose';
  if (raw.includes('gemini')) return 'gemini';
  if (raw.includes('cursor')) return 'cursor';
  if (raw.includes('antigravity')) return 'antigravity';
  if (raw === 'amp') return 'amp';
  if (/^augment(?:[\s_-]*code)?$/.test(raw)) return 'augment';
  if (raw.includes('kimi')) return 'kimi';
  if (raw.includes('qwen')) return 'qwen';
  if (raw.includes('grok')) return 'grok';
  if (raw === 'droid') return 'droid';
  if (raw.includes('copilot')) return 'copilot';
  // Senpi before Oh My Pi and the generic Pi test. Tokscale's id is `senpi`;
  // "Senpi (OmO Native)" must not fall through to a hyphenated label, and the
  // Pi word test must not capture a future spelling that contains "pi".
  if (raw === 'senpi' || /^omo[\s_-]*native$/.test(raw) || /^senpi(?:[\s_-]*\([^)]*\))?$/.test(raw)) return 'senpi';
  // Oh My Pi before the generic Pi test: its display name contains "Pi" as a
  // word, so the Pi heuristic would otherwise capture it. Tokscale reports the
  // id `omp`; these spellings only appear when a caller passes a display name.
  if (raw === 'omp' || /^oh[\s_-]*my[\s_-]*pi$/.test(raw)) return 'omp';
  if (/\bpi\b/.test(raw)) return 'pi';
  if (raw.includes('zed')) return 'zed';
  if (/^kilo[\s_-]*code$/.test(raw)) return 'kilo';
  if (/command[\s_-]*code/.test(raw)) return 'commandcode';
  if (raw.includes('micode') || raw.includes('mimo')) return 'mimo';
  if (raw === 'muse' || /^muse[\s_-]*code$/.test(raw)) return 'muse';
  if (raw.includes('zcode')) return 'zcode';
  if (raw.includes('kiro')) return 'kiro';
  if (raw.includes('codebuddy')) return 'codebuddy';
  if (raw.includes('workbuddy')) return 'workbuddy';
  if (raw.includes('proma')) return 'proma';
  if (raw === 'catpaw') return 'catpaw';
  if (raw === 'qoder') return 'qoder';
  if (raw.includes('qodercn') || raw === 'qoder-cn' || raw === 'qoder cn') return 'qodercn';
  if (raw.includes('reasonix')) return 'reasonix';
  if (/cherry[\s_-]*studio/.test(raw)) return 'cherrystudio';
  if (/lm[\s_-]*studio/.test(raw)) return 'lmstudio';
  if (/^unsloth(?:[\s_-]+(?:studio|api))?$/.test(raw)) return 'unsloth';
  if (raw.includes('dsh')) return 'dsh';
  if (raw.includes('devin')) return 'devin';
  if (/^prime[\s_-]*agent$/.test(raw)) return 'prime-agent';
  if (/^j[\s_-]*code$/.test(raw)) return 'jcode';
  if (raw === 'fx') return 'fx';
  if (raw === 'mistral' || /^mistral[\s_-]*vibe$/.test(raw)) return 'mistral';
  // Tokscale's id for MiniMax Code. The bare vendor name stays a model vendor
  // and limits provider, so only the product spellings map here.
  if (raw === 'mcode' || /^minimax[\s_-]*code$/.test(raw)) return 'mcode';
  if (/^open[\s_-]*code[\s_-]*review$/.test(raw)) return 'opencodereview';
  if (raw.includes('opencode')) return 'opencode';
  if (raw.includes('openclaw') || raw.includes('clawd') || raw.includes('moltbot') || raw.includes('moldbot')) return 'openclaw';
  const slug = raw.replace(/[^a-z0-9_-]+/g, '-');
  // Trim edge dashes by index: /^-+|-+$/ is quadratic on long dash runs, and
  // client names arrive in device payloads.
  let start = 0;
  let end = slug.length;
  while (start < end && slug[start] === '-') start += 1;
  while (end > start && slug[end - 1] === '-') end -= 1;
  return slug.slice(start, end) || null;
}

function detectClient(obj) {
  if (!obj || typeof obj !== 'object') return null;
  return normalizeClientName(obj.client || obj.clients || obj.source || obj.platform || obj.agent || obj.tool || obj.name);
}

function normalizeModelName(value) {
  const raw = String(value || '').trim().toLowerCase();
  return raw || null;
}

function normalizeModelNameForClient(value, client) {
  const normalized = normalizeModelName(normalizeTokscaleModelNameForClient(value, client));
  if (!normalized || normalizeClientName(client) !== REASONIX_CLIENT) return normalized;
  const qualified = normalized.match(/^(?:deepseek|deepseek-flash)\/(.+)$/);
  return qualified?.[1] || normalized;
}

function normalizeLatestModel(value, client) {
  if (typeof value !== 'string' || value.length > 256) return null;
  return normalizeModelNameForClient(value, client);
}

function normalizeSessionId(value) {
  const raw = String(value || '').trim();
  return raw || null;
}

function normalizeProviderName(value) {
  const raw = String(value || '').trim().toLowerCase();
  return raw.replace(/[^a-z0-9_-]+/g, '-') || null;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object || {}, key);
}

function emptyProject(label = '') {
  const trimmed = String(label || '').trim();
  let normalized = trimmed;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed.charCodeAt(i) > 0x7f) {
      normalized = trimmed.normalize('NFC');
      break;
    }
  }
  return {
    label: normalized,
    tokens: 0,
    costUsd: 0,
    clients: Object.create(null)
  };
}

function addProjectModels(project, models, tokenLimit) {
  if (!models || typeof models !== 'object' || Array.isArray(models)) return;
  let remaining = Math.max(0, Math.round(asNumber(tokenLimit)));
  if (remaining <= 0) return;
  const keys = Object.keys(models);
  if (keys.length === 0) return;
  if (keys.length > 1) keys.sort((left, right) => left.localeCompare(right));
  for (let i = 0; i < keys.length; i += 1) {
    const rawModel = keys[i];
    const model = normalizeModelName(rawModel);
    if (!model || remaining <= 0) continue;
    const tokens = Math.min(remaining, Math.max(0, Math.round(asNumber(models[rawModel]))));
    if (tokens <= 0) continue;
    const target = project.models ||= Object.create(null);
    target[model] = (target[model] || 0) + tokens;
    remaining -= tokens;
  }
}

// costUsd remains the known subtotal. Missing prices are explicit token counts,
// never inferred from a zero cost (which can be a valid rate).
function addUnpricedTokens(target, source, maximum = Infinity) {
  const count = Math.min(maximum, Math.max(0, Math.round(asNumber(source?.unpricedTokens))));
  if (count > 0) target.unpricedTokens = (target.unpricedTokens || 0) + count;
}

function unpricedMapTotal(map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return 0;
  return Object.values(map).reduce(
    (sum, value) => sum + Math.max(0, Math.round(asNumber(value))),
    0
  );
}

function mergeUnpricedMaps(target, source) {
  for (const field of ['clientUnpricedTokens', 'modelUnpricedTokens']) {
    const existingMap = target[field] || Object.create(null);
    let remaining = Math.max(0, (target.unpricedTokens || 0) - unpricedMapTotal(existingMap));
    for (const [rawKey, value] of Object.entries(source[field] || {})) {
      const key = field === 'clientUnpricedTokens' ? normalizeClientName(rawKey) : normalizeModelName(rawKey);
      if (!key) continue;
      const count = Math.min(remaining, Math.max(0, Math.round(asNumber(value))));
      if (!count) continue;
      const map = target[field] ||= Object.create(null);
      map[key] = (map[key] || 0) + count;
      remaining -= count;
    }
  }
  const existingClientModels = target.clientModelUnpricedTokens || Object.create(null);
  let remaining = Math.max(
    0,
    (target.unpricedTokens || 0)
      - Object.values(existingClientModels).reduce((sum, models) => sum + unpricedMapTotal(models), 0)
  );
  for (const [rawClient, models] of Object.entries(source.clientModelUnpricedTokens || {})) {
    const client = normalizeClientName(rawClient);
    if (!client) continue;
    const existingModels = existingClientModels[client] || Object.create(null);
    let clientRemaining = hasOwn(target.clientUnpricedTokens, client)
      ? Math.max(0, asNumber(target.clientUnpricedTokens[client]) - unpricedMapTotal(existingModels))
      : remaining;
    for (const [rawModel, value] of Object.entries(models || {})) {
      const model = normalizeModelNameForClient(rawModel, client);
      if (!model) continue;
      const count = Math.min(remaining, clientRemaining, Math.max(0, Math.round(asNumber(value))));
      if (!count) continue;
      const map = (target.clientModelUnpricedTokens ||= Object.create(null))[client] ||= Object.create(null);
      map[model] = (map[model] || 0) + count;
      remaining -= count;
      clientRemaining -= count;
    }
  }
}

function addProjectInto(projects, rawKey, source) {
  if (!source || typeof source !== 'object') return;
  const label = String(source.label || rawKey || '').trim().normalize('NFC');
  const key = canonicalProjectKey(label || rawKey);
  if (!key) return;
  if (!hasOwn(projects, key)) projects[key] = emptyProject(label || rawKey);
  const target = projects[key];
  target.label = deterministicProjectLabel(target.label, label || rawKey);
  const tokens = Math.max(0, Math.round(asNumber(source.tokens ?? source.totalTokens)));
  target.tokens += tokens;
  target.costUsd += asNumber(source.costUsd ?? source.cost);
  addUnpricedTokens(target, source, tokens);
  addProjectModels(target, source.models, tokens);
  for (const [client, tokens] of Object.entries(source.clients || {})) {
    const clientKey = normalizeClientName(client);
    if (!clientKey) continue;
    target.clients[clientKey] = (hasOwn(target.clients, clientKey) ? target.clients[clientKey] : 0)
      + Math.max(0, Math.round(asNumber(tokens)));
  }
}

function normalizeProjects(value) {
  const projects = Object.create(null);
  if (!value || typeof value !== 'object') return projects;
  for (const [key, project] of Object.entries(value)) addProjectInto(projects, key, project);
  return projects;
}

function normalizeProjectEntry(key, value) {
  const projects = Object.create(null);
  addProjectInto(projects, key, value);
  const entries = Object.entries(projects);
  return entries.length === 1 ? entries[0] : null;
}

function normalizeFixedRangeSessionEntry(key, value, { preserveSessionTitles = false, projectsEnabled = true, nowMs } = {}) {
  if (!value || typeof value !== 'object') return null;
  const stripped = stripSessionTextFromRow(value, { preserveSessionTitles });
  const session = normalizeSession(stripped, key);
  if (!session) return null;
  if (!projectsEnabled) {
    session.projectId = '';
    session.projectLabel = '';
  }
  if (!session.client || !session.sessionId || isReasonixSyntheticSession(session)) return null;
  const canonicalKey = sessionKey(session.client, session.sessionId);
  if (isReasonixSyntheticSession(session, canonicalKey)) return null;
  const target = emptySession(session.client, session.sessionId);
  mergeSession(target, session, nowMs);
  return [canonicalKey, target];
}

function projectRollupFromSessions(sessions) {
  const projects = Object.create(null);
  if (!sessions || typeof sessions !== 'object') return projects;
  for (const key in sessions) {
    if (!hasOwn(sessions, key)) continue;
    const session = sessions[key];
    if (isReasonixSyntheticSession(session)) continue;
    const rawLabel = session?.projectLabel;
    if (!rawLabel) continue;
    const keyName = canonicalProjectKey(rawLabel);
    if (!keyName) continue;
    if (!hasOwn(projects, keyName)) projects[keyName] = emptyProject(rawLabel);
    const project = projects[keyName];
    project.label = deterministicProjectLabel(project.label, rawLabel);
    const tokens = Math.max(0, Math.round(asNumber(session.totalTokens)));
    project.tokens += tokens;
    project.costUsd += asNumber(session.costUsd);
    addUnpricedTokens(project, session, tokens);
    addProjectModels(project, session.models, tokens);
    const client = normalizeClientName(session.client);
    if (client && tokens > 0) {
      project.clients[client] = (hasOwn(project.clients, client) ? project.clients[client] : 0) + tokens;
    }
  }
  return projects;
}

function applyProjectRollups(summary) {
  if (!summary || typeof summary !== 'object') return summary;
  for (const periodName of PERIODS) {
    const period = summary.periods?.[periodName] || summary[periodName];
    if (!period || typeof period !== 'object') continue;
    period.projects = projectRollupFromSessions(period.sessions);
  }
  // Local native ranges (collector.js) need the same rollup to offer a Projects
  // breakdown; they never reach a device record.
  for (const period of Object.values(summary.nativeRanges || {})) {
    if (period && typeof period === 'object') period.projects = projectRollupFromSessions(period.sessions);
  }
  return summary;
}

function normalizeTrackedClients(value) {
  const values = Array.isArray(value) ? value : String(value ?? '').split(',');
  return Array.from(new Set(values.map(normalizeClientName).filter(Boolean)));
}

const CLIENT_STATUS_VALUES = new Set(['active', 'waiting', 'missing']);

function normalizeClientStatus(value) {
  const status = {};
  if (!value || typeof value !== 'object') return status;
  for (const [client, state] of Object.entries(value)) {
    const name = normalizeClientName(client);
    if (name && CLIENT_STATUS_VALUES.has(state)) status[name] = state;
  }
  return status;
}

const WSL_STATUS_STATES = new Set(['active', 'no-data', 'not-running', 'not-installed', 'disabled']);

function normalizeWslStatus(value) {
  if (!value || typeof value !== 'object') return null;
  if (!WSL_STATUS_STATES.has(value.state)) return null;
  const ids = (arr) => (Array.isArray(arr) ? arr.map(normalizeClientName).filter(Boolean) : []);
  return { state: value.state, detected: ids(value.detected), withData: ids(value.withData) };
}

function validDate(value) {
  const date = new Date(value || '');
  return Number.isNaN(date.getTime()) ? null : date;
}

function recordDate(record) {
  return validDate(record?.updatedAt || record?.receivedAt);
}

function utcMonthKey(date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

function utcDayKey(date) {
  return `${utcMonthKey(date)}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

// today/month are wall-clock windows: the device stamps each with the UTC
// instant it ends (next local midnight / next month start, computed in the
// device's own timezone). The hub expires a frozen snapshot with nowMs >= endsAt
// so an offline device's stale "today" stops counting once its day rolls over.
const WINDOW_PERIODS = ['today', 'month'];

function normalizePeriodWindows(value) {
  if (!value || typeof value !== 'object') return null;
  const result = {};
  for (const periodName of WINDOW_PERIODS) {
    const window = value[periodName];
    if (!window || typeof window !== 'object') continue;
    const endsAt = normalizeIsoTimestamp(window.endsAt);
    if (!endsAt) continue;
    result[periodName] = { endsAt };
    if (window.key) result[periodName].key = String(window.key);
  }
  if (!Object.keys(result).length) return null;
  const timeZone = String(value.timeZone || '').trim().slice(0, 128);
  if (timeZone) {
    try {
      new Intl.DateTimeFormat('en', { timeZone }).format(0);
      result.timeZone = timeZone;
    } catch (_) { /* omit invalid IANA zones */ }
  }
  return result;
}

function detectModel(obj, client = detectClient(obj)) {
  if (!obj || typeof obj !== 'object') return null;
  return normalizeModelNameForClient(
    obj.model || obj.modelName || obj.model_name || obj.deployment || obj.engine,
    client
  );
}

function detectSessionId(obj) {
  return normalizeSessionId(firstString(obj, SESSION_ID_KEYS));
}

function sessionKey(client, sessionId) {
  return `${client}:${sessionId}`;
}

function looksLikeUsageRow(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  if (tokenValueForClient(obj, detectClient(obj)) === 0 && costValue(obj) === 0) return false;
  return Boolean(obj.client || obj.clients || obj.source || obj.platform || obj.agent || obj.tool || obj.model || obj.provider || obj.date || obj.name || detectSessionId(obj));
}

function collectUsageRows(node, rows) {
  if (!node) return;
  if (Array.isArray(node)) {
    for (const item of node) collectUsageRows(item, rows);
    return;
  }
  if (typeof node !== 'object') return;
  if (looksLikeUsageRow(node)) {
    rows.push(node);
    return;
  }
  for (const value of Object.values(node)) {
    if (value && (Array.isArray(value) || typeof value === 'object')) collectUsageRows(value, rows);
  }
}

const SESSION_MODEL_COMPONENT_FIELDS = ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens'];

// Each entry describes an observed portion of a model bucket, not an inferred
// decomposition of the whole session. Legacy/unobserved portions stay unknown.
function normalizeSessionModelComponents(input, session, normalizeModel) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const result = Object.create(null);
  for (const [rawModel, row] of Object.entries(input)) {
    const model = normalizeModel(rawModel);
    if (!model || !row || typeof row !== 'object') return undefined;
    const keys = ['totalTokens', ...SESSION_MODEL_COMPONENT_FIELDS];
    if (keys.some(key => !Number.isSafeInteger(row[key]) || row[key] < 0)) return undefined;
    if (SESSION_MODEL_COMPONENT_FIELDS.reduce((sum, key) => sum + row[key], 0) > row.totalTokens) return undefined;
    const target = result[model] ||= Object.fromEntries(keys.map(key => [key, 0]));
    for (const key of keys) target[key] += row[key];
  }
  for (const [model, row] of Object.entries(result)) {
    if (['totalTokens', ...SESSION_MODEL_COMPONENT_FIELDS].some(key => !Number.isSafeInteger(row[key]))) return undefined;
    if (row.totalTokens > (session.models[model] || 0)) return undefined;
  }
  if (Object.values(result).reduce((sum, row) => sum + row.totalTokens, 0) > session.totalTokens) return undefined;
  for (const field of SESSION_MODEL_COMPONENT_FIELDS) {
    if (Object.values(result).reduce((sum, row) => sum + row[field], 0) > session[field]) return undefined;
  }
  return Object.keys(result).length ? result : undefined;
}

function mergeSessionModelComponents(target, source) {
  if (!source.modelTokenComponents) return;
  target.modelTokenComponents ||= Object.create(null);
  for (const [model, row] of Object.entries(source.modelTokenComponents)) {
    const next = target.modelTokenComponents[model] ||= { totalTokens: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
    for (const key of ['totalTokens', ...SESSION_MODEL_COMPONENT_FIELDS]) next[key] += row[key];
  }
}


function sessionTokenComponents(input) {
  return {
    inputTokens: Math.max(0, Math.round(firstNumber(input, INPUT_TOKEN_KEYS))),
    outputTokens: Math.max(0, Math.round(firstNumber(input, OUTPUT_TOKEN_KEYS))),
    cacheReadTokens: Math.max(0, Math.round(firstNumber(input, CACHE_READ_TOKEN_KEYS))),
    cacheWriteTokens: Math.max(0, Math.round(firstNumber(input, CACHE_WRITE_TOKEN_KEYS))),
    reasoningTokens: Math.max(0, Math.round(firstNumber(input, REASONING_TOKEN_KEYS)))
  };
}

function emptySession(client, id) {
  return {
    client,
    sessionId: id,
    totalTokens: 0,
    costUsd: 0,
    messageCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    // The session's share of the period throughput counters: raw sums from
    // the same timed messages, divided at display time into its own tok/s.
    // 0/0 means the client reported no
    // durations for this session, not that it generated nothing.
    timedOutputTokens: 0,
    timedDurationMs: 0,
    startedAt: '',
    lastUsedAt: '',
    // What the session's context window currently holds and how big it is.
    // Both are read from the client's own transcript (tokscale reports
    // neither) and only for a session recent enough to still be open, so 0/0
    // is the normal value for everything else.
    contextTokens: 0,
    contextWindow: 0,
    // `turnEnded` is deliberately absent here. True once the client's own
    // transcript said the current turn finished, which is how a session stops
    // reading as running without waiting out the time window — but a default of
    // `false` would make "this reading carries no boundary" indistinguishable
    // from "a turn is in progress", and the former must not clear the latter.
    projectId: '',
    projectLabel: '',
    title: '',
    sessionKind: '',
    models: {},
    modelCosts: {},
    providers: {}
  };
}

const sessionsWithLiveSource = new WeakSet();

// `now` judges live-activity observations, which a future peer clock must not
// set; it defaults to the wall clock.
function mergeSession(target, source, now) {
  mergeSessionModelComponents(target, source);
  const sourceTokens = Math.max(0, Math.round(asNumber(source.totalTokens)));
  target.totalTokens += sourceTokens;
  target.costUsd += asNumber(source.costUsd);
  addUnpricedTokens(target, source, sourceTokens);
  target.messageCount += Math.max(0, Math.round(asNumber(source.messageCount)));
  target.inputTokens += Math.max(0, Math.round(asNumber(source.inputTokens)));
  target.outputTokens += Math.max(0, Math.round(asNumber(source.outputTokens)));
  target.cacheReadTokens += Math.max(0, Math.round(asNumber(source.cacheReadTokens)));
  target.cacheWriteTokens += Math.max(0, Math.round(asNumber(source.cacheWriteTokens)));
  target.reasoningTokens += Math.max(0, Math.round(asNumber(source.reasoningTokens)));
  target.timedOutputTokens += Math.max(0, Math.round(asNumber(source.timedOutputTokens)));
  target.timedDurationMs += Math.max(0, Math.round(asNumber(source.timedDurationMs)));
  const sourceStarted = timestampMs(source.startedAt);
  const targetStarted = timestampMs(target.startedAt);
  if (sourceStarted && (!targetStarted || sourceStarted < targetStarted)) target.startedAt = new Date(sourceStarted).toISOString();
  const sourceLastUsed = timestampMs(source.lastUsedAt);
  const targetLastUsed = timestampMs(target.lastUsedAt);
  if (sourceLastUsed && sourceLastUsed > targetLastUsed) target.lastUsedAt = new Date(sourceLastUsed).toISOString();
  if (hasOwn(source, 'promptCache') && sourceLastUsed >= targetLastUsed) {
    target.promptCache = normalizePromptCache(source.promptCache);
  }
  if (isSessionReasoningEffortClient(source.client) && sourceLastUsed >= targetLastUsed) {
    if (sourceLastUsed > targetLastUsed || !hasOwn(target, 'reasoningEffort')) {
      if (hasOwn(source, 'reasoningEffort') || hasOwn(target, 'reasoningEffort')) {
        target.reasoningEffort = normalizeReasoningEffort(source.reasoningEffort);
      }
    } else if (hasOwn(source, 'reasoningEffort') && target.reasoningEffort !== source.reasoningEffort) {
      // Conflicting or missing configuration at the same timestamp is unknown.
      target.reasoningEffort = null;
    }
  }
  if (sourceLastUsed >= targetLastUsed) {
    if (sourceLastUsed > targetLastUsed || !hasOwn(target, 'latestModel')) {
      if (hasOwn(source, 'latestModel') || hasOwn(target, 'latestModel')) target.latestModel = source.latestModel ?? null;
    } else if (hasOwn(source, 'latestModel') && target.latestModel !== source.latestModel) target.latestModel = null;
  }
  const sourceProjectId = String(source.projectId || '');
  if (!target.projectId && sourceProjectId) {
    target.projectId = sourceProjectId;
    target.projectLabel = String(source.projectLabel || '');
  } else if (target.projectId === sourceProjectId && !target.projectLabel && source.projectLabel) {
    target.projectLabel = String(source.projectLabel);
  }
  // Occupancy is a snapshot, not a sum. The two halves move together and must
  // never be mixed across sources, so a source carrying a window replaces both
  // and one carrying none leaves both alone.
  //
  // A snapshot also has a time, so it is freshest-wins rather than
  // last-merge-wins. The same session arrives from several periods and devices
  // (in month and in today, from this device and from a synced one), and
  // without this the older reading won whenever it happened to be merged last,
  // which made the gauge depend on iteration order. The source's own
  // `lastUsedAt` is that time, because the reading is taken from the transcript
  // the timestamp describes. A tie accepts, since both describe the same bytes,
  // and a target that has no reading at all takes the source's: absent means
  // this device never read a transcript, not that the reading is empty.
  const sourceContextWindow = Math.max(0, Math.round(asNumber(source.contextWindow)));
  if (sourceContextWindow > 0) {
    const targetContextWindow = Math.max(0, Math.round(asNumber(target.contextWindow)));
    if (targetContextWindow <= 0 || sourceLastUsed >= targetLastUsed) {
      target.contextWindow = sourceContextWindow;
      target.contextTokens = Math.max(0, Math.round(asNumber(source.contextTokens)));
    }
  }
  // A turn end is a transcript reading, not a sum, so it is freshest-wins: the
  // same session can appear in several periods, and a turn that started after
  // one of them was decorated has to be able to clear it. Absent means "this
  // client reports no boundary", which never overwrites a real reading.
  if (hasOwn(source, 'turnEnded')) {
    const sourceEnded = source.turnEnded === true;
    // Strictly newer wins. At the same timestamp a positive claim beats a
    // negative one: both readings describe the same bytes, and one of them
    // found a boundary the other did not have in its window. A negative
    // reading is also what a client with no evidence sends, so letting it win
    // on a tie would drop the only real answer available.
    if (sourceLastUsed > targetLastUsed) target.turnEnded = sourceEnded;
    else if (sourceEnded && sourceLastUsed === targetLastUsed) target.turnEnded = true;
  }
  // Question state follows transcript activity. At equal timestamps a cleared
  // request wins, preventing an older period from resurrecting an answered call.
  if (source.client === 'codex' && typeof source.waitingForInput === 'boolean') {
    if (sourceLastUsed > targetLastUsed || (sourceLastUsed === targetLastUsed
      && (target.waitingForInput !== false || source.waitingForInput === false))) {
      target.waitingForInput = source.waitingForInput;
    }
  }
  // Registry observations have their own clock: waiting can change without a
  // token or transcript write. An explicit unknown reading clears old evidence.
  if (isSessionActivityClient(source.client)) {
    const reading = normalizeLiveActivity(source.liveActivity);
    if (reading && canReplaceLiveActivity(target.liveActivity, reading, now)) {
      target.liveActivity = reading;
    }
  }
  if (!target.title && source.title) target.title = normalizeSessionTitle(source.title);
  if (!target.sessionKind && source.sessionKind) target.sessionKind = normalizeSessionKind(source.sessionKind);
  applyNativeSessionId(target, source);
  applyT3ThreadId(target, source);
  if (!target.parentSessionId && source.parentSessionId) {
    applyParentLink(target, source);
  }
  if (source.usageSource === 'codex-dots-local') {
    target.usageSource = 'codex-dots-local';
    target.usageCoverage = 'observed-only';
  }
  for (const [model, tokens] of Object.entries(source.models || {})) {
    const key = normalizeModelNameForClient(model, target.client);
    if (key) target.models[key] = (target.models[key] || 0) + Math.max(0, Math.round(asNumber(tokens)));
  }
  for (const [model, cost] of Object.entries(source.modelCosts || {})) {
    const key = normalizeModelNameForClient(model, target.client);
    if (key) target.modelCosts[key] = (target.modelCosts[key] || 0) + asNumber(cost);
  }
  for (const [provider, tokens] of Object.entries(source.providers || {})) {
    const key = normalizeProviderName(provider);
    if (key) target.providers[key] = (target.providers[key] || 0) + Math.max(0, Math.round(asNumber(tokens)));
  }
  const sourceArchived = source.archived === true || source.deleted === true || source.sourceDeleted === true;
  if (!sourceArchived) {
    sessionsWithLiveSource.add(target);
    delete target.archived;
  } else if (!sessionsWithLiveSource.has(target)) {
    target.archived = true;
  }
  return target;
}

// Apply the exact post-merge invariants that `mergeSession(emptySession(), session, now)`
// enforces so a non-colliding normalized session can be stored directly without
// allocating a second emptySession and re-merging every nested map.
function finalizeNormalizedSession(session, now) {
  if (!session) return null;
  const key = sessionKey(session.client, session.sessionId);
  if (isReasonixSyntheticSession(session, key)) return null;
  if (session.contextWindow <= 0) session.contextTokens = 0;
  if (!session.lastUsedAt && session.turnEnded === false) delete session.turnEnded;
  if (hasOwn(session, 'liveActivity') && !canReplaceLiveActivity(undefined, session.liveActivity, now)) {
    delete session.liveActivity;
  }
  if (session.archived !== true) {
    sessionsWithLiveSource.add(session);
    delete session.archived;
  }
  return session;
}

function normalizeSessionEntry(input, fallbackKey, now) {
  return finalizeNormalizedSession(normalizeSession(input, fallbackKey), now);
}

function addNormalizedSession(period, session, now) {
  if (!session?.client || !session?.sessionId || isReasonixSyntheticSession(session)) return;
  const key = sessionKey(session.client, session.sessionId);
  if (isReasonixSyntheticSession(session, key)) return;
  const existing = period.sessions[key];
  if (!existing) {
    period.sessions[key] = finalizeNormalizedSession(session, now);
    return;
  }
  mergeSession(existing, session, now);
}

function addSession(period, session, now) {
  if (!session?.client || !session?.sessionId || isReasonixSyntheticSession(session)) return;
  const key = sessionKey(session.client, session.sessionId);
  if (isReasonixSyntheticSession(session, key)) return;
  if (!period.sessions[key]) period.sessions[key] = emptySession(session.client, session.sessionId);
  mergeSession(period.sessions[key], session, now);
}

function sessionFromRow(row) {
  const client = detectClient(row);
  if (!client || client === REASONIX_CLIENT || isReasonixSyntheticSession(row)) return null;
  const id = detectSessionId(row);
  if (!id) return null;
  const session = emptySession(client, id);
  session.totalTokens = Math.max(0, Math.round(tokenValueForClient(row, client)));
  session.costUsd = costValue(row);
  addUnpricedTokens(session, row, session.totalTokens);
  session.messageCount = Math.max(0, Math.round(firstNumber(row, MESSAGE_COUNT_KEYS)));
  Object.assign(session, sessionTokenComponents(row));
  session.outputTokens = Math.max(0, Math.round(outputValueForClient(row, client)));
  Object.assign(session, entryThroughput(row, session.outputTokens, client));
  session.startedAt = normalizeIsoTimestamp(firstString(row, STARTED_AT_KEYS));
  session.lastUsedAt = normalizeIsoTimestamp(firstString(row, LAST_USED_AT_KEYS));
  session.projectId = String(row.projectId || row.project_id || '').trim();
  session.projectLabel = String(row.projectLabel || row.project_label || '').trim();
  session.title = normalizeSessionTitle(firstString(row, SESSION_TITLE_KEYS));
  session.sessionKind = normalizeSessionKind(row.sessionKind || row.session_kind);
  applyParentLink(session, row);
  const model = detectModel(row, client);
  if (model && session.totalTokens > 0) session.models[model] = (session.models[model] || 0) + session.totalTokens;
  if (model && session.totalTokens > 0) {
    const rowComponents = Object.fromEntries(['totalTokens', 'inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens']
      .map(key => [key, session[key]]));
    const components = normalizeSessionModelComponents({ [model]: rowComponents }, session, name => name);
    if (components) session.modelTokenComponents = components;
  }
  if (model && session.costUsd > 0) session.modelCosts[model] = (session.modelCosts[model] || 0) + session.costUsd;
  const provider = normalizeProviderName(row.provider);
  if (provider && session.totalTokens > 0) session.providers[provider] = (session.providers[provider] || 0) + session.totalTokens;
  return session;
}

function normalizePromptCache(input) {
  const observedAt = normalizeIsoTimestamp(input?.observedAt);
  const ttlSeconds = input?.ttlSeconds;
  return observedAt && [300, 1800, 3600].includes(ttlSeconds)
    ? { observedAt, ttlSeconds } : null;
}

function normalizeSession(input, fallbackKey) {
  if (!input || typeof input !== 'object') return null;
  if (isReasonixSyntheticSession(input, fallbackKey)) return null;
  const client = normalizeClientName(input.client || input.source || input.platform || input.agent || input.tool);
  const id = normalizeSessionId(input.sessionId || input.session_id || input.session || input.conversationId || input.conversation_id || input.threadId || input.thread_id || fallbackKey);
  if (!client || client === REASONIX_CLIENT || !id) return null;
  const session = emptySession(client, id);
  const components = sessionTokenComponents(input);
  Object.assign(session, components);
  const componentTotal = components.inputTokens + components.outputTokens + components.cacheReadTokens + components.cacheWriteTokens; // reasoning is a subset of output — see TOKEN_COMPONENT_KEYS
  session.totalTokens = Math.max(0, Math.round(asNumber(input.totalTokens ?? input.total_tokens ?? input.tokens ?? componentTotal)));
  session.costUsd = asNumber(input.costUsd ?? input.cost_usd ?? input.cost ?? 0);
  addUnpricedTokens(session, input, session.totalTokens);
  session.messageCount = Math.max(0, Math.round(firstNumber(input, MESSAGE_COUNT_KEYS)));
  session.timedDurationMs = Math.max(0, Math.round(asNumber(input.timedDurationMs ?? input.timed_duration_ms ?? 0)));
  session.timedOutputTokens = normalizeTimedOutputTokens(
    input.timedOutputTokens ?? input.timed_output_tokens, session.outputTokens, session.timedDurationMs
  );
  session.startedAt = normalizeIsoTimestamp(firstString(input, STARTED_AT_KEYS));
  session.lastUsedAt = normalizeIsoTimestamp(firstString(input, LAST_USED_AT_KEYS));
  if (hasOwn(input, 'latestModel')) session.latestModel = normalizeLatestModel(input.latestModel, client);
  if (hasOwn(input, 'promptCache')) session.promptCache = normalizePromptCache(input.promptCache);
  if (isSessionReasoningEffortClient(client) && hasOwn(input, 'reasoningEffort')) session.reasoningEffort = normalizeReasoningEffort(input.reasoningEffort);
  session.contextTokens = Math.max(0, Math.round(asNumber(input.contextTokens ?? input.context_tokens ?? 0)));
  session.contextWindow = Math.max(0, Math.round(asNumber(input.contextWindow ?? input.context_window ?? 0)));
  // Carried rather than summed, and only when the source actually states it:
  // `undefined` means "this reading carries no boundary", which is different
  // from `false` ("a turn is in progress") and must not clear a real reading
  // when the same session arrives from a source that had no evidence.
  if (input.turnEnded === true) session.turnEnded = true;
  else if (input.turnEnded === false) session.turnEnded = false;
  if (client === 'codex' && typeof input.waitingForInput === 'boolean') {
    session.waitingForInput = input.waitingForInput;
  }
  if (isSessionActivityClient(client)) {
    const activity = normalizeLiveActivity(input.liveActivity);
    if (activity) session.liveActivity = activity;
  }
  session.projectId = String(input.projectId || input.project_id || '').trim();
  session.projectLabel = String(input.projectLabel || input.project_label || '').trim();
  session.title = normalizeSessionTitle(input.title || input.sessionTitle || input.session_title);
  session.sessionKind = normalizeSessionKind(input.sessionKind || input.session_kind);
  applyNativeSessionId(session, input);
  applyT3ThreadId(session, input);
  applyParentLink(session, input);
  if (client === 'codex' && input.usageSource === 'codex-dots-local') {
    session.usageSource = 'codex-dots-local';
    session.usageCoverage = 'observed-only';
  }
  if (input.models && typeof input.models === 'object') {
    for (const [model, value] of Object.entries(input.models)) {
      const key = normalizeModelNameForClient(model, client);
      if (key) session.models[key] = (session.models[key] || 0) + Math.max(0, Math.round(asNumber(value)));
    }
  }
  if (input.modelCosts && typeof input.modelCosts === 'object') {
    for (const [model, value] of Object.entries(input.modelCosts)) {
      const key = normalizeModelNameForClient(model, client);
      if (key) session.modelCosts[key] = (session.modelCosts[key] || 0) + asNumber(value);
    }
  }
  const modelComponents = normalizeSessionModelComponents(input.modelTokenComponents, session,
    model => normalizeModelNameForClient(model, client));
  if (modelComponents) session.modelTokenComponents = modelComponents;
  if (input.providers && typeof input.providers === 'object') {
    for (const [provider, value] of Object.entries(input.providers)) {
      const key = normalizeProviderName(provider);
      if (key) session.providers[key] = (session.providers[key] || 0) + Math.max(0, Math.round(asNumber(value)));
    }
  }
  if (input.archived === true || input.deleted === true || input.sourceDeleted === true) session.archived = true;
  return session;
}

function renamedClientModelTotals(source, roundTokens) {
  const totals = new Map();
  for (const [client, models] of Object.entries(source || {})) {
    const id = normalizeClientName(client);
    if ((id !== 'cursor' && id !== 'antigravity') || !models || typeof models !== 'object') continue;
    for (const [model, value] of Object.entries(models)) {
      const raw = normalizeModelName(model);
      const canonical = normalizeTokscaleModelNameForClient(raw, id);
      if (!raw || canonical === raw) continue;
      const next = Math.max(0, roundTokens ? Math.round(asNumber(value)) : asNumber(value));
      totals.set(raw, { canonical, amount: (totals.get(raw)?.amount || 0) + next });
    }
  }
  return totals;
}

function reconcileRenamedGlobalModels(period, input) {
  const renamedUnpriced = renamedClientModelTotals(input.clientModelUnpricedTokens, true);
  for (const [raw, { canonical, amount: moved }] of renamedClientModelTotals(input.clientModels, true)) {
    const available = Math.max(0, Math.round(asNumber(period.models[raw])));
    if (moved <= 0 || moved > available) continue;
    const exclusive = moved === available;
    period.models[raw] = available - moved;
    if (period.models[raw] === 0) delete period.models[raw];
    period.models[canonical] = (period.models[canonical] || 0) + moved;
    if (period.modelThroughput?.[raw]) {
      if (exclusive) {
        const from = period.modelThroughput[raw];
        const target = period.modelThroughput[canonical] ||= { timedTokens: 0, timedOutputTokens: 0, timedDurationMs: 0 };
        for (const field of ['timedTokens', 'timedOutputTokens', 'timedDurationMs']) target[field] += from[field];
        delete period.modelThroughput[raw];
      } else {
        // A missing key in a present map is a zero baseline for live deltas.
        // Neither model has that baseline when their timing cannot be split.
        delete period.modelThroughput;
      }
    }
    if (exclusive) {
      for (const key of [
        'modelCacheReads',
        'modelCacheWrites',
        'modelOutputs',
        'modelUnclassifiedTokens',
        'modelUnpricedTokens'
      ]) {
        if (!period[key]?.[raw]) continue;
        period[key][canonical] = (period[key][canonical] || 0) + period[key][raw];
        delete period[key][raw];
      }
    } else {
      const unpriced = Math.min(period.modelUnpricedTokens?.[raw] || 0, available);
      if (unpriced > 0) {
        let rawCapacity = available - moved;
        // A sparse client-model map only proves a client's raw share when it accounts for
        // that client's full unpriced subtotal. Other retained clients keep their capacity.
        for (const [client, prices] of Object.entries(period.clientModelUnpricedTokens || {})) {
          const owned = period.clientModels[client]?.[raw] || 0;
          if (owned && unpricedMapTotal(prices) === period.clientUnpricedTokens?.[client]) {
            rawCapacity -= Math.max(0, owned - (prices[raw] || 0));
          }
        }
        const attributed = renamedUnpriced.get(raw)?.amount || 0;
        const toCanonical = Math.min(unpriced, moved, Math.max(attributed, unpriced - rawCapacity));
        const toRaw = unpriced - toCanonical;
        if (toRaw) period.modelUnpricedTokens[raw] = toRaw;
        else delete period.modelUnpricedTokens[raw];
        if (toCanonical) period.modelUnpricedTokens[canonical] = (period.modelUnpricedTokens[canonical] || 0) + toCanonical;
      }
      // The source period has one global component bucket for multiple
      // clients. Keep the token split, but do not invent a cache/output split.
      for (const key of ['modelCacheReads', 'modelCacheWrites', 'modelOutputs']) delete period[key][raw];
      period.modelUnclassifiedTokens[raw] = period.models[raw];
      period.modelUnclassifiedTokens[canonical] = Math.min(
        period.models[canonical],
        (period.modelUnclassifiedTokens[canonical] || 0) + moved
      );
      period.capabilities.tokenComponents = false;
    }
  }
  for (const [raw, { canonical, amount: requested }] of renamedClientModelTotals(input.clientModelCosts, false)) {
    const available = Math.max(0, asNumber(period.modelCosts[raw]));
    if (requested <= 0 || requested > available + 1e-9) continue;
    const moved = Math.min(requested, available);
    period.modelCosts[raw] = available - moved;
    if (period.modelCosts[raw] === 0) delete period.modelCosts[raw];
    period.modelCosts[canonical] = (period.modelCosts[canonical] || 0) + moved;
  }
}

function normalizePeriod(input, options = {}) {
  const period = emptyPeriod();
  if (!input || typeof input !== 'object') {
    // `emptyPeriod()` is also the exact neutral value used by current producers and
    // merge targets, so it is throughput-capable by construction. Missing wire input
    // is different: its zero counters are synthetic and must never seed a live delta.
    period.capabilities.throughput = false;
    delete period.modelThroughput;
    return period;
  }
  const projectsEnabled = options.projectsEnabled !== false;
  // The clock live activity is judged against; the wall clock unless given.
  const now = options.nowMs;
  period.totalTokens = Math.max(0, Math.round(asNumber(input.totalTokens ?? input.total_tokens ?? 0)));
  const componentCapability = input.capabilities?.tokenComponents;
  const hasLegacyComponentShape = [
    'cacheReadTokens',
    'cache_read_tokens',
    'cacheWriteTokens',
    'cache_write_tokens',
    'outputTokens',
    'output_tokens'
  ].some((key) => hasOwn(input, key));
  // Pre-capability producers already sent the component counters on ordinary
  // periods, so their shape remains trustworthy. An aggregate-only fallback
  // has only a total; missing provenance there must not be normalized into an
  // apparently exact cache-miss split.
  period.capabilities.tokenComponents = componentCapability === true
    || (componentCapability !== false && (period.totalTokens === 0 || hasLegacyComponentShape));
  period.costUsd = asNumber(input.costUsd ?? input.cost_usd ?? input.cost ?? 0);
  addUnpricedTokens(period, input, period.totalTokens);
  mergeUnpricedMaps(period, input);
  period.cacheReadTokens = Math.max(0, Math.round(asNumber(input.cacheReadTokens ?? input.cache_read_tokens ?? 0)));
  period.cacheWriteTokens = Math.max(0, Math.round(asNumber(input.cacheWriteTokens ?? input.cache_write_tokens ?? 0)));
  period.outputTokens = Math.max(0, Math.round(asNumber(input.outputTokens ?? input.output_tokens ?? 0)));
  const knownComponentTokens = Math.min(
    period.totalTokens,
    period.cacheReadTokens + period.cacheWriteTokens + period.outputTokens
  );
  period.unclassifiedTokens = Math.min(
    period.totalTokens - knownComponentTokens,
    Math.max(0, Math.round(asNumber(
      input.unclassifiedTokens
      ?? input.unclassified_tokens
      ?? (period.capabilities.tokenComponents ? 0 : period.totalTokens - knownComponentTokens)
    )))
  );
  const throughputCapability = input.capabilities?.throughput;
  const hasThroughputShape = [
    ['timedTokens', 'timed_tokens'],
    ['timedOutputTokens', 'timed_output_tokens'],
    ['timedDurationMs', 'timed_duration_ms']
  ].every((keys) => keys.some((key) => hasOwn(input, key)));
  // Older producers did not carry these counters. Preserve that provenance instead of
  // turning their normalized zero defaults into a baseline for a later all-day delta.
  period.capabilities.throughput = throughputCapability === true
    || (throughputCapability !== false && hasThroughputShape);
  period.timedTokens = Math.max(0, Math.round(asNumber(input.timedTokens ?? input.timed_tokens ?? 0)));
  // Capped at outputTokens because the gate makes that a physical bound: output is counted
  // whole or not at all, so a period cannot have timed more output than it produced. The
  // collector satisfies this by construction, but the hub and Worker normalize records posted
  // by any agent, and an inflated value here divides straight into a headline tok/s.
  period.timedOutputTokens = Math.min(
    period.outputTokens,
    Math.max(0, Math.round(asNumber(input.timedOutputTokens ?? input.timed_output_tokens ?? 0)))
  );
  period.timedDurationMs = Math.max(0, Math.round(asNumber(input.timedDurationMs ?? input.timed_duration_ms ?? 0)));
  if (input.clients && typeof input.clients === 'object') {
    for (const [client, value] of Object.entries(input.clients)) {
      const key = normalizeClientName(client);
      if (key) {
        period.clients[key] = (period.clients[key] || 0) + Math.max(0, Math.round(asNumber(value)));
        if (input.clientCacheReads?.[client]) period.clientCacheReads[key] = (period.clientCacheReads[key] || 0) + Math.max(0, Math.round(asNumber(input.clientCacheReads[client])));
        if (input.clientCacheWrites?.[client]) period.clientCacheWrites[key] = (period.clientCacheWrites[key] || 0) + Math.max(0, Math.round(asNumber(input.clientCacheWrites[client])));
        if (input.clientOutputs?.[client]) period.clientOutputs[key] = (period.clientOutputs[key] || 0) + Math.max(0, Math.round(asNumber(input.clientOutputs[client])));
        const known = Math.min(
          period.clients[key],
          asNumber(period.clientCacheReads[key])
            + asNumber(period.clientCacheWrites[key])
            + asNumber(period.clientOutputs[key])
        );
        const hasExplicitUnclassified = hasOwn(input, 'clientUnclassifiedTokens');
        const unclassified = Math.min(
          period.clients[key] - known,
          Math.max(0, Math.round(asNumber(hasExplicitUnclassified
            ? input.clientUnclassifiedTokens?.[client]
            : (period.capabilities.tokenComponents ? 0 : period.clients[key] - known))))
        );
        if (unclassified > 0) period.clientUnclassifiedTokens[key] = unclassified;
      }
    }
  }
  if (input.clientCosts && typeof input.clientCosts === 'object') {
    for (const [client, value] of Object.entries(input.clientCosts)) {
      const key = normalizeClientName(client);
      if (key) period.clientCosts[key] = (period.clientCosts[key] || 0) + asNumber(value);
    }
  }
  if (input.models && typeof input.models === 'object') {
    for (const [model, value] of Object.entries(input.models)) {
      const key = normalizeModelName(model);
      if (key) {
        period.models[key] = (period.models[key] || 0) + Math.max(0, Math.round(asNumber(value)));
        if (input.modelCacheReads?.[model]) period.modelCacheReads[key] = (period.modelCacheReads[key] || 0) + Math.max(0, Math.round(asNumber(input.modelCacheReads[model])));
        if (input.modelCacheWrites?.[model]) period.modelCacheWrites[key] = (period.modelCacheWrites[key] || 0) + Math.max(0, Math.round(asNumber(input.modelCacheWrites[model])));
        if (input.modelOutputs?.[model]) period.modelOutputs[key] = (period.modelOutputs[key] || 0) + Math.max(0, Math.round(asNumber(input.modelOutputs[model])));
        const known = Math.min(
          period.models[key],
          asNumber(period.modelCacheReads[key])
            + asNumber(period.modelCacheWrites[key])
            + asNumber(period.modelOutputs[key])
        );
        const hasExplicitUnclassified = hasOwn(input, 'modelUnclassifiedTokens');
        const unclassified = Math.min(
          period.models[key] - known,
          Math.max(0, Math.round(asNumber(hasExplicitUnclassified
            ? input.modelUnclassifiedTokens?.[model]
            : (period.capabilities.tokenComponents ? 0 : period.models[key] - known))))
        );
        if (unclassified > 0) period.modelUnclassifiedTokens[key] = unclassified;
      }
    }
  }
  period.modelThroughput = normalizeModelThroughput(input.modelThroughput, period);
  if (!period.modelThroughput) delete period.modelThroughput;
  if (input.modelCosts && typeof input.modelCosts === 'object') {
    for (const [model, value] of Object.entries(input.modelCosts)) {
      const key = normalizeModelName(model);
      if (key) period.modelCosts[key] = (period.modelCosts[key] || 0) + asNumber(value);
    }
  }
  if (input.clientModels && typeof input.clientModels === 'object') {
    for (const [client, models] of Object.entries(input.clientModels)) {
      const clientKey = normalizeClientName(client);
      if (!clientKey || !models || typeof models !== 'object') continue;
      for (const [model, value] of Object.entries(models)) {
        const modelKey = normalizeModelNameForClient(model, clientKey);
        if (!modelKey) continue;
        if (!period.clientModels[clientKey]) period.clientModels[clientKey] = {};
        period.clientModels[clientKey][modelKey] = (period.clientModels[clientKey][modelKey] || 0) + Math.max(0, Math.round(asNumber(value)));
      }
    }
  }
  if (input.clientModelCosts && typeof input.clientModelCosts === 'object') {
    for (const [client, models] of Object.entries(input.clientModelCosts)) {
      const clientKey = normalizeClientName(client);
      if (!clientKey || !models || typeof models !== 'object') continue;
      for (const [model, value] of Object.entries(models)) {
        const modelKey = normalizeModelNameForClient(model, clientKey);
        if (!modelKey) continue;
        if (!period.clientModelCosts[clientKey]) period.clientModelCosts[clientKey] = {};
        period.clientModelCosts[clientKey][modelKey] = (period.clientModelCosts[clientKey][modelKey] || 0) + asNumber(value);
      }
    }
  }
  reconcileRenamedGlobalModels(period, input);
  if (input.sessions && typeof input.sessions === 'object') {
    for (const [key, value] of Object.entries(input.sessions)) {
      const session = normalizeSession(sessionWithActivity(input, key, value, now), key);
      if (!session) continue;
      if (!projectsEnabled) {
        session.projectId = '';
        session.projectLabel = '';
      }
      addNormalizedSession(period, session, now);
    }
  }
  period.projects = projectsEnabled
    ? (hasOwn(input, 'projects') ? normalizeProjects(input.projects) : projectRollupFromSessions(period.sessions))
    : Object.create(null);
  if (
    period.unclassifiedTokens > 0
    || Object.keys(period.clientUnclassifiedTokens).length > 0
    || Object.keys(period.modelUnclassifiedTokens).length > 0
  ) {
    period.capabilities.tokenComponents = false;
  }
  return period;
}

const UNATTRIBUTED_USAGE_CLIENT = '__unattributed';

function normalizeTimedOutputTokens(value, outputTokens, durationMs) {
  return durationMs > 0 ? Math.min(outputTokens, Math.max(0, Math.round(asNumber(value)))) : 0;
}

function normalizeModelThroughput(value, period) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const result = Object.create(null);
  for (const [model, counters] of Object.entries(value)) {
    const key = normalizeModelName(model);
    if (!key || !counters || typeof counters !== 'object' || Array.isArray(counters)
      || !['timedTokens', 'timedOutputTokens', 'timedDurationMs'].every((field) => hasOwn(counters, field))) continue;
    const durationMs = Math.max(0, Math.round(asNumber(counters.timedDurationMs)));
    const target = result[key] ||= { timedTokens: 0, timedOutputTokens: 0, timedDurationMs: 0 };
    target.timedTokens += Math.max(0, Math.round(asNumber(counters.timedTokens)));
    target.timedDurationMs += durationMs;
    target.timedOutputTokens += normalizeTimedOutputTokens(counters.timedOutputTokens, period.timedOutputTokens, durationMs);
  }
  for (const [model, counters] of Object.entries(result)) {
    counters.timedTokens = Math.min(counters.timedTokens, period.timedTokens);
    counters.timedDurationMs = Math.min(counters.timedDurationMs, period.timedDurationMs);
    const outputBound = Math.min(period.timedOutputTokens,
      hasOwn(period.modelOutputs, model) ? period.modelOutputs[model] : period.outputTokens);
    counters.timedOutputTokens = normalizeTimedOutputTokens(counters.timedOutputTokens, outputBound, counters.timedDurationMs);
  }
  // A malformed map is unavailable; a genuine empty map is an exact zero baseline.
  if (Object.keys(value).length && !Object.keys(result).length) return undefined;
  return result;
}


// Exact per-message subtotals are authoritative, including zero. Older binaries
// lack these fields, so retain their legacy whole-row behavior until upgraded.
// Coverage measures all token buckets and cannot apportion generated output.
function entryThroughput(row, output, client) {
  const performance = row?.performance && typeof row.performance === 'object' ? row.performance : null;
  const timedDurationMs = Math.max(0, Math.round(firstNumber(performance, TIMED_DURATION_KEYS)));
  const timedOutput = firstPresent(performance, ['timedOutputTokens', 'timed_output_tokens']);
  if (timedOutput === undefined) return { timedOutputTokens: timedDurationMs > 0 ? output : 0, timedDurationMs };
  const reasoning = hasDisjointReasoning(client)
    ? Math.max(0, Math.round(asNumber(firstPresent(performance, ['timedReasoningTokens', 'timed_reasoning_tokens'])))) : 0;
  return {
    timedOutputTokens: normalizeTimedOutputTokens(Math.max(0, Math.round(asNumber(timedOutput))) + reasoning, output, timedDurationMs),
    timedDurationMs
  };
}

function addUsageRowToPeriod(period, row, detectedClient = detectClient(row)) {
  const client = detectedClient;
  const tokens = tokenValueForClient(row, client);
  const cost = costValue(row);
  const cacheRead = Math.max(0, Math.round(firstNumber(row, CACHE_READ_TOKEN_KEYS)));
  const cacheWrite = Math.max(0, Math.round(firstNumber(row, CACHE_WRITE_TOKEN_KEYS)));
  const output = Math.max(0, Math.round(outputValueForClient(row, client)));
  const performance = row?.performance && typeof row.performance === 'object' ? row.performance : null;
  const timedTokens = Math.max(0, Math.round(firstNumber(performance, TIMED_TOKEN_KEYS)));
  const { timedOutputTokens, timedDurationMs } = entryThroughput(row, output, client);
  const model = detectModel(row, client);
  period.totalTokens += Math.max(0, Math.round(tokens));
  period.costUsd += cost;
  const unpriced = Math.min(Math.max(0, Math.round(tokens)), Math.max(0, Math.round(asNumber(row.unpricedTokens))));
  addUnpricedTokens(period, { unpricedTokens: unpriced });
  if (unpriced > 0) {
    mergeUnpricedMaps(period, {
      clientUnpricedTokens: client ? { [client]: unpriced } : {},
      modelUnpricedTokens: model ? { [model]: unpriced } : {},
      clientModelUnpricedTokens: client && model ? { [client]: { [model]: unpriced } } : {}
    });
  }
  period.cacheReadTokens += cacheRead;
  period.cacheWriteTokens += cacheWrite;
  period.outputTokens += output;
  period.timedTokens += timedTokens;
  period.timedOutputTokens += timedOutputTokens;
  period.timedDurationMs += timedDurationMs;
  if (model && timedDurationMs > 0) {
    const counters = period.modelThroughput[model] ||= { timedTokens: 0, timedOutputTokens: 0, timedDurationMs: 0 };
    counters.timedTokens += timedTokens;
    counters.timedOutputTokens += timedOutputTokens;
    counters.timedDurationMs += timedDurationMs;
  }
  if (client && tokens > 0) {
    period.clients[client] = (period.clients[client] || 0) + Math.round(tokens);
    if (cacheRead > 0) period.clientCacheReads[client] = (period.clientCacheReads[client] || 0) + cacheRead;
    if (cacheWrite > 0) period.clientCacheWrites[client] = (period.clientCacheWrites[client] || 0) + cacheWrite;
    if (output > 0) period.clientOutputs[client] = (period.clientOutputs[client] || 0) + output;
  }
  if (client && cost > 0) period.clientCosts[client] = (period.clientCosts[client] || 0) + cost;
  if (model && tokens > 0) {
    period.models[model] = (period.models[model] || 0) + Math.round(tokens);
    if (cacheRead > 0) period.modelCacheReads[model] = (period.modelCacheReads[model] || 0) + cacheRead;
    if (cacheWrite > 0) period.modelCacheWrites[model] = (period.modelCacheWrites[model] || 0) + cacheWrite;
    if (output > 0) period.modelOutputs[model] = (period.modelOutputs[model] || 0) + output;
  }
  if (model && cost > 0) period.modelCosts[model] = (period.modelCosts[model] || 0) + cost;
  if (client && model && tokens > 0) {
    if (!period.clientModels[client]) period.clientModels[client] = {};
    period.clientModels[client][model] = (period.clientModels[client][model] || 0) + Math.round(tokens);
  }
  if (client && model && cost > 0) {
    if (!period.clientModelCosts[client]) period.clientModelCosts[client] = {};
    period.clientModelCosts[client][model] = (period.clientModelCosts[client][model] || 0) + cost;
  }
  const session = sessionFromRow(row);
  if (session) addSession(period, session);
}

function fallbackUsagePeriod(json) {
  const period = emptyPeriod();
  period.totalTokens = Math.max(0, Math.round(tokenValue(json)));
  period.costUsd = costValue(json);
  // Aggregate-only Tokscale output proves the total but not how it divides
  // across cache read/write and output. Preserve that distinction through the
  // hub instead of letting normalizePeriod's zero defaults imply a cache miss.
  period.capabilities.tokenComponents = period.totalTokens === 0;
  period.capabilities.throughput = period.totalTokens === 0;
  period.unclassifiedTokens = period.totalTokens;
  return period;
}

// Build the public aggregate and exact internal per-client partitions in one
// pass. The partitions stay collector-internal; they let a watch tick replace
// only the client whose files changed without reconstructing model/cache/project
// attribution from the already-aggregated public period. Callers that only keep
// the public period (month/allTime scans) pass `partitions: false` so they do not
// allocate a second full set of session rows that is dropped immediately.
function extractUsageBundleFromTokscale(json, options = {}) {
  if (options.partitions === false) return { period: extractUsageFromTokscale(json) };
  const rows = [];
  collectUsageRows(json, rows);
  if (rows.length === 0 && json && typeof json === 'object') {
    const period = fallbackUsagePeriod(json);
    return { period, byClient: { [UNATTRIBUTED_USAGE_CLIENT]: period } };
  }
  const period = emptyPeriod();
  const byClient = Object.create(null);
  for (const row of rows) {
    const client = detectClient(row);
    const partitionKey = client || UNATTRIBUTED_USAGE_CLIENT;
    if (!byClient[partitionKey]) byClient[partitionKey] = emptyPeriod();
    addUsageRowToPeriod(byClient[partitionKey], row, client);
    addUsageRowToPeriod(period, row, client);
  }
  return { period, byClient };
}

function extractUsageFromTokscale(json) {
  const rows = [];
  collectUsageRows(json, rows);
  if (rows.length === 0 && json && typeof json === 'object') return fallbackUsagePeriod(json);
  const period = emptyPeriod();
  for (const row of rows) addUsageRowToPeriod(period, row);
  return period;
}

function normalizePeriodOmissionCounts(value) {
  if (!value || typeof value !== 'object') return null;
  const normalized = {};
  for (const periodName of ['today', 'month']) {
    const count = Math.max(0, Math.round(asNumber(value[periodName])));
    if (count > 0) normalized[periodName] = count;
  }
  return Object.keys(normalized).length > 0 ? normalized : null;
}

function normalizeDeviceOsVersion(value) {
  return String(value || '').trim().slice(0, 128);
}

function normalizeDeviceOsName(value) {
  return String(value || '').trim().slice(0, 64);
}

function historyWithAvailability(history, available) {
  if (!history || available !== false) return history;
  return { ...history, summary: { ...history.summary, activeDaysComplete: false } };
}

// The fields History aggregation reads from a device record, normalized exactly
// as normalizeDeviceRecord() does. aggregateHistory() used to normalize the whole
// record for these, which also walks every session of every period: on a long
// history that was most of its cost and none of its output.
function normalizeRecordHistoryFields(record, nowIso = new Date().toISOString()) {
  const fields = {
    updatedAt: record.updatedAt || nowIso,
    receivedAt: record.receivedAt || nowIso
  };
  if (hasOwn(record, 'historyAvailable')) fields.historyAvailable = record.historyAvailable === true;
  if (hasOwn(record, 'history')) {
    // An explicit null means History is disabled/unavailable. Preserve that
    // wire distinction; an omitted field means "no History update this tick"
    // and an object is the retained History payload.
    fields.history = historyWithAvailability(
      record.history === null ? null : coerceHistory(record.history), record.historyAvailable);
  }
  if (hasOwn(record, 'periodWindows')) {
    const windows = normalizePeriodWindows(record.periodWindows);
    if (windows) fields.periodWindows = windows;
  }
  return fields;
}

// History recovery follows an already accepted usage publication. It must
// never reprocess that record's usage rows or their admitted titles.
function restoreDeviceHistory(record, incoming) {
  if (!record || !hasOwn(incoming, 'history') || record.historyAvailable === false) return record;
  const { history } = normalizeRecordHistoryFields({ history: incoming.history });
  if (!history?.summary?.activeDaysComplete || !Array.isArray(history.dailyTotals)) return record;
  return { ...record, history };
}

// `options.normalizePeriod` lets a caller that sees the same period object in
// several records reuse its normalization. It must return what normalizePeriod
// would, and whatever it returns is read, never mutated.
function normalizeDeviceRecord(record, options = {}) {
  const normalizeRecordPeriod = options.normalizePeriod || normalizePeriod;
  const nowIso = new Date().toISOString();
  const historyFields = normalizeRecordHistoryFields(record, nowIso);
  const normalized = {
    deviceId: String(record.deviceId || record.id || 'unknown'),
    hostname: record.hostname ? String(record.hostname) : '',
    platform: record.platform ? String(record.platform) : '',
    updatedAt: historyFields.updatedAt,
    receivedAt: historyFields.receivedAt,
    agentVersion: record.agentVersion || '',
    agentRuntime: record.agentRuntime ? String(record.agentRuntime) : '',
    periods: {},
    limits: normalizeLimitsSummary(record.limits)
  };
  if (hasOwn(record, 'osName')) normalized.osName = normalizeDeviceOsName(record.osName);
  if (hasOwn(record, 'deviceKind')) normalized.deviceKind = normalizeDeviceKind(record.deviceKind);
  if (hasOwn(record, 'osVersion')) normalized.osVersion = normalizeDeviceOsVersion(record.osVersion);
  if (hasOwn(record, 'trackedClients')) normalized.trackedClients = normalizeTrackedClients(record.trackedClients);
  if (hasOwn(record, 'clientStatus')) normalized.clientStatus = normalizeClientStatus(record.clientStatus);
  if (hasOwn(record, 'clientHealth')) {
    // Validated, capped, and with `overall` recomputed from the core rather than
    // trusted — see clientHealth.js. Left off the record entirely when the field
    // is unusable, so a consumer's `hasOwn` check stays meaningful.
    const health = normalizeClientHealth(record.clientHealth, normalizeClientName);
    if (health) normalized.clientHealth = health;
  }
  if (hasOwn(record, 'wslStatus')) normalized.wslStatus = normalizeWslStatus(record.wslStatus);
  if (hasOwn(record, 'projectsEnabled')) normalized.projectsEnabled = record.projectsEnabled !== false;
  if (hasOwn(record, 'allTimeProjectsOmitted')) normalized.allTimeProjectsOmitted = record.allTimeProjectsOmitted === true;
  if (normalized.allTimeProjectsOmitted && normalized.projectsEnabled !== false
    && typeof record.allTimeProjectsRevision === 'string' && /^[a-f0-9]{64}$/.test(record.allTimeProjectsRevision)) {
    normalized.allTimeProjectsRevision = record.allTimeProjectsRevision;
  }
  if (hasOwn(record, 'allTimeProjectsIncomplete')) normalized.allTimeProjectsIncomplete = record.allTimeProjectsIncomplete === true;
  if (hasOwn(record, 'sessionDetailsOmitted')) {
    const omitted = normalizePeriodOmissionCounts(record.sessionDetailsOmitted);
    if (omitted) normalized.sessionDetailsOmitted = omitted;
  }
  if (hasOwn(record, 'periodProjectsOmitted')) {
    const omitted = normalizePeriodOmissionCounts(record.periodProjectsOmitted);
    if (omitted) normalized.periodProjectsOmitted = omitted;
  }
  if (hasOwn(record, 'syncUploadIntervalMs')) normalized.syncUploadIntervalMs = normalizeSyncUploadIntervalMs(record.syncUploadIntervalMs);
  if (hasOwn(historyFields, 'historyAvailable')) normalized.historyAvailable = historyFields.historyAvailable;
  if (hasOwn(historyFields, 'history')) normalized.history = historyFields.history;
  if (hasOwn(historyFields, 'periodWindows')) normalized.periodWindows = historyFields.periodWindows;
  const allTime = record.allTime || record.periods?.allTime;
  if (record.allTimeTokensUnavailable === true
    || !Number.isFinite(asNumber(allTime?.totalTokens ?? allTime?.total_tokens, NaN))) {
    normalized.allTimeTokensUnavailable = true;
  }
  for (const periodName of PERIODS) {
    normalized.periods[periodName] = normalizeRecordPeriod(record[periodName] || record.periods?.[periodName], {
      projectsEnabled: normalized.projectsEnabled !== false
    });
  }
  return normalized;
}

function addClientModelUsage(target, source, client) {
  const models = source.clientModels?.[client];
  const costs = source.clientModelCosts?.[client];
  for (const [model, tokens] of Object.entries(models || {})) {
    target.models[model] = (target.models[model] || 0) + tokens;
    if (!target.clientModels[client]) target.clientModels[client] = {};
    target.clientModels[client][model] = (target.clientModels[client][model] || 0) + tokens;

    // Model component maps are not client×model maps. They can be carried only
    // when this preserved client owns the whole source model bucket; otherwise
    // retain the model total and mark just that contribution unknown.
    if (asNumber(source.models?.[model]) === asNumber(tokens)) {
      const cacheRead = Math.min(tokens, asNumber(source.modelCacheReads?.[model]));
      const cacheWrite = Math.min(tokens - cacheRead, asNumber(source.modelCacheWrites?.[model]));
      const output = Math.min(tokens - cacheRead - cacheWrite, asNumber(source.modelOutputs?.[model]));
      const unclassified = Math.min(
        tokens - cacheRead - cacheWrite - output,
        asNumber(source.modelUnclassifiedTokens?.[model])
      );
      if (cacheRead > 0) target.modelCacheReads[model] = (target.modelCacheReads[model] || 0) + cacheRead;
      if (cacheWrite > 0) target.modelCacheWrites[model] = (target.modelCacheWrites[model] || 0) + cacheWrite;
      if (output > 0) target.modelOutputs[model] = (target.modelOutputs[model] || 0) + output;
      if (unclassified > 0) target.modelUnclassifiedTokens[model] = (target.modelUnclassifiedTokens[model] || 0) + unclassified;
      if (unclassified > 0) target.capabilities.tokenComponents = false;
    } else if (tokens > 0) {
      target.modelUnclassifiedTokens[model] = (target.modelUnclassifiedTokens[model] || 0) + tokens;
      target.capabilities.tokenComponents = false;
    }
  }
  for (const [model, cost] of Object.entries(costs || {})) {
    target.modelCosts[model] = (target.modelCosts[model] || 0) + cost;
    if (!target.clientModelCosts[client]) target.clientModelCosts[client] = {};
    target.clientModelCosts[client][model] = (target.clientModelCosts[client][model] || 0) + cost;
  }
}

function addClientSessionUsage(target, client, sessions, restoredSessions, projectsEnabled) {
  for (const [key, session] of Object.entries(sessions || {})) {
    if (session?.client !== client) continue;
    const restored = projectsEnabled ? session : { ...session, projectId: '', projectLabel: '' };
    addSession(target, restored);
    if (projectsEnabled) restoredSessions[key] = restored;
  }
}

function missingProjectAttribution(sourceProjects, restoredProjects, clients) {
  for (const [rawKey, source] of Object.entries(sourceProjects || {})) {
    const key = canonicalProjectKey(source?.label || rawKey);
    const restored = restoredProjects?.[key];
    for (const client of clients) {
      const expectedTokens = Math.max(0, Math.round(asNumber(source?.clients?.[client])));
      const restoredTokens = Math.max(0, Math.round(asNumber(restored?.clients?.[client])));
      if (restoredTokens < expectedTokens) return true;
    }
  }
  return false;
}

function shouldPreservePeriod(periodName, existingRecord, incomingRecord) {
  if (periodName === 'allTime') return true;
  const existingDate = recordDate(existingRecord);
  const incomingDate = recordDate(incomingRecord);
  if (!existingDate || !incomingDate) return false;

  // Compare the two observations, not the time they reached the Hub. A known
  // deadline still rules out a carry-over when one producer is a legacy agent.
  const previous = existingRecord.periodWindows?.[periodName];
  const next = incomingRecord.periodWindows?.[periodName];
  // normalizePeriodWindows canonicalizes endpoints before the merge.
  if (previous && next && previous.endsAt !== next.endsAt) return false;
  const end = previous?.endsAt || next?.endsAt;
  if (end && Math.max(existingDate.getTime(), incomingDate.getTime()) >= timestampMs(end)) return false;
  if (previous && next) {
    // Across the date line different local days can end at the same instant.
    // Only two valid, conflicting calendar labels can veto a matching end.
    if (previous.key === next.key) return true;
    const validKey = key => calendarDayKey(periodName === 'month' ? `${key}-01` : key);
    return !validKey(previous.key) || !validKey(next.key);
  }
  if (periodName === 'today') return utcDayKey(existingDate) === utcDayKey(incomingDate);
  if (periodName === 'month') return utcMonthKey(existingDate) === utcMonthKey(incomingDate);
  return false;
}

function preserveUntrackedClientUsage(existingRecord, incomingRecord, trackedClients) {
  const active = new Set(trackedClients || []);
  const projectsEnabled = incomingRecord.projectsEnabled !== false;
  for (const periodName of PERIODS) {
    if (!shouldPreservePeriod(periodName, existingRecord, incomingRecord)) continue;
    const source = existingRecord.periods?.[periodName] || emptyPeriod();
    const target = incomingRecord.periods?.[periodName] || emptyPeriod();
    const restoredSessions = Object.create(null);
    const preservedClients = new Set();
    incomingRecord.periods[periodName] = target;
    for (const [client, tokens] of Object.entries(source.clients || {})) {
      if (active.has(client) || hasOwn(target.clients, client)) continue;
      const cost = source.clientCosts?.[client] || 0;
      target.totalTokens += tokens;
      target.costUsd += cost;
      target.clients[client] = tokens;
      preservedClients.add(client);
      if (cost > 0) target.clientCosts[client] = cost;
      // Global model buckets may include live clients too. Restore only this
      // client's explicit missing-price attribution, not the global bucket.
      const unpriced = Math.min(tokens, asNumber(source.clientUnpricedTokens?.[client]));
      addUnpricedTokens(target, { unpricedTokens: unpriced }, tokens);
      const modelUnpriced = Object.create(null);
      let remainingUnpriced = unpriced;
      for (const [model, count] of Object.entries(source.clientModelUnpricedTokens?.[client] || {})) {
        const retained = Math.min(remainingUnpriced, asNumber(source.clientModels?.[client]?.[model]), count);
        if (retained <= 0) continue;
        modelUnpriced[model] = retained;
        remainingUnpriced -= retained;
      }
      mergeUnpricedMaps(target, {
        clientUnpricedTokens: { [client]: unpriced },
        modelUnpricedTokens: modelUnpriced,
        clientModelUnpricedTokens: { [client]: modelUnpriced }
      });
      const cacheRead = Math.min(tokens, asNumber(source.clientCacheReads?.[client]));
      const cacheWrite = Math.min(tokens - cacheRead, asNumber(source.clientCacheWrites?.[client]));
      const output = Math.min(tokens - cacheRead - cacheWrite, asNumber(source.clientOutputs?.[client]));
      const unclassified = Math.min(
        tokens - cacheRead - cacheWrite - output,
        asNumber(source.clientUnclassifiedTokens?.[client])
      );
      target.cacheReadTokens += cacheRead;
      target.cacheWriteTokens += cacheWrite;
      target.outputTokens += output;
      target.unclassifiedTokens += unclassified;
      if (cacheRead > 0) target.clientCacheReads[client] = cacheRead;
      if (cacheWrite > 0) target.clientCacheWrites[client] = cacheWrite;
      if (output > 0) target.clientOutputs[client] = output;
      if (unclassified > 0) target.clientUnclassifiedTokens[client] = unclassified;
      if (unclassified > 0) target.capabilities.tokenComponents = false;
      addClientModelUsage(target, source, client);
      addClientSessionUsage(target, client, source.sessions, restoredSessions, projectsEnabled);
    }
    if (!projectsEnabled) continue;
    const restoredProjects = projectRollupFromSessions(restoredSessions);
    for (const [key, project] of Object.entries(restoredProjects)) addProjectInto(target.projects, key, project);
    if (
      periodName === 'allTime'
      && preservedClients.size > 0
      && (existingRecord.allTimeProjectsIncomplete === true
        || existingRecord.allTimeProjectsOmitted === true
        || existingRecord.projectsEnabled === false
        || missingProjectAttribution(source.projects, restoredProjects, preservedClients))
    ) {
      incomingRecord.allTimeProjectsIncomplete = true;
    }
  }
}

function isConfiguredLimitProvider(provider) {
  return Boolean(provider?.accountKey && provider.status !== 'notConfigured' && provider.status !== 'disabled');
}

function shouldKeepExistingGuiSecretProvider(existingProvider, incomingProvider, existingRecord, incomingRecord) {
  if (!existingProvider || !incomingProvider) return false;
  if (!GUI_SECRET_LIMIT_PROVIDERS.has(incomingProvider.provider)) return false;
  if (incomingProvider.status !== 'notConfigured') return false;
  if (!isConfiguredLimitProvider(existingProvider)) return false;
  const existingRuntime = String(existingRecord?.agentRuntime || '').trim();
  const incomingRuntime = String(incomingRecord?.agentRuntime || '').trim();
  // Managed Copilot profiles belong to the widget, even after headless usage
  // uploads replace the device-level runtime stamp. The widget can still clear
  // its own profiles explicitly.
  if (incomingProvider.provider === 'copilot' && existingProvider.sourceDetail === 'managed') {
    return incomingRuntime === 'headless-agent';
  }
  return Boolean(existingRuntime && incomingRuntime && existingRuntime !== incomingRuntime);
}

function mergeDeviceLimits(existingRecord, incomingRecord) {
  const existingLimits = normalizeLimitsSummary(existingRecord?.limits);
  const incomingLimits = normalizeLimitsSummary(incomingRecord?.limits);
  if (!incomingLimits.providers.length) return incomingLimits;

  const retainedProviders = new Set();
  // An account the incoming summary reports itself is not restored beside it.
  const incomingAccounts = new Set(incomingLimits.providers.filter(provider => provider.accountKey)
    .map(provider => `${provider.provider}:${provider.accountKey}`));
  const providers = incomingLimits.providers.flatMap((provider) => {
    if (GUI_SECRET_LIMIT_PROVIDERS.has(provider.provider) && provider.status === 'notConfigured') {
      // Several placeholders for one provider must not each restore the accounts.
      if (retainedProviders.has(provider.provider)) return [];
      const retained = existingLimits.providers.filter(existing => existing.provider === provider.provider
        && !incomingAccounts.has(`${existing.provider}:${existing.accountKey}`)
        && shouldKeepExistingGuiSecretProvider(existing, provider, existingRecord, incomingRecord));
      if (!retained.length) return provider;
      retainedProviders.add(provider.provider);
      return retained;
    }
    return provider;
  });
  // A credential-less runtime cannot revoke the signal for accounts it keeps.
  const multiAccountProviders = [...(incomingLimits.multiAccountProviders || []),
    ...(existingLimits.multiAccountProviders || []).filter(id => retainedProviders.has(id))];
  return normalizeLimitsSummary({ ...incomingLimits, multiAccountProviders, providers });
}

function mergeDeviceRecord(existing, incoming) {
  const hasExisting = existing && typeof existing === 'object';
  const hasIncomingLimits = incoming && typeof incoming === 'object' && Object.prototype.hasOwnProperty.call(incoming, 'limits');
  const hasIncomingHistory = incoming && typeof incoming === 'object' && Object.prototype.hasOwnProperty.call(incoming, 'history');
  const hasIncomingTrackedClients = hasOwn(incoming, 'trackedClients');
  const normalizedIncoming = normalizeDeviceRecord(incoming || {});
  if (!hasExisting) return normalizedIncoming;

  const normalizedExisting = normalizeDeviceRecord(existing);
  if (!hasOwn(normalizedIncoming, 'deviceKind') && hasOwn(normalizedExisting, 'deviceKind')) {
    normalizedIncoming.deviceKind = normalizedExisting.deviceKind;
  }
  if (incoming?.limitsOnly === true) {
    normalizedIncoming.periods = normalizedExisting.periods;
    normalizedIncoming.updatedAt = normalizedExisting.updatedAt;
    // Never stamp old counters with the refresh's calendar. Legacy snapshots
    // without windows still expire against their original UTC timestamp.
    if (hasOwn(normalizedExisting, 'periodWindows')) normalizedIncoming.periodWindows = normalizedExisting.periodWindows;
    else delete normalizedIncoming.periodWindows;
    // The next usage report needs the previous list to recover paged sessions
    // for clients that have since been untracked.
    if (!hasIncomingTrackedClients && hasOwn(normalizedExisting, 'trackedClients')) {
      normalizedIncoming.trackedClients = normalizedExisting.trackedClients;
    }
    delete normalizedIncoming.allTimeTokensUnavailable;
    if (normalizedExisting.allTimeTokensUnavailable === true) normalizedIncoming.allTimeTokensUnavailable = true;
    // The three attribution fields describe the usage this branch is carrying
    // forward, so they have to travel with it. Scoped to `limitsOnly` on
    // purpose: a full update from an agent too old to send them is stating that
    // it has no such data, and preserving them there would strand a permanently
    // stale diagnosis on a device that changed hands.
    if (hasOwn(normalizedExisting, 'clientStatus') && !hasOwn(normalizedIncoming, 'clientStatus')) normalizedIncoming.clientStatus = normalizedExisting.clientStatus;
    if (hasOwn(normalizedExisting, 'clientHealth') && !hasOwn(normalizedIncoming, 'clientHealth')) normalizedIncoming.clientHealth = normalizedExisting.clientHealth;
    if (hasOwn(normalizedExisting, 'wslStatus') && !hasOwn(normalizedIncoming, 'wslStatus')) normalizedIncoming.wslStatus = normalizedExisting.wslStatus;
    if (hasOwn(normalizedExisting, 'projectsEnabled')) normalizedIncoming.projectsEnabled = normalizedExisting.projectsEnabled;
    if (hasOwn(normalizedExisting, 'allTimeProjectsOmitted')) normalizedIncoming.allTimeProjectsOmitted = normalizedExisting.allTimeProjectsOmitted;
    delete normalizedIncoming.allTimeProjectsRevision;
    if (normalizedExisting.allTimeProjectsRevision) normalizedIncoming.allTimeProjectsRevision = normalizedExisting.allTimeProjectsRevision;
    if (hasOwn(normalizedExisting, 'allTimeProjectsIncomplete')) normalizedIncoming.allTimeProjectsIncomplete = normalizedExisting.allTimeProjectsIncomplete;
    if (hasOwn(normalizedExisting, 'sessionDetailsOmitted')) normalizedIncoming.sessionDetailsOmitted = normalizedExisting.sessionDetailsOmitted;
    if (hasOwn(normalizedExisting, 'periodProjectsOmitted')) normalizedIncoming.periodProjectsOmitted = normalizedExisting.periodProjectsOmitted;
    if (!hasOwn(normalizedIncoming, 'historyAvailable') && hasOwn(normalizedExisting, 'historyAvailable')) {
      normalizedIncoming.historyAvailable = normalizedExisting.historyAvailable;
    }
    if (!hasOwn(normalizedIncoming, 'syncUploadIntervalMs') && hasOwn(normalizedExisting, 'syncUploadIntervalMs')) {
      normalizedIncoming.syncUploadIntervalMs = normalizedExisting.syncUploadIntervalMs;
    }
    if (!hasOwn(normalizedIncoming, 'osVersion') && hasOwn(normalizedExisting, 'osVersion')) {
      normalizedIncoming.osVersion = normalizedExisting.osVersion;
    }
    if (!hasOwn(normalizedIncoming, 'osName') && hasOwn(normalizedExisting, 'osName')) {
      normalizedIncoming.osName = normalizedExisting.osName;
    }
  }
  if (!hasIncomingLimits) normalizedIncoming.limits = normalizedExisting.limits;
  else normalizedIncoming.limits = mergeDeviceLimits(normalizedExisting, normalizedIncoming);
  if (!hasIncomingHistory && hasOwn(normalizedExisting, 'history')) normalizedIncoming.history = normalizedExisting.history;
  const incomingHistory = normalizedIncoming.history;
  const previousHistory = normalizedExisting.history;
  if (normalizedIncoming.historyAvailable !== false && incomingHistory?.dailyTotalsOmitted > 0
    && !Array.isArray(incomingHistory.dailyTotals) && incomingHistory.dailyTotalsRevision
    && incomingHistory.dailyTotalsRevision === previousHistory?.dailyTotalsRevision
    && previousHistory.summary?.activeDaysComplete === true
    && previousHistory.dailyTotals?.length === incomingHistory.dailyTotalsOmitted) {
    const { dailyTotalsOmitted: _omitted, ...history } = incomingHistory;
    normalizedIncoming.history = {
      ...history,
      dailyTotals: previousHistory.dailyTotals,
      summary: { ...history.summary, activeDaysComplete: true }
    };
  }
  if (hasOwn(normalizedIncoming, 'history')) normalizedIncoming.history = historyWithAvailability(normalizedIncoming.history, normalizedIncoming.historyAvailable);
  if (hasIncomingTrackedClients) {
    preserveUntrackedClientUsage(normalizedExisting, normalizedIncoming, normalizedIncoming.trackedClients || []);
    if (normalizedIncoming.allTimeProjectsRevision && Object.keys(normalizedIncoming.periods.allTime.projects).length > 0) {
      // The restored Hub archive can overlap the producer's paged rollup.
      normalizedIncoming.allTimeProjectsIncomplete = true;
    }
  }
  return normalizedIncoming;
}

// Sync ingress always revokes saved text before preserving usage. A limits-only
// update may still carry a current usage snapshot, so restore just its admitted
// titles after mergeDeviceRecord has retained the previous usage counters.
function mergeSyncDeviceRecord(existing, incoming, { preserveSessionTitles = false } = {}) {
  const safeIncoming = stripSessionTextFromDeviceRecord(incoming, { preserveSessionTitles });
  const record = mergeDeviceRecord(stripSessionTextFromDeviceRecord(existing), safeIncoming);
  if (preserveSessionTitles && safeIncoming?.limitsOnly === true) {
    for (const periodName of PERIODS) {
      const period = safeIncoming[periodName] || safeIncoming.periods?.[periodName];
      for (const [key, value] of Object.entries(period?.sessions || {})) {
        if (!value?.title) continue;
        const session = normalizeSession(value, key);
        if (!session) continue;
        const retained = record.periods[periodName]?.sessions?.[sessionKey(session.client, session.sessionId)];
        if (retained) retained.title = session.title;
      }
    }
  }
  return record;
}

// History rides along only on interval-gated collector ticks, so a later
// history-less tick would otherwise blank the local snapshot (and the trends
// dashboard with it). Carry the prior snapshot's history forward when the
// incoming one omits the field — the same preservation the hub gets from
// mergeDeviceRecord, but without normalizing the snapshot's raw period shape.
function carryDeviceHistory(previous, incoming) {
  if (!incoming || typeof incoming !== 'object') return incoming;
  if (hasOwn(incoming, 'history')) return incoming;
  if (previous && typeof previous === 'object' && hasOwn(previous, 'history')) {
    return { ...incoming, history: previous.history };
  }
  return incoming;
}

// A real calendar day or nothing. This key arrives on the wire from anything that can
// ingest, and it is consumed as a lexical maximum, so shape-only matching is not
// enough twice over: an impossible day ('2026-99-99') outranks every real one forever,
// and it makes dayKeyAddDays() build an invalid Date whose toISOString() throws —
// taking down the stats read for every device on the hub. Match the whole string, then
// confirm the day survives a UTC round trip, which is what rejects '2026-02-31'.
function calendarDayKey(value) {
  const key = String(value || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return '';
  const parsed = new Date(`${key}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === key
    ? key
    : '';
}

// Could a correct clock somewhere on Earth be naming this day right now? A zone at
// offset o reads the UTC day of now+o, and every legal o sits within [-12h, +14h], so
// the answer is exactly the UTC days this 26-hour interval touches — an envelope read
// off the offset range itself, not a tolerance around a reference day. Which is why
// neither end is a reference: the ends are 26 hours apart, so a UTC-12 reader and a
// UTC+14 producer are both correct and name days two apart. Measuring ±1 day from
// either would be both too loose and too tight — at 00:30 UTC the interval covers only
// two days, and admitting the third lets a producer one day fast take the boundary and
// zero the streak of every device that is on time.
function isPlausibleProducerDay(key, nowMs) {
  return key >= utcDayKey(new Date(nowMs - 12 * 3600000))
    && key <= utcDayKey(new Date(nowMs + 14 * 3600000));
}

// History is durable device data, not live presence. Keep a stored device's
// contributions in the aggregate while it is offline; explicit device deletion
// is the boundary that removes them. Staleness still applies independently to
// live limits and expired today/month period snapshots.
//
// The aggregate's "today" is not the aggregating machine's today. Every day key in
// a History is the *producer's* local calendar day, but this runs wherever the Hub
// happens to be: a self-hosted Node hub can sit in another zone, and a Cloudflare
// Worker isolate always reads UTC. Reading the wall clock there re-keys every
// producer's day against a boundary they never used, which sorts a device's current
// day past the rolling window (dropping it from the daily tier while the monthly
// tier still counts it) or starts the streak walk on a day that holds no data.
//
// So the end key comes from the producers themselves: each one already stamps its
// local day into periodWindows.today.key, and the aggregate takes the latest one it
// was told about — the only end key that cannot cut off a device's own current day.
// A caller that knows better (a widget aggregating its own record) may pass todayKey.
//
// Two conditions narrow which producers get that vote, and each is load-bearing.
//
// Only a device that puts days into the merge may move the boundary. One that reports
// a window but contributes nothing would otherwise push the end past every real
// device's day and zero their streak — the very failure this function exists to
// prevent — so the test is that its daily tier is non-empty, not that a `history`
// field arrived. Those are far apart on the wire: coerceHistory() turns a string, an
// array, a number and `{}` alike into an empty History, so a presence check hands a
// vote to records that describe no day at all. The `=== null` test above is still
// contractual and separate: an omitted field means this tick carried no History
// update, while an explicit null is the disabled/unavailable sentinel.
//
// And only a day some correct clock could be naming right now, because the key is a
// lexical maximum and one device with a dead RTC reporting 2099 would drag the window
// there and blank every other device's daily tier. That bound never re-keys the day —
// the whole point is that no clock here can — it only rejects what no zone explains.
//
// What each producer contributes is a lower bound on its own current day, which its
// window states in one of two ways. While the window is open that day is exactly the
// reported key. Once endsAt has passed the device has rolled over to at least the day
// after, and dropping the key there rather than advancing it is not neutral: the
// fallback would re-select the very day the window just declared finished, which is
// how a UTC+14 laptop asleep across its own midnight kept feeding a live streak to a
// UTC Worker for the next fourteen hours. Advancing it also retires a dormant fleet on
// its own, since a window closed long enough ago has a successor no zone has been on
// for years, and the plausibility bound drops it.
//
// When no producer passes, nothing on the wire describes today and this machine's
// clock is all there is. That is also all a pre-periodWindows agent ever offers, so a
// fleet of those keeps the best-effort local-day behaviour it has always had.
function aggregateHistory(devices, options = {}) {
  const explicitToday = calendarDayKey(options.todayKey);
  // One instant for the whole pass. Reading the clock twice lets a local midnight fall
  // between them, which would date the fallback a day behind the expiry and
  // plausibility tests it is meant to back up.
  const now = new Date();
  const nowMs = now.getTime();
  const clockToday = localDayKey(now);
  const histories = [];
  let reportedToday = '';
  for (const record of devices) {
    const normalized = normalizeRecordHistoryFields(record);
    const allTime = record.allTime || record.periods?.allTime;
    let totalTokens = record.allTimeTokensUnavailable === true
      ? NaN : asNumber(allTime?.totalTokens ?? allTime?.total_tokens, NaN);
    // Older stored records may have defaulted a missing lifetime counter to zero.
    if (totalTokens === 0 && ['today', 'month'].some((name) => {
      const period = record[name] || record.periods?.[name];
      return asNumber(period?.totalTokens ?? period?.total_tokens) > 0;
    })) totalTokens = NaN;
    if (!hasOwn(normalized, 'history') || normalized.history === null) {
      // A legacy/history-disabled device with unknown or positive usage may own active
      // dates absent from the histories we can merge. Include an incomplete
      // sentinel so mixed-version hubs never advertise an exact lifetime count.
      if (!Number.isFinite(totalTokens) || Math.round(totalTokens) > 0) {
        histories.push({ daily: [], monthly: [], summary: { activeDaysComplete: false } });
      }
      continue;
    }
    // A confirmed zero-usage legacy record cannot own any missing active dates.
    // Missing counters or any retained history evidence still fail closed.
    const history = normalized.history;
    if (history.summary.activeDaysComplete !== true
      && totalTokens === 0
      && history.daily.length === 0 && history.monthly.length === 0
      && !history.dailyTotals?.length && !history.dailyTotalsOmitted
      && asNumber(history.summary.activeDays) === 0
      && asNumber(history.summary.totalTokens) === 0) continue;
    histories.push(normalized.history);
    if (!normalized.history.daily.length) continue;
    const reported = calendarDayKey(normalized.periodWindows?.today?.key);
    if (!reported) continue;
    const floor = isPeriodExpired(normalized, 'today', nowMs)
      ? dayKeyAddDays(reported, 1)
      : reported;
    if (floor > reportedToday && isPlausibleProducerDay(floor, nowMs)) reportedToday = floor;
  }
  return mergeHistories(histories, {
    todayKey: explicitToday || reportedToday || clockToday
  });
}

// Adds every numeric field and nested map of `source` into `target` (an
// emptyPeriod()-shaped object). Shared by device aggregation and the WSL merge so
// the two never diverge on which period fields exist.
function addPeriodInto(target, source, copyNormalizedSessions = false) {
  target.capabilities.tokenComponents = target.capabilities.tokenComponents === true
    && source.capabilities?.tokenComponents === true;
  target.capabilities.throughput = target.capabilities.throughput === true
    && source.capabilities?.throughput === true;
  target.totalTokens += source.totalTokens;
  target.costUsd += source.costUsd;
  addUnpricedTokens(target, source, source.totalTokens);
  mergeUnpricedMaps(target, source);
  target.cacheReadTokens += source.cacheReadTokens;
  target.cacheWriteTokens += source.cacheWriteTokens;
  target.outputTokens += source.outputTokens;
  target.unclassifiedTokens += source.unclassifiedTokens;
  target.timedTokens += source.timedTokens;
  target.timedOutputTokens += source.timedOutputTokens;
  target.timedDurationMs += source.timedDurationMs;
  // Absence is unknown attribution, not an exact empty map. It stays unknown
  // through partition/WSL merges and device aggregation, regardless of input order.
  if (!source.modelThroughput) delete target.modelThroughput;
  if (target.modelThroughput) {
    for (const [model, counters] of Object.entries(source.modelThroughput)) {
      const merged = target.modelThroughput[model] ||= { timedTokens: 0, timedOutputTokens: 0, timedDurationMs: 0 };
      for (const field of ['timedTokens', 'timedOutputTokens', 'timedDurationMs']) merged[field] += counters[field];
    }
  }
  for (const [client, tokens] of Object.entries(source.clients)) {
    target.clients[client] = (target.clients[client] || 0) + tokens;
    if (source.clientCacheReads?.[client]) target.clientCacheReads[client] = (target.clientCacheReads[client] || 0) + source.clientCacheReads[client];
    if (source.clientCacheWrites?.[client]) target.clientCacheWrites[client] = (target.clientCacheWrites[client] || 0) + source.clientCacheWrites[client];
    if (source.clientOutputs?.[client]) target.clientOutputs[client] = (target.clientOutputs[client] || 0) + source.clientOutputs[client];
    if (source.clientUnclassifiedTokens?.[client]) target.clientUnclassifiedTokens[client] = (target.clientUnclassifiedTokens[client] || 0) + source.clientUnclassifiedTokens[client];
  }
  for (const [client, cost] of Object.entries(source.clientCosts)) target.clientCosts[client] = (target.clientCosts[client] || 0) + cost;
  for (const [model, tokens] of Object.entries(source.models)) {
    target.models[model] = (target.models[model] || 0) + tokens;
    if (source.modelCacheReads?.[model]) target.modelCacheReads[model] = (target.modelCacheReads[model] || 0) + source.modelCacheReads[model];
    if (source.modelCacheWrites?.[model]) target.modelCacheWrites[model] = (target.modelCacheWrites[model] || 0) + source.modelCacheWrites[model];
    if (source.modelOutputs?.[model]) target.modelOutputs[model] = (target.modelOutputs[model] || 0) + source.modelOutputs[model];
    if (source.modelUnclassifiedTokens?.[model]) target.modelUnclassifiedTokens[model] = (target.modelUnclassifiedTokens[model] || 0) + source.modelUnclassifiedTokens[model];
  }
  for (const [model, cost] of Object.entries(source.modelCosts)) target.modelCosts[model] = (target.modelCosts[model] || 0) + cost;
  for (const [client, models] of Object.entries(source.clientModels)) {
    if (!target.clientModels[client]) target.clientModels[client] = {};
    for (const [model, tokens] of Object.entries(models)) {
      target.clientModels[client][model] = (target.clientModels[client][model] || 0) + tokens;
    }
  }
  for (const [client, models] of Object.entries(source.clientModelCosts)) {
    if (!target.clientModelCosts[client]) target.clientModelCosts[client] = {};
    for (const [model, cost] of Object.entries(models)) {
      target.clientModelCosts[client][model] = (target.clientModelCosts[client][model] || 0) + cost;
    }
  }
  for (const [key, project] of Object.entries(source.projects || {})) addProjectInto(target.projects, key, project);
  if (copyNormalizedSessions) {
    // Canonical rows already have the shape of a first contribution. Keep
    // the normal merge for overlapping keys and time-sensitive activity.
    for (const [key, session] of Object.entries(source.sessions)) {
      const existing = target.sessions[key];
      if (existing) {
        mergeSession(existing, session);
      } else if (session.liveActivity) {
        addSession(target, session);
      } else {
        const copy = cloneSessionForMerge(session);
        if (session.promptCache) copy.promptCache = { ...session.promptCache };
        target.sessions[key] = copy;
      }
    }
  } else {
    for (const session of Object.values(source.sessions)) addSession(target, session);
  }
  return target;
}

// Returns a fresh period that is the sum of all non-null arguments. Inputs are
// normalized first so partial shapes (e.g. a WSL bundle period) are safe.
function mergePeriods(...periods) {
  const target = emptyPeriod();
  for (const period of periods) {
    if (period) addPeriodInto(target, normalizePeriod(period));
  }
  return target;
}

// True when a device's today/month snapshot belongs to a window that has
// already ended, so it must not be summed into the live aggregate. Uses the
// device-local endsAt when present; old agents without periodWindows fall back
// to a best-effort UTC day/month comparison against the snapshot timestamp.
// allTime is cumulative and never expires.
function isPeriodExpired(record, periodName, nowMs) {
  if (periodName === 'allTime') return false;
  const endsAt = record?.periodWindows?.[periodName]?.endsAt;
  if (endsAt) {
    const endMs = timestampMs(endsAt);
    if (endMs > 0) return nowMs >= endMs;
  }
  const recordedAt = recordDate(record);
  if (!recordedAt) return false;
  const nowDate = new Date(nowMs);
  if (periodName === 'today') return utcDayKey(recordedAt) !== utcDayKey(nowDate);
  if (periodName === 'month') return utcMonthKey(recordedAt) !== utcMonthKey(nowDate);
  return false;
}

// `options.normalizeRecord` lets a caller that re-aggregates an unchanged record
// many times reuse its normalization. Whatever it returns is read, never mutated.
function aggregateDevices(devices, staleAfterMs, nowMs = Date.now(), options = {}) {
  const normalizeRecord = options.normalizeRecord || normalizeDeviceRecord;
  // The built-in normalizer has already merged each row into an empty session.
  // Custom projections only promise this for Month when they opt in.
  const canonicalSessions = normalizeRecord === normalizeDeviceRecord;
  const aggregate = { updatedAt: new Date().toISOString(), periods: {}, devices: [], projectsIncomplete: false };
  const sessionDetailsOmitted = {};
  const periodProjectsOmitted = {};
  for (const periodName of PERIODS) aggregate.periods[periodName] = emptyPeriod();
  const now = nowMs;
  for (const record of devices) {
    const normalized = normalizeRecord(record);
    const ageMs = now - Date.parse(normalized.receivedAt || normalized.updatedAt || 0);
    const deviceStaleAfterMs = staleAfterMsForSyncUpload(normalized.syncUploadIntervalMs, staleAfterMs);
    const stale = Number.isFinite(ageMs) && deviceStaleAfterMs > 0 ? ageMs > deviceStaleAfterMs : false;
    aggregate.devices.push({
      deviceId: normalized.deviceId,
      hostname: normalized.hostname,
      ...(hasOwn(normalized, 'deviceKind') ? { deviceKind: normalized.deviceKind } : {}),
      platform: normalized.platform,
      ...(hasOwn(normalized, 'osName') ? { osName: normalized.osName } : {}),
      ...(hasOwn(normalized, 'osVersion') ? { osVersion: normalized.osVersion } : {}),
      agentVersion: normalized.agentVersion,
      agentRuntime: normalized.agentRuntime,
      updatedAt: normalized.updatedAt,
      receivedAt: normalized.receivedAt,
      ageMs: Number.isFinite(ageMs) ? ageMs : null,
      stale,
      ...(hasOwn(normalized, 'trackedClients') ? { trackedClients: normalized.trackedClients } : {}),
      ...(hasOwn(normalized, 'clientStatus') ? { clientStatus: normalized.clientStatus } : {}),
      // Per device only. There is deliberately no cross-device rollup of this
      // field: `/api/public/stats` drops `devices` wholesale and spreads the rest
      // of getStats(), so a top-level summary is the one shape that would put
      // diagnostics on the unauthenticated surface.
      ...(hasOwn(normalized, 'clientHealth') ? { clientHealth: normalized.clientHealth } : {}),
      ...(hasOwn(normalized, 'wslStatus') ? { wslStatus: normalized.wslStatus } : {}),
      ...(hasOwn(normalized, 'projectsEnabled') ? { projectsEnabled: normalized.projectsEnabled } : {}),
      ...(hasOwn(normalized, 'allTimeProjectsOmitted') ? { allTimeProjectsOmitted: normalized.allTimeProjectsOmitted } : {}),
      ...(hasOwn(normalized, 'allTimeProjectsIncomplete') ? { allTimeProjectsIncomplete: normalized.allTimeProjectsIncomplete } : {}),
      ...(hasOwn(normalized, 'sessionDetailsOmitted') ? { sessionDetailsOmitted: normalized.sessionDetailsOmitted } : {}),
      ...(hasOwn(normalized, 'periodProjectsOmitted') ? { periodProjectsOmitted: normalized.periodProjectsOmitted } : {}),
      ...(hasOwn(normalized, 'syncUploadIntervalMs') ? { syncUploadIntervalMs: normalized.syncUploadIntervalMs } : {}),
      ...(hasOwn(normalized, 'periodWindows') ? { periodWindows: normalized.periodWindows } : {}),
      periods: normalized.periods,
      limits: normalized.limits
    });
    if (
      normalized.allTimeProjectsOmitted === true
      || normalized.allTimeProjectsIncomplete === true
      || (normalized.projectsEnabled === false && normalized.periods.allTime.totalTokens > 0)
    ) aggregate.projectsIncomplete = true;
    for (const [periodName, count] of Object.entries(normalized.sessionDetailsOmitted || {})) {
      if (isPeriodExpired(normalized, periodName, now)) continue;
      sessionDetailsOmitted[periodName] = (sessionDetailsOmitted[periodName] || 0) + count;
    }
    for (const [periodName, count] of Object.entries(normalized.periodProjectsOmitted || {})) {
      if (isPeriodExpired(normalized, periodName, now)) continue;
      periodProjectsOmitted[periodName] = (periodProjectsOmitted[periodName] || 0) + count;
    }
    // normalizeDeviceRecord() has already normalized each period, and
    // normalizePeriod() is idempotent (see the test that pins it), so a second
    // pass here only re-walked every session again.
    for (const periodName of PERIODS) {
      if (isPeriodExpired(normalized, periodName, now)) continue;
      addPeriodInto(aggregate.periods[periodName], normalized.periods[periodName],
        canonicalSessions || (periodName === 'month' && options.copyNormalizedMonthSessions === true));
    }
  }
  aggregate.limits = aggregateLimits(aggregate.devices, staleAfterMs, now);
  if (Object.keys(sessionDetailsOmitted).length > 0) aggregate.sessionDetailsOmitted = sessionDetailsOmitted;
  if (Object.keys(periodProjectsOmitted).length > 0) aggregate.periodProjectsOmitted = periodProjectsOmitted;
  aggregate.devices.sort((a, b) => a.deviceId.localeCompare(b.deviceId));
  for (const periodName of PERIODS) {
    aggregate.periods[periodName].totalTokens = Math.round(aggregate.periods[periodName].totalTokens);
    aggregate.periods[periodName].costUsd = Number(aggregate.periods[periodName].costUsd.toFixed(6));
    for (const [client, cost] of Object.entries(aggregate.periods[periodName].clientCosts)) {
      aggregate.periods[periodName].clientCosts[client] = Number(cost.toFixed(6));
    }
    for (const [model, cost] of Object.entries(aggregate.periods[periodName].modelCosts)) {
      aggregate.periods[periodName].modelCosts[model] = Number(cost.toFixed(6));
    }
    for (const models of Object.values(aggregate.periods[periodName].clientModelCosts)) {
      for (const [model, cost] of Object.entries(models)) {
        models[model] = Number(cost.toFixed(6));
      }
    }
    for (const project of Object.values(aggregate.periods[periodName].projects)) {
      project.costUsd = Number(project.costUsd.toFixed(6));
    }
    for (const session of Object.values(aggregate.periods[periodName].sessions)) {
      session.costUsd = Number(session.costUsd.toFixed(6));
      for (const [model, cost] of Object.entries(session.modelCosts)) {
        session.modelCosts[model] = Number(cost.toFixed(6));
      }
    }
  }
  return aggregate;
}

// Sessions re-shelled because Today did not mention them. mergeNormalizedPeriods
// uses this to renormalize only the sessions a delta actually rebuilt.
const reusedUnchangedSessions = new WeakSet();
const deltaResults = new WeakSet();
// Periods whose session records are already shells, not the anchor's records.
const shelledPeriods = new WeakSet();

// A session the fresh and anchor Today periods both omit cannot change. The deep
// walk used to allocate a new object for every nested map anyway, so a watch
// tick paid for the whole retained history. Copy the session's mutable maps so
// callers can update the published result without moving the frozen anchor.
// This avoids the recursive period walk and full normalization of old rows.
function reuseUnchangedSession(session) {
  const copy = cloneSessionForMerge(session);
  reusedUnchangedSessions.add(copy);
  delete copy.parentSessionId;
  delete copy.parentClient;
  applyParentLink(copy, session.parentSessionId ? session : {});
  if (isSessionReasoningEffortClient(session.client)) {
    const retainedAt = timestampMs(session.lastUsedAt);
    // Same branches as deltaValue's session block when fresh and anchor are both
    // absent: a missing Today row does not clear or move a retained setting.
    if (retainedAt > 0) {
      if (hasOwn(session, 'reasoningEffort')) copy.reasoningEffort = normalizeReasoningEffort(session.reasoningEffort);
      else delete copy.reasoningEffort;
    } else if (!hasOwn(session, 'reasoningEffort')) delete copy.reasoningEffort;
  }
  return copy;
}

function copyStringMap(map) {
  return map && typeof map === 'object' ? { ...map } : map;
}

function copyNullMap(map) {
  if (!map || typeof map !== 'object') return map;
  const copy = Object.create(null);
  return Object.assign(copy, map);
}

function copyNestedMap(map) {
  if (!map || typeof map !== 'object') return map;
  const copy = {};
  for (const [key, value] of Object.entries(map)) {
    copy[key] = value && typeof value === 'object' ? { ...value } : value;
  }
  return copy;
}

function copyProjects(projects) {
  const copy = Object.create(null);
  for (const [key, project] of Object.entries(projects || {})) {
    if (!project || typeof project !== 'object') continue;
    copy[key] = {
      ...project,
      clients: project.clients && typeof project.clients === 'object' ? copyNullMap(project.clients) : Object.create(null),
      ...(project.models && typeof project.models === 'object' ? { models: copyNullMap(project.models) } : {})
    };
  }
  return copy;
}

function copyThroughput(map) {
  const copy = Object.create(null);
  for (const [model, counters] of Object.entries(map)) copy[model] = { ...counters };
  return copy;
}

// Own every map addPeriodInto writes, but keep untouched session records shared
// until a caller asks for a shell. Session identity is detached by detachSessions.
function adoptNormalizedPeriod(base) {
  const period = {
    ...base,
    capabilities: {
      tokenComponents: base.capabilities?.tokenComponents === true,
      throughput: base.capabilities?.throughput === true
    },
    clients: copyStringMap(base.clients),
    clientCosts: copyStringMap(base.clientCosts),
    clientCacheReads: copyStringMap(base.clientCacheReads),
    clientCacheWrites: copyStringMap(base.clientCacheWrites),
    clientOutputs: copyStringMap(base.clientOutputs),
    clientUnclassifiedTokens: copyStringMap(base.clientUnclassifiedTokens),
    clientUnpricedTokens: copyStringMap(base.clientUnpricedTokens),
    models: copyStringMap(base.models),
    modelCosts: copyStringMap(base.modelCosts),
    modelCacheReads: copyStringMap(base.modelCacheReads),
    modelCacheWrites: copyStringMap(base.modelCacheWrites),
    modelOutputs: copyStringMap(base.modelOutputs),
    modelUnclassifiedTokens: copyStringMap(base.modelUnclassifiedTokens),
    modelUnpricedTokens: copyStringMap(base.modelUnpricedTokens),
    clientModels: copyNestedMap(base.clientModels),
    clientModelCosts: copyNestedMap(base.clientModelCosts),
    clientModelUnpricedTokens: copyNestedMap(base.clientModelUnpricedTokens),
    ...(base.modelThroughput ? { modelThroughput: copyThroughput(base.modelThroughput) } : {}),
    projects: copyProjects(base.projects),
    sessions: {}
  };
  for (const key of Object.keys(period)) if (period[key] === undefined) delete period[key];
  return period;
}

function detachSessions(sessions) {
  const copy = {};
  for (const [key, session] of Object.entries(sessions || {})) {
    copy[key] = session && typeof session === 'object' && session.client && session.sessionId
      ? reuseUnchangedSession(session)
      : session;
  }
  return copy;
}

function cloneSessionForMerge(session) {
  const copy = { ...session };
  if (sessionsWithLiveSource.has(session)) sessionsWithLiveSource.add(copy);
  if (session.models && typeof session.models === 'object') copy.models = { ...session.models };
  if (session.modelCosts && typeof session.modelCosts === 'object') copy.modelCosts = { ...session.modelCosts };
  if (session.providers && typeof session.providers === 'object') copy.providers = { ...session.providers };
  if (session.modelTokenComponents && typeof session.modelTokenComponents === 'object') {
    const components = Object.create(null);
    for (const [model, row] of Object.entries(session.modelTokenComponents)) {
      components[model] = row && typeof row === 'object' ? { ...row } : row;
    }
    copy.modelTokenComponents = components;
  }
  return copy;
}

function sessionAsMerged(session) {
  return normalizeSessionEntry(session, sessionKey(session.client, session.sessionId) || undefined);
}

const OVERLAY_NUMERIC_FIELDS = [
  'totalTokens', 'costUsd', 'unpricedTokens',
  'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'unclassifiedTokens',
  'timedTokens', 'timedOutputTokens', 'timedDurationMs'
];
const OVERLAY_MAP_FIELDS = [
  'sessions', 'clients', 'clientCosts', 'clientCacheReads', 'clientCacheWrites',
  'clientOutputs', 'clientUnclassifiedTokens', 'clientUnpricedTokens',
  'models', 'modelCosts', 'modelCacheReads', 'modelCacheWrites', 'modelOutputs',
  'modelUnclassifiedTokens', 'modelUnpricedTokens',
  'clientModels', 'clientModelCosts', 'clientModelUnpricedTokens',
  'projects', 'modelThroughput'
];

// True when addPeriodInto(base, period) can change base. A false capability
// flag clears provenance, and a missing modelThroughput map deletes the base
// map; zero counters and empty maps do not. Call this on a normalized period.
function normalizedOverlayChangesMerge(period) {
  if (!period || typeof period !== 'object') return false;
  if (OVERLAY_NUMERIC_FIELDS.some((field) => asNumber(period[field]) !== 0)) return true;
  if (OVERLAY_MAP_FIELDS.some((field) => {
    const value = period[field];
    return Boolean(value && typeof value === 'object' && Object.keys(value).length > 0);
  })) return true;
  if (period.capabilities?.tokenComponents === false || period.capabilities?.throughput === false) return true;
  if (!period.modelThroughput) return true;
  return false;
}

// `base` is already normalized. `extra` may be a raw or normalized overlay
// (WSL, Codex local ledger). The anchor's own session records are never reused
// as the published summary: a delta has already re-shelled them, and a full
// scan detaches here. The extra side is the only one passed through normalizePeriod.
function mergeNormalizedPeriods(base, extra) {
  if (!base || typeof base !== 'object') return mergePeriods(extra);
  const target = adoptNormalizedPeriod(base);
  // A delta result already re-shelled untouched sessions away from the anchor.
  // Share those shells with the summary. Cloning them again made every watch
  // tick copy the retained history twice. Sessions the delta rebuilt still have
  // to pass through normalize+mergeSession, which is what mergePeriods used to
  // do to the whole period.
  const fromDelta = deltaResults.has(base);
  const touched = [];
  if (fromDelta) {
    for (const [key, session] of Object.entries(base.sessions || {})) {
      if (!reusedUnchangedSessions.has(session)) touched.push([key, session]);
    }
  }
  if (fromDelta || shelledPeriods.has(base)) target.sessions = { ...base.sessions };
  else target.sessions = detachSessions(base.sessions);
  for (const [key, session] of touched) {
    const merged = sessionAsMerged(session);
    if (!merged) {
      delete target.sessions[key];
      continue;
    }
    const mergedKey = sessionKey(merged.client, merged.sessionId);
    if (mergedKey && mergedKey !== key) delete target.sessions[key];
    target.sessions[mergedKey || key] = merged;
  }
  if (extra && typeof extra === 'object') {
    const normalizedExtra = normalizePeriod(extra);
    if (normalizedOverlayChangesMerge(normalizedExtra)) {
      for (const session of Object.values(normalizedExtra.sessions || {})) {
        const key = sessionKey(session.client, session.sessionId);
        if (key && target.sessions[key]) target.sessions[key] = cloneSessionForMerge(target.sessions[key]);
      }
      addPeriodInto(target, normalizedExtra);
    }
  }
  shelledPeriods.add(target);
  return target;
}

const WSL_DEDUP_CLIENTS = new Set(['codex', 'antigravity']);

function subtractMapValue(map, key, amount, isCost = false) {
  if (!map || !hasOwn(map, key) || !(amount > 0)) return;
  const next = Math.max(0, asNumber(map[key]) - amount);
  if (next > (isCost ? 1e-12 : 0)) map[key] = next;
  else delete map[key];
}

function subtractNestedMapValue(outer, outerKey, innerKey, amount, isCost = false) {
  if (!outer || !hasOwn(outer, outerKey) || !(amount > 0)) return;
  const inner = outer[outerKey];
  subtractMapValue(inner, innerKey, amount, isCost);
  if (inner && Object.keys(inner).length === 0) delete outer[outerKey];
}

function subtractSessionFromPeriod(period, key, session) {
  delete period.sessions[key];
  const tokens = Math.max(0, Math.round(asNumber(session.totalTokens)));
  const cost = Math.max(0, asNumber(session.costUsd));
  const unpriced = Math.max(0, Math.round(asNumber(session.unpricedTokens)));
  const client = normalizeClientName(session.client);

  period.totalTokens = Math.max(0, asNumber(period.totalTokens) - tokens);
  period.costUsd = Math.max(0, asNumber(period.costUsd) - cost);
  if (period.costUsd < 1e-12) period.costUsd = 0;
  if (unpriced > 0) period.unpricedTokens = Math.max(0, asNumber(period.unpricedTokens) - unpriced);

  if (client) {
    subtractMapValue(period.clients, client, tokens);
    subtractMapValue(period.clientCosts, client, cost, true);
    if (unpriced > 0) subtractMapValue(period.clientUnpricedTokens, client, unpriced);
  }

  const modelEntries = Object.entries(session.models || {});
  for (const [model, modelTokensRaw] of modelEntries) {
    const modelTokens = Math.max(0, Math.round(asNumber(modelTokensRaw)));
    subtractMapValue(period.models, model, modelTokens);
    if (client) subtractNestedMapValue(period.clientModels, client, model, modelTokens);
  }
  if (unpriced > 0 && modelEntries.length === 1) {
    const onlyModel = modelEntries[0][0];
    subtractMapValue(period.modelUnpricedTokens, onlyModel, unpriced);
    if (client) subtractNestedMapValue(period.clientModelUnpricedTokens, client, onlyModel, unpriced);
  }
  for (const [model, modelCostRaw] of Object.entries(session.modelCosts || {})) {
    const modelCost = Math.max(0, asNumber(modelCostRaw));
    subtractMapValue(period.modelCosts, model, modelCost, true);
    if (client) subtractNestedMapValue(period.clientModelCosts, client, model, modelCost, true);
  }
  if (session.modelTokenComponents && typeof session.modelTokenComponents === 'object') {
    for (const [model, components] of Object.entries(session.modelTokenComponents)) {
      if (!components || typeof components !== 'object') continue;
      const cacheRead = Math.max(0, Math.round(asNumber(components.cacheReadTokens)));
      const cacheWrite = Math.max(0, Math.round(asNumber(components.cacheWriteTokens)));
      const output = Math.max(0, Math.round(asNumber(components.outputTokens)));
      const unclassified = Math.max(0, Math.round(asNumber(components.unclassifiedTokens)));
      period.cacheReadTokens = Math.max(0, asNumber(period.cacheReadTokens) - cacheRead);
      period.cacheWriteTokens = Math.max(0, asNumber(period.cacheWriteTokens) - cacheWrite);
      period.outputTokens = Math.max(0, asNumber(period.outputTokens) - output);
      period.unclassifiedTokens = Math.max(0, asNumber(period.unclassifiedTokens) - unclassified);
      if (client) {
        subtractMapValue(period.clientCacheReads, client, cacheRead);
        subtractMapValue(period.clientCacheWrites, client, cacheWrite);
        subtractMapValue(period.clientOutputs, client, output);
        subtractMapValue(period.clientUnclassifiedTokens, client, unclassified);
      }
      subtractMapValue(period.modelCacheReads, model, cacheRead);
      subtractMapValue(period.modelCacheWrites, model, cacheWrite);
      subtractMapValue(period.modelOutputs, model, output);
      subtractMapValue(period.modelUnclassifiedTokens, model, unclassified);
    }
  }
  const projectKey = session.projectId ? String(session.projectId) : '';
  if (projectKey && period.projects && hasOwn(period.projects, projectKey)) {
    const project = period.projects[projectKey];
    project.tokens = Math.max(0, asNumber(project.tokens) - tokens);
    project.costUsd = Math.max(0, asNumber(project.costUsd) - cost);
    if (project.costUsd < 1e-12) project.costUsd = 0;
    if (unpriced > 0) project.unpricedTokens = Math.max(0, asNumber(project.unpricedTokens) - unpriced);
    if (client) {
      subtractMapValue(project.clients, client, tokens);
      subtractMapValue(project.clientCosts, client, cost, true);
    }
    if (project.tokens <= 0 && project.costUsd <= 0) delete period.projects[projectKey];
  }
}

// Merge a WSL overlay period into a normalized host period without double-counting
// mirrored Codex or Antigravity sessions that share the same `(client, sessionId)`.
// Host Antigravity rows are authoritative; for Codex, the fuller observation wins so
// a continued WSL rollout retains later turns and model segments without summing twice.
function mergeWslPeriod(hostPeriod, wslPeriod) {
  if (!hostPeriod || typeof hostPeriod !== 'object') return mergePeriods(wslPeriod);
  if (!wslPeriod || typeof wslPeriod !== 'object') return mergeNormalizedPeriods(hostPeriod, wslPeriod);
  const wslNormalized = normalizePeriod(wslPeriod);
  const hostSessions = hostPeriod.sessions || {};
  const wslSessions = wslNormalized.sessions || {};
  const dropFromWsl = [];
  const dropFromHost = [];
  for (const [key, wslSession] of Object.entries(wslSessions)) {
    const client = normalizeClientName(wslSession?.client);
    if (!client || !WSL_DEDUP_CLIENTS.has(client)) continue;
    const hostSession = hostSessions[key];
    if (!hostSession) continue;
    if (client === 'antigravity') {
      dropFromWsl.push([key, wslSession]);
      continue;
    }
    const hostTokens = Math.max(0, Math.round(asNumber(hostSession.totalTokens)));
    const wslTokens = Math.max(0, Math.round(asNumber(wslSession.totalTokens)));
    if (wslTokens <= hostTokens) {
      dropFromWsl.push([key, wslSession]);
    } else {
      dropFromHost.push([key, hostSession]);
    }
  }
  if (!dropFromWsl.length && !dropFromHost.length) {
    return mergeNormalizedPeriods(hostPeriod, wslNormalized);
  }
  let adjustedHost = hostPeriod;
  if (dropFromHost.length) {
    const source = deltaResults.has(hostPeriod) ? normalizePeriod(hostPeriod) : hostPeriod;
    adjustedHost = adoptNormalizedPeriod(source);
    adjustedHost.sessions = detachSessions(source.sessions);
    for (const [key, session] of dropFromHost) {
      subtractSessionFromPeriod(adjustedHost, key, session);
    }
    shelledPeriods.add(adjustedHost);
  }
  for (const [key, session] of dropFromWsl) {
    subtractSessionFromPeriod(wslNormalized, key, session);
  }
  return mergeNormalizedPeriods(adjustedHost, wslNormalized);
}

// Exact broader-period update from a fresh --today scan. Tokens written since the
// anchor full scan belong to today AND every broader window simultaneously, and
// session logs are append-only, so base + (freshToday − anchorToday) is an
// identity, not an estimate. The anchor stops being valid once the local date
// rolls past the one it was taken on — callers must run a full scan then.
// Recurses over the union of keys so it covers every numeric field a period may
// grow (clients/models/clientModels/sessions/...) without per-field bookkeeping.
// Subtrees present only on the base are not rebuilt: unchanged sessions are
// re-shelled once with detached mutable maps.
function applyPeriodDelta(base, freshToday, anchorToday) {
  const result = deltaValue(base, freshToday, anchorToday, 'period');
  if (result && typeof result === 'object') deltaResults.add(result);
  if (result && (!base?.modelThroughput || !freshToday?.modelThroughput || !anchorToday?.modelThroughput)) {
    delete result.modelThroughput;
  }
  // Older anchors may still contain the pre-native Reasonix stats-path rows.
  // They are not authoritative session detail and must not survive a warm tick
  // merely because the aggregate totals remain valid.
  if (result && typeof result === 'object' && Object.prototype.hasOwnProperty.call(result, 'sessions')) {
    result.sessions = filterReasonixSyntheticSessions(result.sessions);
  }
  return result;
}

// A session's model and provider keys are also membership tests (e.g. plugin
// filters). Drop a withdrawn contribution only when no earlier usage remains.
// Keep explicit zero readings and leave period-wide accounting maps alone.
function removeWithdrawnSessionEntries(result, fresh, anchor) {
  let removedComponents = false;
  for (const field of ['models', 'modelCosts', 'providers']) {
    for (const id of Object.keys(anchor[field] || {})) {
      if (result[field][id] === 0 && anchor[field][id] > 0 && !hasOwn(fresh?.[field], id)) {
        delete result[field][id];
        if (field === 'models' && result.modelTokenComponents?.[id]?.totalTokens === 0) {
          delete result.modelTokenComponents[id];
          removedComponents = true;
        }
      }
    }
  }
  if (removedComponents && !Object.keys(result.modelTokenComponents).length) delete result.modelTokenComponents;
}

function deltaValue(base, fresh, anchor, key) {
  // Cache observations are snapshots, never additive accounting. Missing
  // metadata retains the base; only an explicit null clears an observation.
  if (key === 'promptCache') return fresh === undefined ? base : normalizePromptCache(fresh);
  if (key === 'latestModel') return fresh === undefined ? base : fresh;
  if (key === 'reasoningEffort') return fresh === undefined ? base : normalizeReasoningEffort(fresh);
  if (key === 'tokenComponents') {
    // A warm tick may introduce aggregate-only fallback data. Boolean
    // provenance is not arithmetically subtractable, so retain exactness only
    // while both the durable base and the fresh replacement prove it.
    return base === true && fresh === true;
  }
  if (key === 'throughput') {
    // Throughput drives a live delta, so the value being subtracted must also
    // prove its provenance. Otherwise an unavailable anchor's zero defaults
    // make the whole fresh Today snapshot look like one new delta.
    return base === true && fresh === true && anchor === true;
  }
  if (key === 'startedAt') {
    const baseMs = timestampMs(base);
    const freshMs = timestampMs(fresh);
    if (baseMs && freshMs) return baseMs <= freshMs ? base : fresh;
    return base || fresh || '';
  }
  if (key === 'lastUsedAt') {
    const baseMs = timestampMs(base);
    const freshMs = timestampMs(fresh);
    if (baseMs && freshMs) return baseMs >= freshMs ? base : fresh;
    return base || fresh || '';
  }
  if (base != null && fresh == null && anchor == null && typeof base === 'object' && !Array.isArray(base)) {
    if (key === 'session') return reuseUnchangedSession(base);
    return base;
  }
  const sample = base ?? fresh ?? anchor;
  if (typeof sample === 'number') return Math.max(0, asNumber(base) + asNumber(fresh) - asNumber(anchor));
  if (typeof sample === 'string') return base ?? fresh;
  if (sample && typeof sample === 'object') {
    const keys = fresh == null && anchor == null
      ? Object.keys(base || {})
      : new Set([...Object.keys(base || {}), ...Object.keys(fresh || {}), ...Object.keys(anchor || {})]);
    const result = Object.getPrototypeOf(sample) === null ? Object.create(null) : {};
    // Only records give their fields special merge rules. A breakdown key
    // such as models.throughput is a user-defined ID, even when it has the
    // same spelling as a capability or session field.
    const isSession = key === 'session';
    const useFieldRules = key === 'period' || key === 'capabilities' || isSession;
    for (const childKey of keys) {
      result[childKey] = deltaValue(
        base ? base[childKey] : undefined,
        fresh ? fresh[childKey] : undefined,
        anchor ? anchor[childKey] : undefined,
        useFieldRules ? childKey : key === 'sessions' ? 'session' : undefined
      );
    }
    // A parent ID and its client namespace are one relationship fact. Keep
    // the base pair intact; the collector's fresh-link gate decides whether
    // to replace it. Field-wise fallback can invent a cross-provider parent.
    if (isSession) {
      // Component coverage is optional. A mixed legacy/partial anchor cannot
      // establish the per-model delta; do not subtract a missing reading as zero.
      if (result.modelTokenComponents && (asNumber(fresh?.totalTokens) > 0 || asNumber(anchor?.totalTokens) > 0)) {
        const complete = [base, fresh, anchor].every(session => !session || asNumber(session.totalTokens) === 0
          || Object.entries(session.models || {}).every(([model, tokens]) => tokens === 0
            || session.modelTokenComponents?.[model]?.totalTokens === tokens));
        const models = new Set([base, fresh, anchor].flatMap(session => Object.keys(session?.modelTokenComponents || {})));
        const exact = complete && [...models].every(model =>
          ['totalTokens', 'inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens'].every(field =>
            (base?.modelTokenComponents?.[model]?.[field] || 0)
            + (fresh?.modelTokenComponents?.[model]?.[field] || 0)
            - (anchor?.modelTokenComponents?.[model]?.[field] || 0) >= 0));
        const components = exact && normalizeSessionModelComponents(result.modelTokenComponents, result,
          model => normalizeModelNameForClient(model, result.client));
        if (components) result.modelTokenComponents = components;
        else delete result.modelTokenComponents;
      }

      if (anchor) removeWithdrawnSessionEntries(result, fresh, anchor);
      delete result.parentSessionId;
      delete result.parentClient;
      delete result.t3ParentLink;
      applyParentLink(result, base?.parentSessionId ? base : fresh || {});
      // Likewise a delegating thread belongs to the App identity it came with.
      if (base?.t3ThreadId && !base.t3ParentThreadId && fresh?.t3ThreadId !== base.t3ThreadId) delete result.t3ParentThreadId;
      const freshModelAt = timestampMs(fresh?.lastUsedAt);
      const retainedModelAt = timestampMs(base?.lastUsedAt);
      if (freshModelAt < retainedModelAt) {
        if (hasOwn(base || {}, 'latestModel')) result.latestModel = base.latestModel;
        else delete result.latestModel;
      } else if (!hasOwn(fresh || {}, 'latestModel') && freshModelAt > retainedModelAt) result.latestModel = null;
      // Compare before lastUsedAt is projected to the maximum: a missing
      // setting preserves only the same observation, never a newer turn.
      if (isSessionReasoningEffortClient(sample.client)) {
        const freshAt = timestampMs(fresh?.lastUsedAt);
        const retainedAt = timestampMs(base?.lastUsedAt);
        if (freshAt < retainedAt) {
          if (hasOwn(base || {}, 'reasoningEffort')) result.reasoningEffort = normalizeReasoningEffort(base.reasoningEffort);
          else delete result.reasoningEffort;
        } else if (!hasOwn(fresh || {}, 'reasoningEffort')) {
          if (freshAt > retainedAt) result.reasoningEffort = null;
          else if (!hasOwn(base || {}, 'reasoningEffort')) delete result.reasoningEffort;
        }
      }
    }
    return result;
  }
  return base ?? fresh;
}

module.exports = {
  PERIODS,
  inferredWorkBuddyParent,
  copyParentProvenance,
  UNATTRIBUTED_USAGE_CLIENT,
  addPeriodInto,
  isPeriodExpired,
  aggregateDevices,
  aggregateHistory,
  applyPeriodDelta,
  applyProjectRollups,
  canonicalProjectKey,
  carryDeviceHistory,
  restoreDeviceHistory,
  emptyPeriod,
  extractUsageBundleFromTokscale,
  extractUsageFromTokscale,
  mergeDeviceRecord,
  mergeNormalizedPeriods,
  mergeWslPeriod,
  mergeSyncDeviceRecord,
  mergePeriods,
  normalizeClientName,
  normalizeModelName,
  normalizeModelNameForClient,
  normalizeLatestModel,
  normalizeDeviceRecord,
  normalizeFixedRangeSessionEntry,
  normalizePeriod,
  normalizeProjectEntry,
  normalizeSessionEntry,
  normalizeSessionId,
  projectRollupFromSessions,
  stripSessionTextFromDeviceRecord,
  stripSessionTextFromPeriod
};
