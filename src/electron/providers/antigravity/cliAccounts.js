// @ts-check
'use strict';

const { antigravityReadsCli, normalizeAntigravityQuotaSource } = require('../../../shared/providers/antigravity/quotaSource');
const { accountId } = require('./cliHomes');

/** @typedef {ReturnType<typeof import('./cliAccountService').createAntigravityCliAccountService>} Service */
/** @typedef {Awaited<ReturnType<Service['remove']>>} Result */
/** @typedef {{id: string, accountKey: string, accountEmail: string, source: string, enabled: boolean}} SavedAccount */
/** @typedef {{ok: true, accounts: SavedAccount[], activeId: string | null, activeEmail: string | null, activeAccountKey: string | null}} CliState */

/**
 * The one lane for CLI account changes from the main window, tray, Edge Dock
 * and Notch. The other surfaces paint synchronously, so it keeps the last state.
 * @param {{getService: () => Service, getQuotaSource: () => unknown,
 *   getLinkedAccounts: () => { accountEmail: string, enabled?: boolean }[],
 *   queueLimitInvalidation: (scope: {provider: string, source?: string, accountKey?: string}, reason: string,
 *     options?: {clear?: boolean, refresh?: boolean}) => Promise<unknown>,
 *   onChange?: (state: CliState) => void}} options
 */
function createCliAccounts({ getService, getQuotaSource, getLinkedAccounts, queueLimitInvalidation, onChange }) {
  /** @type {CliState} */
  let current = { ok: true, accounts: [], activeId: null, activeEmail: null, activeAccountKey: null };
  let changes = 0;

  const quotaSource = () => normalizeAntigravityQuotaSource(getQuotaSource());

  /** @param {Awaited<ReturnType<Service['state']>>} result */
  function remember(result) {
    // Without a saved account there is nothing to switch to.
    if (!('accounts' in result) || (!result.accounts.length && !current.accounts.length)) return;
    const { accounts, activeId, activeEmail, activeAccountKey } = result;
    /** @type {CliState} */
    const next = { ok: true, accounts, activeId, activeEmail, activeAccountKey };
    if (JSON.stringify(next) === JSON.stringify(current)) return;
    current = next;
    onChange?.(next);
  }

  async function state(savedOnly = false) {
    const seen = changes;
    const result = await getService().state(savedOnly);
    // A read that overlapped a change may describe the login before it.
    if (seen === changes) remember(result);
    return result;
  }

  // A failed change can still have stopped a quota check or taken effect.
  /** @template {Result} T @param {T} result */
  function publish(result) {
    changes++;
    if ('accounts' in result) {
      // Paused accounts lose their quota rows. The login in use keeps its row,
      // so a switch away from a paused account has to retire it too.
      const retired = result.accounts.filter(account => !account.enabled).map(account => account.accountKey);
      if (result.removedAccountKey) retired.push(result.removedAccountKey);
      for (const accountKey of retired) {
        if (accountKey === result.activeAccountKey) continue;
        void queueLimitInvalidation({ provider: 'antigravity', source: 'cli', accountKey },
          'cli-account-retired', { clear: true, refresh: false }).catch(() => {});
      }
      remember(result);
    } else void state(true);
    // Linked-account refreshes never read the CLI. Leave them running.
    if (antigravityReadsCli(quotaSource(), getLinkedAccounts())) {
      void queueLimitInvalidation({ provider: 'antigravity' }, 'system-account-switch').catch(() => {});
    }
    return result;
  }

  /** @param {string} id @param {() => ReturnType<Service['remove']>} change */
  async function changeSaved(id, change) {
    // A standalone CLI row can always be changed. On a shared row, Auto and
    // linked-only target OAuth. Match the ID against main's own inventory.
    if (quotaSource() !== 'cli' && getLinkedAccounts().some(account => accountId(account.accountEmail) === id)) {
      return { ok: false, errorCode: 'sourceChanged' };
    }
    return publish(await change());
  }

  return {
    current: () => current,
    /** Every login a menu can offer, the one in use included. */
    choices() {
      const { activeId, activeEmail, activeAccountKey } = current;
      const list = current.accounts.filter(account => account.enabled && account.id !== activeId)
        .map(({ id, accountEmail, accountKey }) => ({ id, email: accountEmail, accountKey }));
      // The login in use may not be saved yet. Switching away saves it first.
      if (activeId && activeEmail && activeAccountKey) list.push({ id: activeId, email: activeEmail, accountKey: activeAccountKey });
      return list;
    },
    state,
    /** @param {(url: string) => void} onUrl */
    async add(onUrl) {
      if (quotaSource() !== 'cli') return { ok: false, errorCode: 'sourceChanged' };
      return publish(await getService().addAccount(onUrl));
    },
    cancelLogin: () => getService().cancelLogin(),
    switchTo: async (/** @type {string} */ id) => publish(await getService().switchTo(id)),
    remove: (/** @type {string} */ id) => changeSaved(id, () => getService().remove(id)),
    setEnabled: (/** @type {string} */ id, /** @type {boolean} */ enabled) =>
      changeSaved(id, () => getService().setEnabled(id, enabled))
  };
}

module.exports = { createCliAccounts };
