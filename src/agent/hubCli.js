'use strict';

const path = require('node:path');
const { sharedDataDir } = require('../shared/config');

function startHub(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(`Usage: tm hub [--host HOST] [--port PORT] [--dataFile PATH]

Start the standalone Hub without scanning this device.
Without TOKEN_MONITOR_SECRET the Hub listens on localhost only.
Default port: 17321. Default database: hub/devices.sqlite in the Token Monitor data directory.
Options: --persistIntervalMs MS, --staleAfterMs MS, --sync-session-titles true|false`);
    return;
  }
  // Reject unknown flags and missing values so a missing secret cannot
  // become a literal "true" credential.
  const options = {
    host: { type: 'string' }, port: { type: 'string' }, dataFile: { type: 'string' },
    secret: { type: 'string' }, persistIntervalMs: { type: 'string' }, staleAfterMs: { type: 'string' },
    syncSessionTitles: { type: 'string' }, 'sync-session-titles': { type: 'string' }
  };
  const { values } = require('node:util').parseArgs({ args: argv, options });
  require('../hub/server').runStandalone(values, path.join(sharedDataDir(), 'hub', 'devices.sqlite'));
}

module.exports = { startHub };
