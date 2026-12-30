// @ts-check
'use strict';

const { spawn } = require('node:child_process');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { hashKey } = require('../../../shared/hashKey');
const { findAgy } = require('../../../shared/providers/antigravity/cliQuota');
const { createCliCredentialStore, credentialError, parseCliCredential } = require('./cliCredentials');

/** Called after acquiring Electron's single-instance lock for this user data directory.
 * @param {string} userData @param {string} [tmp]
 */
function prepareCliHomes(userData, tmp = os.tmpdir()) {
  const prefix = 'tm-agy-quota-' + hashKey(userData).slice(7, 31) + '-';
  // An abrupt exit skips the normal cleanup. Never follow links or touch
  // another app profile's homes. Normal operation uses a fresh random home.
  try {
    for (const entry of fsSync.readdirSync(tmp, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(prefix) || !/^[a-zA-Z0-9]{6}$/.test(entry.name.slice(prefix.length))) continue;
      try { fsSync.rmSync(path.join(tmp, entry.name), { recursive: true, force: true }); } catch { /* retry next launch */ }
    }
  } catch { /* a missing or unreadable temp directory must not prevent startup */ }
  return path.join(tmp, prefix);
}

// Keep the original quota prefix so upgrades also reclaim older probe homes.
async function createCliHome(prefix = path.join(os.tmpdir(), 'tm-agy-quota-')) {
  const home = await fs.mkdtemp(prefix);
  return {
    home,
    cleanup: () => fs.rm(home, { recursive: true, force: true, maxRetries: 3 }),
    cleanupSync() {
      try { fsSync.rmSync(home, { recursive: true, force: true }); } catch { /* retry in finally */ }
    }
  };
}

/** @param {NodeJS.ProcessEnv} env @param {string} home */
function isolatedEnvironment(env, home) {
  /** @type {NodeJS.ProcessEnv} */
  const isolated = { ...env, HOME: home, USERPROFILE: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true',
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
  delete isolated.GEMINI_HOME;
  return isolated;
}

/**
 * agy opens the browser and owns the loopback callback. Keep both its login
 * file and working directory separate from the running CLI and user projects.
 * @param {AbortSignal} signal
 * @param {{env?: NodeJS.ProcessEnv, cliHomePrefix?: string, spawnCli?: typeof spawn, timeoutMs?: number}} [options]
 */
async function loginWithAgy(signal, { env = process.env, cliHomePrefix, spawnCli = spawn, timeoutMs = 300000 } = {}) {
  const command = findAgy(env);
  if (!command) throw credentialError('cliMissing');
  const { home, cleanup, cleanupSync } = await createCliHome(cliHomePrefix);
  try {
    const isolated = isolatedEnvironment(env, home);
    signal.throwIfAborted();
    await new Promise((resolve, reject) => {
      const child = spawnCli(command, ['login'], { cwd: home, env: isolated, stdio: 'ignore', windowsHide: true });
      const stop = () => {
        child.kill('SIGKILL');
        // app.exit() does not wait for the promise finally block. Remove the
        // isolated home synchronously so an immediate quit cannot leave a
        // credential file behind. The async finally below remains for normal
        // completion and retries any platform-specific cleanup.
        cleanupSync();
      };
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
      signal.addEventListener('abort', stop, { once: true });
      // Wait for close before removing the home, including on cancellation.
      let failed = false;
      child.once('error', () => { failed = true; });
      child.once('close', code => {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
        if (signal.aborted) reject(credentialError('cancelled'));
        else if (timedOut) reject(credentialError('TIMEOUT'));
        else if (failed || code !== 0) reject(credentialError('loginFailed'));
        else resolve(undefined);
      });
    });
    const login = await createCliCredentialStore({ home, env: isolated }).read();
    const credential = parseCliCredential(login.contents);
    if (!credential) throw credentialError('loginFailed');
    return credential;
  } finally {
    await cleanup();
  }
}

module.exports = { loginWithAgy, isolatedEnvironment, prepareCliHomes, createCliHome };
