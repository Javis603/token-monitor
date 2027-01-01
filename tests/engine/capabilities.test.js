'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parityBinary } = require('./fixtures');
const { KNOWN_CLIENTS } = require('../../src/shared/clientTracking');
const { tokscaleClientFilter } = require('../../src/shared/engine/cliAdapter');

const candidate = parityBinary();

test('tm-engine describes the build and report contract without initializing a home', {
  skip: !candidate && 'no prepared engine'
}, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-capabilities-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'missing');
  function run(args, extra = {}) {
    const result = spawnSync(candidate, args, {
      cwd: root, encoding: 'utf8', timeout: 5000,
      env: {
        SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
        XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home, TOKSCALE_CONFIG_DIR: home, ...extra
      }
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.deepEqual(fs.readdirSync(root), []);
    return result.stdout;
  }

  const stdout = run(['capabilities', '--json']);
  assert.equal(run(['--offline', 'capabilities'], { TM_ENGINE_SOURCE_HASH: 'runtime override' }), stdout);
  const result = JSON.parse(stdout);
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.binary, 'tm-engine');
  assert.match(result.version, /^\d+\.\d+\.\d+/);
  if (result.sourceHash !== null) assert.match(result.sourceHash, /\S/);
  assert.match(result.target.os, /\S/);
  assert.match(result.target.arch, /\S/);
  for (const protocol of ['cli-v1', 'ndjson-serve-v1']) {
    assert.ok(result.protocols.includes(protocol), protocol);
  }

  const clients = result.supportedClients;
  assert.ok(Array.isArray(clients) && clients.length > 0);
  assert.deepEqual(clients, [...new Set(clients)].sort());
  for (const id of tokscaleClientFilter(KNOWN_CLIENTS).split(',')) {
    assert.ok(clients.includes(id), id);
  }
  assert.ok(Array.isArray(result.flags));
  for (const flag of ['--offline', '--bucket-timezone', '--home', '--window', '--group-by', '--no-spinner']) {
    assert.ok(result.flags.includes(flag), flag);
  }
  const formats = result.reportFormats;
  assert.equal(formats.models, true);
  assert.equal(formats.clients, true);
  assert.equal(formats.graph, true);
  assert.equal(formats.window, true);
  assert.equal(formats.daily, false);
  assert.equal(formats.monthly, false);
  assert.ok(formats.groupByModes.includes('client,workspace,session,model'));
  assert.deepEqual(formats.groupBy, ['client', 'machine', 'model', 'provider', 'session', 'workspace']);
  for (const feature of ['offline', 'bucketTimezone', 'window', 'homeOverride', 'customPricing', 'extraScanPaths', 'sessionTitles']) {
    assert.equal(result.features[feature], true, feature);
  }
});
