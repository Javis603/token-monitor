'use strict';

const { installed, tmArgs } = require('./command');
const { loadDotEnv } = require('../shared/config');
const { defaultDatabase } = require('./preferences');

let combined;

async function startHub(argv, localDevice) {
  const checkoutHub = require.main === module;
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(`Usage: ${checkoutHub ? 'npm run hub --' : tmArgs + ' hub'} [--host HOST] [--port PORT] [--dataFile PATH] [--plain]

Start the standalone Hub without scanning this device.
Without TOKEN_MONITOR_SECRET the Hub listens on localhost only.
Default port: 17321. Default database: ${installed ? 'hub/devices.sqlite in the Token Monitor data directory' : 'data/devices.sqlite in this checkout'}.
Options: --persistIntervalMs MS, --staleAfterMs MS, --sync-session-titles true|false`);
    return;
  }
  // Reject unknown flags and missing values so a missing secret cannot
  // become a literal "true" credential.
  const options = {
    plain: { type: 'boolean' }, host: { type: 'string' }, port: { type: 'string' }, dataFile: { type: 'string' },
    secret: { type: 'string' }, persistIntervalMs: { type: 'string' }, staleAfterMs: { type: 'string' },
    syncSessionTitles: { type: 'string' }, 'sync-session-titles': { type: 'string' }
  };
  // Keep the checkout Hub's legacy flags (including bare --sync-session-titles).
  if (checkoutHub) {
    argv = argv.map((arg, i) => ['--sync-session-titles', '--syncSessionTitles'].includes(arg)
      && (!argv[i + 1] || argv[i + 1].startsWith('--')) ? arg + '=true' : arg);
  }
  const { values } = require('node:util').parseArgs({ args: argv, options });
  loadDotEnv();
  const { runStandalone, standaloneOptions, createHub } = require('../hub/server');
  const config = checkoutHub ? null : require('./roles').readRole();
  const saved = config?.hub;
  const file = saved?.dataFile || defaultDatabase(process.env);
  const args = {
    host: process.env.TOKEN_MONITOR_HOST || saved?.host,
    port: process.env.TOKEN_MONITOR_PORT || saved?.port,
    secret: process.env.TOKEN_MONITOR_SECRET ?? saved?.secret,
    ...values,
    syncSessionTitles: values.syncSessionTitles ?? values['sync-session-titles']
      ?? process.env.TOKEN_MONITOR_SYNC_SESSION_TITLES ?? saved?.syncSessionTitles
  };
  const interactive = process.stdin.isTTY && process.stdout.isTTY && !process.env.CI && process.env.TERM !== 'dumb';
  if (!localDevice && (values.plain || !interactive)) return runStandalone(args, file);
  const opts = standaloneOptions(args, file);
  if (localDevice && !['127.0.0.1', '0.0.0.0', 'localhost', '::', '::1'].includes(opts.host)) {
    throw new Error('Agent + Hub needs a loopback or wildcard host. Check TOKEN_MONITOR_HOST.');
  }
  const hub = createHub(opts);
  try {
    await hub.start();
    const address = hub.server.address();
    const host = address.family === 'IPv6' ? '[::1]' : '127.0.0.1';
    const info = { hub, port: address.port, authenticated: Boolean(opts.secret), device: localDevice };
    if (localDevice) {
      combined = { info, local: config?.local, hubUrl: 'http://' + host + ':' + address.port, secret: opts.secret };
      return;
    }
    const { startHubDashboard } = await import('./dashboard.mjs');
    const view = startHubDashboard(info, quit);
    if (installed) require('./update').watchUpdates(view.updateAvailable);
    let stopping = false;
    function quit() {
      if (stopping) return;
      stopping = true;
      view.close();
      hub.stop().catch(error => { console.error(error.message); process.exitCode = 1; });
    }
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, quit);
  } catch (error) {
    await hub.stop();
    throw error;
  }
}

if (require.main === module) {
  startHub(process.argv.slice(2)).catch(error => {
    console.error('Hub failed to start:', error.message);
    process.exitCode = 1;
  });
}

module.exports = { startHub, getCombined: () => combined };
