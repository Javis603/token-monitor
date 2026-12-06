'use strict';

const os = require('node:os');
const { Worker } = require('node:worker_threads');

const { readSessionDetail } = require('./sessionDetail');
const { resolveSessionFile } = require('./sessionFiles');
const { priceLocalSessionDetail } = require('./providers/codex/localUsage');
const { readDshSessionDetail } = require('./providers/dsh/sessionDetail');
const { wslUsageHomes } = require('./wslUsage');
const { tokscaleHomeDir } = require('./tokscaleConfig');

// wslUsage.js's MARKER_CLIENTS also scans `.dsh/sessions` and
// `.codebuddy/projects`, so a session surfaced from a WSL distro on Windows is a
// real, reachable case for them, not just claude/codex — dsh must get the same
// native-miss -> WSL-hit fallback, just through its own reader (it parses zstd
// transcripts directly, not tokscale JSONL). CodeBuddy resolves its transcripts
// under the scoped home exactly as Claude and Codex do, so it needs the entry
// and nothing else.
const WSL_FALLBACK_CLIENTS = new Set(['antigravity', 'claude', 'codebuddy', 'codex', 'dsh', 'omp', 'pi', 'senpi', 'workbuddy']);
const SESSION_DETAIL_WORKER_TIMEOUT_MS = 20_000;

async function findAntigravityCliDetails(sessionIds, deps = {}) {
  if (!Array.isArray(sessionIds)) return [];
  let homes;
  const readWslHomes = deps.wslUsageHomes || wslUsageHomes;
  const options = {
    ...deps,
    wslUsageHomes: () => {
      if (!homes) {
        try { homes = readWslHomes(); } catch (_) { homes = []; }
      }
      return homes;
    },
    readSessionDetail: ({ client, sessionId, home, env, useEnvRoots }) => ({
      found: Boolean(resolveSessionFile(client, sessionId, home, { env, useEnvRoots }))
    })
  };
  const available = [];
  for (const sessionId of new Set(sessionIds.slice(0, 64))) {
    if (typeof sessionId !== 'string') continue;
    const result = await resolveSessionDetailForPlatform({ client: 'antigravity', sessionId }, options);
    if (result.found) available.push(sessionId);
  }
  return available;
}

async function resolveSessionDetailForPlatform(args = {}, deps = {}) {
  const profileHome = (deps.homedir || os.homedir)();
  const platform = deps.platform || process.platform;
  const nativeHome = args.client === 'senpi'
    ? tokscaleHomeDir({ homeDir: profileHome, platform, env: deps.env }) : profileHome;
  // resolveDshHome in providers/dsh/paths.js checks env.DSH_HOME before the
  // homeDir it's
  // given, same as tokscale's own PathRoot::EnvVar. tokscale's own scanner
  // never lets that leak into an explicit --home lookup (use_env_roots:
  // false, lib.rs) — a WSL distro's session root must not silently resolve
  // back to a host-configured DSH_HOME. Only the native attempt gets the
  // real env; every WSL attempt gets none, forcing `home` to be authoritative.
  const readDetail = args.client === 'dsh'
    ? (detailArgs, scoped) => (deps.readDshSessionDetail || readDshSessionDetail)({ ...detailArgs, platform, env: scoped ? {} : deps.env, cwdDir: deps.cwdDir })
    : (detailArgs, scoped) => (deps.readSessionDetail || readSessionDetail)({
      ...detailArgs,
      ...(scoped
        ? { env: {}, useEnvRoots: false }
        : (deps.env === undefined ? {} : { env: deps.env }))
    });
  const nativeDetail = await readDetail({ ...args, home: nativeHome }, false);

  if (nativeDetail.found || nativeDetail.error || platform !== 'win32' || !WSL_FALLBACK_CLIENTS.has(args.client)) {
    return nativeDetail;
  }

  let wslHomes;
  try {
    wslHomes = (deps.wslUsageHomes || wslUsageHomes)();
  } catch (_) {
    return nativeDetail;
  }

  const searched = new Set([nativeHome]);
  for (const home of wslHomes || []) {
    if (!home || searched.has(home)) continue;
    searched.add(home);
    const detail = await readDetail({ ...args, home }, true);
    if (detail.found || detail.error) return detail;
  }
  return nativeDetail;
}

function workerError(payload) {
  const error = new Error(payload?.message || 'Session detail worker failed');
  if (payload?.name) error.name = payload.name;
  if (payload?.stack) error.stack = payload.stack;
  return error;
}

function runSessionDetailWorker(args = {}, deps = {}) {
  const WorkerClass = deps.Worker || Worker;
  const workerPath = deps.workerPath || require.resolve('./sessionDetailWorker');
  const configuredTimeoutMs = Number(deps.timeoutMs ?? SESSION_DETAIL_WORKER_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(configuredTimeoutMs) && configuredTimeoutMs > 0
    ? Math.trunc(configuredTimeoutMs)
    : SESSION_DETAIL_WORKER_TIMEOUT_MS;
  const setTimer = deps.setTimeout || setTimeout;
  const clearTimer = deps.clearTimeout || clearTimeout;

  return new Promise((resolve, reject) => {
    const worker = new WorkerClass(workerPath, { workerData: args });
    let settled = false;
    let timer = null;

    function finish(callback, value) {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
      callback(value);
    }

    function terminateWorker() {
      try {
        const termination = worker.terminate();
        termination?.catch?.(() => {});
      } catch (_) {}
    }

    timer = setTimer(() => {
      finish(reject, new Error(`Session detail worker timed out after ${timeoutMs}ms`));
      terminateWorker();
    }, timeoutMs);

    worker.once('message', (message) => {
      if (message?.ok) finish(resolve, message.detail);
      else finish(reject, workerError(message?.error));
    });
    worker.once('messageerror', (error) => finish(reject, error));
    worker.once('error', (error) => finish(reject, error));
    worker.once('exit', (code) => {
      const suffix = code === 0 ? 'without returning a result' : `with code ${code}`;
      finish(reject, new Error(`Session detail worker exited ${suffix}`));
    });
  });
}

async function readSessionDetailForPlatform(args = {}, deps = {}) {
  const detail = await runSessionDetailWorker(args, deps);
  if (detail?.usageSource !== 'codex-dots-local') return detail;
  return priceLocalSessionDetail(detail, {
    lookupModelPricing: deps.lookupModelPricing,
    pricingRevision: deps.pricingRevision ?? deps.getPricingRevision?.()
  });
}

module.exports = {
  findAntigravityCliDetails,
  readSessionDetailForPlatform,
  resolveSessionDetailForPlatform,
  runSessionDetailWorker
};
