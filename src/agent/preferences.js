'use strict';

const path = require('node:path');
const { installed } = require('./command');
const { sharedDataDir, projectRoot } = require('../shared/config');
const { CLIENT_IDS } = require('../shared/clientCatalog');

const switches = [
  ['watch', 'Watch for file changes', true, 'WATCH'],
  ['limits', 'Collect usage limits', true, 'LIMITS_ENABLED'],
  ['history', 'Usage history', true, 'HISTORY_ENABLED'],
  ['projects', 'Project statistics', true, 'PROJECTS_ENABLED'],
  ['sessionArchive', 'Session usage archive', true, 'SESSION_USAGE_ARCHIVE_ENABLED'],
  ['wslScan', 'Scan WSL from Windows', false, 'WSL_SCAN']
];

function validPreferences(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && [...switches.map(([key]) => key), 'syncSessionTitles'].every(key =>
      value[key] === undefined || typeof value[key] === 'boolean')
    && (value.clients === undefined || (Array.isArray(value.clients) && value.clients.length > 0
      && value.clients.every(id => CLIENT_IDS.includes(id))));
}

function validDatabase(file) {
  return typeof file === 'string' && path.isAbsolute(file) && file.endsWith('.sqlite') && !file.includes('\0');
}

function defaultDatabase(env) {
  if (!installed) return path.join(projectRoot(), 'data', 'devices.sqlite');
  return path.join(sharedDataDir({ env }), 'hub', 'devices.sqlite');
}

async function databasePrompt(ui, hub, env) {
  const fallback = defaultDatabase(env);
  ui.log.info('Use the full path to an existing or new .sqlite file. Stop the previous Hub first. No data is copied.');
  const value = await ui.text({ message: 'Hub database', defaultValue: hub.dataFile || fallback,
    placeholder: hub.dataFile || fallback,
    validate: v => !v || validDatabase(v.trim()) ? undefined : 'Enter an absolute path ending in .sqlite.' });
  if (ui.isCancel(value)) return false;
  const file = value.trim() || hub.dataFile || fallback;
  if (file === fallback) delete hub.dataFile;
  else hub.dataFile = file;
  return true;
}

async function titlesPrompt(ui, target, server) {
  const enabled = await ui.confirm({
    message: server ? 'Allow devices to sync session titles?' : 'Share this device’s session titles with the Hub?',
    initialValue: target.syncSessionTitles ?? false
  });
  if (ui.isCancel(enabled)) return false;
  target.syncSessionTitles = enabled;
  return true;
}

async function preferencesPrompt(ui, agent, hub, env) {
  if (env.TOKEN_MONITOR_SYNC_SESSION_TITLES !== undefined) {
    ui.log.warn('TOKEN_MONITOR_SYNC_SESSION_TITLES overrides the saved title choices.');
  }
  if (hub && env.TOKEN_MONITOR_DATA_FILE) ui.log.warn('TOKEN_MONITOR_DATA_FILE overrides the saved database.');
  if (hub && !await titlesPrompt(ui, hub, true)) return false;
  if (agent && !await titlesPrompt(ui, agent, false)) return false;
  const advanced = await ui.confirm({ message: 'Configure advanced settings?', initialValue: false });
  if (ui.isCancel(advanced)) return false;
  if (!advanced) return true;
  if (agent) {
    const options = switches.filter(([key]) => key !== 'wslScan' || process.platform === 'win32');
    const selected = await ui.multiselect({
      message: 'Agent features', required: false,
      options: options.map(([value, label]) => ({ value, label })),
      initialValues: options.filter(([key, , fallback]) => agent[key] ?? fallback).map(([key]) => key)
    });
    if (ui.isCancel(selected)) return false;
    for (const [key] of options) agent[key] = selected.includes(key);
  }
  return !hub || databasePrompt(ui, hub, env);
}

module.exports = { switches, validPreferences, validDatabase, defaultDatabase, databasePrompt, titlesPrompt, preferencesPrompt };
