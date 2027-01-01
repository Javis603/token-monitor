'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '../..');

test('startup modules leave undici and markdown-it unloaded until they are used', () => {
  // A fresh process: this one may already hold either package.
  const script = `
    for (const file of [
      'src/shared/collector',
      'src/electron/networkProxy',
      'src/electron/leaderboard/index.mts',
      'src/electron/plugins/catalog'
    ]) require('./' + file);
    const { createMimoExchangeFetch } = require('./src/electron/providers/mimo/exchangeFetch');
    createMimoExchangeFetch({ session: {} });
    const { createOutboundFetch } = require('./src/shared/outboundFetch');
    createOutboundFetch({});
    const loaded = Object.keys(require.cache).map(file => file.replaceAll('\\\\', '/'));
    console.log(JSON.stringify(['undici', 'markdown-it'].filter(name => loaded.some(file => file.includes('/node_modules/' + name + '/')))));
  `;
  const output = execFileSync(process.execPath, ['-e', script], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  assert.deepEqual(JSON.parse(output), []);
});

test('main loads electron-updater only while configuring the updater', () => {
  const main = fs.readFileSync(path.join(root, 'src/electron/main.js'), 'utf8');
  const configure = main.slice(main.indexOf('function configureNativeAppUpdater() {'), main.indexOf('async function checkAppUpdateProvider() {'));
  assert.equal(main.split("require('electron-updater')").length, 2);
  assert.match(configure, /require\('electron-updater'\)/);
});
