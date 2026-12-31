// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolvePlatformBinary } = require('./resolver');
const { abortReason, throwIfAborted, waitForSharedOperation } = require('../abortSignal');
const { FORK_ONLY_CLIENT_IDS } = require('../clientCatalog');
const { tokscaleExtraDirsEnv } = require('../customScanPaths');
const { tokscaleScanClientIds } = require('../tokscaleClientMapping');
const { withCursorLifecycle } = require('../providers/cursor/lifecycle');
const { spawnTokscaleJson, spawnTokscaleHelp, TOKSCALE_CAPABILITY_PROBE_TIMEOUT_MS } = require('../tokscaleProcess');
const { createTokscaleCapabilityResolver, filterSupportedClients, parseRejectedClientCapabilities } = require('../tokscaleCapabilities');

/** @typedef {ReturnType<typeof tokscaleCommand>} Command */
/** @typedef {import('../tokscaleProcess').TerminationOptions & {timeoutMs?: number}} ProbeOptions */
/** @typedef {{tokscaleStderr?: string, tokscaleExitCode?: number}} CliError */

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
  const resolved = resolvePlatformBinary();
  const customExtraDirs = tokscaleExtraDirsEnv(
    options.customScanPaths,
    process.env.TOKSCALE_EXTRA_DIRS,
    { platform: options.platform || process.platform, home: options.homeDir, env: options.env, antigravityAcpPaths: options.antigravityAcpPaths }
  );
  const extraDirsEnv = customExtraDirs
    ? { ...process.env, TOKSCALE_EXTRA_DIRS: customExtraDirs }
    : process.env;
  // Even an offline/local report can otherwise trigger CLI desktop discovery.
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...tokscaleEnvWithBlanksDropped(extraDirsEnv, options.platform || process.platform),
    TOKSCALE_CURSOR_SKIP_DESKTOP_IMPORT: '1' };
  return {
    bin: resolved.path, prefixArgs: [], env,
    identity: [resolved.source, resolved.path, resolved.hash].join('|')
  };
}

// tokscale rejects an unknown --client value with this exact exit code (see
// the umbrella-client mapping comment below) — verified on 4.7.0 and 4.8.0.
const TOKSCALE_UNKNOWN_CLIENT_EXIT_CODE = 2;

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

/** @returns {import('./index').CollectionEngine} */
function createCliAdapter() {
  const tokscaleCapabilityResolver = createTokscaleCapabilityResolver({
    warn: console.warn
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
  /** @param {Command} command @param {ProbeOptions} [options] @param {readonly string[]} [clients] */
  async function forkOnlyClientsAccepted(command, options = {}, clients = FORK_ONLY_CLIENT_IDS) {
    if (clients.length === 0) return false;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-tokscale-probe-'));
    try {
      await spawnTokscaleJson(
        ['--json', '--client', clients.join(','), '--today', '--home', home, '--offline', '--no-spinner'],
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
      if (isUnknownTokscaleClientError(/** @type {CliError} */ (error))) return false;
      throw error;
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }

  /** @param {Command} command @param {ProbeOptions} options @param {string} rejectedScanStderr */
  async function probeTokscaleCapabilities(command, options, rejectedScanStderr) {
    let supported;
    try {
      supported = await spawnTokscaleHelp(command, options);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'termination-unconfirmed') throw error;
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
  // The workspace-joined grouping is a downstream addition: the engine
  // returns the session's workspace on the same row, which is what lets one scan
  // answer "which project does this session belong to". An upstream build rejects
  // the value outright, so the fallback grouping is the one it has always known.
  const TOKSCALE_SESSION_GROUP_BY = 'client,session,model';
  const TOKSCALE_WORKSPACE_GROUP_BY = 'client,workspace,session,model';

  // Keyed by binary identity like the client-capability cache: a rejection is a
  // property of the binary, not of the tick, so one scan pays for the discovery
  // and every later scan on the same binary starts with the grouping it accepts.
  const tokscaleWorkspaceGroupBySupport = new Map();

  /** @param {string} identity */
  function workspaceGroupBySupported(identity) {
    return tokscaleWorkspaceGroupBySupport.get(identity) !== false;
  }

  // Clap exits 1 with this message for an unparseable --group-by value. Matching
  // the message rather than the exit code alone keeps the retry reserved for the
  // one flag that varies by binary; anything else still surfaces as-is.
  /** @param {CliError} error */
  function isUnknownTokscaleGroupByError(error) {
    return Boolean(error) && /invalid group-by value/i.test(error?.tokscaleStderr || '');
  }

  // clap's usage line repeats the scan's `--client` argument, so a binary that
  // rejects `--window` would otherwise read as one rejecting a client.
  /** @param {CliError} error */
  function isUnknownTokscaleClientError(error) {
    return Boolean(error)
      && error.tokscaleExitCode === TOKSCALE_UNKNOWN_CLIENT_EXIT_CODE
      && /--client/i.test(error.tokscaleStderr || '')
      && !isUnknownTokscaleWindowError(error);
  }

  // Discover capabilities only after a client rejection. The client's enum
  // values can come from help or the rejection itself. Both sources need the
  // same empty-home checks for fork-only ids before filtering the scan.
  /** @param {CliError} error @param {string} requested @param {Command} command
   * @param {unknown} emptyResult @param {(filtered: string) => Promise<unknown>} retry
   * @param {AbortSignal | undefined} signal @param {ProbeOptions} [options] */
  function retryWithKnownCapabilities(error, requested, command, emptyResult, retry, signal, options = {}) {
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    if (!isUnknownTokscaleClientError(error)) return Promise.reject(error);
    // Do not bind this process-wide lookup to one collector's lifetime. A
    // superseded collector can give up its wait without aborting the probe.
    const sharedProbe = capabilities(command, options, error.tokscaleStderr);
    return waitForSharedOperation(sharedProbe, signal).then((supported) => {
      throwIfAborted(signal);
      if (!supported) return Promise.reject(error);
      const filtered = filterSupportedClients(requested, supported);
      if (filtered === requested) return Promise.reject(error);
      if (!filtered) return emptyResult;
      return retry(filtered);
    });
  }

  /** @param {string} clientFilter @param {string} identity */
  function applyKnownCapabilityFilter(clientFilter, identity) {
    const supported = tokscaleCapabilityResolver.known(identity);
    return supported ? filterSupportedClients(clientFilter, supported) : clientFilter;
  }

  /** @param {string} clientFilter @param {() => Promise<unknown>} operation @param {AbortSignal | undefined} signal */
  function runCursorAwareTokscale(clientFilter, operation, signal, lifecycleHeld = false) {
    const includesCursor = String(clientFilter || '').split(',').includes('cursor');
    return includesCursor && !lifecycleHeld ? withCursorLifecycle(operation, { signal }) : operation();
  }

  /** @param {import('./index').Scan & {leadingFlags?: string[], emptyResult?: unknown}} input */
  function runTokscale({
    clients,
    flags = [],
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
    if (liveScan) command.env = require('../tokscaleProcess').liveScanEnvironment(command.env);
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
    /** @param {string} filter @param {string} grouping */
    const runArgs = (filter, grouping) => [...(offline || offlinePricing ? ['--offline'] : []), '--bucket-timezone', timeZone, '--json', ...leadingFlags, '--client', filter, '--group-by', grouping, ...flags];
    const subprocessOptions = {
      operation: 'tokscale scan',
      terminationOptions,
      onTerminationUnconfirmed
    };
    /** @param {string} filter */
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

  // The engine reports several date windows from one parse
  // (`--window NAME:SINCE:UNTIL`); every scan otherwise pays the same full load
  // whatever its range. Like the workspace grouping, support is a property of the
  // binary: an older build rejects the flag, and that answer is cached per binary
  // identity so later ticks go straight to the serial scans.
  const tokscaleWindowSupport = new Map();
  const TOKSCALE_WINDOW_SCHEMA_VERSION = 1;

  /** @param {CliError} error */
  function isUnknownTokscaleWindowError(error) {
    return Boolean(error) && /unexpected argument '--window'/i.test(error?.tokscaleStderr || '');
  }

  // Resolves to the reports keyed by window name, or null when this binary has no
  // windowed mode. Malformed output is an error, not a silent fallback.
  /** @param {import('./index').Scan & {windows: import('./index').Window[]}} input */
  async function runTokscaleWindows({ windows, flags = [], ...input }) {
    const { identity } = tokscaleCommand();
    if (tokscaleWindowSupport.get(identity) === false) return null;
    const leadingFlags = windows.flatMap(({ name, since = '', until = '' }) => ['--window', `${name}:${since}:${until}`]);
    const emptyResult = {
      schemaVersion: TOKSCALE_WINDOW_SCHEMA_VERSION,
      windows: Object.fromEntries(windows.map(({ name }) => [name, { entries: [] }]))
    };
    /** @type {{schemaVersion?: number, windows?: object} | null} */
    let json;
    try {
      json = /** @type {typeof json} */ (await runTokscale({ ...input, flags, leadingFlags, emptyResult }));
    } catch (error) {
      if (!isUnknownTokscaleWindowError(/** @type {CliError} */ (error))) throw error;
      tokscaleWindowSupport.set(identity, false);
      return null;
    }
    if (json?.schemaVersion !== TOKSCALE_WINDOW_SCHEMA_VERSION || !json.windows) {
      throw new Error('tokscale --window output has an unsupported shape');
    }
    return json.windows;
  }

  /** @param {import('./index').Graph} input */
  function runTokscaleGraph({ clients, day, commandTimeoutMs, signal, terminationOptions, onTerminationUnconfirmed, customScanPaths, antigravityAcpPaths, homeDir, offline = false, cursorLifecycleHeld = false, offlinePricing = false, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone }) {
    throwIfAborted(signal);
    const command = tokscaleCommand({ customScanPaths, antigravityAcpPaths, homeDir });
    const requested = tokscaleClientFilter(clients);
    if (!requested) return Promise.resolve({ contributions: [] });
    const clientFilter = applyKnownCapabilityFilter(requested, command.identity);
    if (!clientFilter) return Promise.resolve({ contributions: [] });
    /** @param {string} filter */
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

  /** @param {string} modelId */
  function lookupModelPricing(modelId, commandTimeoutMs = 15000) {
    const id = String(modelId || '').trim();
    if (!id) return Promise.reject(new Error('lookupModelPricing: modelId is required'));
    return spawnTokscaleJson(['--offline', 'pricing', id, '--json', '--no-spinner'], commandTimeoutMs, tokscaleCommand());
  }


  /** @param {Command} [command] @param {ProbeOptions} [options] @param {string} [stderr] */
  function capabilities(command = tokscaleCommand(), options = {}, stderr = '') {
    return tokscaleCapabilityResolver.probe(command.identity, () => probeTokscaleCapabilities(command, options, stderr));
  }

  return {
    capabilities,
    scan: input => input.windows ? runTokscaleWindows({ ...input, windows: input.windows }) : runTokscale(input),
    graph: runTokscaleGraph,
    pricing: lookupModelPricing,
    invalidate: resetTokscaleCapabilityCache,
    // Each request owns its subprocess and abort signal. No resident child.
    close() {}
  };
}

// Source imports and catalog refresh have their own schedules and lifetimes.
/** @param {Command} command @param {AbortSignal} signal
 * @param {ProbeOptions['terminationOptions']} terminationOptions
 * @param {ProbeOptions['onTerminationUnconfirmed']} onTerminationUnconfirmed */
function exportAmp(command, signal, terminationOptions, onTerminationUnconfirmed) {
  return spawnTokscaleJson(['amp', 'sync', '--json', '--timeout', '60'], 70_000, command, signal, {
    operation: 'tokscale amp sync', terminationOptions, onTerminationUnconfirmed,
    readErrorJson: true, killTree: true
  });
}

/** @param {AbortSignal} signal @param {ProbeOptions['terminationOptions']} terminationOptions */
function refreshPricing(signal, terminationOptions) {
  return spawnTokscaleJson(['pricing', 'refresh', '--json', '--no-spinner'], 120_000, tokscaleCommand(), signal, {
    operation: 'tokscale pricing refresh', terminationOptions
  });
}

module.exports = { createCliAdapter, exportAmp, refreshPricing, tokscaleCommand, tokscaleClientFilter, tokscaleEnvWithBlanksDropped };
