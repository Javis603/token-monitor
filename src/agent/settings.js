'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { defaultDeviceId, sharedDataDir } = require('../shared/config');
const { replaceFileSync } = require('../shared/replaceFile');
const { validPreferences, switches } = require('./preferences');

const DEFAULT_HUB = 'http://127.0.0.1:17321';

function settingsPath(env = process.env) {
  return path.join(sharedDataDir({ env }), 'agent-config.json');
}

function normalizeHubUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[?#\s\\]/.test(value)) return null;
  const url = URL.parse(value);
  if (!url || url.username || url.password) return null;
  return url.href.replace(/\/+$/, '');
}

function readSettings(file) {
  let data;
  try {
    data = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let saved;
  // JSON syntax errors may include the offending secret.
  try { saved = JSON.parse(data); } catch { /* reject below */ }
  if (!saved || saved.version !== 1 || !normalizeHubUrl(saved.hubUrl)
      || typeof saved.secret !== 'string' || typeof saved.deviceId !== 'string' || !saved.deviceId.trim()
      || !validPreferences(saved)) {
    throw new Error(`Invalid agent settings in ${file}. Move the file aside and run setup again.`);
  }
  return saved;
}

function saveSettings(file, settings, rename = fs.renameSync) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // Commit the destination and its credential together, including on reconfiguration.
  const temp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(temp, JSON.stringify({ version: 1, ...settings }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    rename(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function saveAgentSettings(file, settings) {
  saveSettings(file, settings, replaceFileSync);
}

function resolveSettings(args, env, saved = readSettings(settingsPath(env))) {
  const explicitHub = args.hub || args.hubUrl || env.TOKEN_MONITOR_HUB_URL;
  const hubUrl = String(explicitHub || saved?.hubUrl || DEFAULT_HUB).replace(/\/+$/, '');
  // Never forward a saved credential to a different destination, including a different path.
  const sameHub = saved && normalizeHubUrl(hubUrl) === normalizeHubUrl(saved.hubUrl);
  const secret = String(args.secret ?? env.TOKEN_MONITOR_SECRET ?? (sameHub ? saved.secret : '')).trim();
  const deviceId = String(args.device || args.deviceId || env.TOKEN_MONITOR_DEVICE_ID || saved?.deviceId || defaultDeviceId());
  const clients = args.clients ?? env.TOKEN_MONITOR_CLIENTS;
  const preferences = {};
  for (const [key] of switches) if (saved?.[key] !== undefined) preferences[key] = saved[key];
  if (sameHub && saved.deviceId === deviceId && saved.syncSessionTitles === true) preferences.syncSessionTitles = true;
  return { hubUrl, secret, deviceId, clients, ...(Object.keys(preferences).length && { preferences }),
    selectedClients: clients === undefined ? saved?.clients : undefined };
}

module.exports = { DEFAULT_HUB, normalizeHubUrl, settingsPath, readSettings, saveSettings, saveAgentSettings, resolveSettings };
