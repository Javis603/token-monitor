'use strict';

const { defaultDeviceId } = require('../shared/config');
const { preferencesPrompt } = require('./preferences');
const { command, withArgs } = require('./command');
const { agentTitle } = require('./brand');
const { KNOWN_CLIENT_LIST, CLIENT_IDS, DEFAULT_CLIENT_IDS } = require('../shared/clientCatalog');
const { checkHub, detectedTools } = require('./diagnostics');
const { DEFAULT_HUB, normalizeHubUrl, saveAgentSettings } = require('./settings');

async function promptConnection(ui, saved) {
  let defaultUrl = saved?.hubUrl || DEFAULT_HUB;
  while (true) {
    const input = await ui.text({
      message: 'Hub URL',
      placeholder: defaultUrl, defaultValue: defaultUrl,
      validate: value => normalizeHubUrl((value || defaultUrl).trim()) ? undefined : 'Enter an HTTP(S) URL without credentials, query or fragment.'
    });
    if (ui.isCancel(input)) return null;
    const hubUrl = normalizeHubUrl(input.trim());
    if (hubUrl.startsWith('http://') && !['localhost', '127.0.0.1', '[::1]'].includes(new URL(hubUrl).hostname)) {
      const proceed = await ui.confirm({ message: 'HTTP sends the secret and usage unencrypted. Continue?', initialValue: false });
      if (ui.isCancel(proceed) || !proceed) return null;
    }
    const previous = saved?.hubUrl === hubUrl && saved.secret;
    const password = await ui.password({
      message: previous ? 'Shared secret (Enter to keep saved secret)' : 'Shared secret (leave empty for a local Hub without authentication)'
    });
    if (ui.isCancel(password)) return null;
    const secret = password.trim() || previous || '';
    const progress = ui.spinner();
    progress.start('Checking Hub access');
    try {
      await checkHub({ hubUrl, secret });
      progress.stop('Hub access verified');
    } catch (error) {
      progress.stop(error.message, 1);
      const retry = await ui.confirm({ message: 'Edit connection details and retry?' });
      if (ui.isCancel(retry) || !retry) return null;
      defaultUrl = hubUrl;
      continue;
    }
    return { hubUrl, secret };
  }
}

async function chooseTools(ui, saved) {
  const detected = detectedTools(CLIENT_IDS.join(','));
  ui.log.info('Local sources: ' + (detected.join(', ') || 'none detected yet'));
  const mode = await ui.select({
    message: 'Which AI tools should this device track?',
    initialValue: saved?.clients ? 'custom' : 'default',
    options: [
      { value: 'default', label: 'Default tools', hint: 'includes future defaults' },
      { value: 'custom', label: 'Choose tools' }
    ]
  });
  if (ui.isCancel(mode)) return false;
  let clients;
  if (mode === 'custom') {
    clients = await ui.multiselect({
      message: 'Select tools', required: true, maxItems: 10,
      initialValues: saved?.clients || [],
      options: KNOWN_CLIENT_LIST.map(({ id, label }) => ({
        value: id, label, hint: detected.includes(label) ? 'detected' : undefined
      }))
    });
    if (ui.isCancel(clients)) return false;
  }
  saved.clients = clients;
  return true;
}

async function setup(file, saved, env, ui = require('@clack/prompts'), showTitle = true) {
  if (showTitle) ui.intro(agentTitle() + '  Agent setup');
  const overrides = ['HUB_URL', 'SECRET', 'DEVICE_ID', 'CLIENTS']
    .map(key => 'TOKEN_MONITOR_' + key)
    .filter(key => env[key] || (['TOKEN_MONITOR_CLIENTS', 'TOKEN_MONITOR_SECRET'].includes(key) && env[key] !== undefined));
  if (overrides.length) {
    ui.log.warn(`Environment or .env overrides take priority when running: ${overrides.join(', ')}. Setup only tests and saves the values entered here.`);
  }
  const cancel = () => {
    ui.cancel('No changes saved.');
    return false;
  };
  const connection = await promptConnection(ui, saved);
  if (!connection) return cancel();
  const { hubUrl, secret } = connection;
  const device = saved?.deviceId || defaultDeviceId();
  const deviceId = await ui.text({
    message: 'Unique device ID', placeholder: device, defaultValue: device,
    validate: value => (value || device).trim() ? undefined : 'Enter a device ID.'
  });
  if (ui.isCancel(deviceId)) return cancel();
  const draft = { ...saved, hubUrl, secret, deviceId: deviceId.trim() };
  if (saved?.hubUrl !== hubUrl || saved?.deviceId !== draft.deviceId) draft.syncSessionTitles = false;
  if (!await chooseTools(ui, draft) || !await preferencesPrompt(ui, draft, null, env)) return cancel();
  const { clients } = draft;
  ui.note([hubUrl, deviceId.trim(), clients ? clients.join(', ') : `Default tools (${DEFAULT_CLIENT_IDS.length})`,
    'Share titles: ' + (draft.syncSessionTitles ? 'On' : 'Off'), file, 'The shared secret is stored in plain text. Keep this file private.'].join('\n'), 'Review settings');
  const confirmed = await ui.confirm({ message: 'Save Agent settings?' });
  if (ui.isCancel(confirmed) || !confirmed) return cancel();
  saveAgentSettings(file, draft);
  ui.outro(`Saved. Run ${command} to open the dashboard and sync, or ${withArgs} preview to inspect usage without uploading.`);
  return true;
}

module.exports = { setup, promptConnection, chooseTools };
