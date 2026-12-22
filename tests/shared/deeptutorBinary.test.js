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
const { collectHistoryOnce, collectUsageOnce } = require('../../src/shared/collector');
const { readDailyHistoryArchive } = require('../../src/shared/dailyHistoryArchive');
const { captureArchivedClientUsage } = require('../../src/shared/usage/clientUsageArchive');
const { captureSessionUsageArchive } = require('../../src/shared/usage/sessionUsageArchive');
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

test('reports and graphs retain Raven usage throughout a DeepTutor read failure', binaryOptions, async t => {
  const { home, dbPath } = fixture(t);
  const raven = TOKEN_CONTRACT_CASES.find(contract => contract.client === 'raven');
  raven.writeFixture(home);
  const command = { bin, env: hermeticEnv(home), prefixArgs: ['--offline'] };
  const run = args => spawnTokscaleJson([...args, '--client', `raven,${bothClients}`, '--no-spinner'], 15_000, command);
  const reportArgs = ['--json', '--group-by', 'client,session,model'];
  const graphArgs = ['graph', '--bucket-timezone', 'UTC'];
  const verify = async deepTutorTokens => {
    const report = await run(reportArgs);
    const graph = await run(graphArgs);
    const { clients, totalTokens } = extractUsageFromTokscale(report);
    const ravenTokens = raven.expectedPeriod.clientTokens;
    assert.equal(clients.raven, ravenTokens);
    assert.equal(totalTokens, ravenTokens + deepTutorTokens);
    assert.equal(graph.summary.totalTokens, ravenTokens + deepTutorTokens);
  };
  // Keep the source present so file existence alone cannot distinguish a
  // failed read from a valid empty ledger. Restore the same path each time.
  const original = fs.readFileSync(dbPath);
  fs.writeFileSync(dbPath, 'private-ledger-content');
  await verify(0);
  fs.writeFileSync(dbPath, original);
  await verify(300);
  fs.writeFileSync(dbPath, 'private-ledger-content');
  await verify(300);
  fs.writeFileSync(dbPath, original);
  const writer = new DatabaseSync(dbPath);
  try { writer.exec('DELETE FROM llm_calls;'); } finally { writer.close(); }
  await verify(0);
});

test('History follows the ledger after reattribution while Raven usage stays archived', binaryOptions, async t => {
  const { home, dbPath } = fixture(t);
  TOKEN_CONTRACT_CASES.find(contract => contract.client === 'raven').writeFixture(home);
  const now = new Date(2026, 9, 10, 12);
  const ravenFile = path.join(home, '.raven', 'telemetry', 'usage-2026-10-10.jsonl');
  fs.writeFileSync(ravenFile, fs.readFileSync(ravenFile, 'utf8').replaceAll('2026-10-10T08:00:01Z', now.toISOString()));
  const day = '2026-10-10';
  const clients = `raven,${bothClients}`;
  const archiveOptions = { path: path.join(home, 'daily-history.json') };
  const command = { bin, env: hermeticEnv(home), prefixArgs: ['--offline'] };
  const run = args => spawnTokscaleJson([...args, '--client', clients, '--no-spinner'], 15_000, command);
  const runGraph = ({ timeZone }) => run(['graph', '--bucket-timezone', timeZone]);

  // Put both clients on one day to exercise the mixed live and graph captures.
  const writer = new DatabaseSync(dbPath);
  t.after(() => writer.close());
  writer.prepare('UPDATE llm_calls SET started_at = ?').run(now.getTime() / 1000);
  const snapshot = await collectUsageOnce({
    clients, homeDir: home, projectsEnabled: false, now: () => now, includeHistory: true,
    dailyHistoryArchiveEnabled: true, dailyHistoryArchiveOptions: archiveOptions,
    runTokscale: () => run(['--json', '--group-by', 'client,session,model']),
    runGraph
  });
  assert.equal(snapshot.today.totalTokens, 480);
  assert.equal(snapshot.history.daily[0].perClient['deeptutor-estimated'].tokens, 150);

  writer.prepare("UPDATE llm_calls SET usage_json = json_set(usage_json, '$.estimated', json('false')) WHERE call_id = ?")
    .run('fixture-true');
  fs.rmSync(path.join(home, '.raven'), { recursive: true });
  const corrected = await collectHistoryOnce({
    clients, runGraph, timeZone: snapshot.periodWindows.timeZone, todayKey: day,
    dailyHistoryArchiveEnabled: true, dailyHistoryArchiveOptions: archiveOptions
  });
  assert.equal(corrected.summary.totalTokens, 480);
  const correctedDay = corrected.daily[0];
  assert.equal(correctedDay.perClient.deeptutor.tokens, 300);
  assert.equal(correctedDay.perClient['deeptutor-estimated'], undefined);
  assert.equal(correctedDay.perClient.raven.tokens, 180);

  const calendar = readDailyHistoryArchive(archiveOptions).calendars[snapshot.periodWindows.timeZone];
  for (const rows of [calendar.days, calendar.liveDays]) {
    assert.deepEqual(Object.values(rows[day].observations).map(row => row.client), ['raven']);
  }
  const pastDay = '2026-10-09';
  const sessionArchive = captureSessionUsageArchive({}, {
    ...snapshot,
    nativeRangeDays: { [pastDay]: { sessions: snapshot.today.sessions } }
  }, now);
  assert.deepEqual(Object.keys(sessionArchive.sessions), ['raven:raven-contract']);
  assert.equal(sessionArchive.sessions['raven:raven-contract'].days[pastDay].session.totalTokens, 180);
  const clientArchive = captureArchivedClientUsage({}, snapshot, clients, now);
  assert.deepEqual(Object.keys(clientArchive.clients), ['raven']);
});
