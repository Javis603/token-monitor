'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const { parseSupportedClients, verifyClients } = require('./clients');
const { KNOWN_CLIENTS } = require('../../src/shared/clientTracking');
const { FORK_ONLY_CLIENT_IDS } = require('../../src/shared/clientCatalog');
const { tokscaleClientFilter } = require('../../src/shared/collector');

// Include the aliases and opt-in clients that a real report can request.
const FORK_ONLY = new Set(FORK_ONLY_CLIENT_IDS);
const TOKSCALE_ONLY_CLIENTS = KNOWN_CLIENTS.split(',').filter((client) => !FORK_ONLY.has(client));
const ALL_TOKSCALE_SUPPORTED = tokscaleClientFilter(TOKSCALE_ONLY_CLIENTS.join(',')).split(',');

function helpTextFor(clients) {
  return `--client <CLIENTS> [possible values: ${clients.join(', ')}]`;
}

function spawnReturning(helpText) {
  return () => ({ status: 0, stdout: helpText, stderr: '' });
}

test('parseSupportedClients accepts wrapped possible values output', () => {
  const supported = parseSupportedClients(
    '  --client <CLIENTS> [possible values: claude,\n    antigravity-cli, dsh, synthetic]\n'
  );
  assert.deepEqual([...supported], ['claude', 'antigravity-cli', 'dsh', 'synthetic']);
});

test('parseSupportedClients ignores an unrelated flag\'s possible-values list that appears first', () => {
  const help =
    '  --format <FORMAT> [possible values: json, table]\n' +
    '  --client <CLIENTS> [possible values: claude, dsh]\n';
  const supported = parseSupportedClients(help);
  assert.deepEqual([...supported], ['claude', 'dsh']);
});

test('parseSupportedClients rejects help text that never mentions --client', () => {
  assert.throws(
    () => parseSupportedClients('  --format <FORMAT> [possible values: json, table]\n'),
    /did not mention --client/
  );
});

test('parseSupportedClients does not borrow a later flag\'s possible-values list', () => {
  const help =
    '  --client <CLIENTS>\n' +
    '  --format <FORMAT> [possible values: json, table]\n';
  assert.throws(
    () => parseSupportedClients(help),
    /did not list --client possible values/
  );
});

test('parseSupportedClients does not borrow a later short+long flag\'s possible-values list', () => {
  const help =
    '  --client <CLIENTS>\n' +
    '  -f, --format <FORMAT> [possible values: json, table]\n';
  assert.throws(
    () => parseSupportedClients(help),
    /did not list --client possible values/
  );
});

test('the executable must advertise each known client and alias', () => {
  assert.deepEqual(verifyClients('tm-engine', spawnReturning(helpTextFor(ALL_TOKSCALE_SUPPORTED))), new Set(ALL_TOKSCALE_SUPPORTED));
  for (const id of ['antigravity', 'claude', 'antigravity-cli']) {
    const dropped = ALL_TOKSCALE_SUPPORTED.filter(client => client !== id);
    assert.throws(() => verifyClients('tm-engine', spawnReturning(helpTextFor(dropped))), new RegExp('Unrecognized engine clients: ' + id));
  }
});

test('fork-only clients are verified by an isolated offline scan, not by --help', () => {
  const calls = [];
  const spawn = (bin, args, options) => {
    calls.push(args);
    if (args[0] !== '--help') {
      assert.ok(args.includes('--offline'), 'capability scans must not fetch pricing');
      assert.deepEqual(fs.readdirSync(args[5]), []);
      assert.equal(options.timeout, 30_000);
    }
    return { status: 0, stdout: args[0] === '--help' ? helpTextFor(ALL_TOKSCALE_SUPPORTED) : '{}', stderr: '' };
  };
  verifyClients('tm-engine', spawn);
  const scan = calls.find((args) => args[0] !== '--help');
  assert.deepEqual(scan.slice(0, 4), ['--json', '--client', FORK_ONLY_CLIENT_IDS.join(','), '--today']);
  assert.equal(scan[4], '--home');
  assert.equal(fs.existsSync(scan[5]), false, 'temporary scan home is removed');
  assert.ok(!FORK_ONLY_CLIENT_IDS.some((client) => helpTextFor(ALL_TOKSCALE_SUPPORTED).includes(client)));
});

test('an offline scan timeout still fails closed and removes its temporary home', () => {
  let home;
  assert.throws(
    () => verifyClients('tm-engine', (bin, args) => {
        if (args[0] === '--help') return { status: 0, stdout: helpTextFor(ALL_TOKSCALE_SUPPORTED) };
        home = args[5];
        return { status: null, error: new Error('spawnSync /test/tm-engine ETIMEDOUT') };
      }),
    /scan failed to execute: .* ETIMEDOUT/
  );
  assert.equal(fs.existsSync(home), false);
});

test('a binary without the fork client module fails closed', () => {
  const spawn = (bin, args) => (args[0] === '--help'
    ? { status: 0, stdout: helpTextFor(ALL_TOKSCALE_SUPPORTED), stderr: '' }
    : { status: 2, stdout: '', stderr: "error: invalid value 'catpaw' for '--client <CLIENTS>'" });
  assert.throws(
    () => verifyClients('tm-engine', spawn),
    /does not accept the fork-only client ids catpaw, qodercn \(scan exited 2/
  );
});
