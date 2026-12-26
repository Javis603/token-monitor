// @ts-check
'use strict';

const fs = require('node:fs');
const WINDOWS_RETRY_DELAYS_MS = [10, 25, 50];
const waitBuffer = new Int32Array(new SharedArrayBuffer(4));

/**
 * Atomically replace a file with a staged file in the same directory.
 * The caller must own the staged file through all rename attempts.
 * @param {string} staged
 * @param {string} target
 * @param {Pick<typeof fs, 'renameSync'>} [fsApi]
 */
function replaceFileSync(staged, target, fsApi = fs) {
  if (process.platform === 'win32') {
    // Windows can briefly deny replacement of an existing file. Retry only
    // the rename, leaving both the staged bytes and the old target in place.
    for (const delay of WINDOWS_RETRY_DELAYS_MS) {
      try {
        return fsApi.renameSync(staged, target);
      } catch (error) {
        const { code } = /** @type {NodeJS.ErrnoException} */ (error);
        if (code !== 'EPERM' && code !== 'EBUSY') throw error;
      }
      Atomics.wait(waitBuffer, 0, 0, delay);
    }
  }
  fsApi.renameSync(staged, target);
}

module.exports = { replaceFileSync };
