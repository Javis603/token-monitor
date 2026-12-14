'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const semver = require('semver');
const {
  APP_UPDATE_STARTUP_DELAY_MS, APP_UPDATE_POLL_INTERVAL_MS, shouldSkipAppUpdateCheck
} = require('../shared/appUpdater');
const { version, repository } = require('../../package.json');

const name = 'token-monitor-cli';

// Use npm's configured registry, proxy and global prefix. Never evaluate a
// shell command or use the project .npmrc in the directory where tm was run.
async function npm(args, timeout = 10000) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^TOKEN_MONITOR_/i.test(key)) delete env[key];
  }
  let bin = 'npm';
  if (process.platform === 'win32') {
    // npm.cmd needs a shell. Invoke the underlying JS with this Node instead.
    const cli = [path.dirname(process.execPath), ...(process.env.PATH || '').split(path.delimiter)]
      .filter(dir => path.isAbsolute(dir))
      .map(dir => path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'))
      .find(file => fs.existsSync(file));
    if (!cli) throw new Error('Cannot find npm. Install npm alongside Node.js.');
    bin = process.execPath;
    args = [cli, ...args];
  }
  const { stdout } = await promisify(execFile)(bin, args, { cwd: os.homedir(), env, timeout, windowsHide: true });
  return stdout.trim();
}

async function latestRelease(run = npm) {
  let output;
  try {
    output = await run(['view', name + '@latest', 'version', 'repository.url', 'engines.node',
      '--json', '--prefer-online', '--fetch-retries=0', '--fetch-timeout=6000']);
  } catch (error) {
    if (/\bE404\b/.test(error.stdout || error.stderr)) {
      throw new Error('No public release found for token-monitor-cli on this npm registry. For local builds, install a newer .tgz file.', { cause: error });
    }
    throw new Error('Cannot check for updates. Check npm, your registry and network connection.', { cause: error });
  }
  let info;
  try { info = JSON.parse(output); } catch { /* validated below */ }
  // npm 12 wraps even a single matching version in an array.
  if (Array.isArray(info) && info.length === 1) info = info[0];
  if (info === '0.0.0-stage' || info?.version === '0.0.0-stage') {
    throw new Error('No public release found for token-monitor-cli yet. The npm package is staged.');
  }
  // Catch a registry pointing at an unrelated package with the same name.
  if (typeof info?.version !== 'string' || semver.valid(info.version) !== info.version || info['repository.url'] !== repository.url) {
    throw new Error('Unexpected npm package metadata. Check your registry before updating.');
  }
  return { latest: info.version, engines: info['engines.node'] };
}

async function updateCli(args, { run = npm, root = path.resolve(__dirname, '../..'), log = console.log } = {}) {
  const usage = 'Usage: tm update [--check]';
  if (args.includes('--help') || args.includes('-h')) return log(usage + '\nCheck npm for a newer CLI. Use --check to skip installation.');
  if (args.length && (args.length !== 1 || args[0] !== '--check')) throw new Error(usage);
  const { latest, engines } = await latestRelease(run);
  if (!semver.gt(latest, version)) return log('Token Monitor CLI ' + version + ' is up to date.');
  log('Token Monitor CLI ' + version + ' → ' + latest);
  if (args[0] === '--check') return;
  if (engines && !semver.satisfies(process.versions.node, engines)) {
    throw new Error('Upgrade Node.js before updating Token Monitor CLI.');
  }
  let globalRoot;
  try { globalRoot = await run(['root', '-g']); } catch (error) {
    throw new Error('Cannot locate the global npm installation.', { cause: error });
  }
  const target = path.join(globalRoot, name);
  if (!fs.existsSync(target) || fs.realpathSync(target) !== fs.realpathSync(root) || fs.lstatSync(target).isSymbolicLink()) {
    throw new Error('This CLI is not installed globally by the current npm. Update it with the original package manager.');
  }
  log('Installing ' + name + '@' + latest + ' with npm…');
  try {
    await run(['install', '-g', name + '@' + latest, '--ignore-scripts', '--no-audit', '--no-fund'], 120000);
    if (JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8')).version !== latest) throw new Error();
  } catch {
    throw new Error('Update failed. Check npm permissions and network access, then retry tm update.');
  }
  log('Updated to ' + latest + '. Restart any running Agent and Hub processes.');
}

// Like the desktop app, each launch checks once regardless of the last
// session. Only successful checks advance the background cooldown.
function watchUpdates(notify, { run = npm, env = process.env } = {}) {
  if (env.TOKEN_MONITOR_UPDATE_CHECK === '0' || env.NO_UPDATE_NOTIFIER) return;
  let lastCheckedAt;
  let latest;
  let pending = false;
  async function check() {
    if (pending || shouldSkipAppUpdateCheck({ lastCheckedAt, latest, currentVersion: version })) return;
    pending = true;
    try {
      const release = await latestRelease(run);
      latest = { version: release.latest };
      lastCheckedAt = new Date().toISOString();
      notify(semver.gt(latest.version, version) ? latest.version : null);
    } catch {
      // Remain quiet offline and keep any existing update hint.
    } finally {
      pending = false;
    }
  }
  setTimeout(check, APP_UPDATE_STARTUP_DELAY_MS).unref();
  setInterval(check, APP_UPDATE_POLL_INTERVAL_MS).unref();
}

module.exports = { updateCli, watchUpdates };
