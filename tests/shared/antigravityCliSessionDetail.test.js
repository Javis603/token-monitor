'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { readSessionDetail } = require('../../src/shared/sessionDetail');
const { readSessionDetailForPlatform } = require('../../src/shared/sessionDetailResolver');
const { resolveSessionFile } = require('../../src/shared/sessionFiles');
const { exchangeRows } = require('../../src/electron/renderer/sessionDetail');
const { sessionRowDetailAvailable } = require('../../src/electron/renderer/sessionRows');

const sessionId = '91f29005-f0a2-466e-a9c8-f8f4773e7701';

function writeConversation(t) {
  const geminiHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-agy-session-'));
  t.after(() => fs.rmSync(geminiHome, { recursive: true, force: true }));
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
    created_at: step_index < 4 ? '2026-06-28T10:04:18Z' : step_index < 7 ? '2026-06-28T10:05:43Z' : undefined,
    content
  }));
  const file = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(file, records.concat('{"incomplete":').join('\n'));
  return { geminiHome, file };
}

test('the desktop detail worker renders a standalone Antigravity conversation in transcript order', async (t) => {
  const { geminiHome } = writeConversation(t);
  const previousHome = process.env.GEMINI_CLI_HOME;
  process.env.GEMINI_CLI_HOME = geminiHome;
  t.after(() => {
    if (previousHome === undefined) delete process.env.GEMINI_CLI_HOME;
    else process.env.GEMINI_CLI_HOME = previousHome;
  });

  assert.equal(sessionRowDetailAvailable({ client: 'antigravity' }), true);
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
