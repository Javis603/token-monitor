// @ts-check
'use strict';

const path = require('node:path');
const { aborted } = require('node:util');
const { isolatedEnvironment, createCliHome } = require('./cliLogin');
const { findAgy, readAntigravityCliQuota } = require('../../../shared/providers/antigravity/cliQuota');
const { accountKey } = require('../../../shared/providers/antigravity/oauth');
const { hashKey } = require('../../../shared/hashKey');
const { credentialError, createCliCredentialStore, parseCliCredential } = require('./cliCredentials');

/** @typedef {NonNullable<Parameters<typeof readAntigravityCliQuota>[0]>} QuotaDeps */
/** @typedef {NonNullable<ReturnType<typeof parseCliCredential>>} CliCredential */
/** @typedef {ReturnType<typeof createCliCredentialStore>} CliCredentialStore */
/** @typedef {Awaited<ReturnType<CliCredentialStore['read']>>} LiveLogin */
/** @typedef {InstanceType<typeof import('../../../shared/credentialStore').CredentialStore>} CredentialStore */

const CLI_BATCH_SIZE = 3;

/** @param {string} email */
function accountId(email) {
  return hashKey('antigravity', 'agy-login', email);
}

/** @typedef {Pick<typeof import('electron').safeStorage, 'encryptStringAsync' | 'decryptStringAsync' | 'isAsyncEncryptionAvailable' | 'getSelectedStorageBackend'>} SecretStorage */

/** @param {{storage: SecretStorage, platform?: NodeJS.Platform, cliHomePrefix?: string, getCredentialStore: () => CredentialStore, loginStore?: CliCredentialStore, login: (signal: AbortSignal) => Promise<CliCredential>, readEmail?: (signal: AbortSignal) => Promise<string | null>, onSwitching?: () => void, onSwitched: () => void}} options */
function createAntigravityCliAccountService({ storage, platform = process.platform, cliHomePrefix, getCredentialStore, loginStore = createCliCredentialStore(), login, readEmail, onSwitching, onSwitched }) {
  let lane = Promise.resolve();
  /** @type {Map<AbortController, Promise<unknown>>} */
  const liveProbes = new Map();
  let switchVersion = 0;
  /** @type {Set<Promise<unknown>>} */
  const savedProbes = new Set();
  /** @type {AbortController | undefined} */
  let signingIn;

  async function checkStorage() {
    if (!await storage.isAsyncEncryptionAvailable().catch(() => false) || (platform === 'linux' && storage.getSelectedStorageBackend() === 'basic_text')) {
      throw credentialError('credentialStorageUnavailable');
    }
  }

  function savedEntries() {
    let provider;
    try { provider = getCredentialStore().readDocument().credentials.providers?.antigravity; }
    catch { throw credentialError('credentialStorageUnavailable'); }
    const { cliAccounts: saved, removedCliAccountIds = [] } = provider ?? {};
    if ((saved !== undefined && !Array.isArray(saved)) || !Array.isArray(removedCliAccountIds)) {
      throw credentialError('credentialStorageUnavailable');
    }
    return { saved, removedIds: new Set(removedCliAccountIds) };
  }

  async function readAccounts() {
    const { saved, removedIds } = savedEntries();
    if (saved?.length) await checkStorage();
    /** @type {Map<string, CliCredential & { encrypted: string, renewalSeed?: string }>} */
    const accounts = new Map();
    const unreadable = [];
    for (const encrypted of saved ?? []) {
      try {
        const { result } = await storage.decryptStringAsync(Buffer.from(encrypted, 'base64'));
        const data = JSON.parse(result);
        const renewalSeed = typeof data?.renewalSeed === 'string' ? data.renewalSeed : undefined;
        const account = parseCliCredential(renewalSeed ? data.contents : result);
        if (account) {
          // A sign-in saved while an older entry was locked wins on recovery.
          const id = accountId(account.email);
          if (!removedIds.has(id)) accounts.set(id, { ...account, encrypted, renewalSeed });
          continue;
        }
      } catch { /* Preserve opaque entries even if only one key is unavailable. */ }
      unreadable.push(encrypted);
    }
    return { accounts, unreadable, removedIds, configured: saved !== undefined };
  }

  /** @typedef {Awaited<ReturnType<typeof readAccounts>>} Inventory */

  /** @param {Inventory} inventory */
  function writeAccounts({ accounts, unreadable, removedIds }) {
    try {
      // Other providers may write during async encryption. Read and commit
      // the shared document synchronously, changing only this provider's fields.
      const store = getCredentialStore();
      const document = store.readDocument();
      const providers = document.credentials.providers ??= {};
      const antigravity = providers.antigravity ??= {};
      antigravity.cliAccounts = [...unreadable, ...Array.from(accounts.values(), account => account.encrypted)];
      // A locked record could be an older copy of a removed login. Once all
      // records are readable, the write above has discarded those copies.
      if (unreadable.length && removedIds.size) antigravity.removedCliAccountIds = [...removedIds];
      else delete antigravity.removedCliAccountIds;
      store.writeDocument(document);
    } catch {
      throw credentialError('credentialStorageUnavailable');
    }
  }

  /** @param {CliCredential} credential @param {string} [renewalSeed] */
  async function encrypt(credential, renewalSeed) {
    const value = renewalSeed ? JSON.stringify({ contents: credential.contents, renewalSeed }) : credential.contents;
    const bytes = await storage.encryptStringAsync(value).catch(() => { throw credentialError('credentialStorageUnavailable'); });
    // Electron 45's async Linux providers select their own key. Accept only
    // Secret Service (v11) and Secret Portal (v12), never the POSIX fallback.
    if (platform === 'linux' && !['v11', 'v12'].includes(bytes.toString('latin1', 0, 3))) {
      throw credentialError('credentialStorageUnavailable');
    }
    return { ...credential, renewalSeed, encrypted: bytes.toString('base64') };
  }

  /** @param {Inventory} inventory @param {Awaited<ReturnType<typeof encrypt>>[]} updates */
  function save(inventory, ...updates) {
    for (const account of updates) {
      const id = accountId(account.email);
      inventory.removedIds.delete(id);
      inventory.accounts.set(id, account);
    }
    if (updates.length) writeAccounts(inventory);
  }

  /** @param {Inventory} inventory @param {{email: string} | null} current */
  function stateFor({ accounts, unreadable }, current) {
    return {
      hasUnreadable: unreadable.length > 0,
      accounts: Array.from(accounts, ([id, account]) => ({
        id, accountKey: accountKey(account.email), accountEmail: account.email, source: 'saved-cli', enabled: true, canPause: false
      })),
      activeId: current ? accountId(current.email) : null,
      activeEmail: current?.email ?? null,
      activeAccountKey: current ? accountKey(current.email) : null
    };
  }

  // Even read-only agy commands can renew the live credential. Register
  // only commands that have passed the mutation lane to avoid waiting on
  // commands queued behind the very sign-in that is draining them.
  /** @template T @param {(signal: AbortSignal) => Promise<T>} read */
  function probeLive(read) {
    return lane.then(async () => {
      const controller = new AbortController();
      const pending = read(controller.signal);
      liveProbes.set(controller, pending);
      try { return await pending; }
      finally { liveProbes.delete(controller); }
    });
  }

  /** @param {QuotaDeps} deps @param {{ live: LiveLogin, current: CliCredential, saved: CliCredential }} [backup] */
  function probeLiveQuota(deps, backup) {
    const reading = probeLive(signal => readAntigravityCliQuota({
      ...deps, signal: deps.signal ? AbortSignal.any([deps.signal, signal]) : signal
    }));
    if (!backup) return reading;
    // A mutation may be waiting for the command to exit. Queue the save
    // outside liveProbes so it can never wait on itself.
    return reading.finally(async () => {
      if (deps.signal?.aborted) return;
      const { live, current, saved } = backup;
      const latest = await loginStore.read().catch(() => null);
      if (!latest || latest.backend !== live.backend || latest.collection !== live.collection || latest.contents === live.contents) return;
      const renewed = parseCliCredential(latest.contents);
      if (renewed?.email !== saved.email || renewed.tokenFingerprint === current.tokenFingerprint) return;
      // A failed backup must not discard a usable live quota reading.
      await persistRenewal(saved, renewed, deps.signal).catch(() => {});
    });
  }

  // The mutation lane prevents new commands from starting. A running
  // command may renew the same login, but a change of account or slot
  // invalidates the pending write.
  /**
   * @param {LiveLogin} live
   * @param {Promise<unknown>[]} running
   * @param {AbortSignal} [signal]
   */
  async function recheckAfterProbes(live, running, signal) {
    await Promise.allSettled(running);
    signal?.throwIfAborted();
    const latest = await loginStore.read();
    const current = parseCliCredential(live.contents);
    if (latest.backend !== live.backend || latest.collection !== live.collection
      || (latest.contents !== live.contents && (!current || parseCliCredential(latest.contents)?.email !== current.email))) {
      throw credentialError('cliLoginChanged');
    }
    return latest;
  }

  async function state(savedOnly = false) {
    const inventory = await readAccounts();
    const { accounts } = inventory;
    if (savedOnly && !accounts.size) return stateFor(inventory, null);
    // Avoid a Keychain prompt when Settings has no readable saved sign-ins.
    if (readEmail && !accounts.size) {
      const email = await probeLive(readEmail).catch(() => null);
      return stateFor(inventory, email ? { email } : null);
    }
    const current = await loginStore.read().catch(() => null);
    return stateFor(inventory, parseCliCredential(current?.contents));
  }

  /** @param {() => Promise<ReturnType<typeof stateFor> & {removedAccountKey?: string | null}>} operation */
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

  // Serialize only the conditional write. Removal, re-login and switching
  // take precedence over results from a superseded probe.
  /** @param {CliCredential} account @param {CliCredential} renewed @param {AbortSignal | undefined} signal */
  function persistRenewal(account, renewed, signal, mayBeLive = false) {
    const update = lane.then(async () => {
      if (signal?.aborted) return;
      const inventory = await readAccounts();
      const previous = inventory.accounts.get(accountId(account.email));
      if (previous?.contents !== account.contents) return;
      // Follow the original copy across isolated rotations while the live store is locked.
      const seed = mayBeLive ? previous.renewalSeed ?? previous.tokenFingerprint : undefined;
      const next = await encrypt(renewed, seed);
      if (!signal?.aborted) save(inventory, next);
    });
    lane = update.catch(() => {});
    return update;
  }

  /** @param {CliCredential} account @param {QuotaDeps} deps @param {boolean} mayBeLive */
  async function probeSaved(account, deps, mayBeLive) {
    const command = findAgy(deps.env || process.env);
    if (!command) return null;
    const { home, cleanup, cleanupSync } = await createCliHome(cliHomePrefix);
    const env = isolatedEnvironment(deps.env || process.env, home);
    const store = createCliCredentialStore({ home, env });
    /** @type {Promise<LiveLogin | null> | undefined} */
    let interrupted;
    const onAbort = () => {
      // Forced file reads capture the bytes synchronously. An earlier CLI
      // command may already have rotated the grant before quota was cancelled.
      interrupted = store.read().catch(() => null);
      cleanupSync();
    };
    deps.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      deps.signal?.throwIfAborted();
      env.PATH = [path.dirname(command), env.PATH].filter(Boolean).join(path.delimiter);
      await store.replace(await store.read(), account.contents);
      const seeded = await store.read();
      // Status can rotate the grant even if the subsequent usage command fails.
      const reading = await readAntigravityCliQuota({ ...deps, env, resolveLimitsCliEnv: undefined }, account.email).catch(() => null);
      const renewed = parseCliCredential((await (interrupted ?? store.read()))?.contents);
      if (!renewed || renewed.email !== account.email) return null;
      if (renewed.contents !== seeded.contents) {
        await persistRenewal(account, renewed, undefined, mayBeLive);
      }
      deps.signal?.throwIfAborted();
      return reading;
    } finally {
      deps.signal?.removeEventListener('abort', onAbort);
      await cleanup();
    }
  }

  /** @param {CliCredential} account @param {QuotaDeps} deps @param {boolean} mayBeLive */
  async function trackProbe(account, deps, mayBeLive) {
    const pending = probeSaved(account, deps, mayBeLive);
    savedProbes.add(pending);
    try { return await pending; }
    finally { savedProbes.delete(pending); }
  }

  /** @param {QuotaDeps} deps @param {Inventory} inventory @param {number} version @param {boolean} includeSaved */
  async function readProfiles(deps, { accounts, unreadable }, version, includeSaved) {
    // The isolated copies do not depend on access to the live keyring.
    const live = await loginStore.read().catch(() => null);
    const current = parseCliCredential(live?.contents);
    const active = current ? accounts.get(accountId(current.email)) : undefined;
    const backup = live && current && active ? { live, current, saved: active } : undefined;
    if (!includeSaved) return probeLiveQuota(deps, backup);

    const env = deps.resolveLimitsCliEnv ? await deps.resolveLimitsCliEnv(deps.env || process.env, deps.signal) : deps.env;
    const resolved = { ...deps, env, resolveLimitsCliEnv: undefined, capabilities: { signal: deps.signal } };
    // The CLI may still read a fallback file while the native store is locked.
    // Only a successful store read can confirm an actual logout.
    const uncertain = !live || (live.contents !== null && !current);
    const fallback = uncertain ? await probeLiveQuota(resolved).catch(() => null) : null;
    const email = current?.email ?? (fallback && 'accountEmail' in fallback ? fallback.accountEmail : null);
    // An anonymous fallback may already have used any saved login. Avoid
    // probing (and potentially renewing) that credential a second time.
    if (fallback && !email) {
      deps.signal?.throwIfAborted();
      return { partialReadings: [fallback] };
    }
    const saved = [...accounts.values()].filter(item => item.email !== email);
    const profiles = current ? [current, ...saved] : saved;
    // Limit concurrent CLI processes regardless of the number of saved logins.
    const readings = [];
    if (fallback) readings.push(fallback);
    for (let i = 0; i < profiles.length; i += CLI_BATCH_SIZE) {
      deps.signal?.throwIfAborted();
      // A switch may have started during decryption, environment resolution
      // or a previous batch. Never launch probes from that old inventory.
      if (version !== switchVersion) return null;
      readings.push(...await Promise.all(profiles.slice(i, i + CLI_BATCH_SIZE).map(async account => {
        try {
          const reading = account === current
            ? await probeLiveQuota(resolved, backup)
            : await trackProbe(account, resolved, uncertain && !email);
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
    return unreadable.length || (uncertain && !email) ? { partialReadings: readings } : readings;
  }

  return {
    // The live login may not be among the encrypted copies. Count without
    // decrypting credentials or opening the keyring for deadline calculation.
    quotaBatchCount: () => {
      try { return Math.ceil(((savedEntries().saved?.length ?? 0) + 1) / CLI_BATCH_SIZE); }
      catch { return 1; } // Only the live CLI can be queried without the saved inventory.
    },
    // Probes scheduled during a credential replacement must wait for it to settle.
    readQuota: async (/** @type {QuotaDeps} */ deps, includeSaved = false) => {
      const version = switchVersion;
      await lane;
      let inventory;
      try { inventory = await readAccounts(); }
      catch {
        const live = await probeLiveQuota(deps);
        return includeSaved && live ? { partialReadings: [live] } : live;
      }
      // Auto only probes the live login. CLI-only also reconciles an empty
      // saved list after the last removal. Never open the keyring before opt-in.
      if (inventory.accounts.size || (includeSaved && inventory.configured)) {
        return readProfiles(deps, inventory, version, includeSaved);
      }
      return probeLiveQuota(deps);
    },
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
        savedEntries(); // Validate the shared document before opening the browser.
        const cancelled = aborted(controller.signal, controller).then(() => { throw credentialError('cancelled'); });
        await Promise.race([checkStorage(), cancelled]);
        controller.signal.throwIfAborted();
        // Browser sign-in must not stall quota refreshes for the active login.
        const credential = await login(controller.signal);
        controller.signal.throwIfAborted();
        const encrypted = await Promise.race([encrypt(credential), cancelled]);
        const ready = lane;
        const result = run(async () => {
          const checkCancelled = () => {
            if (controller.signal.aborted) throw credentialError('cancelled');
          };
          checkCancelled();
          const running = [...liveProbes.values()];
          // Native keyring reads cannot be interrupted. Only race the read-only
          // work so a late result can never resume a cancelled write.
          let live = await Promise.race([loginStore.read(), cancelled]).finally(checkCancelled);
          const current = parseCliCredential(live.contents);
          if (current?.email === credential.email && running.length) {
            live = await Promise.race([recheckAfterProbes(live, running, controller.signal), cancelled]).finally(checkCancelled);
          }
          const inventory = await Promise.race([readAccounts(), cancelled]).finally(checkCancelled);
          // Signing in again renews the active login too. Otherwise the next
          // switch would save the old login over the new one.
          if (current?.email === credential.email && live.contents !== credential.contents) await loginStore.replace(live, credential.contents);
          save(inventory, encrypted);
          return stateFor(inventory, current);
        });
        // Cancel the queue wait without releasing the lane or interrupting
        // a replacement that must finish saving the new login.
        await Promise.race([ready, cancelled]);
        return await result;
      } catch (error) {
        const code = /** @type {NodeJS.ErrnoException} */ (error).code;
        const known = ['cliMissing', 'credentialStorageUnavailable', 'cliStoreUnavailable', 'cliNoLogin', 'TIMEOUT'];
        return { ok: false, errorCode: controller.signal.aborted ? 'cancelled'
          : code && known.includes(code) ? code : 'loginFailed' };
      } finally {
        signingIn = undefined;
      }
    },
    remove: (/** @type {string} */ id, /** @type {string | undefined} */ listedEmail = undefined) => run(async () => {
      if (typeof id !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(id)) throw credentialError('cliAccountMissing');
      const inventory = await readAccounts();
      // A sign-in may have locked since Settings listed it. Only use the
      // displayed email for quota eviction if it matches the requested ID.
      let email = inventory.accounts.get(id)?.email;
      if (inventory.accounts.delete(id) || inventory.unreadable.length) {
        if (!email && typeof listedEmail === 'string' && accountId(listedEmail) === id) email = listedEmail;
        inventory.removedIds.add(id);
        writeAccounts(inventory);
      }
      const live = await loginStore.read().catch(() => null);
      const current = parseCliCredential(live?.contents);
      return { ...stateFor(inventory, current),
        removedAccountKey: email && email !== current?.email ? accountKey(email) : null };
    }),
    async switchTo(/** @type {string} */ id) {
      // Clearing CLI quota aborts every isolated home. Drain outside the
      // mutation lane so any renewal can commit first. Set iteration also
      // visits probes admitted while waiting, before we fence the next batch.
      for (const pending of savedProbes) await pending.catch(() => {});
      switchVersion++;
      return run(async () => {
        const inventory = await readAccounts();
        const { accounts } = inventory;
        const selected = accounts.get(id);
        if (!selected) throw credentialError('cliAccountMissing');
        const running = [...liveProbes.values()];
        const initial = await loginStore.read();
        const current = parseCliCredential(initial.contents);
        if (initial.contents !== null && !current) throw credentialError('cliNoLogin');
        if (current && current.email === selected.email) return stateFor(inventory, current);
        // Stop live commands now, but keep the cached quota until the
        // departing login has been saved and replacement can actually start.
        for (const controller of liveProbes.keys()) controller.abort();
        const live = running.length ? await recheckAfterProbes(initial, running) : initial;
        const departing = live === initial ? current : parseCliCredential(live.contents);
        const updates = [];
        // An unchanged seed is older even if the refresh grant rotated.
        // Unrelated external sign-ins still take precedence.
        if (departing) {
          const saved = accounts.get(accountId(departing.email));
          const newer = saved && saved.refreshToken === departing.refreshToken && saved.expiresAt > departing.expiresAt;
          if (!newer && saved?.contents !== departing.contents && saved?.renewalSeed !== departing.tokenFingerprint) {
            updates.push(await encrypt(departing));
          }
        }
        // The selected login becomes the starting point for future renewals.
        // Drop its old seed in the same write as the departing credential.
        if (selected.renewalSeed) updates.push(await encrypt(selected));
        save(inventory, ...updates);
        try {
          onSwitching?.();
          await loginStore.replace(live, selected.contents);
          const verified = await loginStore.read();
          if (verified.backend !== live.backend || verified.collection !== live.collection) throw credentialError('cliLoginChanged');
          const actual = parseCliCredential(verified.contents);
          if (!actual || actual.email !== selected.email) throw credentialError('cliLoginChanged');
          return stateFor(inventory, actual);
        } finally {
          // A backend can publish the login before its verification fails.
          onSwitched();
        }
      });
    }
  };
}

module.exports = { createAntigravityCliAccountService, accountId };
