'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { KNOWN_CLIENTS } = require('../../src/shared/clientTracking');
const { FORK_ONLY_CLIENT_IDS } = require('../../src/shared/clientCatalog');
const { tokscaleClientFilter } = require('../../src/shared/engine/cliAdapter');

// tm-engine handles its additional clients before clap parses argv, so the
// executable contract checks them with an offline scan instead of --help.
const FORK_ONLY_CLIENTS = new Set(FORK_ONLY_CLIENT_IDS);

// Anchored to --client's own stanza, not just the first "[possible values:
// ...]" anywhere after it in the --help output: other clap-generated flags
// (e.g. a future enum option) can carry the same annotation. The scan is cut
// off at the next option line — either `--flag` alone or clap's common
// `-f, --flag` short+long form — so a later option's own list can never be
// misread as --client's; if --client itself doesn't carry a possible-values
// annotation, this fails loudly instead of borrowing one.
function parseSupportedClients(helpText) {
  const help = String(helpText || '');
  const clientFlagIndex = help.search(/--client\b/);
  if (clientFlagIndex === -1) {
    throw new Error('tokscale --help did not mention --client');
  }
  const afterClient = help.slice(clientFlagIndex);
  // clap commonly renders a later option as `-f, --format ...` rather than
  // `--format ...` alone, so the boundary must recognize a leading short
  // form too, not just a bare long flag.
  const nextFlagMatch = afterClient.slice(1).match(/\n\s*-{1,2}[\w-]+\b/);
  const clientSection = nextFlagMatch
    ? afterClient.slice(0, nextFlagMatch.index + 1)
    : afterClient;
  const possibleValues = clientSection.match(/\[\s*possible\s+values\s*:\s*([^\]]+)\]/is);
  if (!possibleValues) {
    throw new Error('tokscale --help did not list --client possible values');
  }
  return new Set(
    possibleValues[1]
      .split(/[\s,]+/)
      .map((client) => client.trim())
      .filter(Boolean)
  );
}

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

module.exports = { parseSupportedClients, verifyClients };
