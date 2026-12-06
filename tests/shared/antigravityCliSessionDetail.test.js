'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { readSessionDetail } = require('../../src/shared/sessionDetail');
const {
  findAntigravityCliDetails,
  readSessionDetailForPlatform,
  resolveSessionDetailForPlatform,
  runSessionDetailWorker
} = require('../../src/shared/sessionDetailResolver');
const { resolveSessionFile } = require('../../src/shared/sessionFiles');
const { exchangeRows } = require('../../src/electron/renderer/sessionDetail');
const { sessionRowDetailAvailable } = require('../../src/electron/renderer/sessionRows');

const sessionId = '91f29005-f0a2-466e-a9c8-f8f4773e7701';

function writeConversation(t, { scoped = false, finalPromptTime } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-agy-session-'));
  const geminiHome = scoped ? path.join(home, '.gemini') : home;
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(geminiHome, 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  // Format observed in warden's captured two-turn Antigravity CLI fixture.
  const steps = [
    ['USER_INPUT', 'USER_EXPLICIT', '<USER_REQUEST>\nFirst prompt\n</USER_REQUEST>\n<ADDITIONAL_METADATA>Local settings</ADDITIONAL_METADATA>'],
    ['CONVERSATION_HISTORY', 'SYSTEM', 'Imported context'],
    ['PLANNER_RESPONSE', 'MODEL', 'First reply'],
    ['CHECKPOINT', 'SYSTEM', 'Compaction text'],
    ['USER_INPUT', 'USER_EXPLICIT', '<USER_REQUEST>\nSecond prompt\n</USER_REQUEST>'],
    ['PLANNER_RESPONSE', 'SYSTEM', 'Injected reply'],
    ['PLANNER_RESPONSE', 'MODEL', 'Second reply\nwith another line'],
    ['USER_INPUT', 'USER_EXPLICIT', '<USER_REQUEST>\nUnanswered prompt\n</USER_REQUEST>']
  ];
  const records = steps.map(([type, source, content], step_index) => JSON.stringify({
    step_index, source, type, status: 'DONE',
    created_at: step_index === 7 ? finalPromptTime
      : (step_index < 4 ? '2026-06-28T10:04:18Z' : '2026-06-28T10:05:43Z'),
    content
  }));
  const file = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(file, records.concat('{"incomplete":').join('\n'));
  return { home, geminiHome, file };
}

test('the desktop detail worker renders a standalone Antigravity conversation in transcript order', async (t) => {
  const { geminiHome } = writeConversation(t);
  const previousHome = process.env.GEMINI_CLI_HOME;
  process.env.GEMINI_CLI_HOME = geminiHome;
  t.after(() => {
    if (previousHome === undefined) delete process.env.GEMINI_CLI_HOME;
    else process.env.GEMINI_CLI_HOME = previousHome;
  });

  const ideSessionId = '462631c4-07fa-464c-a7ff-45bc1be974e5';
  const available = await runSessionDetailWorker({
    action: 'findAntigravityCliDetails', sessionIds: [sessionId, ideSessionId]
  });
  assert.deepEqual(available, [sessionId]);
  assert.equal(sessionRowDetailAvailable({ client: 'antigravity', sessionDetailAvailable: available.includes(sessionId) }), true);
  assert.equal(sessionRowDetailAvailable({ client: 'antigravity', sessionDetailAvailable: available.includes(ideSessionId) }), false);
  const detail = await readSessionDetailForPlatform({ client: 'antigravity', sessionId, sessionCost: 1, period: 'allTime' });
  assert.equal(detail.found, true);
  assert.equal(detail.tokenDataUnavailable, true);
  assert.equal(detail.totals.costUsd, 0);
  const rows = exchangeRows(detail, { sortBy: 'tokens' });
  assert.deepEqual(rows.map(row => [row.title, row.turns.map(turn => turn.replyText)]), [
    ['First prompt', ['First reply']],
    ['Second prompt', ['Second reply\nwith another line']],
    ['Unanswered prompt', []]
  ]);
  assert.ok(rows.every(row => row.tokensAvailable === false));
});

test('an Antigravity prompt keeps its renderer key when the first reply arrives', (t) => {
  const { home, geminiHome, file } = writeConversation(t, { finalPromptTime: '2026-06-28T10:06:00Z' });
  const args = { client: 'antigravity', sessionId, home, env: { GEMINI_CLI_HOME: geminiHome }, period: 'allTime' };
  const before = exchangeRows(readSessionDetail(args)).at(-1);
  assert.deepEqual(before.turns, []);
  fs.appendFileSync(file, '\n' + JSON.stringify({
    type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: '2026-06-28T10:07:00Z', content: 'New reply'
  }));
  const after = exchangeRows(readSessionDetail(args)).at(-1);
  assert.equal(after.key, before.key);
  assert.equal(after.turns[0].replyText, 'New reply');
});

test('Windows finds CLI logs in scoped WSL homes after a native miss', async (t) => {
  const { home } = writeConversation(t, { scoped: true });
  let wslLookups = 0;
  const deps = {
    platform: 'win32',
    homedir: () => path.join(home, 'host'),
    env: { GEMINI_CLI_HOME: path.join(home, 'configured-host-profile') },
    wslUsageHomes: () => { wslLookups += 1; return [home]; }
  };
  const missingId = '462631c4-07fa-464c-a7ff-45bc1be974e5';
  assert.deepEqual(await findAntigravityCliDetails([sessionId, missingId], deps), [sessionId]);
  assert.equal(wslLookups, 1);
  const detail = await resolveSessionDetailForPlatform({ client: 'antigravity', sessionId }, deps);
  assert.equal(detail.found, true);
  assert.equal(detail.exchanges[0].turns[0].replyText, 'First reply');
});

test('standalone Antigravity detail honors the configured root and rejects outside paths', (t) => {
  const { geminiHome, file } = writeConversation(t);
  const env = { GEMINI_CLI_HOME: geminiHome };
  assert.equal(resolveSessionFile('antigravity', sessionId, geminiHome, { env }), fs.realpathSync(file));
  assert.equal(resolveSessionFile('antigravity', '../' + sessionId, geminiHome, { env }), '');
  assert.equal(resolveSessionFile('antigravity', sessionId, geminiHome, { env, useEnvRoots: false }), '');
  const conversation = path.resolve(file, '../../..');
  const otherId = 'f84563cf-edb7-4027-96b2-656bdf16d5ef';
  fs.symlinkSync(conversation, path.join(path.dirname(conversation), otherId), 'junction');
  assert.equal(resolveSessionFile('antigravity', otherId, geminiHome, { env }), '');
  const result = readSessionDetail({
    client: 'antigravity', sessionId, home: geminiHome, env, period: 'range:2026-07-01:2026-07-01'
  });
  assert.equal(result.found, true);
  assert.deepEqual(result.exchanges, []);
});
