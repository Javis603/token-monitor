// @ts-check
'use strict';

const fs = require('node:fs');
const { engineHash } = require('./identity');
const { createRegistry, LookupDenied } = require('./oci');

/**
 * @param {ReturnType<typeof createRegistry>} registry
 * @param {string} hash
 * @param {{requireExisting?: boolean, deferDenied?: boolean, key?: import('node:crypto').KeyObject}} [options]
 */
async function checkPublished(registry, hash, { requireExisting, deferDenied, key } = {}) {
  try {
    const exists = await registry.checkPublished(hash, key);
    if (!exists && requireExisting) throw new Error('Missing GHCR package for engine-' + hash);
    return String(exists);
  } catch (error) {
    if (!requireExisting && deferDenied && error instanceof LookupDenied) {
      console.warn('Read-only lookup denied. The publisher must recheck with package write access.');
      return 'unknown';
    }
    throw error;
  }
}

async function main() {
  const { GITHUB_TOKEN: token, GITHUB_ACTOR, GITHUB_OUTPUT, GITHUB_REPOSITORY: repository } = process.env;
  if (!repository || (process.env.GITHUB_ACTIONS && !token)) throw new Error('Missing engine workflow environment');
  const registry = createRegistry({ repository, token, actor: token ? GITHUB_ACTOR : undefined,
    push: process.argv.includes('--push-scope') });
  const hash = engineHash();
  const exists = await checkPublished(registry, hash, {
    requireExisting: process.argv.includes('--require-existing'),
    deferDenied: process.argv.includes('--defer-denied')
  });
  const result = `hash=${hash}\nexists=${exists}\n`;
  if (GITHUB_OUTPUT) fs.appendFileSync(GITHUB_OUTPUT, result);
  else process.stdout.write(result);
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { checkPublished };
