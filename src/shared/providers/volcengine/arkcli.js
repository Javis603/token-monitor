'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { normalizeLimitProvider } = require('../../limits/core');
const {
  envValue,
  pathApiForPlatform,
  pathDelimiterForPlatform,
  uniqueStrings
} = require('../../limits/providerHelpers');
const { hashKey } = require('../../hashKey');
const { abortError } = require('../../probeDeadline');
const { createSubprocessTermination } = require('../../subprocessTermination');

const WINDOWS = {
  '5h': ['session', '5-hour', 300],
  daily: ['daily', 'Daily', 1440],
  weekly: ['weekly', 'Weekly', 10080],
  monthly: ['billing', 'Monthly', 43200]
};

const PERSONAL_PLANS = {
  'agent-plan': 'Agent Plan',
  'coding-plan': 'Coding Plan'
};

function probeError(status = 'unavailable') {
  return Object.assign(new Error('arkcli quota probe failed'), { status });
}

function arkcliExitError(stderr) {
  let message = stderr.trim();
  try { message = JSON.parse(message)?.error?.message; } catch { /* Older builds write plain text. */ }
  const loginRequired = /^(?:error:\s*)?(?:not configured|not logged in|not authenticated|authentication required|login required|please (?:log in|login)|usage plan:\s*ark:\s*API error:\s*AuthFailure)\b/i;
  return probeError(loginRequired.test(message || '') ? 'notConfigured' : 'unavailable');
}

// npm's launcher uses execFileSync and does not forward cancellation. Prefer
// its installed native executable, also avoiding .cmd shell shims on Windows.
function resolveArkcliCommand(env, platform = process.platform, arch = process.arch) {
  const command = env.TOKEN_MONITOR_ARKCLI_COMMAND || 'arkcli';
  const pathApi = pathApiForPlatform(platform);
  const suffixes = platform === 'win32' ? ['', '.exe', '.cmd'] : [''];
  const paths = command.includes('/') || command.includes('\\')
    ? [command]
    : uniqueStrings([
      ...String(envValue(env, 'PATH') || '')
        .split(pathDelimiterForPlatform(platform))
        .filter(Boolean),
      ...(platform === 'win32'
        ? [
          envValue(env, 'APPDATA') && pathApi.join(envValue(env, 'APPDATA'), 'npm'),
          envValue(env, 'LOCALAPPDATA') && pathApi.join(envValue(env, 'LOCALAPPDATA'), 'npm'),
          envValue(env, 'LOCALAPPDATA') && pathApi.join(envValue(env, 'LOCALAPPDATA'), 'pnpm'),
          envValue(env, 'USERPROFILE') && pathApi.join(envValue(env, 'USERPROFILE'), '.npm-global')
        ]
        : [
          '/opt/homebrew/bin',
          '/usr/local/bin',
          '/usr/bin',
          '/bin',
          env.HOME && path.join(env.HOME, '.npm-global', 'bin'),
          env.HOME && path.join(env.HOME, '.bun', 'bin'),
          env.HOME && path.join(env.HOME, '.local', 'bin')
        ])
    ]).flatMap((dir) => suffixes.map((suffix) => pathApi.join(dir, command + suffix)));
  const targetPlatform = { win32: 'windows', darwin: 'darwin', linux: 'linux' }[platform];
  const targetArch = { x64: 'amd64', arm64: 'arm64' }[arch];
  for (const candidate of paths) {
    try {
      const real = fs.realpathSync(candidate);
      const roots = [pathApi.resolve(pathApi.dirname(real), '..'),
        pathApi.join(pathApi.dirname(candidate), 'node_modules', '@volcengine', 'ark-cli')];
      for (const root of uniqueStrings(roots)) {
        if (pathApi.basename(root) !== 'ark-cli') continue;
        const binary = pathApi.join(root, 'bin', `arkcli-${targetPlatform}-${targetArch}${platform === 'win32' ? '.exe' : ''}`);
        if (fs.existsSync(binary)) return binary;
      }
      if (!/\.(cmd|bat)$/i.test(real)) return real;
    } catch { /* Try the next PATH entry. */ }
  }
  return command;
}

// Raw CLI output may contain account details. Keep it out of logs and errors.
// Wait for close after cancellation, including escalation for a stuck child.
function runArkcli(args, deps = {}) {
  const env = deps.env || process.env;
  const signal = deps.signal;
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    let output = '';
    let stderr = '';
    let bytes = 0;
    let failure;
    let settled = false;
    let timer;
    let termination;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error); else resolve(value);
    };
    const cancel = (error) => {
      failure ||= error;
      termination.request();
    };
    const onAbort = () => cancel(abortError(signal));
    let child;
    try {
      child = (deps.spawn || spawn)(resolveArkcliCommand(env), args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...env, ARKCLI_NO_UPDATE_NOTIFIER: '1', ARKCLI_CALLER_TYPE: 'ai_agent',
          ARKCLI_CALLER_NAME: 'token-monitor', ARKCLI_SKILL_NAME: 'arkcli-usage' }
      });
    } catch (error) {
      finish(error.code === 'ENOENT' ? probeError('notConfigured') : probeError());
      return;
    }
    termination = createSubprocessTermination(child, {
      onUnconfirmed: () => finish(failure || probeError())
    });
    // The single command does both subscription discovery and quota queries.
    timer = setTimeout(() => cancel(probeError()), deps.arkcliTimeoutMs || 10_000);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.on('error', (error) => {
      failure ||= error.code === 'ENOENT' ? probeError('notConfigured') : probeError();
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 1024 * 1024) return cancel(probeError());
      output += chunk.toString('utf8');
    });
    child.stdout.on('error', () => cancel(probeError()));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(0, 16 * 1024); });
    child.stderr.on('error', () => cancel(probeError()));
    child.on('close', (code) => {
      termination.confirmClosed();
      if (failure || code !== 0) return finish(failure || arkcliExitError(stderr));
      try { finish(null, JSON.parse(output)); } catch { finish(probeError()); }
    });
  });
}

function arkcliAccountKey(viewer, product) {
  return hashKey('volcengine', 'arkcli', viewer.account_id, viewer.user_id || '', viewer.region || '', product);
}

function parseArkcliPlan(viewer, item, updatedAt) {
  const { product } = item;
  if (item.error || typeof item.subscribed !== 'boolean') throw probeError();
  if (!item.subscribed) return null;
  if (!Array.isArray(item.periods)) throw probeError();
  const windows = [];
  for (const [label, [kind, title, windowMinutes]] of Object.entries(WINDOWS)) {
    const period = item.periods.find((entry) => entry?.label === label
      || (label === '5h' && entry?.label === 'session'));
    if (!period) continue;
    const reset = typeof period.reset_at === 'string' ? Date.parse(period.reset_at) : NaN;
    const window = { kind, label: title, windowMinutes,
      resetsAt: Number.isFinite(reset) ? new Date(reset).toISOString() : null, showMeter: true };
    const { total } = period;
    // Coding Plan and newer Agent Plan responses can contain only percentages.
    // Those describe subscription usage, not a known number of tokens/requests.
    if (total === undefined && period.used === undefined) {
      if (typeof period.percent !== 'number' || !Number.isFinite(period.percent) || period.percent < 0) throw probeError();
      const usedPercent = Math.min(100, period.percent);
      windows.push({ ...window, usedPercent, remainingPercent: 100 - usedPercent });
      continue;
    }
    // arkcli omits used after a window resets; only explicit 0% proves zero.
    const used = period.used === undefined && period.percent === 0 ? 0 : period.used;
    if (typeof total !== 'number' || !Number.isFinite(total) || total < 0) throw probeError();
    if (total === 0) continue;
    if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) throw probeError();
    windows.push({ ...window, used, limit: total,
      remaining: Math.max(0, total - used), usedPercent: Math.min(100, used / total * 100) });
  }
  if (!windows.length) throw probeError();
  return normalizeLimitProvider({
    provider: 'volcengine', source: 'cli', status: 'ok', updatedAt,
    accountKey: arkcliAccountKey(viewer, product),
    accountLabel: PERSONAL_PLANS[product], planLabel: typeof item.tier === 'string' ? item.tier : '',
    region: viewer.region, windows: windows.map(window => ({ ...window, productId: product }))
  });
}

async function fetchArkcliLimits(deps, updatedAt, previousLimits) {
  const status = (value, identity = {}) => normalizeLimitProvider({ provider: 'volcengine', source: 'cli',
    status: value, updatedAt, windows: [], ...identity });
  try {
    let run = deps.runArkcli;
    if (!run) {
      const env = deps.env || process.env;
      const childEnv = deps.resolveLimitsCliEnv ? await deps.resolveLimitsCliEnv(env, deps.signal) : env;
      const cliDeps = { ...deps, env: childEnv };
      run = (args) => runArkcli(args, cliDeps);
    }
    // With no --product, arkcli discovers the owned subscriptions itself and
    // reports a failed product in its own item alongside healthy siblings.
    const body = await run(['usage', 'plan', '--format', 'json']);
    if (deps.signal?.aborted) throw abortError(deps.signal);
    const viewer = body?.viewer;
    if (viewer?.auth_method === 'none') return [status('notConfigured')];
    const items = body?.items;
    if (!viewer?.account_id || !Array.isArray(items) || items.some(item => typeof item?.product !== 'string' || !item.product)) throw probeError();

    const previous = (previousLimits?.providers || []).filter(row => row.provider === 'volcengine');
    const previousCliKeys = new Set(previous.filter(row => row.source === 'cli' && row.accountKey).map(row => row.accountKey));
    const rows = [];
    const failures = [];
    const removals = [];
    for (const [product, accountLabel] of Object.entries(PERSONAL_PLANS)) {
      const accountKey = arkcliAccountKey(viewer, product);
      const item = items.find(entry => entry.product === product);
      try {
        const row = item ? parseArkcliPlan(viewer, item, updatedAt) : null;
        if (row) rows.push(row);
        else if (previousCliKeys.has(accountKey)) removals.push({ provider: 'volcengine', accountKey, removed: true });
      } catch {
        failures.push(status('unavailable', { accountKey, accountLabel, region: viewer.region }));
      }
    }
    if (rows.length || failures.length || removals.length) return [...rows, ...failures, ...removals];
    return [status(previous.some(row => row.accountKey) ? 'unavailable' : 'notConfigured')];
  } catch (error) {
    if (deps.signal?.aborted) throw abortError(deps.signal);
    return [status(error?.status === 'notConfigured' ? 'notConfigured' : 'unavailable')];
  }
}

module.exports = { fetchArkcliLimits, parseArkcliPlan, runArkcli, resolveArkcliCommand };
