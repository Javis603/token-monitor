// @ts-check
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { customPricingPath } = require('./tokscaleConfig');
const { catalogRevision } = require('./pricingCatalog');
const { readJson } = require('./config');
const { normalizeClientsCsv } = require('./clientTracking');
const { clientSourceRoots } = require('./clientSources');
const { tokscalePackageNameForPlatform } = require('./tokscalePlatform');
const { customScanPathsFingerprint } = require('./customScanPaths');
const { mergeNormalizedPeriods } = require('./usage');
const { localDayKey, parseGraphResult, normalizeHistory } = require('./history');
const { graphFromDailyHistoryArchive, readDailyHistoryArchive } = require('./dailyHistoryArchive');
const { discoverAntigravityAcpPaths } = require('./providers/antigravity/acpPaths');
const { normalizeReasoningEffort, isSessionReasoningEffortClient } = require('./sessionLive');
const { catpawSourcesFingerprint } = require('./providers/catpaw/paths');

/** @param {string} p */
function toUnpackedPath(p) {
  // electron-builder asarUnpack stores real files at .../app.asar.unpacked/...
  // require.resolve() returns the .../app.asar/... path, which spawn() can't read.
  const asarSeg = `${path.sep}app.asar${path.sep}`;
  return p && p.includes(asarSeg) ? p.replace(asarSeg, `${path.sep}app.asar.unpacked${path.sep}`) : p;
}

const TOKSCALE_BIN_JS = toUnpackedPath(require.resolve('tokscale/bin.js'));

function bundledPackageCandidates() {
  const primary = tokscalePackageNameForPlatform();
  if (primary) return [primary];
  if (process.platform === 'linux') {
    if (process.arch === 'arm64') return ['@tokscale/cli-linux-arm64-gnu', '@tokscale/cli-linux-arm64-musl'];
    if (process.arch === 'x64') return ['@tokscale/cli-linux-x64-gnu', '@tokscale/cli-linux-x64-musl'];
  }
  return [];
}

function locateBundledBinary() {
  const binaryName = process.platform === 'win32' ? 'tokscale.exe' : 'tokscale';
  for (const pkg of bundledPackageCandidates()) {
    try {
      const pkgPath = require.resolve(`${pkg}/package.json`);
      const binPath = toUnpackedPath(path.join(path.dirname(pkgPath), 'bin', binaryName));
      const pkgJson = readJson(pkgPath, null) || {};
      if (fs.existsSync(binPath)) {
        return { source: 'bundled', path: binPath, version: String(pkgJson.version || '0.0.0'), packageName: pkg };
      }
    } catch (_) {}
  }
  return null;
}

// The bundled binary is the only native candidate: packaging swaps the pinned
// fork build into @tokscale/cli-<platform>, and an upstream npm build would
// silently drop the downstream session/workspace report grouping. A
// `current.json` pointer left behind by the retired npm updater is ignored.
function resolvePlatformBinary() {
  return locateBundledBinary() || { source: 'shim', path: TOKSCALE_BIN_JS, version: null };
}

// Declared app build metadata, not verification of the executable's bytes.
function readTokscaleBundledBuild(manifest = readJson(path.join(__dirname, '../../scripts/vendor/tokscale.json'), null)) {
  if (!manifest || ![undefined, null, 'override'].includes(manifest.mode)) return null;
  if (typeof manifest.commit !== 'string' || !/^[0-9a-f]{40}$/i.test(manifest.commit)) return null;
  if (typeof manifest.releaseTag !== 'string' || !manifest.releaseTag) return null;
  return { releaseTag: manifest.releaseTag, commit: manifest.commit };
}

function getTokscaleStatus() {
  if (bundledPackageCandidates().length === 0) return { supported: false };
  const current = resolvePlatformBinary();
  return {
    supported: true,
    current: { source: current.source, version: current.version, path: current.path },
    bundledBuild: readTokscaleBundledBuild()
  };
}

const TOKSCALE_BLANK_SENSITIVE_ENV_KEYS = Object.freeze([
  'XDG_DATA_HOME',
  'XDG_CONFIG_HOME',
  'TOKSCALE_HEADLESS_DIR'
]);

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {string} [platform]
 */
function tokscaleEnvWithBlanksDropped(env, platform = process.platform) {
  const caseInsensitive = platform === 'win32';
  /** @param {string} key */
  const namesFor = (key) => {
    if (!caseInsensitive) return Object.prototype.hasOwnProperty.call(env, key) ? [key] : [];
    const lowered = key.toLowerCase();
    return Object.keys(env).filter((name) => name.toLowerCase() === lowered);
  };
  /** @type {NodeJS.ProcessEnv | null} */
  let dropped = null;
  for (const key of TOKSCALE_BLANK_SENSITIVE_ENV_KEYS) {
    for (const name of namesFor(key)) {
      const value = env[name];
      if (typeof value !== 'string' || value.trim()) continue;
      if (!dropped) dropped = { ...env };
      delete dropped[name];
    }
  }
  return dropped || env;
}

const NATIVE_RANGE_NAMES = Object.freeze(['yesterday', 'week', 'last7', 'last30']);
const NATIVE_RANGE_PAST_DAYS = 29;

/**
 * @param {string} key
 * @param {number} delta
 */
function dayKeyAddDays(key, delta) {
  const date = new Date(`${key}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

/**
 * First day of a native range ending today. `weekStartsOn` is 0 (Sunday) to 6.
 * @param {string} name
 * @param {string} todayKey
 * @param {number} [weekStartsOn]
 */
function nativeRangeStart(name, todayKey, weekStartsOn = 1) {
  if (name === 'yesterday') return dayKeyAddDays(todayKey, -1);
  if (name === 'last7') return dayKeyAddDays(todayKey, -6);
  if (name === 'last30') return dayKeyAddDays(todayKey, -29);
  const weekday = new Date(`${todayKey}T00:00:00Z`).getUTCDay();
  return dayKeyAddDays(todayKey, -((weekday - weekStartsOn + 7) % 7));
}

/**
 * @param {any} saved
 * @param {string} todayKey
 * @param {number} weekStartsOn
 */
function matchingNativePastRanges(saved, todayKey, weekStartsOn) {
  if (saved?.todayKey !== todayKey || saved.weekStartsOn !== weekStartsOn) return null;
  return NATIVE_RANGE_NAMES.every((name) =>
    saved.periods?.[name] && typeof saved.periods[name] === 'object'
    && saved.starts?.[name] === nativeRangeStart(name, todayKey, weekStartsOn)
  ) ? saved : null;
}

const localTodayKey = localDayKey;

function collectionCalendarKey(now = new Date()) {
  return `${Intl.DateTimeFormat().resolvedOptions().timeZone}|${now.getTimezoneOffset()}`;
}

function computePeriodWindows(now = new Date()) {
  const startOfNextDay = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0);
  const startOfNextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1, 0, 0, 0, 0);
  const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  let timeZone = '';
  try { timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (_) {}
  return {
    ...(timeZone ? { timeZone } : {}),
    today: { key: localTodayKey(now), endsAt: startOfNextDay.toISOString() },
    month: { key: monthKey, endsAt: startOfNextMonth.toISOString() }
  };
}

/**
 * @param {any} period
 * @param {string} client
 * @param {string} sessionId
 */
function sessionHasPeriodUsage(period, client, sessionId) {
  return Number(period?.sessions?.[`${client}:${sessionId}`]?.totalTokens) > 0;
}

/**
 * @param {any} today
 * @param {Record<string, any>} periods
 * @param {Record<string, any>} [titleMetadata]
 */
function propagateTodayProjects(today, periods, titleMetadata = {}) {
  for (const [key, session] of Object.entries(today?.sessions || {})) {
    if (!session) continue;
    for (const [periodName, period] of Object.entries(periods)) {
      const target = period?.sessions?.[key];
      if (!target) continue;
      const sources = titleMetadata.catalogProjects?.[periodName];
      const owned = Boolean(sources?.[key] && target.projectId === sources[key]);
      const meta = titleMetadata.metadataCache?.get(key);
      if (titleMetadata.projectsFromToday || (session.projectId && (!target.projectId || owned)) || (owned && meta?.catalogProjectResolved)) {
        if (session.projectId) {
          target.projectId = session.projectId;
          target.projectLabel = session.projectLabel;
        } else {
          delete target.projectId;
          delete target.projectLabel;
        }
        if (sources) {
          if (titleMetadata.catalogProjects.today?.[key]) sources[key] = session.projectId;
          else delete sources[key];
        }
      }
      if (session.title) target.title = session.title;
      else if (titleMetadata.scanTitleClears?.has(key)) delete target.title;
      else if (titleMetadata.invalidatedTitleKeys?.has(key) && target.title === titleMetadata.t3Titles?.[key]) delete target.title;
      if (session.sessionKind && !target.sessionKind) target.sessionKind = session.sessionKind;
      if (session.nativeSessionId) target.nativeSessionId = session.nativeSessionId;
      if (session.t3ThreadId && !target.t3ParentLink) target.t3ThreadId = session.t3ThreadId;
      const parentClient = session.parentClient || session.client;
      const targetParentClient = target.parentClient || target.client;
      if (session.parentSessionId && ((target.t3ParentLink && !session.t3ParentLink
        && (parentClient === targetParentClient && session.parentSessionId === target.parentSessionId
          || sessionHasPeriodUsage(period, parentClient, session.parentSessionId)
          || !sessionHasPeriodUsage(period, targetParentClient, target.parentSessionId)))
        || ((session.parentSessionId !== target.parentSessionId || parentClient !== targetParentClient)
          && (!target.parentSessionId || (!sessionHasPeriodUsage(period, targetParentClient, target.parentSessionId)
            && sessionHasPeriodUsage(period, parentClient, session.parentSessionId)))))) {
        target.parentSessionId = session.parentSessionId;
        if (session.t3ParentLink) target.t3ParentLink = true;
        else delete target.t3ParentLink;
        if (parentClient !== target.client) target.parentClient = parentClient;
        else delete target.parentClient;
      }
      target.contextWindow = Number(session.contextWindow) || 0;
      target.contextTokens = Number(session.contextTokens) || 0;
      if (Object.prototype.hasOwnProperty.call(session, 'promptCache')) {
        target.promptCache = session.promptCache;
      }
      if ((Date.parse(session.lastUsedAt) || 0) >= (Date.parse(target.lastUsedAt) || 0)) {
        if (Object.prototype.hasOwnProperty.call(session, 'latestModel')) target.latestModel = session.latestModel;
        else if (Date.parse(session.lastUsedAt) > Date.parse(target.lastUsedAt)) target.latestModel = null;
      }
      if (isSessionReasoningEffortClient(session.client)) {
        const freshAt = Date.parse(session.lastUsedAt) || 0;
        const retainedAt = Date.parse(target.lastUsedAt) || 0;
        if (freshAt >= retainedAt && Object.prototype.hasOwnProperty.call(session, 'reasoningEffort')) {
          target.reasoningEffort = normalizeReasoningEffort(session.reasoningEffort);
        } else if (freshAt > retainedAt) target.reasoningEffort = null;
      }
      if (session.turnEnded === true || session.turnEnded === false) {
        target.turnEnded = session.turnEnded;
      } else {
        delete target.turnEnded;
      }
      if (session.client === 'codex' && typeof session.waitingForInput === 'boolean') {
        target.waitingForInput = session.waitingForInput;
      }
      if (session.startedAt && (!target.startedAt || Date.parse(session.startedAt) < Date.parse(target.startedAt))) {
        target.startedAt = session.startedAt;
      }
      if (session.lastUsedAt && (!target.lastUsedAt || Date.parse(session.lastUsedAt) > Date.parse(target.lastUsedAt))) {
        target.lastUsedAt = session.lastUsedAt;
      }
    }
  }
}

const PAST_DAY_IDENTITY_FIELDS = Object.freeze([
  'title', 'projectId', 'projectLabel', 'sessionKind', 'nativeSessionId', 't3ThreadId', 'parentSessionId', 'parentClient', 't3ParentLink'
]);

/**
 * @param {any} source
 * @param {Record<string, any>} periods
 * @param {Record<string, any>} [titleMetadata]
 */
function propagateIdentity(source, periods, titleMetadata) {
  const scratch = Object.fromEntries(Object.entries(periods).map(([name, period]) => [name, {
    ...period,
    sessions: Object.fromEntries(Object.entries(period?.sessions || {}).map(([key, row]) => [key, row && { ...row }]))
  }]));
  propagateTodayProjects(source, scratch, titleMetadata);
  for (const [name, period] of Object.entries(periods)) {
    for (const [key, row] of Object.entries(period?.sessions || {})) {
      const next = scratch[name].sessions[key];
      if (!row || !next) continue;
      for (const field of PAST_DAY_IDENTITY_FIELDS) {
        if (next[field] === undefined) delete row[field];
        else row[field] = next[field];
      }
    }
  }
}

/** @param {any} period */
function periodHasUsage(period) {
  if (!period) return false;
  return Number(period.totalTokens || 0) > 0
    || Number(period.costUsd || 0) > 0
    || Object.keys(period.sessions || {}).length > 0;
}

/**
 * @param {any} pastRanges
 * @param {any} today
 * @param {{ allTimeSince?: string, wslAllTime?: any, codexDotsUsage?: boolean, titleMetadata?: Record<string, any> }} options
 */
function composeNativeRanges(pastRanges, today, { allTimeSince, wslAllTime, codexDotsUsage, titleMetadata = {} }) {
  if (!pastRanges || String(allTimeSince) > pastRanges.starts.last30
    || periodHasUsage(wslAllTime) || codexDotsUsage) return null;
  /** @type {Record<string, any>} */
  const nativeRanges = {};
  /** @type {Record<string, { start: string, end: string }>} */
  const nativeRangeWindows = {};
  for (const name of NATIVE_RANGE_NAMES) {
    const start = pastRanges.starts[name];
    const past = pastRanges.periods[name];
    const end = name === 'yesterday' ? start : pastRanges.todayKey;
    nativeRanges[name] = name === 'yesterday'
      ? { ...past, sessions: Object.fromEntries(Object.entries(past.sessions || {}).map(([key, row]) => [key, row && { ...row }])) }
      : mergeNormalizedPeriods(past, today);
    nativeRangeWindows[name] = { start, end };
  }
  const { yesterday, ...current } = nativeRanges;
  propagateTodayProjects(today, current, titleMetadata);
  propagateIdentity(today, { yesterday }, titleMetadata);
  return { nativeRanges, nativeRangeWindows };
}

const HISTORY_CAP_DAYS = 370;

/**
 * @param {any} graph
 * @param {{ capDays?: number, todayKey?: string, complete?: boolean }} options
 */
function historyFromArchiveGraph(graph, { capDays, todayKey, complete }) {
  const history = normalizeHistory(parseGraphResult(graph), { capDays, todayKey });
  if (!complete) history.summary.activeDaysComplete = false;
  return history.daily.length || history.monthly.length ? history : null;
}

/**
 * @param {{ timeZone?: string, todayKey?: string, capDays?: number, [key: string]: any }} [options]
 */
function archivedHistory({ timeZone, todayKey, capDays = HISTORY_CAP_DAYS, ...archiveOptions } = {}) {
  const archive = readDailyHistoryArchive({ ...archiveOptions, timeZone });
  const graph = graphFromDailyHistoryArchive([], archive, { timeZone, todayKey });
  return historyFromArchiveGraph(graph, { capDays, todayKey, complete: false });
}

/**
 * @param {{ pricingPath?: string, binaryRevision?: string, [key: string]: any }} [options]
 */
function pricingFingerprint(options = {}) {
  const pricingPath = options.pricingPath || customPricingPath({
    env: tokscaleEnvWithBlanksDropped(process.env)
  });
  const hash = createHash('sha256');
  hash.update(JSON.stringify(catalogRevision({ env: tokscaleEnvWithBlanksDropped(process.env) })));
  hash.update(pricingPath);
  try { hash.update(fs.readFileSync(pricingPath)); }
  catch (error) { hash.update(`|file:${/** @type {NodeJS.ErrnoException} */ (error).code || 'unreadable'}`); }
  if (options.binaryRevision !== undefined) {
    hash.update(`|binary:${options.binaryRevision}`);
  } else {
    const binary = resolvePlatformBinary();
    hash.update(JSON.stringify([binary.source, binary.path, binary.version, readTokscaleBundledBuild()]));
    try {
      const stat = fs.statSync(binary.path);
      hash.update(JSON.stringify([stat.size, stat.mtimeMs, stat.ctimeMs]));
    } catch (_) { hash.update('|binary:missing'); }
  }
  return hash.digest('hex');
}

/**
 * @param {string} normalizedClients
 * @param {Record<string, any>} options
 */
function antigravityAcpScanPaths(normalizedClients, options) {
  return normalizedClients.split(',').includes('antigravity')
    ? discoverAntigravityAcpPaths({ ...options, env: options.env || options.sessionMetadataDeps?.env })
    : [];
}

/**
 * @param {string} normalizedClients
 * @param {Record<string, any>} options
 * @param {string[]} [acpPaths]
 */
function scanSourceFingerprint(normalizedClients, options, acpPaths = antigravityAcpScanPaths(normalizedClients, options)) {
  const catpawRevision = catpawSourcesFingerprint(normalizedClients, options);
  return (catpawRevision ? `|catpaw:${catpawRevision}` : '')
    + (acpPaths.length ? `|antigravityAcp:${JSON.stringify(acpPaths)}` : '');
}

/**
 * @param {string} clientsCsv
 * @param {string} allTimeSince
 * @param {boolean} [projectsEnabled]
 * @param {any} [customScanPaths]
 * @param {string} [pricingRevision]
 * @param {Record<string, any>} [sourceOptions]
 * @param {string} [sourceRevision]
 */
function configFingerprint(clientsCsv, allTimeSince, projectsEnabled = true, customScanPaths = null, pricingRevision = pricingFingerprint(), sourceOptions = {}, sourceRevision = scanSourceFingerprint(normalizeClientsCsv(clientsCsv), sourceOptions)) {
  const roots = /** @param {string} client */ (client) => /** @type {Record<string, Array<{ dir: string }>>} */ (clientSourceRoots(client, sourceOptions));
  const qoderCnProjectsPart = normalizeClientsCsv(clientsCsv).split(',').includes('qodercn')
    ? `|qodercnProjects:${roots('qodercn').qodercn[0].dir}` : '';
  const qoderPart = normalizeClientsCsv(clientsCsv).split(',').includes('qoder')
    ? `|qoder:${roots('qoder').qoder[0].dir}` : '';
  const scanKey = customScanPathsFingerprint(customScanPaths);
  const scanPart = scanKey ? `|scan:${scanKey}` : '';
  return `${normalizeClientsCsv(clientsCsv)}|${allTimeSince}|projects:${projectsEnabled !== false ? 'on' : 'off'}${qoderCnProjectsPart}${qoderPart}${scanPart}${sourceRevision}|pricing:${pricingRevision}`;
}

/**
 * @param {any} saved
 * @param {Record<string, any>} [options]
 */
function collectorAnchorTrust(saved, options = {}) {
  const { clients = '', allTimeSince = '', projectsEnabled = true, customScanPaths = null, now = new Date() } = options;
  if (!saved || typeof saved.dateKey !== 'string') return null;
  const todayKey = localTodayKey(now);
  if (saved.dateKey !== todayKey && !(options.allowEarlierDay === true && saved.dateKey < todayKey)) return null;
  if (saved.calendarKey !== collectionCalendarKey(now)) return null;
  if (!saved.today || !saved.month || !saved.allTime) return null;
  if (Object.keys(saved.catalogProjects || {}).length && !saved.catalogProjects.today) return null;
  if (normalizeClientsCsv(clients).split(',').includes('cursor') && saved.cursorAutoModelVersion !== 1) return null;
  /** @param {string} revision */
  const fingerprintAt = (revision) => configFingerprint(clients, allTimeSince, projectsEnabled, customScanPaths, revision, options);
  if (saved.configFingerprint !== fingerprintAt(options.pricingRevision ?? pricingFingerprint(options))) {
    if (options.allowRepricing !== true) return null;
    const anchorPricing = /\|pricing:([0-9a-f]+)$/.exec(String(saved.configFingerprint || ''))?.[1];
    if (!anchorPricing || saved.configFingerprint !== fingerprintAt(anchorPricing)) return null;
  }
  const parsed = Date.parse(saved.fullScanAt || '');
  const capturedAtMs = Number.isFinite(parsed) && parsed <= now.getTime() ? parsed : null;
  return { capturedAtMs };
}

module.exports = {
  HISTORY_CAP_DAYS,
  NATIVE_RANGE_NAMES,
  NATIVE_RANGE_PAST_DAYS,
  PAST_DAY_IDENTITY_FIELDS,
  TOKSCALE_BIN_JS,
  TOKSCALE_BLANK_SENSITIVE_ENV_KEYS,
  antigravityAcpScanPaths,
  archivedHistory,
  bundledPackageCandidates,
  collectionCalendarKey,
  collectorAnchorTrust,
  composeNativeRanges,
  computePeriodWindows,
  configFingerprint,
  dayKeyAddDays,
  getTokscaleStatus,
  historyFromArchiveGraph,
  localTodayKey,
  locateBundledBinary,
  matchingNativePastRanges,
  nativeRangeStart,
  periodHasUsage,
  pricingFingerprint,
  propagateIdentity,
  propagateTodayProjects,
  readTokscaleBundledBuild,
  resolvePlatformBinary,
  scanSourceFingerprint,
  sessionHasPeriodUsage,
  toUnpackedPath,
  tokscaleEnvWithBlanksDropped
};
