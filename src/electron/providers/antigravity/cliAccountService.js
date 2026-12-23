// @ts-check
'use strict';

const { readAntigravityCliQuota } = require('../../../shared/providers/antigravity/cliQuota');
const { accountKey } = require('../../../shared/providers/antigravity/oauth');
const { hashKey } = require('../../../shared/hashKey');
const { credentialError, createCliCredentialStore, parseCliCredential } = require('./cliCredentials');

const MAX_ACCOUNTS = 21;

/** @typedef {NonNullable<ReturnType<typeof parseCliCredential>>} CliCredential */
/** @typedef {ReturnType<typeof createCliCredentialStore>} CliCredentialStore */
/** @typedef {InstanceType<typeof import('../../../shared/credentialStore').CredentialStore>} CredentialStore */

/** @param {string} email */
function accountId(email) {
  return hashKey('antigravity', 'agy-login', email);
}

/** @typedef {Pick<typeof import('electron').safeStorage, 'encryptString' | 'decryptString' | 'isEncryptionAvailable' | 'getSelectedStorageBackend'>} SecretStorage */

/** @param {{storage: SecretStorage, getCredentialStore: () => CredentialStore, loginStore?: CliCredentialStore, login: (signal: AbortSignal) => Promise<CliCredential>, readEmail?: () => Promise<string | null>, onSwitching?: () => void, onSwitched: () => void}} options */
function createAntigravityCliAccountService({ storage, getCredentialStore, loginStore = createCliCredentialStore(), login, readEmail, onSwitching, onSwitched }) {
  let lane = Promise.resolve();
  /** @type {AbortController | undefined} */
  let signingIn;

  function checkStorage() {
    if (!storage.isEncryptionAvailable() || (process.platform === 'linux' && storage.getSelectedStorageBackend() === 'basic_text')) {
      throw credentialError('credentialStorageUnavailable');
    }
  }

  function readAccounts() {
    const saved = getCredentialStore().readDocument().credentials.providers?.antigravity?.cliAccounts ?? [];
    if (!Array.isArray(saved)) throw credentialError('credentialStorageUnavailable');
    if (saved.length) checkStorage();
    return saved.map((entry) => {
      let credential;
      try {
        credential = parseCliCredential(storage.decryptString(Buffer.from(entry, 'base64')));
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
      antigravity.cliAccounts = accounts.map(account => storage.encryptString(account.contents).toString('base64'));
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
    if (accounts.length > MAX_ACCOUNTS) throw credentialError('cliAccountCapacity');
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

  async function state() {
    const accounts = readAccounts();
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
          'cliAccountCapacity', 'credentialStorageUnavailable', 'cancelled'];
        return { ok: false, errorCode: code && known.includes(code) ? code : 'cliStoreUnavailable' };
      }
    });
    lane = next.then(() => {});
    return next;
  }

  return {
    // Probes scheduled during a credential replacement must wait for it to settle.
    readQuota: async (/** @type {Parameters<typeof readAntigravityCliQuota>[0]} */ deps) => {
      await lane;
      return readAntigravityCliQuota(deps);
    },
    // A slow external login check must not block a user-initiated save.
    // The renderer discards observations superseded by a mutation.
    state: async () => {
      try {
        return { ok: true, ...await state() };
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
          const live = await loginStore.read();
          if (controller.signal.aborted) throw credentialError('cancelled');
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
      const remaining = accounts.filter(account => accountId(account.email) !== id);
      if (remaining.length !== accounts.length) writeAccounts(remaining);
      const live = await loginStore.read().catch(() => null);
      return stateFor(remaining, parseCliCredential(live?.contents));
    }),
    switchTo: (/** @type {string} */ id) => run(async () => {
      const accounts = readAccounts();
      const selected = accounts.find(account => accountId(account.email) === id);
      if (!selected) throw credentialError('cliAccountMissing');
      const live = await loginStore.read();
      const current = parseCliCredential(live.contents);
      if (live.contents !== null && !current) throw credentialError('cliNoLogin');
      if (current && current.email === selected.email) return stateFor(accounts, current);
      if (current) save(accounts, current);
      try {
        onSwitching?.();
        await loginStore.replace(live, selected.contents);
        const verified = await loginStore.read();
        if (verified.backend !== live.backend) throw credentialError('cliLoginChanged');
        const actual = parseCliCredential(verified.contents);
        if (!actual || actual.email !== selected.email) throw credentialError('cliLoginChanged');
        return stateFor(accounts, actual);
      } finally {
        // A backend can publish the login before its verification fails.
        onSwitched();
      }
    })
  };
}

module.exports = { createAntigravityCliAccountService };
