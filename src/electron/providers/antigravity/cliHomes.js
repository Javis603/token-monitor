// @ts-check
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { hashKey } = require('../../../shared/hashKey');
const { readRegularFileNoFollow, writePrivateJsonAtomic } = require('../../../shared/credentialStore');
const { createCliCredentialStore, credentialError, parseCliCredential } = require('./cliCredentials');

/** @typedef {NonNullable<ReturnType<typeof parseCliCredential>>} CliCredential */

const PENDING = 'pending-';

/** @param {string} email */
function accountId(email) {
  return hashKey('antigravity', 'agy-login', email);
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
 * One persistent agy home per saved account, like the managed Codex homes. agy
 * renews the login in place. `account.json` names the owner, so an account
 * whose login agy rejected or cleared can still be listed and removed. It also
 * keeps whether the account is paused.
 * @param {string} root
 */
function createCliHomes(root) {
  /** @param {string} email */
  const homeFor = email => path.join(root, accountId(email).slice(7, 31));
  /** @param {string} home */
  const accountFile = home => path.join(home, 'account.json');
  /** @param {string} home */
  const storeFor = home => createCliCredentialStore({ home, env: isolatedEnvironment({}, home) });

  /** @template T @param {() => T} operation */
  function stored(operation) {
    try { return operation(); } catch { throw credentialError('credentialStorageUnavailable'); }
  }

  /** @param {string} home @returns {{email: unknown, enabled: boolean} | null} */
  function readAccount(home) {
    const file = accountFile(home);
    if (!fs.existsSync(file)) return null;
    const { email, enabled } = JSON.parse(readRegularFileNoFollow(file, { maxBytes: 4096, encoding: 'utf8' }));
    return { email, enabled: enabled !== false };
  }

  /** @returns {{email: string, enabled: boolean}[]} */
  function list() {
    return stored(() => {
      if (!fs.existsSync(root)) return [];
      const accounts = [];
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(PENDING)) continue;
        const home = path.join(root, entry.name);
        const account = readAccount(home);
        const email = account?.email;
        if (typeof email === 'string' && homeFor(email) === home) accounts.push({ email, enabled: account?.enabled !== false });
      }
      return accounts.sort((a, b) => (a.email < b.email ? -1 : 1));
    });
  }

  return {
    homeFor,
    list,
    /** @param {string} email @returns {Promise<CliCredential | null>} */
    async read(email) {
      const login = await storeFor(homeFor(email)).read().catch(() => null);
      const credential = parseCliCredential(login?.contents);
      return credential?.email === email ? credential : null;
    },
    /** @param {CliCredential} credential @param {boolean} [enabled] defaults to the saved choice */
    async save({ email, contents }, enabled) {
      const home = homeFor(email);
      const store = storeFor(home);
      try {
        // Written first: an interrupted save never leaves a login that cannot be listed and removed.
        writePrivateJsonAtomic(accountFile(home), { email, enabled: enabled ?? readAccount(home)?.enabled ?? true });
        await store.replace(await store.read(), contents);
      } catch { throw credentialError('credentialStorageUnavailable'); }
    },
    /** @param {string} email @param {boolean} enabled */
    setEnabled(email, enabled) {
      stored(() => writePrivateJsonAtomic(accountFile(homeFor(email)), { email, enabled }));
    },
    /** @param {string} email */
    remove(email) {
      stored(() => fs.rmSync(homeFor(email), { recursive: true, force: true, maxRetries: 3 }));
    },
    /** A home for one browser sign-in, removed when it settles. */
    createPending() {
      const home = stored(() => {
        fs.mkdirSync(root, { recursive: true, mode: 0o700 });
        return fs.mkdtempSync(path.join(root, PENDING));
      });
      return {
        home, store: storeFor(home),
        cleanup(maxRetries = 0) {
          try { fs.rmSync(home, { recursive: true, force: true, maxRetries }); } catch { /* removed on the next launch */ }
        }
      };
    },
    /** An abrupt exit skips the normal cleanup. Call only while holding the single-instance lock. */
    removeAbandoned() {
      /** @type {string[]} */
      let names = [];
      try { names = fs.readdirSync(root); } catch { /* nothing saved yet */ }
      for (const name of names) {
        if (!name.startsWith(PENDING)) continue;
        try { fs.rmSync(path.join(root, name), { recursive: true, force: true }); } catch { /* retry next launch */ }
      }
    }
  };
}

module.exports = { accountId, createCliHomes, isolatedEnvironment };
