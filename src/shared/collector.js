'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { customPricingPath, tokscaleConfigDir } = require('./tokscaleConfig');
const { catalogRevision, createPricingCatalogRefresher } = require('./pricingCatalog');
const { senpiWatchSources } = require('./providers/senpi/paths');
const { abortReason, throwIfAborted } = require('./abortSignal');
const { readJson, sharedDataDir } = require('./config');
const { appVersion } = require('./appVersion');
const { normalizeClientsCsv } = require('./clientTracking');
const { FORK_ONLY_CLIENT_IDS } = require('./clientCatalog');
const { canonicalWatchPath, cherryStudioTranscriptRoots, clientSourceRoots, copilotExporterWatch } = require('./clientSources');
const { clientDiagnosticRoots, clientSourceChecks, visibleDiagnosticRoots } = require('./clientSourceObservations');
const {
  CLIENT_HEALTH_VERSION,
  MAX_DIAGNOSTICS_PER_CLIENT,
  deriveClientOverall
} = require('./clientHealth');
const { tokscalePackageNameForPlatform } = require('./tokscalePlatform');
const {
  createTokscaleCapabilityResolver, filterSupportedClients, parseRejectedClientCapabilities
} = require('./tokscaleCapabilities');
const { normalizeCustomScanPaths, customScanPathsFingerprint, tokscaleExtraDirsEnv } = require('./customScanPaths');
const { TOKSCALE_CLIENT_ALIASES, tokscaleScanClientIds } = require('./tokscaleClientMapping');
const {
  applyPeriodDelta,
  emptyPeriod,
  extractUsageBundleFromTokscale,
  mergeNormalizedPeriods,
  mergePeriods,
  normalizeClientName,
  normalizePeriod,
  normalizeSessionEntry,
  SESSION_ENTRY_T3,
  UNATTRIBUTED_USAGE_CLIENT
} = require('./usage');
const { collectWslUsage: collectWslUsageImpl, emptyWslBundle, probeWslState: probeWslStateImpl } = require('./wslUsage');
const { createWatcherHost } = require('./watcherHost');
const { createWatchBatch } = require('./usage/watchBatch');
const {
  openWatch,
  watcherOptions,
  watchIgnoreMatcher,
  clientWatchCandidates,
  selfSyncSourceRootsForClients,
  antigravityMetadataWatchSources,
  qoderMigrationWatchSources,
  watchClientRootsForClients,
  watchPathsForClients,
  watchAttributionRootsForClients,
  clientsForWatchPath,
  isCodexHome,
  isSelfWatchSqliteSidecarEvent,
  SELF_SYNCED_CLIENTS,
  resolveWatchUsePolling,
  watchPollingForbidden,
  WATCH_DESCRIPTOR_ERROR_CODES,
  WATCH_POLLING_ENTRY_LIMIT,
  WATCH_POLLING_LIMIT_CODE,
  WATCH_POLLING_UNAVAILABLE_CODE,
  WATCH_REFUSAL_CODES
} = require('./watchPolicy');
const { createSessionActivityScheduler } = require('./sessionActivityScheduler');
const { activityWatchSources, activityClientsForPath, comparablePath } = require('./sessionActivityWatch');
const { readT3AntigravityContextStamp } = require('./t3/sessionMetadata');
const {
  NATIVE_RANGE_NAMES, nativeRangeStart, nativeRangePastDays, planScanWindows, readScanWindows
} = require('./usage/scanWindows');
const { localDayKey, parseGraphResult, normalizeHistory, mergeHistories, mergeDailyMaps } = require('./history');
const {
  graphFromDailyHistoryArchive, readDailyHistoryArchive, retainDailyHistory, retainLiveDailyHistory
} = require('./dailyHistoryArchive');
const { liveScanEnvironment, spawnTokscaleJson, spawnTokscaleHelp, TOKSCALE_CAPABILITY_PROBE_TIMEOUT_MS } = require('./tokscaleProcess');
const { ampCliAvailable, syncAmp } = require('./providers/amp/selfSync');
const { antigravityDataPresent, createAntigravitySelfSync } = require('./providers/antigravity/selfSync');
const { readRecentTurns: readRecentAntigravityTurns } = require('./providers/antigravity/sessionMetadata');
const { ANTIGRAVITY_ACP_SOURCE_ID, discoverAntigravityAcpPaths, orcaUserDataDirs } = require('./providers/antigravity/acpPaths');
const { withCursorLifecycle } = require('./providers/cursor/lifecycle');
const { createCursorSelfSync } = require('./providers/cursor/selfSync');
const { createCursorUsageSource, snapshotUsageKey } = require('./providers/cursor/usageSource');
const { isCursorDesktopStateWrite } = require('./providers/cursor/desktopState');
const {
  applySessionMetadata,
  applyT3SessionParents,
  applySessionIdentities,
  applyTokscaleSessionMetadata,
  projectIdentity,
  projectPathFromJsonl,
  sessionMetadataMap
} = require('./sessionMetadata');
const { kimiWorkSessionsRoots } = require('./providers/kimi/sessionMetadata');
const { activityBaseline } = require('./usage/activityBaseline');
const { sessionActivityProvidersFor, refreshSessionActivity } = require('./sessionActivityRegistry');
const { isSessionActivityClient } = require('./sessionActivityProviders');
const { normalizeReasoningEffort, isSessionReasoningEffortClient } = require('./sessionLive');
const { readT3Activities } = require('./t3/sessionActivity');
const { revokeT3SessionLinks, supportsT3SessionClient } = require('./t3/sessionIdentity');
const { createProcessStartBatch } = require('./processStarts');
const { catpawSourcesFingerprint } = require('./providers/catpaw/paths');
const { readLocalUsageView, resolveLocalUsagePricing } = require('./providers/codex/localUsage');
const { createLocalUsageSource } = require('./providers/codex/localUsageSource');
const { hostOsInfo, normalizeOsInfo } = require('./osVersion');
const { hostDeviceKind } = require('./deviceHardware');
const {
  clampTimerDelayMs,
  createSelfSyncThrottle,
  createSourceSyncQueue,
  mergeSelfSyncSelection,
  selfSyncSelected,
  SELF_SYNC_KINDS
} = require('./selfSyncThrottle');
const {
  LIMITS_RESET_BOUNDARY_MAX_TIMER_MS,
  nextLimitsResetBoundary,
  pruneAttemptedResetBoundaries
} = require('./limits/resetBoundary');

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
      const pkgJson = readJson(pkgPath, {});
      if (fs.existsSync(binPath)) {
        return { source: 'bundled', path: binPath, version: String(pkgJson.version || '0.0.0'), packageName: pkg };
      }
    } catch (_) {}
  }
  return null;
}

// Set only by the installed CLI after the scanner checksum gate.
let agentScanner;
function useAgentScanner(binPath) {
  agentScanner = { source: 'bundled', path: binPath, version: locateBundledBinary()?.version ?? null };
}

// The bundled binary is the only native candidate: packaging swaps the pinned
// fork build into @tokscale/cli-<platform>, and an upstream npm build would
// silently drop the downstream session/workspace report grouping. A
// `current.json` pointer left behind by the retired npm updater is ignored.
function resolvePlatformBinary() {
  return agentScanner || locateBundledBinary() || { source: 'shim', path: TOKSCALE_BIN_JS, version: null };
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

// Tokscale reads a few XDG environment variables with a bare
// `std::env::var(...)`, so ANY present value wins — including "" and "   ".
// Token Monitor resolves those same roots with nonBlankEnvPath(), which treats a
// blank value as unset (matching the XDG basedir spec, where $XDG_DATA_HOME is
// "either not set or empty"). A blank value therefore makes the watcher and the
// health check resolve ~/.local/share while the scan resolves "" or "   " as the
// root — a directory that is not even absolute — so health can read `detected`
// while the collector looks somewhere else entirely.
//
// Dropping the blank key entirely (rather than rewriting it to another value)
// is what makes the two agree: tokscale then takes its own fallback, which is
// the same root Token Monitor already resolved. It also stays correct if
// tokscale later adopts blank-as-unset itself, and it fixes every client behind
// the affected roots at once — PathRoot::XdgData (opencode, amp, kilo, crush,
// goose, zed, micode, devin-cli, hindsight), PathRoot::Config's Linux arm
// (antigravity, trae, warp, mcode, hindsight) and the codex headless roots.
//
// Only these three are listed. TOKSCALE_CONFIG_DIR is deliberately NOT here,
// because both sides already agree on it: an empty value is unset, while any
// non-empty value — whitespace included — is an override. Tokscale spells that
// `!custom.is_empty()` and Token Monitor `override.length > 0`, so there is
// nothing to reconcile.
//
// Blank is the whole predicate, so one case is knowingly left alone: a
// NON-blank but relative XDG_CONFIG_HOME. Token Monitor rejects it via
// absoluteEnvPath() (and so does the `dirs` crate behind Tokscale's own
// fallback) while Tokscale's raw read would accept it, but that is a separate
// divergence on an invalid-per-spec value, and the Linux-only arm it lives in
// cannot be exercised from this repo's test matrix. Relative XDG_DATA_HOME is
// fine as-is: nonBlankEnvPath keeps it, and Tokscale reads it the same way.
const TOKSCALE_BLANK_SENSITIVE_ENV_KEYS = Object.freeze([
  'XDG_DATA_HOME',
  'XDG_CONFIG_HOME',
  'TOKSCALE_HEADLESS_DIR'
]);

// Windows environment names are case-insensitive, and `{ ...process.env }`
// preserves whatever casing the OS handed Node — a shell can export
// `Xdg_Data_Home` and a canonical-spelling lookup then misses it entirely,
// leaving the blank value in the child's environment. Match case-insensitively
// there so the key we delete is the one that is actually present. POSIX names
// are case-sensitive, so an exact match stays the narrower correct rule.
function tokscaleEnvWithBlanksDropped(env, platform = process.platform) {
  const caseInsensitive = platform === 'win32';
  const namesFor = (key) => {
    if (!caseInsensitive) return Object.prototype.hasOwnProperty.call(env, key) ? [key] : [];
    const lowered = key.toLowerCase();
    return Object.keys(env).filter((name) => name.toLowerCase() === lowered);
  };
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

function tokscaleCommand(options = {}) {
  const resolved = resolvePlatformBinary();
  const useDirect = Boolean(resolved && resolved.source !== 'shim');
  const customExtraDirs = tokscaleExtraDirsEnv(
    options.customScanPaths,
    process.env.TOKSCALE_EXTRA_DIRS,
    { platform: options.platform || process.platform, home: options.homeDir, env: options.env, antigravityAcpPaths: options.antigravityAcpPaths }
  );
  const extraDirsEnv = customExtraDirs
    ? { ...process.env, TOKSCALE_EXTRA_DIRS: customExtraDirs }
    : process.env;
  // Even an offline/local report can otherwise trigger CLI desktop discovery.
  const env = { ...tokscaleEnvWithBlanksDropped(extraDirsEnv, options.platform || process.platform),
    TOKSCALE_CURSOR_SKIP_DESKTOP_IMPORT: '1' };
  const command = useDirect
    ? { bin: resolved.path, prefixArgs: [], env }
    : { bin: process.execPath, prefixArgs: [TOKSCALE_BIN_JS], env: { ...env, ELECTRON_RUN_AS_NODE: '1' } };
  return {
    ...command,
    identity: [resolved?.source || 'none', resolved?.path || '', resolved?.version || '', resolved?.integrity || ''].join('|')
  };
}

// tokscale rejects an unknown --client value with this exact exit code (see
// the umbrella-client mapping comment below) — verified on 4.7.0 and 4.8.0.
const TOKSCALE_UNKNOWN_CLIENT_EXIT_CODE = 2;

const tokscaleCapabilityResolver = createTokscaleCapabilityResolver({
  warn: (message) => console.warn(message)
});

// A few tools surface as one umbrella client in our tracked-client list but as
// several client ids inside tokscale. Antigravity splits its CLI source into
// `antigravity-cli`, while Tokscale 4.13.0+ gives Oh My Pi's `.omp` source sole
// ownership under `omp`. Widen the tokscale --client filter so those sub-source
// rows aren't filtered out;
// extractUsageFromTokscale's normalizeClientName folds them back into the umbrella
// id. Every alias must be a real tokscale client id: an unknown --client value is
// rejected with exit 2 and takes the whole scan down with it (verified on 4.7.0
// and 4.8.0), so the shared mapping is not a free-form place to invent
// sub-source names.
// Fork-only clients are split out of argv before clap parses it, so they never
// appear in --help even on the pinned fork. Ask the binary instead: a scan of
// only those ids over an empty home exits 0 on the fork and fails with the
// unknown-client exit code on an upstream build.
async function forkOnlyClientsAccepted(command, options = {}, clients = FORK_ONLY_CLIENT_IDS) {
  if (clients.length === 0) return false;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-tokscale-probe-'));
  try {
    await spawnTokscaleJson(
      ['--json', '--client', clients.join(','), '--today', '--home', home, '--no-spinner'],
      options.timeoutMs ?? TOKSCALE_CAPABILITY_PROBE_TIMEOUT_MS,
      command,
      undefined,
      {
        operation: 'tokscale capability probe',
        terminationOptions: options.terminationOptions,
        onTerminationUnconfirmed: options.onTerminationUnconfirmed
      }
    );
    return true;
  } catch (error) {
    if (isUnknownTokscaleClientError(error)) return false;
    throw error;
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

async function probeTokscaleCapabilities(command, options, rejectedScanStderr) {
  let supported;
  try {
    supported = await spawnTokscaleHelp(command, options);
  } catch (error) {
    if (error.code === 'termination-unconfirmed') throw error;
    supported = parseRejectedClientCapabilities(rejectedScanStderr);
    if (!supported) throw error;
  }
  if (await forkOnlyClientsAccepted(command, options)) {
    for (const client of FORK_ONLY_CLIENT_IDS) supported.add(client);
  } else {
    // A pre-CatPaw fork can still accept the existing client batch. Probe
    // CatPaw separately without changing the other clients' batch rule.
    const clientGroups = [FORK_ONLY_CLIENT_IDS.filter(client => client !== 'catpaw'), ['catpaw']];
    for (const clients of clientGroups) {
      if (await forkOnlyClientsAccepted(command, options, clients)) {
        for (const client of clients) supported.add(client);
      }
    }
  }
  return supported;
}

function tokscaleClientFilter(clients) {
  const ordered = [];
  const seen = new Set();
  for (const id of String(clients ?? '').split(',').map((value) => value.trim()).filter(Boolean)) {
    for (const scanId of tokscaleScanClientIds(id)) {
      if (!seen.has(scanId)) { seen.add(scanId); ordered.push(scanId); }
    }
  }
  return ordered.join(',');
}

function resetTokscaleCapabilityCache() {
  tokscaleCapabilityResolver.reset();
  // Same category of state: what this binary identity was observed to support.
  // Leaving it behind would keep a replaced binary pinned to the fallback grouping.
  tokscaleWorkspaceGroupBySupport.clear();
  tokscaleWindowSupport.clear();
}

// Exit code 2 alone is clap's generic "argument parsing failed" code, not a
// --client-specific one — a malformed value for some other flag would exit
// the same way. Requiring stderr to actually mention --client keeps a real
// probe+retry reserved for the one flag this call site varies by binary
// identity; anything else still surfaces as-is.
// The workspace-joined grouping is a downstream addition: the vendored fork
// returns the session's workspace on the same row, which is what lets one scan
// answer "which project does this session belong to". An upstream build rejects
// the value outright, so the fallback grouping is the one it has always known.
const TOKSCALE_SESSION_GROUP_BY = 'client,session,model';
const TOKSCALE_WORKSPACE_GROUP_BY = 'client,workspace,session,model';

// Keyed by binary identity like the client-capability cache: a rejection is a
// property of the binary, not of the tick, so one scan pays for the discovery
// and every later scan on the same binary starts with the grouping it accepts.
const tokscaleWorkspaceGroupBySupport = new Map();

function workspaceGroupBySupported(identity) {
  return tokscaleWorkspaceGroupBySupport.get(identity) !== false;
}

// Clap exits 1 with this message for an unparseable --group-by value. Matching
// the message rather than the exit code alone keeps the retry reserved for the
// one flag that varies by binary; anything else still surfaces as-is.
function isUnknownTokscaleGroupByError(error) {
  return Boolean(error) && /invalid group-by value/i.test(error?.tokscaleStderr || '');
}

// clap's usage line repeats the scan's `--client` argument, so a binary that
// rejects `--window` would otherwise read as one rejecting a client.
function isUnknownTokscaleClientError(error) {
  return Boolean(error)
    && error.tokscaleExitCode === TOKSCALE_UNKNOWN_CLIENT_EXIT_CODE
    && /--client/i.test(error.tokscaleStderr || '')
    && !isUnknownTokscaleWindowError(error);
}

// The capability lookup is process-wide and must keep running so it can fill
// the shared cache for a later collector. A superseded collector only gives up
// its own wait: otherwise its in-flight tick keeps whenIdle() pending and holds
// the replacement behind a probe it may no longer need.
function waitForSharedCapabilityProbe(probe, signal) {
  if (!signal) return Promise.resolve(probe);
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      callback(value);
    };
    const onAbort = () => finish(reject, abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(probe).then(
      (supported) => finish(resolve, supported),
      (error) => finish(reject, error)
    );
  });
}

// Discover capabilities only after a client rejection. The client's enum
// values can come from help or the rejection itself. Both sources need the
// same empty-home checks for fork-only ids before filtering the scan.
function retryWithKnownCapabilities(error, requested, command, emptyResult, retry, signal, options = {}) {
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  if (!isUnknownTokscaleClientError(error)) return Promise.reject(error);
  // Do not bind this process-wide lookup to one collector's lifetime. A
  // superseded collector can give up its wait without aborting the probe.
  const sharedProbe = tokscaleCapabilityResolver.probe(
    command.identity,
    () => probeTokscaleCapabilities(command, options, error.tokscaleStderr)
  );
  return waitForSharedCapabilityProbe(sharedProbe, signal).then((supported) => {
    throwIfAborted(signal);
    if (!supported) return Promise.reject(error);
    const filtered = filterSupportedClients(requested, supported);
    if (filtered === requested) return Promise.reject(error);
    if (!filtered) return emptyResult;
    return retry(filtered);
  });
}

function applyKnownCapabilityFilter(clientFilter, identity) {
  const supported = tokscaleCapabilityResolver.known(identity);
  return supported ? filterSupportedClients(clientFilter, supported) : clientFilter;
}

function runCursorAwareTokscale(clientFilter, operation, signal, lifecycleHeld = false) {
  const includesCursor = String(clientFilter || '').split(',').includes('cursor');
  return includesCursor && !lifecycleHeld ? withCursorLifecycle(operation, { signal }) : operation();
}

function runTokscale({
  clients,
  flags,
  liveScan = false,
  commandTimeoutMs,
  signal,
  terminationOptions,
  onTerminationUnconfirmed,
  customScanPaths,
  antigravityAcpPaths,
  homeDir,
  offlinePricing = false,
  workspaces = true,
  offline = false,
  cursorLifecycleHeld = false,
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
  // The report a scan of no supported clients stands for.
  emptyResult = { entries: [] },
  // Flags clap must see before `--client`: when a binary rejects one of them,
  // that is the error it reports even if a fork-only client follows.
  leadingFlags = []
}) {
  throwIfAborted(signal);
  const command = tokscaleCommand({ customScanPaths, antigravityAcpPaths, homeDir });
  if (liveScan) command.env = liveScanEnvironment(command.env);
  const requested = tokscaleClientFilter(clients);
  if (!requested) return Promise.resolve(emptyResult);
  const clientFilter = applyKnownCapabilityFilter(requested, command.identity);
  if (!clientFilter) return Promise.resolve(emptyResult);
  // Asking for the join is what makes the scan resolve and label workspaces, so
  // the Projects opt-out has to be applied here rather than on the way out: a
  // scan that still resolved them and had its answer discarded would keep
  // charging for a feature the user turned off. Session titles and activity
  // bounds ride the plain session grouping too, so they are unaffected.
  // Read per spawn rather than once per call: a rejection recorded by the
  // fallback below must already be visible to the unknown-client retry, which
  // would otherwise re-offer the grouping this binary just refused.
  const groupBy = () => (workspaces && workspaceGroupBySupported(command.identity)
    ? TOKSCALE_WORKSPACE_GROUP_BY
    : TOKSCALE_SESSION_GROUP_BY);
  const runArgs = (filter, grouping) => [...(offline || offlinePricing ? ['--offline'] : []), '--bucket-timezone', timeZone, '--json', ...leadingFlags, '--client', filter, '--group-by', grouping, ...flags];
  const subprocessOptions = {
    operation: 'tokscale scan',
    terminationOptions,
    onTerminationUnconfirmed
  };
  const scan = (filter, grouping = groupBy()) => spawnTokscaleJson(
    runArgs(filter, grouping),
    commandTimeoutMs,
    command,
    signal,
    subprocessOptions
  ).catch((error) => {
    if (!isUnknownTokscaleGroupByError(error)) return Promise.reject(error);
    tokscaleWorkspaceGroupBySupport.set(command.identity, false);
    throwIfAborted(signal);
    return spawnTokscaleJson(
      runArgs(filter, TOKSCALE_SESSION_GROUP_BY),
      commandTimeoutMs,
      command,
      signal,
      subprocessOptions
    );
  });
  return runCursorAwareTokscale(clientFilter, () => (
    scan(clientFilter).catch((error) => (
      retryWithKnownCapabilities(error, requested, command, emptyResult, (filtered) => (
        scan(filtered)
      ), signal, {
        terminationOptions,
        onTerminationUnconfirmed
      })
    ))
  ), signal, cursorLifecycleHeld || (offline && flags.includes('--home')));
}

// The vendored fork reports several date windows from one parse
// (`--window NAME:SINCE:UNTIL`); every scan otherwise pays the same full load
// whatever its range. Like the workspace grouping, support is a property of the
// binary: an older build rejects the flag, and that answer is cached per binary
// identity so later ticks go straight to the serial scans.
const tokscaleWindowSupport = new Map();
const TOKSCALE_WINDOW_SCHEMA_VERSION = 1;

function matchingNativePastRanges(saved, todayKey, weekStartsOn) {
  if (saved?.todayKey !== todayKey || saved.weekStartsOn !== weekStartsOn) return null;
  return NATIVE_RANGE_NAMES.every((name) =>
    saved.periods?.[name] && typeof saved.periods[name] === 'object'
    && saved.starts?.[name] === nativeRangeStart(name, todayKey, weekStartsOn)
  ) ? saved : null;
}

function composeNativeRanges(pastRanges, today, { allTimeSince, wslAllTime, codexDotsUsage, titleMetadata = {} }) {
  // WSL and Dots lack day windows. A source bounded by All Time also cannot
  // establish a range starting before that boundary.
  if (!pastRanges || String(allTimeSince) > pastRanges.starts.last30
    || periodHasUsage(wslAllTime) || codexDotsUsage) return null;
  const nativeRanges = {};
  const nativeRangeWindows = {};
  for (const name of NATIVE_RANGE_NAMES) {
    const start = pastRanges.starts[name];
    const past = pastRanges.periods[name];
    const end = name === 'yesterday' ? start : pastRanges.todayKey;
    // Yesterday does not include Today. Copy its rows because the live
    // collector decorates the published rows, and the anchor is reused.
    nativeRanges[name] = name === 'yesterday'
      ? { ...past, sessions: Object.fromEntries(Object.entries(past.sessions || {}).map(([key, row]) => [key, row && { ...row }])) }
      : mergeNormalizedPeriods(past, today);
    nativeRangeWindows[name] = { start, end };
  }
  // Current ranges take metadata from Today. Yesterday takes identity only,
  // so its timestamps and context still describe that closed day.
  const { yesterday, ...current } = nativeRanges;
  propagateTodayProjects(today, current, titleMetadata);
  propagateIdentity(today, { yesterday }, titleMetadata);
  return { nativeRanges, nativeRangeWindows };
}

function isUnknownTokscaleWindowError(error) {
  return Boolean(error) && /unexpected argument '--window'/i.test(error?.tokscaleStderr || '');
}

// Resolves to the reports keyed by window name, or null when this binary has no
// windowed mode. Malformed output is an error, not a silent fallback.
async function runTokscaleWindows({ windows, ...input }) {
  const { identity } = tokscaleCommand();
  if (tokscaleWindowSupport.get(identity) === false) return null;
  const leadingFlags = windows.flatMap(({ name, since = '', until = '' }) => ['--window', `${name}:${since}:${until}`]);
  const emptyResult = {
    schemaVersion: TOKSCALE_WINDOW_SCHEMA_VERSION,
    windows: Object.fromEntries(windows.map(({ name }) => [name, { entries: [] }]))
  };
  let json;
  try {
    json = await runTokscale({ ...input, flags: [], leadingFlags, emptyResult });
  } catch (error) {
    if (!isUnknownTokscaleWindowError(error)) throw error;
    tokscaleWindowSupport.set(identity, false);
    return null;
  }
  if (json?.schemaVersion !== TOKSCALE_WINDOW_SCHEMA_VERSION || !json.windows) {
    throw new Error('tokscale --window output has an unsupported shape');
  }
  return json.windows;
}

function runTokscaleGraph({ clients, day, commandTimeoutMs, signal, terminationOptions, onTerminationUnconfirmed, customScanPaths, antigravityAcpPaths, homeDir, offline = false, cursorLifecycleHeld = false, offlinePricing = false, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone }) {
  throwIfAborted(signal);
  const command = tokscaleCommand({ customScanPaths, antigravityAcpPaths, homeDir });
  const requested = tokscaleClientFilter(clients);
  if (!requested) return Promise.resolve({ contributions: [] });
  const clientFilter = applyKnownCapabilityFilter(requested, command.identity);
  if (!clientFilter) return Promise.resolve({ contributions: [] });
  const runArgs = (filter) => [...(offline || offlinePricing ? ['--offline'] : []), 'graph', ...(day ? ['--since', day, '--until', day] : []), '--bucket-timezone', timeZone, '--client', filter, '--no-spinner'];
  const subprocessOptions = {
    operation: 'tokscale graph',
    terminationOptions,
    onTerminationUnconfirmed
  };
  return runCursorAwareTokscale(clientFilter, () => (
    spawnTokscaleJson(runArgs(clientFilter), commandTimeoutMs, command, signal, subprocessOptions).catch((error) => (
      retryWithKnownCapabilities(error, requested, command, { contributions: [] }, (filtered) => (
        spawnTokscaleJson(runArgs(filtered), commandTimeoutMs, command, signal, subprocessOptions)
      ), signal, {
        terminationOptions,
        onTerminationUnconfirmed
      })
    ))
  ), signal, cursorLifecycleHeld);
}

function lookupModelPricing(modelId, commandTimeoutMs = 15000) {
  const id = String(modelId || '').trim();
  if (!id) return Promise.reject(new Error('lookupModelPricing: modelId is required'));
  return spawnTokscaleJson(['--offline', 'pricing', id, '--json', '--no-spinner'], commandTimeoutMs, tokscaleCommand());
}

// The collector's stamp and history.js's window/streak boundary have to be the same
// calendar day or the aggregate re-keys what the collector wrote, so there is one
// implementation rather than two formatters free to drift. Kept under the collector's
// own name: it is exported and reads as the stamping side at its call sites.
const localTodayKey = localDayKey;

function collectionCalendarKey(now = new Date()) {
  return `${Intl.DateTimeFormat().resolvedOptions().timeZone}|${now.getTimezoneOffset()}`;
}

function collectionDate(now) {
  const value = typeof now === 'function' ? now() : now;
  return value == null ? new Date() : new Date(value);
}

// Stamp each posted snapshot with the UTC instant its today/month windows end
// (next local midnight / next month start, in this device's timezone). The hub
// uses these to expire a frozen snapshot once it goes offline past a day/month
// boundary, instead of counting stale "today" data forever (issue #37).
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

// Copy freshly decorated identities/timestamps from `today` onto the same session
// in the delta-derived periods. Used on watch ticks, where month/allTime are not
// re-decorated: a session that started today is absent from the anchor, so its
// project label would otherwise be missing from the broader-period breakdown.
function sessionHasPeriodUsage(period, client, sessionId) {
  return Number(period?.sessions?.[`${client}:${sessionId}`]?.totalTokens) > 0;
}

function propagateTodayProjects(today, periods, titleMetadata = {}) {
  for (const [key, session] of Object.entries(today?.sessions || {})) {
    if (!session) continue;
    for (const [periodName, period] of Object.entries(periods)) {
      const target = period?.sessions?.[key];
      if (!target) continue;
      const sources = titleMetadata.catalogProjects?.[periodName];
      const owned = Boolean(sources?.[key] && target.projectId === sources[key]);
      const meta = titleMetadata.metadataCache?.get(key);
      // A provider can reconcile a retained project against that period's
      // own scan evidence. Do not replace it with Today's workspace again.
      const inheritProject = (session.projectId && (!target.projectId || owned)) || (owned && meta?.catalogProjectResolved);
      if (titleMetadata.projectsFromToday || (inheritProject && !titleMetadata.catalogProjectRows?.has(target))) {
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
      // The fresh scan's title is authoritative and replaces the anchor's, like
      // the context pair below: a Cursor rename arrives only through this path
      // on watch ticks, so gap-filling would leave derived periods showing the
      // old name until the hourly full scan. An authoritative removal clears
      // the anchor; a metadata miss or transient reader failure keeps it.
      if (session.title) target.title = session.title;
      else if (titleMetadata.scanTitleClears?.has(key)) delete target.title;
      else if (titleMetadata.invalidatedTitleKeys?.has(key) && target.title === titleMetadata.t3Titles?.[key]) delete target.title;
      if (session.sessionKind && !target.sessionKind) target.sessionKind = session.sessionKind;
      // Parent links are resolved per period: a parent's first rollout can fall
      // outside today's window while the month still holds it, so the fresh
      // link is not simply copied. A link the derived period can still resolve
      // stays; one whose parent has no usage left there (its rollout was
      // deleted, say) yields to the fresh link when that one resolves.
      if (session.nativeSessionId) target.nativeSessionId = session.nativeSessionId;
      if (session.t3ThreadId && !target.t3ParentLink) target.t3ThreadId = session.t3ThreadId;
      // Fresh entry evidence fills the anchor like the link above, and a
      // confirmed `t3` upgrades a saved native label. A fresh non-T3 value
      // never overwrites a held one: only a verified revocation removes an
      // entry, and the revocation path clears the rows directly.
      if (session.sessionEntry && (!target.sessionEntry || session.sessionEntry === SESSION_ENTRY_T3)) {
        target.sessionEntry = session.sessionEntry;
      }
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
      // Context occupancy is replaced rather than gap-filled: the derived
      // periods carry the last full scan's reading, which is older than this
      // tick's by construction. The copy is unconditional, including a cleared
      // pair — the fresh scan is the authority, and a tick that read no valid
      // pair (a DSH model switch drops the occupancy until the next usage chunk
      // measures against the new window) must clear the stale one rather than
      // leave the derived period showing a gauge the fresh scan dropped. The
      // dock card reads month first, so it was the surface that displayed it.
      target.contextWindow = Number(session.contextWindow) || 0;
      target.contextTokens = Number(session.contextTokens) || 0;
      // Home and Dock prefer month rows; carry the fresh observation (including
      // an explicit cold reading) through anchored watch updates as well.
      // An omitted observation is a metadata miss, not evidence of a cold cache.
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
      // The turn boundary is copied in all three states, matching what the
      // fresh scan said: `true` finished, `false` open, absent unknown. Copying
      // only `true` left a stale `true` in a derived period after its session
      // picked the next turn back up, and collapsing `false` into "delete" lost the
      // one value that can clear it — the dock card reads month first, so it kept
      // showing a finished session while today showed it running.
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

function projectRetainedAntigravityTurns(today, periods, turns) {
  for (const [sessionId, turn] of turns) {
    const key = `antigravity:${sessionId}`;
    if (today.sessions?.[key]) continue;
    for (const period of periods) {
      const row = period?.sessions?.[key];
      if (!row) continue;
      const lastUsedAt = turn.inputAt > (Date.parse(row.lastUsedAt) || 0)
        ? new Date(turn.inputAt).toISOString() : row.lastUsedAt;
      period.sessions[key] = { ...row, lastUsedAt, turnEnded: turn.turnEnded };
    }
  }
}

// Yesterday is a closed day: it takes a session's current title, project and
// links, but its times, context and turn state stay those of that day.
const PAST_DAY_IDENTITY_FIELDS = Object.freeze([
  'title', 'projectId', 'projectLabel', 'sessionKind', 'nativeSessionId', 't3ThreadId', 'parentSessionId', 'parentClient', 't3ParentLink', 'sessionEntry'
]);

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

function copySessionLinks(source, target, { preserveRangeParents = false } = {}) {
  for (const [key, session] of Object.entries(target?.sessions || {})) {
    const resolved = source?.sessions?.[key];
    for (const field of ['nativeSessionId', 't3ThreadId']) {
      if (resolved?.[field]) session[field] = resolved[field];
    }
    // Entries follow the fill-or-upgrade rule: a held value survives a fresh
    // non-T3 reading, because only a verified revocation removes an entry.
    if (resolved?.sessionEntry && (!session.sessionEntry || resolved.sessionEntry === SESSION_ENTRY_T3)) {
      session.sessionEntry = resolved.sessionEntry;
    }
    if (resolved?.parentSessionId) {
      if (preserveRangeParents
        && sessionHasPeriodUsage(target, session.parentClient || session.client, session.parentSessionId)) continue;
      session.parentSessionId = resolved.parentSessionId;
      if (resolved.t3ParentLink) session.t3ParentLink = true;
      else delete session.t3ParentLink;
      if (resolved.parentClient && resolved.parentClient !== session.client) session.parentClient = resolved.parentClient;
      else delete session.parentClient;
    }
  }
}

function t3SessionLinksChanged(session, resolved) {
  return Boolean(resolved?.t3ThreadId && (session.t3ThreadId !== resolved.t3ThreadId
    || ((session.t3ParentLink || resolved.t3ParentLink)
      && (session.parentSessionId !== resolved.parentSessionId || session.parentClient !== resolved.parentClient
        || Boolean(session.t3ParentLink) !== Boolean(resolved.t3ParentLink)))));
}

function refreshT3SessionLinks(session, resolved, revoked = false) {
  if (!revoked && !t3SessionLinksChanged(session, resolved)) return;
  // A revoked identity loses its launch-entry attribution with its link.
  if (revoked) delete session.sessionEntry;
  const hadT3Parent = session.t3ParentLink;
  revokeT3SessionLinks(session);
  if (!revoked) {
    session.t3ThreadId = resolved.t3ThreadId;
    // The confirmed binding is entry evidence too: a session the anchor still
    // labels as native CLI moves to T3 with its link. Copy only a confirmed
    // value — an absent one is not evidence of removal, mirroring how the
    // fill-only anchor copy above treats an unavailable read.
    if (resolved.sessionEntry) session.sessionEntry = resolved.sessionEntry;
  }
  if (session.parentSessionId || !resolved?.parentSessionId || (revoked && (!hadT3Parent || resolved.t3ParentLink))) return;
  session.parentSessionId = resolved.parentSessionId;
  if (resolved.parentClient) session.parentClient = resolved.parentClient;
  if (resolved.t3ParentLink) session.t3ParentLink = true;
}

function rangeT3Parent(resolved, session, period, allTime) {
  if (!resolved?.t3ParentLink || !resolved.parentSessionId) return resolved;
  const parentKey = `${resolved.parentClient || resolved.client}:${resolved.parentSessionId}`;
  const parentThread = allTime.sessions?.[parentKey]?.t3ThreadId;
  if (!parentThread) return resolved;

  // A range may contain an older run of the same verified parent thread.
  const isLocalParent = key => period.sessions[key] !== session && period.sessions[key]?.totalTokens > 0
    && allTime.sessions?.[key]?.t3ThreadId === parentThread;
  const retainedParent = `${session.parentClient || session.client}:${session.parentSessionId}`;
  const localKey = session.t3ParentLink && isLocalParent(retainedParent) ? retainedParent
    : (isLocalParent(parentKey) ? parentKey : Object.keys(period.sessions).find(isLocalParent));
  if (!localKey || localKey === parentKey) return resolved;
  const parent = period.sessions[localKey];
  return { ...resolved, parentSessionId: parent.sessionId, parentClient: parent.client === session.client ? undefined : parent.client };
}

// The process-wide rationing for cursor/antigravity syncs. Deliberately a single
// module-scoped instance with no per-call override: the tokscale cache it guards
// is one directory on disk, so a collector rebuilt by a settings change must
// inherit whether its predecessor consumed or returned the shared allowance. A
// second instance would split the state that decides a sync from the state that
// schedules the catch-up waiting on it, which is the divergence this whole path
// keeps being bitten by. Tests read it through the export to pin a floor without
// driving a whole tick; a test wanting isolation builds its own with
// createSelfSyncThrottle() and drives that directly, rather than threading one
// back in here.
const selfSyncThrottle = createSelfSyncThrottle();

function syncAmpForCollection(options, signal, onTerminationUnconfirmed) {
  if (options.runTokscale && !options.runAmpSync) return Promise.resolve(null);
  const command = tokscaleCommand();
  if (!options.runAmpSync && !ampCliAvailable(command.env)) return Promise.resolve(null);
  return syncAmp(selfSyncThrottle, {
    signal,
    minIntervalMs: selfSyncThrottle.minIntervalForTick(options, 'amp'),
    run: options.runAmpSync || (() => spawnTokscaleJson(
      ['amp', 'sync', '--json', '--timeout', '60'], 70_000, command, signal, {
        operation: 'tokscale amp sync',
        terminationOptions: options.subprocessTerminationOptions,
        onTerminationUnconfirmed,
        readErrorJson: true,
        killTree: true
      }
    ))
  });
}

const { maybeSyncCursor } = createCursorSelfSync({ selfSyncThrottle });
const { maybeSyncAntigravity } = createAntigravitySelfSync({ selfSyncThrottle, tokscaleCommand });

const HISTORY_CAP_DAYS = 370;
const HISTORY_TIMEOUT_MS = 60000;
const DEFAULT_HISTORY_INTERVAL_MS = 15 * 60 * 1000;
const FULL_HISTORY_INTERVAL_MS = 6 * 60 * 60 * 1000;
const HISTORY_INTERVAL_VALUES = new Set([5, 10, 15, 30, 60].map((minutes) => minutes * 60 * 1000));

function normalizeHistoryIntervalMs(value) {
  const parsed = Number(value);
  return HISTORY_INTERVAL_VALUES.has(parsed) ? parsed : DEFAULT_HISTORY_INTERVAL_MS;
}

// History as the daily archive's graph gives it. Without a fresh graph the
// archive cannot vouch for every active day, so the lifetime count is marked
// incomplete. Null when the archive holds no days.
function historyFromArchiveGraph(graph, { capDays, todayKey, complete }) {
  const history = normalizeHistory(parseGraphResult(graph), { capDays, todayKey });
  if (!complete) history.summary.activeDaysComplete = false;
  return history.daily.length || history.monthly.length ? history : null;
}

// The archive alone, read-only, for a cold start to show until the first graph
// lands. Capturing is the collector's job: a read here is not an observation.
function archivedHistory({ timeZone, todayKey, capDays = HISTORY_CAP_DAYS, ...archiveOptions } = {}) {
  const archive = readDailyHistoryArchive({ ...archiveOptions, timeZone });
  const graph = graphFromDailyHistoryArchive([], archive, { timeZone, todayKey });
  return historyFromArchiveGraph(graph, { capDays, todayKey, complete: false });
}

async function collectHistoryOnce(options) {
  throwIfAborted(options.signal);
  const startedAt = Date.now();
  const attemptedAt = new Date(startedAt).toISOString();
  let failureCode = null;
  const reportStatus = (success) => {
    try {
      options.onHistoryStatus?.({
        attemptedAt,
        successAt: success ? new Date().toISOString() : null,
        failureCode,
        durationMs: Math.max(0, Date.now() - startedAt)
      });
    } catch (_) {
      // Diagnostic observers must never affect history collection.
    }
  };
  const clients = normalizeClientsCsv(options.clients);
  if (options.historyEnabled === false) return null;
  if (options.codexLocalHistoryReadFailed) {
    failureCode = 'codex-local-usage-read-failed';
    reportStatus(false);
    return null;
  }
  if (options.cursorGraphFailed) {
    failureCode = 'history-graph-failed';
    reportStatus(false);
    return null;
  }
  let liveHistory = null;
  let liveGraph = null;
  const rawGraphs = [];
  const runGraph = options.runGraph || runTokscaleGraph;
  const capDays = Number.isFinite(options.capDays) ? options.capDays : HISTORY_CAP_DAYS;
  // The injected clock owns the day key: a pinned test clock must not have
  // its scans and anchors filed under the wall clock's date.
  const todayKey = options.todayKey || localTodayKey(collectionDate(options.now));
  const baseline = options.historyBaseline;
  const scopeGraph = graph => baseline && graph
    ? { ...graph, contributions: graph.contributions.filter(row => row.date === todayKey) }
    : graph;
  if (clients) {
    try {
      const graphJson = await runGraph({
        clients,
        ...(baseline ? { day: todayKey } : {}),
        timeZone: options.timeZone,
        commandTimeoutMs: options.commandTimeoutMs || HISTORY_TIMEOUT_MS,
        signal: options.signal
      });
      throwIfAborted(options.signal);
      if (baseline && !Array.isArray(graphJson?.contributions)) throw new Error('Tokscale graph is missing contributions');
      const scopedGraph = scopeGraph(graphJson);
      rawGraphs.push(scopedGraph);
      liveGraph = parseGraphResult(scopedGraph);
      liveHistory = normalizeHistory(liveGraph, { capDays, todayKey });
    } catch (error) {
      if (options.signal?.aborted) throw abortReason(options.signal);
      failureCode = 'history-graph-failed';
      if (typeof options.logger === 'function') options.logger(`tokscale graph failed: ${error.message}`);
    }
  }
  if (baseline && failureCode) {
    reportStatus(false);
    return null;
  }
  if (options.cursorGraph && !failureCode) {
    rawGraphs.push(scopeGraph(options.cursorGraph));
    const graphs = rawGraphs.map(parseGraphResult);
    // Merge uncapped parsed days, then derive lifetime statistics once. Each
    // graph's component summary remains scoped to its own client rows. Cursor
    // events have no activity spans; preserve the native graph's time metrics.
    liveGraph = {
      contributions: mergeDailyMaps(graphs.map(graph => ({ daily: graph.contributions }))),
      ...(graphs[0]?.timeMetrics ? { timeMetrics: graphs[0].timeMetrics } : {})
    };
    liveHistory = normalizeHistory(liveGraph, { capDays, todayKey });
  }
  // Keep the supplemental ledger out of generic history retention too: a
  // retained maximum would survive when a native rollout replaces this thread.
  const withLocalHistory = (history, graph) => {
    // A failed native scan without retained history is no update, not a new
    // Dots-only replacement for the device's last successful full history.
    if (!history && failureCode === 'history-graph-failed') return null;
    const localGraph = options.codexLocalGraph && parseGraphResult(scopeGraph(options.codexLocalGraph));
    if (baseline) {
      if (failureCode) return null;
      const today = mergeDailyMaps([graph, localGraph].filter(Boolean).map(item => ({ daily: item.contributions })));
      return normalizeHistory({
        contributions: [...baseline.contributions.filter(day => day.date !== todayKey), ...today],
        timeMetrics: baseline.timeMetrics
      }, { capDays, todayKey });
    }
    const result = localGraph
      ? mergeHistories([history, normalizeHistory(localGraph, { capDays, todayKey })].filter(Boolean), { capDays, todayKey })
      : history;
    if (!failureCode && result && graph && options.onHistoryBaseline) {
      options.onHistoryBaseline({
        contributions: localGraph
          ? mergeDailyMaps([graph, localGraph].map(item => ({ daily: item.contributions })))
          : graph.contributions,
        timeMetrics: result.summary.timeMetrics
      });
    }
    return result;
  };
  if (options.dailyHistoryArchiveEnabled) {
    try {
      const reconcileQoderHistory = !failureCode && (options.qoderHistoryChanged
        || (clients.split(',').includes('qoder') && qoderMigrationWatchSources(options).some(({ file }) => fs.existsSync(file))));
      const retainedGraph = retainDailyHistory(rawGraphs, {
        ...(options.dailyHistoryArchiveOptions || {}),
        liveDays: options.dailyHistoryLiveDays,
        timeZone: options.timeZone,
        pricingRevision: options.pricingRevision,
        customPricingActive: options.customPricingActive,
        todayKey,
        capDays,
        reconcileQoderHistory,
        onQoderLiveDays: options.onQoderLiveDays,
        writeEnabled: options.dailyHistoryArchiveWriteEnabled
      });
      const parsed = parseGraphResult(scopeGraph(retainedGraph));
      const history = normalizeHistory(parsed, { capDays, todayKey });
      if (failureCode) history.summary.activeDaysComplete = false;
      const result = history.daily.length || history.monthly.length ? history : null;
      reportStatus(failureCode === null);
      return withLocalHistory(result, parsed);
    } catch (error) {
      failureCode = failureCode || 'daily-history-archive-failed';
      if (liveHistory) liveHistory.summary.activeDaysComplete = false;
      if (typeof options.logger === 'function') options.logger(`daily history archive failed: ${error.message}`);
    }
  }
  if (!liveHistory) {
    reportStatus(false);
    return withLocalHistory(null);
  }
  const result = liveHistory.daily.length || liveHistory.monthly.length ? liveHistory : null;
  reportStatus(failureCode === null);
  return withLocalHistory(result, liveGraph);
}

function shouldIncludeHistory(nowMs, lastHistoryAtMs, historyIntervalMs, force, enabled = true) {
  if (enabled === false) return false;
  if (force) return true;
  return nowMs - (lastHistoryAtMs || 0) >= historyIntervalMs;
}
// Full-history reports can outlive the short-window budget on large archives.
// Keep a finite, independently configurable bound; stop/replacement still aborts
// the subprocess through the same physical-close barrier.
function allTimeScanTimeoutMs(options) {
  const fallback = Math.max(5 * 60 * 1000, clampTimerDelayMs(options.commandTimeoutMs, 120 * 1000));
  return clampTimerDelayMs(
    options.allTimeTimeoutMs ?? (options.env || process.env).TOKEN_MONITOR_ALL_TIME_TIMEOUT_MS,
    fallback
  );
}

async function collectUsageOnce(options) {
  throwIfAborted(options.signal);
  const { clients, allTimeSince, commandTimeoutMs, deviceId, agentVersion = appVersion(), agentRuntime = '' } = options;
  const normalizedClients = normalizeClientsCsv(clients);
  const antigravityAcpPaths = options.antigravityAcpPaths ?? antigravityAcpScanPaths(normalizedClients, options);
  const allTimeTimeoutMs = allTimeScanTimeoutMs(options);
  // One snapshot, one instant: capture the clock before any tokscale scan and
  // reuse it for the today-window key and updatedAt, so a collection that
  // straddles local midnight cannot pair a day-N today scan with a day-N+1
  // window (issue #37 follow-up). Injectable for tests.
  const collectedAt = collectionDate(options.now);
  const calendarKey = collectionCalendarKey(collectedAt);
  const periodWindows = computePeriodWindows(collectedAt);
  const assertCollectionCalendar = () => {
    if (collectionCalendarKey(collectedAt) !== calendarKey
      || (options.expectedCalendarKey && options.expectedCalendarKey !== calendarKey)) {
      throw new Error('System timezone changed during usage collection; retry the full scan');
    }
  };
  assertCollectionCalendar();
  const reportTerminationUnconfirmed = (operation) => {
    try {
      options.onDiagnosticEvent?.({
        subsystem: 'collector',
        code: 'subprocess-termination-unconfirmed',
        operation
      });
    } catch (_) {
      // Diagnostics observers must never affect collection or cancellation.
    }
  };
  const projectsEnabled = options.projectsEnabled !== false;
  const cursorSnapshot = options.cursorSnapshot;
  const withoutCursor = (value) => normalizeClientsCsv(value).split(',').filter(client => client !== 'cursor').join(',');
  const cursorReports = new WeakMap();
  const extractScanBundle = (json, { partitions = true } = {}) => {
    const cursor = cursorReports.get(json);
    if (!cursor) return extractUsageBundleFromTokscale(json, { partitions });
    const native = extractUsageBundleFromTokscale(json.native, { partitions });
    const remote = extractUsageBundleFromTokscale(cursor, { partitions });
    if (!partitions) return { period: mergePeriods(native.period, remote.period) };
    const byClient = { ...native.byClient };
    for (const [client, period] of Object.entries(remote.byClient)) {
      byClient[client] = byClient[client] ? mergePeriods(byClient[client], period) : period;
    }
    return { period: mergePeriods(native.period, remote.period), byClient };
  };
  const runTokscaleScan = options.runTokscale || ((input) => runTokscale({
    ...input,
    workspaces: projectsEnabled,
    offlinePricing: options.offlinePricing,
    customScanPaths: options.customScanPaths,
    homeDir: options.homeDir,
    terminationOptions: options.subprocessTerminationOptions,
    onTerminationUnconfirmed: () => reportTerminationUnconfirmed('tokscale-scan')
  }));
  const scanTitleClears = new Set();
  const finishScanJson = (json, period, includesCursor, cursorReport = cursorSnapshot?.[period]) => {
    applyTokscaleSessionMetadata(json, { resolveProjects: projectsEnabled });
    if (period === 'today') {
      for (const session of Array.isArray(json?.sessions) ? json.sessions : []) {
        if (session?.client === 'pi' && session.sessionId && session.title === '') {
          scanTitleClears.add(`pi:${session.sessionId}`);
        }
      }
    }
    if (!includesCursor) return json;
    const combined = { native: json };
    cursorReports.set(combined, cursorReport);
    return combined;
  };
  const runTokscaleFn = async (input) => {
    const includesCursor = cursorSnapshot && !input.flags.includes('--home')
      && normalizeClientsCsv(input.clients).split(',').includes('cursor');
    const scanInput = includesCursor ? { ...input, clients: withoutCursor(input.clients) }
      : cursorSnapshot && input.flags.includes('--home') ? { ...input, offline: true } : input;
    const scanAcpPaths = input.flags.includes('--home') ? [] : antigravityAcpPaths;
    const json = scanInput.clients
      ? await runTokscaleScan({ ...scanInput, antigravityAcpPaths: scanAcpPaths, timeZone: periodWindows.timeZone })
      : { entries: [] };
    assertCollectionCalendar();
    const period = input.flags.includes('--today') ? 'today' : input.flags.includes('--month') ? 'month' : 'allTime';
    return finishScanJson(json, period, includesCursor);
  };
  // A caller that injects the per-range scanner keeps the serial scans unless it
  // also injects a windowed one.
  const runTokscaleWindowsScan = options.runTokscaleWindows || (options.runTokscale ? null : (input) => runTokscaleWindows({
    ...input,
    workspaces: projectsEnabled,
    offlinePricing: options.offlinePricing,
    customScanPaths: options.customScanPaths,
    homeDir: options.homeDir,
    terminationOptions: options.subprocessTerminationOptions,
    onTerminationUnconfirmed: () => reportTerminationUnconfirmed('tokscale-scan')
  }));
  // The full tick's Today, Month, All Time and native-range days from one scan,
  // in the calendar this collection captured. Null when the binary has no
  // windowed mode.
  const runFullWindowsFn = async (clientsCsv) => {
    if (!runTokscaleWindowsScan) return null;
    const plan = planScanWindows(periodWindows.today.key, allTimeSince, options);
    if (!plan) return null;
    const { windows } = plan;
    const includesCursor = cursorSnapshot && normalizeClientsCsv(clientsCsv).split(',').includes('cursor');
    const scanClients = includesCursor ? withoutCursor(clientsCsv) : clientsCsv;
    const reports = scanClients
      ? await runTokscaleWindowsScan({ clients: scanClients, windows, antigravityAcpPaths, commandTimeoutMs: allTimeTimeoutMs, signal: options.signal, timeZone: periodWindows.timeZone })
      : Object.fromEntries(windows.map(({ name }) => [name, { entries: [] }]));
    if (!reports) return null;
    assertCollectionCalendar();
    const { periods, days, daysComplete } = readScanWindows(plan, reports, includesCursor ? cursorSnapshot : null);
    const result = {
      today: finishScanJson(periods.today, 'today', includesCursor),
      month: finishScanJson(periods.month, 'month', includesCursor),
      allTime: finishScanJson(periods.allTime, 'allTime', includesCursor),
      days: {},
      daysComplete
    };
    for (const { key, name, report, cursorDay } of days) {
      result.days[key] = finishScanJson(report, name, includesCursor, cursorDay);
    }
    return result;
  };
  const runGraphScan = options.runGraph || ((input) => runTokscaleGraph({
    ...input,
    offlinePricing: options.offlinePricing,
    customScanPaths: options.customScanPaths,
    homeDir: options.homeDir,
    terminationOptions: options.subprocessTerminationOptions,
    onTerminationUnconfirmed: () => reportTerminationUnconfirmed('tokscale-graph')
  }));
  const runGraphFn = async (input) => {
    const graph = await runGraphScan({ ...input, antigravityAcpPaths, timeZone: periodWindows.timeZone });
    assertCollectionCalendar();
    return graph;
  };
  const collectWsl = options.collectWslUsage || collectWslUsageImpl;
  const probeWslStateFn = options.probeWslState || probeWslStateImpl;
  // Injectable only for the WSL-status gate, so tests can exercise the win32
  // build path on a non-Windows CI box (the real process.platform stays for
  // tokscale binary resolution, which is genuinely platform-bound).
  const platformValue = options.platform || process.platform;
  const osInfo = options.osInfo === undefined
    ? hostOsInfo()
    : normalizeOsInfo(options.osInfo);
  const localSessionMetadataDeps = {
    ...(options.sessionMetadataDeps || {}),
    env: options.env || options.sessionMetadataDeps?.env,
    customScanPaths: options.customScanPaths,
    antigravityAcpPaths,
    metadataCache: new Map(),
    resolvedSessionKeys: new Set(),
    attemptedSessionKeys: new Set(),
    invalidatedTitleKeys: new Set(),
    t3Titles: {},
    catalogTitleSources: {},
    revokedT3ThreadKeys: new Set(),
    // Verified entry revocations only — the shared pass writes it wherever it
    // deletes a sessionEntry, and the cleanup gates read it because the
    // metadata-cache conflict flag exists for Antigravity rows alone. Link-only
    // cleanups never land here, so a valid ACP attribution survives them.
    entryRevokedKeys: new Set(),
    changedT3ThreadKeys: new Set(),
    completeT3ParentRows: new WeakSet(),
    catalogProjects: { today: {}, month: {}, allTime: {}, labels: {} },
    catalogProjectRows: new WeakSet()
    // dshSessionFileCache is deliberately NOT reset here: it's module-level
    // (declared with jsonlTimestampCache above) precisely so it survives
    // across collectUsageOnce calls. These caches and sets start fresh each
    // call; ticks recover catalog provenance from their local fallback below.
  };
  let sessionIdentitiesComplete = true;
  const decorateLocalPeriods = (periods, { retryMisses = false, deferT3SessionParents = false } = {}) => applySessionMetadata(
    periods,
    options.homeDir || os.homedir(),
    // Still unconditional: only the clients whose parser records a workspace come
    // back from the scan attributed, so the resolvers stay the answer for the rest.
    // applySessionMetadata skips the expensive path read per session, not per tick.
    { ...localSessionMetadataDeps, retryMisses, deferT3SessionParents, resolveProjects: projectsEnabled }
  );
  const trackedClientSet = new Set(normalizedClients.split(',').filter(Boolean));
  const targetClients = [...new Set(normalizeClientsCsv(options.targetClients).split(',').filter((client) => trackedClientSet.has(client)))];
  const targetRequested = targetClients.length > 0;
  const targetClientSet = new Set(targetClients);
  const targetClientsCsv = targetClients.join(',');
  const cachedAntigravityToday = targetClientsCsv === 'antigravity' ? options.cachedAntigravityToday : null;
  let today = emptyPeriod();
  let month = emptyPeriod();
  let allTime = emptyPeriod();
  // Native-range days from this tick's windowed scan, then the past part of
  // each range. Watch ticks reuse the anchor's past part: those days are over.
  let nativeDays = null;
  let nativePastRanges = null;
  let retainedAntigravityTurns;
  let dailyHistoryLiveDays = options.dailyHistoryLiveDays;
  let todayPartitions = null;
  let scannedAntigravityToday;
  const anchor = options.todayOnlyAnchor;
  const anchorUsed = Boolean(
    anchor
    && anchor.dateKey === localTodayKey(collectedAt)
    && (!anchor.calendarKey || anchor.calendarKey === calendarKey)
    && canTargetTodayPartitions(anchor, targetClients)
  );
  // Full-scan rows are native, even when their title matches an old override.
  // Retain their fallback through the progressive metadata passes this tick.
  if (!anchorUsed) localSessionMetadataDeps.scanTitleFallbacks = new WeakMap();
  // Catalog state remains useful when a full scan cannot reuse usage totals.
  // It supplies labels/provenance only; the scan still rebuilds every period.
  const sessionMetadataFallback = options.sessionMetadataFallback || (anchorUsed ? anchor : null);
  if (sessionMetadataFallback) {
    localSessionMetadataDeps.t3Titles = sessionMetadataFallback.todayT3Titles || sessionMetadataFallback.t3Titles || {};
    localSessionMetadataDeps.catalogTitleSources = sessionMetadataFallback.catalogTitleSources || {};
    for (const period of ['today', 'month', 'allTime']) {
      localSessionMetadataDeps.catalogProjects[period] = { ...sessionMetadataFallback.catalogProjects?.[period] };
    }
    localSessionMetadataDeps.catalogProjects.labels = { ...sessionMetadataFallback.catalogProjects?.labels };
    if (anchorUsed && anchor.catalogProjects?.scanProjects) {
      localSessionMetadataDeps.catalogProjects.scanProjects = { ...anchor.catalogProjects.scanProjects };
    }
    localSessionMetadataDeps.catalogProjectFallbacks = sessionMetadataFallback;
  }
  // Prior verified Codex bindings ride the trusted state. A full scan rebuilds
  // rows without the stored edge, so a conclusive catalog read that finds no
  // link can only recognize the complete unbind through these keys; the
  // held-entry pass must then keep the derived native label instead of
  // resurrecting the held t3 into the replacement anchor. The check reads only
  // the keys the tick will compare — the frozen rows by direct lookup, plus
  // the confirmed-entry map whose watch-first keys never had a frozen row and
  // that survives a restart — instead of walking every frozen row of the
  // served periods on each tick. The detached map answers for a repricing
  // rebuild's retry too, whose invalidated anchor leaves no frozen state at
  // all while its held-entry pass still carries the parked entries.
  const detachedEntryFallback = options.entryAttributionFallback;
  if (sessionMetadataFallback || detachedEntryFallback) {
    localSessionMetadataDeps.priorT3Bindings = {
      has: (key) => key.startsWith('codex:') && Boolean(
        sessionMetadataFallback?.today?.sessions?.[key]?.t3ThreadId
        || sessionMetadataFallback?.month?.sessions?.[key]?.t3ThreadId
        || sessionMetadataFallback?.allTime?.sessions?.[key]?.t3ThreadId
        || sessionMetadataFallback?.sessionEntries?.[key] === SESSION_ENTRY_T3
        || detachedEntryFallback?.[key] === SESSION_ENTRY_T3
      )
    };
  }
  const emitProgress = (periods) => {
    if (typeof options.onProgress !== 'function') return;
    try { options.onProgress({ ...periods, periodWindows, updatedAt: new Date().toISOString() }); } catch (_) {}
  };
  // Held launch-entry attribution survives an inconclusive read: fill the
  // served rows from the trusted prior state so an unavailable catalog
  // cannot erase a confirmed value that no verified revocation removed.
  // The fresh scan rebuilds every row, so "no evidence this pass" would
  // otherwise read as "never attributed" — and that is exactly what a
  // periodic full scan does to rows the frozen anchor previously served.
  // Sources: the frozen windows, the saved broader periods (a session can
  // be past-only), and the watch-first map. Driven by the held keys, not
  // by walking every historical row of the served periods. Progressive
  // previews apply the same fill before each emit, so a preview never
  // publishes Unknown over a confirmed entry.
  const restoreHeldEntriesFor = (periods) => {
    const trustedPriorState = sessionMetadataFallback || anchor;
    if (!trustedPriorState && !options.entryAttributionFallback) return;
    const priorIndex = trustedPriorState
      ? (trustedPriorState === anchor
        ? (options.sessionEntryIndex || rebuildSessionEntryIndex(trustedPriorState))
        : rebuildSessionEntryIndex(trustedPriorState))
      : Object.keys(options.entryAttributionFallback);
    const heldFor = trustedPriorState
      ? (key) => trustedPriorState.today?.sessions?.[key]?.sessionEntry
        ?? trustedPriorState.month?.sessions?.[key]?.sessionEntry
        ?? trustedPriorState.allTime?.sessions?.[key]?.sessionEntry
        ?? trustedPriorState.sessionEntries?.[key]
      : (key) => options.entryAttributionFallback[key];
    const restoreHeldEntry = (row, key, held) => {
      if (!row || row.sessionEntry === SESSION_ENTRY_T3) return;
      if (localSessionMetadataDeps.revokedT3ThreadKeys.has(key)
        || localSessionMetadataDeps.metadataCache.get(key)?.t3ThreadConflict) return;
      // A recorded WSL merge conflict withholds the key entirely: restoring
      // the host claim would republish a label the verified disagreement has
      // not resolved, even when the WSL side could not read its catalog.
      if (options.wslEntryConflicts instanceof Set
        ? options.wslEntryConflicts.has(key)
        : (options.wslEntryConflicts || []).includes(key)) return;
      // Fill-or-upgrade, mirroring the anchor fill loop: a held `t3`
      // outranks a fresh native label the binding check derived on its own,
      // because only a verified revocation removes a held entry.
      if (held && (!row.sessionEntry || held === SESSION_ENTRY_T3)) row.sessionEntry = held;
    };
    for (const period of periods) {
      for (const key of priorIndex) {
        const held = heldFor(key);
        if (held) restoreHeldEntry(period.sessions?.[key], key, held);
      }
    }
  };
  if (normalizedClients) {
    const selectedSyncClients = targetRequested ? targetClientsCsv : normalizedClients;
    const syncClients = cursorSnapshot ? withoutCursor(selectedSyncClients) : selectedSyncClients;
    if (!options.ampSyncManaged && syncClients.split(',').includes('amp')) {
      await syncAmpForCollection(options, options.signal, () => reportTerminationUnconfirmed('amp-sync'));
    }
    await maybeSyncCursor(syncClients, options.logger, {
      minIntervalMs: selfSyncThrottle.minIntervalForTick(options, 'cursor'),
      explicit: selfSyncSelected(options.forceSelfSync, 'cursor'),
      backfill: options.forceSelfSync === true,
      signal: options.signal,
      timeoutMs: options.selfSyncTimeoutMs,
      terminationOptions: options.subprocessTerminationOptions,
      onTerminationUnconfirmed: () => reportTerminationUnconfirmed('cursor-sync'),
      onFailure: options.onSelfSyncFailed
    });
    if (!options.skipAntigravitySync) {
      const synced = await maybeSyncAntigravity(syncClients, options.logger, options.homeDir || os.homedir(), {
        minIntervalMs: selfSyncThrottle.minIntervalForTick(options, 'antigravity'),
        run: options.runAntigravitySync,
        syncLockPath: options.antigravitySyncLockPath,
        signal: options.signal,
        timeoutMs: options.selfSyncTimeoutMs,
        terminationOptions: options.subprocessTerminationOptions,
        onTerminationUnconfirmed: () => reportTerminationUnconfirmed('antigravity-sync'),
        onFailure: options.onSelfSyncFailed
      });
      if (synced) options.onAntigravitySynced?.();
    }
    throwIfAborted(options.signal);
    throwIfAborted(options.signal);
    let antigravityScanned = !anchorUsed;
    if (anchorUsed) {
      // Anchored ticks ask for Today only and update broader windows exactly
      // via applyPeriodDelta. A full tick can also use one spawn with --window,
      // but it processes the older usage again to rebuild the anchor.
      const scanClients = targetRequested ? targetClientsCsv : normalizedClients;
      let freshPartitions = Object.create(null);
      let useTargetedPartitions = targetRequested;
      if (cachedAntigravityToday) {
        freshPartitions.antigravity = copyAntigravityUsage(cachedAntigravityToday);
      } else if (scanClients) {
        const todayJson = await runTokscaleFn({
          clients: scanClients, flags: ['--today'], commandTimeoutMs, signal: options.signal,
          liveScan: targetRequested && options.watchEvent === true
        });
        throwIfAborted(options.signal);
        const bundle = extractScanBundle(todayJson);
        freshPartitions = bundle.byClient;
        const unattributed = freshPartitions[UNATTRIBUTED_USAGE_CLIENT];
        const attributedClients = Object.keys(freshPartitions).filter((client) => client !== UNATTRIBUTED_USAGE_CLIENT);
        const missingTargets = targetClients.length > 1
          ? targetClients.filter((client) => !Object.prototype.hasOwnProperty.call(freshPartitions, client))
          : [];
        // If every target is missing, a targeted retry would repeat the same
        // scan without resolving whether the entire union was incomplete.
        const allTargetsMissing = missingTargets.length > 0 && missingTargets.length === targetClients.length;
        let hasUnsafeTargetedResult = (
          periodHasUsage(unattributed)
          || attributedClients.some((client) => !targetClientSet.has(client))
          || allTargetsMissing
          || missingTargets.some((client) => periodHasUsage(anchor.todayPartitions[client]))
        );

        // A union can hide cross-attribution, even for a client with no earlier
        // usage today. Verify that previously empty, omitted targets still
        // return no usage before accepting the union.
        if (!hasUnsafeTargetedResult && missingTargets.length > 0) {
          const missingTodayJson = await runTokscaleFn({
            clients: missingTargets.join(','),
            flags: ['--today'],
            commandTimeoutMs,
            signal: options.signal
          });
          throwIfAborted(options.signal);
          hasUnsafeTargetedResult = periodHasUsage(extractScanBundle(missingTodayJson, { partitions: false }).period);
        }

        if (targetRequested && hasUnsafeTargetedResult) {
          // Rebuild all Today partitions when attribution is unsafe or the
          // union omitted usage. Merging a retry into the union could double count.
          const fullTodayJson = await runTokscaleFn({ clients: normalizedClients, flags: ['--today'], commandTimeoutMs, signal: options.signal });
          throwIfAborted(options.signal);
          freshPartitions = extractScanBundle(fullTodayJson).byClient;
          useTargetedPartitions = false;
        } else if (targetRequested) {
          // Empty tokscale output uses the unattributed fallback shape. Keep the
          // anchor's real unattributed partition while clearing the target.
          delete freshPartitions[UNATTRIBUTED_USAGE_CLIENT];
        }
      }
      todayPartitions = useTargetedPartitions
        ? replaceTodayPartitions(anchor.todayPartitions, freshPartitions, targetClients)
        : completeTodayPartitions(freshPartitions, normalizedClients);
      antigravityScanned = !cachedAntigravityToday && (!useTargetedPartitions || targetClientSet.has('antigravity'));
      today = mergeTodayPartitions(todayPartitions);
      if (useTargetedPartitions) {
        for (const [key, session] of Object.entries(today.sessions || {})) {
          if (!targetClientSet.has(session.client) && session.projectId === localSessionMetadataDeps.catalogProjects.today[key]) {
            localSessionMetadataDeps.catalogProjectRows.add(session);
          }
        }
      }
      month = applyPeriodDelta(anchor.month, today, anchor.today);
      allTime = applyPeriodDelta(anchor.allTime, today, anchor.today);
    } else if (normalizedClients) {
      // One windowed scan where the binary supports it: each range otherwise
      // pays the same full load.
      const windowed = await runFullWindowsFn(normalizedClients);
      throwIfAborted(options.signal);
      if (windowed) {
        const todayBundle = extractScanBundle(windowed.today);
        today = todayBundle.period;
        todayPartitions = todayBundle.byClient;
        month = extractScanBundle(windowed.month, { partitions: false }).period;
        if (typeof options.onProgress === 'function') decorateLocalPeriods({ today, month });
        restoreHeldEntriesFor([today, month]);
        emitProgress({ today, month });
        allTime = extractScanBundle(windowed.allTime, { partitions: false }).period;
        if (windowed.daysComplete) {
          nativeDays = {};
          for (const [key, json] of Object.entries(windowed.days)) {
            nativeDays[key] = extractScanBundle(json, { partitions: false }).period;
          }
        }
      } else {
        // Serial on purpose: concurrent scans triple the peak CPU/IO load, which
        // is what let the issue #15 self-trigger loop spike tokscale past 500% CPU.
        const todayJson = await runTokscaleFn({ clients: normalizedClients, flags: ['--today'], commandTimeoutMs, signal: options.signal });
        throwIfAborted(options.signal);
        const todayBundle = extractScanBundle(todayJson);
        today = todayBundle.period;
        todayPartitions = todayBundle.byClient;
        if (typeof options.onProgress === 'function') decorateLocalPeriods({ today });
        restoreHeldEntriesFor([today]);
        emitProgress({ today });
        const monthJson = await runTokscaleFn({ clients: normalizedClients, flags: ['--month'], commandTimeoutMs, signal: options.signal });
        throwIfAborted(options.signal);
        month = extractScanBundle(monthJson, { partitions: false }).period;
        if (typeof options.onProgress === 'function') decorateLocalPeriods({ today, month });
        restoreHeldEntriesFor([today, month]);
        emitProgress({ today, month });
        const allTimeJson = await runTokscaleFn({ clients: normalizedClients, flags: ['--since', allTimeSince], commandTimeoutMs: allTimeTimeoutMs, signal: options.signal });
        throwIfAborted(options.signal);
        allTime = extractScanBundle(allTimeJson, { partitions: false }).period;
      }
    }
    if (antigravityScanned && trackedClientSet.has('antigravity') && options.onAnchorComputed) {
      scannedAntigravityToday = copyAntigravityUsage(todayPartitions?.antigravity || emptyPeriod());
    }
    // Always decorate: session timestamps drive the recency sort regardless of the
    // Projects opt-out (issue #182). decorateLocalPeriods gates only project identity
    // on projectsEnabled, so opting out still costs the timestamp backfill and nothing
    // more.
    if (anchorUsed) {
      // Watch tick: `today` is a fresh scan and must be decorated, but month/
      // allTime are derived from the last full-scan anchor and already carry each
      // session's project label + timestamps through applyPeriodDelta. Decorating
      // them again would re-stat every historical session file every few seconds
      // (the perceived UI stutter). Decorate only today, then propagate its freshly
      // resolved identities onto sessions that started today (absent from the anchor).
      // Upgrade retained identity metadata once, on the usage worker, without
      // rescanning tokens or moving the frozen delta baseline.
      localSessionMetadataDeps.retainedProjectPeriods = { month, allTime };
      decorateLocalPeriods({ today }, { retryMisses: true, deferT3SessionParents: true });
      const upgradeIdentities = anchor.sessionIdentityVersion !== SESSION_IDENTITY_VERSION;
      if (upgradeIdentities) {
        applySessionIdentities({ month, allTime }, options.homeDir || os.homedir(), { ...localSessionMetadataDeps, deferT3SessionParents: true });
      }
      propagateTodayProjects(today, { month, allTime }, { ...localSessionMetadataDeps, t3Titles: anchor.t3Titles, scanTitleClears });
      if (trackedClientSet.has('antigravity')) {
        retainedAntigravityTurns = readRecentAntigravityTurns(options.homeDir || os.homedir(), localSessionMetadataDeps, collectedAt.getTime());
        projectRetainedAntigravityTurns(today, [month, allTime], retainedAntigravityTurns);
      }
      // A delegated child may be new today while its idle parent exists only in
      // the broader anchor. Resolve app links without re-reading transcripts.
      const targets = upgradeIdentities
        ? new Set([month, allTime].flatMap(period => Object.values(period.sessions || {}))) : new Set();
      for (const key of Object.keys(today.sessions || {})) {
        for (const period of [today, month, allTime]) if (period.sessions?.[key]) targets.add(period.sessions[key]);
      }
      sessionIdentitiesComplete = applyT3SessionParents({ today, month, allTime }, options.homeDir || os.homedir(), localSessionMetadataDeps, targets);
        // A verified conflict can revoke a link even when another store is locked.
        for (const key of Object.keys(today.sessions || {})) {
          const currentToday = today.sessions[key];
          const metadata = localSessionMetadataDeps.metadataCache.get(key);
          // A verified conflict is the only entry revocation: the key set is
          // the link-cleanup propagation channel and also carries link-only
          // cleanups (unbound Antigravity rows), which must not strip a launch
          // entry that still has current evidence. The revocation set records
          // what the shared pass itself deleted — the metadata flag exists for
          // Antigravity rows alone, so a Codex conflict reaches the partition
          // and the daily copy only through it.
          const entryRevoked = metadata?.t3ThreadConflict
            || localSessionMetadataDeps.entryRevokedKeys.has(key);
        const revoked = entryRevoked || metadata?.t3ThreadRevoked;
        if (revoked) {
          if (entryRevoked) localSessionMetadataDeps.revokedT3ThreadKeys.add(key);
          for (const period of [today, month, allTime, ...Object.values(todayPartitions)]) {
            const retained = period.sessions?.[key];
            if (!retained) continue;
            if (!retained.t3ThreadId && !retained.t3ParentLink) {
              // An entry-only row has no link to revoke; only a verified
              // conflict invalidates its launch-entry attribution (unbound
              // Antigravity rows also set t3ThreadRevoked for link cleanup).
              if (entryRevoked) delete retained.sessionEntry;
              continue;
            }
            revokeT3SessionLinks(retained);
            delete retained.sessionEntry;
            localSessionMetadataDeps.revokedT3ThreadKeys.add(key);
          }
          // The activity projection keeps its own native view beside the
          // periods; a stale entry there would be copied back onto the row by
          // the projection's retention rules on the next heartbeat. The
          // served summary takes this view from the anchor.
          for (const rows of Object.values(anchor.nativeSessions || {})) {
            const retained = rows?.[key];
            if (!retained) continue;
            const hadLink = Boolean(retained.t3ThreadId || retained.t3ParentLink);
            if (hadLink) revokeT3SessionLinks(retained);
            if (hadLink || entryRevoked) delete retained.sessionEntry;
          }
        }
        const broader = [[anchor.month, month], [anchor.allTime, allTime]];
        // A period-local T3 alias can keep its place while it is verified.
        // If reconciliation removed it, fall back to the native observation.
        if (currentToday.parentSessionId && !currentToday.t3ParentLink) {
          for (const [saved, current] of broader) {
            const retained = current.sessions?.[key];
            if (!saved?.sessions?.[key]?.t3ParentLink || !retained || retained.parentSessionId) continue;
            retained.parentSessionId = currentToday.parentSessionId;
            if (currentToday.parentClient) retained.parentClient = currentToday.parentClient;
          }
        }
        // An untouched client partition can still carry a stale T3 edge
        // into the next targeted tick when the lookup becomes inconclusive.
        const partitionRow = todayPartitions[currentToday.client]?.sessions?.[key];
        if (partitionRow && !revoked) refreshT3SessionLinks(partitionRow, currentToday);
        const savedToday = anchor.today?.sessions?.[key];
        // Fresh scans lack the old T3 edge even if the relationship read
        // could not confirm its removal. Persist only verified changes.
        const todayLinkChanged = savedToday && t3SessionLinksChanged(savedToday, currentToday)
          && (savedToday.t3ThreadId !== currentToday.t3ThreadId || currentToday.parentSessionId
            || localSessionMetadataDeps.completeT3ParentRows.has(currentToday));
        if (!revoked && supportsT3SessionClient(currentToday.client)
          && (todayLinkChanged
          || broader.some(([saved, current]) => {
            const retained = saved?.sessions?.[key];
            return retained && t3SessionLinksChanged(retained, current.sessions?.[key]);
          }))) localSessionMetadataDeps.changedT3ThreadKeys.add(key);
      }
    } else {
      sessionIdentitiesComplete = decorateLocalPeriods({ today, month, allTime }, { retryMisses: true });
    }
    // Final periods: the same held-entry fill the previews applied, now over
    // every period including allTime (see restoreHeldEntriesFor).
    restoreHeldEntriesFor([today, month, allTime]);
    todayPartitions = completeTodayPartitions(todayPartitions, normalizedClients);
    // Partition metadata is internal but must remain as complete as the public
    // period: a later targeted tick re-merges these sessions into `today`.
    propagateTodayProjects(today, Object.values(todayPartitions), { ...localSessionMetadataDeps, projectsFromToday: true });
  }

  // Decoration can replace text after the scan's normalization. Today was
  // freshly decorated even on a watch tick. Normalize broader periods only on
  // full scans; delta merges already normalize the sessions Today touched.
  today = normalizePeriod(today);
  if (!anchorUsed && normalizedClients) {
    month = normalizePeriod(month);
    allTime = normalizePeriod(allTime);
  }

  const weekStartsOn = Number.isInteger(options.weekStartsOn) && options.weekStartsOn >= 0 && options.weekStartsOn <= 6
    ? options.weekStartsOn
    : 1;
  const todayKey = localTodayKey(collectedAt);
  const upgradeRangeLinks = anchorUsed && sessionIdentitiesComplete && anchor.sessionIdentityVersion !== SESSION_IDENTITY_VERSION;
  const changedT3ThreadKeys = localSessionMetadataDeps.changedT3ThreadKeys;
  const refreshRangeLinks = changedT3ThreadKeys.size || localSessionMetadataDeps.revokedT3ThreadKeys.size;
  if (options.nativeRangesEnabled !== true && !upgradeRangeLinks && !refreshRangeLinks) {
    // Another collector may share this anchor; only one that shows native
    // ranges reuses or publishes them.
  } else if (anchorUsed) {
    // The anchor belongs to this date (see anchorUsed). Its past days are over.
    // A persisted copy is checked like any other saved input.
    const revokedLinks = localSessionMetadataDeps.revokedT3ThreadKeys;
    nativePastRanges = matchingNativePastRanges(anchor.nativePastRanges, todayKey,
      upgradeRangeLinks || refreshRangeLinks ? anchor.nativePastRanges?.weekStartsOn : weekStartsOn);
    if ((upgradeRangeLinks || refreshRangeLinks) && nativePastRanges) {
      const periods = Object.fromEntries(Object.entries(nativePastRanges.periods).map(([name, period]) => [name, {
        ...period,
        sessions: Object.fromEntries(Object.entries(period.sessions || {}).map(([key, row]) => [key, { ...row }]))
      }]));
      for (const period of Object.values(periods)) {
        if (upgradeRangeLinks) copySessionLinks(allTime, period, { preserveRangeParents: true });
        for (const key of revokedLinks) {
          if (period.sessions[key]) refreshT3SessionLinks(period.sessions[key], allTime.sessions?.[key], true);
        }
        for (const key of changedT3ThreadKeys) {
          const session = period.sessions[key];
          if (session) refreshT3SessionLinks(session, rangeT3Parent(allTime.sessions?.[key], session, period, allTime));
        }
      }
      nativePastRanges = { ...nativePastRanges, periods };
    }
  } else if (nativeDays) {
    const periods = {};
    const starts = {};
    for (const name of NATIVE_RANGE_NAMES) {
      starts[name] = nativeRangeStart(name, todayKey, weekStartsOn);
      const days = Object.keys(nativeDays).filter((key) => key >= starts[name]);
      periods[name] = mergePeriods(...days.map((key) => nativeDays[key]));
    }
    // Project, title and parent links come from the decorated All Time rows,
    // so a range never reads transcripts the full scan already resolved.
    const { yesterday, ...current } = periods;
    propagateTodayProjects(allTime, current, { ...localSessionMetadataDeps, projectsFromToday: true });
    propagateIdentity(allTime, { yesterday }, { ...localSessionMetadataDeps, projectsFromToday: true });
    nativePastRanges = { todayKey, weekStartsOn, starts, periods };
  }

  // WSL contribution (Windows only; no-op elsewhere). Full tick scans running WSL
  // homes; watch tick reuses the frozen snapshot so the Windows-only delta anchor
  // above stays exact (issue #15). Merged before deriveClientStatus so a client
  // that only exists inside WSL still reports as active.
  //
  // Three WSL refresh modes:
  // 1. refreshWsl (interval or manual anchored tick): scan WSL fresh without
  //    rescanning the broader Windows usage periods.
  // 2. wslAnchor (watch anchored tick): reuse the frozen snapshot — WSL is heavy
  //    and watch ticks fire every few seconds.
  // 3. !anchorUsed (full scan): scan WSL as part of the complete rescan.
  const windowsPeriods = { today, month, allTime };
  let wslBundle = emptyWslBundle();
  let wslDetected = [];
  let wslHomeAttributionOut = null;
  // Verified entry conflicts seen at a merge — two WSL homes claiming
  // different T3 thread ids for one session, or a WSL row disagreeing with
  // the host row. The merges drop the entry themselves, but their markers are
  // object-local and a later merge onto a rebuilt row can resurrect a claim;
  // these keys carry the disagreement to the scrub below, the held maps, and
  // the persistent set that blocks restoration until a conclusive read
  // re-establishes one identity.
  const priorConflictKeys = options.wslEntryConflicts instanceof Set
    ? options.wslEntryConflicts
    : new Set(Array.isArray(options.wslEntryConflicts)
      ? options.wslEntryConflicts.filter((key) => typeof key === 'string' && key) : []);
  const newConflictKeys = new Set();
  if (normalizedClients && options.wslScanEnabled === true) {
    // WSL rows decorate against the WSL homes' own catalog, so the revocations
    // this tick records are WSL-local and scoped to one home: a home's held
    // entries restore only into that home's rows, before the homes merge. Two
    // homes reporting the same session key with different verified T3
    // identities drop the conflicting entry at that merge, a host row with
    // the same key never witnesses for WSL, and one home's verified conflict
    // cannot suppress another home's restore through a shared set.
    const homeRevocations = new Map();
    const homeAttribution = {};
    // Fill-only on purpose: a conclusive WSL read derives the row's own entry,
    // so only a row the WSL catalog left unanswered receives the home's held
    // value back — an interval refresh that cannot read the catalog must not
    // publish Unknown over a confirmed entry and replace the anchor that held
    // it. `wslEntryAttribution` carries that prior attribution per home,
    // separate from the frozen usage bundle a watch tick reuses, so a full
    // scan or a repricing rebuild that rescans WSL fresh still holds evidence
    // from the last scan instead of losing every held entry to the absent
    // bundle. A home that did not run this tick keeps its prior attribution,
    // so its held entries survive its downtime. A key with a recorded conflict
    // is withheld instead: restoring either claim would publish a label the
    // verified disagreement has not resolved.
    const restoreWslHeldEntries = (periods, home) => {
      const prior = options.wslEntryAttribution?.[home];
      if (!periods || !prior) return;
      const revoked = homeRevocations.get(home);
      for (const period of [periods.today, periods.month, periods.allTime]) {
        for (const [key, row] of Object.entries(period?.sessions || {})) {
          if (!row || revoked?.has(key) || priorConflictKeys.has(key)) continue;
          const held = prior[key];
          if (!held) continue;
          if (!row.sessionEntry) {
            row.sessionEntry = held;
            continue;
          }
          // A held Antigravity t3 outranks the fresh native fallback: an
          // unreadable ACP store does not disprove the launch a prior scan
          // proved, and a readable catalog that reports no binding is not a
          // verified conflict. Codex keeps its conclusive unbind — a fresh
          // codex-cli read still replaces the held t3.
          if (held === 't3' && key.startsWith('antigravity:') && row.sessionEntry === 'antigravity-cli') {
            row.sessionEntry = held;
          }
        }
      }
    };
    const decorateWslPeriods = (periods, home) => {
      const revoked = new Set();
      homeRevocations.set(home, revoked);
      applySessionMetadata(periods, home, {
        scopedHome: true,
        resolveProjects: projectsEnabled,
        metadataCache: new Map(),
        revokedT3ThreadKeys: new Set(),
        entryRevokedKeys: revoked
      });
      restoreWslHeldEntries(periods, home);
      // The home's post-restore entries become its prior state for the next
      // scan. Seed from the held map first: a session this scan did not serve
      // keeps its attribution, a served row overwrites it with the entry the
      // current evidence derived, and only a verified revocation removes one
      // — a scan that omits a session is not evidence that its launch is
      // gone. Usage rows never ride the map.
      const entries = { ...(options.wslEntryAttribution?.[home] || {}) };
      for (const period of [periods.today, periods.month, periods.allTime]) {
        for (const [key, row] of Object.entries(period?.sessions || {})) {
          if (revoked.has(key)) delete entries[key];
          else if (row?.sessionEntry) entries[key] = row.sessionEntry;
        }
      }
      homeAttribution[home] = entries;
    };
    const scanWsl = async () => {
      const wslResult = await collectWsl({
        clients: normalizedClients,
        trackedClients: normalizedClients,
        allTimeSince,
        commandTimeoutMs,
        allTimeTimeoutMs,
        signal: options.signal,
        runTokscale: runTokscaleFn,
        logger: options.logger,
        decoratePeriods: decorateWslPeriods,
        conflictKeys: newConflictKeys
      });
      wslBundle = wslResult.bundle;
      wslDetected = wslResult.detected;
      // A merge conflict outlives the row it dropped: a third home merging
      // onto the rebuilt intermediate row would otherwise resurrect a label
      // the verified disagreement has not resolved, so the bundle rows lose
      // the entry and every home's held claim for a conflicted key goes too —
      // the next conclusive read re-establishes one claim from fresh evidence.
      for (const key of newConflictKeys) {
        for (const period of [wslBundle?.today, wslBundle?.month, wslBundle?.allTime]) {
          const row = period?.sessions?.[key];
          if (row) delete row.sessionEntry;
        }
        for (const entries of Object.values(homeAttribution)) {
          if (entries[key]) delete entries[key];
        }
      }
      // Homes the tick scanned replace their prior state; homes that did not
      // run keep theirs, so the merged map travels to the anchor unchanged
      // for them.
      wslHomeAttributionOut = { ...(options.wslEntryAttribution || {}), ...homeAttribution };
    };
    if (options.refreshWsl) {
      await scanWsl();
    } else if (options.wslAnchor) {
      wslBundle = options.wslAnchor;
    } else if (!anchorUsed) {
      await scanWsl();
    }
  }
  // The host periods are already normalized. Re-normalizing them here walked
  // every retained session on each watch tick; only the WSL overlay is new.
  // The overlay reports its own disagreements — a host row can contradict the
  // WSL fold's surviving identity even when the homes agreed.
  today = mergeNormalizedPeriods(windowsPeriods.today, wslBundle.today, newConflictKeys);
  month = mergeNormalizedPeriods(windowsPeriods.month, wslBundle.month, newConflictKeys);
  allTime = mergeNormalizedPeriods(windowsPeriods.allTime, wslBundle.allTime, newConflictKeys);
  // Overlay conflicts drop the merged entry, but a label copied before the
  // disagreement — or a bundle row that already carried one — must not stand:
  // every key this tick's merges reported stays withheld here too.
  for (const key of newConflictKeys) {
    for (const period of [today, month, allTime]) {
      const row = period?.sessions?.[key];
      if (row) delete row.sessionEntry;
    }
  }
  throwIfAborted(options.signal);

  // The renderer intentionally uses the live today period while a day is in
  // progress. Callers that do not defer capture persist the largest complete
  // live snapshot here; startCollector defers it until after transformUsage so
  // the saved value matches the period delivered to the renderer.
  if (
    options.historyEnabled !== false
    && options.dailyHistoryArchiveEnabled
    && options.deferLiveHistoryCapture !== true
  ) {
    try {
      const retainedLive = retainLiveDailyHistory(today, {
        ...(options.dailyHistoryArchiveOptions || {}),
        liveDays: dailyHistoryLiveDays,
        timeZone: periodWindows.timeZone,
        todayKey: periodWindows.today.key,
        pricingRevision: options.pricingRevision,
        writeEnabled: options.dailyHistoryArchiveWriteEnabled
      });
      dailyHistoryLiveDays = (retainedLive.calendars?.[periodWindows.timeZone] || retainedLive).liveDays || {};
    } catch (error) {
      if (typeof options.logger === 'function') options.logger(`daily live history archive failed: ${error.message}`);
    }
  }

  // WSL attribution (Windows only; null elsewhere). detected = markers found,
  // withData = clients whose WSL scan or local parser returned tokens. The gap
  // is the diagnostic (e.g. Hermes detected but unreadable over 9P).
  //
  // Like wslBundle, this is FROZEN between full scans: anchored watch ticks
  // (which skip the WSL scan) reuse the snapshot via options.wslStatus instead
  // of re-probing — otherwise every few-second watch tick would spawn wsl.exe
  // and stall the fast refresh path (issue #15's load concern).
  let wslStatus = null;
  if (platformValue === 'win32' && normalizedClients) {
    const reuseFrozen = !options.refreshWsl && options.wslAnchor && options.wslStatus;
    if (options.wslScanEnabled !== true) {
      wslStatus = { state: 'disabled', detected: [], withData: [] };
    } else if (reuseFrozen) {
      wslStatus = options.wslStatus;
    } else {
      const probe = probeWslStateFn({});
      if (probe !== 'ok') {
        wslStatus = { state: probe, detected: [], withData: [] };
      } else {
        const withData = Object.keys(wslBundle.allTime.clients || {});
        const state = withData.length > 0 ? 'active' : 'no-data';
        wslStatus = { state, detected: wslDetected, withData };
      }
    }
  }

  // This contribution is durable but has no rollout file. Keep it outside
  // windowsPeriods/todayPartitions so exact native watch deltas stay native.
  let codexLocalView = null;
  let codexLocalHistoryReadFailed = false;
  if (trackedClientSet.has('codex') && options.codexLocalUsageEnabled !== false
    && options.codexDotsVisible !== false) {
    try {
      codexLocalView = await readLocalUsageView({
        ...options, store: options.codexLocalUsageStore, now: collectedAt,
        nativePeriod: allTime, projectIdentity,
        resolvePricing: (rows) => resolveLocalUsagePricing(rows, {
          ...options, lookupModelPricing: options.lookupModelPricing || lookupModelPricing,
          commandTimeoutMs: options.pricingTimeoutMs, pricingRevision: options.pricingRevision ?? pricingFingerprint(options)
        })
      });
      throwIfAborted(options.signal);
      if (codexLocalView.sessionKeys.length) {
        today = mergeNormalizedPeriods(today, codexLocalView.today);
        month = mergeNormalizedPeriods(month, codexLocalView.month);
        allTime = mergeNormalizedPeriods(allTime, codexLocalView.allTime);
      }
      options.onCodexLocalUsageComputed?.(codexLocalView);
    } catch (_error) {
      if (options.signal?.aborted) throw abortReason(options.signal);
      codexLocalHistoryReadFailed = !codexLocalView;
      try {
        options.onDiagnosticEvent?.({ subsystem: 'collector', code: 'codex-local-usage-read-failed' });
      } catch (_) {
        // Diagnostic observers must not turn a recoverable ledger error into a failed tick.
      }
    }
  }

  const codexDotsUsage = Boolean(codexLocalView?.sessionKeys?.length && periodHasUsage(codexLocalView.allTime));
  const nativeRangeSnapshot = options.nativeRangesEnabled === true && nativePastRanges?.weekStartsOn === weekStartsOn
    ? composeNativeRanges(nativePastRanges, today, {
      allTimeSince,
      wslAllTime: wslBundle.allTime,
      codexDotsUsage,
      titleMetadata: { ...localSessionMetadataDeps, t3Titles: anchor?.t3Titles, scanTitleClears }
    }) : null;
  if (nativeRangeSnapshot && retainedAntigravityTurns) {
    const { yesterday, ...current } = nativeRangeSnapshot.nativeRanges;
    projectRetainedAntigravityTurns(today, Object.values(current), retainedAntigravityTurns);
  }

  // One filesystem probe per tick, shared by the legacy status and the health
  // record below. Probing twice cost a second pass over every client's roots —
  // including the per-workspace walk Copilot needs — and let one snapshot report
  // a directory as both present and absent when it appeared between the two.
  const sourceChecks = clientSourceChecks(normalizedClients, {
    customScanPaths: options.customScanPaths,
    antigravityAcpPaths,
    env: options.env,
    homeDir: options.homeDir,
    platform: platformValue,
    wslDetected: wslStatus?.detected
  });

  const summary = {
    deviceId,
    hostname: os.hostname(),
    platform: `${process.platform}-${process.arch}`,
    deviceKind: hostDeviceKind(),
    ...(osInfo.name ? { osName: osInfo.name } : {}),
    ...(osInfo.version ? { osVersion: osInfo.version } : {}),
    updatedAt: collectedAt.toISOString(),
    agentVersion,
    ...(agentRuntime ? { agentRuntime } : {}),
    projectsEnabled,
    trackedClients: normalizedClients ? normalizedClients.split(',') : [],
    clientStatus: deriveClientStatus(normalizedClients, allTime, { sourceChecks }),
    wslStatus,
    periodWindows,
    historyAvailable: options.historyEnabled !== false,
    // Private archive hint: these three report requests finished this tick.
    sessionUsageArchiveFullScan: !anchorUsed,
    today,
    month,
    allTime,
    // Local only: syncPayload keeps these off the wire.
    ...nativeRangeSnapshot,
    // A full tick's past days, for the session archive only (usageTransform).
    ...(nativeRangeSnapshot && nativeDays && !anchorUsed
      ? { nativeRangeDays: Object.fromEntries(Object.entries(nativeDays).map(([key, period]) => [key, { sessions: period.sessions }])) }
      : {})
  };
  if (options.dailySessionSyncEnabled === true && nativeRangeSnapshot) {
    const past = nativeDays || anchor?.dailySessionPastDays;
    const dayKeys = nativeRangePastDays(todayKey, true);
    if (dayKeys.every(key => Number.isFinite(past?.[key]?.totalTokens)
      && past[key].sessions && typeof past[key].sessions === 'object' && !Array.isArray(past[key].sessions))
      && String(allTimeSince) <= dayKeys[dayKeys.length - 1]) {
      const days = Object.fromEntries(dayKeys.map(key => [key, {
        ...past[key],
        sessions: Object.fromEntries(Object.entries(past[key].sessions).map(([id, row]) => [id, { ...row }]))
      }]));
      const { metadataCache, revokedT3ThreadKeys, entryRevokedKeys } = localSessionMetadataDeps;
      for (const period of Object.values(days)) {
        for (const [key, row] of Object.entries(period.sessions)) {
          const entryRevoked = metadataCache.get(key)?.t3ThreadConflict || entryRevokedKeys.has(key);
          const revoked = entryRevoked || metadataCache.get(key)?.t3ThreadRevoked;
          if (!revoked) continue;
          if (!(row.t3ThreadId || row.t3ParentLink)) {
            // Entry-only rows keep no link to revoke; a verified conflict
            // still unattributes them and propagates to retained ranges.
            if (entryRevoked) {
              delete row.sessionEntry;
              revokedT3ThreadKeys.add(key);
            }
            continue;
          }
          revokeT3SessionLinks(row);
          delete row.sessionEntry;
          // Same entry-only discipline as the live ranges above: a link-only
          // cleanup must not register as an entry revocation.
          if (entryRevoked) revokedT3ThreadKeys.add(key);
        }
      }
      propagateIdentity(allTime, days, { ...localSessionMetadataDeps, projectsFromToday: true });
      summary.dailySessionPeriods = { ...days, [todayKey]: today };
    }
  }
  // The request ledger is this source's archive. A second per-session archive
  // would resurrect its contribution after a native rollout takes precedence.
  if (codexLocalView) summary.codexLocalSessionKeys = codexLocalView.sessionKeys;
  if (typeof options.onAnchorComputed === 'function') {
    // Reuse the existing catalog-title ledger (historically named t3Titles)
    // for summary overrides too. Provenance never enters published rows.
    const t3Titles = { ...localSessionMetadataDeps.t3Titles };
    for (const key of localSessionMetadataDeps.invalidatedTitleKeys) t3Titles[key] = null;
    for (const [key, meta] of localSessionMetadataDeps.metadataCache) {
      if (meta.t3Title || meta.catalogTitle) t3Titles[key] = meta.t3Title || meta.catalogTitle;
    }
    const catalogTitleSources = { ...localSessionMetadataDeps.catalogTitleSources };
    for (const [key, meta] of localSessionMetadataDeps.metadataCache) {
      if (meta.catalogTitleSource) catalogTitleSources[key] = meta.catalogTitleSource;
    }
    const catalogProjects = localSessionMetadataDeps.catalogProjects;
    for (const period of ['today', 'month', 'allTime']) {
      for (const [key, id] of Object.entries(catalogProjects[period])) {
        const label = windowsPeriods[period]?.sessions?.[key]?.projectLabel;
        if (label) catalogProjects.labels[id] = label;
      }
    }
    // A conflict resolves when this tick's merges reported no disagreement
    // for the key and a conclusive read re-established evidence on the served
    // row: a verified thread id, or a fresh entry derivation — restores for a
    // conflicted key are blocked, so any label on the row came from current
    // evidence. A row the tick did not serve leaves the conflict standing.
    const resolvedConflictKeys = [];
    for (const key of priorConflictKeys) {
      if (newConflictKeys.has(key)) continue;
      const row = today?.sessions?.[key] || month?.sessions?.[key] || allTime?.sessions?.[key];
      if (row && (row.t3ThreadId || row.sessionEntry)) resolvedConflictKeys.push(key);
    }
    const wslEntryConflictsOut = [
      ...new Set([...priorConflictKeys, ...newConflictKeys].filter((key) => !resolvedConflictKeys.includes(key)))
    ].sort();
    options.onAnchorComputed({
      sessionIdentityVersion: sessionIdentitiesComplete ? SESSION_IDENTITY_VERSION : (anchor?.sessionIdentityVersion || 1),
      windowsPeriods,
      todayPartitions,
      ...(scannedAntigravityToday ? { scannedAntigravityToday } : {}),
      t3Titles,
      catalogTitleSources,
      revokedT3ThreadKeys: [...localSessionMetadataDeps.revokedT3ThreadKeys],
      changedT3ThreadKeys: [...changedT3ThreadKeys],
      catalogProjects,
      wslBundle,
      wslStatus,
      ...(wslHomeAttributionOut ? { wslHomeAttribution: wslHomeAttributionOut } : {}),
      wslEntryConflicts: wslEntryConflictsOut,
      ...(nativePastRanges ? {
        // A cold seed cannot check the Dots ledger. Record whether this
        // observation included Dots, leaving it unknown if the ledger was
        // hidden or could not be read.
        nativePastRanges: { ...nativePastRanges, codexDotsUsage: codexLocalView ? codexDotsUsage : undefined }
      } : {}),
      ...(summary.nativeSessions ? { nativeSessions: summary.nativeSessions } : {}),
      ...(summary.nativeProjects ? { nativeProjects: summary.nativeProjects } : {}),
      ...(options.dailySessionSyncEnabled === true && nativeDays ? { dailySessionPastDays: nativeDays } : {})
    });
  }
  assertCollectionCalendar();
  if (options.historyEnabled === false) {
    summary.history = null;
  } else if (options.includeHistory || options.historyBaseline) {
    throwIfAborted(options.signal);
    const history = await collectHistoryOnce({
      clients: cursorSnapshot ? withoutCursor(normalizedClients) : normalizedClients,
      cursorGraph: cursorSnapshot?.graph,
      // Revision 0 has no complete Cursor graph yet. Retain the previous
      // cross-client History until the initial offline snapshot is ready.
      cursorGraphFailed: cursorSnapshot?.revision === 0 || cursorSnapshot?.graphFailed,
      codexLocalGraph: codexLocalView?.graph || null,
      codexLocalHistoryReadFailed,
      historyBaseline: options.historyBaseline,
      historyEnabled: options.historyEnabled,
      commandTimeoutMs: options.historyTimeoutMs,
      capDays: options.historyCapDays,
      timeZone: periodWindows.timeZone,
      todayKey: periodWindows.today.key,
      runGraph: runGraphFn,
      signal: options.signal,
      dailyHistoryArchiveEnabled: options.dailyHistoryArchiveEnabled,
      dailyHistoryArchiveWriteEnabled: options.dailyHistoryArchiveWriteEnabled,
      dailyHistoryArchiveOptions: options.dailyHistoryArchiveOptions,
      dailyHistoryLiveDays,
      homeDir: options.homeDir,
      env: options.env || options.sessionMetadataDeps?.env,
      platform: options.platform,
      qoderHistoryChanged: options.qoderHistoryChanged,
      onQoderLiveDays: options.onQoderLiveDays,
      pricingRevision: options.pricingRevision,
      customPricingActive: options.customPricingActive,
      onHistoryStatus: options.onHistoryStatus,
      onHistoryBaseline: options.onHistoryBaseline,
      logger: options.logger
    });
    throwIfAborted(options.signal);
    assertCollectionCalendar();
    if (history) summary.history = history;
  }
  // After history, so `lastActivityDay` can come from the daily buckets this
  // scan already produced rather than from a second source of truth.
  const clientHealth = deriveClientHealth(normalizedClients, allTime, {
    sourceChecks,
    wslStatus,
    observedAt: collectedAt,
    lastActivityDays: mergeClientActivityDays(
      options.lastActivityDays,
      summary.history,
      today,
      localTodayKey(collectedAt)
    )
  });
  if (clientHealth) summary.clientHealth = clientHealth;
  const activityObservedAt = Date.now();
  const activityProviders = sessionActivityProvidersFor(trackedClientSet);
  const activityOptions = activityProviders.length ? activityReadOptions(options, {
    env: options.env || options.sessionMetadataDeps?.env, homeDir: options.homeDir || os.homedir(),
    customScanPaths: options.customScanPaths, platform: options.platform, now: activityObservedAt
  }, activityProviders) : {};
  const activitySummary = await refreshSessionActivity(summary, activityProviders, options, activityOptions, {
    isCurrent: () => { throwIfAborted(options.signal); return true; },
    now: () => activityObservedAt
  });
  // Activity is observed after scans; it must not re-date their accounting
  // snapshot if that read crosses midnight. Observations retain their own clock.
  assertCollectionCalendar();
  const result = require('./sessionActivityProjection').materializeActivity(activitySummary);
  return result.updatedAt === summary.updatedAt ? result : { ...result, updatedAt: summary.updatedAt };
}

function activityReadOptions(options, extras, providers) {
  const base = { ...options.sessionMetadataDeps, ...extras };
  const readProcessStarts = createProcessStartBatch(base.readProcessStarts);
  const shared = { ...base, readProcessStarts };
  const drivers = [...new Set(providers.map((entry) => entry.t3Driver).filter(Boolean))];
  return { ...shared, ...(drivers.length ? { t3Activity: readT3Activities(shared, drivers) } : {}) };
}

// Whether each tracked client has at least one data directory on disk. Takes
// pre-computed checks when the caller already has them: a tick derives the
// legacy status and the health record from one probe, so the two cannot
// disagree about a directory created between two scans of the same snapshot.
function clientDataDirPresence(clientsCsv, options = {}) {
  const presence = {};
  for (const [client, checks] of Object.entries(options.sourceChecks || clientSourceChecks(clientsCsv, options))) {
    presence[client] = checks.some((check) => check.exists);
  }
  return presence;
}

// Pure detection-status derivation, given the two existing signals per client:
// `active`  — tokscale read all-time usage for it,
// `waiting` — its data directory exists but no usage was found,
// `missing` — no data directory on disk.
function statusFromSignals(clients, presence, usageClients) {
  const status = {};
  for (const client of clients) {
    if (Number(usageClients?.[client] || 0) > 0) status[client] = 'active';
    else if (presence?.[client]) status[client] = 'waiting';
    else status[client] = 'missing';
  }
  return status;
}

function deriveClientStatus(clientsCsv, allTimePeriod, options = {}) {
  const clients = String(clientsCsv || '').split(',').map((value) => value.trim().toLowerCase()).filter(Boolean);
  return statusFromSignals(clients, clientDataDirPresence(clientsCsv, options), allTimePeriod?.clients || {});
}

// The most recent day each client has recorded usage on, read out of the daily
// history buckets this scan already produced. Deliberately not called "last
// used": it is the newest day the collector *holds data for*, which is the
// honest answer to "is this tool quiet, or are we failing to read it". Per-turn
// timestamps would be the stronger signal and tokscale does not expose them.
function clientActivityDaysFromHistory(history) {
  const days = {};
  for (const bucket of history?.daily || []) {
    const key = String(bucket?.date || '').slice(0, 10);
    if (!key) continue;
    for (const [rawClient, usage] of Object.entries(bucket?.perClient || {})) {
      if (Number(usage?.tokens || 0) <= 0) continue;
      // Folds tokscale's aliases onto the umbrella id, so an antigravity-cli day
      // counts as an antigravity day — the same id the health record is keyed on.
      const client = normalizeClientName(rawClient);
      if (!client) continue;
      if (!days[client] || key > days[client]) days[client] = key;
    }
  }
  return days;
}

// A history refresh runs on its own slower cadence than a usage tick, so a tick
// that skipped it keeps the caller's previous map rather than blanking the
// field. Merged per client rather than swapped wholesale: a refresh only carries
// the clients its window still shows, so one that no longer returns a client's
// days must not erase what the last one knew about it. Today's already-collected period is also authoritative for the date: it
// closes the cadence gap without another graph scan. A day only ever moves
// forward, so the newest value wins where sources overlap.
function mergeClientActivityDays(previous, history, todayPeriod, todayKey) {
  const merged = { ...(previous || {}) };
  const candidates = clientActivityDaysFromHistory(history);
  const currentDay = String(todayKey || '').slice(0, 10);
  if (currentDay) {
    for (const [rawClient, tokens] of Object.entries(todayPeriod?.clients || {})) {
      if (Number(tokens || 0) <= 0) continue;
      const client = normalizeClientName(rawClient);
      if (client && (!candidates[client] || currentDay > candidates[client])) {
        candidates[client] = currentDay;
      }
    }
  }
  for (const [client, day] of Object.entries(candidates)) {
    // Per client, newest wins. A plain spread would let a fresh-but-older value
    // push a known day backwards — history is a rolling window and a refresh can
    // legitimately return a shorter one, so "fresh" does not imply "later".
    if (!merged[client] || day > merged[client]) merged[client] = day;
  }
  return merged;
}

// Per-client diagnostics. Every input is a filesystem or subprocess observation
// that only this process can make, which is why the record is built here;
// clientHealth.js owns the shape, the enums and the validation the hub re-runs.
//
// Detail is attached only to clients that are not healthy. A working client is
// fully described by the fixed core, and this record is per client per device on
// a document the hub keeps — so "which of Copilot's two roots is missing" is
// worth its bytes exactly when something is wrong.
function deriveClientHealth(clientsCsv, allTimePeriod, options = {}) {
  const clients = String(clientsCsv || '').split(',').map((value) => value.trim().toLowerCase()).filter(Boolean);
  if (clients.length === 0) return null;
  // Injectable so a test can state the filesystem instead of depending on one:
  // every `overall` below turns on whether a directory exists, which makes the
  // developer's machine and a CI runner disagree about the same input.
  const checksByClient = options.sourceChecks || clientSourceChecks(clientsCsv);
  const usageClients = allTimePeriod?.clients || {};
  const wslDetected = new Set(options.wslStatus?.detected || []);
  const wslWithData = new Set(options.wslStatus?.withData || []);
  const activityDays = options.lastActivityDays || {};
  const throttle = options.selfSyncThrottle || selfSyncThrottle;
  const result = {};
  for (const client of clients) {
    const checks = checksByClient[client] || [];
    const detected = checks.filter((check) => check.exists);
    const liveTokens = Number(usageClients[client] || 0);
    const sync = SELF_SYNCED_CLIENTS.has(client) ? throttle.syncStatus(client) : null;
    const entry = {
      source: {
        state: checks.length === 0 ? 'unknown' : (detected.length > 0 ? 'detected' : 'missing'),
        detectedCount: detected.length,
        checkedCount: checks.length
      },
      collection: { state: sync ? sync.state : 'direct' },
      data: { liveTokens: liveTokens > 0 ? liveTokens : 0 }
    };
    // Kept even for a healthy self-synced client: "last synced two minutes ago"
    // is the answer to "why is today still 0", not a fault report.
    if (sync?.lastAttemptAt) entry.collection.lastAttemptAt = new Date(sync.lastAttemptAt).toISOString();
    if (sync?.lastSuccessAt) entry.collection.lastSuccessAt = new Date(sync.lastSuccessAt).toISOString();
    if (sync?.state === 'failed') {
      if (sync.failureStage) entry.collection.syncFailureStage = sync.failureStage;
      if (sync.detailCode) entry.collection.syncDetailCode = sync.detailCode;
      if (sync.exitCode !== null && sync.exitCode !== undefined) entry.collection.syncExitCode = sync.exitCode;
    }
    const activityDay = activityDays[client];
    if (activityDay) entry.data.lastActivityDay = activityDay;
    const overall = deriveClientOverall(entry);
    // Tools displays this check separately from the official path count, even
    // on a healthy device that would otherwise omit the breakdown.
    if ((overall !== 'healthy' && detected.length < checks.length)
        || checks.some(check => check.id === ANTIGRAVITY_ACP_SOURCE_ID)) {
      entry.source.checks = checks.map(({ id, exists }) => ({ id, exists }));
    }
    if (overall !== 'healthy') {
      const codes = [];
      // Only "nothing at all" is a fault. A client's roots are alternatives, not
      // dependencies — Antigravity's IDE cache, native sources and CLI data are
      // three ways to have it installed, and so are Kiro's three — so a partial
      // set is the normal shape of a normal install. `checks` still ships as
      // neutral evidence of which ones were found.
      if (checks.length > 0 && detected.length === 0) codes.push('source-missing');
      if (sync?.detailCode === 'sync-lock-present') codes.push('sync-lock-present');
      else if (sync?.failureCode) codes.push(sync.failureCode);
      if (detected.length > 0 && liveTokens <= 0) codes.push('no-usage-observed');
      // States a fact, not a cause: a marker without usage can equally mean the
      // tool is installed in that distro and simply unused.
      if (wslDetected.has(client) && !wslWithData.has(client)) codes.push('wsl-detected-no-data');
      // An object per diagnostic even though `code` is the only field today: the
      // extension point is inside the entry, and every diagnostics format worth
      // copying (LSP, ESLint, SARIF, RFC 9457) is shaped this way. Growing an
      // object stays compatible; turning `string[]` into `object[]` would not.
      // Severity is deliberately absent — it depends on which client the code
      // lands on, which only the renderer knows.
      if (codes.length > 0) {
        entry.diagnostics = codes.slice(0, MAX_DIAGNOSTICS_PER_CLIENT).map((code) => ({ code }));
      }
    }
    entry.overall = overall;
    result[client] = entry;
  }
  const health = { version: CLIENT_HEALTH_VERSION, clients: result };
  if (options.observedAt) health.observedAt = new Date(options.observedAt).toISOString();
  return health;
}

// The frozen wslAnchor is only valid to merge into a preview period when it was
// captured in the same calendar window: today only if the anchor is from today,
// month only if from the same month. Otherwise a cross-day / cross-month full
// scan would briefly add the previous period's WSL usage to the preview before
// the final fresh scan corrects it. Returns the WSL period to merge, or null.
function wslPeriodsForPreview(wslAnchor, anchorDateKey, todayKey) {
  if (!wslAnchor) return { today: null, month: null };
  const key = anchorDateKey || '';
  return {
    today: key === todayKey ? wslAnchor.today : null,
    month: key.slice(0, 7) === todayKey.slice(0, 7) ? wslAnchor.month : null
  };
}

function completeTodayPartitions(partitions, clientsCsv) {
  const completed = { ...(partitions || {}) };
  for (const client of normalizeClientsCsv(clientsCsv).split(',').filter(Boolean)) {
    if (!Object.prototype.hasOwnProperty.call(completed, client)) completed[client] = emptyPeriod();
  }
  return completed;
}

function replaceTodayPartitions(current, fresh, targetClients) {
  const next = { ...(current || {}) };
  for (const client of targetClients || []) next[client] = emptyPeriod();
  for (const [client, period] of Object.entries(fresh || {})) next[client] = period;
  return next;
}

function mergeTodayPartitions(partitions) {
  return mergePeriods(...Object.values(partitions || {}));
}

// Keep scanner-native fields available when a catalog removes an override.
// Decoration changes the session rows, so the saved partition owns its rows.
function copyAntigravityUsage(period) {
  return { ...period, sessions: Object.fromEntries(Object.entries(period.sessions).map(([key, row]) => [key, { ...row }])) };
}

function antigravityMetadataStamp(summary) {
  return JSON.stringify(['today', 'month', 'allTime'].map(period =>
    Object.entries(summary[period].sessions).filter(([, row]) => row.client === 'antigravity')
      .map(([key, row]) => [key, row.title, row.projectId, row.projectLabel, row.lastUsedAt, row.turnEnded,
        row.parentSessionId, row.parentClient, row.t3ThreadId, row.t3ParentLink, row.contextTokens, row.contextWindow])));
}

function periodHasUsage(period) {
  if (!period) return false;
  return Number(period.totalTokens || 0) > 0
    || Number(period.costUsd || 0) > 0
    || Object.keys(period.sessions || {}).length > 0;
}

// Accounting keys the saved state holds an attribution for: the frozen
// windows' rows and the watch-first entry map combined. Attributed rows are
// a small minority of the anchor, so both held-entry consumers iterate this
// index instead of enumerating every historical session on each tick.
function rebuildSessionEntryIndex(saved) {
  const index = new Set(Object.keys(saved?.sessionEntries || {}));
  for (const period of [saved?.today, saved?.month, saved?.allTime]) {
    for (const [key, row] of Object.entries(period?.sessions || {})) {
      if (row?.sessionEntry) index.add(key);
    }
  }
  return index;
}

// Accounting-key → confirmed entry from a trusted prior state, in the lookup
// order the restore pass uses (Today, Month, All Time, then the watch-first map).
function sessionEntriesFromState(saved, keys = rebuildSessionEntryIndex(saved)) {
  const entries = {};
  for (const key of keys) {
    const held = saved.today?.sessions?.[key]?.sessionEntry
      ?? saved.month?.sessions?.[key]?.sessionEntry
      ?? saved.allTime?.sessions?.[key]?.sessionEntry
      ?? saved.sessionEntries?.[key];
    if (held) entries[key] = held;
  }
  return entries;
}

function canTargetTodayPartitions(anchor, targetClients) {
  if (!targetClients?.length) return true;
  return Boolean(
    anchor?.todayPartitions
    && !periodHasUsage(anchor.todayPartitions[UNATTRIBUTED_USAGE_CLIENT])
    && targetClients.every((client) => Object.prototype.hasOwnProperty.call(anchor.todayPartitions, client))
  );
}

// Prices affect every scan window. Read the effective file (including entries
// hand-authored outside the widget), and distinguish fork builds whose npm
// version is identical. No transcript cache is changed by this fingerprint.
function pricingFingerprint(options = {}) {
  const pricingPath = options.pricingPath || customPricingPath({
    env: tokscaleEnvWithBlanksDropped(process.env)
  });
  const hash = createHash('sha256');
  hash.update(JSON.stringify(catalogRevision({ env: tokscaleEnvWithBlanksDropped(process.env) })));
  hash.update(pricingPath);
  try { hash.update(fs.readFileSync(pricingPath)); }
  catch (error) { hash.update(`|file:${error.code || 'unreadable'}`); }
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

function antigravityAcpScanPaths(normalizedClients, options) {
  return normalizedClients.split(',').includes('antigravity')
    ? discoverAntigravityAcpPaths({ ...options, env: options.env || options.sessionMetadataDeps?.env })
    : [];
}

function scanSourceFingerprint(normalizedClients, options, acpPaths = antigravityAcpScanPaths(normalizedClients, options)) {
  const catpawRevision = catpawSourcesFingerprint(normalizedClients, options);
  return (catpawRevision ? `|catpaw:${catpawRevision}` : '')
    + (acpPaths.length ? `|antigravityAcp:${JSON.stringify(acpPaths)}` : '');
}

function configFingerprint(clientsCsv, allTimeSince, projectsEnabled = true, customScanPaths = null, pricingRevision = pricingFingerprint(), sourceOptions = {}, sourceRevision = scanSourceFingerprint(normalizeClientsCsv(clientsCsv), sourceOptions)) {
  // Source changes invalidate the persisted anchor before any Today delta.
  const qoderCnProjectsPart = normalizeClientsCsv(clientsCsv).split(',').includes('qodercn')
    ? `|qodercnProjects:${clientSourceRoots('qodercn', sourceOptions).qodercn[0].dir}` : '';
  // Custom scan paths change which files Tokscale reads, so an anchor captured
  // before a path was added or removed must not be reused. Empty when none are
  // configured, keeping the fingerprint (and existing anchors) stable for the
  // common case.
  const qoderPart = normalizeClientsCsv(clientsCsv).split(',').includes('qoder')
    ? `|qoder:${clientSourceRoots('qoder', sourceOptions).qoder[0].dir}` : '';
  const scanKey = customScanPathsFingerprint(customScanPaths);
  const scanPart = scanKey ? `|scan:${scanKey}` : '';
  return `${normalizeClientsCsv(clientsCsv)}|${allTimeSince}|projects:${projectsEnabled !== false ? 'on' : 'off'}${qoderCnProjectsPart}${qoderPart}${scanPart}${sourceRevision}|pricing:${pricingRevision}`;
}

// The one place that decides whether a persisted anchor may be reused, shared by
// startCollector and by the widget's cold-start seed. Two consumers with two
// copies of these rules is how they drift, and a drifted copy shows the previous
// configuration's totals as if they were current.
//
// Returns null when the anchor is unusable at all. Otherwise `capturedAtMs` is
// the moment it was written, or null when that moment cannot be trusted: the
// collector still reuses the periods then and simply forces a full scan, while
// a seed has nothing to stand on and declines.
//
// `allowEarlierDay` is for the seed alone. The collector derives month/allTime
// by adding a fresh Today to the anchor's, which is only exact on the anchor's
// own day. A seed is only shown until the first scan of this run replaces it,
// so yesterday's snapshot still serves it; its periodWindows then let
// aggregation drop the windows that have since ended.
//
// `allowRepricing` is the seed's too. The pricing revision covers the price
// catalogs and the tokscale binary, which an app update always replaces, so
// for the collector it rightly forces a rescan. The seed only needs the same
// clients, sources and windows: the tokens it shows are last-known values, and
// so are costs at the previous prices, until the first scan reprices them.
function validatedSessionEntries(saved) {
  const entries = {};
  for (const [key, value] of Object.entries(saved)) {
    const entry = normalizeSessionEntry(value);
    if (typeof key === 'string' && key.includes(':') && entry) entries[key] = entry;
  }
  return entries;
}

// The per-home WSL attribution map is external input like the rest of the
// anchor: each home maps accounting keys to bounded entry values, and a
// malformed home or entry is dropped rather than restored.
function validatedWslHomeAttribution(saved) {
  const homes = {};
  for (const [home, entries] of Object.entries(saved || {})) {
    if (typeof home !== 'string' || !home || !entries || typeof entries !== 'object'
      || Array.isArray(entries)) continue;
    homes[home] = validatedSessionEntries(entries);
  }
  return homes;
}

function collectorAnchorTrust(saved, options = {}) {
  const { clients = '', allTimeSince = '', projectsEnabled = true, customScanPaths = null, now = new Date() } = options;
  if (!saved || typeof saved.dateKey !== 'string') return null;
  const todayKey = localTodayKey(now);
  if (saved.dateKey !== todayKey && !(options.allowEarlierDay === true && saved.dateKey < todayKey)) return null;
  if (saved.calendarKey !== collectionCalendarKey(now)) return null;
  if (!saved.today || !saved.month || !saved.allTime) return null;
  // A flat provenance ledger cannot prove each period's project source.
  if (Object.keys(saved.catalogProjects || {}).length && !saved.catalogProjects.today) return null;
  // Old Cursor anchors preserve `default` in their broad-period model maps;
  // applying a new `cursor-auto` Today delta to them would split one mode.
  if (normalizeClientsCsv(clients).split(',').includes('cursor') && saved.cursorAutoModelVersion !== 1) return null;
  const fingerprintAt = (revision) => configFingerprint(clients, allTimeSince, projectsEnabled, customScanPaths, revision, options);
  if (saved.configFingerprint !== fingerprintAt(options.pricingRevision ?? pricingFingerprint(options))) {
    if (options.allowRepricing !== true) return null;
    // configFingerprint ends with the pricing revision, so everything else
    // matches exactly when the anchor's own revision reproduces it.
    const anchorPricing = /\|pricing:([0-9a-f]+)$/.exec(String(saved.configFingerprint || ''))?.[1];
    if (!anchorPricing || saved.configFingerprint !== fingerprintAt(anchorPricing)) return null;
  }
  const parsed = Date.parse(saved.fullScanAt || '');
  const capturedAtMs = Number.isFinite(parsed) && parsed <= now.getTime() ? parsed : null;
  return { capturedAtMs };
}

// Force a full scan at least this often even when the anchor is otherwise
// valid, so a long-running session periodically rescans month/allTime
// and picks up any changes that the delta-derivation might miss.
const FULL_SCAN_INTERVAL_MS = 60 * 60 * 1000;
const SESSION_IDENTITY_VERSION = 3;

// Ceiling on how long an unbroken run of watch events may keep deferring the
// tick. Every event clears the pending debounce timer and re-arms a fresh one,
// so a source that changes more often than once per `watchDebounceMs` would
// hold the live refresh back until the interval fallback. Concurrent agents
// streaming to their transcripts do exactly that. The re-arm itself stays — it
// is what keeps a mid-tick event from coalescing — and 5s is the far end of
// the promised 3-5s refresh, so the ceiling only ever fires where the promise
// was already broken.
const WATCH_MAX_WAIT_MS = 5000;

function startCollector(options) {
  const {
    clients, allTimeSince, commandTimeoutMs, deviceId, agentVersion, agentRuntime,
    historyIntervalMs = 15 * 60 * 1000, historyEnabled = true, watchEnabled,
    watchTriggersCollection = true, intervalRequiresActivity = false,
    onUpdate, onPreview, onError, onDiagnosticEvent, logger
  } = options;
  // Normalized once, at the edge. These arrive straight from CLI flags and env
  // vars (TOKEN_MONITOR_WATCH_DEBOUNCE_MS, TOKEN_MONITOR_INTERVAL_MS) by way of
  // a bare Number(), so Infinity and past-32-bit values reach us intact — and
  // setTimeout rewrites those to 1ms, turning the debounce's mid-tick re-arm and
  // the interval loop into spins. Clamping here means no timer below can
  // reintroduce that by forgetting.
  const watchDebounceMs = clampTimerDelayMs(options.watchDebounceMs, 1500);
  // Floored at the debounce: a ceiling shorter than one debounce window would
  // pull every lone event forward and make the debounce itself unobservable.
  const watchMaxWaitMs = Math.max(watchDebounceMs, clampTimerDelayMs(options.watchMaxWaitMs, WATCH_MAX_WAIT_MS));
  const intervalMs = clampTimerDelayMs(options.intervalMs, 5 * 60 * 1000);
  const historyRetryMs = clampTimerDelayMs(options.historyRetryMs, 60 * 1000);
  const watchUsePolling = resolveWatchUsePolling(options.watchUsePolling);
  // Overridable so tests need not build a 20k-entry tree to cross it.
  const watchPollingEntryLimit = Number.isInteger(options.watchPollingEntryLimit) && options.watchPollingEntryLimit >= 0
    ? options.watchPollingEntryLimit
    : WATCH_POLLING_ENTRY_LIMIT;
  const watchNativeForced = watchPollingForbidden();
  const runtimeAbortController = new AbortController();
  const runtimeSignal = runtimeAbortController.signal;
  let startBarrier = options.startBarrier ? Promise.resolve(options.startBarrier) : null;
  let ampImport = null;
  let initialAmpSync = null;
  let ampCacheRevision = 0;
  let publishedAmpCacheRevision = 0;
  let cursorRestartRead = null;
  const trackedClients = new Set(normalizeClientsCsv(clients).split(',').filter(Boolean));
  const ampCacheDir = trackedClients.has('amp')
    ? path.join(tokscaleConfigDir(), 'amp-cache', 'threads') : null;
  let publishedAmpCacheMarker = null;
  function ampCacheMarker() {
    if (!ampCacheDir) return null;
    // Tokscale atomically replaces each export. The directory changes when
    // either this collector or another local process publishes an export.
    try {
      const { ino, mtimeNs } = fs.statSync(ampCacheDir, { bigint: true });
      return `${ino}:${mtimeNs}`;
    } catch (_) { return null; }
  }
  const deviceOsInfo = options.osInfo === undefined
    ? hostOsInfo()
    : normalizeOsInfo(options.osInfo);
  const log = logger || (() => {});
  const normalizedClients = normalizeClientsCsv(clients);
  const sourceOptions = {
    customScanPaths: options.customScanPaths,
    env: options.env || options.sessionMetadataDeps?.env,
    homeDir: options.homeDir,
    platform: options.platform,
    cwdDir: options.cwdDir
  };
  let tickInFlight = false;
  let idleWaiters = [];
  let tickPending = false;
  let pendingForceHistory = false;
  let pendingRefreshTodayHistory = false;
  let pendingAllowHistoryReconciliation = false;
  let pendingRefreshWsl = false;
  let pendingRolloverHistoryRetry = false;
  let pendingForceSelfSync = null;
  let pendingSourceSelfSync = null;
  // null until something is actually pending. Tracked separately from the
  // force-sync flags on purpose: a coalesced replay must stay a full scan
  // unless *every* tick folded into it asked for today-only, and deriving that
  // from a force flag would let a manual refresh quietly become a warm scan.
  let pendingTodayOnly = null;
  // null means no pending scope yet; true means an all-client replay; otherwise
  // this Set is the union of targeted today-only requests waiting behind the
  // active tick. A broader request can upgrade this scope but never narrow it.
  let pendingTargetClients = null;
  let lastHistoryAt = 0;
  let lastTodayHistoryAt = 0;
  let historyBaseline = null;
  let lastHistoryAttemptAt = 0;
  let lastHistorySuccessAt = 0;
  let lastHistoryFailureCode = null;
  let lastHistoryScanDurationMs = null;
  let rolloverHistoryPending = false;
  let rolloverHistoryRetryTimer = null;
  // Last full-scan snapshot; lets watch ticks scan only --today and derive
  // month/allTime exactly (applyPeriodDelta). Reset by every full tick.
  // anchor holds Windows-only periods; wslAnchor is the WSL contribution frozen
  // between full ticks (WSL is not scanned on watch ticks).
  let anchor = null;
  let cachedAntigravityToday;
  let publishedAntigravityMetadata;
  // Display-only copy of the attributed entries the last trusted prior state
  // held (see the held-entry restore). A pricing change clears the anchor
  // before scanning, so a failed repricing scan would otherwise leave the next
  // successful tick with nothing to restore and publish Unknown over a
  // confirmed entry that no verified revocation removed. Refreshed wholesale
  // on every tick that has a trusted prior state; never a usage baseline.
  let entryAttributionFallback = null;
  // Attributed accounting keys of the current anchor (see
  // rebuildSessionEntryIndex). Rebuilt when the anchor is replaced or its
  // identities upgrade; per-tick fill and map writes keep it current
  // incrementally, so consumers iterate attributed keys only.
  let sessionEntryIndex = new Set();
  let wslAnchor = null;
  let wslStatusAnchor = null;
  // Held WSL launch-entry attribution per home, kept apart from the frozen
  // usage bundle so a full scan or a repricing rebuild — neither of which
  // receives that bundle — still knows what the last scan confirmed, and a
  // pricing invalidation cannot erase it with the anchor.
  let wslHomeAttribution = null;
  // Session keys whose verified entry claims conflicted at a merge. While a
  // key sits here, held restores stay blocked — neither claim may republish a
  // label the disagreement has not resolved — until a conclusive read
  // re-establishes one identity on the served row. Persisted with the anchor:
  // a restart must not let the older bundle's claims republish either.
  let wslEntryConflicts = new Set();
  // The last-activity days a history refresh produced, carried across the ticks
  // that skip history. Read back out of the record this collector just published
  // rather than kept as a second copy, so the two cannot drift; a restart simply
  // relearns them from the first tick, which always includes history.
  let activityDaysAnchor = {};
  let codexLocalView = null;
  let codexLocalViewDay = null;
  let codexLocalSource = null;
  let codexDotsVisible = options.codexDotsVisible !== false;
  let codexVisibilityRevision = 0;
  let publishedCodexVisibilityRevision = 0;
  // Keep the highest complete live day in this collector even when another
  // process owns the shared archive. A watch tick can then hand its value to a
  // later full/history tick instead of losing it at the tick boundary.
  let liveDailyHistoryDays = {};
  let pricingRevision = pricingFingerprint(options);
  let antigravityAcpPaths = antigravityAcpScanPaths(normalizedClients, sourceOptions);
  let sourceRevision = scanSourceFingerprint(normalizedClients, sourceOptions, antigravityAcpPaths);
  let lastFullScanAt = 0;
  let pendingWaiters = [];
  let debounceTimer = null;
  // Monotonic ms (performance.now()) by which the current run of watch events
  // must have ticked, or 0 when no run is pending. Not Date.now(): a wall-clock
  // step backwards mid-storm would push the deadline out by the same amount. Set by the first scheduleTick of a run, cleared when
  // a tick actually starts so the next quiet period begins its own run.
  let watchDeadlineAt = 0;
  let intervalTimer = null;
  let stopped = false;
  let activityScheduler = null;
  let pricingRefresher = null;
  let activityWatchReady = false;
  let activityUpdate = null;
  let latestActivitySummary = null;
  let lastTickAttemptAt = 0;
  let lastTickSuccessAt = 0;
  let lastTickFailureAt = 0;
  let lastTickDurationMs = null;
  let lastTickScope = 'full';
  let lastTickReasonCode = null;
  let lastTickFailureCode = null;
  let watchFallbackCode = null;
  let lastWatchFailureCode = null;
  let tickHadFailure = false;
  let antigravitySourceScanDue = false;
  let antigravityStartupSync = null;
  // Direct callers can gate intervals and enable Live debounce independently.
  // Widening a future Live scan after a failure must not wake idle intervals.
  const liveBatch = createWatchBatch();
  const intervalActivity = createWatchBatch();
  let scheduledUsageWatch = false;
  let qoderMigrationRevision = 0;
  let publishedQoderMigrationRevision = 0;
  // Source events waiting on the shared throttle, and the timer that comes back
  // for them. Built here rather than at module scope because its timer has to
  // die with this collector; the throttle it reads deadlines from is shared, so
  // a rebuild inherits the floors it must not reset. `retryMs` mirrors the watch
  // debounce so a catch-up displaced by an in-flight tick lands just after it.
  const sourceSyncQueue = createSourceSyncQueue({
    throttle: selfSyncThrottle,
    retryMs: watchDebounceMs,
    isBusy: () => tickInFlight,
    // The tick that carried this event already scanned against the stale cache,
    // so the catch-up has to rescan the same clients behind the sync.
    onDue: (sourceSelfSync) => runTick('source-sync', {
      todayOnly: true,
      targetClients: sourceSelfSync,
      sourceSelfSync
    })
  });
  const restoreCursorSource = kind => sourceSyncQueue.restore(['cursor'], kind);
  const selfSyncedClients = normalizeClientsCsv(clients).split(',').filter((client) => SELF_SYNCED_CLIENTS.has(client));
  const nonCursorSyncSelection = selection => selection === true
    ? SELF_SYNC_KINDS.filter(client => client !== 'cursor')
    : Array.isArray(selection) ? selection.filter(client => client !== 'cursor') : selection;
  let publishedCursorRevision = trackedClients.has('cursor') ? -1 : 0;
  const cursorSource = trackedClients.has('cursor') ? createCursorUsageSource({
    signal: runtimeSignal,
    context: { day: localTodayKey(collectionDate(options.now)), pricing: pricingRevision, calendar: collectionCalendarKey(collectionDate(options.now)) },
    sync: (syncOptions) => maybeSyncCursor('cursor', log, {
      ...syncOptions,
      onCursorLoginChanged: options.onCursorLoginChanged,
      terminationOptions: options.subprocessTerminationOptions,
      onTerminationUnconfirmed: () => emitDiagnosticEvent({ subsystem: 'collector', code: 'subprocess-termination-unconfirmed', operation: 'cursor-sync' })
    }),
    async read(context, signal) {
      const scan = options.runTokscale || runTokscale;
      const graph = options.runGraph || runTokscaleGraph;
      const input = {
        clients: 'cursor', commandTimeoutMs, signal,
        customScanPaths: options.customScanPaths, homeDir: options.homeDir,
        workspaces: options.projectsEnabled !== false,
        terminationOptions: options.subprocessTerminationOptions,
        offline: true, cursorLifecycleHeld: true,
        timeZone: context.calendar.split('|')[0]
      };
      const next = {};
      // Keep all windows and History on one cache/account generation. The
      // windowed scan also supplies the native-range days; an injected or
      // older scanner keeps the three serial scans and no days.
      const plan = options.runTokscale ? null : planScanWindows(context.day, allTimeSince, options);
      const reports = plan
        ? await runTokscaleWindows({ ...input, windows: plan.windows, commandTimeoutMs: allTimeScanTimeoutMs(options) })
        : null;
      throwIfAborted(signal);
      if (reports) {
        const { periods, days } = readScanWindows(plan, reports);
        const metadata = { resolveProjects: options.projectsEnabled !== false };
        for (const report of Object.values(periods)) applyTokscaleSessionMetadata(report, metadata);
        Object.assign(next, periods);
        if (days.length) {
          next.days = {};
          for (const { name, report } of days) {
            applyTokscaleSessionMetadata(report, metadata);
            next.days[name] = report;
          }
        }
      } else {
        for (const [period, flags] of [['today', ['--today']], ['month', ['--month']], ['allTime', ['--since', allTimeSince]]]) {
          next[period] = await scan({ ...input, flags, commandTimeoutMs: period === 'allTime' ? allTimeScanTimeoutMs(options) : commandTimeoutMs });
          throwIfAborted(signal);
          applyTokscaleSessionMetadata(next[period], { resolveProjects: options.projectsEnabled !== false });
        }
      }
      next.graph = null;
      if (historyEnabled) {
        try {
          next.graph = await graph({ ...input, commandTimeoutMs: options.historyTimeoutMs || HISTORY_TIMEOUT_MS });
        } catch (error) {
          throwIfAborted(signal);
          next.graphFailed = true;
          log(`cursor history scan failed: ${error.message}`);
        }
      }
      throwIfAborted(signal);
      // The next local tick also fences pricing changes during publication.
      if (localTodayKey(collectionDate(options.now)) !== context.day || pricingFingerprint(options) !== context.pricing
        || collectionCalendarKey(collectionDate(options.now)) !== context.calendar) {
        throw new Error('Cursor snapshot inputs changed during cache scan');
      }
      return next;
    },
    onChange({ changed }) {
      // The revision starts over with the process. The first read after a
      // restart counts as published when it is the usage the anchor was built
      // from, so a valid anchor keeps its Today-only tick.
      if (publishedCursorRevision === -1 && anchor?.cursorSnapshotKey
        && snapshotUsageKey(cursorSource.getSnapshot()) === anchor.cursorSnapshotKey) {
        publishedCursorRevision = cursorSource.getSnapshot().revision;
        changed = false;
      }
      // The restart tick waiting on this read collects it next.
      if (cursorRestartRead) return;
      if (!stopped) void runTick('cursor-cache', {
        ...(changed ? { forceHistory: true } : { todayOnly: true, targetClients: ['cursor'] }),
        cursorSnapshotRefresh: true
      });
    },
    onError: error => log(`cursor cache scan failed: ${error.message}`)
  }) : null;
  let initialCollectionComplete = false;
  const watchers = [];
  let watchedDirectoryKey = null;
  // A custom Codex root's watch policy depends on whether it is a Codex home
  // yet. It becomes one when Codex first writes there, usually between hourly
  // full scans, so successful Today ticks recheck it too and rebuild the
  // watcher on a change; otherwise idle title lookups re-trigger collection
  // until the next full scan.
  let watchedCodexHomes = '';
  const customCodexHomes = () => (trackedClients.has('codex')
    ? (normalizeCustomScanPaths(sourceOptions.customScanPaths, { platform: sourceOptions.platform || process.platform }).codex || [])
      .map((dir) => path.resolve(canonicalWatchPath(dir))).filter(isCodexHome)
    : []);
  // Sticky: once the kernel has refused us watch descriptors, every later
  // rebuild (a client gaining or losing a data directory) stays on polling for
  // the rest of the process. Retrying native events on each rebuild would just
  // rediscover the same exhausted budget.
  let watchDescriptorFallback = false;
  // Also sticky: set when polling would have to cover more than
  // WATCH_POLLING_ENTRY_LIMIT paths. No watcher runs from then on, and the
  // interval loop stops waiting for watch activity, since none can arrive.
  let watchIntervalFallback = false;
  // Sticky as well: the watch host switched to polling on its own.
  let watchHostPolling = false;

  function emitDiagnosticEvent(event) {
    try {
      onDiagnosticEvent?.(event);
    } catch (_) {
      // Diagnostics observers must never affect collection or watcher state.
    }
  }

  function tickReasonCode(reason) {
    const value = String(reason || '').trim().toLowerCase();
    if (value.startsWith('watch:')) return 'watch-event';
    if (value.startsWith('client:')) return 'targeted-client';
    if (value === 'source-sync') return 'source-sync';
    if (value === 'coalesced') return 'coalesced';
    if (value === 'interval') return 'interval';
    if (value === 'manual') return 'manual';
    return 'other';
  }

  function tickScopeCode(tickOptions = {}) {
    if (tickOptions.todayOnly === true && Array.isArray(tickOptions.targetClients) && tickOptions.targetClients.length > 0) {
      return 'targeted';
    }
    return tickOptions.todayOnly === true ? 'today' : 'full';
  }

  function timestampOrNull(value) {
    return Number.isFinite(Number(value)) && Number(value) > 0
      ? new Date(Number(value)).toISOString()
      : null;
  }

  function cloneDiagnosticValue(value) {
    if (value === null || value === undefined) return value ?? null;
    try { return JSON.parse(JSON.stringify(value)); } catch (_) { return null; }
  }

  // On-disk anchor: persist full-scan snapshots so the collector can reuse
  // month/allTime across restarts. On the first interval tick the anchor is
  // valid for today and configFingerprint matches, only --today is scanned
  // and month/allTime are derived via applyPeriodDelta.
  const anchorPath = path.join(sharedDataDir(), 'collector-anchor.json');
  let pendingAnchorWrite;
  let anchorWrites;
  let deferredAnchorWrite = null;
  // Snapshot parked by a failed drain attempt; the next queued write
  // supersedes it and restarts the drain. Display attribution only.
  let pendingAnchorRetry;
  // A failed write that parks after stop() gets exactly one further attempt:
  // stop()'s last-chance check has already run by then, and no later tick
  // would consume the parked copy before the process exits.
  let stopWriteRetried = false;
  // Watch-first entries carried across a full rebuild that invalidated the
  // anchor (a pricing or source change). Display attribution only.
  let detachedSessionEntries = null;
  function restoreAnchor() {
    if (options.anchorPersistenceEnabled === false) return;
    try {
      const saved = readJson(anchorPath, null);
      const trust = collectorAnchorTrust(saved, {
        clients,
        allTimeSince,
        projectsEnabled: options.projectsEnabled,
        customScanPaths: options.customScanPaths,
        pricingRevision,
        // Evaluate the injected clock: collectionDate supports function-valued
        // clocks, and collectorAnchorTrust needs the Date itself.
        now: collectionDate(options.now),
        ...sourceOptions
      });
      if (trust) {
        anchor = {
          dateKey: saved.dateKey,
          calendarKey: saved.calendarKey,
          sessionIdentityVersion: saved.sessionIdentityVersion,
          // Normalize persisted periods once at the disk boundary so warm ticks
          // and downstream archive replay never see legacy aliases or missing maps.
          today: normalizePeriod(saved.today, { projectsEnabled: options.projectsEnabled }),
          month: normalizePeriod(saved.month, { projectsEnabled: options.projectsEnabled }),
          allTime: normalizePeriod(saved.allTime, { projectsEnabled: options.projectsEnabled }),
          t3Titles: saved.t3Titles,
          todayT3Titles: saved.todayT3Titles,
          catalogTitleSources: saved.catalogTitleSources,
          catalogProjects: saved.catalogProjects,
          ...(typeof saved.cursorSnapshotKey === 'string' ? { cursorSnapshotKey: saved.cursorSnapshotKey } : {}),
          ...(saved.nativePastRanges && typeof saved.nativePastRanges === 'object' ? { nativePastRanges: saved.nativePastRanges } : {}),
          ...(options.dailySessionSyncEnabled === true && saved.dailySessionPastDays
            && typeof saved.dailySessionPastDays === 'object' && !Array.isArray(saved.dailySessionPastDays)
            ? { dailySessionPastDays: saved.dailySessionPastDays } : {}),
          // The anchor file is external input: only bounded entry values for
          // well-formed accounting keys are restored from the display map.
          ...(saved.sessionEntries && typeof saved.sessionEntries === 'object'
            ? { sessionEntries: validatedSessionEntries(saved.sessionEntries) } : {}),
          // Per-client partitions are deliberately rebuilt by the first
          // anchored all-client tick after restart. Persisted partitions
          // could be stale for clients that changed while the app was down.
          todayPartitions: null
        };
        // Don't restore a persisted WSL snapshot when WSL scanning is now off —
        // the configFingerprint intentionally ignores the toggle (host periods
        // stay valid), so without this gate a warm-scan preview would briefly
        // re-merge the old WSL totals before the first full tick clears them.
        wslAnchor = options.wslScanEnabled === true ? (saved.wslBundle || null) : null;
        wslStatusAnchor = options.wslScanEnabled === true ? (saved.wslStatus || null) : null;
        wslHomeAttribution = options.wslScanEnabled === true && saved.wslHomeAttribution
          ? validatedWslHomeAttribution(saved.wslHomeAttribution) : null;
        wslEntryConflicts = options.wslScanEnabled === true && Array.isArray(saved.wslEntryConflicts)
          ? new Set(saved.wslEntryConflicts.filter((key) => typeof key === 'string' && key && key.length <= 200).slice(0, 500))
          : new Set();
        // A saved legacy range has no extra day for daily publication. Keep the
        // anchor for previews and let the first interval tick rebuild it.
        const needsDailyRescan = options.dailySessionSyncEnabled === true
          && anchor.nativePastRanges && !anchor.dailySessionPastDays;
        // An untrustworthy capture time leaves lastFullScanAt at 0, which forces
        // a full scan on the first interval tick (see loop()).
        if (trust.capturedAtMs !== null && !needsDailyRescan) lastFullScanAt = trust.capturedAtMs;
        // The row copies are external input too: only bounded values survive,
        // so an invalid one cannot shadow a valid entry from another window.
        // The saved native views (the past ranges and the session projection)
        // ride the same rule — a restored value the store would not produce
        // must not come back as a filter choice.
        for (const period of [anchor.today, anchor.month, anchor.allTime,
          ...Object.values(anchor.dailySessionPastDays || {}),
          ...Object.values(anchor.nativePastRanges?.periods || {})]) {
          for (const row of Object.values(period?.sessions || {})) {
            if (row?.sessionEntry !== undefined && !normalizeSessionEntry(row.sessionEntry)) {
              delete row.sessionEntry;
            }
          }
        }
        // The session projection keeps its rows directly under each period.
        for (const rows of Object.values(anchor.nativeSessions || {})) {
          for (const row of Object.values(rows || {})) {
            if (row?.sessionEntry !== undefined && !normalizeSessionEntry(row.sessionEntry)) {
              delete row.sessionEntry;
            }
          }
        }
        sessionEntryIndex = rebuildSessionEntryIndex(anchor);
        entryAttributionFallback = sessionEntriesFromState(anchor, sessionEntryIndex);
      }
    } catch (_) {}
  }

  async function drainAnchorWrites() {
    while (pendingAnchorWrite !== undefined) {
      const contents = pendingAnchorWrite;
      pendingAnchorWrite = undefined;
      const tempPath = `${anchorPath}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await fs.promises.mkdir(path.dirname(anchorPath), { recursive: true });
        await fs.promises.writeFile(tempPath, contents, { flag: 'wx', mode: 0o600, flush: true });
        // Windows can temporarily deny replacement while another process reads the file.
        for (const retryDelay of [25, 50, 100, 0]) {
          try {
            await fs.promises.rename(tempPath, anchorPath);
            break;
          } catch (error) {
            if (!retryDelay || (error.code !== 'EPERM' && error.code !== 'EBUSY')) throw error;
            await delay(retryDelay);
          }
        }
      } catch (error) {
        // The previous anchor remains readable if a write or replacement fails.
        if (error.code !== 'EEXIST') await fs.promises.unlink(tempPath).catch(() => {});
        // The in-memory anchor changed without reaching disk, so the saved copy
        // is older than the served attribution. Park the snapshot for a later
        // tick instead of re-entering the while loop: a destination that stays
        // unwritable would otherwise spin the drain forever, and stop() does
        // not interrupt it. Display attribution only — usage accounting never
        // reads this.
        pendingAnchorRetry = contents;
        // stop()'s last-chance check ran before this failure, so a snapshot
        // parked with nothing queued behind it has no later tick to consume
        // it and whenIdle() would resolve with the newest snapshot
        // unwritten. One further full attempt stays finite; a destination
        // that still refuses keeps the parked snapshot and its loss stands.
        // A snapshot parked while another write is already queued skips the
        // retry: the queued snapshot supersedes it and the drain carries on.
        if (stopped && pendingAnchorWrite === undefined && !stopWriteRetried) {
          stopWriteRetried = true;
          pendingAnchorWrite = contents;
          pendingAnchorRetry = undefined;
          continue;
        }
      }
    }
    anchorWrites = undefined;
  }

  function queueAnchorWrite(tickPricingRevision, tickSourceRevision) {
    deferredAnchorWrite = null;
    if (options.anchorPersistenceEnabled === false || !anchor) return;
    try {
      // A retry parks itself here instead of spinning the drain; the fresh
      // snapshot supersedes it and restarts the write.
      pendingAnchorWrite = pendingAnchorRetry;
      pendingAnchorRetry = undefined;
      // Snapshot this tick's baseline before later ticks can mutate it. While
      // a write is in flight, only the latest pending snapshot is retained.
      pendingAnchorWrite = JSON.stringify({
        dateKey: anchor.dateKey,
        calendarKey: anchor.calendarKey,
        sessionIdentityVersion: anchor.sessionIdentityVersion,
        cursorAutoModelVersion: 1,
        today: anchor.today,
        month: anchor.month,
        allTime: anchor.allTime,
        t3Titles: anchor.t3Titles,
        todayT3Titles: anchor.todayT3Titles,
        catalogTitleSources: anchor.catalogTitleSources,
        catalogProjects: anchor.catalogProjects,
        wslBundle: wslAnchor,
        wslStatus: wslStatusAnchor,
        ...(wslHomeAttribution ? { wslHomeAttribution } : {}),
        ...(wslEntryConflicts.size ? { wslEntryConflicts: [...wslEntryConflicts].sort() } : {}),
        ...(anchor.nativeSessions ? { nativeSessions: anchor.nativeSessions } : {}),
        ...(anchor.nativeProjects ? { nativeProjects: anchor.nativeProjects } : {}),
        ...(anchor.cursorSnapshotKey ? { cursorSnapshotKey: anchor.cursorSnapshotKey } : {}),
        // Watch ticks after a restart reuse the anchor; without its past days
        // the native ranges would wait for the next full scan.
        ...(anchor.nativePastRanges ? { nativePastRanges: anchor.nativePastRanges } : {}),
        ...(anchor.dailySessionPastDays ? { dailySessionPastDays: anchor.dailySessionPastDays } : {}),
        ...(anchor.sessionEntries && Object.keys(anchor.sessionEntries).length
          ? { sessionEntries: anchor.sessionEntries } : {}),
        configFingerprint: configFingerprint(clients, allTimeSince, options.projectsEnabled, options.customScanPaths, tickPricingRevision, sourceOptions, tickSourceRevision),
        fullScanAt: new Date(lastFullScanAt).toISOString()
      });
      anchorWrites ||= drainAnchorWrites();
    } catch (_) {}
  }

  function resolveWaiters(waiters, result) {
    for (const resolve of waiters) resolve(result);
  }

  function clearRolloverHistoryRetry() {
    if (rolloverHistoryRetryTimer) clearTimeout(rolloverHistoryRetryTimer);
    rolloverHistoryRetryTimer = null;
  }

  function settleRolloverHistoryAttempt(success, retryAttempt) {
    if (!rolloverHistoryPending) return;
    if (success || retryAttempt) {
      rolloverHistoryPending = false;
      clearRolloverHistoryRetry();
      return;
    }
    if (rolloverHistoryRetryTimer || stopped) return;
    rolloverHistoryRetryTimer = setTimeout(() => {
      rolloverHistoryRetryTimer = null;
      if (stopped || !rolloverHistoryPending) return;
      // One targeted retry closes a transient midnight graph failure without
      // making every few-second watch event pay for another History scan. A
      // second failure falls back to the normal History interval.
      void runTick('history-rollover-retry', {
        forceHistory: true,
        rolloverHistoryRetry: true,
        todayOnly: true
      });
    }, historyRetryMs);
  }

  const pricingChangedDuringScan = Symbol('pricing changed during scan');
  const sourcesChangedDuringScan = Symbol('scan sources changed during scan');

  async function performTick(reason, tickOptions = {}) {
    const ampImportInProgress = Boolean(ampImport);
    const tickAmpCacheRevision = ampCacheRevision;
    const tickAmpCacheMarker = ampImportInProgress ? publishedAmpCacheMarker : ampCacheMarker();
    const ampHistoryChanged = !ampImportInProgress
      && (tickAmpCacheRevision !== publishedAmpCacheRevision || tickAmpCacheMarker !== publishedAmpCacheMarker);
    const tickQoderMigrationRevision = qoderMigrationRevision;
    const qoderHistoryChanged = tickQoderMigrationRevision !== publishedQoderMigrationRevision;
    if (ampHistoryChanged || qoderHistoryChanged) {
      // A source import can change older usage. Keep the full scan due until
      // those changes have been published, including after a failed scan.
      tickOptions = { ...tickOptions, todayOnly: false, targetClients: [], forceHistory: true };
    }
    // A startup scan can read the existing cache while the deferred sync
    // uses the same targeted catch-up path as an Antigravity source change.
    const skipAntigravitySync = options.deferAntigravityStartupSync === true
      && !initialCollectionComplete
      && trackedClients.has('antigravity')
      && !selfSyncSelected(tickOptions.forceSelfSync, 'antigravity')
      && !selfSyncSelected(tickOptions.sourceSelfSync, 'antigravity')
      && selfSyncThrottle.msUntilDue('antigravity', selfSyncThrottle.minIntervalForTick(tickOptions, 'antigravity')) === 0
      && antigravityDataPresent(options.homeDir || os.homedir());
    const visibilityRevision = codexVisibilityRevision;
    const tickStartedAt = Date.now();
    const collectedAt = collectionDate(options.now);
    const todayKey = localTodayKey(collectedAt);
    const tickCalendarKey = collectionCalendarKey(collectedAt);
    const timezoneChanged = Boolean(anchor && anchor.calendarKey !== tickCalendarKey);
    const tickPricingRevision = pricingFingerprint(options);
    const sessionMetadataFallback = anchor;
    // The attributed-key index rides the same anchor, so the snapshot stays
    // proportional to attributed keys instead of re-enumerating every row.
    if (anchor) entryAttributionFallback = sessionEntriesFromState(anchor, sessionEntryIndex);
    const pricingChanged = tickPricingRevision !== pricingRevision;
    antigravityAcpPaths = antigravityAcpScanPaths(normalizedClients, sourceOptions);
    const tickSourceRevision = scanSourceFingerprint(normalizedClients, sourceOptions, antigravityAcpPaths);
    const sourcesChanged = tickSourceRevision !== sourceRevision;
    if (pricingChanged || sourcesChanged || timezoneChanged) {
      deferredAnchorWrite = null;
      // Watch-first confirmed entries outlive the invalidated anchor: the
      // rebuilt anchor has no usage row for them until a scan sees the
      // session again, so the map carries them across the rebuild. Only a
      // trusted anchor replaces the detached copy — a second invalidation
      // while the rebuild has not succeeded yet (anchor still null) must
      // preserve the parked entries.
      if (anchor) detachedSessionEntries = sessionEntriesFromState(anchor, sessionEntryIndex);
      anchor = null;
      cachedAntigravityToday = undefined;
      wslAnchor = null;
      wslStatusAnchor = null;
      // wslHomeAttribution deliberately survives: the rebuild rescans WSL
      // fresh, and its held entries restore from this map exactly like an
      // ordinary full scan's do. Clearing it here would publish Unknown over
      // a confirmed entry an ordinary full scan with the same unavailable
      // read would keep.
      liveDailyHistoryDays = {};
      lastFullScanAt = 0;
      lastHistoryAt = 0;
      pricingRevision = tickPricingRevision;
      sourceRevision = tickSourceRevision;
    }
    // The previous live DAY becomes durable history at local midnight. Finalize
    // it before publishing the new day, even when the normal History interval
    // is not due yet, so fixed ranges never wait for the next scheduled graph.
    const previousDay = anchor?.dateKey || historyBaseline?.dateKey;
    const localDayRolledOver = Boolean(previousDay && previousDay !== todayKey);
    if (localDayRolledOver && historyEnabled) rolloverHistoryPending = true;
    const requestedTargetClients = [...new Set(normalizeClientsCsv(tickOptions.targetClients).split(',').filter(Boolean))];
    const targetAnchorReady = canTargetTodayPartitions(anchor, requestedTargetClients);
    const targeted = tickOptions.todayOnly && anchor?.dateKey === todayKey && targetAnchorReady;
    const coversStartupSync = !targeted || requestedTargetClients.length === 0 || requestedTargetClients.includes('antigravity');
    // Only startup imports can make the initial historical snapshot stale.
    // Promote the covering tick before selecting ranges, including when a
    // manual refresh takes the queued sync or a publication needs a retry.
    const reconcileAntigravityStartup = coversStartupSync && (
      antigravityStartupSync === 'synced'
      || (antigravityStartupSync === 'pending'
        && antigravityDataPresent(options.homeDir || os.homedir())
        && selfSyncThrottle.msUntilDue('antigravity', selfSyncThrottle.minIntervalForTick(tickOptions, 'antigravity')) === 0)
    );
    if (reconcileAntigravityStartup) tickOptions = { ...tickOptions, todayOnly: false };
    const forceHistory = Boolean(tickOptions.forceHistory) || reconcileAntigravityStartup || localDayRolledOver
      || pricingChanged || sourcesChanged || timezoneChanged;
    if (localDayRolledOver || pricingChanged || sourcesChanged || timezoneChanged
      || ampHistoryChanged || qoderHistoryChanged || visibilityRevision !== publishedCodexVisibilityRevision) historyBaseline = null;
    const historyNeedsReconciliation = !historyBaseline || lastHistoryFailureCode
      || collectedAt.getTime() - historyBaseline.reconciledAt >= FULL_HISTORY_INTERVAL_MS;
    // Leave scheduled reconciliation due when a manual refresh has a usable baseline.
    const explicitTodayHistory = tickOptions.todayOnly && tickOptions.refreshTodayHistory
      && !tickOptions.allowHistoryReconciliation && historyBaseline;
    let includeHistory = (forceHistory || (historyNeedsReconciliation && !explicitTodayHistory)) && shouldIncludeHistory(
      collectedAt.getTime(),
      lastHistoryAt,
      historyIntervalMs,
      forceHistory,
      historyEnabled
    );
    if (includeHistory) {
      lastHistoryAt = collectedAt.getTime();
      lastHistoryAttemptAt = tickStartedAt;
    }
    let historyScanSucceeded = !includeHistory;
    let anchored = Boolean(tickOptions.todayOnly && anchor && anchor.dateKey === todayKey);
    // Smart intervals inspect the same pending clients that manual and queued
    // scans consume. Claim only this pass's scope before the first await, so
    // writes during collection, even to the same client, remain pending.
    let retryIntervalActivity = intervalRequiresActivity && intervalActivity.claim(anchored && targetAnchorReady ? requestedTargetClients : []);
    const refreshWsl = Boolean(tickOptions.refreshWsl);
    const hadPreviousFailure = tickHadFailure;
    lastTickAttemptAt = tickStartedAt;
    lastTickReasonCode = tickReasonCode(reason);
    lastTickScope = tickScopeCode(tickOptions);
    try {
      // Coalesced ticks and pricing replays also enter here directly. Fence
      // every scan, not just the initiating runTick, against an older snapshot.
      const cursorContext = { day: todayKey, pricing: tickPricingRevision, calendar: tickCalendarKey };
      if (cursorSource && !cursorSource.contextMatches(cursorContext)) await cursorSource.ensureContext(cursorContext);
      const tickCursorSnapshot = cursorSource?.getSnapshot();
      if (tickCursorSnapshot && tickCursorSnapshot.revision !== publishedCursorRevision) {
        anchored = false;
        historyBaseline = null;
        includeHistory = historyEnabled;
        historyScanSucceeded = !includeHistory;
        if (includeHistory) {
          lastHistoryAt = collectedAt.getTime();
          lastHistoryAttemptAt = tickStartedAt;
        }
      }
      const baseline = historyBaseline;
      const refreshTodayHistory = !includeHistory && baseline
        && shouldIncludeHistory(collectedAt.getTime(), lastTodayHistoryAt, historyIntervalMs, tickOptions.refreshTodayHistory === true, historyEnabled);
      if (refreshTodayHistory) lastTodayHistoryAt = collectedAt.getTime();
      let captured = null;
      let nextHistoryBaseline = null;
      let tickLocalView = null;
      let sourceChangeObserved = false;
      const targetClients = anchored && targetAnchorReady ? requestedTargetClients : [];
      // A catalog write can refresh metadata alone once real usage and the
      // current Today anchor are available and no reconciliation is due.
      const catalogOnly = Boolean(tickOptions.antigravityCatalogOnly && cachedAntigravityToday
        && !includeHistory && !refreshTodayHistory && !refreshWsl && !antigravitySourceScanDue
        && targetClients.length === 1 && targetClients[0] === 'antigravity');
      const scansAntigravity = !catalogOnly && trackedClients.has('antigravity')
        && (targetClients.length === 0 || targetClients.includes('antigravity'));
      const antigravityAcknowledged = !skipAntigravitySync
        && scansAntigravity
        && selfSyncThrottle.msUntilDue('antigravity', selfSyncThrottle.minIntervalForTick(tickOptions, 'antigravity')) === 0
        ? sourceSyncQueue.acknowledge(['antigravity']) : [];
      const consumedSourceSync = mergeSelfSyncSelection(
        mergeSelfSyncSelection(tickOptions.sourceSelfSync, tickOptions.acknowledgedSourceSync),
        antigravityAcknowledged
      ) || [];
      // A covering tick can update the cache, then discard its scan before
      // publication. Keep recovery due until Antigravity is published.
      if (scansAntigravity && selfSyncSelected(consumedSourceSync, 'antigravity')) {
        antigravitySourceScanDue = true;
      }
      const watchEvent = String(reason || '').startsWith('watch:');
      const summary = await collectUsageOnce({
        ...options,
        ampSyncManaged: true,
        antigravityAcpPaths,
        ...(tickCursorSnapshot ? { cursorSnapshot: tickCursorSnapshot } : {}),
        offlinePricing: true,
        codexDotsVisible,
        signal: runtimeSignal,
        clients,
        allTimeSince,
        commandTimeoutMs,
        deviceId,
        agentVersion,
        agentRuntime,
        osInfo: deviceOsInfo,
        now: collectedAt,
        expectedCalendarKey: tickCalendarKey,
        includeHistory,
        qoderHistoryChanged,
        historyBaseline: refreshTodayHistory ? baseline : null,
        onHistoryBaseline: includeHistory ? (graph) => { nextHistoryBaseline = graph; } : null,
        pricingRevision: tickPricingRevision,
        customPricingActive: Object.keys(readJson(options.pricingPath || customPricingPath({ env: tokscaleEnvWithBlanksDropped(process.env) }), {})?.models || {}).length > 0,
        // Capture after the runtime's transformUsage hook so the archive uses
        // the same today period that the user actually sees. The process-local
        // liveDays overlay is passed into any graph scan that happens first.
        deferLiveHistoryCapture: true,
        dailyHistoryLiveDays: liveDailyHistoryDays,
        onQoderLiveDays: (days) => { liveDailyHistoryDays = days; },
        onHistoryStatus: includeHistory ? (status) => {
          lastHistoryAttemptAt = Date.parse(status.attemptedAt) || lastHistoryAttemptAt;
          const successAt = Date.parse(status.successAt);
          if (Number.isFinite(successAt)) lastHistorySuccessAt = successAt;
          lastHistoryFailureCode = status.failureCode || null;
          lastHistoryScanDurationMs = status.durationMs;
          historyScanSucceeded = Boolean(status.successAt && !status.failureCode);
        } : null,
        forceSelfSync: tickOptions.forceSelfSync ?? null,
        sourceSelfSync: tickOptions.sourceSelfSync ?? null,
        skipAntigravitySync: skipAntigravitySync || catalogOnly,
        onAntigravitySynced: () => {
          if (antigravityStartupSync === 'pending') antigravityStartupSync = 'synced';
        },
        codexLocalUsageStore: codexLocalSource?.store || options.codexLocalUsageStore,
        onCodexLocalUsageComputed: (view) => {
          if (visibilityRevision !== codexVisibilityRevision) return;
          codexLocalView = view;
          codexLocalViewDay = todayKey;
          tickLocalView = view;
        },
        // Both selections name clients whose pending source event this tick has
        // already consumed — the queue's drain for one, its acknowledgement for
        // the other — so either is a legitimate restore.
        onSelfSyncFailed: (kind) => sourceSyncQueue.restore(consumedSourceSync, kind),
        targetClients,
        cachedAntigravityToday: catalogOnly ? cachedAntigravityToday : undefined,
        sessionMetadataFallback,
        sessionEntryIndex,
        entryAttributionFallback,
        todayOnlyAnchor: anchored ? anchor : null,
        watchEvent,
        wslAnchor: anchored ? wslAnchor : null,
        // The held WSL entries ride their own per-home option so a full scan
        // or a repricing rebuild — neither of which receives the frozen usage
        // bundle — still restores attribution the last scan or refresh
        // confirmed. wslAnchor only updates after a scan or refresh
        // completes, so this is always the pre-tick state.
        wslEntryAttribution: wslHomeAttribution || {},
        wslEntryConflicts: [...wslEntryConflicts],
        wslStatus: anchored ? wslStatusAnchor : null,
        lastActivityDays: activityDaysAnchor,
        refreshWsl: anchored ? refreshWsl : false,
        onAnchorComputed: (x) => { captured = x; },
        onProgress: (partial) => {
          if (scanSourceFingerprint(normalizedClients, sourceOptions) !== tickSourceRevision) sourceChangeObserved = true;
          if (visibilityRevision !== codexVisibilityRevision) return;
          if (visibilityRevision !== publishedCodexVisibilityRevision) return;
          if (!partial.today) return;
          if (pricingChanged || pricingFingerprint(options) !== tickPricingRevision
              || sourcesChanged || sourceChangeObserved) return;
          try {
            if (typeof onPreview === 'function') {
              // Frozen WSL snapshot, gated so a cross-day/cross-month full scan
              // doesn't merge a stale period's WSL usage into the preview.
              const wsl = wslPeriodsForPreview(wslAnchor, anchor?.dateKey, todayKey);
              const preview = {
                deviceId, hostname: os.hostname(),
                deviceKind: hostDeviceKind(),
                platform: `${process.platform}-${process.arch}`,
                ...(deviceOsInfo.name ? { osName: deviceOsInfo.name } : {}),
                ...(deviceOsInfo.version ? { osVersion: deviceOsInfo.version } : {}),
                updatedAt: partial.updatedAt,
                // The scan's own windows, fixed at its start, so a scan that runs
                // past midnight still reports the day it collected. DeviceState
                // applies them only to the periods this preview carries.
                ...(partial.periodWindows ? { periodWindows: partial.periodWindows } : {}),
                agentVersion, agentRuntime,
                trackedClients: (clients || '').split(',').filter(Boolean),
                // Merge the frozen WSL snapshot into today (as month/allTime do
                // below) so the today card keeps its WSL contribution during a
                // warm scan instead of dropping to host-only until the final tick.
                // The upstream wsl.today guard is preserved: non-WSL machines
                // keep the identity pass-through instead of a normalize round
                // trip on this shared preview path.
                today: wsl.today ? mergePeriods(partial.today, wsl.today) : partial.today
              };
              // Only include month/allTime when actually scanned. During warm
              // full scans the main.js handler carries the previous values
              // forward for omitted fields, so these cards don't flash empty.
              if (partial.month) {
                preview.month = wsl.month
                  ? mergePeriods(partial.month, wsl.month)
                  : partial.month;
              }
              if (partial.allTime) {
                preview.allTime = wslAnchor
                  ? mergePeriods(partial.allTime, wslAnchor.allTime)
                  : partial.allTime;
              }
              // Only derive clientStatus when allTime is available; warm
              // scans carry the previous status forward in main.js.
              if (partial.allTime) {
                preview.clientStatus = deriveClientStatus(clients, partial.allTime);
              }
              if (codexLocalView && codexLocalViewDay === todayKey) {
                for (const name of ['today', 'month', 'allTime']) {
                  if (preview[name]) preview[name] = mergePeriods(preview[name], codexLocalView[name]);
                }
                preview.codexLocalSessionKeys = codexLocalView.sessionKeys;
              }
              onPreview(preview);
            }
          } catch (_) {
            // Progressive push errors must not abort the remaining period scans.
            // The final onUpdate will report the complete data.
          }
        }
      });
      if (stopped) return;
      // A visibility change queues a fresh projection, but must neither stop
      // the observer nor publish an in-flight result under the old selection.
      if (visibilityRevision !== codexVisibilityRevision) return false;
      if (includeHistory && !summary.history && lastHistoryFailureCode !== 'codex-local-usage-read-failed'
        && (!codexDotsVisible || visibilityRevision !== publishedCodexVisibilityRevision)) {
        // An empty successful graph normally omits history so DeviceState can
        // keep its last snapshot. A visibility change must replace that old
        // projection, including when all its history was Dots-only. A newly
        // created hidden collector must do the same after replacement/fallback:
        // its local revision starts at zero, but DeviceState keeps old history.
        summary.history = historyScanSucceeded ? normalizeHistory([], { todayKey }) : null;
        if (summary.history) nextHistoryBaseline = { contributions: [] };
      }
      if (sourceChangeObserved || scanSourceFingerprint(normalizedClients, sourceOptions) !== tickSourceRevision) {
        return sourcesChangedDuringScan;
      }
      // A settings save can land between the serial period scans. Discard that
      // mixed result and replay all windows against one pricing revision.
      if (pricingFingerprint(options) !== tickPricingRevision) {
        return pricingChangedDuringScan;
      }
      if (includeHistory) {
        settleRolloverHistoryAttempt(
          historyScanSucceeded,
          tickOptions.rolloverHistoryRetry === true
        );
      }
      for (const [client, entry] of Object.entries(summary.clientHealth?.clients || {})) {
        if (entry.data?.lastActivityDay) activityDaysAnchor[client] = entry.data.lastActivityDay;
      }
      const antigravityMetadata = trackedClients.has('antigravity') ? antigravityMetadataStamp(summary) : undefined;
      let anchorChanged = false;
      let wslEntriesChanged = false;
      if (!anchored && captured) {
        const cursorSnapshotKey = snapshotUsageKey(tickCursorSnapshot);
        // Confirmed entries for sessions the frozen windows do not cover
        // survive a full scan — including the rebuild after a pricing
        // change, whose detached map joins the fresh one. Entries held by
        // the old frozen rows ride the prior snapshot too — a scan that
        // omits the session cannot erase them, and the snapshot decides
        // the gate because such a key's map entry was pruned once its
        // row appeared. The index can outlive an invalidated anchor, so
        // a null anchor contributes nothing. The map is display-only and
        // never becomes a warm usage row in the delta baseline.
        const carriedSessionEntries = {
          ...(anchor ? sessionEntriesFromState(anchor, sessionEntryIndex) : {}),
          ...detachedSessionEntries,
          ...anchor?.sessionEntries
        };
        anchor = {
          dateKey: todayKey,
          calendarKey: tickCalendarKey,
          sessionIdentityVersion: captured.sessionIdentityVersion,
          today: captured.windowsPeriods.today,
          month: captured.windowsPeriods.month,
          allTime: captured.windowsPeriods.allTime,
          todayPartitions: captured.todayPartitions,
          t3Titles: captured.t3Titles,
          todayT3Titles: captured.t3Titles,
          catalogTitleSources: captured.catalogTitleSources,
          catalogProjects: captured.catalogProjects,
          ...(captured.nativeSessions ? { nativeSessions: captured.nativeSessions } : {}),
          ...(captured.nativeProjects ? { nativeProjects: captured.nativeProjects } : {}),
          ...(captured.nativePastRanges ? { nativePastRanges: captured.nativePastRanges } : {}),
          ...(captured.dailySessionPastDays ? { dailySessionPastDays: captured.dailySessionPastDays } : {}),
          ...(Object.keys(carriedSessionEntries).length ? { sessionEntries: carriedSessionEntries } : {}),
          ...(cursorSnapshotKey ? { cursorSnapshotKey } : {})
        };
        // Entries the fresh windows now carry on their own rows leave the map,
        // and a verified revocation or merge conflict clears it like any
        // other saved copy.
        if (anchor.sessionEntries) {
          for (const key of Object.keys(anchor.sessionEntries)) {
            if (['today', 'month', 'allTime'].some(name => anchor[name]?.sessions?.[key]?.sessionEntry)
              || captured.revokedT3ThreadKeys.includes(key)
              || captured.wslEntryConflicts?.includes(key)) {
              delete anchor.sessionEntries[key];
            }
          }
        }
        wslAnchor = captured.wslBundle;
        wslStatusAnchor = captured.wslStatus || null;
        if (captured.wslHomeAttribution) wslHomeAttribution = captured.wslHomeAttribution;
        if (captured.wslEntryConflicts) wslEntryConflicts = new Set(captured.wslEntryConflicts);
        lastFullScanAt = Date.now();
        anchorChanged = true;
        detachedSessionEntries = null;
        sessionEntryIndex = rebuildSessionEntryIndex(anchor);
      } else if (anchored && captured) {
        const identitiesUpgraded = anchor.sessionIdentityVersion !== captured.sessionIdentityVersion;
        if (identitiesUpgraded) {
          for (const period of ['today', 'month', 'allTime']) {
            copySessionLinks(captured.windowsPeriods[period], anchor[period]);
          }
          if (captured.nativePastRanges) anchor.nativePastRanges = captured.nativePastRanges;
          anchor.sessionIdentityVersion = captured.sessionIdentityVersion;
        }
        // Entry attribution the anchored windows confirmed this tick joins the
        // saved anchor, so an unavailable read cannot erase it from the served
        // broader periods; copying is fill-only except for a confirmed `t3`
        // entry, which upgrades a saved native-CLI label without requiring a
        // link change. Revocations have already removed invalidated values
        // from the captured rows above. A fill or upgrade counts as an anchor
        // change, so a restart cannot lose the confirmed value.
        let entriesFilled = false;
        // Attributed keys the index already knows about...
        for (const [capturedPeriod, anchorPeriod] of [
          [captured.windowsPeriods.today, anchor.today],
          [captured.windowsPeriods.month, anchor.month],
          [captured.windowsPeriods.allTime, anchor.allTime]
        ]) {
          for (const key of sessionEntryIndex) {
            const capturedRow = capturedPeriod?.sessions?.[key];
            const anchorRow = anchorPeriod?.sessions?.[key];
            if (anchorRow && capturedRow?.sessionEntry && anchorRow.sessionEntry !== capturedRow.sessionEntry
              && (!anchorRow.sessionEntry || capturedRow.sessionEntry === SESSION_ENTRY_T3)) {
              anchorRow.sessionEntry = capturedRow.sessionEntry;
              entriesFilled = true;
            }
          }
        }
        // ...and newly attributed Today rows for keys the index does not know:
        // a session with frozen rows can gain its first attribution on this
        // tick (Unknown -> t3), so the save below must cover it too. The frozen
        // row may live in any window — a session idle at the full scan has
        // Month/All Time rows but no Today row — so every frozen period joins.
        for (const [key, capturedRow] of Object.entries(captured.windowsPeriods.today?.sessions || {})) {
          if (!capturedRow?.sessionEntry || sessionEntryIndex.has(key)) continue;
          for (const anchorPeriod of [anchor.today, anchor.month, anchor.allTime]) {
            const anchorRow = anchorPeriod?.sessions?.[key];
            if (anchorRow && (!anchorRow.sessionEntry || capturedRow.sessionEntry === SESSION_ENTRY_T3)) {
              anchorRow.sessionEntry = capturedRow.sessionEntry;
              entriesFilled = true;
              sessionEntryIndex.add(key);
            }
          }
        }
        // Sessions first seen on a watch tick have no row in the frozen anchor
        // windows, so the fill loop above cannot save their confirmed entries.
        // Record them in a separate display-only map — never as usage rows, so
        // the delta baseline stays untouched — and let a same-day restart
        // restore the attribution after the anchor validates. Keys the windows
        // cover are pruned: their own rows carry the entry now.
        let entriesMapped = false;
        if (captured.windowsPeriods.today?.sessions) {
          const entryMap = anchor.sessionEntries || (anchor.sessionEntries = {});
          for (const [key, capturedRow] of Object.entries(captured.windowsPeriods.today.sessions)) {
            if (!capturedRow.sessionEntry) continue;
            if (['today', 'month', 'allTime'].some(name => anchor[name]?.sessions?.[key])) {
              if (key in entryMap) {
                delete entryMap[key];
                entriesMapped = true;
              }
            } else if (entryMap[key] !== capturedRow.sessionEntry) {
              entryMap[key] = capturedRow.sessionEntry;
              entriesMapped = true;
              // Incremental index upkeep: a window-less key is new to the
              // attributed set, so later consumers can find it without a
              // full rebuild.
              sessionEntryIndex.add(key);
            }
          }
        }
        const revokedLinks = captured.revokedT3ThreadKeys || [];
        const changedLinks = captured.changedT3ThreadKeys || [];
        if (revokedLinks.length || changedLinks.length) {
          for (const period of Object.values(anchor.dailySessionPastDays || {})) {
            for (const key of revokedLinks) {
              const row = period?.sessions?.[key];
              // Past-day rows normally carry no launch-entry attribution, but
              // a revoked key must not leave one behind if a row ever holds
              // it: the revocation invalidates the identity the entry came
              // from, exactly as it invalidates the link.
              if (row) {
                revokeT3SessionLinks(row);
                delete row.sessionEntry;
              }
            }
          }
          for (const period of ['today', 'month', 'allTime']) {
            for (const key of revokedLinks) {
              const row = anchor[period]?.sessions?.[key];
              if (row) refreshT3SessionLinks(row, captured.windowsPeriods[period]?.sessions?.[key], true);
            }
            for (const key of changedLinks) {
              const row = anchor[period]?.sessions?.[key];
              if (row) refreshT3SessionLinks(row, captured.windowsPeriods[period]?.sessions?.[key]);
            }
          }
          if (captured.nativePastRanges) anchor.nativePastRanges = captured.nativePastRanges;
          // A revocation invalidates the identity the entry came from, so it
          // clears the separately persisted entries too.
          for (const key of revokedLinks) {
            if (anchor.sessionEntries?.[key] !== undefined) {
              delete anchor.sessionEntries[key];
              entriesMapped = true;
            }
          }
          // A link refresh can hand a saved row its first confirmed entry
          // (the binding is entry evidence too), so the index must learn the
          // key or a targeted tick would skip the row when restoring.
          for (const key of changedLinks) {
            if (sessionEntryIndex.has(key)) continue;
            if (['today', 'month', 'allTime'].some(name => anchor[name]?.sessions?.[key]?.sessionEntry)) {
              sessionEntryIndex.add(key);
            }
          }
        }
        if (entriesFilled && (anchor.nativePastRanges?.periods || anchor.dailySessionPastDays)) {
          // Yesterday's saved rows are over, so this tick's windows say nothing
          // fresh about them — but an upgrade the anchored windows confirmed
          // still names the same conversation in yesterday's saved range.
          // Syncing it keeps Yesterday from resurfacing the pre-upgrade label
          // after the next evidence read goes unavailable; a later read that
          // re-establishes the entry replaces it, and a revocation clears it
          // like any other saved row. The saved daily past days ride the same
          // revocation rules, so they join the same sync. This runs after the
          // block above so a captured-range replacement is already installed
          // when the confirmed entries land.
          const savedPastPeriods = [
            ...Object.values(anchor.nativePastRanges?.periods || {}),
            ...Object.values(anchor.dailySessionPastDays || {})
          ];
          for (const rangePeriod of savedPastPeriods) {
            for (const [key, capturedRow] of Object.entries(captured.windowsPeriods.today?.sessions || {})) {
              const savedRow = rangePeriod?.sessions?.[key];
              if (savedRow && capturedRow.sessionEntry
                && savedRow.sessionEntry !== capturedRow.sessionEntry
                && (!savedRow.sessionEntry || capturedRow.sessionEntry === SESSION_ENTRY_T3)) {
                savedRow.sessionEntry = capturedRow.sessionEntry;
              }
            }
          }
        }
        // Keep the rolling per-client today partitions fresh for targeted
        // watch ticks. WSL stays independently frozen between interval ticks.
        if (captured.todayPartitions) anchor.todayPartitions = captured.todayPartitions;
        const titlesChanged = JSON.stringify(anchor.todayT3Titles || anchor.t3Titles || {}) !== JSON.stringify(captured.t3Titles);
        const projectsChanged = JSON.stringify(anchor.catalogProjects || {}) !== JSON.stringify(captured.catalogProjects || {});
        const sourcesChanged = JSON.stringify(anchor.catalogTitleSources || {}) !== JSON.stringify(captured.catalogTitleSources || {});
        anchor.catalogTitleSources = captured.catalogTitleSources;
        if (projectsChanged) {
          for (const key of Object.keys(summary.today.sessions || {})) {
            for (const period of ['today', 'month', 'allTime']) {
              const target = anchor[period]?.sessions?.[key];
              const current = captured.windowsPeriods[period]?.sessions?.[key];
              if (target && (!target.projectId || captured.catalogProjects?.[period]?.[key]
                || target.projectId === anchor.catalogProjects?.[period]?.[key])) {
                if (current?.projectId) {
                  target.projectId = current.projectId;
                  target.projectLabel = current.projectLabel;
                } else if (!captured.catalogProjects?.[period]?.[key]) {
                  delete target.projectId;
                  delete target.projectLabel;
                }
              }
            }
          }
          anchor.catalogProjects = captured.catalogProjects;
        }
        if (titlesChanged) {
          // Only labels move: the exact usage baseline and full-scan time stay
          // frozen. This also keeps cold-start previews at the latest title.
          for (const [key, title] of Object.entries(captured.t3Titles || {})) {
            for (const period of ['today', 'month', 'allTime']) {
              const session = anchor[period]?.sessions?.[key];
              if (!session) continue;
              if (title) session.title = title;
              else if (session.title === anchor.t3Titles?.[key]) {
                const fallback = summary[period]?.sessions?.[key]?.title;
                if (fallback) session.title = fallback;
                else delete session.title;
              }
            }
          }
          anchor.t3Titles = captured.t3Titles;
        }
        anchor.todayT3Titles = captured.t3Titles;
        if (captured.nativeSessions) anchor.nativeSessions = captured.nativeSessions;
        if (captured.nativeProjects) anchor.nativeProjects = captured.nativeProjects;
        if (refreshWsl) {
          wslAnchor = captured.wslBundle;
          wslStatusAnchor = captured.wslStatus || null;
          if (captured.wslHomeAttribution) {
            // A WSL entry change — a first confirmation, a verified
            // revocation, or a held value the refresh re-derived — must
            // reach disk before a restart can load the older bundle and
            // restore a revoked label. Token totals alone do not queue a
            // write.
            wslEntriesChanged = JSON.stringify(captured.wslHomeAttribution) !== JSON.stringify(wslHomeAttribution);
            wslHomeAttribution = captured.wslHomeAttribution;
          }
        }
        if (captured.wslEntryConflicts) {
          // The overlay runs on anchored ticks too, so a host-versus-WSL
          // disagreement recorded on a watch tick joins the persistent set
          // here; a change feeds anchorChanged so it reaches disk like a
          // revocation would.
          const conflictsChanged = captured.wslEntryConflicts.join('\n') !== [...wslEntryConflicts].sort().join('\n');
          wslEntryConflicts = new Set(captured.wslEntryConflicts);
          wslEntriesChanged = wslEntriesChanged || conflictsChanged;
        }
        // An identity upgrade can hand frozen rows their first entry through
        // copySessionLinks without the fill or map paths seeing the key, so
        // the index relearns it here; unchanged ticks skip the rebuild.
        if (identitiesUpgraded) sessionEntryIndex = rebuildSessionEntryIndex(anchor);
        anchorChanged = titlesChanged || projectsChanged || sourcesChanged || identitiesUpgraded
          || revokedLinks.length > 0 || changedLinks.length > 0 || entriesFilled || entriesMapped
          || wslEntriesChanged;
      }
      if (catalogOnly && !anchorChanged && antigravityMetadata === publishedAntigravityMetadata) {
        // The catalog event was handled even though there is nothing to publish.
        retryIntervalActivity = false;
        return true;
      }
      // A publication failure must leave reconciliation due at the normal
      // History interval, even when the graph itself succeeded.
      if (includeHistory) historyBaseline = null;
      let transformedSummary;
      try {
        transformedSummary = await onUpdate?.(summary, reason);
      } finally {
        const isWatchTick = anchored && watchEvent && !stopped;
        if (anchorChanged) {
          if (isWatchTick) deferredAnchorWrite = { pricingRevision: tickPricingRevision, sourceRevision: tickSourceRevision };
          else queueAnchorWrite(tickPricingRevision, tickSourceRevision);
        } else if (!isWatchTick && (deferredAnchorWrite || pendingAnchorRetry !== undefined)) {
          // A failed write parks its snapshot for a later tick (see
          // drainAnchorWrites). The first tick that can write consumes the
          // park — exactly the unchanged anchored tick that would otherwise
          // never rewrite the anchor while the served attribution is newer
          // than disk; the fresh snapshot carries everything the in-memory
          // anchor holds. A watch tick keeps deferring, so watch storms stay
          // write-free and the park survives until a non-watch tick.
          queueAnchorWrite(deferredAnchorWrite?.pricingRevision ?? tickPricingRevision, deferredAnchorWrite?.sourceRevision ?? tickSourceRevision);
        }
      }
      cachedAntigravityToday = captured?.scannedAntigravityToday ?? cachedAntigravityToday;
      publishedAntigravityMetadata = antigravityMetadata;
      if (includeHistory) {
        // Only restore the old baseline when publication kept the old History.
        const reconciled = nextHistoryBaseline || (summary.history ? null : baseline);
        historyBaseline = historyScanSucceeded && reconciled
          ? { ...reconciled, dateKey: todayKey, reconciledAt: collectedAt.getTime() }
          : reconciled;
      }
      if (nextHistoryBaseline) lastTodayHistoryAt = collectedAt.getTime();
      if (tickCursorSnapshot) publishedCursorRevision = tickCursorSnapshot.revision;
      if (historyScanSucceeded && !ampImportInProgress) {
        publishedAmpCacheRevision = tickAmpCacheRevision;
        publishedAmpCacheMarker = tickAmpCacheMarker;
      }
      if (historyScanSucceeded) publishedQoderMigrationRevision = tickQoderMigrationRevision;
      publishedCodexVisibilityRevision = visibilityRevision;
      const visibleSummary = transformedSummary && typeof transformedSummary === 'object'
        ? transformedSummary
        : summary;
      // Use the actual visible baseline whether archive projection mutated the
      // input or returned a copy. Retained identities suppress temporary rows.
      require('./sessionActivityProjection').invalidateActivityIndex(visibleSummary);
      if (activityScheduler) {
        latestActivitySummary = typeof options.onSessionActivity === 'function'
          ? activityBaseline(visibleSummary)
          : visibleSummary;
      }
      if (historyEnabled !== false && options.dailyHistoryArchiveEnabled) {
        try {
          // The scanner window owns the date, even if the OS timezone changes
          // while the runtime awaits its archive/presentation transform.
          const visibleDateKey = summary.periodWindows.today.key;
          const retainedToday = tickLocalView?.sessionKeys?.length
            ? applyPeriodDelta(visibleSummary.today, emptyPeriod(), tickLocalView.today)
            : visibleSummary.today;
          const retainedLive = retainLiveDailyHistory(retainedToday, {
            ...(options.dailyHistoryArchiveOptions || {}),
            liveDays: liveDailyHistoryDays,
            timeZone: summary.periodWindows.timeZone,
            todayKey: visibleDateKey,
            pricingRevision: tickPricingRevision,
            // Watch ticks update the in-memory maximum on every refresh, but
            // only full/history ticks write it. This avoids a disk write for
            // every few-second watch event without dropping the value before
            // the next tick or local-day rollover.
            writeEnabled: !anchored || includeHistory || refreshTodayHistory
              || anchor?.dateKey !== visibleDateKey
              ? options.dailyHistoryArchiveWriteEnabled
              : false
          });
          liveDailyHistoryDays = (retainedLive.calendars?.[summary.periodWindows.timeZone] || retainedLive).liveDays || {};
        } catch (error) {
          log(`daily live history archive failed: ${error.message}`);
        }
      }
      const tickFinishedAt = Date.now();
      lastTickSuccessAt = tickFinishedAt;
      lastTickDurationMs = Math.max(0, tickFinishedAt - tickStartedAt);
      lastTickFailureCode = null;
      tickHadFailure = false;
      if (scansAntigravity) {
        antigravitySourceScanDue = false;
        if (!anchored && antigravityStartupSync === 'synced') antigravityStartupSync = null;
      }
      if (hadPreviousFailure) {
        emitDiagnosticEvent({
          subsystem: 'collector',
          code: 'collector-recovered',
          durationMs: lastTickDurationMs
        });
      }
      // A newly written Senpi header can expose a different project's child
      // tree during an anchored Today tick, before the fallback interval.
      if (!anchored || trackedClients.has('senpi') || JSON.stringify(customCodexHomes()) !== watchedCodexHomes) setupWatchers();
      initialCollectionComplete = true;
      retryIntervalActivity = false;
      if (skipAntigravitySync) {
        antigravityStartupSync = 'pending';
        sourceSyncQueue.schedule('antigravity');
      }
      return true;
    } catch (error) {
      if (stopped) return;
      if (includeHistory) {
        settleRolloverHistoryAttempt(false, tickOptions.rolloverHistoryRetry === true);
      }
      const tickFinishedAt = Date.now();
      lastTickFailureAt = tickFinishedAt;
      lastTickDurationMs = Math.max(0, tickFinishedAt - tickStartedAt);
      lastTickFailureCode = 'tick-failed';
      tickHadFailure = true;
      emitDiagnosticEvent({
        subsystem: 'collector',
        code: 'collector-tick-failed',
        scope: lastTickScope,
        durationMs: lastTickDurationMs
      });
      // A failed Live tick must widen the next watch scan, even if the next
      // event names a different client. An idle Smart failure alone is not
      // activity and must not start a polling loop.
      if (watchTriggersCollection) liveBatch.record([]);
      if (onError) onError(error, reason); else log(`collector tick failed (${reason}): ${error.message}`);
      return false;
    } finally {
      // A thrown scan, rejected publication or discarded input snapshot
      // cannot acknowledge the clients claimed by this pass.
      if (retryIntervalActivity) intervalActivity.record([]);
    }
  }

  function mergePendingTargetScope(tickOptions) {
    const todayOnly = tickOptions.todayOnly === true;
    const targets = [...new Set(normalizeClientsCsv(tickOptions.targetClients).split(',').filter(Boolean))];
    if (!todayOnly || targets.length === 0) {
      pendingTargetClients = true;
      return;
    }
    if (pendingTargetClients === true) return;
    if (!(pendingTargetClients instanceof Set)) pendingTargetClients = new Set();
    for (const client of targets) pendingTargetClients.add(client);
  }

  async function runTick(reason, tickOptions = {}) {
    // Metadata-only publications share the same output lane as token scans.
    if (activityUpdate) await activityUpdate;
    if (stopped || runtimeSignal.aborted) return false;
    if (startBarrier) {
      await startBarrier;
      if (stopped || runtimeSignal.aborted) return false;
    }
    if (trackedClients.has('amp') && options.awaitInitialAmpSync && !initialCollectionComplete) {
      initialAmpSync ||= startAmpImport(['amp']).promise;
      await initialAmpSync;
      if (stopped || runtimeSignal.aborted) return false;
    } else if (trackedClients.has('amp') && selfSyncSelected(tickOptions.forceSelfSync, 'amp')) {
      const job = startAmpImport(tickOptions.forceSelfSync);
      job.joinedByRefresh = true;
      await job.promise;
      if (stopped || runtimeSignal.aborted) return false;
    }
    let cursorFullScanFailed = false;
    if (cursorSource) {
      const context = { day: localTodayKey(collectionDate(options.now)), pricing: pricingFingerprint(options), calendar: collectionCalendarKey(collectionDate(options.now)) };
      try {
        // Context/explicit waits are outside tickInFlight. Other tools keep
        // collecting while a requested Cursor refresh owns its separate lane.
        if (!cursorSource.contextMatches(context)) await cursorSource.ensureContext(context);
        // After a restart the anchor may already hold the cached Cursor usage.
        // Read the cache once before deciding the scope; onChange adopts a
        // match. Gate on the snapshot, not on publication: every completed
        // read schedules a tick, so a failed reconcile would otherwise loop.
        if (publishedCursorRevision === -1 && anchor?.cursorSnapshotKey
          && cursorSource.getSnapshot().revision === 0) {
          // whenIdle() waits on this read: the tick has not entered tickInFlight yet.
          const read = cursorSource.readCache(context).catch(() => {});
          cursorRestartRead = read;
          try { await read; } finally { if (cursorRestartRead === read) cursorRestartRead = null; }
        }
        const targets = normalizeClientsCsv(tickOptions.targetClients).split(',').filter(Boolean);
        const cursorSelected = !tickOptions.todayOnly || targets.length === 0 || targets.includes('cursor')
          || selfSyncSelected(tickOptions.forceSelfSync, 'cursor') || selfSyncSelected(tickOptions.sourceSelfSync, 'cursor');
        if (!tickOptions.cursorSnapshotRefresh && cursorSelected) {
          const cursorAcknowledged = selfSyncSelected(tickOptions.forceSelfSync, 'cursor')
            ? sourceSyncQueue.acknowledge(['cursor']) : [];
          tickOptions = { ...tickOptions, acknowledgedSourceSync: mergeSelfSyncSelection(tickOptions.acknowledgedSourceSync, cursorAcknowledged) };
          const consumed = mergeSelfSyncSelection(tickOptions.sourceSelfSync, tickOptions.acknowledgedSourceSync) || [];
          const refresh = cursorSource.refresh({
            context,
            force: selfSyncSelected(tickOptions.forceSelfSync, 'cursor'),
            backfill: tickOptions.forceSelfSync === true,
            source: selfSyncSelected(tickOptions.sourceSelfSync, 'cursor'),
            minIntervalMs: () => selfSyncThrottle.minIntervalForTick(tickOptions, 'cursor'),
            timeoutMs: options.selfSyncTimeoutMs,
            ...(selfSyncSelected(consumed, 'cursor') ? { onFailure: restoreCursorSource } : {})
          });
          if (selfSyncSelected(tickOptions.forceSelfSync, 'cursor') && await refresh === false) {
            // A Full scan still owes the other clients a local scan and History.
            if (tickOptions.forceSelfSync !== true) return false;
            cursorFullScanFailed = true;
          }
        }
      } catch (error) {
        if (stopped) return false;
        if (onError) onError(error, reason); else log(`collector Cursor refresh failed: ${error.message}`);
        return false;
      }
      if (stopped) return false;
      if (cursorSource.getSnapshot().revision !== publishedCursorRevision) {
        tickOptions = { ...tickOptions, todayOnly: false, targetClients: [], forceHistory: true };
      }
    }
    // Capture the per-pass History result before draining any later ticks.
    const response = (result) => {
      if (cursorFullScanFailed || !result) return false;
      return tickOptions.reportHistoryOutcome ? { ok: true, historyFailed: result.historyFailed } : true;
    };
    if (tickInFlight) {
      tickPending = true;
      pendingForceHistory = pendingForceHistory || Boolean(tickOptions.forceHistory);
      pendingRefreshTodayHistory ||= tickOptions.refreshTodayHistory === true;
      pendingAllowHistoryReconciliation ||= tickOptions.refreshTodayHistory !== true;
      pendingRefreshWsl ||= tickOptions.refreshWsl === true;
      pendingRolloverHistoryRetry = pendingRolloverHistoryRetry
        || Boolean(tickOptions.rolloverHistoryRetry);
      pendingForceSelfSync = mergeSelfSyncSelection(pendingForceSelfSync, tickOptions.forceSelfSync);
      pendingSourceSelfSync = mergeSelfSyncSelection(pendingSourceSelfSync, tickOptions.sourceSelfSync);
      pendingTodayOnly = pendingTodayOnly === null
        ? Boolean(tickOptions.todayOnly)
        : pendingTodayOnly && Boolean(tickOptions.todayOnly);
      mergePendingTargetScope(tickOptions);
      return new Promise((resolve) => pendingWaiters.push(result => resolve(response(result))));
    }
    tickInFlight = true;
    let inputReplayUsed = false;
    const performWithInputReplay = async (tickReason, scanOptions) => {
      const result = await performTick(tickReason, scanOptions);
      if ((result !== pricingChangedDuringScan && result !== sourcesChangedDuringScan) || inputReplayUsed || stopped) return result;
      inputReplayUsed = true;
      // At most one automatic replay belongs to this initiating tick, including
      // its coalesced work. A second mismatch waits for a normal tick; neither
      // mixed result is published. Already acknowledged source sync stays consumed.
      return performTick(result === pricingChangedDuringScan ? 'pricing-change' : 'scan-source-change', {
        ...scanOptions,
        forceHistory: true,
        todayOnly: false,
        targetClients: [],
        forceSelfSync: null,
        sourceSelfSync: null,
        acknowledgedSourceSync: null
      });
    };
    try {
      const initialResult = await performWithInputReplay(reason, {
        ...tickOptions,
        acknowledgedSourceSync: mergeSelfSyncSelection(tickOptions.acknowledgedSourceSync,
          sourceSyncQueue.acknowledge(cursorSource ? nonCursorSyncSelection(tickOptions.forceSelfSync) : tickOptions.forceSelfSync))
      });
      const initialOutcome = initialResult === true ? { historyFailed: Boolean(lastHistoryFailureCode) } : false;
      while (tickPending && !stopped) {
        const forceHistory = pendingForceHistory;
        const refreshTodayHistory = pendingRefreshTodayHistory;
        const allowHistoryReconciliation = pendingAllowHistoryReconciliation;
        const refreshWsl = pendingRefreshWsl;
        const rolloverHistoryRetry = pendingRolloverHistoryRetry;
        const forceSelfSync = pendingForceSelfSync;
        const sourceSelfSync = pendingSourceSelfSync;
        const todayOnly = pendingTodayOnly === true;
        const targetClients = todayOnly && pendingTargetClients instanceof Set
          ? [...pendingTargetClients]
          : [];
        const waiters = pendingWaiters;
        pendingWaiters = [];
        tickPending = false;
        pendingForceHistory = false;
        pendingRefreshTodayHistory = false;
        pendingAllowHistoryReconciliation = false;
        pendingRefreshWsl = false;
        pendingRolloverHistoryRetry = false;
        pendingForceSelfSync = null;
        pendingSourceSelfSync = null;
        pendingTodayOnly = null;
        pendingTargetClients = null;
        const acknowledgedSourceSync = sourceSyncQueue.acknowledge(cursorSource ? nonCursorSyncSelection(forceSelfSync) : forceSelfSync);
        const result = await performWithInputReplay('coalesced', {
          forceHistory,
          refreshTodayHistory,
          allowHistoryReconciliation,
          refreshWsl,
          rolloverHistoryRetry,
          forceSelfSync,
          sourceSelfSync,
          acknowledgedSourceSync,
          todayOnly,
          targetClients
        });
        resolveWaiters(waiters, result === true ? { historyFailed: Boolean(lastHistoryFailureCode) } : false);
      }
      return response(initialOutcome);
    } finally {
      tickInFlight = false;
      if (idleWaiters.length > 0) {
        const waiters = idleWaiters;
        idleWaiters = [];
        resolveWaiters(waiters, true);
      }
      if (stopped && pendingWaiters.length > 0) {
        const waiters = pendingWaiters;
        pendingWaiters = [];
        resolveWaiters(waiters, false);
      }
    }
  }

  function scheduleTick(reason, eventClients, catalogOnly = false) {
    if (stopped) return;
    if (Array.isArray(eventClients)) {
      if (!catalogOnly) scheduledUsageWatch = true;
      liveBatch.record(eventClients);
    }
    // The first event of a run pins the deadline; every re-arm after it waits
    // out whichever of the debounce and the remaining ceiling comes first, so a
    // storm faster than the debounce still ticks instead of deferring forever.
    // Time behind an in-flight tick does not count toward the ceiling: the timer
    // can only re-arm there, and a slow tick under a steady write stream would
    // otherwise chain scans back-to-back once it finished. Floored at 1ms
    // because clampTimerDelayMs' reason applies here too: a zero or negative
    // delay is rewritten to 1ms by setTimeout, and an expired deadline must arm
    // a real timer rather than spin.
    const nowMs = performance.now();
    if (tickInFlight) watchDeadlineAt = 0;
    else if (watchDeadlineAt === 0) watchDeadlineAt = nowMs + watchMaxWaitMs;
    const delayMs = watchDeadlineAt === 0
      ? watchDebounceMs
      : Math.max(1, Math.min(watchDebounceMs, watchDeadlineAt - nowMs));
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      // Re-arm instead of queueing onto the in-flight tick: the coalesce path
      // would re-run immediately on completion, stacking scans back-to-back.
      // There is deliberately no cooldown on top of the debounce: the product
      // promises 3–5 s updates, and a cooldown would break that promise.
      if (tickInFlight) { scheduleTick(reason); return; }
      watchDeadlineAt = 0;
      // A raw source event means that client's synced cache may now be stale, so
      // its sync drops to the short floor instead of waiting out the idle
      // cadence. Its cache is deliberately outside the watcher, so a sync here
      // cannot create the issue #15 self-trigger loop.
      const targetClients = liveBatch.targets();
      liveBatch.claim([]);
      const antigravityCatalogOnly = !scheduledUsageWatch && targetClients.length === 1 && targetClients[0] === 'antigravity';
      scheduledUsageWatch = false;
      runTick(reason, {
        todayOnly: true,
        targetClients,
        antigravityCatalogOnly,
        sourceSelfSync: antigravityCatalogOnly ? null : sourceSyncQueue.takeDue(targetClients)
      });
    }, delayMs);
  }

  // chokidar's close() walks every watched entry and closes every fs.watch
  // handle inline, and its cost grows superlinearly with that count, so on a
  // tree the size of ~/.claude/projects it runs for about a second. That cost
  // has not gone away — watcherHost.js just decides who pays it, and by
  // default that is a child process rather than the thread driving the UI. `skipClose`
  // is the quit path: descriptors go with the process, so there is nothing to
  // wait for.
  function closeWatchers({ skipClose = false } = {}) {
    activityWatchReady = false;
    for (const host of watchers) {
      try { host.close({ skipClose }); } catch (_) {}
    }
    watchers.length = 0;
  }

  function enterIntervalFallback(error) {
    if (watchIntervalFallback) return;
    watchIntervalFallback = true;
    emitDiagnosticEvent({
      subsystem: 'watcher',
      code: 'watcher-interval-fallback',
      ...(watchFallbackCode ? { detailCode: watchFallbackCode } : {})
    });
    log(`Cannot watch safely (${error.message}); collecting every ${Math.round(intervalMs / 1000)}s instead.`);
    // Reported from inside the host's own dispatch, so the teardown waits a turn.
    setImmediate(() => {
      if (!stopped) closeWatchers();
    });
  }

  function handleWatchError(error) {
    activityWatchReady = false;
    activityScheduler?.request();
    log(`chokidar error: ${error.message}`);
    if (stopped) return;
    if (WATCH_REFUSAL_CODES.has(error?.code)) {
      enterIntervalFallback(error);
      return;
    }
    if (stopped || watchUsePolling || watchNativeForced || watchDescriptorFallback || watchIntervalFallback) return;
    if (!WATCH_DESCRIPTOR_ERROR_CODES.has(error?.code)) return;
    watchDescriptorFallback = true;
    watchFallbackCode = error.code;
    emitDiagnosticEvent({
      subsystem: 'watcher',
      code: 'watcher-polling-fallback',
      detailCode: error.code
    });
    log(`Native file events unavailable (${error.code}); falling back to 2s polling.`);
    // Rebuilding from inside chokidar's own error emit would close the watcher
    // mid-dispatch, so hand it to the next tick of the loop instead.
    setImmediate(() => {
      if (stopped) return;
      watchedDirectoryKey = null;
      setupWatchers();
    });
  }

  function setupWatchers() {
    if (!watchEnabled || watchIntervalFallback) return;
    const watchOptions = {
      ...sourceOptions,
      antigravityAcpPaths,
      ...(trackedClients.has('antigravity') ? { orcaUserDataDirs: orcaUserDataDirs(sourceOptions) } : {}),
      codexHomes: customCodexHomes(),
      qoderMigrationSources: trackedClients.has('qoder') ? qoderMigrationWatchSources(sourceOptions) : [],
      ...(trackedClients.has('senpi') ? { senpiSources: senpiWatchSources(sourceOptions) } : {})
    };
    // Canonicalise before anything derives from these roots, so the paths handed
    // to chokidar and the paths clientsForWatchPath matches against are the same
    // strings. Resolving only one of the two would silently break attribution.
    // One dirExists sweep feeds both maps: probing twice would let a directory
    // created between the sweeps land in the watch list and not the attribution
    // list, or the reverse.
    const watchRoots = watchClientRootsForClients(clients, watchOptions);
    const rootsByClient = Object.fromEntries(
      Object.entries(watchRoots)
        .map(([client, dirs]) => [client, dirs.map(canonicalWatchPath)])
    );
    const copilotExporter = rootsByClient.copilot ? copilotExporterWatch(os.homedir()) : null;
    const attributionOptions = { ...watchOptions, copilotExporter };
    // Watch targets and attribution prefixes are the same list everywhere except
    // a custom Copilot exporter, whose parent must be watched without becoming a
    // copilot prefix. Canonicalised through the same function so both still
    // compare equal to the paths chokidar reports.
    const attributionRootsByClient = Object.fromEntries(
      Object.entries(watchAttributionRootsForClients(clients, watchRoots, attributionOptions))
        .map(([client, dirs]) => [client, dirs.map(canonicalWatchPath)])
    );
    // The shared watcher keeps the union of overlapping sources. An event
    // retained for one client must not collect or self-sync another client
    // whose own source policy rejects it.
    const attributionIgnores = Object.fromEntries(Object.keys(rootsByClient)
      .map(client => [client, watchIgnoreMatcher(client, attributionOptions)]));
    // A subset of the same roots, matched separately so a write to a client's
    // parse-local data cannot pass for a write to its self-sync source.
    const sourceSyncRootsByClient = Object.fromEntries(
      Object.entries(selfSyncSourceRootsForClients(clients, sourceOptions))
        .map(([client, dirs]) => [client, dirs.map(canonicalWatchPath)])
    );
    const antigravityMetadataFiles = new Set(antigravityMetadataWatchSources(sourceOptions)
      .flatMap(({ file }) => [file, `${file}-wal`]));
    const qoderMigrationFiles = new Set(watchOptions.qoderMigrationSources
      .flatMap(({ file }) => [file, `${file}-wal`].map(comparablePath)));
    const usageDirs = [...new Set(Object.values(rootsByClient).flat())];
    const activitySources = options.sessionActivityPolling === false ? [] : activityWatchSources(trackedClients, {
      ...options.sessionMetadataDeps, ...sourceOptions, homeDir: options.homeDir || os.homedir()
    }).map((source) => ({ ...source, dir: canonicalWatchPath(source.dir),
      target: path.resolve(canonicalWatchPath(source.dir), path.relative(source.dir, source.target)),
      ...(source.runtimeFile ? { runtimeFile: path.resolve(canonicalWatchPath(source.dir), path.relative(source.dir, source.runtimeFile)) } : {}) }));
    const dirs = [...new Set([...usageDirs, ...activitySources.map((source) => source.dir)])];
    watchedCodexHomes = JSON.stringify(watchOptions.codexHomes);
    const directoryKey = JSON.stringify([dirs, activitySources, watchOptions.senpiSources, watchedCodexHomes, [...qoderMigrationFiles]]);
    if (directoryKey === watchedDirectoryKey) return;
    const t3ContextFiles = new Map();
    const t3ContextStamps = new Map();
    for (const source of activitySources) {
      if (path.basename(source.target) !== 'statev2.sqlite' || !source.clients.includes('antigravity')) continue;
      t3ContextFiles.set(comparablePath(source.target), source.target);
      t3ContextFiles.set(comparablePath(`${source.target}-wal`), source.target);
      t3ContextStamps.set(source.target, readT3AntigravityContextStamp(source.target, options.sessionMetadataDeps));
    }
    // Initial adds are suppressed, so remember an existing exporter name
    // before the first event arrives. It may be an unlink.
    copilotExporter?.rememberExistingAlias();
    closeWatchers();
    if (dirs.length === 0) {
      watchedDirectoryKey = directoryKey;
      activityWatchReady = true; // no existing sources; slow discovery is enough
      lastWatchFailureCode = null;
      log('No watchable client data directories found; relying on fallback interval only.');
      return;
    }
    const emptyAntigravityWals = new Set();
    function handleWatchEvent(event, filePath, unlinkedExporter) {
      // The quit path leaves the watcher open (see stop), so events can still
      // arrive after the collector is done with them.
      if (stopped) return;
      // Drop SQLite sidecar events generated by the scanner, so
      // the collector cannot re-trigger itself. See
      // SELF_WATCHED_SQLITE_SIDECAR_CLIENTS for the measured per-client evidence.
      let eventClients;
      if (trackedClients.has('antigravity') && filePath?.endsWith('.db-wal')) {
        eventClients = clientsForWatchPath(filePath, attributionRootsByClient, attributionIgnores, copilotExporter, unlinkedExporter);
      }
      // An Antigravity catalog directory can overlap another client's usage root.
      const emptyWals = eventClients?.length === 1 && eventClients[0] === 'antigravity' ? emptyAntigravityWals : null;
      if (isSelfWatchSqliteSidecarEvent(filePath, rootsByClient, event, emptyWals)) return;
      eventClients ??= clientsForWatchPath(filePath, attributionRootsByClient, attributionIgnores, copilotExporter, unlinkedExporter);
      const eventPath = comparablePath(path.resolve(filePath || '.'));
      if (qoderMigrationFiles.has(eventPath)) {
        // An imported prefix can change the attribution of an old turn.
        qoderMigrationRevision += 1;
        if (!eventClients.includes('qoder')) eventClients.push('qoder');
      }
      const activityClients = activityClientsForPath(filePath, activitySources);
      if (activityClients.length || eventClients.some(isSessionActivityClient)) {
        activityScheduler?.request();
      }
      // T3 also writes activity and other providers to this database. Refresh
      // Antigravity usage metadata only when its context projection changes.
      const contextFile = t3ContextFiles.get(eventPath);
      if (contextFile) {
        const stamp = readT3AntigravityContextStamp(contextFile, options.sessionMetadataDeps);
        if (stamp !== undefined && stamp !== t3ContextStamps.get(contextFile)) {
          t3ContextStamps.set(contextFile, stamp);
          if (!eventClients.includes('antigravity')) eventClients.push('antigravity');
        }
      }
      // The read-only T3 reader can recreate -shm itself. Neither it nor other
      // activity-only writes are token usage, so they cannot request a scan.
      // Likewise, a path inside a watched client root that every client's
      // policy rejected must be dropped rather than widened to an all-client scan.
      if (eventClients.length === 0 && (
        clientsForWatchPath(filePath, rootsByClient).length > 0
        || activitySources.some((source) => {
          const relative = path.relative(source.dir, path.resolve(filePath || '.'));
          return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
        })
      )) return;
      for (const client of clientsForWatchPath(filePath, sourceSyncRootsByClient, attributionIgnores)) {
        // Catalog and context changes only refresh session metadata.
        if (client === 'antigravity' && antigravityMetadataFiles.has(path.resolve(filePath))) continue;
        // Another client's scan root may overlap the desktop store. Its unrelated
        // files can request a local scan, but only database/WAL writes earn a
        // Cursor cloud sync.
        if (client === 'cursor' && (!isCursorDesktopStateWrite(filePath)
          || !sourceSyncRootsByClient.cursor.some((root) => path.dirname(path.resolve(filePath)) === path.resolve(root)))) continue;
        sourceSyncQueue.record(client);
      }
      if (intervalRequiresActivity) intervalActivity.record(eventClients);
      if (watchTriggersCollection) {
        scheduleTick(
          `watch:${event}:${path.basename(filePath || '')}`,
          eventClients,
          antigravityMetadataFiles.has(path.resolve(filePath))
        );
      }
    }

    const usePolling = watchUsePolling || watchDescriptorFallback;
    try {
      const host = createWatcherHost(
        {
          // The first usage scan runs concurrently with child startup.
          watchSinceMs: Date.now(),
          dirs,
          usageDirs,
          activitySources,
          clients,
          customScanPaths: sourceOptions.customScanPaths,
          antigravityAcpPaths,
          orcaUserDataDirs: watchOptions.orcaUserDataDirs,
          cursorDesktopRoots: sourceSyncRootsByClient.cursor || [],
          homeDir: sourceOptions.homeDir,
          env: sourceOptions.env,
          cwdDir: sourceOptions.cwdDir,
          codexHomes: watchOptions.codexHomes,
          senpiSources: watchOptions.senpiSources,
          qoderMigrationSources: watchOptions.qoderMigrationSources,
          usePolling,
          pollingEntryLimit: watchPollingEntryLimit
        },
        {
          onHostFallback: (error, fallback = {}) => {
            activityWatchReady = false;
            activityScheduler?.request();
            // The host moves to polling by itself when a watch process never
            // confirmed its exit; diagnostics have to say so.
            if (fallback.usePolling === true) watchHostPolling = true;
            emitDiagnosticEvent({ subsystem: 'watcher', code: 'watcher-host-fallback' });
            log(`Watch worker unavailable (${error.message}); watching on this thread.`);
          },
          onError: handleWatchError,
          onReady: () => { activityWatchReady = !usePolling && !watchHostPolling; },
          onEvent: handleWatchEvent
        }
      );
      watchers.push(host);
      watchedDirectoryKey = directoryKey;
      lastWatchFailureCode = null;
      for (const dir of dirs) log(`Watching ${dir} (${usePolling ? 'polling 2s' : 'native events'})`);
    } catch (error) {
      watchedDirectoryKey = null;
      lastWatchFailureCode = 'watcher-rebuild-failed';
      emitDiagnosticEvent({ subsystem: 'watcher', code: 'watcher-rebuild-failed' });
      log(`Cannot watch ${dirs.join(', ')}: ${error.message}`);
    }
  }

  function startAmpImport(forceSelfSync = null) {
    if (ampImport) return ampImport;
    const job = { joinedByRefresh: false, promise: null };
    ampImport = job;
    job.promise = Promise.resolve(startBarrier).then(() => {
      throwIfAborted(runtimeSignal);
      return syncAmpForCollection({ ...options, forceSelfSync }, runtimeSignal, () => emitDiagnosticEvent({
        subsystem: 'collector', code: 'subprocess-termination-unconfirmed', operation: 'amp-sync'
      }));
    }).then(result => {
      if (result?.changed) ampCacheRevision += 1;
      return result;
    }).catch(error => {
      if (!runtimeSignal.aborted) log(`Amp sync failed: ${error.message}`);
      return null;
    }).finally(() => { ampImport = null; });
    return job;
  }

  function loop() {
    if (stopped) return;
    const awaitAmp = options.awaitInitialAmpSync === true && !initialCollectionComplete && trackedClients.has('amp');
    // Amp can have new server-side threads without a local watch event. Kick
    // off its import independently, including in Smart mode while locally idle.
    if (trackedClients.has('amp') && !ampImport && !awaitAmp) {
      const job = startAmpImport();
      void job.promise.then(result => {
        if (stopped || job.joinedByRefresh) return;
        if (result?.changed || ampCacheMarker() !== publishedAmpCacheMarker) return runTick('source-sync');
        if (result) return runTick('client:amp', { todayOnly: true, targetClients: ['amp'] });
      });
    }
    // Native watchers are an optimization, not the source of truth. Always
    // retain the hourly reconciliation path for missed events, newly created
    // client directories, WSL-only activity, and cross-day metadata refreshes.
    const calendarChanged = Boolean(anchor && anchor.calendarKey !== collectionCalendarKey(collectionDate(options.now)));
    const acpPathsChanged = JSON.stringify(antigravityAcpScanPaths(normalizedClients, sourceOptions)) !== JSON.stringify(antigravityAcpPaths);
    const fullScanDue = calendarChanged || acpPathsChanged || lastFullScanAt === 0 || Date.now() - lastFullScanAt >= FULL_SCAN_INTERVAL_MS;
    // Smart mode trusts the watcher to say which clients moved. Without one it
    // is plain interval collection, or it would scan nothing but the hourly
    // reconciliation.
    const activityGated = intervalRequiresActivity && !watchIntervalFallback;
    const qoderHistoryChanged = qoderMigrationRevision !== publishedQoderMigrationRevision;
    if (
      activityGated &&
      initialCollectionComplete &&
      !fullScanDue &&
      !antigravitySourceScanDue &&
      antigravityStartupSync !== 'synced' &&
      !qoderHistoryChanged &&
      (ampImport || (ampCacheRevision === publishedAmpCacheRevision && ampCacheMarker() === publishedAmpCacheMarker)) &&
      !intervalActivity.hasActivity()
    ) {
      intervalTimer = setTimeout(loop, intervalMs);
      return;
    }
    // Full scan at least once per FULL_SCAN_INTERVAL_MS so the anchor
    // does not drift from reality over a long-running session.
    // lastFullScanAt === 0 means no valid timestamp exists (cold start,
    // unparseable, or future timestamp) — force a full scan immediately.
    const anchorToday = Boolean(!qoderHistoryChanged && !fullScanDue && anchor && anchor.dateKey === localTodayKey(collectionDate(options.now)));
    // Smart mode carries the clients its watch events named since the last tick
    // and unions the self-synced ones on top regardless. Their tokscale cache
    // dirs are deliberately unwatched to avoid a self-triggering loop, so a sync
    // can refresh what tokscale reads without any event naming the client it
    // belongs to. Native Cursor and Antigravity source roots are watched and do
    // name the client, but that tracks the IDE writing rather than the sync
    // landing, so targeting alone would still miss the sync output.
    const targetClients = activityGated ? intervalActivity.targets(selfSyncedClients) : [];
    const sourceSelfSync = activityGated ? sourceSyncQueue.takeDue(anchorToday ? targetClients : []) : null;
    runTick('interval', {
      ...(anchorToday ? { todayOnly: true, refreshWsl: true, targetClients } : {}),
      ...(sourceSelfSync ? { sourceSelfSync } : {})
    }).finally(() => {
      if (stopped) return;
      intervalTimer = setTimeout(loop, intervalMs);
    });
  }

  function pollSessionActivity() {
    const providers = sessionActivityProvidersFor(trackedClients);
    if (stopped || !providers.length) return true;
    activityUpdate = (async () => {
      if (tickInFlight || !latestActivitySummary) return false;
      // Published snapshots are immutable. Replace only the affected maps;
      // counters, history and the exact scan anchor stay untouched.
      const previous = latestActivitySummary;
      const activityOptions = activityReadOptions(options, { ...sourceOptions, homeDir: options.homeDir || os.homedir() }, providers);
      const next = await refreshSessionActivity(previous, providers, options, activityOptions, {
        isCurrent: () => !stopped && !tickInFlight && latestActivitySummary === previous
      });
      if (!next) return false;
      if (next === previous) return;
      // Hosts that understand activity patches bypass accounting transforms,
      // archive writes and whole-summary IPC. Legacy callers retain onUpdate.
      if (typeof options.onSessionActivity === 'function') {
        const { activityPatch } = require('./sessionActivityProjection');
        await options.onSessionActivity(activityPatch(previous, next));
      } else await onUpdate?.(require('./sessionActivityProjection').materializeActivity(next), 'session-activity');
      if (!stopped && latestActivitySummary === previous) latestActivitySummary = next;
    })().catch((error) => {
      if (!stopped) log(`Session activity update failed: ${error.message}`);
      return false;
    }).finally(() => {
      activityUpdate = null;
    });
    return activityUpdate;
  }

  // Stays synchronous and never returns a promise: startMode() and friends rely
  // on stop() having severed the old collector by the time it returns. Setting
  // `stopped` is what does the severing, so a watcher left alive by
  // skipCloseWatchers still cannot drive a tick.
  function stop(options = {}) {
    if (stopped) return;
    stopped = true;
    runtimeAbortController.abort(new Error('collector stopped'));
    codexLocalSource?.stop();
    cursorSource?.stop();
    pricingRefresher?.stop();
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    if (intervalTimer) { clearTimeout(intervalTimer); intervalTimer = null; }
    // Last write chance at stop: flush a deferred watch-tick save and
    // consume a parked retry, so neither outlives the process.
    if (deferredAnchorWrite || pendingAnchorRetry !== undefined) {
      queueAnchorWrite(deferredAnchorWrite?.pricingRevision ?? pricingRevision, deferredAnchorWrite?.sourceRevision ?? sourceRevision);
    }
    activityScheduler?.stop();
    clearRolloverHistoryRetry();
    sourceSyncQueue.stop();
    closeWatchers({ skipClose: options.skipCloseWatchers === true });
    watchedDirectoryKey = null;
  }

  function whenIdle() {
    // The barrier starts the first interval tick before these waiters resume.
    if (startBarrier) return Promise.resolve(startBarrier).then(() => whenIdle());
    // The waiting tick resumes and enters tickInFlight before this continuation asks again.
    if (cursorRestartRead) return cursorRestartRead.then(() => whenIdle());
    const usageIdle = !tickInFlight ? Promise.resolve() : new Promise((resolve) => idleWaiters.push(resolve));
    return usageIdle.then(() => activityUpdate).then(() => stopped
      ? Promise.all([anchorWrites, pricingRefresher?.whenIdle(), codexLocalSource?.whenIdle(), cursorSource?.whenIdle(), ampImport?.promise])
      : anchorWrites);
  }

  function getDiagnostics() {
    const watchMode = !watchEnabled
      ? 'disabled'
      : watchIntervalFallback
        ? 'interval'
        : (watchUsePolling || watchDescriptorFallback || watchHostPolling ? 'polling' : 'native');
    const state = stopped
      ? 'stopped'
      : tickInFlight
        ? 'running'
        : lastTickFailureCode
          ? 'failed'
          : 'idle';
    return {
      state,
      collectionMode: watchTriggersCollection ? 'live' : intervalRequiresActivity ? 'smart' : 'interval',
      intervalMs,
      watchDebounceMs,
      watchEnabled,
      watchMode,
      watchFallbackCode,
      lastWatchFailureCode,
      tickInFlight,
      tickPending,
      lastTickReasonCode,
      lastTickScope,
      lastTickAttemptAt: timestampOrNull(lastTickAttemptAt),
      lastTickSuccessAt: timestampOrNull(lastTickSuccessAt),
      lastTickFailureAt: timestampOrNull(lastTickFailureAt),
      lastTickDurationMs,
      lastFullScanAt: timestampOrNull(lastFullScanAt),
      lastHistoryAttemptAt: timestampOrNull(lastHistoryAttemptAt),
      lastHistorySuccessAt: timestampOrNull(lastHistorySuccessAt),
      lastHistoryFailureCode,
      lastHistoryScanDurationMs,
      lastFailureCode: lastTickFailureCode,
      ...(codexLocalSource ? { codexLocalUsage: codexLocalSource.getDiagnostics() } : {}),
      wslStatus: cloneDiagnosticValue(wslStatusAnchor)
    };
  }

  if (!startBarrier) restoreAnchor();
  setupWatchers();
  if (startBarrier) {
    // The preceding in-process collector can still be replacing the file.
    startBarrier = startBarrier.then(() => {
      startBarrier = null;
      if (stopped) return;
      restoreAnchor();
      loop();
    });
  } else {
    loop();
  }
  // Injected scans own their pricing in tests/embedders. Production downloads
  // run independently of usage ticks, never once per model or source event.
  if (!options.runTokscale || options.refreshPricingCatalog) {
    pricingRefresher = createPricingCatalogRefresher({
      env: tokscaleEnvWithBlanksDropped(process.env),
      refresh: options.refreshPricingCatalog || (() => spawnTokscaleJson(
        ['pricing', 'refresh', '--json', '--no-spinner'], 120_000,
        tokscaleCommand(), runtimeSignal, {
          operation: 'tokscale pricing refresh',
          terminationOptions: options.subprocessTerminationOptions
        }
      )),
      onUpdate: () => runTick('pricing-change', { forceHistory: true }),
      onError: error => log(`Pricing refresh failed; retaining cached prices: ${error.message}`)
    }, options.pricingCatalogTimers);
    pricingRefresher.start();
  }
  if (options.sessionActivityPolling !== false && sessionActivityProvidersFor(trackedClients).length) {
    activityScheduler = createSessionActivityScheduler({
      refresh: pollSessionActivity,
      nativeEventsReady: () => activityWatchReady || !watchEnabled,
      needsRenewal: () => require('./sessionActivityProjection').needsActivityRenewal(latestActivitySummary)
    }, options.sessionActivityTimers);
    activityScheduler.start();
  }
  if (trackedClients.has('codex') && options.codexLocalUsageEnabled !== false
    && (options.codexDotsEnabled === true || (options.codexDotsEnabled === undefined
      && (options.env || process.env).TOKEN_MONITOR_CODEX_LOCAL_USAGE === '1'))) {
    codexLocalSource = createLocalUsageSource({
      ...sourceOptions,
      agentRuntime: options.agentRuntime,
      store: options.codexLocalUsageStore,
      onChange() {
        if (stopped) return;
        if (intervalRequiresActivity) intervalActivity.record(['codex']);
        if (watchTriggersCollection) scheduleTick('watch:codex-local-usage', ['codex']);
      }
    });
    codexLocalSource.start();
  }

  // A rescan of one tool. Was cursor-only because a Cursor sign-in was the only
  // caller; the machinery underneath was always per-client, so the guard was a
  // narrower contract than the implementation. `targetClients` keeps the scan to
  // the partition being asked about instead of every client's today.
  function refreshClient(clientId, refreshOptions = {}) {
    const normalized = String(clientId || '').trim().toLowerCase();
    if (!normalized || !trackedClients.has(normalized)) {
      throw new TypeError(`Unsupported targeted usage client: ${normalized || '(empty)'}`);
    }
    if (normalized === 'cursor' && cursorSource && refreshOptions.forceSync !== true) {
      return cursorSource.readCache({ day: localTodayKey(collectionDate(options.now)), pricing: pricingFingerprint(options), calendar: collectionCalendarKey(collectionDate(options.now)) })
        .then(() => runTick('client:cursor', { forceHistory: true, cursorSnapshotRefresh: true }))
        .catch(error => {
          if (!stopped) {
            if (onError) onError(error, 'client:cursor'); else log(`Cursor cache refresh failed: ${error.message}`);
          }
          return false;
        });
    }
    return runTick(`client:${normalized}`, {
      todayOnly: true,
      targetClients: [normalized],
      // Only the self-synced clients have a sync to force; naming any other here
      // would be read by nothing.
      forceSelfSync: refreshOptions.forceSync === true && SELF_SYNCED_CLIENTS.has(normalized) ? [normalized] : null
    });
  }

  return {
    getDiagnostics,
    refreshClient,
    setCodexDotsVisible(visible) {
      if (stopped) return Promise.resolve(false);
      const next = visible !== false;
      if (next === codexDotsVisible) return Promise.resolve(true);
      codexDotsVisible = next;
      codexVisibilityRevision += 1;
      codexLocalView = null;
      return runTick('dots-visibility', { todayOnly: true, targetClients: ['codex'], forceHistory: true });
    },
    stop,
    tick: (reason = 'manual', tickOptions = {}) => runTick(reason, tickOptions),
    whenIdle
  };
}

module.exports = {
  applySessionTimestamps: applySessionMetadata,
  projectIdentity,
  projectPathFromJsonl,
  archivedHistory,
  collectHistoryOnce,
  collectUsageOnce,
  clientActivityDaysFromHistory,
  clientDataDirPresence,
  clientDiagnosticRoots,
  visibleDiagnosticRoots,
  clientSourceChecks,
  clientSourceRoots,
  cherryStudioTranscriptRoots,
  clientsForWatchPath,
  clientWatchCandidates,
  computePeriodWindows,
  collectionCalendarKey,
  collectorAnchorTrust,
  matchingNativePastRanges,
  composeNativeRanges,
  pricingFingerprint,
  configFingerprint,
  deriveClientHealth,
  deriveClientStatus,
  mergeClientActivityDays,
  wslPeriodsForPreview,
  statusFromSignals,
  DEFAULT_HISTORY_INTERVAL_MS,
  HISTORY_INTERVAL_VALUES,
  LIMITS_RESET_BOUNDARY_MAX_TIMER_MS,
  localTodayKey,
  nextLimitsResetBoundary,
  normalizeHistoryIntervalMs,
  sessionTimestampMap: sessionMetadataMap,
  locateBundledBinary,
  useAgentScanner,
  lookupModelPricing,
  pruneAttemptedResetBoundaries,
  getTokscaleStatus,
  readTokscaleBundledBuild,
  resolvePlatformBinary,
  resetTokscaleCapabilityCache,
  kimiWorkSessionsRoots,
  resolveWatchUsePolling,
  selfSyncSourceRootsForClients,
  // The process-wide sync throttle this module drives. Exported so a test can
  // read or pin a client's floor directly instead of inferring it from tick
  // timings; the collector never takes a second instance.
  selfSyncThrottle,
  isSelfWatchSqliteSidecarEvent,
  shouldIncludeHistory,
  spawnTokscaleHelp,
  startCollector,
  tokscaleCommand,
  tokscaleClientFilter,
  tokscaleEnvWithBlanksDropped,
  TOKSCALE_CLIENT_ALIASES,
  watchAttributionRootsForClients,
  watcherOptions,
  watchIgnoreMatcher,
  openWatch,
  WATCH_POLLING_LIMIT_CODE,
  WATCH_POLLING_UNAVAILABLE_CODE,
  WATCH_REFUSAL_CODES,
  watchPathsForClients
};
