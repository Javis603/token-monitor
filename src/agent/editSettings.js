'use strict';

const { tmCommand } = require('./command');
const { stripVTControlCharacters } = require('node:util');
const { agentTitle } = require('./brand');
const { inferRole, readRole, rolePath, hubConnection, configureRole } = require('./roles');
const { settingsPath, readSettings, saveSettings, saveAgentSettings } = require('./settings');
const { chooseTools, promptConnection } = require('./setup');
const { switches, titlesPrompt, databasePrompt } = require('./preferences');

async function editSettings(env = process.env, ui = require('@clack/prompts')) {
  let config = readRole(env);
  const remote = config?.role === 'hub' ? null : readSettings(settingsPath(env));
  const role = config?.role ?? inferRole(env, remote);
  if (!role || (role === 'agent' && !remote)) return configureRole(config, remote, env, ui);
  // Never copy an environment credential into the saved profile. Nothing is
  // written on inference or cancellation, only on an explicit save.
  if (!config && role === 'hub') {
    // Keep the requested default. The server restricts it to loopback
    // unless a secret is supplied at startup (including via --secret).
    config = { role, hub: { host: '0.0.0.0', port: 17321, secret: '' } };
  }
  const hub = role === 'agent' ? null : config.hub;
  if (role === 'both') config.local ??= { clients: remote?.clients };
  const agent = role === 'both' ? config.local : role === 'agent' ? remote : null;
  const identity = role === 'both' ? config : remote;
  const name = { agent: 'Agent', hub: 'Hub', both: 'Agent + Hub' }[role];
  const cancel = () => { ui.cancel('No changes saved.'); return false; };
  ui.intro(agentTitle() + '  Settings  /  ' + name);
  const overrides = ['SYNC_SESSION_TITLES', 'DATA_FILE', 'DEVICE_ID', 'CLIENTS', 'HUB_URL', 'SECRET', 'HOST', 'PORT',
    ...switches.map(s => s[3])].map(k => 'TOKEN_MONITOR_' + k).filter(k => env[k] !== undefined);
  if (overrides.length) ui.log.warn('Environment overrides saved settings: ' + overrides.join(', '));
  const state = value => value ? 'On' : 'Off';
  const features = switches.filter(([key]) => key !== 'wslScan' || process.platform === 'win32');
  let dirty = false;
  let focus;
  while (true) {
    const options = [];
    if (hub) {
      options.push({ value: 'network', label: 'Hub connection', hint: hub.host + ':' + hub.port },
        { value: 'receive', label: 'Allow title sync', hint: state(hub.syncSessionTitles) },
        { value: 'database', label: 'Hub database', hint: hub.dataFile || 'Default' });
    } else options.push({ value: 'destination', label: 'Hub connection', hint: remote.hubUrl });
    if (agent) {
      options.push({ value: 'device', label: 'Device ID', hint: identity.deviceId },
        { value: 'tools', label: 'AI tools', hint: agent.clients?.join(', ') || 'Default' },
        { value: 'share', label: 'Share session titles', hint: state(agent.syncSessionTitles) });
      for (const [key, label, fallback] of features) {
        options.push({ value: key, label, hint: state(agent[key] ?? fallback) });
      }
    }
    for (const option of options) {
      const value = stripVTControlCharacters(option.hint).replace(/\p{Cc}/gu, ' ');
      option.label = option.label.padEnd(26) + value;
      delete option.hint;
    }
    if (dirty) options.unshift({ value: 'save', label: 'Save changes' });
    options.push({ value: 'exit', label: dirty ? 'Discard changes' : 'Exit' });
    const key = await ui.select({ message: 'Edit settings', options, initialValue: focus, maxItems: 16 });
    if (ui.isCancel(key)) return cancel();
    if (key === 'exit') {
      ui.outro(dirty ? 'Changes discarded.' : 'No changes.');
      return true;
    }
    if (key === 'save') break;
    if (key === 'network') {
      const next = await hubConnection(ui, hub);
      if (!next) return cancel();
      Object.assign(hub, next);
    } else if (key === 'destination') {
      const next = await promptConnection(ui, remote);
      if (!next) return cancel();
      if (remote.hubUrl !== next.hubUrl) remote.syncSessionTitles = false;
      Object.assign(remote, next);
    } else if (key === 'device') {
      const id = await ui.text({ message: 'Device ID', defaultValue: identity.deviceId, placeholder: identity.deviceId,
        validate: v => (v || identity.deviceId).trim() ? undefined : 'Enter a device ID.' });
      if (ui.isCancel(id)) return cancel();
      const device = (id || identity.deviceId).trim();
      if (device !== identity.deviceId) agent.syncSessionTitles = false;
      identity.deviceId = device;
    } else if (key === 'tools') {
      if (!await chooseTools(ui, agent)) return cancel();
    } else if (key === 'database') {
      if (!await databasePrompt(ui, hub, env)) return cancel();
    } else if (key === 'receive' || key === 'share') {
      if (!await titlesPrompt(ui, key === 'receive' ? hub : agent, key === 'receive')) return cancel();
    } else {
      const [, , fallback] = features.find(([value]) => value === key);
      agent[key] = !(agent[key] ?? fallback);
    }
    dirty = true;
    focus = key;
  }
  if (role === 'agent') saveAgentSettings(settingsPath(env), remote);
  else saveSettings(rolePath(env), config);
  ui.outro(`Saved. Restart ${tmCommand} to apply changes.`);
  return true;
}

module.exports = { editSettings };
