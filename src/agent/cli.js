#!/usr/bin/env node
'use strict';

const { loadDotEnv, parseArgs } = require('../shared/config');
const { appVersion } = require('../shared/appVersion');
const { agentTitle } = require('./brand');
const { readSettings, resolveSettings, settingsPath } = require('./settings');

const { installed, withArgs: agentArgs, tmArgs } = require('./command');

async function main(argv, fullCli) {
  const withArgs = fullCli ? tmArgs : agentArgs;
  const HELP = `Token Monitor${fullCli ? ' CLI' : ' Agent'}

Usage: ${withArgs} [command] [options]

${fullCli ? `  agent      Start the Agent dashboard (plain logs outside a terminal)
  hub        Start the standalone Hub (see ${withArgs} hub --help)
  settings   Edit individual settings for the saved role
` : ''}${installed ? `  update     Update the CLI with npm (--check only checks)
` : ''}  setup      ${fullCli ? 'Choose the default role and configure it' : 'Configure the Agent'} in a terminal
  doctor     Check local sources, scanner and Hub access without uploading
  run        Continuously collect and sync (never prompts)
  once       Upload one snapshot and exit
  preview    Print one JSON snapshot without uploading
  version    Print the version (also --version or -v)
  --help     Show this help

${fullCli ? 'With no arguments, use the saved role or infer it from an unambiguous configuration.' : 'With no arguments, start the Agent.'}
In a terminal, setup opens when needed. Use run for plain logs or a background service.
Quit the desktop app before run, once or preview. Setup and doctor can run alongside it.
Options: --hub URL, --device ID, --clients CSV, --watch true|false, --sync-session-titles true|false, --once, --dry-run
For unattended use set TOKEN_MONITOR_HUB_URL and TOKEN_MONITOR_SECRET.
See ${installed ? 'the package README' : 'docs/headless-agent.md'} for configuration and service examples.`;

  if ((argv.length === 1 && argv[0] === 'version') || argv.includes('--version') || argv.includes('-v')) {
    return console.log(appVersion());
  }
  if (fullCli && argv[0] === 'settings' && !argv.includes('--help') && !argv.includes('-h')) {
    if (argv.length !== 1 || !process.stdin.isTTY || !process.stdout.isTTY || process.env.CI) {
      throw new Error(`Run ${withArgs} settings in a terminal without options.`);
    }
    loadDotEnv();
    if (!await require('./editSettings').editSettings()) process.exitCode = 130;
    return;
  }
  if (installed && argv[0] === 'update') return require('./update').updateCli(argv.slice(1));
  if (fullCli && argv[0] === 'hub') return require('./hubCli').startHub(argv.slice(1));
  const explicitAgent = fullCli && argv[0] === 'agent';
  if (explicitAgent) {
    if (argv[1] && !argv[1].startsWith('-')) throw new Error(`Use ${withArgs} --help to see available commands.`);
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
  const booleanOptions = new Set([
    'watch', 'limits', 'limitsEnabled', 'history', 'historyEnabled', 'syncSessionTitles', 'sync-session-titles',
    'projects', 'projectsEnabled', 'sessionArchive', 'sessionUsageArchiveEnabled', 'wslScan', 'wslScanEnabled',
    'opencode-local-limits', 'opencodeLocalLimits', 'opencodeLocalLimitsEnabled',
    'opencode-ambient', 'opencodeAmbient', 'opencodeAmbientEnabled'
  ]);
  const valueOptions = new Set([
    'hub', 'hubUrl', 'device', 'deviceId', 'secret', 'clients', 'interval', 'intervalMs',
    'watchDebounceMs', 'since', 'allTimeSince', 'timeoutMs', 'allTimeTimeoutMs',
    'limitProviders', 'limitsRefreshMs', 'limitsRefreshMode'
  ]);
  for (let i = command ? 1 : 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) throw new Error('Put the command before options. Run ' + withArgs + ' --help.');
    const [key, inline] = argv[i].slice(2).split(/=(.*)/s);
    if (['once', 'dry-run', 'dryRun'].includes(key)) continue;
    if (!valueOptions.has(key) && !booleanOptions.has(key)) {
      throw new Error('Unknown option --' + key + '. Run ' + withArgs + ' --help.');
    }
    const value = inline ?? (argv[i + 1]?.startsWith('--') ? undefined : argv[i + 1]);
    // parseArgs turns a missing or empty separate operand into true. An
    // explicit --secret= or --clients= can still clear a saved setting.
    if (valueOptions.has(key) && !value && !(inline === '' && ['secret', 'clients', 'limitProviders'].includes(key))) {
      throw new Error('Expected a value for --' + key + '. Run ' + withArgs + ' --help.');
    }
    if (booleanOptions.has(key) && value !== undefined && !/^(0|1|true|false|on|off|yes|no)$/i.test(value.trim())) {
      throw new Error('Expected a boolean for --' + key + '. Put the command before options.');
    }
    if (inline === undefined && value !== undefined) i++;
  }
  const interactive = process.stdin.isTTY && process.stdout.isTTY && !process.env.CI;
  if (command === 'setup' && (!interactive || argv.length > 1)) {
    throw new Error('Run setup in a terminal without options. For automation use environment variables.');
  }
  loadDotEnv();
  let localDevice;
  if (command === 'setup' || command === 'doctor' || (!argv.length && (interactive || fullCli))) {
    const roles = fullCli && !explicitAgent && command !== 'doctor' ? require('./roles') : null;
    const config = roles?.readRole();
    if (!argv.length && config?.role === 'hub') return require('./hubCli').startHub([]);
    const file = settingsPath();
    const saved = readSettings(file);
    if (command === 'doctor') {
      const { doctor } = require('./diagnostics');
      return doctor(resolveSettings(parseArgs(argv), process.env, saved));
    }
    const needsSetup = !saved && !process.env.TOKEN_MONITOR_HUB_URL && !process.env.TOKEN_MONITOR_SECRET;
    if (roles) {
      const role = command === 'setup' ? null : config?.role ?? roles.inferRole(process.env, saved);
      if (role === 'hub') return require('./hubCli').startHub([]);
      if (!role) {
        if (!interactive) throw new Error(`Choose a role with ${withArgs} setup or specify agent or hub.`);
        if (!await roles.configureRole(config, saved)) process.exitCode = 130;
        return;
      }
      if (config?.role === 'both') localDevice = config.deviceId;
    }
    if (!localDevice && (command === 'setup' || (interactive && needsSetup))) {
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
  if (localDevice) await require('./hubCli').startHub([], localDevice);
  try { require('./agent'); } catch (error) {
    if (localDevice) await require('./hubCli').getCombined().info.hub.stop();
    throw error;
  }
}

function run({ fullCli }) {
  main(process.argv.slice(2), fullCli).catch(error => {
    console.error((fullCli ? 'tm: ' : 'Agent: ') + error.message);
    process.exitCode = 1;
  });
}

if (require.main === module) run({ fullCli: installed });
module.exports = { run };
