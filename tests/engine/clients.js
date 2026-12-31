'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseSupportedClients } = require('../../src/shared/tokscaleCapabilities');
const { KNOWN_CLIENTS } = require('../../src/shared/clientTracking');
const { FORK_ONLY_CLIENT_IDS } = require('../../src/shared/clientCatalog');
const { tokscaleClientFilter } = require('../../src/shared/engine/cliAdapter');

// Clients parsed by Token Monitor's tokscale fork (`forkOnly` in the client
// catalog). The fork strips them from --client before clap parses argv, so
// they never appear in --help's possible values; they are verified by a real
// scan instead.
const FORK_ONLY_CLIENTS = new Set(FORK_ONLY_CLIENT_IDS);

function supportedClients(binPath, spawn = spawnSync) {
  const result = spawn(binPath, ['--help'], { encoding: 'utf8', timeout: 10_000 });
  if (result.error) throw new Error(`--help failed to execute: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`--help exited ${result.status}: ${result.stderr || result.stdout}`);
  return parseSupportedClients(`${result.stdout || ''}\n${result.stderr || ''}`);
}

// A binary without the fork's client module rejects these ids with clap's
// exit 2. The scan runs against an empty --home so it proves only that the
// ids are accepted, never what the CI machine happens to have on disk.
// Even an empty JSON report initializes pricing. Keep this capability probe
// offline so pricing requests/retries cannot exhaust the scan deadline.
function forkOnlyClientsAccepted(binPath, clients, spawn = spawnSync) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-tokscale-fork-clients-'));
  try {
    const result = spawn(binPath, ['--json', '--client', clients.join(','), '--today', '--home', home, '--offline'], {
      encoding: 'utf8',
      timeout: 30_000
    });
    if (result.error) return `scan failed to execute: ${result.error.message}`;
    if (result.status !== 0) return `scan exited ${result.status}: ${result.stderr || result.stdout}`;
    return null;
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function verifyClients(binPath, spawn = spawnSync) {
  // KNOWN_CLIENTS, not DEFAULT_CLIENTS: an opt-in client (qodercn) sends the
  // same --client value the moment a user enables it, and tokscale exits 2 on
  // an id it does not recognize, so a binary missing one breaks that client's
  // scans outright. Scoping this to the default-on list would leave every
  // opt-in client — and its alias sub-sources — unguarded.
  const tokscaleOnlyClients = KNOWN_CLIENTS.split(',').filter((client) => !FORK_ONLY_CLIENTS.has(client));
  const clients = tokscaleClientFilter(tokscaleOnlyClients.join(',')).split(',');
  const supported = supportedClients(binPath, spawn);
  const unsupported = clients.filter((client) => !supported.has(client));
  if (unsupported.length) throw new Error('Unrecognized engine clients: ' + unsupported.join(', '));
  const forkOnlyClients = [...FORK_ONLY_CLIENTS];
  if (forkOnlyClients.length) {
    const failure = forkOnlyClientsAccepted(binPath, forkOnlyClients, spawn);
    if (failure) throw new Error('Engine does not accept the fork-only client ids ' + forkOnlyClients.join(', ') + ' (' + failure.trim() + ')');
  }
  return supported;
}

module.exports = { verifyClients };
