// @ts-check
'use strict';

const fs = require('node:fs/promises');
const { rmSync, readdirSync } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { isolatedEnvironment } = require('./cliLogin');
const { findAgy, readAntigravityCliQuota } = require('../../../shared/providers/antigravity/cliQuota');
const { accountKey } = require('../../../shared/providers/antigravity/oauth');
const { hashKey } = require('../../../shared/hashKey');
const { credentialError, createCliCredentialStore, parseCliCredential } = require('./cliCredentials');

/** @typedef {NonNullable<Parameters<typeof readAntigravityCliQuota>[0]>} QuotaDeps */
/** @typedef {NonNullable<ReturnType<typeof parseCliCredential>> & { renewalSeed?: string }} CliCredential */
/** @typedef {ReturnType<typeof createCliCredentialStore>} CliCredentialStore */
/** @typedef {InstanceType<typeof import('../../../shared/credentialStore').CredentialStore>} CredentialStore */

const CLI_BATCH_SIZE = 3;

/** Called after acquiring Electron's single-instance lock for this user data directory.
 * @param {string} userData @param {string} [tmp]
 */
function prepareQuotaHomes(userData, tmp = os.tmpdir()) {
  const prefix = 'tm-agy-quota-' + hashKey(userData).slice(7, 31) + '-';
  // An abrupt exit skips the probe's finally. Never follow links or touch
  // another app profile's homes. Normal operation uses a fresh random home.
  try {
    for (const entry of readdirSync(tmp, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(prefix) || !/^[a-zA-Z0-9]{6}$/.test(entry.name.slice(prefix.length))) continue;
      try { rmSync(path.join(tmp, entry.name), { recursive: true, force: true }); } catch { /* retry next launch */ }
    }
  } catch { /* a missing or unreadable temp directory must not prevent startup */ }
  return path.join(tmp, prefix);
}

/** @param {string} email */
function accountId(email) {
  return hashKey('antigravity', 'agy-login', email);
}

/** @typedef {Pick<typeof import('electron').safeStorage, 'encryptString' | 'decryptString' | 'isEncryptionAvailable' | 'getSelectedStorageBackend'>} SecretStorage */

/** @param {{storage: SecretStorage, quotaHomePrefix?: string, getCredentialStore: () => CredentialStore, loginStore?: CliCredentialStore, login: (signal: AbortSignal) => Promise<CliCredential>, readEmail?: () => Promise<string | null>, onSwitching?: () => void, onSwitched: () => void}} options */
function createAntigravityCliAccountService({ storage, quotaHomePrefix, getCredentialStore, loginStore = createCliCredentialStore(), login, readEmail, onSwitching, onSwitched }) {
  let lane = Promise.resolve();
  /** @type {Map<string, Promise<unknown>>} */
  const probing = new Map();
  /** @type {AbortController | undefined} */
  let signingIn;

  function checkStorage() {
    if (!storage.isEncryptionAvailable() || (process.platform === 'linux' && storage.getSelectedStorageBackend() === 'basic_text')) {
      throw credentialError('credentialStorageUnavailable');
    }
  }

  function savedEntries() {
    const saved = getCredentialStore().readDocument().credentials.providers?.antigravity?.cliAccounts ?? [];
    if (!Array.isArray(saved)) throw credentialError('credentialStorageUnavailable');
    return saved;
  }

  function readAccounts() {
    const saved = savedEntries();
    if (saved.length) checkStorage();
    return saved.map((entry) => {
      /** @type {CliCredential | null} */
      let credential;
      try {
        const plaintext = storage.decryptString(Buffer.from(entry, 'base64'));
        const saved = JSON.parse(plaintext);
        // Older entries contain the raw agy document.
        credential = parseCliCredential(saved?.renewalSeed ? saved.contents : plaintext);
        if (credential && typeof saved?.renewalSeed === 'string') credential.renewalSeed = saved.renewalSeed;
      } catch {
        throw credentialError('credentialStorageUnavailable');
      }
      if (!credential) throw credentialError('credentialStorageUnavailable');
      return credential;
    });
  }

  /** @param {CliCredential[]} accounts */
  function writeAccounts(accounts) {
    const store = getCredentialStore();
    try {
      const document = store.readDocument();
      const providers = document.credentials.providers ??= {};
      const antigravity = providers.antigravity ??= {};
      checkStorage();
      antigravity.cliAccounts = accounts.map(({ contents, renewalSeed }) => {
        const plaintext = renewalSeed ? JSON.stringify({ contents, renewalSeed }) : contents;
        return storage.encryptString(plaintext).toString('base64');
      });
      store.writeDocument(document);
    } catch (_) {
      throw credentialError('credentialStorageUnavailable');
    }
  }

  /** @param {CliCredential[]} accounts @param {CliCredential} credential */
  function save(accounts, credential) {
    const index = accounts.findIndex(account => account.email === credential.email);
    if (index >= 0) accounts[index] = credential;
    else accounts.push(credential);
    writeAccounts(accounts);
  }

  /** @param {CliCredential[]} accounts @param {{email: string} | null} current */
  function stateFor(accounts, current) {
    return {
      accounts: accounts.map(account => {
        const id = accountId(account.email);
        return { id, accountKey: accountKey(account.email), accountEmail: account.email, source: 'saved-cli', enabled: true, canPause: false };
      }),
      activeId: current ? accountId(current.email) : null,
      activeEmail: current?.email ?? null,
      activeAccountKey: current ? accountKey(current.email) : null
    };
  }

  async function state(savedOnly = false) {
    const accounts = readAccounts();
    if (savedOnly && !accounts.length) return stateFor([], null);
    // Opening settings should not request Keychain access before the
    // user has opted into saving CLI sign-ins.
    if (readEmail && !accounts.length) {
      const email = await readEmail().catch(() => null);
      return stateFor(accounts, email ? { email } : null);
    }
    const current = await loginStore.read().catch(() => null);
    return stateFor(accounts, parseCliCredential(current?.contents));
  }

  /** @param {() => Promise<ReturnType<typeof stateFor>>} operation */
  function run(operation) {
    const next = lane.then(async () => {
      try {
        return { ok: true, ...await operation() };
      } catch (error) {
        const code = /** @type {NodeJS.ErrnoException} */ (error).code;
        const known = ['cliNoLogin', 'cliStoreUnavailable', 'cliLoginChanged', 'cliAccountMissing',
          'credentialStorageUnavailable', 'cancelled'];
        return { ok: false, errorCode: code && known.includes(code) ? code : 'cliStoreUnavailable' };
      }
    });
    lane = next.then(() => {});
    return next;
  }

  /** @param {CliCredential} account @param {QuotaDeps} deps */
  async function probeSaved(account, deps) {
    const command = findAgy(deps.env || process.env);
    if (!command) return null;
    const home = await fs.mkdtemp(quotaHomePrefix ?? path.join(os.tmpdir(), 'tm-agy-quota-'));
    // Immediate desktop exit does not wait for asynchronous cleanup.
    const cleanup = () => {
      try { rmSync(home, { recursive: true, force: true }); } catch { /* retry in finally */ }
    };
    deps.signal?.addEventListener('abort', cleanup, { once: true });
    try {
      deps.signal?.throwIfAborted();
      const env = isolatedEnvironment(deps.env || process.env, home);
      env.PATH = [path.dirname(command), env.PATH].filter(Boolean).join(path.delimiter);
      const store = createCliCredentialStore({ home, env });
      await store.replace(await store.read(), account.contents);
      const seeded = await store.read();
      const reading = await readAntigravityCliQuota({ ...deps, env, resolveLimitsCliEnv: undefined }, account.email);
      const renewed = parseCliCredential((await store.read()).contents);
      if (!renewed || renewed.email !== account.email) return null;
      if (renewed.contents !== seeded.contents) {
        // Queue only the compare-and-save, never the network request. A
        // removal, re-login or switch while probing takes precedence.
        const update = lane.then(() => {
          if (deps.signal?.aborted) return;
          const accounts = readAccounts();
          const previous = accounts.find(item => item.contents === account.contents);
          if (previous) save(accounts, { ...renewed, renewalSeed: previous.renewalSeed ?? hashKey(previous.contents) });
        });
        lane = update.catch(() => {});
        await update;
      }
      return reading;
    } finally {
      deps.signal?.removeEventListener('abort', cleanup);
      await fs.rm(home, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  /** @param {CliCredential} account @param {QuotaDeps} deps */
  async function trackProbe(account, deps) {
    const id = accountId(account.email);
    const pending = probeSaved(account, deps);
    probing.set(id, pending);
    try { return await pending; }
    finally { if (probing.get(id) === pending) probing.delete(id); }
  }

  /** @param {QuotaDeps} deps @param {CliCredential[]} accounts */
  async function readProfiles(deps, accounts) {
    // The isolated copies do not depend on access to the live keyring.
    const live = await loginStore.read().catch(() => null);
    const current = parseCliCredential(live?.contents);

    const env = deps.resolveLimitsCliEnv ? await deps.resolveLimitsCliEnv(deps.env || process.env, deps.signal) : deps.env;
    const resolved = { ...deps, env, resolveLimitsCliEnv: undefined };
    // The CLI may still read a fallback file while the native store is locked.
    // Only a successful store read can confirm an actual logout.
    const uncertain = !live || (live.contents !== null && !current);
    const fallback = uncertain ? await readAntigravityCliQuota(resolved).catch(() => null) : null;
    const email = current?.email ?? (fallback && 'accountEmail' in fallback ? fallback.accountEmail : null);
    const profiles = accounts.filter(item => item.email !== email);
    if (current) profiles.unshift(current);
    // Limit concurrent CLI processes regardless of the number of saved logins.
    const readings = [];
    if (fallback) readings.push(fallback);
    for (let i = 0; i < profiles.length; i += CLI_BATCH_SIZE) {
      deps.signal?.throwIfAborted();
      readings.push(...await Promise.all(profiles.slice(i, i + CLI_BATCH_SIZE).map(async account => {
        try {
          const reading = account === current
            ? await readAntigravityCliQuota(resolved)
            : await trackProbe(account, resolved);
          if (reading && 'accountEmail' in reading && reading.accountEmail === account.email) return reading;
          // Only live usage may fall back to an anonymous device reading.
          if (account === current && reading && !('accountEmail' in reading)) return reading;
        } catch {
          deps.signal?.throwIfAborted();
        }
        return { accountEmail: account.email, windows: [] };
      })));
    }
    deps.signal?.throwIfAborted();
    return uncertain && !email ? { partialReadings: readings } : readings;
  }

  return {
    // The live login may not be among the encrypted copies. Count without
    // decrypting credentials or opening the keyring for deadline calculation.
    quotaBatchCount: () => {
      try { return Math.ceil((savedEntries().length + 1) / CLI_BATCH_SIZE); }
      catch { return 1; } // Only the live CLI can be queried without the saved inventory.
    },
    // Probes scheduled during a credential replacement must wait for it to settle.
    readQuota: async (/** @type {QuotaDeps} */ deps, includeSaved = false) => {
      await lane;
      if (includeSaved) {
        let accounts;
        try { accounts = readAccounts(); }
        catch {
          const live = await readAntigravityCliQuota(deps);
          return live ? { partialReadings: [live] } : null;
        }
        if (accounts.length) return readProfiles(deps, accounts);
      }
      return readAntigravityCliQuota(deps);
    },
    // A slow external login check must not block a user-initiated save.
    // The renderer discards observations superseded by a mutation.
    state: async (savedOnly = false) => {
      try {
        return { ok: true, ...await state(savedOnly) };
      } catch {
        return { ok: false, errorCode: 'credentialStorageUnavailable' };
      }
    },
    cancelLogin() {
      signingIn?.abort();
    },
    async addAccount() {
      if (signingIn) return { ok: false, errorCode: 'loginInProgress' };
      const controller = new AbortController();
      signingIn = controller;
      try {
        checkStorage();
        // Browser sign-in must not stall quota refreshes for the active login.
        const credential = await login(controller.signal);
        return await run(async () => {
          // An unreadable login may be an older one for this same account.
          const live = await loginStore.read().finally(() => {
            if (controller.signal.aborted) throw credentialError('cancelled');
          });
          const accounts = readAccounts();
          const current = parseCliCredential(live.contents);
          // Signing in again renews the active login too. Otherwise the next
          // switch would save the old login over the new one.
          if (current?.email === credential.email && live.contents !== credential.contents) await loginStore.replace(live, credential.contents);
          save(accounts, credential);
          return stateFor(accounts, current);
        });
      } catch (error) {
        const code = /** @type {NodeJS.ErrnoException} */ (error).code;
        const known = ['cliMissing', 'credentialStorageUnavailable', 'cliStoreUnavailable', 'cliNoLogin', 'TIMEOUT'];
        return { ok: false, errorCode: controller.signal.aborted ? 'cancelled'
          : code && known.includes(code) ? code : 'loginFailed' };
      } finally {
        signingIn = undefined;
      }
    },
    remove: (/** @type {string} */ id) => run(async () => {
      const accounts = readAccounts();
      const removed = accounts.find(account => accountId(account.email) === id);
      const remaining = accounts.filter(account => account !== removed);
      if (remaining.length !== accounts.length) writeAccounts(remaining);
      const live = await loginStore.read().catch(() => null);
      const current = parseCliCredential(live?.contents);
      return { ...stateFor(remaining, current),
        removedAccountKey: removed && live && removed.email !== current?.email ? accountKey(removed.email) : null };
    }),
    async switchTo(/** @type {string} */ id) {
      // Let a target probe commit its renewal before the switch cancels
      // quota collection. Wait outside the lane that commits the renewal.
      await probing.get(id)?.catch(() => {});
      return run(async () => {
        const accounts = readAccounts();
        const selected = accounts.find(account => accountId(account.email) === id);
        if (!selected) throw credentialError('cliAccountMissing');
        const live = await loginStore.read();
        const current = parseCliCredential(live.contents);
        if (live.contents !== null && !current) throw credentialError('cliNoLogin');
        if (current && current.email === selected.email) return stateFor(accounts, current);
        // A temporary keyring failure can make the live account run in isolation.
        // Preserve its renewal only while the departing login is still the seed.
        if (current && accounts.find(item => item.email === current.email)?.renewalSeed !== hashKey(current.contents)) {
          save(accounts, current);
        }
        try {
          onSwitching?.();
          await loginStore.replace(live, selected.contents);
          const verified = await loginStore.read();
          if (verified.backend !== live.backend || verified.collection !== live.collection) throw credentialError('cliLoginChanged');
          const actual = parseCliCredential(verified.contents);
          if (!actual || actual.email !== selected.email) throw credentialError('cliLoginChanged');
          return stateFor(accounts, actual);
        } finally {
          // A backend can publish the login before its verification fails.
          onSwitched();
        }
      });
    }
  };
}

module.exports = { createAntigravityCliAccountService, prepareQuotaHomes };
