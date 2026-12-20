// @ts-check
'use strict';

const fs = require('node:fs');
const auth = require('../../../shared/providers/cursor/auth');
const { withCursorLifecycle } = require('../../../shared/providers/cursor/lifecycle');
const { writePrivateJsonAtomic } = require('../../../shared/credentialStore');

// One owner per Electron main process. Workers can report a changed login,
// but only an explicit settings action can start a new authorization.
/** @param {{home?: string, platform?: string, sqlite?: object, runSubcommand?: Function}} [options] */
function createCursorKeychain(options = {}) {
  const available = (options.platform ?? process.platform) === 'darwin';
  const file = auth.consentPath(options);
  /** @type {{ controller: AbortController, accountId?: string } | null} */
  let pending = null;

  function enabled() {
    return available && (pending ? !pending.controller.signal.aborted : Boolean(auth.keychainConsent(options)));
  }

  /** @param {string} [accountId] Only revoke the linked account on logout. */
  function disable(accountId) {
    if (!available) return;
    if (accountId && accountId !== (pending?.accountId ?? auth.keychainConsent(options)?.accountId)) return;
    pending?.controller.abort();
    fs.rmSync(file, { force: true });
  }

  async function refresh(explicit = false) {
    if (!available) return false;
    // The lifecycle queue waits for the cancelled subprocess to close.
    if (pending && !(explicit && pending.controller.signal.aborted)) return false;
    const controller = new AbortController();
    const { signal } = controller;
    // Revocation removed the consent file, but logout must still cancel a queued retry.
    const request = { controller, accountId: pending?.accountId ?? auth.keychainConsent(options)?.accountId };
    if (!explicit && !request.accountId) return false;
    pending = request;
    try {
      return await withCursorLifecycle(async () => {
        // A queued logout may have removed the saved account.
        const consent = auth.keychainConsent(options);
        if (!explicit && !consent) return false;
        const token = auth.readCursorDesktopAccessToken(options);
        if (!auth.isEncryptedCursorDesktopToken(token)) return false;
        const digest = auth.desktopDigest(token);
        if (consent?.digest === digest) return explicit;

        // Consume permission before prompting. Denial, timeout or a crash
        // must leave automatic retries off until the user opts in again.
        fs.rmSync(file, { force: true });
        const account = await auth.runCursorDesktopImport({ ...options, signal });
        if (signal.aborted || !account || auth.readCursorDesktopAccessToken(options) !== token) return false;
        writePrivateJsonAtomic(file, { accountId: account.id, createdAt: account.createdAt, digest });
        return true;
      }, { signal });
    } finally {
      if (pending === request) pending = null;
    }
  }

  return { available, enabled, disable, refresh };
}

module.exports = { createCursorKeychain };
