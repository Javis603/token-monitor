'use strict';

// Opt-in, offline integration test against a locally built fork. Unlike the
// full release gate it never requests unrelated clients or account roots.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const {
  TOKEN_CONTRACT_CASES, runAgainstFixture, assertTokenContract, hermeticEnv
} = require('../../scripts/verify-vendored-tokscale');
const { extractUsageFromTokscale } = require('../../src/shared/usage');
const { spawnTokscaleJson } = require('../../src/shared/tokscaleProcess');
const { writeDeepTutorLedger } = require('../fixtures/deeptutor');

const bin = process.env.TOKEN_MONITOR_TEST_TOKSCALE;
const binaryOptions = { skip: !bin };
const bothClients = 'deeptutor,deeptutor-estimated';

function fixture(t) {
  // Do not populate other clients: this test must never need real account data.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-deeptutor-fixture-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dbPath = writeDeepTutorLedger(home);
  const read = (clients = bothClients) => runAgainstFixture(bin, home, 'client,session,model', clients);
  return { home, dbPath, read };
}

function hash(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function entriesByIdentity(entries) {
  // The CLI sorts by cost, so these equally unpriced rows have no stable order.
  // Preserve every row and field; only normalize their order for equality.
  const key = row => JSON.stringify([row.client, row.sessionId, row.model, row.provider]);
  return [...entries].sort((left, right) => key(left).localeCompare(key(right)));
}

test('built DeepTutor parser preserves precision and disjoint token buckets through the collector', binaryOptions, t => {
  const { dbPath, read } = fixture(t);
  const before = hash(dbPath);
  for (const contract of TOKEN_CONTRACT_CASES.filter(c => c.client.startsWith('deeptutor'))) {
    const first = read(contract.client);
    assertTokenContract(first, contract);
    assert.deepEqual(read(contract.client).entries, first.entries, 'unchanged ledger must not accumulate calls');
    assert.equal(first.entries[0].cost, 0, 'do not infer an API tariff for OAuth or estimates');
    assert.match(first.entries[0].provider, /^unpriced:/);
  }
  const combined = read();
  assert.equal(extractUsageFromTokscale(combined).totalTokens, 300);
  assert.equal(combined.entries.length, 2);
  assert.equal(hash(dbPath), before, 'the source database is read-only');
});

test('committed WAL changes move a call from estimated to reported without double counting', binaryOptions, t => {
  const { dbPath, read } = fixture(t);
  const writer = new DatabaseSync(dbPath);
  try {
    writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
    assert.equal(extractUsageFromTokscale(read()).totalTokens, 300);
    const { usage_json: json } = writer.prepare('SELECT usage_json FROM llm_calls WHERE call_id=?').get('fixture-true');
    const usage = JSON.parse(json);
    usage.estimated = false;
    writer.prepare('UPDATE llm_calls SET usage_json=? WHERE call_id=?').run(JSON.stringify(usage), 'fixture-true');
    const dbBefore = hash(dbPath);
    const walBefore = hash(`${dbPath}-wal`);
    const moved = read();
    const normalized = extractUsageFromTokscale(moved);
    assert.equal(normalized.totalTokens, 300);
    assert.equal(normalized.clients.deeptutor, 300);
    assert.equal(normalized.clients['deeptutor-estimated'] || 0, 0);
    assert.equal(moved.entries.length, 1);
    assert.equal(read('deeptutor-estimated').entries.length, 0);
    assert.deepEqual(read().entries, moved.entries);
    assert.equal(hash(dbPath), dbBefore);
    assert.equal(hash(`${dbPath}-wal`), walBefore, 'the parser must not checkpoint the source WAL');
  } finally { writer.close(); }
});

test('source failure retains the last complete result but a valid empty ledger clears it', binaryOptions, t => {
  const { dbPath, read } = fixture(t);
  const complete = read();
  const offline = `${dbPath}.offline`;
  fs.renameSync(dbPath, offline);
  assert.deepEqual(entriesByIdentity(read().entries), entriesByIdentity(complete.entries));
  fs.renameSync(offline, dbPath);
  const writer = new DatabaseSync(dbPath);
  try { writer.exec('DELETE FROM llm_calls;'); } finally { writer.close(); }
  assert.equal(extractUsageFromTokscale(read()).totalTokens, 0);
  assert.equal(read().entries.length, 0);
});

test('unknown precision is excluded rather than converted to reported usage', binaryOptions, t => {
  const { dbPath, read } = fixture(t);
  const writer = new DatabaseSync(dbPath);
  try {
    const { usage_json: json } = writer.prepare('SELECT usage_json FROM llm_calls LIMIT 1').get();
    const usage = JSON.parse(json);
    delete usage.estimated;
    writer.prepare('UPDATE llm_calls SET usage_json=?').run(JSON.stringify(usage));
  } finally { writer.close(); }
  assert.equal(read().entries.length, 0);
  assert.equal(extractUsageFromTokscale(read()).totalTokens, 0);
});

test('DeepTutor totals require matching prompt and completion counters', binaryOptions, t => {
  const { dbPath, read } = fixture(t);
  const writer = new DatabaseSync(dbPath);
  try {
    const { usage_json: json } = writer.prepare(
      'SELECT usage_json FROM llm_calls WHERE call_id = ?'
    ).get('fixture-false');
    const usage = JSON.parse(json);
    const insert = writer.prepare(`
      INSERT INTO llm_calls
      SELECT ?, started_at, session_id, turn_id, source, ?
      FROM llm_calls WHERE call_id = 'fixture-false'
    `);
    insert.run('total-only', JSON.stringify({
      ...usage,
      prompt_tokens: 0,
      completion_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      reasoning_tokens: 0
    }));
    insert.run('mismatched-total', JSON.stringify({ ...usage, total_tokens: 151 }));
  } finally { writer.close(); }

  const { clients, totalTokens } = extractUsageFromTokscale(read());
  assert.equal(clients.deeptutor, 150);
  assert.equal(clients['deeptutor-estimated'], 150);
  assert.equal(totalTokens, 300);
});

test('DeepTutor report and graph expose bounded read status without leaking ledger diagnostics', binaryOptions, async t => {
  const { home, dbPath } = fixture(t);
  const command = { bin, env: hermeticEnv(home), prefixArgs: ['--offline'] };
  const verify = async (expectedStatus, tokens) => {
    const run = args => spawnTokscaleJson([...args, '--client', bothClients, '--no-spinner'], 15_000, command);
    const report = await run(['--json', '--group-by', 'client,session,model']);
    const graph = await run(['graph', '--bucket-timezone', 'UTC']);
    for (const result of [report, graph]) {
      assert.equal(result.deepTutorReadStatus ?? null, expectedStatus);
      assert.equal(Object.keys(result).includes('deepTutorReadStatus'), false);
      const published = JSON.stringify(result);
      for (const privateText of [path.basename(home), 'private-ledger-content', 'TOKSCALE_DEEPTUTOR_STATUS=', 'usage.sqlite3']) {
        assert.equal(published.includes(privateText), false, 'raw ledger diagnostics must not reach consumers');
      }
    }
    assert.equal(extractUsageFromTokscale(report).totalTokens, tokens);
    assert.equal(graph.summary.totalTokens, tokens);
  };
  // Keep the source present so file existence alone cannot distinguish a
  // failed read from a valid empty ledger. Restore the same path each time.
  const original = fs.readFileSync(dbPath);
  fs.writeFileSync(dbPath, 'private-ledger-content');
  await verify('unavailable', 0);
  fs.writeFileSync(dbPath, original);
  await verify(null, 300);
  fs.writeFileSync(dbPath, 'private-ledger-content');
  await verify('stale', 300);
  fs.writeFileSync(dbPath, original);
  const writer = new DatabaseSync(dbPath);
  try { writer.exec('DELETE FROM llm_calls;'); } finally { writer.close(); }
  await verify(null, 0);
});
