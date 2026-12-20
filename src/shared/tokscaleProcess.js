// @ts-check
'use strict';

const childProcess = require('node:child_process');
const os = require('node:os');
const { StringDecoder } = require('node:string_decoder');
const { abortReason } = require('./abortSignal');
const { lowerSubprocessPriority } = require('./subprocessPriority');
const { createSubprocessTermination, terminationUnconfirmedError } = require('./subprocessTermination');
const { DEEPTUTOR_CLIENTS } = require('./providers/deeptutor/paths');
const { parseSupportedClients } = require('./tokscaleCapabilities');

const TOKSCALE_CAPABILITY_PROBE_TIMEOUT_MS = 10_000;
const MAX_TOKSCALE_STDERR_LENGTH = 64 * 1024;

// Repeated targeted Today scans use less CPU time with a smaller Rayon pool.
/** @param {NodeJS.ProcessEnv} env */
function liveScanEnvironment(env, platform = process.platform, arch = process.arch, parallelism = os.availableParallelism()) {
  const appleSilicon = platform === 'darwin' && arch === 'arm64';
  const windowsX64 = platform === 'win32' && arch === 'x64';
  if (parallelism <= 4 || (!appleSilicon && !windowsX64)) return env;

  // The collector copies process.env, losing Windows' case-insensitive lookup.
  for (const key of Object.keys(env)) {
    const name = windowsX64 ? key.toUpperCase() : key;
    if ((name === 'RAYON_NUM_THREADS' || name === 'RAYON_RS_NUM_CPUS') && env[key] !== undefined) return env;
  }
  return { ...env, RAYON_NUM_THREADS: '4' };
}

/**
 * @typedef {{ bin: string, prefixArgs: string[], env: NodeJS.ProcessEnv }} Command
 * @typedef {{
 *   terminationOptions?: Parameters<typeof createSubprocessTermination>[1],
 *   onTerminationUnconfirmed?: (error: Error) => void
 * }} TerminationOptions
 * @typedef {{ code: number | null, stdout: string, stderr: string, deepTutorReadStatus?: 'stale' | 'unavailable' }} Output
 */

/**
 * @param {Command} command
 * @param {string[]} args
 * @param {TerminationOptions & {
 *   timeoutMs: number, operation: string, help?: boolean, signal?: AbortSignal, killTree?: boolean
 * }} options
 * @returns {Promise<Output>}
 */
function captureTokscale(command, args, options) {
  const { signal, timeoutMs, killTree = false } = options;
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(command.bin, [...command.prefixArgs, ...args], {
      env: command.env, windowsHide: true, ...(killTree && process.platform !== 'win32' ? { detached: true } : {})
    });
    if (!options.help) lowerSubprocessPriority(child);
    // A pipe chunk can end inside a multibyte workspace key or diagnostic.
    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';
    // A partial ledger read exits successfully. Only accept the fork's exact
    // status line, including across pipe chunks and beyond the stderr log cap.
    const selected = args.includes('--client') ? args[args.indexOf('--client') + 1]?.split(',') : [];
    const watchLedger = !args.includes('--home') && DEEPTUTOR_CLIENTS.some(id => selected?.includes(id));
    /** @type {Output['deepTutorReadStatus']} */
    let deepTutorReadStatus;
    let pendingLine = '';
    /** @param {string} text */
    function drainDiagnostics(text, final = false) {
      stderr += text.slice(0, MAX_TOKSCALE_STDERR_LENGTH - stderr.length);
      if (!watchLedger) return;
      const lines = (pendingLine + text).split('\n');
      if (!final) pendingLine = (lines.pop() || '').slice(0, 64);
      for (const line of lines) {
        const marker = line.replace(/\r$/, '');
        if (marker === 'TOKSCALE_DEEPTUTOR_STATUS=unavailable') deepTutorReadStatus = 'unavailable';
        if (marker === 'TOKSCALE_DEEPTUTOR_STATUS=stale' && !deepTutorReadStatus) deepTutorReadStatus = 'stale';
      }
    }
    let settled = false;
    /** @type {Error | null} */
    let terminalError = null;
    const termination = createSubprocessTermination(child, {
      ...options.terminationOptions,
      killTree,
      onUnconfirmed() {
        const error = terminationUnconfirmedError(terminalError, options.operation);
        try { options.onTerminationUnconfirmed?.(error); } catch (_) {}
        finish(error);
      }
    });

    /** @param {Error | null} error @param {number | null} [code] */
    function finish(error, code = null) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
      drainDiagnostics(errDecoder.end(), true);
      if (error) reject(error);
      else resolve({
        code,
        stdout: stdout + outDecoder.end(),
        stderr,
        ...(deepTutorReadStatus ? { deepTutorReadStatus } : {})
      });
    }

    // An abort or timeout selects the failure. Keep the replacement barrier
    // until close or the termination helper's final grace expires.
    /** @param {Error} error */
    function stop(error) {
      if (terminalError) return;
      terminalError = error;
      clearTimeout(timeout);
      termination.request();
    }

    const onAbort = () => stop(abortReason(signal));
    const label = options.help ? 'tokscale capability probe' : 'tokscale';
    const timeout = setTimeout(() => stop(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    // Continue draining both pipes after cancellation without retaining more data.
    child.stdout.on('data', chunk => { if (!settled && !terminalError) stdout += outDecoder.write(chunk); });
    child.stderr.on('data', chunk => {
      if (settled || terminalError || (!watchLedger && stderr.length >= MAX_TOKSCALE_STDERR_LENGTH)) return;
      drainDiagnostics(errDecoder.write(chunk));
    });
    child.on('error', error => {
      if (!terminalError) finish(error);
    });
    child.on('close', code => {
      termination.confirmClosed();
      finish(terminalError, code);
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

/** @param {string} stdout */
function parseJsonOutput(stdout) {
  const text = String(stdout || '').trim();
  if (!text) throw new Error('tokscale produced empty stdout');
  try { return JSON.parse(text); } catch (_) {
    const starts = [text.indexOf('{'), text.indexOf('[')].filter((value) => value >= 0).sort((a, b) => a - b);
    for (const start of starts) {
      try { return JSON.parse(text.slice(start)); } catch (_inner) {}
    }
  }
  throw new Error(`Could not parse tokscale JSON output: ${text.slice(0, 300)}`);
}

/**
 * @param {string[]} args
 * @param {number} timeoutMs
 * @param {Command} command
 * @param {AbortSignal} [signal]
 * @param {TerminationOptions & { operation?: string, killTree?: boolean, readErrorJson?: boolean }} [options]
 */
async function spawnTokscaleJson(args, timeoutMs, command, signal, options = {}) {
  const { code, stdout, stderr, deepTutorReadStatus } = await captureTokscale(command, args, {
    timeoutMs, signal, operation: options.operation || 'tokscale', killTree: options.killTree,
    terminationOptions: options.terminationOptions, onTerminationUnconfirmed: options.onTerminationUnconfirmed
  });
  if (code === 0) {
    const json = parseJsonOutput(stdout);
    if (deepTutorReadStatus && json && typeof json === 'object') {
      Object.defineProperty(json, 'deepTutorReadStatus', { value: deepTutorReadStatus });
    }
    return json;
  }
  /** @type {Error & { tokscaleExitCode: number | null, tokscaleStderr: string, tokscaleJson?: unknown }} */
  const error = Object.assign(new Error(`tokscale exited with code ${code}: ${stderr.trim() || stdout.trim()}`), {
    tokscaleExitCode: code, tokscaleStderr: stderr
  });
  if (options.readErrorJson) {
    // Amp reports partial exports on stdout even when the command fails.
    try { error.tokscaleJson = parseJsonOutput(stdout); } catch (_) {}
  }
  throw error;
}

// Capability discovery is shared across collectors. Cancelling one scan
// cancels its wait in the collector, never the underlying help command.
/** @param {Command} command @param {TerminationOptions & { timeoutMs?: number }} [options] */
async function spawnTokscaleHelp(command, options = {}) {
  const { code, stdout, stderr } = await captureTokscale(command, ['--help'], {
    help: true, operation: 'tokscale capability probe',
    timeoutMs: options.timeoutMs ?? TOKSCALE_CAPABILITY_PROBE_TIMEOUT_MS,
    terminationOptions: options.terminationOptions, onTerminationUnconfirmed: options.onTerminationUnconfirmed
  });
  if (code !== 0) throw new Error(`--help exited with code ${code}: ${stderr.trim() || stdout.trim()}`);
  return parseSupportedClients(`${stdout}\n${stderr}`);
}

module.exports = { liveScanEnvironment, spawnTokscaleJson, spawnTokscaleHelp, TOKSCALE_CAPABILITY_PROBE_TIMEOUT_MS };
