// @ts-check
'use strict';

const { spawn } = require('node:child_process');
const { findAgy } = require('../../../shared/providers/antigravity/cliQuota');
const { credentialError, parseCliCredential } = require('./cliCredentials');
const { isolatedEnvironment } = require('./cliHomes');

/** @param {unknown} value */
function isAllowedAntigravityLoginUrl(value) {
  const url = URL.parse(String(value || ''));
  return url?.protocol === 'https:' && url.host === 'accounts.google.com' && !url.username && !url.password
    && /^\/o\/oauth2\/(v2\/)?auth$/.test(url.pathname);
}

/**
 * agy opens the browser and owns the loopback callback. Keep both its login
 * file and working directory separate from the running CLI and user projects.
 * @param {AbortSignal} signal
 * @param {{homes: ReturnType<typeof import('./cliHomes').createCliHomes>, env?: NodeJS.ProcessEnv, onUrl?: (url: string) => void, spawnCli?: typeof spawn, timeoutMs?: number}} options
 */
async function loginWithAgy(signal, { homes, env = process.env, onUrl, spawnCli = spawn, timeoutMs = 300000 }) {
  const command = findAgy(env);
  if (!command) throw credentialError('cliMissing');
  signal.throwIfAborted();
  const { home, store, cleanup } = homes.createPending();
  try {
    await new Promise((resolve, reject) => {
      const child = spawnCli(command, ['login'], { cwd: home, env: isolatedEnvironment(env, home), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      const stop = () => {
        child.kill('SIGKILL');
        // app.exit() does not wait for the promise finally block. Remove the
        // pending home now so an immediate quit cannot leave a login behind.
        cleanup();
      };
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
      signal.addEventListener('abort', stop, { once: true });
      // agy prints the address in case it cannot open a browser. Nothing else
      // it writes leaves this function.
      let output = '';
      let found = false;
      child.stdout?.setEncoding('utf8').on('data', text => {
        if (found) return;
        output = (output + text).slice(-8000);
        const url = output.match(/https:\/\/\S+(?=\s)/g)?.find(isAllowedAntigravityLoginUrl);
        found = Boolean(url);
        if (url) onUrl?.(url);
      });
      // Not 'close': a browser started by agy can keep the output pipe open.
      const finish = (/** @type {number | null} */ code) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
        child.stdout?.destroy();
        if (signal.aborted) reject(credentialError('cancelled'));
        else if (timedOut) reject(credentialError('TIMEOUT'));
        else if (code !== 0) reject(credentialError('loginFailed'));
        else resolve(undefined);
      };
      child.once('error', () => finish(null));
      child.once('exit', finish);
    });
    const credential = parseCliCredential((await store.read()).contents);
    if (!credential) throw credentialError('loginFailed');
    return credential;
  } finally {
    cleanup(3);
  }
}

module.exports = { loginWithAgy, isAllowedAntigravityLoginUrl };
