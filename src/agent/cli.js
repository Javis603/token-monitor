#!/usr/bin/env node
'use strict';

const { loadDotEnv, parseArgs } = require('../shared/config');
const { appVersion } = require('../shared/appVersion');
const { agentTitle } = require('./brand');
const { readSettings, resolveSettings, settingsPath } = require('./settings');

const { installed, withArgs } = require('./command');

const HELP = `Token Monitor${installed ? ' CLI' : ' Agent'}

Usage: ${withArgs} [command] [options]

${installed ? `  agent      Start the Agent dashboard (plain logs outside a terminal)
  hub        Start the standalone Hub (see tm hub --help)
  update     Update the CLI with npm (--check only checks)
` : ''}  setup      Configure the Hub, device and tracked tools in a terminal
  doctor     Check local sources, scanner and Hub access without uploading
  run        Continuously collect and sync (never prompts)
  once       Upload one snapshot and exit
  preview    Print one JSON snapshot without uploading
  --version  Print the version
  --help     Show this help

With no arguments in a terminal, open setup on first use, then the live
dashboard on subsequent runs. Use run for plain logs or a background service.
Quit the desktop app before run, once or preview. Setup and doctor can run alongside it.
Options: --hub URL, --device ID, --clients CSV, --once, --dry-run
For unattended use set TOKEN_MONITOR_HUB_URL and TOKEN_MONITOR_SECRET.
See ${installed ? 'the package README' : 'docs/headless-agent.md'} for configuration and service examples.`;

async function main(argv) {
  if (argv.includes('--version') || argv.includes('-v')) return console.log(appVersion());
  if (installed && argv[0] === 'update') return require('./update').updateCli(argv.slice(1));
  if (installed && argv[0] === 'hub') return require('./hubCli').startHub(argv.slice(1));
  const explicitAgent = installed && argv[0] === 'agent';
  if (explicitAgent) {
    if (argv[1] && !argv[1].startsWith('-')) throw new Error('Use tm --help to see available commands.');
    // The collector also reads process.argv for one-shot and TTY mode.
    process.argv.splice(2, 1);
    argv = argv.slice(1);
  }
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') return console.log(HELP);
  const command = argv[0]?.startsWith('--') ? undefined : argv[0];
  if (command && !['setup', 'doctor', 'run', 'once', 'preview'].includes(command)) {
    throw new Error('Unknown command. Run ' + withArgs + ' --help.');
  }
  // The legacy flag parser ignores stray positionals. Never let a misplaced
  // preview or doctor silently turn into a real upload.
  for (let i = command ? 1 : 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) throw new Error('Put the command before options. Run ' + withArgs + ' --help.');
    if (!argv[i].includes('=') && !argv[i + 1]?.startsWith('--') && !['--once', '--dry-run', '--dryRun'].includes(argv[i])) i++;
  }
  const interactive = process.stdin.isTTY && process.stdout.isTTY && !process.env.CI;
  if (command === 'setup' && (!interactive || argv.length > 1)) {
    throw new Error('Run setup in a terminal without options. For automation use environment variables.');
  }
  loadDotEnv();
  if (command === 'setup' || command === 'doctor' || (!argv.length && interactive)) {
    const file = settingsPath();
    const saved = readSettings(file);
    if (command === 'doctor') {
      const { doctor } = require('./diagnostics');
      return doctor(resolveSettings(parseArgs(argv), process.env, saved));
    }
    if (command === 'setup' || (!saved && !process.env.TOKEN_MONITOR_HUB_URL && !process.env.TOKEN_MONITOR_SECRET)) {
      if (installed && !explicitAgent && !command) {
        const ui = require('@clack/prompts');
        const role = await ui.select({
          message: 'What would you like to run?',
          options: [
            { value: 'agent', label: 'Agent', hint: 'Track this device and sync to a Hub' },
            { value: 'hub', label: 'Hub', hint: 'Receive usage. Run tm agent in another terminal to track this device too' }
          ]
        });
        if (ui.isCancel(role)) {
          process.exitCode = 130;
          return;
        }
        if (role === 'hub') return require('./hubCli').startHub([]);
      }
      const { setup } = require('./setup');
      if (!await setup(file, saved, process.env)) process.exitCode = 130;
      return;
    }
  }

  require('../shared/usage/collectorLock').claimCollector();
  // Only collection needs the pinned binary. Keep preview stdout machine-readable.
  const { ensureVendoredTokscale } = require('../../scripts/ensure-vendored-tokscale');
  const dashboard = !argv.length && interactive && process.env.TERM !== 'dumb';
  const preparing = dashboard && process.stdout.columns >= 40;
  if (preparing) process.stdout.write(agentTitle() + '  /  Preparing scanner…');
  const clearProgress = () => {
    if (preparing) {
      process.stdout.cursorTo(0);
      process.stdout.clearLine(0);
    }
  };
  const scanner = await ensureVendoredTokscale({
    log: dashboard ? () => {} : console.error,
    cacheDir: installed ? require('../shared/config').sharedDataDir() : undefined
  }).finally(clearProgress);
  if (installed && scanner.targetBinPath) {
    require('../shared/collector').useAgentScanner(scanner.targetBinPath);
  }
  require('./agent');
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    console.error((installed ? 'tm: ' : 'Agent: ') + error.message);
    process.exitCode = 1;
  });
}
