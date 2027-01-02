'use strict';

const fs = require('node:fs');
const childProcess = require('node:child_process');
const { abortReason, throwIfAborted } = require('./abortSignal');
const { createSubprocessTermination } = require('./subprocessTermination');
const { emptyPeriod, extractUsageFromTokscale, mergePeriods } = require('./usage');
const { REASONIX_CLIENT } = require('./providers/reasonix/paths');
const { WSL_DATA_MARKERS, MARKER_CLIENTS } = require('./clientSourceRegistration');
const { isMcodeProfileDir } = require('./providers/mcode/paths');

const WSL_EXCLUDED_CLIENTS = new Set([REASONIX_CLIENT, 'catpaw']);

const LXSS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss';

// stdin is NUL ('ignore') so a non-WSL wsl.exe stub cannot block on "press any
// key to install"; a timeout backstops any hang.
function defaultExec(cmd, args) {
  return childProcess.execFileSync(cmd, args, {
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5000,
    windowsHide: true,
    encoding: 'buffer'
  });
}

function parseRunningWslDistros(output) {
  if (Buffer.isBuffer(output)) {
    // wsl.exe emits UTF-16LE by default and may emit UTF-8 with WSL_UTF8=1.
    // UTF-16LE line endings contain NUL bytes, which cannot occur in UTF-8 distro names.
    const utf16 = output.includes(0) || (output[0] === 0xff && output[1] === 0xfe);
    output = output.toString(utf16 ? 'utf16le' : 'utf8');
  }
  return String(output)
    .split(/\r?\n/)
    .map((line) => line.replace(/\u0000/g, '').trim())
    .filter(Boolean);
}

function emptyWslBundle() {
  return { today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() };
}

// Install-proof gate: reg.exe is read-only and cannot trigger a WSL install. If
// the Lxss key is absent, reg exits non-zero and execFileSync throws -> false.
function isWslInstalled(deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform !== 'win32') return false;
  const exec = deps.exec || defaultExec;
  try {
    exec('reg', ['query', LXSS_KEY]);
    return true;
  } catch (_) {
    return false;
  }
}

function listRunningWslDistros(deps = {}) {
  if (!isWslInstalled(deps)) return [];
  const exec = deps.exec || defaultExec;
  let out;
  try {
    out = exec('wsl.exe', ['--list', '--quiet', '--running']);
  } catch (_) {
    return [];
  }
  return parseRunningWslDistros(out);
}

// Returns the tracked-client ids whose marker is present in this home (deduped).
// Empty array = no tracked client stores data here.
function wslHomePath(home, relativePath) {
  return `${home}\\${relativePath.replace(/\//g, '\\')}`;
}

function homeHasData(home, existsSync, readdirSync = fs.readdirSync) {
  const ids = new Set();
  for (const rel of WSL_DATA_MARKERS) {
    if (existsSync(wslHomePath(home, rel))) {
      const client = MARKER_CLIENTS[rel];
      if (client) ids.add(client);
    }
  }
  // workspaceStorage is not Copilot-specific, so require the nested source
  // Tokscale 4.5.2 actually parses instead of marking every VS Code WSL home.
  const workspaceRoot = wslHomePath(home, '.config/Code/User/workspaceStorage');
  try {
    for (const workspace of readdirSync(workspaceRoot)) {
      if (existsSync(`${workspaceRoot}\\${workspace}\\chatSessions`)) {
        ids.add('copilot');
        break;
      }
    }
  } catch (_) { /* workspaceStorage missing or unreadable */ }
  // MiniMax Code profiles (`.minimax-<profile>`, `.mavis-<profile>`) have no
  // fixed name to mark, and the fork reads them under --home too.
  if (!ids.has('mcode')) {
    try {
      for (const name of readdirSync(home)) {
        if (isMcodeProfileDir(name) && existsSync(wslHomePath(home, `${name}/v2/sessions`))) {
          ids.add('mcode');
          break;
        }
      }
    } catch (_) { /* home unreadable */ }
  }
  return [...ids];
}

function wslUsageHomes(deps = {}) {
  const readdirSync = deps.readdirSync || fs.readdirSync;
  const existsSync = deps.existsSync || fs.existsSync;
  const homes = [];
  for (const distro of listRunningWslDistros(deps)) {
    const candidates = [];
    const homeRoot = `\\\\wsl$\\${distro}\\home`;
    try {
      for (const user of readdirSync(homeRoot)) {
        candidates.push(`${homeRoot}\\${user}`);
      }
    } catch (_) { /* distro has no /home or it is unreadable */ }
    candidates.push(`\\\\wsl$\\${distro}\\root`);
    for (const home of candidates) {
      if (homeHasData(home, existsSync, readdirSync).length > 0) homes.push(home);
    }
  }
  return homes;
}

// Cheap WSL readiness probe (no tokscale). Returns 'not-installed' (no Lxss),
// 'not-running' (installed but no running distro), or 'ok'.
function probeWslState(deps = {}) {
  if (!isWslInstalled(deps)) return 'not-installed';
  if (listRunningWslDistros(deps).length === 0) return 'not-running';
  return 'ok';
}

async function collectWslUsage(options = {}, deps = {}) {
  const { clients, trackedClients = clients, allTimeSince, commandTimeoutMs, allTimeTimeoutMs = commandTimeoutMs, runTokscale, logger, decoratePeriods } = options;
  const bundle = emptyWslBundle();
  const detected = new Set();
  throwIfAborted(options.signal, 'WSL usage scan aborted');
  if (!trackedClients) return { bundle, detected: [], complete: true };
  // Only attribute markers for clients the user is actually tracking — a marker
  // for an untracked client must not surface in the panel.
  // Reasonix aggregate usage is supported on the host, but remains excluded
  // from WSL scans: Tokscale's Windows PathRoot::ReasonixHome conflicts with
  // the Linux-default `.reasonix/stats` path inside WSL.
  const tracked = new Set(String(trackedClients).split(',').map((c) => c.trim()).filter(Boolean));
  const clientsCsv = String(clients || '').split(',').map((c) => c.trim()).filter(Boolean)
    .filter((client) => !WSL_EXCLUDED_CLIENTS.has(client))
    .join(',');
  const { homes, state, discoveryFailed } = await discoverWslHomes(deps, options.signal);
  throwIfAborted(options.signal, 'WSL usage scan aborted');
  let failedHomes = 0;
  for (const { home, clients: homeDataClients } of homes) {
    throwIfAborted(options.signal, 'WSL usage scan aborted');
    for (const id of homeDataClients) {
      if (tracked.has(id)) detected.add(id);
    }
    // Tokscale 4.6+ keeps explicit --home scans isolated from host-native roots,
    // so every requested client can be passed through for each discovered home.
    // Keep the empty guard because an empty --client expands to all clients.
    if (clientsCsv.length === 0 || typeof runTokscale !== 'function') continue;
    try {
      // Only a binary without window support (or a legacy date) needs
      // separate scans. Never retry a failed window by reading the home again.
      const reports = await options.runWindows?.(clientsCsv, home, options.signal);
      throwIfAborted(options.signal, 'WSL usage scan aborted');
      const periods = {};
      for (const [name, flags] of [['today', ['--today']], ['month', ['--month']], ['allTime', ['--since', allTimeSince]]]) {
        const report = reports ? reports[name] : await runTokscale({
          clients: clientsCsv, flags: [...flags, '--home', home],
          commandTimeoutMs: name === 'allTime' ? allTimeTimeoutMs : commandTimeoutMs, signal: options.signal
        });
        throwIfAborted(options.signal, 'WSL usage scan aborted');
        periods[name] = extractUsageFromTokscale(report);
      }
      if (typeof decoratePeriods === 'function') decoratePeriods(periods, home);
      bundle.today = mergePeriods(bundle.today, periods.today);
      bundle.month = mergePeriods(bundle.month, periods.month);
      bundle.allTime = mergePeriods(bundle.allTime, periods.allTime);
    } catch (error) {
      throwIfAborted(options.signal, 'WSL usage scan aborted');
      failedHomes += 1;
      if (typeof logger === 'function') logger(`wsl usage scan failed for ${home}: ${error.message}`);
    }
  }
  const complete = state === 'not-installed' || (state === 'ok' && !discoveryFailed && failedHomes === 0);
  return { bundle, detected: [...detected], state, complete };
}

// Give fast homes one second to join the initiating publication. A slow
// scan keeps running independently; only a collector tick may publish it.
function createWslRefresh(collect, onReady, log) {
  let current = null;

  async function read(context, request, todayOnly) {
    if (current?.context === context) {
      current.todayOnly &&= todayOnly;
      if (!current.result || (todayOnly && !current.todayOnly)) return null;
      return current.result;
    }
    // Calendar, source or pricing change. Wait for the old subprocess to
    // close before starting its replacement, even when it was aborted.
    const previous = current;
    previous?.controller.abort();
    const controller = new AbortController();
    const signal = request.signal ? AbortSignal.any([controller.signal, request.signal]) : controller.signal;
    const job = { context, controller, todayOnly };
    current = job;
    job.promise = Promise.resolve(previous?.promise).then(() => {
      throwIfAborted(signal);
      return collect({ ...request, signal });
    });
    let timer;
    try {
      const result = await Promise.race([
        job.promise,
        new Promise(resolve => { timer = setTimeout(() => resolve(null), 1000); })
      ]);
      if (result) {
        job.result = result;
        return result;
      }
      job.promise = job.promise.then(value => {
        if (signal.aborted) return;
        job.result = value;
        // The next tick may itself replace this job. Never make its
        // subprocess barrier depend on that tick finishing.
        onReady();
      }).catch(error => {
        if (current === job) current = null;
        if (!signal.aborted) log(`wsl usage refresh failed: ${error.message}`);
      });
      return null;
    } catch (error) {
      if (current === job) current = null;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    read,
    // A read may belong to a tick discarded before publication.
    accept(result) {
      if (result && current?.result === result) current = null;
    },
    get ready() { return Boolean(current?.result); },
    get fullDue() { return Boolean(current?.result && !current.todayOnly); },
    get pending() { return Boolean(current); },
    whenIdle: () => current?.promise
  };
}

function defaultExecAsync(cmd, args, signal) {
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    let aborted = false;
    const finish = (error, stdout) => {
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(stdout);
    };
    // execFile's own signal option rejects before the child has closed.
    const child = childProcess.execFile(cmd, args, {
      timeout: 5000,
      windowsHide: true,
      encoding: 'buffer'
    }, (error, stdout) => {
      // A failed kill also reports here while the child is still running.
      if (!aborted) finish(error, stdout);
    });
    const termination = createSubprocessTermination(child, {
      onUnconfirmed: () => finish(abortReason(signal))
    });
    const onAbort = () => {
      aborted = true;
      termination.request();
    };
    child.once('close', () => {
      termination.confirmClosed();
      if (aborted) finish(abortReason(signal));
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdin?.end();
  });
}

async function pathExistsAsync(target) {
  try {
    await fs.promises.access(target);
    return true;
  } catch (_) {
    return false;
  }
}

// Settings can stop at the first match for each requested client. Usage
// needs every marked home, including homes with duplicate client ids.
async function discoverWslHomes(deps, signal, target = null) {
  const homes = [];
  const detected = new Set();
  const result = { homes, detected, state: 'not-installed', discoveryFailed: false };
  if ((deps.platform || process.platform) !== 'win32' || target?.size === 0) return result;
  const exec = deps.exec || defaultExecAsync;
  const exists = deps.exists || deps.existsSync || pathExistsAsync;
  const readdir = deps.readdir || deps.readdirSync || fs.promises.readdir;
  let out;
  try {
    await exec('reg', ['query', LXSS_KEY], signal);
    throwIfAborted(signal);
    result.state = 'not-running';
    out = await exec('wsl.exe', ['--list', '--quiet', '--running'], signal);
  } catch (_) {
    throwIfAborted(signal);
    return result;
  }
  const distros = parseRunningWslDistros(out);
  if (distros.length) result.state = 'ok';
  for (const distro of distros) {
    throwIfAborted(signal);
    const candidates = [];
    const homeRoot = `\\\\wsl$\\${distro}\\home`;
    try {
      for (const user of await readdir(homeRoot)) {
        candidates.push(`${homeRoot}\\${user}`);
      }
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') result.discoveryFailed = true;
    }
    candidates.push(`\\\\wsl$\\${distro}\\root`);
    for (const home of candidates) {
      const ids = new Set();
      const wants = client => client && !ids.has(client) && (!target || (target.has(client) && !detected.has(client)));
      for (const rel of WSL_DATA_MARKERS) {
        throwIfAborted(signal);
        const client = MARKER_CLIENTS[rel];
        if (!wants(client)) continue;
        if (await exists(wslHomePath(home, rel))) ids.add(client);
      }
      if (wants('copilot')) {
        const workspaceRoot = wslHomePath(home, '.config/Code/User/workspaceStorage');
        try {
          for (const workspace of await readdir(workspaceRoot)) {
            throwIfAborted(signal);
            if (await exists(`${workspaceRoot}\\${workspace}\\chatSessions`)) {
              ids.add('copilot');
              break;
            }
          }
        } catch (error) {
          if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') result.discoveryFailed = true;
        }
      }
      if (wants('mcode')) {
        try {
          for (const name of await readdir(home)) {
            throwIfAborted(signal);
            if (isMcodeProfileDir(name) && await exists(wslHomePath(home, `${name}/v2/sessions`))) {
              ids.add('mcode');
              break;
            }
          }
        } catch (error) {
          if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') result.discoveryFailed = true;
        }
      }
      throwIfAborted(signal);
      if (ids.size) homes.push({ home, clients: ids });
      for (const id of ids) detected.add(id);
      if (target && detected.size === target.size) return result;
    }
  }
  return result;
}

async function detectWslClientsAsync(deps = {}) {
  const target = deps.clients ? new Set([...deps.clients].map((c) => String(c || '').trim().toLowerCase()).filter(Boolean)) : null;
  const { detected } = await discoverWslHomes(deps, deps.signal, target);
  return [...detected];
}

module.exports = {
  WSL_DATA_MARKERS,
  MARKER_CLIENTS,
  collectWslUsage,
  createWslRefresh,
  detectWslClientsAsync,
  emptyWslBundle,
  homeHasData,
  isWslInstalled,
  listRunningWslDistros,
  probeWslState,
  wslUsageHomes
};
