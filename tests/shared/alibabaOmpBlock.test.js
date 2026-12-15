'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');

const { fetchAlibabaLimits } = require('../../src/shared/providers/alibaba/limits');
const { readActiveAlibabaOmpBlocks } = require('../../src/shared/providers/alibaba/ompBlocks');

function tempDbPath(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-omp-'));
  return path.join(dir, name);
}

function createBlockDb(dbPath, rows) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE auth_credential_blocks (
        credential_id TEXT NOT NULL,
        provider_key TEXT NOT NULL,
        block_scope TEXT NOT NULL,
        blocked_until_ms INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        api_key TEXT,
        PRIMARY KEY (credential_id, provider_key, block_scope)
      )
    `);
    const insert = db.prepare('INSERT INTO auth_credential_blocks (credential_id, provider_key, block_scope, blocked_until_ms, updated_at, api_key) VALUES (?, ?, ?, ?, ?, ?)');
    for (const row of rows) insert.run(...row);
  } finally {
    db.close();
  }
}

test('readActiveAlibabaOmpBlocks reads only active Alibaba Token Plan block metadata', () => {
  const dbPath = tempDbPath('agent.db');
  const nowMs = Date.parse('2026-12-15T00:00:00.000Z');
  const activeMs = Date.parse('2026-12-21T16:00:00.166Z');
  createBlockDb(dbPath, [
    ['5', 'alibaba-token-plan:api_key', '', activeMs, 1797307342, 'secret-must-not-be-read'],
    ['6', 'alibaba-token-plan:api_key', '', nowMs - 1, 1797307342, 'expired-secret'],
    ['7', 'other-provider:api_key', '', activeMs + 1000, 1797307342, 'other-secret']
  ]);

  const rows = readActiveAlibabaOmpBlocks({ dbPath, nowMs });
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], {
    credentialId: '5',
    providerKey: 'alibaba-token-plan:api_key',
    blockScope: '',
    blockedUntilMs: activeMs,
    updatedAt: 1797307342
  });
  assert.equal(Object.hasOwn(rows[0], 'api_key'), false);
});

test('readActiveAlibabaOmpBlocks opens the database read-only', () => {
  class InspectDatabase {
    constructor(dbPath, options) {
      this.dbPath = dbPath;
      this.options = options;
    }
    prepare() {
      return { all: () => [] };
    }
    close() {}
  }

  const dbPath = tempDbPath('readonly.db');
  assert.deepEqual(readActiveAlibabaOmpBlocks({ dbPath, nowMs: 1, DatabaseSync: InspectDatabase }), []);
});

test('an active OMP 429 block maps Alibaba Token Plan to exactly 100 percent with its reset', async () => {
  const blockedUntilMs = Date.parse('2026-12-21T16:00:00.166Z');
  const nowMs = Date.parse('2026-12-15T00:00:00.000Z');
  const [provider] = await fetchAlibabaLimits({}, {
    env: {},
    existsSync: () => false,
    now: () => nowMs,
    readActiveAlibabaOmpBlocks: () => [{
      credentialId: '5',
      providerKey: 'alibaba-token-plan:api_key',
      blockScope: '',
      blockedUntilMs,
      updatedAt: 1797307342
    }]
  });

  assert.equal(provider.provider, 'alibaba');
  assert.equal(provider.status, 'ok');
  assert.equal(provider.source, 'local');
  assert.equal(provider.planLabel, 'Token Plan');
  assert.equal(provider.windows.length, 1);
  assert.equal(provider.windows[0].kind, 'billing');
  assert.equal(provider.windows[0].usedPercent, 100);
  assert.equal(provider.windows[0].remainingPercent, 0);
  assert.equal(provider.windows[0].resetsAt, new Date(blockedUntilMs).toISOString());
});

test('expired OMP blocks are ignored', async () => {
  const nowMs = Date.parse('2026-12-22T00:00:00.000Z');
  const [provider] = await fetchAlibabaLimits({}, {
    env: {},
    existsSync: () => false,
    now: () => nowMs,
    readActiveAlibabaOmpBlocks: () => []
  });

  assert.equal(provider.status, 'notConfigured');
  assert.deepEqual(provider.windows, []);
});

test('official Cookie and save-time probes do not consult the OMP fallback', async () => {
  let reads = 0;
  const read = () => { reads += 1; return [{ blockedUntilMs: Date.now() + 1000 }]; };
  const fetchFn = async () => ({ ok: true, status: 200, text: async () => '{}' });

  await fetchAlibabaLimits({ alibabaCookie: 'a=b' }, {
    env: {}, existsSync: () => false, fetch: fetchFn, readActiveAlibabaOmpBlocks: read
  });
  assert.equal(reads, 0);

  await fetchAlibabaLimits({}, {
    env: {}, existsSync: () => false, probe: true, fetch: fetchFn, readActiveAlibabaOmpBlocks: read
  });
  assert.equal(reads, 0);
});
