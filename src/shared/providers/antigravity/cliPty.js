// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ReadStream } = require('node:tty');

const SANDBOX_PROFILE = `(version 1)
(allow default)
(deny file-write*
  (literal (param "CLI_PATH")) (literal (param "CLI_TARGET"))
  (literal (param "SHARED_PATH")) (literal (param "SHARED_TARGET")))`;

/** @param {string} file @returns {string} */
function resolveSettingsPath(file) {
  try {
    return fs.realpathSync(file);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
    const directory = path.dirname(file);
    return directory === file ? file : path.join(resolveSettingsPath(directory), path.basename(file));
  }
}

/** @param {string} home @param {string} directory @param {string} file */
function settingsPaths(home, directory, file) {
  const location = path.join(resolveSettingsPath(path.join(home, '.gemini', directory)), file);
  return [location, resolveSettingsPath(location)];
}

/** @param {string} command @param {string[]} args @param {{ cwd: string, env: NodeJS.ProcessEnv }} options */
function startUnixPty(command, args, options) {
  const openPty = require('koffi').load(process.platform === 'linux' ? 'libutil.so.1' : null).func(
    'int openpty(_Out_ int *master, _Out_ int *slave, void *name, void *term, void *winsize)');
  const master = [0];
  const slave = [0];
  const size = new Uint16Array([24, 100, 0, 0]);
  if (openPty(master, slave, null, null, size) !== 0) return null;

  /** @type {ReadStream | undefined} */
  let terminal;
  try {
    const stream = terminal = new ReadStream(master[0]);
    stream.on('error', () => {});
    stream.resume();
    // Drain terminal output without sending keystrokes or saving it. The
    // separate process group contains the CLI and its status line helper.
    const child = spawn(command, args, { ...options, detached: true, stdio: [slave[0], slave[0], slave[0]] });
    let stopped = false;
    const stop = () => {
      if (!child.pid || stopped) return;
      stopped = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch (_) { /* Already exited. */ }
    };
    child.once('exit', stop);
    child.once('close', () => stream.destroy());
    return { child, stop };
  } catch (error) {
    if (terminal) terminal.destroy();
    else fs.closeSync(master[0]);
    throw error;
  } finally {
    fs.closeSync(slave[0]);
  }
}

/** @type {typeof startUnixPty} */
function startMacStatusLine(command, args, options) {
  const home = options.env.HOME || os.homedir();
  const [cliPath, cliTarget] = settingsPaths(home, 'antigravity-cli', 'settings.json');
  const [sharedPath, sharedTarget] = settingsPaths(home, 'config', 'config.json');
  return startUnixPty('/usr/bin/sandbox-exec', [
    '-D', `CLI_PATH=${cliPath}`, '-D', `CLI_TARGET=${cliTarget}`,
    '-D', `SHARED_PATH=${sharedPath}`, '-D', `SHARED_TARGET=${sharedTarget}`,
    '-p', SANDBOX_PROFILE, command, ...args
  ], options);
}

/** @type {typeof startUnixPty} */
function startLinuxStatusLine(command, args, options) {
  return startUnixPty(process.execPath, [require.resolve('./cliLandlock'), command, ...args], {
    ...options, env: { ...options.env, TMPDIR: options.cwd }
  });
}

module.exports = { startLinuxStatusLine, startMacStatusLine };
