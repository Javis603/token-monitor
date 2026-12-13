'use strict';

const { execFileSync } = require('node:child_process');
const { clientSourceChecks } = require('../shared/clientSourceObservations');
const { CLIENT_LABELS } = require('../shared/clientCatalog');
const { clientsCsvForSetting } = require('../shared/clientTracking');
const { seedAgentClients } = require('./seedClients');
const { normalizeHubUrl } = require('./settings');

function detectedTools(csv) {
  return Object.entries(clientSourceChecks(csv))
    .filter(([, checks]) => checks.some(check => check.exists))
    .map(([id]) => CLIENT_LABELS[id] || id);
}

async function checkHub({ hubUrl, secret }) {
  const base = normalizeHubUrl(hubUrl);
  if (!base) throw new Error('Use an HTTP(S) Hub URL without credentials, query or fragment.');
  const options = { signal: AbortSignal.timeout(10000), redirect: 'error' };
  try {
    const health = await fetch(base + '/api/health', options);
    const info = health.ok && await health.json();
    if (!info?.ok || info.role !== 'hub') throw new Error('Unexpected health response');
  } catch {
    throw new Error('Cannot verify Token Monitor Hub. Check the URL, network and TLS certificate.');
  }

  // Health is public. Only the second, read-only request tests authorization.
  let response;
  try {
    const authenticated = { ...options, headers: secret ? { authorization: 'Bearer ' + secret } : {} };
    response = await fetch(base + '/api/sync/content', authenticated);
    if (response.status === 404) {
      // Older Hubs predate the small capability response.
      await response.body?.cancel();
      response = await fetch(base + '/api/devices', authenticated);
    }
    await response.body?.cancel();
  } catch {
    throw new Error('Cannot check Hub access. Check the network and Hub address.');
  }
  if ([401, 403].includes(response.status)) throw new Error('Hub rejected access. Check the shared secret.');
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
    throw new Error(`Unexpected Hub response (HTTP ${response.status}). Check the Hub configuration.`);
  }
}

async function scannerVersion() {
  const collector = require('../shared/collector');
  if (require('./command').installed) {
    const scanner = await require('../../scripts/ensure-vendored-tokscale').ensureVendoredTokscale({
      cacheDir: require('../shared/config').sharedDataDir(), checkOnly: true, log() {}
    });
    if (scanner.status === 'missing') return 'Not cached yet. The first scan downloads the verified build.';
    if (scanner.status === 'mismatch') throw new Error('Scanner checksum mismatch.');
    if (scanner.targetBinPath) collector.useAgentScanner(scanner.targetBinPath);
  }
  const { bin, prefixArgs, env } = collector.tokscaleCommand();
  return execFileSync(bin, [...prefixArgs, '--version'], { env, timeout: 5000, encoding: 'utf8', stdio: 'pipe' }).trim();
}

async function doctor(settings) {
  const { deviceId, hubUrl, secret, clients, selectedClients } = settings;
  if (process.stdout.isTTY) console.log(require('./brand').agentTitle() + '  Agent diagnostics\n');
  console.log(`Node ${process.version}  ·  Device ${deviceId}`);
  console.log(`Hub ${normalizeHubUrl(hubUrl) || '(invalid URL)'}  ·  Secret ${secret ? 'set' : 'unset'}`);
  const csv = selectedClients?.join(',') ?? seedAgentClients(clientsCsvForSetting(clients), { persist: false });
  console.log('Local sources: ' + (detectedTools(csv).join(', ') || 'none detected for tracked tools'));
  let failed = false;
  try {
    console.log('Scanner: ' + await scannerVersion());
  } catch {
    failed = true;
    console.error(require('./command').installed
      ? 'Scanner unavailable. Run tm preview to refresh the verified build and check optional dependencies.'
      : 'Scanner unavailable. Run npm ci and check the platform package.');
  }
  await checkHub(settings);
  console.log('Hub access verified. No usage uploaded.');
  if (failed) process.exitCode = 1;
}

module.exports = { detectedTools, checkHub, doctor };
