'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { applySessionMetadata } = require('../../src/shared/sessionMetadata');
const { startCollector } = require('../../src/shared/collector');
const { cliContextPath } = require('../../src/shared/providers/antigravity/cliContext');
const {
  antigravityContextWindow,
  antigravityConversationDirs,
  parseGenMetadataRow,
  readAntigravitySessionContexts
} = require('../../src/shared/providers/antigravity/sessionContext');
const { installSourceEnvGuard } = require('../helpers/sourceEnv');
const { installInProcessWatchHost } = require('../helpers/watchHost');

let sqlite;
try { sqlite = require('node:sqlite'); } catch (_) { sqlite = null; }

installSourceEnvGuard(test);
installInProcessWatchHost(test);

function encodeVarint(value) {
  let remaining = BigInt(value);
  const bytes = [];
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0n);
  return Buffer.from(bytes);
}

function protoVarint(field, value) {
  return Buffer.concat([encodeVarint((BigInt(field) << 3n) | 0n), encodeVarint(value)]);
}

function protoBytes(field, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  return Buffer.concat([encodeVarint((BigInt(field) << 3n) | 2n), encodeVarint(buf.length), buf]);
}

function buildGenMetadataBlob({
  input = 0,
  output = 0,
  cacheWrite = 0,
  cacheRead = 0,
  reasoning = 0,
  model = '',
  modelEnum = '',
  displayLabel = '',
  compactionThreshold = 512000,
  estimatedTokens = 0,
  extraConfigSize = 0,
  includeUsage = true
} = {}) {
  const usageParts = [];
  if (includeUsage) {
    usageParts.push(protoVarint(1, 1535));
    if (input) usageParts.push(protoVarint(2, input));
    if (output) usageParts.push(protoVarint(3, output));
    if (cacheWrite) usageParts.push(protoVarint(4, cacheWrite));
    if (cacheRead) usageParts.push(protoVarint(5, cacheRead));
    if (reasoning) usageParts.push(protoVarint(9, reasoning));
  }
  const chatParts = [];
  if (usageParts.length) chatParts.push(protoBytes(4, Buffer.concat(usageParts)));
  if (compactionThreshold || estimatedTokens) {
    // Mirror Antigravity's chatModel.#9: #2 = u64::MAX sentinel, #10 = { #1: estimate, #4: compaction threshold }.
    const budgetParts = [];
    if (estimatedTokens) budgetParts.push(protoVarint(1, estimatedTokens));
    if (compactionThreshold) budgetParts.push(protoVarint(4, compactionThreshold));
    chatParts.push(protoBytes(9, Buffer.concat([
      protoVarint(2, 0xffffffffffffffffn),
      protoBytes(10, Buffer.concat(budgetParts))
    ])));
  }
  if (model) chatParts.push(protoBytes(19, model));
  if (modelEnum) {
    chatParts.push(protoBytes(20, Buffer.concat([protoBytes(1, 'model_enum'), protoBytes(2, modelEnum)])));
  }
  if (displayLabel) chatParts.push(protoBytes(21, displayLabel));

  const rootParts = [protoBytes(1, Buffer.concat(chatParts))];
  if (extraConfigSize > 0) rootParts.push(protoBytes(3, Buffer.alloc(extraConfigSize, 0x61)));
  return Buffer.concat(rootParts);
}

function makeTempHome(t, prefix = 'antigravity-context-') {
  const temp = fs.realpathSync.native(os.tmpdir());
  const home = fs.mkdtempSync(path.join(temp, prefix));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function createConversationDb(t, dbPath, rows = []) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new sqlite.DatabaseSync(dbPath);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try { db.close(); } catch (_) {}
  };
  t.after(close);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0)');
  const insert = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)');
  rows.forEach((blob, idx) => insert.run(idx, blob));
  return {
    db,
    close,
    append(idx, blob) {
      insert.run(idx, blob);
    }
  };
}

test('antigravityContextWindow maps supported Antigravity models and rejects unknown or routing ids', () => {
  assert.equal(antigravityContextWindow('gemini-4-neon'), 1_048_576);
  assert.equal(antigravityContextWindow('gemini-4-argon'), 1_048_576);
  assert.equal(antigravityContextWindow('gemini-4-carbon'), 1_048_576);
  assert.equal(antigravityContextWindow('gemini-4-hydrogen'), 1_048_576);
  assert.equal(antigravityContextWindow('MODEL_PLACEHOLDER_M535'), 1_048_576);
  assert.equal(antigravityContextWindow('gemini-pro-orchestrator-neon'), 1_048_576);
  assert.equal(antigravityContextWindow('gemini-3.1-pro-high'), 1_048_576);
  assert.equal(antigravityContextWindow('gemini-3-flash-a'), 1_048_576);
  assert.equal(antigravityContextWindow('gemini-2.5-pro'), 1_048_576);
  assert.equal(antigravityContextWindow('google/gemini-4-neon'), 1_048_576);
  assert.equal(antigravityContextWindow('gemini-1.5-pro'), 2_097_152);
  assert.equal(antigravityContextWindow('gemini-1.5-flash'), 1_048_576);

  assert.equal(antigravityContextWindow('claude-opus-4-6-thinking'), 200_000);
  assert.equal(antigravityContextWindow('claude-sonnet-4-5'), 200_000);
  assert.equal(antigravityContextWindow('anthropic/claude-sonnet-4-6'), 200_000);
  assert.equal(antigravityContextWindow('claude-opus-4-7'), 1_000_000);
  assert.equal(antigravityContextWindow('claude-opus-4.8'), 1_000_000);
  assert.equal(antigravityContextWindow('claude-opus-5'), 1_000_000);
  assert.equal(antigravityContextWindow('claude-sonnet-5'), 1_000_000);
  assert.equal(antigravityContextWindow('claude-sonnet-4-6[1m]'), 1_000_000);

  assert.equal(antigravityContextWindow('gpt-oss-120b-medium'), 131_072);

  assert.equal(antigravityContextWindow('gemini-default'), 0);
  assert.equal(antigravityContextWindow('unknown-custom-model'), 0);
  assert.equal(antigravityContextWindow(''), 0);
});

test('parseGenMetadataRow extracts API prompt occupancy and ignores output, compaction threshold, and malformed blobs', () => {
  const blob = buildGenMetadataBlob({
    input: 8_076,
    output: 2_580,
    cacheWrite: 1_200,
    cacheRead: 127_664,
    reasoning: 1_368,
    model: 'gemini-4-neon',
    modelEnum: 'MODEL_PLACEHOLDER_M535',
    displayLabel: 'Gemini 4 Neon (XHigh)',
    compactionThreshold: 512_000,
    estimatedTokens: 152_131,
    extraConfigSize: 4096
  });
  const parsed = parseGenMetadataRow(blob);
  assert.deepEqual(parsed, {
    inputTokens: 8_076,
    cacheWriteTokens: 1_200,
    cacheReadTokens: 127_664,
    contextTokens: 136_940,
    model: 'gemini-4-neon',
    modelEnum: 'MODEL_PLACEHOLDER_M535',
    displayLabel: 'Gemini 4 Neon (XHigh)'
  });

  // Malformed wire type / truncated payload / overflow varint fail closed.
  assert.equal(parseGenMetadataRow(Buffer.from([0x0b])), null); // wire type 3 (deprecated start-group)
  assert.equal(parseGenMetadataRow(Buffer.from([0x0a, 0x10, 0x01])), null); // truncated length-delimited
  const overflowUsage = protoBytes(1, protoBytes(4, protoVarint(2, 0xffffffffffffffffn)));
  assert.equal(parseGenMetadataRow(overflowUsage)?.contextTokens, 0);
});

test('importing antigravity sessionContext does not eagerly load node:sqlite', () => {
  const script = `require(${JSON.stringify(require.resolve('../../src/shared/providers/antigravity/sessionContext'))});`;
  const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.doesNotMatch(child.stderr, /SQLite is an experimental feature/i);
});

test('Desktop conversation DB supplies context, updates on WAL append, caches unchanged fingerprints, and clears on expiry or unknown model', { skip: !sqlite }, (t) => {
  const home = makeTempHome(t);
  const id = '1349661f-2212-4dae-b0b5-000000000010';
  const dbPath = path.join(home, '.gemini', 'antigravity', 'conversations', `${id}.db`);
  const conv = createConversationDb(t, dbPath, [
    buildGenMetadataBlob({ input: 20_000, cacheRead: 80_000, output: 900, model: 'gemini-4-neon' })
  ]);

  let opens = 0;
  const countingSqlite = {
    DatabaseSync: class extends sqlite.DatabaseSync {
      constructor(...args) {
        opens += 1;
        super(...args);
      }
    }
  };
  const cache = new Map();
  const now = Date.parse('2026-12-06T12:00:00Z');
  const row = { client: 'antigravity', sessionId: id, lastUsedAt: new Date(now - 60_000).toISOString(), totalTokens: 500 };
  const periods = { today: { sessions: { [`antigravity:${id}`]: row } } };
  const deps = { sqlite: countingSqlite, env: {}, antigravityTitleCache: new Map(), antigravityContextCache: cache, now };

  applySessionMetadata(periods, home, deps);
  assert.equal(row.contextTokens, 100_000);
  assert.equal(row.contextWindow, 1_048_576);
  assert.equal(row.totalTokens, 500);
  assert.equal(opens, 1);

  // Unchanged DB/WAL fingerprint reuses cache without reopening SQLite.
  applySessionMetadata(periods, home, deps);
  assert.equal(row.contextTokens, 100_000);
  assert.equal(opens, 1);

  // New generation (e.g. after compaction) + Claude cacheWrite updates occupancy and window.
  conv.append(1, buildGenMetadataBlob({
    input: 4_000, cacheWrite: 6_000, cacheRead: 30_000, output: 1_200, model: 'claude-opus-4-6-thinking'
  }));
  applySessionMetadata(periods, home, deps);
  assert.equal(row.contextTokens, 40_000);
  assert.equal(row.contextWindow, 200_000);
  assert.equal(opens, 2);

  // An empty/zero-usage trailing row does not erase the last valid generation.
  conv.append(2, buildGenMetadataBlob({ includeUsage: false, model: 'claude-opus-4-6-thinking' }));
  applySessionMetadata(periods, home, deps);
  assert.equal(row.contextTokens, 40_000);
  assert.equal(row.contextWindow, 200_000);

  // Switching to an unrecognized model clears the stale gauge instead of guessing a denominator.
  conv.append(3, buildGenMetadataBlob({ input: 50_000, model: 'unrecognized-private-model' }));
  applySessionMetadata(periods, home, deps);
  assert.equal(row.contextTokens, 0);
  assert.equal(row.contextWindow, 0);

  // Restoring a recognized model then expiring past 30 minutes clears the gauge without reopening.
  conv.append(4, buildGenMetadataBlob({ input: 55_000, model: 'gemini-4-argon' }));
  const metadataCache = new Map();
  applySessionMetadata(periods, home, { ...deps, metadataCache });
  assert.equal(row.contextTokens, 55_000);
  assert.equal(row.contextWindow, 1_048_576);

  const opensBeforeExpiry = opens;
  applySessionMetadata(periods, home, { ...deps, metadataCache, now: now + 31 * 60_000 });
  assert.equal(row.contextTokens, 0);
  assert.equal(row.contextWindow, 0);
  assert.equal(opens, opensBeforeExpiry);

  // A fresh scan row older than 30 minutes never opens the DB or populates context.
  const expiredRow = { client: 'antigravity', sessionId: id, lastUsedAt: new Date(now - 60_000).toISOString(), totalTokens: 500 };
  applySessionMetadata({ today: { sessions: { [`antigravity:${id}`]: expiredRow } } }, home, {
    ...deps,
    now: now + 31 * 60_000
  });
  assert.equal(expiredRow.contextWindow, undefined);
  assert.equal(opens, opensBeforeExpiry);
});

test('continuation turns recover model id via model_enum, sibling display labels, or verified labels and fail closed on ambiguity', { skip: !sqlite }, (t) => {
  const home = makeTempHome(t);
  const now = Date.parse('2026-12-06T12:00:00Z');
  const convDir = path.join(home, '.gemini', 'antigravity', 'conversations');

  const idEnum = '1349661f-2212-4dae-b0b5-000000000021';
  createConversationDb(t, path.join(convDir, `${idEnum}.db`), [
    buildGenMetadataBlob({ input: 12_000, cacheRead: 38_000, model: '', modelEnum: 'MODEL_PLACEHOLDER_M535' })
  ]);

  const idSibling = '1349661f-2212-4dae-b0b5-000000000022';
  createConversationDb(t, path.join(convDir, `${idSibling}.db`), [
    buildGenMetadataBlob({ input: 10_000, model: 'gemini-pro-default', displayLabel: 'Gemini 3.1 Pro (High)' }),
    buildGenMetadataBlob({ input: 15_000, model: 'gemini-pro-agent', displayLabel: 'Gemini 3.1 Pro (High)' }),
    buildGenMetadataBlob({ input: 2_000, cacheRead: 48_000, model: '', displayLabel: 'Gemini 3.1 Pro (High)' })
  ]);

  const idAmbiguous = '1349661f-2212-4dae-b0b5-000000000023';
  createConversationDb(t, path.join(convDir, `${idAmbiguous}.db`), [
    buildGenMetadataBlob({ input: 10_000, model: 'claude-opus-4-6-thinking', displayLabel: 'Custom Label' }),
    buildGenMetadataBlob({ input: 12_000, model: 'claude-opus-4-7', displayLabel: 'Custom Label' }),
    buildGenMetadataBlob({ input: 2_000, cacheRead: 40_000, model: 'gemini-default', displayLabel: 'Custom Label' })
  ]);

  const idVerified = '1349661f-2212-4dae-b0b5-000000000024';
  createConversationDb(t, path.join(convDir, `${idVerified}.db`), [
    buildGenMetadataBlob({ input: 25_000, model: 'gemini-default', displayLabel: 'Gemini 3.5 Flash (High)' })
  ]);

  const sessions = Object.fromEntries([idEnum, idSibling, idAmbiguous, idVerified].map((sessionId) => [
    `antigravity:${sessionId}`,
    { client: 'antigravity', sessionId, lastUsedAt: new Date(now).toISOString(), totalTokens: 10 }
  ]));
  applySessionMetadata({ today: { sessions } }, home, {
    sqlite, env: {}, antigravityTitleCache: new Map(), antigravityContextCache: new Map(), now
  });

  assert.deepEqual(
    { t: sessions[`antigravity:${idEnum}`].contextTokens, w: sessions[`antigravity:${idEnum}`].contextWindow },
    { t: 50_000, w: 1_048_576 }
  );
  assert.deepEqual(
    { t: sessions[`antigravity:${idSibling}`].contextTokens, w: sessions[`antigravity:${idSibling}`].contextWindow },
    { t: 50_000, w: 1_048_576 }
  );
  assert.equal(sessions[`antigravity:${idAmbiguous}`].contextWindow, 0);
  assert.deepEqual(
    { t: sessions[`antigravity:${idVerified}`].contextTokens, w: sessions[`antigravity:${idVerified}`].contextWindow },
    { t: 25_000, w: 1_048_576 }
  );
});

test('T3 ACP and CLI status-line readings take precedence over local conversation DB, including explicit clears', { skip: !sqlite }, (t) => {
  const home = makeTempHome(t);
  const env = { GEMINI_CLI_HOME: path.join(home, 'gemini-cli') };
  const now = Date.parse('2026-12-06T12:00:00Z');
  const t3Current = '1349661f-2212-4dae-b0b5-000000000031';
  const t3Historical = '1349661f-2212-4dae-b0b5-000000000032';
  const cliActive = '1349661f-2212-4dae-b0b5-000000000033';
  const cliCleared = '1349661f-2212-4dae-b0b5-000000000034';
  const desktopOnly = '1349661f-2212-4dae-b0b5-000000000035';

  // Write local conversation DBs for every session so fallback precedence is exercised.
  for (const id of [t3Current, t3Historical, desktopOnly]) {
    createConversationDb(t, path.join(home, '.gemini', 'antigravity', 'conversations', `${id}.db`), [
      buildGenMetadataBlob({ input: 77_777, model: 'gemini-4-neon' })
    ]);
  }
  for (const id of [cliActive, cliCleared]) {
    createConversationDb(t, path.join(env.GEMINI_CLI_HOME, 'antigravity-cli', 'conversations', `${id}.db`), [
      buildGenMetadataBlob({ input: 88_888, model: 'gemini-4-neon' })
    ]);
  }

  // Create T3 store owning t3Current (with contextUsage: 12345/1048576) and t3Historical (no contextUsage).
  const t3Dir = path.join(home, '.t3', 'userdata');
  fs.mkdirSync(t3Dir, { recursive: true });
  const t3Db = new sqlite.DatabaseSync(path.join(t3Dir, 'statev2.sqlite'));
  t.after(() => { try { t3Db.close(); } catch (_) {} });
  t3Db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_nodes (node_id TEXT, thread_id TEXT, root_node_id TEXT, kind TEXT, provider_thread_id TEXT);
    CREATE TABLE orchestration_v2_projection_run_attempts (thread_id TEXT, provider_thread_id TEXT, root_node_id TEXT, status TEXT, payload_json TEXT);
    INSERT INTO orchestration_v2_projection_threads VALUES ('app', 'T3 Task', NULL, '{}');
    INSERT INTO orchestration_v2_projection_nodes VALUES ('root', 'app', 'root', 'root_turn', 'provider');
  `);
  t3Db.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)').run(
    'provider', 'app', 'antigravity', JSON.stringify({
      nativeThreadRef: { nativeId: t3Current, driver: 'antigravity', strength: 'strong' },
      contextUsage: { usedTokens: 12_345, maxTokens: 1_048_576 }
    })
  );
  t3Db.prepare('INSERT INTO orchestration_v2_projection_run_attempts VALUES (?, ?, ?, ?, ?)').run(
    'app', 'provider', 'root', 'completed', JSON.stringify({ nativeThreadId: t3Historical })
  );

  // Create CLI statusLine readings for cliActive (25%) and cliCleared (0%).
  const cliDbFile = cliContextPath({ homeDir: home, env });
  fs.mkdirSync(path.dirname(cliDbFile), { recursive: true });
  const cliDb = new sqlite.DatabaseSync(cliDbFile);
  t.after(() => { try { cliDb.close(); } catch (_) {} });
  cliDb.exec('CREATE TABLE context_readings (session_id TEXT PRIMARY KEY, used INTEGER NOT NULL, capacity INTEGER NOT NULL, observed_at INTEGER NOT NULL)');
  cliDb.prepare('INSERT INTO context_readings VALUES (?, ?, ?, ?)').run(cliActive, 262_144, 1_048_576, now);
  cliDb.prepare('INSERT INTO context_readings VALUES (?, ?, ?, ?)').run(cliCleared, 0, 0, now);

  const sessions = Object.fromEntries([t3Current, t3Historical, cliActive, cliCleared, desktopOnly].map((sessionId) => [
    `antigravity:${sessionId}`,
    { client: 'antigravity', sessionId, lastUsedAt: new Date(now).toISOString(), totalTokens: 100 }
  ]));
  applySessionMetadata({ today: { sessions } }, home, {
    sqlite, env, antigravityTitleCache: new Map(), antigravityContextCache: new Map(), now
  });

  assert.equal(sessions[`antigravity:${t3Current}`].contextTokens, 12_345);
  assert.equal(sessions[`antigravity:${t3Historical}`].contextWindow, undefined);
  assert.equal(sessions[`antigravity:${cliActive}`].contextTokens, 262_144);
  assert.equal(sessions[`antigravity:${cliCleared}`].contextTokens, 0);
  assert.equal(sessions[`antigravity:${cliCleared}`].contextWindow, 0);
  assert.equal(sessions[`antigravity:${desktopOnly}`].contextTokens, 77_777);
  assert.equal(sessions[`antigravity:${desktopOnly}`].contextWindow, 1_048_576);
});

test('local DB reader skips backup root, rejects unsafe ids, isolates scopedHome, and retains cached reading across transient SQLite errors', { skip: !sqlite }, (t) => {
  const home = makeTempHome(t);
  const overrideHome = path.join(home, 'custom-ag');
  const idBackup = '1349661f-2212-4dae-b0b5-000000000041';
  const idOverride = '1349661f-2212-4dae-b0b5-000000000042';
  const idRetry = '1349661f-2212-4dae-b0b5-000000000043';

  createConversationDb(t, path.join(home, '.gemini', 'antigravity-backup', 'conversations', `${idBackup}.db`), [
    buildGenMetadataBlob({ input: 50_000, model: 'gemini-4-neon' })
  ]);
  createConversationDb(t, path.join(overrideHome, 'conversations', `${idOverride}.db`), [
    buildGenMetadataBlob({ input: 60_000, model: 'gemini-4-neon' })
  ]);
  const retryPath = path.join(home, '.gemini', 'antigravity', 'conversations', `${idRetry}.db`);
  const retryDb = createConversationDb(t, retryPath, [
    buildGenMetadataBlob({ input: 70_000, model: 'gemini-4-neon' })
  ]);

  const dirs = antigravityConversationDirs({ home, env: { ANTIGRAVITY_HOME: overrideHome } });
  assert.equal(dirs.some((dir) => dir.includes('antigravity-backup')), false);
  assert.equal(dirs[0], path.join(overrideHome, 'conversations'));

  const hostReadings = readAntigravitySessionContexts(
    [idBackup, idOverride, '../escape', 'a/b'],
    { sqlite, home, env: { ANTIGRAVITY_HOME: overrideHome }, useEnvRoot: true, deps: { antigravityContextCache: new Map() } }
  );
  assert.equal(hostReadings.has(idBackup), false);
  assert.equal(hostReadings.get(idOverride)?.contextTokens, 60_000);
  assert.equal(hostReadings.has('../escape'), false);

  // Scoped lookups (WSL) ignore host ANTIGRAVITY_HOME.
  const scopedReadings = readAntigravitySessionContexts(
    [idOverride],
    { sqlite, home, env: { ANTIGRAVITY_HOME: overrideHome }, useEnvRoot: false, deps: { antigravityContextCache: new Map() } }
  );
  assert.equal(scopedReadings.size, 0);

  // Transient SQLite error preserves the previous cached reading and retries once recovered.
  const cache = new Map();
  let failOpens = false;
  const flakySqlite = {
    DatabaseSync: class extends sqlite.DatabaseSync {
      constructor(...args) {
        if (failOpens) throw new Error('database is locked');
        super(...args);
      }
    }
  };
  const first = readAntigravitySessionContexts([idRetry], { sqlite: flakySqlite, home, env: {}, deps: { antigravityContextCache: cache } });
  assert.equal(first.get(idRetry)?.contextTokens, 70_000);

  retryDb.append(1, buildGenMetadataBlob({ input: 95_000, model: 'gemini-4-neon' }));
  failOpens = true;
  const transient = readAntigravitySessionContexts([idRetry], { sqlite: flakySqlite, home, env: {}, deps: { antigravityContextCache: cache } });
  assert.equal(transient.get(idRetry)?.contextTokens, 70_000);

  failOpens = false;
  const recovered = readAntigravitySessionContexts([idRetry], { sqlite: flakySqlite, home, env: {}, deps: { antigravityContextCache: cache } });
  assert.equal(recovered.get(idRetry)?.contextTokens, 95_000);
});

test('collector watch tick refreshes Desktop Antigravity context across today and month periods', { skip: !sqlite, timeout: 12000 }, async (t) => {
  let handle;
  const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
  const home = makeTempHome(t);
  const id = '1349661f-2212-4dae-b0b5-000000000050';
  const key = `antigravity:${id}`;
  const dbPath = path.join(home, '.gemini', 'antigravity', 'conversations', `${id}.db`);
  const conv = createConversationDb(t, dbPath, [
    buildGenMetadataBlob({ input: 20_000, cacheRead: 100_000, model: 'gemini-4-neon' })
  ]);
  t.after(async () => {
    try {
      handle?.stop();
      await handle?.whenIdle();
    } finally {
      conv.close();
      if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
      else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared;
    }
  });

  process.env.TOKEN_MONITOR_SHARED_DIR = path.join(home, 'shared');
  const updates = [];
  let onEvent;
  t.mock.method(require('../../src/shared/fileWatcher'), 'watch', () => {
    const watcher = {
      on(event, handler) { if (event === 'all') onEvent = handler; return watcher; },
      close() {}
    };
    return watcher;
  });

  const lastUsedAt = new Date().toISOString();
  handle = startCollector({
    clients: 'antigravity', homeDir: home, projectsEnabled: false, historyEnabled: false,
    dailyHistoryArchiveEnabled: false, codexLocalUsageEnabled: false, wslScanEnabled: false,
    osInfo: {}, allTimeSince: '2024-01-01', watchEnabled: true, intervalMs: 3_600_000, watchDebounceMs: 20,
    sessionMetadataDeps: { sqlite, env: {}, antigravityTitleCache: new Map(), antigravityContextCache: new Map() },
    runAntigravitySync: async () => {},
    runTokscale: async () => ({ entries: [{ client: 'antigravity', sessionId: id, input: 120, output: 10, lastUsedAt }] }),
    onUpdate: (value) => updates.push(value)
  });

  await handle.whenIdle();
  assert.equal(updates[0]?.today.sessions[key]?.contextTokens, 120_000);
  assert.equal(updates[0]?.today.sessions[key]?.contextWindow, 1_048_576);
  assert.equal(updates[0]?.month.sessions[key]?.contextTokens, 120_000);

  conv.append(1, buildGenMetadataBlob({ input: 15_000, cacheRead: 185_000, model: 'gemini-4-neon' }));
  onEvent('change', `${dbPath}-wal`);
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  for (let i = 0; i < 100 && updates.length < 2; i += 1) await pause(20);

  assert.equal(updates.at(-1)?.today.sessions[key]?.contextTokens, 200_000);
  assert.equal(updates.at(-1)?.month.sessions[key]?.contextTokens, 200_000);
  assert.equal(updates.at(-1)?.month.totalTokens, updates[0].month.totalTokens);
});
