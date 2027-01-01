// @ts-check
'use strict';

const { existsSync } = require('node:fs');
const path = require('node:path');
const { ensureEngine: defaultEnsureEngine } = require('./engine/ensure');
const { ensureWindowsDock: defaultEnsureWindowsDock } = require('./build-windows-dock');

/**
 * @param {{
 *   ensureEngine?: () => Promise<unknown>,
 *   ensureWindowsDock?: () => unknown,
 *   platform?: NodeJS.Platform
 * }} [options]
 */
async function prepareDev({
  ensureEngine = defaultEnsureEngine,
  ensureWindowsDock = defaultEnsureWindowsDock,
  platform = process.platform
} = {}) {
  await ensureEngine();
  if (platform === 'win32') ensureWindowsDock();
}

async function main() {
  if (existsSync(path.join(__dirname, '../.env'))) require('../src/shared/config').loadDotEnv();
  await prepareDev();
}

if (require.main === module) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

module.exports = { prepareDev };
