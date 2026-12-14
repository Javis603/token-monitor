// @ts-check
'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readRegularFileNoFollow, writePrivateJsonAtomic } = require('../../../shared/credentialStore');

const MAX_BYTES = 64 * 1024;
const KEYRING_FALLBACK_MS = 60 * 60 * 1000;
const MAC_PREFIX = 'go-keyring-base64:';
const WINDOWS_TARGET = 'gemini:antigravity';

/** @param {string} code */
function credentialError(code) {
  return Object.assign(new Error(code), { code });
}

/** @param {unknown} value */
function parseCliCredential(value) {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value) > MAX_BYTES) return null;
  try {
    const data = JSON.parse(value);
    const token = data?.token ?? data;
    if ((data.auth_method && data.auth_method !== 'consumer')
      || typeof token?.access_token !== 'string' || !token.access_token
      || typeof token.refresh_token !== 'string' || !token.refresh_token) return null;
    const idToken = data.id_token || token.id_token;
    const claims = !data.id_token_email && typeof idToken === 'string' && idToken.includes('.')
      ? JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8')) : null;
    const rawEmail = data.id_token_email || (claims?.email_verified === true ? claims.email : '');
    const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
    if (!/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 254) return null;
    return { contents: value, email };
  } catch (_) {
    return null;
  }
}

/** @param {string} file @param {string[]} args @param {string} [input] @param {number} [missing] */
function runStoreCommand(file, args, input, missing) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { timeout: 4000, maxBuffer: MAX_BYTES, windowsHide: true }, (error, stdout) => {
      if (error && (missing === undefined || error.code !== missing)) {
        reject(credentialError('cliStoreUnavailable'));
      } else {
        resolve(error ? null : stdout.trimEnd());
      }
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

function macKeyring() {
  return {
    async read() {
      const result = await runStoreCommand('/usr/bin/security', ['find-generic-password', '-s', 'gemini', '-a', 'antigravity', '-w'], undefined, 44);
      if (result?.startsWith('go-keyring-encoded:')) return Buffer.from(result.slice(19), 'hex').toString('utf8');
      return result?.startsWith(MAC_PREFIX) ? Buffer.from(result.slice(MAC_PREFIX.length), 'base64').toString('utf8') : result;
    },
    async write(/** @type {string} */ contents) {
      const encoded = Buffer.from(contents, 'utf8').toString('base64');
      // Interactive input keeps the credential out of the process arguments.
      const command = `add-generic-password -U -s gemini -a antigravity -w ${MAC_PREFIX}${encoded}\n`;
      // security -i reads bounded lines. A truncated update loses the login.
      if (Buffer.byteLength(command) >= 4096) throw credentialError('cliStoreUnavailable');
      await runStoreCommand('/usr/bin/security', ['-i'], command);
    }
  };
}

function windowsKeyring() {
  const koffi = require('koffi');
  const advapi = koffi.load('advapi32.dll');
  const kernel = koffi.load('kernel32.dll');
  const credential = koffi.struct('AntigravityCredentialW', {
    Flags: 'uint32_t', Type: 'uint32_t', TargetName: 'str16', Comment: 'str16',
    LastWritten: koffi.array('uint32_t', 2), CredentialBlobSize: 'uint32_t', CredentialBlob: 'void *',
    Persist: 'uint32_t', AttributeCount: 'uint32_t', Attributes: 'void *', TargetAlias: 'str16', UserName: 'str16'
  });
  const read = advapi.func('bool CredReadW(const char16_t *, uint32_t, uint32_t, _Out_ AntigravityCredentialW **)');
  const write = advapi.func('bool CredWriteW(const AntigravityCredentialW *, uint32_t)');
  const free = advapi.func('void CredFree(void *)');
  const lastError = kernel.func('uint32_t GetLastError()');
  return {
    read() {
      const result = [null];
      if (!read(WINDOWS_TARGET, 1, 0, result)) {
        if (lastError() === 1168) return null;
        throw credentialError('cliStoreUnavailable');
      }
      try {
        const { CredentialBlob, CredentialBlobSize } = koffi.decode(result[0], credential);
        if (!CredentialBlob || !CredentialBlobSize || CredentialBlobSize > 2560) throw credentialError('cliStoreUnavailable');
        return Buffer.from(koffi.decode(CredentialBlob, 'uint8_t', CredentialBlobSize)).toString('utf8');
      } finally {
        free(result[0]);
      }
    },
    write(/** @type {string} */ contents) {
      const bytes = Buffer.from(contents, 'utf8');
      if (bytes.length > 2560) throw credentialError('cliStoreUnavailable');
      if (!write({ Type: 1, TargetName: WINDOWS_TARGET, CredentialBlobSize: bytes.length,
        CredentialBlob: bytes, Persist: 2, UserName: 'antigravity' }, 0)) throw credentialError('cliStoreUnavailable');
    }
  };
}

/** @typedef {{read: () => string | null | Promise<string | null>, write: (contents: string) => void | Promise<void>}} CredentialBackend */
/** @typedef {{backend: CredentialBackend, contents: string | null}} LiveCredential */

/** @param {{home?: string, platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, keyring?: CredentialBackend}} [options] */
function createCliCredentialStore({ home = os.homedir(), platform = process.platform, env = process.env, keyring } = {}) {
  const base = path.join(home, '.gemini', 'antigravity-cli');
  const file = path.join(base, 'antigravity-oauth-token');
  const marker = path.join(base, 'cache', 'antigravity-keyring-unavailable');
  const forcedFile = /^(1|true)$/i.test(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE || '')
    || Boolean(env.SSH_TTY || env.SSH_CLIENT || env.SSH_CONNECTION || env.WSL_DISTRO_NAME || env.WSL_INTEROP)
    || (platform === 'linux' && !env.DBUS_SESSION_BUS_ADDRESS && !fs.existsSync(`/run/user/${process.getuid?.()}/bus`));
  const fileBackend = {
    read() {
      try {
        return readRegularFileNoFollow(file, { maxBytes: MAX_BYTES, encoding: 'utf8' });
      } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return null;
        throw credentialError('cliStoreUnavailable');
      }
    },
    write(/** @type {string} */ contents) {
      writePrivateJsonAtomic(file, JSON.parse(contents));
    }
  };

  function assertKeyringAvailable() {
    const fallback = fs.statSync(marker, { throwIfNoEntry: false });
    // agy retries the keyring after its one-hour fallback cooldown.
    if (fallback && Date.now() - fallback.mtimeMs < KEYRING_FALLBACK_MS) {
      throw credentialError('cliStoreUnavailable');
    }
  }

  async function read() {
    if (!forcedFile) {
      assertKeyringAvailable();
      keyring ??= platform === 'darwin' ? macKeyring() : platform === 'win32' ? windowsKeyring()
        : require('./linuxKeyring').createLinuxKeyring('antigravity');
      const contents = await keyring.read();
      assertKeyringAvailable();
      if (contents !== null) return { backend: keyring, contents };
      const fallback = fileBackend.read();
      return fallback === null ? { backend: keyring, contents: null } : { backend: fileBackend, contents: fallback };
    }
    return { backend: fileBackend, contents: fileBackend.read() };
  }

  return {
    read,
    async replace(/** @type {LiveCredential} */ expected, /** @type {string} */ contents) {
      const current = await read();
      if (current.backend !== expected.backend || current.contents !== expected.contents) {
        throw credentialError('cliLoginChanged');
      }
      await current.backend.write(contents);
    }
  };
}

module.exports = { createCliCredentialStore, parseCliCredential, credentialError };
