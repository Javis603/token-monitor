// @ts-check
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { loadDotEnv, parseArgs, pidFilePath } = require('../shared/config');
const { appVersion } = require('../shared/appVersion');
const { clientsCsvForSetting } = require('../shared/clientTracking');
const { resolveSettings } = require('./settings');
const { seedAgentClients } = require('./seedClients');
const { normalizeHistoryIntervalMs } = require('../shared/collector');
const { SYNC_WEEK_STARTS_ON } = require('../shared/fixedRangeSync');
const {
  normalizeLimitsRefreshMode,
  normalizeLimitsRefreshMs,
  parseBoolean,
  parseLimitProviders
} = require('../shared/limits/collector');
const { createSyncPayloadUploader } = require('../shared/syncPayload');
const postSyncPayload = createSyncPayloadUploader();
const { createAgentTitleSync } = require('./titleSync');
const { HUB_RESPONSE_HEADER, HUB_RESPONSE_MINIMAL } = require('../shared/hubProtocol');
const { applyProjectRollups } = require('../shared/usage');
const { runAgent, runAgentOnce } = require('./runtime');
const {
  applySessionDayArchive,
  applySessionUsageArchive,
  sessionUsageArchiveDate,
  updateSessionUsageArchive
} = require('../shared/usage/sessionUsageArchive');
const {
  createSessionUsageArchiveStore,
  readSessionUsageArchiveSnapshot
} = require('../shared/usage/sessionUsageArchiveStore');
const { projectDailySessionPeriods } = require('../shared/usage/usageTransform');
const { createCursorUsageEventIndex } = require('../shared/providers/cursor/usageEvents');

loadDotEnv();
// Direct source launches also claim the lock. The CLI already holds it
// before it prepares the pinned scanner.
require('../shared/usage/collectorLock').claimCollector();
/** @type {Record<string, string | true | undefined>} */
const args = parseArgs(process.argv.slice(2));
const once = Boolean(args.once) || ['once', 'preview'].includes(process.argv[2]);
const dryRun = Boolean(args['dry-run'] || args.dryRun) || process.argv[2] === 'preview';

const combined = require('./hubCli').getCombined();
const settings = resolveSettings(args, process.env);
if (combined) {
  settings.deviceId = process.env.TOKEN_MONITOR_DEVICE_ID || combined.info.device;
  settings.hubUrl = combined.hubUrl;
  settings.secret = combined.secret;
}
const preferences = combined ? combined.local || {} : settings.preferences || {};
if (combined?.local && settings.clients === undefined) settings.selectedClients = preferences.clients;
const { hubUrl, secret, deviceId } = settings;
/** @type {ReturnType<typeof import('./dashboard.mjs').startDashboard> | undefined} */
let dashboard;

/** @param {string} message */
function warn(message) {
  if (dashboard) dashboard.warn(message);
  else console.warn(message);
}

/**
 * @param {Error} error
 * @param {string} reason
 */
function reportError(error, reason, source = reason) {
  if (dashboard) dashboard.error(error, source);
  else console.error(`[${new Date().toISOString()}] (${reason}) ${error.message}`);
}
const intervalMs = Number(args.interval || args.intervalMs || process.env.TOKEN_MONITOR_INTERVAL_MS || 5 * 60 * 1000);
const watchEnabled = parseBoolean(args.watch ?? process.env.TOKEN_MONITOR_WATCH ?? preferences.watch, true);
const watchDebounceMs = Number(args.watchDebounceMs || process.env.TOKEN_MONITOR_WATCH_DEBOUNCE_MS || 1500);
// A wizard selection uses today's individual identities. Only legacy CSVs
// need the one-time migration for tools that used to share a client ID.
const clients = settings.selectedClients?.join(',') ?? seedAgentClients(clientsCsvForSetting(settings.clients), {
  persist: !dryRun
});
const allTimeSince = String(args.since || args.allTimeSince || process.env.TOKEN_MONITOR_ALL_TIME_SINCE || '2024-01-01');
const commandTimeoutMs = Number(args.timeoutMs || process.env.TOKEN_MONITOR_TOKSCALE_TIMEOUT_MS || 120 * 1000);
const allTimeTimeoutArg = typeof args.allTimeTimeoutMs === 'string' ? Number(args.allTimeTimeoutMs) : NaN;
const limitsEnabled = parseBoolean(args.limits ?? args.limitsEnabled ?? process.env.TOKEN_MONITOR_LIMITS_ENABLED ?? preferences.limits, true);
const limitProviders = parseLimitProviders(args.limitProviders ?? process.env.TOKEN_MONITOR_LIMIT_PROVIDERS).join(',');
const limitsRefreshMs = normalizeLimitsRefreshMs(args.limitsRefreshMs || process.env.TOKEN_MONITOR_LIMITS_REFRESH_MS);
const limitsRefreshMode = normalizeLimitsRefreshMode(args.limitsRefreshMode || process.env.TOKEN_MONITOR_LIMITS_REFRESH_MODE);
const historyEnabled = parseBoolean(args.history ?? args.historyEnabled ?? process.env.TOKEN_MONITOR_HISTORY_ENABLED ?? preferences.history, true);
const savedConsent = (!combined || deviceId === combined.info.device) && preferences.syncSessionTitles;
const syncSessionTitles = parseBoolean(args.syncSessionTitles ?? args['sync-session-titles']
  ?? process.env.TOKEN_MONITOR_SYNC_SESSION_TITLES ?? savedConsent, false);
const projectsEnabled = parseBoolean(args.projects ?? args.projectsEnabled ?? process.env.TOKEN_MONITOR_PROJECTS_ENABLED ?? preferences.projects, true);
const sessionUsageArchiveEnabled = parseBoolean(args.sessionArchive ?? args.sessionUsageArchiveEnabled ?? process.env.TOKEN_MONITOR_SESSION_USAGE_ARCHIVE_ENABLED ?? preferences.sessionArchive, true);
const wslScanEnabled = parseBoolean(args.wslScan ?? args.wslScanEnabled ?? process.env.TOKEN_MONITOR_WSL_SCAN ?? preferences.wslScan, false);
const opencodeLocalLimitsEnabled = parseBoolean(
  args['opencode-local-limits']
    ?? args.opencodeLocalLimits
    ?? args.opencodeLocalLimitsEnabled
    ?? process.env.TOKEN_MONITOR_OPENCODE_LOCAL_LIMITS,
  false
);
// The key OpenCode stores for itself needs no configuration, so an unattended
// agent reports it by default. Switched off for a machine signed in to an
// account whose quota should not leave it. The widget resolves the same setting
// through settings.json; here it is env or flag, like every other agent option.
const opencodeAmbientEnabled = parseBoolean(
  args['opencode-ambient']
    ?? args.opencodeAmbient
    ?? args.opencodeAmbientEnabled
    ?? process.env.TOKEN_MONITOR_OPENCODE_AMBIENT,
  true
);
const opencodeCookie = String(process.env.TOKEN_MONITOR_OPENCODE_COOKIE || '').trim();
const usageOptions = {
  clients,
  allTimeSince,
  commandTimeoutMs,
  // Preserve an explicit legacy timeout for every period unless the operator
  // supplies the new full-history override. Unconfigured agents use its default.
  allTimeTimeoutMs: (Number.isFinite(allTimeTimeoutArg) && allTimeTimeoutArg > 0 ? allTimeTimeoutArg : undefined)
    ?? (process.env.TOKEN_MONITOR_ALL_TIME_TIMEOUT_MS?.trim()
    || (args.timeoutMs || process.env.TOKEN_MONITOR_TOKSCALE_TIMEOUT_MS ? commandTimeoutMs : undefined)),
  deviceId,
  agentVersion: appVersion(),
  agentRuntime: 'headless-agent',
  projectsEnabled,
  nativeRangesEnabled: true,
  dailySessionSyncEnabled: !dryRun,
  weekStartsOn: SYNC_WEEK_STARTS_ON,
  historyEnabled,
  historyIntervalMs: normalizeHistoryIntervalMs(process.env.TOKEN_MONITOR_HISTORY_INTERVAL_MS),
  dailyHistoryArchiveEnabled: sessionUsageArchiveEnabled,
  dailyHistoryArchiveWriteEnabled: !dryRun,
  anchorPersistenceEnabled: !once && !dryRun,
  intervalMs,
  watchEnabled,
  watchDebounceMs,
  wslScanEnabled,
  /** @type {(error: Error, reason: string) => void} */
  onError: (error, reason) => reportError(error, reason, 'usage'),
  /** @param {string} message */
  logger(message) {
    if (!dashboard) return dryRun ? console.error(message) : console.log(message);
    if (!message.startsWith('Watching ')) dashboard.warn(message);
  }
};
const limitsOptions = {
  limitsEnabled,
  limitProviders,
  limitsRefreshMode,
  limitsRefreshMs,
  claudeWebCookie: '',
  opencodeLocalLimitsEnabled,
  opencodeAmbientEnabled,
  opencodeCookie
};
/** @type {ReturnType<typeof readSessionUsageArchiveSnapshot>} */
let sessionUsageArchive;
const cursorUsageEvents = createCursorUsageEventIndex();
const sessionUsageArchiveStore = dryRun ? null : createSessionUsageArchiveStore({ cursorUsageEvents });

/** @param {Record<string, unknown>} summary */
function summaryWithSessionUsageArchive(summary, now = new Date()) {
  const archiveDate = sessionUsageArchiveDate(summary, now);
  const archiveOptions = { now: archiveDate, canonical: !dryRun, activeClients: clients };
  const { dailySessionPeriods, ...scannedSummary } = summary;
  let visibleSummary = scannedSummary;
  if (sessionUsageArchiveEnabled) {
    if (!sessionUsageArchiveStore) {
      sessionUsageArchive = updateSessionUsageArchive(
        sessionUsageArchive || readSessionUsageArchiveSnapshot(),
        summary,
        archiveDate,
        { cursorUsageEvents }
      ).archive;
    } else {
      const result = sessionUsageArchiveStore.capture(summary, archiveDate);
      if (result.error) {
        console.error(`[session-archive] update failed: ${result.error instanceof Error ? result.error.message : String(result.error)}`);
        throw result.error;
      }
      sessionUsageArchive = result.archive;
    }
    visibleSummary = applySessionDayArchive(
      applySessionUsageArchive(scannedSummary, sessionUsageArchive, archiveOptions),
      sessionUsageArchive,
      archiveOptions
    );
  }
  delete visibleSummary.sessionUsageArchiveFullScan;
  projectDailySessionPeriods(dailySessionPeriods, visibleSummary,
    sessionUsageArchiveEnabled ? sessionUsageArchive : null, { ...archiveOptions, projectsEnabled });
  return projectsEnabled ? applyProjectRollups(visibleSummary) : visibleSummary;
}

const titleSyncNegotiator = createAgentTitleSync({ dataDir: path.dirname(pidFilePath()), fetchFn: fetch, logger: { warn } });

/** @typedef {{ deviceId: string, today: {totalTokens: number}, month: {totalTokens: number}, allTime: {totalTokens: number} }} AgentSummary */
/** @param {AgentSummary} summary */
async function postUsage(summary) {
  const authHeaders = secret ? { authorization: `Bearer ${secret}` } : {};
  const titleSyncOptions = await titleSyncNegotiator.negotiate({
    hubUrl, headers: authHeaders, deviceId: summary.deviceId || deviceId, enabled: syncSessionTitles
  });
  /** @type {typeof fetch} */
  const upload = (url, options) => fetch(url, { ...options, redirect: 'error' });
  const { response } = await postSyncPayload(upload, `${hubUrl}/api/ingest`, {
    headers: {
      'content-type': 'application/json',
      [HUB_RESPONSE_HEADER]: HUB_RESPONSE_MINIMAL,
      ...authHeaders
    },
    summary,
    ...titleSyncOptions,
    /** @param {string} message */
    logger: (message) => warn(`[sync] ${message}`)
  });
  if (!response.ok) {
    titleSyncNegotiator.invalidate();
    throw new Error(`Hub responded ${response.status}: ${(await response.text()).slice(0, 300)}`);
  }
  return response.json();
}

/** @param {AgentSummary} summary */
async function deliver(summary) {
  if (dryRun) { console.log(JSON.stringify(summary, null, 2)); return; }
  dashboard?.uploading();
  await postUsage(summary);
  if (dashboard) return dashboard.synced();
  console.log(`[${new Date().toISOString()}] posted ${summary.deviceId}: today=${summary.today.totalTokens} month=${summary.month.totalTokens} allTime=${summary.allTime.totalTokens}`);
}

/** @param {() => Promise<void>} quit */
function registerPidFile(quit) {
  const pidPath = pidFilePath();
  fs.mkdirSync(path.dirname(pidPath), { recursive: true });
  const marker = process.pid + ' sqlite';
  fs.writeFileSync(pidPath, marker, 'utf8');
  const cleanup = () => {
    try {
      if (fs.readFileSync(pidPath, 'utf8') === marker) fs.unlinkSync(pidPath);
    } catch (_) {}
  };
  process.on('exit', cleanup);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, quit);
  }
}

async function main() {
  /** @typedef {{ stop(): void, whenIdle(): Promise<void> }} Runtime */
  /** @type {Runtime | null} */
  let runtimeHandle = null;
  /** @type {ReturnType<typeof import('../shared/system/monitor').createMonitor>|undefined} */
  let monitor;
  let quitting = false;
  async function quit() {
    if (quitting) return;
    quitting = true;
    monitor?.close();
    dashboard?.close();
    let exitCode = 0;
    try {
      runtimeHandle?.stop();
      await runtimeHandle?.whenIdle();
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      exitCode = 1;
    }
    try { sessionUsageArchiveStore?.close(); } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      exitCode = 1;
    }
    try { await combined?.info.hub.stop(); } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      exitCode = 1;
    }
    process.exit(exitCode);
  }
  // Only a bare interactive CLI launch takes over the terminal. Keep direct
  // source launches, service commands, flags and redirected output unchanged.
  if (process.argv.length === 2 && require.main !== module && process.stdin.isTTY && process.stdout.isTTY
      && !process.env.CI && process.env.TERM !== 'dumb') {
    const { startDashboard } = await import('./dashboard.mjs');
    dashboard = startDashboard({ deviceId, hubUrl, hubInfo: combined?.info, authenticated: Boolean(secret), quit });
    if (require('./command').installed) require('./update').watchUpdates(dashboard.updateAvailable);
  }
  const startupMessage = `Token Monitor agent device=${deviceId} hub=${hubUrl} intervalMs=${intervalMs} watch=${watchEnabled} projects=${projectsEnabled ? 'on' : 'off'} history=${historyEnabled ? 'on' : 'off'} sessionArchive=${sessionUsageArchiveEnabled ? 'on' : 'off'} limits=${limitsEnabled ? `${limitProviders || 'none'}:${limitsRefreshMode === 'adaptive' ? 'adaptive' : `${limitsRefreshMs}ms`}` : 'off'}`;
  if (dryRun) console.error(startupMessage);
  else if (!dashboard) console.log(startupMessage);
  if (!dryRun && !dashboard && !secret) console.warn('Warning: TOKEN_MONITOR_SECRET is not set. Posting without authorization header.');
  // Keep advertising the PID to older desktop releases during upgrades.
  if (!dryRun) registerPidFile(quit);
  // Reconcile old destinations even if the first collector scan later fails.
  // Dry runs never read/write private cleanup state or make sync requests.
  if (!dryRun) await titleSyncNegotiator.negotiate({
    hubUrl, deviceId, headers: secret ? { authorization: `Bearer ${secret}` } : {}, enabled: syncSessionTitles
  });
  if (quitting) return;
  const runtimeOptions = {
    envelope: { deviceId, agentVersion: appVersion(), agentRuntime: 'headless-agent' },
    usageOptions,
    limitsOptions,
    transformUsage: summaryWithSessionUsageArchive,
    // Both deliver() (sync upload / JSON output) and dashboard.record() treat
    // published accounting periods and history as read-only snapshots.
    readOnlyPeriods: true,
    deliver,
    dryRun,
    /** @param {Runtime} runtime */
    onRuntime: (runtime) => { runtimeHandle = runtime; },
    onRecord: dashboard?.record,
    onError: reportError
  };
  if (once) {
    try {
      await runAgentOnce(runtimeOptions);
    } finally {
      sessionUsageArchiveStore?.close();
    }
    return;
  }
  runtimeHandle = runAgent(runtimeOptions);
  if (!dryRun && secret && process.env.TOKEN_MONITOR_SYSTEM === '1') {
    monitor = require('../shared/system/monitor').createMonitor(() => ({deviceId, url:hubUrl, secret, share:true}));
    monitor.configure();
  }
}

main().catch(async (error) => {
  await combined?.info.hub.stop();
  dashboard?.close();
  console.error(error);
  process.exitCode = 1;
});
