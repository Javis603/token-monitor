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
/** @typedef {CliCredential & { encrypted: string, renewalSeed?: string }} SavedLogin */
/** @typedef {ReturnType<typeof createCliCredentialStore>} CliCredentialStore */
/** @typedef {Awaited<ReturnType<CliCredentialStore['read']>>} LiveLogin */
/** @typedef {InstanceType<typeof import('../../../shared/credentialStore').CredentialStore>} CredentialStore */

const CLI_BATCH_SIZE = 3;

/** @param {unknown} error */
function writeCommitted(error) {
  return error instanceof Error && 'atomicWriteCommitted' in error && error.atomicWriteCommitted === true;
}

/** @param {string} email */
function accountId(email) {
  return hashKey('antigravity', 'agy-login', email);
}

/** @typedef {Pick<typeof import('electron').safeStorage, 'encryptStringAsync' | 'decryptStringAsync' | 'isAsyncEncryptionAvailable' | 'getSelectedStorageBackend'>} SecretStorage */

/** @param {{storage: SecretStorage, platform?: NodeJS.Platform, cliHomePrefix?: string, getCredentialStore: () => CredentialStore, loginStore?: CliCredentialStore, login: (signal: AbortSignal) => Promise<CliCredential>, readEmail?: (signal: AbortSignal) => Promise<string | null>, onSwitched: () => void}} options */
function createAntigravityCliAccountService({ storage, platform = process.platform, cliHomePrefix, getCredentialStore, loginStore = createCliCredentialStore(), login, readEmail, onSwitched }) {
  let lane = Promise.resolve();
  /** @type {Map<AbortController, Promise<unknown>>} */
  const liveProbes = new Map();
  // A switch closes admission synchronously. Its predecessors can still
  // commit renewals on the write queue without waiting for the switch.
  let afterSwitch = Promise.resolve();
  /** @type {Set<Promise<unknown>>} */
  const savedProbes = new Set();
  /** @type {AbortController | undefined} */
  let signingIn;

  /** @template T @param {() => Promise<T>} operation */
  function enqueue(operation) {
    const result = lane.then(operation);
    lane = result.then(() => {}, () => {});
    return result;
  }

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
    /** @type {Map<string, SavedLogin>} */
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
      return true;
    } catch (error) {
      // The renamed inventory is visible even if directory sync failed.
      // Publish that change to Limits, but still report the storage error.
      if (writeCommitted(error)) return false;
      throw credentialError('credentialStorageUnavailable');
    }
  }

  /** @param {CliCredential} credential */
  async function encrypt(credential) {
    const bytes = await storage.encryptStringAsync(credential.contents).catch(() => { throw credentialError('credentialStorageUnavailable'); });
    // Electron 45's async Linux providers select their own key. Accept only
    // Secret Service (v11) and Secret Portal (v12), never the POSIX fallback.
    if (platform === 'linux' && !['v11', 'v12'].includes(bytes.toString('latin1', 0, 3))) {
      throw credentialError('credentialStorageUnavailable');
    }
    return { ...credential, encrypted: bytes.toString('base64') };
  }

  /** @param {Inventory} inventory @param {Awaited<ReturnType<typeof encrypt>>} account */
  function save(inventory, account) {
    const id = accountId(account.email);
    inventory.removedIds.delete(id);
    inventory.accounts.set(id, account);
    return writeAccounts(inventory);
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

  // Only running commands belong to the drain. Their conditional writes
  // use the same queue as account changes and must never wait on themselves.
  /** @template T @param {Promise<void>} gate @param {(signal: AbortSignal) => Promise<T>} read */
  async function probeLive(gate, read) {
    await lane;
    if (gate !== afterSwitch) return null;
    const controller = new AbortController();
    const pending = read(controller.signal);
    liveProbes.set(controller, pending);
    try { return await pending; }
    finally { liveProbes.delete(controller); }
  }

  /** @param {QuotaDeps} deps @param {Promise<void>} gate @param {{ live: LiveLogin, current: CliCredential, saved: SavedLogin }} [backup] */
  async function probeLiveQuota(deps, gate, backup) {
    try {
      return await probeLive(gate, signal => readAntigravityCliQuota({
        ...deps, signal: deps.signal ? AbortSignal.any([deps.signal, signal]) : signal
      }));
    } finally {
      // During a switch the writer itself reads and saves the departing login.
      if (backup && gate === afterSwitch) {
        const { live, current, saved } = backup;
        const latest = await loginStore.read().catch(() => null);
        const renewed = parseCliCredential(latest?.contents);
        if (latest && latest.backend === live.backend && latest.collection === live.collection
          && renewed?.email === saved.email && renewed.tokenFingerprint !== current.tokenFingerprint) {
          // Backup failure leaves usable quota and the native login intact.
          await persistRenewal(saved, renewed).catch(() => {});
        }
      }
    }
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
    const gate = afterSwitch;
    await gate;
    const inventory = await readAccounts();
    const { accounts } = inventory;
    if (savedOnly && !accounts.size) return stateFor(inventory, null);
    // Avoid a Keychain prompt when Settings has no readable saved sign-ins.
    if (readEmail && !accounts.size) {
      const email = await probeLive(gate, readEmail).catch(() => null);
      return stateFor(inventory, email ? { email } : null);
    }
    const current = await loginStore.read().catch(() => null);
    return stateFor(inventory, parseCliCredential(current?.contents));
  }

  /** @param {() => Promise<ReturnType<typeof stateFor> & {removedAccountKey?: string | null, synced?: boolean, liveRenewed?: boolean}>} operation */
  function run(operation) {
    return enqueue(async () => {
      try {
        const { synced = true, liveRenewed, ...state } = await operation();
        if (synced) return { ok: true, ...state };
        return { ok: false, errorCode: liveRenewed ? 'cliRenewalNotSaved' : 'credentialStorageUnavailable', ...state };
      } catch (error) {
        const code = /** @type {NodeJS.ErrnoException} */ (error).code;
        const known = ['cliNoLogin', 'cliStoreUnavailable', 'cliLoginChanged', 'cliAccountMissing',
          'credentialStorageUnavailable', 'cancelled'];
        return { ok: false, errorCode: code && known.includes(code) ? code : 'cliStoreUnavailable' };
      }
    });
  }

  // Only the current saved copy can be renewed. Cancellation discards
  // the reading, but cannot undo a grant rotation already made by agy.
  /** @param {SavedLogin} account @param {CliCredential} renewed */
  function persistRenewal(account, renewed) {
    return enqueue(async () => {
      const inventory = await readAccounts();
      const id = accountId(account.email);
      const current = inventory.accounts.get(id);
      // Only a lock on the original record warrants retrying. A removal
      // or a newer readable sign-in supersedes the pending renewal.
      if (!current && !inventory.removedIds.has(id) && inventory.unreadable.includes(account.encrypted)) {
        throw credentialError('credentialStorageUnavailable');
      }
      if (current?.contents === account.contents) {
        save(inventory, await encrypt(renewed));
      }
    });
  }

  /** @param {SavedLogin} account @param {QuotaDeps} deps */
  async function probeSaved(account, deps) {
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
        // The isolated home holds the only renewed grant. Retry storage once
        // through the same queue so a removal or newer sign-in still wins.
        try { await persistRenewal(account, renewed); }
        catch (error) {
          if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'credentialStorageUnavailable') throw error;
          await persistRenewal(account, renewed);
        }
      }
      deps.signal?.throwIfAborted();
      return reading;
    } finally {
      deps.signal?.removeEventListener('abort', onAbort);
      await cleanup();
    }
  }

  /** @param {SavedLogin} account @param {QuotaDeps} deps */
  async function trackProbe(account, deps) {
    const pending = probeSaved(account, deps);
    savedProbes.add(pending);
    try { return await pending; }
    finally { savedProbes.delete(pending); }
  }

  /** @param {QuotaDeps} deps @param {Inventory} inventory @param {Promise<void>} gate @param {boolean} includeSaved */
  async function readProfiles(deps, { accounts, unreadable }, gate, includeSaved) {
    // The native slot owns the active login. A confirmed logout makes all saved logins inactive.
    const live = await loginStore.read().catch(() => null);
    const current = parseCliCredential(live?.contents);
    const active = current ? accounts.get(accountId(current.email)) : undefined;
    const backup = live && current && active ? { live, current, saved: active } : undefined;
    if (!includeSaved) return probeLiveQuota(deps, gate, backup);

    const env = deps.resolveLimitsCliEnv ? await deps.resolveLimitsCliEnv(deps.env || process.env, deps.signal) : deps.env;
    const resolved = { ...deps, env, resolveLimitsCliEnv: undefined, capabilities: { signal: deps.signal } };
    // The CLI may still read a fallback file while the native store is locked.
    // Only a successful store read can confirm an actual logout.
    const uncertain = !live || (live.contents !== null && !current);
    const fallback = uncertain ? await probeLiveQuota(resolved, gate).catch(() => null) : null;
    const email = current?.email ?? (fallback && 'accountEmail' in fallback ? fallback.accountEmail : null);
    // No identity means any saved account might be the live one. Keep
    // existing rows unavailable rather than running a second grant writer.
    if (uncertain && !email) {
      deps.signal?.throwIfAborted();
      return { partialReadings: fallback ? [fallback] : [] };
    }
    const saved = [...accounts.values()].filter(item => item.email !== email);
    /** @type {(CliCredential | SavedLogin)[]} */
    const profiles = current ? [current, ...saved] : saved;
    // Limit concurrent CLI processes regardless of the number of saved logins.
    const readings = [];
    if (fallback) readings.push(fallback);
    for (let i = 0; i < profiles.length; i += CLI_BATCH_SIZE) {
      deps.signal?.throwIfAborted();
      // A switch may have started during decryption, environment resolution
      // or a previous batch. Never launch probes from that old inventory.
      if (gate !== afterSwitch) return null;
      readings.push(...await Promise.all(profiles.slice(i, i + CLI_BATCH_SIZE).map(async account => {
        try {
          const isolated = 'encrypted' in account;
          const reading = isolated
            ? await trackProbe(account, resolved)
            : await probeLiveQuota(resolved, gate, backup);
          if (reading && 'accountEmail' in reading && reading.accountEmail === account.email) return reading;
          // Only live usage may fall back to an anonymous device reading.
          if (!isolated && reading && !('accountEmail' in reading)) return reading;
        } catch {
          deps.signal?.throwIfAborted();
        }
        return { accountEmail: account.email, windows: [] };
      })));
    }
    deps.signal?.throwIfAborted();
    return unreadable.length ? { partialReadings: readings } : readings;
  }

  /** @param {LiveLogin} live @param {CliCredential} target */
  async function replaceLiveLogin(live, target) {
    let written = false;
    try {
      await loginStore.replace(live, target.contents);
      written = true;
      const verified = await loginStore.read();
      const actual = parseCliCredential(verified.contents);
      if (verified.backend !== live.backend || verified.collection !== live.collection
        || actual?.email !== target.email || actual.tokenFingerprint !== target.tokenFingerprint) {
        throw credentialError('cliLoginChanged');
      }
    } catch (error) {
      // A refused write leaves quota intact. A failed directory sync after
      // rename or a failed readback can leave a different login active.
      if (written || writeCommitted(error)) onSwitched();
      throw error;
    }
  }

  /** @param {string} id */
  async function switchLogin(id) {
    const inventory = await readAccounts();
    const selected = inventory.accounts.get(id);
    if (!selected) throw credentialError('cliAccountMissing');
    const running = [...liveProbes.values()];
    const initial = await loginStore.read();
    const current = parseCliCredential(initial.contents);
    if (initial.contents !== null && !current) throw credentialError('cliNoLogin');
    if (current && current.email === selected.email) return stateFor(inventory, current);

    for (const controller of liveProbes.keys()) controller.abort();
    const live = running.length ? await recheckAfterProbes(initial, running) : initial;
    const departing = live === initial ? current : parseCliCredential(live.contents);
    if (departing) {
      const saved = inventory.accounts.get(accountId(departing.email));
      // Older encrypted records may protect a grant renewed while the
      // native store was locked. Never rewrite the selected record here.
      const newer = saved && saved.refreshToken === departing.refreshToken && saved.expiresAt > departing.expiresAt;
      if (!newer && saved?.contents !== departing.contents && saved?.renewalSeed !== departing.tokenFingerprint) {
        // Never replace the live login without a durable backup.
        if (!save(inventory, await encrypt(departing))) throw credentialError('credentialStorageUnavailable');
      }
    }

    await replaceLiveLogin(live, selected);
    onSwitched();
    return stateFor(inventory, selected);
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
      const gate = afterSwitch;
      await gate;
      await lane;
      deps.signal?.throwIfAborted();
      if (gate !== afterSwitch) return null;
      let inventory;
      try { inventory = await readAccounts(); }
      catch {
        const live = await probeLiveQuota(deps, gate);
        return includeSaved && live ? { partialReadings: [live] } : live;
      }
      // Auto only probes the live login. CLI-only also reconciles an empty
      // saved list after the last removal. Never open the keyring before opt-in.
      if (inventory.accounts.size || (includeSaved && inventory.configured)) {
        return readProfiles(deps, inventory, gate, includeSaved);
      }
      return probeLiveQuota(deps, gate);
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
          const liveRenewed = current?.email === credential.email && live.contents !== credential.contents;
          if (liveRenewed) await replaceLiveLogin(live, credential);
          // save mutates the inventory before writing it. A refused write
          // leaves the verified live login and the previous saved list.
          const previous = liveRenewed && stateFor(inventory, current);
          let synced;
          try { synced = save(inventory, encrypted); }
          catch (error) {
            if (!previous || /** @type {NodeJS.ErrnoException} */ (error).code !== 'credentialStorageUnavailable') throw error;
            return { ...previous, synced: false, liveRenewed };
          }
          return { ...stateFor(inventory, current), synced, liveRenewed };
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
      let synced = true;
      if (inventory.accounts.delete(id) || inventory.unreadable.length) {
        if (!email && typeof listedEmail === 'string' && accountId(listedEmail) === id) email = listedEmail;
        inventory.removedIds.add(id);
        synced = writeAccounts(inventory);
      }
      const live = await loginStore.read().catch(() => null);
      const current = parseCliCredential(live?.contents);
      return { ...stateFor(inventory, current), synced,
        removedAccountKey: email && email !== current?.email ? accountKey(email) : null };
    }),
    switchTo(/** @type {string} */ id) {
      // Freeze admission before waiting. No later refresh can extend this set.
      const drained = Promise.allSettled([afterSwitch, ...savedProbes]);
      const result = drained.then(() => run(() => switchLogin(id)));
      afterSwitch = result.then(() => {});
      return result;
    }
  };
}

module.exports = { createAntigravityCliAccountService, accountId };
