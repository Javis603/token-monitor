// @ts-check
'use strict';

const { spawn } = require('node:child_process');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { findAgy } = require('../../../shared/providers/antigravity/cliQuota');
const { createCliCredentialStore, credentialError, parseCliCredential } = require('./cliCredentials');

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
 * @param {{env?: NodeJS.ProcessEnv, spawnCli?: typeof spawn, timeoutMs?: number}} [options]
 */
async function loginWithAgy(signal, { env = process.env, spawnCli = spawn, timeoutMs = 300000 } = {}) {
  const command = findAgy(env);
  if (!command) throw credentialError('cliMissing');
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-agy-login-'));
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
        try { fsSync.rmSync(home, { recursive: true, force: true }); } catch (_) {}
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
    await fs.rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
}

module.exports = { loginWithAgy, isolatedEnvironment };
