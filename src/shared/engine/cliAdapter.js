// @ts-check
'use strict';

const resolver = require('./resolver');
const { throwIfAborted } = require('../abortSignal');
const { tokscaleExtraDirsEnv } = require('../customScanPaths');
const { tokscaleScanClientIds } = require('../tokscaleClientMapping');
const { withCursorLifecycle } = require('../providers/cursor/lifecycle');
const { discoverOrcaCodexHomes } = require('../providers/antigravity/acpPaths');
const { spawnTokscaleJson } = require('../tokscaleProcess');

/** @typedef {ReturnType<typeof tokscaleCommand>} Command */
/** @typedef {import('../tokscaleProcess').TerminationOptions} TerminationOptions */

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
/** @param {NodeJS.ProcessEnv} env */
function tokscaleEnvWithBlanksDropped(env, platform = process.platform) {
  const caseInsensitive = platform === 'win32';
  /** @param {string} key */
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

/** @param {import('./index').Paths} [options] */
function tokscaleCommand(options = {}) {
  const resolved = resolver.resolvePlatformBinary();
  const platform = options.platform || process.platform;
  const orcaCodexHomes = options.orcaCodexHomes ?? discoverOrcaCodexHomes({
    homeDir: options.homeDir,
    env: options.env,
    platform,
    useEnvRoot: options.useEnvRoot
  });
  const customExtraDirs = tokscaleExtraDirsEnv(
    options.customScanPaths,
    process.env.TOKSCALE_EXTRA_DIRS,
    { platform, home: options.homeDir, env: options.env, antigravityAcpPaths: options.antigravityAcpPaths, orcaCodexHomes }
  );
  const extraDirsEnv = customExtraDirs
    ? { ...process.env, TOKSCALE_EXTRA_DIRS: customExtraDirs }
    : process.env;
  // Even an offline/local report can otherwise trigger CLI desktop discovery.
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...tokscaleEnvWithBlanksDropped(extraDirsEnv, options.platform || process.platform),
    TOKSCALE_CURSOR_SKIP_DESKTOP_IMPORT: '1' };
  return { bin: resolved.path, prefixArgs: [], env };
}

// Expand umbrella clients once for both usage and History. Each scan id must
// map back to the same tracked client when the collector partitions the rows.
/** @param {string} clients */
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

/**
 * @param {import('./index').Scan} input
 * @param {string} clients
 * @param {string} operation
 * @param {string[]} args
 */
function runReport(input, clients, operation, args) {
  const { signal, commandTimeoutMs, terminationOptions, onTerminationUnconfirmed } = input;
  const command = tokscaleCommand(input);
  if (input.liveScan) command.env = require('../tokscaleProcess').liveScanEnvironment(command.env);
  const run = () => spawnTokscaleJson(args, commandTimeoutMs, command, signal, {
    operation, terminationOptions, onTerminationUnconfirmed
  });
  const isolatedHome = input.offline && input.flags?.includes('--home');
  return !input.cursorLifecycleHeld && !isolatedHome && clients.split(',').includes('cursor')
    ? withCursorLifecycle(run, { signal })
    : run();
}

/** @returns {import('./index').CollectionEngine} */
function createCliAdapter() {
  // The resolver pins one executable for the process. Only a developer
  // override can lack --window. Remember its rejection across full ticks.
  let serialOnly = false;

  /** @param {import('./index').Scan} input */
  async function scan(input) {
    throwIfAborted(input.signal);
    const { windows, flags = [], timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone } = input;
    const clients = tokscaleClientFilter(input.clients);
    if (!clients) {
      return windows ? Object.fromEntries(windows.map(({ name }) => [name, { entries: [] }])) : { entries: [] };
    }
    if (windows && serialOnly) return null;
    const windowFlags = windows?.flatMap(({ name, since = '', until = '' }) => ['--window', `${name}:${since}:${until}`]) ?? [];
    // The Projects opt-out skips workspace resolution in the engine. Session
    // titles and activity bounds are available with either grouping.
    const grouping = input.workspaces === false ? 'client,session,model' : 'client,workspace,session,model';
    const args = [
      ...(input.offline || input.offlinePricing ? ['--offline'] : []),
      '--bucket-timezone', timeZone, '--json', ...windowFlags, '--client', clients, '--group-by', grouping, ...flags
    ];
    /** @type {{schemaVersion?: number, windows?: object} | null} */
    let json;
    try {
      json = await runReport(input, clients, 'tokscale scan', args);
    } catch (error) {
      const cli = /** @type {{tokscaleStderr?: string, tokscaleExitCode?: number}} */ (error);
      if (!windows || cli?.tokscaleExitCode !== 2 || !cli.tokscaleStderr?.includes("unexpected argument '--window'")
        || resolver.resolvePlatformBinary().source !== 'override') throw error;
      serialOnly = true;
      return null;
    }
    if (!windows) return json;
    if (json?.schemaVersion !== 1 || !json.windows) {
      throw new Error('tokscale --window output has an unsupported shape');
    }
    return json.windows;
  }

  /** @param {import('./index').Graph} input */
  async function graph(input) {
    throwIfAborted(input.signal);
    const { day, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone } = input;
    const clients = tokscaleClientFilter(input.clients);
    if (!clients) return { contributions: [] };
    return runReport(input, clients, 'tokscale graph', [
      ...(input.offline || input.offlinePricing ? ['--offline'] : []),
      'graph', ...(day ? ['--since', day, '--until', day] : []),
      '--bucket-timezone', timeZone, '--client', clients, '--no-spinner'
    ]);
  }

  /** @param {string} modelId */
  function lookupModelPricing(modelId, commandTimeoutMs = 15000) {
    const id = String(modelId || '').trim();
    if (!id) return Promise.reject(new Error('lookupModelPricing: modelId is required'));
    return spawnTokscaleJson(['--offline', 'pricing', id, '--json', '--no-spinner'], commandTimeoutMs, tokscaleCommand());
  }

  return {
    scan,
    graph,
    pricing: lookupModelPricing,
    // Each request owns its subprocess and abort signal. No resident child.
    close() {}
  };
}

// Source imports and catalog refresh have their own schedules and lifetimes.
/** @param {Command} command @param {AbortSignal} signal
 * @param {TerminationOptions['terminationOptions']} terminationOptions
 * @param {TerminationOptions['onTerminationUnconfirmed']} onTerminationUnconfirmed */
function exportAmp(command, signal, terminationOptions, onTerminationUnconfirmed) {
  return spawnTokscaleJson(['amp', 'sync', '--json', '--timeout', '60'], 70_000, command, signal, {
    operation: 'tokscale amp sync', terminationOptions, onTerminationUnconfirmed,
    readErrorJson: true, killTree: true
  });
}

/** @param {AbortSignal} signal @param {TerminationOptions['terminationOptions']} terminationOptions */
function refreshPricing(signal, terminationOptions) {
  return spawnTokscaleJson(['pricing', 'refresh', '--json', '--no-spinner'], 120_000, tokscaleCommand(), signal, {
    operation: 'tokscale pricing refresh', terminationOptions
  });
}

module.exports = { createCliAdapter, exportAmp, refreshPricing, tokscaleCommand, tokscaleClientFilter, tokscaleEnvWithBlanksDropped };
