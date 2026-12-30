// @ts-check
'use strict';

const path = require('node:path');
const { isolatedEnvironment, createCliHome } = require('./cliLogin');
const { findAgy, readAntigravityCliQuota } = require('../../../shared/providers/antigravity/cliQuota');
const { accountKey } = require('../../../shared/providers/antigravity/oauth');
const { hashKey } = require('../../../shared/hashKey');
const { credentialError, createCliCredentialStore, parseCliCredential } = require('./cliCredentials');

/** @typedef {NonNullable<Parameters<typeof readAntigravityCliQuota>[0]>} QuotaDeps */
/** @typedef {NonNullable<ReturnType<typeof parseCliCredential>>} CliCredential */
/** @typedef {ReturnType<typeof createCliCredentialStore>} CliCredentialStore */
/** @typedef {{email: string, encrypted: string}} SavedAccount */
/** @typedef {InstanceType<typeof import('../../../shared/credentialStore').CredentialStore>} CredentialStore */
/** @typedef {Pick<typeof import('electron').safeStorage, 'encryptStringAsync' | 'decryptStringAsync' | 'isAsyncEncryptionAvailable' | 'getSelectedStorageBackend'>} SecretStorage */

const CLI_BATCH_SIZE = 3;
const ERROR_CODES = ['cliNoLogin', 'cliStoreUnavailable', 'cliLoginChanged', 'cliAccountMissing', 'cliMissing',
  'credentialStorageUnavailable', 'loginFailed', 'TIMEOUT'];

/** @param {string} email */
function accountId(email) {
  return hashKey('antigravity', 'agy-login', email);
}

/** @param {unknown} error @param {string} fallback */
function failure(error, fallback) {
  const code = /** @type {NodeJS.ErrnoException} */ (error)?.code;
  return { ok: false, errorCode: code && ERROR_CODES.includes(code) ? code : fallback };
}

/** @param {string} email */
const unavailable = email => ({ accountEmail: email, windows: [] });

/** @param {{storage: SecretStorage, platform?: NodeJS.Platform, cliHomePrefix?: string, getCredentialStore: () => CredentialStore, loginStore?: CliCredentialStore, login: (signal: AbortSignal) => Promise<CliCredential>, readEmail?: (signal: AbortSignal) => Promise<string | null>}} options */
function createAntigravityCliAccountService({ storage, platform = process.platform, cliHomePrefix, getCredentialStore, loginStore = createCliCredentialStore(), login, readEmail }) {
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

  /** @param {unknown} saved @returns {SavedAccount[]} */
  function normalizeAccounts(saved) {
    return (Array.isArray(saved) ? saved : [])
      .filter(account => typeof account?.email === 'string' && typeof account.encrypted === 'string');
  }

  function savedAccounts() {
    try { return normalizeAccounts(getCredentialStore().readDocument().credentials.providers?.antigravity?.cliAccounts); }
    catch { throw credentialError('credentialStorageUnavailable'); }
  }

  // Other providers share this document. Read and write it in one
  // synchronous step so no concurrent change is lost.
  /** @param {(accounts: SavedAccount[]) => SavedAccount[]} change */
  function updateAccounts(change) {
    try {
      const store = getCredentialStore();
      const document = store.readDocument();
      const antigravity = (document.credentials.providers ??= {}).antigravity ??= {};
      antigravity.cliAccounts = change(normalizeAccounts(antigravity.cliAccounts));
      store.writeDocument(document);
    } catch { throw credentialError('credentialStorageUnavailable'); }
  }

  async function checkStorage() {
    if (!await storage.isAsyncEncryptionAvailable().catch(() => false)
      || (platform === 'linux' && storage.getSelectedStorageBackend() === 'basic_text')) {
      throw credentialError('credentialStorageUnavailable');
    }
  }

  /** @param {CliCredential} credential @returns {Promise<SavedAccount>} */
  async function encrypt({ email, contents }) {
    const bytes = await storage.encryptStringAsync(contents).catch(() => { throw credentialError('credentialStorageUnavailable'); });
    // Electron 45's async Linux providers select their own key. Accept only
    // Secret Service (v11) and Secret Portal (v12), never the POSIX fallback.
    if (platform === 'linux' && !['v11', 'v12'].includes(bytes.toString('latin1', 0, 3))) {
      throw credentialError('credentialStorageUnavailable');
    }
    return { email, encrypted: bytes.toString('base64') };
  }

  /** @param {SavedAccount} account */
  async function decrypt({ email, encrypted }) {
    const decrypted = await storage.decryptStringAsync(Buffer.from(encrypted, 'base64')).catch(() => null);
    const credential = parseCliCredential(decrypted?.result);
    if (credential?.email !== email) throw credentialError('credentialStorageUnavailable');
    return credential;
  }

  /** @param {SavedAccount} account */
  function saveAccount(account) {
    updateAccounts(accounts => accounts.some(saved => saved.email === account.email)
      ? accounts.map(saved => saved.email === account.email ? account : saved)
      : [...accounts, account]);
  }

  async function liveEmail() {
    const live = await loginStore.read().catch(() => null);
    return parseCliCredential(live?.contents)?.email ?? null;
  }

  /** @param {string | null} email */
  function stateFor(email) {
    return {
      ok: true,
      accounts: savedAccounts().map(account => ({
        id: accountId(account.email), accountKey: accountKey(account.email), accountEmail: account.email,
        source: 'saved-cli', enabled: true, canPause: false
      })),
      activeId: email ? accountId(email) : null,
      activeEmail: email,
      activeAccountKey: email ? accountKey(email) : null
    };
  }

  /** @param {Awaited<ReturnType<CliCredentialStore['read']>>} live @param {CliCredential} credential */
  async function replaceLive(live, credential) {
    await loginStore.replace(live, credential.contents);
    // The CLI may have moved to another slot. Confirm what it reads next.
    const stored = parseCliCredential((await loginStore.read()).contents);
    if (stored?.email !== credential.email || stored.refreshToken !== credential.refreshToken) {
      throw credentialError('cliLoginChanged');
    }
  }

  /** @param {string} id */
  async function switchLogin(id) {
    await stopProbes();
    const target = savedAccounts().find(account => accountId(account.email) === id);
    if (!target) throw credentialError('cliAccountMissing');
    const credential = await decrypt(target);
    const live = await loginStore.read();
    const current = parseCliCredential(live.contents);
    if (live.contents !== null && !current) throw credentialError('cliNoLogin');
    if (current?.email !== target.email) {
      // Never replace the live login without a saved copy to return to.
      if (current) saveAccount(await encrypt(current));
      await replaceLive(live, credential);
    }
    return stateFor(target.email);
  }

  /** @param {CliCredential} credential @param {AbortSignal} signal */
  async function saveLogin(credential, signal) {
    signal.throwIfAborted();
    await stopProbes();
    const live = await loginStore.read();
    const account = await encrypt(credential);
    signal.throwIfAborted();
    saveAccount(account);
    const current = parseCliCredential(live.contents);
    // Signing in to the active account again renews the live login too.
    // Otherwise the next switch would save the old login over the new one.
    if (current?.email === credential.email && live.contents !== credential.contents) await replaceLive(live, credential);
    return stateFor(current?.email ?? null);
  }

  /** @param {SavedAccount} account @param {QuotaDeps} deps @param {AbortSignal} signal */
  async function readSaved(account, deps, signal) {
    const command = findAgy(deps.env || process.env);
    if (!command) return null;
    const credential = await decrypt(account);
    const { home, cleanup, cleanupSync } = await createCliHome(cliHomePrefix);
    signal.addEventListener('abort', cleanupSync, { once: true });
    try {
      signal.throwIfAborted();
      const env = isolatedEnvironment(deps.env || process.env, home);
      env.PATH = [path.dirname(command), env.PATH].filter(Boolean).join(path.delimiter);
      const store = createCliCredentialStore({ home, env });
      await store.replace(await store.read(), credential.contents);
      const reading = await readAntigravityCliQuota({ ...deps, env, signal }, account.email).catch(() => null);
      const used = parseCliCredential((await store.read()).contents);
      if (used?.email !== account.email) return null;
      // Keep a renewed token so later checks need not renew it again, unless
      // the saved copy changed meanwhile. Google normally keeps the refresh
      // token, so a failed save leaves the old copy valid.
      if (used.accessToken !== credential.accessToken) {
        await encrypt(used).then(renewed => updateAccounts(accounts =>
          accounts.map(saved => saved.encrypted === account.encrypted ? renewed : saved))).catch(() => {});
      }
      return reading;
    } finally {
      signal.removeEventListener('abort', cleanupSync);
      await cleanup();
    }
  }

  /** @param {QuotaDeps} deps @param {SavedAccount[]} accounts */
  async function readProfiles(deps, accounts) {
    const env = deps.resolveLimitsCliEnv ? await deps.resolveLimitsCliEnv(deps.env || process.env, deps.signal) : deps.env;
    const shared = { ...deps, env, resolveLimitsCliEnv: undefined, capabilities: { signal: deps.signal } };
    const live = await loginStore.read().catch(() => null);
    const pending = live?.contents === null ? null
      : probe(deps.signal, signal => readAntigravityCliQuota({ ...shared, signal }));
    pending?.catch(() => {});
    let email = parseCliCredential(live?.contents)?.email;
    if (pending && !email) {
      // Only agy can tell which account is live. Until it does, any saved
      // account might be, so do not run a second copy of that login.
      const reading = await pending;
      if (!reading) return null;
      email = 'accountEmail' in reading ? reading.accountEmail : undefined;
      if (!email) return [reading, ...accounts.map(account => unavailable(account.email))];
    }
    const readings = [];
    const inactive = accounts.filter(account => account.email !== email);
    for (let i = 0; i < inactive.length; i += CLI_BATCH_SIZE) {
      readings.push(...await Promise.all(inactive.slice(i, i + CLI_BATCH_SIZE).map(account =>
        probe(deps.signal, signal => readSaved(account, shared, signal))
          .catch(() => null).then(reading => reading ?? unavailable(account.email)))));
    }
    if (email) {
      const reading = await pending?.catch(() => null);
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
      try { return 1 + Math.ceil(savedAccounts().length / CLI_BATCH_SIZE); }
      catch { return 1; }
    },
    async readQuota(/** @type {QuotaDeps} */ deps, includeSaved = false) {
      await idle();
      /** @type {SavedAccount[]} */
      let accounts = [];
      // Without the saved list the live CLI can still be read.
      if (includeSaved) try { accounts = savedAccounts(); } catch { /* live only */ }
      if (accounts.length) return readProfiles(deps, accounts);
      return probe(deps.signal, signal => readAntigravityCliQuota({ ...deps, signal }));
    },
    async state(savedOnly = false) {
      try {
        // Avoid a Keychain prompt until the user has saved a sign-in.
        if (savedAccounts().length) return stateFor(await liveEmail());
        return stateFor(savedOnly || !readEmail ? null : await probe(undefined, readEmail).catch(() => null));
      } catch (error) {
        return failure(error, 'credentialStorageUnavailable');
      }
    },
    cancelLogin() {
      signingIn?.abort();
    },
    async addAccount() {
      if (signingIn) return { ok: false, errorCode: 'loginInProgress' };
      const { signal } = signingIn = new AbortController();
      try {
        // Check storage before opening the browser.
        savedAccounts();
        await checkStorage();
        signal.throwIfAborted();
        const credential = await login(signal);
        return await enqueue(() => saveLogin(credential, signal));
      } catch (error) {
        return signal.aborted ? { ok: false, errorCode: 'cancelled' } : failure(error, 'loginFailed');
      } finally {
        signingIn = undefined;
      }
    },
    remove: (/** @type {string} */ id) => run(async () => {
      const account = savedAccounts().find(saved => accountId(saved.email) === id);
      if (!account) throw credentialError('cliAccountMissing');
      updateAccounts(accounts => accounts.filter(saved => saved.email !== account.email));
      return { ...stateFor(await liveEmail()), removedAccountKey: accountKey(account.email) };
    }),
    switchTo: (/** @type {string} */ id) => run(() => switchLogin(id))
  };
}

module.exports = { createAntigravityCliAccountService, accountId };
