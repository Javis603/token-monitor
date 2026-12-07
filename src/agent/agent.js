'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  defaultDeviceId, loadDotEnv, parseArgs, pidFilePath
} = require('../shared/config');
const { appVersion } = require('../shared/appVersion');
const { clientsCsvForSetting } = require('../shared/clientTracking');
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
const args = parseArgs(process.argv.slice(2));

const hubUrl = String(args.hub || args.hubUrl || process.env.TOKEN_MONITOR_HUB_URL || 'http://127.0.0.1:17321').replace(/\/$/, '');
const secret = String(args.secret || process.env.TOKEN_MONITOR_SECRET || '').trim();
const deviceId = String(args.device || args.deviceId || process.env.TOKEN_MONITOR_DEVICE_ID || defaultDeviceId());
const intervalMs = Number(args.interval || args.intervalMs || process.env.TOKEN_MONITOR_INTERVAL_MS || 5 * 60 * 1000);
const watchEnabled = String(args.watch ?? process.env.TOKEN_MONITOR_WATCH ?? '1') !== '0';
const watchDebounceMs = Number(args.watchDebounceMs || process.env.TOKEN_MONITOR_WATCH_DEBOUNCE_MS || 1500);
// A headless deployment has no settings.json, so the enabled-client CSV is a
// fresh declaration on every launch. That makes the identity-split migration a
// different problem from the widget's: there is no persisted user choice to
// leave alone, but there is still a pre-split meaning to carry forward, because
// a CSV written before the split listed the merged id and counted both products.
// The marker therefore lives beside the collector anchor, and it is what stops
// the seed from re-adding a client the operator deliberately removed afterwards.
const claudeDesktopSplitEnabled = parseBoolean(
  args.claudeDesktopSplit ?? args.claudeDesktopSplitEnabled ?? process.env.TOKEN_MONITOR_CLAUDE_DESKTOP_SPLIT,
  true
);
const clients = seedAgentClients(clientsCsvForSetting(args.clients ?? process.env.TOKEN_MONITOR_CLIENTS), {
  claudeDesktopSplitEnabled,
  persist: !(args['dry-run'] || args.dryRun)
});
const allTimeSince = String(args.since || args.allTimeSince || process.env.TOKEN_MONITOR_ALL_TIME_SINCE || '2024-01-01');
const commandTimeoutMs = Number(args.timeoutMs || process.env.TOKEN_MONITOR_TOKSCALE_TIMEOUT_MS || 120 * 1000);
const allTimeTimeoutArg = typeof args.allTimeTimeoutMs === 'string' ? Number(args.allTimeTimeoutMs) : NaN;
const limitsEnabled = parseBoolean(args.limits ?? args.limitsEnabled ?? process.env.TOKEN_MONITOR_LIMITS_ENABLED, true);
const limitProviders = parseLimitProviders(args.limitProviders ?? process.env.TOKEN_MONITOR_LIMIT_PROVIDERS).join(',');
const limitsRefreshMs = normalizeLimitsRefreshMs(args.limitsRefreshMs || process.env.TOKEN_MONITOR_LIMITS_REFRESH_MS);
const limitsRefreshMode = normalizeLimitsRefreshMode(args.limitsRefreshMode || process.env.TOKEN_MONITOR_LIMITS_REFRESH_MODE);
const historyEnabled = parseBoolean(args.history ?? args.historyEnabled ?? process.env.TOKEN_MONITOR_HISTORY_ENABLED, true);
const syncSessionTitles = parseBoolean(args.syncSessionTitles ?? args['sync-session-titles'] ?? process.env.TOKEN_MONITOR_SYNC_SESSION_TITLES, false);
const projectsEnabled = parseBoolean(args.projects ?? args.projectsEnabled ?? process.env.TOKEN_MONITOR_PROJECTS_ENABLED, true);
const sessionUsageArchiveEnabled = parseBoolean(args.sessionArchive ?? args.sessionUsageArchiveEnabled ?? process.env.TOKEN_MONITOR_SESSION_USAGE_ARCHIVE_ENABLED, true);
const wslScanEnabled = parseBoolean(args.wslScan ?? args.wslScanEnabled ?? process.env.TOKEN_MONITOR_WSL_SCAN, false);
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
const once = Boolean(args.once);
const dryRun = Boolean(args['dry-run'] || args.dryRun);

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
  claudeDesktopSplitEnabled,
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
  onError: (error, reason) => console.error(`[${new Date().toISOString()}] (${reason}) ${error.message}`),
  logger: (message) => (dryRun ? console.error(message) : console.log(message))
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
let sessionUsageArchive;
const cursorUsageEvents = createCursorUsageEventIndex();
const sessionUsageArchiveStore = dryRun ? null : createSessionUsageArchiveStore({ cursorUsageEvents });

function summaryWithSessionUsageArchive(summary, now = new Date()) {
  const archiveDate = sessionUsageArchiveDate(summary, now);
  const archiveOptions = {
    now: archiveDate,
    canonical: !dryRun,
    activeClients: clients,
    // typeof is safe when this function is eval'd without the module binding
    // (sessionUsageArchiveLive.test.js); the agent module always has it.
    claudeDesktopSplitEnabled: typeof claudeDesktopSplitEnabled === 'undefined' ? true : claudeDesktopSplitEnabled
  };
  const { dailySessionPeriods, ...scannedSummary } = summary;
  let visibleSummary = scannedSummary;
  if (sessionUsageArchiveEnabled) {
    if (dryRun) {
      sessionUsageArchive = updateSessionUsageArchive(
        sessionUsageArchive || readSessionUsageArchiveSnapshot(),
        summary,
        archiveDate,
        { cursorUsageEvents }
      ).archive;
    } else {
      const result = sessionUsageArchiveStore.capture(summary, archiveDate);
      if (result.error) {
        console.error(`[session-archive] update failed: ${result.error.message}`);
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

const titleSyncNegotiator = createAgentTitleSync({ dataDir: path.dirname(pidFilePath()), fetchFn: fetch });

async function postUsage(summary) {
  const authHeaders = secret ? { authorization: `Bearer ${secret}` } : {};
  const titleSyncOptions = await titleSyncNegotiator.negotiate({
    hubUrl, headers: authHeaders, deviceId: summary.deviceId || deviceId, enabled: syncSessionTitles
  });
  const { response } = await postSyncPayload((url, options) => fetch(url, { ...options, redirect: 'error' }), `${hubUrl}/api/ingest`, {
    headers: {
      'content-type': 'application/json',
      [HUB_RESPONSE_HEADER]: HUB_RESPONSE_MINIMAL,
      ...authHeaders
    },
    summary,
    ...titleSyncOptions,
    logger: (message) => console.warn(`[sync] ${message}`)
  });
  if (!response.ok) {
    titleSyncNegotiator.invalidate();
    throw new Error(`Hub responded ${response.status}: ${(await response.text()).slice(0, 300)}`);
  }
  return response.json();
}

async function deliver(summary) {
  if (dryRun) { console.log(JSON.stringify(summary, null, 2)); return; }
  await postUsage(summary);
  console.log(`[${new Date().toISOString()}] posted ${summary.deviceId}: today=${summary.today.totalTokens} month=${summary.month.totalTokens} allTime=${summary.allTime.totalTokens}`);
}

function registerPidFile(stopRuntime) {
  const pidPath = pidFilePath();
  fs.mkdirSync(path.dirname(pidPath), { recursive: true });
  fs.writeFileSync(pidPath, String(process.pid), 'utf8');
  const cleanup = () => { try { fs.unlinkSync(pidPath); } catch (_) {} };
  process.on('exit', cleanup);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      try { stopRuntime?.(); } catch (_) {}
      cleanup();
      process.exit(0);
    });
  }
}

async function main() {
  const startupMessage = `Token Monitor agent device=${deviceId} hub=${hubUrl} intervalMs=${intervalMs} watch=${watchEnabled} projects=${projectsEnabled ? 'on' : 'off'} history=${historyEnabled ? 'on' : 'off'} sessionArchive=${sessionUsageArchiveEnabled ? 'on' : 'off'} limits=${limitsEnabled ? `${limitProviders || 'none'}:${limitsRefreshMode === 'adaptive' ? 'adaptive' : `${limitsRefreshMs}ms`}` : 'off'}`;
  if (dryRun) console.error(startupMessage);
  else console.log(startupMessage);
  if (!secret) console.warn('Warning: TOKEN_MONITOR_SECRET is not set. Posting without authorization header.');
  // Claim archive ownership before either a one-shot or long-running scan so
  // Electron can yield before its history read-modify-write reaches disk.
  let runtimeHandle = null;
  if (!dryRun) registerPidFile(() => {
    runtimeHandle?.stop();
    sessionUsageArchiveStore.close();
  });
  // Reconcile old destinations even if the first collector scan later fails.
  // Dry runs never read/write private cleanup state or make sync requests.
  if (!dryRun) await titleSyncNegotiator.negotiate({
    hubUrl, deviceId, headers: secret ? { authorization: `Bearer ${secret}` } : {}, enabled: syncSessionTitles
  });
  const runtimeOptions = {
    envelope: { deviceId, agentVersion: appVersion(), agentRuntime: 'headless-agent' },
    usageOptions,
    limitsOptions,
    transformUsage: summaryWithSessionUsageArchive,
    deliver,
    dryRun,
    onRuntime: (runtime) => { runtimeHandle = runtime; },
    onError: (error, reason) => console.error(`[${new Date().toISOString()}] (${reason}) ${error.message}`)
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
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
