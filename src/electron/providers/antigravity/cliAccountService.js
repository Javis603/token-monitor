// @ts-check
'use strict';

const path = require('node:path');
const { hashKey } = require('../../../shared/hashKey');
const { accountId, isolatedEnvironment } = require('./cliHomes');
const { endLiveCliBackoff, findAgy, inheritedCliEnv, readAntigravityCliQuota, readLiveCliQuota } = require('../../../shared/providers/antigravity/cliQuota');
const { accountKey } = require('../../../shared/providers/antigravity/oauth');
const { credentialError, createCliCredentialStore, parseCliCredential } = require('./cliCredentials');

/** @typedef {NonNullable<Parameters<typeof readAntigravityCliQuota>[0]>} QuotaDeps */
/** @typedef {import('./cliHomes').CliCredential} CliCredential */
/** @typedef {ReturnType<typeof createCliCredentialStore>} CliCredentialStore */

const CLI_BATCH_SIZE = 3;
const ERROR_CODES = ['cliNoLogin', 'cliSignedOut', 'cliStoreUnavailable', 'cliLoginChanged', 'cliAccountMissing', 'cliMissing',
  'credentialStorageUnavailable', 'loginFailed', 'TIMEOUT'];

/** @param {unknown} error @param {string} fallback */
function failure(error, fallback) {
  const code = /** @type {NodeJS.ErrnoException} */ (error)?.code;
  return { ok: false, errorCode: code && ERROR_CODES.includes(code) ? code : fallback };
}

/** @param {string} email */
const unavailable = email => ({ accountEmail: email, windows: [] });

/** @param {Awaited<ReturnType<CliCredentialStore['read']>> | null} live @param {CliCredential | null} credential */
function liveBackoffKey(live, credential) {
  if (credential) return hashKey('antigravity', 'cli-live', credential.email, credential.refreshToken);
  if (live && typeof live.contents === 'string') return hashKey('antigravity', 'cli-live-raw', live.contents);
  return undefined;
}

/** @param {{homes: ReturnType<typeof import('./cliHomes').createCliHomes>, loginStore?: CliCredentialStore, login: (signal: AbortSignal, onUrl?: (url: string) => void) => Promise<CliCredential>, readEmail?: (signal: AbortSignal) => Promise<string | null>}} options */
function createAntigravityCliAccountService({ homes, loginStore = createCliCredentialStore({ env: inheritedCliEnv(process.env) }), login, readEmail }) {
  /** @type {Promise<unknown>} */
  let lane = Promise.resolve();
  /** @type {Map<AbortController, Promise<unknown>>} */
  const probes = new Map();
  /** @type {AbortController | undefined} */
  let signingIn;

  // Account changes run one at a time.
  /** @template T @param {() => Promise<T>} operation */
  function enqueue(operation) {
    const result = lane.then(operation);
    lane = result.catch(() => {});
    return result;
  }

  async function idle() {
    let seen;
    do { seen = lane; await seen; } while (seen !== lane);
  }

  // agy renews the login it reads, so commands never overlap an account
  // change: they wait for the queue and a change stops the running ones.
  /** @template T @param {AbortSignal | undefined} signal @param {(signal: AbortSignal) => Promise<T>} read */
  async function probe(signal, read) {
    await idle();
    const controller = new AbortController();
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    combined.throwIfAborted();
    const pending = read(combined);
    probes.set(controller, pending);
    try { return await pending; }
    finally { probes.delete(controller); }
  }

  async function stopProbes() {
    const pending = [...probes.values()];
    for (const controller of probes.keys()) controller.abort();
    await Promise.allSettled(pending);
  }

  async function liveEmail() {
    const live = await loginStore.read().catch(() => null);
    return parseCliCredential(live?.contents)?.email ?? null;
  }

  /** @param {string | null} email */
  function stateFor(email) {
    return {
      ok: true,
      accounts: homes.list().map(saved => ({
        id: accountId(saved.email), accountKey: accountKey(saved.email), accountEmail: saved.email,
        source: 'saved-cli', enabled: saved.enabled
      })),
      activeId: email ? accountId(email) : null,
      activeEmail: email,
      activeAccountKey: email ? accountKey(email) : null
    };
  }

  /** @param {Awaited<ReturnType<CliCredentialStore['read']>>} live @param {CliCredential} credential */
  async function replaceLive(live, credential) {
    // Files are indented. Keychain and Credential Manager writes have size limits.
    await loginStore.replace(live, JSON.stringify(JSON.parse(credential.contents)));
    // The CLI may have moved to another slot. Confirm what it reads next.
    const stored = parseCliCredential((await loginStore.read()).contents);
    if (stored?.email !== credential.email || stored.refreshToken !== credential.refreshToken) {
      throw credentialError('cliLoginChanged');
    }
  }

  /** @param {string} id */
  function savedAccount(id) {
    const account = homes.list().find(({ email }) => accountId(email) === id);
    if (!account) throw credentialError('cliAccountMissing');
    return account;
  }

  /** Accounts whose quota is read. */
  const enabledEmails = () => homes.list().filter(account => account.enabled).map(account => account.email);

  /** @param {string} id */
  async function switchLogin(id) {
    await stopProbes();
    const { email: target, enabled } = savedAccount(id);
    if (!enabled) throw credentialError('cliAccountMissing');
    const credential = await homes.read(target);
    if (!credential) throw credentialError('cliSignedOut');
    const live = await loginStore.read();
    const current = parseCliCredential(live.contents);
    if (live.contents !== null && !current) throw credentialError('cliNoLogin');
    if (current?.email !== target) {
      // Never replace the live login without a saved copy to return to.
      if (current) await homes.save(current);
      await replaceLive(live, credential);
    }
    return stateFor(target);
  }

  /** @param {CliCredential} credential @param {AbortSignal} signal */
  async function saveLogin(credential, signal) {
    signal.throwIfAborted();
    await stopProbes();
    const live = await loginStore.read();
    signal.throwIfAborted();
    await homes.save(credential, true);
    const current = parseCliCredential(live.contents);
    // Signing in to the active account again renews the live login too.
    // Otherwise the next switch would save the old login over the new one.
    if (current?.email === credential.email && live.contents !== credential.contents) await replaceLive(live, credential);
    return stateFor(current?.email ?? null);
  }

  /** @param {string} email @param {QuotaDeps} deps @param {AbortSignal} signal */
  async function readSaved(email, deps, signal) {
    const baseEnv = deps.env || inheritedCliEnv(process.env);
    const command = findAgy(baseEnv);
    if (!command) return null;
    const env = isolatedEnvironment(baseEnv, homes.homeFor(email));
    env.PATH = [path.dirname(command), env.PATH].filter(Boolean).join(path.delimiter);
    const reading = await readAntigravityCliQuota({ ...deps, env, signal }, email);
    // Trust the reading only if the login agy used still belongs to this account.
    return await homes.read(email) ? reading : null;
  }

  /** @param {QuotaDeps} deps @param {string[]} accounts */
  async function readProfiles(deps, accounts) {
    const baseEnv = deps.env || inheritedCliEnv(process.env);
    const env = deps.resolveLimitsCliEnv ? await deps.resolveLimitsCliEnv(baseEnv, deps.signal) : deps.env;
    const shared = { ...deps, env, resolveLimitsCliEnv: undefined, capabilities: { signal: deps.signal } };
    const liveReady = /** @type {ReturnType<typeof Promise.withResolvers<{live: Awaited<ReturnType<CliCredentialStore['read']>> | null, parsed: CliCredential | null} | null>>} */ (Promise.withResolvers());
    const pending = probe(deps.signal, async signal => {
      const live = await loginStore.read().catch(() => null);
      signal.throwIfAborted();
      if (live?.contents === null && deps.providerRuntimeState instanceof Map) {
        endLiveCliBackoff(deps.providerRuntimeState);
      }
      const parsed = parseCliCredential(live?.contents);
      liveReady.resolve({ live, parsed });
      if (live?.contents === null) return null;
      const liveLoginKey = liveBackoffKey(live, parsed);
      return readLiveCliQuota({ ...shared, signal, liveLoginKey });
    });
    pending.finally(() => liveReady.resolve(null)).catch(() => {});
    const liveInfo = await liveReady.promise;
    const live = liveInfo?.live ?? null;
    const parsed = liveInfo?.parsed ?? null;
    let email = parsed?.email;
    if (live?.contents !== null && !email) {
      // Only agy can tell which account is live. Until it does, any saved
      // account might be, so do not run a second copy of that login.
      const reading = await pending;
      if (!reading) return null;
      email = 'accountEmail' in reading && typeof reading.accountEmail === 'string' ? reading.accountEmail : undefined;
      if (!email) return [reading, ...accounts.map(unavailable)];
    }
    const readings = [];
    const inactive = accounts.filter(account => account !== email);
    for (let i = 0; i < inactive.length; i += CLI_BATCH_SIZE) {
      readings.push(...await Promise.all(inactive.slice(i, i + CLI_BATCH_SIZE).map(account =>
        probe(deps.signal, signal => readSaved(account, shared, signal))
          .catch(() => null).then(reading => reading ?? unavailable(account)))));
    }
    if (email) {
      const reading = await pending.catch(() => null);
      // A reading without an identity still belongs to this device.
      const matches = reading && (!('accountEmail' in reading) || reading.accountEmail === email);
      readings.unshift(matches ? reading : unavailable(email));
    }
    deps.signal?.throwIfAborted();
    return readings;
  }

  /** @param {() => Promise<ReturnType<typeof stateFor> & {removedAccountKey?: string}>} operation */
  function run(operation) {
    return enqueue(operation).catch(error => failure(error, 'cliStoreUnavailable'));
  }

  return {
    // The live login may not be among the saved copies.
    quotaBatchCount() {
      try { return 1 + Math.ceil(enabledEmails().length / CLI_BATCH_SIZE); }
      catch { return 1; }
    },
    async readQuota(/** @type {QuotaDeps} */ deps, includeSaved = false) {
      await idle();
      /** @type {string[]} */
      let accounts = [];
      // Without the saved list the live CLI can still be read.
      if (includeSaved) try { accounts = enabledEmails(); } catch { /* live only */ }
      if (accounts.length) return readProfiles(deps, accounts);
      const hasSaved = (() => { try { return homes.list().length > 0; } catch { return false; } })();
      if (!hasSaved) return probe(deps.signal, signal => readLiveCliQuota({ ...deps, signal }));
      return probe(deps.signal, async signal => {
        const live = await loginStore.read().catch(() => null);
        signal.throwIfAborted();
        if (live?.contents === null) {
          if (deps.providerRuntimeState instanceof Map) endLiveCliBackoff(deps.providerRuntimeState);
          return null;
        }
        const parsed = parseCliCredential(live?.contents);
        return readLiveCliQuota({ ...deps, signal, liveLoginKey: liveBackoffKey(live, parsed) });
      });
    },
    async state(savedOnly = false) {
      try {
        // Avoid a Keychain prompt until the user has saved a sign-in.
        if (homes.list().length) return stateFor(await liveEmail());
        return stateFor(savedOnly || !readEmail ? null : await probe(undefined, readEmail).catch(() => null));
      } catch (error) {
        return failure(error, 'credentialStorageUnavailable');
      }
    },
    cancelLogin() {
      signingIn?.abort();
    },
    /** @param {(url: string) => void} [onUrl] */
    async addAccount(onUrl) {
      if (signingIn) return { ok: false, errorCode: 'loginInProgress' };
      const { signal } = signingIn = new AbortController();
      try {
        const credential = await login(signal, onUrl);
        return await enqueue(() => saveLogin(credential, signal));
      } catch (error) {
        return signal.aborted ? { ok: false, errorCode: 'cancelled' } : failure(error, 'loginFailed');
      } finally {
        signingIn = undefined;
      }
    },
    remove: (/** @type {string} */ id) => run(async () => {
      const { email } = savedAccount(id);
      await stopProbes();
      homes.remove(email);
      return { ...stateFor(await liveEmail()), removedAccountKey: accountKey(email) };
    }),
    setEnabled: (/** @type {string} */ id, /** @type {boolean} */ enabled) => run(async () => {
      const { email } = savedAccount(id);
      await stopProbes();
      homes.setEnabled(email, enabled);
      return stateFor(await liveEmail());
    }),
    switchTo: (/** @type {string} */ id) => run(() => switchLogin(id))
  };
}

module.exports = { createAntigravityCliAccountService };
