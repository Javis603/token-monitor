'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { catpawDataSources, catpawSourcesFingerprint } = require('../../src/shared/providers/catpaw/paths');
const { correctCatpawScanModels } = require('../../src/shared/providers/catpaw/db');
const { applySessionMetadata, projectIdentity } = require('../../src/shared/sessionMetadata');
const { readSessionDetail } = require('../../src/shared/sessionDetail');
const { applyProjectRollups } = require('../../src/shared/usage');
const { startCollector } = require('../../src/shared/collector');

let sqlite = null;
try { sqlite = require('node:sqlite'); } catch (_) { sqlite = null; }

const DAY1 = Date.UTC(2026, 11, 7, 12, 0, 0);
const DAY2 = DAY1 + 24 * 60 * 60 * 1000;
const DAY1_KEY = '2026-12-07';

function usage(promptTokens, completionTokens, cacheReadTokens, cacheWriteTokens = 0) {
  return {
    promptTokens,
    completionTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens: promptTokens + completionTokens + cacheReadTokens + cacheWriteTokens
  };
}

function assistantPayload(displayName, tokens, extra = {}) {
  return {
    role: 'assistant',
    ...(displayName ? { modelDisplayName: displayName } : {}),
    content: '',
    extra: {
      contextInfo: {
        usage: tokens,
        totalUsageTokens: tokens.totalTokens,
        contextWindowTokens: 200000
      }
    },
    ...extra
  };
}

// Builds a throwaway CatPaw home: one account database in the domestic root
// plus the `~/.catpaw/projects` transcripts the client writes beside it.
function fixture(t, build) {
  assert.ok(sqlite?.DatabaseSync, 'node:sqlite is required for the CatPaw database fixture');
  const homeDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'tm-catpaw-meta-'));
  const options = { homeDir, platform: 'darwin', env: {} };
  const [moonRoot] = catpawDataSources(options).roots;
  fs.mkdirSync(moonRoot, { recursive: true });
  const dbPath = path.join(moonRoot, 'catpaw-memory-305225155.db');
  const db = new sqlite.DatabaseSync(dbPath);
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, extra TEXT NOT NULL);
    CREATE TABLE ui_sdk_messages (conversation_id TEXT NOT NULL, seq INTEGER NOT NULL,
    message_id TEXT NOT NULL, role TEXT NOT NULL, payload TEXT NOT NULL,
    created_at_ms INTEGER, updated_at_ms INTEGER, PRIMARY KEY(conversation_id, seq));`);
  const insertSession = db.prepare('INSERT INTO sessions VALUES (?, ?)');
  const insertMessage = db.prepare('INSERT INTO ui_sdk_messages VALUES (?, ?, ?, ?, ?, ?, ?)');
  const api = {
    options,
    dbPath,
    support: path.dirname(moonRoot),
    cwd: path.join(homeDir, 'workspaces', 'alpha'),
    sessionIdFor(conversationId) {
      const hash = (value) => crypto.createHash('sha256').update(value).digest('hex').slice(0, 12);
      return `catpaw:${hash(api.support)}:catpaw-moon:${hash(dbPath)}:${conversationId}`;
    },
    addSession(conversationId, extra) {
      insertSession.run(conversationId, JSON.stringify({ id: conversationId, conversationId, ...extra }));
    },
    addMessage(conversationId, seq, role, payload, ms) {
      insertMessage.run(conversationId, seq, `m-${seq}`, role, JSON.stringify(payload), ms, ms);
    },
    addTranscript(conversationId, cwd) {
      const dir = path.join(homeDir, '.catpaw', 'projects', 'C--workspaces-alpha');
      fs.mkdirSync(dir, { recursive: true });
      const line = (type, ts) => JSON.stringify({ type, cwd, timestamp: ts, message: { role: type } });
      fs.writeFileSync(path.join(dir, `${conversationId}.jsonl`), `${line('user', '2026-12-07T12:00:00.000Z')}\n${line('assistant', '2026-12-07T12:05:00.000Z')}\n`);
    }
  };
  build(api);
  db.close();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  return api;
}

// One conversation spanning the model switch the scan cannot see: MiniMax
// yesterday, LongCat after, plus one usage row with no display name at all.
function mixedConversation(api, conversationId, day1Ms = DAY1, day2Ms = DAY2) {
  api.addSession(conversationId, {
    title: 'Fix the crash on startup',
    timestamp: day1Ms,
    updatedAt: day2Ms + 60000,
    projectId: '202a60bf-24b5-47ae-8487-7fe15ce5d899',
    persistedModelId: 10002662
  });
  api.addMessage(conversationId, 1, 'user', { role: 'user', content: 'first prompt' }, day1Ms);
  api.addMessage(conversationId, 2, 'assistant', assistantPayload('MiniMax-M4', usage(100, 10, 1000)), day1Ms + 1000);
  api.addMessage(conversationId, 3, 'tool', { role: 'tool', toolName: 'read_file' }, day1Ms + 2000);
  api.addMessage(conversationId, 4, 'assistant', assistantPayload('LongCat-2.5', usage(200, 20, 2000, 5)), day1Ms + 3000);
  api.addMessage(conversationId, 5, 'assistant', assistantPayload(null, usage(50, 5, 500)), day1Ms + 4000);
  api.addMessage(conversationId, 6, 'user', { role: 'user', content: 'second prompt' }, day2Ms);
  api.addMessage(conversationId, 7, 'assistant', assistantPayload('LongCat-2.5', usage(300, 30, 3000)), day2Ms + 1000);
  api.addTranscript(conversationId, api.cwd);
}

const DAY1_TOTALS = { input: 350, output: 35, cacheRead: 3500, cacheWrite: 5, messageCount: 3 };

test('CatPaw metadata resolves title, project and latest model', t => {
  const api = fixture(t, (f) => mixedConversation(f, 'conv-mixed'));
  const sessionId = api.sessionIdFor('conv-mixed');
  const periods = {
    today: {
      sessions: {
        [`catpaw:${sessionId}`]: {
          client: 'catpaw', sessionId, totalTokens: 7220, models: {}, startedAt: '', lastUsedAt: ''
        }
      }
    }
  };
  applySessionMetadata(periods, api.options.homeDir, { platform: 'darwin' });
  const session = periods.today.sessions[`catpaw:${sessionId}`];
  assert.equal(session.title, 'Fix the crash on startup');
  assert.equal(session.projectLabel, 'alpha');
  assert.equal(session.projectId, projectIdentity(api.cwd).projectId);
  assert.equal(session.latestModel, 'longcat-2.5');
  assert.equal(session.startedAt, new Date(DAY1).toISOString());
  assert.equal(session.lastUsedAt, new Date(DAY2 + 60000).toISOString());
});

test('CatPaw scan correction splits a mixed-model session by display name', t => {
  const api = fixture(t, (f) => {
    mixedConversation(f, 'conv-mixed');
    f.addSession('conv-single', { title: 'Single model', timestamp: DAY1, updatedAt: DAY1 + 5000 });
    f.addMessage('conv-single', 1, 'assistant', assistantPayload('LongCat-2.5', usage(10, 1, 100)), DAY1 + 100);
    f.addSession('conv-mismatch-mixed', { title: 'Mismatch', timestamp: DAY1, updatedAt: DAY1 + 5000 });
    f.addMessage('conv-mismatch-mixed', 1, 'assistant', assistantPayload('MiniMax-M4', usage(10, 1, 100)), DAY1 + 100);
    f.addMessage('conv-mismatch-mixed', 2, 'assistant', assistantPayload('LongCat-2.5', usage(20, 2, 200)), DAY1 + 200);
  });
  const entry = (sessionId, model, sums) => ({
    client: 'catpaw', sessionId, model, provider: 'unpriced:catpaw',
    input: sums.input, output: sums.output, cacheRead: sums.cacheRead, cacheWrite: sums.cacheWrite,
    reasoning: 0, messageCount: sums.messageCount, cost: 0
  });
  const json = {
    entries: [
      entry(api.sessionIdFor('conv-mixed'), 'catpaw-moon-model', DAY1_TOTALS),
      entry(api.sessionIdFor('conv-single'), 'auto', { input: 10, output: 1, cacheRead: 100, cacheWrite: 0, messageCount: 1 }),
      // One token more than the database holds, across two display names: the
      // split cannot be proven exact, so the row must survive untouched.
      entry(api.sessionIdFor('conv-mismatch-mixed'), 'catpaw-moon-model-107', { input: 31, output: 3, cacheRead: 300, cacheWrite: 0, messageCount: 2 }),
      entry(api.sessionIdFor('conv-unknown'), 'catpaw-moon-model-107', { input: 1, output: 1, cacheRead: 1, cacheWrite: 0, messageCount: 1 })
    ]
  };
  const before = json.entries.reduce((sum, row) => sum + row.input + row.output + row.cacheRead + row.cacheWrite, 0);
  const changed = correctCatpawScanModels(json, {
    home: api.options.homeDir, sinceDay: DAY1_KEY, untilDay: DAY1_KEY, timeZone: 'UTC',
    deps: { platform: 'darwin', env: {} }
  });
  assert.ok(changed >= 2);
  const bySession = (id) => json.entries.filter((row) => row.sessionId === id);
  const mixed = bySession(api.sessionIdFor('conv-mixed'));
  assert.deepEqual(mixed.map((row) => row.model).sort(), ['LongCat-2.5', 'MiniMax-M4', 'catpaw-moon-model']);
  const totals = mixed.reduce((acc, row) => ({
    input: acc.input + row.input, output: acc.output + row.output,
    cacheRead: acc.cacheRead + row.cacheRead, cacheWrite: acc.cacheWrite + row.cacheWrite,
    messageCount: acc.messageCount + row.messageCount
  }), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, messageCount: 0 });
  assert.deepEqual(totals, DAY1_TOTALS);
  assert.equal(mixed.find((row) => row.model === 'MiniMax-M4').input, 100);
  assert.equal(mixed.find((row) => row.model === 'LongCat-2.5').cacheWrite, 5);
  assert.equal(bySession(api.sessionIdFor('conv-single'))[0].model, 'LongCat-2.5');
  const mismatch = bySession(api.sessionIdFor('conv-mismatch-mixed'));
  assert.equal(mismatch.length, 1);
  assert.equal(mismatch[0].model, 'catpaw-moon-model-107');
  assert.equal(mismatch[0].input, 31);
  assert.equal(bySession(api.sessionIdFor('conv-unknown'))[0].model, 'catpaw-moon-model-107');
  const after = json.entries.reduce((sum, row) => sum + row.input + row.output + row.cacheRead + row.cacheWrite, 0);
  assert.equal(after, before, 'correction never moves totals');
});

test('CatPaw session detail reads prompts, turns and tools from the database', t => {
  const api = fixture(t, (f) => mixedConversation(f, 'conv-mixed'));
  const detail = readSessionDetail({
    client: 'catpaw', sessionId: api.sessionIdFor('conv-mixed'), period: 'total', sessionCost: 0,
    home: api.options.homeDir, env: {}, deps: { platform: 'darwin' }
  });
  assert.equal(detail.found, true);
  assert.equal(detail.exchanges.length, 2);
  assert.equal(detail.exchanges[0].promptPreview, 'first prompt');
  assert.equal(detail.exchanges[0].tokens.total, 3890);
  assert.ok(detail.exchanges[0].tools.includes('read_file'));
  assert.deepEqual(
    detail.exchanges[0].turns.map((turn) => turn.model).filter(Boolean).sort(),
    ['LongCat-2.5', 'MiniMax-M4']
  );
  assert.equal(detail.exchanges[1].tokens.total, 3330);
  assert.equal(detail.totals.totalTokens, 7220);
  const missing = readSessionDetail({
    client: 'catpaw', sessionId: api.sessionIdFor('conv-absent'), period: 'total', sessionCost: 0,
    home: api.options.homeDir, env: {}, deps: { platform: 'darwin' }
  });
  assert.equal(missing.found, false);
});

test('CatPaw collector publishes corrected models, titles and projects', async t => {
  const now = new Date();
  const todayMs = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 0, 0).getTime();
  const api = fixture(t, (f) => mixedConversation(f, 'conv-mixed', todayMs, todayMs + 3600000));
  const sessionId = api.sessionIdFor('conv-mixed');
  const row = {
    client: 'catpaw', sessionId, model: 'catpaw-moon-model', provider: 'unpriced:catpaw',
    input: 650, output: 65, cacheRead: 6500, cacheWrite: 5, reasoning: 0, messageCount: 4, cost: 0
  };
  const updates = [];
  const handle = startCollector({
    ...api.options, clients: 'catpaw', deviceId: 'test-device', allTimeSince: '2024-01-01',
    pricingPath: path.join(api.options.homeDir, 'pricing.json'), binaryRevision: 'fork-test', intervalMs: 3600000,
    anchorPersistenceEnabled: false, watchEnabled: false, wslScanEnabled: false, projectsEnabled: true,
    historyEnabled: false, sessionActivityPolling: false, sessionMetadataDeps: { platform: 'darwin' },
    runTokscale: async () => ({ entries: [{ ...row }] }),
    onUpdate: summary => updates.push(summary)
  });
  t.after(() => handle.stop());
  await handle.whenIdle();
  assert.ok(updates.length >= 1);
  const today = updates.at(-1).today;
  assert.equal(today.models['longcat-2.5'], 2225 + 3330);
  assert.equal(today.models['minimax-m4'], 1110);
  assert.equal(today.models['catpaw-moon-model'], 555);
  const session = today.sessions[`catpaw:${sessionId}`];
  assert.equal(session.title, 'Fix the crash on startup');
  assert.equal(session.projectLabel, 'alpha');
  assert.equal(session.latestModel, 'longcat-2.5');
  applyProjectRollups(updates.at(-1));
  assert.equal(today.projects.alpha?.tokens, 7220);
  assert.ok(catpawSourcesFingerprint('catpaw', api.options).includes('scan-models:1'));
});

test('CatPaw rows are detail-available in the session list', () => {
  const { sessionRowDetailAvailable } = require('../../src/electron/renderer/sessionRows');
  assert.equal(sessionRowDetailAvailable({ client: 'catpaw' }), true);
});
