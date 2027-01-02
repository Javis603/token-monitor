'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');
const test = require('node:test');

const { hashKey } = require('../../src/shared/hashKey');
const { fetchGrokLimits } = require('../../src/shared/providers/grok/limits');

function oidcToken(claims, signature = 'signature') {
  return `${Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${signature}`;
}

function writeAuthJson(homeDir, entries) {
  const filePath = path.join(homeDir, 'auth.json');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(entries));
  return filePath;
}

const unifiedGrokQuota = {
  status: 'ok',
  plan: 'Premium',
  period: 'weekly',
  usedPercent: 47.32394366197183,
  resetsAt: '2026-12-16T02:06:43Z',
  payAsYouGo: { mode: 'unlimited', usedCents: 0 },
  partialFailure: null
};

function createUnifiedWithExpiredLegacyFixture(t, onUsageCommand) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-unified-timeout-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const unifiedClaims = { iss: 'https://authentication.cursor.sh', sub: 'unified-user' };
  writeAuthJson(home, {
    'https://auth.x.ai::client': { key: 'expired-xai-token', email: 'legacy@example.com' },
    'cursor::session': { key: oidcToken(unifiedClaims), email: 'unified@example.com' }
  });

  const deps = {
    env: { GROK_HOME: home, GROK_CLI_PATH: 'grok-fixture' },
    spawn() {
      const child = new EventEmitter();
      child.kill = () => {};
      child.stdin = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
      setImmediate(() => child.emit('exit', 2));
      return child;
    },
    execFile(_command, args, options, callback) {
      if (args[0] === '--version') {
        queueMicrotask(() => callback(null, 'grok 2.0.25 (fixture) [unified]'));
        return {};
      }
      return onUsageCommand(args, options, callback);
    },
    fetch: async () => ({
      status: 401,
      ok: false,
      headers: { get: () => null },
      arrayBuffer: async () => new ArrayBuffer(0)
    })
  };

  return { deps, unifiedClaims };
}

test('Grok 2.x unified usage command allows >12s execution instead of timing out at 12000ms and falling back to expired xAI auth', async (t) => {
  const { deps, unifiedClaims } = createUnifiedWithExpiredLegacyFixture(t, (_args, options, callback) => {
    // Grok 2.x unified `grok usage --json` commonly takes 11.7-16s in production;
    // any timeout <= 15000ms kills the subprocess before it can return quota.
    if (!Number.isFinite(options.timeout) || options.timeout <= 15000) {
      const timeoutError = Object.assign(
        new Error('Command failed: grok-fixture usage --json\n'),
        { killed: true, code: null, signal: 'SIGKILL' }
      );
      queueMicrotask(() => callback(timeoutError, ''));
      return {};
    }
    queueMicrotask(() => callback(null, JSON.stringify(unifiedGrokQuota)));
    return {};
  });

  const row = await fetchGrokLimits({}, deps);
  assert.equal(row.status, 'ok');
  assert.equal(row.source, 'rpc');
  assert.equal(row.accountKey, hashKey('grok', 'oidc', unifiedClaims.iss, unifiedClaims.sub));
  assert.equal(row.windows[0]?.usedPercent, unifiedGrokQuota.usedPercent);
});

test('Grok 2.x unified usage timeout returns unavailable rather than falling back to expired xAI web billing as unauthorized', async (t) => {
  const { deps } = createUnifiedWithExpiredLegacyFixture(t, (_args, _options, callback) => {
    const timeoutError = Object.assign(
      new Error('Command failed: grok-fixture usage --json\n'),
      { killed: true, code: null, signal: 'SIGKILL' }
    );
    queueMicrotask(() => callback(timeoutError, ''));
    return {};
  });

  const row = await fetchGrokLimits({}, deps);
  assert.notEqual(row.status, 'unauthorized');
  assert.ok(row.status === 'unavailable' || row.status === 'timeout', `expected transient failure status, got ${row.status}`);
  assert.deepEqual(row.windows, []);
});
