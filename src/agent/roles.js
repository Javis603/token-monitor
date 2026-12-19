'use strict';

const { tmCommand, tmArgs } = require('./command');
const fs = require('node:fs');
const path = require('node:path');
const { sharedDataDir, defaultDeviceId } = require('../shared/config');
const { saveSettings } = require('./settings');

const { switches, validPreferences, validDatabase, preferencesPrompt, defaultDatabase } = require('./preferences');
const roles = ['agent', 'hub', 'both'];
const rolePath = env => path.join(sharedDataDir({ env }), 'cli-config.json');

// Infer only for an unconfigured launcher. A secret and the template's
// persistence interval are shared or default values, not evidence of a role.
function inferRole(env, savedAgent, database = defaultDatabase(env)) {
  const agent = Boolean(savedAgent || env.TOKEN_MONITOR_HUB_URL?.trim());
  const explicitHub = [env.TOKEN_MONITOR_HOST, env.TOKEN_MONITOR_PORT, env.TOKEN_MONITOR_DATA_FILE]
    .some(value => value?.trim());
  const stat = explicitHub ? undefined : fs.statSync(database, { throwIfNoEntry: false });
  const hub = explicitHub || Boolean(stat?.isFile() && stat.size > 0);
  if (hub === agent) return null;
  return hub ? 'hub' : 'agent';
}

function readRole(env = process.env) {
  let data;
  try { data = fs.readFileSync(rolePath(env), 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let saved;
  try { saved = JSON.parse(data); } catch { /* never log the secret */ }
  if (saved?.version !== 1 || !roles.includes(saved.role) ||
      (saved.role !== 'agent' && !saved.hub) ||
      (saved.role === 'both' && (typeof saved.deviceId !== 'string' || !saved.deviceId.trim())) ||
      (saved.local !== undefined && !validPreferences(saved.local)) ||
      (saved.hub && ((saved.hub.dataFile !== undefined && !validDatabase(saved.hub.dataFile))
        || (saved.hub.syncSessionTitles !== undefined && typeof saved.hub.syncSessionTitles !== 'boolean')
        || !['127.0.0.1', '0.0.0.0'].includes(saved.hub.host)
        || !Number.isInteger(saved.hub.port) || saved.hub.port < 1 || saved.hub.port > 65535
        || typeof saved.hub.secret !== 'string'))) {
    throw new Error(`Invalid cli-config.json. Move it aside and run ${tmArgs} setup.`);
  }
  return saved;
}

async function hubConnection(ui, old) {
  const host = await ui.select({
    message: 'Who can connect?',
    initialValue: old?.host || '127.0.0.1',
    options: [
      { value: '127.0.0.1', label: 'This machine only' },
      { value: '0.0.0.0', label: 'Other devices', hint: 'All IPv4 interfaces · use a trusted network or HTTPS proxy' }
    ]
  });
  if (ui.isCancel(host)) return null;
  const defaultPort = String(old?.port || 17321);
  const port = await ui.text({ message: 'Hub port', defaultValue: defaultPort, placeholder: defaultPort,
    validate: v => /^\d+$/.test(v || defaultPort) && Number(v || defaultPort) > 0 && Number(v || defaultPort) <= 65535
      ? undefined : 'Enter a port from 1 to 65535.' });
  if (ui.isCancel(port)) return null;
  const local = host === '127.0.0.1';
  const savedSecret = old?.secret || '';
  const connection = { ...old, host, port: Number(port || defaultPort), secret: savedSecret };
  if (local && savedSecret) {
    const action = await ui.select({
      message: 'Hub secret',
      initialValue: 'keep',
      options: [
        { value: 'keep', label: 'Keep saved secret' },
        { value: 'replace', label: 'Replace saved secret' },
        { value: 'remove', label: 'Remove saved secret' }
      ]
    });
    if (ui.isCancel(action)) return null;
    if (action === 'keep') return connection;
    if (action === 'remove') return { ...connection, secret: '' };
  }

  const optional = local && !savedSecret;
  const keepOnBlank = !local && Boolean(savedSecret);
  let message = local ? 'New Hub secret' : 'Hub secret (required)';
  if (optional) message = 'Hub secret (optional, press Enter to skip)';
  if (keepOnBlank) message = 'Hub secret (Enter to keep saved secret)';
  const password = await ui.password({
    message,
    validate: value => value?.trim() || optional || keepOnBlank ? undefined : 'Enter a shared secret.'
  });
  if (ui.isCancel(password)) return null;
  return { ...connection, secret: password.trim() || (keepOnBlank ? savedSecret : '') };
}

async function configureRole(previous, agent, env = process.env, ui = require('@clack/prompts')) {
  const cancel = () => { ui.cancel('No changes saved.'); return false; };
  ui.intro(require('./brand').agentTitle() + '  Setup');
  const role = await ui.select({
    message: 'How would you like to use Token Monitor?',
    initialValue: previous?.role || 'agent',
    options: [
      { value: 'agent', label: 'Agent', hint: 'Sync this device to a Hub' },
      { value: 'hub', label: 'Hub', hint: 'Receive usage from other devices' },
      { value: 'both', label: 'Agent + Hub', hint: 'Host a Hub and track this device' }
    ]
  });
  if (ui.isCancel(role)) return cancel();
  const config = { ...previous, role };
  if (role === 'agent') {
    const { setup } = require('./setup');
    if (!await setup(require('./settings').settingsPath(env), agent, env, ui, false)) return false;
  } else {
    const old = previous?.hub;
    config.hub = await hubConnection(ui, old);
    if (!config.hub) return cancel();
    if (role === 'both') {
      const device = previous?.deviceId || agent?.deviceId || defaultDeviceId();
      const id = await ui.text({ message: 'Local device ID', defaultValue: device, placeholder: device,
        validate: v => (v || device).trim() ? undefined : 'Enter a device ID.' });
      if (ui.isCancel(id)) return cancel();
      config.deviceId = (id || device).trim();

      if (previous?.local) {
        config.local = { ...previous.local };
      } else {
        // Keep collection choices. The remote connection and title consent belong to the old Hub.
        config.local = { clients: agent?.clients };
        for (const [key] of switches) if (agent?.[key] !== undefined) config.local[key] = agent[key];
      }
      if (previous?.deviceId !== config.deviceId) config.local.syncSessionTitles = false;
      if (!await require('./setup').chooseTools(ui, config.local)) return cancel();
    }
    if (!await preferencesPrompt(ui, role === 'both' ? config.local : null, config.hub, env)) return cancel();
    const { host, secret } = config.hub;
    if (secret) ui.log.warn('Hub secret is stored in plain text in ' + rolePath(env));
    if (env.TOKEN_MONITOR_HOST || env.TOKEN_MONITOR_PORT || env.TOKEN_MONITOR_SECRET !== undefined) {
      ui.log.warn('Hub environment variables override saved values.');
    }
    const confirmed = await ui.confirm({ message: 'Save ' + (role === 'both' ? 'Agent + Hub' : 'Hub') + ' on ' + host + ':' + config.hub.port + '?' });
    if (ui.isCancel(confirmed) || !confirmed) return cancel();
  }
  saveSettings(rolePath(env), config);
  if (role !== 'agent') ui.outro(`Saved. Run ${tmCommand} to start.`);
  return true;
}

module.exports = { inferRole, readRole, configureRole, hubConnection, rolePath };
